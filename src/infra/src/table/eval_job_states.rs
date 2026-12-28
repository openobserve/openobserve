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

//! Persistence for `config::meta::eval_job_health`; the decisions live there.

use std::collections::BTreeMap;

use config::meta::eval_job_health::{
    EvalJobHealth, EvalJobLastError, EvalJobSchedulerFacts, EvalJobState, EvalJobStateTransition,
    EvalJobStateUpdate,
};
use sea_orm::{
    ColumnTrait, EntityTrait, QueryFilter, QuerySelect, Set, TransactionTrait,
    sea_query::OnConflict,
};

use super::entity::{eval_job_state_transitions, eval_job_states, organizations};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
    org_lifecycle::OrgLifecycleGuard,
};

/// Stored health for a batch of jobs; never-measured jobs are absent.
pub async fn get_many(job_ids: &[String]) -> Result<Vec<EvalJobState>, errors::Error> {
    let client = get_orm_client_ro().await;
    get_many_with(client, job_ids).await
}

pub async fn get_many_with<C: sea_orm::ConnectionTrait>(
    conn: &C,
    job_ids: &[String],
) -> Result<Vec<EvalJobState>, errors::Error> {
    if job_ids.is_empty() {
        return Ok(vec![]);
    }
    Ok(eval_job_states::Entity::find()
        .filter(eval_job_states::Column::JobId.is_in(job_ids.to_vec()))
        .all(conn)
        .await?
        .into_iter()
        .filter_map(state_from_model)
        .collect())
}

/// Persists each active org's health atomically while serializing against deletion.
pub async fn persist(updates: &[EvalJobStateUpdate]) -> Result<(), errors::Error> {
    if updates.is_empty() {
        return Ok(());
    }
    let mut by_org: BTreeMap<&str, Vec<EvalJobStateUpdate>> = BTreeMap::new();
    for update in updates {
        by_org
            .entry(&update.state.org_id)
            .or_default()
            .push(update.clone());
    }
    let client = get_orm_client_rw().await;
    for (org_id, updates) in by_org {
        persist_active_org_with(client, org_id, &updates).await?;
    }
    Ok(())
}

pub async fn persist_with<C: sea_orm::ConnectionTrait + TransactionTrait>(
    conn: &C,
    updates: &[EvalJobStateUpdate],
) -> Result<(), errors::Error> {
    if updates.is_empty() {
        return Ok(());
    }
    let txn = conn.begin().await?;
    upsert_states(&txn, updates.iter().map(|u| &u.state)).await?;
    insert_transitions(&txn, updates.iter().filter_map(|u| u.transition.as_ref())).await?;
    txn.commit().await?;
    Ok(())
}

pub async fn delete_by_job(job_id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    delete_by_job_with(client, job_id).await
}

pub async fn delete_by_job_with<C: sea_orm::ConnectionTrait + TransactionTrait>(
    conn: &C,
    job_id: &str,
) -> Result<(), errors::Error> {
    let txn = conn.begin().await?;
    eval_job_states::Entity::delete_many()
        .filter(eval_job_states::Column::JobId.eq(job_id))
        .exec(&txn)
        .await?;
    eval_job_state_transitions::Entity::delete_many()
        .filter(eval_job_state_transitions::Column::JobId.eq(job_id))
        .exec(&txn)
        .await?;
    txn.commit().await?;
    Ok(())
}

/// Returns the number of transitions deleted.
pub async fn delete_transitions_before(cutoff: i64) -> Result<u64, errors::Error> {
    let client = get_orm_client_rw().await;
    Ok(eval_job_state_transitions::Entity::delete_many()
        .filter(eval_job_state_transitions::Column::At.lt(cutoff))
        .exec(client)
        .await?
        .rows_affected)
}

async fn persist_active_org_with<C: sea_orm::ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    updates: &[EvalJobStateUpdate],
) -> Result<(), errors::Error> {
    // Deletion takes this lock before changing status, so an admitted write finishes first.
    let guard = OrgLifecycleGuard::acquire(org_id).await?;
    let result = async {
        let status = organizations::Entity::find()
            .select_only()
            .column(organizations::Column::Status)
            .filter(organizations::Column::Identifier.eq(org_id))
            .into_tuple::<String>()
            .one(conn)
            .await?;
        if status.as_deref() == Some("active") {
            persist_with(conn, updates).await?;
        }
        Ok(())
    }
    .await;
    guard.release().await;
    result
}

/// An unknown `health` id reads as never measured rather than failing the list.
fn state_from_model(m: eval_job_states::Model) -> Option<EvalJobState> {
    let last_error = match (m.last_error_kind, m.last_error_at) {
        (Some(kind), Some(at)) => Some(EvalJobLastError {
            kind,
            message: m.last_error_message.unwrap_or_default(),
            at,
        }),
        _ => None,
    };
    Some(EvalJobState {
        job_id: m.job_id,
        org_id: m.org_id,
        health: EvalJobHealth::from_i32(m.health)?,
        since: m.since,
        evaluated_at: m.evaluated_at,
        recent_runs: count_from_db(m.recent_runs),
        recent_errors: count_from_db(m.recent_errors),
        scores_24h: count_from_db(m.scores_24h),
        last_success_at: m.last_success_at,
        last_error,
        scheduler: EvalJobSchedulerFacts {
            cursor_at: m.cursor_at,
            skipped_from: m.skipped_from,
            skipped_to: m.skipped_to,
            scheduler_error: m.scheduler_error,
        },
    })
}

fn count_from_db(value: i64) -> u64 {
    u64::try_from(value).unwrap_or(0)
}

fn count_to_db(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

async fn upsert_states<'a, C: sea_orm::ConnectionTrait>(
    conn: &C,
    states: impl Iterator<Item = &'a EvalJobState>,
) -> Result<(), errors::Error> {
    let models = states.map(|state| eval_job_states::ActiveModel {
        job_id: Set(state.job_id.clone()),
        org_id: Set(state.org_id.clone()),
        health: Set(state.health.to_i32()),
        since: Set(state.since),
        evaluated_at: Set(state.evaluated_at),
        recent_runs: Set(count_to_db(state.recent_runs)),
        recent_errors: Set(count_to_db(state.recent_errors)),
        scores_24h: Set(count_to_db(state.scores_24h)),
        last_success_at: Set(state.last_success_at),
        last_error_kind: Set(state.last_error.as_ref().map(|e| e.kind.clone())),
        last_error_message: Set(state.last_error.as_ref().map(|e| e.message.clone())),
        last_error_at: Set(state.last_error.as_ref().map(|e| e.at)),
        cursor_at: Set(state.scheduler.cursor_at),
        skipped_from: Set(state.scheduler.skipped_from),
        skipped_to: Set(state.scheduler.skipped_to),
        scheduler_error: Set(state.scheduler.scheduler_error.clone()),
    });
    eval_job_states::Entity::insert_many(models)
        .on_conflict(
            OnConflict::column(eval_job_states::Column::JobId)
                .update_columns([
                    eval_job_states::Column::Health,
                    eval_job_states::Column::Since,
                    eval_job_states::Column::EvaluatedAt,
                    eval_job_states::Column::RecentRuns,
                    eval_job_states::Column::RecentErrors,
                    eval_job_states::Column::Scores24h,
                    eval_job_states::Column::LastSuccessAt,
                    eval_job_states::Column::LastErrorKind,
                    eval_job_states::Column::LastErrorMessage,
                    eval_job_states::Column::LastErrorAt,
                    eval_job_states::Column::CursorAt,
                    eval_job_states::Column::SkippedFrom,
                    eval_job_states::Column::SkippedTo,
                    eval_job_states::Column::SchedulerError,
                ])
                .to_owned(),
        )
        .exec(conn)
        .await?;
    Ok(())
}

async fn insert_transitions<'a, C: sea_orm::ConnectionTrait>(
    conn: &C,
    transitions: impl Iterator<Item = &'a EvalJobStateTransition>,
) -> Result<(), errors::Error> {
    let models = transitions
        .map(|t| eval_job_state_transitions::ActiveModel {
            job_id: Set(t.job_id.clone()),
            org_id: Set(t.org_id.clone()),
            from_health: Set(t.from_health.map(EvalJobHealth::to_i32)),
            to_health: Set(t.to_health.to_i32()),
            at: Set(t.at),
            ..Default::default()
        })
        .collect::<Vec<_>>();
    if models.is_empty() {
        return Ok(());
    }
    eval_job_state_transitions::Entity::insert_many(models)
        .exec(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use config::meta::eval_job_health::{EvalJobHealthObservation, apply_health};
    use sea_orm::{EntityTrait, PaginatorTrait};

    use super::*;

    async fn db() -> sea_orm::DatabaseConnection {
        use sea_orm::{ConnectionTrait, Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(eval_job_states::Entity),
            schema.create_table_from_entity(eval_job_state_transitions::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        db
    }

    fn observed(health: EvalJobHealth) -> EvalJobHealthObservation {
        EvalJobHealthObservation {
            health,
            recent_runs: 10,
            recent_errors: 3,
            scores_24h: 40,
            last_success_at: Some(90),
            last_error: Some(EvalJobLastError {
                kind: "provider_auth".to_string(),
                message: "401 Unauthorized".to_string(),
                at: 95,
            }),
            scheduler: EvalJobSchedulerFacts {
                cursor_at: Some(80),
                skipped_from: Some(10),
                skipped_to: Some(20),
                scheduler_error: Some("filter does not compile".to_string()),
            },
        }
    }

    async fn pass(
        db: &sea_orm::DatabaseConnection,
        job_id: &str,
        health: EvalJobHealth,
        at: i64,
    ) -> EvalJobState {
        let prev = get_many_with(db, &[job_id.to_string()])
            .await
            .unwrap()
            .pop();
        let update = apply_health(job_id, "org", prev.as_ref(), observed(health), at);
        persist_with(db, std::slice::from_ref(&update))
            .await
            .unwrap();
        get_many_with(db, &[job_id.to_string()])
            .await
            .unwrap()
            .pop()
            .expect("row written")
    }

    #[tokio::test]
    async fn passes_round_trip_and_log_only_changes() {
        let db = db().await;
        let first = pass(&db, "job-1", EvalJobHealth::Healthy, 100).await;
        let steady = pass(&db, "job-1", EvalJobHealth::Healthy, 200).await;
        let changed = pass(&db, "job-1", EvalJobHealth::WaitingForCredentials, 300).await;

        assert_eq!(first.since, 100);
        assert_eq!(steady.since, 100);
        assert_eq!(steady.evaluated_at, 200);
        assert_eq!(changed.health, EvalJobHealth::WaitingForCredentials);
        assert_eq!(changed.since, 300);
        assert_eq!(
            changed.last_error,
            observed(EvalJobHealth::Healthy).last_error
        );
        assert_eq!(
            changed.scheduler,
            observed(EvalJobHealth::Healthy).scheduler
        );
        assert_eq!(
            eval_job_state_transitions::Entity::find()
                .count(&db)
                .await
                .unwrap(),
            2,
            "a steady pass must not log a transition"
        );
    }

    #[tokio::test]
    async fn cleared_error_is_cleared_on_the_row() {
        let db = db().await;
        pass(&db, "job-1", EvalJobHealth::Degraded, 100).await;
        let update = apply_health(
            "job-1",
            "org",
            None,
            EvalJobHealthObservation::default(),
            200,
        );
        persist_with(&db, std::slice::from_ref(&update))
            .await
            .unwrap();
        let row = get_many_with(&db, &["job-1".to_string()])
            .await
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(row.health, EvalJobHealth::NoRecentRuns);
        assert_eq!(row.last_error, None);
        assert_eq!(row.last_success_at, None);
        assert_eq!(row.scheduler, EvalJobSchedulerFacts::default());
    }

    #[tokio::test]
    async fn unknown_health_reads_as_never_measured() {
        let db = db().await;
        pass(&db, "job-1", EvalJobHealth::Healthy, 100).await;
        eval_job_states::Entity::update_many()
            .col_expr(
                eval_job_states::Column::Health,
                sea_orm::sea_query::Expr::value(99),
            )
            .exec(&db)
            .await
            .unwrap();
        assert!(
            get_many_with(&db, &["job-1".to_string()])
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn one_batch_updates_existing_rows_and_inserts_new_ones() {
        let db = db().await;
        let healthy = pass(&db, "job-1", EvalJobHealth::Healthy, 100).await;
        let updates = [
            apply_health(
                "job-1",
                "org",
                Some(&healthy),
                observed(EvalJobHealth::Healthy),
                200,
            ),
            apply_health("job-2", "org", None, observed(EvalJobHealth::Degraded), 200),
        ];
        persist_with(&db, &updates).await.unwrap();

        let ids = ["job-1".to_string(), "job-2".to_string()];
        let mut rows = get_many_with(&db, &ids).await.unwrap();
        rows.sort_by(|a, b| a.job_id.cmp(&b.job_id));
        assert_eq!(
            rows.iter()
                .map(|r| (r.job_id.as_str(), r.health, r.since, r.evaluated_at))
                .collect::<Vec<_>>(),
            [
                ("job-1", EvalJobHealth::Healthy, 100, 200),
                ("job-2", EvalJobHealth::Degraded, 200, 200),
            ]
        );
        assert_eq!(
            eval_job_state_transitions::Entity::find()
                .count(&db)
                .await
                .unwrap(),
            2,
            "job-1's first measurement and job-2's; the steady job-1 pass logs none"
        );
    }

    #[tokio::test]
    async fn late_updates_skip_inactive_and_missing_orgs() {
        use sea_orm::ConnectionTrait;

        let db = db().await;
        db.execute_unprepared(
            "CREATE TABLE organizations (identifier TEXT PRIMARY KEY, status TEXT NOT NULL)",
        )
        .await
        .unwrap();
        db.execute_unprepared("INSERT INTO organizations VALUES ('org', 'active')")
            .await
            .unwrap();
        let update = apply_health("job-1", "org", None, observed(EvalJobHealth::Healthy), 100);
        persist_active_org_with(&db, "org", std::slice::from_ref(&update))
            .await
            .unwrap();
        assert_eq!(eval_job_states::Entity::find().count(&db).await.unwrap(), 1);
        for status in ["pending_deletion", "deleting", "deleted"] {
            db.execute_unprepared(&format!("UPDATE organizations SET status = '{status}'"))
                .await
                .unwrap();
            delete_by_job_with(&db, "job-1").await.unwrap();
            persist_active_org_with(&db, "org", std::slice::from_ref(&update))
                .await
                .unwrap();
            assert_eq!(eval_job_states::Entity::find().count(&db).await.unwrap(), 0);
            assert_eq!(
                eval_job_state_transitions::Entity::find()
                    .count(&db)
                    .await
                    .unwrap(),
                0
            );
        }
        db.execute_unprepared("DELETE FROM organizations")
            .await
            .unwrap();
        persist_active_org_with(&db, "org", &[update])
            .await
            .unwrap();
        assert_eq!(eval_job_states::Entity::find().count(&db).await.unwrap(), 0);
        assert_eq!(
            eval_job_state_transitions::Entity::find()
                .count(&db)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn delete_by_job_removes_only_that_job() {
        let db = db().await;
        pass(&db, "job-1", EvalJobHealth::Healthy, 100).await;
        pass(&db, "job-2", EvalJobHealth::Healthy, 100).await;
        delete_by_job_with(&db, "job-1").await.unwrap();

        let ids = ["job-1".to_string(), "job-2".to_string()];
        let left = get_many_with(&db, &ids).await.unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].job_id, "job-2");
        assert_eq!(
            eval_job_state_transitions::Entity::find()
                .count(&db)
                .await
                .unwrap(),
            1
        );
    }
}
