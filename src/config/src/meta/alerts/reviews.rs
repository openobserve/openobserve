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

use chrono::{DateTime, Datelike, Days, Utc, Weekday};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::{IntoParams, ToSchema};

use crate::meta::stream::StreamType;

pub const MAX_REVIEW_BYTES: usize = 512_000;
pub const MAX_EVIDENCE_ITEMS: usize = 50;
pub const DRAFT_LEASE_US: i64 = 10 * 60 * 1_000_000;
pub const AI_SECTION_NAMES: &[&str] = &[
    "leadership_summary",
    "trigger",
    "contributing",
    "ruled_out",
    "went_well",
    "hard",
    "open_questions",
    "customer_statement",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReviewState {
    Draft,
    InReview,
    Published,
    Skipped,
}

impl ReviewState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::InReview => "in_review",
            Self::Published => "published",
            Self::Skipped => "skipped",
        }
    }

    pub fn from_wire(state: &str) -> Option<Self> {
        match state {
            "draft" => Some(Self::Draft),
            "in_review" => Some(Self::InReview),
            "published" => Some(Self::Published),
            "skipped" => Some(Self::Skipped),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DraftState {
    Requested,
    Drafting,
    Ready,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ReviewDraft {
    pub state: Option<DraftState>,
    pub sections: Option<Vec<String>>,
    pub requested_at: Option<i64>,
    pub attempts: i32,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct ReviewSections {
    pub impact: String,
    pub trigger: String,
    pub contributing: Vec<String>,
    pub ruled_out: Vec<String>,
    pub went_well: String,
    pub hard: String,
    pub open_questions: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub addendum: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ReviewTimelineEntry {
    pub at: i64,
    pub kind: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_event: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EvidenceItem {
    pub id: String,
    pub query: Option<String>,
    pub streams: Vec<String>,
    pub start_us: i64,
    pub end_us: i64,
    pub result_summary: Option<Value>,
    pub duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(ignore)]
    pub stream_type: Option<StreamType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(ignore)]
    pub query_language: Option<EvidenceQueryLanguage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redacted: Option<EvidenceRedaction>,
}

impl EvidenceItem {
    pub fn hide_query(&mut self) {
        if self.redacted.is_none() {
            self.query = Some("Query hidden".into());
        }
        self.streams.clear();
    }

    pub fn redact(&mut self, redacted: EvidenceRedaction) {
        self.query = None;
        self.streams.clear();
        self.stream_type = None;
        self.query_language = None;
        self.result_summary = None;
        self.duration_ms = None;
        self.redacted = Some(redacted);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceQueryLanguage {
    Sql,
    Promql,
    Filter,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EvidenceRedaction {
    pub by: String,
    pub reason: String,
    pub at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryState {
    Pending,
    Sending,
    Sent,
    Failed,
    PossibleDuplicate,
    Superseded,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Delivery {
    pub key: String,
    pub approved_version: i32,
    pub channel: String,
    pub destination_id: String,
    pub state: DeliveryState,
    pub attempts: i32,
    pub last_error: Option<String>,
    pub claimed_at: Option<i64>,
    pub sent_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub possible_duplicate: bool,
}

impl Delivery {
    pub fn supersede_before(&mut self, version: i32) -> bool {
        if self.approved_version >= version || self.state == DeliveryState::Superseded {
            return false;
        }
        self.state = DeliveryState::Superseded;
        self.retry_at = None;
        true
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublishedBody {
    pub version: i32,
    pub title: String,
    pub body: String,
    pub leadership_summary: String,
    pub customer_statement: Option<String>,
    pub sections: ReviewSections,
    pub timeline: Vec<ReviewTimelineEntry>,
    pub cause: PublishedCause,
    pub action_items: Vec<PublishedActionItem>,
    #[serde(default)]
    pub action_items_omitted: usize,
    pub evidence_snapshot: Vec<EvidenceItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublishedCause {
    pub sentence: String,
    pub trust: CauseTrust,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CauseTrust {
    Reviewed,
    Unconfirmed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublishedActionItem {
    pub title: String,
    pub owner: Option<String>,
    pub due_at: Option<i64>,
    pub state: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct ReviewPolicy {
    pub required_severities: Vec<String>,
    pub due_business_days: u16,
    pub customer_statement: bool,
    pub leadership_recipients: Vec<String>,
}

impl Default for ReviewPolicy {
    fn default() -> Self {
        Self {
            required_severities: vec!["P1".into(), "P2".into()],
            due_business_days: 5,
            customer_statement: true,
            leadership_recipients: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct Review {
    pub id: String,
    pub org_id: String,
    pub incident_id: String,
    pub state: ReviewState,
    pub required: bool,
    pub due_at: Option<i64>,
    pub overdue: bool,
    pub title: String,
    pub leadership_summary: String,
    pub body: String,
    pub sections: ReviewSections,
    pub timeline: Vec<ReviewTimelineEntry>,
    pub evidence_snapshot: Option<Vec<EvidenceItem>>,
    pub customer_statement: Option<String>,
    pub ai_sections: Vec<String>,
    pub source_run_id: Option<String>,
    pub author_email: String,
    pub approvers: Vec<String>,
    pub recipients: Vec<String>,
    pub approved_by: Option<String>,
    pub approved_version: Option<i32>,
    pub approved_at: Option<i64>,
    pub published_at: Option<i64>,
    pub published_body: Option<PublishedBody>,
    pub deliveries: Vec<Delivery>,
    pub skip_reason: Option<String>,
    pub version: i32,
    pub created_at: i64,
    pub updated_at: i64,
    pub draft: ReviewDraft,
    pub warnings: Vec<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PutReview {
    pub version: i32,
    pub title: Option<String>,
    pub leadership_summary: Option<String>,
    pub body: Option<String>,
    pub sections: Option<ReviewSections>,
    pub timeline: Option<Vec<ReviewTimelineEntry>>,
    pub customer_statement: Option<String>,
}

#[derive(Debug, Default, Deserialize, ToSchema)]
pub struct DraftReview {
    pub sections: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct SubmitReview {
    pub recipients: Vec<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct ApproveReview {
    pub version: i32,
    pub ack_unreviewed: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct ReviewReason {
    pub reason: String,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ReviewListQuery {
    pub state: Option<ReviewState>,
    pub due_before: Option<i64>,
    pub team: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ReviewPage {
    pub reviews: Vec<Review>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReviewFormat {
    #[default]
    Md,
    Html,
    Pdf,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVariant {
    #[default]
    Leadership,
    Engineering,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ReviewExportQuery {
    #[serde(default)]
    pub format: ReviewFormat,
    #[serde(default)]
    pub variant: ReviewVariant,
}

#[derive(Default)]
pub struct ImpactFacts<'a> {
    pub availability: Option<&'a str>,
    pub headline: Option<&'a str>,
    pub start: Option<i64>,
    pub detected_or_declared: i64,
    pub declared: bool,
    pub owned: Option<i64>,
    pub end: Option<i64>,
    pub verified: Option<i64>,
    pub opened: Option<i64>,
    pub first_fix: Option<i64>,
    pub pass_window_secs: Option<i32>,
}

pub fn build_impact(facts: &ImpactFacts<'_>) -> String {
    let mut lines = Vec::new();
    if let Some(headline) = facts.headline.filter(|text| !text.trim().is_empty()) {
        lines.push(headline.to_owned());
    }
    let measurement = match facts.availability {
        Some("confirmed") => "Customer impact confirmed",
        Some("none") => "No customer impact",
        _ => "Measurement limits: customer impact not measured",
    };
    lines.push(measurement.into());
    if let Some(start) = facts.start {
        lines.push(format!("Impact start: {}", utc_time(start)));
        let detection = if facts.declared {
            "Declared"
        } else {
            "Detected"
        };
        add_elapsed(
            &mut lines,
            detection,
            Some(start),
            Some(facts.detected_or_declared),
        );
        add_elapsed(&mut lines, "Owned", Some(start), facts.owned);
        add_elapsed(&mut lines, "Impact end", Some(start), facts.end);
        add_elapsed(&mut lines, "Verified", Some(start), facts.verified);
    }
    if facts.verified.is_none() {
        lines.push("Time to mitigate: Not verified".into());
    } else {
        add_elapsed(&mut lines, "Time to mitigate", facts.start, facts.verified);
    }
    add_elapsed(&mut lines, "open to record", facts.opened, facts.first_fix);
    add_elapsed(&mut lines, "open to verified", facts.opened, facts.verified);
    if let Some((start, end)) = facts.start.zip(facts.end.or(facts.verified)) {
        let duration = duration_text(elapsed_secs(start, end));
        let pass_window = facts
            .pass_window_secs
            .map(|seconds| format!(" · pass window {}", duration_text(i64::from(seconds))))
            .unwrap_or_default();
        lines.push(format!("Impact {duration}{pass_window}"));
    }
    lines.join("\n")
}

pub fn utc_time(at: i64) -> String {
    DateTime::<Utc>::from_timestamp_micros(at).map_or_else(
        || at.to_string(),
        |time| time.format("%Y-%m-%d %H:%M:%S UTC").to_string(),
    )
}

pub fn business_due_at(at: i64, days: u16) -> i64 {
    let Some(mut date) = DateTime::<Utc>::from_timestamp_micros(at) else {
        return at;
    };
    let mut remaining = days;
    while remaining > 0 {
        let Some(next) = date.checked_add_days(Days::new(1)) else {
            return date.timestamp_micros();
        };
        date = next;
        if !matches!(date.weekday(), Weekday::Sat | Weekday::Sun) {
            remaining -= 1;
        }
    }
    date.timestamp_micros()
}

pub fn within_size_limit<T: Serialize>(review: &T) -> Result<bool, serde_json::Error> {
    Ok(serde_json::to_vec(review)?.len() <= MAX_REVIEW_BYTES)
}

pub fn limit_evidence(items: impl IntoIterator<Item = EvidenceItem>) -> Vec<EvidenceItem> {
    items.into_iter().take(MAX_EVIDENCE_ITEMS).collect()
}

fn add_elapsed(lines: &mut Vec<String>, label: &str, start: Option<i64>, end: Option<i64>) {
    if let Some((start, end)) = start.zip(end) {
        lines.push(format!(
            "{label}: {}",
            duration_text(elapsed_secs(start, end))
        ));
    }
}

fn elapsed_secs(start: i64, end: i64) -> i64 {
    end.saturating_sub(start).max(0) / 1_000_000
}

fn duration_text(seconds: i64) -> String {
    let minutes = seconds / 60;
    let seconds = seconds % 60;
    match (minutes, seconds) {
        (0, _) => format!("{seconds}s"),
        (_, 0) => format!("{minutes}m"),
        _ => format!("{minutes}m {seconds}s"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_limit_counts_serialized_bytes() {
        assert!(within_size_limit(&"a".repeat(MAX_REVIEW_BYTES - 2)).unwrap());
        assert!(!within_size_limit(&"a".repeat(MAX_REVIEW_BYTES - 1)).unwrap());
        assert!(!within_size_limit(&"é".repeat(MAX_REVIEW_BYTES / 2)).unwrap());
    }

    #[test]
    fn business_due_date_skips_weekends_at_the_same_utc_time() {
        let friday = DateTime::parse_from_rfc3339("2026-11-27T13:57:00Z")
            .unwrap()
            .timestamp_micros();
        let tuesday = DateTime::parse_from_rfc3339("2026-12-01T13:57:00Z")
            .unwrap()
            .timestamp_micros();
        assert_eq!(business_due_at(friday, 2), tuesday);
    }

    #[test]
    fn impact_uses_onset_and_keeps_recording_distinct_from_verification() {
        let minute = 60_000_000;
        let mut facts = ImpactFacts {
            start: Some(minute),
            detected_or_declared: 4 * minute,
            end: Some(27 * minute),
            verified: Some(28 * minute + 30_000_000),
            opened: Some(5 * minute),
            first_fix: Some(6 * minute + 50_000_000),
            pass_window_secs: Some(90),
            ..Default::default()
        };
        let impact = build_impact(&facts);
        assert!(impact.contains("Detected: 3m"));
        assert!(impact.contains("Time to mitigate: 27m 30s"));
        assert!(impact.contains("open to record: 1m 50s"));
        assert!(impact.contains("open to verified: 23m 30s"));
        assert!(impact.contains("Impact 26m · pass window 1m 30s"));

        facts.verified = None;
        let impact = build_impact(&facts);
        assert!(impact.contains("Time to mitigate: Not verified"));
        assert!(!impact.contains("open to verified"));
    }

    #[test]
    fn evidence_limit_keeps_first_citations() {
        let items = (0..55).map(|id| EvidenceItem {
            id: id.to_string(),
            query: None,
            streams: Vec::new(),
            start_us: 1,
            end_us: 2,
            result_summary: None,
            duration_ms: None,
            stream_type: None,
            query_language: None,
            redacted: None,
        });
        let limited = limit_evidence(items);
        assert_eq!(limited.len(), MAX_EVIDENCE_ITEMS);
        assert_eq!(limited.last().unwrap().id, "49");
    }
}
