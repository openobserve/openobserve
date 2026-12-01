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

use std::collections::HashMap;

use config::{
    meta::alerts::incidents::{AlertKind, IncidentSeverity, KeyType, LinkKind, LinkState},
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    errors::Error,
    table::{alert_incidents as rows, incident_links},
};
use o2_enterprise::enterprise::common::config::with_incidents_v2;
use sea_orm::{ConnectionTrait, DbBackend, Statement, TransactionTrait};
use serde_json::json;

use super::{CorrelationSubject, declare::tests::initialize_meta_store, find_or_create_incident};

const ACTOR: &str = "ana@example.test";

#[tokio::test]
async fn s69_alert_on_archived_fingerprint_opens_new_incident() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = now_micros();
        let old = fire(&org, "checkout-errors", KeyType::Primary, at, None).await;
        resolve_and_archive(&org, &old).await;

        let new = fire(
            &org,
            "checkout-errors",
            KeyType::Primary,
            at + 1,
            Some(old.as_str()),
        )
        .await;
        assert_ne!(new, old);
        let archived = rows::get_rw(&org, &old).await.unwrap().unwrap();
        let opened = rows::get_rw(&org, &new).await.unwrap().unwrap();
        assert!(archived.group_fingerprint.is_some());
        assert_eq!(opened.group_fingerprint, archived.group_fingerprint);
        assert_eq!(opened.status, "open");
        assert_eq!(archived.status, "resolved");
        assert_eq!(archived.reopen_count, 0);
        assert!(archived.archived_at.is_some());
        for (id, expected) in [(old, at), (new, at + 1)] {
            let alerts = rows::get_incident_alerts_rw(&id).await.unwrap();
            assert_eq!(alerts.len(), 1);
            assert_eq!(alerts[0].alert_fired_at, expected);
        }
    })
    .await;
}

#[tokio::test]
async fn s69_fixed_incident_id_archived_before_join_retries_opening() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = now_micros();
        let old = fire(&org, "first-alert", KeyType::AlertId, at, None).await;
        let race = infra::race::Barriers::new();
        race.arm("incidents.opening_before_join_taken", 3)
            .arm("incidents.opening_resume_join_taken", 3)
            .arm("incidents.opening_retry_archived", 2);
        let firing = || {
            race.run(fire(
                &org,
                "second-alert",
                KeyType::AlertId,
                at + 1,
                Some(&old),
            ))
        };
        let archive = async {
            race.wait("incidents.opening_before_join_taken").await;
            resolve_and_archive(&org, &old).await;
            race.wait("incidents.opening_resume_join_taken").await;
        };
        let (new, retry, ()) = tokio::join!(firing(), firing(), archive);
        race.assert_all_met();

        assert_ne!(old, new);
        assert_eq!(new, retry);
        let links = rows::get_incident_alerts_rw(&old).await.unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].alert_id, "first-alert");
        let links = rows::get_incident_alerts_rw(&new).await.unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].alert_id, "second-alert");
    })
    .await;
}

#[tokio::test]
async fn s69_merge_with_archived_is_refused() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = now_micros();
        let target = open_case(&org, "target", at).await;
        let source = open_case(&org, "source", at + 1).await;
        let archived = open_case(&org, "archived", at + 2).await;
        resolve_and_archive(&org, &archived).await;

        for (into, from) in [
            (&target, vec![source.clone(), archived.clone()]),
            (&archived, vec![source.clone()]),
        ] {
            let error = rows::merge_cases(&org, into, &from, Some("P1"), ACTOR)
                .await
                .unwrap_err();
            assert!(
                matches!(&error, Error::OtherError(inner) if inner.is::<rows::ArchivedIncident>()),
                "{error:?}"
            );
        }
        for (id, alert) in [
            (target, "target"),
            (source, "source"),
            (archived, "archived"),
        ] {
            let row = rows::get_rw(&org, &id).await.unwrap().unwrap();
            assert_eq!(row.severity, "P2");
            assert_eq!(
                row.status,
                if alert == "archived" {
                    "resolved"
                } else {
                    "open"
                }
            );
            let alerts = rows::get_incident_alerts_rw(&id).await.unwrap();
            assert_eq!(alerts.len(), 1);
            assert_eq!(alerts[0].alert_id, alert);
        }
    })
    .await;
}

#[tokio::test]
async fn s69_reverse_merge_and_roll_up_share_case_lock_order() {
    if !postgres().await {
        return;
    }
    let org = config::ider::generate();
    let at = now_micros();
    let first = open_case(&org, "first", at).await;
    let second = open_case(&org, "second", at + 1).await;
    let db = get_orm_client_rw().await;
    let blocker = db.begin().await.unwrap();
    let session = blocker
        .query_one(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "SELECT pg_backend_pid() AS pid, $1::varchar < $2::varchar AS first_low",
            [first.clone().into(), second.clone().into()],
        ))
        .await
        .unwrap()
        .unwrap();
    let (low, high) = if session.try_get("", "first_low").unwrap() {
        (first, second)
    } else {
        (second, first)
    };
    rows::get_locked(&blocker, &org, &low)
        .await
        .unwrap()
        .unwrap();

    let absorb = rows::absorb_case_firings(&org, &high, &low, "case", |_| false);
    let merge = async {
        wait_for_case_lock(db, session.try_get("", "pid").unwrap()).await;
        let closed = rows::merge_cases_with(
            &blocker,
            &org,
            &low,
            std::slice::from_ref(&high),
            None,
            ACTOR,
        )
        .await;
        blocker.commit().await.unwrap();
        closed.unwrap()
    };
    let (absorption, closed) = tokio::join!(absorb, merge);
    assert_eq!(closed, [high]);
    assert!(
        absorption
            .unwrap_err()
            .to_string()
            .contains("Incident resolved before firing join")
    );
    assert_eq!(rows::get_incident_alerts_rw(&low).await.unwrap().len(), 2);
}

#[tokio::test]
async fn s69_archived_excluded_from_duplicate_candidates() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = now_micros();
        let archived = fire(&org, "checkout-errors", KeyType::AlertId, at, None).await;
        resolve_and_archive(&org, &archived).await;
        let active = fire(&org, "checkout-latency", KeyType::AlertId, at + 1, None).await;
        let new = fire(&org, "checkout-timeout", KeyType::AlertId, at + 2, None).await;

        let links = incident_links::list_for(get_orm_client_rw().await, &org, &new)
            .await
            .unwrap();
        let [link] = links.as_slice() else {
            panic!("expected one duplicate suggestion: {links:?}");
        };
        assert_eq!(link.incident_id, new);
        assert_eq!(link.related_incident_id, active);
        assert_eq!(link.kind, LinkKind::Duplicate);
        assert_eq!(link.state, LinkState::Suggested);
    })
    .await;
}

async fn postgres() -> bool {
    if std::env::var("ZO_META_STORE").as_deref() != Ok("postgres") {
        eprintln!("skipped: set ZO_META_STORE=postgres for incident archive DB tests");
        return false;
    }
    initialize_meta_store().await
}

async fn wait_for_case_lock(db: &sea_orm::DatabaseConnection, pid: i32) {
    let query = Statement::from_sql_and_values(
        DbBackend::Postgres,
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting",
        [pid.into()],
    );
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        loop {
            let result = db.query_one(query.clone()).await.unwrap().unwrap();
            if result.try_get::<bool>("", "waiting").unwrap() {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("roll-up did not wait on the locked incident");
}

async fn fire(org: &str, id: &str, key: KeyType, at: i64, fixed_id: Option<&str>) -> String {
    let groups = HashMap::from([("service".to_owned(), "checkout".to_owned())]);
    let subject = CorrelationSubject {
        org_id: org.to_owned(),
        id: id.to_owned(),
        name: id.to_owned(),
        kind: AlertKind::Internal,
        base_destinations: Vec::new(),
        severity: Some(IncidentSeverity::P2),
        evaluated_severity: None,
        title_inputs: None,
        labels: None,
        case_title: None,
        siem_case_window: None,
        security_case: false,
        historical: false,
        case_activity: None,
        case_entity: None,
        incident_id: fixed_id.map(str::to_owned),
        fence: None,
        entity_case: None,
        detection: None,
    };
    let result = find_or_create_incident(
        org, &groups, key, &subject, at, "alert", "checkout", None, None,
    )
    .await
    .unwrap();
    result.outcome.incident_id().to_owned()
}

async fn resolve_and_archive(org: &str, id: &str) {
    rows::update_status(org, id, "resolved").await.unwrap();
    rows::archive(org, id, ACTOR).await.unwrap();
}

async fn open_case(org: &str, alert: &str, at: i64) -> String {
    let row = rows::create_security_case(
        org,
        "P2",
        json!({"rule": alert}),
        "Primary",
        rows::CaseActivity {
            first_event_at: at,
            last_event_at: at,
            historical: false,
        },
        None,
        None,
    )
    .await
    .unwrap();
    rows::add_alert_to_incident(&row.id, alert, alert, "internal", at, "case")
        .await
        .unwrap();
    row.id
}
