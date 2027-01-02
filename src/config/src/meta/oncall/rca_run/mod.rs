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

//! RCA report parsing, evidence grading and final run-record policy.

pub mod coverage;
pub mod eligibility;
mod evidence;
pub(crate) mod grading;
mod ledger;
mod outcome;
mod summary;

use std::collections::BTreeMap;

pub use coverage::{CallCoverage, ComparisonCitation, Downsample, call_coverage};
pub use eligibility::{CauseEligibility, CheckContext, DisproofFinding, DisproofNote};
pub use evidence::{
    Citation, EvidenceEntry, EvidenceTarget, build_evidence, change_rows, evidence_kind,
    evidence_target, exit_code, observed_window, summarize_result,
};
pub use ledger::{
    BlindSpot, BlindSpotAxis, BlindSpotFix, ClaimScope, DisproofCheck, DisproofCheckKind,
    DisproofCheckResult, EvidenceItem, EvidenceLedger, Hypothesis, HypothesisStatus, LeadingEntry,
    LedgerCall, LedgerCounts, LedgerTool, MAX_BLIND_SPOTS, MAX_EVIDENCE_ITEMS, MAX_HYPOTHESES,
    MAX_QUERY_BYTES, MAX_TEXT_CHARS, MAX_TITLE_CHARS, Polarity, StatusChange, Strength,
    build_ledger, leading, leading_among, leading_history, status_rank, subject,
};
pub use outcome::{EndedBy, OutcomeReason, derive_outcome};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};
pub use summary::{
    RcaRunSummary, ShownChangeState, SummaryCard, SummaryCause, SummaryHypothesis,
    SummaryStatusChange, SummarySuspectChange, SummaryTimelineEntry, TimelineView, VerdictSoFar,
    VerdictSoFarLabel, headline_of, hypotheses_view, summary_from_record, summary_legacy,
    summary_live,
};
use utoipa::ToSchema;

use super::{
    agent::{
        AnalysisVerdict, ChangeKind, Confidence, EvidenceRef, PageAction, PageRecommendation,
        ProposedAction, SubmittedNextStep, SuspectChange,
    },
    confidence::{
        ConfidenceGrade, GradeTrust, ToolCallRecord, UnverifiedCitation, apply_outcome,
        grade_confidence_checked, min_band,
    },
};

/// Version of [RcaRunRecord] written to `rca_runs.result`.
pub const RCA_RECORD_SCHEMA_VERSION: u32 = 1;

/// The `record_step` stage names and their labels.
pub const RCA_STAGES: [(&str, &str); 7] = [
    ("context", "Context"),
    ("topology", "Topology"),
    ("changes", "Changes"),
    ("traces", "Traces"),
    ("log_patterns", "Log patterns"),
    ("metrics", "Metrics"),
    ("converge", "Converge"),
];

pub fn protocol_stage(stage: &str) -> Option<&'static str> {
    RCA_STAGES
        .iter()
        .find(|(name, _)| *name == stage)
        .map(|(name, _)| *name)
}

pub fn stage_index(stage: &str) -> Option<i16> {
    RCA_STAGES
        .iter()
        .position(|(name, _)| *name == stage)
        .map(|index| (index + 1) as i16)
}

/// The cause of a verdict that names none.
pub const UNKNOWN_CAUSE: &str = "cause unknown";
const UNTIED_PAGE_REASON: &str = "The paging advice does not rest on the cause the analysis \
                                  graded, so it is not followed.";

/// Most characters of a citation's observation in an [EvidenceRef] label.
const EVIDENCE_REF_OBSERVATION_CHARS: usize = 120;
const MAX_VERDICT_EVIDENCE: usize = 5;

pub const MAX_TIMELINE_ENTRIES: usize = 20;
/// Also caps a timeline entry's text.
pub const MAX_CAUSE_CHARS: usize = 500;
pub const MAX_IMPACT_SUMMARY_CHARS: usize = 200;
pub const MAX_IMPACT_PEAK_CHARS: usize = 100;
/// Separates a field from its limit in the defect of text the server cut to that limit.
pub const CUT_DEFECT: &str = ": cut to ";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RcaSubmit {
    pub markdown: String,
    #[serde(default)]
    pub verdict: Option<SubmittedVerdict>,
    #[serde(default)]
    pub timeline: Vec<TimelineEntry>,
    /// Submit repairs, hoisted fields and dropped values; empty when no repair was needed.
    #[serde(skip)]
    pub defects: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SubmittedVerdict {
    pub probable_cause: String,
    pub claimed_confidence: Confidence,
    pub claimed_outcome: RcaOutcome,
    #[serde(default)]
    pub suspect_change: Option<SubmittedSuspectChange>,
    #[serde(default)]
    pub impacted_services: Vec<String>,
    #[serde(default)]
    pub impact: Option<Impact>,
    pub page_recommendation: PageRecommendation,
    #[serde(default)]
    pub proposed_actions: Vec<ProposedAction>,
    pub report_ref: String,
    #[serde(default)]
    pub next_step: Option<SubmittedNextStep>,
    /// The hypotheses the page advice rests on; without them only `page` is relayed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub advice_cause_ids: Vec<String>,
}

/// The suspect change with the agent's own reading of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SubmittedSuspectChange {
    pub kind: ChangeKind,
    pub reference: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// Microseconds.
    pub occurred_at: i64,
    pub state: SuspectChangeState,
}

/// Whether the agent read the suspect change and tested it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SuspectChangeState {
    Confirmed,
    UnderTest,
    NotRead,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Impact {
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<TimeWindow>,
}

/// Microseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TimeWindow {
    pub start: i64,
    pub end: i64,
}

impl TimeWindow {
    pub fn contains(&self, at: i64) -> bool {
        self.start <= at && at <= self.end
    }
}

/// One entry of the causal timeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TimelineEntry {
    /// Microseconds.
    #[serde(rename = "at")]
    pub at_us: i64,
    pub text: String,
    pub status: TimelineStatus,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TimelineStatus {
    Confirmed,
    Likely,
    Refuted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RcaOutcome {
    RootCauseIdentified,
    /// Two or more independent root causes, each graded on its own evidence.
    MultipleRootCauses,
    ContributingFactor,
    Inconclusive,
    Blocked,
}

impl RcaOutcome {
    /// Stable wire value, also stored in `rca_runs.outcome`.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::RootCauseIdentified => "root_cause_identified",
            Self::MultipleRootCauses => "multiple_root_causes",
            Self::ContributingFactor => "contributing_factor",
            Self::Inconclusive => "inconclusive",
            Self::Blocked => "blocked",
        }
    }
}

impl std::fmt::Display for RcaOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Keep usable report content while repairing known submit-shape drift; reject blank markdown.
pub fn parse_submit(input: &Value) -> Option<RcaSubmit> {
    let markdown = input.get("markdown")?.as_str()?;
    if markdown.trim().is_empty() {
        return None;
    }
    let mut defects = Vec::new();
    let mut verdict = parse_verdict(input, &mut defects);
    let mut timeline = input
        .get("timeline")
        .and_then(Value::as_array)
        .map(|entries| {
            let mut kept: Vec<TimelineEntry> = Vec::new();
            let mut invalid = 0;
            for entry in entries {
                match TimelineEntry::deserialize(entry)
                    .ok()
                    .and_then(with_micros_at)
                {
                    Some(e) => kept.push(e),
                    None => invalid += 1,
                }
            }
            if invalid > 0 {
                defects.push(format!("timeline: {invalid} invalid entries dropped"));
            }
            if kept.len() > MAX_TIMELINE_ENTRIES {
                defects.push(format!(
                    "timeline: {} entries over {MAX_TIMELINE_ENTRIES} dropped",
                    kept.len() - MAX_TIMELINE_ENTRIES
                ));
                kept.truncate(MAX_TIMELINE_ENTRIES);
            }
            kept
        })
        .unwrap_or_default();
    for (i, entry) in timeline.iter_mut().enumerate() {
        if cut_to(&mut entry.text, MAX_CAUSE_CHARS) {
            defects.push(format!(
                "timeline[{i}].text{CUT_DEFECT}{MAX_CAUSE_CHARS} characters"
            ));
        }
    }
    if let Some(v) = verdict.as_mut() {
        let mut fields = vec![(
            "verdict.probable_cause",
            &mut v.probable_cause,
            MAX_CAUSE_CHARS,
        )];
        if let Some(impact) = v.impact.as_mut() {
            fields.push((
                "verdict.impact.summary",
                &mut impact.summary,
                MAX_IMPACT_SUMMARY_CHARS,
            ));
            if let Some(peak) = impact.peak.as_mut() {
                fields.push(("verdict.impact.peak", peak, MAX_IMPACT_PEAK_CHARS));
            }
        }
        for (field, text, max) in fields {
            if cut_to(text, max) {
                defects.push(format!("{field}{CUT_DEFECT}{max} characters"));
            }
        }
    }
    Some(RcaSubmit {
        markdown: markdown.to_string(),
        verdict,
        timeline,
        defects,
    })
}

/// `true` when it cut; the tool schema's limits are not trusted.
fn cut_to(s: &mut String, max: usize) -> bool {
    match s.char_indices().nth(max) {
        Some((end, _)) => {
            s.truncate(end);
            true
        }
        None => false,
    }
}

/// Where a verdict field was found.
enum Found<T> {
    InVerdict(T),
    TopLevel(T),
    /// Present in the verdict but invalid, and not valid at the top level.
    Invalid,
    Missing,
}

/// Records each repair as it reads verdict fields.
struct VerdictReader<'a> {
    verdict: &'a Map<String, Value>,
    top: &'a Value,
    defects: &'a mut Vec<String>,
}

impl VerdictReader<'_> {
    fn present<'v>(map: Option<&'v Map<String, Value>>, key: &str) -> Option<&'v Value> {
        map?.get(key).filter(|v| !v.is_null())
    }

    /// The field from the verdict, else from the top level; records a hoist.
    fn find<T>(&mut self, key: &str, parse: impl Fn(&Value) -> Option<T>) -> Found<T> {
        let in_verdict = Self::present(Some(self.verdict), key);
        if let Some(t) = in_verdict.and_then(&parse) {
            return Found::InVerdict(t);
        }
        if let Some(t) = Self::present(self.top.as_object(), key).and_then(&parse) {
            self.defects
                .push(format!("verdict.{key}: taken from top level"));
            return Found::TopLevel(t);
        }
        if in_verdict.is_some() {
            Found::Invalid
        } else {
            Found::Missing
        }
    }

    fn required<T: DeserializeOwned>(&mut self, key: &str, default: T, used: &str) -> T {
        match self.find(key, |v| T::deserialize(v).ok()) {
            Found::InVerdict(t) | Found::TopLevel(t) => t,
            Found::Invalid => {
                self.defects
                    .push(format!("verdict.{key}: invalid, used {used}"));
                default
            }
            Found::Missing => {
                self.defects
                    .push(format!("verdict.{key}: missing, used {used}"));
                default
            }
        }
    }

    fn optional<T: DeserializeOwned>(&mut self, key: &str) -> Option<T> {
        match self.find(key, |v| T::deserialize(v).ok()) {
            Found::InVerdict(t) | Found::TopLevel(t) => Some(t),
            Found::Invalid => {
                self.defects
                    .push(format!("verdict.{key}: invalid, dropped"));
                None
            }
            Found::Missing => None,
        }
    }

    /// A list field; entries that do not parse are dropped one by one.
    fn list<T: DeserializeOwned>(&mut self, key: &str) -> Vec<T> {
        let entries = match self.find(key, |v| v.as_array().cloned()) {
            Found::InVerdict(a) | Found::TopLevel(a) => a,
            Found::Invalid => {
                self.defects
                    .push(format!("verdict.{key}: not a list, dropped"));
                return Vec::new();
            }
            Found::Missing => return Vec::new(),
        };
        let total = entries.len();
        let kept: Vec<T> = entries
            .iter()
            .filter_map(|e| T::deserialize(e).ok())
            .collect();
        if kept.len() < total {
            self.defects.push(format!(
                "verdict.{key}: {} invalid entries dropped",
                total - kept.len()
            ));
        }
        kept
    }
}

fn parse_verdict(input: &Value, defects: &mut Vec<String>) -> Option<SubmittedVerdict> {
    let raw = input.get("verdict").filter(|v| !v.is_null());
    // A model sometimes sends the object as a JSON string.
    let decoded = raw
        .and_then(Value::as_str)
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .filter(Value::is_object);
    if decoded.is_some() {
        defects.push("verdict: was a JSON string".to_string());
    }
    let empty = Map::new();
    let verdict = match (decoded.as_ref().or(raw), raw) {
        (Some(Value::Object(map)), _) => map,
        (_, Some(_)) => {
            defects.push("verdict: not an object".to_string());
            &empty
        }
        (_, None) => &empty,
    };
    let mut r = VerdictReader {
        verdict,
        top: input,
        defects,
    };

    let non_blank = |v: &Value| {
        v.as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
    };
    let probable_cause = match r.find("probable_cause", non_blank) {
        Found::InVerdict(c) | Found::TopLevel(c) => c,
        Found::Invalid | Found::Missing => {
            r.defects.push(if raw.is_some() {
                "verdict: no probable_cause".to_string()
            } else {
                "verdict: missing".to_string()
            });
            return None;
        }
    };
    Some(SubmittedVerdict {
        probable_cause,
        claimed_confidence: r.required("claimed_confidence", Confidence::Low, "low"),
        claimed_outcome: r.required("claimed_outcome", RcaOutcome::Inconclusive, "inconclusive"),
        suspect_change: r.optional("suspect_change"),
        impacted_services: r.list("impacted_services"),
        impact: r.optional("impact"),
        page_recommendation: r.required(
            "page_recommendation",
            PageRecommendation {
                action: PageAction::Page,
                severity_suggestion: None,
                reason: String::new(),
            },
            "page",
        ),
        proposed_actions: r.list("proposed_actions"),
        report_ref: r.required("report_ref", String::new(), "empty"),
        next_step: r.optional("next_step"),
        advice_cause_ids: advice_cause_ids(&mut r),
    })
}

/// All the ids or none: a list with one malformed entry binds no advice, so it pages.
fn advice_cause_ids(r: &mut VerdictReader<'_>) -> Vec<String> {
    let ids: Vec<String> = r.list("advice_cause_ids");
    let raw = VerdictReader::present(Some(r.verdict), "advice_cause_ids")
        .or_else(|| VerdictReader::present(r.top.as_object(), "advice_cause_ids"));
    let total = raw.and_then(Value::as_array).map_or(0, Vec::len);
    let mut seen = std::collections::HashSet::new();
    let valid = ids.len() == total
        && ids
            .iter()
            .all(|id| !id.trim().is_empty() && seen.insert(id));
    if !valid {
        r.defects
            .push("verdict.advice_cause_ids: malformed, advice not bound".to_string());
        return Vec::new();
    }
    ids
}

pub fn to_analysis_verdict(
    v: &SubmittedVerdict,
    grade: &ConfidenceGrade,
    evidence: &[EvidenceEntry],
) -> AnalysisVerdict {
    AnalysisVerdict {
        probable_cause: v.probable_cause.clone(),
        confidence: grade.band,
        suspect_change: v.suspect_change.as_ref().map(|c| SuspectChange {
            kind: c.kind,
            reference: c.reference.clone(),
            author: c.author.clone(),
            occurred_at: c.occurred_at,
        }),
        impacted_services: v.impacted_services.clone(),
        evidence: evidence
            .iter()
            .filter(|e| e.decisive)
            .take(MAX_VERDICT_EVIDENCE)
            .map(|e| EvidenceRef {
                number: e.number,
                label: evidence_label(e, e.citations.first()),
            })
            .collect(),
        page_recommendation: v.page_recommendation.clone(),
        proposed_actions: v.proposed_actions.clone(),
        report_ref: v.report_ref.clone(),
        next_step: v.next_step.clone(),
    }
}

/// The verdict on-call gets, and the agent's own when it differs. The cause and citations always
/// come from the graded causes, and advice not bound to them pages.
fn delivered_verdict(
    v: &SubmittedVerdict,
    grade: &ConfidenceGrade,
    evidence: &[EvidenceEntry],
    ledger: Option<&EvidenceLedger>,
    eligibility: &CauseEligibility,
) -> (AnalysisVerdict, Option<AnalysisVerdict>) {
    let agent = to_analysis_verdict(v, grade, evidence);
    let hypotheses = ledger.map(|l| l.hypotheses.as_slice()).unwrap_or_default();
    let graded = graded_causes(grade, hypotheses, eligibility);
    let cause_unknown = graded.is_empty() || outcome::is_cause_unknown(&v.probable_cause);
    let mut delivered = agent.clone();
    if cause_unknown {
        delivered.probable_cause = UNKNOWN_CAUSE.to_string();
    } else {
        delivered.probable_cause = graded
            .iter()
            .map(|h| h.statement.as_str())
            .collect::<Vec<_>>()
            .join("; ")
            .chars()
            .take(MAX_CAUSE_CHARS)
            .collect();
    }
    // A shared call is labelled by a graded cause's own observation, never another's.
    delivered.evidence = evidence
        .iter()
        .filter(|e| e.decisive)
        .filter_map(|e| {
            let citation = e.citations.iter().find(|c| {
                c.strength == Strength::Decisive && graded.iter().any(|h| h.id == c.hypothesis_id)
            })?;
            Some(EvidenceRef {
                number: e.number,
                label: evidence_label(e, Some(citation)),
            })
        })
        .take(MAX_VERDICT_EVIDENCE)
        .collect();
    if delivered.page_recommendation.action != PageAction::Page
        && (cause_unknown || !advice_bound(v, &graded, hypotheses, eligibility))
    {
        delivered.page_recommendation = PageRecommendation {
            action: PageAction::Page,
            severity_suggestion: None,
            reason: UNTIED_PAGE_REASON.to_string(),
        };
    }
    let agent = (agent != delivered).then_some(agent);
    (delivered, agent)
}

fn evidence_label(e: &EvidenceEntry, citation: Option<&Citation>) -> String {
    let place = e
        .link
        .streams
        .first()
        .map_or(e.target.as_str(), String::as_str);
    let observation: String = citation
        .map(|c| {
            c.observation
                .chars()
                .take(EVIDENCE_REF_OBSERVATION_CHARS)
                .collect()
        })
        .unwrap_or_default();
    format!("{} · {place} · {observation}", e.kind)
}

/// The causes the grade scored, never one the agent ruled out or a check failed.
fn graded_causes<'a>(
    grade: &ConfidenceGrade,
    hypotheses: &'a [Hypothesis],
    eligibility: &CauseEligibility,
) -> Vec<&'a Hypothesis> {
    let ids: Vec<&str> = if grade.causes.is_empty() {
        grade.subject_id.iter().map(String::as_str).collect()
    } else {
        grade
            .causes
            .iter()
            .map(|c| c.hypothesis_id.as_str())
            .collect()
    };
    ids.into_iter()
        .filter_map(|id| hypotheses.iter().find(|h| h.id == id))
        .filter(|h| h.status != HypothesisStatus::RuledOut && !eligibility.is_ineligible(&h.id))
        .collect()
}

/// Advice holds only when the agent names the causes it rests on: every graded cause, plus
/// at most eligible contributors, since one recovered root says nothing of another.
fn advice_bound(
    v: &SubmittedVerdict,
    graded: &[&Hypothesis],
    hypotheses: &[Hypothesis],
    eligibility: &CauseEligibility,
) -> bool {
    let allowed = |id: &str| {
        graded.iter().any(|h| h.id == id)
            || (eligibility.eligible_contributing.iter().any(|c| c == id)
                && hypotheses
                    .iter()
                    .any(|h| h.id == id && h.status == HypothesisStatus::Contributing))
    };
    let ids = &v.advice_cause_ids;
    graded
        .iter()
        .any(|h| h.status == HypothesisStatus::RootCause)
        && graded.iter().all(|h| ids.contains(&h.id))
        && ids.iter().all(|id| allowed(id))
}

/// The agent's claims, kept for metrics and display only; they never change the graded outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
pub struct VerdictClaims {
    pub confidence: Confidence,
    pub outcome: RcaOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suspect_change_state: Option<SuspectChangeState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RcaRunRecord {
    /// [RCA_RECORD_SCHEMA_VERSION].
    pub schema_version: u32,
    /// `None`: failed, cancelled, or a deadline turn with no submit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<AnalysisVerdict>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claims: Option<VerdictClaims>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub impact: Option<Impact>,
    /// After the outcome lowered it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grade: Option<ConfidenceGrade>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<RcaOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome_reason: Option<OutcomeReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claimed_outcome: Option<RcaOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer_deadline_need: Option<String>,
    #[serde(default)]
    pub ledger: EvidenceLedger,
    #[serde(default)]
    pub blind_spots: Vec<BlindSpot>,
    /// Records stored before `parse_submit` scaled `at` hold s or ms; read as µs.
    #[serde(default, deserialize_with = "deserialize_timeline")]
    pub timeline: Vec<TimelineEntry>,
    #[serde(default)]
    pub evidence: Vec<EvidenceEntry>,
    #[serde(default)]
    pub unverified: Vec<UnverifiedCitation>,
    #[serde(default)]
    pub leading_history: Vec<LeadingEntry>,
    /// Only the calls that evidence entries use, in number order.
    #[serde(default)]
    pub cited_calls: Vec<ToolCallRecord>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub steer_authors: BTreeMap<String, String>,
    /// Set when the server built the report because the agent submitted none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saved_by: Option<SavedBy>,
    /// `ledger` when the server filled the verdict of a markdown-only submit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict_source: Option<VerdictSource>,
    /// The agent's own verdict, kept for audit when the delivered one differs from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_verdict: Option<AnalysisVerdict>,
}

/// Why the server saved a report from the ledger.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SavedBy {
    /// The turn hit its time limit before it submitted.
    TurnTimeout,
    /// The turn ended cleanly without a submit.
    NoSubmit,
}

impl SavedBy {
    /// Stable wire value; the `saved_by` label of `rca_runs_saved_total`.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::TurnTimeout => "turn_timeout",
            Self::NoSubmit => "no_submit",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum VerdictSource {
    Agent,
    Ledger,
}

#[derive(Debug, Clone, Copy)]
pub struct RunEndInput<'a> {
    /// The last committed `submit_report`.
    pub submit: Option<&'a RcaSubmit>,
    pub calls: &'a [LedgerCall],
    pub tool_log: &'a [ToolCallRecord],
    /// Stage names ([RCA_STAGES]) that have a step.
    pub stages_run: &'a [String],
    pub ended_by: EndedBy,
    /// `true` for a run that ends `completed`; `false` for failed or cancelled.
    pub completed: bool,
    pub steer_authors: &'a BTreeMap<String, String>,
    /// Dates the rewrite of still-`testing` hypotheses.
    pub ended_at_us: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RunEndResult {
    pub record: RcaRunRecord,
    /// The graded verdict for the on-call ladder; same as `record.verdict`.
    pub verdict: Option<AnalysisVerdict>,
    pub counts: LedgerCounts,
    /// Timeline entries that show as Unverified.
    pub timeline_unverified: u32,
    /// Set only for a blocked outcome.
    pub summary_detail: Option<String>,
}

/// How the finalizer grades a run beyond [RunEndInput].
#[derive(Debug, Clone, Copy, Default)]
pub struct RunEndOptions {
    /// The run's check context; `None` grades without enforcing disproof checks.
    pub checks: Option<CheckContext>,
    /// Lowers the band before the outcome is derived, so band, outcome and verdict agree.
    pub max_band: Option<Confidence>,
}

/// One blind spot naming the stages with no step; `None` when all ran.
fn run_end_blind_spot(stages_run: &[String]) -> Option<BlindSpot> {
    let missing: Vec<&str> = RCA_STAGES
        .iter()
        .filter(|(name, _)| !stages_run.iter().any(|s| s == name))
        .map(|(_, label)| *label)
        .collect();
    if missing.is_empty() {
        return None;
    }
    let title = match missing.len() {
        1 => "1 stage did not run".to_string(),
        n => format!("{n} stages did not run"),
    };
    Some(BlindSpot {
        id: "run_end".to_string(),
        axis: BlindSpotAxis::Other,
        title,
        why: missing.join(", "),
        fix: BlindSpotFix::ResumeRun,
    })
}

/// "Needs: <title>" of the first blind spot with a fix, else "Needs input".
fn blocked_detail(blind_spots: &[BlindSpot]) -> String {
    match summary::needs_title(blind_spots) {
        Some(title) => format!("Needs: {title}"),
        None => "Needs input".to_string(),
    }
}

/// Build the ledger, grade verified evidence and derive the final outcome in precedence order.
pub fn record_run_end(input: &RunEndInput) -> RunEndResult {
    record_run_end_with(input, &GradeTrust::default())
}

pub fn record_run_end_with(input: &RunEndInput, trust: &GradeTrust) -> RunEndResult {
    record_run_end_checked(input, trust, &RunEndOptions::default())
}

/// [record_run_end_with] that enforces disproof checks and a band cap as `options` say.
pub fn record_run_end_checked(
    input: &RunEndInput,
    trust: &GradeTrust,
    options: &RunEndOptions,
) -> RunEndResult {
    let (ledger, mut blind_spots, counts) = build_ledger(input.calls, Some(input.ended_at_us));
    if !input.completed
        && let Some(spot) = run_end_blind_spot(input.stages_run)
    {
        blind_spots.push(spot);
    }
    let submit = input.submit.filter(|_| input.completed);
    let submitted = submit.and_then(|s| s.verdict.as_ref());
    let (evidence, unverified) = build_evidence(ledger.as_ref(), input.tool_log);

    let (grade, outcome, eligibility) = match submitted {
        Some(v) => {
            let eligibility = match (options.checks, ledger.as_ref()) {
                (Some(mut context), Some(l)) => {
                    context.symptom_onset_us = context
                        .symptom_onset_us
                        .or_else(|| v.impact.as_ref()?.window.map(|w| w.start));
                    eligibility::evaluate(l, input.tool_log, &context, trust)
                }
                _ => CauseEligibility::unchecked(ledger.as_ref()),
            };
            let mut grade = grade_confidence_checked(
                v,
                ledger.as_ref(),
                &blind_spots,
                input.tool_log,
                input.steer_authors,
                trust,
                &eligibility,
            );
            if let Some(max) = options.max_band {
                grade.band = min_band(grade.band, max);
            }
            let (outcome, reason) =
                derive_outcome(ledger.as_ref(), &grade, v, input.ended_by, &eligibility);
            apply_outcome(&mut grade, outcome, reason);
            (Some(grade), Some((outcome, reason)), Some(eligibility))
        }
        // A deadline turn with no report is blocked, with no verdict or band.
        None if input.completed && input.ended_by == EndedBy::AnswerDeadline => (
            None,
            Some((RcaOutcome::Blocked, OutcomeReason::AnswerDeadline)),
            None,
        ),
        None => (None, None, None),
    };

    let (verdict, agent_verdict) = match (submitted, grade.as_ref(), eligibility.as_ref()) {
        (Some(v), Some(g), Some(e)) => {
            let (delivered, agent) = delivered_verdict(v, g, &evidence, ledger.as_ref(), e);
            (Some(delivered), agent)
        }
        _ => (None, None),
    };
    let timeline = submit.map(|s| s.timeline.clone()).unwrap_or_default();
    let cited_calls: Vec<ToolCallRecord> = evidence
        .iter()
        .filter_map(|e| input.tool_log.iter().find(|r| r.call_id == e.call_id))
        .cloned()
        .collect();
    let timeline_unverified =
        summary::timeline_view(&timeline, &evidence, &unverified, &cited_calls)
            .iter()
            .filter(|t| t.status == TimelineView::Unverified)
            .count() as u32;
    let summary_detail = match outcome {
        Some((RcaOutcome::Blocked, _)) => Some(blocked_detail(&blind_spots)),
        _ => None,
    };
    let steer_authors: BTreeMap<String, String> = ledger
        .iter()
        .flat_map(|l| &l.hypotheses)
        .flat_map(|h| {
            h.lead_ids.iter().chain(
                h.history
                    .iter()
                    .filter_map(|change| change.trigger_steer_id.as_ref()),
            )
        })
        .filter_map(|id| input.steer_authors.get_key_value(id))
        .map(|(id, author)| (id.clone(), author.clone()))
        .collect();

    let record = RcaRunRecord {
        schema_version: RCA_RECORD_SCHEMA_VERSION,
        verdict: verdict.clone(),
        claims: submitted.map(|v| VerdictClaims {
            confidence: v.claimed_confidence,
            outcome: v.claimed_outcome,
            suspect_change_state: v.suspect_change.as_ref().map(|c| c.state),
        }),
        impact: submitted.and_then(|v| v.impact.clone()),
        grade,
        outcome: outcome.map(|(o, _)| o),
        outcome_reason: outcome.map(|(_, r)| r),
        claimed_outcome: submitted.map(|v| v.claimed_outcome),
        answer_deadline_need: None,
        ledger: ledger.unwrap_or_default(),
        blind_spots,
        timeline,
        evidence,
        unverified,
        leading_history: leading_history(input.calls),
        cited_calls,
        steer_authors,
        saved_by: None,
        verdict_source: None,
        agent_verdict,
    };
    RunEndResult {
        record,
        verdict,
        counts,
        timeline_unverified,
        summary_detail,
    }
}

/// [RcaRunRecord]'s read rule for a stored `result` served as raw JSON; nothing is written back.
pub fn result_timeline_in_micros(result: &mut Value) {
    let Some(slot) = result.get_mut("timeline") else {
        return;
    };
    if let Ok(entries) = Vec::<TimelineEntry>::deserialize(&*slot)
        && let Ok(scaled) = serde_json::to_value(timeline_in_micros(entries))
    {
        *slot = scaled;
    }
}

/// Agents send `at` in s, ms, µs or ns; `None` when it cannot be a time after 1971.
fn with_micros_at(mut entry: TimelineEntry) -> Option<TimelineEntry> {
    let at = (entry.at_us > 0)
        .then(|| crate::utils::time::try_parse_i64_to_timestamp_micros(entry.at_us))
        .flatten()
        .filter(|us| *us > crate::utils::time::BASE_TIME.timestamp_micros());
    match at {
        Some(us) => {
            entry.at_us = us;
            Some(entry)
        }
        None => {
            log::debug!(
                "[RCA] timeline entry dropped: at {} is not a time",
                entry.at_us
            );
            None
        }
    }
}

fn timeline_in_micros(entries: Vec<TimelineEntry>) -> Vec<TimelineEntry> {
    entries.into_iter().filter_map(with_micros_at).collect()
}

fn deserialize_timeline<'de, D>(deserializer: D) -> Result<Vec<TimelineEntry>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Vec::<TimelineEntry>::deserialize(deserializer).map(timeline_in_micros)
}

/// Builders shared by the ledger, evidence, outcome, summary and grade tests.
#[cfg(test)]
pub(crate) mod fixtures {
    use serde_json::{Value, json};

    use super::*;
    use crate::meta::oncall::{
        agent::PageAction,
        confidence::{signal_class, stream_type},
    };

    /// One `record_hypothesis` call; `at_us` is `seq` seconds.
    pub(crate) fn hyp(seq: i64, id: &str, status: &str, evidence: Vec<Value>) -> LedgerCall {
        hyp_input(
            seq,
            json!({
                "id": id,
                "statement": format!("{id} statement"),
                "status": status,
                "reason": format!("{id} reason"),
                "evidence": evidence,
            }),
        )
    }

    pub(crate) fn hyp_input(seq: i64, input: Value) -> LedgerCall {
        LedgerCall {
            seq,
            at_us: seq * 1_000_000,
            tool: LedgerTool::Hypothesis,
            input,
        }
    }

    /// One evidence item; the observation is `<id> obs`.
    pub(crate) fn item(id: &str, tool: &str, query: &str, polarity: &str, strength: &str) -> Value {
        json!({
            "id": id,
            "tool": tool,
            "query": query,
            "polarity": polarity,
            "strength": strength,
            "observation": format!("{id} obs"),
        })
    }

    /// One evidence item that cites call `call_id` by its ref.
    pub(crate) fn cited(id: &str, tool: &str, call_id: &str, polarity: &str) -> Value {
        json!({
            "id": id,
            "tool": tool,
            "ref": crate::meta::oncall::confidence::call_ref(call_id),
            "polarity": polarity,
            "strength": "decisive",
            "observation": format!("{id} obs"),
        })
    }

    pub(crate) fn spot(seq: i64, id: &str, axis: &str, fix: &str, title: &str) -> LedgerCall {
        LedgerCall {
            seq,
            at_us: seq * 1_000_000,
            tool: LedgerTool::BlindSpot,
            input: json!({"id": id, "axis": axis, "title": title, "why": "why", "fix": fix}),
        }
    }

    /// A tool log record with the signal and target derived from `input`, as the decoder does.
    pub(crate) fn rec(
        call_id: &str,
        tool: &str,
        key_arg: &str,
        input: Value,
        started_at_us: i64,
        success: bool,
    ) -> ToolCallRecord {
        ToolCallRecord {
            call_id: call_id.into(),
            tool: tool.into(),
            key_arg: key_arg.into(),
            stream_type: stream_type(tool, &input),
            success,
            result_count: None,
            started_at_us,
            duration_ms: 12,
            error_type: (!success).then(|| "http_403".to_string()),
            signal: signal_class(tool, &input),
            target: evidence_target(tool, &input),
            observed: None,
            change_rows: None,
            result_summary: format!("{call_id} summary"),
            inner_tools: Vec::new(),
            coverage: None,
        }
    }

    /// The end of a fixture run, after every fixture call; microseconds.
    pub(crate) const RUN_END_US: i64 = 3_600_000_000;
    pub(crate) const PROM: &str = "PrometheusRangeQuery";
    pub(crate) const TRACES: &str = "GetLatestTraces";
    pub(crate) const SQL: &str = "SearchSQL";
    pub(crate) const BASH: &str = "bash";

    pub(crate) fn prom(call_id: &str, query: &str, started: i64) -> ToolCallRecord {
        rec(call_id, PROM, query, json!({"query": query}), started, true)
    }

    pub(crate) fn traces(call_id: &str, filter: &str, started: i64) -> ToolCallRecord {
        rec(
            call_id,
            TRACES,
            filter,
            json!({"stream_name": "default", "filter": filter}),
            started,
            true,
        )
    }

    pub(crate) fn logs(call_id: &str, sql: &str, started: i64) -> ToolCallRecord {
        rec(
            call_id,
            SQL,
            sql,
            json!({"type": "logs", "request_body": {"query": {"sql": sql}}}),
            started,
            true,
        )
    }

    pub(crate) fn shell(
        call_id: &str,
        command: &str,
        started: i64,
        success: bool,
    ) -> ToolCallRecord {
        rec(
            call_id,
            BASH,
            command,
            json!({"command": command}),
            started,
            success,
        )
    }

    pub(crate) fn submitted(cause: &str, claimed: Confidence) -> SubmittedVerdict {
        SubmittedVerdict {
            probable_cause: cause.into(),
            claimed_confidence: claimed,
            claimed_outcome: RcaOutcome::RootCauseIdentified,
            suspect_change: None,
            impacted_services: vec![],
            impact: None,
            page_recommendation: PageRecommendation {
                action: PageAction::Page,
                severity_suggestion: None,
                reason: "page".into(),
            },
            proposed_actions: vec![],
            report_ref: "inc_1/rca/1".into(),
            next_step: None,
            advice_cause_ids: Vec::new(),
        }
    }

    pub(crate) fn submit(verdict: SubmittedVerdict, timeline: Vec<TimelineEntry>) -> RcaSubmit {
        RcaSubmit {
            markdown: "# RCA".into(),
            verdict: Some(verdict),
            timeline,
            defects: Vec::new(),
        }
    }

    pub(crate) fn suspect(state: SuspectChangeState) -> SubmittedSuspectChange {
        SubmittedSuspectChange {
            kind: ChangeKind::Deploy,
            reference: "PR #812".into(),
            author: Some("dana".into()),
            occurred_at: 1_000,
            state,
        }
    }

    pub(crate) fn ledger_of(calls: &[LedgerCall]) -> Option<EvidenceLedger> {
        build_ledger(calls, Some(RUN_END_US)).0
    }

    pub(crate) fn hypothesis<'a>(ledger: &'a EvidenceLedger, id: &str) -> &'a Hypothesis {
        ledger
            .hypotheses
            .iter()
            .find(|h| h.id == id)
            .unwrap_or_else(|| panic!("{id} is in the ledger"))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::meta::{
        alerts::priority::AlertPriority,
        oncall::{
            agent::{ActionKind, PageAction},
            confidence::grade_confidence,
        },
    };

    /// 2026-11-23T02:13:20Z in µs.
    const US: i64 = 1_795_400_000_000_000;

    /// Every field, as `submit_report` sends it.
    fn full_payload() -> serde_json::Value {
        json!({
            "markdown": "# RCA\n\nThe querier leaks file descriptors.\n",
            "verdict": {
                "probable_cause": "fd leak introduced by querier v0.14.2",
                "claimed_confidence": "medium",
                "claimed_outcome": "root_cause_identified",
                "suspect_change": {
                    "kind": "deploy",
                    "reference": "querier v0.14.2",
                    "author": "ana",
                    "occurred_at": 1_700_000_000_000_000_i64,
                    "state": "under_test"
                },
                "impacted_services": ["service=querier"],
                "impact": {
                    "summary": "5xx on search",
                    "peak": "12% errors",
                    "window": {"start": 1_700_000_000_000_000_i64, "end": 1_700_000_600_000_000_i64}
                },
                "page_recommendation": {
                    "action": "page",
                    "severity_suggestion": "P2",
                    "reason": "predicted FD exhaustion in ~22 min"
                },
                "proposed_actions": [
                    {"title": "Roll back the querier", "kind": "rollback", "detail": "to v0.14.1"}
                ],
                "report_ref": "inc_9/rca/1"
            },
            "timeline": [
                {"at": 1_700_000_000_000_000_i64, "text": "querier v0.14.2 rolled out",
                 "status": "confirmed", "evidence_ids": ["e1"]},
                {"at": 1_700_000_100_000_000_i64, "text": "fd count climbs",
                 "status": "likely", "evidence_ids": []},
                {"at": 1_700_000_200_000_000_i64, "text": "network flake",
                 "status": "refuted", "evidence_ids": ["e2", "e3"]}
            ]
        })
    }

    /// Every field of the payload reaches `RcaSubmit`.
    #[test]
    fn a_full_submit_payload_parses_every_field() {
        let mut payload = full_payload();
        payload["verdict"]["advice_cause_ids"] = json!(["h1", "h2"]);
        let submit = parse_submit(&payload).expect("a full payload parses");
        assert_eq!(
            submit.markdown,
            "# RCA\n\nThe querier leaks file descriptors.\n"
        );
        let verdict = submit.verdict.expect("the verdict parses");
        assert_eq!(
            verdict,
            SubmittedVerdict {
                probable_cause: "fd leak introduced by querier v0.14.2".into(),
                claimed_confidence: Confidence::Medium,
                claimed_outcome: RcaOutcome::RootCauseIdentified,
                suspect_change: Some(SubmittedSuspectChange {
                    kind: ChangeKind::Deploy,
                    reference: "querier v0.14.2".into(),
                    author: Some("ana".into()),
                    occurred_at: 1_700_000_000_000_000,
                    state: SuspectChangeState::UnderTest,
                }),
                impacted_services: vec!["service=querier".into()],
                impact: Some(Impact {
                    summary: "5xx on search".into(),
                    peak: Some("12% errors".into()),
                    window: Some(TimeWindow {
                        start: 1_700_000_000_000_000,
                        end: 1_700_000_600_000_000,
                    }),
                }),
                page_recommendation: PageRecommendation {
                    action: PageAction::Page,
                    severity_suggestion: Some(AlertPriority::P2),
                    reason: "predicted FD exhaustion in ~22 min".into(),
                },
                proposed_actions: vec![ProposedAction {
                    title: "Roll back the querier".into(),
                    kind: ActionKind::Rollback,
                    detail: "to v0.14.1".into(),
                }],
                report_ref: "inc_9/rca/1".into(),
                next_step: None,
                advice_cause_ids: vec!["h1".into(), "h2".into()],
            }
        );
        assert_eq!(
            submit.timeline,
            vec![
                TimelineEntry {
                    at_us: 1_700_000_000_000_000,
                    text: "querier v0.14.2 rolled out".into(),
                    status: TimelineStatus::Confirmed,
                    evidence_ids: vec!["e1".into()],
                },
                TimelineEntry {
                    at_us: 1_700_000_100_000_000,
                    text: "fd count climbs".into(),
                    status: TimelineStatus::Likely,
                    evidence_ids: vec![],
                },
                TimelineEntry {
                    at_us: 1_700_000_200_000_000,
                    text: "network flake".into(),
                    status: TimelineStatus::Refuted,
                    evidence_ids: vec!["e2".into(), "e3".into()],
                },
            ]
        );
    }

    /// The next step reaches the graded verdict when sent; absent or malformed, the verdict stays.
    #[test]
    fn a_next_step_is_kept_when_sent_and_dropped_when_malformed() {
        let mut with_step = full_payload();
        with_step["verdict"]["next_step"] =
            json!({"action": "A1", "leads": ["B1", "B3"], "why": "errors began first"});
        let mut check_only = full_payload();
        check_only["verdict"]["next_step"] = json!({"leads": ["B2"], "why": "verify the deploy"});
        let mut malformed = full_payload();
        malformed["verdict"]["next_step"] = json!({"action": "A1", "leads": "B1", "why": "x"});
        let step = |action: Option<&str>, leads: &[&str], why: &str| SubmittedNextStep {
            action: action.map(str::to_string),
            leads: leads.iter().map(|l| l.to_string()).collect(),
            why: why.to_string(),
        };
        let cases = [
            (full_payload(), None, vec![]),
            (
                with_step,
                Some(step(Some("A1"), &["B1", "B3"], "errors began first")),
                vec![],
            ),
            (
                check_only,
                Some(step(None, &["B2"], "verify the deploy")),
                vec![],
            ),
            (malformed, None, vec!["verdict.next_step: invalid, dropped"]),
        ];
        for (payload, want, defects) in cases {
            let submit = parse_submit(&payload).unwrap();
            assert_eq!(submit.defects, defects);
            let verdict = submit.verdict.unwrap();
            let grade = grade_confidence(&verdict, None, &[], &[], &BTreeMap::new());
            assert_eq!(verdict.next_step, want);
            assert_eq!(to_analysis_verdict(&verdict, &grade, &[]).next_step, want);
        }
    }

    /// A stray `evidence_links` is ignored, at the top level and in the verdict.
    #[test]
    fn evidence_links_in_a_submit_are_ignored() {
        let mut payload = full_payload();
        payload["evidence_links"] = json!([{"label": "x", "url": "https://example.com"}]);
        payload["verdict"]["evidence_links"] =
            json!([{"label": "x", "url": "https://example.com"}]);
        let with_links = parse_submit(&payload).expect("parses with evidence_links");
        assert_eq!(with_links, parse_submit(&full_payload()).unwrap());
        assert!(with_links.verdict.is_some());
    }

    #[test]
    fn an_invalid_claimed_confidence_keeps_the_verdict_at_low() {
        let mut payload = full_payload();
        payload["verdict"]["claimed_confidence"] = json!("certain");
        let submit = parse_submit(&payload).expect("the report is kept");
        assert_eq!(
            submit.markdown,
            "# RCA\n\nThe querier leaks file descriptors.\n"
        );
        let verdict = submit.verdict.expect("the verdict is kept");
        assert_eq!(verdict.claimed_confidence, Confidence::Low);
        assert_eq!(
            verdict.probable_cause,
            "fd leak introduced by querier v0.14.2"
        );
        assert_eq!(
            submit.defects,
            ["verdict.claimed_confidence: invalid, used low"]
        );
        assert_eq!(submit.timeline.len(), 3);
    }

    /// A clean payload has no defects; `defects` is never serialized.
    #[test]
    fn a_clean_payload_has_no_defects() {
        let submit = parse_submit(&full_payload()).unwrap();
        assert!(submit.defects.is_empty(), "{:?}", submit.defects);
        let mut with_defects = submit.clone();
        with_defects.defects.push("x".into());
        assert!(
            serde_json::to_value(&with_defects)
                .unwrap()
                .get("defects")
                .is_none()
        );
    }

    fn s1_payload() -> serde_json::Value {
        json!({
            "report_ref": "3KlHVcu4eNrJQlXXtnDoxGa3Fij",
            "markdown": "# Incident Analysis Report\n\n## Subject Summary\n- **Subject**",
            "verdict": {
                "probable_cause": "checkout_p3s1 is returning HTTP 504 gateway timeouts because its upstream dependency payments-gateway fails to respond to POST /v1/charges within the 5000ms timeout.",
                "claimed_confidence": "medium",
                "claimed_outcome": "root_cause_identified",
                "impacted_services": ["team1/checkout_p3s1"],
                "impact": {
                    "summary": "checkout_p3s1 intermittently failed to complete charges: 14 of 40 requests (35%) returned 504 gateway timeouts from payments-gateway.",
                    "peak": "35% error rate (14/40 requests)",
                    "window": {"start": 1_792_125_018_548_309_i64, "end": 1_792_125_252_548_309_i64}
                },
                "page_recommendation": {
                    "action": "page",
                    "reason": "Intermittent 504 gateway timeouts are ongoing on checkout_p3s1 and the upstream payments-gateway requires investigation."
                },
                "proposed_actions": [
                    {"title": "Investigate payments-gateway upstream health", "kind": "runbook",
                     "detail": "Check payments-gateway latency, CPU/memory saturation, and recent deploys; its response to POST /v1/charges exceeds the 5000ms client timeout."},
                    {"title": "Confirm checkout gateway timeout is intended", "kind": "other",
                     "detail": "Verify the 5000ms checkout-to-gateway timeout is deliberate and consider a circuit-breaker/backoff while the upstream is degraded."}
                ]
            },
            "timeline": [
                {"at": 1_792_125_018_548_309_i64, "text": "First error log", "status": "confirmed", "evidence_ids": ["e1", "e2"]},
                {"at": 1_792_125_252_548_309_i64, "text": "Last of 14 error events", "status": "confirmed", "evidence_ids": ["e2", "e3"]},
                {"at": 1_792_125_258_724_170_i64, "text": "Alert fires", "status": "confirmed", "evidence_ids": []},
                {"at": 1_792_125_259_759_072_i64, "text": "Alert fires again", "status": "confirmed", "evidence_ids": []}
            ]
        })
    }

    /// Each lenient repair, as one table test.
    #[test]
    fn lenient_submit_repairs_are_listed() {
        let remove = |mut p: serde_json::Value, key: &str| {
            p["verdict"].as_object_mut().unwrap().remove(key);
            p
        };
        let set = |mut p: serde_json::Value, ptr: &str, v: serde_json::Value| {
            *p.pointer_mut(ptr).unwrap() = v;
            p
        };
        let mut as_string = full_payload();
        as_string["verdict"] = json!(as_string["verdict"].to_string());
        let no_verdict = {
            let mut p = full_payload();
            p.as_object_mut().unwrap().remove("verdict");
            p
        };
        let mut top_cause = remove(full_payload(), "probable_cause");
        top_cause["probable_cause"] = json!("cause from the top");

        // (case, payload, probable_cause or None, defects)
        let cases: Vec<(&str, serde_json::Value, Option<&str>, Vec<&str>)> = vec![
            (
                "S1: top-level report_ref hoisted",
                s1_payload(),
                Some(
                    "checkout_p3s1 is returning HTTP 504 gateway timeouts because its upstream dependency payments-gateway fails to respond to POST /v1/charges within the 5000ms timeout.",
                ),
                vec!["verdict.report_ref: taken from top level"],
            ),
            (
                "top-level probable_cause hoisted",
                top_cause,
                Some("cause from the top"),
                vec!["verdict.probable_cause: taken from top level"],
            ),
            (
                "missing claimed_outcome",
                remove(full_payload(), "claimed_outcome"),
                Some("fd leak introduced by querier v0.14.2"),
                vec!["verdict.claimed_outcome: missing, used inconclusive"],
            ),
            (
                "missing page_recommendation",
                remove(full_payload(), "page_recommendation"),
                Some("fd leak introduced by querier v0.14.2"),
                vec!["verdict.page_recommendation: missing, used page"],
            ),
            (
                "missing report_ref",
                remove(full_payload(), "report_ref"),
                Some("fd leak introduced by querier v0.14.2"),
                vec!["verdict.report_ref: missing, used empty"],
            ),
            (
                "missing claimed_confidence",
                remove(full_payload(), "claimed_confidence"),
                Some("fd leak introduced by querier v0.14.2"),
                vec!["verdict.claimed_confidence: missing, used low"],
            ),
            (
                "no probable_cause",
                remove(full_payload(), "probable_cause"),
                None,
                vec!["verdict: no probable_cause"],
            ),
            (
                "blank probable_cause",
                set(full_payload(), "/verdict/probable_cause", json!("  ")),
                None,
                vec!["verdict: no probable_cause"],
            ),
            (
                "no verdict at all",
                no_verdict,
                None,
                vec!["verdict: missing"],
            ),
            (
                "verdict not an object",
                set(full_payload(), "/verdict", json!(42)),
                None,
                vec!["verdict: not an object", "verdict: no probable_cause"],
            ),
            (
                "JSON-string verdict",
                as_string,
                Some("fd leak introduced by querier v0.14.2"),
                vec!["verdict: was a JSON string"],
            ),
            (
                "invalid list entries dropped",
                set(
                    full_payload(),
                    "/verdict/proposed_actions",
                    json!([{"title": "ok", "kind": "rollback", "detail": "d"}, {"title": "bad", "kind": "rollback"}, 7]),
                ),
                Some("fd leak introduced by querier v0.14.2"),
                vec!["verdict.proposed_actions: 2 invalid entries dropped"],
            ),
            (
                "list that is not a list",
                set(
                    full_payload(),
                    "/verdict/impacted_services",
                    json!("service=querier"),
                ),
                Some("fd leak introduced by querier v0.14.2"),
                vec!["verdict.impacted_services: not a list, dropped"],
            ),
            (
                "invalid optional dropped",
                set(
                    full_payload(),
                    "/verdict/suspect_change",
                    json!({"kind": "rumour"}),
                ),
                Some("fd leak introduced by querier v0.14.2"),
                vec!["verdict.suspect_change: invalid, dropped"],
            ),
            (
                "invalid timeline entries dropped",
                set(
                    full_payload(),
                    "/timeline/1",
                    json!({"at": "noon", "text": "x", "status": "likely"}),
                ),
                Some("fd leak introduced by querier v0.14.2"),
                vec!["timeline: 1 invalid entries dropped"],
            ),
        ];
        for (case, payload, cause, defects) in cases {
            let submit =
                parse_submit(&payload).unwrap_or_else(|| panic!("{case}: the report is kept"));
            assert_eq!(
                submit.verdict.as_ref().map(|v| v.probable_cause.as_str()),
                cause,
                "{case}"
            );
            assert_eq!(submit.defects, defects, "{case}");
        }

        // The repaired values themselves.
        let s1 = parse_submit(&s1_payload()).unwrap();
        let v = s1.verdict.unwrap();
        assert_eq!(v.report_ref, "3KlHVcu4eNrJQlXXtnDoxGa3Fij");
        assert_eq!(
            (v.claimed_confidence, v.claimed_outcome),
            (Confidence::Medium, RcaOutcome::RootCauseIdentified)
        );
        assert_eq!(v.proposed_actions.len(), 2);
        assert_eq!(s1.timeline.len(), 4);

        let v = parse_submit(&remove(full_payload(), "claimed_outcome"))
            .unwrap()
            .verdict
            .unwrap();
        assert_eq!(v.claimed_outcome, RcaOutcome::Inconclusive);
        let v = parse_submit(&remove(full_payload(), "page_recommendation"))
            .unwrap()
            .verdict
            .unwrap();
        assert_eq!(
            v.page_recommendation,
            PageRecommendation {
                action: PageAction::Page,
                severity_suggestion: None,
                reason: String::new()
            }
        );
        let v = parse_submit(&remove(full_payload(), "report_ref"))
            .unwrap()
            .verdict
            .unwrap();
        assert_eq!(v.report_ref, "");
        let mut as_string = full_payload();
        as_string["verdict"] = json!(as_string["verdict"].to_string());
        assert_eq!(
            parse_submit(&as_string).unwrap().verdict,
            parse_submit(&full_payload()).unwrap().verdict
        );
        let v = parse_submit(&set(full_payload(), "/verdict/proposed_actions",
            json!([{"title": "ok", "kind": "rollback", "detail": "d"}, {"title": "bad", "kind": "rollback"}])))
            .unwrap().verdict.unwrap();
        assert_eq!(
            v.proposed_actions
                .iter()
                .map(|a| a.title.as_str())
                .collect::<Vec<_>>(),
            ["ok"]
        );
    }

    /// A submit without a non-blank `markdown` is no report.
    /// R9b: o2-ai's persisted submit parts; the stored input, never `repairs`, is what parses.
    #[test]
    fn persisted_submit_parts_parse_with_their_defects() {
        let parts: Map<String, Value> =
            serde_json::from_str(include_str!("testdata/submit_repairs.json")).unwrap();
        let input = |name: &str| parts[name]["state"]["input"].clone();
        for (name, defects) in [
            ("strict_valid", vec![]),
            ("string_verdict", vec!["verdict: was a JSON string"]),
            (
                "invalid_nested_cause_top_level_fallback",
                vec!["verdict.probable_cause: taken from top level"],
            ),
            (
                "whitespace_cause_top_level_fallback",
                vec!["verdict.probable_cause: taken from top level"],
            ),
            (
                "timeline_25_entries",
                vec!["timeline: 5 entries over 20 dropped"],
            ),
            (
                "missing_claimed_confidence",
                vec!["verdict.claimed_confidence: missing, used low"],
            ),
            ("markdown_only", vec!["verdict: missing"]),
        ] {
            let parsed = parse_submit(&input(name)).unwrap_or_else(|| panic!("{name}"));
            assert_eq!(parsed.defects, defects, "{name}");
            assert_eq!(parsed.verdict.is_none(), name == "markdown_only", "{name}");
        }
        let mut no_page = input("strict_valid");
        no_page["verdict"]
            .as_object_mut()
            .unwrap()
            .remove("page_recommendation");
        let parsed = parse_submit(&no_page).unwrap();
        assert_eq!(
            parsed.defects,
            ["verdict.page_recommendation: missing, used page"]
        );
        assert_eq!(
            parsed.verdict.unwrap().page_recommendation.action,
            PageAction::Page,
            "a missing page recommendation is the safe page"
        );
    }

    /// A repaired id list keeps none of its ids, so the advice it carries pages.
    #[test]
    fn malformed_advice_cause_ids_bind_nothing() {
        for ids in [
            json!(["h1", "h1"]),
            json!(["h1", 7]),
            json!(["h1", " "]),
            json!("h1"),
        ] {
            let mut payload = full_payload();
            payload["verdict"]["advice_cause_ids"] = ids.clone();
            let submit = parse_submit(&payload).unwrap();
            assert!(submit.verdict.unwrap().advice_cause_ids.is_empty(), "{ids}");
            assert!(
                submit
                    .defects
                    .iter()
                    .any(|d| d.starts_with("verdict.advice_cause_ids")),
                "{ids}"
            );
        }
    }

    #[test]
    fn a_blank_or_missing_markdown_is_no_submit() {
        for markdown in [json!(""), json!("  \n\t "), json!(null), json!(42)] {
            let mut payload = full_payload();
            payload["markdown"] = markdown.clone();
            assert_eq!(parse_submit(&payload), None, "markdown {markdown}");
        }
        let mut payload = full_payload();
        payload.as_object_mut().unwrap().remove("markdown");
        assert_eq!(parse_submit(&payload), None);
    }

    /// At most 20 timeline entries are kept, in order.
    #[test]
    fn a_timeline_over_twenty_entries_keeps_the_first_twenty() {
        let mut payload = full_payload();
        payload["timeline"] = (0..25)
            .map(|i| json!({"at": US + i, "text": format!("step {i}"), "status": "likely"}))
            .collect();
        let submit = parse_submit(&payload).unwrap();
        assert_eq!(submit.timeline.len(), MAX_TIMELINE_ENTRIES);
        assert_eq!(MAX_TIMELINE_ENTRIES, 20);
        assert_eq!(
            submit.timeline.iter().map(|e| e.at_us).collect::<Vec<_>>(),
            (0..20).map(|i| US + i).collect::<Vec<_>>()
        );
        assert_eq!(submit.defects, ["timeline: 5 entries over 20 dropped"]);
    }

    /// The UI read a seconds `at` as µs and showed 1970-01-01; submit and read both give µs.
    #[test]
    fn timeline_at_is_microseconds_on_submit_and_on_read() {
        let cases: [(&str, i64, Option<i64>); 6] = [
            ("seconds", US / 1_000_000, Some(US)),
            ("milliseconds", US / 1_000, Some(US)),
            ("microseconds", US, Some(US)),
            ("nanoseconds", US * 1_000, Some(US)),
            ("zero", 0, None),
            ("negative", -US, None),
        ];
        for (case, at, want) in cases {
            let mut payload = full_payload();
            payload["timeline"] = json!([{"at": at, "text": "x", "status": "likely"}]);
            let submit = parse_submit(&payload).unwrap();
            assert_eq!(submit.timeline.first().map(|e| e.at_us), want, "{case}");
            let dropped = want
                .is_none()
                .then_some("timeline: 1 invalid entries dropped");
            assert_eq!(
                submit.defects,
                dropped.into_iter().collect::<Vec<_>>(),
                "{case}"
            );
            let mut stored = json!({"schema_version": 1, "timeline": payload["timeline"]});
            let record: RcaRunRecord = serde_json::from_value(stored.clone()).unwrap();
            assert_eq!(
                record.timeline.first().map(|e| e.at_us),
                want,
                "{case}: record"
            );
            result_timeline_in_micros(&mut stored);
            assert_eq!(
                stored["timeline"][0]["at"].as_i64(),
                want,
                "{case}: raw result"
            );
        }
    }
    mod run_end_tests {
        use serde_json::{Value, json};

        use super::{fixtures::*, *};
        use crate::meta::{
            alerts::priority::AlertPriority,
            oncall::{
                agent::{
                    AnalysisState, AnalysisStatus, L0Mode, L0Modes, L0Policy, PageAction,
                    VerdictOutcome, apply_verdict,
                },
                confidence::{GradeReason, SignalClass, min_band},
            },
        };

        fn decisive(id: &str, tool: &str, q: &str) -> Value {
            item(id, tool, q, "supports", "decisive")
        }

        fn tool_log() -> Vec<ToolCallRecord> {
            vec![
                prom("m1", "pool_active", 1),
                traces("t1", "slow", 2),
                logs("l1", "SELECT * FROM app", 3),
            ]
        }

        fn h(seq: i64, id: &str, status: &str) -> LedgerCall {
            hyp(seq, id, status, vec![])
        }

        fn root_with_two_classes(seq: i64, id: &str, leads: &[&str]) -> LedgerCall {
            hyp_input(
                seq,
                json!({"id": id, "statement": format!("{id} statement"), "status": "root_cause", "reason": "r",
                   "lead_ids": leads,
                   "evidence": [decisive("e1", PROM, "pool_active"), decisive("e2", TRACES, "slow")]}),
            )
        }

        fn ruled_out_verified(seq: i64, id: &str) -> LedgerCall {
            hyp(
                seq,
                id,
                "ruled_out",
                vec![item(
                    "e3",
                    SQL,
                    "SELECT * FROM app",
                    "rules_out",
                    "supporting",
                )],
            )
        }

        fn with_metric(seq: i64, id: &str, status: &str, strength: &str) -> LedgerCall {
            hyp(
                seq,
                id,
                status,
                vec![item("e1", PROM, "pool_active", "supports", strength)],
            )
        }

        fn stages(n: usize) -> Vec<String> {
            RCA_STAGES
                .iter()
                .take(n)
                .map(|(s, _)| s.to_string())
                .collect()
        }

        struct Case {
            name: &'static str,
            calls: Vec<LedgerCall>,
            cause: Option<&'static str>,
            ended_by: EndedBy,
            completed: bool,
            graded: Option<Confidence>,
            outcome: Option<(RcaOutcome, OutcomeReason)>,
            shown: Option<Confidence>,
        }

        fn run(
            calls: &[LedgerCall],
            submit: Option<&RcaSubmit>,
            ended_by: EndedBy,
            completed: bool,
        ) -> RunEndResult {
            let log = tool_log();
            let stages = stages(if completed { 7 } else { 4 });
            record_run_end(&RunEndInput {
                submit,
                calls,
                tool_log: &log,
                stages_run: &stages,
                ended_by,
                completed,
                steer_authors: &BTreeMap::new(),
                ended_at_us: RUN_END_US,
            })
        }

        /// Outcome and band lowering as one table test through `record_run_end`.
        #[test]
        fn the_outcome_table() {
            use Confidence::*;
            use EndedBy::*;
            use OutcomeReason as R;
            use RcaOutcome as O;
            let named = Some("orders pool exhausted after PR #812");
            let cases = vec![
                Case {
                    name: "T1",
                    calls: vec![
                        root_with_two_classes(1, "h1", &[]),
                        h(2, "h2", "contributing"),
                        h(3, "h3", "symptom"),
                        ruled_out_verified(4, "h4"),
                        h(5, "h5", "ruled_out"),
                        h(6, "h6", "blocked"),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(High),
                    outcome: Some((O::RootCauseIdentified, R::RootCauseGraded)),
                    shown: Some(High),
                },
                Case {
                    name: "T2",
                    calls: vec![
                        root_with_two_classes(1, "h1", &["stg_arao"]),
                        h(2, "h2", "contributing"),
                        h(3, "h3", "symptom"),
                        ruled_out_verified(4, "h4"),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Medium),
                    outcome: Some((O::RootCauseIdentified, R::RootCauseGraded)),
                    shown: Some(Medium),
                },
                Case {
                    name: "T3",
                    calls: vec![
                        with_metric(1, "h1", "root_cause", "supporting"),
                        ruled_out_verified(2, "h2"),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Low),
                    outcome: Some((O::Inconclusive, R::CauseBelowMedium)),
                    shown: Some(Low),
                },
                Case {
                    name: "T4 two root causes, each graded",
                    calls: vec![
                        with_metric(1, "h1", "root_cause", "decisive"),
                        hyp(
                            2,
                            "h2",
                            "root_cause",
                            vec![decisive("e3", SQL, "SELECT * FROM app")],
                        ),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Medium),
                    outcome: Some((O::MultipleRootCauses, R::RootCausesGraded)),
                    shown: Some(Medium),
                },
                Case {
                    name: "T4 two root causes, one with no evidence",
                    calls: vec![
                        with_metric(1, "h1", "root_cause", "decisive"),
                        h(2, "h2", "root_cause"),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Low),
                    outcome: Some((O::Inconclusive, R::CauseBelowMedium)),
                    shown: Some(Low),
                },
                Case {
                    name: "T4 two root causes, one below medium",
                    calls: vec![
                        with_metric(1, "h1", "root_cause", "decisive"),
                        hyp(
                            2,
                            "h2",
                            "root_cause",
                            vec![item(
                                "e3",
                                SQL,
                                "SELECT * FROM app",
                                "supports",
                                "supporting",
                            )],
                        ),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Low),
                    outcome: Some((O::Inconclusive, R::CauseBelowMedium)),
                    shown: Some(Low),
                },
                Case {
                    name: "T5",
                    calls: vec![
                        with_metric(1, "h1", "contributing", "decisive"),
                        ruled_out_verified(2, "h2"),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Medium),
                    outcome: Some((O::ContributingFactor, R::ContributingGraded)),
                    shown: Some(Medium),
                },
                Case {
                    name: "T6",
                    calls: vec![
                        with_metric(1, "h1", "contributing", "supporting"),
                        h(2, "h2", "symptom"),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Low),
                    outcome: Some((O::Inconclusive, R::NoConfirmedCause)),
                    shown: Some(Low),
                },
                Case {
                    name: "T7",
                    calls: vec![
                        h(1, "h1", "blocked"),
                        with_metric(2, "h2", "contributing", "decisive"),
                        h(3, "h3", "symptom"),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Medium),
                    outcome: Some((O::Blocked, R::LeadingBlocked)),
                    shown: Some(Low),
                },
                Case {
                    name: "T8",
                    calls: vec![
                        h(1, "h1", "blocked"),
                        with_metric(2, "h2", "contributing", "decisive"),
                    ],
                    cause: named,
                    ended_by: AnswerDeadline,
                    completed: true,
                    graded: Some(Medium),
                    outcome: Some((O::Blocked, R::AnswerDeadline)),
                    shown: Some(Low),
                },
                Case {
                    name: "T9",
                    calls: vec![with_metric(1, "h1", "root_cause", "decisive")],
                    cause: named,
                    ended_by: AnswerDeadline,
                    completed: true,
                    graded: Some(Medium),
                    outcome: Some((O::Blocked, R::AnswerDeadline)),
                    shown: Some(Low),
                },
                Case {
                    name: "T10",
                    calls: vec![
                        h(1, "h1", "inconclusive"),
                        h(2, "h2", "inconclusive"),
                        h(3, "h3", "symptom"),
                        ruled_out_verified(4, "h4"),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Low),
                    outcome: Some((O::Inconclusive, R::NoConfirmedCause)),
                    shown: Some(Low),
                },
                Case {
                    name: "T11",
                    calls: vec![],
                    cause: Some("cause unknown"),
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Low),
                    outcome: Some((O::Inconclusive, R::NoHypothesis)),
                    shown: Some(Low),
                },
                Case {
                    name: "T12",
                    calls: vec![with_metric(1, "h1", "root_cause", "decisive")],
                    cause: Some("Cause unknown"),
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Low),
                    outcome: Some((O::Inconclusive, R::NoConfirmedCause)),
                    shown: Some(Low),
                },
                Case {
                    name: "T13",
                    calls: vec![
                        hyp_input(
                            1,
                            json!({"id": "h1", "statement": "s", "status": "likely", "reason": "r", "lead_ids": ["stg_arao"]}),
                        ),
                        ruled_out_verified(2, "h2"),
                    ],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Low),
                    outcome: Some((O::Inconclusive, R::NoConfirmedCause)),
                    shown: Some(Low),
                },
                Case {
                    name: "T14",
                    calls: vec![with_metric(1, "h1", "testing", "decisive")],
                    cause: named,
                    ended_by: Agent,
                    completed: true,
                    graded: Some(Low),
                    outcome: Some((O::Inconclusive, R::NoConfirmedCause)),
                    shown: Some(Low),
                },
                Case {
                    name: "T15",
                    calls: vec![
                        h(1, "h1", "testing"),
                        h(2, "h2", "untested"),
                        h(3, "h3", "symptom"),
                    ],
                    cause: None,
                    ended_by: Agent,
                    completed: false,
                    graded: None,
                    outcome: None,
                    shown: None,
                },
                Case {
                    name: "T16",
                    calls: vec![h(1, "h1", "blocked")],
                    cause: None,
                    ended_by: AnswerDeadline,
                    completed: true,
                    graded: None,
                    outcome: Some((O::Blocked, R::AnswerDeadline)),
                    shown: None,
                },
            ];
            for case in cases {
                let submit = case.cause.map(|c| submit(submitted(c, High), vec![]));
                let r = run(&case.calls, submit.as_ref(), case.ended_by, case.completed);
                let name = case.name;
                let rec = &r.record;
                assert_eq!(
                    rec.grade.as_ref().map(|g| min_band(g.claimed, g.graded)),
                    case.graded,
                    "{name}: graded before VE15"
                );
                assert_eq!(
                    rec.outcome.zip(rec.outcome_reason),
                    case.outcome,
                    "{name}: outcome"
                );
                assert_eq!(
                    rec.grade.as_ref().map(|g| g.band),
                    case.shown,
                    "{name}: band shown"
                );
                assert_eq!(
                    r.verdict.as_ref().map(|v| v.confidence),
                    case.shown,
                    "{name}: verdict band"
                );
                assert_eq!(rec.verdict, r.verdict, "{name}");
            }
        }

        #[test]
        fn outcome_table_details() {
            let named = submit(submitted("orders pool exhausted", Confidence::High), vec![]);
            let t2 = run(
                &[
                    root_with_two_classes(1, "h1", &["stg_arao"]),
                    ruled_out_verified(2, "h4"),
                ],
                Some(&named),
                EndedBy::Agent,
                true,
            );
            assert!(
                t2.record
                    .grade
                    .unwrap()
                    .reasons
                    .contains(&GradeReason::HumanLead)
            );

            let t14 = run(&[h(1, "h1", "testing")], Some(&named), EndedBy::Agent, true);
            assert_eq!(
                t14.record.ledger.hypotheses[0].status,
                HypothesisStatus::Untested
            );
            assert_eq!(t14.counts.left_testing, 1);

            let unknown = submit(submitted("cause unknown", Confidence::High), vec![]);
            let t11 = run(&[], Some(&unknown), EndedBy::Agent, true);
            assert!(
                t11.record
                    .grade
                    .unwrap()
                    .reasons
                    .contains(&GradeReason::NoLedger)
            );
        }

        #[test]
        fn a_cancelled_run_keeps_partial_results() {
            let calls = [
                with_metric(1, "h1", "testing", "decisive"),
                h(2, "h2", "untested"),
            ];
            let report = submit(submitted("x", Confidence::High), vec![]);
            let r = run(&calls, Some(&report), EndedBy::Agent, false);
            let rec = &r.record;
            assert_eq!(
                (rec.outcome, rec.grade.as_ref(), rec.verdict.as_ref()),
                (None, None, None)
            );
            assert_eq!((rec.claims, rec.claimed_outcome), (None, None));
            assert_eq!(rec.ledger.hypotheses.len(), 2);
            assert_eq!(rec.evidence.len(), 1);
            assert_eq!(r.summary_detail, None);
            assert_eq!(
                rec.blind_spots,
                vec![BlindSpot {
                    id: "run_end".into(),
                    axis: BlindSpotAxis::Other,
                    title: "3 stages did not run".into(),
                    why: "Log patterns, Metrics, Converge".into(),
                    fix: BlindSpotFix::ResumeRun,
                }]
            );
            let json = serde_json::to_value(rec).unwrap();
            assert_eq!(json["schema_version"], json!(1));
            assert!(json.get("outcome").is_none() && json.get("grade").is_none());

            let log = tool_log();
            let one = vec![
                "context".to_string(),
                "topology".into(),
                "changes".into(),
                "traces".into(),
                "log_patterns".into(),
                "metrics".into(),
            ];
            let r = record_run_end(&RunEndInput {
                submit: None,
                calls: &calls,
                tool_log: &log,
                stages_run: &one,
                ended_by: EndedBy::Agent,
                completed: false,
                steer_authors: &BTreeMap::new(),
                ended_at_us: RUN_END_US,
            });
            assert_eq!(r.record.blind_spots[0].title, "1 stage did not run");
            // All seven stages ran: no run_end blind spot; a completed run never gets one.
            let r = record_run_end(&RunEndInput {
                submit: None,
                calls: &calls,
                tool_log: &log,
                stages_run: &stages(7),
                ended_by: EndedBy::Agent,
                completed: false,
                steer_authors: &BTreeMap::new(),
                ended_at_us: RUN_END_US,
            });
            assert!(r.record.blind_spots.is_empty());
            let r = record_run_end(&RunEndInput {
                submit: Some(&report),
                calls: &calls,
                tool_log: &log,
                stages_run: &[],
                ended_by: EndedBy::Agent,
                completed: true,
                steer_authors: &BTreeMap::new(),
                ended_at_us: RUN_END_US,
            });
            assert!(r.record.blind_spots.iter().all(|b| b.id != "run_end"));
        }

        /// Old records keep reading after the ambiguous-cause rule went away.
        #[test]
        fn old_outcome_reasons_still_read() {
            let reason: OutcomeReason = serde_json::from_value(json!("ambiguous_cause")).unwrap();
            assert_eq!(reason, OutcomeReason::CauseBelowMedium);
            let outcome: RcaOutcome =
                serde_json::from_value(json!("multiple_root_causes")).unwrap();
            assert_eq!(outcome, RcaOutcome::MultipleRootCauses);
            assert_eq!(outcome.as_str(), "multiple_root_causes");
            assert_eq!(
                OutcomeReason::RootCausesGraded.as_str(),
                "root_causes_graded"
            );
        }

        /// The claimed outcome never changes the outcome or the band; it is stored.
        #[test]
        fn the_claimed_outcome_never_changes_the_outcome() {
            let calls = [h(1, "h1", "inconclusive"), h(2, "h2", "symptom")];
            for claimed in [
                RcaOutcome::RootCauseIdentified,
                RcaOutcome::MultipleRootCauses,
                RcaOutcome::ContributingFactor,
                RcaOutcome::Inconclusive,
                RcaOutcome::Blocked,
            ] {
                let mut v = submitted("orders pool", Confidence::High);
                v.claimed_outcome = claimed;
                let r = run(&calls, Some(&submit(v, vec![])), EndedBy::Agent, true);
                assert_eq!(
                    r.record.outcome,
                    Some(RcaOutcome::Inconclusive),
                    "{claimed}"
                );
                assert_eq!(
                    r.record.outcome_reason,
                    Some(OutcomeReason::NoConfirmedCause)
                );
                assert_eq!(r.record.grade.as_ref().unwrap().band, Confidence::Low);
                assert_eq!(r.record.claimed_outcome, Some(claimed));
                assert_eq!(r.record.claims.unwrap().outcome, claimed);
            }
        }

        /// The verdict carries the graded band, and the gate refuses a suppress at medium.
        #[test]
        fn the_graded_band_reaches_the_gate() {
            let mut v = submitted("orders pool exhausted", Confidence::High);
            v.page_recommendation.action = PageAction::Suppress;
            v.advice_cause_ids = vec!["h1".into()];
            let calls = [with_metric(1, "h1", "root_cause", "decisive")];
            let r = run(&calls, Some(&submit(v, vec![])), EndedBy::Agent, true);
            let verdict = r.verdict.clone().unwrap();
            assert_eq!(r.record.claims.unwrap().confidence, Confidence::High);
            assert_eq!(verdict.confidence, Confidence::Medium);
            assert_eq!(r.record.grade.as_ref().unwrap().band, Confidence::Medium);

            let policy = L0Policy {
                mode: L0Modes {
                    p1: L0Mode::Parallel,
                    p2: L0Mode::Gate,
                    p3: L0Mode::Gate,
                    p4: L0Mode::Only,
                },
                triage_budget_seconds: 90,
                allow_promotion: true,
                max_promotion_steps: 2,
                allow_downgrade: true,
                allow_suppress: true,
            };
            let state = |verdict| AnalysisState {
                status: AnalysisStatus::Complete,
                verdict: Some(verdict),
                grade: r.record.grade.clone(),
                requested_at: Some(0),
                completed_at: Some(1),
            };
            let outcome = apply_verdict(&policy, &state(verdict.clone()), AlertPriority::P3, 1);
            assert!(
                matches!(outcome, VerdictOutcome::Page { .. }),
                "{outcome:?}"
            );
            // The same verdict with the claimed band would have suppressed.
            let mut claimed = verdict;
            claimed.confidence = Confidence::High;
            assert_eq!(
                apply_verdict(&policy, &state(claimed), AlertPriority::P3, 1),
                VerdictOutcome::Suppress
            );
        }

        /// Up to five decisive entries in number order, labelled by code, no URL.
        #[test]
        fn the_verdict_carries_labelled_decisive_entries() {
            let obs = "o".repeat(200);
            let mut evidence: Vec<Value> = (1..=6)
                .map(|n| decisive(&format!("e{n}"), PROM, &format!("q{n}")))
                .collect();
            evidence.insert(
                0,
                item(
                    "e9",
                    SQL,
                    "SELECT * FROM \"checkout_api\"",
                    "supports",
                    "supporting",
                ),
            );
            evidence.push(item(
                "e8",
                SQL,
                "SELECT * FROM \"orders\"",
                "supports",
                "decisive",
            ));
            evidence[1]["observation"] = json!(obs);
            let calls = [hyp(1, "h1", "root_cause", evidence)];
            let mut log: Vec<ToolCallRecord> = (1..=6)
                .map(|n| prom(&format!("c{n}"), &format!("q{n}"), n))
                .collect();
            log.push(logs("c9", "SELECT * FROM \"checkout_api\"", 0));
            log.push(logs("c8", "SELECT * FROM \"orders\"", 9));
            let (ledger, ..) = build_ledger(&calls, Some(RUN_END_US));
            let (entries, _) = build_evidence(ledger.as_ref(), &log);
            let grade = crate::meta::oncall::confidence::grade_confidence(
                &submitted("x", Confidence::High),
                ledger.as_ref(),
                &[],
                &log,
                &BTreeMap::new(),
            );
            let verdict = to_analysis_verdict(&submitted("x", Confidence::High), &grade, &entries);
            let numbers: Vec<u32> = verdict.evidence.iter().map(|e| e.number).collect();
            assert_eq!(numbers, [2, 3, 4, 5, 6], "entry 1 is supporting only");
            assert_eq!(
                verdict.evidence[0].label,
                format!("PromQL · metrics · {}", "o".repeat(120))
            );
            assert_eq!(verdict.evidence[1].label, "PromQL · metrics · e2 obs");
            assert_eq!(entries[7].kind, "SQL");
            let sql_entry =
                to_analysis_verdict(&submitted("x", Confidence::High), &grade, &entries[7..]);
            assert_eq!(sql_entry.evidence[0].label, "SQL · orders · e8 obs");
            assert!(!serde_json::to_string(&verdict).unwrap().contains("http"));
        }

        /// A confirmed entry with any id that did not verify shows Unverified, and is counted.
        #[test]
        fn unverified_timeline_entries_are_counted() {
            let calls = [hyp(
                1,
                "h1",
                "root_cause",
                vec![
                    decisive("e1", PROM, "pool_active"),
                    decisive("e9", PROM, "never"),
                ],
            )];
            let timeline = vec![
                TimelineEntry {
                    at_us: 30,
                    text: "c".into(),
                    status: TimelineStatus::Confirmed,
                    evidence_ids: vec!["e9".into()],
                },
                TimelineEntry {
                    at_us: 10,
                    text: "a".into(),
                    status: TimelineStatus::Confirmed,
                    evidence_ids: vec!["e9".into(), "e1".into()],
                },
                TimelineEntry {
                    at_us: 20,
                    text: "b".into(),
                    status: TimelineStatus::Refuted,
                    evidence_ids: vec![],
                },
                TimelineEntry {
                    at_us: 40,
                    text: "d".into(),
                    status: TimelineStatus::Likely,
                    evidence_ids: vec![],
                },
            ];
            let r = run(
                &calls,
                Some(&submit(submitted("x", Confidence::High), timeline)),
                EndedBy::Agent,
                true,
            );
            assert_eq!(r.timeline_unverified, 3);
            let view = summary_from_record(
                "r1",
                crate::meta::alerts::rca_runs::RunState::Completed,
                "v".into(),
                &r.record,
            );
            let shown: Vec<(&str, TimelineView, Vec<u32>)> = view
                .timeline
                .iter()
                .map(|t| (t.text.as_str(), t.status, t.evidence_numbers.clone()))
                .collect();
            assert_eq!(
                shown,
                vec![
                    ("a", TimelineView::Unverified, vec![1]),
                    ("b", TimelineView::Unverified, vec![]),
                    ("c", TimelineView::Unverified, vec![]),
                    ("d", TimelineView::Likely, vec![]),
                ]
            );
        }

        /// The list detail of a blocked run; none otherwise.
        #[test]
        fn blocked_runs_carry_a_detail() {
            let named = submit(submitted("x", Confidence::High), vec![]);
            let blocked = |spots: Vec<LedgerCall>| {
                let mut calls = vec![h(1, "h1", "blocked")];
                calls.extend(spots);
                run(&calls, Some(&named), EndedBy::Agent, true).summary_detail
            };
            assert_eq!(
                blocked(vec![
                    spot(2, "b1", "logs", "none", "No fix"),
                    spot(3, "b2", "change", "connect_toolset", "Change history")
                ]),
                Some("Needs: Change history".to_string())
            );
            assert_eq!(
                blocked(vec![spot(2, "b1", "logs", "none", "No fix")]),
                Some("Needs input".to_string())
            );
            assert_eq!(
                run(
                    &[h(1, "h1", "blocked")],
                    None,
                    EndedBy::AnswerDeadline,
                    true
                )
                .summary_detail,
                Some("Needs input".to_string())
            );
            // Root cause identified: no detail.
            let b = run(
                &[
                    root_with_two_classes(1, "h1", &[]),
                    ruled_out_verified(2, "h2"),
                ],
                Some(&named),
                EndedBy::Agent,
                true,
            );
            assert_eq!(b.record.outcome, Some(RcaOutcome::RootCauseIdentified));
            assert_eq!(b.summary_detail, None);
        }

        /// `call` with each check recorded as `result`, citing its own e1.
        fn checked_as(mut call: LedgerCall, results: [&str; 4]) -> LedgerCall {
            let names = ["temporal_precedence", "path", "amplifier", "silence"];
            call.input["checks"] = names
                .iter()
                .zip(results)
                .map(|(check, result)| json!({"check": check, "result": result, "evidence_ids": ["e1"]}))
                .collect();
            call
        }

        const PASS: [&str; 4] = ["pass", "pass", "pass", "n_a"];
        const PATH_FAILS: [&str; 4] = ["pass", "fail", "pass", "n_a"];

        /// [tool_log] with every read marked complete by the server over the whole run.
        fn checked_log() -> Vec<ToolCallRecord> {
            let mut log = tool_log();
            for record in &mut log {
                record.coverage = Some(CallCoverage {
                    is_partial: Some(false),
                    effective_window: Some(TimeWindow {
                        start: 0,
                        end: RUN_END_US,
                    }),
                    ..Default::default()
                });
            }
            log
        }

        fn checked_run(
            calls: &[LedgerCall],
            submit: &RcaSubmit,
            max_band: Option<Confidence>,
        ) -> RunEndResult {
            let log = checked_log();
            record_run_end_checked(
                &RunEndInput {
                    submit: Some(submit),
                    calls,
                    tool_log: &log,
                    stages_run: &stages(7),
                    ended_by: EndedBy::Agent,
                    completed: true,
                    steer_authors: &BTreeMap::new(),
                    ended_at_us: RUN_END_US,
                },
                &GradeTrust::default(),
                &RunEndOptions {
                    checks: Some(CheckContext::default()),
                    max_band,
                },
            )
        }

        #[test]
        fn only_causes_that_survive_their_checks_set_the_outcome() {
            use OutcomeReason::*;
            use RcaOutcome::*;
            let root = |seq, id, results| checked_as(root_with_two_classes(seq, id, &[]), results);
            let metric = |seq, id, status, results| {
                checked_as(with_metric(seq, id, status, "decisive"), results)
            };
            let cases = [
                (
                    "every check passed",
                    vec![root(1, "h1", PASS), ruled_out_verified(2, "h2")],
                    (RootCauseIdentified, RootCauseGraded),
                    Confidence::High,
                ),
                (
                    "the only root failed",
                    vec![root(1, "h1", PATH_FAILS), ruled_out_verified(2, "h2")],
                    (Inconclusive, NoConfirmedCause),
                    Confidence::Low,
                ),
                (
                    "a failed root leaves the separate eligible one",
                    vec![
                        root(1, "h1", PATH_FAILS),
                        metric(2, "h3", "root_cause", PASS),
                    ],
                    (RootCauseIdentified, RootCauseGraded),
                    Confidence::Medium,
                ),
                (
                    "two eligible roots",
                    vec![root(1, "h1", PASS), metric(2, "h3", "root_cause", PASS)],
                    (MultipleRootCauses, RootCausesGraded),
                    Confidence::Medium,
                ),
                (
                    "contributing only",
                    vec![metric(1, "h1", "contributing", PASS)],
                    (ContributingFactor, ContributingGraded),
                    Confidence::Medium,
                ),
                (
                    "a failed contributing cause",
                    vec![metric(1, "h1", "contributing", PATH_FAILS)],
                    (Inconclusive, NoConfirmedCause),
                    Confidence::Low,
                ),
            ];
            for (name, calls, outcome, band) in cases {
                let report = submit(submitted("orders pool", Confidence::High), vec![]);
                let r = checked_run(&calls, &report, None);
                assert_eq!(
                    (r.record.outcome, r.record.outcome_reason),
                    (Some(outcome.0), Some(outcome.1)),
                    "{name}"
                );
                assert_eq!(r.record.grade.unwrap().band, band, "{name}");
            }
        }

        #[test]
        fn a_band_cap_applies_before_the_outcome_and_the_verdict() {
            let calls = [
                checked_as(root_with_two_classes(1, "h1", &[]), PASS),
                ruled_out_verified(2, "h2"),
            ];
            let report = submit(submitted("orders pool", Confidence::High), vec![]);
            let r = checked_run(&calls, &report, Some(Confidence::Medium));
            let grade = r.record.grade.as_ref().unwrap();
            assert_eq!(
                (grade.claimed, grade.graded, grade.band),
                (Confidence::High, Confidence::High, Confidence::Medium)
            );
            assert_eq!(r.record.outcome, Some(RcaOutcome::RootCauseIdentified));
            assert_eq!(r.verdict.as_ref().unwrap().confidence, Confidence::Medium);
            assert_eq!(r.record.verdict, r.verdict);
            // A cap never raises: a low grade stays low and the outcome follows it.
            let low = [with_metric(1, "h1", "root_cause", "supporting")];
            let r = checked_run(&low, &report, Some(Confidence::Medium));
            assert_eq!(r.record.grade.unwrap().band, Confidence::Low);
            assert_eq!(r.record.outcome, Some(RcaOutcome::Inconclusive));
        }

        #[test]
        fn the_delivered_verdict_names_only_the_graded_cause() {
            let failed = checked_as(
                hyp(
                    1,
                    "h1",
                    "root_cause",
                    vec![decisive("e1", SQL, "SELECT * FROM app")],
                ),
                PATH_FAILS,
            );
            let calls = [
                failed,
                checked_as(root_with_two_classes(2, "h3", &[]), PASS),
                ruled_out_verified(3, "h2"),
            ];
            let mut agent = submitted("the app's own SQL is slow", Confidence::High);
            agent.page_recommendation.action = PageAction::Suppress;
            let r = checked_run(&calls, &submit(agent, vec![]), None);
            let grade = r.record.grade.as_ref().unwrap();
            assert_eq!(grade.subject_id.as_deref(), Some("h3"));
            assert_eq!(grade.band, Confidence::High);

            let delivered = r.verdict.as_ref().unwrap();
            assert_eq!(delivered.probable_cause, "h3 statement");
            assert_eq!(
                delivered.page_recommendation.action,
                PageAction::Page,
                "a suppress that may rest on the failed cause is not relayed"
            );
            let cited: Vec<&str> = delivered
                .evidence
                .iter()
                .map(|e| {
                    r.record
                        .evidence
                        .iter()
                        .find(|x| x.number == e.number)
                        .unwrap()
                })
                .map(|e| e.call_id.as_str())
                .collect();
            assert_eq!(cited, ["m1", "t1"], "never the failed cause's l1");
            assert_eq!(r.record.verdict, r.verdict);

            let original = r.record.agent_verdict.as_ref().unwrap();
            assert_eq!(original.probable_cause, "the app's own SQL is slow");
            assert_eq!(original.page_recommendation.action, PageAction::Suppress);

            // With no check failed, the cause still comes from the grade; bound advice stands.
            let calls = [
                checked_as(root_with_two_classes(1, "h1", &[]), PASS),
                ruled_out_verified(2, "h2"),
            ];
            let mut agent = submitted("orders pool", Confidence::High);
            agent.page_recommendation.action = PageAction::Suppress;
            agent.advice_cause_ids = vec!["h1".into()];
            let r = checked_run(&calls, &submit(agent, vec![]), None);
            let delivered = r.verdict.unwrap();
            assert_eq!(delivered.probable_cause, "h1 statement");
            assert_eq!(delivered.page_recommendation.action, PageAction::Suppress);
            assert_eq!(
                r.record.agent_verdict.unwrap().probable_cause,
                "orders pool"
            );
        }

        fn suppress_policy() -> L0Policy {
            L0Policy {
                mode: L0Modes {
                    p1: L0Mode::Parallel,
                    p2: L0Mode::Gate,
                    p3: L0Mode::Gate,
                    p4: L0Mode::Only,
                },
                triage_budget_seconds: 90,
                allow_promotion: true,
                max_promotion_steps: 2,
                allow_downgrade: true,
                allow_suppress: true,
            }
        }

        /// A high root, an eligible contributor and a verified ruled-out cause.
        fn root_and_contributor(ids: &[&str]) -> RunEndResult {
            let calls = [
                checked_as(root_with_two_classes(1, "h1", &[]), PASS),
                checked_as(with_metric(2, "h2", "contributing", "supporting"), PASS),
                ruled_out_verified(3, "h3"),
            ];
            let mut agent = submitted("orders pool exhausted", Confidence::High);
            agent.page_recommendation.action = PageAction::Suppress;
            agent.advice_cause_ids = ids.iter().map(|id| id.to_string()).collect();
            checked_run(&calls, &submit(agent, vec![]), None)
        }

        #[test]
        fn advice_naming_the_graded_root_suppresses_beside_a_contributor() {
            for ids in [&["h1"][..], &["h1", "h2"], &["h2", "h1"]] {
                let r = root_and_contributor(ids);
                let grade = r.record.grade.clone().unwrap();
                assert_eq!(grade.subject_id.as_deref(), Some("h1"), "{ids:?}");
                assert_eq!(grade.band, Confidence::High, "{ids:?}");
                let verdict = r.verdict.clone().unwrap();
                assert_eq!(
                    verdict.page_recommendation.action,
                    PageAction::Suppress,
                    "{ids:?}"
                );
                let state = AnalysisState {
                    status: AnalysisStatus::Complete,
                    verdict: Some(verdict),
                    grade: Some(grade),
                    requested_at: Some(0),
                    completed_at: Some(1),
                };
                assert_eq!(
                    apply_verdict(&suppress_policy(), &state, AlertPriority::P3, 1),
                    VerdictOutcome::Suppress,
                    "{ids:?}"
                );
            }
        }

        #[test]
        fn a_contributor_alone_cannot_quiet_a_page() {
            let calls = [checked_as(
                with_metric(1, "h1", "contributing", "supporting"),
                PASS,
            )];
            for action in [PageAction::Downgrade, PageAction::Suppress] {
                let mut agent = submitted("pool exhausted", Confidence::Medium);
                agent.page_recommendation.action = action;
                agent.advice_cause_ids = vec!["h1".into()];
                let r = checked_run(&calls, &submit(agent, vec![]), None);
                assert_eq!(r.record.grade.unwrap().subject_id.as_deref(), Some("h1"));
                assert_eq!(
                    r.verdict.unwrap().page_recommendation.action,
                    PageAction::Page
                );
            }
        }

        #[test]
        fn advice_must_name_every_graded_root() {
            let advise = |ids: &[&str]| {
                let calls = [
                    checked_as(root_with_two_classes(1, "h1", &[]), PASS),
                    checked_as(root_with_two_classes(2, "h2", &[]), PASS),
                    ruled_out_verified(3, "h3"),
                ];
                let mut agent = submitted("orders pool exhausted", Confidence::High);
                agent.page_recommendation.action = PageAction::Suppress;
                agent.advice_cause_ids = ids.iter().map(|id| id.to_string()).collect();
                checked_run(&calls, &submit(agent, vec![]), None)
            };
            for ids in [&["h1"][..], &["h2"]] {
                let r = advise(ids);
                assert_eq!(r.record.grade.as_ref().unwrap().causes.len(), 2);
                let delivered = r.verdict.unwrap();
                assert_eq!(
                    delivered.page_recommendation.action,
                    PageAction::Page,
                    "one recovered root says nothing of the other: {ids:?}"
                );
                assert_eq!(
                    delivered.page_recommendation.reason, UNTIED_PAGE_REASON,
                    "{ids:?}"
                );
            }
            let r = advise(&["h2", "h1"]);
            assert_eq!(
                r.verdict.unwrap().page_recommendation.action,
                PageAction::Suppress
            );
        }

        #[test]
        fn advice_not_bound_to_the_graded_root_pages() {
            let cases: [(&str, &[&str]); 5] = [
                ("no ids, an older agent", &[]),
                ("the ruled-out cause", &["h3"]),
                ("the root and the ruled-out cause", &["h1", "h3"]),
                ("the contributor without the root", &["h2"]),
                ("an unknown id", &["h1", "h9"]),
            ];
            for (name, ids) in cases {
                let r = root_and_contributor(ids);
                assert_eq!(r.record.grade.as_ref().unwrap().band, Confidence::High);
                let delivered = r.verdict.unwrap();
                assert_eq!(delivered.probable_cause, "h1 statement", "{name}");
                assert_eq!(
                    delivered.page_recommendation,
                    PageRecommendation {
                        action: PageAction::Page,
                        severity_suggestion: None,
                        reason: UNTIED_PAGE_REASON.to_string(),
                    },
                    "{name}"
                );
                let agent = r.record.agent_verdict.unwrap();
                assert_eq!(
                    agent.page_recommendation.action,
                    PageAction::Suppress,
                    "{name}"
                );
            }
        }

        #[test]
        fn a_verdict_naming_a_cause_the_agent_ruled_out_delivers_the_graded_one_and_pages() {
            let named = |ids: &[&str]| {
                let mut ruled_out = hyp(
                    1,
                    "h1",
                    "ruled_out",
                    vec![
                        item("e4", PROM, "pool_active", "supports", "decisive"),
                        item("e3", SQL, "SELECT * FROM app", "rules_out", "supporting"),
                    ],
                );
                ruled_out.input["statement"] = json!("orders database connection pool exhausted");
                let mut graded = checked_as(root_with_two_classes(2, "h2", &[]), PASS);
                graded.input["statement"] = json!("payments cache eviction storm");
                let mut agent = submitted("Postgres exceeded its client limit", Confidence::High);
                agent.page_recommendation.action = PageAction::Suppress;
                agent.advice_cause_ids = ids.iter().map(|id| id.to_string()).collect();
                checked_run(&[ruled_out, graded], &submit(agent, vec![]), None)
            };
            let r = named(&["h1"]);
            let grade = r.record.grade.as_ref().unwrap();
            assert!(grade.disproof.iter().all(|n| !n.fails()), "no check failed");
            let delivered = r.verdict.as_ref().unwrap();
            assert_eq!(delivered.probable_cause, "payments cache eviction storm");
            assert_eq!(delivered.page_recommendation.action, PageAction::Page);
            assert!(
                delivered.evidence.iter().all(|e| r
                    .record
                    .evidence
                    .iter()
                    .any(|x| x.number == e.number
                        && x.citations.iter().any(|c| c.hypothesis_id == "h2"))),
                "only the graded cause's citations"
            );
            // m1 is cited by the ruled-out cause first; its label is the graded cause's.
            let m1 = r
                .record
                .evidence
                .iter()
                .find(|x| x.call_id == "m1")
                .unwrap();
            assert_eq!(m1.citations[0].hypothesis_id, "h1");
            let label = &delivered
                .evidence
                .iter()
                .find(|e| e.number == m1.number)
                .unwrap()
                .label;
            assert!(
                label.ends_with("e1 obs") && !label.contains("e4"),
                "{label}"
            );
            let original = r.record.agent_verdict.as_ref().unwrap();
            assert_eq!(
                original.probable_cause,
                "Postgres exceeded its client limit"
            );
            assert_eq!(original.page_recommendation.action, PageAction::Suppress);

            let delivered = named(&["h2"]).verdict.unwrap();
            assert_eq!(
                delivered.page_recommendation.action,
                PageAction::Suppress,
                "advice bound to the graded cause stands whatever its wording"
            );
        }

        #[test]
        fn every_cause_ruled_out_delivers_cause_unknown_and_a_page() {
            let calls = [checked_as(root_with_two_classes(1, "h1", &[]), PATH_FAILS)];
            let mut agent = submitted("orders pool", Confidence::High);
            agent.page_recommendation.action = PageAction::Suppress;
            let r = checked_run(&calls, &submit(agent, vec![]), None);
            let delivered = r.verdict.unwrap();
            assert_eq!(delivered.probable_cause, "cause unknown");
            assert_eq!(delivered.page_recommendation.action, PageAction::Page);
            assert!(delivered.evidence.is_empty());
        }

        #[test]
        fn a_failed_root_does_not_outrank_a_blocked_hypothesis() {
            use OutcomeReason::*;
            use RcaOutcome::*;
            let report = submit(submitted("orders pool", Confidence::High), vec![]);
            let blocked = || h(2, "h2", "blocked");
            let failed = || checked_as(root_with_two_classes(1, "h1", &[]), PATH_FAILS);
            let without = checked_run(&[blocked()], &report, None);
            let with = checked_run(&[failed(), blocked()], &report, None);
            assert_eq!(
                (without.record.outcome, without.record.outcome_reason),
                (Some(Blocked), Some(LeadingBlocked))
            );
            assert_eq!(
                (with.record.outcome, with.record.outcome_reason),
                (Some(Blocked), Some(LeadingBlocked)),
                "adding a failed root changes nothing"
            );
        }

        /// [RcaRunRecord] and its nested types as the last release wrote them: an older node
        /// must still read a record this one saves.
        #[derive(Debug, Deserialize)]
        #[allow(dead_code)]
        struct FrozenRecord {
            schema_version: u32,
            #[serde(default)]
            verdict: Option<AnalysisVerdict>,
            #[serde(default)]
            claims: Option<VerdictClaims>,
            #[serde(default)]
            impact: Option<Impact>,
            #[serde(default)]
            grade: Option<FrozenGrade>,
            #[serde(default)]
            outcome: Option<RcaOutcome>,
            #[serde(default)]
            outcome_reason: Option<OutcomeReason>,
            #[serde(default)]
            claimed_outcome: Option<RcaOutcome>,
            #[serde(default)]
            answer_deadline_need: Option<String>,
            #[serde(default)]
            ledger: FrozenLedger,
            #[serde(default)]
            blind_spots: Vec<BlindSpot>,
            #[serde(default)]
            timeline: Vec<TimelineEntry>,
            #[serde(default)]
            evidence: Vec<FrozenEvidenceEntry>,
            #[serde(default)]
            unverified: Vec<UnverifiedCitation>,
            #[serde(default)]
            leading_history: Vec<LeadingEntry>,
            #[serde(default)]
            cited_calls: Vec<FrozenCallRecord>,
            #[serde(default)]
            steer_authors: BTreeMap<String, String>,
        }

        #[derive(Debug, Deserialize)]
        #[allow(dead_code)]
        struct FrozenGrade {
            band: Confidence,
            claimed: Confidence,
            graded: Confidence,
            #[serde(default)]
            reasons: Vec<GradeReason>,
            #[serde(default)]
            decisive_classes: Vec<SignalClass>,
            #[serde(default)]
            ruled_out: Vec<String>,
            #[serde(default)]
            unverified: Vec<UnverifiedCitation>,
            #[serde(default)]
            subject_id: Option<String>,
            #[serde(default)]
            lead_author: Option<String>,
            #[serde(default)]
            causes: Vec<crate::meta::oncall::confidence::CauseGrade>,
        }

        #[derive(Debug, Default, Deserialize)]
        #[allow(dead_code)]
        struct FrozenLedger {
            #[serde(default)]
            hypotheses: Vec<FrozenHypothesis>,
            #[serde(default)]
            truncations: u32,
        }

        #[derive(Debug, Deserialize)]
        #[allow(dead_code)]
        struct FrozenHypothesis {
            id: String,
            statement: String,
            status: HypothesisStatus,
            reason: String,
            #[serde(default)]
            evidence: Vec<EvidenceItem>,
            first_seen_seq: i64,
            #[serde(default)]
            history: Vec<StatusChange>,
            #[serde(default)]
            checks: Option<Vec<FrozenCheck>>,
        }

        #[derive(Debug, Deserialize)]
        #[allow(dead_code)]
        struct FrozenCheck {
            check: DisproofCheckKind,
            result: DisproofCheckResult,
            #[serde(default)]
            evidence_ids: Vec<String>,
        }

        #[derive(Debug, Deserialize)]
        #[allow(dead_code)]
        struct FrozenEvidenceEntry {
            number: u32,
            ids: Vec<String>,
            call_id: String,
            kind: String,
            target: SignalClass,
            link: EvidenceTarget,
            result_summary: String,
            duration_ms: u64,
            #[serde(default)]
            coverage: Option<FrozenCoverage>,
            decisive: bool,
            citations: Vec<Citation>,
        }

        #[derive(Debug, Deserialize)]
        #[allow(dead_code)]
        struct FrozenCallRecord {
            call_id: String,
            tool: String,
            signal: SignalClass,
            #[serde(default)]
            coverage: Option<FrozenCoverage>,
        }

        #[derive(Debug, Deserialize)]
        #[allow(dead_code)]
        struct FrozenCoverage {
            #[serde(default)]
            requested_window: Option<coverage::RequestedWindow>,
            #[serde(default)]
            effective_window: Option<TimeWindow>,
            #[serde(default)]
            is_partial: Option<bool>,
            #[serde(default)]
            has_more: Option<bool>,
            #[serde(default)]
            next_after: Option<Value>,
            #[serde(default)]
            insufficient: Option<bool>,
            #[serde(default)]
            page_offset: Option<i64>,
            #[serde(default)]
            comparison: Option<ComparisonCitation>,
            #[serde(default)]
            proxy_metadata: bool,
        }

        /// A record with every field this release adds, nested ones included.
        fn record_with_new_fields() -> RcaRunRecord {
            let failed = checked_as(
                hyp(
                    1,
                    "h1",
                    "root_cause",
                    vec![decisive("e1", SQL, "SELECT * FROM app")],
                ),
                PATH_FAILS,
            );
            let mut calls = [
                failed,
                checked_as(root_with_two_classes(2, "h3", &[]), PASS),
            ];
            calls[1].input["checks"][1]["callees"] = json!(false);
            let mut agent = submitted("cause unknown", Confidence::Medium);
            agent.page_recommendation.action = PageAction::Suppress;
            let mut log = checked_log();
            log[0].coverage.as_mut().unwrap().downsample = Some(Downsample {
                function: "max".into(),
                bucket_us: Some(60_000_000),
                lossy: false,
            });
            log[0].coverage.as_mut().unwrap().series_omitted = 2;
            log[0].coverage.as_mut().unwrap().rows_cut = true;
            let mut r = record_run_end_checked(
                &RunEndInput {
                    submit: Some(&submit(agent, vec![])),
                    calls: &calls,
                    tool_log: &log,
                    stages_run: &stages(7),
                    ended_by: EndedBy::Agent,
                    completed: true,
                    steer_authors: &BTreeMap::new(),
                    ended_at_us: RUN_END_US,
                },
                &GradeTrust::default(),
                &RunEndOptions {
                    checks: Some(CheckContext::default()),
                    max_band: Some(Confidence::Medium),
                },
            );
            r.record.saved_by = Some(SavedBy::TurnTimeout);
            r.record.verdict_source = Some(VerdictSource::Ledger);
            r.record
        }

        #[test]
        fn a_saved_record_reads_on_an_older_node_and_an_old_one_reads_here() {
            let record = record_with_new_fields();
            let json = serde_json::to_value(&record).unwrap();
            for (path, value) in [
                ("/saved_by", json!("turn_timeout")),
                ("/verdict_source", json!("ledger")),
                (
                    "/agent_verdict/page_recommendation/action",
                    json!("suppress"),
                ),
                ("/grade/disproof/0/finding", json!("failed")),
                ("/ledger/hypotheses/1/checks/1/callees", json!(false)),
            ] {
                assert_eq!(json.pointer(path), Some(&value), "{path}");
            }
            let m1 = json["cited_calls"]
                .as_array()
                .unwrap()
                .iter()
                .find(|c| c["call_id"] == "m1")
                .unwrap();
            assert_eq!(m1["coverage"]["series_omitted"], 2);
            let old: FrozenRecord = serde_json::from_value(json.clone()).unwrap();
            assert_eq!(old.outcome, record.outcome);
            assert_eq!(old.grade.unwrap().band, record.grade.as_ref().unwrap().band);
            let back: RcaRunRecord = serde_json::from_value(json).unwrap();
            assert_eq!(back, record);

            let mut legacy = serde_json::to_value(&record).unwrap();
            let fields = legacy.as_object_mut().unwrap();
            for key in ["saved_by", "verdict_source", "agent_verdict"] {
                fields.remove(key);
            }
            let legacy: RcaRunRecord = serde_json::from_value(legacy).unwrap();
            assert_eq!(
                (legacy.saved_by, legacy.verdict_source, legacy.agent_verdict),
                (None, None, None)
            );
            assert_eq!(SavedBy::NoSubmit.as_str(), "no_submit");
        }

        /// A record the last release stored reads here and writes back byte for byte.
        #[test]
        fn a_stored_record_from_the_last_release_round_trips() {
            let stored: Value =
                serde_json::from_str(include_str!("testdata/record_last_release.json")).unwrap();
            let record: RcaRunRecord = serde_json::from_value(stored.clone()).unwrap();
            assert!(record.grade.as_ref().unwrap().disproof.is_empty());
            assert_eq!(serde_json::to_value(&record).unwrap(), stored);
            let _: FrozenRecord = serde_json::from_value(stored).unwrap();
        }

        /// The record round-trips and lists only cited calls.
        #[test]
        fn the_record_round_trips_with_cited_calls_only() {
            let calls = [with_metric(1, "h1", "root_cause", "decisive")];
            let r = run(
                &calls,
                Some(&submit(submitted("x", Confidence::High), vec![])),
                EndedBy::Agent,
                true,
            );
            assert_eq!(
                r.record
                    .cited_calls
                    .iter()
                    .map(|c| c.call_id.as_str())
                    .collect::<Vec<_>>(),
                ["m1"]
            );
            assert_eq!(r.record.cited_calls[0].signal, SignalClass::Metrics);
            let back: RcaRunRecord =
                serde_json::from_str(&serde_json::to_string(&r.record).unwrap()).unwrap();
            assert_eq!(back, r.record);
        }
    }
}
