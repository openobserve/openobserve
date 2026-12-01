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

#[path = "rca_run_grades/aggregate.rs"]
mod aggregate;

pub use aggregate::aggregate;
use config::meta::oncall::rca_run::accuracy::{Grade, GradeSource, RunGrade};
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseBackend, DatabaseTransaction, DbErr, EntityTrait,
    FromQueryResult, QueryFilter, Statement, TransactionTrait,
    sea_query::{Expr, OnConflict},
};

use super::{
    alert_incidents,
    entity::rca_run_grades::{ActiveModel, Column, Entity, Model},
};

pub const MAX_JUDGE_ATTEMPTS: i16 = 3;

const FENCED_WRITE: &str = "
    INSERT INTO rca_run_grades (
        org_id, incident_id, run_id, legacy_run, cause_rev, verdict_rev, grade, score,
        source, band, coverage_complete, blind_spots, cause_class, judge_reason,
        judge_model, attempts, graded_at, updated_at
    )
    SELECT $1, $2, $3, false, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17
    FROM alert_incidents i
    WHERE i.org_id = $1 AND i.id = $2 AND i.cause_reviewed_at = $4 AND NOT i.security_case
    AND NOT EXISTS (
        SELECT 1 FROM rca_feedback f
        WHERE f.org_id = $1 AND f.incident_id = $2 AND f.run_id = $3
        AND f.target_kind = 'run' AND f.deleted_at IS NULL
        AND ($5::bigint IS NULL OR f.updated_at > $5)
    )
    ON CONFLICT (org_id, incident_id, run_id) DO UPDATE SET
        cause_rev = EXCLUDED.cause_rev, verdict_rev = EXCLUDED.verdict_rev,
        grade = EXCLUDED.grade, score = EXCLUDED.score, source = EXCLUDED.source,
        band = EXCLUDED.band, coverage_complete = EXCLUDED.coverage_complete,
        blind_spots = EXCLUDED.blind_spots, cause_class = EXCLUDED.cause_class,
        judge_reason = EXCLUDED.judge_reason, judge_model = EXCLUDED.judge_model,
        attempts = EXCLUDED.attempts, graded_at = EXCLUDED.graded_at, updated_at = EXCLUDED.updated_at
    WHERE rca_run_grades.source <> 'person' AND (
        rca_run_grades.cause_rev IS DISTINCT FROM EXCLUDED.cause_rev
        OR (rca_run_grades.graded_at = 0 AND rca_run_grades.attempts <= EXCLUDED.attempts)
    )";

#[derive(FromQueryResult)]
pub struct UngradedRun {
    pub incident_id: String,
    pub run_id: String,
}

pub async fn get(
    db: &impl ConnectionTrait,
    org: &str,
    incident: &str,
    run: &str,
) -> Result<Option<RunGrade>, DbErr> {
    let row = Model::find_by_statement(Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "SELECT g.* FROM rca_run_grades g JOIN alert_incidents i
           ON i.org_id = g.org_id AND i.id = g.incident_id
         WHERE g.org_id = $1 AND g.incident_id = $2 AND g.run_id = $3
           AND (g.source = 'none' OR (i.cause_reviewed_at IS NOT NULL AND (
               g.source = 'person' OR (g.cause_rev = i.cause_reviewed_at AND NOT i.security_case))))",
        [org.into(), incident.into(), run.into()],
    ))
    .one(db)
    .await?;
    row.map(to_run_grade).transpose()
}

pub async fn list_for_incident(
    db: &impl ConnectionTrait,
    org: &str,
    incident: &str,
) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
        .all(db)
        .await
}

pub async fn upsert_person_in(txn: &DatabaseTransaction, row: Model) -> Result<(), DbErr> {
    upsert_in(txn, row).await
}

pub async fn upsert_ungraded_in(txn: &DatabaseTransaction, row: Model) -> Result<(), DbErr> {
    upsert_in(txn, row).await
}

pub async fn write_judge_fenced(db: &impl TransactionTrait, row: &Model) -> Result<bool, DbErr> {
    let txn = db.begin().await?;
    // Feedback and confirmation take the same lock before changing either revision.
    let written = if alert_incidents::get_locked(&txn, &row.org_id, &row.incident_id)
        .await?
        .is_some()
    {
        txn.execute(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            FENCED_WRITE,
            [
                row.org_id.as_str().into(),
                row.incident_id.as_str().into(),
                row.run_id.as_str().into(),
                row.cause_rev.into(),
                row.verdict_rev.into(),
                row.grade.as_str().into(),
                row.score.into(),
                row.source.as_str().into(),
                row.band.clone().into(),
                row.coverage_complete.into(),
                row.blind_spots.into(),
                row.cause_class.clone().into(),
                row.judge_reason.clone().into(),
                row.judge_model.clone().into(),
                row.attempts.into(),
                row.graded_at.into(),
                row.updated_at.into(),
            ],
        ))
        .await?
        .rows_affected()
            == 1
    } else {
        false
    };
    txn.commit().await?;
    Ok(written)
}

pub async fn reset_to_ungraded(
    txn: &DatabaseTransaction,
    org: &str,
    incident: &str,
    now: i64,
) -> Result<(), DbErr> {
    txn.execute(Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "UPDATE rca_run_grades SET cause_rev = NULL, verdict_rev = NULL, grade = 'ungraded',
           score = NULL, source = 'none', cause_class = NULL, judge_reason = NULL,
           judge_model = NULL, attempts = 0, graded_at = $3, updated_at = $3
         WHERE org_id = $1 AND incident_id = $2 AND cause_rev IS NOT NULL",
        [org.into(), incident.into(), now.into()],
    ))
    .await?;
    Ok(())
}

pub async fn ungraded_confirmed(
    db: &impl ConnectionTrait,
    org: &str,
    limit: i64,
) -> Result<Vec<UngradedRun>, DbErr> {
    UngradedRun::find_by_statement(Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "SELECT incident_id, run_id FROM (
           SELECT r.incident_id, r.run_id, COALESCE(g.updated_at, r.started_at) AS due_at
           FROM rca_runs r
           JOIN alert_incidents i ON i.id = r.incident_id AND i.org_id = r.org_id
           LEFT JOIN rca_run_grades g
             ON g.org_id = r.org_id AND g.incident_id = r.incident_id AND g.run_id = r.run_id
           WHERE r.org_id = $1 AND i.cause_reviewed_at IS NOT NULL
             AND r.state NOT IN ('running', 'waiting_input')
             AND (g.run_id IS NULL OR (g.source = 'none' AND g.graded_at = 0))
           UNION ALL
           SELECT f.incident_id, f.run_id, MIN(f.updated_at) AS due_at
           FROM rca_feedback f
           JOIN alert_incidents i ON i.id = f.incident_id AND i.org_id = f.org_id
           LEFT JOIN rca_run_grades g
             ON g.org_id = f.org_id AND g.incident_id = f.incident_id AND g.run_id = f.run_id
           WHERE f.org_id = $1 AND i.cause_reviewed_at IS NOT NULL
             AND f.run_id LIKE 'v1-%' AND f.target_kind = 'run' AND f.deleted_at IS NULL
             AND g.run_id IS NULL
           GROUP BY f.incident_id, f.run_id
         ) candidates ORDER BY due_at, run_id, incident_id LIMIT $2",
        [org.into(), limit.into()],
    ))
    .all(db)
    .await
}

pub async fn delete_by_org(db: &impl ConnectionTrait, org: &str) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org))
        .exec(db)
        .await?;
    Ok(())
}

fn to_run_grade(row: Model) -> Result<RunGrade, DbErr> {
    fn enum_from_str<T: serde::de::DeserializeOwned>(value: &str) -> Result<T, DbErr> {
        T::deserialize(serde::de::value::StrDeserializer::<serde::de::value::Error>::new(value))
            .map_err(|error| DbErr::Custom(error.to_string()))
    }
    Ok(RunGrade {
        grade: enum_from_str::<Grade>(&row.grade)?,
        score: row.score,
        source: enum_from_str::<GradeSource>(&row.source)?,
        judge_reason: row.judge_reason,
        coverage_complete: row.coverage_complete,
        blind_spots: row.blind_spots,
    })
}

async fn upsert_in(txn: &DatabaseTransaction, row: Model) -> Result<(), DbErr> {
    Entity::insert(ActiveModel::from(row))
        .on_conflict(
            OnConflict::columns([Column::OrgId, Column::IncidentId, Column::RunId])
                .update_columns([
                    Column::LegacyRun,
                    Column::CauseRev,
                    Column::VerdictRev,
                    Column::Grade,
                    Column::Score,
                    Column::Source,
                    Column::Band,
                    Column::CoverageComplete,
                    Column::BlindSpots,
                    Column::CauseClass,
                    Column::JudgeReason,
                    Column::JudgeModel,
                    Column::Attempts,
                    Column::GradedAt,
                    Column::UpdatedAt,
                ])
                .to_owned(),
        )
        .exec_without_returning(txn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use sea_orm::{DatabaseConnection, Schema};

    use super::*;
    use crate::table::{
        entity::alert_incidents as incidents,
        migration::{
            create_rca_feedback_for_test, create_rca_run_grades_for_test,
            sqlite_and_postgres_for_test,
        },
    };

    async fn db(label: &str) -> Option<DatabaseConnection> {
        let db = sqlite_and_postgres_for_test(label)
            .await
            .into_iter()
            .find(|db| db.get_database_backend() == DatabaseBackend::Postgres)?;
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(incidents::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        create_rca_feedback_for_test(&db).await.unwrap();
        create_rca_run_grades_for_test(&db).await.unwrap();
        db.execute_unprepared(
            "INSERT INTO alert_incidents (
                id, org_id, status, severity, group_values, key_type, first_alert_at,
                last_alert_at, alert_count, created_at, updated_at, security_case,
                historical, reopen_count, activity_n, cause_reviewed_at
             ) VALUES ('incident', 'org', 'resolved', 'P1', '{}', 'manual', 1,
                       1, 0, 1, 1, false, false, 0, 0, 10)",
        )
        .await
        .unwrap();
        Some(db)
    }

    fn judge(revision: i64) -> Model {
        Model {
            org_id: "org".into(),
            incident_id: "incident".into(),
            run_id: "run".into(),
            legacy_run: false,
            cause_rev: Some(revision),
            verdict_rev: None,
            grade: "far".into(),
            score: Some(0),
            source: "judge".into(),
            band: Some("high".into()),
            coverage_complete: true,
            blind_spots: 0,
            cause_class: None,
            judge_reason: Some("Different cause".into()),
            judge_model: Some("model".into()),
            attempts: 1,
            graded_at: revision,
            updated_at: revision,
        }
    }

    #[tokio::test]
    async fn re_confirmation_fences_the_previous_judge_and_preserves_a_person_grade() {
        let Some(db) = db("grade_cause_fence").await else {
            return;
        };
        assert!(write_judge_fenced(&db, &judge(10)).await.unwrap());
        db.execute_unprepared("UPDATE alert_incidents SET cause_reviewed_at = 20")
            .await
            .unwrap();
        assert!(!write_judge_fenced(&db, &judge(10)).await.unwrap());
        assert!(get(&db, "org", "incident", "run").await.unwrap().is_none());
        assert!(write_judge_fenced(&db, &judge(20)).await.unwrap());

        let mut person = judge(20);
        person.grade = "bullseye".into();
        person.score = Some(100);
        person.source = "person".into();
        person.judge_reason = None;
        person.judge_model = None;
        let txn = db.begin().await.unwrap();
        upsert_person_in(&txn, person).await.unwrap();
        txn.commit().await.unwrap();
        db.execute_unprepared("UPDATE alert_incidents SET cause_reviewed_at = 30")
            .await
            .unwrap();
        assert!(!write_judge_fenced(&db, &judge(30)).await.unwrap());
        let grade = get(&db, "org", "incident", "run").await.unwrap().unwrap();
        assert_eq!(grade.grade, Grade::Bullseye);
        assert_eq!(grade.source, GradeSource::Person);
    }

    #[tokio::test]
    async fn newer_feedback_blocks_a_late_judge_on_the_insert_path() {
        let Some(db) = db("grade_verdict_fence").await else {
            return;
        };
        db.execute_unprepared(
            "INSERT INTO rca_feedback (id, org_id, incident_id, run_id, target_kind,
                 target_id, verdict, author_email, created_at, updated_at)
             VALUES ('feedback', 'org', 'incident', 'run', 'run', '',
                     'correct', 'author@example.com', 30, 30)",
        )
        .await
        .unwrap();
        let mut attempted = judge(10);
        for revision in [None, Some(29)] {
            attempted.verdict_rev = revision;
            assert!(!write_judge_fenced(&db, &attempted).await.unwrap());
        }
        assert!(
            list_for_incident(&db, "org", "incident")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn clearing_confirmation_returns_the_grade_to_ungraded() {
        let Some(db) = db("grade_clear").await else {
            return;
        };
        assert!(write_judge_fenced(&db, &judge(10)).await.unwrap());
        let txn = db.begin().await.unwrap();
        txn.execute_unprepared("UPDATE alert_incidents SET cause_reviewed_at = NULL")
            .await
            .unwrap();
        reset_to_ungraded(&txn, "org", "incident", 50)
            .await
            .unwrap();
        txn.commit().await.unwrap();
        let grade = get(&db, "org", "incident", "run").await.unwrap().unwrap();
        assert_eq!(grade.grade, Grade::Ungraded);
        assert_eq!(grade.source, GradeSource::None);
        assert_eq!(grade.score, None);
        assert_eq!(grade.judge_reason, None);
    }

    #[tokio::test]
    async fn case_reclassified_after_submission_drops_the_result() {
        let Some(db) = db("grade_case_fence").await else {
            return;
        };
        let attempted = judge(10);
        assert!(
            !alert_incidents::get_with(&db, "org", "incident")
                .await
                .unwrap()
                .unwrap()
                .security_case
        );
        db.execute_unprepared("UPDATE alert_incidents SET security_case = true")
            .await
            .unwrap();
        assert!(!write_judge_fenced(&db, &attempted).await.unwrap());
        assert!(get(&db, "org", "incident", "run").await.unwrap().is_none());
    }
}
