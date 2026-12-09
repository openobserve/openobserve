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

//! Own test binary: per-group incidents and the synced team page over a real sqlite meta store.

#![cfg(feature = "enterprise")]
// macOS ld cannot encode compact-unwind offsets for a binary this size; harmless here.
#![allow(linker_messages)]

use std::collections::{BTreeMap, BTreeSet, HashMap};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode},
};
use base64::{Engine, prelude::BASE64_STANDARD};
use config::{
    meta::{
        alerts::{
            QueryType,
            alert::Alert,
            priority::AlertPriority,
            recovery::{RecoveryEvent, RecoveryReason},
            state::{AlertState, StateUpdate},
        },
        folder::{Folder, FolderType},
        oncall::{
            page_group::{EVERY_GROUP_RECOVERED, PageGroupInput, PageGroupLabel},
            response::{ResponseEventKind, ResponseState},
        },
        organization::OrganizationType,
        self_reporting::usage::RunOutcome,
        user::{UserRole, UserType},
    },
    utils::{json::Map, time::now_micros},
};
use infra::table::{
    alert_acks, alert_incidents, alert_states, folders, oncall_responses, org_users, organizations,
    users, users::UserRecord,
};
use o2_enterprise::enterprise::oncall::{escalation, service};
use openobserve_api_http::handler::http::router::create_app_router;
use openobserve_core::alerts::incidents::{
    self, GroupEvalScratch, GroupSubject, correlate_group_to_incident,
};
use serde_json::{Value, json};
use tower::ServiceExt;

const ORG: &str = "default";
const ADMIN: &str = "admin@example.test";
const TAKER: &str = "taker@example.test";
const PASSWORD: &str = "Complexpass#123";
const SALT: &str = "0123456789abcdef";
const FIRING: i64 = 1_762_934_400_000_000;
const BODY_KEYS: [&str; 6] = [
    "events",
    "groups",
    "groups_muted",
    "groups_open",
    "groups_total",
    "response",
];
const ROW_KEYS: [&str; 6] = [
    "fired_at",
    "group_key",
    "incident_id",
    "labels",
    "recovered_at",
    "state",
];

fn set_env(key: &str, value: &str) {
    // SAFETY: the single test in this binary sets variables before reading config.
    unsafe { std::env::set_var(key, value) };
}

async fn boot() {
    let data_dir = std::env::temp_dir().join(format!("o2-maio-{}", std::process::id()));
    std::fs::create_dir_all(data_dir.join("db")).unwrap();
    let dir = format!("{}/", data_dir.display());
    set_env("ZO_LOCAL_MODE", "true");
    set_env("ZO_META_STORE", "sqlite");
    set_env("ZO_DATA_DIR", &dir);
    set_env("ZO_DATA_DB_DIR", &format!("{dir}db/"));
    set_env("ZO_WEB_URL", "http://o2.test:5080");
    set_env("O2_ONCALL_ENABLED", "true");
    set_env("O2_INCIDENTS_ENABLED", "true");
    set_env("O2_INCIDENTS_RCA_ENABLED", "false");
    infra::db::create_table().await.unwrap();
    infra::db_init().await.unwrap();
    infra::table::migrate().await.unwrap();
    assert!(o2_enterprise::enterprise::oncall::is_enabled());
    assert!(incidents::incidents_enabled());
    organizations::add(ORG, ORG, OrganizationType::Custom)
        .await
        .unwrap();
    add_admin(ADMIN, "tok-admin").await;
    add_admin(TAKER, "tok-taker").await;
    folders::put(
        ORG,
        None,
        Folder {
            folder_id: "default".to_string(),
            name: "default".to_string(),
            ..Folder::default()
        },
        FolderType::Alerts,
    )
    .await
    .unwrap();
}

async fn add_admin(email: &str, token: &str) {
    users::add(UserRecord {
        email: email.to_string(),
        first_name: "A".to_string(),
        last_name: "D".to_string(),
        password: openobserve_core::auth::get_hash(PASSWORD, SALT),
        salt: SALT.to_string(),
        is_root: false,
        password_ext: None,
        user_type: UserType::Internal,
        created_at: 0,
        updated_at: 0,
        must_reset_password: false,
        password_reset_reason: None,
        flagged_at: None,
        password_updated_at: Some(now_micros()),
    })
    .await
    .unwrap();
    org_users::add(ORG, email, UserRole::Admin, token, None)
        .await
        .unwrap();
}

async fn per_group_alert(name: &str) -> Alert {
    let mut alert = Alert::default();
    alert.org_id = ORG.to_string();
    alert.name = name.to_string();
    alert.stream_name = "node_cpu".to_string();
    alert.enabled = true;
    alert.creates_incident = true;
    alert.query_condition.query_type = QueryType::PromQL;
    alert.query_condition.promql_multi_alert = true;
    alert.id = Some(<svix_ksuid::Ksuid as svix_ksuid::KsuidLike>::new(
        None, None,
    ));
    db::alerts::alert::set(ORG, alert, true).await.unwrap()
}

fn host_labels(host: &str) -> BTreeMap<String, String> {
    BTreeMap::from([("host_name".to_string(), host.to_string())])
}

fn host_row(host: &str) -> Map<String, Value> {
    let mut row = Map::new();
    row.insert("host_name".to_string(), json!(host));
    row.insert("value".to_string(), json!(95.0));
    row
}

/// One group's correlation, as the dispatch loop runs it; returns the incident it landed in.
async fn correlate(alert: &Alert, host: &str, at: i64, scratch: &mut GroupEvalScratch) -> String {
    let labels = host_labels(host);
    let rendered = config::meta::alerts::grouping::render_labels(&labels);
    let group = GroupSubject {
        key: &rendered,
        labels: &labels,
        rendered: &rendered,
    };
    let correlated =
        correlate_group_to_incident(alert, group, &host_row(host), at, None, None, scratch)
            .await
            .unwrap()
            .expect("an enabled per-group alert correlates");
    correlated.outcome.incident_id().to_string()
}

async fn status_of(incident_id: &str) -> String {
    alert_incidents::get(ORG, incident_id)
        .await
        .unwrap()
        .expect("the incident exists")
        .status
}

async fn group_links(incident_id: &str) -> Vec<(Option<String>, bool)> {
    alert_incidents::get_incident_alerts_rw(incident_id)
        .await
        .unwrap()
        .into_iter()
        .map(|l| (l.group_key, l.resolved_at.is_some()))
        .collect()
}

fn recovery(alert: &Alert, host: &str, incident_id: &str, at: i64) -> RecoveryEvent {
    RecoveryEvent {
        org_id: ORG.to_string(),
        alert_id: alert.id.unwrap().to_string(),
        group_key: config::meta::alerts::grouping::render_labels(&host_labels(host)),
        episode_id: format!("ep-{host}"),
        incident_id: Some(incident_id.to_string()),
        opened_at: FIRING,
        recovered_at: at,
        emitted_at: at,
        last_notified_level: None,
        group_labels: Some(format!("host_name={host}")),
        firing_started_at: Some(FIRING),
        reason: RecoveryReason::default(),
        group_label_set: Some(host_labels(host)),
        value: None,
    }
}

fn input(host: &str, n: i64, incident_id: Option<&str>, muted: bool) -> PageGroupInput {
    PageGroupInput {
        group_key: config::meta::alerts::grouping::render_labels(&host_labels(host)),
        labels: vec![PageGroupLabel {
            name: "host_name".to_string(),
            value: host.to_string(),
        }],
        dimensions: HashMap::new(),
        incident_id: incident_id.map(str::to_string),
        fired_at: FIRING + n,
        muted,
    }
}

async fn sync(alert: &Alert, team_id: &str, groups: &[PageGroupInput], at: i64) -> Vec<String> {
    escalation::sync_alert_groups(
        ORG,
        &alert.id.unwrap().to_string(),
        &alert.name,
        AlertPriority::P1,
        Some(team_id),
        groups,
        false,
        at,
    )
    .await
    .unwrap()
    .opened
    .into_iter()
    .map(|p| p.response.id)
    .collect()
}

fn app() -> Router {
    create_app_router(|_| Router::new())
}

async fn call_as(user: &str, method: Method, uri: &str, body: Option<Value>) -> Value {
    let basic = BASE64_STANDARD.encode(format!("{user}:{PASSWORD}"));
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header("Authorization", format!("Basic {basic}"))
        .header("content-type", "application/json")
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    let response = app().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let body: Value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    assert_eq!(status, StatusCode::OK, "{uri}: {body}");
    body
}

async fn get_page(response_id: &str) -> Value {
    let uri = format!("/api/{ORG}/oncall/responses/{response_id}");
    call_as(ADMIN, Method::GET, &uri, None).await
}

async fn fire_row(alert: &Alert, host: &str) {
    let key = config::meta::alerts::grouping::render_labels(&host_labels(host));
    let state = AlertState {
        last_outcome: Some(RunOutcome::Firing),
        last_outcome_at: Some(FIRING),
        since: Some(FIRING),
        firing_started_at: Some(FIRING),
        ..AlertState::empty(&alert.id.unwrap().to_string(), &key)
    };
    let update = StateUpdate {
        state: Some(state),
        transition: None,
    };
    alert_states::persist(&update, None).await.unwrap();
}

/// The groups holding a live ack, each with its holder.
async fn acked_groups(alert: &Alert) -> Vec<(String, String)> {
    let mut held: Vec<_> = alert_acks::list_for_alert(ORG, &alert.id.unwrap().to_string())
        .await
        .unwrap()
        .into_iter()
        .filter(|a| a.unacked_at.is_none())
        .map(|a| (a.group_key, a.acked_by))
        .collect();
    held.sort();
    held
}

fn keys(v: &Value) -> BTreeSet<&str> {
    v.as_object()
        .expect("an object")
        .keys()
        .map(String::as_str)
        .collect()
}

fn states(body: &Value) -> Vec<(String, String)> {
    body["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| {
            let host = g["labels"][0]["value"].as_str().unwrap().to_string();
            (host, g["state"].as_str().unwrap().to_string())
        })
        .collect()
}

fn counts(body: &Value) -> (u64, u64, u64) {
    let n = |k: &str| body[k].as_u64().unwrap();
    (n("groups_open"), n("groups_muted"), n("groups_total"))
}

async fn sys_events(response_id: &str) -> usize {
    oncall_responses::list_events(response_id)
        .await
        .unwrap()
        .iter()
        .filter(|e| e.kind == ResponseEventKind::Sys)
        .count()
}

/// AC-2, AC-3, AC-5: three groups in one evaluation open three incidents keyed by their group.
async fn each_group_opens_its_own_incident(alert: &Alert) -> Vec<String> {
    let mut scratch = GroupEvalScratch::default();
    let mut ids = Vec::new();
    for host in ["web-1", "web-2", "web-3"] {
        ids.push(correlate(alert, host, FIRING, &mut scratch).await);
    }
    let distinct: BTreeSet<_> = ids.iter().collect();
    assert_eq!(distinct.len(), 3, "one incident per group: {ids:?}");
    assert_eq!(scratch.new_incidents, ids, "the evaluation's new incidents");
    for (host, id) in ["web-1", "web-2", "web-3"].iter().zip(&ids) {
        let key = format!("host_name={host}");
        assert_eq!(
            group_links(id).await,
            [(Some(key.clone()), false)],
            "{host}"
        );
        let incident = alert_incidents::get(ORG, id).await.unwrap().unwrap();
        assert_eq!(
            incident.title.as_deref(),
            Some(format!("{} on {key}", alert.name).as_str()),
            "the default title names the group"
        );
        assert_eq!(
            incident.group_values.get("host_name"),
            Some(&json!(host)),
            "the dimensions carry the group label: {}",
            incident.group_values
        );
    }
    let mut again = GroupEvalScratch::default();
    let repeat = correlate(alert, "web-1", FIRING + 60_000_000, &mut again).await;
    assert_eq!(
        repeat, ids[0],
        "a later firing of web-1 lands in its own incident"
    );
    assert!(again.new_incidents.is_empty(), "and opens nothing new");
    ids
}

/// AC-4: one group's recovery resolves only its incident; a re-fire opens a new one.
async fn a_group_recovery_resolves_only_its_incident(alert: &Alert, ids: &[String]) -> String {
    let at = FIRING + 600_000_000;
    incidents::resolve_alert_firing(&recovery(alert, "web-2", &ids[1], at), false)
        .await
        .unwrap();
    assert_eq!(status_of(&ids[1]).await, "resolved");
    for id in [&ids[0], &ids[2]] {
        assert_ne!(status_of(id).await, "resolved", "another group's incident");
        assert!(group_links(id).await.iter().all(|(_, resolved)| !resolved));
    }
    let mut scratch = GroupEvalScratch::default();
    let refired = correlate(alert, "web-2", FIRING + 900_000_000, &mut scratch).await;
    assert_ne!(refired, ids[1], "a re-fire opens a new incident");
    assert_eq!(scratch.new_incidents, std::slice::from_ref(&refired));
    refired
}

/// AC-8, AC-9: the page body carries its groups, and a recovery adds one line and no delivery.
async fn the_page_body_follows_the_groups(alert: &Alert, team_id: &str, ids: &[String]) -> String {
    let groups = [
        input("web-1", 0, Some(&ids[0]), false),
        input("web-2", 1, Some(&ids[1]), false),
        input("web-3", 2, Some(&ids[2]), false),
    ];
    let opened = sync(alert, team_id, &groups, FIRING + 1).await;
    assert_eq!(opened.len(), 1, "one page for the team: {opened:?}");
    let page = opened[0].clone();
    let body = get_page(&page).await;
    assert_eq!(keys(&body), BODY_KEYS.into_iter().collect(), "{body}");
    for row in body["groups"].as_array().unwrap() {
        assert_eq!(keys(row), ROW_KEYS.into_iter().collect(), "{row}");
        assert_eq!(row["recovered_at"], Value::Null, "{row}");
    }
    assert_eq!(
        body["groups"][0]["labels"],
        json!([{"name": "host_name", "value": "web-1"}])
    );
    assert_eq!(body["groups"][0]["incident_id"], json!(ids[0]));
    assert_eq!(counts(&body), (3, 0, 3));
    let delivered = deliveries(&page).await;

    let again = sync(alert, team_id, &groups, FIRING + 2).await;
    assert!(again.is_empty(), "a repeat sync opens nothing");
    let sys = sys_events(&page).await;
    let opened = sync(
        alert,
        team_id,
        &[groups[0].clone(), groups[2].clone()],
        FIRING + 3,
    )
    .await;
    assert!(opened.is_empty(), "a recovery is not a page");
    let body = get_page(&page).await;
    assert_eq!(counts(&body), (2, 0, 3));
    assert_eq!(
        states(&body),
        [
            ("web-1".to_string(), "open".to_string()),
            ("web-3".to_string(), "open".to_string()),
            ("web-2".to_string(), "recovered".to_string()),
        ]
    );
    assert_eq!(body["groups"][2]["recovered_at"], json!(FIRING + 3));
    assert_eq!(
        sys_events(&page).await,
        sys + 1,
        "one timeline line for the recovery"
    );
    assert_eq!(deliveries(&page).await, delivered, "and no delivery");

    let muted = [groups[0].clone(), input("web-3", 2, Some(&ids[2]), true)];
    sync(alert, team_id, &muted, FIRING + 4).await;
    let body = get_page(&page).await;
    assert_eq!(counts(&body), (1, 1, 3), "{body}");
    page
}

async fn deliveries(response_id: &str) -> usize {
    oncall_responses::list_events(response_id)
        .await
        .unwrap()
        .iter()
        .filter(|e| e.kind == ResponseEventKind::Page)
        .count()
}

/// AC-14: a hand resolve of either side leaves the other alone.
async fn no_cascade_between_incident_and_page(page: &str, ids: &[String]) {
    incidents::update_status(ORG, &ids[0], "resolved", ADMIN)
        .await
        .unwrap();
    let record = oncall_responses::get(ORG, page).await.unwrap().unwrap();
    assert_ne!(record.state, ResponseState::Resolved, "the page stays open");
    escalation::resolve(ORG, page, ADMIN, None, None)
        .await
        .unwrap();
    assert_ne!(
        status_of(&ids[2]).await,
        "resolved",
        "the incident stays open"
    );
}

/// AC-9: the last open group clearing closes the page as every group recovered.
async fn the_last_recovery_closes_the_page(team_id: &str) {
    let alert = per_group_alert("disk-high").await;
    let groups = [
        input("web-1", 0, None, false),
        input("web-2", 1, None, false),
    ];
    let opened = sync(&alert, team_id, &groups, FIRING + 1).await;
    assert_eq!(opened.len(), 1);
    let page = &opened[0];
    let body = get_page(page).await;
    assert_eq!(
        body["groups"][0]["incident_id"],
        Value::Null,
        "no incidents, no id"
    );
    sync(&alert, team_id, &[], FIRING + 5).await;
    let record = oncall_responses::get(ORG, page).await.unwrap().unwrap();
    assert_eq!(record.state, ResponseState::Resolved);
    let events = oncall_responses::list_events(page).await.unwrap();
    assert!(
        events
            .iter()
            .any(|e| e.body.contains(EVERY_GROUP_RECOVERED)),
        "{events:?}"
    );
    let body = get_page(page).await;
    assert_eq!(counts(&body), (0, 0, 2));
}

/// AC-19: a page with no groups keeps its body shape, with an empty list and three zeros.
async fn a_simple_page_reads_no_groups(team_id: &str) {
    let alert = per_group_alert("api-errors").await;
    let response = escalation::start_for_alert(
        ORG,
        &alert.id.unwrap().to_string(),
        &alert.name,
        AlertPriority::P1,
        Some(team_id),
        &HashMap::new(),
    )
    .await
    .unwrap()
    .expect("the firing pages the team");
    let body = get_page(&response.id).await;
    assert_eq!(keys(&body), BODY_KEYS.into_iter().collect());
    assert_eq!(body["groups"], json!([]));
    assert_eq!(counts(&body), (0, 0, 0));
}

/// An incident ack, take-over and unack act on that group only, never on the alert's team page.
async fn a_group_incident_ack_holds_only_its_group(team_id: &str) {
    let alert = per_group_alert("mem-high").await;
    let mut scratch = GroupEvalScratch::default();
    let mut ids = Vec::new();
    for host in ["web-1", "web-2", "web-3"] {
        fire_row(&alert, host).await;
        ids.push(correlate(&alert, host, FIRING, &mut scratch).await);
    }
    let groups = [
        input("web-1", 0, Some(&ids[0]), false),
        input("web-2", 1, Some(&ids[1]), false),
        input("web-3", 2, Some(&ids[2]), false),
    ];
    let page = sync(&alert, team_id, &groups, FIRING + 1).await.remove(0);
    let base = format!("/api/v2/{ORG}/alerts/incidents/{}", ids[0]);
    let web_1 = "host_name=web-1".to_string();
    for (user, body, holder) in [
        (ADMIN, json!({}), ADMIN),
        (TAKER, json!({"take_over": true}), TAKER),
    ] {
        call_as(
            user,
            Method::POST,
            &format!("{base}/acknowledge"),
            Some(body),
        )
        .await;
        assert_eq!(
            acked_groups(&alert).await,
            [(web_1.clone(), holder.to_string())]
        );
        let record = oncall_responses::get(ORG, &page).await.unwrap().unwrap();
        assert_ne!(
            record.state,
            ResponseState::Acknowledged,
            "{user}: the team page"
        );
    }
    call_as(
        TAKER,
        Method::POST,
        &format!("{base}/unacknowledge"),
        Some(json!({})),
    )
    .await;
    assert!(acked_groups(&alert).await.is_empty());
    let acks = oncall_responses::list_events(&page).await.unwrap();
    assert!(
        acks.iter().all(|e| e.kind != ResponseEventKind::Ack),
        "the page never took the incident's ack: {acks:?}"
    );
}

/// A hand-resolved page keeps tracking its groups, so only the alert's delete can end them.
async fn deleting_the_alert_ends_its_groups(alert: &Alert, page: &str) {
    assert_eq!(counts(&get_page(page).await), (1, 1, 3));
    openobserve_core::alerts::alert::delete_by_id_user(
        infra::db::get_orm_client_rw().await,
        ORG,
        alert.id.unwrap(),
    )
    .await
    .unwrap();
    let body = get_page(page).await;
    assert_eq!(counts(&body), (0, 0, 3), "{body}");
    assert!(
        states(&body).iter().all(|(_, state)| state == "recovered"),
        "{body}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn multi_alert_incidents_end_to_end() {
    boot().await;
    let team = service::create_team(ORG, "sre", "UTC", None).await.unwrap();
    service::add_member(ORG, &team.id, ADMIN).await.unwrap();
    let alert = per_group_alert("cpu-high").await;
    let mut ids = each_group_opens_its_own_incident(&alert).await;
    ids[1] = a_group_recovery_resolves_only_its_incident(&alert, &ids).await;
    let page = the_page_body_follows_the_groups(&alert, &team.id, &ids).await;
    no_cascade_between_incident_and_page(&page, &ids).await;
    the_last_recovery_closes_the_page(&team.id).await;
    a_simple_page_reads_no_groups(&team.id).await;
    a_group_incident_ack_holds_only_its_group(&team.id).await;
    deleting_the_alert_ends_its_groups(&alert, &page).await;
}
