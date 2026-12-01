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

#[cfg(feature = "enterprise")]
use config::meta::{
    alerts::incidents::{IncidentEvent, IncidentEventType},
    oncall::rca_run::{
        accuracy::{RcaJudgeInput, RcaJudgeOutput},
        leading,
    },
};
use config::{
    meta::{
        alerts::{
            incidents::ActivityKind,
            rca_runs::{RunState, is_v1_run_id},
        },
        oncall::rca_run::{
            RcaRunRecord,
            accuracy::{Grade, GradeSource, coverage_complete, person_verdict},
        },
    },
    utils::time::now_micros,
};
use infra::table::{
    alert_incidents,
    entity::{
        alert_incidents::Model as Incident, incident_activity, rca_run_grades::Model, rca_runs,
    },
    rca_feedback, rca_run_grades,
};
#[cfg(feature = "enterprise")]
use infra::table::{entity::incident_recovery_checks as checks, incident_events};
#[cfg(feature = "enterprise")]
use sea_orm::QueryOrder;
use sea_orm::{
    ColumnTrait, DatabaseConnection, DatabaseTransaction, EntityTrait, FromQueryResult,
    QueryFilter, QuerySelect, TransactionTrait,
};

use super::super::feedback::publish_grade_score;
#[cfg(feature = "enterprise")]
use super::super::mitigations;

#[derive(FromQueryResult)]
struct Run {
    run_id: String,
    started_at: i64,
    session_id: Option<String>,
    confidence: Option<String>,
    result: Option<String>,
    state: String,
    fenced: bool,
}

struct GradeWork {
    row: Model,
    started_at: i64,
    session_id: Option<String>,
}

impl GradeWork {
    fn new(
        incident: &Incident,
        run: Run,
        record: Option<&RcaRunRecord>,
        verdict_rev: Option<i64>,
    ) -> Self {
        let blind_spots = record.map_or(0, |record| record.blind_spots.len());
        let confidence = record.and_then(|record| record.grade.as_ref());
        let now = now_micros();
        Self {
            row: Model {
                org_id: incident.org_id.clone(),
                incident_id: incident.id.clone(),
                legacy_run: is_v1_run_id(&run.run_id),
                run_id: run.run_id,
                cause_rev: incident.cause_reviewed_at,
                verdict_rev,
                grade: Grade::Ungraded.as_str().to_owned(),
                score: None,
                source: GradeSource::None.as_str().to_owned(),
                band: run.confidence,
                coverage_complete: confidence
                    .is_some_and(|grade| coverage_complete(grade, blind_spots)),
                blind_spots: i32::try_from(blind_spots).unwrap_or(i32::MAX),
                cause_class: incident.resolution_cause.clone(),
                judge_reason: None,
                judge_model: None,
                attempts: 0,
                graded_at: now,
                updated_at: now,
            },
            started_at: run.started_at,
            session_id: run.session_id,
        }
    }

    fn grade(&mut self, grade: Grade, source: GradeSource) {
        self.row.grade = grade.as_str().to_owned();
        self.row.score = grade.score();
        self.row.source = source.as_str().to_owned();
    }

    async fn publish(&self, source: GradeSource, author: &str) {
        publish_grade_score(
            &self.row,
            source,
            author,
            self.started_at,
            self.session_id.clone(),
        )
        .await;
    }
}

#[derive(Default)]
struct Batch {
    people: Vec<(GradeWork, String)>,
    #[cfg(feature = "enterprise")]
    judges: Vec<(GradeWork, RcaRunRecord)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NextGrade {
    Keep,
    Person,
    Ungraded,
    Judge,
}

pub(super) async fn deliver(
    db: &DatabaseConnection,
    org: &str,
    incident: &str,
    rows: &[incident_activity::Model],
) -> anyhow::Result<()> {
    if rows.iter().any(|row| {
        row.kind == ActivityKind::CauseReviewed.as_str()
            || row.kind == ActivityKind::Resolved.as_str()
            || (row.kind == ActivityKind::FeedbackGiven.as_str()
                && row.detail.as_deref() == Some("run"))
    }) {
        grade_runs(db, org, incident, None).await?;
    }
    Ok(())
}

pub(super) async fn grade_runs(
    db: &DatabaseConnection,
    org: &str,
    incident: &str,
    only: Option<&[String]>,
) -> anyhow::Result<()> {
    let txn = db.begin().await?;
    let batch = prepare(&txn, org, incident, only).await?;
    txn.commit().await?;
    for (work, author) in batch.people {
        work.publish(GradeSource::Person, &author).await;
    }
    #[cfg(feature = "enterprise")]
    deliver_judges(db, batch.judges).await?;
    Ok(())
}

async fn prepare(
    txn: &DatabaseTransaction,
    org: &str,
    id: &str,
    only: Option<&[String]>,
) -> anyhow::Result<Batch> {
    let Some(incident) = alert_incidents::get_locked(txn, org, id).await? else {
        return Ok(Batch::default());
    };
    if incident.cause_reviewed_at.is_none() {
        rca_run_grades::reset_to_ungraded(txn, org, id, now_micros()).await?;
        return Ok(Batch::default());
    }
    let runs = runs_for_grading(txn, &incident, only).await?;
    let existing: HashMap<_, _> = rca_run_grades::list_for_incident(txn, org, id)
        .await?
        .into_iter()
        .map(|row| (row.run_id.clone(), row))
        .collect();
    let feedback = rca_feedback::run_verdicts(txn, org, &[id]).await?;
    let mut votes = HashMap::<_, Vec<_>>::new();
    for row in &feedback {
        votes.entry(row.run_id.as_str()).or_default().push((
            row.author_email.as_str(),
            row.verdict.as_str(),
            row.updated_at,
        ));
    }
    let mut batch = Batch::default();
    for run in runs {
        let votes = votes
            .get(run.run_id.as_str())
            .map_or(&[][..], Vec::as_slice);
        let person = person_verdict(
            votes,
            incident.assigned_to.as_deref(),
            incident.cause_reviewed_by.as_deref(),
        );
        let verdict_rev = votes.iter().map(|(_, _, rev)| *rev).max();
        let previous = existing.get(&run.run_id);
        let record = run_record(&run);
        let fenced = run.fenced;
        let live = run
            .state
            .parse::<RunState>()
            .is_ok_and(|state| state.is_live());
        let mut work = GradeWork::new(&incident, run, record.as_ref(), verdict_rev);
        let can_judge = judge_enabled()
            && judge_allowed(&work.row, incident.security_case)
            && !fenced
            && record
                .as_ref()
                .is_some_and(|record| record.verdict.is_some());
        match next_grade(
            &work.row,
            previous,
            person.map(|verdict| verdict.grade),
            live,
            can_judge,
        ) {
            NextGrade::Keep => {}
            NextGrade::Person => {
                if let Some(person) = person {
                    work.grade(person.grade, GradeSource::Person);
                    rca_run_grades::upsert_person_in(txn, work.row.clone()).await?;
                    batch.people.push((work, person.author.to_owned()));
                }
            }
            NextGrade::Ungraded => rca_run_grades::upsert_ungraded_in(txn, work.row).await?,
            NextGrade::Judge =>
            {
                #[cfg(feature = "enterprise")]
                if let Some(record) = record {
                    work.row.attempts = previous
                        .filter(|row| row.cause_rev == work.row.cause_rev)
                        .map_or(0, |row| row.attempts);
                    batch.judges.push((work, record));
                }
            }
        }
    }
    Ok(batch)
}

async fn runs_for_grading(
    db: &DatabaseTransaction,
    incident: &Incident,
    only: Option<&[String]>,
) -> Result<Vec<Run>, sea_orm::DbErr> {
    use rca_runs::{Column as C, Entity};

    let mut query = Entity::find()
        .select_only()
        .columns([
            C::RunId,
            C::StartedAt,
            C::SessionId,
            C::Confidence,
            C::Result,
            C::State,
            C::Fenced,
        ])
        .filter(C::OrgId.eq(&incident.org_id))
        .filter(C::IncidentId.eq(&incident.id));
    if let Some(ids) = only {
        query = query.filter(C::RunId.is_in(ids.iter().map(String::as_str)));
    }
    let mut runs = query.into_model::<Run>().all(db).await?;
    if only.is_none_or(|ids| ids.iter().any(|id| is_v1_run_id(id))) {
        runs.extend(
            infra::table::rca_runs::v1_reports_for_incident(db, incident)
                .await?
                .into_iter()
                .filter(|report| only.is_none_or(|ids| ids.contains(&report.run_id)))
                .map(|report| Run {
                    run_id: report.run_id,
                    started_at: report.at,
                    session_id: None,
                    confidence: None,
                    result: None,
                    state: RunState::Completed.as_str().to_owned(),
                    fenced: false,
                }),
        );
    }
    Ok(runs)
}

fn run_record(run: &Run) -> Option<RcaRunRecord> {
    match serde_json::from_str(run.result.as_deref()?) {
        Ok(record) => Some(record),
        Err(error) => {
            log::warn!(
                "[incidents] Invalid grade input for RCA run {}: {error}",
                run.run_id
            );
            None
        }
    }
}

fn judge_allowed(row: &Model, security_case: bool) -> bool {
    !row.legacy_run && !security_case
}

fn next_grade(
    row: &Model,
    previous: Option<&Model>,
    person: Option<Grade>,
    live: bool,
    can_judge: bool,
) -> NextGrade {
    if let Some(grade) = person {
        let already_written = previous.is_some_and(|old| {
            old.source == GradeSource::Person.as_str()
                && old.verdict_rev == row.verdict_rev
                && (old.cause_rev != row.cause_rev
                    || (old.grade == grade.as_str()
                        && old.coverage_complete == row.coverage_complete
                        && old.blind_spots == row.blind_spots))
        });
        return if already_written {
            NextGrade::Keep
        } else {
            NextGrade::Person
        };
    }
    if live || previous.is_some_and(|old| old.source == GradeSource::Person.as_str()) {
        return NextGrade::Keep;
    }
    let current = previous.filter(|old| old.cause_rev == row.cause_rev);
    if !can_judge {
        return if current
            .is_some_and(|old| old.source == GradeSource::None.as_str() && old.graded_at != 0)
        {
            NextGrade::Keep
        } else {
            NextGrade::Ungraded
        };
    }
    if current.is_some_and(|old| old.graded_at != 0) {
        NextGrade::Keep
    } else {
        NextGrade::Judge
    }
}

#[cfg(feature = "enterprise")]
fn judge_enabled() -> bool {
    o2_enterprise::enterprise::common::config::get_config()
        .ai
        .enabled
}

#[cfg(not(feature = "enterprise"))]
fn judge_enabled() -> bool {
    false
}

#[cfg(feature = "enterprise")]
async fn deliver_judges(
    db: &DatabaseConnection,
    judges: Vec<(GradeWork, RcaRunRecord)>,
) -> anyhow::Result<()> {
    let mut result = Ok(());
    for (work, record) in judges {
        if let Err(error) = judge_run(db, work, record).await {
            result = Err(error);
        }
    }
    result
}

#[cfg(feature = "enterprise")]
async fn judge_run(
    db: &DatabaseConnection,
    mut work: GradeWork,
    record: RcaRunRecord,
) -> anyhow::Result<()> {
    let row = &work.row;
    let Some(incident) = alert_incidents::get_with(db, &row.org_id, &row.incident_id).await? else {
        return Ok(());
    };
    if incident.security_case {
        return Ok(());
    }
    anyhow::ensure!(
        incident.cause_reviewed_at == row.cause_rev,
        "RCA grade cause changed"
    );
    let input = judge_input(db, &incident, record).await?;
    let result = match input {
        Some(input) => {
            let row = &work.row;
            let Some(current) =
                alert_incidents::get_with(db, &row.org_id, &row.incident_id).await?
            else {
                return Ok(());
            };
            if current.security_case {
                return Ok(());
            }
            anyhow::ensure!(
                current.cause_reviewed_at == row.cause_rev,
                "RCA grade cause changed"
            );
            o2_enterprise::enterprise::alerts::rca_grade::judge(&row.org_id, &input).await
        }
        None => Ok(None),
    };
    let row = &work.row;
    let current = alert_incidents::get_with(db, &row.org_id, &row.incident_id).await?;
    if current.is_none_or(|incident| incident.security_case) {
        return Ok(());
    }
    let pending_error = apply_judge_result(&mut work, result);
    anyhow::ensure!(
        rca_run_grades::write_judge_fenced(db, &work.row).await?,
        "RCA grade inputs changed before the write",
    );
    if let Some(model) = work.row.judge_model.as_deref() {
        work.publish(GradeSource::Judge, model).await;
    }
    pending_error
}

#[cfg(feature = "enterprise")]
fn apply_judge_result(
    work: &mut GradeWork,
    result: anyhow::Result<Option<RcaJudgeOutput>>,
) -> anyhow::Result<()> {
    work.row.updated_at = now_micros();
    work.row.graded_at = work.row.updated_at;
    match result {
        Ok(None) => return Ok(()),
        Ok(Some(output)) if output.grade.score().is_some() => {
            work.row.attempts += 1;
            work.grade(output.grade, GradeSource::Judge);
            work.row.judge_reason = Some(output.reason.chars().take(300).collect());
            work.row.judge_model = Some(output.model.chars().take(128).collect());
            return Ok(());
        }
        Ok(Some(_)) => log::warn!("[incidents] RCA judge returned a non-scoring grade"),
        Err(error) => log::warn!(
            "[incidents] RCA judge failed for {}: {error:#}",
            work.row.run_id
        ),
    }
    work.row.attempts += 1;
    if work.row.attempts < rca_run_grades::MAX_JUDGE_ATTEMPTS {
        // A zero grading time keeps a failed attempt eligible for reconciliation.
        work.row.graded_at = 0;
        anyhow::bail!("RCA judge attempt failed");
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn judge_input(
    db: &DatabaseConnection,
    incident: &Incident,
    record: RcaRunRecord,
) -> anyhow::Result<Option<RcaJudgeInput>> {
    let events = incident_events::get_with(db, &incident.org_id, &incident.id).await?;
    let cause = events
        .iter()
        .rev()
        .filter(|event| Some(event.timestamp) == incident.cause_reviewed_at)
        .find_map(|event| match &event.event_type {
            IncidentEventType::CauseReviewed {
                cause_class,
                cause_text,
                ..
            } if Some(cause_class.as_str()) == incident.resolution_cause.as_deref() => {
                Some((*cause_class, cause_text.clone()))
            }
            _ => None,
        });
    let (Some(verdict), Some((cause_class, cause_text))) = (record.verdict, cause) else {
        return Ok(None);
    };
    let top_hypothesis = leading(&record.ledger)
        .map(|hypothesis| hypothesis.statement.clone())
        .or_else(|| {
            record
                .leading_history
                .last()
                .map(|entry| entry.statement.clone())
        });
    let verifying_mitigation = verifying_mitigation(db, incident, &events).await?;
    Ok(Some(RcaJudgeInput {
        probable_cause: verdict.probable_cause,
        suspect_change: verdict.suspect_change,
        top_hypothesis,
        cause_class,
        cause_text,
        verifying_mitigation,
    }))
}

#[cfg(feature = "enterprise")]
async fn verifying_mitigation(
    db: &DatabaseConnection,
    incident: &Incident,
    events: &[IncidentEvent],
) -> Result<Option<String>, sea_orm::DbErr> {
    let Some((index, event)) =
        events.iter().enumerate().rev().find(|(_, event)| {
            matches!(event.event_type, IncidentEventType::RecoveryVerified { .. })
        })
    else {
        return Ok(None);
    };
    use checks::{Column as C, Entity};
    let attempt = Entity::find()
        .filter(C::OrgId.eq(&incident.org_id))
        .filter(C::IncidentId.eq(&incident.id))
        .filter(C::VerifiedAt.eq(event.timestamp))
        .order_by_asc(C::Id)
        .select_only()
        .column(C::AttemptId)
        .into_tuple::<String>()
        .one(db)
        .await?;
    Ok(attempt
        .as_deref()
        .and_then(|attempt| mitigations::applied(&events[..index], attempt))
        .and_then(|event| match &event.event_type {
            IncidentEventType::FixApplied { summary, .. } => Some(summary.clone()),
            _ => None,
        }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(run: &str) -> Model {
        Model {
            org_id: "org".into(),
            incident_id: "incident".into(),
            run_id: run.into(),
            legacy_run: is_v1_run_id(run),
            cause_rev: Some(20),
            verdict_rev: None,
            grade: Grade::Ungraded.as_str().into(),
            score: None,
            source: GradeSource::None.as_str().into(),
            band: None,
            coverage_complete: false,
            blind_spots: 0,
            cause_class: None,
            judge_reason: None,
            judge_model: None,
            attempts: 0,
            graded_at: 20,
            updated_at: 20,
        }
    }

    #[test]
    fn ai_off_and_cases_stay_ungraded_without_a_person_verdict() {
        let run = row("run");
        assert_eq!(
            next_grade(&run, None, None, false, false),
            NextGrade::Ungraded
        );
        assert!(!judge_allowed(&run, true));
        assert_eq!(
            next_grade(
                &run,
                None,
                Some(Grade::Miss),
                false,
                judge_allowed(&run, true)
            ),
            NextGrade::Person,
        );
    }

    #[test]
    fn a_legacy_run_only_accepts_person_grades() {
        let run = row("v1-0");
        let can_judge = judge_allowed(&run, false);
        assert!(!can_judge);
        assert_eq!(
            next_grade(&run, None, None, false, can_judge),
            NextGrade::Ungraded
        );
        assert_eq!(
            next_grade(&run, None, Some(Grade::OnTarget), false, can_judge),
            NextGrade::Person
        );
    }

    #[test]
    fn reconfirmation_keeps_the_person_grade_and_requeues_a_judge_grade() {
        let mut current = row("run");
        current.verdict_rev = Some(15);
        let mut prior = current.clone();
        prior.cause_rev = Some(10);
        prior.source = GradeSource::Person.as_str().into();
        prior.grade = Grade::Bullseye.as_str().into();
        assert_eq!(
            next_grade(&current, Some(&prior), Some(Grade::OnTarget), false, true),
            NextGrade::Keep,
        );
        prior.source = GradeSource::Judge.as_str().into();
        assert_eq!(
            next_grade(&current, Some(&prior), None, false, true),
            NextGrade::Judge
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn no_provider_keeps_attempts_and_third_failure_finishes_ungraded() {
        let mut work = GradeWork {
            row: row("run"),
            started_at: 1,
            session_id: None,
        };
        apply_judge_result(&mut work, Ok(None)).unwrap();
        assert_eq!(work.row.attempts, 0);
        assert_eq!(work.row.source, "none");
        for _ in 0..2 {
            assert!(apply_judge_result(&mut work, Err(anyhow::anyhow!("judge error"))).is_err());
            assert_eq!(work.row.graded_at, 0);
        }
        apply_judge_result(&mut work, Err(anyhow::anyhow!("judge error"))).unwrap();
        assert_eq!(work.row.attempts, 3);
        assert_eq!(work.row.grade, "ungraded");
        assert_ne!(work.row.graded_at, 0);
    }
}
