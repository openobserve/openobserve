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

use std::collections::HashMap;

use config::meta::{
    alerts::{
        housekeeping::HousekeepingKind,
        incidents::{AlertKind, IncidentCorrelationOutcome, IncidentSeverity, KeyType},
        rca_runs::RunTrigger,
    },
    oncall::response::ResolutionCause,
    triggers::TriggerModule,
};
use infra::{race::Barriers, scheduler, table::entity::alert_incidents::ActiveModel};
use o2_enterprise::enterprise::common::config::with_incidents_v2;
use sea_orm::{ActiveModelTrait, Set};
use serde_json::{Value, json};

use super::{super::handle, *};
use crate::alerts::{
    incidents::{
        self, CorrelationSubject,
        declare::tests::{declare_with_context_for_test, initialize_meta_store},
    },
    rca_runs::{complete_run, tests::start},
};

const ACTOR: &str = "responder@example.test";

#[tokio::test]
async fn s41_similarity_producer_correlates_real_incidents() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = now_micros() - DAY_US;
        let first = fire(&org, "checkout-errors", at, false).await;
        let second = fire(&org, "checkout-latency", at + 1, false).await;
        let case = fire(&org, "checkout-security", at + 2, true).await;
        let resolved = alert_incidents::update_status_by(&org, &first, "resolved", ACTOR)
            .await
            .unwrap();
        let opened_at = resolved.resolved_at.unwrap() + 1;
        let source = fire(&org, "checkout-errors", opened_at, false).await;
        alert_incidents::update_status_by(&org, &second, "resolved", ACTOR)
            .await
            .unwrap();
        for id in [&source, &first, &second, &case] {
            alert_incidents::set_owner_team_if_unset(&org, id, "checkout")
                .await
                .unwrap();
            review(&org, id).await;
        }

        assert!(scheduler_trigger(&org, &source).await.is_ok());
        assert!(scheduler_trigger(&org, &case).await.is_err());
        run(&org, &source).await.unwrap();

        let links = incident_links::list_similarity_for(get_orm_client_rw().await, &org, &source)
            .await
            .unwrap();
        assert_eq!(links.len(), 3);
        assert_link(
            &links,
            &first,
            LinkKind::Similar,
            1.0,
            &[
                "same_fingerprint",
                "services:1/1",
                "alerts:1/1",
                "same_reviewed_cause:capacity_or_load",
            ],
        );
        assert_link(
            &links,
            &second,
            LinkKind::Similar,
            0.9,
            &[
                "same_fingerprint",
                "services:1/1",
                "same_reviewed_cause:capacity_or_load",
            ],
        );
        assert!(links.iter().any(|link| {
            link.kind == LinkKind::Recurrence && link.related_incident_id == first
        }));
    })
    .await;
}

#[tokio::test]
async fn s41_similarity_concurrent_runs_converge() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, source, older) = pair().await;
        let barriers = Barriers::new();
        barriers.arm("incidents.similarity.before_refresh", 2);
        let (left, right) = tokio::join!(
            barriers.run(run(&org, &source)),
            barriers.run(run(&org, &source)),
        );
        left.unwrap();
        right.unwrap();
        barriers.assert_all_met();

        let db = get_orm_client_rw().await;
        let before = incident_links::list_for(db, &org, &source).await.unwrap();
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].related_incident_id, older);
        run(&org, &source).await.unwrap();
        assert_eq!(
            incident_links::list_for(db, &org, &source).await.unwrap(),
            before
        );
    })
    .await;
}

#[tokio::test]
async fn s41_similarity_candidates_prioritize_fingerprint_then_owner_team() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, source, fingerprint_match) = pair().await;
        let source_at = incident(&org, &source).await.first_alert_at;
        let groups = json!({"service": "checkout", "env": "staging"});
        let team_match = create(&org, source_at - 1, groups.clone()).await;
        let another_team = create(&org, source_at - 2, groups.clone()).await;
        let expired = create(&org, source_at - CANDIDATE_WINDOW_US - 1, groups).await;
        for (id, team) in [
            (&source, "checkout"),
            (&team_match.id, "checkout"),
            (&another_team.id, "payments"),
            (&expired.id, "checkout"),
        ] {
            alert_incidents::set_owner_team_if_unset(&org, id, team)
                .await
                .unwrap();
        }
        let source_row = incident(&org, &source).await;
        let db = get_orm_client_rw().await;
        let since = source_at - CANDIDATE_WINDOW_US;
        for (limit, expected) in [
            (1, vec![&fingerprint_match]),
            (2, vec![&fingerprint_match, &team_match.id]),
            (3, vec![&fingerprint_match, &team_match.id]),
        ] {
            let candidates = alert_incidents::similarity_candidates(db, &source_row, since, limit)
                .await
                .unwrap();
            assert_eq!(
                candidates.iter().map(|row| &row.id).collect::<Vec<_>>(),
                expected
            );
        }
    })
    .await;
}

#[tokio::test]
async fn s41_similarity_prefers_the_older_incident_at_the_same_alert_time() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = now_micros();
        let groups = json!({"service": "checkout"});
        let older = create(&org, at, groups.clone()).await;
        let source = create(&org, at, groups.clone()).await;
        let newer = create(&org, at, groups).await;
        let older_id = older.id.clone();
        let db = get_orm_client_rw().await;
        for (row, created_at) in [
            (older, source.created_at - 1),
            (newer, source.created_at + 1),
        ] {
            let mut active = ActiveModel::from(row);
            active.created_at = Set(created_at);
            active.update(db).await.unwrap();
        }

        run(&org, &source.id).await.unwrap();
        let links = incident_links::list_for(db, &org, &source.id)
            .await
            .unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].related_incident_id, older_id);
    })
    .await;
}

#[tokio::test]
async fn s41_similarity_dismissed_stays_dismissed() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, source, older) = pair().await;
        let db = get_orm_client_rw().await;
        run(&org, &source).await.unwrap();
        let original = incident_links::list_for(db, &org, &source).await.unwrap();
        assert_eq!(original.len(), 1);
        let dismissed = incident_links::set_state(db, &org, &original[0].id, LinkState::Dismissed)
            .await
            .unwrap()
            .unwrap();

        review(&org, &source).await;
        review(&org, &older).await;
        run(&org, &source).await.unwrap();
        let after = incident_links::list_for(db, &org, &source).await.unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, dismissed.id);
        assert_eq!(after[0].state, LinkState::Dismissed);
        assert!(after[0].score > original[0].score);
        assert!(
            incident_links::list_similarity_for(db, &org, &source)
                .await
                .unwrap()
                .is_empty()
        );
    })
    .await;
}

#[tokio::test]
async fn s41_recurrence_keeps_earlier_resolution_after_reopen() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let groups = json!({"service": "checkout"});
        let older = create(&org, now_micros() - DAY_US, groups.clone()).await;
        incidents::update_status(&org, &older.id, "resolved", ACTOR)
            .await
            .unwrap();
        let resolved_at = incident(&org, &older.id).await.resolved_at.unwrap();
        let source = create(&org, resolved_at + 1, groups).await;
        run(&org, &source.id).await.unwrap();

        alert_incidents::reopen_by(&org, &older.id, ACTOR)
            .await
            .unwrap();
        assert!(incident(&org, &older.id).await.resolved_at.is_none());
        run(&org, &source.id).await.unwrap();
        let links =
            incident_links::list_similarity_for(get_orm_client_rw().await, &org, &source.id)
                .await
                .unwrap();
        assert!(links.iter().any(|row| row.kind == LinkKind::Recurrence));
    })
    .await;
}

#[tokio::test]
async fn s41_similarity_tombstones_archived_and_merged_suggestions() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, source, archived) = pair().await;
        let row = incident(&org, &archived).await;
        let merged = create(&org, row.first_alert_at, row.group_values.clone()).await;
        let case = create(&org, row.first_alert_at, row.group_values).await;
        let db = get_orm_client_rw().await;
        run(&org, &source).await.unwrap();
        assert_eq!(
            incident_links::list_for(db, &org, &source)
                .await
                .unwrap()
                .len(),
            3
        );
        let barriers = Barriers::new();
        barriers
            .arm("incidents.similarity.candidates_selected", 2)
            .arm("incidents.similarity.before_candidate_lock", 2);
        let change_candidates = async {
            barriers
                .wait("incidents.similarity.candidates_selected")
                .await;
            let mut archived_row = ActiveModel::from(incident(&org, &archived).await);
            archived_row.archived_at = Set(Some(now_micros()));
            archived_row.update(db).await.unwrap();
            let mut merged_row = ActiveModel::from(merged);
            merged_row.merged_into_id = Set(Some(source.clone()));
            merged_row.update(db).await.unwrap();
            alert_incidents::mark_security_case(&org, &case.id)
                .await
                .unwrap();
            barriers
                .wait("incidents.similarity.before_candidate_lock")
                .await;
        };
        let (refreshed, ()) = tokio::join!(barriers.run(run(&org, &source)), change_candidates);
        barriers.assert_all_met();
        refreshed.unwrap();
        assert!(
            incident_links::list_for(db, &org, &source)
                .await
                .unwrap()
                .is_empty()
        );
    })
    .await;
}

#[tokio::test]
async fn s41_similarity_reselects_candidates_after_owner_team_edit() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let now = now_micros();
        let source = create(&org, now, json!({"service": "checkout", "env": "prod"})).await;
        let old = create(&org, now - 1, json!({"service": "checkout", "env": "old"})).await;
        let new = create(&org, now - 2, json!({"service": "checkout", "env": "new"})).await;
        for (id, team) in [(&source.id, "old"), (&old.id, "old"), (&new.id, "new")] {
            alert_incidents::set_owner_team_if_unset(&org, id, team)
                .await
                .unwrap();
        }
        run(&org, &source.id).await.unwrap();

        let barriers = Barriers::new();
        barriers
            .arm("incidents.similarity.candidates_selected", 2)
            .arm("incidents.similarity.before_candidate_lock", 2);
        let edit = async {
            barriers
                .wait("incidents.similarity.candidates_selected")
                .await;
            alert_incidents::edit_fields(
                &org,
                &source.id,
                alert_incidents::FieldEdit::OwnerTeam(Some("new".to_owned())),
                ACTOR,
            )
            .await
            .unwrap();
            barriers
                .wait("incidents.similarity.before_candidate_lock")
                .await;
        };
        let (refreshed, ()) = tokio::join!(barriers.run(run(&org, &source.id)), edit);
        barriers.assert_all_met();
        refreshed.unwrap();
        let links =
            incident_links::list_similarity_for(get_orm_client_rw().await, &org, &source.id)
                .await
                .unwrap();
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].related_incident_id, new.id);
    })
    .await;
}

#[tokio::test]
async fn s41_similarity_run_v2_off() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(false, async {
        let (org, source, _) = pair().await;
        run(&org, &source).await.unwrap();
        assert!(
            incident_links::list_for(get_orm_client_rw().await, &org, &source)
                .await
                .unwrap()
                .is_empty()
        );
    })
    .await;
}

#[tokio::test]
async fn s41_similarity_arms_from_declare_completion_and_resolve() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (declared_org, declared, _) = declare_with_context_for_test().await;
        assert!(scheduler_trigger(&declared_org, &declared).await.is_ok());

        let (org, source, older) = pair().await;
        let run_id = start(&org, &source, RunTrigger::Manual).await;
        assert!(
            complete_run(&org, &run_id, "Report", Default::default())
                .await
                .unwrap()
        );
        assert!(scheduler_trigger(&org, &source).await.is_ok());

        incidents::update_status(&org, &older, "resolved", ACTOR)
            .await
            .unwrap();
        assert!(scheduler_trigger(&org, &older).await.is_ok());
    })
    .await;
}

#[tokio::test]
async fn s41_fingerprint_backfill_idempotent_and_never_fingerprints_cases() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = now_micros();
        let legacy = create(&org, at, json!({"service": "checkout", "env": "prod"})).await;
        let expected = legacy.group_fingerprint.clone();
        clear_fingerprint(&legacy).await;
        let case = fire(&org, "checkout-security", at, true).await;
        let featureless = create(&org, at, json!({"env": "prod"})).await;

        let cursor = backfill(&org, None).await.unwrap().unwrap();
        assert!(backfill(&org, Some(&cursor)).await.unwrap().is_none());
        let restored = incident(&org, &legacy.id).await;
        assert!(expected.is_some());
        assert_eq!(restored.group_fingerprint, expected);
        assert!(incident(&org, &case).await.group_fingerprint.is_none());
        assert!(
            incident(&org, &featureless.id)
                .await
                .group_fingerprint
                .is_none()
        );

        assert_eq!(
            backfill(&org, None).await.unwrap().as_deref(),
            Some(featureless.id.as_str())
        );
        assert_eq!(incident(&org, &legacy.id).await, restored);
        assert!(incident(&org, &case).await.group_fingerprint.is_none());
    })
    .await;
}

#[tokio::test]
async fn s41_fingerprint_backfill_v2_off() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(false, async {
        let org = config::ider::generate();
        let row = create(&org, now_micros(), json!({"service": "checkout"})).await;
        clear_fingerprint(&row).await;
        assert!(backfill(&org, None).await.unwrap().is_none());
        assert!(incident(&org, &row.id).await.group_fingerprint.is_none());
    })
    .await;
}

#[tokio::test]
async fn s41_cause_review_and_correction_rearm_inbound_similarity() {
    use incidents::feedback::{CauseRequest, FeedbackActor, confirm};

    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, source, target) = pair().await;
        let db = get_orm_client_rw().await;
        let actor = FeedbackActor {
            email: ACTOR,
            may_access_cases: false,
        };
        let cause = |cause_class| CauseRequest {
            cause_class,
            cause_text: "Reviewed after investigating the incident".to_owned(),
            from_suggestion: false,
        };
        confirm(&org, &source, actor, cause(ResolutionCause::CapacityOrLoad))
            .await
            .unwrap();
        run(&org, &source).await.unwrap();

        for (class, same_cause) in [
            (ResolutionCause::CapacityOrLoad, true),
            (ResolutionCause::DependencyFailure, false),
        ] {
            for id in [&source, &target] {
                scheduler::delete(
                    &org,
                    MODULE,
                    &HousekeepingKind::Similarity(id.to_owned()).key(),
                )
                .await
                .unwrap();
            }
            confirm(&org, &target, actor, cause(class)).await.unwrap();
            for id in [&source, &target] {
                assert_eq!(
                    scheduler_trigger(&org, id).await.unwrap().status,
                    TriggerStatus::Waiting
                );
            }
            run(&org, &source).await.unwrap();
            let links = incident_links::list_similarity_for(db, &org, &source)
                .await
                .unwrap();
            assert_eq!(links.len(), 1);
            assert_eq!(
                links[0]
                    .reasons
                    .iter()
                    .any(|reason| reason.starts_with("same_reviewed_cause:")),
                same_cause,
            );
        }
    })
    .await;
}

#[tokio::test]
async fn s41_cause_corrections_refresh_decided_links_outside_top_five() {
    use incidents::feedback::{CauseRequest, FeedbackActor, confirm};

    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, source, confirmed_target) = pair().await;
        let db = get_orm_client_rw().await;
        let source_row = incident(&org, &source).await;
        let dismissed_target = create(
            &org,
            source_row.first_alert_at - DAY_US - 1,
            source_row.group_values.clone(),
        )
        .await;
        for offset in 1..=5 {
            create(
                &org,
                source_row.first_alert_at - offset,
                source_row.group_values.clone(),
            )
            .await;
        }
        for id in [&source, &confirmed_target, &dismissed_target.id] {
            review(&org, id).await;
        }
        run(&org, &source).await.unwrap();
        let first = incident_links::list_for(db, &org, &source).await.unwrap();
        let mut decisions = Vec::new();
        for (target, state) in [
            (confirmed_target, LinkState::Confirmed),
            (dismissed_target.id, LinkState::Dismissed),
        ] {
            let link = first
                .iter()
                .find(|link| link.related_incident_id == target)
                .unwrap();
            assert!(
                link.reasons
                    .iter()
                    .any(|reason| reason.starts_with("same_reviewed_cause:"))
            );
            incident_links::set_state(db, &org, &link.id, state)
                .await
                .unwrap()
                .unwrap();
            confirm(
                &org,
                &target,
                FeedbackActor {
                    email: ACTOR,
                    may_access_cases: false,
                },
                CauseRequest {
                    cause_class: ResolutionCause::DependencyFailure,
                    cause_text: "Dependency timed out".to_owned(),
                    from_suggestion: false,
                },
            )
            .await
            .unwrap();
            decisions.push((link.id.clone(), state));
        }
        run(&org, &source).await.unwrap();
        let links = incident_links::list_for(db, &org, &source).await.unwrap();
        assert_eq!(links.len(), 7);
        for (id, state) in decisions {
            let link = links.iter().find(|link| link.id == id).unwrap();
            assert_eq!(link.state, state);
            assert_eq!(link.score, Some(0.8));
            assert!(
                link.reasons
                    .iter()
                    .all(|reason| !reason.starts_with("same_reviewed_cause:"))
            );
        }
    })
    .await;
}

#[tokio::test]
async fn s41_housekeeping_v2_off() {
    use infra::errors::{DbError, Error};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;

    if !postgres().await {
        return;
    }
    with_incidents_v2(false, async {
        let org = config::ider::generate();
        let row = alert_incidents::create(
            &org,
            "P2",
            serde_json::json!({"service": "checkout"}),
            "Primary",
            now_micros(),
            None,
        )
        .await
        .unwrap();
        enqueue_similarity(&org, &row.id).await;
        let key = HousekeepingKind::Similarity(row.id.clone()).key();
        assert!(matches!(
            scheduler::get(&org, MODULE, &key).await,
            Err(Error::DbError(DbError::KeyNotExists(_)))
        ));
        let mut job = claimed_job(&org, key).await;
        job.module_key = "not-a-housekeeping-key".to_owned();
        handle(&job).await.unwrap();
        let key = HousekeepingKind::Similarity(row.id.clone()).key();
        assert!(matches!(
            scheduler::get(&org, MODULE, &key).await,
            Err(Error::DbError(DbError::KeyNotExists(_)))
        ));
    })
    .await;
}

#[tokio::test]
async fn s41_similarity_debounce_keeps_new_work_when_old_claim_finishes() {
    if !postgres().await {
        return;
    }
    let org = config::ider::generate();
    let key = HousekeepingKind::Similarity("incident".to_owned()).key();
    let mut claim = claimed_job(&org, key.clone()).await;
    let db = get_orm_client_rw().await;
    let mut job = trigger(&org, key.clone());
    let last_run = now_micros();
    claim.start_time = Some(last_run);
    scheduler::update_trigger(claim.clone(), true)
        .await
        .unwrap();
    job.next_run_at = last_run;
    scheduler::arm_debounced_with(db, &job, SIMILARITY_DEBOUNCE_US)
        .await
        .unwrap();
    claim.status = TriggerStatus::Completed;
    assert!(!scheduler::complete_claim(claim).await.unwrap());
    let waiting = scheduler::get(&org, MODULE, &key).await.unwrap();
    assert_eq!(waiting.status, TriggerStatus::Waiting);
    assert_eq!(waiting.next_run_at, last_run + SIMILARITY_DEBOUNCE_US);
    job.next_run_at = last_run + 2 * SIMILARITY_DEBOUNCE_US;
    scheduler::arm_debounced_with(db, &job, SIMILARITY_DEBOUNCE_US)
        .await
        .unwrap();
    let waiting = scheduler::get(&org, MODULE, &key).await.unwrap();
    assert_eq!(waiting.next_run_at, job.next_run_at);
}

#[tokio::test]
async fn s41_similarity_refresh_waits_for_fingerprint_backfill() {
    use infra::table::{entity::alert_incidents::ActiveModel, incident_links};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use sea_orm::{ActiveModelTrait, Set};

    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let db = get_orm_client_rw().await;
        let org = config::ider::generate();
        let groups = serde_json::json!({"service": "checkout"});
        let older = alert_incidents::create(
            &org,
            "P2",
            groups.clone(),
            "Primary",
            now_micros() - 1,
            None,
        )
        .await
        .unwrap();
        let mut legacy = ActiveModel::from(older);
        legacy.group_fingerprint = Set(None);
        legacy.update(db).await.unwrap();
        let source = alert_incidents::create(&org, "P2", groups, "Primary", now_micros(), None)
            .await
            .unwrap();
        enqueue_similarity(&org, &source.id).await;
        let key = HousekeepingKind::Similarity(source.id.clone()).key();
        handle(&claimed_job(&org, key.clone()).await).await.unwrap();
        assert_eq!(
            scheduler::get(&org, MODULE, &key).await.unwrap().status,
            TriggerStatus::Waiting
        );
        assert!(
            incident_links::list_for(db, &org, &source.id)
                .await
                .unwrap()
                .is_empty()
        );

        let backfill_key = HousekeepingKind::FingerprintBackfill(org.clone()).key();
        for status in [TriggerStatus::Waiting, TriggerStatus::Completed] {
            let job = claimed_job(&org, backfill_key.clone()).await;
            handle(&job).await.unwrap();
            assert_eq!(
                scheduler::get(&org, MODULE, &backfill_key)
                    .await
                    .unwrap()
                    .status,
                status
            );
        }
        handle(&claimed_job(&org, key).await).await.unwrap();
        assert_eq!(
            incident_links::list_for(db, &org, &source.id)
                .await
                .unwrap()
                .len(),
            1
        );
    })
    .await;
}

#[tokio::test]
async fn s41_fingerprint_backfill_completion_survives_trigger_purge() {
    use infra::errors::{DbError, Error};

    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, source, _) = pair().await;
        let key = HousekeepingKind::FingerprintBackfill(org.clone()).key();
        let db = get_orm_client_rw().await;
        kv_store::set(&org, FINGERPRINT_BACKFILL_COMPLETED_KEY, b"1")
            .await
            .unwrap();
        assert!(!backfill_completed(db, &org).await.unwrap());
        enqueue_similarity(&org, &source).await;
        handle(&claimed_job(&org, key.clone()).await).await.unwrap();
        assert_eq!(
            scheduler::get(&org, MODULE, &key).await.unwrap().status,
            TriggerStatus::Completed
        );
        assert!(backfill_completed(db, &org).await.unwrap());
        scheduler::delete(&org, MODULE, &key).await.unwrap();

        enqueue_similarity(&org, &source).await;
        assert!(matches!(
            scheduler::get(&org, MODULE, &key).await,
            Err(Error::DbError(DbError::KeyNotExists(_)))
        ));
    })
    .await;
}

async fn claimed_job(org: &str, key: String) -> Trigger {
    scheduler::push(trigger(org, key.clone())).await.unwrap();
    let mut job = scheduler::get(org, MODULE, &key).await.unwrap();
    job.status = TriggerStatus::Processing;
    scheduler::update_trigger(job.clone(), false).await.unwrap();
    job
}

async fn postgres() -> bool {
    if std::env::var("ZO_META_STORE").as_deref() != Ok("postgres") {
        eprintln!("skipped: set ZO_META_STORE=postgres for s41 database tests");
        return false;
    }
    initialize_meta_store().await
}

async fn scheduler_trigger(org: &str, id: &str) -> anyhow::Result<config::meta::triggers::Trigger> {
    Ok(scheduler::get(
        org,
        TriggerModule::IncidentHousekeeping,
        &HousekeepingKind::Similarity(id.to_owned()).key(),
    )
    .await?)
}

async fn fire(org: &str, id: &str, at: i64, security_case: bool) -> String {
    let groups = HashMap::from([
        ("service".to_owned(), "checkout".to_owned()),
        ("env".to_owned(), "prod".to_owned()),
    ]);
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
        security_case,
        historical: false,
        case_activity: None,
        case_entity: None,
        incident_id: None,
        fence: None,
        entity_case: None,
        detection: None,
    };
    let result = incidents::find_or_create_incident(
        org,
        &groups,
        KeyType::AlertId,
        &subject,
        at,
        "alert",
        "checkout",
        None,
        None,
    )
    .await
    .unwrap();
    match result.outcome {
        IncidentCorrelationOutcome::NewIncidentCreated { incident_id, .. } => incident_id,
        other => panic!("expected a new incident, got {other:?}"),
    }
}

async fn pair() -> (String, String, String) {
    let org = config::ider::generate();
    let at = now_micros();
    let groups = json!({"service": "checkout", "env": "prod"});
    let older = create(&org, at - DAY_US, groups.clone()).await;
    let source = create(&org, at, groups).await;
    (org, source.id, older.id)
}

async fn create(org: &str, at: i64, groups: Value) -> Incident {
    alert_incidents::create(org, "P2", groups, "AlertId", at, None)
        .await
        .unwrap()
}

async fn incident(org: &str, id: &str) -> Incident {
    alert_incidents::get_rw(org, id).await.unwrap().unwrap()
}

async fn review(org: &str, id: &str) {
    let mut row = ActiveModel::from(incident(org, id).await);
    row.cause_reviewed_at = Set(Some(now_micros()));
    row.resolution_cause = Set(Some(ResolutionCause::CapacityOrLoad.as_str().to_owned()));
    row.update(get_orm_client_rw().await).await.unwrap();
}

async fn clear_fingerprint(row: &Incident) {
    let mut active = ActiveModel::from(row.clone());
    active.group_fingerprint = Set(None);
    active.update(get_orm_client_rw().await).await.unwrap();
}

fn assert_link(
    links: &[config::meta::alerts::incidents::IncidentLink],
    other: &str,
    kind: LinkKind,
    score: f64,
    reasons: &[&str],
) {
    let link = links
        .iter()
        .find(|link| link.kind == kind && link.related_incident_id == other)
        .unwrap();
    assert!((link.score.unwrap() - score).abs() < 1e-12);
    assert_eq!(link.reasons, reasons);
}
