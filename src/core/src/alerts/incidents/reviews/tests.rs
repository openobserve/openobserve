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

use std::sync::atomic::{AtomicI64, Ordering};

use config::{
    meta::{
        alerts::{
            housekeeping::HousekeepingKind,
            incidents::{ContextKind, IncidentEvent, IncidentEventType, IncidentStatus},
            reviews::{
                ApproveReview, Delivery, DeliveryState, EvidenceItem, EvidenceQueryLanguage,
                MAX_REVIEW_BYTES, PutReview, Review, ReviewExportQuery, ReviewFormat, ReviewReason,
                ReviewSections, ReviewState, ReviewTimelineEntry, ReviewVariant, SubmitReview,
                business_due_at,
            },
        },
        destinations::Destination,
        stream::StreamType,
        system_settings::{SettingCategory, SystemSetting, keys},
        triggers::{Trigger, TriggerModule},
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    race::Barriers,
    table::{
        alert_incidents::{self, CloseCaller},
        destinations,
        entity::{
            alert_incidents::{ActiveModel as IncidentEdit, Model as Incident},
            incident_contexts::Model as ContextRow,
            incident_reviews::{
                ActiveModel as ReviewEdit, Entity as ReviewEntity, Model as ReviewRow,
            },
        },
        incident_contexts, incident_events, incident_reviews, system_settings,
    },
};
use o2_enterprise::enterprise::common::config::with_incidents_v2;
use sea_orm::{
    ActiveModelTrait, DbErr, EntityTrait, QuerySelect, RuntimeErr, Set, TransactionTrait,
    sea_query::{LockBehavior, LockType},
};
use serde_json::json;

use super::{
    Error, approve, ensure_draft_in, export, filter_review_for_viewer, get, list, put, redact,
    submit,
};
use crate::alerts::incidents::{
    ClusterIncidentTurns, IncidentTurns,
    auto_resolve::{AutoResolved, auto_resolve_guarded},
    housekeeping::{self, delivery},
    update_status_as,
};

const APPROVER: &str = "review-approver@example.com";
const BEFORE_LOCK: &str = "incident_review_before_lock";
const TRIGGER: &str = "An invalid configuration reached the rollout.";
const DELIVERY: &str = "review-delivery";

struct Fixture {
    org: String,
    id: String,
}

impl Fixture {
    async fn draft() -> Option<Self> {
        let org = postgres_org().await?;
        set_setting(&org, keys::APPROVERS, json!([APPROVER])).await;
        let incident = open_incident(&org, "P2").await;
        let incident = alert_incidents::update_status_by(&org, &incident.id, "resolved", APPROVER)
            .await
            .unwrap();
        let txn = get_orm_client_rw().await.begin().await.unwrap();
        ensure_draft_in(&txn, &incident, Some(APPROVER))
            .await
            .unwrap();
        txn.commit().await.unwrap();
        Some(Self {
            org,
            id: incident.id,
        })
    }

    async fn review(&self) -> Review {
        get(&self.org, &self.id).await.unwrap()
    }

    async fn row(&self) -> ReviewRow {
        incident_reviews::get(&self.org, &self.id)
            .await
            .unwrap()
            .unwrap()
    }

    async fn put(&self, edit: &PutReview) -> Result<Review, Error> {
        put(&self.org, &self.id, APPROVER, edit).await
    }

    async fn submit(&self) -> Review {
        let request = SubmitReview {
            recipients: Vec::new(),
        };
        submit(&self.org, &self.id, APPROVER, &request)
            .await
            .unwrap()
    }

    async fn approve(
        &self,
        version: i32,
        ack_unreviewed: Option<Vec<String>>,
    ) -> Result<Review, Error> {
        let request = ApproveReview {
            version,
            ack_unreviewed,
        };
        approve(&self.org, &self.id, APPROVER, &request).await
    }

    async fn ready(&self, review: Review) -> Review {
        let mut edit = blank_edit(review.version);
        edit.leadership_summary = Some("Service recovered after the rollout was reverted.".into());
        edit.sections = Some(ReviewSections {
            impact: "Requests failed for three minutes.".into(),
            trigger: TRIGGER.into(),
            ..review.sections
        });
        self.put(&edit).await.unwrap()
    }

    async fn publish_with_delivery(&self) -> Review {
        self.publish_to(&[DELIVERY]).await
    }

    async fn publish_to(&self, names: &[&str]) -> Review {
        for &name in names {
            destinations::put(Destination {
                org_id: self.org.clone(),
                name: name.into(),
                ..Default::default()
            })
            .await
            .unwrap();
        }
        set_setting(
            &self.org,
            keys::REVIEW_POLICY,
            json!({
                "required_severities": ["P1", "P2"],
                "due_business_days": 5,
                "customer_statement": false,
                "leadership_recipients": names
            }),
        )
        .await;
        self.ready(self.review().await).await;
        let submitted = submit(
            &self.org,
            &self.id,
            APPROVER,
            &SubmitReview {
                recipients: names.iter().map(|name| (*name).to_owned()).collect(),
            },
        )
        .await
        .unwrap();
        self.approve(submitted.version, None).await.unwrap()
    }
}

#[tokio::test]
async fn s38_delivery_fenced_completion() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    housekeeping::with_enabled(async {
        let review = fixture.publish_with_delivery().await;
        let trigger = delivery_trigger(&fixture, &review).await;
        let now = now_micros();
        let reclaimed_at = now + 5 * 60 * 1_000_000 + 1;
        let race = Barriers::new();
        race.arm("s38.delivery_a_dispatched", 2)
            .arm("s38.delivery_before_completion", 2);
        let sender_a = delivery::run_with(
            &trigger,
            &review.id,
            review.version,
            || Some(now),
            |_| async {
                infra::race_point!("s38.delivery_a_dispatched");
                Err(
                    crate::alerts::notifications::notify::NotifyError::Transport(
                        "late transport result".into(),
                    ),
                )
            },
        );
        let sender_b = async {
            race.wait("s38.delivery_a_dispatched").await;
            delivery::run_with(
                &trigger,
                &review.id,
                review.version,
                || Some(reclaimed_at),
                |_| async { Ok(()) },
            )
            .await
            .unwrap();
            race.wait("s38.delivery_before_completion").await;
        };
        let (late, ()) = tokio::join!(race.run(sender_a), sender_b);
        late.unwrap();
        race.assert_all_met();
        let saved = fixture.review().await.deliveries.remove(0);
        assert_eq!(saved.state, DeliveryState::PossibleDuplicate);
        assert_eq!(saved.attempts, 2);
        assert_eq!(saved.claimed_at, Some(reclaimed_at));
        assert_eq!(saved.last_error, None);
    })
    .await;
}

#[tokio::test]
async fn s38_delivery_superseded_never_sent() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    housekeeping::with_enabled(async {
        let first = fixture.publish_with_delivery().await;
        let trigger = delivery_trigger(&fixture, &first).await;
        let race = Barriers::new();
        race.arm("s38.delivery_claimed", 2)
            .arm("s38.delivery_before_dispatch", 2);
        let worker = delivery::run_with(
            &trigger,
            &first.id,
            first.version,
            || None,
            |_| async {
                panic!("a superseded review must not be sent");
            },
        );
        let republish = async {
            race.wait("s38.delivery_claimed").await;
            let edited = fixture
                .put(&title_edit(first.version, "Corrected title"))
                .await
                .unwrap();
            let published = fixture.approve(edited.version, None).await.unwrap();
            race.wait("s38.delivery_before_dispatch").await;
            published
        };
        let (result, published) = tokio::join!(race.run(worker), republish);
        assert_eq!(result.unwrap(), None);
        race.assert_all_met();
        let saved = fixture.review().await;
        assert_eq!(saved.deliveries[0].state, DeliveryState::Superseded);
        assert_eq!(saved.deliveries[1].state, DeliveryState::Pending);
        assert_eq!(saved.approved_version, Some(published.version));
    })
    .await;
}

#[tokio::test]
async fn s38_delivery_serializes_republish_after_handoff() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    housekeeping::with_enabled(async {
        let first = fixture.publish_with_delivery().await;
        let trigger = delivery_trigger(&fixture, &first).await;
        let race = Barriers::new();
        race.arm("s38.delivery_after_handoff_check", 2)
            .arm(BEFORE_LOCK, 2);
        let worker = delivery::run_with(
            &trigger,
            &first.id,
            first.version,
            || None,
            |_| async {
                infra::race_point!(BEFORE_LOCK);
                assert_delivery_review_locked(&first.id).await;
                Ok(())
            },
        );
        let republish = async {
            race.wait("s38.delivery_after_handoff_check").await;
            let edited = fixture
                .put(&title_edit(first.version, "Corrected during handoff"))
                .await
                .unwrap();
            fixture.approve(edited.version, None).await.unwrap()
        };
        let (next, published) = tokio::join!(race.run(worker), race.run(republish));
        assert_eq!(next.unwrap(), None);
        race.assert_all_met();
        let saved = fixture.review().await;
        assert_eq!(saved.approved_version, Some(published.version));
        assert_eq!(saved.deliveries[0].state, DeliveryState::Superseded);
        assert_eq!(saved.deliveries[1].state, DeliveryState::Pending);
    })
    .await;
}

#[tokio::test]
async fn s38_delivery_reads_clock_for_each_claim() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    housekeeping::with_enabled(async {
        let review = fixture
            .publish_to(&[DELIVERY, "second-review-delivery"])
            .await;
        let trigger = delivery_trigger(&fixture, &review).await;
        let now = now_micros();
        let send_time = 6 * 60 * 1_000_000;
        let clock = AtomicI64::new(now);
        let next = delivery::run_with(
            &trigger,
            &review.id,
            review.version,
            || Some(clock.load(Ordering::Relaxed)),
            |_| async {
                clock.fetch_add(send_time, Ordering::Relaxed);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(next, None);
        let deliveries = fixture.review().await.deliveries;
        assert!(
            deliveries
                .iter()
                .all(|entry| entry.state == DeliveryState::Sent)
        );
        let claims: Vec<_> = deliveries.iter().map(|entry| entry.claimed_at).collect();
        assert_eq!(claims, [Some(now), Some(now + send_time)]);
    })
    .await;
}

#[tokio::test]
async fn s38_delivery_publish_does_not_arm_with_v2_off() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    with_incidents_v2(false, async {
        let review = fixture.publish_with_delivery().await;
        let key = HousekeepingKind::Delivery(review.id, review.version).key();
        assert!(matches!(
            infra::scheduler::get(&fixture.org, TriggerModule::IncidentHousekeeping, &key).await,
            Err(infra::errors::Error::DbError(
                infra::errors::DbError::KeyNotExists(_)
            ))
        ));
    })
    .await;
}

#[tokio::test]
async fn s38_delivery_skips_archived_incident() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    housekeeping::with_enabled(async {
        let review = fixture.publish_with_delivery().await;
        let trigger = delivery_trigger(&fixture, &review).await;
        alert_incidents::archive(&fixture.org, &fixture.id, APPROVER)
            .await
            .unwrap();
        let next = delivery::run_with(
            &trigger,
            &review.id,
            review.version,
            || None,
            |_| async {
                panic!("an archived incident's review must not be sent");
            },
        )
        .await
        .unwrap();
        assert_eq!(next, None);
        let saved = fixture.review().await.deliveries.remove(0);
        assert_eq!(saved.state, DeliveryState::Pending);
        assert_eq!(saved.claimed_at, None);
    })
    .await;
}

#[tokio::test]
async fn s38_delivery_accepts_only_allowlisted_external_recipients() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    housekeeping::with_enabled(async {
        let address = "review-reader@example.test";
        let request = SubmitReview {
            recipients: vec![address.into()],
        };
        assert!(matches!(
            submit(&fixture.org, &fixture.id, APPROVER, &request).await,
            Err(Error::Unprocessable(_))
        ));
        set_setting(&fixture.org, keys::RECIPIENTS, json!([address])).await;
        fixture.ready(fixture.review().await).await;
        let submitted = submit(&fixture.org, &fixture.id, APPROVER, &request)
            .await
            .unwrap();
        let approved = fixture.approve(submitted.version, None).await.unwrap();
        assert_eq!(approved.deliveries[0].destination_id, address);
        assert_eq!(approved.deliveries[0].channel, "email");
        delivery_trigger(&fixture, &approved).await;
    })
    .await;
}

#[tokio::test]
async fn review_list_and_state_filter_exclude_reclassified_cases() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    let org = &fixture.org;
    let ids = std::slice::from_ref(&fixture.id);
    let query = Default::default();
    assert_eq!(list(org, &query, false).await.unwrap().reviews.len(), 1);
    assert_eq!(
        super::states_for_incidents(org, ids, false).await.unwrap()[&fixture.id],
        ReviewState::Draft
    );

    alert_incidents::mark_security_case(org, &fixture.id)
        .await
        .unwrap();
    assert!(list(org, &query, false).await.unwrap().reviews.is_empty());
    assert!(
        super::states_for_incidents(org, ids, false)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(list(org, &query, true).await.unwrap().reviews.len(), 1);
    assert_eq!(
        super::states_for_incidents(org, ids, true).await.unwrap()[&fixture.id],
        ReviewState::Draft
    );
}

#[tokio::test]
async fn review_put_stale_version_conflicts() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    let review = fixture.ready(fixture.review().await).await;
    let review = fixture
        .put(&title_edit(review.version, "Revision three"))
        .await
        .unwrap();
    assert_eq!(review.version, 3);

    let first = title_edit(3, "First responder edit");
    let second = title_edit(3, "Second responder edit");
    let barriers = Barriers::new();
    barriers.arm(BEFORE_LOCK, 2);
    let (first, second) = barriers
        .run(async { tokio::join!(fixture.put(&first), fixture.put(&second)) })
        .await;
    barriers.assert_all_met();

    let winner = match (first, second) {
        (Ok(saved), Err(Error::Stale { current_version: 4 }))
        | (Err(Error::Stale { current_version: 4 }), Ok(saved)) => saved,
        outcomes => panic!("expected one stale edit: {outcomes:?}"),
    };
    let persisted = fixture.review().await;
    assert_eq!(persisted.version, 4);
    assert_eq!(persisted.title, winner.title);
}

#[tokio::test]
async fn approve_vs_edit() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    fixture.ready(fixture.review().await).await;
    let review = fixture.submit().await;
    let edit = title_edit(review.version, "Concurrent revision");
    let barriers = Barriers::new();
    barriers.arm(BEFORE_LOCK, 2);
    let (approve, put) = barriers
        .run(async { tokio::join!(fixture.approve(review.version, None), fixture.put(&edit)) })
        .await;
    barriers.assert_all_met();

    let persisted = fixture.review().await;
    match (approve, put) {
        (Ok(approved), Err(Error::Stale { current_version })) => {
            assert_eq!(current_version, review.version);
            assert_eq!(persisted.state, ReviewState::Published);
            assert_eq!(approved.approved_version, Some(review.version));
            assert_eq!(persisted.published_body.unwrap().title, review.title);
        }
        (Err(Error::Stale { current_version }), Ok(edited)) => {
            assert_eq!(current_version, review.version + 1);
            assert_eq!(persisted.state, ReviewState::InReview);
            assert_eq!(persisted.version, edited.version);
            assert_eq!(persisted.title, "Concurrent revision");
            assert_eq!(persisted.approved_version, None);
        }
        outcomes => panic!("expected one stale operation: {outcomes:?}"),
    }
}

#[tokio::test]
async fn republish_supersedes_old_deliveries() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    let names = ["destination-1", "destination-2"];
    for name in names {
        destinations::put(Destination {
            org_id: fixture.org.clone(),
            name: name.into(),
            ..Default::default()
        })
        .await
        .unwrap();
    }
    set_setting(
        &fixture.org,
        keys::REVIEW_POLICY,
        json!({
            "required_severities": ["P1", "P2"],
            "due_business_days": 5,
            "customer_statement": true,
            "leadership_recipients": names,
        }),
    )
    .await;
    let mut row: ReviewEdit = fixture.row().await.into();
    row.leadership_summary = Set("Service recovered after reverting the rollout.".into());
    row.sections = Set(serde_json::to_string(&ReviewSections {
        impact: "Requests failed for three minutes.".into(),
        trigger: TRIGGER.into(),
        ..Default::default()
    })
    .unwrap());
    row.update(get_orm_client_rw().await).await.unwrap();
    let request = SubmitReview {
        recipients: names.map(String::from).into(),
    };
    let submitted = submit(&fixture.org, &fixture.id, APPROVER, &request)
        .await
        .unwrap();
    assert_eq!(submitted.version, 1);
    let first = fixture.approve(1, None).await.unwrap();
    assert_eq!(first.deliveries.len(), 2);
    assert!(
        first
            .deliveries
            .iter()
            .all(|item| item.state == DeliveryState::Pending)
    );

    let revision = fixture
        .put(&title_edit(first.version, "Corrected title"))
        .await
        .unwrap();
    assert_eq!(revision.state, ReviewState::InReview);
    assert_eq!(revision.approved_version, None);
    assert_eq!(revision.published_body, first.published_body);
    let second = fixture.approve(revision.version, None).await.unwrap();
    assert_eq!(second.approved_version, Some(2));
    assert_eq!(second.published_body.unwrap().title, "Corrected title");
    let incident = alert_incidents::get_rw(&fixture.org, &fixture.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(incident.cause_reviewed_by, None);
    assert_eq!(incident.cause_reviewed_at, None);

    let row = fixture.row().await;
    let deliveries: Vec<Delivery> =
        serde_json::from_str(row.deliveries.as_deref().unwrap()).unwrap();
    assert_eq!(deliveries.len(), 4);
    for item in &first.deliveries {
        assert!(deliveries.iter().any(|saved| saved.key == item.key
            && saved.approved_version == 1
            && saved.state == DeliveryState::Superseded));
        assert!(deliveries.iter().any(|saved| saved.key != item.key
            && saved.destination_id == item.destination_id
            && saved.approved_version == 2
            && saved.state == DeliveryState::Pending));
    }
}

#[tokio::test]
async fn approval_requires_sections_and_matching_ack_and_preserves_reviewed_cause() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    let mut review = fixture.submit().await;
    for (missing, summary, impact) in [
        ("leadership_summary", "", ""),
        ("impact", "Recovered promptly.", ""),
        (
            "trigger",
            "Recovered promptly.",
            "Three minutes of failed requests.",
        ),
    ] {
        let mut edit = blank_edit(review.version);
        edit.leadership_summary = Some(summary.into());
        edit.sections = Some(ReviewSections {
            impact: impact.into(),
            ..Default::default()
        });
        review = fixture.put(&edit).await.unwrap();
        assert!(matches!(
            fixture.approve(review.version, None).await,
            Err(Error::Empty { empty }) if empty == missing
        ));
    }
    let review = fixture.ready(review).await;
    let marked = vec!["leadership_summary".to_string(), "trigger".to_string()];
    let db = get_orm_client_rw().await;
    let mut row: ReviewEdit = fixture.row().await.into();
    row.ai_sections = Set(serde_json::to_string(&marked).unwrap());
    row.update(db).await.unwrap();

    let incident = alert_incidents::get_rw(&fixture.org, &fixture.id)
        .await
        .unwrap()
        .unwrap();
    let mut incident: IncidentEdit = incident.into();
    let cause_reviewed_at = now_micros();
    incident.cause_reviewed_by = Set(Some("cause-reviewer@example.com".into()));
    incident.cause_reviewed_at = Set(Some(cause_reviewed_at));
    incident.cause_line = Set(Some(TRIGGER.into()));
    incident.update(db).await.unwrap();

    for ack in [None, Some(vec!["trigger".into()])] {
        assert!(matches!(
            fixture.approve(review.version, ack).await,
            Err(Error::Unreviewed { unreviewed }) if unreviewed == marked
        ));
    }
    let published = fixture.approve(review.version, Some(marked)).await.unwrap();
    assert_eq!(published.state, ReviewState::Published);
    assert_eq!(published.approved_version, Some(review.version));
    let incident = alert_incidents::get_rw(&fixture.org, &fixture.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        incident.cause_reviewed_by.as_deref(),
        Some("cause-reviewer@example.com")
    );
    assert_eq!(incident.cause_reviewed_at, Some(cause_reviewed_at));
    assert_eq!(incident.cause_line.as_deref(), Some(TRIGGER));
}

#[tokio::test]
async fn real_resolves_create_one_review_each_and_preserve_it_on_reopen() {
    let Some(org) = postgres_org().await else {
        return;
    };
    set_setting(
        &org,
        keys::REVIEW_POLICY,
        json!({
            "required_severities": ["P3"],
            "due_business_days": 3,
            "customer_statement": true,
        }),
    )
    .await;
    let manual = open_incident(&org, "P3").await;
    let automatic = open_incident(&org, "P3").await;
    let automatic_id = automatic.id.clone();
    let mut automatic: IncidentEdit = automatic.into();
    automatic.customer_impact = Set(Some("none".into()));
    automatic.resolution_cause = Set(Some("noisy_threshold".into()));
    automatic.update(get_orm_client_rw().await).await.unwrap();

    with_incidents_v2(true, async {
        let resolved = update_status_as(&org, &manual.id, "resolved", APPROVER, true)
            .await
            .unwrap();
        assert_eq!(resolved.status, IncidentStatus::Resolved);
        let review = get(&org, &manual.id).await.unwrap();
        assert_eq!(review.state, ReviewState::Draft);
        assert!(review.required);
        assert_eq!(review.author_email, APPROVER);
        assert_eq!(
            review.due_at,
            resolved.resolved_at.map(|at| business_due_at(at, 3))
        );

        update_status_as(&org, &manual.id, "resolved", APPROVER, true)
            .await
            .unwrap();
        let reopened = update_status_as(&org, &manual.id, "open", APPROVER, true)
            .await
            .unwrap();
        assert_eq!(reopened.status, IncidentStatus::Open);
        assert_eq!(get(&org, &manual.id).await.unwrap().id, review.id);

        let turn = ClusterIncidentTurns
            .take(&org, &automatic_id)
            .await
            .unwrap();
        let closed = auto_resolve_guarded(
            &org,
            &automatic_id,
            CloseCaller::OncallClose,
            true,
            turn.fence.as_ref(),
        )
        .await
        .unwrap();
        turn.end().await;
        let AutoResolved::Closed(repairs) = closed else {
            panic!("{closed:?}")
        };
        assert!(!repairs.failed.contains(&"review draft"));
        let false_positive = get(&org, &automatic_id).await.unwrap();
        assert_eq!(false_positive.state, ReviewState::Draft);
        assert!(!false_positive.required);

        let page = list(&org, &Default::default(), true).await.unwrap();
        assert_eq!(page.reviews.len(), 2);
    })
    .await;
}

#[tokio::test]
async fn draft_bounds_unicode_titles_and_checks_attachment_permissions() {
    let Some(org) = postgres_org().await else {
        return;
    };
    let author = format!("{org}@example.com");
    let viewer = format!("viewer-{org}@example.com");
    let checker = crate::authz::fake_checker();
    checker.grant_read(
        &author,
        &crate::authz::TypedStream {
            org_id: org.clone(),
            stream_type: StreamType::Logs,
            name: "private_attachment_log".into(),
        },
    );

    for (principal, expected) in [(&viewer, "Restricted context"), (&author, "Private title")] {
        let incident = open_incident(&org, "P2").await;
        let mut incident =
            alert_incidents::update_status_by(&org, &incident.id, "resolved", &author)
                .await
                .unwrap();
        incident.title = Some("é".repeat(257));
        let txn = get_orm_client_rw().await.begin().await.unwrap();
        let context = config::ider::generate();
        let at = now_micros();
        assert!(
            incident_contexts::insert_in(
                &txn,
                ContextRow {
                    id: context.clone(),
                    org_id: org.clone(),
                    incident_id: incident.id.clone(),
                    role: "attached".into(),
                    kind: "logs".into(),
                    title: "Private title".into(),
                    note: None,
                    target: json!({
                        "signal": "logs",
                        "streams": ["private_attachment_log"],
                        "stream_type": "logs",
                        "sql": "SELECT * FROM private_attachment_log",
                        "start_us": at - 1,
                        "end_us": at,
                    })
                    .to_string(),
                    origin: "{}".into(),
                    start_at: at - 1,
                    end_at: at,
                    result_summary: None,
                    bytes: 0,
                    client_key: None,
                    created_by: author.clone(),
                    deleted_at: None,
                    created_at: at,
                    updated_at: at,
                }
            )
            .await
            .unwrap()
        );
        incident_events::append_in(
            &txn,
            &org,
            &incident.id,
            IncidentEvent {
                timestamp: at,
                seq: 0,
                event_type: IncidentEventType::ContextAttached {
                    context_id: context,
                    kind: ContextKind::Logs,
                },
            },
        )
        .await
        .unwrap();
        let row = ensure_draft_in(&txn, &incident, Some(principal))
            .await
            .unwrap();
        txn.commit().await.unwrap();

        assert_eq!(row.title, "é".repeat(256));
        let mut review = get(&org, &incident.id).await.unwrap();
        assert!(
            review
                .timeline
                .iter()
                .any(|event| event.text == format!("Context attached · {expected}"))
        );
        filter_review_for_viewer(&org, &viewer, &mut review).await;
        assert!(
            review
                .timeline
                .iter()
                .any(|event| event.text == "Context attached · Restricted context")
        );
        assert!(
            !review
                .timeline
                .iter()
                .any(|event| event.text.contains("Private title"))
        );
    }
}

#[tokio::test]
async fn evidence_redaction_rejects_stale_edits_and_survives_removing_a_citation() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    fixture.ready(fixture.review().await).await;
    let review = fixture.submit().await;
    let published = fixture.approve(review.version, None).await.unwrap();
    let mut body = published.published_body.unwrap();
    let evidence = EvidenceItem {
        id: "012345678901234567890123456:1".into(),
        query: Some("SELECT * FROM private_recovery_logs".into()),
        streams: vec!["private_recovery_logs".into()],
        start_us: 1,
        end_us: 2,
        result_summary: None,
        duration_ms: None,
        stream_type: Some(StreamType::Logs),
        query_language: Some(EvidenceQueryLanguage::Sql),
        redacted: None,
    };
    let timeline = vec![ReviewTimelineEntry {
        at: 1,
        kind: "query".into(),
        text: evidence.query.clone().unwrap(),
        evidence_ref: Some(evidence.id.clone()),
        source_event: None,
    }];
    body.timeline = timeline.clone();
    body.evidence_snapshot = vec![evidence.clone()];
    let mut row: ReviewEdit = fixture.row().await.into();
    row.evidence_snapshot = Set(Some(
        serde_json::to_string(&body.evidence_snapshot).unwrap(),
    ));
    row.published_body = Set(Some(serde_json::to_string(&body).unwrap()));
    row.timeline = Set(serde_json::to_string(&timeline).unwrap());
    row.update(get_orm_client_rw().await).await.unwrap();

    let reason = ReviewReason {
        reason: "Contains private details".into(),
    };
    let redacted = redact(&fixture.org, &fixture.id, &evidence.id, APPROVER, &reason)
        .await
        .unwrap();
    assert_eq!(redacted.version, review.version + 1);
    assert_eq!(redacted.approved_version, Some(review.version));
    assert_eq!(redacted.timeline[0].text, "Evidence redacted");
    let mut stale = blank_edit(review.version);
    stale.timeline = Some(timeline.clone());
    assert!(
        matches!(fixture.put(&stale).await, Err(Error::Stale { current_version }) if current_version == redacted.version)
    );

    let mut remove = blank_edit(redacted.version);
    remove.timeline = Some(Vec::new());
    let revision = fixture.put(&remove).await.unwrap();
    let without_citation = fixture.approve(revision.version, None).await.unwrap();
    assert!(without_citation.evidence_snapshot.unwrap().is_empty());
    assert!(
        without_citation
            .published_body
            .unwrap()
            .evidence_snapshot
            .is_empty()
    );

    let mut restore = blank_edit(without_citation.version);
    restore.timeline = Some(timeline);
    let revision = fixture.put(&restore).await.unwrap();
    let recited = fixture.approve(revision.version, None).await.unwrap();
    let body = recited.published_body.unwrap();
    assert_eq!(body.timeline[0].text, "Evidence redacted");
    assert_eq!(body.evidence_snapshot[0].query, None);
    assert_eq!(
        body.evidence_snapshot[0].redacted.as_ref().unwrap().reason,
        reason.reason
    );
}

#[tokio::test]
async fn exports_omit_queries_and_streams_and_review_body_size_is_bounded() {
    let Some(fixture) = Fixture::draft().await else {
        return;
    };
    let review = fixture.review().await;
    let evidence = EvidenceItem {
        id: "ev-1".into(),
        query: Some("SELECT * FROM private_recovery_logs".into()),
        streams: vec!["private_recovery_logs".into()],
        start_us: now_micros(),
        end_us: now_micros(),
        result_summary: None,
        duration_ms: None,
        stream_type: Some(StreamType::Logs),
        query_language: Some(EvidenceQueryLanguage::Sql),
        redacted: None,
    };
    let timeline = [ReviewTimelineEntry {
        at: evidence.start_us,
        kind: "query".into(),
        text: "Checked private_recovery_logs".into(),
        evidence_ref: Some(evidence.id.clone()),
        source_event: None,
    }];
    let mut row: ReviewEdit = fixture.row().await.into();
    row.evidence_snapshot = Set(Some(serde_json::to_string(&[evidence]).unwrap()));
    row.timeline = Set(serde_json::to_string(&timeline).unwrap());
    row.update(get_orm_client_rw().await).await.unwrap();

    crate::authz::fake_checker();
    let viewer = format!("{}@example.com", fixture.org);
    for variant in [ReviewVariant::Leadership, ReviewVariant::Engineering] {
        let query = ReviewExportQuery {
            format: ReviewFormat::Md,
            variant,
        };
        let result = export(&fixture.org, &fixture.id, &viewer, &query)
            .await
            .unwrap();
        let rendered = String::from_utf8(result.bytes).unwrap();
        assert!(rendered.contains("Draft"));
        assert!(!rendered.contains("private_recovery_logs"));
        assert_eq!(
            rendered.contains("Query hidden"),
            variant == ReviewVariant::Engineering
        );
    }
    let mut oversized = blank_edit(review.version);
    oversized.body = Some("x".repeat(MAX_REVIEW_BYTES + 1));
    assert!(matches!(
        fixture.put(&oversized).await,
        Err(Error::TooLarge)
    ));
    assert_eq!(fixture.review().await.version, review.version);
}

async fn postgres_org() -> Option<String> {
    if config::get_config().common.meta_store != "postgres" {
        eprintln!("skipped: set ZO_META_STORE=postgres for incident review tests");
        return None;
    }
    crate::alerts::rca_runs::tests::s19_meta()
        .await
        .then(|| format!("review-{}", config::ider::generate().to_lowercase()))
}

async fn assert_delivery_review_locked(id: &str) {
    let err = ReviewEntity::find_by_id(id)
        .lock_with_behavior(LockType::Update, LockBehavior::Nowait)
        .one(get_orm_client_rw().await)
        .await
        .expect_err("the validated review must stay locked until transport returns");
    assert!(matches!(
        err,
        DbErr::Query(RuntimeErr::SqlxError(error))
            if error.as_database_error().is_some_and(|db| db.code().as_deref() == Some("55P03"))
    ));
}

async fn delivery_trigger(fixture: &Fixture, review: &Review) -> Trigger {
    let key = HousekeepingKind::Delivery(review.id.clone(), review.version).key();
    infra::scheduler::get(&fixture.org, TriggerModule::IncidentHousekeeping, &key)
        .await
        .unwrap()
}

async fn open_incident(org: &str, severity: &str) -> Incident {
    alert_incidents::create(
        org,
        severity,
        json!({}),
        "alert_id",
        now_micros(),
        Some("Recovery report".into()),
    )
    .await
    .unwrap()
}

async fn set_setting(org: &str, key: &str, value: serde_json::Value) {
    let setting = SystemSetting::new_org(org, key, value).with_category(SettingCategory::Incidents);
    system_settings::set(&setting).await.unwrap();
}

fn blank_edit(version: i32) -> PutReview {
    PutReview {
        version,
        title: None,
        leadership_summary: None,
        body: None,
        sections: None,
        timeline: None,
        customer_statement: None,
    }
}

fn title_edit(version: i32, title: &str) -> PutReview {
    PutReview {
        title: Some(title.into()),
        ..blank_edit(version)
    }
}
