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

use std::time::Duration;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode},
    routing::{get, patch, post},
};
use common::meta::incidents_v2::INCIDENTS_V2_OFF_MESSAGE;
use config::{
    meta::{
        alerts::{
            housekeeping::HousekeepingKind,
            incidents::{IncidentEvent, IncidentEventType, InferredBy, LinkKind, LinkState},
            recovery::transitions::CheckState,
            state::ROLLUP_GROUP_KEY,
        },
        triggers::TriggerModule,
        user::UserRole,
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    race::Barriers,
    scheduler,
    table::{
        alert_incidents::{self, FirstAlert, Joining, Linked},
        alert_states,
        entity::{
            alert_incidents::{ActiveModel, Model},
            alert_states::ActiveModel as AlertState,
            incident_recovery_checks::Model as Check,
        },
        incident_events, incident_links, incident_recovery_checks,
        org_users::OrgUserRecord,
    },
};
use o2_enterprise::enterprise::common::config::with_incidents_v2;
use sea_orm::{ActiveModelTrait, Set, TransactionTrait};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::{merge, split, unmerge};
use crate::request::{
    alerts::{incident_insights, incident_links as links, incidents},
    security::tests::{grant, meta_store},
};

const BEFORE_MOVE_LOCKS: &str = "alert_incidents.s42_before_move_locks";
const AFTER_FIRST_MERGE_LOCK: &str = "alert_incidents.s42_after_first_merge_lock";
const BEFORE_UNMERGE_LOCKS: &str = "alert_incidents.s42_before_unmerge_locks";

struct Fixture {
    org: String,
    actor: String,
    at: i64,
}

impl Fixture {
    async fn postgres() -> Option<Self> {
        if std::env::var("ZO_META_STORE").as_deref() != Ok("postgres") {
            eprintln!("skipped: set ZO_META_STORE=postgres for s42 database tests");
            return None;
        }
        meta_store().await;
        let org = format!("s42-{}", config::ider::uuid());
        let actor = format!("{org}@example.test");
        common::infra::config::ORG_USERS.insert(
            format!("{}/{actor}", config::DEFAULT_ORG),
            OrgUserRecord::new(config::DEFAULT_ORG, &actor, UserRole::Root, "token", None),
        );
        grant(&actor, &["GET", "PUT"]);
        Some(Self {
            org,
            actor,
            at: now_micros(),
        })
    }

    async fn incident(&self, severity: &str) -> String {
        alert_incidents::create(
            &self.org,
            severity,
            json!({"service": "checkout"}),
            "AlertId",
            self.at,
            Some("Checkout".to_owned()),
        )
        .await
        .unwrap()
        .id
    }

    async fn pair(&self) -> (String, String) {
        let source = self.incident("P1").await;
        let target = self.incident("P3").await;
        self.fire(&source, "errors", 0, "P1").await;
        self.fire(&target, "latency", 1, "P3").await;
        (source, target)
    }

    async fn fire(&self, incident: &str, alert: &str, offset: i64, severity: &str) {
        let firing = FirstAlert {
            alert_id: alert,
            alert_name: alert,
            alert_kind: "internal",
            correlation_reason: "alert_id",
            labels: None,
            severity: Some(severity),
        };
        assert!(matches!(
            alert_incidents::add_firing_once(&self.org, incident, &firing, self.at + offset)
                .await
                .unwrap(),
            Joining::Joined { .. }
        ));
    }

    async fn row(&self, id: &str) -> Model {
        alert_incidents::get_rw(&self.org, id)
            .await
            .unwrap()
            .unwrap()
    }

    async fn owner(&self, id: &str, team: &str) {
        alert_incidents::set_owner_team_if_unset(&self.org, id, team)
            .await
            .unwrap();
    }

    async fn resolve(&self, id: &str) {
        alert_incidents::update_status_by(&self.org, id, "resolved", &self.actor)
            .await
            .unwrap();
    }

    async fn firing_keys(&self, id: &str) -> Vec<(String, i64)> {
        let mut keys: Vec<_> = alert_incidents::get_incident_alerts_rw(id)
            .await
            .unwrap()
            .into_iter()
            .map(|row| (row.alert_id, row.alert_fired_at))
            .collect();
        keys.sort();
        keys
    }

    async fn events(&self, id: &str) -> Vec<IncidentEvent> {
        incident_events::get_rw(&self.org, id).await.unwrap()
    }

    async fn call(&self, method: Method, suffix: &str, body: Value) -> (StatusCode, Value) {
        let app = Router::new()
            .route("/api/v2/{org}/alerts/incidents/{id}/merge", post(merge))
            .route("/api/v2/{org}/alerts/incidents/{id}/unmerge", post(unmerge))
            .route("/api/v2/{org}/alerts/incidents/{id}/split", post(split))
            .route(
                "/api/v2/{org}/alerts/incidents/{id}/events",
                get(incidents::get_incident_events),
            )
            .route("/api/v2/{org}/alerts/incidents/{id}/links", get(links::get))
            .route(
                "/api/v2/{org}/alerts/incidents/insights",
                get(incident_insights::get),
            )
            .route(
                "/api/v2/{org}/alerts/incidents/{id}/update",
                patch(incidents::update_incident),
            );
        let request = Request::builder()
            .method(method)
            .uri(format!("/api/v2/{}/alerts/incidents{suffix}", self.org))
            .header("user_id", self.actor.as_str())
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        let status = response.status();
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    async fn merge(&self, source: &str, target: &str) -> (StatusCode, Value) {
        self.call(
            Method::POST,
            &format!("/{source}/merge"),
            json!({"into": target}),
        )
        .await
    }

    async fn split(&self, source: &str, alerts: &[&str]) -> (StatusCode, Value) {
        self.call(
            Method::POST,
            &format!("/{source}/split"),
            json!({"alert_ids": alerts, "title": "Split incident"}),
        )
        .await
    }

    async fn fix(&self, id: &str, states: &[CheckState]) -> String {
        let attempt = config::ider::generate();
        let mut row = ActiveModel::from(self.row(id).await);
        let txn = get_orm_client_rw().await.begin().await.unwrap();
        row.fix_attempt_id = Set(Some(attempt.clone()));
        row.fix_applied_at = Set(Some(self.at));
        row.fix_applied_by = Set(Some(self.actor.clone()));
        row.recovery_due_at = Set(Some(self.at + 90_000_000));
        row.update(&txn).await.unwrap();
        incident_events::append_in(
            &txn,
            &self.org,
            id,
            IncidentEvent {
                timestamp: self.at,
                seq: 0,
                event_type: IncidentEventType::FixApplied {
                    transition_id: None,
                    attempt_id: attempt.clone(),
                    summary: "Rolled back checkout".to_owned(),
                    kind: "rollback".to_owned(),
                    option_key: None,
                    command: None,
                    source_ref: None,
                    observed_ref: None,
                    watch_refused: None,
                    provenance: None,
                    omitted_signals: Vec::new(),
                    watch_cap: None,
                    watch_limit: None,
                    actor: self.actor.clone(),
                },
            },
        )
        .await
        .unwrap();
        for state in states {
            let row = Check {
                id: config::ider::generate(),
                org_id: self.org.clone(),
                incident_id: id.to_owned(),
                attempt_id: attempt.clone(),
                source: "alert".to_owned(),
                target: "{}".to_owned(),
                measure: "{}".to_owned(),
                comparator: "<".to_owned(),
                state: state.as_str().to_owned(),
                trigger_at: self.at,
                effect_from_at: self.at,
                deadline_at: self.at + 90_000_000,
                recent_samples: "[]".to_owned(),
                created_by: self.actor.clone(),
                generation: 3,
                created_at: self.at,
                ..Default::default()
            };
            incident_recovery_checks::insert_in(&txn, row, self.at)
                .await
                .unwrap();
        }
        txn.commit().await.unwrap();
        attempt
    }

    async fn checks(&self, id: &str) -> Vec<Check> {
        incident_recovery_checks::list(get_orm_client_rw().await, &self.org, id)
            .await
            .unwrap()
    }
}

async fn assert_move_events(fixture: &Fixture, source: &str, target: &str, tag: &str) {
    let mut transition = None;
    for id in [source, target] {
        let events: Vec<_> = fixture
            .events(id)
            .await
            .into_iter()
            .map(|event| serde_json::to_value(event).unwrap())
            .filter(|event| event["type"] == tag)
            .collect();
        assert_eq!(events.len(), 1, "{events:?}");
        let data = &events[0]["data"];
        assert_eq!(data["source"], source);
        assert_eq!(data["target"], target);
        assert_eq!(data["actor"], fixture.actor);
        let id = data["transition_id"].as_str().unwrap();
        assert!(!id.is_empty());
        let previous = transition.replace(id.to_owned());
        if let Some(previous) = previous {
            assert_eq!(previous, id);
        }
    }
    let transition = transition.unwrap();
    let key = HousekeepingKind::Notify(target.to_owned(), transition.to_owned()).key();
    let trigger = scheduler::get(&fixture.org, TriggerModule::IncidentHousekeeping, &key)
        .await
        .unwrap();
    let data: Value = serde_json::from_str(&trigger.data).unwrap();
    assert_eq!(
        data,
        json!({
            "type": tag,
            "data": {"source": source, "target": target, "actor": fixture.actor, "transition_id": transition},
        }),
    );
}

fn expect_status(reply: (StatusCode, Value), expected: StatusCode) -> Value {
    let (status, body) = reply;
    assert_eq!(status, expected, "{body}");
    body
}

fn expect_v2_off(reply: (StatusCode, Value)) {
    assert_eq!(
        expect_status(reply, StatusCode::CONFLICT),
        json!({"code": 409, "message": INCIDENTS_V2_OFF_MESSAGE}),
    );
}

#[tokio::test]
async fn s42_inverse_merges_one_survives() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (a, b) = fixture.pair().await;
        let barriers = Barriers::new();
        barriers
            .arm(BEFORE_MOVE_LOCKS, 2)
            .arm(AFTER_FIRST_MERGE_LOCK, 2);
        let (forward, reverse, ()) = tokio::time::timeout(Duration::from_secs(60), async {
            tokio::join!(
                barriers.run(fixture.merge(&a, &b)),
                barriers.run(fixture.merge(&b, &a)),
                barriers.wait(AFTER_FIRST_MERGE_LOCK),
            )
        })
        .await
        .expect("inverse merges deadlocked");
        barriers.assert_all_met();

        let (source, target, won, lost) = if forward.0 == StatusCode::OK {
            (&a, &b, forward, reverse)
        } else {
            (&b, &a, reverse, forward)
        };
        assert_eq!(
            expect_status(won, StatusCode::OK),
            json!({"into": target, "moved_alerts": 1}),
        );
        expect_status(lost, StatusCode::CONFLICT);
        let merged = fixture.row(source).await;
        assert_eq!(merged.status, "resolved");
        assert_eq!(merged.merged_into_id.as_deref(), Some(target.as_str()));
        assert_eq!(merged.resolved_by.as_deref(), Some(fixture.actor.as_str()));
        let survivor = fixture.row(target).await;
        assert_eq!(survivor.status, "open");
        assert_eq!(survivor.merged_into_id, None);
        assert_eq!(survivor.severity, "P1");
        assert_move_events(&fixture, source, target, "Merged").await;
    })
    .await;
}

#[tokio::test]
async fn s42_unmerge_moves_only_recorded_firings() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        for id in [&source, &target] {
            fixture.owner(id, "checkout-team").await;
        }
        let response = expect_status(fixture.merge(&source, &target).await, StatusCode::OK);
        assert_eq!(response["notified_teams"], json!(["checkout-team"]));
        fixture.fire(&target, "errors", 2, "P2").await;

        let db = get_orm_client_rw().await;
        let links = incident_links::list_for(db, &fixture.org, &source)
            .await
            .unwrap();
        let merged = links
            .iter()
            .find(|link| link.kind == LinkKind::MergedInto)
            .unwrap();
        assert_eq!(merged.state, LinkState::Confirmed);
        assert_eq!(merged.related_incident_id, target);
        assert_eq!(merged.source, "human");
        let merge_record = merged.merge_record.as_ref().unwrap();
        assert_eq!(merge_record["notified_teams"], response["notified_teams"]);
        assert_eq!(merge_record["firing_keys"], json!([["errors", fixture.at]]));
        assert_eq!(
            merge_record["inserted_rows"],
            json!([[target, "errors", fixture.at]]),
        );

        let reply = fixture
            .call(
                Method::POST,
                &format!("/{target}/unmerge?source={source}"),
                Value::Null,
            )
            .await;
        assert_eq!(
            expect_status(reply, StatusCode::OK),
            json!({"restored_id": source})
        );
        assert_eq!(
            fixture.firing_keys(&source).await,
            [("errors".to_owned(), fixture.at)]
        );
        assert_eq!(
            fixture.firing_keys(&target).await,
            [
                ("errors".to_owned(), fixture.at + 2),
                ("latency".to_owned(), fixture.at + 1),
            ]
        );
        let restored = fixture.row(&source).await;
        assert_eq!(restored.status, "open");
        assert_eq!(restored.merged_into_id, None);
        assert_eq!(restored.owner_team_id.as_deref(), Some("checkout-team"));
        assert_eq!(restored.severity, "P1");
        assert_eq!(restored.reopen_count, 1);
        let links = incident_links::list_for(db, &fixture.org, &source)
            .await
            .unwrap();
        assert!(
            links
                .iter()
                .any(|link| link.id == merged.id && link.state == LinkState::Undone)
        );
        assert_move_events(&fixture, &source, &target, "Unmerged").await;
    })
    .await;
}

#[tokio::test]
async fn s42_unmerge_redirects_only_episodes_whose_firings_all_move_back() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        let split_episode = config::ider::generate();
        let restored_episode = config::ider::generate();
        let db = get_orm_client_rw().await;
        for (alert, offset) in [(&split_episode, 2), (&restored_episode, 3)] {
            fixture.fire(&source, alert, offset, "P1").await;
            AlertState {
                alert_id: Set(alert.clone()),
                group_key: Set(ROLLUP_GROUP_KEY.to_owned()),
                episode_id: Set(Some(config::ider::generate())),
                episode_opened_at: Set(Some(fixture.at + offset)),
                episode_incident_id: Set(Some(source.clone())),
                ..Default::default()
            }
            .insert(db)
            .await
            .unwrap();
        }
        expect_status(fixture.merge(&source, &target).await, StatusCode::OK);
        for alert in [&split_episode, &restored_episode] {
            let state = alert_states::get_with(db, alert, ROLLUP_GROUP_KEY)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(state.episode_incident_id.as_deref(), Some(target.as_str()));
        }
        fixture.fire(&target, &split_episode, 4, "P1").await;
        expect_status(
            fixture
                .call(Method::POST, &format!("/{source}/unmerge"), Value::Null)
                .await,
            StatusCode::OK,
        );
        for (alert, incident) in [(&split_episode, &target), (&restored_episode, &source)] {
            let state = alert_states::get_with(db, alert, ROLLUP_GROUP_KEY)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                state.episode_incident_id.as_deref(),
                Some(incident.as_str())
            );
        }
    })
    .await;
}

#[tokio::test]
async fn s42_delayed_unmerge_cannot_undo_a_newer_merge() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        expect_status(fixture.merge(&source, &target).await, StatusCode::OK);

        let via_source = format!("/{source}/unmerge");
        let via_target = format!("/{target}/unmerge?source={source}");
        let barriers = Barriers::new().with_timeout(Duration::from_secs(60));
        barriers.arm(BEFORE_UNMERGE_LOCKS, 3);
        let replace_merge = async {
            while barriers.arrived(BEFORE_UNMERGE_LOCKS) < 2 {
                tokio::task::yield_now().await;
            }
            expect_status(
                fixture.call(Method::POST, &via_source, Value::Null).await,
                StatusCode::OK,
            );
            expect_status(fixture.merge(&source, &target).await, StatusCode::OK);
            barriers.wait(BEFORE_UNMERGE_LOCKS).await;
        };
        let (stale_source, stale_target, ()) =
            tokio::time::timeout(Duration::from_secs(60), async {
                tokio::join!(
                    barriers.run(fixture.call(Method::POST, &via_source, Value::Null)),
                    barriers.run(fixture.call(Method::POST, &via_target, Value::Null)),
                    replace_merge,
                )
            })
            .await
            .expect("delayed unmerge race did not complete");
        barriers.assert_all_met();
        expect_status(stale_source, StatusCode::CONFLICT);
        expect_status(stale_target, StatusCode::CONFLICT);
        let row = fixture.row(&source).await;
        assert_eq!(row.merged_into_id.as_deref(), Some(target.as_str()));
        assert_eq!(row.reopen_count, 1);
        assert!(fixture.firing_keys(&source).await.is_empty());
    })
    .await;
}

#[tokio::test]
async fn s42_merge_and_split_of_same_alert_only_one_wins() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        fixture.fire(&source, "storage", 2, "P2").await;
        let barriers = Barriers::new();
        barriers.arm(BEFORE_MOVE_LOCKS, 2);
        let (merged, split) = tokio::join!(
            barriers.run(fixture.merge(&source, &target)),
            barriers.run(fixture.split(&source, &["errors"])),
        );
        barriers.assert_all_met();

        if merged.0 == StatusCode::OK {
            assert_eq!(expect_status(merged, StatusCode::OK)["moved_alerts"], 2);
            expect_status(split, StatusCode::CONFLICT);
            assert_eq!(
                fixture.row(&source).await.merged_into_id.as_deref(),
                Some(target.as_str())
            );
            assert!(fixture.firing_keys(&source).await.is_empty());
            assert_eq!(fixture.firing_keys(&target).await.len(), 3);
        } else {
            expect_status(merged, StatusCode::CONFLICT);
            let body = expect_status(split, StatusCode::OK);
            let child = body["new_incident_id"].as_str().unwrap();
            assert_eq!(fixture.row(&source).await.merged_into_id, None);
            assert_eq!(
                fixture.firing_keys(child).await,
                [("errors".to_owned(), fixture.at)]
            );
            assert_eq!(
                fixture.firing_keys(&source).await,
                [("storage".to_owned(), fixture.at + 2)]
            );
            assert_eq!(
                fixture.firing_keys(&target).await,
                [("latency".to_owned(), fixture.at + 1)]
            );
        }
    })
    .await;
}

#[tokio::test]
async fn s42_merge_cancels_source_checks_when_both_have_attempts() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        let superseded = fixture
            .fix(&source, &[CheckState::Checking, CheckState::Held])
            .await;
        let survivor = fixture.fix(&target, &[CheckState::Checking]).await;
        let target_checks = fixture.checks(&target).await;

        expect_status(fixture.merge(&source, &target).await, StatusCode::OK);
        assert_eq!(
            fixture.row(&target).await.fix_attempt_id.as_deref(),
            Some(survivor.as_str())
        );
        assert_eq!(fixture.checks(&target).await, target_checks);
        let cancelled = fixture.checks(&source).await;
        assert_eq!(cancelled.len(), 2);
        for check in cancelled {
            assert_eq!(check.attempt_id, superseded);
            assert_eq!(check.state, CheckState::Cancelled.as_str());
            assert_eq!(check.generation, 4);
        }
        for id in [&source, &target] {
            assert!(fixture.events(id).await.iter().any(|event| {
                matches!(
                    &event.event_type,
                    IncidentEventType::FixSuperseded { attempt_id, superseded_attempt_id, .. }
                        if attempt_id == &survivor && superseded_attempt_id == &superseded
                )
            }));
        }
    })
    .await;
}

#[tokio::test]
async fn s42_merge_moves_the_only_fix_attempt_and_its_live_checks() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        let attempt = fixture
            .fix(&source, &[CheckState::Checking, CheckState::Soaking])
            .await;
        let checks = fixture.checks(&source).await;

        expect_status(fixture.merge(&source, &target).await, StatusCode::OK);
        let survivor = fixture.row(&target).await;
        assert_eq!(survivor.fix_attempt_id.as_deref(), Some(attempt.as_str()));
        assert_eq!(survivor.fix_applied_at, Some(fixture.at));
        assert_eq!(
            survivor.fix_applied_by.as_deref(),
            Some(fixture.actor.as_str())
        );
        assert_eq!(fixture.row(&source).await.fix_attempt_id, None);
        assert!(fixture.checks(&source).await.is_empty());
        for id in [&source, &target] {
            assert!(fixture.events(id).await.iter().any(|event| {
                matches!(
                    &event.event_type,
                    IncidentEventType::FixApplied { attempt_id, .. } if attempt_id == &attempt
                )
            }));
        }
        let moved = fixture.checks(&target).await;
        assert_eq!(moved.len(), checks.len());
        for (moved, original) in moved.iter().zip(checks) {
            assert_eq!(moved.id, original.id);
            assert_eq!(moved.attempt_id, original.attempt_id);
            assert_eq!(moved.incident_id, target);
            assert_eq!(moved.state, original.state);
        }
    })
    .await;
}

#[tokio::test]
async fn s42_merge_requires_cross_team_confirmation() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        fixture.owner(&source, "source-team").await;
        fixture.owner(&target, "target-team").await;

        let body = expect_status(fixture.merge(&source, &target).await, StatusCode::CONFLICT);
        assert_eq!(body, json!({"teams": ["source-team", "target-team"]}));
        assert_eq!(fixture.row(&source).await.merged_into_id, None);

        let reply = fixture
            .call(
                Method::POST,
                &format!("/{source}/merge"),
                json!({"into": target, "confirm_cross_team": true}),
            )
            .await;
        expect_status(reply, StatusCode::OK);
        assert_eq!(
            fixture.row(&target).await.owner_team_id.as_deref(),
            Some("target-team"),
        );
        let reply = fixture
            .call(Method::POST, &format!("/{source}/unmerge"), Value::Null)
            .await;
        assert_eq!(
            expect_status(reply, StatusCode::OK),
            json!({"restored_id": source})
        );
        assert_eq!(
            fixture.row(&source).await.owner_team_id.as_deref(),
            Some("source-team"),
        );
    })
    .await;
}

#[tokio::test]
async fn s42_merge_refuses_both_directions_across_the_case_boundary() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (regular, case) = fixture.pair().await;
        alert_incidents::mark_security_case(&fixture.org, &case)
            .await
            .unwrap();
        for (source, target) in [(&case, &regular), (&regular, &case)] {
            expect_status(fixture.merge(source, target).await, StatusCode::FORBIDDEN);
            assert_eq!(fixture.row(source).await.merged_into_id, None);
        }
    })
    .await;
}

#[tokio::test]
async fn s42_moves_refuse_resolved_incidents() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        let closed = fixture.incident("P3").await;
        fixture.fire(&closed, "cache", 2, "P3").await;
        fixture.fire(&closed, "disk", 3, "P3").await;
        fixture.resolve(&closed).await;
        for (from, into) in [(&source, &closed), (&closed, &target)] {
            expect_status(fixture.merge(from, into).await, StatusCode::CONFLICT);
        }
        expect_status(
            fixture.split(&closed, &["cache"]).await,
            StatusCode::CONFLICT,
        );

        expect_status(fixture.merge(&source, &target).await, StatusCode::OK);
        fixture.resolve(&target).await;
        let reply = fixture
            .call(Method::POST, &format!("/{source}/unmerge"), Value::Null)
            .await;
        expect_status(reply, StatusCode::CONFLICT);
        assert_eq!(
            fixture.row(&source).await.merged_into_id.as_deref(),
            Some(target.as_str())
        );
    })
    .await;
}

#[tokio::test]
async fn s42_moves_refuse_archived_incidents() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        let archived = fixture.incident("P3").await;
        fixture.fire(&archived, "cache", 2, "P3").await;
        fixture.fire(&archived, "disk", 3, "P3").await;
        fixture.resolve(&archived).await;
        alert_incidents::archive(&fixture.org, &archived, &fixture.actor)
            .await
            .unwrap();
        for (from, into) in [(&source, &archived), (&archived, &target)] {
            expect_status(fixture.merge(from, into).await, StatusCode::CONFLICT);
        }
        expect_status(
            fixture.split(&archived, &["cache"]).await,
            StatusCode::CONFLICT,
        );

        expect_status(fixture.merge(&source, &target).await, StatusCode::OK);
        alert_incidents::archive(&fixture.org, &source, &fixture.actor)
            .await
            .unwrap();
        let reply = fixture
            .call(Method::POST, &format!("/{source}/unmerge"), Value::Null)
            .await;
        expect_status(reply, StatusCode::CONFLICT);
        assert_eq!(
            fixture.row(&source).await.merged_into_id.as_deref(),
            Some(target.as_str())
        );
    })
    .await;
}

#[tokio::test]
async fn s42_live_reopen_refuses_merged_away_incident() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        expect_status(fixture.merge(&source, &target).await, StatusCode::OK);
        let before = fixture.row(&source).await;
        let reply = fixture
            .call(
                Method::PATCH,
                &format!("/{source}/update"),
                json!({"status": "open"}),
            )
            .await;
        expect_status(reply, StatusCode::CONFLICT);
        assert_eq!(fixture.row(&source).await, before);
        assert!(
            !fixture
                .events(&source)
                .await
                .iter()
                .any(|event| { matches!(&event.event_type, IncidentEventType::Reopened { .. }) })
        );
    })
    .await;
}

#[tokio::test]
async fn s42_split_moves_multiple_alerts_into_one_new_incident() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let source = fixture.incident("P1").await;
        fixture.owner(&source, "checkout-team").await;
        fixture.fire(&source, "errors", 0, "P1").await;
        fixture.fire(&source, "storage", 1, "P3").await;
        fixture.fire(&source, "storage", 2, "P3").await;
        fixture.fire(&source, "latency", 3, "P2").await;

        expect_status(fixture.split(&source, &["storage", "stranger"]).await, StatusCode::BAD_REQUEST);
        expect_status(
            fixture.split(&source, &["errors", "storage", "latency"]).await,
            StatusCode::CONFLICT,
        );
        let body = expect_status(fixture.split(&source, &["storage", "latency"]).await, StatusCode::OK);
        let child_id = body["new_incident_id"].as_str().unwrap();
        assert_eq!(
            fixture.firing_keys(child_id).await,
            [
                ("latency".to_owned(), fixture.at + 3),
                ("storage".to_owned(), fixture.at + 1),
                ("storage".to_owned(), fixture.at + 2),
            ],
        );
        assert_eq!(
            fixture.firing_keys(&source).await,
            [("errors".to_owned(), fixture.at)],
        );
        let child = fixture.row(child_id).await;
        assert_eq!(child.title.as_deref(), Some("Split incident"));
        assert_eq!(child.severity, "P2");
        assert_eq!(child.owner_team_id.as_deref(), Some("checkout-team"));
        assert!(child.assigned_to.is_none());
        let events = fixture.events(child_id).await;
        assert!(events.iter().any(|event| {
            matches!(
                &event.event_type,
                IncidentEventType::SplitFrom { from_incident_id, inferred_by: InferredBy::Person, actor: Some(actor), .. }
                    if from_incident_id == &source && actor == &fixture.actor
            )
        }));
        let links = incident_links::list_for(get_orm_client_rw().await, &fixture.org, child_id)
            .await
            .unwrap();
        assert!(links.iter().any(|link| {
            link.kind == LinkKind::SplitFrom
                && link.state == LinkState::Confirmed
                && link.other_incident(child_id) == source
        }));
        for alert in ["storage", "latency"] {
            let firing = FirstAlert {
                alert_id: alert,
                alert_name: alert,
                alert_kind: "internal",
                correlation_reason: "service_discovery",
                labels: None,
                severity: None,
            };
            let joined = alert_incidents::add_labelled_alert_to_incident(
                &source,
                &firing,
                fixture.at + 4,
            )
            .await
            .unwrap();
            assert!(matches!(joined, Linked::Separated));
        }
        assert_eq!(
            fixture.firing_keys(&source).await,
            [("errors".to_owned(), fixture.at)],
        );
    })
    .await;
}

#[tokio::test]
async fn s42_reclassified_case_move_history_requires_security_read() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    with_incidents_v2(true, async {
        let (source, target) = fixture.pair().await;
        expect_status(fixture.merge(&source, &target).await, StatusCode::OK);
        expect_status(
            fixture
                .call(Method::POST, &format!("/{source}/unmerge"), Value::Null)
                .await,
            StatusCode::OK,
        );
        fixture.fire(&source, "storage", 2, "P2").await;
        let split = expect_status(fixture.split(&source, &["storage"]).await, StatusCode::OK);
        let child = split["new_incident_id"].as_str().unwrap();
        let peers = [
            (target.as_str(), ["Merged", "Unmerged"].as_slice()),
            (child, ["SplitFrom"].as_slice()),
        ];
        for (id, _) in peers {
            incident_events::append(
                &fixture.org,
                id,
                IncidentEvent {
                    timestamp: fixture.at,
                    seq: 0,
                    event_type: IncidentEventType::Created,
                },
            )
            .await
            .unwrap();
        }
        grant(&fixture.actor, &[]);
        let mut cached = Vec::new();
        for (id, tags) in peers {
            let timeline = expect_status(
                fixture
                    .call(Method::GET, &format!("/{id}/events"), Value::Null)
                    .await,
                StatusCode::OK,
            );
            let events = timeline["events"].as_array().unwrap();
            for tag in tags {
                assert!(events.iter().any(|event| event["type"] == *tag));
            }
            cached.push(timeline["seq"].as_i64().unwrap());
        }
        alert_incidents::mark_security_case(&fixture.org, &source)
            .await
            .unwrap();

        for (grants, visible) in [([].as_slice(), false), (["GET"].as_slice(), true)] {
            grant(&fixture.actor, grants);
            for ((id, tags), seq) in peers.into_iter().zip(&cached) {
                let suffix = if visible {
                    format!("/{id}/events")
                } else {
                    format!("/{id}/events?since={seq}")
                };
                let timeline = expect_status(
                    fixture.call(Method::GET, &suffix, Value::Null).await,
                    StatusCode::OK,
                );
                let events = timeline["events"].as_array().unwrap();
                assert!(events.iter().any(|event| event["type"] == "Created"));
                for tag in tags {
                    assert_eq!(events.iter().any(|event| event["type"] == *tag), visible);
                }
                let links = expect_status(
                    fixture
                        .call(Method::GET, &format!("/{id}/links"), Value::Null)
                        .await,
                    StatusCode::OK,
                );
                assert_eq!(links.as_array().unwrap().len(), if visible { 1 } else { 0 });
            }
        }
    })
    .await;
}

#[tokio::test]
async fn s42_merge_is_off_when_v2_is_off() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    let (source, target) = fixture.pair().await;
    let reply = with_incidents_v2(false, fixture.merge(&source, &target)).await;
    expect_v2_off(reply);
    assert_eq!(fixture.row(&source).await.merged_into_id, None);
}

#[tokio::test]
async fn s42_unmerge_is_off_when_v2_is_off() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    let (source, target) = fixture.pair().await;
    expect_status(
        with_incidents_v2(true, fixture.merge(&source, &target)).await,
        StatusCode::OK,
    );
    let reply = with_incidents_v2(
        false,
        fixture.call(Method::POST, &format!("/{source}/unmerge"), Value::Null),
    )
    .await;
    expect_v2_off(reply);
    assert_eq!(
        fixture.row(&source).await.merged_into_id.as_deref(),
        Some(target.as_str())
    );
}

#[tokio::test]
async fn s42_split_is_off_when_v2_is_off() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    let (source, _) = fixture.pair().await;
    fixture.fire(&source, "storage", 2, "P3").await;
    let before = fixture.firing_keys(&source).await;
    let reply = with_incidents_v2(false, fixture.split(&source, &["storage"])).await;
    expect_v2_off(reply);
    assert_eq!(fixture.firing_keys(&source).await, before);
}

#[tokio::test]
async fn s42_insights_is_off_when_v2_is_off() {
    let Some(fixture) = Fixture::postgres().await else {
        return;
    };
    let (start, end) = (fixture.at - 60_000_000, fixture.at + 60_000_000);
    let reply = with_incidents_v2(
        false,
        fixture.call(
            Method::GET,
            &format!("/insights?start_time={start}&end_time={end}"),
            Value::Null,
        ),
    )
    .await;
    expect_v2_off(reply);
}
