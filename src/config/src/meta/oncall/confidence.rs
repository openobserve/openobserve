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

//! Code grades an RCA verdict's confidence band from recorded evidence and the tool calls that ran.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use utoipa::ToSchema;

pub use super::rca_run::grading::GradeTrust;
use super::{
    agent::Confidence,
    rca_run::{
        BlindSpot, BlindSpotAxis, CauseEligibility, DisproofNote, EvidenceItem, EvidenceLedger,
        EvidenceTarget, Hypothesis, HypothesisStatus, OutcomeReason, Polarity, RcaOutcome,
        Strength, SubmittedVerdict, TimeWindow,
        eligibility::check_label,
        grading::{cited_change, effective_strength, independent_classes, rules_out_at},
        status_rank,
    },
};
use crate::meta::alerts::rca_steering::STEER_ID_PREFIX;

pub const COMPARE_SERVICE_VERSIONS: &str = "CompareServiceVersions";

/// Statements of ruled-out hypotheses in a grade are cut to this many chars.
const RULED_OUT_MAX_CHARS: usize = 80;

/// Slack around a call's data window: one minute of rounding and sample spacing.
pub const DATA_WINDOW_SLACK_US: i64 = 60_000_000;

/// The tools whose signal class comes from their `type` argument.
const SEARCH_TOOLS: [&str; 4] = [
    "SearchSQL",
    "SearchAround",
    "ExtractPatterns",
    "SearchValues",
];

/// The PromQL query tools; the other `Prometheus*` tools read metadata, not metrics.
const PROMETHEUS_TOOLS: [&str; 3] = [
    "PrometheusQuery",
    "PrometheusRangeQuery",
    "PrometheusSeries",
];

/// Tools that give context but never count toward the band.
const CONTEXT_TOOLS: [&str; 21] = [
    "GetIncident",
    "GetAlert",
    "GetAlertHistory",
    "GetCurrentServiceGraphTopology",
    "StreamList",
    "StreamSchema",
    "ListDashboards",
    "GetServiceStreamAnalytics",
    "GetIncidentEvents",
    "GetAlertHistorySummary",
    "ListServiceStreams",
    "ListAnomalyConfigs",
    "GetAllAnomalyHistory",
    "GetSloGroups",
    "ListSyntheticsRuns",
    "ListServiceDeploys",
    "GetAnnotations",
    "PrometheusLabelValues",
    "PrometheusSeries",
    "correlate_streams",
    "get_dimension_analytics",
];

/// Metric reads that are not PromQL queries: exemplars and profile diffs measure the incident.
const METRIC_READ_TOOLS: [&str; 2] = ["PrometheusQueryExemplars", "ProfilesDiff"];

/// Tool-name prefixes that are not an org AI Toolset MCP server (first-party and shell toolsets).
const NOT_TOOLSET_SERVERS: [&str; 3] = ["o2", "cli", "custom"];

/// First-party and built-in tools whose name a toolset's `<toolset>_<tool>` could spell; o2-ai's
/// `_own_tool_names` refuses a server sharing any of these prefixes.
const FIRST_PARTY_TOOLS: [&str; 25] = [
    "acknowledge_steering",
    "apply_patch",
    "ask_responders",
    "ask_user",
    "calculate_time_range",
    "convert_time_to_microseconds",
    "correlate_streams",
    "create_navigation",
    "fetch_openobserve_docs",
    "format_timestamp_for_display",
    "list_mcp_resource_templates",
    "list_mcp_resources",
    "plan_enter",
    "plan_exit",
    "read_mcp_resource",
    "record_blind_spot",
    "record_hypothesis",
    "record_step",
    "report_outcome",
    "submit_plan",
    "submit_report",
    "tool_search",
    "toolset_read_output",
    "tools_call",
    "update_memory",
];

/// The agent's own permissions, which its tool rules share a namespace with: a toolset's
/// `<toolset>_*` rule would grant one of these.
const AGENT_PERMISSIONS: [&str; 3] = ["doom_loop", "external_directory", "workflow_tool_approval"];

/// Rules one toolset may carry, and the size of a rule's tool glob.
const MAX_TOOL_CLASS_RULES: usize = 100;
const MAX_TOOL_GLOB_CHARS: usize = 128;

/// Code toolset tools that return a diff; like `git show`, a diff is evidence of a change.
const TOOLSET_DIFF_TOOLS: [&str; 2] = ["git_show", "git_diff"];

/// Code reads explain a mechanism but are not evidence a change happened, so they are context.
const TOOLSET_CODE_TOOLS: [&str; 4] = ["read_file", "search_code", "list_files", "git_log"];

/// Code toolset arguments that only narrow what a read covers; a citation may add or narrow them.
const LINE_RANGE_ARGS: [&str; 2] = ["start_line", "end_line"];

/// The longest key argument a tool record keeps; citations are cut the same way.
pub const KEY_ARG_MAX_BYTES: usize = 4 * 1024;

/// The tool a Code Mode call runs: its code calls other tools, listed in its record's
/// `inner_tools`.
pub const EXECUTE_TOOL: &str = "execute";

/// Characters of a call ref; o2-ai's `call-ref.mjs` derives the same ref from the same `callID`.
const CALL_REF_ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
const CALL_REF_LEN: usize = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SignalClass {
    Logs,
    Metrics,
    Traces,
    Change,
    Infra,
    Context,
    Unclassified,
}

impl SignalClass {
    /// Whether evidence of this class counts toward the band.
    pub fn counts(&self) -> bool {
        matches!(
            self,
            Self::Logs | Self::Metrics | Self::Traces | Self::Change | Self::Infra
        )
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Logs => "logs",
            Self::Metrics => "metrics",
            Self::Traces => "traces",
            Self::Change => "change",
            Self::Infra => "infra",
            Self::Context => "context",
            Self::Unclassified => "unclassified",
        }
    }
}

/// A toolset's rule: a call to a tool matching `tool` (a `*` glob), with every `args` regex
/// matching that argument, counts as `class`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ToolClassRule {
    pub tool: String,
    pub class: SignalClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<BTreeMap<String, String>>,
}

/// The MCP toolsets a tool part's name is split by, under the names the agent uses.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ToolsetNames(HashSet<String>);

impl ToolsetNames {
    /// `(toolset, tool)` of a tool part named `<toolset>_<tool>`; `None` for a first-party tool or
    /// an unknown prefix. Toolset names hold no `_`, so the first one ends the toolset.
    pub fn split<'a>(&self, part_tool: &'a str) -> Option<(&'a str, &'a str)> {
        toolset_tool(part_tool).filter(|(toolset, _)| self.0.contains(*toolset))
    }
}

impl FromIterator<String> for ToolsetNames {
    fn from_iter<I: IntoIterator<Item = String>>(names: I) -> Self {
        Self(names.into_iter().collect())
    }
}

/// Every known toolset's compiled `tool_classes`, by the name the agent uses; the first match wins.
#[derive(Debug, Default, Clone)]
pub struct ToolClassMap {
    names: ToolsetNames,
    by_toolset: HashMap<String, Vec<CompiledRule>>,
}

impl ToolClassMap {
    /// Compiles each toolset's rules; rules that don't validate are skipped with a log.
    pub fn new(rules: impl IntoIterator<Item = (String, Vec<ToolClassRule>)>) -> Self {
        let mut map = Self::default();
        for (toolset, rules) in rules {
            match compile_rules(&rules) {
                Ok(compiled) => {
                    map.by_toolset.insert(toolset.clone(), compiled);
                }
                Err(e) => log::error!("[RCA] tool_classes of toolset '{toolset}' skipped: {e}"),
            }
            map.names.0.insert(toolset);
        }
        map
    }

    /// Also knows `toolsets`, such as those a run was given and the org has since deleted.
    pub fn with_toolsets(mut self, toolsets: impl IntoIterator<Item = String>) -> Self {
        self.names.0.extend(toolsets);
        self
    }

    pub fn names(&self) -> &ToolsetNames {
        &self.names
    }

    fn classify(
        &self,
        toolset: &str,
        tool: &str,
        input: &serde_json::Value,
    ) -> Option<SignalClass> {
        self.by_toolset
            .get(toolset)?
            .iter()
            .find(|rule| rule.matches(tool, input))
            .map(|rule| rule.class)
    }
}

#[derive(Debug, Clone)]
struct CompiledRule {
    tool: String,
    class: SignalClass,
    args: Vec<(String, regex::Regex)>,
}

impl CompiledRule {
    fn matches(&self, tool: &str, input: &serde_json::Value) -> bool {
        glob_matches(&self.tool, tool)
            && self
                .args
                .iter()
                .all(|(name, pattern)| match input.get(name) {
                    Some(serde_json::Value::String(text)) => pattern.is_match(text),
                    Some(value) => pattern.is_match(&value.to_string()),
                    None => false,
                })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ToolCallRecord {
    pub call_id: String,
    /// `o2_` stripped and `tools_call` unwrapped; a toolset call is `<toolset>_<tool>`.
    pub tool: String,
    /// The same key argument as the thread's, max 4 KB.
    pub key_arg: String,
    /// The `type` argument of the SearchSQL family.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_type: Option<String>,
    /// `state.status == "completed"` and, for a shell or `cli_*` call, exit code 0.
    pub success: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_count: Option<u64>,
    pub started_at_us: i64,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_type: Option<String>,
    pub signal: SignalClass,
    pub target: EvidenceTarget,
    /// Data timestamps the result showed inside `target`'s range; `None` when none or no range.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed: Option<TimeWindow>,
    /// The SQL result rows that record a change (a diff, or old and new values), max 4 KB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_rows: Option<String>,
    pub result_summary: String,
    /// For an `execute` call: the distinct tools its code ran that completed, named as `tool`
    /// is. Empty for every other call, and in records written before this field.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inner_tools: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<super::rca_run::CallCoverage>,
}

impl ToolCallRecord {
    /// The tool that names the call's class: an `execute` call's one inner tool, else `tool`.
    pub fn class_tool(&self) -> &str {
        match self.inner_tools.as_slice() {
            [inner] if self.tool == EXECUTE_TOOL => inner,
            _ => &self.tool,
        }
    }

    /// Whether the call ran `tool` (bare, `o2_` stripped): by name, by a toolset call's own
    /// tool, or as a completed tool inside an `execute` call.
    fn ran(&self, tool: &str) -> bool {
        let named =
            |name: &str| name == tool || toolset_tool(name).map(|(_, bare)| bare) == Some(tool);
        named(&self.tool)
            || (self.tool == EXECUTE_TOOL && self.inner_tools.iter().any(|inner| named(inner)))
    }

    /// The observed data timestamps, else the queried range unless the result had no rows.
    pub fn data_window(&self) -> Option<TimeWindow> {
        self.observed.or(
            match (self.result_count, self.target.start_us, self.target.end_us) {
                (Some(0), ..) => None,
                (_, Some(start), Some(end)) => Some(TimeWindow { start, end }),
                _ => None,
            },
        )
    }

    /// A change read whose query, or a change row it returned, names `reference`.
    pub fn reads_change(&self, reference: &str) -> bool {
        self.signal == SignalClass::Change
            && (names_change(reference, &self.key_arg)
                || self
                    .change_rows
                    .as_deref()
                    .is_some_and(|rows| names_change(reference, rows)))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum UnverifiedReason {
    /// No call with the cited ref (or the same tool and key argument) ran.
    NotRun,
    /// Matching calls ran, and all of them failed.
    Failed,
    /// The cited ref names more than one call.
    Ambiguous,
}

impl UnverifiedReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::NotRun => "not_run",
            Self::Failed => "failed",
            Self::Ambiguous => "ambiguous",
        }
    }
}

/// An evidence item that matches no successful tool call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UnverifiedCitation {
    pub hypothesis_id: String,
    pub evidence_id: String,
    pub tool: String,
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    pub call_ref: Option<String>,
    #[serde(default)]
    pub query: String,
    pub reason: UnverifiedReason,
}

impl UnverifiedCitation {
    pub fn of(hypothesis_id: &str, item: &EvidenceItem, reason: UnverifiedReason) -> Self {
        Self {
            hypothesis_id: hypothesis_id.to_string(),
            evidence_id: item.id.clone(),
            tool: item.tool.clone(),
            call_ref: item.call_ref.clone(),
            query: item.query.clone(),
            reason,
        }
    }
}

/// The tool log with each call's ref, computed once per verification pass.
pub struct CallLog<'a> {
    log: &'a [ToolCallRecord],
    refs: HashMap<String, Vec<&'a ToolCallRecord>>,
}

impl<'a> CallLog<'a> {
    pub fn new(log: &'a [ToolCallRecord]) -> Self {
        let mut refs: HashMap<String, Vec<&'a ToolCallRecord>> = HashMap::new();
        for record in log {
            refs.entry(call_ref(&record.call_id))
                .or_default()
                .push(record);
        }
        Self { log, refs }
    }

    /// The one call an item cites: by its ref, else (runs before refs) by its key argument.
    pub fn verify(&self, item: &EvidenceItem) -> Result<&'a ToolCallRecord, UnverifiedReason> {
        let Some(cited) = item.call_ref.as_deref() else {
            return match_citation(&item.tool, &item.query, self.log);
        };
        let records = self.refs.get(cited).map(Vec::as_slice).unwrap_or_default();
        let Some(first) = records.first() else {
            return Err(UnverifiedReason::NotRun);
        };
        // A forked session can replay one call, so records that share a call id are one call.
        if records.iter().any(|r| r.call_id != first.call_id) {
            return Err(UnverifiedReason::Ambiguous);
        }
        let tool = item.tool.strip_prefix("o2_").unwrap_or(&item.tool);
        if !first.ran(tool) {
            return Err(UnverifiedReason::NotRun);
        }
        records
            .iter()
            .find(|r| r.success)
            .copied()
            .ok_or(UnverifiedReason::Failed)
    }
}

/// A grading rule that fired.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum GradeReason {
    /// Old records' `ambiguous_cause` (more than one root cause) read as this floor.
    #[serde(alias = "ambiguous_cause")]
    NoConfirmedCause,
    NoLedger,
    NoVerifiedEvidence,
    VerifiedSupport,
    DecisiveClass,
    TwoDecisiveClassesAndRuledOut,
    SuspectChangeNotRead,
    ChangeHistoryUnreachable,
    ContradictingEvidence,
    HumanLead,
    /// `impact.window` reaches past the data the verified runtime evidence showed.
    ImpactOutsideObservedData,
}

impl GradeReason {
    /// The low-band text of a floor; `None` for every other reason.
    fn floor_text(&self) -> Option<&'static str> {
        match self {
            Self::NoConfirmedCause => Some("no confirmed cause"),
            Self::NoLedger => Some("no hypotheses recorded"),
            Self::NoVerifiedEvidence => Some("no verified evidence"),
            _ => None,
        }
    }

    /// `None` for non-caps; a `human_lead` cap names the lead's author by email local part.
    fn cap_text(&self, lead_author: Option<&str>) -> Option<String> {
        let text = match self {
            Self::SuspectChangeNotRead => "suspect change not read",
            Self::ChangeHistoryUnreachable => "change history not reachable",
            Self::ContradictingEvidence => "contradicting evidence",
            Self::ImpactOutsideObservedData => "impact window outside the observed data",
            Self::HumanLead => {
                return Some(match lead_author {
                    Some(email) => {
                        let name = email.split('@').next().unwrap_or(email);
                        format!("lead from {name}")
                    }
                    None => "lead from a person, not a tool".to_string(),
                });
            }
            _ => return None,
        };
        Some(text.to_string())
    }
}

/// One root cause's own grade, in a run with several.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CauseGrade {
    pub hypothesis_id: String,
    /// What the rules allow for this cause alone, after caps.
    pub graded: Confidence,
    #[serde(default)]
    pub decisive_classes: Vec<SignalClass>,
}

/// The band that code allows for a verdict, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConfidenceGrade {
    /// `min(claimed, graded)`, then lowered by the outcome.
    pub band: Confidence,
    pub claimed: Confidence,
    /// What the rules allow, after caps; with several root causes, the lowest cause's.
    pub graded: Confidence,
    /// The rules that fired, in order; with several root causes, the lowest cause's.
    #[serde(default)]
    pub reasons: Vec<GradeReason>,
    #[serde(default)]
    pub decisive_classes: Vec<SignalClass>,
    /// Ruled-out statements backed by a verified `rules_out`/`contradicts` item, cut to 80 chars.
    #[serde(default)]
    pub ruled_out: Vec<String>,
    #[serde(default)]
    pub unverified: Vec<UnverifiedCitation>,
    /// The subject hypothesis: the earliest root cause when there are several.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject_id: Option<String>,
    /// Author email of the cause's first steering lead, named by a `human_lead` cap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_author: Option<String>,
    /// Each root cause's own grade, in first-seen order; empty unless there are two or more.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub causes: Vec<CauseGrade>,
    /// Failed checks of ruled-out causes, then checks that capped a graded cause. A field of its
    /// own, not `reasons`, so an older node still reads the record.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disproof: Vec<DisproofNote>,
}

/// Claim, evidence level with its reason, and the caps that lowered it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ConfidenceBreakdown {
    pub claimed: Confidence,
    /// The level the evidence rules allow, before any cap.
    pub evidence: Confidence,
    /// Why the evidence allows that level, e.g. "1 decisive source (logs)".
    pub evidence_reason: String,
    /// What the next level up needs; absent at `high` and under a floor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_level: Option<String>,
    /// The caps that lowered the evidence level to `medium`.
    #[serde(default)]
    pub caps: Vec<String>,
}

impl ConfidenceGrade {
    /// The first floor that holds the band at `low`, if any.
    fn floor(&self) -> Option<GradeReason> {
        [
            GradeReason::NoLedger,
            GradeReason::NoConfirmedCause,
            GradeReason::NoVerifiedEvidence,
        ]
        .into_iter()
        .find(|r| self.reasons.contains(r))
    }

    /// The level the evidence allows before caps: the floor, else the basis rule.
    pub fn evidence_level(&self) -> Confidence {
        if self.floor().is_some() {
            Confidence::Low
        } else if self
            .reasons
            .contains(&GradeReason::TwoDecisiveClassesAndRuledOut)
        {
            Confidence::High
        } else if self.reasons.contains(&GradeReason::DecisiveClass) {
            Confidence::Medium
        } else {
            Confidence::Low
        }
    }

    /// Every cap sets `medium`, so a cap on a `medium` evidence level changed nothing and is
    /// omitted.
    fn applied_caps(&self) -> Vec<String> {
        if self.evidence_level() != Confidence::High {
            return Vec::new();
        }
        let lead_author = self.lead_author.as_deref();
        let mut caps: Vec<String> = self
            .reasons
            .iter()
            .filter_map(|r| r.cap_text(lead_author))
            .collect();
        let mut unchecked: Vec<&str> = Vec::new();
        for note in self.disproof.iter().filter(|n| !n.fails()) {
            let label = check_label(note.check);
            if !unchecked.contains(&label) {
                unchecked.push(label);
            }
        }
        if !unchecked.is_empty() {
            caps.push(format!("disproof check not done: {}", unchecked.join(", ")));
        }
        caps
    }

    /// `"<statement>" ruled out by the <check> check`, one per ineligible cause.
    fn disproved(&self) -> Vec<String> {
        let mut seen: Vec<&str> = Vec::new();
        let mut lines = Vec::new();
        for note in self.disproof.iter().filter(|n| n.fails()) {
            if seen.contains(&note.hypothesis_id.as_str()) {
                continue;
            }
            seen.push(&note.hypothesis_id);
            lines.push(format!(
                "\"{}\" ruled out by the {} check",
                note.statement,
                check_label(note.check)
            ));
        }
        lines
    }

    /// The breakdown the verdict card shows. With several root causes, the run level is the
    /// weakest cause's, so the reason counts the causes and the next level is what it needs.
    pub fn breakdown(&self) -> ConfidenceBreakdown {
        let evidence = self.evidence_level();
        let floor = self.floor().and_then(|r| r.floor_text());
        let classes: Vec<&str> = self.decisive_classes.iter().map(|c| c.as_str()).collect();
        let several = self.causes.len() > 1;
        let mut evidence_reason = match (floor, classes.len()) {
            (Some(text), _) => text.to_string(),
            (None, _) if several => self.causes_reason(),
            (None, 0) => "supporting evidence, none decisive".to_string(),
            (None, 1) => format!("1 decisive source ({})", classes[0]),
            (None, n) => format!("{n} decisive sources ({})", classes.join(" + ")),
        };
        if floor.is_none() && !self.ruled_out.is_empty() {
            let n = self.ruled_out.len();
            let noun = if n == 1 {
                "alternative"
            } else {
                "alternatives"
            };
            evidence_reason.push_str(&format!(", {n} {noun} ruled out"));
        }
        for line in self.disproved() {
            evidence_reason.push_str("; ");
            evidence_reason.push_str(&line);
        }
        let next_level = match evidence {
            _ if floor.is_some() => None,
            Confidence::Low if several => {
                Some("Medium needs a decisive source for every cause".to_string())
            }
            Confidence::Low => Some("Medium needs a decisive source".to_string()),
            Confidence::Medium => {
                let mut missing = Vec::new();
                if classes.len() < 2 {
                    missing.push(if several {
                        "a second decisive source for every cause"
                    } else {
                        "a second decisive source"
                    });
                }
                if self.ruled_out.is_empty() {
                    missing.push("a ruled-out alternative");
                }
                if self.reasons.contains(&GradeReason::ContradictingEvidence) {
                    missing.push("no contradicting evidence on the cause");
                }
                if self
                    .reasons
                    .contains(&GradeReason::ImpactOutsideObservedData)
                {
                    missing.push("an impact window inside the observed data");
                }
                (!missing.is_empty()).then(|| format!("High needs {}", missing.join(" and ")))
            }
            Confidence::High => None,
        };
        ConfidenceBreakdown {
            claimed: self.claimed,
            evidence,
            evidence_reason,
            next_level,
            caps: self.applied_caps(),
        }
    }

    /// "2 causes, each with a decisive source"; "2 causes, 1 with a decisive source".
    fn causes_reason(&self) -> String {
        let n = self.causes.len();
        let decisive = |c: &&CauseGrade| !c.decisive_classes.is_empty();
        let weakest = self
            .causes
            .iter()
            .map(|c| c.decisive_classes.len())
            .min()
            .unwrap_or(0);
        match weakest {
            0 => format!(
                "{n} causes, {} with a decisive source",
                self.causes.iter().filter(decisive).count()
            ),
            1 => format!("{n} causes, each with a decisive source"),
            _ => format!("{n} causes, each with 2 or more decisive sources"),
        }
    }

    /// Built only from the grade.
    pub fn reason_line(&self) -> String {
        let mut line = self.band.as_str().to_string();
        if min_band(self.claimed, self.band) != self.claimed {
            line.push_str(" · claimed ");
            line.push_str(self.claimed.as_str());
        }
        let floor = self.floor().and_then(|r| r.floor_text());
        // A low band set only by the model's own claim reads like the rules-allowed band.
        let floor_format =
            self.band == Confidence::Low && (floor.is_some() || self.graded == Confidence::Low);
        if floor_format {
            line.push_str(" · ");
            line.push_str(floor.unwrap_or("one class of supporting evidence"));
            let not_run = self
                .unverified
                .iter()
                .filter(|c| c.reason == UnverifiedReason::NotRun)
                .count();
            match not_run {
                0 => {}
                1 => line.push_str(" · 1 citation did not run"),
                n => line.push_str(&format!(" · {n} citations did not run")),
            }
            for disproved in self.disproved() {
                line.push_str(" · ");
                line.push_str(&disproved);
            }
            return line;
        }
        if self.causes.len() > 1 {
            line.push_str(&format!(" · {} causes", self.causes.len()));
        }
        if !self.decisive_classes.is_empty() {
            let classes: Vec<&str> = self.decisive_classes.iter().map(|c| c.as_str()).collect();
            line.push_str(" · decisive: ");
            line.push_str(&classes.join(" + "));
        }
        if !self.ruled_out.is_empty() {
            line.push_str(" · ruled out: ");
            line.push_str(&self.ruled_out.join(", "));
        }
        let caps = self.applied_caps();
        if !caps.is_empty() {
            line.push_str(" · capped: ");
            line.push_str(&caps.join(", "));
        }
        for disproved in self.disproved() {
            line.push_str(" · ");
            line.push_str(&disproved);
        }
        line
    }
}

/// The grade of one cause hypothesis, before the run takes it.
struct CauseGrading {
    graded: Confidence,
    reasons: Vec<GradeReason>,
    decisive_classes: Vec<SignalClass>,
    lead_author: Option<String>,
}

/// Key argument as compared: JSON objects/arrays by value, else normalized text.
#[derive(Debug, Clone, PartialEq)]
pub enum MatchKey {
    Json(serde_json::Value),
    Text(String),
}

impl MatchKey {
    pub fn of(key_arg: &str) -> Self {
        let text = normalize_key_arg(cut_bytes(key_arg, KEY_ARG_MAX_BYTES));
        match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(value) if value.is_object() || value.is_array() => Self::Json(value),
            _ => Self::Text(text),
        }
    }
}

/// The `type` argument of the SearchSQL family; `None` for every other tool.
pub fn stream_type(tool: &str, input: &serde_json::Value) -> Option<String> {
    if !SEARCH_TOOLS.contains(&tool) {
        return None;
    }
    input
        .get("type")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

/// From the bare tool name and unwrapped input, never from the ledger.
pub fn signal_class(tool: &str, input: &serde_json::Value) -> SignalClass {
    if tool == COMPARE_SERVICE_VERSIONS {
        return SignalClass::Change;
    }
    if SEARCH_TOOLS.contains(&tool) {
        return match input.get("type").and_then(serde_json::Value::as_str) {
            Some("metrics") => SignalClass::Metrics,
            Some("traces") => SignalClass::Traces,
            _ => SignalClass::Logs,
        };
    }
    // Before the PromQL check: `PrometheusSeries` is parsed as PromQL but is context.
    if CONTEXT_TOOLS.contains(&tool) {
        return SignalClass::Context;
    }
    if is_prometheus_tool(tool) || METRIC_READ_TOOLS.contains(&tool) {
        return SignalClass::Metrics;
    }
    if matches!(
        tool,
        "GetLatestTraces" | "GetServiceGraphEdgeTrend" | "GetTraceDAG" | "GetTraceDetails"
    ) {
        return SignalClass::Traces;
    }
    if tool == "ExecuteCode" || tool.starts_with("custom_") {
        return SignalClass::Unclassified;
    }
    let command = ["command", "cmd"]
        .iter()
        .find_map(|k| input.get(*k).and_then(serde_json::Value::as_str));
    if command.is_some_and(reads_diff) {
        return SignalClass::Change;
    }
    if tool.starts_with("cli_") {
        return SignalClass::Infra;
    }
    match toolset_tool(tool) {
        Some((_, t)) if TOOLSET_DIFF_TOOLS.contains(&t) => SignalClass::Change,
        Some((_, t)) if TOOLSET_CODE_TOOLS.contains(&t) => SignalClass::Context,
        _ => SignalClass::Unclassified,
    }
}

/// A toolset call's class from its own toolset, tool and arguments: the code-tool rules first,
/// then the toolset's; never the shell or `cli_` heuristics.
pub fn toolset_signal_class(
    toolset: &str,
    tool: &str,
    args: &serde_json::Value,
    classes: &ToolClassMap,
) -> SignalClass {
    if TOOLSET_DIFF_TOOLS.contains(&tool) {
        SignalClass::Change
    } else if TOOLSET_CODE_TOOLS.contains(&tool) {
        SignalClass::Context
    } else {
        classes
            .classify(toolset, tool, args)
            .unwrap_or(SignalClass::Unclassified)
    }
}

/// Whether `<toolset>_*` could name a first-party or built-in tool, or an agent permission.
pub fn collides_with_first_party_tools(toolset: &str) -> bool {
    NOT_TOOLSET_SERVERS.contains(&toolset)
        || FIRST_PARTY_TOOLS
            .iter()
            .chain(&AGENT_PERMISSIONS)
            .filter_map(|tool| tool.split_once('_'))
            .any(|(prefix, _)| prefix == toolset)
}

/// Checks a toolset's `tool_classes` as saved: count, tool globs, classes and regexes.
pub fn validate_tool_classes(rules: &[ToolClassRule]) -> Result<(), String> {
    compile_rules(rules).map(|_| ())
}

fn compile_rules(rules: &[ToolClassRule]) -> Result<Vec<CompiledRule>, String> {
    if rules.len() > MAX_TOOL_CLASS_RULES {
        return Err(format!(
            "`tool_classes` has {} rules; at most {MAX_TOOL_CLASS_RULES} are allowed",
            rules.len()
        ));
    }
    rules
        .iter()
        .map(|rule| {
            let chars = rule.tool.chars().count();
            if chars == 0
                || chars > MAX_TOOL_GLOB_CHARS
                || rule
                    .tool
                    .chars()
                    .any(|c| c.is_whitespace() || c.is_control())
            {
                return Err(format!(
                    "`tool_classes` tool '{}' must be 1 to {MAX_TOOL_GLOB_CHARS} characters \
                     without whitespace",
                    rule.tool
                ));
            }
            if rule.class == SignalClass::Unclassified {
                return Err(format!(
                    "`tool_classes` rule for '{}' needs a class other than unclassified",
                    rule.tool
                ));
            }
            let args = rule
                .args
                .iter()
                .flatten()
                .map(|(name, pattern)| {
                    regex::Regex::new(pattern)
                        .map(|re| (name.clone(), re))
                        .map_err(|e| format!("`tool_classes` pattern for '{name}': {e}"))
                })
                .collect::<Result<_, _>>()?;
            Ok(CompiledRule {
                tool: as_agent_tool_glob(&rule.tool),
                class: rule.class,
                args,
            })
        })
        .collect()
}

/// `glob` with the agent's character rule for tool names, since a part's name went through it;
/// the agent replaces each UTF-16 code unit.
fn as_agent_tool_glob(glob: &str) -> String {
    glob.encode_utf16()
        .map(|unit| match u8::try_from(unit).map(char::from) {
            Ok(c) if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '*') => c,
            _ => '_',
        })
        .collect()
}

/// `*` is any run of characters, the rest literal, the whole name.
fn glob_matches(glob: &str, name: &str) -> bool {
    let parts: Vec<&str> = glob.split('*').collect();
    let [first, .., last] = parts.as_slice() else {
        return glob == name;
    };
    if !name.starts_with(first) || name.len() < first.len() + last.len() {
        return false;
    }
    let mut at = first.len();
    for middle in &parts[1..parts.len() - 1] {
        match name[at..].find(middle) {
            Some(found) => at += found + middle.len(),
            None => return false,
        }
    }
    name.len() - last.len() >= at && name.ends_with(last)
}

/// Server names are `[a-z0-9-]` only, so the server ends at the first `_`; servers the operator
/// configured count too, so this alone never makes a call an org toolset's.
fn toolset_tool(tool: &str) -> Option<(&str, &str)> {
    let (server, bare) = tool.split_once('_')?;
    let is_server = !server.is_empty()
        && !FIRST_PARTY_TOOLS.contains(&tool)
        && server
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !NOT_TOOLSET_SERVERS.contains(&server);
    (is_server && !bare.is_empty()).then_some((server, bare))
}

/// Whether `tool` is one of the three PromQL query tools.
pub fn is_prometheus_tool(tool: &str) -> bool {
    PROMETHEUS_TOOLS.contains(&tool)
}

/// Collapses whitespace, trims, and drops one trailing `;`.
pub fn normalize_key_arg(s: &str) -> String {
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    match collapsed.strip_suffix(';') {
        Some(rest) => rest.trim_end().to_string(),
        None => collapsed,
    }
}

/// The longest prefix of `s` within `max` bytes that ends on a char boundary.
pub fn cut_bytes(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// A tool call's citation ref: the top 30 bits of SHA-256 of its call id, as 6 base32 chars.
pub fn call_ref(call_id: &str) -> String {
    let digest = Sha256::digest(call_id.as_bytes());
    let bits = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) >> 2;
    (0..CALL_REF_LEN)
        .map(|i| char::from(CALL_REF_ALPHABET[((bits >> (25 - 5 * i)) & 31) as usize]))
        .collect()
}

/// Whether `s` has the shape of a call ref.
pub fn is_call_ref(s: &str) -> bool {
    s.len() == CALL_REF_LEN && s.bytes().all(|b| CALL_REF_ALPHABET.contains(&b))
}

/// `output` without the `[ref xxxxxx]` line o2-ai appends to every tool result for citation.
pub fn strip_call_ref(output: &str) -> &str {
    let body = output.trim_end();
    let (head, last) = body.rsplit_once('\n').unwrap_or(("", body));
    let is_marker = last
        .strip_prefix("[ref ")
        .and_then(|rest| rest.strip_suffix(']'))
        .is_some_and(is_call_ref);
    if is_marker { head.trim_end() } else { output }
}

/// Same bare tool and normalized, cut key argument; earliest success wins, else `Failed`/`NotRun`.
/// A citation of a code toolset call also matches by what the call read ([code_citation_matches]).
pub fn match_citation<'a>(
    tool: &str,
    query: &str,
    log: &'a [ToolCallRecord],
) -> Result<&'a ToolCallRecord, UnverifiedReason> {
    let tool = tool.strip_prefix("o2_").unwrap_or(tool);
    let cited = MatchKey::of(query);
    let mut matched = false;
    let mut best: Option<&ToolCallRecord> = None;
    for record in log.iter().filter(|r| {
        (r.tool == tool || toolset_tool(&r.tool).map(|(_, bare)| bare) == Some(tool))
            && (MatchKey::of(&r.key_arg) == cited || code_citation_matches(r, &cited))
    }) {
        matched = true;
        if !record.success {
            continue;
        }
        let earlier = best.is_none_or(|b| {
            (record.started_at_us, record.call_id.as_str()) < (b.started_at_us, b.call_id.as_str())
        });
        if earlier {
            best = Some(record);
        }
    }
    match best {
        Some(record) => Ok(record),
        None if matched => Err(UnverifiedReason::Failed),
        None => Err(UnverifiedReason::NotRun),
    }
}

/// Whether a citation names what a code toolset call read, with arguments that differ only in
/// the line range: a bare value equal to the call's one other argument (a path, a sha), or the
/// same other arguments with a line range inside the call's range (none read the whole file).
fn code_citation_matches(record: &ToolCallRecord, cited: &MatchKey) -> bool {
    let is_code_tool = toolset_tool(&record.tool)
        .is_some_and(|(_, t)| TOOLSET_CODE_TOOLS.contains(&t) || TOOLSET_DIFF_TOOLS.contains(&t));
    if !is_code_tool {
        return false;
    }
    let MatchKey::Json(serde_json::Value::Object(call)) = MatchKey::of(&record.key_arg) else {
        return false;
    };
    let (call_range, call_rest) = split_line_range(&call);
    match cited {
        MatchKey::Text(text) => {
            call_rest.len() == 1
                && call_rest
                    .values()
                    .next()
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|v| normalize_key_arg(v) == *text)
        }
        MatchKey::Json(serde_json::Value::Object(cited)) => {
            let (cited_range, cited_rest) = split_line_range(cited);
            cited_rest == call_rest
                && (cited_range == (None, None)
                    || (call_range.0.unwrap_or(1) <= cited_range.0.unwrap_or(1)
                        && cited_range.1.unwrap_or(i64::MAX) <= call_range.1.unwrap_or(i64::MAX)))
        }
        MatchKey::Json(_) => false,
    }
}

/// `(start_line, end_line)` and the remaining arguments of a code toolset call.
fn split_line_range(
    args: &serde_json::Map<String, serde_json::Value>,
) -> (
    (Option<i64>, Option<i64>),
    serde_json::Map<String, serde_json::Value>,
) {
    let line = |key: &str| args.get(key).and_then(serde_json::Value::as_i64);
    let rest = args
        .iter()
        .filter(|(k, _)| !LINE_RANGE_ARGS.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    ((line("start_line"), line("end_line")), rest)
}

/// The lower of two bands. `Confidence` has no usable `Ord` (High is declared first).
pub fn min_band(a: Confidence, b: Confidence) -> Confidence {
    match (a, b) {
        (Confidence::Low, _) | (_, Confidence::Low) => Confidence::Low,
        (Confidence::Medium, _) | (_, Confidence::Medium) => Confidence::Medium,
        _ => Confidence::High,
    }
}

/// `ledger: None` means the agent never called `record_hypothesis`.
pub fn grade_confidence(
    verdict: &SubmittedVerdict,
    ledger: Option<&EvidenceLedger>,
    blind_spots: &[BlindSpot],
    tool_log: &[ToolCallRecord],
    steer_authors: &BTreeMap<String, String>,
) -> ConfidenceGrade {
    grade_confidence_with(
        verdict,
        ledger,
        blind_spots,
        tool_log,
        steer_authors,
        &GradeTrust::default(),
    )
}

/// Grades every root and contributing cause as eligible: disproof checks are not enforced.
pub fn grade_confidence_with(
    verdict: &SubmittedVerdict,
    ledger: Option<&EvidenceLedger>,
    blind_spots: &[BlindSpot],
    tool_log: &[ToolCallRecord],
    steer_authors: &BTreeMap<String, String>,
    trust: &GradeTrust,
) -> ConfidenceGrade {
    grade_confidence_checked(
        verdict,
        ledger,
        blind_spots,
        tool_log,
        steer_authors,
        trust,
        &CauseEligibility::unchecked(ledger),
    )
}

/// Grades only the causes `eligibility` keeps; a cause with a check not done is capped at medium.
pub fn grade_confidence_checked(
    verdict: &SubmittedVerdict,
    ledger: Option<&EvidenceLedger>,
    blind_spots: &[BlindSpot],
    tool_log: &[ToolCallRecord],
    steer_authors: &BTreeMap<String, String>,
    trust: &GradeTrust,
    eligibility: &CauseEligibility,
) -> ConfidenceGrade {
    let hypotheses = ledger.map(|l| l.hypotheses.as_slice()).unwrap_or_default();
    let coverage_aware = hypotheses.iter().any(|h| {
        h.evidence.iter().any(|item| {
            item.claim_scope.is_some()
                && matches!(item.polarity, Polarity::RulesOut | Polarity::Contradicts)
        })
    }) || tool_log.iter().any(|record| {
        record.coverage.as_ref().is_some_and(|coverage| {
            coverage.has_grading_metadata() || record.tool == COMPARE_SERVICE_VERSIONS
        })
    });

    // Verify every item of every hypothesis.
    let calls = CallLog::new(tool_log);
    let mut unverified = Vec::new();
    let verified: Vec<Vec<Option<&ToolCallRecord>>> = hypotheses
        .iter()
        .map(|h| {
            h.evidence
                .iter()
                .map(|item| match calls.verify(item) {
                    Ok(record) => Some(record),
                    Err(reason) => {
                        unverified.push(UnverifiedCitation::of(&h.id, item, reason));
                        None
                    }
                })
                .collect()
        })
        .collect();

    let subject_id = graded_subject(hypotheses, eligibility).map(|h| h.id.clone());
    let subject = subject_id
        .as_deref()
        .and_then(|id| hypotheses.iter().position(|h| h.id == id));

    let cause_unknown = verdict
        .probable_cause
        .trim()
        .eq_ignore_ascii_case("cause unknown");
    // Two or more root causes are graded one by one; otherwise the subject is the one cause.
    let mut roots: Vec<usize> = (0..hypotheses.len())
        .filter(|&i| {
            hypotheses[i].status == HypothesisStatus::RootCause
                && eligibility.is_eligible(&hypotheses[i].id)
        })
        .collect();
    roots.sort_by_key(|&i| hypotheses[i].first_seen_seq);
    let several = roots.len() > 1 && !cause_unknown;
    let graded_ids: Vec<usize> = if several {
        roots
    } else {
        subject.into_iter().collect()
    };

    // Verified items of one hypothesis with their signal class.
    let items_of = |i: usize| {
        hypotheses[i]
            .evidence
            .iter()
            .zip(&verified[i])
            .filter_map(|(item, rec)| {
                rec.map(|r| {
                    let strength = if coverage_aware {
                        effective_strength(item, r)
                    } else {
                        item.strength
                    };
                    (item.polarity, strength, r)
                })
            })
    };

    // A run from before the server sent its window falls back to the agent's impact window.
    let rule_out_at = eligibility
        .rule_out_at_us
        .or_else(|| Some(verdict.impact.as_ref()?.window?.start));
    let ruled_out: Vec<String> = hypotheses
        .iter()
        .zip(&verified)
        .enumerate()
        .filter(|(i, (h, recs))| {
            !graded_ids.contains(i)
                && h.status == HypothesisStatus::RuledOut
                && if coverage_aware {
                    rules_out_at(h, recs, trust, rule_out_at, eligibility.analysis_window)
                } else {
                    h.evidence.iter().zip(recs.iter()).any(|(item, rec)| {
                        rec.is_some_and(|r| {
                            !r.coverage
                                .as_ref()
                                .is_some_and(super::rca_run::CallCoverage::known_incomplete)
                        }) && matches!(item.polarity, Polarity::RulesOut | Polarity::Contradicts)
                    })
                }
        })
        .map(|(_, (h, _))| h.statement.chars().take(RULED_OUT_MAX_CHARS).collect())
        .collect();

    // Floors every cause shares.
    let has_confirmed =
        !eligibility.eligible_roots.is_empty() || !eligibility.eligible_contributing.is_empty();
    let mut shared_floors = Vec::new();
    if cause_unknown || !has_confirmed {
        shared_floors.push(GradeReason::NoConfirmedCause);
    }
    if ledger.is_none() {
        shared_floors.push(GradeReason::NoLedger);
    }
    // The suspect change belongs to one of the causes, so a read of it by any cause counts.
    let change_read = verdict.suspect_change.as_ref().is_some_and(|change| {
        graded_ids.iter().any(|&i| {
            verified[i].iter().flatten().any(|r| {
                if coverage_aware {
                    cited_change(&change.reference, r)
                } else {
                    r.reads_change(&change.reference)
                }
            })
        })
    });
    let change_unreachable = blind_spots.iter().any(|b| b.axis == BlindSpotAxis::Change);
    let impact_outside =
        impact_outside_evidence(verdict, verified.iter().flatten().flatten().copied());

    let grade_cause = |cause: Option<usize>| {
        let items: Vec<(Polarity, Strength, &ToolCallRecord)> =
            cause.map(|i| items_of(i).collect()).unwrap_or_default();
        let mut decisive_classes: Vec<SignalClass> = Vec::new();
        let mut decisive = Vec::new();
        for (polarity, strength, record) in &items {
            let signal = &record.signal;
            if *polarity == Polarity::Supports
                && *strength == Strength::Decisive
                && signal.counts()
                && !decisive_classes.contains(signal)
            {
                decisive_classes.push(*signal);
            }
            if *polarity == Polarity::Supports && *strength == Strength::Decisive && signal.counts()
            {
                decisive.push(*record);
            }
        }
        let independent = if coverage_aware {
            independent_classes(&decisive)
        } else {
            decisive_classes.len()
        };
        let has_support = items.iter().any(|(p, ..)| *p == Polarity::Supports);
        let has_contradiction = items.iter().any(|(p, ..)| *p == Polarity::Contradicts);

        // Floors, then the basis.
        let mut reasons = shared_floors.clone();
        if ledger.is_some() && !has_support {
            reasons.push(GradeReason::NoVerifiedEvidence);
        }
        let mut graded = if !reasons.is_empty() {
            Confidence::Low
        } else if independent >= 2 && !ruled_out.is_empty() && !has_contradiction {
            reasons.push(GradeReason::TwoDecisiveClassesAndRuledOut);
            Confidence::High
        } else if !decisive_classes.is_empty() {
            reasons.push(GradeReason::DecisiveClass);
            Confidence::Medium
        } else {
            reasons.push(GradeReason::VerifiedSupport);
            Confidence::Low
        };

        let steer_leads = || {
            cause
                .into_iter()
                .flat_map(|i| &hypotheses[i].lead_ids)
                .filter(|l| l.starts_with(STEER_ID_PREFIX))
        };
        // Caps, in order. They matter only above the floor.
        if graded != Confidence::Low {
            let caps = [
                (
                    verdict.suspect_change.is_some() && !change_read,
                    GradeReason::SuspectChangeNotRead,
                ),
                (change_unreachable, GradeReason::ChangeHistoryUnreachable),
                (has_contradiction, GradeReason::ContradictingEvidence),
                (steer_leads().next().is_some(), GradeReason::HumanLead),
                (impact_outside, GradeReason::ImpactOutsideObservedData),
            ];
            for (fired, reason) in caps {
                if fired {
                    reasons.push(reason);
                    graded = min_band(graded, Confidence::Medium);
                }
            }
            if cause.is_some_and(|i| eligibility.is_capped(&hypotheses[i].id)) {
                graded = min_band(graded, Confidence::Medium);
            }
        }
        // The first steering lead of the cause whose author is known.
        let lead_author = steer_leads().find_map(|l| steer_authors.get(l).cloned());
        CauseGrading {
            graded,
            reasons,
            decisive_classes,
            lead_author,
        }
    };

    // The run takes the weakest cause's grade; on a tie, the earliest cause's.
    let (weakest, causes) = if several {
        let grades: Vec<(usize, CauseGrading)> = graded_ids
            .iter()
            .map(|&i| (i, grade_cause(Some(i))))
            .collect();
        let causes = grades
            .iter()
            .map(|(i, g)| CauseGrade {
                hypothesis_id: hypotheses[*i].id.clone(),
                graded: g.graded,
                decisive_classes: g.decisive_classes.clone(),
            })
            .collect();
        let weakest = grades.into_iter().map(|(_, g)| g).reduce(|a, b| {
            if min_band(a.graded, b.graded) == a.graded {
                a
            } else {
                b
            }
        });
        (weakest, causes)
    } else {
        (None, Vec::new())
    };
    let CauseGrading {
        graded,
        reasons,
        decisive_classes,
        lead_author,
    } = weakest.unwrap_or_else(|| grade_cause(subject));

    let graded_cause = |id: &str| {
        graded_ids
            .iter()
            .chain(subject.iter())
            .any(|&i| hypotheses[i].id == id)
    };
    let disproof = eligibility
        .ineligible
        .iter()
        .chain(
            eligibility
                .capped
                .iter()
                .filter(|n| graded_cause(&n.hypothesis_id)),
        )
        .cloned()
        .collect();
    let claimed = verdict.claimed_confidence;
    ConfidenceGrade {
        band: min_band(claimed, graded),
        claimed,
        graded,
        reasons,
        decisive_classes,
        ruled_out,
        unverified,
        subject_id,
        lead_author,
        causes,
        disproof,
    }
}

/// Context calls are not observations of the failure, so only runtime evidence bounds the window.
fn impact_outside_evidence<'a>(
    verdict: &SubmittedVerdict,
    verified: impl Iterator<Item = &'a ToolCallRecord>,
) -> bool {
    let Some(window) = verdict.impact.as_ref().and_then(|i| i.window) else {
        return false;
    };
    let covered = verified
        .filter(|r| r.signal.counts())
        .filter_map(ToolCallRecord::data_window)
        .reduce(|a, b| TimeWindow {
            start: a.start.min(b.start),
            end: a.end.max(b.end),
        });
    covered.is_some_and(|c| {
        window.start < c.start.saturating_sub(DATA_WINDOW_SLACK_US)
            || window.end > c.end.saturating_add(DATA_WINDOW_SLACK_US)
    })
}

/// The earliest eligible root, else contributing cause, else the leading hypothesis still standing.
fn graded_subject<'a>(
    hypotheses: &'a [Hypothesis],
    eligibility: &CauseEligibility,
) -> Option<&'a Hypothesis> {
    let earliest = |ids: &[String]| {
        hypotheses
            .iter()
            .filter(|h| ids.contains(&h.id))
            .min_by_key(|h| h.first_seen_seq)
    };
    earliest(&eligibility.eligible_roots)
        .or_else(|| earliest(&eligibility.eligible_contributing))
        .or_else(|| {
            hypotheses
                .iter()
                .filter(|h| !eligibility.is_ineligible(&h.id))
                .filter_map(|h| status_rank(h.status).map(|rank| ((rank, h.first_seen_seq), h)))
                .min_by_key(|(key, _)| *key)
                .map(|(_, h)| h)
        })
}

/// An `inconclusive` or `blocked` outcome lowers the band to `low`; it never raises it. A cause
/// graded below medium (the only cause, or the weakest of several) is already `low` and its basis
/// says why (no decisive source), so it gains no floor: "no confirmed cause" would deny the cause
/// the card shows.
pub fn apply_outcome(grade: &mut ConfidenceGrade, outcome: RcaOutcome, reason: OutcomeReason) {
    if !matches!(outcome, RcaOutcome::Inconclusive | RcaOutcome::Blocked) {
        return;
    }
    grade.band = Confidence::Low;
    if reason == OutcomeReason::CauseBelowMedium {
        return;
    }
    if !grade.reasons.contains(&GradeReason::NoConfirmedCause) {
        grade.reasons.push(GradeReason::NoConfirmedCause);
    }
}

/// Whether a diff read's key argument names `reference`: its PR number or SHA, else all of it.
pub fn names_change(reference: &str, key_arg: &str) -> bool {
    let reference = reference.trim();
    if reference.is_empty() {
        return false;
    }
    let read: Vec<String> = tokens(key_arg).map(str::to_ascii_lowercase).collect();
    let prs = pr_numbers(reference);
    let shas: Vec<String> = tokens(reference)
        .filter(|t| is_sha(t))
        .map(str::to_ascii_lowercase)
        .collect();
    if prs.is_empty() && shas.is_empty() {
        return key_arg
            .to_ascii_lowercase()
            .contains(&reference.to_ascii_lowercase());
    }
    read.iter().any(|t| {
        prs.contains(&t.as_str())
            || (is_sha(t) && shas.iter().any(|s| s.starts_with(t) || t.starts_with(s)))
    })
}

/// Alphanumeric runs of `s`.
fn tokens(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
}

/// PR numbers a reference names: `#812`, `PR 812`, `pull/812`, `MR !812`.
fn pr_numbers(reference: &str) -> Vec<&str> {
    let is_number = |t: &str| t.bytes().all(|b| b.is_ascii_digit());
    let mut numbers: Vec<&str> = reference
        .split(['#', '!'])
        .skip(1)
        .filter_map(|rest| rest.split(|c: char| !c.is_ascii_digit()).next())
        .filter(|t| !t.is_empty())
        .collect();
    let words: Vec<&str> = tokens(reference).collect();
    for pair in words.windows(2) {
        let names_pr = ["pr", "pull", "pulls", "mr"]
            .iter()
            .any(|w| pair[0].eq_ignore_ascii_case(w));
        if names_pr && is_number(pair[1]) && !numbers.contains(&pair[1]) {
            numbers.push(pair[1]);
        }
    }
    numbers
}

/// A hex run of commit-SHA length with at least one digit, so a plain word is not one.
fn is_sha(t: &str) -> bool {
    (7..=40).contains(&t.len())
        && t.bytes().all(|b| b.is_ascii_hexdigit())
        && t.bytes().any(|b| b.is_ascii_digit())
}

/// `gh pr diff`, `gh api …/commits/<sha>`, `git show`, `git diff`; not commit lists.
fn reads_diff(command: &str) -> bool {
    command
        .split(['\n', ';', '|', '&'])
        .any(|segment| segment_reads_diff(&segment.split_whitespace().collect::<Vec<_>>()))
}

fn segment_reads_diff(tokens: &[&str]) -> bool {
    tokens.iter().enumerate().any(|(i, t)| match *t {
        "git" => git_subcommand(&tokens[i + 1..]).is_some_and(|s| s == "show" || s == "diff"),
        "gh" => match tokens.get(i + 1).copied() {
            Some("pr") => tokens.get(i + 2) == Some(&"diff"),
            Some("api") => tokens[i + 2..].iter().any(|a| {
                a.split_once("/commits/").is_some_and(|(_, sha)| {
                    !sha.trim_matches(|c| c == '/' || c == '"' || c == '\'')
                        .is_empty()
                })
            }),
            _ => false,
        },
        _ => false,
    })
}

/// The first non-option token after `git`; `-C <path>` and `-c <k=v>` take an argument.
fn git_subcommand<'a>(args: &[&'a str]) -> Option<&'a str> {
    let mut iter = args.iter();
    while let Some(a) = iter.next() {
        match *a {
            "-C" | "-c" => {
                iter.next();
            }
            a if a.starts_with('-') => {}
            a => return Some(a),
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::meta::oncall::rca_run::{
        LedgerCall, RcaOutcome, SuspectChangeState,
        fixtures::{
            BASH, PROM, SQL, TRACES, hyp, hyp_input, item, logs, prom, rec, shell, spot, submitted,
            suspect, traces,
        },
    };

    /// Normalization, earliest successful wins, failed vs not run.
    #[test]
    fn match_citation_follows_the_matching_rule() {
        assert_eq!(
            normalize_key_arg("  SELECT  *\n\tFROM t ; "),
            "SELECT * FROM t"
        );
        assert_eq!(normalize_key_arg("a;;"), "a;");

        let log = [
            rec("c3", SQL, "SELECT * FROM t", json!({}), 10, false),
            rec("c4", SQL, "SELECT *  FROM t;", json!({}), 30, true),
            rec("c2", SQL, "SELECT * FROM t", json!({}), 20, true),
            rec("c1", SQL, "SELECT * FROM t", json!({}), 20, true),
            rec("c5", SQL, "only failed", json!({}), 5, false),
        ];
        // The failed one is earliest; the earliest successful wins, ties by call id.
        assert_eq!(
            match_citation(SQL, "SELECT *\nFROM t;", &log)
                .unwrap()
                .call_id,
            "c1"
        );
        assert_eq!(
            match_citation(SQL, "only failed", &log),
            Err(UnverifiedReason::Failed)
        );
        assert_eq!(
            match_citation(SQL, "never", &log),
            Err(UnverifiedReason::NotRun)
        );
        assert_eq!(
            match_citation(PROM, "SELECT * FROM t", &log),
            Err(UnverifiedReason::NotRun)
        );
    }

    /// The vectors are shared with o2-ai's `call-ref.mjs` tests, so both sides derive one ref.
    #[test]
    fn call_refs_match_the_agent_plugin() {
        assert_eq!(call_ref("call_00_R2kN2KqPypQ2Ejqtjtkf9715"), "tkx3uh");
        assert_eq!(call_ref("toolu_01A09q90qw90lq917835lq9"), "kfr7ab");
        assert_eq!(call_ref("call_1"), "oqmw7z");
    }

    #[test]
    fn only_a_trailing_ref_line_is_stripped_from_tool_output() {
        assert_eq!(strip_call_ref("{\"a\":1}\n\n[ref tkx3uh]"), "{\"a\":1}");
        assert_eq!(strip_call_ref("a\nb\n[ref tkx3uh]\n"), "a\nb");
        assert_eq!(strip_call_ref("[ref tkx3uh]"), "");
        for kept in [
            "a\n[ref TKX3UH]",
            "a\n[ref tkx3u]",
            "a [ref tkx3uh]",
            "a\n[ref tkx3uh] tail",
        ] {
            assert_eq!(strip_call_ref(kept), kept);
        }
    }

    /// A ref binds to its own call even when another call ran the same query.
    #[test]
    fn a_ref_cites_exactly_one_call() {
        let log = [
            rec("c1", SQL, "SELECT 1", json!({}), 1, true),
            rec("c2", SQL, "SELECT 1", json!({}), 2, true),
            rec("c3", PROM, "up", json!({}), 3, false),
            // call_20569 and call_23557 share the ref `ccglip`.
            prom("call_20569", "a", 4),
            prom("call_23557", "b", 5),
            // A forked session replays a call under the same id.
            rec("c4", PROM, "c", json!({}), 6, false),
            prom("c4", "c", 7),
        ];
        let calls = CallLog::new(&log);
        let verify = |tool: &str, call_ref: Option<String>, query: &str| {
            calls
                .verify(&EvidenceItem {
                    id: "e1".into(),
                    tool: tool.into(),
                    call_ref,
                    query: query.into(),
                    polarity: Polarity::Supports,
                    strength: Strength::Decisive,
                    observation: String::new(),
                    first_cited_seq: 1,
                    claim_scope: None,
                })
                .map(|r| (r.call_id.as_str(), r.started_at_us))
        };
        assert_eq!(verify(SQL, Some(call_ref("c2")), ""), Ok(("c2", 2)));
        assert_eq!(verify(SQL, None, "SELECT 1"), Ok(("c1", 1)));
        assert_eq!(
            verify(PROM, Some(call_ref("c3")), ""),
            Err(UnverifiedReason::Failed)
        );
        assert_eq!(
            verify(PROM, Some(call_ref("c2")), "SELECT 1"),
            Err(UnverifiedReason::NotRun)
        );
        assert_eq!(
            verify(SQL, Some("aaaaaa".into()), ""),
            Err(UnverifiedReason::NotRun)
        );
        assert_eq!(call_ref("call_20569"), call_ref("call_23557"));
        assert_eq!(
            verify(PROM, Some(call_ref("call_20569")), ""),
            Err(UnverifiedReason::Ambiguous)
        );
        assert_eq!(verify(PROM, Some(call_ref("c4")), ""), Ok(("c4", 7)));
    }

    /// A Code Mode `execute` call verifies a citation of a tool its code ran and completed.
    #[test]
    fn an_execute_ref_cites_the_tools_its_code_ran() {
        let code = |id: &str, inner: &[&str], success: bool| ToolCallRecord {
            inner_tools: inner.iter().map(|t| t.to_string()).collect(),
            ..rec(
                id,
                EXECUTE_TOOL,
                "await tools.o2.SearchSQL({})",
                json!({}),
                1,
                success,
            )
        };
        let log = [
            code("x1", &[SQL], true),
            // The inner call that errored is not listed.
            code("x2", &[], true),
            code("x3", &[SQL], false),
            code("x4", &[SQL, "github_get_commit"], true),
        ];
        let calls = CallLog::new(&log);
        let verify = |tool: &str, id: &str| {
            calls
                .verify(&EvidenceItem {
                    id: "e1".into(),
                    tool: tool.into(),
                    call_ref: Some(call_ref(id)),
                    query: String::new(),
                    polarity: Polarity::Supports,
                    strength: Strength::Decisive,
                    observation: String::new(),
                    first_cited_seq: 1,
                })
                .map(|r| r.call_id.as_str())
        };
        assert_eq!(verify("o2_SearchSQL", "x1"), Ok("x1"));
        assert_eq!(verify(SQL, "x1"), Ok("x1"));
        assert_eq!(verify("o2_PromQL", "x1"), Err(UnverifiedReason::NotRun));
        assert_eq!(verify(PROM, "x1"), Err(UnverifiedReason::NotRun));
        assert_eq!(verify(SQL, "x2"), Err(UnverifiedReason::NotRun));
        assert_eq!(verify(SQL, "x3"), Err(UnverifiedReason::Failed));
        assert_eq!(verify("get_commit", "x4"), Ok("x4"));
        // Citing `execute` itself is unchanged.
        assert_eq!(verify(EXECUTE_TOOL, "x1"), Ok("x1"));
        assert_eq!(verify(EXECUTE_TOOL, "x2"), Ok("x2"));
        // Only an `execute` call's inner tools count.
        let other = [ToolCallRecord {
            inner_tools: vec![SQL.into()],
            ..prom("p1", "up", 1)
        }];
        let calls = CallLog::new(&other);
        let item = EvidenceItem {
            id: "e1".into(),
            tool: SQL.into(),
            call_ref: Some(call_ref("p1")),
            query: String::new(),
            polarity: Polarity::Supports,
            strength: Strength::Decisive,
            observation: String::new(),
            first_cited_seq: 1,
        };
        assert_eq!(calls.verify(&item), Err(UnverifiedReason::NotRun));
        // A ref two calls share stays ambiguous when one of them is an `execute` call, whichever
        // tool is cited; a ref no call has is not run.
        let shared = [
            code("call_20569", &[SQL], true),
            ToolCallRecord {
                inner_tools: Vec::new(),
                ..rec("call_23557", SQL, "SELECT 1", json!({}), 2, true)
            },
        ];
        assert_eq!(call_ref("call_20569"), call_ref("call_23557"));
        let calls = CallLog::new(&shared);
        for tool in [SQL, "o2_SearchSQL", EXECUTE_TOOL] {
            let cite = |call_ref: String| EvidenceItem {
                call_ref: Some(call_ref),
                tool: tool.into(),
                ..item.clone()
            };
            assert_eq!(
                calls.verify(&cite(call_ref("call_20569"))).map(|_| ()),
                Err(UnverifiedReason::Ambiguous)
            );
            assert_eq!(
                calls.verify(&cite("aaaaaa".into())).map(|_| ()),
                Err(UnverifiedReason::NotRun)
            );
        }
        // The class comes from the one inner tool only.
        assert_eq!(log[0].class_tool(), SQL);
        assert_eq!(log[1].class_tool(), EXECUTE_TOOL);
        assert_eq!(log[3].class_tool(), EXECUTE_TOOL);
    }

    #[test]
    fn records_without_inner_tools_still_read() {
        let record = logs("c1", "SELECT 1", 1);
        let mut json = serde_json::to_value(&record).unwrap();
        assert!(json.get("inner_tools").is_none());
        json.as_object_mut().unwrap().remove("inner_tools");
        let read: ToolCallRecord = serde_json::from_value(json).unwrap();
        assert_eq!(read, record);
        let code = ToolCallRecord {
            inner_tools: vec![SQL.into()],
            ..rec("x1", EXECUTE_TOOL, "", json!({}), 1, true)
        };
        let json = serde_json::to_value(&code).unwrap();
        assert_eq!(json["inner_tools"], json!([SQL]));
        assert_eq!(
            serde_json::from_value::<ToolCallRecord>(json).unwrap(),
            code
        );
    }

    #[test]
    fn a_diff_read_names_the_change_by_pr_number_or_sha() {
        for (reference, key_arg, names) in [
            ("PR #812", "gh pr diff 812 --repo o2/app", true),
            ("PR #812", "gh pr diff 900", false),
            ("pull/812", "gh api repos/o2/app/pulls/812/files", true),
            ("MR !812", "glab mr diff 812", true),
            ("PR #812", "gh pr diff 8120", false),
            ("checkout-api@4f2c1e9", "git show 4f2c1e9a77", true),
            ("4f2c1e9a77", r#"{"sha":"4f2c1e9"}"#, true),
            ("4f2c1e9", "git show 4f2c1e8", false),
            ("querier v0.14.2", "git diff v0.14.1 querier v0.14.2", true),
            ("querier v0.14.2", "git diff v0.14.1 v0.14.3", false),
            ("  ", "git diff", false),
        ] {
            assert_eq!(
                names_change(reference, key_arg),
                names,
                "{reference} / {key_arg}"
            );
        }
    }

    /// `o2_` prefix, 4 KiB cut, JSON compared as values.
    #[test]
    fn match_citation_strips_the_prefix_cuts_long_queries_and_compares_json() {
        let log = [prom("c1", "up", 1)];
        assert_eq!(
            match_citation("o2_PrometheusRangeQuery", "up", &log)
                .unwrap()
                .call_id,
            "c1"
        );

        let long = "x".repeat(5000);
        let cut: String = long.chars().take(4096).collect();
        let log = [rec("c1", SQL, &cut, json!({}), 1, true)];
        assert_eq!(match_citation(SQL, &long, &log).unwrap().call_id, "c1");

        let log = [rec(
            "c1",
            "GetIncident",
            r#"{"a": 1, "b": [1, 2]}"#,
            json!({}),
            1,
            true,
        )];
        assert_eq!(
            match_citation("GetIncident", r#"{ "b":[1,2],"a":1 }"#, &log)
                .unwrap()
                .call_id,
            "c1"
        );
        assert_eq!(
            match_citation("GetIncident", r#"{"a": 2, "b": [1, 2]}"#, &log),
            Err(UnverifiedReason::NotRun)
        );
    }

    #[test]
    fn signal_classes_follow_the_table() {
        use SignalClass::*;
        let cmd = |c: &str| json!({"command": c});
        let cases = [
            (SQL, json!({}), Logs),
            (SQL, json!({"type": "logs"}), Logs),
            (SQL, json!({"type": "metrics"}), Metrics),
            ("SearchAround", json!({"type": "traces"}), Traces),
            ("ExtractPatterns", json!({}), Logs),
            ("SearchValues", json!({"type": "metrics"}), Metrics),
            ("PrometheusQuery", json!({}), Metrics),
            (PROM, json!({}), Metrics),
            ("PrometheusSeries", json!({}), Context),
            ("PrometheusLabelValues", json!({}), Context),
            ("GetServiceStreamAnalytics", json!({}), Context),
            ("GetIncidentEvents", json!({}), Context),
            ("GetAlertHistorySummary", json!({}), Context),
            ("ListServiceStreams", json!({}), Context),
            ("ListAnomalyConfigs", json!({}), Context),
            ("GetAllAnomalyHistory", json!({}), Context),
            ("GetSloGroups", json!({}), Context),
            ("ListSyntheticsRuns", json!({}), Context),
            ("ListServiceDeploys", json!({}), Context),
            ("GetAnnotations", json!({}), Context),
            ("PrometheusQueryExemplars", json!({}), Metrics),
            ("ProfilesDiff", json!({}), Metrics),
            ("PrometheusFormatQuery", json!({}), Unclassified),
            ("PrometheusLabels", json!({}), Unclassified),
            (TRACES, json!({}), Traces),
            ("GetServiceGraphEdgeTrend", json!({}), Traces),
            ("GetTraceDAG", json!({}), Traces),
            ("GetTraceDetails", json!({}), Traces),
            (BASH, cmd("gh pr diff 812"), Change),
            (BASH, cmd("gh api repos/o/r/commits/4f2c1e"), Change),
            (BASH, cmd("gh api repos/o/r/commits"), Unclassified),
            (BASH, cmd("gh pr list --state merged"), Unclassified),
            (BASH, cmd("git log -5"), Unclassified),
            (BASH, cmd("git show 4f2c1e"), Change),
            (BASH, cmd("git diff v1..v2"), Change),
            (BASH, cmd("git -C /src/app show 4f2c1e"), Change),
            (BASH, cmd("git -c core.pager=cat diff HEAD~1"), Change),
            (BASH, cmd("git -C show log"), Unclassified),
            (BASH, cmd("cd /src && git diff HEAD~1"), Change),
            (BASH, cmd("git log --oneline | head; gh pr diff 5"), Change),
            (BASH, cmd("gh pr list | grep diff"), Unclassified),
            ("shell", json!({"cmd": "git show x"}), Change),
            ("cli_kubectl", cmd("kubectl get pods"), Infra),
            ("cli_git", cmd("git diff"), Change),
            ("ExecuteCode", cmd("git diff"), Unclassified),
            ("custom_deploys", json!({}), Unclassified),
            ("SomethingNew", json!({}), Unclassified),
            // Toolset calls: a diff is a change, a code read is context, anything else counts for
            // nothing.
            ("orca-demo-code_git_show", json!({"sha": "4f2c1e"}), Change),
            (
                "orca-demo-code_git_diff",
                json!({"base": "v1", "head": "v2"}),
                Change,
            ),
            (
                "orca-demo-code_read_file",
                json!({"path": "src/a.js"}),
                Context,
            ),
            (
                "orca-demo-code_search_code",
                json!({"pattern": "x"}),
                Context,
            ),
            ("orca-demo-code_list_files", json!({"path": "src"}), Context),
            ("orca-demo-code_git_log", json!({"max_count": 20}), Context),
            ("github_create_issue", json!({}), Unclassified),
            ("custom_repo_git_show", json!({}), Unclassified),
            ("Repo_git_show", json!({}), Unclassified),
        ];
        for (tool, input, want) in cases {
            assert_eq!(signal_class(tool, &input), want, "{tool} {input}");
        }
        for tool in CONTEXT_TOOLS {
            assert_eq!(signal_class(tool, &json!({})), Context, "{tool}");
        }
        for (class, counts) in [
            (Logs, true),
            (Metrics, true),
            (Traces, true),
            (Change, true),
            (Infra, true),
            (Context, false),
            (Unclassified, false),
        ] {
            assert_eq!(class.counts(), counts, "{class:?}");
        }
    }

    /// A citation matches a toolset call with or without the server, never by a partial name.
    #[test]
    fn toolset_citations_match_with_or_without_the_server() {
        let path = r#"{"path":"src/payment/charge.js"}"#;
        let log = [
            rec(
                "c1",
                "orca-demo-code_read_file",
                path,
                json!({"path": "src/payment/charge.js"}),
                1,
                true,
            ),
            rec(
                "c2",
                "orca-demo-code_search_code",
                r#"{"pattern":"Invalid token"}"#,
                json!({"pattern": "Invalid token"}),
                2,
                true,
            ),
            rec(
                "k1",
                "cli_kubectl",
                "kubectl get pods",
                json!({"command": "kubectl get pods"}),
                3,
                true,
            ),
        ];
        for cited in ["read_file", "orca-demo-code_read_file", "o2_read_file"] {
            assert_eq!(
                match_citation(cited, r#"{ "path": "src/payment/charge.js" }"#, &log)
                    .unwrap()
                    .call_id,
                "c1",
                "{cited}"
            );
        }
        // An unrelated tool, a part of the tool name, or another server does not match.
        for cited in [
            "file",
            "code_read_file",
            "other-code_read_file",
            "search_code",
        ] {
            assert_eq!(
                match_citation(cited, path, &log),
                Err(UnverifiedReason::NotRun),
                "{cited}"
            );
        }
        // A shell toolset prefix is not a server.
        assert_eq!(
            match_citation("kubectl", "kubectl get pods", &log),
            Err(UnverifiedReason::NotRun)
        );
    }

    /// A code toolset citation matches by what the call read: a bare path or sha, or a line range
    /// inside the read; anything else about the read, or any other tool, still has to be exact.
    #[test]
    fn code_citations_match_by_what_the_call_read() {
        let log = [
            rec(
                "whole",
                "orca-demo-code_read_file",
                r#"{"path":"src/payment/charge.js"}"#,
                json!({"path": "src/payment/charge.js"}),
                1,
                true,
            ),
            rec(
                "part",
                "orca-demo-code_read_file",
                r#"{"path":"src/checkout/main.go","start_line":300,"end_line":360}"#,
                json!({"path": "src/checkout/main.go", "start_line": 300, "end_line": 360}),
                2,
                true,
            ),
            rec(
                "diff",
                "orca-demo-code_git_show",
                r#"{"sha":"4f2c1e"}"#,
                json!({"sha": "4f2c1e"}),
                3,
                true,
            ),
            rec(
                "around",
                "SearchAround",
                r#"{"stream":"logs","key":"k1"}"#,
                json!({"stream": "logs", "key": "k1"}),
                4,
                true,
            ),
        ];
        for (cited_tool, cited, call) in [
            ("read_file", "src/payment/charge.js", "whole"),
            (
                "read_file",
                r#"{"path":"src/payment/charge.js","start_line":1,"end_line":88}"#,
                "whole",
            ),
            ("read_file", "src/checkout/main.go", "part"),
            (
                "read_file",
                r#"{"path":"src/checkout/main.go","start_line":310,"end_line":360}"#,
                "part",
            ),
            ("read_file", r#"{"path":"src/checkout/main.go"}"#, "part"),
            ("git_show", "4f2c1e", "diff"),
        ] {
            assert_eq!(
                match_citation(cited_tool, cited, &log).map(|r| r.call_id.as_str()),
                Ok(call),
                "{cited}"
            );
        }
        for (cited_tool, cited) in [
            // A range the call did not read.
            (
                "read_file",
                r#"{"path":"src/checkout/main.go","start_line":1,"end_line":40}"#,
            ),
            (
                "read_file",
                r#"{"path":"src/checkout/main.go","start_line":350,"end_line":400}"#,
            ),
            // Another file, or another argument changed.
            ("read_file", "src/payment/index.js"),
            (
                "read_file",
                r#"{"path":"src/payment/charge.js","ref":"main"}"#,
            ),
            ("git_show", "9a9a9a"),
            // Not a code toolset: still exact.
            ("SearchAround", r#"{"stream":"logs"}"#),
            ("SearchAround", "logs"),
        ] {
            assert_eq!(
                match_citation(cited_tool, cited, &log),
                Err(UnverifiedReason::NotRun),
                "{cited}"
            );
        }
    }

    /// A toolset code read verifies but adds no class; a toolset diff of the suspect is `change`.
    #[test]
    fn toolset_code_reads_verify_and_toolset_diffs_read_the_suspect_change() {
        let file = r#"{"path":"src/payment/charge.js"}"#;
        let commit = r#"{"sha":"4f2c1e9"}"#;
        let tool_log = [
            prom("m1", "pool_active", 1),
            rec(
                "f1",
                "orca-demo-code_read_file",
                file,
                json!({"path": "src/payment/charge.js"}),
                2,
                true,
            ),
            rec(
                "d1",
                "orca-demo-code_git_show",
                commit,
                json!({"sha": "4f2c1e9"}),
                3,
                true,
            ),
            logs("l1", "SELECT * FROM app", 4),
        ];
        let grade_with = |cause_item: serde_json::Value, reference: &str| {
            let calls = [
                hyp(
                    1,
                    "h1",
                    "root_cause",
                    vec![decisive("e1", PROM, "pool_active"), cause_item],
                ),
                hyp(
                    2,
                    "h2",
                    "ruled_out",
                    vec![item(
                        "e3",
                        SQL,
                        "SELECT * FROM app",
                        "rules_out",
                        "supporting",
                    )],
                ),
            ];
            let (ledger, spots, _) = crate::meta::oncall::rca_run::build_ledger(
                &calls,
                Some(crate::meta::oncall::rca_run::fixtures::RUN_END_US),
            );
            let mut verdict = named(Confidence::High);
            let mut change = suspect(SuspectChangeState::Confirmed);
            change.reference = reference.into();
            verdict.suspect_change = Some(change);
            grade_confidence(
                &verdict,
                ledger.as_ref(),
                &spots,
                &tool_log,
                &BTreeMap::new(),
            )
        };

        let code = grade_with(decisive("e2", "read_file", file), "4f2c1e9");
        assert!(code.unverified.is_empty(), "{:?}", code.unverified);
        assert_eq!(code.decisive_classes, vec![SignalClass::Metrics]);
        assert_eq!(
            code.reasons,
            vec![
                GradeReason::DecisiveClass,
                GradeReason::SuspectChangeNotRead
            ]
        );
        assert_eq!(code.graded, Confidence::Medium);

        let diff = grade_with(decisive("e2", "git_show", commit), "checkout-api@4f2c1e9");
        assert!(diff.unverified.is_empty(), "{:?}", diff.unverified);
        assert_eq!(
            diff.decisive_classes,
            vec![SignalClass::Metrics, SignalClass::Change]
        );
        assert_eq!(
            diff.reasons,
            vec![GradeReason::TwoDecisiveClassesAndRuledOut]
        );
        assert_eq!(diff.graded, Confidence::High);

        // The diff read is not the suspect change's.
        let other = grade_with(decisive("e2", "git_show", commit), "PR #812");
        assert_eq!(
            other.reasons,
            vec![
                GradeReason::TwoDecisiveClassesAndRuledOut,
                GradeReason::SuspectChangeNotRead
            ]
        );
        assert_eq!(other.graded, Confidence::Medium);
    }

    /// A deploy-events row with `config_diff`, as the persona run's SearchSQL returned it.
    #[test]
    fn a_searched_change_record_reads_the_suspect_change() {
        let sql = "SELECT version, previous_version, config_diff FROM ta_persona_deploy_events \
                   WHERE service = 'inventory-svc'";
        let output = serde_json::Value::String(
            json!({"took": 5, "total": 1, "hits": [{"version": "v3.8.1",
                "previous_version": "v3.8.0", "config_diff": "DB_POOL_MAX_SIZE: 50 -> 5"}]})
            .to_string(),
        );
        let searched = logs("c1", sql, 3);
        let mut deploy = searched.clone();
        deploy.change_rows = crate::meta::oncall::rca_run::change_rows(SQL, &output);
        deploy.signal = SignalClass::Change;
        let grade_with = |record: &ToolCallRecord, reference: &str| {
            let calls = [
                hyp(
                    1,
                    "h1",
                    "root_cause",
                    vec![
                        decisive("e1", PROM, "pool_active"),
                        decisive("e2", SQL, sql),
                    ],
                ),
                hyp(
                    2,
                    "h2",
                    "ruled_out",
                    vec![item("e3", PROM, "pool_waiting", "rules_out", "supporting")],
                ),
            ];
            let (ledger, spots, _) = crate::meta::oncall::rca_run::build_ledger(
                &calls,
                Some(crate::meta::oncall::rca_run::fixtures::RUN_END_US),
            );
            let mut verdict = named(Confidence::High);
            let mut change = suspect(SuspectChangeState::Confirmed);
            change.reference = reference.into();
            verdict.suspect_change = Some(change);
            let tool_log = [
                prom("m1", "pool_active", 1),
                prom("m2", "pool_waiting", 2),
                record.clone(),
            ];
            grade_confidence(
                &verdict,
                ledger.as_ref(),
                &spots,
                &tool_log,
                &BTreeMap::new(),
            )
        };

        let read = grade_with(&deploy, "v3.8.1");
        assert!(read.unverified.is_empty(), "{:?}", read.unverified);
        assert_eq!(
            read.decisive_classes,
            vec![SignalClass::Metrics, SignalClass::Change]
        );
        assert_eq!(
            read.reasons,
            vec![GradeReason::TwoDecisiveClassesAndRuledOut]
        );
        assert_eq!(read.graded, Confidence::High);

        let mut covered = deploy.clone();
        covered.coverage = Some(crate::meta::oncall::rca_run::CallCoverage {
            is_partial: Some(false),
            ..Default::default()
        });
        assert!(
            !grade_with(&covered, "v3.8.1")
                .reasons
                .contains(&GradeReason::SuspectChangeNotRead)
        );

        // The row is another change, or the rows held no change record.
        for (record, reference) in [(&deploy, "v3.9.0"), (&searched, "v3.8.1")] {
            let capped = grade_with(record, reference);
            assert!(
                capped.reasons.contains(&GradeReason::SuspectChangeNotRead),
                "{reference}: {:?}",
                capped.reasons
            );
            assert_eq!(capped.graded, Confidence::Medium);
        }
    }

    fn log() -> Vec<ToolCallRecord> {
        vec![
            prom("m1", "pool_active", 1),
            prom("m2", "pool_waiting", 2),
            traces("t1", "slow", 3),
            logs("l1", "SELECT * FROM app", 4),
            shell("d1", "gh pr diff 812", 5, true),
            rec("g1", "GetIncident", "inc", json!({}), 6, true),
        ]
    }

    fn grade(calls: &[LedgerCall], verdict: &SubmittedVerdict) -> ConfidenceGrade {
        let (ledger, spots, _) = crate::meta::oncall::rca_run::build_ledger(
            calls,
            Some(crate::meta::oncall::rca_run::fixtures::RUN_END_US),
        );
        grade_confidence(verdict, ledger.as_ref(), &spots, &log(), &BTreeMap::new())
    }

    fn named(claimed: Confidence) -> SubmittedVerdict {
        submitted("pool exhausted after PR #812", claimed)
    }

    fn decisive(id: &str, tool: &str, q: &str) -> serde_json::Value {
        item(id, tool, q, "supports", "decisive")
    }

    /// Two decisive classes on h1 and a verified rules_out on h2.
    fn high_calls() -> Vec<LedgerCall> {
        vec![
            hyp(
                1,
                "h1",
                "root_cause",
                vec![
                    decisive("e1", PROM, "pool_active"),
                    decisive("e2", TRACES, "slow"),
                ],
            ),
            hyp(
                2,
                "h2",
                "ruled_out",
                vec![item(
                    "e3",
                    SQL,
                    "SELECT * FROM app",
                    "rules_out",
                    "supporting",
                )],
            ),
        ]
    }

    /// Floors, bases, high conditions, caps, min(claimed, graded), same class once.
    #[test]
    fn the_grade_follows_the_table() {
        // (case, calls, verdict, graded, band, reasons, decisive classes)
        type GradeCase<'a> = (
            &'a str,
            Vec<LedgerCall>,
            SubmittedVerdict,
            Confidence,
            Confidence,
            Vec<GradeReason>,
            Vec<SignalClass>,
        );

        use Confidence::*;
        use GradeReason::*;
        let h = Confidence::High;
        let one_decisive = vec![hyp(
            1,
            "h1",
            "root_cause",
            vec![decisive("e1", PROM, "pool_active")],
        )];
        let mut with_lead = high_calls();
        with_lead[0] = hyp_input(
            1,
            json!({"id": "h1", "statement": "s", "status": "root_cause", "reason": "r", "lead_ids": ["stg_arao"],
                   "evidence": [decisive("e1", PROM, "pool_active"), decisive("e2", TRACES, "slow")]}),
        );
        let mut past_lead = with_lead.clone();
        past_lead[0].input["lead_ids"] = json!(["past:inc_4"]);
        let mut suspect_verdict = named(h);
        suspect_verdict.suspect_change = Some(suspect(SuspectChangeState::Confirmed));
        let mut with_diff = high_calls();
        with_diff[0].input["evidence"]
            .as_array_mut()
            .unwrap()
            .push(item("e4", BASH, "gh pr diff 812", "supports", "supporting"));
        let mut contradicted = high_calls();
        contradicted[0].input["evidence"]
            .as_array_mut()
            .unwrap()
            .push(item(
                "e5",
                SQL,
                "SELECT * FROM app",
                "contradicts",
                "supporting",
            ));
        let mut with_change_spot = high_calls();
        with_change_spot.push(spot(
            3,
            "b1",
            "change",
            "connect_toolset",
            "No change history",
        ));

        let cases: Vec<GradeCase> = vec![
            (
                "cause unknown",
                one_decisive.clone(),
                submitted(" Cause Unknown ", h),
                Low,
                Low,
                vec![NoConfirmedCause],
                vec![SignalClass::Metrics],
            ),
            (
                "no root_cause or contributing",
                vec![hyp(
                    1,
                    "h1",
                    "likely",
                    vec![decisive("e1", PROM, "pool_active")],
                )],
                named(h),
                Low,
                Low,
                vec![NoConfirmedCause],
                vec![SignalClass::Metrics],
            ),
            (
                "two root causes, one with no verified evidence",
                vec![
                    hyp(
                        1,
                        "h1",
                        "root_cause",
                        vec![decisive("e1", PROM, "pool_active")],
                    ),
                    hyp(2, "h2", "root_cause", vec![]),
                ],
                named(h),
                Low,
                Low,
                vec![NoVerifiedEvidence],
                vec![],
            ),
            (
                "no ledger",
                vec![],
                named(h),
                Low,
                Low,
                vec![NoConfirmedCause, NoLedger],
                vec![],
            ),
            (
                "no verified support",
                vec![hyp(
                    1,
                    "h1",
                    "root_cause",
                    vec![decisive("e1", PROM, "never ran")],
                )],
                named(h),
                Low,
                Low,
                vec![NoVerifiedEvidence],
                vec![],
            ),
            (
                "only a contradiction",
                vec![hyp(
                    1,
                    "h1",
                    "root_cause",
                    vec![item("e1", PROM, "pool_active", "contradicts", "decisive")],
                )],
                named(h),
                Low,
                Low,
                vec![NoVerifiedEvidence],
                vec![],
            ),
            (
                "verified support only",
                vec![hyp(
                    1,
                    "h1",
                    "root_cause",
                    vec![item("e1", PROM, "pool_active", "supports", "supporting")],
                )],
                named(h),
                Low,
                Low,
                vec![VerifiedSupport],
                vec![],
            ),
            (
                "context does not count",
                vec![hyp(
                    1,
                    "h1",
                    "root_cause",
                    vec![decisive("e1", "GetIncident", "inc")],
                )],
                named(h),
                Low,
                Low,
                vec![VerifiedSupport],
                vec![],
            ),
            (
                "one decisive class",
                one_decisive.clone(),
                named(h),
                Medium,
                Medium,
                vec![DecisiveClass],
                vec![SignalClass::Metrics],
            ),
            (
                "same class twice counts once",
                vec![
                    hyp(
                        1,
                        "h1",
                        "root_cause",
                        vec![
                            decisive("e1", PROM, "pool_active"),
                            decisive("e2", PROM, "pool_waiting"),
                        ],
                    ),
                    hyp(
                        2,
                        "h2",
                        "ruled_out",
                        vec![item(
                            "e3",
                            SQL,
                            "SELECT * FROM app",
                            "rules_out",
                            "supporting",
                        )],
                    ),
                ],
                named(h),
                Medium,
                Medium,
                vec![DecisiveClass],
                vec![SignalClass::Metrics],
            ),
            (
                "two classes and a ruled-out alternative",
                high_calls(),
                named(h),
                High,
                High,
                vec![TwoDecisiveClassesAndRuledOut],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "two classes, no ruled-out alternative",
                vec![high_calls()[0].clone()],
                named(h),
                Medium,
                Medium,
                vec![DecisiveClass],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "ruled out on an unverified item",
                vec![
                    high_calls()[0].clone(),
                    hyp(
                        2,
                        "h2",
                        "ruled_out",
                        vec![item("e3", SQL, "never", "rules_out", "supporting")],
                    ),
                ],
                named(h),
                Medium,
                Medium,
                vec![DecisiveClass],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "contradiction on the cause",
                contradicted,
                named(h),
                Medium,
                Medium,
                vec![DecisiveClass, ContradictingEvidence],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "suspect change not read",
                high_calls(),
                suspect_verdict.clone(),
                Medium,
                Medium,
                vec![TwoDecisiveClassesAndRuledOut, SuspectChangeNotRead],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "suspect change read",
                with_diff,
                suspect_verdict,
                High,
                High,
                vec![TwoDecisiveClassesAndRuledOut],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "change history unreachable",
                with_change_spot,
                named(h),
                Medium,
                Medium,
                vec![TwoDecisiveClassesAndRuledOut, ChangeHistoryUnreachable],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "human lead",
                with_lead,
                named(h),
                Medium,
                Medium,
                vec![TwoDecisiveClassesAndRuledOut, HumanLead],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "past-cause lead is not human",
                past_lead,
                named(h),
                High,
                High,
                vec![TwoDecisiveClassesAndRuledOut],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "claimed low keeps the caution",
                high_calls(),
                named(Low),
                High,
                Low,
                vec![TwoDecisiveClassesAndRuledOut],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "claimed medium",
                high_calls(),
                named(Medium),
                High,
                Medium,
                vec![TwoDecisiveClassesAndRuledOut],
                vec![SignalClass::Metrics, SignalClass::Traces],
            ),
            (
                "contributing subject",
                vec![hyp(
                    1,
                    "h1",
                    "contributing",
                    vec![decisive("e1", PROM, "pool_active")],
                )],
                named(h),
                Medium,
                Medium,
                vec![DecisiveClass],
                vec![SignalClass::Metrics],
            ),
        ];
        for (case, calls, verdict, graded, band, reasons, classes) in cases {
            let g = grade(&calls, &verdict);
            assert_eq!(g.graded, graded, "{case}: graded");
            assert_eq!(g.band, band, "{case}: band");
            assert_eq!(g.claimed, verdict.claimed_confidence, "{case}: claimed");
            assert_eq!(g.reasons, reasons, "{case}: reasons");
            assert_eq!(g.decisive_classes, classes, "{case}: classes");
        }
        let g = grade(&high_calls(), &named(h));
        assert_eq!(g.ruled_out, ["h2 statement"]);
        assert_eq!(g.subject_id.as_deref(), Some("h1"));
    }

    /// Each root cause is graded on its own evidence; the run takes the lowest cause band.
    #[test]
    fn several_root_causes_are_graded_one_by_one() {
        // (case, calls, run graded, run reasons, run classes, causes, evidence reason, next)
        type SeveralCase<'a> = (
            &'a str,
            Vec<LedgerCall>,
            Confidence,
            Vec<GradeReason>,
            Vec<SignalClass>,
            Vec<CauseGrade>,
            &'a str,
            Option<&'a str>,
        );

        use Confidence::*;
        use SignalClass as S;
        let ruled_out = hyp(
            9,
            "h3",
            "ruled_out",
            vec![item("e9", PROM, "pool_waiting", "rules_out", "supporting")],
        );
        let root = |seq, id: &str, evidence| hyp(seq, id, "root_cause", evidence);
        let two_classes = || {
            vec![
                decisive("e1", PROM, "pool_active"),
                decisive("e2", TRACES, "slow"),
            ]
        };
        let cause = |id: &str, graded, classes: Vec<SignalClass>| CauseGrade {
            hypothesis_id: id.into(),
            graded,
            decisive_classes: classes,
        };
        let cases: Vec<SeveralCase> = vec![
            (
                "high and medium",
                vec![
                    root(1, "h1", two_classes()),
                    root(2, "h2", vec![decisive("e3", SQL, "SELECT * FROM app")]),
                    ruled_out.clone(),
                ],
                Medium,
                vec![GradeReason::DecisiveClass],
                vec![S::Logs],
                vec![
                    cause("h1", High, vec![S::Metrics, S::Traces]),
                    cause("h2", Medium, vec![S::Logs]),
                ],
                "2 causes, each with a decisive source, 1 alternative ruled out",
                Some("High needs a second decisive source for every cause"),
            ),
            (
                "both high",
                vec![
                    root(1, "h1", two_classes()),
                    root(
                        2,
                        "h2",
                        vec![
                            decisive("e3", SQL, "SELECT * FROM app"),
                            decisive("e4", PROM, "pool_active"),
                        ],
                    ),
                    ruled_out.clone(),
                ],
                High,
                vec![GradeReason::TwoDecisiveClassesAndRuledOut],
                vec![S::Metrics, S::Traces],
                vec![
                    cause("h1", High, vec![S::Metrics, S::Traces]),
                    cause("h2", High, vec![S::Logs, S::Metrics]),
                ],
                "2 causes, each with 2 or more decisive sources, 1 alternative ruled out",
                None,
            ),
            (
                "one below medium",
                vec![
                    root(1, "h1", vec![decisive("e1", PROM, "pool_active")]),
                    root(
                        2,
                        "h2",
                        vec![item(
                            "e3",
                            SQL,
                            "SELECT * FROM app",
                            "supports",
                            "supporting",
                        )],
                    ),
                ],
                Low,
                vec![GradeReason::VerifiedSupport],
                vec![],
                vec![
                    cause("h1", Medium, vec![S::Metrics]),
                    cause("h2", Low, vec![]),
                ],
                "2 causes, 1 with a decisive source",
                Some("Medium needs a decisive source for every cause"),
            ),
            (
                "one with no verified evidence",
                vec![
                    root(1, "h1", vec![decisive("e1", PROM, "pool_active")]),
                    root(2, "h2", vec![]),
                ],
                Low,
                vec![GradeReason::NoVerifiedEvidence],
                vec![],
                vec![
                    cause("h1", Medium, vec![S::Metrics]),
                    cause("h2", Low, vec![]),
                ],
                "no verified evidence",
                None,
            ),
        ];
        for (case, calls, graded, reasons, classes, causes, reason, next) in cases {
            let g = grade(&calls, &named(High));
            assert_eq!(g.graded, graded, "{case}: graded");
            assert_eq!(g.band, graded, "{case}: band");
            assert_eq!(g.reasons, reasons, "{case}: reasons");
            assert_eq!(g.decisive_classes, classes, "{case}: classes");
            assert_eq!(g.causes, causes, "{case}: causes");
            assert_eq!(g.subject_id.as_deref(), Some("h1"), "{case}: subject");
            let b = g.breakdown();
            assert_eq!(b.evidence_reason, reason, "{case}: evidence reason");
            assert_eq!(b.next_level.as_deref(), next, "{case}: next level");
        }

        let g = grade(
            &[
                root(1, "h1", two_classes()),
                root(2, "h2", vec![decisive("e3", SQL, "SELECT * FROM app")]),
                ruled_out,
            ],
            &named(High),
        );
        assert_eq!(
            g.reason_line(),
            "medium · claimed high · 2 causes · decisive: logs · ruled out: h3 statement"
        );
        // "cause unknown" grades no cause, so no cause list.
        let g = grade(
            &[
                root(1, "h1", two_classes()),
                root(2, "h2", vec![decisive("e3", SQL, "SELECT * FROM app")]),
            ],
            &submitted("cause unknown", High),
        );
        assert!(g.causes.is_empty());
        assert_eq!(g.reasons, [GradeReason::NoConfirmedCause]);
        // A stored grade from before several causes were graded still reads.
        let old: ConfidenceGrade = serde_json::from_value(json!({
            "band": "low", "claimed": "high", "graded": "low",
            "reasons": ["ambiguous_cause"], "decisive_classes": ["metrics"],
        }))
        .unwrap();
        assert_eq!(old.reasons, [GradeReason::NoConfirmedCause]);
        assert!(old.causes.is_empty());
    }

    /// The example reason lines, adapted to the contract's texts.
    #[test]
    fn reason_lines_match_the_examples() {
        use Confidence::*;
        use SignalClass as S;
        let g = |band,
                 claimed,
                 graded,
                 reasons: Vec<GradeReason>,
                 classes: Vec<SignalClass>,
                 ruled_out: Vec<&str>,
                 unverified: usize| ConfidenceGrade {
            band,
            claimed,
            graded,
            reasons,
            decisive_classes: classes,
            ruled_out: ruled_out.into_iter().map(str::to_string).collect(),
            unverified: (0..unverified)
                .map(|i| UnverifiedCitation {
                    hypothesis_id: "h1".into(),
                    evidence_id: format!("e{i}"),
                    tool: PROM.into(),
                    call_ref: None,
                    query: "q".into(),
                    reason: UnverifiedReason::NotRun,
                })
                .collect(),
            subject_id: Some("h1".into()),
            lead_author: None,
            causes: vec![],
            disproof: vec![],
        };
        let cases = [
            (
                g(
                    High,
                    High,
                    High,
                    vec![GradeReason::TwoDecisiveClassesAndRuledOut],
                    vec![S::Traces, S::Change],
                    vec!["node CPU"],
                    0,
                ),
                "high · decisive: traces + change · ruled out: node CPU",
            ),
            (
                g(
                    Medium,
                    Medium,
                    Medium,
                    vec![
                        GradeReason::TwoDecisiveClassesAndRuledOut,
                        GradeReason::SuspectChangeNotRead,
                    ],
                    vec![S::Metrics],
                    vec![],
                    0,
                ),
                "medium · decisive: metrics · capped: suspect change not read",
            ),
            (
                g(
                    Medium,
                    High,
                    Medium,
                    vec![
                        GradeReason::DecisiveClass,
                        GradeReason::ChangeHistoryUnreachable,
                    ],
                    vec![S::Metrics],
                    vec![],
                    0,
                ),
                // One decisive class already means medium: the cap lowered nothing.
                "medium · claimed high · decisive: metrics",
            ),
            (
                g(
                    Medium,
                    Medium,
                    Medium,
                    vec![
                        GradeReason::TwoDecisiveClassesAndRuledOut,
                        GradeReason::HumanLead,
                    ],
                    vec![S::Change, S::Metrics],
                    vec![],
                    0,
                ),
                "medium · decisive: change + metrics · capped: lead from a person, not a tool",
            ),
            (
                g(
                    Low,
                    Low,
                    Low,
                    vec![GradeReason::NoVerifiedEvidence],
                    vec![],
                    vec![],
                    3,
                ),
                "low · no verified evidence · 3 citations did not run",
            ),
            (
                g(
                    Low,
                    Low,
                    Low,
                    vec![GradeReason::VerifiedSupport],
                    vec![],
                    vec![],
                    0,
                ),
                "low · one class of supporting evidence",
            ),
        ];
        for (grade, want) in &cases {
            assert_eq!(grade.reason_line(), *want);
        }
        // The card's breakdown of the same grades.
        let breakdown = |i: usize| cases[i].0.breakdown();
        let b = |claimed, evidence, reason: &str, next: Option<&str>, caps: &[&str]| {
            ConfidenceBreakdown {
                claimed,
                evidence,
                evidence_reason: reason.to_string(),
                next_level: next.map(str::to_string),
                caps: caps.iter().map(|c| c.to_string()).collect(),
            }
        };
        assert_eq!(
            breakdown(0),
            b(
                High,
                High,
                "2 decisive sources (traces + change), 1 alternative ruled out",
                None,
                &[]
            )
        );
        assert_eq!(
            breakdown(1),
            b(
                Medium,
                High,
                "1 decisive source (metrics)",
                None,
                &["suspect change not read"]
            )
        );
        assert_eq!(
            breakdown(2),
            b(
                High,
                Medium,
                "1 decisive source (metrics)",
                Some("High needs a second decisive source and a ruled-out alternative"),
                &[]
            ),
            "a cap on a medium evidence level is not listed"
        );
        assert_eq!(breakdown(4), b(Low, Low, "no verified evidence", None, &[]));
        assert_eq!(
            breakdown(5),
            b(
                Low,
                Low,
                "supporting evidence, none decisive",
                Some("Medium needs a decisive source"),
                &[]
            )
        );
        // The low row through grade_confidence: three citations that did not run.
        let calls = [hyp(
            1,
            "h1",
            "root_cause",
            vec![
                decisive("e1", PROM, "a"),
                decisive("e2", PROM, "b"),
                decisive("e3", TRACES, "c"),
            ],
        )];
        assert_eq!(
            grade(&calls, &named(Low)).reason_line(),
            "low · no verified evidence · 3 citations did not run"
        );
        assert_eq!(
            grade(&calls, &named(High)).reason_line(),
            "low · claimed high · no verified evidence · 3 citations did not run"
        );
        // Each floor text.
        for (reason, text) in [
            (GradeReason::NoConfirmedCause, "low · no confirmed cause"),
            (GradeReason::NoLedger, "low · no hypotheses recorded"),
        ] {
            assert_eq!(
                g(Low, Low, Low, vec![reason], vec![], vec![], 0).reason_line(),
                text
            );
        }
        // Failed citations ran, so they are not counted; one not-run citation is singular.
        let mut mixed = g(
            Low,
            Low,
            Low,
            vec![GradeReason::NoVerifiedEvidence],
            vec![],
            vec![],
            2,
        );
        mixed.unverified[0].reason = UnverifiedReason::Failed;
        assert_eq!(
            mixed.reason_line(),
            "low · no verified evidence · 1 citation did not run"
        );
        mixed.unverified[1].reason = UnverifiedReason::Failed;
        assert_eq!(mixed.reason_line(), "low · no verified evidence");
        // No ledger also holds no confirmed cause; the line names the missing ledger.
        let no_ledger = grade_confidence(&named(Low), None, &[], &[], &BTreeMap::new());
        assert_eq!(no_ledger.reason_line(), "low · no hypotheses recorded");
        assert_eq!(
            no_ledger.breakdown().evidence_reason,
            "no hypotheses recorded"
        );
    }

    /// An inconclusive or blocked outcome lowers the band; nothing raises it.
    #[test]
    fn apply_outcome_only_lowers() {
        let medium = grade(
            &[hyp(
                1,
                "h1",
                "root_cause",
                vec![decisive("e1", PROM, "pool_active")],
            )],
            &named(Confidence::High),
        );
        assert_eq!(medium.band, Confidence::Medium);

        let mut g = medium.clone();
        apply_outcome(
            &mut g,
            RcaOutcome::RootCauseIdentified,
            OutcomeReason::RootCauseGraded,
        );
        assert_eq!(g, medium);
        let mut g = medium.clone();
        apply_outcome(
            &mut g,
            RcaOutcome::ContributingFactor,
            OutcomeReason::ContributingGraded,
        );
        assert_eq!(g, medium);

        let mut g = medium.clone();
        apply_outcome(&mut g, RcaOutcome::Blocked, OutcomeReason::LeadingBlocked);
        assert_eq!(g.band, Confidence::Low);
        assert_eq!(g.graded, Confidence::Medium);
        assert_eq!(g.reasons.last(), Some(&GradeReason::NoConfirmedCause));

        let mut g = medium.clone();
        apply_outcome(
            &mut g,
            RcaOutcome::Inconclusive,
            OutcomeReason::NoConfirmedCause,
        );
        assert_eq!(g.band, Confidence::Low);
        assert_eq!(g.reasons.last(), Some(&GradeReason::NoConfirmedCause));
        apply_outcome(
            &mut g,
            RcaOutcome::Inconclusive,
            OutcomeReason::NoConfirmedCause,
        );
        assert_eq!(
            g.reasons
                .iter()
                .filter(|r| **r == GradeReason::NoConfirmedCause)
                .count(),
            1
        );
        // Several graded causes keep their band; one below medium lowers it with no floor.
        let mut g = medium.clone();
        apply_outcome(
            &mut g,
            RcaOutcome::MultipleRootCauses,
            OutcomeReason::RootCausesGraded,
        );
        assert_eq!(g, medium);
        let mut g = medium.clone();
        apply_outcome(
            &mut g,
            RcaOutcome::Inconclusive,
            OutcomeReason::CauseBelowMedium,
        );
        assert_eq!(g.band, Confidence::Low);
        assert_eq!(g.reasons, medium.reasons);

        let low = grade(&[], &named(Confidence::Low));
        let mut g = low.clone();
        apply_outcome(
            &mut g,
            RcaOutcome::RootCauseIdentified,
            OutcomeReason::RootCauseGraded,
        );
        assert_eq!(g.band, Confidence::Low, "never raised");
        assert_eq!(
            min_band(Confidence::High, Confidence::Medium),
            Confidence::Medium
        );
        assert_eq!(min_band(Confidence::Low, Confidence::High), Confidence::Low);
        assert_eq!(
            min_band(Confidence::High, Confidence::High),
            Confidence::High
        );
    }

    /// One cause with only supporting evidence is inconclusive, and the card still says why the
    /// evidence is low and what medium needs, instead of "no confirmed cause".
    #[test]
    fn a_cause_below_medium_keeps_its_basis() {
        let low = grade(
            &[hyp(
                1,
                "h1",
                "root_cause",
                vec![item("e1", PROM, "pool_active", "supports", "supporting")],
            )],
            &named(Confidence::Medium),
        );
        assert_eq!(low.band, Confidence::Low);
        let mut g = low.clone();
        apply_outcome(
            &mut g,
            RcaOutcome::Inconclusive,
            OutcomeReason::CauseBelowMedium,
        );
        assert_eq!(g, low);
        let breakdown = g.breakdown();
        assert_eq!(
            breakdown.evidence_reason,
            "supporting evidence, none decisive"
        );
        assert_eq!(
            breakdown.next_level.as_deref(),
            Some("Medium needs a decisive source")
        );
    }

    /// Decisive change + metrics with a steering lead grades medium; the cap names the author.
    #[test]
    fn sg36_frame_g_human_lead_names_the_author() {
        let steer_id = "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1";
        assert!(crate::meta::alerts::rca_steering::is_steer_id(steer_id));
        let mut calls = high_calls();
        calls[0] = hyp_input(
            1,
            json!({"id": "h1", "statement": "pool exhausted after PR #812", "status": "root_cause",
                   "reason": "r", "lead_ids": [steer_id],
                   "evidence": [item("e1", BASH, "gh pr diff 812", "supports", "decisive"),
                                decisive("e2", PROM, "pool_active")]}),
        );
        let (ledger, spots, _) = crate::meta::oncall::rca_run::build_ledger(
            &calls,
            Some(crate::meta::oncall::rca_run::fixtures::RUN_END_US),
        );
        let authors = BTreeMap::from([(steer_id.to_string(), "a.rao@acme.io".to_string())]);
        let g = grade_confidence(
            &named(Confidence::High),
            ledger.as_ref(),
            &spots,
            &log(),
            &authors,
        );
        assert_eq!(g.band, Confidence::Medium);
        assert_eq!(g.graded, Confidence::Medium);
        assert!(
            g.reasons.contains(&GradeReason::HumanLead),
            "{:?}",
            g.reasons
        );
        assert_eq!(g.lead_author.as_deref(), Some("a.rao@acme.io"));
        let line = g.reason_line();
        assert!(line.starts_with("medium · "), "{line}");
        assert!(
            line.contains("change") && line.contains("metrics"),
            "{line}"
        );
        assert!(line.contains("capped: lead from a.rao"), "{line}");
        assert!(!line.contains("acme.io"), "{line}");

        // Without an author map the cap keeps the generic text.
        let g = grade_confidence(
            &named(Confidence::High),
            ledger.as_ref(),
            &spots,
            &log(),
            &BTreeMap::new(),
        );
        assert_eq!(g.band, Confidence::Medium);
        assert_eq!(g.lead_author, None);
        assert!(
            g.reason_line()
                .ends_with("capped: lead from a person, not a tool"),
            "{}",
            g.reason_line()
        );
    }

    /// An `impact.window` ending at resolve time, past the last observed data, caps the band.
    #[test]
    fn an_impact_window_outside_the_observed_data_is_capped() {
        use Confidence::*;
        use GradeReason::ImpactOutsideObservedData;

        use crate::meta::oncall::rca_run::{Impact, build_ledger, fixtures::RUN_END_US};

        const MIN: i64 = 60_000_000;
        let (first_seen, last_seen) = (5 * MIN, 30 * MIN);
        // Every call queried 0..60 min and its rows showed data from 5 to 30 min.
        let ranged = |mut r: ToolCallRecord, observed: Option<TimeWindow>, rows: u64| {
            r.target.start_us = Some(0);
            r.target.end_us = Some(60 * MIN);
            r.observed = observed;
            r.result_count = Some(rows);
            r
        };
        let seen = Some(TimeWindow {
            start: first_seen,
            end: last_seen,
        });
        let tool_log = |sql_rows: u64| {
            vec![
                ranged(prom("m1", "pool_active", 1), seen, 10),
                ranged(traces("t1", "slow", 3), seen, 10),
                // Rows with no timestamp: the call covers the range it queried.
                ranged(logs("l1", "SELECT * FROM app", 4), None, sql_rows),
                // The incident's resolve time is context, not an observation of the failure.
                rec("g1", "GetIncident", "inc", json!({}), 6, true),
            ]
        };
        let verdict = |start: i64, end: i64| {
            let mut v = named(High);
            v.impact = Some(Impact {
                summary: "~55% of checkouts failed".into(),
                peak: None,
                window: Some(TimeWindow { start, end }),
            });
            v
        };
        let graded = |v: &SubmittedVerdict, calls: &[LedgerCall], sql_rows: u64| {
            let (ledger, spots, _) = build_ledger(calls, Some(RUN_END_US));
            grade_confidence(
                v,
                ledger.as_ref(),
                &spots,
                &tool_log(sql_rows),
                &BTreeMap::new(),
            )
        };
        let resolved_at = last_seen + 11 * MIN;

        // Inside the data, or within the one-minute slack: high, no cap.
        for (start, end) in [(first_seen, last_seen), (first_seen - MIN, last_seen + MIN)] {
            let g = graded(&verdict(start, end), &high_calls(), 0);
            assert_eq!(g.band, High, "{start}..{end}");
            assert!(!g.reasons.contains(&ImpactOutsideObservedData));
        }
        // An end or a start past the observed data: capped to medium, named on the line and card.
        for (start, end) in [(first_seen, resolved_at), (0, last_seen)] {
            let g = graded(&verdict(start, end), &high_calls(), 0);
            assert_eq!(g.band, Medium, "{start}..{end}");
            assert!(g.reasons.contains(&ImpactOutsideObservedData));
            assert!(
                g.reason_line()
                    .ends_with("capped: impact window outside the observed data"),
                "{}",
                g.reason_line()
            );
            assert_eq!(
                g.breakdown().caps,
                ["impact window outside the observed data"]
            );
        }
        // A call whose rows show no timestamp but returned rows covers its queried range.
        let g = graded(&verdict(first_seen, resolved_at), &high_calls(), 7);
        assert_eq!(g.band, High);

        // At a medium evidence level the card says what High needs.
        let one_class = [hyp(
            1,
            "h1",
            "root_cause",
            vec![decisive("e1", PROM, "pool_active")],
        )];
        let g = graded(&verdict(first_seen, resolved_at), &one_class, 0);
        assert_eq!(g.band, Medium);
        assert!(g.reasons.contains(&ImpactOutsideObservedData));
        assert_eq!(
            g.breakdown().next_level.as_deref(),
            Some(
                "High needs a second decisive source and a ruled-out alternative and an \
                 impact window inside the observed data"
            )
        );

        // No window, or no runtime call with a range: nothing to compare.
        let mut no_window = verdict(first_seen, resolved_at);
        no_window.impact = None;
        assert_eq!(graded(&no_window, &high_calls(), 0).band, High);
        let (ledger, spots, _) = build_ledger(&high_calls(), Some(RUN_END_US));
        let g = grade_confidence(
            &verdict(first_seen, resolved_at),
            ledger.as_ref(),
            &spots,
            &log(),
            &BTreeMap::new(),
        );
        assert!(!g.reasons.contains(&ImpactOutsideObservedData));
    }

    fn dynatrace_rules() -> ToolClassMap {
        let rules: Vec<ToolClassRule> = serde_json::from_value(json!([
            {"tool": "execute-dql", "class": "logs", "args": {"query": "^\\s*fetch logs"}},
            {"tool": "execute-dql", "class": "traces", "args": {"query": "^\\s*fetch spans"}},
            {"tool": "execute-dql", "class": "metrics", "args": {"query": "^\\s*timeseries"}},
            {"tool": "execute-dql", "class": "context", "args": {"query": "smartscapeEdges"}},
            {"tool": "query-*", "class": "context"},
            {"tool": "query-problems", "class": "infra"},
        ]))
        .unwrap();
        ToolClassMap::new([("dynatrace-prod".to_string(), rules)])
    }

    #[test]
    fn toolset_calls_are_classed_by_their_toolset_s_first_matching_rule() {
        use SignalClass::*;
        let map = dynatrace_rules();
        let dql = |q: &str| json!({"query": q});
        let cases = [
            (
                "dynatrace-prod_execute-dql",
                dql("fetch logs | limit 5"),
                Logs,
            ),
            ("dynatrace-prod_execute-dql", dql("  fetch spans"), Traces),
            (
                "dynatrace-prod_execute-dql",
                dql("timeseries avg(cpu)"),
                Metrics,
            ),
            (
                "dynatrace-prod_execute-dql",
                dql("fetch dt.smartscapeEdges"),
                Context,
            ),
            (
                "dynatrace-prod_execute-dql",
                dql("fetch bizevents"),
                Unclassified,
            ),
            ("dynatrace-prod_execute-dql", json!({}), Unclassified),
            ("dynatrace-prod_query-problems", json!({}), Context),
            ("dynatrace-eu_execute-dql", dql("fetch logs"), Unclassified),
            ("dynatrace-prod_git_show", json!({}), Change),
        ];
        let map = map.with_toolsets(["dynatrace-eu".to_string()]);
        for (part_tool, input, want) in cases {
            let (toolset, tool) = map.names().split(part_tool).unwrap();
            assert_eq!(
                toolset_signal_class(toolset, tool, &input, &map),
                want,
                "{part_tool} {input}"
            );
        }
        assert_eq!(
            signal_class("dynatrace-prod_execute-dql", &dql("fetch logs")),
            Unclassified
        );
    }

    #[test]
    fn a_code_tool_s_class_comes_before_its_toolset_s_rules() {
        let rules: Vec<ToolClassRule> = serde_json::from_value(json!([
            {"tool": "*", "class": "logs"},
        ]))
        .unwrap();
        let map = ToolClassMap::new([("code".to_string(), rules)]);
        for (tool, want) in [
            ("git_show", SignalClass::Change),
            ("read_file", SignalClass::Context),
            ("search_logs", SignalClass::Logs),
        ] {
            assert_eq!(
                toolset_signal_class("code", tool, &json!({}), &map),
                want,
                "{tool}"
            );
        }
    }

    #[test]
    fn a_rule_s_wide_character_is_two_underscores_as_the_agent_writes_it() {
        assert_eq!(as_agent_tool_glob("a.é*😀_b-9"), "a__*___b-9");
    }

    #[test]
    fn a_part_name_splits_only_at_a_known_toolset() {
        let names: ToolsetNames = [
            "datadog",
            "datadog-prod",
            "github",
            "record",
            "submit",
            "o2",
        ]
        .map(String::from)
        .into_iter()
        .collect();
        for (part_tool, want) in [
            ("datadog_search_logs", Some(("datadog", "search_logs"))),
            (
                "datadog-prod_search_logs",
                Some(("datadog-prod", "search_logs")),
            ),
            (
                "github_repos_list_commits",
                Some(("github", "repos_list_commits")),
            ),
            ("record_search", Some(("record", "search"))),
            ("datadog-eu_search_logs", None),
            ("datadog-prod-2_search_logs", None),
            ("datadog_", None),
            ("datadog", None),
            ("_search_logs", None),
            ("record_step", None),
            ("submit_report", None),
            ("o2_SearchSQL", None),
            ("invalid", None),
        ] {
            assert_eq!(names.split(part_tool), want, "{part_tool}");
        }
        assert_eq!(
            ToolsetNames::default().split("datadog_search_logs"),
            None,
            "a deleted toolset's calls keep their raw name"
        );
    }

    #[test]
    fn a_name_collides_only_when_it_is_a_whole_first_party_prefix() {
        for name in [
            "record", "submit", "update", "tools", "o2", "cli", "custom", "external", "doom",
            "workflow",
        ] {
            assert!(collides_with_first_party_tools(name), "{name}");
        }
        for name in ["datadog", "record-prod", "my-o2", "recorder", "search"] {
            assert!(!collides_with_first_party_tools(name), "{name}");
        }
    }

    #[test]
    fn a_rule_written_with_the_vendor_s_dotted_name_matches_the_agent_s() {
        let rules: Vec<ToolClassRule> = serde_json::from_value(json!([
            {"tool": "observability.get_*", "class": "traces"},
            {"tool": "logs/search", "class": "logs"},
        ]))
        .unwrap();
        let map = ToolClassMap::new([("elastic-prod".to_string(), rules)]);
        for (part_tool, want) in [
            (
                "elastic-prod_observability_get_service_topology",
                SignalClass::Traces,
            ),
            ("elastic-prod_logs_search", SignalClass::Logs),
            ("elastic-prod_observability_list", SignalClass::Unclassified),
        ] {
            let (toolset, tool) = map.names().split(part_tool).unwrap();
            assert_eq!(
                toolset_signal_class(toolset, tool, &json!({}), &map),
                want,
                "{part_tool}"
            );
        }
    }

    #[test]
    fn tool_classes_are_validated_on_save() {
        let rule = |tool: &str, class: &str, args: serde_json::Value| -> ToolClassRule {
            serde_json::from_value(json!({"tool": tool, "class": class, "args": args})).unwrap()
        };
        assert!(validate_tool_classes(&[rule("search_*", "logs", json!({"q": "^a"}))]).is_ok());
        for (rules, needle) in [
            (vec![rule("", "logs", json!({}))], "1 to 128"),
            (vec![rule("a b", "logs", json!({}))], "whitespace"),
            (
                vec![rule("x", "unclassified", json!({}))],
                "other than unclassified",
            ),
            (
                vec![rule("x", "logs", json!({"q": "("}))],
                "pattern for 'q'",
            ),
            (vec![rule("x", "logs", json!({})); 101], "at most 100"),
        ] {
            let err = validate_tool_classes(&rules).unwrap_err();
            assert!(err.contains(needle), "{err}");
        }
        let bad =
            ToolClassMap::new([("t".to_string(), vec![rule("x", "logs", json!({"q": "("}))])]);
        assert_eq!(
            toolset_signal_class("t", "x", &json!({"q": "a"}), &bad),
            SignalClass::Unclassified
        );
        assert!(
            bad.names().split("t_x").is_some(),
            "a toolset with bad rules is still known"
        );
    }

    #[test]
    fn globs_match_the_whole_name() {
        for (glob, name, want) in [
            ("*", "anything", true),
            ("query_*", "query_prometheus", true),
            ("*tempo*", "search_tempo_traces", true),
            ("get-entity-*", "get-entity-by-id", true),
            ("a*a", "a", false),
            ("query_*", "my_query_x", false),
            ("exact", "exact", true),
            ("exact", "exactly", false),
        ] {
            assert_eq!(glob_matches(glob, name), want, "{glob} {name}");
        }
    }

    const PASSED: [(&str, &str); 4] = [
        ("temporal_precedence", "e1"),
        ("path", "e2"),
        ("amplifier", "e2"),
        ("silence", "e1"),
    ];

    /// `checks` on hypothesis `index` of `calls`, each citing one of its own items.
    fn with_checks(
        mut calls: Vec<LedgerCall>,
        index: usize,
        checks: &[(&str, &str, &str)],
    ) -> Vec<LedgerCall> {
        calls[index].input["checks"] = checks
            .iter()
            .map(|(check, result, id)| json!({"check": check, "result": result, "evidence_ids": [id]}))
            .collect();
        calls
    }

    fn passed(fail: Option<&'static str>) -> Vec<(&'static str, &'static str, &'static str)> {
        PASSED
            .iter()
            .map(|&(c, id)| {
                let result = match c {
                    _ if Some(c) == fail => "fail",
                    // These causes are not about missing data, so silence does not apply.
                    "silence" => "n_a",
                    _ => "pass",
                };
                (c, result, id)
            })
            .collect()
    }

    /// [log] with `m1` a read the server marked complete, so a silence pass can rest on it.
    fn checked_log() -> Vec<ToolCallRecord> {
        let mut log = log();
        log[0].coverage = Some(crate::meta::oncall::rca_run::CallCoverage {
            is_partial: Some(false),
            effective_window: Some(TimeWindow {
                start: 0,
                end: crate::meta::oncall::rca_run::fixtures::RUN_END_US,
            }),
            ..Default::default()
        });
        log
    }

    /// The finalizer's grade: checks judged against the same tool log.
    fn checked(calls: &[LedgerCall], verdict: &SubmittedVerdict) -> ConfidenceGrade {
        let (ledger, spots, _) = crate::meta::oncall::rca_run::build_ledger(
            calls,
            Some(crate::meta::oncall::rca_run::fixtures::RUN_END_US),
        );
        let eligibility = crate::meta::oncall::rca_run::eligibility::evaluate(
            ledger.as_ref().unwrap(),
            &checked_log(),
            &Default::default(),
            &Default::default(),
        );
        grade_confidence_checked(
            verdict,
            ledger.as_ref(),
            &spots,
            &checked_log(),
            &BTreeMap::new(),
            &GradeTrust::default(),
            &eligibility,
        )
    }

    #[test]
    fn a_cause_with_every_check_passed_keeps_its_high_grade() {
        let calls = with_checks(high_calls(), 0, &passed(None));
        let g = checked(&calls, &named(Confidence::High));
        assert_eq!((g.graded, g.band), (Confidence::High, Confidence::High));
        assert!(g.disproof.is_empty());
    }

    #[test]
    fn a_check_not_done_caps_the_cause_at_medium() {
        let g = checked(&high_calls(), &named(Confidence::High));
        assert_eq!((g.graded, g.band), (Confidence::Medium, Confidence::Medium));
        assert_eq!(g.reasons, [GradeReason::TwoDecisiveClassesAndRuledOut]);
        assert_eq!(g.disproof.len(), 4);
        assert_eq!(
            g.breakdown().caps,
            ["disproof check not done: temporal precedence, path, amplifier, silence"]
        );
        assert_eq!(
            grade(&high_calls(), &named(Confidence::High)).graded,
            Confidence::High,
            "grading without the checks is unchanged"
        );
        let mut unchecked = passed(None);
        unchecked[2].1 = "unchecked";
        let g = checked(
            &with_checks(high_calls(), 0, &unchecked),
            &named(Confidence::High),
        );
        assert_eq!(g.graded, Confidence::Medium);
        assert_eq!(g.breakdown().caps, ["disproof check not done: amplifier"]);
    }

    #[test]
    fn a_failed_root_is_not_graded_and_a_separate_eligible_root_is() {
        let mut calls = with_checks(high_calls(), 0, &passed(Some("path")));
        calls.push(hyp_input(
            3,
            json!({"id": "h3", "statement": "h3 statement", "status": "root_cause", "reason": "r",
                "evidence": [decisive("e1", PROM, "pool_active")]}),
        ));
        let calls = with_checks(calls, 2, &passed(None));
        let g = checked(&calls, &named(Confidence::High));
        assert_eq!(g.subject_id.as_deref(), Some("h3"));
        assert!(g.causes.is_empty(), "one eligible root is graded alone");
        assert_eq!(g.reasons, [GradeReason::DecisiveClass]);
        assert_eq!(g.band, Confidence::Medium);
        let ruled = "\"h1 statement\" ruled out by the path check";
        assert!(g.reason_line().ends_with(ruled), "{}", g.reason_line());
        assert!(g.breakdown().evidence_reason.ends_with(ruled));
    }

    #[test]
    fn with_every_cause_ineligible_there_is_no_confirmed_cause() {
        let calls = with_checks(high_calls(), 0, &passed(Some("temporal_precedence")));
        let g = checked(&calls, &named(Confidence::High));
        assert_eq!(g.graded, Confidence::Low);
        assert!(g.reasons.contains(&GradeReason::NoConfirmedCause));
        assert_eq!(g.subject_id, None, "a ruled-out cause is no subject");
        assert_eq!(
            g.reason_line(),
            "low · claimed high · no confirmed cause · \"h1 statement\" ruled out by the temporal precedence check"
        );
    }

    #[test]
    fn an_eligible_contributing_cause_is_graded_without_a_root() {
        let mut calls = with_checks(high_calls(), 0, &passed(None));
        calls[0].input["status"] = json!("contributing");
        let g = checked(&calls, &named(Confidence::High));
        assert_eq!(g.subject_id.as_deref(), Some("h1"));
        assert_eq!(g.graded, Confidence::High);
        calls[0].input["checks"][1]["result"] = json!("fail");
        let g = checked(&calls, &named(Confidence::High));
        assert!(g.reasons.contains(&GradeReason::NoConfirmedCause));
    }

    #[test]
    fn a_read_the_server_marked_partial_rules_nothing_out() {
        let graded = |is_partial: bool| {
            let mut log = log();
            log[3].coverage = Some(crate::meta::oncall::rca_run::CallCoverage {
                is_partial: Some(is_partial),
                ..Default::default()
            });
            let (ledger, spots, _) = crate::meta::oncall::rca_run::build_ledger(
                &high_calls(),
                Some(crate::meta::oncall::rca_run::fixtures::RUN_END_US),
            );
            grade_confidence(
                &named(Confidence::High),
                ledger.as_ref(),
                &spots,
                &log,
                &BTreeMap::new(),
            )
        };
        assert_eq!(graded(false).graded, Confidence::High);
        let partial = graded(true);
        assert!(partial.ruled_out.is_empty(), "{:?}", partial.ruled_out);
        assert_eq!(partial.graded, Confidence::Medium);
    }

    /// Today's [ConfidenceGrade], frozen: an older node must still read a newer record.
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
        causes: Vec<CauseGrade>,
    }

    #[test]
    fn an_older_node_reads_a_grade_with_disproof_notes() {
        let mut calls = with_checks(high_calls(), 0, &passed(Some("silence")));
        calls.push(hyp(
            3,
            "h3",
            "root_cause",
            vec![decisive("e1", PROM, "pool_active")],
        ));
        let g = checked(&calls, &named(Confidence::High));
        let json = serde_json::to_value(&g).unwrap();
        let findings: Vec<&str> = json["disproof"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n["finding"].as_str().unwrap())
            .collect();
        assert_eq!(
            findings,
            ["failed", "missing", "missing", "missing", "missing"]
        );
        let old: FrozenGrade = serde_json::from_value(json.clone()).unwrap();
        assert_eq!((old.band, old.graded), (g.band, g.graded));
        assert_eq!(old.reasons, g.reasons);
        let back: ConfidenceGrade = serde_json::from_value(json).unwrap();
        assert_eq!(back, g);
        let legacy: ConfidenceGrade =
            serde_json::from_value(json!({"band": "low", "claimed": "low", "graded": "low"}))
                .unwrap();
        assert!(legacy.disproof.is_empty());
    }

    #[test]
    fn stored_legacy_run_has_the_same_grade_json() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("rca_run/legacy_coverage_golden.json")).unwrap();
        let verdict: SubmittedVerdict = serde_json::from_value(fixture["verdict"].clone()).unwrap();
        let ledger: EvidenceLedger = serde_json::from_value(fixture["ledger"].clone()).unwrap();
        let log: Vec<ToolCallRecord> = serde_json::from_value(fixture["tool_log"].clone()).unwrap();
        assert!(log.iter().all(|record| record.coverage.is_none()));
        let grade = grade_confidence(&verdict, Some(&ledger), &[], &log, &BTreeMap::new());
        assert_eq!(
            serde_json::to_string(&grade).unwrap(),
            fixture["grade_json"].as_str().unwrap()
        );
        let trust = GradeTrust {
            super_cluster: true,
            serving_region: Some("west".into()),
        };
        let trusted =
            grade_confidence_with(&verdict, Some(&ledger), &[], &log, &BTreeMap::new(), &trust);
        assert_eq!(
            serde_json::to_string(&trusted).unwrap(),
            fixture["grade_json"].as_str().unwrap()
        );
        // The finalizer enforces the checks: a run that recorded none is capped at medium.
        let eligibility = crate::meta::oncall::rca_run::eligibility::evaluate(
            &ledger,
            &log,
            &Default::default(),
            &Default::default(),
        );
        let checked = grade_confidence_checked(
            &verdict,
            Some(&ledger),
            &[],
            &log,
            &BTreeMap::new(),
            &GradeTrust::default(),
            &eligibility,
        );
        assert_eq!(
            serde_json::to_string(&checked).unwrap(),
            fixture["checked_grade_json"].as_str().unwrap()
        );
    }
}
