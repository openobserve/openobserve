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

use std::{
    cell::Cell,
    future::{Future, poll_fn},
    pin::pin,
    time::Duration,
};

use arrow_schema::{DataType, Field, Schema};
use axum::http::{StatusCode, header};
use config::{
    meta::{
        alerts::{
            alert::Alert,
            change_events::CHANGE_EVENTS_SOURCE_TYPE,
            incidents::{IncidentEvent, IncidentEventType, LinkKind, LinkState},
            rca_runs::{RunMode, RunSubjectType, RunTrigger},
        },
        folder::Folder,
        oncall::ResolutionCause,
        stream::StreamType,
    },
    utils::time::now_micros,
};
use infra::{
    idempotency::canonical_sha256,
    table::{
        alert_incidents,
        entity::{
            alert_incidents::Model as Incident, incident_contexts::Model as Context,
            incident_links::Model as SimilarityLink, service_version_deploys,
        },
        incident_contexts, incident_events,
        incident_integrations::{self, IncidentIntegrationRecord},
        incident_links, rca_fence,
        rca_runs::{self, NewRun, RunUpdate, StartGuards, StartResult},
    },
};
use o2_enterprise::enterprise::common::config::with_incidents_v2;
use openobserve_core::{
    alerts::{brief_types::ImpactScope, incidents::brief_impact as impact},
    authz::{TypedStream, fake_checker},
};
use sea_orm::{ActiveModelTrait, IntoActiveModel, Set, TransactionTrait};
use serde_json::{Value, json};
use svix_ksuid::{Ksuid, KsuidLike};

use super::*;
use crate::request::security::{self, rca_scope};

async fn incident(scope: Value) -> Incident {
    security::tests::meta_store().await;
    let org = format!("brief_{}", rca_runs::new_run_id().to_lowercase());
    alert_incidents::create(
        &org,
        "P2",
        scope,
        "AlertId",
        now_micros() - 120_000_000,
        Some("checkout errors".into()),
    )
    .await
    .unwrap()
}

async fn opening_alert(incident: &Incident) {
    let fields = ["service", "env", "region"].map(|name| Field::new(name, DataType::Utf8, false));
    let mut fields = Vec::from(fields);
    fields.push(Field::new("_timestamp", DataType::Int64, false));
    infra::schema::merge(
        &incident.org_id,
        "app_a",
        StreamType::Logs,
        &Schema::new(fields),
        Some(incident.first_alert_at),
    )
    .await
    .unwrap();
    let id = Ksuid::new(None, None);
    let mut alert = Alert::default();
    alert.id = Some(id);
    alert.name = "checkout errors".into();
    alert.org_id = incident.org_id.clone();
    alert.stream_type = StreamType::Logs;
    alert.stream_name = "app_a".into();
    alert.trigger_condition.period = 1;
    common::infra::config::ALERTS.write().await.insert(
        db::alerts::alert::cache_alert_key(&incident.org_id, &id.to_string()),
        (Folder::default(), alert),
    );
    alert_incidents::add_alert_to_incident(
        &incident.id,
        &id.to_string(),
        "checkout errors",
        "internal",
        incident.first_alert_at,
        "primary_match",
    )
    .await
    .unwrap();
    impact::install_search_rows(
        &incident.org_id,
        vec![
            json!({"zo_onset_at": incident.first_alert_at - 60_000_000, "zo_onset_value": 3}),
            json!({"zo_onset_at": incident.first_alert_at + 60_000_000, "zo_onset_value": 18}),
        ],
    );
}

async fn detected_deploy(incident: &Incident) {
    let row = service_version_deploys::Model {
        deploy_key: canonical_sha256(&json!([
            incident.org_id,
            "checkout",
            "env:prod",
            "east",
            "v2",
            incident.first_alert_at,
        ])),
        org_id: incident.org_id.clone(),
        service_name: "checkout".into(),
        where_key: "env:prod".into(),
        scope_key: format!("{}-prod", incident.id),
        cluster: "east".into(),
        to_version: "v2".into(),
        to_version_key: format!("{}-v2", incident.id),
        kind: "deploy".into(),
        entry_source: "traffic".into(),
        at: incident.first_alert_at,
        share_at_entry: 1.0,
        serving_versions: "[]".into(),
        full_serving: "[]".into(),
        source_streams: r#"["logs/app_a"]"#.into(),
        created_at: incident.created_at,
        updated_at: incident.updated_at,
        ..Default::default()
    };
    assert!(
        infra::table::service_version_deploys::put(infra::db::get_orm_client_rw().await, row)
            .await
            .unwrap()
    );
}

async fn request(incident: &Incident, viewer: &str, refresh: bool, headers: HeaderMap) -> Response {
    get(
        Path((incident.org_id.clone(), incident.id.clone())),
        Query(BriefQuery { refresh }),
        Headers(UserEmail {
            user_id: viewer.to_string(),
        }),
        headers,
    )
    .await
}

async fn body(response: Response) -> Value {
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn a_declared_incident_without_any_firing_is_identified_in_the_brief() {
    let incident = incident(json!({"service": "checkout"})).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    let at = incident.first_alert_at;
    let start = at - 60_000_000;
    let txn = infra::db::get_orm_client_rw().await.begin().await.unwrap();
    let context = Context {
        id: config::ider::generate(),
        org_id: incident.org_id.clone(),
        incident_id: incident.id.clone(),
        role: "declared".into(),
        kind: "logs".into(),
        title: "Checkout errors".into(),
        note: None,
        target: json!({
            "signal": "logs", "streams": ["app_a"],
            "sql": "SELECT * FROM app_a", "start_us": start, "end_us": at,
        })
        .to_string(),
        origin: json!({"route": "/logs"}).to_string(),
        start_at: start,
        end_at: at,
        result_summary: None,
        bytes: 0,
        client_key: None,
        created_by: viewer.clone(),
        deleted_at: None,
        created_at: at,
        updated_at: at,
    };
    assert!(incident_contexts::insert_in(&txn, context).await.unwrap());
    incident_events::append_in(
        &txn,
        &incident.org_id,
        &incident.id,
        IncidentEvent {
            timestamp: at,
            seq: 0,
            event_type: IncidentEventType::Declared {
                declared_by: viewer.clone(),
            },
        },
    )
    .await
    .unwrap();
    txn.commit().await.unwrap();

    let brief = body(request(&incident, &viewer, false, HeaderMap::new()).await).await;
    assert_eq!(brief["declared_no_alert"], true);
}

#[tokio::test]
async fn a_service_only_declaration_is_identified_without_a_context() {
    let incident = incident(json!({"service": "checkout"})).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    incident_events::append(
        &incident.org_id,
        &incident.id,
        IncidentEvent {
            timestamp: incident.first_alert_at,
            seq: 0,
            event_type: IncidentEventType::Declared {
                declared_by: viewer.clone(),
            },
        },
    )
    .await
    .unwrap();

    let brief = body(request(&incident, &viewer, false, HeaderMap::new()).await).await;
    assert_eq!(brief["declared_no_alert"], true);
}

#[tokio::test]
async fn briefs_do_not_share_impact_or_changes_between_different_stream_grants() {
    let incident = incident(json!({"service": "checkout", "env": "prod", "region": "east"})).await;
    opening_alert(&incident).await;
    detected_deploy(&incident).await;
    let mut published = incident.clone().into_active_model();
    published.impact_headline = Set(Some("18".into()));
    published
        .update(infra::db::get_orm_client_rw().await)
        .await
        .unwrap();
    let viewer_a = format!("a@{}.example", incident.org_id);
    let viewer_b = format!("b@{}.example", incident.org_id);
    fake_checker().grant_read(
        &viewer_a,
        &TypedStream {
            org_id: incident.org_id.clone(),
            stream_type: StreamType::Logs,
            name: "app_a".into(),
        },
    );

    let response = request(&incident, &viewer_a, false, HeaderMap::new()).await;
    let a_tag = response.headers()[header::ETAG].clone();
    let a = body(response).await;
    let searches = impact::search_count(&incident.org_id);
    assert!(searches > 0);
    let mut headers = HeaderMap::new();
    headers.insert(header::IF_NONE_MATCH, a_tag);
    let b = body(request(&incident, &viewer_b, false, headers).await).await;
    assert_eq!(impact::search_count(&incident.org_id), searches);

    assert_eq!(a["impact"]["value"], 18.0);
    assert_eq!(b["impact"]["value"], a["impact"]["value"]);
    assert_eq!(a["impact"]["series"].as_array().unwrap().len(), 2);
    assert!(b["impact"].get("series").is_none());
    assert!(b["impact"]["source"].is_null());
    assert_eq!(a["onset"]["precision_secs"], 120);
    assert_eq!(
        a["grouping"],
        json!({"reason": "primary_match", "alert_count": 1})
    );
    assert_eq!(a["changes"].as_array().unwrap().len(), 1);
    assert!(a["change_coverage"].get("regions").is_none());
    assert_eq!(b["changes"], json!([]));
    let hides_app_a = |brief: &Value| {
        brief["hidden"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["stream"] == "app_a" && entry["stream_type"] == "logs")
    };
    assert!(!hides_app_a(&a));
    assert!(hides_app_a(&b));
    assert_ne!(a["computed_at"], b["computed_at"]);
}

#[tokio::test]
async fn related_active_updates_on_the_next_poll_and_hides_closed_or_restricted_incidents() {
    use config::meta::alerts::incidents::LinkState;
    use infra::table::{entity::incident_links::Model as Link, incident_links};

    let anchor = incident(json!({})).await;
    let viewer = format!("reader@{}.example", anchor.org_id);
    security::tests::grant(&viewer, &[]);
    let conn = infra::db::get_orm_client_rw().await;
    let mut ids = Vec::new();
    for (index, kind) in ["duplicate", "duplicate", "duplicate", "related"]
        .into_iter()
        .enumerate()
    {
        let other = alert_incidents::create(
            &anchor.org_id,
            "P3",
            json!({}),
            "AlertId",
            now_micros(),
            None,
        )
        .await
        .unwrap();
        let id = config::ider::generate();
        incident_links::insert_suggested_in(
            conn,
            vec![Link {
                id: id.clone(),
                org_id: anchor.org_id.clone(),
                incident_id: other.id.clone(),
                related_incident_id: anchor.id.clone(),
                kind: kind.into(),
                score: None,
                reasons: "[]".into(),
                merge_record: None,
                source: "auto".into(),
                state: "suggested".into(),
                created_by: "system".into(),
                created_at: now_micros(),
                updated_at: now_micros(),
                deleted_at: None,
            }],
        )
        .await
        .unwrap();
        if index == 1 {
            alert_incidents::update_status(&anchor.org_id, &other.id, "resolved")
                .await
                .unwrap();
        }
        ids.push((id, other.id));
    }
    let response =
        change_before_response(request(&anchor, &viewer, false, HeaderMap::new()), async {
            alert_incidents::mark_security_case(&anchor.org_id, &ids[2].1)
                .await
                .unwrap();
        })
        .await;
    let etag = response.headers()[header::ETAG].clone();
    assert_eq!(body(response).await["related_active"], json!([ids[0].1]));
    incident_links::set_state(conn, &anchor.org_id, &ids[0].0, LinkState::Dismissed)
        .await
        .unwrap()
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(header::IF_NONE_MATCH, etag);
    let response = request(&anchor, &viewer, false, headers).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body(response).await["related_active"], json!([]));
}

#[tokio::test]
async fn the_same_fingerprint_reuses_the_brief_until_refresh_or_an_event() {
    let incident = incident(json!({})).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    let first = request(&incident, &viewer, false, HeaderMap::new()).await;
    let first_tag = first.headers()[header::ETAG].clone();
    let first = body(first).await;
    assert_eq!(
        first_tag.to_str().unwrap(),
        format!("\"{}\"", first["computed_at"])
    );

    let cached = body(request(&incident, &viewer, false, HeaderMap::new()).await).await;
    assert_eq!(first, cached);
    let mut headers = HeaderMap::new();
    headers.insert(header::IF_NONE_MATCH, first_tag.clone());
    let unchanged = request(&incident, &viewer, false, headers.clone()).await;
    assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(unchanged.headers()[header::ETAG], first_tag);
    assert!(
        axum::body::to_bytes(unchanged.into_body(), usize::MAX)
            .await
            .unwrap()
            .is_empty()
    );

    incident_events::append(&incident.org_id, &incident.id, IncidentEvent::created())
        .await
        .unwrap();
    let after_event = request(&incident, &viewer, false, headers).await;
    let mut refresh_headers = HeaderMap::new();
    refresh_headers.insert(
        header::IF_NONE_MATCH,
        after_event.headers()[header::ETAG].clone(),
    );
    let after_event = body(after_event).await;
    assert_ne!(first["computed_at"], after_event["computed_at"]);

    let refreshed = body(request(&incident, &viewer, true, refresh_headers).await).await;
    assert_ne!(refreshed["computed_at"], after_event["computed_at"]);
    assert_eq!(
        refreshed,
        body(request(&incident, &viewer, false, HeaderMap::new()).await).await
    );
}

#[tokio::test]
async fn a_cached_brief_rechecks_deploy_grants_without_scanning_deploys() {
    let checker = fake_checker();
    let incident = incident(json!({"service": "checkout", "env": "prod", "region": "east"})).await;
    detected_deploy(&incident).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    let barriers = infra::race::Barriers::new();
    let point = "incident_brief.changes_before_deploy_scan";
    barriers.arm(point, 1);

    let denied = body(
        barriers
            .run(request(&incident, &viewer, false, HeaderMap::new()))
            .await,
    )
    .await;
    assert_eq!(denied["changes"], json!([]));
    assert_eq!(barriers.arrived(point), 1);
    let hit = body(
        barriers
            .run(request(&incident, &viewer, false, HeaderMap::new()))
            .await,
    )
    .await;
    assert_eq!(hit, denied);
    assert_eq!(barriers.arrived(point), 1);

    checker.grant_read(
        &viewer,
        &TypedStream {
            org_id: incident.org_id.clone(),
            stream_type: StreamType::Logs,
            name: "app_a".into(),
        },
    );
    let allowed = body(
        barriers
            .run(request(&incident, &viewer, false, HeaderMap::new()))
            .await,
    )
    .await;
    assert_eq!(allowed["changes"].as_array().unwrap().len(), 1);
    assert_ne!(allowed["computed_at"], denied["computed_at"]);
    assert_eq!(barriers.arrived(point), 2);
}

#[tokio::test]
async fn a_case_needs_the_case_guard_even_after_an_authorized_read() {
    let incident = incident(json!({})).await;
    alert_incidents::mark_security_case(&incident.org_id, &incident.id)
        .await
        .unwrap();
    let reader = format!("case@{}.example", incident.org_id);
    let other = format!("reader@{}.example", incident.org_id);
    security::tests::grant(&reader, &["GET"]);
    security::tests::grant(&other, &[]);
    let allowed = request(&incident, &reader, false, HeaderMap::new()).await;
    assert_eq!(allowed.status(), StatusCode::OK);
    let mut headers = HeaderMap::new();
    headers.insert(
        header::IF_NONE_MATCH,
        allowed.headers()[header::ETAG].clone(),
    );
    assert_eq!(
        request(&incident, &other, false, headers).await.status(),
        StatusCode::FORBIDDEN
    );
}

async fn bound_run(incident: &Incident, agent: &str) -> (String, HeaderMap) {
    let now = now_micros();
    let run_id = rca_runs::new_run_id();
    let started = rca_runs::start_run(
        NewRun {
            run_id: run_id.clone(),
            org_id: incident.org_id.clone(),
            subject_type: RunSubjectType::Incident,
            subject_id: incident.id.clone(),
            incident_id: Some(incident.id.clone()),
            trigger: RunTrigger::Manual,
            mode: RunMode::Fresh,
            started_by: agent.into(),
            guidance: None,
            oncall_subjects: None,
            context_used: None,
            recipients: Vec::new(),
            page_key: None,
        },
        StartGuards {
            now_us: now,
            rca_timeout_secs: 60,
            cooldown_us: None,
            history_limit: 5,
            latest_run_id: None,
            first_run: false,
        },
        None,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(started, StartResult::Started { .. }));

    let session = format!("session_{run_id}");
    assert!(
        rca_runs::update_run(
            &incident.org_id,
            &run_id,
            RunUpdate {
                session_id: Some(session.clone()),
                now_us: now,
                ..Default::default()
            },
        )
        .await
        .unwrap()
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        rca_scope::ASSISTANT_SESSION_HEADER,
        session.parse().unwrap(),
    );
    (run_id, headers)
}

async fn change_before_response(
    request: impl Future<Output = Response>,
    change: impl Future<Output = ()>,
) -> Response {
    change_at("incident_brief.before_response", request, change).await
}

async fn change_at(
    point: &'static str,
    request: impl Future<Output = Response>,
    change: impl Future<Output = ()>,
) -> Response {
    let barriers = infra::race::Barriers::new();
    barriers.arm(point, 2);
    let change = async {
        tokio::time::timeout(Duration::from_secs(10), async {
            while barriers.arrived(point) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        change.await;
        barriers.wait(point).await;
    };
    let (response, ()) = tokio::join!(barriers.run(request), change);
    response
}

#[tokio::test]
async fn the_sre_agent_of_a_case_run_reads_only_its_own_incident_without_history() {
    let case = incident(json!({})).await;
    alert_incidents::mark_security_case(&case.org_id, &case.id)
        .await
        .unwrap();
    let other =
        alert_incidents::create(&case.org_id, "P2", json!({}), "AlertId", now_micros(), None)
            .await
            .unwrap();
    let agent = format!("o2-sre-agent.org-{}@openobserve.internal", case.org_id);
    let reader = format!("human@{}.example", case.org_id);
    security::tests::grant(&agent, &["GET"]);
    security::tests::grant(&reader, &["GET"]);
    let (run_id, headers) = bound_run(&case, &agent).await;

    let human = body(request(&case, &reader, false, HeaderMap::new()).await).await;
    let brief = body(request(&case, &agent, false, headers.clone()).await).await;
    assert_ne!(brief["computed_at"], human["computed_at"]);
    assert_eq!(brief["declared_no_alert"], false);
    assert_eq!(brief["similar"], json!([]));
    assert_eq!(brief["related_active"], json!([]));
    assert_eq!(
        request(&other, &agent, false, headers).await.status(),
        StatusCode::FORBIDDEN
    );
    let run = rca_runs::get_rw(&case.org_id, &run_id)
        .await
        .unwrap()
        .unwrap();
    assert!(!rca_fence::read_history(&run));
}

#[tokio::test]
async fn reclassification_during_a_brief_refuses_ordinary_and_cross_incident_reads() {
    let origin = incident(json!({})).await;
    let agent = format!("o2-sre-agent.org-{}@openobserve.internal", origin.org_id);
    let reader = format!("human@{}.example", origin.org_id);
    security::tests::grant(&agent, &["GET"]);
    security::tests::grant(&reader, &[]);
    let (run_id, agent_headers) = bound_run(&origin, &agent).await;

    for (viewer, headers) in [(&reader, HeaderMap::new()), (&agent, agent_headers)] {
        let target = alert_incidents::create(
            &origin.org_id,
            "P2",
            json!({}),
            "AlertId",
            now_micros(),
            None,
        )
        .await
        .unwrap();
        let reclassify = async {
            alert_incidents::mark_security_case(&target.org_id, &target.id)
                .await
                .unwrap();
        };
        let response =
            change_before_response(request(&target, viewer, false, headers), reclassify).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
    let run = rca_runs::get_rw(&origin.org_id, &run_id)
        .await
        .unwrap()
        .unwrap();
    assert!(!rca_fence::read_history(&run));
}

#[tokio::test]
async fn a_session_rebound_during_its_own_brief_cannot_receive_the_body() {
    let target = incident(json!({})).await;
    let agent = format!("o2-sre-agent.org-{}@openobserve.internal", target.org_id);
    let (run_id, headers) = bound_run(&target, &agent).await;
    let rebind = async {
        assert!(
            rca_runs::update_run(
                &target.org_id,
                &run_id,
                RunUpdate {
                    session_id: Some(format!("next_{run_id}")),
                    now_us: now_micros(),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
        );
    };
    let response = change_before_response(request(&target, &agent, false, headers), rebind).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn cross_incident_history_is_recorded_only_when_a_body_is_returned() {
    let origin = incident(json!({})).await;
    let target = alert_incidents::create(
        &origin.org_id,
        "P2",
        json!({}),
        "AlertId",
        now_micros(),
        None,
    )
    .await
    .unwrap();
    let agent = format!("o2-sre-agent.org-{}@openobserve.internal", origin.org_id);
    let (run_id, headers) = bound_run(&origin, &agent).await;
    let mut conditional = headers.clone();
    conditional.insert(header::IF_NONE_MATCH, "*".parse().unwrap());

    assert_eq!(
        request(&target, &agent, false, conditional).await.status(),
        StatusCode::NOT_MODIFIED
    );
    let run = rca_runs::get_rw(&origin.org_id, &run_id)
        .await
        .unwrap()
        .unwrap();
    assert!(!rca_fence::read_history(&run));

    assert_eq!(
        request(&target, &agent, false, headers).await.status(),
        StatusCode::OK
    );
    let run = rca_runs::get_rw(&origin.org_id, &run_id)
        .await
        .unwrap()
        .unwrap();
    assert!(rca_fence::read_history(&run));
}

#[tokio::test]
async fn gaps_b1_default_recovery_does_not_record_cross_incident_history() {
    use axum::extract::{Path, Query};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use openobserve_api_common::extractors::Headers;
    use openobserve_core::auth::UserEmail;

    use crate::request::alerts::incident_recovery_checks::{DefaultRecoveryQuery, get_default};

    if config::get_config().common.meta_store != "postgres" {
        return;
    }
    let origin = incident(json!({})).await;
    let target = alert_incidents::create(
        &origin.org_id,
        "P2",
        json!({}),
        "AlertId",
        now_micros(),
        None,
    )
    .await
    .unwrap();
    let agent = format!("o2-sre-agent.org-{}@openobserve.internal", origin.org_id);
    let (run_id, headers) = bound_run(&origin, &agent).await;
    let before = rca_runs::get_rw(&origin.org_id, &run_id)
        .await
        .unwrap()
        .unwrap();
    let response = with_incidents_v2(
        true,
        get_default(
            Path((target.org_id, target.id)),
            Headers(UserEmail { user_id: agent }),
            headers,
            Ok(Query(DefaultRecoveryQuery {
                expect_effect_secs: Some(60),
            })),
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body(response).await["state"], "no_signal");
    let after = rca_runs::get_rw(&origin.org_id, &run_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after, before);
}

async fn trace_impact_fixture(incident: &Incident, viewer: &str) -> Alert {
    let stream = "app";
    let fields = vec![
        Field::new("_timestamp", DataType::Int64, false),
        Field::new("service_name", DataType::Utf8, false),
        Field::new("span_kind", DataType::Utf8, false),
        Field::new("span_status", DataType::Utf8, false),
    ];
    infra::schema::merge(
        &incident.org_id,
        stream,
        StreamType::Traces,
        &Schema::new(fields),
        Some(incident.first_alert_at),
    )
    .await
    .unwrap();
    assert!(infra::schema::exists(&incident.org_id, StreamType::Traces, stream).await);
    fake_checker().grant_read(
        viewer,
        &TypedStream {
            org_id: incident.org_id.clone(),
            stream_type: StreamType::Traces,
            name: stream.into(),
        },
    );
    let mut alert = Alert::default();
    alert.org_id = incident.org_id.clone();
    alert.stream_type = StreamType::Traces;
    alert.stream_name = stream.into();
    alert
}

#[tokio::test]
async fn gaps_b2_traffic_is_read_once_and_omitted_when_disabled_or_unavailable() {
    let mut incident = incident(json!({"service": "checkout"})).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    let alert = trace_impact_fixture(&incident, &viewer).await;
    let minute = 60_000_000;
    let onset = incident.first_alert_at.div_euclid(minute) * minute;
    incident.impact_start_at = Some(onset);
    let now = onset + 2 * minute;
    let scope = ImpactScope {
        services: vec!["checkout".into()],
        ..ImpactScope::default()
    };
    for (planned, enabled, requests) in [
        (true, true, Some(12)),
        (false, false, Some(12)),
        (true, false, Some(12)),
        (true, true, None),
    ] {
        impact::install_search_rows(
            &incident.org_id,
            vec![json!({
                "bucket": onset,
                "requests": requests,
                "failed": 3,
                "zo_onset_at": onset + 1,
                "zo_onset_value": 25,
            })],
        );
        let mut plan = with_incidents_v2(
            planned,
            impact::plan(&incident, Some(alert.clone()), None, scope.clone(), &viewer),
        )
        .await
        .unwrap();
        plan.dependency_filter = None;
        let (impact, _) = with_incidents_v2(enabled, plan.read(now, &Default::default())).await;
        let wire = serde_json::to_value(impact).unwrap();
        assert_eq!(wire["source"]["kind"], "alert");
        assert_eq!(wire["availability"], "measured");
        assert_eq!(wire["series"], json!([[onset + 1, 25.0]]));
        assert_eq!(
            impact::search_count(&incident.org_id),
            if enabled { 3 } else { 2 }
        );
        if enabled && requests.is_some() {
            assert_eq!(wire["traffic"]["source"]["kind"], "traces_red");
            assert_eq!(wire["traffic"]["series"], json!([[onset, 12.0]]));
            assert_eq!(wire["traffic"]["failed_total"], 3.0);
        } else {
            assert!(wire.get("traffic").is_none());
        }
        assert_eq!(
            wire.get("unit").and_then(Value::as_str),
            enabled.then_some("count")
        );
    }
}

#[tokio::test]
async fn gaps_b2_dependency_scope_is_skipped_with_v2_off() {
    let incident = incident(json!({"service": "checkout"})).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    trace_impact_fixture(&incident, &viewer).await;
    let scope = ImpactScope {
        services: vec!["checkout".into()],
        ..ImpactScope::default()
    };
    let allowed = with_incidents_v2(
        true,
        impact::plan(&incident, None, None, scope.clone(), &viewer),
    )
    .await
    .unwrap();
    let filter = allowed.dependency_filter.unwrap();
    assert_eq!(filter.client.as_deref(), Some("checkout"));
    assert_eq!(filter.visible_streams, Some(vec!["app".to_owned()]));
    let denied = with_incidents_v2(
        true,
        impact::plan(
            &incident,
            None,
            None,
            scope.clone(),
            "ungranted@example.com",
        ),
    )
    .await
    .unwrap();
    assert!(denied.dependency_filter.is_none());
    let disabled = with_incidents_v2(false, impact::plan(&incident, None, None, scope, &viewer))
        .await
        .unwrap();
    assert!(disabled.dependency_filter.is_none());
    let brief =
        body(with_incidents_v2(false, request(&incident, &viewer, false, HeaderMap::new())).await)
            .await;
    assert!(brief["impact"].get("dependency").is_none());
}

#[tokio::test]
async fn gaps_b2_dependency_read_refuses_revoked_trace_scope_before_responding() {
    let incident = incident(json!({"service": "checkout"})).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    trace_impact_fixture(&incident, &viewer).await;
    let stream = TypedStream {
        org_id: incident.org_id.clone(),
        stream_type: StreamType::Traces,
        name: "app".into(),
    };
    let response = with_incidents_v2(
        true,
        change_before_response(
            request(&incident, &viewer, false, HeaderMap::new()),
            async { fake_checker().revoke_read(&viewer, &stream) },
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn gaps_b2_impact_unit_is_omitted_with_v2_off_even_after_a_cached_v2_read() {
    let incident = incident(json!({})).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    opening_alert(&incident).await;
    fake_checker().grant_read(
        &viewer,
        &TypedStream {
            org_id: incident.org_id.clone(),
            stream_type: StreamType::Logs,
            name: "app_a".into(),
        },
    );
    let read = |enabled| {
        with_incidents_v2(
            enabled,
            request(&incident, &viewer, false, HeaderMap::new()),
        )
    };
    let enabled = body(read(true).await).await;
    assert_eq!(enabled["impact"]["unit"], "count");
    let disabled = body(read(false).await).await;
    assert_eq!(enabled["impact"]["value"], disabled["impact"]["value"]);
    assert!(disabled["impact"].get("unit").is_none());
}

#[tokio::test]
async fn gaps_b2_disabling_v2_before_response_strips_prepared_fields_and_changes_etag() {
    let incident = incident(json!({})).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    opening_alert(&incident).await;
    fake_checker().grant_read(
        &viewer,
        &TypedStream {
            org_id: incident.org_id.clone(),
            stream_type: StreamType::Logs,
            name: "app_a".into(),
        },
    );
    let first = with_incidents_v2(true, request(&incident, &viewer, false, HeaderMap::new())).await;
    let etag = first.headers()[header::ETAG].clone();
    let first = body(first).await;
    assert_eq!(first["impact"]["unit"], "count");

    let mut headers = HeaderMap::new();
    headers.insert(header::IF_NONE_MATCH, etag.clone());
    let enabled = Cell::new(true);
    let mut pending = pin!(request(&incident, &viewer, false, headers));
    let response = change_before_response(
        poll_fn(|cx| pin!(with_incidents_v2(enabled.get(), pending.as_mut())).poll(cx)),
        async { enabled.set(false) },
    )
    .await;
    assert_ne!(response.headers()[header::ETAG], etag);
    let response = body(response).await;
    assert_eq!(response["computed_at"], first["computed_at"]);
    assert_eq!(response["impact"]["series"], first["impact"]["series"]);
    assert!(response["impact"].get("unit").is_none());
}

fn grant_integration_reader(viewer: &str) -> String {
    let key = format!("{}/{viewer}", config::DEFAULT_ORG);
    common::infra::config::ORG_USERS.insert(
        key.clone(),
        infra::table::org_users::OrgUserRecord::new(
            config::DEFAULT_ORG,
            viewer,
            config::meta::user::UserRole::Root,
            "token",
            None,
        ),
    );
    key
}

async fn install_change_integration(org: &str, source_type: &str, creator: &str) -> String {
    let id = config::ider::generate();
    incident_integrations::add(&IncidentIntegrationRecord {
        id: id.clone(),
        org_id: org.to_owned(),
        name: id.clone(),
        source_type: source_type.to_owned(),
        token: incident_integrations::generate_token(),
        enabled: true,
        config: json!({}),
        destinations: Vec::new(),
        oncall_team: None,
        created_by: creator.to_owned(),
        created_at: now_micros(),
        updated_at: now_micros(),
    })
    .await
    .unwrap();
    id
}

fn event_change(integration_id: &str) -> ChangeRow {
    serde_json::from_value(json!({
        "at_us": 1,
        "precision_secs": 60,
        "onset_relation": "about",
        "service": "checkout",
        "kind": "deploy",
        "source": "ci",
        "integration_id": integration_id,
    }))
    .unwrap()
}

#[tokio::test]
async fn gaps_b2_change_creators_are_filled_only_for_matching_org_and_source() {
    let incident = incident(json!({})).await;
    let org = &incident.org_id;
    let creator = "creator@example.com";
    let matching = install_change_integration(org, CHANGE_EVENTS_SOURCE_TYPE, creator).await;
    let foreign =
        install_change_integration(&format!("{org}_other"), CHANGE_EVENTS_SOURCE_TYPE, creator)
            .await;
    let wrong_type = install_change_integration(org, "auto", creator).await;
    let mut rows = [
        event_change(&matching),
        event_change(&matching),
        event_change(&foreign),
        event_change(&wrong_type),
        event_change("missing"),
    ];
    let reader = format!("reader@{org}.example");
    let root_key = grant_integration_reader(&reader);
    with_incidents_v2(true, async {
        let denied = changes::may_read_creators(org, "ungranted@example.com").await;
        assert!(!denied);
        changes::fill_creators(org, denied, &mut rows).await;
        assert!(rows.iter().all(|row| row.integration_created_by.is_none()));

        let allowed = changes::may_read_creators(org, &reader).await;
        assert!(allowed);
        changes::fill_creators(org, allowed, &mut rows).await;
    })
    .await;
    common::infra::config::ORG_USERS.remove(&root_key);
    let creators = rows
        .each_ref()
        .map(|row| row.integration_created_by.as_deref());
    assert_eq!(creators, [Some(creator), Some(creator), None, None, None]);
}

#[tokio::test]
async fn gaps_b2_change_creator_access_is_rechecked_and_partitions_the_cache() {
    let incident = incident(json!({})).await;
    let viewer = format!("reader@{}.example", incident.org_id);
    security::tests::grant(&viewer, &[]);
    let root_key = grant_integration_reader(&viewer);
    with_incidents_v2(true, async {
        let first = request(&incident, &viewer, false, HeaderMap::new()).await;
        assert_eq!(first.status(), StatusCode::OK);
        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, first.headers()[header::ETAG].clone());
        let raced =
            change_before_response(request(&incident, &viewer, false, headers.clone()), async {
                common::infra::config::ORG_USERS.remove(&root_key);
            })
            .await;
        assert_eq!(raced.status(), StatusCode::FORBIDDEN);
        let denied = request(&incident, &viewer, false, headers).await;
        assert_eq!(denied.status(), StatusCode::OK);
        assert_ne!(
            denied.headers()[header::ETAG],
            first.headers()[header::ETAG]
        );
    })
    .await;
}

#[tokio::test]
async fn gaps_b2_change_creator_is_omitted_with_v2_off() {
    let incident = incident(json!({})).await;
    let id = install_change_integration(
        &incident.org_id,
        CHANGE_EVENTS_SOURCE_TYPE,
        "creator@example.com",
    )
    .await;
    let mut rows = [event_change(&id)];
    with_incidents_v2(
        false,
        changes::fill_creators(&incident.org_id, true, &mut rows),
    )
    .await;
    let wire = serde_json::to_value(&rows[0]).unwrap();
    assert!(wire.get("integration_created_by").is_none());
}

async fn similarity_target(anchor: &Incident, kind: LinkKind, state: LinkState) -> Incident {
    let other = alert_incidents::create(
        &anchor.org_id,
        "P2",
        json!({}),
        "AlertId",
        anchor.first_alert_at - 120_000_000,
        Some("Past checkout errors".into()),
    )
    .await
    .unwrap();
    incident_links::insert_suggested_in(
        infra::db::get_orm_client_rw().await,
        vec![SimilarityLink {
            id: config::ider::generate(),
            org_id: anchor.org_id.clone(),
            incident_id: anchor.id.clone(),
            related_incident_id: other.id.clone(),
            kind: kind.as_str().into(),
            score: Some(0.8),
            reasons: r#"["same_fingerprint","services:1/1"]"#.into(),
            merge_record: None,
            source: "auto".into(),
            state: state.as_str().into(),
            created_by: "system".into(),
            created_at: anchor.first_alert_at,
            updated_at: anchor.first_alert_at,
            deleted_at: None,
        }],
    )
    .await
    .unwrap();
    other
}

async fn add_similarity_event(incident: &Incident, timestamp: i64, event_type: IncidentEventType) {
    incident_events::append(
        &incident.org_id,
        &incident.id,
        IncidentEvent {
            timestamp,
            seq: 0,
            event_type,
        },
    )
    .await
    .unwrap();
}

fn fix_event(attempt: &str, summary: &str) -> IncidentEventType {
    IncidentEventType::FixApplied {
        transition_id: None,
        attempt_id: attempt.into(),
        summary: summary.into(),
        kind: "rollback".into(),
        option_key: Some("deploy:restore".into()),
        command: Some(format!("deploy restore {attempt}")),
        source_ref: Some(attempt.into()),
        observed_ref: None,
        watch_refused: None,
        provenance: None,
        omitted_signals: Vec::new(),
        watch_cap: None,
        watch_limit: None,
        actor: "responder@example.test".into(),
    }
}

#[tokio::test]
async fn s41_brief_guard_case_filters_cached_similar() {
    if config::get_config().common.meta_store != "postgres" {
        return;
    }
    let anchor = incident(json!({})).await;
    let viewer = format!("s41-reader@{}.example", anchor.org_id);
    security::tests::grant(&viewer, &[]);
    let case = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let visible = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let archived = similarity_target(&anchor, LinkKind::Similar, LinkState::Confirmed).await;
    let merged = similarity_target(&anchor, LinkKind::Recurrence, LinkState::Suggested).await;
    similarity_target(&anchor, LinkKind::Similar, LinkState::Dismissed).await;
    let conn = infra::db::get_orm_client_rw().await;
    let mut archived = archived.into_active_model();
    archived.archived_at = Set(Some(now_micros()));
    archived.update(conn).await.unwrap();
    let mut merged = merged.into_active_model();
    merged.merged_into_id = Set(Some(visible.id.clone()));
    merged.update(conn).await.unwrap();

    with_incidents_v2(true, async {
        let first = request(&anchor, &viewer, false, HeaderMap::new()).await;
        let etag = first.headers()[header::ETAG].clone();
        let first = body(first).await;
        assert_eq!(first["similar"].as_array().unwrap().len(), 2);
        alert_incidents::mark_security_case(&anchor.org_id, &case.id)
            .await
            .unwrap();
        assert!(
            security::guard_case(&anchor.org_id, &viewer, "GET", &case.id)
                .await
                .is_err()
        );

        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, etag);
        let second = body(request(&anchor, &viewer, false, headers).await).await;
        assert_eq!(first["computed_at"], second["computed_at"]);
        assert_eq!(second["similar"].as_array().unwrap().len(), 1);
        assert_eq!(second["similar"][0]["incident_id"], visible.id);

        security::tests::grant(&viewer, &["GET"]);
        let privileged = body(request(&anchor, &viewer, false, HeaderMap::new()).await).await;
        assert_eq!(privileged["similar"].as_array().unwrap().len(), 1);
        assert_eq!(privileged["similar"][0]["incident_id"], visible.id);
    })
    .await;
}

#[tokio::test]
async fn s41_brief_drops_targets_changed_during_finish_read() {
    if config::get_config().common.meta_store != "postgres" {
        return;
    }
    let anchor = incident(json!({})).await;
    let agent = format!("o2-sre-agent.org-{}@openobserve.internal", anchor.org_id);
    security::tests::grant(&agent, &["GET"]);
    let (_, mut headers) = bound_run(&anchor, &agent).await;
    let case = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let archived = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let merged = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let visible = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    add_similarity_event(
        &case,
        now_micros(),
        fix_event("first", "Restart the worker"),
    )
    .await;

    with_incidents_v2(true, async {
        let first = request(&anchor, &agent, false, headers.clone()).await;
        let etag = first.headers()[header::ETAG].clone();
        headers.insert(header::IF_NONE_MATCH, etag.clone());
        let first = body(first).await;
        assert_eq!(first["similar"].as_array().unwrap().len(), 4);
        assert!(first["similar"].as_array().unwrap().iter().any(|row| {
            row["incident_id"] == case.id && row["past_fix"]["summary"] == "Restart the worker"
        }));

        let changed = change_at(
            "incident_brief.before_enrichment_recheck",
            request(&anchor, &agent, false, headers),
            async {
                alert_incidents::mark_security_case(&anchor.org_id, &case.id)
                    .await
                    .unwrap();
                let conn = infra::db::get_orm_client_rw().await;
                let mut archived = archived.into_active_model();
                archived.archived_at = Set(Some(now_micros()));
                archived.update(conn).await.unwrap();
                let mut merged = merged.into_active_model();
                merged.merged_into_id = Set(Some(visible.id.clone()));
                merged.update(conn).await.unwrap();
            },
        )
        .await;
        assert_ne!(changed.headers()[header::ETAG], etag);
        let changed = body(changed).await;
        assert_eq!(changed["computed_at"], first["computed_at"]);
        assert_eq!(changed["similar"].as_array().unwrap().len(), 1);
        assert_eq!(changed["similar"][0]["incident_id"], visible.id);
    })
    .await;
}

#[tokio::test]
async fn s41_live_brief_omits_target_reclassified_after_rca_dispatch() {
    if config::get_config().common.meta_store != "postgres" {
        return;
    }
    let anchor = incident(json!({})).await;
    let agent = format!("o2-sre-agent.org-{}@openobserve.internal", anchor.org_id);
    security::tests::grant(&agent, &["GET"]);
    let case = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let archived = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let merged = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let visible = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let (run_id, headers) = bound_run(&anchor, &agent).await;

    with_incidents_v2(true, async {
        alert_incidents::mark_security_case(&anchor.org_id, &case.id)
            .await
            .unwrap();
        let conn = infra::db::get_orm_client_rw().await;
        let mut archived = archived.into_active_model();
        archived.archived_at = Set(Some(now_micros()));
        archived.update(conn).await.unwrap();
        let mut merged = merged.into_active_model();
        merged.merged_into_id = Set(Some(visible.id.clone()));
        merged.update(conn).await.unwrap();

        let brief = body(request(&anchor, &agent, false, headers).await).await;
        let similar: Vec<_> = brief["similar"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["incident_id"].clone())
            .collect();
        assert_eq!(similar, [json!(visible.id)]);
    })
    .await;
    let run = rca_runs::get_rw(&anchor.org_id, &run_id)
        .await
        .unwrap()
        .unwrap();
    assert!(rca_fence::read_history(&run));
}

#[tokio::test]
async fn s41_brief_refuses_source_reclassified_after_access_check() {
    if config::get_config().common.meta_store != "postgres" {
        return;
    }
    with_incidents_v2(true, async {
        for has_similar in [true, false] {
            let anchor = incident(json!({})).await;
            let viewer = format!("s41-reader@{}.example", anchor.org_id);
            security::tests::grant(&viewer, &[]);
            if has_similar {
                similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
            }
            let mut headers = HeaderMap::new();
            let cached = request(&anchor, &viewer, false, headers.clone()).await;
            headers.insert(
                header::IF_NONE_MATCH,
                cached.headers()[header::ETAG].clone(),
            );
            assert_eq!(
                body(cached).await["similar"].as_array().unwrap().len(),
                if has_similar { 1 } else { 0 }
            );
            let response = change_at(
                "incident_brief.before_enrichment_recheck",
                request(&anchor, &viewer, false, headers),
                async {
                    alert_incidents::mark_security_case(&anchor.org_id, &anchor.id)
                        .await
                        .unwrap();
                },
            )
            .await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
    })
    .await;
}

#[tokio::test]
async fn s41_brief_includes_reviewed_cause_and_latest_verified_fix() {
    if config::get_config().common.meta_store != "postgres" {
        return;
    }
    let anchor = incident(json!({})).await;
    let viewer = format!("s41-reader@{}.example", anchor.org_id);
    security::tests::grant(&viewer, &[]);
    let other = similarity_target(&anchor, LinkKind::Recurrence, LinkState::Suggested).await;
    let unverified = similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;
    let conn = infra::db::get_orm_client_rw().await;
    let mut active = other.clone().into_active_model();
    let reviewed_at = anchor.first_alert_at - 10;
    active.resolution_cause = Set(Some("config_change_or_deploy".into()));
    active.resolution_note = Set(Some("Unreviewed note".into()));
    active.cause_reviewed_at = Set(Some(reviewed_at));
    active.status = Set("resolved".into());
    active.resolved_at = Set(Some(reviewed_at));
    active.update(conn).await.unwrap();
    for (timestamp, event) in [
        (reviewed_at - 5, fix_event("first", "Restore the old image")),
        (
            reviewed_at - 4,
            IncidentEventType::RecoveryVerified {
                transition_id: config::ider::generate(),
                attempt_id: None,
                generation: None,
            },
        ),
        (reviewed_at - 3, fix_event("second", "Reduce the load")),
        (
            reviewed_at,
            IncidentEventType::CauseReviewed {
                cause_class: ResolutionCause::ConfigChangeOrDeploy,
                cause_text: "A deploy changed the connection limit".into(),
                actor: viewer.clone(),
                transition_id: config::ider::generate(),
            },
        ),
    ] {
        add_similarity_event(&other, timestamp, event).await;
    }
    add_similarity_event(
        &unverified,
        reviewed_at - 1,
        fix_event("third", "Increase the pool"),
    )
    .await;

    let response =
        with_incidents_v2(true, request(&anchor, &viewer, false, HeaderMap::new())).await;
    let brief = body(response).await;
    let similar = brief["similar"].as_array().unwrap();
    let row = similar
        .iter()
        .find(|row| row["incident_id"] == other.id)
        .unwrap();
    assert_eq!(
        *row,
        json!({
            "incident_id": other.id,
            "number": other.number.unwrap(),
            "title": "Past checkout errors",
            "kind": "recurrence",
            "score": 0.8,
            "reasons": ["same_fingerprint", "services:1/1"],
            "status": "resolved",
            "first_alert_at": other.first_alert_at,
            "resolved_at": reviewed_at,
            "cause_class": "config_change_or_deploy",
            "cause_text": "A deploy changed the connection limit",
            "past_fix": {
                "summary": "Restore the old image",
                "kind": "rollback",
                "option_key": "deploy:restore",
                "command": "deploy restore first",
                "source_ref": "first",
                "verified": true,
                "at": reviewed_at - 5
            }
        })
    );
    let row = similar
        .iter()
        .find(|row| row["incident_id"] == unverified.id)
        .unwrap();
    assert_eq!(row["past_fix"]["summary"], "Increase the pool");
    assert_eq!(row["past_fix"]["verified"], false);
    assert!(row.get("cause_class").is_none());
    assert!(row.get("cause_text").is_none());
}

#[tokio::test]
async fn s41_brief_v2_off() {
    if config::get_config().common.meta_store != "postgres" {
        return;
    }
    let anchor = incident(json!({})).await;
    let viewer = format!("s41-reader@{}.example", anchor.org_id);
    security::tests::grant(&viewer, &[]);
    similarity_target(&anchor, LinkKind::Similar, LinkState::Suggested).await;

    let on = with_incidents_v2(true, request(&anchor, &viewer, false, HeaderMap::new())).await;
    let etag = on.headers()[header::ETAG].clone();
    assert_eq!(body(on).await["similar"].as_array().unwrap().len(), 1);

    let mut headers = HeaderMap::new();
    headers.insert(header::IF_NONE_MATCH, etag);
    let off = with_incidents_v2(false, request(&anchor, &viewer, false, headers)).await;
    assert_eq!(body(off).await["similar"], json!([]));
}

#[tokio::test]
async fn s38_brief_omits_stakeholder_update_with_v2_off() {
    let incident = incident(json!({"service": "checkout"})).await;
    let viewer = format!("{}@brief.example", incident.org_id);
    let response =
        with_incidents_v2(false, request(&incident, &viewer, false, HeaderMap::new())).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(body(response).await.get("stakeholder_update").is_none());
}
