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
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, header},
    response::Response,
};
use base64::{Engine, prelude::BASE64_STANDARD};
use common::infra::config::{ORG_USERS, USERS};
use config::{
    meta::{
        correlation::ServiceIdentityConfig,
        organization::OrganizationType,
        system_settings::SystemSetting,
        user::{UserRole, UserType},
    },
    metrics::authz::AUTHZ_OPENFGA_CALLS_PER_REQUEST,
    utils::time::now_micros,
};
use infra::table::{org_users::OrgUserRecord, organizations, service_streams, users::UserRecord};
use openobserve_core::authz::{
    fake_checker,
    list::{ListMode, UnavailableReason},
};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::{create_app_router, one_ack_tests::meta_store};

const ROUTE: &str = "/api/{org_id}/service_streams";
const PASSWORD: &str = "Complexpass#123";
const SALT: &str = "0123456789abcdef";
const OPENFGA_CHILD: &str = "O2_TEST_SERVICE_STREAMS_AUTHZ_CHILD";

#[tokio::test]
async fn list_services_accounts_for_auth_rejections_and_answers_503_on_authz_probe_failure() {
    let org = format!("list-authz-{}", now_micros());
    let user = seed_service_streams(&org, UserRole::Root).await;
    let app = create_app_router(|_| Router::new());
    let metric = AUTHZ_OPENFGA_CALLS_PER_REQUEST.with_label_values(&[ROUTE]);
    let count = metric.get_sample_count();
    let sum = metric.get_sample_sum();
    let rejected = app
        .clone()
        .oneshot(
            Request::get(service_streams_uri(&org, ""))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(metric.get_sample_count() - count, 1);
    assert_eq!(metric.get_sample_sum() - sum, 0.0);

    let checker = fake_checker();
    checker.set_list_mode(&user, ListMode::On);
    checker.fail_types_access_once(&user, UnavailableReason::Timeout);

    let response = app
        .oneshot(service_streams_request(
            &org,
            &user,
            Method::GET,
            "",
            Body::empty(),
        ))
        .await
        .unwrap();

    assert_authz_unavailable(response).await;
    assert_eq!(checker.calls(&user).probe_c, 1);
    assert_eq!(metric.get_sample_sum() - sum, 1.0);
}

#[tokio::test]
async fn correlate_streams_answers_503_when_the_authz_list_fails() {
    let org = format!("correlate-authz-{}", now_micros());
    let user = seed_service_streams(&org, UserRole::Root).await;
    let identity = ServiceIdentityConfig {
        tracked_alias_ids: vec!["service".to_string()],
        ..ServiceIdentityConfig::new_default()
    };
    let setting = SystemSetting::new_org(
        org.as_str(),
        "service_identity",
        serde_json::to_value(identity).unwrap(),
    );
    db::system_settings::set_service_identity_config(&setting)
        .await
        .unwrap();
    let checker = fake_checker();
    checker.set_list_mode(&user, ListMode::On);
    checker.fail_list_once(&user, UnavailableReason::Server(502));
    let body = Body::from(
        json!({
            "source_stream": "checkout_logs",
            "source_type": "logs",
            "available_dimensions": { "service_name": "checkout" },
        })
        .to_string(),
    );

    let response = create_app_router(|_| Router::new())
        .oneshot(service_streams_request(
            &org,
            &user,
            Method::POST,
            "/_correlate",
            body,
        ))
        .await
        .unwrap();

    assert_authz_unavailable(response).await;
    assert_eq!(checker.calls(&user).lists, 1);
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn list_services_counts_the_route_check_with_handler_calls() {
    use o2_openfga::{
        authorizer::test_support::{Reply, mock_openfga},
        config::{OFGA, OFGA_STORE_ID},
    };

    // The fake checker, OpenFGA config and route histogram are process-wide.
    if std::env::var_os(OPENFGA_CHILD).is_none() {
        run_openfga_child(
            "list_services_counts_the_route_check_with_handler_calls",
            &[],
        );
        return;
    }

    let org = format!("list-authz-member-{}", now_micros());
    let user = seed_service_streams(&org, UserRole::User).await;
    let mock = mock_openfga(|path, _| {
        if path.ends_with("/check") {
            Reply::allowed(true)
        } else {
            Reply::error(400, "validation_error")
        }
    })
    .await;
    OFGA.set(mock.conf.clone()).unwrap();
    OFGA_STORE_ID.insert("store_id".to_string(), "service-streams-test".to_string());

    let app = create_app_router(|_| Router::new());
    let metric = AUTHZ_OPENFGA_CALLS_PER_REQUEST.with_label_values(&[ROUTE]);
    let count = metric.get_sample_count();
    let sum = metric.get_sample_sum();
    let response = app
        .oneshot(service_streams_request(
            &org,
            &user,
            Method::GET,
            "",
            Body::empty(),
        ))
        .await
        .unwrap();
    let (parts, body) = response.into_parts();
    let body = to_bytes(body, usize::MAX).await.unwrap();
    assert_eq!(
        parts.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body[0]["logs_streams"], json!(["checkout_logs"]));

    let checks = mock.bodies("/check");
    let (route_check, handler_checks) = checks.split_first().expect("missing route Check");
    assert_eq!(
        route_check["tuple_key"],
        json!({
            "user": format!("user:{user}"),
            "relation": "LIST",
            "object": format!("service_streams:_all_{org}"),
        })
    );
    // One stream is under the small-request cutoff, so `on` serves the legacy per-stream Check.
    assert!(
        handler_checks
            .iter()
            .any(|check| check["tuple_key"]["object"]
                .as_str()
                .is_some_and(|object| object.ends_with(":checkout_logs"))),
        "missing handler stream Check: {handler_checks:?}"
    );
    assert_eq!(metric.get_sample_count() - count, 1);
    assert_eq!(metric.get_sample_sum() - sum, mock.requests().len() as f64);
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn quota_discovery_requires_list_and_organizations_update_in_meta() {
    use o2_openfga::{
        authorizer::test_support::{Reply, mock_openfga},
        config::{OFGA, OFGA_STORE_ID},
    };

    if std::env::var_os(OPENFGA_CHILD).is_none() {
        run_openfga_child(
            "quota_discovery_requires_list_and_organizations_update_in_meta",
            &[],
        );
        return;
    }

    meta_store().await;
    for org in [config::META_ORG_ID, "TargetX", "Gone", "Offline"] {
        organizations::add(org, org, OrganizationType::Custom)
            .await
            .unwrap();
    }
    organizations::set_status("Gone", infra::coordinator::org_status::STATUS_DELETED)
        .await
        .unwrap();
    let operator = seed_user(config::META_ORG_ID, UserRole::User);
    let denied = seed_named_user("denied", config::META_ORG_ID, UserRole::User);
    let list_only = seed_named_user("list_only", config::META_ORG_ID, UserRole::User);
    let update_only = seed_named_user("update_only", config::META_ORG_ID, UserRole::User);
    let outsider = seed_user("TargetX", UserRole::User);
    let grants = [
        (operator.clone(), "LIST", "org:_all__meta"),
        (operator.clone(), "LIST", "role:_all__meta"),
        (operator.clone(), "PUT", "org:_all__meta"),
        (list_only.clone(), "LIST", "org:_all__meta"),
        (list_only.clone(), "LIST", "role:_all__meta"),
        (update_only.clone(), "PUT", "org:_all__meta"),
        (outsider.clone(), "LIST", "role:_all_TargetX"),
        (outsider.clone(), "PUT", "org:_all_TargetX"),
    ];
    let mock = mock_openfga(move |path, body| {
        if path.ends_with("/check") {
            let parsed: Value = serde_json::from_str(body).unwrap_or_default();
            let tuple = &parsed["tuple_key"];
            let allowed = grants.iter().any(|(user, relation, object)| {
                tuple["user"] == format!("user:{user}")
                    && tuple["relation"] == *relation
                    && tuple["object"] == *object
            });
            return Reply::allowed(allowed);
        }
        if path.ends_with("/read") && body.contains("org:TargetX") {
            let key =
                json!({"user":"org:TargetX","relation":"owningOrg","object":"role:TargetX/ops"});
            return Reply::Json(
                200,
                json!({
                    "tuples": [{"key": key,"timestamp":"2026-01-01T00:00:00Z"}],
                    "continuation_token":""
                })
                .to_string(),
            );
        }
        Reply::error(400, "validation_error")
    })
    .await;
    OFGA.set(mock.conf.clone()).unwrap();
    OFGA_STORE_ID.insert("store_id".to_string(), "quota-test".to_string());
    let app = create_app_router(|_| Router::new());
    let get_in = |org: &str, user: &str, path: &str| {
        let credentials = BASE64_STANDARD.encode(format!("{user}:{PASSWORD}"));
        let request = Request::get(format!("/api/{org}/{path}"))
            .header(header::AUTHORIZATION, format!("Basic {credentials}"))
            .body(Body::empty())
            .unwrap();
        app.clone().oneshot(request)
    };
    let get = |user: &str, path: &str| get_in(config::META_ORG_ID, user, path);
    let orgs = "organizations?simple=true";
    let roles = "roles?target_org=TargetX";
    for path in [orgs, roles] {
        let response = get(&outsider, path).await.unwrap();
        assert!(
            matches!(
                response.status(),
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            ),
            "{path}: {}",
            response.status()
        );
        for user in [&denied, &list_only, &update_only] {
            assert_eq!(
                get(user, path).await.unwrap().status(),
                StatusCode::FORBIDDEN,
                "{user} {path}"
            );
        }
    }
    assert_eq!(
        get_in("TargetX", &outsider, "roles?target_org=_meta")
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert!(mock.bodies("/read").is_empty());
    let read = async |path: &str| {
        let response = get(&operator, path).await.unwrap();
        let (parts, body) = response.into_parts();
        let bytes = to_bytes(body, usize::MAX).await.unwrap();
        assert_eq!(
            parts.status,
            StatusCode::OK,
            "{path}: {}",
            String::from_utf8_lossy(&bytes)
        );
        serde_json::from_slice::<Value>(&bytes).unwrap()
    };
    let directory = read(orgs).await;
    let rows = directory["data"].as_array().unwrap();
    assert!(rows.contains(&json!({"identifier":"TargetX","name":"TargetX"})));
    assert!(!rows.iter().any(|row| row["identifier"] == "Gone"));
    assert_eq!(read(roles).await, json!(["ops"]));
    for (target, status) in [
        ("", StatusCode::BAD_REQUEST),
        ("global_rules", StatusCode::BAD_REQUEST),
        (".*", StatusCode::BAD_REQUEST),
        ("Gone", StatusCode::NOT_FOUND),
        ("Missing", StatusCode::NOT_FOUND),
        ("Offline", StatusCode::INTERNAL_SERVER_ERROR),
    ] {
        let path = format!("roles?target_org={target}");
        assert_eq!(
            get(&operator, &path).await.unwrap().status(),
            status,
            "{target}"
        );
    }
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn quota_discovery_without_rbac_admits_only_meta_admins() {
    if std::env::var_os(OPENFGA_CHILD).is_none() {
        run_openfga_child(
            "quota_discovery_without_rbac_admits_only_meta_admins",
            &[("O2_OPENFGA_ENABLED", "false")],
        );
        return;
    }

    meta_store().await;
    for org in [config::META_ORG_ID, "TargetX"] {
        organizations::add(org, org, OrganizationType::Custom)
            .await
            .unwrap();
    }
    let admin = seed_user(config::META_ORG_ID, UserRole::Admin);
    let editor = seed_user(config::META_ORG_ID, UserRole::Editor);
    let viewer = seed_user(config::META_ORG_ID, UserRole::Viewer);
    let target_admin = seed_user("TargetX", UserRole::Admin);
    let app = create_app_router(|_| Router::new());
    let status = async |user: &str, path: &str| {
        let credentials = BASE64_STANDARD.encode(format!("{user}:{PASSWORD}"));
        let request = Request::get(format!("/api/{}/{path}", config::META_ORG_ID))
            .header(header::AUTHORIZATION, format!("Basic {credentials}"))
            .body(Body::empty())
            .unwrap();
        app.clone().oneshot(request).await.unwrap().status()
    };
    let orgs = "organizations?simple=true";
    assert_eq!(status(&admin, orgs).await, StatusCode::OK);
    for user in [&editor, &viewer] {
        assert_eq!(status(user, orgs).await, StatusCode::FORBIDDEN, "{user}");
    }
    assert!(matches!(
        status(&target_admin, orgs).await,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
    ));
    assert_eq!(
        status(&admin, "roles?target_org=TargetX").await,
        StatusCode::FORBIDDEN
    );
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn testing_a_saved_destination_takes_update_or_create_but_its_jira_token_takes_update() {
    use o2_openfga::{
        authorizer::test_support::{Reply, mock_openfga},
        config::{OFGA, OFGA_STORE_ID},
    };

    if std::env::var_os(OPENFGA_CHILD).is_none() {
        run_openfga_child(
            "testing_a_saved_destination_takes_update_or_create_but_its_jira_token_takes_update",
            &[],
        );
        return;
    }

    meta_store().await;
    let org = "destacme";
    organizations::add(org, org, OrganizationType::Custom)
        .await
        .unwrap();
    // Port 1 refuses, so an allowed Jira lookup fails without leaving this machine.
    let jira_url = "http://127.0.0.1:1";
    let saved = serde_json::from_value(json!({
        "url": jira_url,
        "method": "post",
        "headers": {"Authorization": "Bearer saved"},
        "destination_type": "jira",
        "metadata": {"jira_deployment": "data_center"},
    }))
    .unwrap();
    common::infra::config::DESTINATIONS.insert(
        format!("{org}/ops"),
        config::meta::destinations::Destination {
            org_id: org.to_string(),
            name: "ops".to_string(),
            module: config::meta::destinations::Module::Alert {
                template: None,
                destination_type: config::meta::destinations::DestinationType::Http(saved),
            },
            ..Default::default()
        },
    );
    let member = |name: &str| seed_named_user(name, org, UserRole::User);
    let [updater, creator, reader] = ["updater", "creator", "reader"].map(member);
    let grants = [
        (updater.clone(), "PUT", "destination:ops"),
        (updater.clone(), "PUT", "destination:gone"),
        (creator.clone(), "POST", "destination:_all_destacme"),
        (reader.clone(), "GET", "destination:_all_destacme"),
        (reader.clone(), "LIST", "destination:_all_destacme"),
        (reader.clone(), "PUT", "destination:other"),
    ];
    let mock = mock_openfga(move |path, body| {
        if !path.ends_with("/check") {
            return Reply::error(400, "validation_error");
        }
        let parsed: Value = serde_json::from_str(body).unwrap_or_default();
        let tuple = &parsed["tuple_key"];
        Reply::allowed(grants.iter().any(|(user, relation, object)| {
            tuple["user"] == format!("user:{user}")
                && tuple["relation"] == *relation
                && tuple["object"] == *object
        }))
    })
    .await;
    OFGA.set(mock.conf.clone()).unwrap();
    OFGA_STORE_ID.insert("store_id".to_string(), "destinations-test".to_string());

    let app = create_app_router(|_| Router::new());
    let post = async |user: &str, path: &str, body: Value| {
        let credentials = BASE64_STANDARD.encode(format!("{user}:{PASSWORD}"));
        let request = Request::post(format!("/api/{org}/alerts/destinations/{path}"))
            .header(header::AUTHORIZATION, format!("Basic {credentials}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        app.clone().oneshot(request).await.unwrap().status()
    };
    let hook = json!({"url": jira_url, "method": "post"});
    let lookup = |token: &str| {
        json!({
            "url": jira_url,
            "deployment": "data_center",
            "token": token,
            "destination": "ops",
            "action": "connect",
        })
    };
    // A missing destination answers 404 only once the caller is allowed.
    for (user, status) in [
        (&updater, StatusCode::NOT_FOUND),
        (&creator, StatusCode::NOT_FOUND),
        (&reader, StatusCode::FORBIDDEN),
    ] {
        assert_eq!(post(user, "gone/test", hook.clone()).await, status);
        assert_eq!(post(user, "gone/jira/setup", lookup("")).await, status);
    }
    for (user, token, refused) in [
        (&updater, "", false),
        (&creator, "typed", false),
        (&creator, "", true),
        (&reader, "typed", true),
    ] {
        let status = post(user, "ops/jira/setup", lookup(token)).await;
        assert_ne!(status, StatusCode::NOT_FOUND, "{user}");
        assert_ne!(status, StatusCode::UNPROCESSABLE_ENTITY, "{user}");
        assert_eq!(
            status == StatusCode::FORBIDDEN,
            refused,
            "{user} {token:?}: {status}"
        );
    }
    // The org-wide route still takes Create alone.
    let unsaved = post(&updater, "jira/setup", lookup("typed")).await;
    assert_eq!(unsaved, StatusCode::FORBIDDEN);
}

#[cfg(feature = "enterprise")]
fn run_openfga_child(test: &str, env: &[(&str, &str)]) {
    let dir = std::env::temp_dir().join(format!(
        "o2-authz-{test}-{}-{}",
        std::process::id(),
        now_micros()
    ));
    std::fs::create_dir(&dir).unwrap();
    // A developer's .env would override the child's SQLite and routing settings.
    std::fs::write(dir.join(".env"), "").unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--exact")
        .arg(format!("handler::http::router::authz_calls_tests::{test}"))
        .current_dir(&dir)
        .env(OPENFGA_CHILD, "1")
        .env("ZO_LOCAL_MODE", "true")
        .env("ZO_META_STORE", "sqlite")
        .env("ZO_NODE_ROLE", "all")
        .env("ZO_BASE_URI", "")
        .env("ZO_DATA_DIR", &dir)
        .env("ZO_DATA_DB_DIR", dir.join("db"))
        .env("O2_DEX_NATIVE_LOGIN_ENABLED", "true")
        .env("O2_DEX_ROOT_ONLY_LOGIN", "false")
        .env("O2_OPENFGA_ENABLED", "true")
        .env("O2_OPENFGA_AUTH_METHOD", "")
        .env("O2_OPENFGA_LIST_AUTHZ_MODE", "on")
        .env("O2_CLOUD_OPENFGA_CHECK_DISABLED", "false")
        .envs(env.iter().copied())
        .output();
    std::fs::remove_dir_all(&dir).unwrap();
    let output = output.unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

async fn seed_service_streams(org: &str, role: UserRole) -> String {
    meta_store().await;
    organizations::add(org, org, OrganizationType::Custom)
        .await
        .unwrap();
    let mut record = service_streams::ServiceRecord::new(org, "checkout", "default", json!({}));
    record.logs_streams = json!(["checkout_logs"]);
    record.last_seen = now_micros();
    let _ = service_streams::put(org, record, 10).await.unwrap();

    seed_user(org, role)
}

fn seed_user(org: &str, role: UserRole) -> String {
    seed_named_user(&role.to_string(), org, role)
}

fn seed_named_user(name: &str, org: &str, role: UserRole) -> String {
    // The root fixture bypasses the endpoint Check while the fake still enforces stream access.
    let is_root = role == UserRole::Root;
    let membership_org = if is_root { config::DEFAULT_ORG } else { org };
    let user = format!("{name}@{org}.test").to_lowercase();
    USERS.insert(
        user.clone(),
        UserRecord {
            email: user.clone(),
            first_name: String::new(),
            last_name: String::new(),
            password: openobserve_core::auth::get_hash(PASSWORD, SALT),
            salt: SALT.to_string(),
            is_root,
            password_ext: None,
            user_type: UserType::Internal,
            created_at: 0,
            updated_at: 0,
            must_reset_password: false,
            password_reset_reason: None,
            flagged_at: None,
            password_updated_at: Some(now_micros()),
        },
    );
    ORG_USERS.insert(
        format!("{membership_org}/{user}"),
        OrgUserRecord {
            email: user.clone(),
            org_id: membership_org.to_string(),
            role,
            token: String::new(),
            rum_token: None,
            created_at: 0,
            allow_static_token: true,
        },
    );
    user
}

fn service_streams_request(
    org: &str,
    user: &str,
    method: Method,
    suffix: &str,
    body: Body,
) -> Request<Body> {
    let credentials = BASE64_STANDARD.encode(format!("{user}:{PASSWORD}"));
    Request::builder()
        .method(method)
        .uri(service_streams_uri(org, suffix))
        .header(header::AUTHORIZATION, format!("Basic {credentials}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(body)
        .unwrap()
}

fn service_streams_uri(org: &str, suffix: &str) -> String {
    let cfg = config::get_config();
    let base = cfg.common.base_uri.trim_end_matches('/');
    format!("{base}/api/{org}/service_streams{suffix}")
}

async fn assert_authz_unavailable(response: Response) {
    let (parts, body) = response.into_parts();
    let body = to_bytes(body, usize::MAX).await.unwrap();
    assert_eq!(
        parts.status,
        StatusCode::SERVICE_UNAVAILABLE,
        "{}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(parts.headers[header::RETRY_AFTER], "3");
    assert_eq!(parts.headers["x-o2-authz"], "unavailable");
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["error_code"], "authz_unavailable");
}
