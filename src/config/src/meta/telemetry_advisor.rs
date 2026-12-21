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

//! Names and row shapes shared by the Telemetry Advisor job, its writer and its readers.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use super::{
    self_reporting::{protected_streams::is_read_protected_stream, usage::is_system_stream},
    service_graph::PROCESSED_TIMESTAMP_STREAM,
    stream::StreamType,
};

/// Measurements: volumes, field sizes, query references and run summaries.
pub const FACTS_STREAM: &str = "_o2_advisor_facts";
/// Judgments recomputed on every run.
pub const FINDINGS_STREAM: &str = "_o2_advisor_findings";
pub const STREAMS: [&str; 2] = [FACTS_STREAM, FINDINGS_STREAM];
/// The longest analysis window is 90 days, so a run's evidence outlives it.
pub const RETENTION_DAYS: i64 = 100;
/// Run every 6 hours, 12 hours, day or week; less than 6 hours only repeats the same reads.
pub const FREQUENCY_CHOICES_MINUTES: [i32; 4] = [360, 720, 1440, 10_080];
pub const WINDOW_CHOICES_DAYS: [i32; 4] = [7, 30, 60, 90];
/// How long one org's run may take, counted from its claim.
pub const RUN_BUDGET_SECS: i64 = 3600;
/// Every reader of query history keeps rows without a type: searches written before types existed.
pub const SELF_SEARCH_FILTER: &str = "(search_type IS NULL OR search_type <> 'telemetry_advisor')";
/// Stream types the Advisor lists and judges.
pub const ANALYSED_STREAM_TYPES: [StreamType; 3] =
    [StreamType::Logs, StreamType::Metrics, StreamType::Traces];
/// Kinds of saved object no extractor reads, named in every judgment that rests on saved objects.
pub const NOT_CHECKED_OBJECT_KINDS: [&str; 2] = ["anomaly_detection", "saved_views"];
/// Stream types the scheduled sample and Analyse read files of.
pub const SAMPLED_STREAM_TYPES: [StreamType; 2] = [StreamType::Logs, StreamType::Metrics];
/// A field holding at least this share of a stream's bytes can be judged unused.
pub const UNUSED_FIELD_MIN_SHARE: f64 = 0.05;
/// More distinct values than this in the sample make a filtered field worth an index.
pub const LOW_CARDINALITY_MAX_DISTINCT: u64 = 50;
pub const LOW_CARDINALITY_MAX_EMPTY: f64 = 0.5;
/// A sensitive judgment needs this many matching values and this share of the scanned ones.
pub const SENSITIVE_MIN_HITS: u64 = 10;
pub const SENSITIVE_MIN_RATIO: f64 = 0.02;
/// A sample stores at most this many log patterns per stream.
pub const MAX_LOG_PATTERNS: usize = 20;
/// Never merged: the series name, and the bucket and quantile labels a distribution needs.
pub const PROTECTED_LABELS: [&str; 3] = ["__name__", "le", "quantile"];

/// A partial config update: an absent field keeps its stored value, and a typo is refused.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, utoipa::ToSchema)]
#[serde(default, deny_unknown_fields)]
pub struct UpdateAdvisorConfig {
    pub enabled: Option<bool>,
    pub frequency_minutes: Option<i32>,
    pub window_days: Option<i32>,
}

/// What a run request found; an org has one row, so a due or running one already answers it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RunRequest {
    Queued,
    AlreadyDue,
    Running,
}

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct RunResponse {
    pub status: RunRequest,
}

/// What a fact row records; append only, since stored rows carry the name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FactKind {
    RunSummary,
    StreamVolume,
    FieldRefs,
    ObjectRefs,
    StreamSample,
    FieldStats,
    SensitiveHits,
    SampleDraw,
    LogPattern,
    LabelRefs,
}

/// One per run, written last, so its absence means the run did not finish.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct RunSummary {
    pub _timestamp: i64,
    pub run_id: String,
    /// The cluster that ran it; two regions can both hold the advisory scheduler election.
    pub region: String,
    pub kind: FactKind,
    pub streams_total: u64,
    pub streams_failed: u64,
    pub duration_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The scheduled draw this run sampled from, if it sampled: streams done, failed and left.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draw_sampled: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draw_failed: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draw_left: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern_days: Option<u32>,
}

/// The columns every per-stream fact and finding row starts with.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RowHead {
    pub _timestamp: i64,
    pub run_id: String,
    pub region: String,
    pub stream_type: StreamType,
    pub stream_name: String,
}

/// A stream's volume and use as of one run; `measured_at` stays old when a run copied it forward.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct StreamVolume {
    pub measured_at: i64,
    pub bytes: f64,
    pub compressed_bytes: f64,
    pub rows: i64,
    pub data_from: i64,
    pub data_to: i64,
    pub bytes_per_day: f64,
    pub rows_per_day: f64,
    pub field_count: u64,
    /// Searches that read the stream in the effective window.
    pub query_count: u64,
    /// Start of the last day with a search, 0 when none was seen.
    pub last_queried_at: i64,
    /// The effective window: the setting, the history read so far and the stream's age.
    pub history_days: u32,
    /// Checked saved objects that read the stream, parsed or matched as text.
    pub object_refs: u64,
    /// Why the stream is not judged unused this run; `None` when its whole window was read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unused_gate: Option<UnusedGate>,
}

/// An absence of use proves nothing until the whole window can be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum UnusedGate {
    /// The query history read so far covers less than the window.
    History,
    /// The stream is younger than the window.
    Age,
}

/// How a query uses a stream or a field.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefRole {
    /// The query reads the stream; the row's field is empty.
    Stream,
    Filter,
    /// `=`, `IN (literals)` or `str_match` on a bare column, which a secondary index serves; always
    /// with `Filter`.
    FilterIndexable,
    /// Grouped, aggregated or sorted on.
    Group,
    Select,
    /// The stream's searches whose text could not be parsed into fields.
    Unparsed,
    /// Searches past the per-day read limit; the row has no stream.
    NotRead,
    /// `match_all()` on the stream; readers count it as a filter on the stream's full-text fields.
    MatchAll,
    LikeSubstring,
    IlikeSubstring,
    /// Count LIKE and ILIKE together so a search using both counts only once.
    FullTextTerm,
    /// ILIKE on an indexable term in a WHERE clause that permits match_all.
    MatchAllTerm,
    /// One marker per processed day, including days without a pattern filter.
    PatternCoverage,
}

/// Searches of one day that used a field in one role; a reader takes each day's latest row set.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FieldRefs {
    pub field: String,
    pub role: RefRole,
    /// Start of the day read, which is also the chunk the row belongs to.
    pub day: i64,
    pub queries: u64,
}

/// Searches of one day that used one metric's labels the same way; a reader takes each day's
/// latest row set, and a row without a stream marks the day as read.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct LabelRefs {
    /// Labels the searches name, comma-joined.
    pub fields: String,
    pub all_labels: bool,
    pub all_labels_except: String,
    pub day: i64,
    pub queries: u64,
}

impl LabelRefs {
    pub fn label_use(&self) -> LabelUse {
        LabelUse::from_stored(&self.fields, self.all_labels, &self.all_labels_except)
    }
}

/// How one query's result depends on a metric's labels.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LabelUse {
    pub named: BTreeSet<String>,
    /// The result keeps every label but these, so merging any other label changes it.
    pub all_but: Option<BTreeSet<String>>,
}

impl LabelUse {
    /// Uses within one query or object: named labels add up, and only labels both drop stay
    /// dropped.
    pub fn merge(&mut self, other: &Self) {
        self.named.extend(other.named.iter().cloned());
        self.all_but = match (self.all_but.take(), &other.all_but) {
            (None, other) => other.clone(),
            (mine, None) => mine,
            (Some(mine), Some(other)) => Some(mine.intersection(other).cloned().collect()),
        };
    }

    /// Why merging away `labels` changes the result; `None` when the result stays the same.
    pub fn impact(&self, labels: &BTreeSet<String>) -> Option<LabelImpact> {
        let named: Vec<String> = self.named.intersection(labels).cloned().collect();
        if !named.is_empty() {
            return Some(LabelImpact::Names { labels: named });
        }
        let kept = self.all_but.as_ref()?;
        (!labels.is_subset(kept)).then_some(LabelImpact::KeepsAllLabels)
    }

    pub fn from_stored(fields: &str, all_labels: bool, except: &str) -> Self {
        let names = |text: &str| -> BTreeSet<String> {
            text.split(',')
                .filter(|name| !name.is_empty())
                .map(str::to_string)
                .collect()
        };
        Self {
            named: names(fields),
            all_but: all_labels.then(|| names(except)),
        }
    }

    pub fn stored_fields(&self) -> String {
        join_names(&self.named)
    }

    pub fn stored_except(&self) -> String {
        self.all_but.as_ref().map(join_names).unwrap_or_default()
    }
}

/// Why a query's result changes when labels are merged away.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum LabelImpact {
    /// It filters, groups or matches on these labels.
    Names { labels: Vec<String> },
    /// It returns or compares series with all their labels, or combines them other than by `sum`.
    KeepsAllLabels,
}

/// One saved object that reads a stream, as the last run found it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct ObjectRef {
    pub object_kind: String,
    pub object_id: String,
    pub object_name: String,
    pub folder_id: String,
    /// Fields its parsed queries name, comma-joined.
    pub fields: String,
    /// False when only an unparsed query names the stream.
    pub parsed: bool,
    /// A builder query whose fields were not read, so any field of the stream may be in use.
    #[serde(default)]
    pub stream_only: bool,
    /// For a metric, whether a result keeps every label but `all_labels_except`; absent on rows
    /// written before labels were read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all_labels: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub all_labels_except: Option<String>,
}

impl ObjectRef {
    /// How the object's queries use the metric's labels; `None` on a row older than that reading.
    pub fn label_use(&self) -> Option<LabelUse> {
        let all_labels = self.all_labels?;
        let except = self.all_labels_except.as_deref().unwrap_or_default();
        Some(LabelUse::from_stored(&self.fields, all_labels, except))
    }
}

/// One sample of a stream; its `field_stats` and `sensitive_hits` rows share its `_timestamp`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct StreamSample {
    pub measured_at: i64,
    pub files_sampled: u64,
    pub rows_sampled: u64,
    pub bytes_read: u64,
    /// False when no sampled file had per-column sizes, as with Vortex files.
    pub sizes_available: bool,
    /// Files picked but not read: a format without row access, or a failed read.
    pub files_skipped: u64,
    /// Started by Analyse rather than by the scheduled run.
    pub manual: bool,
    /// The full-text-search field mined for log patterns; absent when the sample had none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_field: Option<String>,
    /// Sampled rows the patterns were mined from; fewer than `rows_sampled` when memory ran out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mined_rows: Option<u64>,
    /// Why no pattern was mined although the sample had a text field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern_error: Option<String>,
}

/// A log pattern of one sample: its template and condition, never a row value.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct LogPattern {
    pub field: String,
    pub template: String,
    /// Stays with the pattern across samples while 95% of its rows match the key's condition.
    pub pattern_key: String,
    pub pattern_rows: u64,
    /// Of `mined_rows`, as of the sample that last saw the pattern.
    pub pattern_share: f64,
    /// Anchored regex of `field`; empty when the template gives none.
    pub condition_regex: String,
    /// Words for one `match_all` each, space-joined; a word holds no whitespace.
    pub condition_words: String,
    /// The condition matched all the pattern's sampled rows, and other rows were at most 5% of
    /// its matches.
    pub exact: bool,
    pub first_seen: i64,
    pub last_seen: i64,
}

/// One org's scheduled draw as of its latest `sample_draw` row; it stays open while streams are
/// left.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SampleDraw {
    pub draw_started_at: i64,
    /// `type/name` of each stream not reached yet, one per line; empty once the draw is done.
    #[serde(default)]
    pub draw_pending: String,
    /// Streams sampled without an error from files in the window.
    pub draw_sampled: u64,
    pub draw_failed: u64,
    pub draw_left: u64,
    /// `type/name` of each stream that failed in this draw, one per line; the next draw skips
    /// them.
    #[serde(default)]
    pub draw_failed_streams: String,
    /// `type/name` of each stream with no file in the window; the next draw skips them too.
    #[serde(default)]
    pub draw_empty_streams: String,
}

/// A field or label as one sample saw it; sizes are ratios of the sampled files, so estimates.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct FieldStats {
    pub field: String,
    pub field_type: String,
    /// Absent without per-column sizes; not `compressed_bytes`, which `stream_volume` stores as a
    /// float in the same stream.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share: Option<f64>,
    /// Sampled rows where the field is null, missing or an empty string.
    pub null_ratio: f64,
    pub avg_value_bytes: f64,
    /// Counting stops at a cap, so a field with many values shows a floor.
    pub distinct_in_sample: u64,
    pub low_cardinality: bool,
}

impl FieldStats {
    /// At most 50 distinct values and at most half of the rows empty, decided by data alone.
    pub fn is_low_cardinality(distinct: u64, null_ratio: f64) -> bool {
        distinct > 0
            && distinct <= LOW_CARDINALITY_MAX_DISTINCT
            && null_ratio <= LOW_CARDINALITY_MAX_EMPTY
    }
}

/// How many scanned values of one field matched one pattern; never a value.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct SensitiveHits {
    pub field: String,
    pub pattern_name: String,
    /// The org's own pattern; empty for one from the Advisor's list.
    pub pattern_id: String,
    pub pattern_regex: String,
    /// Non-empty values of the field that were scanned.
    pub sampled: u64,
    pub hits: u64,
}

impl SensitiveHits {
    pub fn is_finding(&self) -> bool {
        self.hits >= SENSITIVE_MIN_HITS
            && self.hits as f64 >= SENSITIVE_MIN_RATIO * self.sampled as f64
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FindingKind {
    UnusedStream,
    IndexRemove,
    FieldCount,
    UnusedField,
    IndexAdd,
    SensitiveField,
    IndexAddFullText,
    QueryUseStrMatch,
    QueryUseMatchAll,
}

impl FindingKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UnusedStream => "unused_stream",
            Self::IndexRemove => "index_remove",
            Self::FieldCount => "field_count",
            Self::UnusedField => "unused_field",
            Self::IndexAdd => "index_add",
            Self::SensitiveField => "sensitive_field",
            Self::IndexAddFullText => "index_add_full_text",
            Self::QueryUseStrMatch => "query_use_str_match",
            Self::QueryUseMatchAll => "query_use_match_all",
        }
    }

    /// Whether the judgment is about one field rather than the whole stream.
    pub fn names_field(self) -> bool {
        !matches!(self, Self::UnusedStream | Self::FieldCount)
    }
}

impl std::str::FromStr for FindingKind {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "unused_stream" => Ok(Self::UnusedStream),
            "index_remove" => Ok(Self::IndexRemove),
            "field_count" => Ok(Self::FieldCount),
            "unused_field" => Ok(Self::UnusedField),
            "index_add" => Ok(Self::IndexAdd),
            "sensitive_field" => Ok(Self::SensitiveField),
            "index_add_full_text" => Ok(Self::IndexAddFullText),
            "query_use_str_match" => Ok(Self::QueryUseStrMatch),
            "query_use_match_all" => Ok(Self::QueryUseMatchAll),
            other => Err(format!("unknown finding kind {other}")),
        }
    }
}

/// A judgment of one run, recomputed every run.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct Finding {
    pub kind: FindingKind,
    /// `kind/stream_type/stream/field`, the key an ignore matches.
    pub finding_key: String,
    /// Empty for a finding about the whole stream.
    pub field: String,
    pub est_bytes_per_day: f64,
    pub est_rows_per_day: f64,
    pub window_days: u32,
    pub evidence: String,
    pub blind_spots: String,
    /// Kinds of saved object the judgment could not check, comma-joined.
    pub not_checked: String,
    /// Saved-object queries in the org that could not be parsed.
    pub unparsed_objects: u64,
    /// For a judgment from a sample, the sample's time.
    pub measured_at: i64,
    /// The pattern a `sensitive_field` matched; an empty id means the Advisor's own list.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pattern_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pattern_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pattern_regex: String,
}

pub fn finding_key(
    kind: FindingKind,
    stream_type: StreamType,
    stream: &str,
    field: &str,
) -> String {
    format!("{}/{stream_type}/{stream}/{field}", kind.as_str())
}

/// A stored row: the head's columns, then the kind's own; a body key never shadows the head.
pub fn stored_row<B: Serialize>(
    head: &RowHead,
    kind: Option<FactKind>,
    body: &B,
) -> serde_json::Value {
    let mut row = serde_json::to_value(head).unwrap_or_default();
    if let (Some(row), serde_json::Value::Object(body)) = (
        row.as_object_mut(),
        serde_json::to_value(body).unwrap_or_default(),
    ) {
        if let Some(kind) = kind {
            row.insert("kind".to_string(), serde_json::json!(kind));
        }
        for (key, value) in body {
            row.entry(key).or_insert(value);
        }
    }
    row
}

/// The Advisor lane's workers and the streams one node samples at once: a quarter of the CPUs.
pub fn advisor_concurrency(cpu_num: usize) -> usize {
    (cpu_num / 4).max(2)
}

pub fn is_advisor_stream(stream_name: &str) -> bool {
    STREAMS.contains(&stream_name)
}

/// Whether a retention setting would drop Advisor rows a 90-day window still reads; 0 is the
/// default.
pub fn retention_too_short(stream_name: &str, data_retention: i64, default_days: i64) -> bool {
    let effective = if data_retention > 0 {
        data_retention
    } else {
        default_days
    };
    is_advisor_stream(stream_name) && effective < RETENTION_DAYS
}

/// Streams product features read without a saved object; the Advisor never lists or judges them.
pub fn is_product_owned_stream(org_id: &str, stream_name: &str) -> bool {
    is_system_stream(org_id, stream_name)
        || is_read_protected_stream(stream_name)
        || stream_name == PROCESSED_TIMESTAMP_STREAM
}

fn join_names(names: &BTreeSet<String>) -> String {
    names
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(",")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        META_ORG_ID,
        meta::{
            self_reporting::{ai_chat::AI_CHAT_EVENTS_STREAM, usage::INTERNAL_STREAM_NAMES},
            stream::SESSION_REPLAY_RESOURCES_STREAM,
        },
    };

    #[test]
    fn the_self_search_filter_names_the_advisor_search_type() {
        let name = crate::meta::search::SearchEventType::TelemetryAdvisor.to_string();
        assert!(SELF_SEARCH_FILTER.contains(&format!("<> '{name}'")));
    }

    #[test]
    fn a_stored_row_carries_the_head_the_kind_and_the_body() {
        let head = RowHead {
            _timestamp: 7,
            run_id: "r1".into(),
            region: "us".into(),
            stream_type: StreamType::Logs,
            stream_name: "app".into(),
        };
        let body = FieldRefs {
            field: "level".into(),
            role: RefRole::Filter,
            day: 86_400_000_000,
            queries: 3,
        };
        let row = stored_row(&head, Some(FactKind::FieldRefs), &body);
        assert_eq!(row["kind"], "field_refs");
        assert_eq!(row["stream_type"], "logs");
        assert_eq!(row["role"], "filter");
        assert_eq!(
            serde_json::from_value::<FieldRefs>(row.clone()).unwrap(),
            body
        );
        assert_eq!(serde_json::from_value::<RowHead>(row).unwrap(), head);
        assert_eq!(
            finding_key(FindingKind::IndexRemove, StreamType::Logs, "app", "k8s_pod"),
            "index_remove/logs/app/k8s_pod"
        );
    }

    #[test]
    fn a_column_shared_by_two_fact_kinds_has_one_json_type() {
        let rows = [
            serde_json::to_value(RunSummary {
                _timestamp: 1,
                run_id: "r".into(),
                region: "us".into(),
                kind: FactKind::RunSummary,
                streams_total: 1,
                streams_failed: 0,
                duration_ms: 1,
                error: Some("e".into()),
                draw_sampled: Some(1),
                draw_failed: Some(0),
                draw_left: Some(2),
                pattern_days: Some(1),
            }),
            serde_json::to_value(RowHead::default()),
            serde_json::to_value(StreamVolume::default()),
            serde_json::to_value(FieldRefs {
                field: "f".into(),
                role: RefRole::Filter,
                day: 1,
                queries: 1,
            }),
            serde_json::to_value(ObjectRef {
                object_kind: "dashboard".into(),
                object_id: "d".into(),
                object_name: "n".into(),
                folder_id: "f".into(),
                fields: "a".into(),
                parsed: true,
                stream_only: false,
                all_labels: Some(true),
                all_labels_except: Some("pod".into()),
            }),
            serde_json::to_value(LabelRefs {
                fields: "a".into(),
                all_labels: true,
                all_labels_except: "pod".into(),
                day: 1,
                queries: 1,
            }),
            serde_json::to_value(StreamSample::default()),
            serde_json::to_value(FieldStats {
                column_bytes: Some(1),
                share: Some(0.5),
                ..Default::default()
            }),
            serde_json::to_value(SensitiveHits::default()),
            serde_json::to_value(SampleDraw::default()),
            serde_json::to_value(StreamSample {
                text_field: Some("message".into()),
                mined_rows: Some(1),
                pattern_error: Some("e".into()),
                ..Default::default()
            }),
            serde_json::to_value(LogPattern {
                pattern_share: 0.5,
                ..Default::default()
            }),
        ];
        let json_type = |v: &serde_json::Value| match v {
            serde_json::Value::Number(n) if n.is_f64() => "float",
            serde_json::Value::Number(_) => "integer",
            serde_json::Value::String(_) => "string",
            serde_json::Value::Bool(_) => "bool",
            other => panic!("unexpected {other}"),
        };
        let mut seen: std::collections::HashMap<String, &str> = Default::default();
        for row in rows {
            for (column, value) in row.unwrap().as_object().unwrap() {
                let kind = json_type(value);
                let first = *seen.entry(column.clone()).or_insert(kind);
                assert_eq!(
                    first, kind,
                    "{column} is {first} in one kind and {kind} in another"
                );
            }
        }
    }

    #[test]
    fn advisor_concurrency_is_a_quarter_of_the_cpus_and_at_least_two() {
        assert_eq!(advisor_concurrency(18), 4);
        assert_eq!(advisor_concurrency(4), 2);
        assert_eq!(advisor_concurrency(1), 2);
        assert_eq!(advisor_concurrency(64), 16);
    }

    #[test]
    fn advisor_streams_carry_the_reserved_prefix() {
        for s in STREAMS {
            assert!(s.starts_with("_o2_advisor_"), "{s}");
            assert!(is_advisor_stream(s));
            assert!(is_product_owned_stream("acme", s));
        }
        assert!(!is_advisor_stream("_o2_advisor_facts_x"));
    }

    #[test]
    fn advisor_streams_keep_at_least_the_seeded_retention() {
        for stream in STREAMS {
            assert!(retention_too_short(stream, 99, 365), "{stream}");
            assert!(retention_too_short(stream, 1, 365), "{stream}");
            assert!(!retention_too_short(stream, 100, 7), "{stream}");
            assert!(!retention_too_short(stream, 3650, 7), "{stream}");
            assert!(retention_too_short(stream, 0, 30), "{stream}");
            assert!(!retention_too_short(stream, 0, 100), "{stream}");
        }
        assert!(!retention_too_short("default", 1, 1));
        assert!(!retention_too_short("_o2_alert_calibration_digests", 1, 1));
    }

    #[test]
    fn product_owned_streams_are_left_out_in_every_org() {
        for org in ["acme", META_ORG_ID] {
            for stream in [
                FACTS_STREAM,
                "_o2_alert_calibration_digests",
                "_o2_dbm_server",
                "_o2_autoobserve_health",
                AI_CHAT_EVENTS_STREAM,
                SESSION_REPLAY_RESOURCES_STREAM,
                "_rumdata",
                "_rumlog",
                "_sessionreplay",
                "usage",
                "triggers",
                "_anomalies",
                "_agent_signals",
                PROCESSED_TIMESTAMP_STREAM,
            ] {
                assert!(is_product_owned_stream(org, stream), "{org}/{stream}");
            }
        }
    }

    #[test]
    fn self_reporting_names_are_left_out_of_meta_but_a_customer_may_reuse_them() {
        for stream in INTERNAL_STREAM_NAMES {
            assert!(is_product_owned_stream(META_ORG_ID, stream), "{stream}");
        }
        for stream in ["audit", "stats", "errors", "cloud_events"] {
            assert!(!is_product_owned_stream("acme", stream), "{stream}");
        }
    }

    #[test]
    fn customer_streams_are_analysed() {
        for stream in [
            "default",
            "k8s_logs",
            "o2_app",
            "_my_logs",
            "advisor_facts",
            "traces_service_graph_request_total",
        ] {
            assert!(!is_product_owned_stream("acme", stream), "{stream}");
        }
    }

    #[test]
    fn finding_kinds_round_trip_and_say_whether_they_name_a_field() {
        for kind in [
            FindingKind::UnusedStream,
            FindingKind::IndexRemove,
            FindingKind::FieldCount,
            FindingKind::UnusedField,
            FindingKind::IndexAdd,
            FindingKind::SensitiveField,
        ] {
            assert_eq!(kind.as_str().parse::<FindingKind>(), Ok(kind));
            assert_eq!(serde_json::to_value(kind).unwrap(), kind.as_str());
        }
        assert!(!FindingKind::UnusedStream.names_field());
        assert!(FindingKind::SensitiveField.names_field());
    }

    #[test]
    fn text_pattern_advice_round_trips_through_the_wire_values() {
        for name in [
            "like_substring",
            "ilike_substring",
            "full_text_term",
            "match_all_term",
            "pattern_coverage",
        ] {
            let role: RefRole = serde_json::from_value(name.into()).unwrap();
            assert_eq!(serde_json::to_value(role).unwrap(), name);
        }
        for name in [
            "index_add_full_text",
            "query_use_str_match",
            "query_use_match_all",
        ] {
            let kind = name.parse::<FindingKind>().unwrap();
            assert!(kind.names_field());
            assert_eq!(serde_json::to_value(kind).unwrap(), name);
        }
    }

    #[test]
    fn few_values_and_sensitive_hits_follow_their_fixed_thresholds() {
        assert!(FieldStats::is_low_cardinality(50, 0.5));
        assert!(!FieldStats::is_low_cardinality(51, 0.0));
        assert!(!FieldStats::is_low_cardinality(3, 0.51));
        assert!(!FieldStats::is_low_cardinality(0, 0.0));
        let hits = |hits, sampled| SensitiveHits {
            hits,
            sampled,
            ..Default::default()
        };
        assert!(hits(10, 500).is_finding());
        assert!(!hits(9, 10).is_finding());
        assert!(!hits(10, 501).is_finding());
        assert!(!hits(63, 4_200).is_finding());
    }

    #[test]
    fn a_run_summary_serialises_with_its_kind_and_without_an_absent_error() {
        let row = RunSummary {
            _timestamp: 1,
            run_id: "r1".into(),
            region: "us-east".into(),
            kind: FactKind::RunSummary,
            streams_total: 0,
            streams_failed: 0,
            duration_ms: 5,
            error: None,
            draw_sampled: None,
            draw_failed: None,
            draw_left: None,
            pattern_days: None,
        };
        let value = serde_json::to_value(&row).unwrap();
        assert_eq!(value["kind"], "run_summary");
        assert_eq!(value["region"], "us-east");
        assert!(value.get("error").is_none());
        assert!(value.get("pattern_days").is_none());
    }

    fn names(list: &[&str]) -> BTreeSet<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn merging_labels_changes_a_result_that_names_them_or_keeps_them() {
        let summed = LabelUse {
            named: names(&["service"]),
            all_but: None,
        };
        let without_pod = LabelUse {
            named: names(&[]),
            all_but: Some(names(&["pod"])),
        };
        let bare = LabelUse {
            named: names(&[]),
            all_but: Some(names(&[])),
        };
        let pod = names(&["pod"]);
        let pod_and_uid = names(&["pod", "pod_uid"]);
        assert_eq!(summed.impact(&pod), None);
        assert_eq!(
            summed.impact(&names(&["service", "pod"])),
            Some(LabelImpact::Names {
                labels: vec!["service".into()]
            })
        );
        assert_eq!(without_pod.impact(&pod), None);
        assert_eq!(
            without_pod.impact(&pod_and_uid),
            Some(LabelImpact::KeepsAllLabels)
        );
        assert_eq!(bare.impact(&pod), Some(LabelImpact::KeepsAllLabels));
    }

    #[test]
    fn uses_in_one_query_add_named_labels_and_keep_only_labels_both_drop() {
        let mut use_ = LabelUse {
            named: names(&["job"]),
            all_but: None,
        };
        use_.merge(&LabelUse {
            named: names(&["service"]),
            all_but: Some(names(&["pod", "pod_uid"])),
        });
        assert_eq!(use_.named, names(&["job", "service"]));
        assert_eq!(use_.all_but, Some(names(&["pod", "pod_uid"])));
        use_.merge(&LabelUse {
            named: names(&[]),
            all_but: Some(names(&["pod"])),
        });
        assert_eq!(use_.all_but, Some(names(&["pod"])));
    }

    #[test]
    fn a_stored_label_use_reads_back_and_an_older_object_row_has_none() {
        let use_ = LabelUse {
            named: names(&["job", "service"]),
            all_but: Some(names(&["pod", "pod_uid"])),
        };
        let row = LabelRefs {
            fields: use_.stored_fields(),
            all_labels: use_.all_but.is_some(),
            all_labels_except: use_.stored_except(),
            day: 0,
            queries: 1,
        };
        assert_eq!(row.fields, "job,service");
        assert_eq!(row.all_labels_except, "pod,pod_uid");
        assert_eq!(row.label_use(), use_);
        let old: ObjectRef = serde_json::from_value(serde_json::json!({
            "object_kind": "dashboard", "object_id": "d", "object_name": "n",
            "folder_id": "f", "fields": "job", "parsed": true
        }))
        .unwrap();
        assert_eq!(old.label_use(), None);
        let summed = LabelUse::from_stored("job", false, "");
        assert_eq!(summed.all_but, None);
    }
}
