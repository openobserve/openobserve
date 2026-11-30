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
    use axum::routing::{get, patch};
    use config::meta::{alerts::incidents::IncidentEventType, user::UserRole};
    use infra::table::{incident_events, org_users::OrgUserRecord};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use sea_orm::ConnectionTrait;

    use super::*;
    use crate::request::{
        alerts::incidents,
        security::tests::{grant, meta_store},
    };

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
            let org = format!("s69-{}", config::ider::uuid());
            let actor = format!("{org}@example.com");
            common::infra::config::ORG_USERS.insert(
                format!("{}/{actor}", config::DEFAULT_ORG),
                OrgUserRecord::new(config::DEFAULT_ORG, &actor, UserRole::Root, "token", None),
            );
            grant(&actor, &["GET", "PUT"]);
            Some(Self { org, actor })
        }

        async fn incident(&self, status: &str, severity: &str) -> Model {
            let row = alert_incidents::create(
                &self.org,
                severity,
                json!({"service":"checkout"}),
                "Primary",
                1,
                Some("Checkout is down".to_owned()),
            )
            .await
            .unwrap();
            if status == "open" {
                return row;
            }
            alert_incidents::update_status_by(&self.org, &row.id, status, &self.actor)
                .await
                .unwrap()
        }

        async fn call(&self, method: Method, suffix: &str, body: Value) -> (StatusCode, Value) {
            send(
                routes()
                    .route(
                        "/api/v2/{org}/alerts/incidents",
                        get(incidents::list_incidents),
                    )
                    .route(
                        "/api/v2/{org}/alerts/incidents/stats",
                        get(incidents::get_incident_stats),
                    )
                    .route(
                        "/api/v2/{org}/alerts/incidents/{id}",
                        get(incidents::get_incident),
                    )
                    .route(
                        "/api/v2/{org}/alerts/incidents/{id}/update",
                        patch(incidents::update_incident),
                    )
                    .route(
                        "/api/v2/{org}/alerts/incidents/{id}/events",
                        get(incidents::get_incident_events),
                    ),
                method,
                &format!("/api/v2/{}/alerts/incidents{suffix}", self.org),
                &self.actor,
                body,
            )
            .await
        }

        async fn archive(&self, id: &str) -> Value {
            let (status, body) = self
                .call(Method::POST, &format!("/{id}/archive"), Value::Null)
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body
        }

        async fn assert_conflict(&self, id: &str, operation: &str, code: &str) {
            let (status, body) = self
                .call(Method::POST, &format!("/{id}/{operation}"), Value::Null)
                .await;
            assert_eq!(status, StatusCode::CONFLICT, "{body}");
            assert_eq!(body["code"], code);
        }

        async fn list(&self, query: &str) -> Value {
            let (status, body) = self.call(Method::GET, query, Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body
        }
    }

    #[tokio::test]
    async fn s69_archive_resolved_incident_sets_fields_and_event() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let row = fixture.incident("resolved", "P2").await;
        let body = with_incidents_v2(true, fixture.archive(&row.id)).await;
        let archived_at = body["archived_at"].as_i64().unwrap();
        assert_eq!(body["status"], "resolved");
        assert_eq!(body["archived_by"], fixture.actor);

        let stored = alert_incidents::get_rw(&fixture.org, &row.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.archived_at, Some(archived_at));
        assert_eq!(stored.archived_by.as_deref(), Some(fixture.actor.as_str()));
        let events = incident_events::get_rw(&fixture.org, &row.id)
            .await
            .unwrap();
        assert!(events.iter().any(|event| {
            event.timestamp == archived_at
                && matches!(&event.event_type, IncidentEventType::Archived { user_id }
                    if user_id == &fixture.actor)
        }));
        let (status, timeline) = with_incidents_v2(
            true,
            fixture.call(Method::GET, &format!("/{}/events", row.id), Value::Null),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{timeline}");
        assert!(timeline["events"].as_array().unwrap().iter().any(|event| {
            event["type"] == "Archived"
                && event["timestamp"] == archived_at
                && event["data"]["user_id"] == fixture.actor
        }));
    }

    #[tokio::test]
    async fn s69_archive_refuses_unresolved() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        with_incidents_v2(true, async {
            for status in ["open", "acknowledged"] {
                let row = fixture.incident(status, "P2").await;
                fixture
                    .assert_conflict(&row.id, "archive", "not_resolved")
                    .await;
                assert_eq!(
                    alert_incidents::get_rw(&fixture.org, &row.id)
                        .await
                        .unwrap(),
                    Some(row)
                );
            }
        })
        .await;
    }

    #[tokio::test]
    async fn s69_archive_twice_is_409() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let row = fixture.incident("resolved", "P2").await;
        with_incidents_v2(true, async {
            fixture.archive(&row.id).await;
            fixture
                .assert_conflict(&row.id, "archive", "already_archived")
                .await;
        })
        .await;
    }

    #[tokio::test]
    async fn s69_restore_not_archived_is_409() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let row = fixture.incident("resolved", "P2").await;
        with_incidents_v2(
            true,
            fixture.assert_conflict(&row.id, "restore", "not_archived"),
        )
        .await;
    }

    #[tokio::test]
    async fn s69_restore_returns_resolved_and_writes_event() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let row = fixture.incident("resolved", "P2").await;
        with_incidents_v2(true, async {
            let archived = fixture.archive(&row.id).await;
            let (status, body) = fixture
                .call(Method::POST, &format!("/{}/restore", row.id), Value::Null)
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["status"], "resolved");
            assert!(body.get("archived_at").is_none());
            assert!(body.get("archived_by").is_none());
            let stored = alert_incidents::get_rw(&fixture.org, &row.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(stored.status, "resolved");
            assert_eq!(stored.resolved_at, row.resolved_at);
            assert_eq!((stored.archived_at, stored.archived_by), (None, None));
            let events = incident_events::get_rw(&fixture.org, &row.id)
                .await
                .unwrap();
            assert!(events.iter().any(|event| {
                event.timestamp >= archived["archived_at"].as_i64().unwrap()
                    && matches!(&event.event_type, IncidentEventType::Restored { user_id }
                        if user_id == &fixture.actor)
            }));
        })
        .await;
    }

    #[tokio::test]
    async fn s69_bulk_archive_per_id_results() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        with_incidents_v2(true, async {
            let open = fixture.incident("open", "P2").await;
            let resolved = fixture.incident("resolved", "P2").await;
            let archived = fixture.incident("resolved", "P2").await;
            let case = fixture.incident("resolved", "P2").await;
            alert_incidents::mark_security_case(&fixture.org, &case.id)
                .await
                .unwrap();
            fixture.archive(&archived.id).await;
            grant(&fixture.actor, &["GET"]);
            let (status, body) = fixture
                .call(Method::POST, "/archive", json!({
                    "ids": [&open.id, "missing", &case.id, &resolved.id, &archived.id, &open.id],
                }))
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let at = alert_incidents::get_rw(&fixture.org, &resolved.id)
                .await
                .unwrap()
                .unwrap()
                .archived_at
                .unwrap();
            assert_eq!(
                body["results"],
                json!([
                    {"id": open.id, "status":"error", "code":"not_resolved"},
                    {"id": "missing", "status":"error", "code":"not_found"},
                    {"id": case.id, "status":"error", "code":"forbidden"},
                    {"id": resolved.id, "status":"archived", "archived_at":at},
                    {"id": archived.id, "status":"error", "code":"already_archived"},
                ])
            );
        })
        .await;
    }

    #[tokio::test]
    async fn s69_bulk_archive_masks_unreadable_security_cases() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let case = fixture.incident("resolved", "P2").await;
        alert_incidents::mark_security_case(&fixture.org, &case.id)
            .await
            .unwrap();
        grant(&fixture.actor, &[]);
        let (status, body) = with_incidents_v2(
            true,
            fixture.call(
                Method::POST,
                "/archive",
                json!({"ids": [&case.id, "missing"]}),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["results"],
            json!([
                {"id": case.id, "status": "error", "code": "not_found"},
                {"id": "missing", "status": "error", "code": "not_found"},
            ])
        );
    }

    #[tokio::test]
    async fn s69_bulk_archive_preserves_other_results_on_storage_failure() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let first = fixture.incident("resolved", "P2").await;
        let blocked = fixture.incident("resolved", "P2").await;
        let last = fixture.incident("resolved", "P2").await;
        let constraint = format!("s69_block_{}", blocked.id);
        let db = infra::db::get_orm_client_rw().await;
        db.execute_unprepared(&format!(
            "ALTER TABLE incident_events ADD CONSTRAINT {constraint} \
             CHECK (incident_id <> '{}') NOT VALID",
            blocked.id,
        ))
        .await
        .unwrap();
        let (status, body) = with_incidents_v2(
            true,
            fixture.call(
                Method::POST,
                "/archive",
                json!({"ids": [&first.id, &blocked.id, &last.id]}),
            ),
        )
        .await;
        db.execute_unprepared(&format!(
            "ALTER TABLE incident_events DROP CONSTRAINT {constraint}"
        ))
        .await
        .unwrap();

        assert_eq!(status, StatusCode::OK, "{body}");
        let results = body["results"].as_array().unwrap();
        assert_eq!(results.len(), 3);
        assert_eq!(
            results[1],
            json!({"id": blocked.id, "status": "error", "code": "error"}),
        );
        for (row, result) in [(&first, &results[0]), (&last, &results[2])] {
            let stored = alert_incidents::get_rw(&fixture.org, &row.id)
                .await
                .unwrap()
                .unwrap();
            let archived_at = stored.archived_at.unwrap();
            assert_eq!(
                *result,
                json!({"id": row.id, "status": "archived", "archived_at": archived_at}),
            );
        }
        let blocked = alert_incidents::get_rw(&fixture.org, &blocked.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(blocked.archived_at, None);
    }

    #[tokio::test]
    async fn s69_bulk_archive_rejects_empty_and_over_limit() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        with_incidents_v2(true, async {
            for ids in [vec![], vec!["same-id"; 101]] {
                let (status, body) = fixture
                    .call(Method::POST, "/archive", json!({"ids": ids}))
                    .await;
                assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            }
        })
        .await;
    }

    #[tokio::test]
    async fn s69_list_excludes_archived_from_rows_and_counts() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        with_incidents_v2(true, async {
            let active = fixture.incident("open", "P2").await;
            let resolved = fixture.incident("resolved", "P3").await;
            let archived = fixture.incident("resolved", "P1").await;
            fixture.archive(&archived.id).await;

            let body = fixture.list("?view_counts=true").await;
            let incidents = body["incidents"].as_array().unwrap();
            assert_eq!(incidents.len(), 2);
            assert!(incidents.iter().any(|row| row["id"] == active.id));
            assert!(incidents.iter().any(|row| row["id"] == resolved.id));
            assert!(incidents.iter().all(|row| row.get("archived_at").is_none()));
            assert_eq!(body["total"], 2);
            assert_eq!(
                body["counts_by_severity"],
                json!({"P1":0,"P2":1,"P3":1,"P4":0})
            );
            assert_eq!(body["view_counts"]["all"], 2);
            assert_eq!(body["view_counts"]["needs_response"], 1);
            assert_eq!(body["view_counts"]["assigned_to_me"], 0);
            assert_eq!(body["view_counts"]["my_team"], 0);
            assert_eq!(body["view_counts"]["archived"], 1);
            let (status, stats) = fixture.call(Method::GET, "/stats", Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{stats}");
            assert_eq!(stats["open_incidents"], 1);

            let number = archived.number.unwrap();
            let exact = fixture.list(&format!("?q=INC-{number}")).await;
            assert_eq!(exact["total"], 0);
            assert_eq!(exact["incidents"], json!([]));
        })
        .await;
    }

    #[tokio::test]
    async fn s69_list_archived_only_and_include() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        with_incidents_v2(true, async {
            let active = fixture.incident("open", "P2").await;
            let archived = fixture.incident("resolved", "P1").await;
            let archived_case = fixture.incident("resolved", "P1").await;
            alert_incidents::mark_security_case(&fixture.org, &archived_case.id)
                .await
                .unwrap();
            fixture.archive(&archived.id).await;
            fixture.archive(&archived_case.id).await;
            grant(&fixture.actor, &[]);

            let number = archived.number.unwrap();
            let only = fixture
                .list(&format!(
                    "?archived=only&severity=P1&q=INC-{number}&view_counts=true"
                ))
                .await;
            assert_eq!(only["total"], 1);
            assert_eq!(only["incidents"][0]["id"], archived.id);
            assert!(only["incidents"][0]["archived_at"].is_i64());
            assert_eq!(only["view_counts"]["archived"], 1);
            assert_eq!(only["view_counts"]["all"], 1);

            let include = fixture.list("?archived=include&view_counts=true").await;
            assert_eq!(include["total"], 2);
            let incidents = include["incidents"].as_array().unwrap();
            assert!(incidents.iter().any(|row| row["id"] == active.id));
            assert!(incidents.iter().any(|row| row["id"] == archived.id));
            assert_eq!(include["view_counts"]["archived"], 1);
            assert_eq!(include["view_counts"]["all"], 1);

            let (status, body) = fixture
                .call(Method::GET, "?archived=invalid", Value::Null)
                .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

            let (status, body) = fixture
                .call(
                    Method::POST,
                    &format!("/{}/restore", archived.id),
                    Value::Null,
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let only = fixture.list("?archived=only&view_counts=true").await;
            assert_eq!(only["total"], 0);
            assert_eq!(only["view_counts"]["archived"], 0);
            let default = fixture.list("?view_counts=true").await;
            assert_eq!(default["total"], 2);
            assert_eq!(default["view_counts"]["all"], 2);
        })
        .await;

        let off = with_incidents_v2(false, fixture.list("?archived=invalid")).await;
        assert_eq!(off["total"], 2);
        assert!(off.get("view_counts").is_none());
    }

    #[tokio::test]
    async fn s69_get_by_id_returns_archive_fields() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let row = fixture.incident("resolved", "P2").await;
        let archived = with_incidents_v2(true, fixture.archive(&row.id)).await;
        let (status, body) = with_incidents_v2(
            true,
            fixture.call(Method::GET, &format!("/{}", row.id), Value::Null),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["archived_at"], archived["archived_at"]);
        assert_eq!(body["archived_by"], fixture.actor);
    }

    #[tokio::test]
    async fn s69_reopen_archived_is_refused() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let row = fixture.incident("resolved", "P2").await;
        with_incidents_v2(true, async {
            fixture.archive(&row.id).await;
            let (status, body) = fixture
                .call(
                    Method::PATCH,
                    &format!("/{}/update", row.id),
                    json!({"status":"open"}),
                )
                .await;
            assert_eq!(status, StatusCode::CONFLICT, "{body}");
            assert_eq!(body["code"], "archived");
            let stored = alert_incidents::get_rw(&fixture.org, &row.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(stored.status, "resolved");
            assert!(stored.archived_at.is_some());
        })
        .await;
    }

    #[tokio::test]
    async fn s69_security_bulk_reopen_reports_an_archived_case() {
        use crate::request::security::triage::bulk_update;

        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let case = fixture.incident("resolved", "P2").await;
        alert_incidents::mark_security_case(&fixture.org, &case.id)
            .await
            .unwrap();
        with_incidents_v2(true, async {
            fixture.archive(&case.id).await;
            let app = Router::new().route("/api/{org}/security/cases/bulk", post(bulk_update));
            let (status, body) = send(
                app,
                Method::POST,
                &format!("/api/{}/security/cases/bulk", fixture.org),
                &fixture.actor,
                json!({"ids":[case.id], "action":"status", "status":"open"}),
            )
            .await;
            assert_eq!(status, StatusCode::CONFLICT, "{body}");
            assert_eq!(body["code"], "archived");
            assert_eq!(body["results"][0]["outcome"], "failed");
        })
        .await;
    }

    #[tokio::test]
    async fn s69_merge_http_refuses_an_archived_source_or_target() {
        use crate::request::security::triage::merge_cases;

        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let archived = fixture.incident("resolved", "P2").await;
        let active = fixture.incident("open", "P2").await;
        for id in [&archived.id, &active.id] {
            alert_incidents::mark_security_case(&fixture.org, id)
                .await
                .unwrap();
        }
        with_incidents_v2(true, async {
            fixture.archive(&archived.id).await;
            for (target, source) in [(&active.id, &archived.id), (&archived.id, &active.id)] {
                let app = Router::new().route("/api/{org}/security/cases/merge", post(merge_cases));
                let (status, body) = send(
                    app,
                    Method::POST,
                    &format!("/api/{}/security/cases/merge", fixture.org),
                    &fixture.actor,
                    json!({"target_id":target, "source_ids":[source]}),
                )
                .await;
                assert_eq!(status, StatusCode::CONFLICT, "{body}");
                assert_eq!(body["code"], "archived");
            }
        })
        .await;
    }

    #[tokio::test]
    async fn s69_archive_needs_delete_permission() {
        let Some(fixture) = Fixture::new().await else {
            return;
        };
        let row = fixture.incident("resolved", "P2").await;
        let user = format!("unknown-{}", fixture.actor);
        let archive_uri = format!(
            "/api/v2/{}/alerts/incidents/{}/archive",
            fixture.org, row.id
        );
        let restore_uri = format!(
            "/api/v2/{}/alerts/incidents/{}/restore",
            fixture.org, row.id
        );
        let bulk_uri = format!("/api/v2/{}/alerts/incidents/archive", fixture.org);
        with_incidents_v2(true, async {
            for (uri, body) in [
                (&archive_uri, Value::Null),
                (&restore_uri, Value::Null),
                (&bulk_uri, json!({"ids":[&row.id]})),
            ] {
                let (status, body) = send(routes(), Method::POST, uri, &user, body).await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
            }
            assert!(
                alert_incidents::get_rw(&fixture.org, &row.id)
                    .await
                    .unwrap()
                    .unwrap()
                    .archived_at
                    .is_none()
            );
            fixture.archive(&row.id).await;
        })
        .await;
    }
}

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode},
    routing::post,
};
use serde_json::Value;
#[cfg(feature = "enterprise")]
use serde_json::json;
use tower::ServiceExt;

use super::*;

fn routes() -> Router {
    Router::new()
        .route("/api/v2/{org}/alerts/incidents/archive", post(bulk_archive))
        .route("/api/v2/{org}/alerts/incidents/{id}/archive", post(archive))
        .route("/api/v2/{org}/alerts/incidents/{id}/restore", post(restore))
}

async fn send(
    app: Router,
    method: Method,
    uri: &str,
    actor: &str,
    body: Value,
) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header("user_id", actor)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.oneshot(request).await.unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap())
}

#[tokio::test]
async fn s69_routes_409_when_v2_disabled() {
    let check = async {
        for suffix in ["/incident/archive", "/incident/restore", "/archive"] {
            let (status, body) = send(
                routes(),
                Method::POST,
                &format!("/api/v2/acme/alerts/incidents{suffix}"),
                "caller@example.com",
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::CONFLICT, "{body}");
            assert_eq!(body["code"], "v2_disabled");
        }
    };
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::common::config::with_incidents_v2(false, check).await;
    #[cfg(not(feature = "enterprise"))]
    check.await;
}
