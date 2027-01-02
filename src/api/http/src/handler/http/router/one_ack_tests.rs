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

//! One acknowledge across alerts, incidents and pages, through the router over the sqlite store.

use std::{collections::HashMap, sync::LazyLock};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode},
};
use base64::{Engine, prelude::BASE64_STANDARD};
use config::{
    meta::{
        alerts::{
            ack::AckSource,
            alert::Alert,
            priority::AlertPriority,
            state::{AlertState, StateUpdate},
        },
        audit::ChangeAction,
        folder::{Folder, FolderType},
        oncall::{
            ResponderRole, SubjectRef, SubjectType,
            response::{Response, ResponseEventKind, ResponseState},
        },
        organization::OrganizationType,
        self_reporting::usage::RunOutcome,
        user::{UserRole, UserType},
    },
    utils::time::now_micros,
};
use infra::table::{
    alert_acks, alert_incidents, alert_states, folders, oncall_policies, oncall_responses,
    org_users, organizations, users, users::UserRecord,
};
use o2_enterprise::enterprise::oncall::{escalation, routing, service, token};
use openobserve_core::alerts::{
    ack::{self, Groups, Problem},
    slack_view,
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, MutexGuard, OnceCell};
use tower::ServiceExt;

use crate::handler::http::router::create_app_router;

const PASSWORD: &str = "Complexpass#123";
const SALT: &str = "0123456789abcdef";
const FIRING: i64 = 1_760_000_000_000_000;

/// The meta store outlives a run and is shared with the crate's other tests: ids are per run.
static ORG: LazyLock<String> = LazyLock::new(|| format!("acme{}", now_micros()));
static USERS: LazyLock<[String; 5]> = LazyLock::new(|| {
    ["admin", "taker", "member", "stranger", "root"].map(|name| format!("{name}@{}.test", org()))
});

fn org() -> &'static str {
    &ORG
}
fn admin() -> &'static str {
    &USERS[0]
}
fn taker() -> &'static str {
    &USERS[1]
}
fn member() -> &'static str {
    &USERS[2]
}
fn stranger() -> &'static str {
    &USERS[3]
}
fn root() -> &'static str {
    &USERS[4]
}

/// Migrates the meta store once per test binary; two migrations at once collide.
pub(super) async fn meta_store() {
    static ONCE: OnceCell<()> = OnceCell::const_new();
    ONCE.get_or_init(|| async {
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).unwrap();
        infra::db::create_table().await.unwrap();
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();
    })
    .await;
}

/// Turns on-call on or off until the guard drops: the flag is process-wide.
pub(super) async fn oncall(enabled: bool) -> MutexGuard<'static, ()> {
    static SWITCH: Mutex<()> = Mutex::const_new(());
    let guard = SWITCH.lock().await;
    // SAFETY: only holders of this lock write the variable, and they read config after it.
    unsafe { std::env::set_var("O2_ONCALL_ENABLED", enabled.to_string()) };
    o2_enterprise::enterprise::common::config::refresh_config().unwrap();
    assert_eq!(o2_enterprise::enterprise::oncall::is_enabled(), enabled);
    guard
}

async fn seed() {
    organizations::add(org(), org(), OrganizationType::Custom)
        .await
        .unwrap();
    add_user(admin(), UserRole::Admin, "tok-admin").await;
    add_user(taker(), UserRole::Admin, "tok-taker").await;
    add_user(member(), UserRole::Viewer, "tok-member").await;
    add_user(stranger(), UserRole::Viewer, "tok-stranger").await;
    add_root().await;
    folders::put(
        org(),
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

async fn add_user(email: &str, role: UserRole, token: &str) {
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
    org_users::add(org(), email, role, token, None)
        .await
        .unwrap();
}

/// The ack tokens' signing keys derive from the root user's password.
async fn add_root() {
    users::add(UserRecord {
        email: root().to_string(),
        first_name: "R".to_string(),
        last_name: "T".to_string(),
        password: openobserve_core::auth::get_hash(PASSWORD, SALT),
        salt: SALT.to_string(),
        is_root: true,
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
}

async fn firing_alert(name: &str) -> String {
    let mut alert = Alert::default();
    alert.org_id = org().to_string();
    alert.name = name.to_string();
    alert.stream_name = "checkout".to_string();
    alert.enabled = true;
    alert.id = Some(<svix_ksuid::Ksuid as svix_ksuid::KsuidLike>::new(
        None, None,
    ));
    let alert = db::alerts::alert::set(org(), alert, true).await.unwrap();
    let alert_id = alert.id.unwrap().to_string();
    let state = AlertState {
        last_outcome: Some(RunOutcome::Firing),
        last_outcome_at: Some(FIRING),
        since: Some(FIRING),
        firing_started_at: Some(FIRING),
        ..AlertState::empty(&alert_id, "")
    };
    alert_states::persist(
        &StateUpdate {
            state: Some(state),
            transition: None,
        },
        None,
    )
    .await
    .unwrap();
    alert_id
}

async fn team(name: &str, members: &[&str]) -> String {
    let members: Vec<String> = members.iter().map(|m| m.to_string()).collect();
    service::create_team(org(), name, "UTC", None, &members)
        .await
        .unwrap()
        .id
}

/// A team with nobody on it, as older data can still hold; the service no longer creates one.
async fn empty_team(name: &str) -> String {
    infra::table::oncall_teams::create(org(), name, "UTC", None)
        .await
        .unwrap()
        .id
}

async fn alert_page(alert_id: &str, team_id: Option<&str>) -> Response {
    escalation::start_for_alert(
        org(),
        alert_id,
        alert_id,
        AlertPriority::P1,
        team_id,
        &HashMap::new(),
    )
    .await
    .unwrap()
    .expect("the firing pages")
}

/// An impacted page's subject, as `escalation::page_impacted` writes it.
fn impacted_subject(kind: SubjectType, origin_source: &str, team_id: &str) -> SubjectRef {
    SubjectRef::new(kind, format!("{origin_source}:impacted:{team_id}"), 1)
}

async fn impacted_page(origin: &Response, kind: SubjectType, team_id: &str) -> Response {
    oncall_responses::open(
        org(),
        &impacted_subject(kind, &origin.subject.source_id, team_id),
        Some(team_id),
        AlertPriority::P1.to_i32(),
        Some("impacted"),
        ResponderRole::Impacted,
        infra::table::oncall_responses::Provenance {
            origin_response_id: Some(&origin.id),
        },
    )
    .await
    .unwrap()
}

/// A saved alert with no firing row: its page outlived the firing.
async fn quiet_alert(name: &str) -> String {
    let mut alert = Alert::default();
    alert.org_id = org().to_string();
    alert.name = name.to_string();
    alert.stream_name = "checkout".to_string();
    alert.enabled = true;
    alert.id = Some(<svix_ksuid::Ksuid as svix_ksuid::KsuidLike>::new(
        None, None,
    ));
    let alert = db::alerts::alert::set(org(), alert, true).await.unwrap();
    alert.id.unwrap().to_string()
}

/// Makes every UPDATE of one row of `table` fail, as a lost database write would.
async fn fail_updates(name: &str, table: &str, key_column: &str, id: &str) {
    use sea_orm::ConnectionTrait;
    let db = infra::db::get_orm_client_rw().await;
    unfail(name).await;
    db.execute_unprepared(&format!(
        "CREATE TRIGGER {name} BEFORE UPDATE ON {table} WHEN OLD.{key_column} = '{id}' \
         BEGIN SELECT RAISE(ABORT, 'update fails'); END"
    ))
    .await
    .expect("fault");
}

async fn unfail(name: &str) {
    use sea_orm::ConnectionTrait;
    infra::db::get_orm_client_rw()
        .await
        .execute_unprepared(&format!("DROP TRIGGER IF EXISTS {name}"))
        .await
        .expect("unfault");
}

async fn incident_of(alert_id: &str, title: &str) -> String {
    let incident = alert_incidents::create(
        org(),
        "P2",
        json!({}),
        "alert",
        FIRING,
        Some(title.to_string()),
    )
    .await
    .unwrap();
    alert_incidents::add_alert_to_incident(&incident.id, alert_id, title, "alert", FIRING, "test")
        .await
        .unwrap();
    incident.id
}

async fn page(id: &str) -> Response {
    oncall_responses::get(org(), id).await.unwrap().unwrap()
}

async fn incident_holder(id: &str) -> (String, Option<String>) {
    let m = alert_incidents::get(org(), id).await.unwrap().unwrap();
    (m.status, m.acknowledged_by)
}

async fn row_holder(alert_id: &str) -> Option<(String, AckSource)> {
    alert_acks::get(org(), alert_id, "")
        .await
        .unwrap()
        .filter(|a| a.in_force_for(Some(FIRING)))
        .map(|a| (a.acked_by, a.ack_source))
}

async fn page_acks_by(response_id: &str, actor: &str) -> usize {
    oncall_responses::list_events(response_id)
        .await
        .unwrap()
        .iter()
        .filter(|e| e.kind == ResponseEventKind::Ack && e.actor == actor)
        .count()
}

fn app() -> Router {
    create_app_router(|_| Router::new())
}

async fn call_as(
    user: &str,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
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
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).to_string()));
    (status, value)
}

/// An unauthenticated form post, as a mail client or Twilio sends it.
async fn post_form(uri: &str, form: &str) -> (StatusCode, String) {
    let request = Request::builder()
        .method(Method::POST)
        .uri(uri)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Body::from(form.to_string()))
        .unwrap();
    let response = app().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).to_string())
}

async fn token_for(response_id: &str, user: &str, purpose: token::TokenPurpose) -> String {
    token::issue(
        org(),
        response_id,
        user,
        now_micros() + 3_600_000_000,
        purpose,
    )
    .await
    .unwrap()
}

async fn post(user: &str, uri: &str, body: Value) -> (StatusCode, Value) {
    call_as(user, Method::POST, uri, Some(body)).await
}

/// AK-1: an alert alone is its firing; in an incident, and behind an incident page, the incident.
async fn the_problem_is_the_incident_when_there_is_one_else_the_firing() {
    let alone = firing_alert("ak1-alone").await;
    let alone_page = alert_page(&alone, Some(&team("ak1", &[admin()]).await)).await;
    let by_page = ack::problem_of_page(org(), &alone_page.id).await.unwrap();
    assert!(
        matches!(&by_page, Problem::Firing { target, groups: Groups::All } if target.alert_id == alone),
        "{by_page:?}"
    );
    let joined = firing_alert("ak1-joined").await;
    let incident = incident_of(&joined, "AK1").await;
    let in_incident = ack::problem_of_alert(org(), &joined, Groups::All)
        .await
        .unwrap();
    assert_eq!(
        in_incident,
        Problem::Incident {
            org_id: org().into(),
            incident_id: incident.clone()
        }
    );
    let incident_page = escalation::start_for_incident(
        org(),
        &incident,
        "AK1",
        AlertPriority::P1,
        Some(&team("ak1-inc", &[admin()]).await),
        &HashMap::new(),
    )
    .await
    .unwrap()
    .expect("the incident pages");
    assert_eq!(
        ack::problem_of_page(org(), &incident_page.id)
            .await
            .unwrap(),
        in_incident
    );
}

/// AK-4, D26: every page action refuses someone who is neither an editor nor on a paged team.
async fn every_page_action_runs_the_one_rule() {
    let alert_id = firing_alert("ak4").await;
    let response = alert_page(&alert_id, Some(&team("ak4", &[member()]).await)).await;
    let base = format!("/api/{}/oncall/responses/{}", org(), response.id);
    for (verb, body) in [
        ("acknowledge", json!({})),
        ("unacknowledge", json!({})),
        ("resolve", json!({})),
        ("notes", json!({"body": "looking"})),
        ("snooze", json!({"minutes": 5})),
        ("handoff", json!({"to": admin()})),
        ("escalate", json!({})),
        ("confirm-recovery", json!({})),
    ] {
        let (status, body) = post(stranger(), &format!("{base}/{verb}"), body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{verb}: {body}");
        assert_eq!(body["code"], "ack_refused", "{verb}: {body}");
        assert_eq!(body["on_call"][0]["email"], member(), "{verb}: {body}");
    }
    assert_eq!(page(&response.id).await.state, ResponseState::Triggered);

    let (status, body) = post(member(), &format!("{base}/acknowledge"), json!({})).await;
    assert_eq!(status, StatusCode::OK, "a paged viewer may act: {body}");
    assert_eq!(body["ack"]["changed"], true, "{body}");
    assert_eq!(
        row_holder(&alert_id).await.map(|(who, _)| who).as_deref(),
        Some(member()),
        "a page press acknowledges the alert"
    );
    assert_eq!(page(&response.id).await.acked_by.as_deref(), Some(member()));
    assert_eq!(page_acks_by(&response.id, member()).await, 1, "AK-12");
}

/// AK-4: a teamless page has no ladder to move, and reading its view creates no policy for "".
async fn a_teamless_page_refuses_escalate_and_snooze_and_can_be_handed_off() {
    let alert_id = firing_alert("ak4-teamless").await;
    let response = alert_page(&alert_id, None).await;
    assert_eq!(response.team(), "", "{response:?}");
    let base = format!("/api/{}/oncall/responses/{}", org(), response.id);
    for (verb, body) in [("escalate", json!({})), ("snooze", json!({"minutes": 5}))] {
        let (status, body) = post(admin(), &format!("{base}/{verb}"), body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{verb}: {body}");
        assert!(body.to_string().contains("no team yet"), "{verb}: {body}");
    }
    let _ = slack_view::alert_message_view(org(), &alert_id, "", FIRING)
        .await
        .unwrap();
    // A teamless page has no room to post to, on ack or on unack.
    for verb in ["acknowledge", "unacknowledge"] {
        let (status, body) = post(admin(), &format!("{base}/{verb}"), json!({})).await;
        assert_eq!(status, StatusCode::OK, "{verb}: {body}");
    }
    assert!(
        oncall_policies::get_by_team(org(), "")
            .await
            .unwrap()
            .is_none(),
        "no policy row for team \"\""
    );
    let to = team("ak4-target", &[admin()]).await;
    let (status, body) = post(
        admin(),
        &format!("{base}/handoff"),
        json!({"to_team_id": to}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(&response.id).await.team(), to);
}

struct IncidentFixture {
    alert_id: String,
    incident_id: String,
    owner: String,
    impacted: String,
}

async fn incident_with_owner_and_impacted_pages(name: &str) -> IncidentFixture {
    let alert_id = firing_alert(name).await;
    let incident_id = incident_of(&alert_id, name).await;
    let owner = escalation::start_for_incident(
        org(),
        &incident_id,
        name,
        AlertPriority::P1,
        Some(&team(&format!("{name}-owner"), &[member()]).await),
        &HashMap::new(),
    )
    .await
    .unwrap()
    .expect("the incident pages its owner");
    let impacted_team = empty_team(&format!("{name}-impacted")).await;
    let impacted = oncall_responses::open(
        org(),
        &impacted_subject(SubjectType::Incident, &incident_id, &impacted_team),
        Some(&impacted_team),
        AlertPriority::P1.to_i32(),
        Some(name),
        ResponderRole::Impacted,
        infra::table::oncall_responses::Provenance {
            origin_response_id: Some(&owner.id),
        },
    )
    .await
    .unwrap();
    IncidentFixture {
        alert_id,
        incident_id,
        owner: owner.id,
        impacted: impacted.id,
    }
}

/// AK-8, AK-10, AK-12: an alert ack acknowledges its incident, its alert rows and every page.
async fn an_alert_ack_acknowledges_its_incident_and_stops_every_page(f: &IncidentFixture) {
    let ack = format!("/api/v2/{}/alerts/{}/ack", org(), f.alert_id);
    let (status, body) = post(admin(), &ack, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["changed"], true, "{body}");
    assert_eq!(body["incident"]["status"], "acknowledged", "{body}");
    let mut stopped: Vec<&str> = body["oncall"]["stopped"]
        .as_array()
        .map(|a| a.iter().filter_map(|p| p["team"].as_str()).collect())
        .unwrap_or_default();
    stopped.sort_unstable();
    assert_eq!(
        stopped,
        ["ak8-impacted", "ak8-owner"],
        "the toast names them: {body}"
    );
    assert_eq!(
        incident_holder(&f.incident_id).await,
        ("acknowledged".to_string(), Some(admin().to_string()))
    );
    assert_eq!(
        row_holder(&f.alert_id).await,
        Some((admin().to_string(), AckSource::Incident)),
        "the incident-source row carries the ack to other regions"
    );
    for id in [&f.owner, &f.impacted] {
        let p = page(id).await;
        assert_eq!(
            (p.state, p.acked_by.as_deref()),
            (ResponseState::Acknowledged, Some(admin())),
            "{id}"
        );
    }
    assert_eq!(page_acks_by(&f.owner, admin()).await, 1);

    let (status, body) = post(taker(), &ack, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["changed"], false, "already acknowledged: {body}");
    assert_eq!(
        incident_holder(&f.incident_id).await.1.as_deref(),
        Some(admin())
    );
}

/// AK-13: a take over moves the incident, its alerts' rows and every page to the new holder.
async fn a_take_over_moves_every_record(f: &IncidentFixture) {
    let uri = format!(
        "/api/v2/{}/alerts/incidents/{}/acknowledge",
        org(),
        f.incident_id
    );
    let (status, body) = post(taker(), &uri, json!({"take_over": true})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["changed"], true, "{body}");
    assert_eq!(
        incident_holder(&f.incident_id).await.1.as_deref(),
        Some(taker())
    );
    assert_eq!(
        row_holder(&f.alert_id).await.map(|(who, _)| who).as_deref(),
        Some(taker())
    );
    for id in [&f.owner, &f.impacted] {
        assert_eq!(page(id).await.acked_by.as_deref(), Some(taker()), "{id}");
    }
}

/// AK-14: unacknowledging a page clears the ack of its incident and of the incident's alerts.
async fn an_unack_clears_every_record(f: &IncidentFixture) {
    let uri = format!("/api/{}/oncall/responses/{}/unacknowledge", org(), f.owner);
    let (status, body) = post(member(), &uri, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ack"]["changed"], true, "{body}");
    assert_eq!(
        incident_holder(&f.incident_id).await,
        ("open".to_string(), None)
    );
    assert_eq!(row_holder(&f.alert_id).await, None);
    for id in [&f.owner, &f.impacted] {
        let p = page(id).await;
        assert_eq!(
            (p.state, p.acked_by),
            (ResponseState::Triggered, None),
            "the page the ack stopped restarts at step 1: {id}"
        );
    }
}

/// AK-5: the incident routes pass a paged viewer through and refuse a stranger with who can act.
async fn the_incident_routes_admit_a_paged_member_and_refuse_a_stranger(f: &IncidentFixture) {
    let uri = format!(
        "/api/v2/{}/alerts/incidents/{}/acknowledge",
        org(),
        f.incident_id
    );
    let (status, body) = post(stranger(), &uri, json!({})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["code"], "ack_refused", "{body}");
    // The status PATCH runs the same rule for acknowledging and for reopening an acknowledged one.
    let patch = format!(
        "/api/v2/{}/alerts/incidents/{}/update",
        org(),
        f.incident_id
    );
    let as_stranger = |status: &'static str| {
        call_as(
            stranger(),
            Method::PATCH,
            &patch,
            Some(json!({ "status": status })),
        )
    };
    let (status, body) = as_stranger("acknowledged").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["code"], "ack_refused", "{body}");
    assert_eq!(
        incident_holder(&f.incident_id).await,
        ("open".to_string(), None)
    );
    let (status, body) = call_as(member(), Method::POST, &uri, None).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "an empty body is a plain ack: {body}"
    );
    assert_eq!(
        incident_holder(&f.incident_id).await.1.as_deref(),
        Some(member())
    );
    let (status, body) = as_stranger("open").await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(
        incident_holder(&f.incident_id).await.1.as_deref(),
        Some(member())
    );
    let unack = format!(
        "/api/v2/{}/alerts/incidents/{}/unacknowledge",
        org(),
        f.incident_id
    );
    let (status, body) = call_as(member(), Method::POST, &unack, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(incident_holder(&f.incident_id).await.0, "open");
}

/// AK-9, D23: a firing joining an acknowledged incident takes the incident's ack.
async fn a_firing_joining_an_acknowledged_incident_is_acknowledged(f: &IncidentFixture) {
    let (status, body) = post(
        taker(),
        &format!(
            "/api/v2/{}/alerts/incidents/{}/acknowledge",
            org(),
            f.incident_id
        ),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let late = firing_alert("ak9-late").await;
    alert_incidents::add_alert_to_incident(&f.incident_id, &late, "late", "alert", FIRING, "test")
        .await
        .unwrap();
    ack::join_acked_incident(org(), &f.incident_id, &late).await;
    assert_eq!(
        row_holder(&late).await,
        Some((taker().to_string(), AckSource::Incident))
    );
}

/// P1-2, D27: a refused hand-off (same team, unknown team, outsider) changes nothing.
async fn a_refused_hand_off_keeps_the_ack_and_the_page() {
    let alert_id = firing_alert("p12").await;
    let owner = team("p12", &[admin()]).await;
    let response = alert_page(&alert_id, Some(&owner)).await;
    let (status, body) = post(
        admin(),
        &format!("/api/v2/{}/alerts/{alert_id}/ack", org()),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let uri = format!("/api/{}/oncall/responses/{}/handoff", org(), response.id);
    for (target, want) in [
        (json!({"to_team_id": owner}), StatusCode::BAD_REQUEST),
        (json!({"to_team_id": "no_such_team"}), StatusCode::NOT_FOUND),
        (
            json!({"to": "outsider@example.com"}),
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let to = target.to_string();
        let (status, body) = post(admin(), &uri, target).await;
        assert_eq!(status, want, "{to}: {body}");
        assert_eq!(
            row_holder(&alert_id).await.map(|(who, _)| who).as_deref(),
            Some(admin()),
            "{to}: the alert keeps its ack"
        );
        let kept = page(&response.id).await;
        assert_eq!(
            (kept.state, kept.acked_by.as_deref()),
            (ResponseState::Acknowledged, Some(admin())),
            "{to}: the page keeps its ack"
        );
    }
}

/// AK-15, D27: a hand-off clears the ack everywhere and pages only the new team.
async fn a_hand_off_clears_the_ack_and_moves_the_page() {
    let alert_id = firing_alert("ak15").await;
    let response = alert_page(&alert_id, Some(&team("ak15", &[admin()]).await)).await;
    let (status, body) = post(
        admin(),
        &format!("/api/v2/{}/alerts/{alert_id}/ack", org()),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(&response.id).await.state, ResponseState::Acknowledged);
    let to = team("ak15-target", &[taker()]).await;
    let (status, body) = post(
        admin(),
        &format!("/api/{}/oncall/responses/{}/handoff", org(), response.id),
        json!({"to_team_id": to}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        row_holder(&alert_id).await,
        None,
        "the alert reads unacknowledged"
    );
    let moved = page(&response.id).await;
    assert_eq!(
        (moved.team(), moved.state),
        (to.as_str(), ResponseState::Triggered)
    );
}

/// A9-R5: a hand-off seen before a finished hand-off is moved, and the new holder's ack stands.
async fn a_stale_hand_off_is_moved_and_keeps_the_new_holders_ack() {
    use config::meta::oncall::HandoffSeen;

    let alert_id = firing_alert("a9-stale").await;
    let response = alert_page(
        &alert_id,
        Some(&team("a9-stale", &[admin(), taker()]).await),
    )
    .await;
    let ack_uri = format!("/api/v2/{}/alerts/{alert_id}/ack", org());
    let (status, body) = post(admin(), &ack_uri, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let handoff = format!("/api/{}/oncall/responses/{}/handoff", org(), response.id);
    let first = json!({"ladder_run": 1, "acked_by": admin()});
    let (status, body) = post(admin(), &handoff, json!({"to": taker(), "seen": first})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = post(taker(), &ack_uri, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let held = (page(&response.id).await, row_holder(&alert_id).await);
    assert_eq!(held.0.acked_by.as_deref(), Some(taker()));
    assert_eq!(held.1.as_ref().map(|(by, _)| by.as_str()), Some(taker()));

    // Only the run tells this tap from a fresh one: the holder it names holds the page again.
    let seen = HandoffSeen {
        ladder_run: 1,
        acked_by: Some(taker().to_string()),
    };
    let problem = ack::problem_of_page(org(), &response.id).await.unwrap();
    let released =
        ack::release_for_seen_hand_off(&problem, admin(), AckSource::Oncall, &response.id, &seen)
            .await
            .unwrap();
    assert_eq!(released.unwrap_err().now.ladder_run, 2, "moved");
    let (status, body) = post(admin(), &handoff, json!({"to": admin(), "seen": seen})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["error"], "page_moved");
    assert_eq!(body["now"], json!({"ladder_run": 2, "acked_by": taker()}));
    assert_eq!(
        (page(&response.id).await, row_holder(&alert_id).await),
        held,
        "the new holder's ack and the page stand"
    );
}

/// A mute checks its target against the alerts cache, which no watcher fills in this binary.
async fn cache_alert(alert_id: &str) {
    let id = alert_id.parse().unwrap();
    let conn = infra::db::get_orm_client_ro().await;
    let found = db::alerts::alert::get_by_id(conn, org(), id)
        .await
        .unwrap()
        .unwrap();
    common::infra::config::ALERTS.write().await.insert(
        db::alerts::alert::cache_alert_key(org(), alert_id),
        (found.0, std::sync::Arc::new(found.1)),
    );
}

/// AK-18, D25: a mute in the UI snoozes the problem's open page until the mute ends.
async fn a_mute_snoozes_the_open_page() {
    let alert_id = firing_alert("ak18").await;
    let response = alert_page(&alert_id, Some(&team("ak18", &[admin()]).await)).await;
    cache_alert(&alert_id).await;
    let (status, body) = post(
        admin(),
        &format!("/api/v2/{}/alerts/{alert_id}/mute", org()),
        json!({"minutes": 30}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(
        body["pages"][0]["response_id"],
        response.id.as_str(),
        "{body}"
    );
    assert_eq!(body["pages"][0]["team"], "ak18", "{body}");
    let until = page(&response.id).await.snoozed_until.expect("snoozed");
    assert_eq!(body["pages"][0]["snoozed_until"], until, "{body}");
    assert!(until > now_micros() + 29 * 60 * 1_000_000, "{until}");
}

/// P1-1: an impacted page's Acknowledge acknowledges the whole problem (incident and alert).
async fn an_impacted_page_acknowledges_the_whole_problem() {
    let f = incident_with_owner_and_impacted_pages("p11-incident").await;
    let (status, body) = post(
        member(),
        &format!("/api/{}/oncall/responses/{}/acknowledge", org(), f.impacted),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        incident_holder(&f.incident_id).await,
        ("acknowledged".to_string(), Some(member().to_string()))
    );
    assert_eq!(page(&f.owner).await.acked_by.as_deref(), Some(member()));

    let alert_id = firing_alert("p11-alert").await;
    let owner = alert_page(&alert_id, Some(&team("p11-alert", &[member()]).await)).await;
    let impacted_team = empty_team("p11-alert-impacted").await;
    let impacted = impacted_page(&owner, SubjectType::Alert, &impacted_team).await;
    let uri = format!(
        "/api/{}/oncall/responses/{}/acknowledge",
        org(),
        impacted.id
    );
    let (status, body) = post(member(), &uri, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        row_holder(&alert_id).await.map(|(who, _)| who).as_deref(),
        Some(member())
    );
    assert_eq!(page(&owner.id).await.acked_by.as_deref(), Some(member()));
}

/// P1-3, decision 4: a page whose alert no longer fires still stops, and restarts on Unacknowledge.
async fn a_page_whose_alert_stopped_firing_still_stops_and_restarts() {
    let alert_id = quiet_alert("p13").await;
    let response = alert_page(&alert_id, Some(&team("p13", &[admin()]).await)).await;
    let base = format!("/api/{}/oncall/responses/{}", org(), response.id);
    let (status, body) = post(admin(), &format!("{base}/acknowledge"), json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(&response.id).await.state, ResponseState::Acknowledged);
    let (status, body) = post(admin(), &format!("{base}/unacknowledge"), json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(&response.id).await.state, ResponseState::Triggered);
}

/// P2-1, D26: promoting a page to an incident runs the one rule.
async fn promote_runs_the_one_rule() {
    let alert_id = firing_alert("p21").await;
    let response = alert_page(&alert_id, Some(&team("p21", &[member()]).await)).await;
    let (status, body) = post(
        stranger(),
        &format!("/api/{}/oncall/responses/{}/promote", org(), response.id),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["code"], "ack_refused", "{body}");
}

/// P2-2 and the [weak] tags: a page step that fails is finished by the next press.
async fn a_failed_page_step_is_finished_by_the_next_press() {
    let alert_id = firing_alert("weak").await;
    let response = alert_page(&alert_id, Some(&team("weak", &[admin(), taker()]).await)).await;
    let ack = format!("/api/v2/{}/alerts/{alert_id}/ack", org());
    let stuck = "weak_page_step_fails";

    fail_updates(stuck, "oncall_responses", "id", &response.id).await;
    let (status, body) = post(admin(), &ack, json!({})).await;
    unfail(stuck).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["oncall"]["still_paging"][0]["response_id"],
        response.id.as_str(),
        "{body}"
    );
    assert_eq!(page(&response.id).await.state, ResponseState::Triggered);
    let (status, body) = post(taker(), &ack, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["changed"], false, "Ana's ack stands: {body}");
    assert_eq!(
        page(&response.id).await.acked_by.as_deref(),
        Some(admin()),
        "finished as the holder"
    );

    fail_updates(stuck, "oncall_responses", "id", &response.id).await;
    let (status, body) = post(taker(), &ack, json!({"take_over": true})).await;
    unfail(stuck).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        row_holder(&alert_id).await.map(|(w, _)| w).as_deref(),
        Some(taker())
    );
    assert_eq!(page(&response.id).await.acked_by.as_deref(), Some(admin()));
    let (status, body) = post(taker(), &ack, json!({"take_over": true})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        page(&response.id).await.acked_by.as_deref(),
        Some(taker()),
        "the retry moves the page"
    );

    let unack = format!("/api/v2/{}/alerts/{alert_id}/unack", org());
    fail_updates(stuck, "oncall_responses", "id", &response.id).await;
    let (status, body) = post(taker(), &unack, json!({})).await;
    unfail(stuck).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(row_holder(&alert_id).await, None);
    assert_eq!(page(&response.id).await.state, ResponseState::Acknowledged);
    let (status, body) = post(taker(), &unack, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        page(&response.id).await.state,
        ResponseState::Triggered,
        "the next unack restarts it"
    );
}

/// The mute [weak] tag: a page the mute could not snooze says why.
async fn a_mute_says_why_a_page_was_not_snoozed() {
    let alert_id = firing_alert("mute-teamless").await;
    let response = alert_page(&alert_id, None).await;
    cache_alert(&alert_id).await;
    let (status, body) = post(
        admin(),
        &format!("/api/v2/{}/alerts/{alert_id}/mute", org()),
        json!({"minutes": 30}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(
        body["pages"][0]["response_id"],
        response.id.as_str(),
        "{body}"
    );
    assert!(
        body["pages"][0]["refused"]
            .as_str()
            .is_some_and(|why| why.contains("no team yet")),
        "{body}"
    );
}

/// The hand-off [weak] tag: a release that fails stops the hand-off, so the page is not moved.
async fn a_failed_release_stops_the_hand_off() {
    let alert_id = firing_alert("release-fails").await;
    let response = alert_page(&alert_id, Some(&team("release-fails", &[admin()]).await)).await;
    let (status, body) = post(
        admin(),
        &format!("/api/v2/{}/alerts/{alert_id}/ack", org()),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let to = team("release-fails-target", &[taker()]).await;
    let stuck = "release_fails";
    fail_updates(stuck, "alert_acks", "alert_id", &alert_id).await;
    let (status, body) = post(
        admin(),
        &format!("/api/{}/oncall/responses/{}/handoff", org(), response.id),
        json!({"to_team_id": to}),
    )
    .await;
    unfail(stuck).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
    let kept = page(&response.id).await;
    assert_ne!(kept.team(), to, "the page was not handed off");
    assert_eq!(kept.state, ResponseState::Acknowledged);
}

/// AK-15: a hand-off to one person clears the ack and restarts the page for them.
async fn a_hand_off_to_a_person_clears_the_ack() {
    let alert_id = firing_alert("ak15-person").await;
    let response = alert_page(
        &alert_id,
        Some(&team("ak15-person", &[admin(), taker()]).await),
    )
    .await;
    let (status, body) = post(
        admin(),
        &format!("/api/v2/{}/alerts/{alert_id}/ack", org()),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = post(
        admin(),
        &format!("/api/{}/oncall/responses/{}/handoff", org(), response.id),
        json!({"to": taker()}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(row_holder(&alert_id).await, None);
    let moved = page(&response.id).await;
    assert_eq!(
        (moved.state, moved.acked_by),
        (ResponseState::Triggered, None)
    );
}

/// P3: a failed read of the firing's incident is an error, not an ack of the firing alone.
async fn a_failed_incident_read_is_an_error() {
    use sea_orm::ConnectionTrait;
    let alert_id = firing_alert("p3-incident-read").await;
    let db = infra::db::get_orm_client_rw().await;
    db.execute_unprepared("ALTER TABLE alert_incident_alerts RENAME TO alert_incident_alerts_gone")
        .await
        .unwrap();
    let got = ack::problem_of_alert(org(), &alert_id, Groups::All).await;
    db.execute_unprepared("ALTER TABLE alert_incident_alerts_gone RENAME TO alert_incident_alerts")
        .await
        .unwrap();
    assert!(matches!(got, Err(ack::AckError::Internal(_))), "{got:?}");
}

/// N1, R3-1, R3-3: on a closed page the one rule runs first; who may act gets the page's own
/// answer.
async fn a_press_on_a_closed_page_answers_from_the_page() {
    let alert_id = quiet_alert("n1").await;
    let response = alert_page(&alert_id, Some(&team("n1", &[member()]).await)).await;
    escalation::resolve(org(), &response.id, admin(), None, None)
        .await
        .unwrap();
    let base = format!("/api/{}/oncall/responses/{}", org(), response.id);
    for verb in ["acknowledge", "unacknowledge"] {
        let (status, body) = post(stranger(), &format!("{base}/{verb}"), json!({})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{verb}: {body}");
        let (status, body) = post(admin(), &format!("{base}/{verb}"), json!({})).await;
        assert_eq!(status, StatusCode::OK, "{verb}: {body}");
        assert_eq!(body["state"], "resolved", "{verb}: {body}");
        assert_eq!(body["ack"]["changed"], false, "N1: {verb}: {body}");
    }
    let link = token_for(&response.id, stranger(), token::TokenPurpose::Link).await;
    let (status, body) = post_form(
        &format!("/api/v2/{}/oncall/ack", org()),
        &format!("token={link}"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let link = token_for(&response.id, admin(), token::TokenPurpose::Link).await;
    let ((status, body), changes) = changes_of(post_form(
        &format!("/api/v2/{}/oncall/ack", org()),
        &format!("token={link}"),
    ));
    assert_eq!(status, StatusCode::OK, "the outcome page: {body}");
    assert_eq!(changes, [], "a press on a closed page changes nothing");
    let voice = token_for(&response.id, stranger(), token::TokenPurpose::Voice).await;
    let (status, body) = post_form(
        &format!("/api/v2/{}/oncall/ack/voice/{voice}", org()),
        "Digits=4",
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.contains("can&apos;t be changed by phone"), "{body}");
    let voice = token_for(&response.id, admin(), token::TokenPurpose::Voice).await;
    let ((status, body), changes) = changes_of(post_form(
        &format!("/api/v2/{}/oncall/ack/voice/{voice}", org()),
        "Digits=4",
    ));
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.contains("already resolved"), "{body}");
    assert_eq!(changes, [], "a press on a closed page changes nothing");
}

/// R3-2: a press on the older of two open pages of an alert that stopped firing stops that page.
async fn a_press_on_an_older_open_page_stops_it() {
    let alert_id = quiet_alert("r32").await;
    let team_id = team("r32", &[admin()]).await;
    let page_of = |firing: u32| {
        let (alert_id, team_id) = (alert_id.clone(), team_id.clone());
        async move {
            oncall_responses::open(
                org(),
                &SubjectRef::new(SubjectType::Alert, alert_id, firing),
                Some(&team_id),
                AlertPriority::P1.to_i32(),
                Some("r32"),
                ResponderRole::Owner,
                infra::table::oncall_responses::Provenance::default(),
            )
            .await
            .unwrap()
        }
    };
    let older = page_of(1).await;
    let newer = page_of(2).await;
    let (status, body) = post(
        admin(),
        &format!("/api/{}/oncall/responses/{}/acknowledge", org(), older.id),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(&older.id).await.state, ResponseState::Acknowledged);
    assert_eq!(
        page(&newer.id).await.state,
        ResponseState::Acknowledged,
        "D19"
    );
    let phone_alert = quiet_alert("r32-phone").await;
    let open_page = |firing: u32| {
        let (alert_id, team_id) = (phone_alert.clone(), team_id.clone());
        async move {
            oncall_responses::open(
                org(),
                &SubjectRef::new(SubjectType::Alert, alert_id, firing),
                Some(&team_id),
                AlertPriority::P1.to_i32(),
                Some("r32"),
                ResponderRole::Owner,
                infra::table::oncall_responses::Provenance::default(),
            )
            .await
            .unwrap()
        }
    };
    let first = open_page(1).await;
    open_page(2).await;
    let voice = token_for(&first.id, admin(), token::TokenPurpose::Voice).await;
    let (status, body) = post_form(
        &format!("/api/v2/{}/oncall/ack/voice/{voice}", org()),
        "Digits=4",
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        page(&first.id).await.state,
        ResponseState::Acknowledged,
        "{body}"
    );
}

/// D34: unack restarts, and take over moves, only the current firing's page; ack stops both.
async fn a_leftover_page_stays_stopped_on_unack_and_take_over() {
    let alert_id = quiet_alert("d34").await;
    let team_id = team("d34", &[admin(), taker()]).await;
    let open_page = |firing: u32| {
        let (alert_id, team_id) = (alert_id.clone(), team_id.clone());
        async move {
            oncall_responses::open(
                org(),
                &SubjectRef::new(SubjectType::Alert, alert_id, firing),
                Some(&team_id),
                AlertPriority::P1.to_i32(),
                Some("d34"),
                ResponderRole::Owner,
                infra::table::oncall_responses::Provenance::default(),
            )
            .await
            .unwrap()
        }
    };
    let old = open_page(1).await;
    let now = open_page(2).await;
    let base = format!("/api/{}/oncall/responses/{}", org(), now.id);
    let (status, body) = post(admin(), &format!("{base}/acknowledge"), json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        page(&old.id).await.acked_by.as_deref(),
        Some(admin()),
        "ack stops both"
    );
    let (status, body) = post(
        taker(),
        &format!("{base}/acknowledge"),
        json!({"take_over": true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(&now.id).await.acked_by.as_deref(), Some(taker()));
    assert_eq!(
        page(&old.id).await.acked_by.as_deref(),
        Some(admin()),
        "the leftover stays"
    );
    escalation::acknowledge_as(org(), &now.id, taker())
        .await
        .unwrap();
    let (status, body) = post(taker(), &format!("{base}/unacknowledge"), json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(&now.id).await.state, ResponseState::Triggered);
    assert_eq!(
        page(&old.id).await.state,
        ResponseState::Acknowledged,
        "a dead firing never pages again"
    );
}

/// D35: the team of any open page of the alert, a leftover included, may act.
async fn a_leftover_pages_team_is_a_responder() {
    let alert_id = quiet_alert("d35").await;
    let open_page = |firing: u32, team_id: String| {
        let alert_id = alert_id.clone();
        async move {
            oncall_responses::open(
                org(),
                &SubjectRef::new(SubjectType::Alert, alert_id, firing),
                Some(&team_id),
                AlertPriority::P1.to_i32(),
                Some("d35"),
                ResponderRole::Owner,
                infra::table::oncall_responses::Provenance::default(),
            )
            .await
            .unwrap()
        }
    };
    open_page(1, team("d35-old", &[member()]).await).await;
    let now = open_page(2, empty_team("d35-now").await).await;
    let (status, body) = post(
        member(),
        &format!("/api/{}/oncall/responses/{}/acknowledge", org(), now.id),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

/// N2: a page step that took no effect does not report a change.
async fn a_press_that_changes_nothing_says_so() {
    use sea_orm::ConnectionTrait;
    let alert_id = quiet_alert("n2").await;
    let response = alert_page(&alert_id, Some(&team("n2", &[admin()]).await)).await;
    let name = "n2_page_update_ignored";
    unfail(name).await;
    infra::db::get_orm_client_rw()
        .await
        .execute_unprepared(&format!(
            "CREATE TRIGGER {name} BEFORE UPDATE ON oncall_responses WHEN OLD.id = '{}' \
             BEGIN SELECT RAISE(IGNORE); END",
            response.id
        ))
        .await
        .unwrap();
    let (status, body) = post(
        admin(),
        &format!(
            "/api/{}/oncall/responses/{}/acknowledge",
            org(),
            response.id
        ),
        json!({}),
    )
    .await;
    unfail(name).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ack"]["changed"], false, "{body}");
}

/// OSS-N3: a restart whose trigger is not armed still took effect, and the unack says so.
async fn an_unack_whose_restart_lost_its_trigger_still_reports_it() {
    use sea_orm::ConnectionTrait;
    let alert_id = quiet_alert("n3").await;
    let response = alert_page(&alert_id, Some(&team("n3", &[admin()]).await)).await;
    escalation::acknowledge_as(org(), &response.id, admin())
        .await
        .unwrap();
    let name = "n3_trigger_insert_fails";
    unfail(name).await;
    infra::db::get_orm_client_rw()
        .await
        .execute_unprepared(&format!(
            "CREATE TRIGGER {name} BEFORE INSERT ON scheduled_jobs WHEN NEW.module_key = '{}' \
             BEGIN SELECT RAISE(ABORT, 'insert fails'); END",
            response.id
        ))
        .await
        .unwrap();
    let (status, body) = post(
        admin(),
        &format!(
            "/api/{}/oncall/responses/{}/unacknowledge",
            org(),
            response.id
        ),
        json!({}),
    )
    .await;
    unfail(name).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(&response.id).await.state, ResponseState::Triggered);
    assert_eq!(
        body["ack"]["changed"], true,
        "the restart took effect: {body}"
    );
}

/// N5: a failed read of the problem's pages is an error, not an ack that pages on.
async fn a_failed_page_read_is_an_error() {
    use sea_orm::ConnectionTrait;
    let alert_id = firing_alert("n5").await;
    let db = infra::db::get_orm_client_rw().await;
    db.execute_unprepared("ALTER TABLE oncall_responses RENAME TO oncall_responses_gone")
        .await
        .unwrap();
    let (status, body) = post(
        admin(),
        &format!("/api/v2/{}/alerts/{alert_id}/ack", org()),
        json!({}),
    )
    .await;
    let target = ack::resolve_target(org(), &alert_id).await.unwrap();
    let pages =
        ack::snooze_pages_until(&target, admin(), now_micros() + 60_000_000, now_micros()).await;
    db.execute_unprepared("ALTER TABLE oncall_responses_gone RENAME TO oncall_responses")
        .await
        .unwrap();
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
    assert!(row_holder(&alert_id).await.is_none(), "nothing written");
    assert!(
        pages.len() == 1 && pages[0].refused.is_some(),
        "N4: a mute says its pages could not be read: {pages:?}"
    );
}

#[derive(Clone, Copy, Debug)]
enum Surface {
    AlertRoute,
    IncidentRoute,
    PageRoute,
    EmailLink,
    PhoneKey,
}

/// `step`'s output and what it records on this thread, as (object type, object id, action).
fn changes_of<T>(
    step: impl std::future::Future<Output = T>,
) -> (T, Vec<(String, String, Option<ChangeAction>)>) {
    let capture = o2_enterprise::enterprise::common::auditor::capture_changes();
    // The capture is per thread, so the step runs to its end on this one.
    let out = tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(step));
    let field = |value: Option<String>| value.unwrap_or_default();
    let changes = capture
        .take()
        .into_iter()
        .map(|row| {
            let (object_type, object_id) = (row.v2.object_type, row.v2.object_id);
            (field(object_type), field(object_id), row.v2.action)
        })
        .collect();
    (out, changes)
}

/// Presses Acknowledge on one surface as the paged member.
async fn press(surface: Surface, f: &IncidentFixture) {
    let ok = |status: StatusCode, body: &str| {
        assert!(
            status.is_success() || status == StatusCode::SEE_OTHER,
            "{surface:?}: {status} {body}"
        )
    };
    match surface {
        Surface::AlertRoute => {
            let uri = format!("/api/v2/{}/alerts/{}/ack", org(), f.alert_id);
            let (status, body) = post(member(), &uri, json!({})).await;
            ok(status, &body.to_string());
        }
        Surface::IncidentRoute => {
            let uri = format!(
                "/api/v2/{}/alerts/incidents/{}/acknowledge",
                org(),
                f.incident_id
            );
            let (status, body) = post(member(), &uri, json!({})).await;
            ok(status, &body.to_string());
        }
        Surface::PageRoute => {
            let uri = format!("/api/{}/oncall/responses/{}/acknowledge", org(), f.owner);
            let (status, body) = post(member(), &uri, json!({})).await;
            ok(status, &body.to_string());
        }
        Surface::EmailLink => {
            let tok = token_for(&f.owner, member(), token::TokenPurpose::Link).await;
            let (status, body) = post_form(
                &format!("/api/v2/{}/oncall/ack", org()),
                &format!("token={tok}"),
            )
            .await;
            ok(status, &body);
        }
        Surface::PhoneKey => {
            let tok = token_for(&f.owner, member(), token::TokenPurpose::Voice).await;
            let (status, body) = post_form(
                &format!("/api/v2/{}/oncall/ack/voice/{tok}", org()),
                "Digits=4",
            )
            .await;
            ok(status, &body);
            assert!(body.contains("Acknowledged"), "{surface:?}: {body}");
        }
    }
}

/// AK-2: a press on every surface writes the incident, its alert rows and every page.
async fn every_surface_reaches_the_one_ack() {
    for surface in [
        Surface::AlertRoute,
        Surface::IncidentRoute,
        Surface::PageRoute,
        Surface::EmailLink,
        Surface::PhoneKey,
    ] {
        let f = incident_with_owner_and_impacted_pages(&format!("ak2-{surface:?}")).await;
        let (_, changes) = changes_of(press(surface, &f));
        let recorded = match surface {
            Surface::EmailLink | Surface::PhoneKey => {
                vec![(
                    "incident".into(),
                    f.incident_id.clone(),
                    Some(ChangeAction::Ack),
                )]
            }
            _ => vec![],
        };
        assert_eq!(
            changes, recorded,
            "{surface:?}: a route's change is its request row"
        );
        assert_eq!(
            incident_holder(&f.incident_id).await,
            ("acknowledged".to_string(), Some(member().to_string())),
            "{surface:?}"
        );
        assert_eq!(
            row_holder(&f.alert_id).await,
            Some((member().to_string(), AckSource::Incident)),
            "{surface:?}"
        );
        for id in [&f.owner, &f.impacted] {
            assert_eq!(
                page(id).await.acked_by.as_deref(),
                Some(member()),
                "{surface:?}: {id}"
            );
        }
    }
}

/// R-B12: releasing a leaver records each page it cleared, and nothing once they hold none.
async fn a_leaver_release_records_the_page_it_cleared() {
    let f = incident_with_owner_and_impacted_pages("leaver").await;
    press(Surface::PageRoute, &f).await;
    let pages = std::slice::from_ref(&f.owner);
    let reason = format!("page released: {} left the team", member());
    let update = Some(ChangeAction::Update);
    let released = (
        "oncall_response".to_string(),
        f.owner.clone(),
        update,
        reason,
    );
    let capture = o2_enterprise::enterprise::common::auditor::capture_changes();
    for want in [vec![released], vec![]] {
        let release = ack::release_leaver_pages(org(), pages, member(), "left the team");
        tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(release));
        let rows = capture.take().into_iter().map(|row| row.v2);
        let got: Vec<_> = rows
            .filter_map(|row| Some((row.object_type?, row.object_id?, row.action, row.reason?)))
            .collect();
        assert_eq!(got, want);
    }
}

/// AK-4: the phone and the email link run the one rule too, though the token names its person.
async fn the_phone_and_the_link_refuse_someone_the_rule_refuses() {
    let f = incident_with_owner_and_impacted_pages("ak4-tokens").await;
    let voice = token_for(&f.owner, stranger(), token::TokenPurpose::Voice).await;
    let (status, body) = post_form(
        &format!("/api/v2/{}/oncall/ack/voice/{voice}", org()),
        "Digits=4",
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.contains("can&apos;t be changed by phone"), "{body}");
    let link = token_for(&f.owner, stranger(), token::TokenPurpose::Link).await;
    let (status, body) = post_form(
        &format!("/api/v2/{}/oncall/ack", org()),
        &format!("token={link}"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(
        incident_holder(&f.incident_id).await,
        ("open".to_string(), None)
    );
    assert_eq!(page(&f.owner).await.state, ResponseState::Triggered);
}

/// D36: a page whose alert is gone is acknowledged on its own and can be taken over.
async fn a_page_whose_alert_is_gone_can_be_taken_over() {
    let response = alert_page("al-deleted", Some(&team("gone", &[member()]).await)).await;
    let uri = format!(
        "/api/{}/oncall/responses/{}/acknowledge",
        org(),
        response.id
    );
    let (status, body) = post(member(), &uri, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(&response.id).await.acked_by.as_deref(), Some(member()));

    let (status, body) = post(admin(), &uri, json!({ "take_over": true })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["ack"]["changed"], true, "{body}");
    assert_eq!(page(&response.id).await.acked_by.as_deref(), Some(admin()));
}

/// D24: with OpenFGA on, edit on any one alert of the incident admits the actor.
async fn openfga_edit_on_any_alert_of_an_incident_admits() {
    let first = firing_alert("d24-first").await;
    let incident_id = incident_of(&first, "D24").await;
    let second = firing_alert("d24-second").await;
    alert_incidents::add_alert_to_incident(&incident_id, &second, "second", "alert", FIRING, "t")
        .await
        .unwrap();
    let problem = Problem::Incident {
        org_id: org().into(),
        incident_id,
    };
    let only = |id: String| {
        move |t: ack::AckTarget| {
            let id = id.clone();
            async move { Ok(t.alert_id == id) }
        }
    };
    let admits = |id: String| ack::try_may_edit_any_alert_with(&problem, only(id));
    assert!(matches!(admits(second.clone()).await, Ok(true)));
    assert!(matches!(admits(first.clone()).await, Ok(true)));
    assert!(matches!(admits("none".into()).await, Ok(false)));
}

/// Presses Resolve as an admin on the page route (UI, bulk, Slack), incident PATCH or phone key 6.
async fn resolve_on(surface: Surface, f: &IncidentFixture) {
    let (status, body) = match surface {
        Surface::IncidentRoute => {
            let uri = format!(
                "/api/v2/{}/alerts/incidents/{}/update",
                org(),
                f.incident_id
            );
            let (status, body) = call_as(
                admin(),
                Method::PATCH,
                &uri,
                Some(json!({"status": "resolved"})),
            )
            .await;
            (status, body.to_string())
        }
        Surface::PageRoute => {
            let uri = format!("/api/{}/oncall/responses/{}/resolve", org(), f.owner);
            let (status, body) = post(admin(), &uri, json!({})).await;
            (status, body.to_string())
        }
        Surface::PhoneKey => {
            let tok = token_for(&f.owner, admin(), token::TokenPurpose::Voice).await;
            post_form(
                &format!("/api/v2/{}/oncall/ack/voice/{tok}", org()),
                "Digits=6",
            )
            .await
        }
        Surface::AlertRoute | Surface::EmailLink => unreachable!("no Resolve on {surface:?}"),
    };
    assert_eq!(status, StatusCode::OK, "{surface:?}: {body}");
}

/// R7: a person's Resolve on every surface ends the problem's ack and restarts no page.
async fn every_resolve_ends_the_acknowledgement() {
    for surface in [
        Surface::PageRoute,
        Surface::IncidentRoute,
        Surface::PhoneKey,
    ] {
        let f = incident_with_owner_and_impacted_pages(&format!("r7-{surface:?}")).await;
        let ack = format!("/api/v2/{}/alerts/{}/ack", org(), f.alert_id);
        let (status, body) = post(member(), &ack, json!({})).await;
        assert_eq!(status, StatusCode::OK, "{surface:?}: {body}");
        let (_, changes) = changes_of(resolve_on(surface, &f));
        let recorded = match surface {
            Surface::PhoneKey => {
                let resolved = Some(ChangeAction::Resolve);
                vec![("oncall_response".into(), f.owner.clone(), resolved)]
            }
            _ => vec![],
        };
        assert_eq!(changes, recorded, "{surface:?}");
        assert_eq!(row_holder(&f.alert_id).await, None, "{surface:?}");
        assert_eq!(
            incident_holder(&f.incident_id).await.0,
            match surface {
                Surface::IncidentRoute => "resolved",
                _ => "open",
            },
            "{surface:?}"
        );
        if !matches!(surface, Surface::IncidentRoute) {
            let kinds: Vec<String> = infra::table::incident_events::get(org(), &f.incident_id)
                .await
                .unwrap()
                .iter()
                .map(|e| serde_json::to_value(e).unwrap()["type"].to_string())
                .collect();
            assert!(
                kinds.iter().any(|k| k == "\"AckEndedByPageResolve\"")
                    && !kinds.iter().any(|k| k == "\"Reopened\""),
                "{surface:?}: the timeline says why the ack ended: {kinds:?}"
            );
            assert_eq!(page(&f.owner).await.state, ResponseState::Resolved);
            let left = page(&f.impacted).await;
            assert_eq!(
                (left.state, left.acked_by.as_deref()),
                (ResponseState::Acknowledged, Some(member())),
                "{surface:?}: the problem's other pages are left as they are"
            );
        }
    }
}

/// R7 [weak]: the page closes first; a failed clear is an error and a retried Resolve clears it.
async fn a_failed_clear_is_an_error_and_a_retried_resolve_clears_it() {
    for retry in [Surface::PageRoute, Surface::PhoneKey] {
        let name = format!("r7-clear-fails-{retry:?}");
        let alert_id = firing_alert(&name).await;
        let response = alert_page(&alert_id, Some(&team(&name, &[admin()]).await)).await;
        let (status, body) = post(
            admin(),
            &format!("/api/v2/{}/alerts/{alert_id}/ack", org()),
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let uri = format!("/api/{}/oncall/responses/{}/resolve", org(), response.id);
        let stuck = "r7_clear_fails";
        fail_updates(stuck, "alert_acks", "alert_id", &alert_id).await;
        let (status, body) = post(admin(), &uri, json!({})).await;
        unfail(stuck).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
        assert_eq!(page(&response.id).await.state, ResponseState::Resolved);
        assert_eq!(
            row_holder(&alert_id).await.map(|(who, _)| who).as_deref(),
            Some(admin())
        );
        let (status, body) = match retry {
            Surface::PhoneKey => {
                let tok = token_for(&response.id, admin(), token::TokenPurpose::Voice).await;
                post_form(
                    &format!("/api/v2/{}/oncall/ack/voice/{tok}", org()),
                    "Digits=6",
                )
                .await
            }
            _ => {
                let (status, body) = post(admin(), &uri, json!({})).await;
                (status, body.to_string())
            }
        };
        assert_eq!(status, StatusCode::OK, "{retry:?}: {body}");
        assert_eq!(row_holder(&alert_id).await, None, "{retry:?}");
    }
}

/// R7 [weak] on the incident: a re-sent Resolve finishes a failed clear with no second event.
async fn a_failed_incident_clear_is_finished_by_resolving_again() {
    let f = incident_with_owner_and_impacted_pages("r7-incident-clear-fails").await;
    let (status, body) = post(
        member(),
        &format!("/api/v2/{}/alerts/{}/ack", org(), f.alert_id),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let patch = format!(
        "/api/v2/{}/alerts/incidents/{}/update",
        org(),
        f.incident_id
    );
    let resolve = || {
        call_as(
            admin(),
            Method::PATCH,
            &patch,
            Some(json!({"status": "resolved"})),
        )
    };
    let stuck = "r7_incident_clear_fails";
    fail_updates(stuck, "alert_acks", "alert_id", &f.alert_id).await;
    let (status, body) = resolve().await;
    unfail(stuck).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
    assert_eq!(incident_holder(&f.incident_id).await.0, "resolved");
    assert!(row_holder(&f.alert_id).await.is_some());

    let (status, body) = resolve().await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(row_holder(&f.alert_id).await, None);
    let resolved = infra::table::incident_events::get(org(), &f.incident_id)
        .await
        .unwrap()
        .iter()
        .filter(|e| serde_json::to_value(e).unwrap()["type"] == "Resolved")
        .count();
    assert_eq!(resolved, 1, "the retry writes no second resolved event");
}

/// Re-fires the alert's one row at `at`, as a firing after a recovery does.
async fn refire(alert_id: &str, at: i64) {
    let state = AlertState {
        last_outcome: Some(RunOutcome::Firing),
        last_outcome_at: Some(at),
        since: Some(at),
        firing_started_at: Some(at),
        ..AlertState::empty(alert_id, "")
    };
    alert_states::persist(
        &StateUpdate {
            state: Some(state),
            transition: None,
        },
        None,
    )
    .await
    .unwrap();
}

/// Who holds the ack of the alert's firing that started at `firing`.
async fn holder_of(alert_id: &str, firing: i64) -> Option<String> {
    alert_acks::get(org(), alert_id, "")
        .await
        .unwrap()
        .filter(|a| a.in_force_for(Some(firing)))
        .map(|a| a.acked_by)
}

/// N1: a page covers firings up to its close, so a gate-held open page covers a re-fire.
async fn a_resolve_ends_the_firings_its_page_covered_up_to_its_close() {
    let alert_id = firing_alert("n1-cover").await;
    let page_of = alert_page(&alert_id, Some(&team("n1-cover", &[admin()]).await)).await;
    let ack = format!("/api/v2/{}/alerts/{alert_id}/ack", org());
    let uri = format!("/api/{}/oncall/responses/{}/resolve", org(), page_of.id);

    let during_gate = page_of.opened_at + 1;
    refire(&alert_id, during_gate).await;
    let (status, body) = post(admin(), &ack, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = post(admin(), &uri, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        holder_of(&alert_id, during_gate).await,
        None,
        "the open page was the re-fire's page"
    );

    let after_close = page(&page_of.id).await.closed_at.unwrap() + 1_000_000;
    refire(&alert_id, after_close).await;
    let (status, body) = post(admin(), &ack, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = post(admin(), &uri, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        holder_of(&alert_id, after_close).await.as_deref(),
        Some(admin()),
        "a closed page does not cover a later firing"
    );
}

/// N2: a re-sent incident Resolve re-runs the on-call repair a first failure only logged.
async fn a_resent_incident_resolve_repairs_its_pages() {
    use sea_orm::ConnectionTrait;
    let f = incident_with_owner_and_impacted_pages("n2-repair").await;
    let patch = format!(
        "/api/v2/{}/alerts/incidents/{}/update",
        org(),
        f.incident_id
    );
    let resolve = || {
        call_as(
            admin(),
            Method::PATCH,
            &patch,
            Some(json!({"status": "resolved"})),
        )
    };
    let recovered = || async {
        oncall_responses::list_events(&f.owner)
            .await
            .unwrap()
            .iter()
            .any(|e| e.kind == ResponseEventKind::Recovery)
    };
    let stuck = "n2_recovery_fails";
    unfail(stuck).await;
    infra::db::get_orm_client_rw()
        .await
        .execute_unprepared(&format!(
            "CREATE TRIGGER {stuck} BEFORE INSERT ON oncall_response_events \
             WHEN NEW.response_id = '{}' BEGIN SELECT RAISE(ABORT, 'insert fails'); END",
            f.owner
        ))
        .await
        .expect("fault");
    let (status, body) = resolve().await;
    unfail(stuck).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!recovered().await, "the first recovery failed");

    let (status, body) = resolve().await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(recovered().await, "the re-sent Resolve repaired the page");
    let resolved = infra::table::incident_events::get(org(), &f.incident_id)
        .await
        .unwrap()
        .iter()
        .filter(|e| serde_json::to_value(e).unwrap()["type"] == "Resolved")
        .count();
    assert_eq!(resolved, 1);
}

/// R4, R5, R7, L3: remove-member says if the team went; leave-impact takes users together.
async fn the_member_and_leave_impact_routes_answer_in_their_shape() {
    let base = |team_id: &str| format!("/api/{}/oncall/teams/{team_id}/members", org());
    let pair = team("rm-pair", &[stranger(), member()]).await;
    let (status, body) = call_as(
        admin(),
        Method::DELETE,
        &format!("{}?user_email={}", base(&pair), member()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["team_deleted"], false, "{body}");

    let (status, body) = call_as(
        admin(),
        Method::DELETE,
        &format!("{}?user_email={}", base(&pair), stranger()),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["team_deleted"], true, "{body}");
    assert_eq!(body["code"], 200, "{body}");
    assert!(
        service::get_team(org(), &pair).await.is_err(),
        "the team went with its last member"
    );

    team("li-pair", &[stranger(), member()]).await;
    let uri = format!(
        "/api/{}/oncall/leave-impact?user_emails={},{}",
        org(),
        stranger(),
        member()
    );
    let (status, body) = call_as(admin(), Method::GET, &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let deleted: Vec<&str> = body["deleted_teams"]
        .as_array()
        .expect("deleted_teams is a list")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(deleted.contains(&"li-pair"), "removed together: {body}");
    assert!(body["left_empty"].is_array(), "{body}");

    let outsider = openobserve_api_management::request::oncall::get_leave_impact(
        axum::extract::Path(org().to_string()),
        axum::extract::Query(
            openobserve_api_management::request::oncall::LeaveImpactQuery {
                user_emails: stranger().to_string(),
            },
        ),
        openobserve_api_common::extractors::Headers(openobserve_core::auth::UserEmail {
            user_id: format!("outsider@{}.test", org()),
        }),
    )
    .await;
    assert_eq!(outsider.status(), StatusCode::FORBIDDEN);

    let solo = team("db-solo", &[member()]).await;
    let blocker = |id: &str| format!("/api/{}/oncall/teams/{id}/delete-blocker", org());
    let (status, body) = call_as(admin(), Method::GET, &blocker(&solo), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({"blocked": false, "reason": null}));
    let prior = infra::table::oncall_routing_config::default_team(org())
        .await
        .unwrap();
    routing::set_default_team(org(), Some(&solo)).await.unwrap();
    let (status, body) = call_as(admin(), Method::GET, &blocker(&solo), None).await;
    routing::set_default_team(org(), prior.as_deref())
        .await
        .unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["blocked"], true, "{body}");
    assert!(
        body["reason"]
            .as_str()
            .is_some_and(|r| r.contains("db-solo")),
        "{body}"
    );
    let (status, body) = call_as(admin(), Method::GET, &blocker("no-such-team"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
}

/// O4: an on-call answer is never cached, whether it is data, a refusal or the app's.
async fn every_oncall_answer_says_no_store() {
    let basic = BASE64_STANDARD.encode(format!("{}:{PASSWORD}", admin()));
    let my_teams = format!("/api/{}/oncall/my/teams", org());
    let stream_named_oncall = format!("/api/{}/oncall/_values", org());
    for (method, uri, auth, want, header) in [
        (
            Method::GET,
            my_teams.as_str(),
            true,
            StatusCode::OK,
            Some("no-store"),
        ),
        (
            Method::GET,
            my_teams.as_str(),
            false,
            StatusCode::UNAUTHORIZED,
            Some("no-store"),
        ),
        (
            Method::GET,
            stream_named_oncall.as_str(),
            false,
            StatusCode::UNAUTHORIZED,
            None,
        ),
        (
            Method::DELETE,
            "/api/v1/mobile/session",
            false,
            StatusCode::UNAUTHORIZED,
            Some("no-store"),
        ),
    ] {
        let mut request = Request::builder().method(method).uri(uri);
        if auth {
            request = request.header("Authorization", format!("Basic {basic}"));
        }
        let response = app()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), want, "{uri}");
        assert_eq!(
            response
                .headers()
                .get("cache-control")
                .map(|v| v.to_str().unwrap()),
            header,
            "{uri} {want}"
        );
    }
}

/// O7: only the app's acknowledge is marked, and never as someone else's.
async fn an_ack_from_the_app_says_so_on_the_timeline() {
    let line = |page_id: String| async move {
        oncall_responses::list_events(&page_id)
            .await
            .unwrap()
            .into_iter()
            .find(|e| e.kind == ResponseEventKind::Ack)
            .map(|e| e.body)
    };
    let owner = team("o7", &[member()]).await;
    for (source, ending) in [
        (AckSource::Mobile, "acknowledged from the mobile app"),
        (AckSource::Oncall, "acknowledged"),
    ] {
        let alert_id = firing_alert(&format!("o7 {source:?}")).await;
        let response = alert_page(&alert_id, Some(&owner)).await;
        let problem = ack::problem_of_page(org(), &response.id).await.unwrap();
        ack::acknowledge(&problem, member(), source).await.unwrap();
        let want = format!("{} {ending}", member());
        assert_eq!(line(response.id).await, Some(want));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_ack_end_to_end() {
    // Boxed: inline, debug builds give each step its own slot here and overflow a 2 MB thread.
    let _oncall = oncall(true).await;
    Box::pin(meta_store()).await;
    Box::pin(seed()).await;
    Box::pin(the_problem_is_the_incident_when_there_is_one_else_the_firing()).await;
    Box::pin(every_page_action_runs_the_one_rule()).await;
    Box::pin(a_teamless_page_refuses_escalate_and_snooze_and_can_be_handed_off()).await;
    let f = Box::pin(incident_with_owner_and_impacted_pages("ak8")).await;
    Box::pin(an_alert_ack_acknowledges_its_incident_and_stops_every_page(
        &f,
    ))
    .await;
    Box::pin(a_take_over_moves_every_record(&f)).await;
    Box::pin(an_unack_clears_every_record(&f)).await;
    Box::pin(the_incident_routes_admit_a_paged_member_and_refuse_a_stranger(&f)).await;
    Box::pin(a_firing_joining_an_acknowledged_incident_is_acknowledged(
        &f,
    ))
    .await;
    Box::pin(a_refused_hand_off_keeps_the_ack_and_the_page()).await;
    Box::pin(a_hand_off_clears_the_ack_and_moves_the_page()).await;
    Box::pin(a_mute_snoozes_the_open_page()).await;
    Box::pin(an_impacted_page_acknowledges_the_whole_problem()).await;
    Box::pin(a_page_whose_alert_stopped_firing_still_stops_and_restarts()).await;
    Box::pin(promote_runs_the_one_rule()).await;
    Box::pin(a_failed_page_step_is_finished_by_the_next_press()).await;
    Box::pin(a_mute_says_why_a_page_was_not_snoozed()).await;
    Box::pin(a_failed_release_stops_the_hand_off()).await;
    Box::pin(a_hand_off_to_a_person_clears_the_ack()).await;
    Box::pin(a_stale_hand_off_is_moved_and_keeps_the_new_holders_ack()).await;
    Box::pin(every_surface_reaches_the_one_ack()).await;
    Box::pin(a_leaver_release_records_the_page_it_cleared()).await;
    Box::pin(the_phone_and_the_link_refuse_someone_the_rule_refuses()).await;
    Box::pin(openfga_edit_on_any_alert_of_an_incident_admits()).await;
    Box::pin(a_page_whose_alert_is_gone_can_be_taken_over()).await;
    Box::pin(a_failed_incident_read_is_an_error()).await;
    Box::pin(a_press_on_a_closed_page_answers_from_the_page()).await;
    Box::pin(a_press_on_an_older_open_page_stops_it()).await;
    Box::pin(a_leftover_page_stays_stopped_on_unack_and_take_over()).await;
    Box::pin(a_leftover_pages_team_is_a_responder()).await;
    Box::pin(a_press_that_changes_nothing_says_so()).await;
    Box::pin(an_unack_whose_restart_lost_its_trigger_still_reports_it()).await;
    Box::pin(a_failed_page_read_is_an_error()).await;
    Box::pin(every_resolve_ends_the_acknowledgement()).await;
    Box::pin(a_failed_clear_is_an_error_and_a_retried_resolve_clears_it()).await;
    Box::pin(a_failed_incident_clear_is_finished_by_resolving_again()).await;
    Box::pin(a_resolve_ends_the_firings_its_page_covered_up_to_its_close()).await;
    Box::pin(a_resent_incident_resolve_repairs_its_pages()).await;
    Box::pin(the_member_and_leave_impact_routes_answer_in_their_shape()).await;
    Box::pin(every_oncall_answer_says_no_store()).await;
    Box::pin(an_ack_from_the_app_says_so_on_the_timeline()).await;
}
