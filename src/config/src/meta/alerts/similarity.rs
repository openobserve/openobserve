// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::incidents::{IncidentEvent, IncidentEventType, IncidentStatus};
use crate::meta::oncall::response::ResolutionCause;

pub const SIMILAR_INCIDENT_LIMIT: usize = 5;
pub const RECURRENCE_WINDOWS_DAYS: [i64; 3] = [30, 90, 365];
pub const FINGERPRINT_BACKFILL_COMPLETED_KEY: &str =
    "/incidents/housekeeping/fingerprint-backfill-completed";
const FINGERPRINT_WEIGHT: f64 = 0.6;
const SERVICE_WEIGHT: f64 = 0.2;
const ALERT_WEIGHT: f64 = 0.1;
const CAUSE_WEIGHT: f64 = 0.1;
const MIN_SCORE: f64 = 0.2;
const SCORE_PRECISION: f64 = 1_000_000_000_000.0;
const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct SimilarIncident {
    pub incident_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<i64>,
    pub title: String,
    pub kind: SimilarIncidentKind,
    pub score: f64,
    pub reasons: Vec<String>,
    pub status: IncidentStatus,
    pub first_alert_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_class: Option<ResolutionCause>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub past_fix: Option<PastFix>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SimilarIncidentKind {
    Similar,
    Recurrence,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PastFix {
    pub summary: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,
    pub verified: bool,
    pub at: i64,
}

#[derive(Debug, Default)]
pub struct SimilarityFeatures {
    pub incident_id: String,
    pub first_alert_at: i64,
    pub fingerprint: Option<String>,
    pub services: HashSet<String>,
    pub alert_ids: HashSet<String>,
    pub reviewed_cause: Option<ResolutionCause>,
}

#[derive(Debug, PartialEq)]
pub struct Scored {
    pub score: f64,
    pub reasons: Vec<String>,
}

#[derive(Debug, Default)]
pub struct RecurrenceRow<'a> {
    pub first_alert_at: i64,
    pub fingerprint: Option<&'a str>,
    pub reviewed_cause: Option<ResolutionCause>,
    pub security_case: bool,
    pub archived_at: Option<i64>,
    pub merged_into_id: Option<&'a str>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct RecurrenceCounts<'a> {
    pub by_fingerprint: BTreeMap<&'a str, [usize; RECURRENCE_WINDOWS_DAYS.len()]>,
    pub by_reviewed_cause: BTreeMap<&'static str, [usize; RECURRENCE_WINDOWS_DAYS.len()]>,
}

pub fn score(a: &SimilarityFeatures, b: &SimilarityFeatures) -> Option<Scored> {
    let mut score = 0.0;
    let mut reasons = Vec::new();
    if a.fingerprint.is_some() && a.fingerprint == b.fingerprint {
        score += FINGERPRINT_WEIGHT;
        reasons.push("same_fingerprint".to_string());
    }
    score += overlap(
        &a.services,
        &b.services,
        SERVICE_WEIGHT,
        "services",
        &mut reasons,
    );
    score += overlap(
        &a.alert_ids,
        &b.alert_ids,
        ALERT_WEIGHT,
        "alerts",
        &mut reasons,
    );
    if let Some(cause) = a.reviewed_cause
        && b.reviewed_cause == Some(cause)
    {
        score += CAUSE_WEIGHT;
        reasons.push(format!("same_reviewed_cause:{cause}"));
    }
    // Equivalent sums can differ by a floating-point rounding step.
    let score = (score * SCORE_PRECISION).round() / SCORE_PRECISION;
    (score >= MIN_SCORE).then_some(Scored { score, reasons })
}

pub fn top5<'a>(
    subject: &SimilarityFeatures,
    candidates: &'a [SimilarityFeatures],
) -> Vec<(&'a SimilarityFeatures, Scored)> {
    let mut ranked: Vec<_> = candidates
        .iter()
        .filter(|candidate| candidate.incident_id != subject.incident_id)
        .filter_map(|candidate| score(subject, candidate).map(|scored| (candidate, scored)))
        .collect();
    ranked.sort_by(|(a, a_score), (b, b_score)| {
        b_score
            .score
            .total_cmp(&a_score.score)
            .then_with(|| b.first_alert_at.cmp(&a.first_alert_at))
    });
    ranked.truncate(SIMILAR_INCIDENT_LIMIT);
    ranked
}

pub fn reviewed_cause(reviewed_at: Option<i64>, class: Option<&str>) -> Option<ResolutionCause> {
    reviewed_at?;
    ResolutionCause::from_str_opt(class?)
}

pub fn reviewed_cause_text(
    events: &[IncidentEvent],
    reviewed_at: i64,
    class: ResolutionCause,
) -> Option<&str> {
    events
        .iter()
        .filter(|event| event.timestamp == reviewed_at)
        .filter_map(|event| match &event.event_type {
            IncidentEventType::CauseReviewed {
                cause_class,
                cause_text,
                ..
            } if *cause_class == class => Some((event.seq, cause_text.as_str())),
            _ => None,
        })
        .max_by_key(|(seq, _)| *seq)
        .map(|(_, text)| text)
}

pub fn recurrence_counts<'a>(
    rows: impl IntoIterator<Item = RecurrenceRow<'a>>,
    now: i64,
) -> RecurrenceCounts<'a> {
    let mut counts = RecurrenceCounts::default();
    for row in rows {
        if row.security_case || row.archived_at.is_some() || row.merged_into_id.is_some() {
            continue;
        }
        let age = now.saturating_sub(row.first_alert_at);
        let windows = RECURRENCE_WINDOWS_DAYS.map(|days| (0..=days * DAY_MICROS).contains(&age));
        if !windows.iter().any(|&included| included) {
            continue;
        }
        if let Some(fingerprint) = row.fingerprint {
            add_occurrence(
                counts.by_fingerprint.entry(fingerprint).or_default(),
                windows,
            );
        }
        if let Some(cause) = row.reviewed_cause {
            add_occurrence(
                counts.by_reviewed_cause.entry(cause.as_str()).or_default(),
                windows,
            );
        }
    }
    counts
}

fn overlap(
    a: &HashSet<String>,
    b: &HashSet<String>,
    weight: f64,
    label: &str,
    reasons: &mut Vec<String>,
) -> f64 {
    let intersection = a.intersection(b).count();
    if intersection == 0 {
        return 0.0;
    }
    let union = a.union(b).count();
    reasons.push(format!("{label}:{intersection}/{union}"));
    weight * (intersection as f64 / union as f64)
}

fn add_occurrence(
    counts: &mut [usize; RECURRENCE_WINDOWS_DAYS.len()],
    windows: [bool; RECURRENCE_WINDOWS_DAYS.len()],
) {
    for (count, included) in counts.iter_mut().zip(windows) {
        *count += usize::from(included);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn s41_score_weights_and_reasons() {
        let subject = SimilarityFeatures {
            fingerprint: Some("checkout-prod".into()),
            services: set(["checkout", "gateway"]),
            alert_ids: set(["errors", "latency"]),
            reviewed_cause: Some(ResolutionCause::GenuineDefect),
            ..Default::default()
        };
        let candidate = SimilarityFeatures {
            fingerprint: subject.fingerprint.clone(),
            services: set(["checkout", "database"]),
            alert_ids: set(["errors", "retry", "timeout"]),
            reviewed_cause: subject.reviewed_cause,
            ..Default::default()
        };

        let partial = score(&subject, &candidate).unwrap();
        assert!((partial.score - (0.6 + 0.2 / 3.0 + 0.1 / 4.0 + 0.1)).abs() < 1e-9);
        assert_eq!(
            partial.reasons,
            [
                "same_fingerprint",
                "services:1/3",
                "alerts:1/4",
                "same_reviewed_cause:genuine_defect",
            ]
        );
        let full = score(&subject, &subject).unwrap();
        assert!((full.score - 1.0).abs() < f64::EPSILON);
        assert_eq!(
            full.reasons,
            [
                "same_fingerprint",
                "services:2/2",
                "alerts:2/2",
                "same_reviewed_cause:genuine_defect",
            ]
        );
    }

    #[test]
    fn s41_score_threshold_keeps_exactly_point_two() {
        let subject = SimilarityFeatures {
            services: set(["checkout"]),
            reviewed_cause: Some(ResolutionCause::GenuineDefect),
            ..Default::default()
        };
        let mut candidate = SimilarityFeatures {
            reviewed_cause: subject.reviewed_cause,
            ..Default::default()
        };
        assert_eq!(score(&subject, &candidate), None);

        candidate.reviewed_cause = None;
        candidate.services = set(["checkout", "database"]);
        assert_eq!(score(&subject, &candidate), None);
        candidate.services = set(["checkout"]);
        assert_eq!(
            score(&subject, &candidate),
            Some(Scored {
                score: 0.2,
                reasons: vec!["services:1/1".into()],
            })
        );
    }

    #[test]
    fn s41_top5_orders_by_score_then_newer_timestamp_and_keeps_ties_stable() {
        let subject = features("subject", 20, true);
        let candidates = [
            features("older", 2, true),
            features("newer-low-score", 10, false),
            features("first-tie", 3, true),
            features("subject", 20, true),
            features("oldest", 1, true),
            features("second-tie", 3, true),
            features("newest", 4, true),
        ];
        let ids: Vec<_> = top5(&subject, &candidates)
            .into_iter()
            .map(|(candidate, _)| candidate.incident_id.as_str())
            .collect();
        assert_eq!(
            ids,
            ["newest", "first-tie", "second-tie", "older", "oldest"]
        );
    }

    #[test]
    fn s41_equal_weights_break_ties_by_recency() {
        let mut subject = features("subject", 10, true);
        subject.services = set(["checkout"]);
        subject.alert_ids = set(["errors"]);
        subject.reviewed_cause = Some(ResolutionCause::GenuineDefect);
        let older = SimilarityFeatures {
            services: subject.services.clone(),
            ..features("older", 1, true)
        };
        let newer = SimilarityFeatures {
            services: HashSet::new(),
            alert_ids: subject.alert_ids.clone(),
            reviewed_cause: subject.reviewed_cause,
            ..features("newer", 2, true)
        };
        let candidates = [older, newer];
        let ranked = top5(&subject, &candidates);
        assert_eq!(ranked[0].0.incident_id, "newer");
        assert_eq!(ranked[0].1.score, ranked[1].1.score);
    }

    #[test]
    fn s41_reviewed_cause_text_uses_latest_event_matching_review() {
        let defect = ResolutionCause::GenuineDefect;
        let event = |seq: i64, timestamp, cause_class, cause_text: &str| IncidentEvent {
            seq,
            timestamp,
            event_type: IncidentEventType::CauseReviewed {
                cause_class,
                cause_text: cause_text.to_string(),
                actor: "reviewer@example.test".into(),
                transition_id: seq.to_string(),
            },
        };
        let events = [
            event(4, 11, defect, "later timestamp"),
            event(3, 10, ResolutionCause::DependencyFailure, "other class"),
            event(2, 10, defect, "current"),
            event(1, 10, defect, "older sequence"),
        ];
        assert_eq!(reviewed_cause(None, Some(defect.as_str())), None);
        assert_eq!(
            reviewed_cause(Some(10), Some(defect.as_str())),
            Some(defect)
        );
        assert_eq!(reviewed_cause_text(&events, 10, defect), Some("current"));
        assert_eq!(reviewed_cause_text(&events, 12, defect), None);
    }

    #[test]
    fn s41_recurrence_counts_only_eligible_rows_in_each_window() {
        let now = 500 * DAY_MICROS;
        let occurrence = |age: i64| RecurrenceRow {
            first_alert_at: now - age * DAY_MICROS,
            fingerprint: Some("checkout-prod"),
            reviewed_cause: Some(ResolutionCause::GenuineDefect),
            ..Default::default()
        };
        let counts = recurrence_counts(
            [
                occurrence(0),
                occurrence(30),
                occurrence(90),
                occurrence(365),
                occurrence(366),
                occurrence(-1),
                RecurrenceRow {
                    security_case: true,
                    ..occurrence(1)
                },
                RecurrenceRow {
                    archived_at: Some(now),
                    ..occurrence(1)
                },
                RecurrenceRow {
                    merged_into_id: Some("target"),
                    ..occurrence(1)
                },
                RecurrenceRow {
                    fingerprint: Some("unreviewed"),
                    reviewed_cause: None,
                    ..occurrence(1)
                },
            ],
            now,
        );
        assert_eq!(
            counts.by_fingerprint,
            BTreeMap::from([("checkout-prod", [2, 3, 4]), ("unreviewed", [1, 1, 1])])
        );
        assert_eq!(
            counts.by_reviewed_cause,
            BTreeMap::from([("genuine_defect", [2, 3, 4])])
        );
    }

    #[test]
    fn s41_similar_incident_wire_uses_snake_case_and_omits_absent_fields() {
        let value = SimilarIncident {
            incident_id: "incident".into(),
            number: None,
            title: "Checkout error".into(),
            kind: SimilarIncidentKind::Recurrence,
            score: 0.8,
            reasons: vec!["same_fingerprint".into()],
            status: IncidentStatus::Resolved,
            first_alert_at: 100,
            resolved_at: Some(200),
            cause_class: Some(ResolutionCause::ConfigChangeOrDeploy),
            cause_text: None,
            past_fix: Some(PastFix {
                summary: "Reverted deploy".into(),
                kind: "rollback".into(),
                option_key: None,
                command: None,
                source_ref: None,
                verified: true,
                at: 150,
            }),
        };
        let wire = serde_json::to_value(&value).unwrap();
        assert_eq!(
            wire,
            json!({
                "incident_id": "incident",
                "title": "Checkout error",
                "kind": "recurrence",
                "score": 0.8,
                "reasons": ["same_fingerprint"],
                "status": "resolved",
                "first_alert_at": 100,
                "resolved_at": 200,
                "cause_class": "config_change_or_deploy",
                "past_fix": {
                    "summary": "Reverted deploy",
                    "kind": "rollback",
                    "verified": true,
                    "at": 150,
                },
            })
        );
        assert_eq!(
            serde_json::from_value::<SimilarIncident>(wire).unwrap(),
            value
        );
    }

    fn features(id: &str, at: i64, fingerprint: bool) -> SimilarityFeatures {
        SimilarityFeatures {
            incident_id: id.into(),
            first_alert_at: at,
            fingerprint: fingerprint.then(|| "checkout-prod".into()),
            services: set(["checkout"]),
            ..Default::default()
        }
    }

    fn set<const N: usize>(values: [&str; N]) -> HashSet<String> {
        values.into_iter().map(str::to_string).collect()
    }
}
