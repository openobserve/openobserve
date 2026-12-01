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

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::meta::oncall::{
    agent::SuspectChange,
    confidence::{ConfidenceGrade, GradeReason},
    response::ResolutionCause,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = RcaAccuracyGrade)]
pub enum Grade {
    Bullseye,
    OnTarget,
    Miss,
    Far,
    Excluded,
    Ungraded,
}

impl Grade {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Bullseye => "bullseye",
            Self::OnTarget => "on_target",
            Self::Miss => "miss",
            Self::Far => "far",
            Self::Excluded => "excluded",
            Self::Ungraded => "ungraded",
        }
    }

    pub const fn score(self) -> Option<i16> {
        match self {
            Self::Bullseye => Some(100),
            Self::OnTarget => Some(65),
            Self::Miss => Some(35),
            Self::Far => Some(0),
            Self::Excluded | Self::Ungraded => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum GradeSource {
    Person,
    Judge,
    None,
}

impl GradeSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Person => "person",
            Self::Judge => "judge",
            Self::None => "none",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RunGrade {
    pub grade: Grade,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<i16>,
    pub source: GradeSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub judge_reason: Option<String>,
    pub coverage_complete: bool,
    pub blind_spots: i32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RcaJudgeInput {
    pub probable_cause: String,
    pub suspect_change: Option<SuspectChange>,
    pub top_hypothesis: Option<String>,
    pub cause_class: ResolutionCause,
    pub cause_text: String,
    pub verifying_mitigation: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RcaJudgeOutput {
    pub grade: Grade,
    pub reason: String,
    pub model: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PersonVerdict<'a> {
    pub grade: Grade,
    pub disputed: bool,
    pub author: &'a str,
}

pub fn verdict_of_record(
    verdicts: &[(&str, &str, i64)],
    lead: Option<&str>,
    confirmer: Option<&str>,
) -> Option<(Grade, bool)> {
    person_verdict(verdicts, lead, confirmer).map(|verdict| (verdict.grade, verdict.disputed))
}

pub fn person_verdict<'a>(
    verdicts: &[(&'a str, &str, i64)],
    lead: Option<&str>,
    confirmer: Option<&str>,
) -> Option<PersonVerdict<'a>> {
    let mut votes = HashMap::new();
    for &(author, verdict, updated_at) in verdicts {
        let Some(choice) = vote_index(verdict) else {
            continue;
        };
        let previous = votes.entry(author).or_insert((updated_at, choice));
        if updated_at > previous.0 {
            *previous = (updated_at, choice);
        }
    }
    if let Some((&author, &(_, choice))) = [lead, confirmer]
        .into_iter()
        .flatten()
        .find_map(|author| votes.get_key_value(author))
    {
        return Some(PersonVerdict {
            grade: grade_for_vote(choice),
            disputed: false,
            author,
        });
    }
    majority(votes)
}

pub fn coverage_complete(grade: &ConfidenceGrade, blind_spots: usize) -> bool {
    blind_spots == 0
        && !grade.reasons.iter().any(|reason| {
            matches!(
                reason,
                GradeReason::SuspectChangeNotRead
                    | GradeReason::ChangeHistoryUnreachable
                    | GradeReason::ImpactOutsideObservedData
                    | GradeReason::NoVerifiedEvidence
            )
        })
}

fn majority(votes: HashMap<&str, (i64, usize)>) -> Option<PersonVerdict<'_>> {
    let mut counts = [0; 4];
    for &(_, choice) in votes.values() {
        counts[choice] += 1;
    }
    let largest = counts.into_iter().max()?;
    let disputed = counts.into_iter().filter(|count| *count == largest).count() > 1;
    let (author, (_, choice)) = votes
        .into_iter()
        .filter(|(_, (_, choice))| counts[*choice] == largest)
        .max_by_key(|(author, (updated_at, _))| (*updated_at, *author))?;
    Some(PersonVerdict {
        grade: if disputed {
            Grade::Excluded
        } else {
            grade_for_vote(choice)
        },
        disputed,
        author,
    })
}

fn vote_index(verdict: &str) -> Option<usize> {
    match verdict {
        "correct" => Some(0),
        "partly" => Some(1),
        "wrong" => Some(2),
        "cannot_tell" => Some(3),
        _ => None,
    }
}

fn grade_for_vote(index: usize) -> Grade {
    [
        Grade::Bullseye,
        Grade::OnTarget,
        Grade::Miss,
        Grade::Excluded,
    ][index]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lead_then_confirmer_win_over_the_majority() {
        let votes = [
            ("lead", "partly", 1),
            ("confirmer", "cannot_tell", 2),
            ("a", "wrong", 3),
            ("b", "wrong", 4),
            ("c", "wrong", 5),
        ];
        assert_eq!(
            verdict_of_record(&votes, Some("lead"), Some("confirmer")),
            Some((Grade::OnTarget, false))
        );
        assert_eq!(
            verdict_of_record(&votes, None, Some("confirmer")),
            Some((Grade::Excluded, false))
        );
        assert_eq!(
            verdict_of_record(&votes, None, None),
            Some((Grade::Miss, false))
        );
    }

    #[test]
    fn each_author_has_one_vote_and_a_tie_is_disputed() {
        let votes = [("a", "wrong", 1), ("a", "correct", 2), ("b", "wrong", 3)];
        assert_eq!(
            verdict_of_record(&votes, None, None),
            Some((Grade::Excluded, true))
        );
        assert_eq!(verdict_of_record(&[], None, None), None);
    }

    #[test]
    fn coverage_depends_on_blind_spots_and_the_four_coverage_reasons() {
        let mut grade: ConfidenceGrade = serde_json::from_value(serde_json::json!({
            "band": "low", "claimed": "high", "graded": "low",
        }))
        .unwrap();
        grade.reasons = vec![GradeReason::HumanLead, GradeReason::ContradictingEvidence];
        assert!(coverage_complete(&grade, 0));
        assert!(!coverage_complete(&grade, 1));
        for reason in [
            GradeReason::SuspectChangeNotRead,
            GradeReason::ChangeHistoryUnreachable,
            GradeReason::ImpactOutsideObservedData,
            GradeReason::NoVerifiedEvidence,
        ] {
            grade.reasons.push(reason);
            assert!(!coverage_complete(&grade, 0));
            grade.reasons.pop();
        }
    }
}
