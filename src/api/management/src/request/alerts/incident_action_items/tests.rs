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

#[cfg(feature = "enterprise")]
mod pg {
    use axum::http::HeaderValue;
    use config::meta::user::UserRole;
    use infra::table::{alert_incidents, org_users::OrgUserRecord};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use openobserve_api_common::auth::delegation::DelegatedCaller;

    use super::*;
    use crate::request::security::tests::{grant, meta_store};

    struct Fixture {
        org: String,
        actor: String,
    }

    impl Fixture {
        async fn new() -> Option<Self> {
            if config::get_config().common.meta_store != "postgres" {
                return None;
            }
            meta_store().await;
            let org = format!("s37-{}", config::ider::uuid());
            let actor = format!("{org}@example.com");
            common::infra::config::ORG_USERS.insert(
                format!("{}/{actor}", config::DEFAULT_ORG),
                OrgUserRecord::new(config::DEFAULT_ORG, &actor, UserRole::Root, "token", None),
            );
            grant(&actor, &["GET", "PUT"]);
            Some(Self { org, actor })
        }

        async fn resolved_incident(&self) -> String {
            let row = alert_incidents::create(
                &self.org,
                "P2",
                json!({"service":"checkout"}),
                "Primary",
                1,
                Some("Checkout is down".to_owned()),
            )
            .await
            .unwrap();
            alert_incidents::update_status_by(&self.org, &row.id, "resolved", &self.actor)
                .await
                .unwrap();
            row.id
        }

        async fn call(&self, method: Method, suffix: &str, body: Value) -> (StatusCode, Value) {
            send(request(&self.org, &self.actor, method, suffix, body)).await
        }

        async fn assert_lists(&self, suffix: &str, item_id: &str) {
            let (status, body) = self.call(Method::GET, suffix, Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body[0]["id"], item_id);
            let (status, body) = self.call(Method::GET, "/action_items", Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["items"][0]["id"], item_id);
            assert!(body["next_cursor"].is_null());
        }
    }

    #[tokio::test]
    async fn s37_archived_incident_allows_reads_and_refuses_every_write() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let incident = fixture.resolved_incident().await;
        let incident_items = format!("/{incident}/action_items");
        let create_body = json!({
            "title":"Detect checkout request failures",
            "kind":"detect",
            "priority":"P2"
        });
        let (status, item) = with_incidents_v2(
            true,
            fixture.call(Method::POST, &incident_items, create_body.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{item}");
        let id = item["id"].as_str().unwrap();
        let item_path = format!("/action_items/{id}");
        with_incidents_v2(true, async {
            let (status, body) = fixture
                .call(Method::POST, &format!("/{incident}/archive"), Value::Null)
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            fixture.assert_lists(&incident_items, id).await;
            for (method, suffix, body) in [
                (Method::POST, incident_items.clone(), create_body),
                (
                    Method::POST,
                    format!("{item_path}/accept"),
                    json!({"owner_email":fixture.actor, "due_at":2_000_000_000_000_000_i64}),
                ),
                (
                    Method::PATCH,
                    item_path.clone(),
                    json!({"title":"Find the checkout issue", "expected_updated_at":item["updated_at"]}),
                ),
                (Method::DELETE, item_path.clone(), Value::Null),
                (
                    Method::POST,
                    format!("{item_path}/tracker"),
                    json!({"url":"https://tickets.example.com/browse/ABC-1","key":"ABC-1","kind":"jira"}),
                ),
            ] {
                let (status, body) = fixture.call(method, &suffix, body).await;
                assert_eq!(status, StatusCode::CONFLICT, "{suffix}: {body}");
                assert_eq!(body["code"], "archived", "{suffix}: {body}");
            }
        })
        .await;
        with_incidents_v2(false, fixture.assert_lists(&incident_items, id)).await;
    }

    #[tokio::test]
    async fn s37_action_items_validate_accept_and_done_proof() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let incident = fixture.resolved_incident().await;
        with_incidents_v2(true, async {
            let (status, proposed) = fixture
                .call(
                    Method::POST,
                    &format!("/{incident}/action_items"),
                    json!({"title":"Detect checkout request failures","kind":"detect","priority":"P2"}),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{proposed}");
            let item = format!("/action_items/{}", proposed["id"].as_str().unwrap());
            let accept = format!("{item}/accept");
            let due_at = 2_000_000_000_000_000_i64;
            for request in [
                json!({"due_at":due_at}),
                json!({"owner_email":fixture.actor}),
            ] {
                let (status, body) = fixture.call(Method::POST, &accept, request).await;
                assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
            }
            let (status, open) = fixture
                .call(
                    Method::POST,
                    &accept,
                    json!({"due_at":due_at,"owner_email":fixture.actor}),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{open}");
            assert_eq!(open["state"], "open");

            let (status, progress) = fixture
                .call(
                    Method::PATCH,
                    &item,
                    json!({"state":"in_progress","expected_updated_at":open["updated_at"]}),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{progress}");
            let (status, body) = fixture
                .call(
                    Method::PATCH,
                    &item,
                    json!({"state":"done","expected_updated_at":progress["updated_at"]}),
                )
                .await;
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
        })
        .await;
    }

    #[tokio::test]
    async fn s37_delete_refuses_stale_expected_updated_at() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let incident = fixture.resolved_incident().await;
        let list_path = format!("/{incident}/action_items");
        with_incidents_v2(true, async {
            let (status, item) = fixture
                .call(
                    Method::POST,
                    &list_path,
                    json!({"title":"Detect checkout request failures","kind":"detect","priority":"P2"}),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{item}");
            let id = item["id"].as_str().unwrap();
            let path = format!("/action_items/{id}");
            let version = item["updated_at"].as_i64().unwrap();
            let (status, updated) = fixture
                .call(
                    Method::PATCH,
                    &path,
                    json!({"title":"Detect checkout worker failures","expected_updated_at":version}),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{updated}");

            let stale = format!("{path}?expected_updated_at={version}");
            let (status, body) = fixture.call(Method::DELETE, &stale, Value::Null).await;
            assert_eq!(status, StatusCode::CONFLICT, "{body}");
            assert_eq!(body["code"], "stale");
            fixture.assert_lists(&list_path, id).await;
            let current = format!("{path}?expected_updated_at={}", updated["updated_at"]);
            let (status, body) = fixture.call(Method::DELETE, &current, Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body, json!({"deleted":true}));
        })
        .await;
    }

    #[tokio::test]
    async fn s37_case_items_do_not_interrupt_visible_pagination() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        with_incidents_v2(true, async {
            let mut visible = Vec::new();
            for (priority, security_case, due_at) in [
                ("P1", true, 1),
                ("P2", false, 2),
                ("P3", false, 3),
                ("P4", false, i64::MAX),
            ] {
                let incident = fixture.resolved_incident().await;
                let (status, item) = fixture
                    .call(
                        Method::POST,
                        &format!("/{incident}/action_items"),
                        json!({
                            "title":"Detect checkout request failures",
                            "kind":"detect",
                            "priority":priority,
                            "owner_email":fixture.actor,
                            "due_at":due_at
                        }),
                    )
                    .await;
                assert_eq!(status, StatusCode::OK, "{item}");
                if security_case {
                    alert_incidents::mark_security_case(&fixture.org, &incident)
                        .await
                        .unwrap();
                } else {
                    visible.push(item["id"].clone());
                }
            }
            grant(&fixture.actor, &["PUT"]);
            let list = "/action_items?limit=1&kind=detect&state=open&overdue=true";
            let (status, first) = fixture.call(Method::GET, list, Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{first}");
            assert_eq!(first["items"][0]["id"], visible[0]);
            let cursor = first["next_cursor"].as_str().unwrap();
            let (status, second) = fixture
                .call(Method::GET, &format!("{list}&cursor={cursor}"), Value::Null)
                .await;
            assert_eq!(status, StatusCode::OK, "{second}");
            assert_eq!(second["items"][0]["id"], visible[1]);
            assert!(second["next_cursor"].is_null());
        })
        .await;
    }

    #[tokio::test]
    async fn s37_action_item_writes_refuse_ai_and_delegated_principals() {
        let mut ai = request(
            "acme",
            "caller@example.com",
            Method::POST,
            "/incident/action_items",
            Value::Null,
        );
        ai.headers_mut()
            .insert("x-o2-mcp", HeaderValue::from_static("loopback"));
        let mut delegated = request(
            "acme",
            "caller@example.com",
            Method::POST,
            "/incident/action_items",
            Value::Null,
        );
        delegated.extensions_mut().insert(DelegatedCaller {
            link_id: "link".into(),
            installation_id: "install".into(),
            org: "acme".into(),
            jti: "token".into(),
            scope: config::utils::delegation::SCOPE_SLACK_ACTION.into(),
            rev: None,
            tst: None,
        });
        with_incidents_v2(true, async {
            for request in [ai, delegated] {
                let (status, body) = send(request).await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
                assert_eq!(
                    body["message"],
                    "Only a person can change incident action items"
                );
            }
        })
        .await;
    }
}

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode},
    routing::{get, patch, post},
};
#[cfg(not(feature = "enterprise"))]
use common::meta::incidents_v2::INCIDENTS_V2_OFF_MESSAGE;
use serde_json::{Value, json};
use tower::ServiceExt;

use super as handler;
#[cfg(feature = "enterprise")]
use crate::request::alerts::incident_archive;

fn routes() -> Router {
    let router = Router::new()
        .route(
            "/api/v2/{org}/alerts/incidents/{id}/action_items",
            get(handler::list_for_incident).post(handler::create),
        )
        .route(
            "/api/v2/{org}/alerts/incidents/action_items",
            get(handler::list),
        )
        .route(
            "/api/v2/{org}/alerts/incidents/action_items/{aid}",
            patch(handler::patch).delete(handler::delete),
        )
        .route(
            "/api/v2/{org}/alerts/incidents/action_items/{aid}/accept",
            post(handler::accept),
        )
        .route(
            "/api/v2/{org}/alerts/incidents/action_items/{aid}/tracker",
            post(handler::tracker),
        );
    #[cfg(feature = "enterprise")]
    {
        router.route(
            "/api/v2/{org}/alerts/incidents/{id}/archive",
            post(incident_archive::archive),
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        router
    }
}

fn request(org: &str, actor: &str, method: Method, suffix: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(format!("/api/v2/{org}/alerts/incidents{suffix}"))
        .header("user_id", actor)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn send(request: Request<Body>) -> (StatusCode, Value) {
    let response = routes().oneshot(request).await.unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap())
}

#[tokio::test]
async fn s37_routes_return_conflict_when_disabled() {
    let check = async {
        for (method, suffix) in [
            #[cfg(not(feature = "enterprise"))]
            (Method::GET, "/incident/action_items"),
            #[cfg(not(feature = "enterprise"))]
            (Method::GET, "/action_items"),
            (Method::POST, "/incident/action_items"),
            (Method::POST, "/action_items/item/accept"),
            (Method::PATCH, "/action_items/item"),
            (Method::DELETE, "/action_items/item"),
            (Method::POST, "/action_items/item/tracker"),
        ] {
            let (status, body) = send(request(
                "acme",
                "caller@example.com",
                method,
                suffix,
                Value::Null,
            ))
            .await;
            assert_eq!(status, StatusCode::CONFLICT, "{body}");
            #[cfg(feature = "enterprise")]
            assert_eq!(body, json!({"code":"v2_disabled"}));
            #[cfg(not(feature = "enterprise"))]
            assert_eq!(
                body,
                json!({"code": 409, "message": INCIDENTS_V2_OFF_MESSAGE})
            );
        }
    };
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::common::config::with_incidents_v2(false, check).await;
    #[cfg(not(feature = "enterprise"))]
    check.await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_dedicated_rca_principal_cannot_read_action_items_outside_run_scope() {
    use config::meta::user::{SRE_AGENT_EMAIL_PREFIX, SRE_AGENT_EMAIL_SUFFIX};

    let org = "acme";
    let agent = format!("{SRE_AGENT_EMAIL_PREFIX}{org}{SRE_AGENT_EMAIL_SUFFIX}");
    for suffix in ["/incident/action_items", "/action_items"] {
        let (status, body) = send(request(org, &agent, Method::GET, suffix, Value::Null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    }
}
