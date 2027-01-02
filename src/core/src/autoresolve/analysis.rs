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

//! The incident analysis a run on that incident starts from: what its planning turn is handed,
//! cut to a size the run's context can carry.

use infra::table::{entity::rca_runs::Model as RcaRun, rca_runs};
use serde::Serialize;
use serde_json::Value;

use super::incident::probable_cause;

/// The most JSON the analysis takes of a run's context, in bytes.
pub(crate) const MAX_BYTES: usize = 8 * 1024;
// The short fields at their longest leave the report over 1 KB of the cap.
const MAX_LABEL: usize = 40;
const MAX_CAUSE: usize = 600;
const MAX_IMPACT: usize = 300;
const MAX_SERVICES: usize = 20;
const MAX_SERVICE: usize = 60;
const MAX_CLAIMS: usize = 5;
const MAX_CLAIM: usize = 200;
/// The hypothesis statuses the analysis settled, most useful to a fix first; one it was still
/// testing, or could not decide, is no claim to build on.
const SETTLED: [&str; 4] = ["root_cause", "contributing", "symptom", "ruled_out"];
const MAX_ACTIONS: usize = 5;
const MAX_ACTION_TITLE: usize = 100;
const MAX_ACTION_DETAIL: usize = 240;
const MAX_REFERENCE: usize = 200;
/// A shorter report excerpt tells the turn nothing, so it is left out.
const MIN_REPORT: usize = 200;
/// `,"report":` and `,"report_truncated":true` around the excerpt.
const REPORT_KEYS: usize = 34;

/// What a completed incident analysis hands a run's planning turn. Text fields are cut when
/// they are read; [Analysis::payload] cuts the report to what is left of [MAX_BYTES].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Analysis {
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at_us: Option<i64>,
    /// `None` when the analysis found no cause.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probable_cause: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suspect_change: Option<SuspectChange>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub impacted_services: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub impact: Option<String>,
    /// What the analysis settled: its hypotheses that ended as a cause, a symptom or ruled out.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub key_claims: Vec<Claim>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub proposed_actions: Vec<ProposedAction>,
    /// The start of the markdown report.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub report_truncated: bool,
}

impl Analysis {
    /// Reads the stored record by key, so a record of an older schema still gives what it has.
    pub(crate) fn of(run: RcaRun) -> Self {
        let result: Option<Value> = run
            .result
            .as_deref()
            .and_then(|raw| serde_json::from_str(raw).ok());
        let at = |pointer: &str| result.as_ref().and_then(|r| r.pointer(pointer));
        let list = |pointer: &str| at(pointer).and_then(Value::as_array);
        let label = |column: Option<String>, pointer: &str| {
            let stored = column.as_deref().and_then(|c| cut(Some(c), MAX_LABEL));
            stored.or_else(|| text(at(pointer), MAX_LABEL))
        };
        Self {
            ended_at_us: run.ended_at,
            probable_cause: run
                .result
                .as_deref()
                .and_then(probable_cause)
                .and_then(|cause| cut(Some(&cause), MAX_CAUSE)),
            confidence: label(run.confidence, "/verdict/confidence"),
            outcome: label(run.outcome, "/outcome"),
            suspect_change: at("/verdict/suspect_change").and_then(suspect_change),
            impacted_services: list("/verdict/impacted_services")
                .into_iter()
                .flatten()
                .filter_map(|service| text(Some(service), MAX_SERVICE))
                .take(MAX_SERVICES)
                .collect(),
            impact: text(at("/impact/summary"), MAX_IMPACT),
            key_claims: key_claims(
                list("/ledger/hypotheses")
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
            ),
            proposed_actions: list("/verdict/proposed_actions")
                .into_iter()
                .flatten()
                .filter_map(proposed_action)
                .take(MAX_ACTIONS)
                .collect(),
            report: run.report.filter(|report| !report.trim().is_empty()),
            report_truncated: false,
            run_id: run.run_id,
        }
    }

    /// The analysis as a run's context carries it, at most [MAX_BYTES] of JSON. The report is
    /// cut first; lists go only when escaping makes the short fields alone too long.
    pub(crate) fn payload(mut self) -> Value {
        let report = self.report.take();
        let shed: [fn(&mut Self); 5] = [
            |a| a.proposed_actions.clear(),
            |a| a.key_claims.clear(),
            |a| a.impacted_services.clear(),
            |a| a.impact = None,
            |a| a.suspect_change = None,
        ];
        let mut size = json_len(&self);
        for shed in shed {
            if size <= MAX_BYTES {
                break;
            }
            shed(&mut self);
            size = json_len(&self);
        }
        if let Some(report) = report {
            let room = MAX_BYTES.saturating_sub(size + REPORT_KEYS);
            let excerpt = excerpt(report.trim(), room);
            self.report_truncated = excerpt.len() < report.trim().len();
            self.report = (!excerpt.is_empty()).then(|| excerpt.to_string());
        }
        serde_json::to_value(&self).unwrap_or(Value::Null)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(crate) struct SuspectChange {
    pub kind: String,
    pub reference: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(crate) struct Claim {
    /// One of [SETTLED].
    pub status: String,
    pub statement: String,
    /// Why the analysis gave it that status.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub(crate) struct ProposedAction {
    pub title: String,
    pub kind: String,
    pub detail: String,
}

/// The incident's newest completed analysis; one that is running, failed or unreadable hands
/// a run nothing.
pub(crate) async fn newest_for_incident(org: &str, incident_id: &str) -> Option<RcaRun> {
    match rca_runs::newest_completed_for_incident(org, incident_id).await {
        Ok(run) => run,
        Err(e) => {
            log::warn!("[autoresolve] {org}: analysis of incident {incident_id} not read: {e}");
            None
        }
    }
}

/// The settled hypotheses in [SETTLED]'s order, each status in the order the analysis met them.
fn key_claims(hypotheses: &[Value]) -> Vec<Claim> {
    let mut claims: Vec<(usize, Claim)> = hypotheses
        .iter()
        .filter_map(|hypothesis| {
            let status = hypothesis.get("status")?.as_str()?;
            let rank = SETTLED.iter().position(|settled| *settled == status)?;
            let claim = Claim {
                status: status.to_string(),
                statement: text(hypothesis.get("statement"), MAX_CLAIM)?,
                reason: text(hypothesis.get("reason"), MAX_CLAIM),
            };
            Some((rank, claim))
        })
        .collect();
    claims.sort_by_key(|(rank, _)| *rank);
    claims.truncate(MAX_CLAIMS);
    claims.into_iter().map(|(_, claim)| claim).collect()
}

fn suspect_change(change: &Value) -> Option<SuspectChange> {
    Some(SuspectChange {
        kind: text(change.get("kind"), MAX_LABEL)?,
        reference: text(change.get("reference"), MAX_REFERENCE)?,
        author: text(change.get("author"), MAX_SERVICE),
        occurred_at: change.get("occurred_at").and_then(Value::as_i64),
    })
}

fn proposed_action(action: &Value) -> Option<ProposedAction> {
    Some(ProposedAction {
        title: text(action.get("title"), MAX_ACTION_TITLE)?,
        kind: text(action.get("kind"), MAX_LABEL).unwrap_or_default(),
        detail: text(action.get("detail"), MAX_ACTION_DETAIL).unwrap_or_default(),
    })
}

fn text(value: Option<&Value>, max: usize) -> Option<String> {
    cut(value.and_then(Value::as_str), max)
}

/// The trimmed text, at most `max` bytes and then `…`; `None` when nothing is left.
fn cut(text: Option<&str>, max: usize) -> Option<String> {
    let text = text?.trim();
    if text.is_empty() {
        return None;
    }
    if text.len() <= max {
        return Some(text.to_string());
    }
    Some(format!("{}…", &text[..text.floor_char_boundary(max)]))
}

/// The longest start of `report` whose JSON string fits `room` bytes; empty when that is
/// under [MIN_REPORT].
fn excerpt(report: &str, room: usize) -> &str {
    if room < MIN_REPORT {
        return "";
    }
    let mut end = report.len().min(room);
    loop {
        end = report.floor_char_boundary(end);
        let len = json_len(&report[..end]);
        if len <= room {
            return &report[..end];
        }
        // Escapes (a newline is two bytes) make the JSON longer than the text: shrink by that.
        end = (end * room / len).min(end - 1);
    }
}

/// How many bytes `value` is as JSON, counted without building the text.
fn json_len<T: Serialize + ?Sized>(value: &T) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    match serde_json::to_writer(&mut count, value) {
        Ok(()) => count.0,
        Err(_) => usize::MAX,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn rca(result: Option<Value>, report: Option<&str>) -> RcaRun {
        RcaRun {
            run_id: "rca-1".into(),
            org_id: "acme".into(),
            subject_type: "incident".into(),
            subject_id: "i1".into(),
            incident_id: Some("i1".into()),
            trigger: "auto".into(),
            mode: "full".into(),
            started_by: "system".into(),
            guidance: None,
            state: "completed".into(),
            started_at: 1,
            updated_at: 9,
            ended_at: Some(9),
            cancelled_by: None,
            outcome: Some("root_cause_identified".into()),
            confidence: Some("medium".into()),
            report: report.map(str::to_string),
            result: result.map(|r| r.to_string()),
            error: None,
            session_id: None,
            stats: None,
            stage: None,
            stage_index: None,
            context_used: None,
            continuations: 0,
            oncall_subjects: None,
            input_deadline_at: None,
            pending_question_id: None,
            questions_asked: 0,
            deadline_closed_at: None,
            run_number: None,
        }
    }

    fn verdict() -> Value {
        json!({
            "schema_version": 3,
            "verdict": {
                "probable_cause": "v42 lacks PAYMENT_GATEWAY_URL",
                "confidence": "high",
                "suspect_change": {
                    "kind": "deploy", "reference": "v42", "author": "ada", "occurred_at": 5,
                },
                "impacted_services": ["checkout", "payments"],
                "evidence": [{"number": 1, "label": "SQL · app_logs · e1 observed"}],
                "proposed_actions": [
                    {"title": "Roll back v42", "kind": "rollback", "detail": "Deploy v41 again"},
                ],
            },
            "impact": {"summary": "Checkout errors rose to 40%"},
            "outcome": "inconclusive",
            "ledger": {"hypotheses": [
                hypothesis("ruled_out", "A node ran out of CPU", "CPU stayed under 40%"),
                hypothesis("testing", "The cache is cold", "Not checked yet"),
                hypothesis("root_cause", "v42 lacks PAYMENT_GATEWAY_URL", "The pod log names it"),
            ]},
        })
    }

    fn hypothesis(status: &str, statement: &str, reason: &str) -> Value {
        json!({"id": "h", "status": status, "statement": statement, "reason": reason})
    }

    #[test]
    fn the_payload_carries_the_verdict_the_claims_and_the_whole_short_report() {
        let payload = Analysis::of(rca(Some(verdict()), Some("# Report\nIt broke."))).payload();
        assert_eq!(
            payload,
            json!({
                "run_id": "rca-1",
                "ended_at_us": 9,
                "probable_cause": "v42 lacks PAYMENT_GATEWAY_URL",
                // The run's own columns hold the band and outcome after grading lowered them.
                "confidence": "medium",
                "outcome": "root_cause_identified",
                "suspect_change": {
                    "kind": "deploy", "reference": "v42", "author": "ada", "occurred_at": 5,
                },
                "impacted_services": ["checkout", "payments"],
                "impact": "Checkout errors rose to 40%",
                // Only what the analysis settled, the cause before what it ruled out.
                "key_claims": [
                    {
                        "status": "root_cause",
                        "statement": "v42 lacks PAYMENT_GATEWAY_URL",
                        "reason": "The pod log names it",
                    },
                    {
                        "status": "ruled_out",
                        "statement": "A node ran out of CPU",
                        "reason": "CPU stayed under 40%",
                    },
                ],
                "proposed_actions": [
                    {"title": "Roll back v42", "kind": "rollback", "detail": "Deploy v41 again"},
                ],
                "report": "# Report\nIt broke.",
            })
        );
    }

    #[test]
    fn an_analysis_without_a_cause_or_a_record_still_hands_over_what_it_has() {
        let unknown = json!({"verdict": {"probable_cause": "cause unknown"}});
        let cases = [
            ("cause unknown", Some(unknown), Some("# Report")),
            ("no record", None, Some("# Report")),
            ("record is not JSON", Some(json!("oops")), None),
        ];
        for (case, result, report) in cases {
            let payload = Analysis::of(rca(result, report)).payload();
            assert_eq!(payload["run_id"], "rca-1", "{case}");
            assert_eq!(payload.get("probable_cause"), None, "{case}");
            assert_eq!(payload.get("key_claims"), None, "{case}");
            assert_eq!(
                payload.get("report").and_then(Value::as_str),
                report,
                "{case}"
            );
        }
    }

    #[test]
    fn a_long_report_is_cut_first_and_the_payload_stays_under_the_cap() {
        // Newlines double in JSON and `é` is two bytes, so both the escape and the boundary bite.
        let report = "# Répört\n".repeat(4_000);
        let payload = Analysis::of(rca(Some(verdict()), Some(&report))).payload();
        let size = payload.to_string().len();
        assert!(size <= MAX_BYTES, "{size}");
        assert!(
            size > MAX_BYTES - 32,
            "the report takes the room left: {size}"
        );
        assert_eq!(payload["report_truncated"], true);
        let kept = payload["report"].as_str().unwrap();
        assert!(report.starts_with(kept));
        assert_eq!(payload["key_claims"].as_array().unwrap().len(), 2);
        assert_eq!(payload["proposed_actions"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn long_fields_are_cut_and_counted_and_lists_go_before_the_cause() {
        let long = "x".repeat(5_000);
        let action = json!({"title": long, "kind": long, "detail": long});
        let mut record = verdict();
        record["verdict"]["probable_cause"] = json!(long);
        record["impact"]["summary"] = json!(long);
        record["ledger"]["hypotheses"] = (0..9)
            .map(|_| hypothesis("ruled_out", &long, &long))
            .collect();
        record["verdict"]["impacted_services"] =
            (0..30).map(|n| json!(format!("{n}{long}"))).collect();
        record["verdict"]["proposed_actions"] = (0..9).map(|_| action.clone()).collect();
        let analysis = Analysis::of(rca(Some(record.clone()), Some(&long)));
        assert_eq!(
            analysis.probable_cause.as_ref().unwrap().len(),
            MAX_CAUSE + "…".len()
        );
        // Every short field at its longest still fits, with room for a report excerpt.
        let payload = analysis.payload();
        assert!(payload.to_string().len() <= MAX_BYTES);
        let count = |list: &str| payload[list].as_array().map(Vec::len);
        assert_eq!(count("key_claims"), Some(MAX_CLAIMS));
        assert_eq!(count("impacted_services"), Some(MAX_SERVICES));
        assert_eq!(count("proposed_actions"), Some(MAX_ACTIONS));
        assert!(payload["report"].as_str().unwrap().len() >= 1_000);

        // Control characters take six bytes each in JSON: the short fields alone pass the cap.
        let escaped = "\u{1}".repeat(5_000);
        record["verdict"]["probable_cause"] = json!(format!("c{escaped}"));
        record["ledger"]["hypotheses"] = (0..5)
            .map(|_| hypothesis("root_cause", &format!("e{escaped}"), "seen"))
            .collect();
        let payload = Analysis::of(rca(Some(record), Some("# Report"))).payload();
        assert!(payload.to_string().len() <= MAX_BYTES);
        assert!(payload["probable_cause"].as_str().unwrap().starts_with('c'));
        let kept = |field: &str| payload.get(field).is_some();
        assert!(
            !kept("proposed_actions") && !kept("key_claims"),
            "dropped to keep the cause"
        );
        assert!(
            kept("impacted_services") && kept("impact"),
            "no more is dropped than needed"
        );
        assert_eq!(payload["report"], "# Report");
    }
}
