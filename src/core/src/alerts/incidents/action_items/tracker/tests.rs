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

use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use config::meta::{
    alerts::{
        action_items::ActionItemKind,
        incidents::{IncidentEventType, IncidentSeverity},
    },
    destinations::Destination,
};
use infra::race::Barriers;
use o2_enterprise::enterprise::common::config::with_incidents_v2;

use super::{
    super::{
        CreateRequest, create, delete, get, patch,
        tests::{incident, postgres},
    },
    *,
};

const ACTOR: &str = "ana@example.test";
const DESTINATION: &str = "jira-action-items";

struct Fixture {
    org: String,
    id: String,
}

impl Fixture {
    async fn new() -> Self {
        let org = config::ider::generate();
        put_destination(&org, DESTINATION, "OPS").await;
        let incident = incident(&org).await;
        let item = create(
            &org,
            &incident,
            ACTOR,
            false,
            CreateRequest {
                title: "Investigate delayed checkout alerts".into(),
                detail: None,
                kind: ActionItemKind::Investigate,
                priority: IncidentSeverity::P2,
                owner_email: None,
                owner_team_id: None,
                due_at: None,
                service_name: None,
            },
        )
        .await
        .unwrap();
        Self { org, id: item.id }
    }

    async fn reserve(&self) -> Reservation {
        reserve_tracker(
            &self.org,
            &self.id,
            ACTOR,
            false,
            TrackerRequest::Create {
                destination: DESTINATION.into(),
            },
        )
        .await
        .unwrap()
    }

    async fn run(&self, fake: &FakeJira, now: i64) -> Result<(), Error> {
        run_tracker_at(&self.org, &self.id, fake, now).await
    }

    async fn get(&self) -> ActionItem {
        get(&self.org, &self.id).await.unwrap()
    }

    async fn ambiguous_create(&self) -> i64 {
        assert!(self.reserve().await.run);
        let fake = FakeJira {
            fail_first_create: true,
            ..Default::default()
        };
        assert!(self.run(&fake, now_micros()).await.is_err());
        assert_eq!(fake.creates.load(Relaxed), 1);
        let row = self.get().await;
        assert_eq!(row.tracker_state, Some(TrackerState::Creating));
        assert_eq!(row.tracker_key, None);
        row.updated_at
    }
}

#[derive(Default)]
struct FakeJira {
    searches: AtomicUsize,
    creates: AtomicUsize,
    fail_first_create: bool,
    reject_create: Option<u16>,
}

#[async_trait::async_trait]
impl Transport for FakeJira {
    async fn resolve(
        &self,
        _endpoint: &Endpoint,
        work: &Work,
    ) -> Result<Option<(String, String)>, Error> {
        self.searches.fetch_add(1, Relaxed);
        infra::race_point!("s37.tracker_fake_search");
        if work.attempt == Attempt::Search {
            return Ok(None);
        }
        let case_lock = work.create_fence().lock_for_create().await?;
        let ordinal = self.creates.fetch_add(1, Relaxed) + 1;
        drop(case_lock);
        if self.fail_first_create && ordinal == 1 {
            return Err(anyhow::anyhow!("Connection closed before Jira returned the key").into());
        }
        if let Some(status) = self.reject_create {
            return Err(anyhow::Error::from(jira::JiraRejected {
                status,
                message: "Jira rejected the issue".into(),
            })
            .into());
        }
        let key = format!("OPS-{ordinal}");
        let url = format!("https://jira.example.test/browse/{key}");
        infra::race_point!("s37.tracker_fake_has_key");
        infra::race_point!("s37.tracker_fake_return_key");
        Ok(Some((key, url)))
    }
}

#[tokio::test]
async fn s37_tracker_concurrent_first_creates_one_issue() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let fixture = Fixture::new().await;
        let reserve_race = Barriers::new();
        reserve_race
            .arm("s37.tracker_before_lock", 2)
            .arm("s37.tracker_after_lock", 2);
        let (first, second, ()) = tokio::join!(
            reserve_race.run(fixture.reserve()),
            reserve_race.run(fixture.reserve()),
            reserve_race.wait("s37.tracker_after_lock"),
        );
        reserve_race.assert_all_met();
        for reserved in [first, second] {
            assert!(reserved.run);
            assert_eq!(reserved.item.tracker_state, Some(TrackerState::Pending));
            assert_eq!(reserved.item.tracker_key, None);
            assert_eq!(reserved.item.tracker_url, None);
        }

        let fake = FakeJira::default();
        race_workers(&fixture, &fake, now_micros()).await;
        assert_eq!(fake.searches.load(Relaxed), 2);
        assert_eq!(fake.creates.load(Relaxed), 1);

        let linked = fixture.get().await;
        assert_eq!(linked.tracker_state, Some(TrackerState::Linked));
        assert_eq!(linked.tracker_key.as_deref(), Some("OPS-1"));
        assert_eq!(
            linked.tracker_url.as_deref(),
            Some("https://jira.example.test/browse/OPS-1")
        );
        let repeated = fixture.reserve().await;
        assert!(!repeated.run);
        assert_eq!(repeated.item.tracker_key, linked.tracker_key);
        let events = infra::table::incident_events::get_rw(&fixture.org, &linked.incident_id)
            .await
            .unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(
                    &event.event_type,
                    IncidentEventType::ActionItemChanged {
                        item_id, change: ActionItemChange::Tracker, actor
                    } if item_id == &fixture.id && actor == ACTOR
                ))
                .count(),
            1
        );
    })
    .await;
}

#[tokio::test]
async fn s37_tracker_negative_control_without_a_durable_claim_creates_twice() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let fixture = Fixture::new().await;
        assert!(fixture.reserve().await.run);
        let row = incident_action_items::get(&fixture.org, &fixture.id)
            .await
            .unwrap()
            .unwrap();
        let intent = tracker_intent(&row).unwrap().unwrap();
        let attempt = attempt(&row, &intent, now_micros());
        let work = Work {
            intent,
            row,
            attempt,
        };
        let fake = FakeJira::default();
        let race = Barriers::new();
        race.arm("s37.tracker_fake_search", 2);
        let endpoint = Endpoint::default();
        let (first, second) = tokio::join!(
            race.run(fake.resolve(&endpoint, &work)),
            race.run(fake.resolve(&endpoint, &work)),
        );
        race.assert_all_met();
        assert_ne!(first.unwrap(), second.unwrap());
        assert_eq!(fake.creates.load(Relaxed), 2);
    })
    .await;
}

#[tokio::test]
async fn s37_tracker_creating_older_than_ttl_recreates_once() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let fixture = Fixture::new().await;
        let attempted_at = fixture.ambiguous_create().await;
        let request = serde_json::from_value(serde_json::json!({
            "title": "Investigate stale checkout alerts",
            "expected_updated_at": attempted_at,
        }))
        .unwrap();
        let edited = patch(&fixture.org, &fixture.id, ACTOR, false, request)
            .await
            .unwrap();
        assert!(edited.updated_at > attempted_at);

        let fake = FakeJira::default();
        race_workers(&fixture, &fake, attempted_at + CREATED_TTL_US).await;
        assert_eq!(fake.searches.load(Relaxed), 2);
        assert_eq!(fake.creates.load(Relaxed), 1);
        assert_eq!(
            fixture.get().await.tracker_state,
            Some(TrackerState::Linked)
        );
    })
    .await;
}

#[tokio::test]
async fn s37_tracker_creating_younger_than_ttl_only_searches() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let fixture = Fixture::new().await;
        let attempted_at = fixture.ambiguous_create().await;
        let fake = FakeJira::default();
        fixture
            .run(&fake, attempted_at + CREATED_TTL_US - 1)
            .await
            .unwrap();
        assert_eq!(fake.searches.load(Relaxed), 1);
        assert_eq!(fake.creates.load(Relaxed), 0);
        let row = fixture.get().await;
        assert_eq!(row.tracker_state, Some(TrackerState::Creating));
        assert_eq!(row.updated_at, attempted_at);
    })
    .await;
}

#[tokio::test]
async fn s37_tracker_reclassified_after_claim_sends_no_issue() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let fixture = Fixture::new().await;
        let reserved = fixture.reserve().await;
        let fake = FakeJira::default();
        let race = Barriers::new();
        race.arm("s37.tracker_fake_search", 2)
            .arm("s37.tracker_before_create_fence", 2);
        let reclassify = async {
            race.wait("s37.tracker_fake_search").await;
            alert_incidents::mark_security_case(&fixture.org, &reserved.item.incident_id)
                .await
                .unwrap();
            race.wait("s37.tracker_before_create_fence").await;
        };
        let (result, ()) = tokio::join!(race.run(fixture.run(&fake, now_micros())), reclassify);
        race.assert_all_met();
        assert!(matches!(result, Err(Error::CaseChanged)));
        assert_eq!(fake.creates.load(Relaxed), 0);
        assert_eq!(
            fixture.get().await.tracker_state,
            Some(TrackerState::Failed)
        );
    })
    .await;
}

#[tokio::test]
async fn s38_tracker_archive_before_post_prevents_create() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let fixture = Fixture::new().await;
        let reserved = fixture.reserve().await;
        let fake = FakeJira::default();
        let race = Barriers::new();
        race.arm("s37.tracker_fake_search", 2)
            .arm("s37.tracker_before_create_fence", 2);
        let archive = async {
            race.wait("s37.tracker_fake_search").await;
            archive_incident(&fixture.org, &reserved.item.incident_id).await;
            race.wait("s37.tracker_before_create_fence").await;
        };
        let (result, ()) = tokio::join!(race.run(fixture.run(&fake, now_micros())), archive);
        race.assert_all_met();
        assert!(matches!(result, Err(Error::Archived(_))));
        assert_eq!(fake.creates.load(Relaxed), 0);
        assert_eq!(
            fixture.get().await.tracker_state,
            Some(TrackerState::Creating)
        );
    })
    .await;
}

#[tokio::test]
async fn s38_tracker_completion_skips_archive_and_preserves_deleted_receipt() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        for tombstone in [false, true] {
            let fixture = Fixture::new().await;
            let reserved = fixture.reserve().await;
            let fake = FakeJira::default();
            let race = Barriers::new();
            race.arm("s37.tracker_fake_has_key", 2)
                .arm("s37.tracker_fake_return_key", 2);
            let close = async {
                race.wait("s37.tracker_fake_has_key").await;
                if tombstone {
                    delete(&fixture.org, &fixture.id, ACTOR, false, None)
                        .await
                        .unwrap();
                } else {
                    archive_incident(&fixture.org, &reserved.item.incident_id).await;
                }
                race.wait("s37.tracker_fake_return_key").await;
            };
            let (result, ()) = tokio::join!(race.run(fixture.run(&fake, now_micros())), close);
            race.assert_all_met();
            result.unwrap();

            let txn = get_orm_client_rw().await.begin().await.unwrap();
            let row = incident_action_items::get_tracker_locked_in(&txn, &fixture.org, &fixture.id)
                .await
                .unwrap()
                .unwrap();
            if tombstone {
                assert_eq!(row.tracker_state.as_deref(), Some("linked"));
                assert_eq!(row.tracker_key.as_deref(), Some("OPS-1"));
                assert_eq!(
                    row.tracker_url.as_deref(),
                    Some("https://jira.example.test/browse/OPS-1")
                );
            } else {
                assert_eq!(row.tracker_state.as_deref(), Some("creating"));
                assert!(row.tracker_key.is_none());
            }
            assert_eq!(row.deleted_at.is_some(), tombstone);
            txn.commit().await.unwrap();
        }
    })
    .await;
}

#[tokio::test]
async fn s37_tracker_retry_fails_when_destination_project_changes() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let fixture = Fixture::new().await;
        let attempted_at = fixture.ambiguous_create().await;
        put_destination(&fixture.org, DESTINATION, "OTHER").await;

        let fake = FakeJira::default();
        let result = fixture.run(&fake, attempted_at + CREATED_TTL_US).await;
        assert!(matches!(result, Err(Error::Invalid(_))));
        assert_eq!(
            fixture.get().await.tracker_state,
            Some(TrackerState::Failed)
        );
        assert_eq!(fake.searches.load(Relaxed), 0);
    })
    .await;
}

#[tokio::test]
async fn s37_tracker_definitive_rejection_allows_new_destination_and_manual_link() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let fixture = Fixture::new().await;
        let fake = FakeJira {
            reject_create: Some(400),
            ..Default::default()
        };
        assert!(fixture.reserve().await.run);
        assert!(fixture.run(&fake, now_micros()).await.is_err());
        assert_eq!(
            fixture.get().await.tracker_state,
            Some(TrackerState::Failed)
        );
        fixture.run(&fake, now_micros()).await.unwrap();
        assert_eq!(fake.creates.load(Relaxed), 1);

        put_destination(&fixture.org, "backup", "BACKUP").await;
        let reserve = |request| reserve_tracker(&fixture.org, &fixture.id, ACTOR, false, request);
        assert!(
            reserve(TrackerRequest::Create {
                destination: "backup".into()
            })
            .await
            .unwrap()
            .run
        );
        assert!(fixture.run(&fake, now_micros()).await.is_err());
        assert_eq!(fake.creates.load(Relaxed), 2);
        let linked = reserve(TrackerRequest::Link {
            url: "https://jira.example.test/browse/OPS-3".into(),
            key: "OPS-3".into(),
            kind: "jira".into(),
        })
        .await
        .unwrap();
        assert_eq!(linked.item.tracker_state, Some(TrackerState::Linked));
        assert_eq!(linked.item.tracker_key.as_deref(), Some("OPS-3"));
    })
    .await;
}

#[test]
fn s37_tracker_classifies_jira_rejections() {
    for (status, definitive) in [
        (400, true),
        (401, false),
        (403, false),
        (404, true),
        (408, false),
        (422, true),
        (429, false),
        (500, false),
        (503, false),
    ] {
        let error = Error::Internal(
            jira::JiraRejected {
                status,
                message: String::new(),
            }
            .into(),
        );
        assert_eq!(definitive_failure(&error), definitive, "{status}");
    }
    assert!(definitive_failure(&Error::Invalid(
        "Invalid Jira configuration"
    )));
}

async fn archive_incident(org: &str, incident: &str) {
    alert_incidents::update_status_by(org, incident, "resolved", ACTOR)
        .await
        .unwrap();
    alert_incidents::archive(org, incident, ACTOR)
        .await
        .unwrap();
}

async fn put_destination(org: &str, name: &str, project: &str) {
    infra::table::destinations::put(Destination {
        org_id: org.into(),
        name: name.into(),
        module: Module::Alert {
            template: None,
            destination_type: DestinationType::Http(Endpoint {
                url: "https://jira.example.test".into(),
                destination_type: Some(jira::DESTINATION_TYPE.into()),
                metadata: [("jira_project_key".into(), project.into())].into(),
                ..Default::default()
            }),
        },
        ..Default::default()
    })
    .await
    .unwrap();
}

async fn race_workers(fixture: &Fixture, fake: &FakeJira, now: i64) {
    let race = Barriers::new();
    race.arm("s37.tracker_before_claim_lock", 2)
        .arm("s37.tracker_fake_search", 2);
    let (first, second) = tokio::join!(
        race.run(fixture.run(fake, now)),
        race.run(fixture.run(fake, now)),
    );
    race.assert_all_met();
    first.unwrap();
    second.unwrap();
}
