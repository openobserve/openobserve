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

//! Which cause hypotheses survive their disproof checks. Grading, the outcome and a saved report
//! read this one answer.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use super::{
    DisproofCheck, DisproofCheckKind, DisproofCheckResult, EvidenceItem, EvidenceLedger,
    Hypothesis, HypothesisStatus,
    grading::{GradeTrust, is_runtime_read, reads_claim_scope},
};
use crate::meta::oncall::confidence::{CallLog, ToolCallRecord};

/// Every check a root or contributing cause needs.
pub const REQUIRED_CHECKS: [DisproofCheckKind; 4] = [
    DisproofCheckKind::TemporalPrecedence,
    DisproofCheckKind::Path,
    DisproofCheckKind::Amplifier,
    DisproofCheckKind::Silence,
];

const NOTE_STATEMENT_CHARS: usize = 80;

/// Words of a hypothesis that is about missing data, so `silence` applies to it.
const MISSING_DATA_WORDS: [&str; 12] = [
    "no data",
    "missing data",
    "data gap",
    "stopped emitting",
    "stopped reporting",
    "stopped sending",
    "stopped logging",
    "went silent",
    "silence",
    "absent",
    "no logs",
    "no metrics",
];

/// What the run knew when the checks were judged.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CheckContext {
    pub traces_absent: bool,
    pub service_graph_absent: bool,
    /// The symptom's first bad point, microseconds.
    pub symptom_onset_us: Option<i64>,
}

impl CheckContext {
    /// Reads `context_used.capabilities`; a capability the run was not told about is present.
    pub fn from_context_used(context_used: Option<&Value>) -> Self {
        let capabilities = context_used.and_then(|c| c.get("capabilities"));
        let absent = |key: &str| {
            capabilities
                .and_then(|c| c.get(key))
                .and_then(Value::as_bool)
                == Some(false)
        };
        Self {
            traces_absent: absent("traces"),
            service_graph_absent: absent("service_graph_edge_trend"),
            symptom_onset_us: None,
        }
    }
}

/// Why a check does not count as done.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DisproofFinding {
    /// The agent recorded `fail`: the cause is ruled out.
    Failed,
    Missing,
    Unchecked,
    /// A `pass` that cites no verified evidence item of the same hypothesis.
    UnsupportedPass,
    /// A `not_applicable` whose condition does not hold.
    InvalidNotApplicable,
    /// The onset gap is smaller than a downsampled bucket.
    CoarseOnset,
    /// A `silence` pass with no complete read of the claim's service that returned data at the
    /// cause's onset.
    LossyAbsence,
}

impl DisproofFinding {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Failed => "failed",
            Self::Missing => "missing",
            Self::Unchecked => "unchecked",
            Self::UnsupportedPass => "unsupported_pass",
            Self::InvalidNotApplicable => "invalid_not_applicable",
            Self::CoarseOnset => "coarse_onset",
            Self::LossyAbsence => "lossy_absence",
        }
    }
}

/// One check of one cause that failed or does not count.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DisproofNote {
    pub hypothesis_id: String,
    /// The hypothesis statement, cut to 80 characters.
    pub statement: String,
    pub check: DisproofCheckKind,
    pub finding: DisproofFinding,
}

impl DisproofNote {
    fn of(h: &Hypothesis, check: DisproofCheckKind, finding: DisproofFinding) -> Self {
        Self {
            hypothesis_id: h.id.clone(),
            statement: h.statement.chars().take(NOTE_STATEMENT_CHARS).collect(),
            check,
            finding,
        }
    }

    pub fn fails(&self) -> bool {
        self.finding == DisproofFinding::Failed
    }
}

/// The causes that survive their checks, in first-seen order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CauseEligibility {
    pub eligible_roots: Vec<String>,
    pub eligible_contributing: Vec<String>,
    /// The failed checks of ineligible causes.
    pub ineligible: Vec<DisproofNote>,
    /// Checks that do not count; each caps its cause at medium.
    pub capped: Vec<DisproofNote>,
}

impl CauseEligibility {
    /// Every root and contributing cause is eligible and uncapped: grading without the checks.
    pub fn unchecked(ledger: Option<&EvidenceLedger>) -> Self {
        let mut out = Self::default();
        for h in causes(ledger) {
            out.admit(h);
        }
        out
    }

    pub fn is_eligible(&self, id: &str) -> bool {
        self.eligible_roots
            .iter()
            .chain(&self.eligible_contributing)
            .any(|e| e == id)
    }

    pub fn is_ineligible(&self, id: &str) -> bool {
        self.ineligible.iter().any(|n| n.hypothesis_id == id)
    }

    pub fn is_capped(&self, id: &str) -> bool {
        self.capped.iter().any(|n| n.hypothesis_id == id)
    }

    /// The first check that ruled the cause out.
    pub fn failed_check(&self, id: &str) -> Option<DisproofCheckKind> {
        self.ineligible
            .iter()
            .find(|n| n.hypothesis_id == id)
            .map(|n| n.check)
    }

    fn admit(&mut self, h: &Hypothesis) {
        match h.status {
            HypothesisStatus::RootCause => self.eligible_roots.push(h.id.clone()),
            HypothesisStatus::Contributing => self.eligible_contributing.push(h.id.clone()),
            _ => {}
        }
    }
}

struct Judge<'a> {
    calls: &'a CallLog<'a>,
    context: &'a CheckContext,
    trust: &'a GradeTrust,
    symptom_onset: Option<i64>,
}

impl Judge<'_> {
    fn finding(&self, h: &Hypothesis, kind: DisproofCheckKind) -> Option<DisproofFinding> {
        let Some(check) = latest(h, kind) else {
            return Some(DisproofFinding::Missing);
        };
        if check.follows_fail && !self.fail_lifted(h, check) {
            return Some(DisproofFinding::Failed);
        }
        match check.result {
            DisproofCheckResult::Fail => Some(DisproofFinding::Failed),
            DisproofCheckResult::Unchecked => Some(DisproofFinding::Unchecked),
            DisproofCheckResult::Pass => self.pass_finding(h, check),
            DisproofCheckResult::NotApplicable => (!self.not_applicable_holds(h, kind))
                .then_some(DisproofFinding::InvalidNotApplicable),
        }
    }

    /// Only the latest pass after a fail can lift it, and only when that pass's evidence verifies.
    fn fail_lifted(&self, h: &Hypothesis, check: &DisproofCheck) -> bool {
        if check.result == DisproofCheckResult::Pass {
            return self.pass_finding(h, check).is_none();
        }
        let lifting = DisproofCheck {
            result: DisproofCheckResult::Pass,
            evidence_ids: check.lifted_by.clone(),
            ..check.clone()
        };
        self.pass_finding(h, &lifting).is_none()
    }

    fn pass_finding(&self, h: &Hypothesis, check: &DisproofCheck) -> Option<DisproofFinding> {
        let Some(records) = self.cited_records(h, check) else {
            return Some(DisproofFinding::UnsupportedPass);
        };
        match check.check {
            DisproofCheckKind::TemporalPrecedence => self
                .coarse_onset(h, &records)
                .then_some(DisproofFinding::CoarseOnset),
            DisproofCheckKind::Silence => (!records
                .iter()
                .any(|(item, record)| self.shows_presence(h, item, record)))
            .then_some(DisproofFinding::LossyAbsence),
            DisproofCheckKind::Path | DisproofCheckKind::Amplifier => None,
        }
    }

    /// `None` unless every cited id is this hypothesis' own item and verifies.
    fn cited_records<'r>(
        &'r self,
        h: &'r Hypothesis,
        check: &DisproofCheck,
    ) -> Option<Vec<(&'r EvidenceItem, &'r ToolCallRecord)>> {
        if check.evidence_ids.is_empty() {
            return None;
        }
        check
            .evidence_ids
            .iter()
            .map(|id| {
                let item = h.evidence.iter().find(|e| e.id == *id)?;
                Some((item, self.calls.verify(item).ok()?))
            })
            .collect()
    }

    /// Absence counts only from a complete read of the claim's own service whose values show data;
    /// a row count alone does not, since a scoped `COUNT(*)` of nothing is one row.
    fn shows_presence(&self, h: &Hypothesis, item: &EvidenceItem, record: &ToolCallRecord) -> bool {
        let window = record
            .coverage
            .as_ref()
            .filter(|c| c.is_complete())
            .and_then(|c| c.effective_window);
        let onset = h.onset_us.or(self.symptom_onset);
        let data = record
            .coverage
            .as_ref()
            .and_then(|c| c.data_shown)
            .unwrap_or(record.observed.is_some());
        is_runtime_read(record)
            && data
            && item
                .claim_scope
                .as_ref()
                .is_some_and(|scope| reads_claim_scope(scope, record, self.trust))
            && window.is_some_and(|w| onset.is_none_or(|at| w.start <= at && at <= w.end))
    }

    /// A bucket's time is its end, so precedence needs a gap of at least one bucket.
    fn coarse_onset(&self, h: &Hypothesis, records: &[(&EvidenceItem, &ToolCallRecord)]) -> bool {
        let Some(bucket) = records
            .iter()
            .filter_map(|(_, r)| r.coverage.as_ref()?.bucket_us())
            .max()
        else {
            return false;
        };
        match (h.onset_us, self.symptom_onset) {
            (Some(cause), Some(symptom)) => symptom.saturating_sub(cause) < bucket,
            _ => true,
        }
    }

    fn not_applicable_holds(&self, h: &Hypothesis, kind: DisproofCheckKind) -> bool {
        match kind {
            DisproofCheckKind::Path => {
                self.context.traces_absent && self.context.service_graph_absent
            }
            DisproofCheckKind::Silence => !about_missing_data(h),
            // Only a traced path known to have no callee leaves nothing to amplify.
            DisproofCheckKind::Amplifier => latest(h, DisproofCheckKind::Path).is_some_and(|c| {
                c.result == DisproofCheckResult::Pass
                    && c.callees == Some(false)
                    && self.pass_finding(h, c).is_none()
            }),
            DisproofCheckKind::TemporalPrecedence => false,
        }
    }
}

/// Judge every root and contributing cause's checks against the verified tool log.
pub fn evaluate(
    ledger: &EvidenceLedger,
    tool_log: &[ToolCallRecord],
    context: &CheckContext,
    trust: &GradeTrust,
) -> CauseEligibility {
    let calls = CallLog::new(tool_log);
    let symptom_onset = context.symptom_onset_us.or_else(|| {
        ledger
            .hypotheses
            .iter()
            .filter(|h| h.status == HypothesisStatus::Symptom)
            .filter_map(|h| h.onset_us)
            .min()
    });
    let judge = Judge {
        calls: &calls,
        context,
        trust,
        symptom_onset,
    };
    let mut out = CauseEligibility::default();
    for h in causes(Some(ledger)) {
        let notes: Vec<DisproofNote> = REQUIRED_CHECKS
            .iter()
            .filter_map(|&kind| judge.finding(h, kind).map(|f| DisproofNote::of(h, kind, f)))
            .collect();
        if notes.iter().any(DisproofNote::fails) {
            out.ineligible
                .extend(notes.into_iter().filter(DisproofNote::fails));
            continue;
        }
        out.admit(h);
        out.capped.extend(notes);
    }
    out
}

/// The check's name in report and card prose.
pub fn check_label(check: DisproofCheckKind) -> &'static str {
    match check {
        DisproofCheckKind::TemporalPrecedence => "temporal precedence",
        DisproofCheckKind::Path => "path",
        DisproofCheckKind::Amplifier => "amplifier",
        DisproofCheckKind::Silence => "silence",
    }
}

/// Root and contributing causes in first-seen order.
fn causes(ledger: Option<&EvidenceLedger>) -> Vec<&Hypothesis> {
    let mut causes: Vec<&Hypothesis> = ledger
        .map(|l| l.hypotheses.as_slice())
        .unwrap_or_default()
        .iter()
        .filter(|h| {
            matches!(
                h.status,
                HypothesisStatus::RootCause | HypothesisStatus::Contributing
            )
        })
        .collect();
    causes.sort_by_key(|h| h.first_seen_seq);
    causes
}

/// The latest record of `kind`; a later entry of the same call is the later record.
fn latest(h: &Hypothesis, kind: DisproofCheckKind) -> Option<&DisproofCheck> {
    h.checks.iter().flatten().rfind(|c| c.check == kind)
}

fn about_missing_data(h: &Hypothesis) -> bool {
    let text = format!(
        "{} {} {}",
        h.statement,
        h.reason,
        h.prediction.as_deref().unwrap_or_default()
    )
    .to_lowercase();
    MISSING_DATA_WORDS.iter().any(|w| text.contains(w))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::meta::oncall::{
        confidence::call_ref,
        rca_run::{
            CallCoverage, TimeWindow, call_coverage,
            coverage::Downsample,
            evidence_target,
            fixtures::{SQL, hyp_input, ledger_of, logs, prom, rec},
        },
    };

    const ALL_PASS: [(&str, &str); 4] = [
        ("temporal_precedence", "pass"),
        ("path", "pass"),
        ("amplifier", "pass"),
        ("silence", "pass"),
    ];

    fn ev(id: &str, call_id: &str, tool: &str) -> Value {
        json!({"id": id, "tool": tool, "ref": call_ref(call_id), "polarity": "supports",
            "strength": "decisive", "observation": format!("{id} obs"),
            "claim_scope": {"service": "app", "start_us": 0, "end_us": 3_600_000_000_i64}})
    }

    /// One recorded `record_hypothesis` input, the way the agent sends it.
    fn cause(id: &str, status: &str, checks: &[(&str, &str)], extra: Value) -> Value {
        let mut input = json!({
            "id": id,
            "statement": format!("{id} statement"),
            "status": status,
            "reason": format!("{id} reason"),
            "evidence": [ev("e1", "c1", "SearchSQL"), ev("e2", "c2", "PrometheusRangeQuery")],
            "checks": checks.iter().map(|(check, result)| {
                json!({"check": check, "result": result, "evidence_ids": ["e1"]})
            }).collect::<Vec<_>>(),
        });
        if let (Some(fields), Value::Object(extra)) = (input.as_object_mut(), extra) {
            fields.extend(extra);
        }
        input
    }

    /// A runtime read the server marked complete over `[0, 1h]` whose values show data.
    fn complete() -> Option<CallCoverage> {
        Some(CallCoverage {
            data_shown: Some(true),
            is_partial: Some(false),
            effective_window: Some(TimeWindow {
                start: 0,
                end: 3_600_000_000,
            }),
            ..Default::default()
        })
    }

    /// Reads of the `app` service that returned rows.
    fn log() -> Vec<ToolCallRecord> {
        let mut log = vec![
            logs("c1", "SELECT * FROM app WHERE service_name = 'app'", 1),
            prom("c2", "pool_active{service=\"app\"}", 2),
        ];
        for record in &mut log {
            record.coverage = complete();
            record.result_count = Some(3);
        }
        log
    }

    fn checks(entries: &[(&str, &str, &[&str])]) -> Value {
        entries
            .iter()
            .map(|(check, result, ids)| json!({"check": check, "result": result, "evidence_ids": ids}))
            .collect()
    }

    fn eligibility(
        inputs: Vec<Value>,
        log: &[ToolCallRecord],
        ctx: &CheckContext,
    ) -> CauseEligibility {
        let calls: Vec<_> = inputs
            .into_iter()
            .enumerate()
            .map(|(i, input)| hyp_input(i as i64 + 1, input))
            .collect();
        evaluate(
            &ledger_of(&calls).unwrap(),
            log,
            ctx,
            &GradeTrust::default(),
        )
    }

    fn one(checks: &[(&str, &str)], extra: Value) -> CauseEligibility {
        eligibility(
            vec![cause("h1", "root_cause", checks, extra)],
            &log(),
            &CheckContext::default(),
        )
    }

    fn with(check: &str, result: &'static str) -> Vec<(&'static str, &'static str)> {
        ALL_PASS
            .iter()
            .map(|&(c, r)| if c == check { (c, result) } else { (c, r) })
            .collect()
    }

    fn findings(e: &CauseEligibility) -> Vec<(DisproofCheckKind, DisproofFinding)> {
        e.ineligible
            .iter()
            .chain(&e.capped)
            .map(|n| (n.check, n.finding))
            .collect()
    }

    #[test]
    fn every_failed_check_makes_its_cause_ineligible() {
        for kind in REQUIRED_CHECKS {
            let name = serde_json::to_value(kind).unwrap();
            let e = one(&with(name.as_str().unwrap(), "fail"), json!({}));
            assert!(e.eligible_roots.is_empty(), "{name}");
            assert_eq!(e.failed_check("h1"), Some(kind), "{name}");
            assert_eq!(e.ineligible[0].statement, "h1 statement");
        }
        let e = one(&ALL_PASS, json!({}));
        assert_eq!(e.eligible_roots, ["h1"]);
        assert!(e.capped.is_empty() && e.ineligible.is_empty());
    }

    #[test]
    fn a_missing_or_unchecked_check_keeps_the_cause_but_caps_it() {
        let e = one(&ALL_PASS[..3], json!({}));
        assert_eq!(e.eligible_roots, ["h1"]);
        assert_eq!(
            findings(&e),
            [(DisproofCheckKind::Silence, DisproofFinding::Missing)]
        );
        let e = one(&with("path", "unchecked"), json!({}));
        assert!(e.is_capped("h1") && e.is_eligible("h1"));
        assert_eq!(
            findings(&e),
            [(DisproofCheckKind::Path, DisproofFinding::Unchecked)]
        );
        let e = one(&[], json!({"checks": null}));
        assert_eq!(e.capped.len(), 4, "a cause with no checks misses all four");
    }

    #[test]
    fn the_latest_record_of_a_check_wins() {
        let e = one(
            &[
                ("temporal_precedence", "pass"),
                ("path", "pass"),
                ("path", "fail"),
                ("amplifier", "pass"),
            ],
            json!({}),
        );
        assert_eq!(e.failed_check("h1"), Some(DisproofCheckKind::Path));
        let e = one(
            &[
                ("path", "fail"),
                ("path", "pass"),
                ("temporal_precedence", "pass"),
                ("amplifier", "pass"),
            ],
            json!({}),
        );
        assert!(
            e.is_eligible("h1"),
            "a later pass replaces the earlier fail"
        );
        assert_eq!(
            findings(&e),
            [(DisproofCheckKind::Silence, DisproofFinding::Missing)]
        );
        // A later call replaces the whole list.
        let e = eligibility(
            vec![
                cause("h1", "root_cause", &with("path", "fail"), json!({})),
                cause("h1", "root_cause", &ALL_PASS, json!({})),
            ],
            &log(),
            &CheckContext::default(),
        );
        assert!(e.is_eligible("h1") && e.capped.is_empty());
    }

    #[test]
    fn a_pass_counts_only_on_its_own_verified_evidence() {
        let other = json!({"checks": [
            {"check": "temporal_precedence", "result": "pass", "evidence_ids": ["e9"]},
            {"check": "path", "result": "pass", "evidence_ids": []},
            {"check": "amplifier", "result": "pass", "evidence_ids": ["e1"]},
            {"check": "silence", "result": "pass", "evidence_ids": ["e1"]},
        ]});
        let e = one(&[], other);
        assert_eq!(
            findings(&e),
            [
                (
                    DisproofCheckKind::TemporalPrecedence,
                    DisproofFinding::UnsupportedPass
                ),
                (DisproofCheckKind::Path, DisproofFinding::UnsupportedPass),
            ]
        );
        // e1 of h2 is a different item: h1 cannot borrow it, and an unrun call is not verified.
        let h2 = json!({"id": "h2", "statement": "s", "status": "likely", "reason": "r",
            "evidence": [ev("e9", "c1", "SearchSQL")]});
        let e = eligibility(
            vec![h2, cause("h1", "root_cause", &ALL_PASS, json!({}))],
            &[prom("c2", "pool_active", 2)],
            &CheckContext::default(),
        );
        assert_eq!(e.capped.len(), 4, "c1 never ran, so no e1 pass counts");
    }

    #[test]
    fn not_applicable_counts_only_where_its_condition_holds() {
        let e = one(&with("path", "not_applicable"), json!({}));
        assert_eq!(
            findings(&e),
            [(
                DisproofCheckKind::Path,
                DisproofFinding::InvalidNotApplicable
            )]
        );
        let absent = CheckContext::from_context_used(Some(&json!({"capabilities":
            {"traces": false, "service_graph_edge_trend": false}})));
        let e = eligibility(
            vec![cause(
                "h1",
                "root_cause",
                &with("path", "not_applicable"),
                json!({}),
            )],
            &log(),
            &absent,
        );
        assert!(e.capped.is_empty(), "no traces and no service graph");
        let graph_only = CheckContext::from_context_used(Some(&json!({"capabilities":
            {"service_graph_edge_trend": false}})));
        assert!(!graph_only.traces_absent, "unknown traces are present");

        assert!(
            one(&with("silence", "not_applicable"), json!({}))
                .capped
                .is_empty()
        );
        let silent = one(
            &with("silence", "not_applicable"),
            json!({"statement": "checkout stopped emitting logs at onset"}),
        );
        assert_eq!(
            findings(&silent),
            [(
                DisproofCheckKind::Silence,
                DisproofFinding::InvalidNotApplicable
            )]
        );

        let mut unpathed = with("amplifier", "not_applicable");
        unpathed[1] = ("path", "unchecked");
        assert_eq!(
            findings(&one(&unpathed, json!({}))),
            [
                (DisproofCheckKind::Path, DisproofFinding::Unchecked),
                (
                    DisproofCheckKind::Amplifier,
                    DisproofFinding::InvalidNotApplicable
                ),
            ]
        );
    }

    #[test]
    fn contributing_causes_are_judged_like_roots() {
        let e = eligibility(
            vec![
                cause("h1", "contributing", &ALL_PASS, json!({})),
                cause("h2", "contributing", &with("silence", "fail"), json!({})),
                cause("h3", "symptom", &[], json!({})),
            ],
            &log(),
            &CheckContext::default(),
        );
        assert_eq!(e.eligible_contributing, ["h1"]);
        assert!(e.eligible_roots.is_empty());
        assert!(e.is_ineligible("h2"));
        assert!(!e.is_capped("h3"), "only causes are judged");
    }

    fn downsampled(bucket_us: i64, lossy: bool) -> Vec<ToolCallRecord> {
        let mut log = log();
        log[0].coverage = Some(CallCoverage {
            downsample: Some(Downsample {
                function: if lossy { "sample" } else { "max" }.into(),
                bucket_us: Some(bucket_us),
                lossy,
            }),
            ..complete().unwrap()
        });
        log
    }

    #[test]
    fn a_downsampled_onset_needs_a_gap_of_one_bucket() {
        let bucket = 480_000_000;
        let judge = |cause_onset: i64, symptom: Option<i64>| {
            let ctx = CheckContext {
                symptom_onset_us: symptom,
                ..Default::default()
            };
            let input = cause("h1", "root_cause", &ALL_PASS, json!({"onset": cause_onset}));
            findings(&eligibility(vec![input], &downsampled(bucket, false), &ctx))
        };
        let coarse = [(
            DisproofCheckKind::TemporalPrecedence,
            DisproofFinding::CoarseOnset,
        )];
        assert!(
            judge(0, Some(bucket)).is_empty(),
            "exactly one bucket apart"
        );
        assert_eq!(judge(0, Some(bucket - 1)), coarse);
        assert_eq!(judge(0, None), coarse, "no symptom onset to compare");
        // A symptom hypothesis' onset stands in for the verdict's.
        let symptom = json!({"id": "h2", "statement": "s", "status": "symptom", "reason": "r",
            "evidence": [], "onset": bucket * 2});
        let e = eligibility(
            vec![
                cause("h1", "root_cause", &ALL_PASS, json!({"onset": 0})),
                symptom,
            ],
            &downsampled(bucket, false),
            &CheckContext::default(),
        );
        assert!(e.capped.is_empty());
    }

    #[test]
    fn a_silence_pass_on_lossy_results_only_is_unchecked() {
        let e = eligibility(
            vec![cause("h1", "root_cause", &ALL_PASS, json!({}))],
            &downsampled(60_000_000, true),
            &CheckContext::default(),
        );
        assert!(
            findings(&e).contains(&(DisproofCheckKind::Silence, DisproofFinding::LossyAbsence))
        );
        let both = json!({"checks": [
            {"check": "temporal_precedence", "result": "pass", "evidence_ids": ["e2"]},
            {"check": "path", "result": "pass", "evidence_ids": ["e2"]},
            {"check": "amplifier", "result": "pass", "evidence_ids": ["e2"]},
            {"check": "silence", "result": "pass", "evidence_ids": ["e1", "e2"]},
        ]});
        let e = eligibility(
            vec![cause("h1", "root_cause", &[], both)],
            &downsampled(60_000_000, true),
            &CheckContext::default(),
        );
        assert!(
            e.capped.is_empty(),
            "one complete read establishes the silence"
        );
    }

    #[test]
    fn a_silence_pass_needs_a_complete_runtime_read_covering_the_onset() {
        let silence_on = |ids: &[&str]| {
            json!({"onset": 1_800_000_000,
            "evidence": [
                ev("e1", "c1", "SearchSQL"),
                ev("e2", "c2", "PrometheusRangeQuery"),
                ev("e3", "c3", "GetIncident"),
            ],
            "checks": checks(&[
                ("temporal_precedence", "pass", &["e1"]),
                ("path", "pass", &["e1"]),
                ("amplifier", "pass", &["e1"]),
                ("silence", "pass", ids),
            ])})
        };
        let silence = |log: &[ToolCallRecord], ids: &[&str]| {
            findings(&eligibility(
                vec![cause("h1", "root_cause", &[], silence_on(ids))],
                log,
                &CheckContext::default(),
            ))
        };
        let unchecked = [(DisproofCheckKind::Silence, DisproofFinding::LossyAbsence)];
        assert!(silence(&log(), &["e1"]).is_empty());

        // A partial read paired with a context call establishes nothing.
        let mut partial = log();
        partial[0].coverage = Some(CallCoverage {
            is_partial: Some(true),
            ..complete().unwrap()
        });
        partial.push(rec("c3", "GetIncident", "inc", json!({}), 3, true));
        assert_eq!(silence(&partial, &["e1", "e3"]), unchecked);

        let mut unknown = log();
        unknown[0].coverage = None;
        assert_eq!(
            silence(&unknown, &["e1"]),
            unchecked,
            "completeness unknown"
        );

        let mut elsewhere = log();
        elsewhere[0].coverage.as_mut().unwrap().effective_window = Some(TimeWindow {
            start: 0,
            end: 60_000_000,
        });
        assert_eq!(
            silence(&elsewhere, &["e1"]),
            unchecked,
            "the read ends before the onset"
        );

        let mut empty = log();
        empty[0].result_count = Some(0);
        empty[0].coverage.as_mut().unwrap().data_shown = Some(false);
        assert_eq!(silence(&empty, &["e1"]), unchecked, "an empty read");

        // A scoped aggregate of nothing is still one row; only its values show presence.
        let counted = |hits: Value| {
            let sql = "SELECT COUNT(*) AS c FROM app WHERE service_name = 'app'";
            let input = json!({"type": "logs", "request_body": {"query": {"sql": sql, "start_time": 0, "end_time": 3_600_000_000_i64}}});
            let body = json!({"hits": hits, "is_partial": false});
            let mut log = log();
            log[0] = logs("c1", sql, 1);
            log[0].coverage = complete();
            log[0].coverage.as_mut().unwrap().data_shown =
                call_coverage(SQL, &input, &body, &evidence_target(SQL, &input)).data_shown;
            log[0].result_count = Some(1);
            silence(&log, &["e1"])
        };
        assert_eq!(counted(json!([{"c": 0}])), unchecked, "a count of nothing");
        assert_eq!(counted(json!([{"c": null}])), unchecked, "all null");
        assert!(counted(json!([{"c": 12}])).is_empty());
        let mut unread = log();
        unread[0].coverage.as_mut().unwrap().data_shown = None;
        assert_eq!(
            silence(&unread, &["e1"]),
            unchecked,
            "a text table with no data timestamps"
        );
        unread[0].observed = Some(TimeWindow {
            start: 60_000_000,
            end: 120_000_000,
        });
        assert!(silence(&unread, &["e1"]).is_empty(), "data timestamps seen");

        let mut unrelated = log();
        unrelated[0] = logs("c1", "SELECT * FROM app WHERE service_name = 'billing'", 1);
        unrelated[0].coverage = complete();
        unrelated[0].result_count = Some(3);
        assert_eq!(silence(&unrelated, &["e1"]), unchecked, "another service");

        let mut unscoped = log();
        unscoped[0] = logs("c1", "SELECT * FROM app", 1);
        unscoped[0].coverage = complete();
        unscoped[0].result_count = Some(3);
        assert_eq!(silence(&unscoped, &["e1"]), unchecked, "no service filter");

        let metric = |query: &str| {
            let mut log = log();
            log[1] = prom("c2", query, 2);
            log[1].coverage = complete();
            log[1].result_count = Some(1);
            silence(&log, &["e2"])
        };
        let mut zeros = log();
        zeros[1].coverage.as_mut().unwrap().data_shown = Some(false);
        assert_eq!(silence(&zeros, &["e2"]), unchecked, "a series of zeros");
        assert!(metric("pool_active{service=\"app\"}").is_empty());
        assert!(metric("rate(pool_active{ service = 'app' }[5m])").is_empty());
        for query in [
            "pool_active{service!=\"app\"}",
            "pool_active{service=~\"app\"}",
            "pool_active",
            "pool_active{service=\"billing\"}",
        ] {
            assert_eq!(metric(query), unchecked, "{query}");
        }
    }

    #[test]
    fn a_failed_check_stays_failed_until_the_same_check_passes_on_evidence() {
        let first = checks(&[
            ("temporal_precedence", "pass", &["e1"]),
            ("path", "fail", &["e1"]),
            ("amplifier", "pass", &["e1"]),
            ("silence", "pass", &["e1"]),
        ]);
        let after = |later: Value| {
            eligibility(
                vec![
                    cause("h1", "root_cause", &[], json!({"checks": first.clone()})),
                    cause("h1", "root_cause", &[], json!({"checks": later})),
                ],
                &log(),
                &CheckContext::default(),
            )
        };
        let still_failed = [
            ("omits path", checks(&[("silence", "pass", &["e1"])])),
            ("omits checks", Value::Null),
            ("unchecked", checks(&[("path", "unchecked", &["e1"])])),
            ("no evidence", checks(&[("path", "pass", &[])])),
            ("unverified", checks(&[("path", "pass", &["e9"])])),
        ];
        for (case, later) in still_failed {
            let e = after(later);
            assert_eq!(
                e.failed_check("h1"),
                Some(DisproofCheckKind::Path),
                "{case}"
            );
            assert!(!e.is_eligible("h1"), "{case}");
        }
        let e = after(checks(&[("path", "pass", &["e1"])]));
        assert!(e.is_eligible("h1") && e.capped.is_empty(), "{e:?}");

        // Three upserts through the ledger: only a verified lifting pass clears the fail.
        let replay = |lift: &[&str], last: &str| {
            eligibility(
                vec![
                    cause("h1", "root_cause", &[], json!({"checks": first.clone()})),
                    cause(
                        "h1",
                        "root_cause",
                        &[],
                        json!({"checks": checks(&[("path", "pass", lift)])}),
                    ),
                    cause(
                        "h1",
                        "root_cause",
                        &[],
                        json!({"checks": checks(&[("path", last, &["e1"])])}),
                    ),
                ],
                &log(),
                &CheckContext::default(),
            )
        };
        for last in ["unchecked", "not_applicable"] {
            let e = replay(&["e9"], last);
            assert_eq!(
                e.failed_check("h1"),
                Some(DisproofCheckKind::Path),
                "{last}"
            );
        }
        let e = replay(&["e1"], "unchecked");
        assert!(e.is_eligible("h1"), "{e:?}");
        assert_eq!(
            findings(&e),
            [(DisproofCheckKind::Path, DisproofFinding::Unchecked)]
        );
        let e = replay(&["e9"], "pass");
        assert!(
            e.is_eligible("h1") && e.capped.is_empty(),
            "a verified rerun lifts it"
        );
        let e = replay(&["e1"], "fail");
        assert_eq!(e.failed_check("h1"), Some(DisproofCheckKind::Path));
    }

    #[test]
    fn amplifier_not_applicable_needs_a_path_known_to_have_no_callee() {
        let amplifier_na = |callees: Option<bool>| {
            let mut path = json!({"check": "path", "result": "pass", "evidence_ids": ["e1"]});
            if let Some(callees) = callees {
                path["callees"] = json!(callees);
            }
            findings(&one(
                &[],
                json!({"checks": [
                    {"check": "temporal_precedence", "result": "pass", "evidence_ids": ["e1"]},
                    path,
                    {"check": "amplifier", "result": "n_a"},
                    {"check": "silence", "result": "pass", "evidence_ids": ["e1"]},
                ]}),
            ))
        };
        let invalid = [(
            DisproofCheckKind::Amplifier,
            DisproofFinding::InvalidNotApplicable,
        )];
        assert!(amplifier_na(Some(false)).is_empty());
        assert_eq!(amplifier_na(Some(true)), invalid, "the path has callees");
        assert_eq!(amplifier_na(None), invalid, "callees unknown");
    }

    #[test]
    fn path_not_applicable_needs_traces_known_absent() {
        let ctx = |capabilities: Value| {
            CheckContext::from_context_used(Some(&json!({ "capabilities": capabilities })))
        };
        let path_na = |context: &CheckContext| {
            findings(&eligibility(
                vec![cause(
                    "h1",
                    "root_cause",
                    &with("path", "not_applicable"),
                    json!({}),
                )],
                &log(),
                context,
            ))
        };
        let both = ctx(json!({"traces": false, "service_graph_edge_trend": false}));
        assert!(path_na(&both).is_empty());
        for capabilities in [
            json!({"service_graph_edge_trend": false}),
            json!({"traces": true, "service_graph_edge_trend": false}),
        ] {
            assert_eq!(
                path_na(&ctx(capabilities.clone())),
                [(
                    DisproofCheckKind::Path,
                    DisproofFinding::InvalidNotApplicable
                )],
                "{capabilities}"
            );
        }
    }

    #[test]
    fn unchecked_eligibility_admits_every_cause() {
        let calls = [hyp_input(
            1,
            cause("h1", "root_cause", &with("path", "fail"), json!({})),
        )];
        let ledger = ledger_of(&calls).unwrap();
        let e = CauseEligibility::unchecked(Some(&ledger));
        assert_eq!(e.eligible_roots, ["h1"]);
        assert_eq!(
            CauseEligibility::unchecked(None),
            CauseEligibility::default()
        );
    }
}
