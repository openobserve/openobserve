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

//! The outcome label of a completed run.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    CauseEligibility, EvidenceLedger, HypothesisStatus, RcaOutcome, SubmittedVerdict, leading_among,
};
use crate::meta::oncall::{agent::Confidence, confidence::ConfidenceGrade};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum EndedBy {
    Agent,
    /// The answer deadline of a paused run closed it.
    AnswerDeadline,
}

/// The rule that set the outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum OutcomeReason {
    AnswerDeadline,
    RootCauseGraded,
    /// Two or more root causes, each graded medium or higher.
    RootCausesGraded,
    LeadingBlocked,
    ContributingGraded,
    /// The one root cause, or one of several, graded below medium. Old records'
    /// `ambiguous_cause` (more than one root cause, inconclusive) read as this.
    #[serde(alias = "ambiguous_cause")]
    CauseBelowMedium,
    NoHypothesis,
    NoConfirmedCause,
}

impl OutcomeReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::AnswerDeadline => "answer_deadline",
            Self::RootCauseGraded => "root_cause_graded",
            Self::RootCausesGraded => "root_causes_graded",
            Self::LeadingBlocked => "leading_blocked",
            Self::ContributingGraded => "contributing_graded",
            Self::CauseBelowMedium => "cause_below_medium",
            Self::NoHypothesis => "no_hypothesis",
            Self::NoConfirmedCause => "no_confirmed_cause",
        }
    }
}

pub(super) fn is_cause_unknown(probable_cause: &str) -> bool {
    probable_cause.trim().eq_ignore_ascii_case("cause unknown")
}

/// The first matching rule wins. Only causes that survived their disproof checks count, so a
/// failed cause neither confirms the run nor erases a separate eligible cause.
pub fn derive_outcome(
    ledger: Option<&EvidenceLedger>,
    grade: &ConfidenceGrade,
    verdict: &SubmittedVerdict,
    ended_by: EndedBy,
    eligibility: &CauseEligibility,
) -> (RcaOutcome, OutcomeReason) {
    if ended_by == EndedBy::AnswerDeadline {
        return (RcaOutcome::Blocked, OutcomeReason::AnswerDeadline);
    }
    let hypotheses = ledger.map(|l| l.hypotheses.as_slice()).unwrap_or_default();
    let root_causes = if is_cause_unknown(&verdict.probable_cause) {
        0
    } else {
        eligibility.eligible_roots.len()
    };
    // With several root causes the grade is the lowest cause's, so "graded" holds for every one.
    let graded = matches!(grade.band, Confidence::Medium | Confidence::High);

    if root_causes == 1 && graded {
        return (
            RcaOutcome::RootCauseIdentified,
            OutcomeReason::RootCauseGraded,
        );
    }
    if root_causes > 1 && graded {
        return (
            RcaOutcome::MultipleRootCauses,
            OutcomeReason::RootCausesGraded,
        );
    }
    if root_causes == 0 {
        // A cause its own check ruled out leads nothing.
        let leading_blocked = leading_among(
            hypotheses
                .iter()
                .filter(|h| !eligibility.is_ineligible(&h.id)),
        )
        .is_some_and(|h| h.status == HypothesisStatus::Blocked);
        if leading_blocked {
            return (RcaOutcome::Blocked, OutcomeReason::LeadingBlocked);
        }
        let contributing = !eligibility.eligible_contributing.is_empty();
        if contributing && graded {
            return (
                RcaOutcome::ContributingFactor,
                OutcomeReason::ContributingGraded,
            );
        }
    }
    if root_causes >= 1 {
        return (RcaOutcome::Inconclusive, OutcomeReason::CauseBelowMedium);
    }
    if hypotheses.is_empty() {
        return (RcaOutcome::Inconclusive, OutcomeReason::NoHypothesis);
    }
    (RcaOutcome::Inconclusive, OutcomeReason::NoConfirmedCause)
}
