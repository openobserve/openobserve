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

use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{incidents::IncidentSeverity, similarity::RECURRENCE_WINDOWS_DAYS};
use crate::meta::oncall::{
    rca_run::{BlindSpotAxis, BlindSpotFix, accuracy::GradeSource},
    response::ResolutionCause,
};

const DAY_US: i64 = 24 * 60 * 60 * 1_000_000;
const WEEK_US: i64 = 7 * DAY_US;

#[derive(Clone, Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct InsightsQuery {
    pub start_time: i64,
    pub end_time: i64,
    pub team: Option<String>,
    pub service: Option<String>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct InsightsResponse {
    pub by_severity_week: Vec<SeverityWeek>,
    pub times: Vec<TimeAggregate>,
    pub recurrence: Recurrence,
    pub action_items: Vec<TeamActionItems>,
    pub reviews_overdue: usize,
    pub top_blind_spots: Vec<BlindSpotAggregate>,
    pub noisiest_alerts: Vec<AlertAggregate>,
    pub ai_accuracy: AiAccuracy,
    pub computed_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totals: Option<InsightsTotals>,
}

#[derive(Clone, Debug, Default, Serialize, ToSchema)]
pub struct InsightsTotals {
    pub incidents: usize,
    pub reopened: ReopenedCounts,
    pub reviews_required: usize,
    pub reviews_on_time: usize,
}

#[derive(Clone, Debug, Default, Serialize, ToSchema)]
pub struct ReopenedCounts {
    #[serde(rename = "P1")]
    pub p1: usize,
    #[serde(rename = "P2")]
    pub p2: usize,
    #[serde(rename = "P3")]
    pub p3: usize,
    #[serde(rename = "P4")]
    pub p4: usize,
}

#[derive(Clone, Debug, Default, Serialize, ToSchema)]
pub struct AiAccuracy {
    pub runs: usize,
    pub graded: usize,
    pub by_source: AccuracySourceCounts,
    pub excluded: AccuracyExclusions,
    pub legacy_person: usize,
    pub headline: AccuracySummary,
    pub judge_series: AccuracySummary,
    pub by_band: Vec<AccuracyBand>,
    pub by_coverage: Vec<AccuracyCoverage>,
    pub trend: Vec<AccuracyWeek>,
}

#[derive(Clone, Debug, Default, Serialize, ToSchema)]
pub struct AccuracySourceCounts {
    pub person: usize,
    pub judge: usize,
}

#[derive(Clone, Debug, Default, Serialize, ToSchema)]
pub struct AccuracyExclusions {
    pub cannot_tell: usize,
    pub disputed: usize,
}

#[derive(Clone, Debug, Default, Serialize, ToSchema)]
pub struct AccuracySummary {
    pub n: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hit_rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mean_score: Option<f64>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct AccuracyBand {
    pub band: Option<String>,
    pub source: GradeSource,
    #[serde(flatten)]
    pub summary: AccuracySummary,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct AccuracyCoverage {
    pub complete: bool,
    pub source: GradeSource,
    pub n: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mean_score: Option<f64>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct AccuracyWeek {
    pub week: i64,
    pub source: GradeSource,
    pub n: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mean_score: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, ToSchema)]
pub struct SeverityWeek {
    pub week: i64,
    #[serde(rename = "P1")]
    pub p1: usize,
    #[serde(rename = "P2")]
    pub p2: usize,
    #[serde(rename = "P3")]
    pub p3: usize,
    #[serde(rename = "P4")]
    pub p4: usize,
    pub impacting: usize,
    pub no_impact: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TimeMetric {
    Detect,
    Ack,
    Mitigate,
    Resolve,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct TimeAggregate {
    pub severity: IncidentSeverity,
    pub metric: TimeMetric,
    pub n: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub median: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub p90: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<Vec<i64>>,
    pub not_verified: usize,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct Recurrence {
    pub top_fingerprints: Vec<FingerprintRecurrence>,
    pub top_reviewed_causes: Vec<CauseRecurrence>,
    pub after_completion: Vec<AfterCompletion>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct FingerprintRecurrence {
    pub fingerprint: String,
    pub days_30: usize,
    pub days_90: usize,
    pub days_365: usize,
}

impl FingerprintRecurrence {
    pub fn new(fingerprint: &str, counts: [usize; RECURRENCE_WINDOWS_DAYS.len()]) -> Self {
        let [days_30, days_90, days_365] = counts;
        Self {
            fingerprint: fingerprint.to_owned(),
            days_30,
            days_90,
            days_365,
        }
    }
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct CauseRecurrence {
    pub cause_class: ResolutionCause,
    pub days_30: usize,
    pub days_90: usize,
    pub days_365: usize,
}

impl CauseRecurrence {
    pub fn new(
        cause_class: ResolutionCause,
        counts: [usize; RECURRENCE_WINDOWS_DAYS.len()],
    ) -> Self {
        let [days_30, days_90, days_365] = counts;
        Self {
            cause_class,
            days_30,
            days_90,
            days_365,
        }
    }
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct AfterCompletion {
    pub item_id: String,
    pub title: String,
    pub before: usize,
    pub after: usize,
}

#[derive(Clone, Debug, Default, Serialize, ToSchema)]
pub struct TeamActionItems {
    pub team_id: Option<String>,
    pub open: usize,
    pub overdue: usize,
    pub done: usize,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct BlindSpotAggregate {
    pub axis: BlindSpotAxis,
    pub fix: BlindSpotFix,
    pub incidents: usize,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct AlertAggregate {
    pub alert_id: String,
    pub name: String,
    pub incidents: usize,
}

pub fn utc_monday(at: i64) -> i64 {
    let days_from_monday = (at.rem_euclid(WEEK_US) + 3 * DAY_US).rem_euclid(WEEK_US);
    at.saturating_sub(days_from_monday)
}
