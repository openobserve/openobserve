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

use config::meta::alerts::{
    incidents::{IncidentEventType, KeyType},
    rca_runs::RunTrigger,
};
use infra::{
    race::Barriers,
    table::{alert_incidents, entity::rca_runs, incident_events},
};
use o2_enterprise::enterprise::common::config::with_incidents_v2;
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseBackend, EntityTrait, PaginatorTrait, QueryFilter,
};

use super::*;
use crate::alerts::{
    incidents::{
        declare::tests::initialize_meta_store, rca_turn_failure, recovery::tests::produce_repage,
    },
    rca_runs::{
        StartOutcome, fail_run_with_error, start_run,
        tests::{incident_start, start},
    },
    rca_turn::RcaTurnError,
};

async fn pg_ready() -> bool {
    initialize_meta_store().await
        && get_orm_client_rw().await.get_database_backend() == DatabaseBackend::Postgres
}

async fn open(org: &str) -> infra::table::entity::alert_incidents::Model {
    let row = alert_incidents::create(
        org,
        "P2",
        serde_json::json!({}),
        &KeyType::AlertId.to_string(),
        now_micros(),
        Some("Availability dropped".to_owned()),
    )
    .await
    .unwrap();
    incident_events::init(org, &row.id).await.unwrap();
    row
}

async fn refuse(org: &str, run: &str, trigger: RunTrigger) {
    let error = rca_turn_failure(&RcaTurnError::TurnLimit {
        scope: "org",
        limit: 1,
        active: 1,
    });
    assert!(
        fail_run_with_error(org, run, trigger, error, Default::default())
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn s38_resync_notify_once() {
    if !pg_ready().await {
        return;
    }
    with_enabled(async {
        let org = config::ider::generate();
        let row = open(&org).await;
        let db = get_orm_client_rw().await;
        let repage = produce_repage(db, &row, false).await;
        let key = HousekeepingKind::Notify(row.id.clone(), repage.transition_id).key();
        scheduler::get(&org, MODULE, &key).await.unwrap();
        scheduler::delete(&org, MODULE, &key).await.unwrap();

        let now = now_micros();
        let race = Barriers::new();
        race.arm("s38.resync_before_notify", 2);
        let (a, b) = race
            .run(async {
                tokio::join!(
                    recovery_resync::run(&org, now),
                    recovery_resync::run(&org, now)
                )
            })
            .await;
        a.unwrap();
        b.unwrap();
        race.assert_all_met();
        let mut trigger = scheduler::get(&org, MODULE, &key).await.unwrap();
        assert_eq!(trigger.status, TriggerStatus::Waiting);
        trigger.status = TriggerStatus::Processing;
        scheduler::update_trigger(trigger.clone(), false)
            .await
            .unwrap();
        handle(&trigger).await.unwrap();
        let completed = scheduler::get(&org, MODULE, &key).await.unwrap();
        assert_eq!(completed.status, TriggerStatus::Completed);
        recovery_resync::run(&org, now_micros()).await.unwrap();
        let still_completed = scheduler::get(&org, MODULE, &key).await.unwrap();
        assert_eq!(still_completed.status, TriggerStatus::Completed);
        assert_eq!(still_completed.claim_epoch, completed.claim_epoch);
        assert_eq!(still_completed.data, completed.data);
        let events = incident_events::get_rw(&org, &row.id).await.unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|event| {
                    matches!(event.event_type, IncidentEventType::RecoveryRelapsed { .. })
                })
                .count(),
            1
        );
    })
    .await;
}

#[tokio::test]
async fn s38_ai_retry_once() {
    if !pg_ready().await {
        return;
    }
    with_enabled(async {
        let org = config::ider::generate();
        let row = open(&org).await;
        let reason = RunTrigger::AutoNewIncident;
        let first = start(&org, &row.id, reason).await;
        refuse(&org, &first, reason).await;
        let key = HousekeepingKind::AiRetry(row.id.clone()).key();
        let trigger = scheduler::get(&org, MODULE, &key).await.unwrap();
        let later = trigger.next_run_at;
        let before = ai_retry::run_if_due(&org, &row.id, later - 1, async {
            panic!("retry started early");
        })
        .await
        .unwrap();
        assert_eq!(before, Some(later));

        let race = Barriers::new();
        race.arm("s38.ai_retry_due", 2);
        let attempt = || async {
            let trigger = RunTrigger::AutoRetryBusy;
            if let StartOutcome::Started { run_id } =
                start_run(incident_start(&org, &row.id, trigger))
                    .await
                    .unwrap()
            {
                refuse(&org, &run_id, trigger).await;
            }
            None
        };
        let (a, b) = race
            .run(async {
                tokio::join!(
                    ai_retry::run_if_due(&org, &row.id, later, attempt()),
                    ai_retry::run_if_due(&org, &row.id, later, attempt()),
                )
            })
            .await;
        assert_eq!(a.unwrap(), None);
        assert_eq!(b.unwrap(), None);
        race.assert_all_met();
        let count = rca_runs::Entity::find()
            .filter(rca_runs::Column::OrgId.eq(&org))
            .filter(rca_runs::Column::Trigger.eq(RunTrigger::AutoRetryBusy.as_str()))
            .count(get_orm_client_rw().await)
            .await
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            scheduler::get(&org, MODULE, &key)
                .await
                .unwrap()
                .next_run_at,
            later
        );
        assert_eq!(
            ai_retry::run_if_due(&org, &row.id, later + 10 * MINUTE, async {
                panic!("retry refusal must not start another run");
            })
            .await
            .unwrap(),
            None
        );
        let pruned = rca_runs::Entity::delete_many()
            .filter(rca_runs::Column::OrgId.eq(&org))
            .filter(rca_runs::Column::Trigger.eq(RunTrigger::AutoRetryBusy.as_str()))
            .exec(get_orm_client_rw().await)
            .await
            .unwrap();
        assert_eq!(pruned.rows_affected, 1);
        let result = start_run(incident_start(&org, &row.id, RunTrigger::AutoRetryBusy))
            .await
            .unwrap();
        assert!(matches!(result, StartOutcome::InFlight));
    })
    .await;
}

#[tokio::test]
async fn s38_housekeeping_kinds_are_off_without_v2() {
    if !pg_ready().await {
        return;
    }
    with_incidents_v2(false, async {
        assert!(!incidents_v2_enabled());
        let org = config::ider::generate();
        let row = open(&org).await;
        let reason = RunTrigger::AutoNewIncident;
        let first = start(&org, &row.id, reason).await;
        refuse(&org, &first, reason).await;
        seed_org(&org).await.unwrap();
        for kind in [
            HousekeepingKind::Delivery("review".to_owned(), 1),
            HousekeepingKind::Notify(row.id.clone(), REMIND.to_owned()),
            HousekeepingKind::AiRetry(row.id.clone()),
            HousekeepingKind::BriefSnapshot(row.id.clone()),
            HousekeepingKind::TombstonePurge(org.clone()),
            HousekeepingKind::RecoveryResync(org.clone()),
            HousekeepingKind::Fanout(org.clone()),
            HousekeepingKind::GradeReconcile(org.clone()),
            HousekeepingKind::ChatArchive(org.clone()),
        ] {
            let key = kind.key();
            assert!(scheduler::get(&org, MODULE, &key).await.is_err());
            let trigger = Trigger {
                org: org.clone(),
                module: MODULE,
                module_key: key.clone(),
                ..Default::default()
            };
            scheduler::push(trigger.clone()).await.unwrap();
            handle(&trigger).await.unwrap();
            assert!(scheduler::get(&org, MODULE, &key).await.is_err());
        }
    })
    .await;
}
