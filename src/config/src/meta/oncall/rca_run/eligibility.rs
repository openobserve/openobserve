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
    Hypothesis, HypothesisStatus, TimeWindow,
    grading::{GradeTrust, is_runtime_read, promql_unfiltered, reads_claim_scope, sql_window},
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

/// Service-graph series are derived from spans, but a collector can also write them directly.
/// Only the request counter holds a series for every edge, so only its emptiness shows no edges.
pub(super) const SERVICE_GRAPH_REQUESTS: &str = "traces_service_graph_request_total";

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
    /// The symptom's first bad point, microseconds.
    pub symptom_onset_us: Option<i64>,
    /// The window the server gave the run; an open subject's has no end.
    pub analysis_window: Option<TimeWindow>,
    pub first_alert_us: Option<i64>,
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
        let us = |key: &str| {
            context_used
                .and_then(|c| c.get(key))
                .and_then(Value::as_i64)
        };
        let analysis_window = us("window_start_us").map(|start| TimeWindow {
            start,
            end: us("window_end_us")
                .or_else(|| us("fired_at_us"))
                .filter(|end| *end >= start)
                .unwrap_or(i64::MAX),
        });
        Self {
            traces_absent: absent("traces"),
            symptom_onset_us: None,
            analysis_window,
            first_alert_us: us("first_alert_at_us").or_else(|| us("impact_start_at")),
        }
    }

    /// The point a rival without its own onset must be ruled out across: the symptom onset when
    /// the server's window holds it, else the first alert. `None` without a server window.
    pub fn rule_out_at(&self, symptom_onset: Option<i64>) -> Option<i64> {
        let w = self.analysis_window?;
        symptom_onset
            .filter(|at| w.contains(*at))
            .or(self.first_alert_us)
            .or(Some(w.start))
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
    /// The cause starts after the symptom, or a bucketed read cannot place its onset.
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
    /// From [CheckContext::rule_out_at]; `None` when the run had no server window.
    pub rule_out_at_us: Option<i64>,
    /// The server's window; a rival's own onset outside it is not a rule-out point.
    pub analysis_window: Option<TimeWindow>,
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
    tool_log: &'a [ToolCallRecord],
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
            .filter(|c| c.reads_presence())
            .and_then(|c| sql_window(record, c.effective_window?));
        let onset = h.onset_us.or(self.symptom_onset);
        let data = record
            .coverage
            .as_ref()
            .and_then(|c| c.data_shown)
            .unwrap_or(record.target.promql.is_none() && record.observed.is_some());
        is_runtime_read(record)
            && data
            && item
                .claim_scope
                .as_ref()
                .is_some_and(|scope| reads_claim_scope(scope, record, self.trust))
            && window.is_some_and(|w| onset.is_none_or(|at| w.start <= at && at <= w.end))
    }

    /// The method accepts an onset before or at the symptom's, both read on one bucket grid;
    /// an unknown onset cannot be placed on a bucketed read.
    fn coarse_onset(&self, h: &Hypothesis, records: &[(&EvidenceItem, &ToolCallRecord)]) -> bool {
        let bucketed = records
            .iter()
            .any(|(_, r)| r.coverage.as_ref().and_then(|c| c.bucket_us()).is_some());
        // Agents send onsets in mixed units; one outside the server window cannot be compared.
        let placed = |at: Option<i64>| {
            at.filter(|at| self.context.analysis_window.is_none_or(|w| w.contains(*at)))
        };
        match (placed(h.onset_us), placed(self.symptom_onset)) {
            (Some(cause), Some(symptom)) => cause > symptom,
            _ => bucketed,
        }
    }

    /// Without traces the service graph holds edges only from a collector, so it must be read
    /// whole, completely, and empty around the onset; no capability flag stands in for that read.
    fn path_unreadable(&self, h: &Hypothesis) -> bool {
        self.context.traces_absent && self.tool_log.iter().any(|r| self.shows_no_edges(h, r))
    }

    fn shows_no_edges(&self, h: &Hypothesis, record: &ToolCallRecord) -> bool {
        let at = self.context.rule_out_at(h.onset_us.or(self.symptom_onset));
        record.success
            && record
                .target
                .promql
                .as_deref()
                .is_some_and(|q| q.contains(SERVICE_GRAPH_REQUESTS) && promql_unfiltered(q))
            && record.coverage.as_ref().is_some_and(|c| {
                c.is_complete()
                    && c.data_shown == Some(false)
                    && c.effective_window
                        .is_some_and(|w| at.is_none_or(|at| w.start <= at && at <= w.end))
            })
    }

    fn not_applicable_holds(&self, h: &Hypothesis, kind: DisproofCheckKind) -> bool {
        match kind {
            DisproofCheckKind::Path => self.path_unreadable(h),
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
        tool_log,
        context,
        trust,
        symptom_onset,
    };
    let mut out = CauseEligibility {
        rule_out_at_us: context.rule_out_at(symptom_onset),
        analysis_window: context.analysis_window,
        ..Default::default()
    };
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
            fixtures::{PROM, SQL, hyp_input, ledger_of, logs, prom, rec},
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
        // h2's e9 cites a verified call, yet h1 cannot borrow it.
        let h2 = json!({"id": "h2", "statement": "s", "status": "likely", "reason": "r",
            "evidence": [ev("e9", "c1", "SearchSQL")]});
        let borrowing = json!({"checks": ALL_PASS.iter().map(|(check, result)| {
            json!({"check": check, "result": result, "evidence_ids": ["e9"]})
        }).collect::<Vec<_>>()});
        let e = eligibility(
            vec![h2, cause("h1", "root_cause", &[], borrowing)],
            &log(),
            &CheckContext::default(),
        );
        assert_eq!(e.capped.len(), 4, "{e:?}");
        assert!(
            e.capped
                .iter()
                .all(|n| n.finding == DisproofFinding::UnsupportedPass)
        );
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
        assert_eq!(
            findings(&e),
            [(
                DisproofCheckKind::Path,
                DisproofFinding::InvalidNotApplicable
            )],
            "a capability flag is no read of the service graph"
        );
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
    fn a_downsampled_onset_precedes_at_or_before_the_symptom() {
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
        assert!(judge(bucket, Some(bucket)).is_empty(), "the same bucket");
        assert_eq!(judge(bucket * 2, Some(bucket)), coarse, "one bucket later");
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
            let mut log = log();
            log.push(graph_read(
                "sum(rate(traces_service_graph_request_total[5m]))",
                json!([]),
                false,
            ));
            findings(&eligibility(
                vec![cause(
                    "h1",
                    "root_cause",
                    &with("path", "not_applicable"),
                    json!({}),
                )],
                &log,
                context,
            ))
        };
        let both = ctx(json!({"traces": false}));
        assert!(path_na(&both).is_empty());
        for capabilities in [json!({}), json!({"traces": true})] {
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

    /// A range read of `promql` over the hour as the server answers it, coverage parsed.
    fn graph_read(promql: &str, result: Value, is_partial: bool) -> ToolCallRecord {
        let input = json!({"query": promql, "start": 0, "end": 3600});
        let bounds = json!({"effective_window": {"start_us": 0, "end_us": 3_600_000_000_i64}});
        let body = json!({"is_partial": is_partial, "_o2_request_bounds": bounds,
            "data": {"result": result}, "_o2_meta": {"_o2_request_bounds": bounds}});
        let mut record = rec("g1", PROM, promql, input.clone(), 1, true);
        record.coverage = Some(call_coverage(PROM, &input, &body, &record.target));
        record
    }

    #[test]
    fn path_not_applicable_without_traces_needs_an_empty_whole_graph_read() {
        let ctx = |traces: bool| {
            CheckContext::from_context_used(Some(&json!({
                "capabilities": {"traces": traces, "service_graph_edge_trend": false},
                "window_start_us": 0, "window_end_us": 3_600_000_000_i64})))
        };
        let path_na = |reads: Vec<ToolCallRecord>, context: &CheckContext| {
            let mut log = log();
            log.extend(reads);
            let input = cause(
                "h1",
                "root_cause",
                &with("path", "not_applicable"),
                json!({}),
            );
            findings(&eligibility(vec![input], &log, context))
        };
        let invalid = [(
            DisproofCheckKind::Path,
            DisproofFinding::InvalidNotApplicable,
        )];
        let graph = "sum by (client, server) (rate(traces_service_graph_request_total[5m]))";
        let empty = || graph_read(graph, json!([]), false);
        let traceless = ctx(false);

        assert_eq!(path_na(vec![], &traceless), invalid, "never looked");
        assert!(
            path_na(vec![empty()], &traceless).is_empty(),
            "complete empty read"
        );
        assert_eq!(
            path_na(vec![graph_read(graph, json!([]), true)], &traceless),
            invalid,
            "a partial read proves no absence"
        );
        let edges = json!([{"metric": {"client": "a", "server": "b"}, "values": [[1800, "4"]]}]);
        assert_eq!(
            path_na(vec![graph_read(graph, edges, false)], &traceless),
            invalid,
            "edges exist"
        );
        let one_service = "sum(rate(traces_service_graph_request_total{server=\"app\"}[5m]))";
        assert_eq!(
            path_na(vec![graph_read(one_service, json!([]), false)], &traceless),
            invalid,
            "one service having no edge is a path fail, not an absent graph"
        );
        let thresholded = "traces_service_graph_request_total > 1e9";
        assert_eq!(
            path_na(vec![graph_read(thresholded, json!([]), false)], &traceless),
            invalid,
            "a comparison empties a populated graph"
        );
        let filled = format!("{graph} or vector(0)");
        assert_eq!(
            path_na(vec![graph_read(&filled, json!([]), false)], &traceless),
            invalid
        );
        let mut failed = empty();
        failed.success = false;
        assert_eq!(path_na(vec![failed], &traceless), invalid, "a failed read");
        assert_eq!(
            path_na(vec![empty()], &ctx(true)),
            invalid,
            "traces exist, so the path is read from them"
        );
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

    /// `log()` with c1 replaced by a SQL read whose coverage is parsed from the server's body.
    fn with_sql(sql: &str, hits: Value) -> Vec<ToolCallRecord> {
        let input = json!({"type": "logs", "request_body": {"query": {"sql": sql,
            "start_time": 0, "end_time": 3_600_000_000_i64}}});
        let body = json!({"hits": hits, "is_partial": false});
        let mut log = log();
        log[0] = rec("c1", SQL, sql, input.clone(), 1, true);
        log[0].coverage = Some(call_coverage(SQL, &input, &body, &log[0].target));
        log[0].result_count = Some(1);
        log
    }

    fn silence_on(
        log: &[ToolCallRecord],
        ids: &[&str],
    ) -> Vec<(DisproofCheckKind, DisproofFinding)> {
        let input = json!({"onset": 1_800_000_000_i64, "checks": checks(&[
            ("temporal_precedence", "pass", &["e1"]),
            ("path", "pass", &["e1"]),
            ("amplifier", "pass", &["e1"]),
            ("silence", "pass", ids),
        ])});
        findings(&eligibility(
            vec![cause("h1", "root_cause", &[], input)],
            log,
            &CheckContext::default(),
        ))
    }

    #[test]
    fn presence_is_read_inside_the_sql_time_cut() {
        let lossy = [(DisproofCheckKind::Silence, DisproofFinding::LossyAbsence)];
        let rows = json!([{"service_name": "app", "n": 40}]);
        let whole = "SELECT service_name, count(*) AS n FROM app WHERE service_name = 'app' \
                     GROUP BY service_name";
        assert!(silence_on(&with_sql(whole, rows.clone()), &["e1"]).is_empty());
        let after = "SELECT service_name, count(*) AS n FROM app WHERE service_name = 'app' \
                     AND _timestamp >= 3000000000 GROUP BY service_name";
        assert_eq!(
            silence_on(&with_sql(after, rows), &["e1"]),
            lossy,
            "rows from after the recovery"
        );
    }

    #[test]
    fn presence_from_an_in_list_needs_that_service_alone() {
        let lossy = [(DisproofCheckKind::Silence, DisproofFinding::LossyAbsence)];
        let read = |selector: &str| {
            let sql = format!(
                "SELECT service_name, count(*) AS n FROM app WHERE {selector} GROUP BY service_name"
            );
            with_sql(&sql, json!([{"service_name": "payments", "n": 40}]))
        };
        assert_eq!(
            silence_on(&read("service_name IN ('app', 'payments')"), &["e1"]),
            lossy,
            "the rows may all be another service's"
        );
        assert!(silence_on(&read("service_name IN ('app')"), &["e1"]).is_empty());
    }

    #[test]
    fn a_max_downsampled_read_still_shows_presence() {
        let mut log = log();
        let input = json!({"query": "pool_active{service=\"app\"}", "start": 0, "end": 3600});
        let bounds = json!({"effective_window": {"start_us": 0, "end_us": 3_600_000_000_i64}});
        let body = json!({"is_partial": false, "_o2_request_bounds": bounds,
            "data": {"result": [{"metric": {}, "values": [[1800, "3"]]}]},
            "_o2_meta": {"downsample": {"function": "max", "effective_step": "60s"},
                "_o2_request_bounds": bounds}});
        log[1].coverage = Some(call_coverage(
            "PrometheusRangeQuery",
            &input,
            &body,
            &log[1].target,
        ));
        assert!(silence_on(&log, &["e2"]).is_empty());
        log[1]
            .coverage
            .as_mut()
            .unwrap()
            .downsample
            .as_mut()
            .unwrap()
            .function = "sample".into();
        assert_eq!(
            silence_on(&log, &["e2"]),
            [(DisproofCheckKind::Silence, DisproofFinding::LossyAbsence)]
        );
    }

    #[test]
    fn a_cause_that_starts_after_the_symptom_does_not_precede_it() {
        let coarse = [(
            DisproofCheckKind::TemporalPrecedence,
            DisproofFinding::CoarseOnset,
        )];
        let judge = |cause_onset: i64| {
            let ctx = CheckContext {
                symptom_onset_us: Some(600_000_000),
                ..Default::default()
            };
            let input = cause("h1", "root_cause", &ALL_PASS, json!({"onset": cause_onset}));
            findings(&eligibility(vec![input], &log(), &ctx))
        };
        assert!(judge(0).is_empty(), "raw reads, the cause first");
        assert_eq!(
            judge(1_200_000_000),
            coarse,
            "ten minutes after the symptom"
        );
        assert!(judge(600_000_000).is_empty(), "at the same instant");
        assert_eq!(judge(600_000_001), coarse, "one microsecond after");
    }

    #[test]
    fn an_onset_outside_the_server_window_cannot_be_placed_on_a_bucketed_read() {
        let start = 1_792_144_800_000_000_i64;
        let precedence = |cause_onset: i64| {
            let ctx = CheckContext {
                symptom_onset_us: Some(start + 600_000_000),
                analysis_window: Some(TimeWindow {
                    start,
                    end: start + 3_600_000_000,
                }),
                ..Default::default()
            };
            let input = cause("h1", "root_cause", &ALL_PASS, json!({"onset": cause_onset}));
            findings(&eligibility(
                vec![input],
                &downsampled(480_000_000, false),
                &ctx,
            ))
            .into_iter()
            .filter(|(kind, _)| *kind == DisproofCheckKind::TemporalPrecedence)
            .collect::<Vec<_>>()
        };
        let coarse = [(
            DisproofCheckKind::TemporalPrecedence,
            DisproofFinding::CoarseOnset,
        )];
        assert!(precedence(start).is_empty(), "the cause first, in µs");
        assert_eq!(
            precedence((start + 1_200_000_000) / 1_000),
            coarse,
            "a later onset in ms compares smaller than the µs symptom"
        );
    }

    #[test]
    fn a_downsampled_empty_graph_read_does_not_show_an_absent_graph() {
        let traceless = CheckContext::from_context_used(Some(&json!({
            "capabilities": {"traces": false},
            "window_start_us": 0, "window_end_us": 3_600_000_000_i64})));
        let path_na = |read: ToolCallRecord| {
            let mut log = log();
            log.push(read);
            let input = cause(
                "h1",
                "root_cause",
                &with("path", "not_applicable"),
                json!({}),
            );
            findings(&eligibility(vec![input], &log, &traceless))
        };
        let invalid = [(
            DisproofCheckKind::Path,
            DisproofFinding::InvalidNotApplicable,
        )];
        let graph = "sum(rate(traces_service_graph_request_total[5m]))";
        assert!(path_na(graph_read(graph, json!([]), false)).is_empty());
        let mut bucketed = graph_read(graph, json!([]), false);
        bucketed.coverage.as_mut().unwrap().downsample = Some(Downsample {
            function: "max".into(),
            bucket_us: Some(480_000_000),
            lossy: false,
        });
        assert_eq!(path_na(bucketed), invalid, "a bucket can hide an edge");
        for other in [
            "sum(rate(traces_service_graph_request_failed_total[5m]))",
            "sum(rate(traces_service_graph_request_total[1s]))",
        ] {
            assert_eq!(
                path_na(graph_read(other, json!([]), false)),
                invalid,
                "{other} is empty on a healthy graph"
            );
        }
    }
}
