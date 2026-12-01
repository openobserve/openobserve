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

use std::collections::{BTreeMap, HashMap};

use config::meta::{
    alerts::{
        insights::{
            AccuracyBand, AccuracyCoverage, AccuracySummary, AccuracyWeek, AiAccuracy, utc_monday,
        },
        rca_runs::v1_report_count,
    },
    oncall::rca_run::accuracy::{Grade, GradeSource, verdict_of_record},
};
use sea_orm::{
    AccessMode, ColumnTrait, DatabaseConnection, DatabaseTransaction, DbErr, EntityTrait,
    IsolationLevel, PaginatorTrait, QueryFilter, QuerySelect, QueryTrait, TransactionTrait,
    sea_query::Expr,
};

use super::{Column, Entity, Model};
use crate::table::{
    entity::rca_runs as runs,
    incident_insights::{self, IncidentRow, Population, matches_service},
    rca_feedback,
};

const PAGE_SIZE: u64 = 250;
const MIN_RATE_N: usize = 10;

#[derive(Clone, Copy, Default)]
struct Sample {
    n: usize,
    total: i64,
    hits: usize,
}

impl Sample {
    fn add(&mut self, score: i16) {
        self.n += 1;
        self.total += i64::from(score);
        self.hits += usize::from(score >= 65);
    }

    fn mean(self) -> Option<f64> {
        (self.n >= MIN_RATE_N).then(|| self.total as f64 / self.n as f64)
    }

    fn summary(self) -> AccuracySummary {
        AccuracySummary {
            n: self.n,
            hit_rate: (self.n >= MIN_RATE_N).then(|| self.hits as f64 / self.n as f64),
            mean_score: self.mean(),
        }
    }
}

#[derive(Default)]
struct Aggregate {
    accuracy: AiAccuracy,
    person: Sample,
    judge: Sample,
    bands: BTreeMap<(Option<String>, GradeSource), Sample>,
    coverage: BTreeMap<(bool, GradeSource), Sample>,
    weeks: BTreeMap<(i64, GradeSource), Sample>,
}

impl Aggregate {
    fn add_score(&mut self, row: Model, score: i16) {
        let source = match row.source.as_str() {
            "person" => {
                self.person.add(score);
                self.accuracy.legacy_person += usize::from(row.legacy_run);
                GradeSource::Person
            }
            "judge" => {
                self.judge.add(score);
                GradeSource::Judge
            }
            _ => return,
        };
        self.bands.entry((row.band, source)).or_default().add(score);
        self.coverage
            .entry((row.coverage_complete, source))
            .or_default()
            .add(score);
        self.weeks
            .entry((utc_monday(row.graded_at), source))
            .or_default()
            .add(score);
    }

    fn finish(mut self) -> AiAccuracy {
        self.accuracy.by_source.person = self.person.n;
        self.accuracy.by_source.judge = self.judge.n;
        self.accuracy.graded = self.person.n + self.judge.n;
        self.accuracy.headline = self.person.summary();
        self.accuracy.judge_series = self.judge.summary();
        self.accuracy.by_band = self
            .bands
            .into_iter()
            .map(|((band, source), sample)| AccuracyBand {
                band,
                source,
                summary: sample.summary(),
            })
            .collect();
        self.accuracy.by_coverage = self
            .coverage
            .into_iter()
            .map(|((complete, source), sample)| AccuracyCoverage {
                complete,
                source,
                n: sample.n,
                mean_score: sample.mean(),
            })
            .collect();
        self.accuracy.trend = self
            .weeks
            .into_iter()
            .map(|((week, source), sample)| AccuracyWeek {
                week,
                source,
                n: sample.n,
                mean_score: sample.mean(),
            })
            .collect();
        self.accuracy
    }
}

pub async fn aggregate(
    db: &DatabaseConnection,
    scope: &Population<'_>,
    service: Option<&str>,
) -> Result<AiAccuracy, DbErr> {
    // Grades and case visibility must come from the same snapshot.
    let txn = db
        .begin_with_config(
            Some(IsolationLevel::RepeatableRead),
            Some(AccessMode::ReadOnly),
        )
        .await?;
    let mut aggregate = Aggregate::default();
    let mut after = None;
    loop {
        let mut rows =
            incident_insights::population(&txn, scope, after.as_deref(), PAGE_SIZE).await?;
        let Some(last) = rows.last() else { break };
        after = Some(last.id.clone());
        rows.retain(|row| matches_service(row, service));
        if !rows.is_empty() {
            add_page(&txn, scope.org, &rows, &mut aggregate).await?;
        }
    }
    txn.commit().await?;
    Ok(aggregate.finish())
}

async fn add_page(
    db: &DatabaseTransaction,
    org: &str,
    rows: &[IncidentRow],
    aggregate: &mut Aggregate,
) -> Result<(), DbErr> {
    let incidents: HashMap<_, _> = rows.iter().map(|row| (row.id.as_str(), row)).collect();
    let ids: Vec<_> = incidents.keys().copied().collect();
    let runs = runs::Entity::find()
        .filter(runs::Column::OrgId.eq(org))
        .filter(runs::Column::IncidentId.is_in(ids.iter().copied()));
    aggregate.accuracy.runs += runs.count(db).await? as usize;
    aggregate.accuracy.runs += rows
        .iter()
        .filter_map(|incident| incident.topology_context.as_ref())
        .map(v1_report_count)
        .sum::<usize>();

    let active_run = runs::Entity::find()
        .select_only()
        .column(runs::Column::RunId)
        .filter(runs::Column::OrgId.eq(org))
        .filter(
            Expr::col((runs::Entity, runs::Column::IncidentId))
                .equals((Entity, Column::IncidentId)),
        )
        .filter(Expr::col((runs::Entity, runs::Column::RunId)).equals((Entity, Column::RunId)))
        .into_query();
    let grades = Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.is_in(ids.iter().copied()))
        .filter(Column::Source.ne(GradeSource::None.as_str()))
        .filter(Expr::exists(active_run).or(Column::LegacyRun.eq(true)))
        .all(db)
        .await?;
    let mut excluded = Vec::new();
    for grade in grades {
        let incident = incidents[grade.incident_id.as_str()];
        if !is_current(&grade, incident) {
            continue;
        }
        if let Some(score) = grade.score {
            aggregate.add_score(grade, score);
        } else if grade.grade == Grade::Excluded.as_str() {
            excluded.push(grade);
        }
    }
    if !excluded.is_empty() {
        count_excluded(db, org, &incidents, excluded, aggregate).await?;
    }
    Ok(())
}

fn is_current(grade: &Model, incident: &IncidentRow) -> bool {
    let Some(revision) = incident.cause_reviewed_at else {
        return false;
    };
    grade.source == GradeSource::Person.as_str()
        || (grade.cause_rev == Some(revision) && !incident.security_case)
}

async fn count_excluded(
    db: &DatabaseTransaction,
    org: &str,
    incidents: &HashMap<&str, &IncidentRow>,
    excluded: Vec<Model>,
    aggregate: &mut Aggregate,
) -> Result<(), DbErr> {
    let ids: Vec<_> = excluded
        .iter()
        .map(|row| row.incident_id.as_str())
        .collect();
    let feedback = rca_feedback::run_verdicts(db, org, &ids).await?;
    let mut votes = HashMap::<_, Vec<_>>::new();
    for row in &feedback {
        votes
            .entry((row.incident_id.as_str(), row.run_id.as_str()))
            .or_default()
            .push((
                row.author_email.as_str(),
                row.verdict.as_str(),
                row.updated_at,
            ));
    }
    for row in &excluded {
        let incident = incidents[row.incident_id.as_str()];
        let votes = votes
            .get(&(row.incident_id.as_str(), row.run_id.as_str()))
            .map_or(&[][..], Vec::as_slice);
        let decision = verdict_of_record(
            votes,
            incident.assigned_to.as_deref(),
            incident.cause_reviewed_by.as_deref(),
        );
        if decision == Some((Grade::Excluded, true)) {
            aggregate.accuracy.excluded.disputed += 1;
        } else {
            aggregate.accuracy.excluded.cannot_tell += 1;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rates_are_hidden_for_each_cell_below_ten() {
        let mut aggregate = Aggregate::default();
        for _ in 0..9 {
            aggregate.person.add(100);
        }
        for _ in 0..10 {
            aggregate.judge.add(35);
        }
        aggregate
            .bands
            .insert((Some("high".into()), GradeSource::Person), aggregate.person);
        aggregate
            .coverage
            .insert((true, GradeSource::Person), aggregate.person);
        aggregate
            .weeks
            .insert((0, GradeSource::Person), aggregate.person);
        let accuracy = serde_json::to_value(aggregate.finish()).unwrap();
        assert_eq!(accuracy["headline"], serde_json::json!({"n": 9}));
        assert_eq!(
            accuracy["judge_series"],
            serde_json::json!({
                "n": 10, "hit_rate": 0.0, "mean_score": 35.0,
            })
        );
        assert_eq!(
            accuracy["by_band"],
            serde_json::json!([
                {"band": "high", "source": "person", "n": 9},
            ])
        );
        assert_eq!(
            accuracy["by_coverage"],
            serde_json::json!([
                {"complete": true, "source": "person", "n": 9},
            ])
        );
        assert_eq!(
            accuracy["trend"],
            serde_json::json!([
                {"week": 0, "source": "person", "n": 9},
            ])
        );
    }
}
