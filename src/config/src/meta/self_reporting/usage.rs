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

use serde::{Deserialize, Serialize};

use crate::{
    META_ORG_ID, SIZE_IN_MB, get_config,
    meta::{
        alerts::{
            ack::{AckAction, AckSource},
            auto_investigate::AUTO_INVESTIGATE_DECISIONS_STREAM,
        },
        dashboards::usage_report::DashboardInfo,
        db_monitoring::DBM_SERVER_STREAM,
        search::{SearchEventContext, SearchEventType},
        slo::stream::SLO_SLICES_STREAM,
        stream::{FileMeta, SESSION_REPLAY_RESOURCES_STREAM, StreamType},
    },
};

pub const USAGE_STREAM: &str = "usage";
/// Duplicates the enterprise auditor's private stream name; the two are compared by value.
pub const AUDIT_STREAM: &str = "audit";
pub const STATS_STREAM: &str = "stats";
pub const TRIGGERS_STREAM: &str = "triggers";
/// SIEM detection runs, kept out of `triggers` so the whole stream can need Security read.
pub const SIEM_TRIGGERS_STREAM: &str = "_o2_siem_triggers";
/// Entity risk events, one row per counted detection firing; Security-gated like the runs.
pub const SIEM_RISK_STREAM: &str = "_o2_siem_risk";
pub const ERROR_STREAM: &str = "errors";
pub const DATA_RETENTION_USAGE_STREAM: &str = "data_retention_usage";
/// Every stream name O2 writes itself.
pub const INTERNAL_STREAM_NAMES: [&str; 15] = [
    USAGE_STREAM,
    AUDIT_STREAM,
    STATS_STREAM,
    TRIGGERS_STREAM,
    SIEM_TRIGGERS_STREAM,
    SIEM_RISK_STREAM,
    ERROR_STREAM,
    DATA_RETENTION_USAGE_STREAM,
    "cloud_events",
    "_agent_signals",
    super::redaction::REDACTION_EVIDENCE_STREAM,
    super::evaluator::EVALUATOR_STREAM,
    super::llm_scores::LLM_SCORES_STREAM,
    super::llm_experiments::LLM_EXPERIMENT_STREAM,
    "_anomalies",
];

/// Streams `is_system_stream` matches that hold customer data; internalStreams.ts lists them.
pub const USER_SOURCED_STREAM_NAMES: [&str; 7] = [
    DBM_SERVER_STREAM,
    "_rumdata",
    "_rumlog",
    "_sessionreplay",
    SESSION_REPLAY_RESOURCES_STREAM,
    "synthetics_results",
    "synthetics_step_results",
];

/// The `_o2_` rollup streams and `_agent_signals` are written only by internal jobs, so user writes
/// are rejected. OTLP has no guard: collectors write `_o2_dbm_server` there.
pub fn is_internal_rollup_stream(stream_name: &str) -> bool {
    stream_name.starts_with("_o2_") || stream_name == "_agent_signals"
}

/// Streams O2 writes itself; a closed list, since user stream names may start with `_` too.
pub fn is_internal_stream(stream_name: &str) -> bool {
    is_internal_rollup_stream(stream_name)
        || matches!(
            stream_name,
            super::redaction::REDACTION_EVIDENCE_STREAM
                | super::evaluator::EVALUATOR_STREAM
                | super::llm_scores::LLM_SCORES_STREAM
                | super::llm_experiments::LLM_EXPERIMENT_STREAM
                | "_anomalies"
        )
}

/// Streams only a feature writer fills, so no ingestion credential may write them over OTLP.
pub fn is_feature_writer_stream(stream_name: &str) -> bool {
    stream_name == crate::meta::alerts::alert_calibration::DIGEST_STREAM
        || stream_name == crate::meta::autoresolve::AUTORESOLVE_RUNS_STREAM
        || stream_name.starts_with(crate::meta::autoobserve::AUTOOBSERVE_STREAM_PREFIX)
        || stream_name.starts_with(crate::meta::service_identity::SERVICE_SIGNALS_STREAM_PREFIX)
        || stream_name == SESSION_REPLAY_RESOURCES_STREAM
        || crate::meta::ai_factory::is_ai_factory_stream(stream_name)
        || crate::meta::telemetry_advisor::is_advisor_stream(stream_name)
}

/// Outcome of a single scheduled evaluation — "did it fire?".
///
/// Part III of `alerts.md`. Replaces the former `TriggerDataStatus`, whose
/// `Completed` variant collided by name with `TriggerStatus::Completed` (the
/// job-queue state) while meaning something entirely different.
///
/// Condition-bearing modules (alerts, derived streams, anomaly detection) use
/// [`RunOutcome::Firing`] / [`RunOutcome::Normal`]; modules with no condition
/// (reports, synthetics) use [`RunOutcome::Succeeded`].
///
/// The legacy vocabulary is accepted on **read** via serde aliases so that
/// `TriggerData` records written by an older build — which are read back as a
/// typed struct from the on-disk self-reporting queue — do not panic the ingest
/// task after an upgrade. Legacy values are never written. Because `completed`
/// was module-dependent it aliases to the neutral `Succeeded` and is corrected
/// by [`TriggerData::normalize_legacy_outcome`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum RunOutcome {
    /// Condition matched — the alert triggered and the notification was sent.
    #[serde(rename = "firing")]
    Firing,
    /// Evaluated cleanly; nothing to alert on.
    #[serde(rename = "normal", alias = "condition_not_satisfied")]
    Normal,
    /// Non-condition modules: report sent, derived stream written.
    #[serde(rename = "succeeded", alias = "completed")]
    Succeeded,
    /// The evaluation itself failed (query error, timeout).
    #[serde(rename = "error", alias = "failed")]
    Error,
    /// Never evaluated — silenced, paused, org deleting.
    #[serde(rename = "skipped")]
    Skipped,
    /// Condition matched but delivery failed. Still a firing state: without
    /// this, a webhook outage silently undercounts firings.
    #[serde(rename = "notify_failed")]
    NotifyFailed,
    /// alert is in pending state, will wait for configured time before
    /// transitioning to firing
    #[serde(rename = "pending")]
    Pending,
    /// Condition matched inside a downtime window; nothing was delivered.
    #[serde(rename = "suppressed")]
    Suppressed,
    /// Not a run: an ack, unack or take over of the alert, written by the ack service.
    #[serde(rename = "ack_event")]
    AckEvent,
}

impl RunOutcome {
    /// True when the alert actually triggered. `NotifyFailed` counts — the
    /// condition matched, only delivery failed.
    pub fn is_firing(&self) -> bool {
        matches!(self, Self::Firing | Self::NotifyFailed)
    }

    /// Durable integer form, stored in `alert_states.last_outcome` (Part IV).
    ///
    /// These values are persisted — never reorder or reuse them.
    pub fn to_i32(&self) -> i32 {
        match self {
            Self::Firing => 0,
            Self::Normal => 1,
            Self::Succeeded => 2,
            Self::Error => 3,
            Self::Skipped => 4,
            Self::NotifyFailed => 5,
            Self::Pending => 6,
            Self::Suppressed => 7,
            Self::AckEvent => 8,
        }
    }

    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            0 => Some(Self::Firing),
            1 => Some(Self::Normal),
            2 => Some(Self::Succeeded),
            3 => Some(Self::Error),
            4 => Some(Self::Skipped),
            5 => Some(Self::NotifyFailed),
            6 => Some(Self::Pending),
            7 => Some(Self::Suppressed),
            8 => Some(Self::AckEvent),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Firing => "firing",
            Self::Normal => "normal",
            Self::Succeeded => "succeeded",
            Self::Error => "error",
            Self::Skipped => "skipped",
            Self::NotifyFailed => "notify_failed",
            Self::Pending => "pending",
            Self::Suppressed => "suppressed",
            Self::AckEvent => "ack_event",
        }
    }
}

impl std::fmt::Display for RunOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Parse `anomalies_found` out of an anomaly run's `success_response` JSON.
/// A missing or unparseable payload counts as zero — never as firing.
fn anomalies_found(success_response: Option<&str>) -> i64 {
    success_response
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .and_then(|v| v["anomalies_found"].as_i64())
        .unwrap_or(0)
}

/// Map a raw `status` string from the `triggers` stream onto a [`RunOutcome`].
///
/// Handles both vocabularies, so it works across the retention window in which
/// pre- and post-cutover rows coexist. Returns `None` for values that belong to
/// neither.
///
/// This is the read-side migration described in Part III of `alerts.md`. It is
/// temporary: once legacy rows age out of the triggers stream's retention
/// window, only the passthrough branch is reachable and the rest can be deleted.
pub fn normalize_outcome(
    raw: &str,
    module: &TriggerDataType,
    success_response: Option<&str>,
) -> Option<RunOutcome> {
    match raw.to_lowercase().as_str() {
        // ── current vocabulary ──
        "firing" => Some(RunOutcome::Firing),
        "normal" => Some(RunOutcome::Normal),
        "succeeded" => Some(RunOutcome::Succeeded),
        "error" => Some(RunOutcome::Error),
        "skipped" => Some(RunOutcome::Skipped),
        "notify_failed" => Some(RunOutcome::NotifyFailed),
        "pending" => Some(RunOutcome::Pending),
        "suppressed" => Some(RunOutcome::Suppressed),
        "ack_event" => Some(RunOutcome::AckEvent),

        // ── legacy vocabulary ──
        "condition_not_satisfied" => Some(RunOutcome::Normal),
        "failed" => Some(RunOutcome::Error),
        "completed" => Some(match module {
            // Anomaly rows stored `completed` whenever detection RAN, even with
            // zero anomalies — the count lives in `success_response`.
            TriggerDataType::AnomalyDetection => {
                if anomalies_found(success_response) > 0 {
                    RunOutcome::Firing
                } else {
                    RunOutcome::Normal
                }
            }
            m if m.is_condition_bearing() => RunOutcome::Firing,
            _ => RunOutcome::Succeeded,
        }),

        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum TriggerDataType {
    #[serde(rename = "report")]
    Report,
    #[serde(rename = "cached_report")]
    CachedReport,
    #[serde(rename = "alert")]
    Alert,
    #[serde(rename = "derived_stream")]
    DerivedStream,
    #[serde(rename = "backfill")]
    Backfill,
    #[serde(rename = "anomaly_detection")]
    AnomalyDetection,
    #[serde(rename = "anomaly_detection_training")]
    AnomalyDetectionTraining,
    #[serde(rename = "synthetics")]
    Synthetics,
    #[serde(rename = "slo")]
    Slo,
    #[serde(rename = "slo_backfill")]
    SloBackfill,
    #[serde(rename = "composite")]
    CompositeAlert,
    #[serde(rename = "alert_calibration")]
    AlertCalibration,
    #[serde(rename = "telemetry_advisor")]
    TelemetryAdvisor,
    #[serde(rename = "eval_job")]
    EvalJob,
    #[serde(rename = "security_hunt")]
    SecurityHunt,
}

impl TriggerDataType {
    /// Whether this module evaluates a condition, and so can meaningfully be
    /// "firing". Modules without one report [`RunOutcome::Succeeded`] instead.
    pub fn is_condition_bearing(&self) -> bool {
        matches!(
            self,
            Self::Alert | Self::DerivedStream | Self::AnomalyDetection | Self::CompositeAlert
        )
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct TriggerData {
    pub _timestamp: i64,
    pub org: String,
    pub module: TriggerDataType,
    pub key: String,
    pub next_run_at: i64,
    pub is_realtime: bool,
    pub is_silenced: bool,
    pub status: RunOutcome,
    pub start_time: i64,
    pub end_time: i64,
    pub retries: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_alerts_count: Option<i64>,
    pub error: Option<String>,
    pub success_response: Option<String>,
    pub is_partial: Option<bool>,
    pub delay_in_secs: Option<i64>,
    pub evaluation_took_in_secs: Option<f64>,
    pub source_node: Option<String>,
    pub query_took: Option<i64>,
    pub scheduler_trace_id: Option<String>,
    pub time_in_queue_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grouped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_size: Option<i32>,
    // ── Value context (T-9, alerts_2.md §7.5) ───────────────────────────────
    // Lets history answer "fired at 112 against threshold 100" from the stream
    // alone. `#[serde(default)]` is load-bearing: records written before these
    // fields existed must still deserialize.
    /// Observed value: row count for count alerts, `alert_agg_value` for
    /// aggregation alerts. For count alerts this is a LOWER BOUND once the
    /// search cap is reached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual_value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    /// PromQL sample text preserves special floats that cannot populate numeric actual_value.
    pub rule_value: Option<String>,
    /// The threshold that matched. `None` on `normal` rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold_value: Option<f64>,
    /// Operator, so the record reads standalone ("112 >= 100").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold_operator: Option<String>,
    /// Computed `AlertLevel` as i32 — `Ok` on normal rows, never absent for a
    /// level-bearing evaluation. `None` for non-condition modules and
    /// error/skipped runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<i32>,
    /// SIEM detections only: the rule's Sigma level, since `level` is the threshold axis.
    #[cfg(feature = "enterprise")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    /// SIEM detections only: hides the row from users without Security after the rule is deleted.
    #[cfg(feature = "enterprise")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub siem: Option<bool>,
    /// SIEM detections only: a backfill firing on evidence older than the run's own window.
    #[cfg(feature = "enterprise")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub historical: Option<bool>,
    /// SIEM detections only: the groups this run fired on, as JSON, so evidence shows those rows.
    #[cfg(feature = "enterprise")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub siem_groups: Option<String>,
    /// Which group produced `actual_value` (worst group; D8).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_label: Option<String>,
    /// True when `actual_value` is a LOWER BOUND (legacy SingleQuery count
    /// fetch hit its cap, §7.5) — history renders "≥ N". Absent = exact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value_is_lower_bound: Option<bool>,
    /// Which failure produced this row. The three synthetics failure paths share
    /// one stream and one `status`, so only this separates them for an alert rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synthetics_error_source: Option<String>,
    /// The venue the failed synthetics slot was scheduled for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synthetics_location: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downtime_id: Option<String>,
    /// Whose ack withheld this run's send, or who acted on an `ack_event` row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acked_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ack_action: Option<AckAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ack_source: Option<AckSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taken_over_from: Option<String>,
    /// Whether a firing tried a destination or incident notification; None on old rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_attempted: Option<bool>,
    /// Set when `suppress_repeats` withheld a notification that repeated the last delivered state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repeat_suppressed: Option<bool>,
    /// "scheduled" or "manual"; None on older rows, which read as scheduled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_source: Option<String>,
    /// Email of the user who ran a manual report run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub triggered_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient_count: Option<i32>,
    /// Report type of the first dashboard: "pdf", "png" or "csv".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dashboard_count: Option<i32>,
    /// The run's own due time; `next_run_at` on the row is already the following run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_for: Option<i64>,
    /// Set only on the run that closed a firing cycle: when that cycle began, in microseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleared_firing_started_at: Option<i64>,
}

impl Default for TriggerData {
    fn default() -> Self {
        Self {
            _timestamp: 0,
            org: String::new(),
            module: TriggerDataType::Alert,
            key: String::new(),
            next_run_at: 0,
            is_realtime: false,
            is_silenced: false,
            status: RunOutcome::Succeeded,
            start_time: 0,
            end_time: 0,
            retries: 0,
            skipped_alerts_count: None,
            error: None,
            success_response: None,
            is_partial: None,
            delay_in_secs: None,
            evaluation_took_in_secs: None,
            source_node: None,
            query_took: None,
            scheduler_trace_id: None,
            time_in_queue_ms: None,
            grouped: None,
            group_size: None,
            actual_value: None,
            rule_value: None,
            threshold_value: None,
            threshold_operator: None,
            level: None,
            #[cfg(feature = "enterprise")]
            severity: None,
            #[cfg(feature = "enterprise")]
            siem: None,
            #[cfg(feature = "enterprise")]
            historical: None,
            #[cfg(feature = "enterprise")]
            siem_groups: None,
            group_label: None,
            value_is_lower_bound: None,
            synthetics_error_source: None,
            synthetics_location: None,
            downtime_id: None,
            acked_by: None,
            ack_action: None,
            ack_source: None,
            taken_over_from: None,
            delivery_attempted: None,
            repeat_suppressed: None,
            trigger_source: None,
            triggered_by: None,
            recipient_count: None,
            attachment_type: None,
            dashboard_count: None,
            scheduled_for: None,
            cleared_firing_started_at: None,
        }
    }
}

impl TriggerData {
    /// Creates a sample TriggerData instance with all fields populated.
    ///
    /// This is used for:
    /// - Schema inference via reflection (ensures all Optional fields are present)
    /// - Field name extraction for testing/validation
    ///
    /// All Optional fields are set to Some() with default values to ensure they appear
    /// in serialization (avoiding `#[serde(skip_serializing_if = "Option::is_none")]`).
    pub fn init_for_reflection() -> Self {
        Self {
            _timestamp: 0,
            org: String::new(),
            module: TriggerDataType::Alert,
            key: String::new(),
            next_run_at: 0,
            is_realtime: false,
            is_silenced: false,
            status: RunOutcome::Succeeded,
            start_time: 0,
            end_time: 0,
            retries: 0,
            // Populate all Optional fields to ensure they're in the schema
            skipped_alerts_count: Some(0),
            error: Some(String::new()),
            success_response: Some(String::new()),
            is_partial: Some(false),
            delay_in_secs: Some(0),
            evaluation_took_in_secs: Some(0.0),
            source_node: Some(String::new()),
            query_took: Some(0),
            scheduler_trace_id: Some(String::new()),
            time_in_queue_ms: Some(0),
            grouped: Some(false),
            group_size: Some(0),
            actual_value: Some(0.0),
            rule_value: Some(String::new()),
            threshold_value: Some(0.0),
            threshold_operator: Some(String::new()),
            level: Some(0),
            #[cfg(feature = "enterprise")]
            severity: None,
            #[cfg(feature = "enterprise")]
            siem: Some(false),
            #[cfg(feature = "enterprise")]
            historical: Some(false),
            #[cfg(feature = "enterprise")]
            siem_groups: Some(String::new()),
            group_label: Some(String::new()),
            value_is_lower_bound: Some(false),
            synthetics_error_source: Some(String::new()),
            synthetics_location: Some(String::new()),
            downtime_id: Some(String::new()),
            acked_by: Some(String::new()),
            ack_action: Some(AckAction::Ack),
            ack_source: Some(AckSource::Api),
            taken_over_from: Some(String::new()),
            delivery_attempted: Some(true),
            repeat_suppressed: None,
            trigger_source: Some(String::new()),
            triggered_by: Some(String::new()),
            recipient_count: Some(0),
            attachment_type: Some(String::new()),
            dashboard_count: Some(0),
            scheduled_for: Some(0),
            cleared_firing_started_at: Some(0),
        }
    }

    /// Correct a legacy `completed` outcome that was read in through the
    /// [`RunOutcome::Succeeded`] serde alias.
    ///
    /// Call this after deserializing a `TriggerData` that may have been written
    /// by an older build (see `self_reporting::persistence`). Safe and
    /// idempotent: current code never writes `Succeeded` for a condition-bearing
    /// module, so a `Succeeded` on one of those can only be a legacy record.
    pub fn normalize_legacy_outcome(&mut self) {
        if self.status != RunOutcome::Succeeded || !self.module.is_condition_bearing() {
            return;
        }
        self.status = match self.module {
            TriggerDataType::AnomalyDetection => {
                if anomalies_found(self.success_response.as_deref()) > 0 {
                    RunOutcome::Firing
                } else {
                    RunOutcome::Normal
                }
            }
            _ => RunOutcome::Firing,
        };
    }

    /// Returns all field names for TriggerData struct by introspecting a sample instance.
    ///
    /// This is primarily used for testing/validation. For schema creation, use
    /// `sample_for_reflection()` directly with schema inference.
    ///
    /// Field names respect serde rename attributes (e.g., `#[serde(rename_all = "snake_case")]`).
    pub fn get_field_names() -> Vec<String> {
        let sample = Self::init_for_reflection();

        // Serialize to JSON and extract keys
        let json_value = serde_json::to_value(&sample).unwrap();
        if let serde_json::Value::Object(map) = json_value {
            map.keys().cloned().collect()
        } else {
            vec![]
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UsageData {
    pub _timestamp: i64,
    pub event: UsageEvent,
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub event_time_hour: String,
    pub org_id: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub org_name: Option<String>,
    pub request_body: String,
    pub size: f64,
    pub unit: String,
    pub user_email: String,
    /// Milliseconds.
    pub response_time: f64,
    pub stream_type: StreamType,
    pub num_records: i64,
    #[serde(default)]
    pub dropped_records: i64,
    pub stream_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_ratio: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scan_files: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compressed_size: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_type: Option<SearchEventType>,
    #[serde(default, flatten)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_event_context: Option<SearchEventContext>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub took_wait_in_queue: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_cache_ratio: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
    #[serde(default)]
    pub is_partial: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_group: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    /// Region the usage was produced in. Absent on rows written before this
    /// field existed, and on deployments that never set it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub dashboard_info: Option<DashboardInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak_memory_usage: Option<f64>,
}

impl UsageData {
    /// Creates a sample UsageData instance with all fields populated for schema inference.
    ///
    /// This is used for:
    /// - Schema inference via reflection (ensures all Optional fields are present)
    /// - Field name extraction for testing/validation
    ///
    /// All Optional fields are set to Some() with default values to ensure they appear
    /// in serialization (avoiding `#[serde(skip_serializing_if = "Option::is_none")]`).
    pub fn init_for_reflection() -> Self {
        Self {
            _timestamp: 0,
            event: UsageEvent::Other,
            year: 0,
            month: 0,
            day: 0,
            hour: 0,
            event_time_hour: String::new(),
            org_id: String::new(),
            org_name: Some(String::new()),
            request_body: String::new(),
            size: 0.0,
            unit: String::new(),
            user_email: String::new(),
            response_time: 0.0,
            stream_type: StreamType::Logs,
            num_records: 0,
            dropped_records: 0,
            stream_name: String::new(),
            // All optional fields set to Some() for schema inference
            trace_id: Some(String::new()),
            cached_ratio: Some(0),
            scan_files: Some(0),
            compressed_size: Some(0.0),
            min_ts: Some(0),
            max_ts: Some(0),
            search_type: Some(SearchEventType::UI),
            search_event_context: Some(SearchEventContext::default()),
            took_wait_in_queue: Some(0),
            result_cache_ratio: Some(0),
            function: Some(String::new()),
            is_partial: false,
            work_group: Some(String::new()),
            node_name: Some(String::new()),
            region: Some(String::new()),
            dashboard_info: Some(DashboardInfo {
                run_id: String::new(),
                panel_id: String::new(),
                panel_name: String::new(),
                tab_id: String::new(),
                tab_name: String::new(),
            }),
            peak_memory_usage: Some(0.0),
        }
    }
}

/// The bucket key `ingest_usages` (openobserve-core `self_reporting::ingestion`)
/// aggregates `UsageData` rows by, per org/hour/event.
///
/// On a bucket collision only these fields are touched:
///
/// | field | behaviour |
/// |---|---|
/// | `size` | **sums** — the only reliable summation channel |
/// | `num_records` | **sums** |
/// | `dropped_records` | **sums** |
/// | `response_time` | summed then divided by `count` ⇒ an AVERAGE, not a sum |
/// | `took_wait_in_queue` | summed then divided by `wait_count` ⇒ an AVERAGE of the rows that have it |
///
/// Every other field — `request_body` included — is taken from the FIRST row
/// inserted into the bucket and the rest are discarded.
#[derive(Hash, PartialEq, Eq)]
pub struct GroupKey {
    pub stream_name: String,
    pub org_id: String,
    pub stream_type: StreamType,
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub event: UsageEvent,
    pub email: String,
    pub node: String,
}

pub struct AggregatedData {
    pub usage_data: UsageData,
    pub count: u64,
    pub wait_count: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DataRetentionUsageData {
    pub _timestamp: i64,
    pub org_id: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub org_name: Option<String>,
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub event_time_hour: String,
    pub mb_hours: f64,
    pub storage_size_mb: f64,
    pub unit: String,
}

#[derive(Hash, Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum UsageEvent {
    Ingestion,
    Search,
    Functions,
    Pipeline,
    RemotePipeline,
    NewIncident,
    IncidentReAnalysis,
    AiChat,
    AiCredits,
    AiFreeCredits,
    /// Browser-check steps EXECUTED across every attempt, excluding skipped.
    /// `size` carries the step count. **Billed, at the browser rate** — SPEC §4.2.
    SyntheticsBrowserSteps,
    /// Protocol-check steps EXECUTED across every attempt, excluding skipped.
    /// `size` carries the step count. **Billed, at the protocol rate** — SPEC §4.2.
    /// Separate from the browser event because only `event` is part of
    /// [`GroupKey`]: a shared event with a type field would be first-row-wins.
    SyntheticsProtocolSteps,
    /// Steps the journey DEFINES (`configured × combos`). `size` carries that
    /// product. Reported, never billed — the leading `_` is the non-billable
    /// marker, matching `MeteringEventName::_AiChat` and friends. Separate event
    /// because only `size` survives bucket summation — see [`GroupKey`].
    _SyntheticsStepsDefined,
    /// Browser run duration in milliseconds — the v2 duration hedge. `size`
    /// carries `browser_ms`. Reported, never billed.
    _SyntheticsBrowserMs,
    /// Also the landing place for an `event` string this binary does not know.
    ///
    /// A node reads `_meta."usage"` rows written by every other node, including
    /// newer ones. Without this, a variant added in a later release makes
    /// `UsageResult` fail to deserialize, and the metering loop's
    /// `collect::<Result<_, _>>` turns that one row into a `return Err` that
    /// abandons the cycle for EVERY org, not just the one that wrote it.
    /// `Other` is not billable, so an unknown event is skipped rather than
    /// charged.
    #[serde(other)]
    Other,
}

impl std::fmt::Display for UsageEvent {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            UsageEvent::Ingestion => write!(f, "Ingestion"),
            UsageEvent::Search => write!(f, "Search"),
            UsageEvent::Functions => write!(f, "Functions"),
            UsageEvent::Pipeline => write!(f, "Pipeline"),
            UsageEvent::RemotePipeline => write!(f, "RemotePipeline"),
            UsageEvent::NewIncident => write!(f, "NewIncident"),
            UsageEvent::IncidentReAnalysis => write!(f, "IncidentReAnalysis"),
            UsageEvent::AiChat => write!(f, "AiChat"),
            UsageEvent::AiCredits => write!(f, "AiCredits"),
            UsageEvent::AiFreeCredits => write!(f, "AiFreeCredits"),
            UsageEvent::SyntheticsBrowserSteps => write!(f, "SyntheticsBrowserSteps"),
            UsageEvent::SyntheticsProtocolSteps => write!(f, "SyntheticsProtocolSteps"),
            UsageEvent::_SyntheticsStepsDefined => write!(f, "_SyntheticsStepsDefined"),
            UsageEvent::_SyntheticsBrowserMs => write!(f, "_SyntheticsBrowserMs"),
            UsageEvent::Other => write!(f, "Other"),
        }
    }
}

impl From<UsageType> for UsageEvent {
    fn from(usage: UsageType) -> UsageEvent {
        if usage.is_ingestion() {
            UsageEvent::Ingestion
        } else if usage.is_search() {
            UsageEvent::Search
        } else if usage.is_function() {
            UsageEvent::Functions
        } else if usage.is_pipeline() {
            UsageEvent::Pipeline
        } else if usage.is_remote_pipeline() {
            UsageEvent::RemotePipeline
        } else if matches!(usage, UsageType::NewIncident) {
            UsageEvent::NewIncident
        } else if matches!(usage, UsageType::IncidentReAnalysis) {
            UsageEvent::IncidentReAnalysis
        } else {
            UsageEvent::Other
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum UsageType {
    #[serde(rename = "/logs/_bulk")]
    Bulk,
    #[serde(rename = "/logs/_json")]
    Json,
    #[serde(rename = "/logs/_multi")]
    Multi,
    #[serde(rename = "/logs/_hec")]
    Hec,
    #[serde(rename = "/logs/_loki")]
    Loki,
    #[serde(rename = "/_kinesis_firehose")]
    KinesisFirehose,
    #[serde(rename = "/gcp/_sub")]
    GCPSubscription,
    #[serde(rename = "/otlp/v1/logs")]
    Logs,
    #[serde(rename = "/otlp/v1/traces")]
    Traces,
    #[serde(rename = "/otlp/v1/metrics")]
    Metrics,
    #[serde(rename = "/otlp/v1/profiles")]
    Profiles,
    #[serde(rename = "/prometheus/v1/write")]
    PrometheusRemoteWrite,
    #[serde(rename = "/metrics/_json")]
    JsonMetrics,
    #[serde(rename = "/v1/rum")]
    RUM,
    #[serde(rename = "/_search")]
    Search,
    #[serde(rename = "/metrics/_search")]
    MetricSearch,
    #[serde(rename = "/_around")]
    SearchAround,
    #[serde(rename = "/_values")]
    SearchTopNValues,
    #[serde(rename = "/_search_history")]
    SearchHistory,
    #[serde(rename = "functions")]
    Functions,
    #[serde(rename = "pipeline")]
    Pipeline,
    #[serde(rename = "remote_pipeline")]
    RemotePipeline,
    #[serde(rename = "data_retention")]
    Retention,
    #[serde(rename = "syslog")]
    Syslog,
    #[serde(rename = "enrichment_table")]
    EnrichmentTable,
    #[serde(rename = "new_incident")]
    NewIncident,
    #[serde(rename = "incident_reanalysis")]
    IncidentReAnalysis,
}

impl UsageType {
    pub fn is_search(&self) -> bool {
        matches!(
            self,
            UsageType::Search
                | UsageType::SearchAround
                | UsageType::SearchTopNValues
                | UsageType::SearchHistory
                | UsageType::MetricSearch
        )
    }

    pub fn is_ingestion(&self) -> bool {
        matches!(
            self,
            UsageType::Bulk
                | UsageType::Json
                | UsageType::Multi
                | UsageType::Hec
                | UsageType::Loki
                | UsageType::KinesisFirehose
                | UsageType::GCPSubscription
                | UsageType::Logs
                | UsageType::Traces
                | UsageType::Metrics
                | UsageType::Profiles
                | UsageType::PrometheusRemoteWrite
                | UsageType::JsonMetrics
                | UsageType::RUM
                | UsageType::EnrichmentTable
                | UsageType::Syslog
        )
    }

    pub fn is_function(&self) -> bool {
        matches!(self, UsageType::Functions)
    }

    pub fn is_pipeline(&self) -> bool {
        matches!(self, UsageType::Pipeline)
    }

    pub fn is_remote_pipeline(&self) -> bool {
        matches!(self, UsageType::RemotePipeline)
    }
}

impl std::fmt::Display for UsageType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            UsageType::Bulk => write!(f, "/logs/_bulk"),
            UsageType::Json => write!(f, "/logs/_json"),
            UsageType::Multi => write!(f, "/logs/_multi"),
            UsageType::Hec => write!(f, "/logs/_hec"),
            UsageType::Loki => write!(f, "/logs/_loki"),
            UsageType::KinesisFirehose => write!(f, "/_kinesis_firehose"),
            UsageType::GCPSubscription => write!(f, "/gcp/_sub"),
            UsageType::Logs => write!(f, "/otlp/v1/logs"),
            UsageType::Traces => write!(f, "/otlp/v1/traces"),
            UsageType::Metrics => write!(f, "/otlp/v1/metrics"),
            UsageType::Profiles => write!(f, "/otlp/v1/profiles"),
            UsageType::PrometheusRemoteWrite => write!(f, "/prometheus/v1/write"),
            UsageType::JsonMetrics => write!(f, "/metrics/_json"),
            UsageType::RUM => write!(f, "/v1/rum"),
            UsageType::Search => write!(f, "/_search"),
            UsageType::MetricSearch => write!(f, "/metrics/_search"),
            UsageType::SearchAround => write!(f, "/_around"),
            UsageType::SearchTopNValues => write!(f, "/_values"),
            UsageType::SearchHistory => write!(f, "/_search_history"),
            UsageType::Functions => write!(f, "functions"),
            UsageType::Pipeline => write!(f, "pipeline"),
            UsageType::RemotePipeline => write!(f, "remote_pipeline"),
            UsageType::Retention => write!(f, "data_retention"),
            UsageType::Syslog => write!(f, "syslog"),
            UsageType::EnrichmentTable => write!(f, "enrichment_table"),
            UsageType::NewIncident => write!(f, "new_incident"),
            UsageType::IncidentReAnalysis => write!(f, "incident_reanalysis"),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct RequestStats {
    pub size: f64,
    pub records: i64,
    #[serde(default)]
    pub dropped_records: i64,
    /// Milliseconds.
    pub response_time: f64,
    #[serde(default)]
    pub request_body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_ratio: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scan_files: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compressed_size: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_type: Option<SearchEventType>,
    #[serde(default, flatten)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search_event_context: Option<SearchEventContext>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub took_wait_in_queue: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_cache_ratio: Option<usize>,
    #[serde(default)]
    pub is_partial: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_group: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub dashboard_info: Option<DashboardInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak_memory_usage: Option<f64>,
}
impl Default for RequestStats {
    fn default() -> Self {
        Self {
            size: 0.0,
            records: 0,
            dropped_records: 0,
            response_time: 0.0,
            request_body: None,
            function: None,
            cached_ratio: None,
            scan_files: None,
            compressed_size: None,
            min_ts: None,
            max_ts: None,
            user_email: None,
            search_type: None,
            search_event_context: None,
            trace_id: None,
            took_wait_in_queue: None,
            result_cache_ratio: None,
            is_partial: false,
            work_group: None,
            node_name: Some(get_config().common.instance_name.clone()),
            dashboard_info: None,
            peak_memory_usage: None,
        }
    }
}

impl From<FileMeta> for RequestStats {
    fn from(meta: FileMeta) -> RequestStats {
        RequestStats {
            size: meta.original_size as f64 / SIZE_IN_MB,
            records: meta.records,
            dropped_records: 0,
            response_time: 0.0,
            function: None,
            request_body: None,
            cached_ratio: None,
            scan_files: None,
            compressed_size: Some(meta.compressed_size as f64 / SIZE_IN_MB),
            min_ts: Some(meta.min_ts),
            max_ts: Some(meta.max_ts),
            user_email: None,
            search_type: None,
            search_event_context: None,
            trace_id: None,
            took_wait_in_queue: None,
            result_cache_ratio: None,
            is_partial: false,
            work_group: None,
            node_name: None,
            dashboard_info: None,
            peak_memory_usage: None,
        }
    }
}

/// Streams O2 writes itself, matched by name for picker ordering; never use it for access control.
pub fn is_system_stream(org_id: &str, stream_name: &str) -> bool {
    if stream_name.starts_with("_o2_") {
        return true;
    }
    // Other non-underscore names are written only to `_meta`; users may reuse them.
    if INTERNAL_STREAM_NAMES.contains(&stream_name) {
        return stream_name.starts_with('_')
            || stream_name == TRIGGERS_STREAM
            || stream_name == USAGE_STREAM
            || org_id == META_ORG_ID;
    }
    match stream_name {
        "_rumdata"
        | "_rumlog"
        | "_sessionreplay"
        | "synthetics_results"
        | "synthetics_step_results"
        | SLO_SLICES_STREAM => true,
        "self_profiles" | AUTO_INVESTIGATE_DECISIONS_STREAM => org_id == META_ORG_ID,
        _ => false,
    }
}

/// Whether a stream holds the customer's own data; web isUserDataStream mirrors it.
pub fn is_user_data_stream(org_id: &str, stream_name: &str, stream_type: StreamType) -> bool {
    matches!(
        stream_type,
        StreamType::Logs | StreamType::Metrics | StreamType::Traces | StreamType::Profiles
    ) && (USER_SOURCED_STREAM_NAMES.contains(&stream_name)
        || !is_system_stream(org_id, stream_name))
}

#[cfg(test)]
mod run_outcome_tests {
    use super::*;

    // ── Serialization: the wire vocabulary ──────────────────────────────────

    #[test]
    fn test_run_outcome_serialization() {
        assert_eq!(
            serde_json::to_string(&RunOutcome::Firing).unwrap(),
            "\"firing\""
        );
        assert_eq!(
            serde_json::to_string(&RunOutcome::Normal).unwrap(),
            "\"normal\""
        );
        assert_eq!(
            serde_json::to_string(&RunOutcome::Succeeded).unwrap(),
            "\"succeeded\""
        );
        assert_eq!(
            serde_json::to_string(&RunOutcome::Error).unwrap(),
            "\"error\""
        );
        assert_eq!(
            serde_json::to_string(&RunOutcome::Skipped).unwrap(),
            "\"skipped\""
        );
        assert_eq!(
            serde_json::to_string(&RunOutcome::NotifyFailed).unwrap(),
            "\"notify_failed\""
        );
    }

    #[test]
    fn test_run_outcome_deserialization_roundtrip() {
        for outcome in [
            RunOutcome::Firing,
            RunOutcome::Normal,
            RunOutcome::Succeeded,
            RunOutcome::Error,
            RunOutcome::Skipped,
            RunOutcome::NotifyFailed,
        ] {
            let s = serde_json::to_string(&outcome).unwrap();
            let back: RunOutcome = serde_json::from_str(&s).unwrap();
            assert_eq!(outcome, back, "roundtrip failed for {outcome:?}");
        }
    }

    /// The old vocabulary MUST still deserialize. `TriggerData` is read back as a
    /// typed struct from the on-disk self-reporting queue
    /// (`persistence.rs:121`, an `.unwrap()`), so records written by a previous
    /// build must not panic the ingest task after an upgrade.
    #[test]
    fn test_run_outcome_accepts_legacy_values_leniently() {
        assert_eq!(
            serde_json::from_str::<RunOutcome>("\"condition_not_satisfied\"").unwrap(),
            RunOutcome::Normal
        );
        assert_eq!(
            serde_json::from_str::<RunOutcome>("\"failed\"").unwrap(),
            RunOutcome::Error
        );
        // `completed` is module-dependent, so it lands on the neutral variant and
        // is corrected by `TriggerData::normalize_legacy_outcome`.
        assert_eq!(
            serde_json::from_str::<RunOutcome>("\"completed\"").unwrap(),
            RunOutcome::Succeeded
        );
    }

    /// Legacy values must never be *written* — aliases are read-only.
    #[test]
    fn test_run_outcome_never_serializes_legacy_values() {
        for outcome in [RunOutcome::Normal, RunOutcome::Error, RunOutcome::Succeeded] {
            let s = serde_json::to_string(&outcome).unwrap();
            assert!(
                !["\"completed\"", "\"failed\"", "\"condition_not_satisfied\""]
                    .contains(&s.as_str()),
                "{outcome:?} must not serialize to a legacy value, got {s}"
            );
        }
    }

    /// A full legacy `TriggerData` payload must survive the round trip that
    /// `persistence.rs` performs, and land on the right outcome per module.
    #[test]
    fn test_trigger_data_normalize_legacy_outcome() {
        // Condition-bearing module: legacy `completed` really meant "fired".
        let mut td = TriggerData {
            module: TriggerDataType::Alert,
            status: serde_json::from_str("\"completed\"").unwrap(),
            ..Default::default()
        };
        td.normalize_legacy_outcome();
        assert_eq!(td.status, RunOutcome::Firing);

        // Anomaly with no anomalies found is NOT firing.
        let mut td = TriggerData {
            module: TriggerDataType::AnomalyDetection,
            status: serde_json::from_str("\"completed\"").unwrap(),
            success_response: Some(r#"{"anomalies_found":0}"#.to_string()),
            ..Default::default()
        };
        td.normalize_legacy_outcome();
        assert_eq!(td.status, RunOutcome::Normal);

        let mut td = TriggerData {
            module: TriggerDataType::AnomalyDetection,
            status: serde_json::from_str("\"completed\"").unwrap(),
            success_response: Some(r#"{"anomalies_found":7}"#.to_string()),
            ..Default::default()
        };
        td.normalize_legacy_outcome();
        assert_eq!(td.status, RunOutcome::Firing);

        // Non-condition module: `succeeded` is correct and must be left alone.
        let mut td = TriggerData {
            module: TriggerDataType::Report,
            status: serde_json::from_str("\"completed\"").unwrap(),
            ..Default::default()
        };
        td.normalize_legacy_outcome();
        assert_eq!(td.status, RunOutcome::Succeeded);
    }

    /// The fixup must be idempotent and must not corrupt new-vocabulary records.
    #[test]
    fn test_normalize_legacy_outcome_is_idempotent_and_safe() {
        for outcome in [
            RunOutcome::Firing,
            RunOutcome::Normal,
            RunOutcome::Error,
            RunOutcome::Skipped,
            RunOutcome::NotifyFailed,
        ] {
            let mut td = TriggerData {
                module: TriggerDataType::Alert,
                status: outcome.clone(),
                ..Default::default()
            };
            td.normalize_legacy_outcome();
            assert_eq!(td.status, outcome, "fixup must not alter {outcome:?}");
            td.normalize_legacy_outcome();
            assert_eq!(td.status, outcome, "fixup must be idempotent");
        }
    }

    // ── is_firing: the defect fix from Part III ─────────────────────────────

    #[test]
    fn test_is_firing() {
        assert!(RunOutcome::Firing.is_firing());
        // The whole point of `notify_failed`: the alert DID fire, delivery did
        // not. It must still count toward firing totals.
        assert!(RunOutcome::NotifyFailed.is_firing());

        assert!(!RunOutcome::Normal.is_firing());
        assert!(!RunOutcome::Succeeded.is_firing());
        assert!(!RunOutcome::Error.is_firing());
        assert!(!RunOutcome::Skipped.is_firing());
    }

    // ── Integer mapping: needed for the Part IV `last_outcome INT` column ────

    /// These integers are DURABLE — they are what lands in the Part IV
    /// `last_outcome INT` column. Pin the literal values: a roundtrip-only test
    /// still passes if the variants are reordered, at which point every stored
    /// row silently changes meaning.
    #[test]
    fn test_run_outcome_i32_values_are_pinned() {
        assert_eq!(RunOutcome::Firing.to_i32(), 0);
        assert_eq!(RunOutcome::Normal.to_i32(), 1);
        assert_eq!(RunOutcome::Succeeded.to_i32(), 2);
        assert_eq!(RunOutcome::Error.to_i32(), 3);
        assert_eq!(RunOutcome::Skipped.to_i32(), 4);
        assert_eq!(RunOutcome::NotifyFailed.to_i32(), 5);

        assert_eq!(RunOutcome::from_i32(0), Some(RunOutcome::Firing));
        assert_eq!(RunOutcome::from_i32(1), Some(RunOutcome::Normal));
        assert_eq!(RunOutcome::from_i32(2), Some(RunOutcome::Succeeded));
        assert_eq!(RunOutcome::from_i32(3), Some(RunOutcome::Error));
        assert_eq!(RunOutcome::from_i32(4), Some(RunOutcome::Skipped));
        assert_eq!(RunOutcome::from_i32(5), Some(RunOutcome::NotifyFailed));
        assert_eq!(RunOutcome::Suppressed.to_i32(), 7);
        assert_eq!(RunOutcome::from_i32(7), Some(RunOutcome::Suppressed));
    }

    #[test]
    fn test_run_outcome_i32_roundtrip() {
        for outcome in [
            RunOutcome::Firing,
            RunOutcome::Normal,
            RunOutcome::Succeeded,
            RunOutcome::Error,
            RunOutcome::Skipped,
            RunOutcome::NotifyFailed,
            RunOutcome::Pending,
            RunOutcome::Suppressed,
        ] {
            let n = outcome.to_i32();
            assert_eq!(
                RunOutcome::from_i32(n),
                Some(outcome.clone()),
                "i32 roundtrip failed for {outcome:?} (got {n})"
            );
        }
    }

    #[test]
    fn a_suppressed_run_carries_its_downtime_id_through_serde() {
        assert_eq!(
            serde_json::to_string(&RunOutcome::Suppressed).unwrap(),
            "\"suppressed\""
        );
        assert_eq!(
            normalize_outcome("suppressed", &TriggerDataType::Alert, None),
            Some(RunOutcome::Suppressed)
        );
        let td = TriggerData {
            status: RunOutcome::Suppressed,
            downtime_id: Some("2f9K".to_string()),
            ..TriggerData::default()
        };
        let json = serde_json::to_value(&td).unwrap();
        assert_eq!(json["status"], "suppressed");
        assert_eq!(json["downtime_id"], "2f9K");
        assert_eq!(serde_json::from_value::<TriggerData>(json).unwrap(), td);
        let bare = serde_json::to_value(TriggerData::default()).unwrap();
        assert!(bare.get("downtime_id").is_none());
        assert!(
            TriggerData::get_field_names()
                .iter()
                .any(|i| i == "downtime_id")
        );
    }

    #[test]
    fn ack_rows_use_the_history_contract_strings_and_older_rows_decode() {
        assert_eq!(RunOutcome::AckEvent.as_str(), "ack_event");
        assert_eq!(RunOutcome::from_i32(8), Some(RunOutcome::AckEvent));
        assert!(!RunOutcome::AckEvent.is_firing());
        assert_eq!(
            normalize_outcome("ack_event", &TriggerDataType::Alert, None),
            Some(RunOutcome::AckEvent)
        );
        let event = TriggerData {
            status: RunOutcome::AckEvent,
            acked_by: Some("bob@acme.com".to_string()),
            ack_action: Some(AckAction::TakeOver),
            ack_source: Some(AckSource::Slack),
            taken_over_from: Some("dana@acme.com".to_string()),
            ..TriggerData::default()
        };
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(json["status"], "ack_event");
        assert_eq!(json["ack_action"], "take_over");
        assert_eq!(json["ack_source"], "slack");
        assert_eq!(json["taken_over_from"], "dana@acme.com");
        assert_eq!(serde_json::from_value::<TriggerData>(json).unwrap(), event);
        let suppressed = TriggerData {
            status: RunOutcome::Suppressed,
            acked_by: Some("bob@acme.com".to_string()),
            ..TriggerData::default()
        };
        let json = serde_json::to_value(&suppressed).unwrap();
        assert_eq!(json["status"], "suppressed");
        assert!(json.get("ack_action").is_none());
        let bare = serde_json::to_value(TriggerData::default()).unwrap();
        assert!(bare.get("acked_by").is_none());
        for field in ["acked_by", "ack_action", "ack_source", "taken_over_from"] {
            assert!(TriggerData::get_field_names().iter().any(|i| i == field));
        }
    }

    #[test]
    fn test_run_outcome_from_i32_rejects_unknown() {
        assert_eq!(RunOutcome::from_i32(-1), None);
        assert_eq!(RunOutcome::from_i32(99), None);
    }

    // ── Condition-bearing modules ───────────────────────────────────────────

    #[test]
    fn test_is_condition_bearing() {
        assert!(TriggerDataType::Alert.is_condition_bearing());
        assert!(TriggerDataType::DerivedStream.is_condition_bearing());
        assert!(TriggerDataType::AnomalyDetection.is_condition_bearing());

        assert!(!TriggerDataType::Report.is_condition_bearing());
        assert!(!TriggerDataType::CachedReport.is_condition_bearing());
        assert!(!TriggerDataType::Synthetics.is_condition_bearing());
        assert!(!TriggerDataType::Backfill.is_condition_bearing());
        assert!(!TriggerDataType::AnomalyDetectionTraining.is_condition_bearing());
        assert!(!TriggerDataType::AlertCalibration.is_condition_bearing());
    }

    // ── normalize_outcome: the read-side migration (Part III) ───────────────

    #[test]
    fn test_normalize_legacy_completed_alert_is_firing() {
        assert_eq!(
            normalize_outcome("completed", &TriggerDataType::Alert, None),
            Some(RunOutcome::Firing)
        );
    }

    #[test]
    fn test_normalize_legacy_completed_derived_stream_is_firing() {
        assert_eq!(
            normalize_outcome("completed", &TriggerDataType::DerivedStream, None),
            Some(RunOutcome::Firing)
        );
    }

    /// Anomaly rows store `completed` whenever detection RAN, even with zero
    /// anomalies (`handlers.rs:198`). The count lives in `success_response`, so
    /// the normalizer must parse it — mirroring `history.rs:362`.
    #[test]
    fn test_normalize_legacy_completed_anomaly_with_anomalies_is_firing() {
        assert_eq!(
            normalize_outcome(
                "completed",
                &TriggerDataType::AnomalyDetection,
                Some(r#"{"anomalies_found":3}"#),
            ),
            Some(RunOutcome::Firing)
        );
    }

    #[test]
    fn test_normalize_legacy_completed_anomaly_without_anomalies_is_normal() {
        assert_eq!(
            normalize_outcome(
                "completed",
                &TriggerDataType::AnomalyDetection,
                Some(r#"{"anomalies_found":0}"#),
            ),
            Some(RunOutcome::Normal)
        );
    }

    /// A missing or unparseable `success_response` must not be read as firing.
    #[test]
    fn test_normalize_legacy_completed_anomaly_missing_response_is_normal() {
        assert_eq!(
            normalize_outcome("completed", &TriggerDataType::AnomalyDetection, None),
            Some(RunOutcome::Normal)
        );
        assert_eq!(
            normalize_outcome(
                "completed",
                &TriggerDataType::AnomalyDetection,
                Some("not json"),
            ),
            Some(RunOutcome::Normal)
        );
    }

    #[test]
    fn test_normalize_legacy_completed_non_condition_module_is_succeeded() {
        assert_eq!(
            normalize_outcome("completed", &TriggerDataType::Report, None),
            Some(RunOutcome::Succeeded)
        );
    }

    #[test]
    fn test_normalize_legacy_condition_not_satisfied_is_normal() {
        assert_eq!(
            normalize_outcome("condition_not_satisfied", &TriggerDataType::Alert, None),
            Some(RunOutcome::Normal)
        );
    }

    #[test]
    fn test_normalize_legacy_failed_is_error() {
        assert_eq!(
            normalize_outcome("failed", &TriggerDataType::Alert, None),
            Some(RunOutcome::Error)
        );
    }

    #[test]
    fn test_normalize_legacy_skipped_unchanged() {
        assert_eq!(
            normalize_outcome("skipped", &TriggerDataType::Alert, None),
            Some(RunOutcome::Skipped)
        );
    }

    /// Post-cutover rows already carry the new vocabulary and must pass through.
    #[test]
    fn test_normalize_new_vocabulary_passthrough() {
        for (raw, expected) in [
            ("firing", RunOutcome::Firing),
            ("normal", RunOutcome::Normal),
            ("succeeded", RunOutcome::Succeeded),
            ("error", RunOutcome::Error),
            ("skipped", RunOutcome::Skipped),
            ("notify_failed", RunOutcome::NotifyFailed),
        ] {
            assert_eq!(
                normalize_outcome(raw, &TriggerDataType::Alert, None),
                Some(expected),
                "passthrough failed for {raw}"
            );
        }
    }

    #[test]
    fn test_normalize_is_case_insensitive() {
        assert_eq!(
            normalize_outcome("COMPLETED", &TriggerDataType::Alert, None),
            Some(RunOutcome::Firing)
        );
        assert_eq!(
            normalize_outcome("Firing", &TriggerDataType::Alert, None),
            Some(RunOutcome::Firing)
        );
    }

    #[test]
    fn test_normalize_unknown_returns_none() {
        assert_eq!(normalize_outcome("", &TriggerDataType::Alert, None), None);
        assert_eq!(
            normalize_outcome("banana", &TriggerDataType::Alert, None),
            None
        );
    }

    // ── TriggerData still serializes its outcome under `status` ─────────────

    /// Part III deliberately keeps the stream FIELD name `status` and changes
    /// only the values — no schema change. Guard that.
    #[test]
    fn test_trigger_data_field_is_still_named_status() {
        let td = TriggerData {
            status: RunOutcome::Firing,
            ..Default::default()
        };
        let v = serde_json::to_value(&td).unwrap();
        assert_eq!(v.get("status").and_then(|s| s.as_str()), Some("firing"));
        assert!(
            v.get("outcome").is_none(),
            "must NOT introduce an `outcome` field on the triggers stream"
        );
    }

    #[test]
    fn test_reflection_sample_still_exposes_status_field() {
        let names = TriggerData::get_field_names();
        assert!(names.iter().any(|i| i == "status"));
        assert!(!names.iter().any(|i| i == "outcome"));
    }

    // ── T-9: value context on the trigger record (alerts_2.md §7.5) ─────────
    // "Fired at 112 against threshold 100" must be reconstructable from the
    // triggers stream alone. Today both values exist only as notification
    // template variables and never reach the stream.

    #[test]
    fn test_trigger_data_records_actual_and_threshold() {
        let td = TriggerData {
            module: TriggerDataType::Alert,
            status: RunOutcome::Firing,
            actual_value: Some(112.0),
            threshold_value: Some(100.0),
            threshold_operator: Some(">=".to_string()),
            level: Some(2), // AlertLevel::Critical
            ..Default::default()
        };
        let v = serde_json::to_value(&td).unwrap();

        assert_eq!(v.get("actual_value").and_then(|x| x.as_f64()), Some(112.0));
        assert_eq!(
            v.get("threshold_value").and_then(|x| x.as_f64()),
            Some(100.0)
        );
        assert_eq!(
            v.get("threshold_operator").and_then(|x| x.as_str()),
            Some(">=")
        );
        assert_eq!(v.get("level").and_then(|x| x.as_i64()), Some(2));
    }

    /// A healthy run must still record what it observed — that is what makes
    /// "how close did we get?" answerable from history. Per T-10 (as revised):
    /// normal rows display actual value + Ok; only firing/warning rows display
    /// a threshold.
    #[test]
    fn test_normal_runs_record_actual_value_and_level_ok() {
        let td = TriggerData {
            module: TriggerDataType::Alert,
            status: RunOutcome::Normal,
            actual_value: Some(12.0),
            threshold_value: None,
            // Level is the COMPUTED level: Ok (0) for a level-bearing normal
            // run — never absent. `None` is reserved for non-condition modules
            // and error/skipped runs (alerts_2.md §7.5).
            level: Some(0),
            ..Default::default()
        };
        assert_eq!(td.actual_value, Some(12.0));
        assert_eq!(
            td.threshold_value, None,
            "no threshold matched, so none is recorded (T-10: rendered without one)"
        );
        assert_eq!(td.level, Some(0), "normal rows carry level = Ok, not None");
    }

    #[test]
    fn test_value_fields_are_optional_and_omitted_when_unset() {
        // Non-condition modules (reports) have no values to record;
        // the fields must not bloat every record.
        let td = TriggerData {
            module: TriggerDataType::Report,
            status: RunOutcome::Succeeded,
            ..Default::default()
        };
        let v = serde_json::to_value(&td).unwrap();
        assert!(v.get("actual_value").is_none());
        assert!(v.get("threshold_value").is_none());
        assert!(v.get("level").is_none());
    }

    /// The stream schema is generated by reflection, so new fields must appear
    /// in the reflection sample or fresh orgs get a schema without them.
    #[test]
    fn test_reflection_sample_includes_the_value_context_fields() {
        let names = TriggerData::get_field_names();
        for f in [
            "actual_value",
            "threshold_value",
            "threshold_operator",
            "level",
            "group_label",
        ] {
            assert!(
                names.iter().any(|i| i == f),
                "reflection sample must include `{f}` or new orgs get a schema without it"
            );
        }
    }

    /// D8: one record per evaluation, carrying the worst group's context.
    #[test]
    fn test_group_label_identifies_which_group_produced_the_value() {
        let td = TriggerData {
            module: TriggerDataType::Alert,
            status: RunOutcome::Firing,
            actual_value: Some(500.0),
            threshold_value: Some(100.0),
            group_label: Some("host=b".to_string()),
            ..Default::default()
        };
        assert_eq!(td.group_label.as_deref(), Some("host=b"));
    }

    #[test]
    fn test_legacy_records_without_value_context_still_deserialize() {
        // Rows written before T-9 have none of these fields.
        let legacy = r#"{
            "_timestamp": 0, "org": "o", "module": "alert", "key": "k",
            "next_run_at": 0, "is_realtime": false, "is_silenced": false,
            "status": "firing", "start_time": 0, "end_time": 0, "retries": 0,
            "error": null, "success_response": null, "is_partial": null,
            "delay_in_secs": null, "evaluation_took_in_secs": null,
            "source_node": null, "query_took": null, "scheduler_trace_id": null,
            "time_in_queue_ms": null
        }"#;
        let td: TriggerData = serde_json::from_str(legacy).unwrap();
        assert_eq!(td.actual_value, None);
        assert_eq!(td.level, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::meta::{
        dashboards::usage_report::DashboardInfo,
        search::{SearchEventContext, SearchEventType},
        stream::{FileMeta, StreamType},
    };

    #[test]
    fn test_usage_event_display() {
        assert_eq!(format!("{}", UsageEvent::Ingestion), "Ingestion");
        assert_eq!(format!("{}", UsageEvent::Search), "Search");
        assert_eq!(format!("{}", UsageEvent::Functions), "Functions");
        assert_eq!(format!("{}", UsageEvent::Other), "Other");
    }

    /// Quoted names inside the `const_name` array literal of a TypeScript source.
    fn ts_stream_names(source: &str, const_name: &str) -> Vec<String> {
        let start = source
            .find(&format!("const {const_name}"))
            .unwrap_or_else(|| panic!("{const_name} missing from internalStreams.ts"));
        let rest = &source[start..];
        let assign = rest
            .find('=')
            .unwrap_or_else(|| panic!("{const_name} is not assigned"));
        let open = rest[assign..]
            .find('[')
            .unwrap_or_else(|| panic!("{const_name} has no array literal"))
            + assign;
        let close = rest[open..].find(']').expect("unterminated array literal") + open;
        rest[open + 1..close]
            .lines()
            .map(|line| line.split("//").next().unwrap_or(""))
            .flat_map(|line| line.split(','))
            .map(|item| {
                item.trim()
                    .trim_matches(|c| c == '"' || c == '\'' || c == '`')
            })
            .filter(|item| !item.is_empty())
            .map(str::to_string)
            .collect()
    }

    fn web_internal_streams_source() -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../web/src/utils/internalStreams.ts");
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
    }

    #[test]
    fn test_user_sourced_stream_names_match_web_list() {
        let mut web = ts_stream_names(&web_internal_streams_source(), "USER_SOURCED_STREAM_NAMES");
        web.sort();
        let mut rust = USER_SOURCED_STREAM_NAMES.map(str::to_string).to_vec();
        rust.sort();
        assert_eq!(web, rust);
    }

    #[test]
    fn test_ts_internal_stream_names_parses_quotes_and_comments() {
        let source = "export const INTERNAL_STREAM_NAMES: readonly string[] = [\n  \"usage\", // billing\n  'audit',\n] as const;\nconst OTHER = [\"x\"];";
        assert_eq!(
            ts_stream_names(source, "INTERNAL_STREAM_NAMES"),
            vec!["usage", "audit"]
        );
    }

    #[test]
    fn test_is_user_data_stream_ignores_streams_o2_writes_itself() {
        for name in [
            "_o2_alert_calibration_digests",
            "_o2_ai_chat_events",
            SLO_SLICES_STREAM,
            TRIGGERS_STREAM,
            USAGE_STREAM,
            "_anomalies",
        ] {
            assert!(
                !is_user_data_stream("acme", name, StreamType::Logs),
                "{name}"
            );
        }
        for name in INTERNAL_STREAM_NAMES {
            assert!(
                !is_user_data_stream(META_ORG_ID, name, StreamType::Logs),
                "{name}"
            );
        }
    }

    #[test]
    fn test_is_user_data_stream_counts_meta_only_names_in_customer_orgs() {
        for name in [
            ERROR_STREAM,
            AUDIT_STREAM,
            STATS_STREAM,
            DATA_RETENTION_USAGE_STREAM,
            "cloud_events",
            "self_profiles",
        ] {
            assert!(
                is_user_data_stream("acme", name, StreamType::Logs),
                "{name} in acme"
            );
            assert!(
                !is_user_data_stream(META_ORG_ID, name, StreamType::Logs),
                "{name} in _meta"
            );
        }
    }

    #[test]
    fn test_is_user_data_stream_counts_streams_users_send() {
        for (name, stream_type) in [
            ("default", StreamType::Logs),
            ("cpu_usage", StreamType::Metrics),
            ("default", StreamType::Traces),
            ("default", StreamType::Profiles),
            ("_rumdata", StreamType::Logs),
            ("_rumlog", StreamType::Logs),
            ("_sessionreplay", StreamType::Logs),
            ("synthetics_results", StreamType::Logs),
            (DBM_SERVER_STREAM, StreamType::Logs),
        ] {
            assert!(is_user_data_stream("acme", name, stream_type), "{name}");
            assert!(
                is_user_data_stream(META_ORG_ID, name, stream_type),
                "{name}"
            );
        }
    }

    #[test]
    fn test_is_user_data_stream_ignores_non_ingest_stream_types() {
        for stream_type in [
            StreamType::EnrichmentTables,
            StreamType::Metadata,
            StreamType::Index,
            StreamType::Filelist,
            StreamType::ServiceGraph,
        ] {
            assert!(
                !is_user_data_stream("acme", "default", stream_type),
                "{stream_type:?}"
            );
        }
    }

    #[test]
    fn test_internal_stream_names_leave_is_internal_stream_unchanged() {
        assert_eq!(INTERNAL_STREAM_NAMES.len(), 15);
        for name in [
            ERROR_STREAM,
            STATS_STREAM,
            TRIGGERS_STREAM,
            USAGE_STREAM,
            "cloud_events",
        ] {
            assert!(INTERNAL_STREAM_NAMES.contains(&name));
            assert!(!is_internal_stream(name), "{name} must stay discoverable");
        }
    }

    #[test]
    fn test_is_internal_stream() {
        for name in [
            "_o2_db_stats",
            "_o2_dbm_server",
            "_agent_signals",
            "_redaction_evidence",
            "_evaluator",
            "_llm_scores",
            "_llm_experiment",
            "_anomalies",
        ] {
            assert!(is_internal_stream(name), "{name}");
        }
        // User streams, including `_`-prefixed ones, are kept.
        for name in [
            "default",
            "_orders",
            "_orders_logs",
            "_anomalies_v2",
            "_rumlog",
        ] {
            assert!(!is_internal_stream(name), "{name}");
        }
    }

    #[test]
    fn test_is_internal_rollup_stream() {
        // The whole _o2_ prefix family — existing rollup streams and any
        // future sibling — plus the pre-prefix-era _agent_signals.
        assert!(is_internal_rollup_stream("_o2_service_graph"));
        assert!(is_internal_rollup_stream("_o2_db_stats"));
        assert!(is_internal_rollup_stream("_o2_dep_stats"));
        assert!(is_internal_rollup_stream("_agent_signals"));

        // Ordinary user streams are not — including underscore-prefixed names
        // that don't use the internal prefix, and near-misses.
        assert!(!is_internal_rollup_stream("default"));
        assert!(!is_internal_rollup_stream("o2_stuff"));
        assert!(!is_internal_rollup_stream("_other"));
        assert!(!is_internal_rollup_stream("_o2"));
        assert!(!is_internal_rollup_stream("_agent_signals_backup"));
        assert!(!is_internal_rollup_stream(""));
    }

    #[test]
    fn test_is_system_stream_matches_every_internal_name_in_meta() {
        for name in INTERNAL_STREAM_NAMES {
            assert!(is_system_stream(META_ORG_ID, name), "{name}");
        }
    }

    #[test]
    fn test_is_system_stream_scopes_meta_only_names_to_meta() {
        for name in [
            AUDIT_STREAM,
            STATS_STREAM,
            ERROR_STREAM,
            DATA_RETENTION_USAGE_STREAM,
            "cloud_events",
            "self_profiles",
            AUTO_INVESTIGATE_DECISIONS_STREAM,
        ] {
            assert!(is_system_stream(META_ORG_ID, name), "{name} in _meta");
            assert!(!is_system_stream("acme", name), "{name} in acme");
        }
    }

    #[test]
    fn test_is_system_stream_matches_in_any_org() {
        for name in [
            "_o2_dbm_server",
            "_o2_service_graph",
            "_agent_signals",
            "_redaction_evidence",
            "_evaluator",
            "_llm_scores",
            "_llm_experiment",
            "_anomalies",
            TRIGGERS_STREAM,
            USAGE_STREAM,
            "_rumdata",
            "_rumlog",
            "_sessionreplay",
            "synthetics_results",
            "synthetics_step_results",
            SLO_SLICES_STREAM,
        ] {
            assert!(is_system_stream("acme", name), "{name} in acme");
            assert!(is_system_stream(META_ORG_ID, name), "{name} in _meta");
        }
    }

    #[test]
    fn test_is_system_stream_rejects_user_streams() {
        for name in [
            "default",
            "usage_report",
            "_foo",
            "_o2",
            "o2_stuff",
            "_rumdata_v2",
            "traces_service_graph_request_total",
            "traces_service_graph_request_failed_total",
            "",
        ] {
            assert!(!is_system_stream("acme", name), "{name} in acme");
            assert!(!is_system_stream(META_ORG_ID, name), "{name} in _meta");
        }
    }

    #[test]
    fn test_is_system_stream_covers_is_internal_stream() {
        for name in ["_o2_db_stats", "_agent_signals", "_anomalies", "_evaluator"] {
            assert!(is_internal_stream(name));
            assert!(is_system_stream("acme", name), "{name}");
        }
    }

    #[test]
    fn test_usage_event_from_usage_type() {
        assert_eq!(UsageEvent::from(UsageType::Bulk), UsageEvent::Ingestion);
        assert_eq!(UsageEvent::from(UsageType::Json), UsageEvent::Ingestion);
        assert_eq!(UsageEvent::from(UsageType::Logs), UsageEvent::Ingestion);
        assert_eq!(UsageEvent::from(UsageType::Traces), UsageEvent::Ingestion);
        assert_eq!(UsageEvent::from(UsageType::Metrics), UsageEvent::Ingestion);
        assert_eq!(UsageEvent::from(UsageType::Profiles), UsageEvent::Ingestion);
        assert_eq!(UsageEvent::from(UsageType::Search), UsageEvent::Search);
        assert_eq!(
            UsageEvent::from(UsageType::MetricSearch),
            UsageEvent::Search
        );
        assert_eq!(
            UsageEvent::from(UsageType::SearchAround),
            UsageEvent::Search
        );
        assert_eq!(
            UsageEvent::from(UsageType::Functions),
            UsageEvent::Functions
        );
        assert_eq!(UsageEvent::from(UsageType::Retention), UsageEvent::Other);
    }

    #[test]
    fn test_usage_type_display() {
        assert_eq!(format!("{}", UsageType::Bulk), "/logs/_bulk");
        assert_eq!(format!("{}", UsageType::Json), "/logs/_json");
        assert_eq!(format!("{}", UsageType::Multi), "/logs/_multi");
        assert_eq!(format!("{}", UsageType::Hec), "/logs/_hec");
        assert_eq!(format!("{}", UsageType::Loki), "/logs/_loki");
        assert_eq!(
            format!("{}", UsageType::KinesisFirehose),
            "/_kinesis_firehose"
        );
        assert_eq!(format!("{}", UsageType::GCPSubscription), "/gcp/_sub");
        assert_eq!(format!("{}", UsageType::Logs), "/otlp/v1/logs");
        assert_eq!(format!("{}", UsageType::Traces), "/otlp/v1/traces");
        assert_eq!(format!("{}", UsageType::Metrics), "/otlp/v1/metrics");
        assert_eq!(format!("{}", UsageType::Profiles), "/otlp/v1/profiles");
        assert_eq!(
            format!("{}", UsageType::PrometheusRemoteWrite),
            "/prometheus/v1/write"
        );
        assert_eq!(format!("{}", UsageType::JsonMetrics), "/metrics/_json");
        assert_eq!(format!("{}", UsageType::RUM), "/v1/rum");
        assert_eq!(format!("{}", UsageType::Search), "/_search");
        assert_eq!(format!("{}", UsageType::MetricSearch), "/metrics/_search");
        assert_eq!(format!("{}", UsageType::SearchAround), "/_around");
        assert_eq!(format!("{}", UsageType::SearchTopNValues), "/_values");
        assert_eq!(format!("{}", UsageType::SearchHistory), "/_search_history");
        assert_eq!(format!("{}", UsageType::Functions), "functions");
        assert_eq!(format!("{}", UsageType::Retention), "data_retention");
        assert_eq!(format!("{}", UsageType::Syslog), "syslog");
        assert_eq!(
            format!("{}", UsageType::EnrichmentTable),
            "enrichment_table"
        );
    }

    #[test]
    fn test_usage_type_is_search() {
        assert!(UsageType::Search.is_search());
        assert!(UsageType::MetricSearch.is_search());
        assert!(UsageType::SearchAround.is_search());
        assert!(UsageType::SearchTopNValues.is_search());
        assert!(UsageType::SearchHistory.is_search());

        assert!(!UsageType::Bulk.is_search());
        assert!(!UsageType::Json.is_search());
        assert!(!UsageType::Functions.is_search());
        assert!(!UsageType::Retention.is_search());
    }

    #[test]
    fn test_usage_type_is_ingestion() {
        assert!(UsageType::Bulk.is_ingestion());
        assert!(UsageType::Json.is_ingestion());
        assert!(UsageType::Multi.is_ingestion());
        assert!(UsageType::Hec.is_ingestion());
        assert!(UsageType::Loki.is_ingestion());
        assert!(UsageType::KinesisFirehose.is_ingestion());
        assert!(UsageType::GCPSubscription.is_ingestion());
        assert!(UsageType::Logs.is_ingestion());
        assert!(UsageType::Traces.is_ingestion());
        assert!(UsageType::Metrics.is_ingestion());
        assert!(UsageType::Profiles.is_ingestion());
        assert!(UsageType::PrometheusRemoteWrite.is_ingestion());
        assert!(UsageType::JsonMetrics.is_ingestion());
        assert!(UsageType::RUM.is_ingestion());
        assert!(UsageType::EnrichmentTable.is_ingestion());
        assert!(UsageType::Syslog.is_ingestion());

        assert!(!UsageType::Search.is_ingestion());
        assert!(!UsageType::MetricSearch.is_ingestion());
        assert!(!UsageType::Functions.is_ingestion());
        assert!(!UsageType::Retention.is_ingestion());
    }

    #[test]
    fn test_usage_type_is_function() {
        assert!(UsageType::Functions.is_function());

        assert!(!UsageType::Bulk.is_function());
        assert!(!UsageType::Search.is_function());
        assert!(!UsageType::Retention.is_function());
    }

    // NOTE: `TriggerDataStatus` serialization/deserialization tests were replaced
    // by the `run_outcome_tests` module above when the enum became `RunOutcome`
    // (Part III of alerts.md).

    #[test]
    fn test_trigger_data_type_serialization() {
        assert_eq!(
            serde_json::to_string(&TriggerDataType::Report).unwrap(),
            "\"report\""
        );
        assert_eq!(
            serde_json::to_string(&TriggerDataType::AlertCalibration).unwrap(),
            "\"alert_calibration\""
        );
        assert_eq!(
            serde_json::to_string(&TriggerDataType::TelemetryAdvisor).unwrap(),
            "\"telemetry_advisor\""
        );
        assert_eq!(
            serde_json::to_string(&TriggerDataType::EvalJob).unwrap(),
            "\"eval_job\""
        );
        assert_eq!(
            serde_json::to_string(&TriggerDataType::SecurityHunt).unwrap(),
            "\"security_hunt\""
        );
        assert_eq!(
            serde_json::to_string(&TriggerDataType::CachedReport).unwrap(),
            "\"cached_report\""
        );
        assert_eq!(
            serde_json::to_string(&TriggerDataType::Alert).unwrap(),
            "\"alert\""
        );
        assert_eq!(
            serde_json::to_string(&TriggerDataType::DerivedStream).unwrap(),
            "\"derived_stream\""
        );
    }

    #[test]
    fn test_trigger_data_type_deserialization() {
        assert_eq!(
            serde_json::from_str::<TriggerDataType>("\"report\"").unwrap(),
            TriggerDataType::Report
        );
        assert_eq!(
            serde_json::from_str::<TriggerDataType>("\"alert_calibration\"").unwrap(),
            TriggerDataType::AlertCalibration
        );
        assert_eq!(
            serde_json::from_str::<TriggerDataType>("\"cached_report\"").unwrap(),
            TriggerDataType::CachedReport
        );
        assert_eq!(
            serde_json::from_str::<TriggerDataType>("\"alert\"").unwrap(),
            TriggerDataType::Alert
        );
        assert_eq!(
            serde_json::from_str::<TriggerDataType>("\"derived_stream\"").unwrap(),
            TriggerDataType::DerivedStream
        );
    }

    #[test]
    fn test_trigger_data_serialization() {
        let trigger_data = TriggerData {
            _timestamp: 1234567890,
            org: "test_org".to_string(),
            module: TriggerDataType::Alert,
            key: "test_key".to_string(),
            next_run_at: 1234567890,
            is_realtime: true,
            is_silenced: false,
            status: RunOutcome::Succeeded,
            start_time: 1234567890,
            end_time: 1234567890,
            retries: 0,
            skipped_alerts_count: Some(5),
            error: Some("test error".to_string()),
            success_response: Some("success".to_string()),
            is_partial: Some(true),
            delay_in_secs: Some(10),
            evaluation_took_in_secs: Some(1.5),
            source_node: Some("node1".to_string()),
            query_took: Some(500),
            scheduler_trace_id: Some("trace123".to_string()),
            time_in_queue_ms: Some(100),
            grouped: None,
            group_size: None,
            actual_value: None,
            rule_value: None,
            threshold_value: None,
            threshold_operator: None,
            level: None,
            #[cfg(feature = "enterprise")]
            severity: None,
            #[cfg(feature = "enterprise")]
            siem: None,
            #[cfg(feature = "enterprise")]
            historical: None,
            #[cfg(feature = "enterprise")]
            siem_groups: None,
            group_label: None,
            value_is_lower_bound: None,
            synthetics_error_source: None,
            synthetics_location: None,
            downtime_id: None,
            acked_by: None,
            ack_action: None,
            ack_source: None,
            taken_over_from: None,
            delivery_attempted: None,
            repeat_suppressed: None,
            trigger_source: None,
            triggered_by: None,
            recipient_count: None,
            attachment_type: None,
            dashboard_count: None,
            scheduled_for: None,
            cleared_firing_started_at: None,
        };

        let json = serde_json::to_string(&trigger_data).unwrap();
        let deserialized: TriggerData = serde_json::from_str(&json).unwrap();

        assert_eq!(trigger_data, deserialized);
    }

    #[test]
    fn test_usage_data_serialization() {
        let usage_data = UsageData {
            _timestamp: 1234567890,
            event: UsageEvent::Search,
            year: 2024,
            month: 1,
            day: 1,
            hour: 12,
            event_time_hour: "2024-01-01T12:00:00Z".to_string(),
            org_id: "test_org".to_string(),
            org_name: None,
            request_body: "test_request".to_string(),
            size: 1.5,
            unit: "MB".to_string(),
            user_email: "test@example.com".to_string(),
            response_time: 0.5,
            stream_type: StreamType::Logs,
            num_records: 100,
            dropped_records: 5,
            stream_name: "test_stream".to_string(),
            trace_id: Some("trace123".to_string()),
            cached_ratio: Some(80),
            scan_files: Some(10),
            compressed_size: Some(0.5),
            min_ts: Some(1234567000),
            max_ts: Some(1234567999),
            search_type: Some(SearchEventType::UI),
            search_event_context: Some(SearchEventContext::default()),
            took_wait_in_queue: Some(50),
            result_cache_ratio: Some(75),
            function: Some("test_function".to_string()),
            is_partial: true,
            work_group: Some("test_group".to_string()),
            node_name: Some("node1".to_string()),
            dashboard_info: Some(DashboardInfo {
                run_id: "test_run_id".to_string(),
                panel_id: "test_panel_id".to_string(),
                panel_name: "test_panel_name".to_string(),
                tab_id: "test_tab_id".to_string(),
                tab_name: "test_tab_name".to_string(),
            }),
            peak_memory_usage: Some(1024000.0),
            region: None,
        };

        let json = serde_json::to_string(&usage_data).unwrap();
        let deserialized: UsageData = serde_json::from_str(&json).unwrap();

        assert_eq!(usage_data, deserialized);
    }

    #[test]
    fn test_usage_data_optional_fields_none() {
        let usage_data = UsageData {
            _timestamp: 1234567890,
            event: UsageEvent::Ingestion,
            year: 2024,
            month: 1,
            day: 1,
            hour: 12,
            event_time_hour: "2024-01-01T12:00:00Z".to_string(),
            org_id: "test_org".to_string(),
            org_name: None,
            request_body: "test_request".to_string(),
            size: 1.5,
            unit: "MB".to_string(),
            user_email: "test@example.com".to_string(),
            response_time: 0.5,
            stream_type: StreamType::Logs,
            num_records: 100,
            dropped_records: 0,
            stream_name: "test_stream".to_string(),
            trace_id: None,
            cached_ratio: None,
            scan_files: None,
            compressed_size: None,
            min_ts: None,
            max_ts: None,
            search_type: None,
            search_event_context: None,
            took_wait_in_queue: None,
            result_cache_ratio: None,
            function: None,
            is_partial: false,
            work_group: None,
            node_name: None,
            dashboard_info: None,
            peak_memory_usage: None,
            region: None,
        };

        let json = serde_json::to_string(&usage_data).unwrap();

        // Verify optional fields are not included when None
        assert!(!json.contains("trace_id"));
        assert!(!json.contains("cached_ratio"));
        assert!(!json.contains("scan_files"));
        assert!(!json.contains("compressed_size"));
        assert!(!json.contains("function"));
        assert!(!json.contains("work_group"));
        assert!(!json.contains("node_name"));
        assert!(!json.contains("dashboard_info"));
        assert!(!json.contains("peak_memory_usage"));
    }

    #[test]
    fn test_request_stats_default() {
        let stats = RequestStats::default();

        assert_eq!(stats.size, 0.0);
        assert_eq!(stats.records, 0);
        assert_eq!(stats.dropped_records, 0);
        assert_eq!(stats.response_time, 0.0);
        assert!(stats.request_body.is_none());
        assert!(stats.function.is_none());
        assert!(stats.cached_ratio.is_none());
        assert!(stats.scan_files.is_none());
        assert!(stats.compressed_size.is_none());
        assert!(stats.min_ts.is_none());
        assert!(stats.max_ts.is_none());
        assert!(stats.user_email.is_none());
        assert!(stats.search_type.is_none());
        assert!(stats.search_event_context.is_none());
        assert!(stats.trace_id.is_none());
        assert!(stats.took_wait_in_queue.is_none());
        assert!(stats.result_cache_ratio.is_none());
        assert!(!stats.is_partial);
        assert!(stats.work_group.is_none());
        assert!(stats.node_name.is_some());
        assert!(stats.dashboard_info.is_none());
    }

    #[test]
    fn test_request_stats_from_file_meta() {
        let file_meta = FileMeta {
            min_ts: 1234567000,
            max_ts: 1234567999,
            records: 500,
            original_size: 1024 * 1024 * 2, // 2MB
            compressed_size: 1024 * 1024,   // 1MB
            flattened: false,
            index_size: 0,
            mindex_size: 0,
            bloom_ver: 0,
        };

        let stats = RequestStats::from(file_meta);

        assert_eq!(stats.size, 2.0); // 2MB / SIZE_IN_MB
        assert_eq!(stats.records, 500);
        assert_eq!(stats.dropped_records, 0);
        assert_eq!(stats.response_time, 0.0);
        assert!(stats.request_body.is_none());
        assert!(stats.function.is_none());
        assert!(stats.cached_ratio.is_none());
        assert!(stats.scan_files.is_none());
        assert_eq!(stats.compressed_size, Some(1.0)); // 1MB / SIZE_IN_MB
        assert_eq!(stats.min_ts, Some(1234567000));
        assert_eq!(stats.max_ts, Some(1234567999));
        assert!(stats.user_email.is_none());
        assert!(stats.search_type.is_none());
        assert!(stats.search_event_context.is_none());
        assert!(stats.trace_id.is_none());
        assert!(stats.took_wait_in_queue.is_none());
        assert!(stats.result_cache_ratio.is_none());
        assert!(!stats.is_partial);
        assert!(stats.work_group.is_none());
        assert!(stats.node_name.is_none());
        assert!(stats.dashboard_info.is_none());
    }

    #[test]
    fn test_request_stats_serialization() {
        let stats = RequestStats {
            size: 1.5,
            records: 100,
            dropped_records: 5,
            response_time: 0.5,
            request_body: Some("test body".to_string()),
            function: Some("test_func".to_string()),
            cached_ratio: Some(80),
            scan_files: Some(10),
            compressed_size: Some(0.75),
            min_ts: Some(1234567000),
            max_ts: Some(1234567999),
            user_email: Some("test@example.com".to_string()),
            search_type: Some(SearchEventType::UI),
            search_event_context: Some(SearchEventContext::default()),
            trace_id: Some("trace123".to_string()),
            took_wait_in_queue: Some(50),
            result_cache_ratio: Some(75),
            is_partial: true,
            work_group: Some("test_group".to_string()),
            node_name: Some("node1".to_string()),
            dashboard_info: Some(DashboardInfo {
                run_id: "test_run_id".to_string(),
                panel_id: "test_panel_id".to_string(),
                panel_name: "test_panel_name".to_string(),
                tab_id: "test_tab_id".to_string(),
                tab_name: "test_tab_name".to_string(),
            }),
            peak_memory_usage: Some(1024000.0),
        };

        let json = serde_json::to_string(&stats).unwrap();
        let deserialized: RequestStats = serde_json::from_str(&json).unwrap();

        assert_eq!(stats.size, deserialized.size);
        assert_eq!(stats.records, deserialized.records);
        assert_eq!(stats.dropped_records, deserialized.dropped_records);
        assert_eq!(stats.response_time, deserialized.response_time);
        assert_eq!(stats.request_body, deserialized.request_body);
        assert_eq!(stats.function, deserialized.function);
        assert_eq!(stats.is_partial, deserialized.is_partial);
    }

    #[test]
    fn test_stats_default() {
        let stats = Stats::default();

        assert_eq!(stats.records, 0);
        assert_eq!(stats.stream_type, StreamType::Logs);
        assert!(stats.org_id.is_empty());
        assert!(stats.stream_name.is_empty());
        assert_eq!(stats.original_size, 0.0);
        assert_eq!(stats._timestamp, 0);
        assert_eq!(stats.min_ts, 0);
        assert_eq!(stats.max_ts, 0);
        assert!(stats.compressed_size.is_none());
        assert!(stats.index_size.is_none());
        assert!(stats.mindex_size.is_none());
    }

    #[test]
    fn test_stats_serialization() {
        let stats = Stats {
            records: 1000,
            stream_type: StreamType::Metrics,
            org_id: "test_org".to_string(),
            stream_name: "test_stream".to_string(),
            original_size: 2.5,
            _timestamp: 1234567890,
            min_ts: 1234567000,
            max_ts: 1234567999,
            compressed_size: Some(1.25),
            index_size: Some(0.75),
            mindex_size: Some(0.0),
        };

        let json = serde_json::to_string(&stats).unwrap();
        let deserialized: Stats = serde_json::from_str(&json).unwrap();

        assert_eq!(stats, deserialized);
    }

    #[test]
    fn test_group_key_equality() {
        let key1 = GroupKey {
            stream_name: "stream1".to_string(),
            org_id: "org1".to_string(),
            stream_type: StreamType::Logs,
            year: 2024,
            month: 1,
            day: 1,
            hour: 12,
            event: UsageEvent::Search,
            email: "test@example.com".to_string(),
            node: "node1".to_string(),
        };

        let key2 = GroupKey {
            stream_name: "stream1".to_string(),
            org_id: "org1".to_string(),
            stream_type: StreamType::Logs,
            year: 2024,
            month: 1,
            day: 1,
            hour: 12,
            event: UsageEvent::Search,
            email: "test@example.com".to_string(),
            node: "node1".to_string(),
        };

        let key3 = GroupKey {
            stream_name: "stream2".to_string(),
            org_id: "org1".to_string(),
            stream_type: StreamType::Logs,
            year: 2024,
            month: 1,
            day: 1,
            hour: 12,
            event: UsageEvent::Search,
            email: "test@example.com".to_string(),
            node: "node1".to_string(),
        };

        assert!(key1 == key2);
        assert!(key1 != key3);
    }

    #[test]
    fn test_group_key_hash() {
        use std::collections::HashMap;

        let mut map = HashMap::new();

        let key = GroupKey {
            stream_name: "stream1".to_string(),
            org_id: "org1".to_string(),
            stream_type: StreamType::Logs,
            year: 2024,
            month: 1,
            day: 1,
            hour: 12,
            event: UsageEvent::Search,
            email: "test@example.com".to_string(),
            node: "node1".to_string(),
        };

        map.insert(key, "test_value");
        assert_eq!(map.len(), 1);

        let same_key = GroupKey {
            stream_name: "stream1".to_string(),
            org_id: "org1".to_string(),
            stream_type: StreamType::Logs,
            year: 2024,
            month: 1,
            day: 1,
            hour: 12,
            event: UsageEvent::Search,
            email: "test@example.com".to_string(),
            node: "node1".to_string(),
        };

        assert!(map.contains_key(&same_key));
    }

    #[test]
    fn test_aggregated_data() {
        let usage_data = UsageData {
            _timestamp: 1234567890,
            event: UsageEvent::Ingestion,
            year: 2024,
            month: 1,
            day: 1,
            hour: 12,
            event_time_hour: "2024-01-01T12:00:00Z".to_string(),
            org_id: "test_org".to_string(),
            org_name: None,
            request_body: "test_request".to_string(),
            size: 1.5,
            unit: "MB".to_string(),
            user_email: "test@example.com".to_string(),
            response_time: 0.5,
            stream_type: StreamType::Logs,
            num_records: 100,
            dropped_records: 0,
            stream_name: "test_stream".to_string(),
            trace_id: None,
            cached_ratio: None,
            scan_files: None,
            compressed_size: None,
            min_ts: None,
            max_ts: None,
            search_type: None,
            search_event_context: None,
            took_wait_in_queue: None,
            result_cache_ratio: None,
            function: None,
            is_partial: false,
            work_group: None,
            node_name: None,
            dashboard_info: None,
            peak_memory_usage: None,
            region: None,
        };

        let aggregated = AggregatedData {
            usage_data,
            count: 5,
            wait_count: 0,
        };

        assert_eq!(aggregated.count, 5);
        assert_eq!(aggregated.usage_data.event, UsageEvent::Ingestion);
        assert_eq!(aggregated.usage_data.org_id, "test_org");
    }

    #[test]
    fn test_usage_type_serde_all_variants() {
        let variants = vec![
            UsageType::Bulk,
            UsageType::Json,
            UsageType::Multi,
            UsageType::Hec,
            UsageType::Loki,
            UsageType::KinesisFirehose,
            UsageType::GCPSubscription,
            UsageType::Logs,
            UsageType::Traces,
            UsageType::Metrics,
            UsageType::PrometheusRemoteWrite,
            UsageType::JsonMetrics,
            UsageType::RUM,
            UsageType::Search,
            UsageType::MetricSearch,
            UsageType::SearchAround,
            UsageType::SearchTopNValues,
            UsageType::SearchHistory,
            UsageType::Functions,
            UsageType::Retention,
            UsageType::Syslog,
            UsageType::EnrichmentTable,
        ];

        for variant in variants {
            let json = serde_json::to_string(&variant).unwrap();
            let deserialized: UsageType = serde_json::from_str(&json).unwrap();
            assert_eq!(variant, deserialized);
        }
    }

    #[test]
    fn test_usage_event_serde_all_variants() {
        let variants = vec![
            UsageEvent::Ingestion,
            UsageEvent::Search,
            UsageEvent::Functions,
            UsageEvent::Other,
        ];

        for variant in variants {
            let json = serde_json::to_string(&variant).unwrap();
            let deserialized: UsageEvent = serde_json::from_str(&json).unwrap();
            assert_eq!(variant, deserialized);
        }
    }

    #[test]
    fn test_usage_type_is_remote_pipeline() {
        assert!(UsageType::RemotePipeline.is_remote_pipeline());

        assert!(!UsageType::Pipeline.is_remote_pipeline());
        assert!(!UsageType::Bulk.is_remote_pipeline());
        assert!(!UsageType::Search.is_remote_pipeline());
    }

    #[test]
    fn test_usage_type_display_pipeline_and_incident_variants() {
        assert_eq!(UsageType::Pipeline.to_string(), "pipeline");
        assert_eq!(UsageType::RemotePipeline.to_string(), "remote_pipeline");
        assert_eq!(UsageType::NewIncident.to_string(), "new_incident");
        assert_eq!(
            UsageType::IncidentReAnalysis.to_string(),
            "incident_reanalysis"
        );
    }

    #[test]
    fn test_usage_type_is_pipeline() {
        assert!(UsageType::Pipeline.is_pipeline());

        assert!(!UsageType::RemotePipeline.is_pipeline());
        assert!(!UsageType::Bulk.is_pipeline());
        assert!(!UsageType::Search.is_pipeline());
    }

    #[test]
    fn test_usage_type_serde_pipeline_and_incident() {
        // Pipeline and Incident variants serialize to their serde rename strings
        let pipeline_json = serde_json::to_string(&UsageType::Pipeline).unwrap();
        assert_eq!(pipeline_json, "\"pipeline\"");

        let incident_json = serde_json::to_string(&UsageType::NewIncident).unwrap();
        assert_eq!(incident_json, "\"new_incident\"");

        // Round trip
        let back: UsageType = serde_json::from_str(&pipeline_json).unwrap();
        assert_eq!(back, UsageType::Pipeline);
    }

    #[test]
    fn test_usage_data_optional_fields_present_when_some() {
        let data = UsageData::init_for_reflection();
        let json = serde_json::to_value(&data).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("trace_id"));
        assert!(obj.contains_key("cached_ratio"));
        assert!(obj.contains_key("scan_files"));
        assert!(obj.contains_key("compressed_size"));
        assert!(obj.contains_key("min_ts"));
        assert!(obj.contains_key("max_ts"));
        assert!(obj.contains_key("search_type"));
        assert!(obj.contains_key("took_wait_in_queue"));
        assert!(obj.contains_key("result_cache_ratio"));
        assert!(obj.contains_key("function"));
        assert!(obj.contains_key("work_group"));
        assert!(obj.contains_key("node_name"));
        assert!(obj.contains_key("region"));
        assert!(obj.contains_key("dashboard_info"));
        assert!(obj.contains_key("peak_memory_usage"));
    }

    #[test]
    fn test_usage_data_optional_fields_absent_when_none() {
        let data = UsageData {
            _timestamp: 0,
            event: UsageEvent::Other,
            year: 2025,
            month: 1,
            day: 1,
            hour: 0,
            event_time_hour: "2025010100".to_string(),
            org_id: "org".to_string(),
            org_name: None,
            request_body: "".to_string(),
            size: 0.0,
            unit: "MB".to_string(),
            user_email: "u@example.com".to_string(),
            response_time: 0.0,
            stream_type: StreamType::Logs,
            num_records: 0,
            dropped_records: 0,
            stream_name: "test".to_string(),
            trace_id: None,
            cached_ratio: None,
            scan_files: None,
            compressed_size: None,
            min_ts: None,
            max_ts: None,
            search_type: None,
            search_event_context: None,
            took_wait_in_queue: None,
            result_cache_ratio: None,
            function: None,
            is_partial: false,
            work_group: None,
            node_name: None,
            dashboard_info: None,
            peak_memory_usage: None,
            region: None,
        };
        let json = serde_json::to_value(&data).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("trace_id"));
        assert!(!obj.contains_key("cached_ratio"));
        assert!(!obj.contains_key("scan_files"));
        assert!(!obj.contains_key("compressed_size"));
        assert!(!obj.contains_key("min_ts"));
        assert!(!obj.contains_key("max_ts"));
        assert!(!obj.contains_key("search_type"));
        assert!(!obj.contains_key("took_wait_in_queue"));
        assert!(!obj.contains_key("result_cache_ratio"));
        assert!(!obj.contains_key("function"));
        assert!(!obj.contains_key("work_group"));
        assert!(!obj.contains_key("node_name"));
        assert!(!obj.contains_key("region"));
        assert!(!obj.contains_key("dashboard_info"));
        assert!(!obj.contains_key("peak_memory_usage"));
    }

    #[test]
    fn test_trigger_data_skip_serializing_if_none_fields() {
        let data = TriggerData::default();
        let json = serde_json::to_value(&data).unwrap();
        let obj = json.as_object().unwrap();
        // These 3 fields have skip_serializing_if = "Option::is_none"
        assert!(!obj.contains_key("skipped_alerts_count"));
        assert!(!obj.contains_key("grouped"));
        assert!(!obj.contains_key("group_size"));
    }

    #[test]
    fn test_trigger_data_skip_serializing_if_some_fields() {
        let data = TriggerData {
            skipped_alerts_count: Some(3),
            grouped: Some(true),
            group_size: Some(10),
            ..TriggerData::default()
        };
        let json = serde_json::to_value(&data).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("skipped_alerts_count"));
        assert_eq!(obj["skipped_alerts_count"], serde_json::json!(3_i64));
        assert!(obj.contains_key("grouped"));
        assert!(obj.contains_key("group_size"));
    }

    #[test]
    fn test_request_stats_optional_fields_absent_when_none() {
        let stats = RequestStats {
            node_name: None,
            ..RequestStats::default()
        };
        let json = serde_json::to_value(&stats).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("function"));
        assert!(!obj.contains_key("cached_ratio"));
        assert!(!obj.contains_key("scan_files"));
        assert!(!obj.contains_key("compressed_size"));
        assert!(!obj.contains_key("min_ts"));
        assert!(!obj.contains_key("max_ts"));
        assert!(!obj.contains_key("user_email"));
        assert!(!obj.contains_key("search_type"));
        assert!(!obj.contains_key("trace_id"));
        assert!(!obj.contains_key("took_wait_in_queue"));
        assert!(!obj.contains_key("result_cache_ratio"));
        assert!(!obj.contains_key("work_group"));
        assert!(!obj.contains_key("node_name"));
        assert!(!obj.contains_key("dashboard_info"));
        assert!(!obj.contains_key("peak_memory_usage"));
    }

    #[test]
    fn test_request_stats_optional_fields_present_when_some() {
        let stats = RequestStats {
            function: Some("my_fn".to_string()),
            cached_ratio: Some(75),
            scan_files: Some(10),
            compressed_size: Some(1024.0),
            min_ts: Some(1000),
            max_ts: Some(2000),
            user_email: Some("u@example.com".to_string()),
            search_type: Some(SearchEventType::UI),
            trace_id: Some("t123".to_string()),
            took_wait_in_queue: Some(50),
            result_cache_ratio: Some(80),
            work_group: Some("wg1".to_string()),
            node_name: Some("node1".to_string()),
            peak_memory_usage: Some(256.0),
            ..RequestStats::default()
        };
        let json = serde_json::to_value(&stats).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("function"));
        assert!(obj.contains_key("cached_ratio"));
        assert!(obj.contains_key("scan_files"));
        assert!(obj.contains_key("compressed_size"));
        assert!(obj.contains_key("min_ts"));
        assert!(obj.contains_key("max_ts"));
        assert!(obj.contains_key("user_email"));
        assert!(obj.contains_key("search_type"));
        assert!(obj.contains_key("trace_id"));
        assert!(obj.contains_key("took_wait_in_queue"));
        assert!(obj.contains_key("result_cache_ratio"));
        assert!(obj.contains_key("work_group"));
        assert!(obj.contains_key("node_name"));
        assert!(obj.contains_key("peak_memory_usage"));
    }

    /// Absent `region` must serialize to nothing, not a JSON `null`: the `_usage`
    /// stream's schema is inferred by reflection over the rows written to it, so
    /// a null would put an untyped column into the schema.
    #[test]
    fn test_usage_data_region_round_trip() {
        let mut data = UsageData::init_for_reflection();

        data.region = Some("us-west-2".to_string());
        let json = serde_json::to_value(&data).unwrap();
        assert_eq!(
            json.as_object().unwrap().get("region"),
            Some(&serde_json::Value::String("us-west-2".to_string()))
        );
        let back: UsageData = serde_json::from_value(json).unwrap();
        assert_eq!(back.region.as_deref(), Some("us-west-2"));
        assert_eq!(back, data);

        data.region = None;
        let json = serde_json::to_value(&data).unwrap();
        assert!(
            !json.as_object().unwrap().contains_key("region"),
            "absent region must be omitted, not written as null"
        );
        assert!(!json.to_string().contains("region"));
        let back: UsageData = serde_json::from_value(json).unwrap();
        assert_eq!(back.region, None);
        assert_eq!(back, data);

        // A row written before `region` existed still decodes as `None`.
        let mut legacy = serde_json::to_value(UsageData::init_for_reflection()).unwrap();
        assert!(legacy.as_object_mut().unwrap().remove("region").is_some());
        let decoded: UsageData = serde_json::from_value(legacy).unwrap();
        assert_eq!(decoded.region, None);
    }

    #[test]
    fn test_usage_event_display_synthetics() {
        assert_eq!(
            UsageEvent::SyntheticsBrowserSteps.to_string(),
            "SyntheticsBrowserSteps"
        );
        assert_eq!(
            UsageEvent::SyntheticsProtocolSteps.to_string(),
            "SyntheticsProtocolSteps"
        );
        assert_eq!(
            UsageEvent::_SyntheticsStepsDefined.to_string(),
            "_SyntheticsStepsDefined"
        );
        assert_eq!(
            UsageEvent::_SyntheticsBrowserMs.to_string(),
            "_SyntheticsBrowserMs"
        );
    }

    #[test]
    fn test_usage_event_synthetics_serde_roundtrip() {
        for (event, wire) in [
            (
                UsageEvent::SyntheticsBrowserSteps,
                "\"SyntheticsBrowserSteps\"",
            ),
            (
                UsageEvent::SyntheticsProtocolSteps,
                "\"SyntheticsProtocolSteps\"",
            ),
            (
                UsageEvent::_SyntheticsStepsDefined,
                "\"_SyntheticsStepsDefined\"",
            ),
            (UsageEvent::_SyntheticsBrowserMs, "\"_SyntheticsBrowserMs\""),
        ] {
            assert_eq!(serde_json::to_string(&event).unwrap(), wire);
            assert_eq!(serde_json::from_str::<UsageEvent>(wire).unwrap(), event);
        }
    }

    /// The `Display` string and the serde string are the same wire format, for
    /// every variant. A rename on one side without the other silently splits
    /// what is written into `_usage` from what the metering loop can read back.
    #[test]
    fn test_usage_event_display_matches_serde_wire_string() {
        for event in [
            UsageEvent::Ingestion,
            UsageEvent::Search,
            UsageEvent::Functions,
            UsageEvent::Pipeline,
            UsageEvent::RemotePipeline,
            UsageEvent::NewIncident,
            UsageEvent::IncidentReAnalysis,
            UsageEvent::AiChat,
            UsageEvent::AiCredits,
            UsageEvent::AiFreeCredits,
            UsageEvent::SyntheticsBrowserSteps,
            UsageEvent::SyntheticsProtocolSteps,
            UsageEvent::_SyntheticsStepsDefined,
            UsageEvent::_SyntheticsBrowserMs,
            UsageEvent::Other,
        ] {
            let serialized = serde_json::to_string(&event).unwrap();
            assert_eq!(
                serialized,
                format!("\"{event}\""),
                "Display/serde drift for {event:?}"
            );
            assert_eq!(
                serde_json::from_str::<UsageEvent>(&serialized).unwrap(),
                event
            );
        }
    }

    /// Nothing decides free from billable now, so an old row naming one must land on `Other`.
    #[test]
    fn usage_event_has_no_free_synthetics_variants() {
        for wire in ["SyntheticsFreeBrowserSteps", "SyntheticsFreeProtocolSteps"] {
            let decoded: UsageEvent = serde_json::from_str(&format!("\"{wire}\""))
                .unwrap_or_else(|e| panic!("a row written before this deploy must decode: {e}"));
            assert_eq!(
                decoded,
                UsageEvent::Other,
                "`{wire}` must read back as the non-billable Other"
            );
            assert_eq!(decoded.to_string(), "Other");
        }
    }

    /// o2-enterprise (`MeteringEventName::is_billable`) keys off the naming
    /// convention this side owns: a leading `_` marks reported-but-never-billed.
    #[test]
    fn test_synthetics_event_naming_convention_marks_non_billable() {
        for event in [
            UsageEvent::SyntheticsBrowserSteps,
            UsageEvent::SyntheticsProtocolSteps,
        ] {
            let billable = event.to_string();
            assert!(
                !billable.starts_with('_'),
                "billable `{billable}` must not carry the `_` non-billable marker"
            );
        }

        for event in [
            UsageEvent::_SyntheticsStepsDefined,
            UsageEvent::_SyntheticsBrowserMs,
        ] {
            let name = event.to_string();
            assert!(
                name.starts_with('_'),
                "non-billable `{name}` must carry the `_` marker"
            );
        }
    }

    /// Each synthetics count is its OWN event rather than a field on one event:
    /// `GroupKey` buckets by `event`, and only `size` survives summation (see
    /// [`GroupKey`]), so four events key four distinct buckets that never merge.
    #[test]
    fn test_synthetics_events_bucket_separately_in_group_key() {
        use std::collections::HashSet;

        let key_for = |event: UsageEvent| GroupKey {
            stream_name: "synthetics".to_string(),
            org_id: "org_a".to_string(),
            stream_type: StreamType::Logs,
            year: 2024,
            month: 1,
            day: 25,
            hour: 13,
            event,
            email: "u@example.com".to_string(),
            node: "node-1".to_string(),
        };

        let keys: HashSet<GroupKey> = [
            UsageEvent::SyntheticsBrowserSteps,
            UsageEvent::SyntheticsProtocolSteps,
            UsageEvent::_SyntheticsStepsDefined,
            UsageEvent::_SyntheticsBrowserMs,
        ]
        .into_iter()
        .map(key_for)
        .collect();

        assert_eq!(
            keys.len(),
            4,
            "each synthetics event must aggregate into its own bucket"
        );
        // Same event => one bucket. (`GroupKey` has no `Debug`, so `assert!`
        // rather than `assert_eq!`.)
        assert!(
            key_for(UsageEvent::SyntheticsBrowserSteps)
                == key_for(UsageEvent::SyntheticsBrowserSteps),
            "repeated browser-step acks must share one bucket"
        );
    }

    /// SPEC §11 F2, now mitigated — this test is the regression guard.
    ///
    /// A node reads `_meta."usage"` rows written by every other node, newer ones
    /// included. The metering loop decodes each org's rows with a strict collect:
    ///
    /// ```text
    /// let usages = usage_data.into_iter()
    ///     .map(json::from_value::<UsageResult>)
    ///     .collect::<Result<Vec<_>, _>>();
    /// // on Err: return Err(..) — out of handle_metering_event entirely
    /// ```
    ///
    /// That `return` leaves the whole function, so before `#[serde(other)]` ONE
    /// row naming a variant this binary lacked aborted the metering cycle for
    /// every remaining org — which a rolling upgrade produces by construction.
    /// The unknown event now decodes as `Other`, which is not billable, so it is
    /// skipped rather than charged.
    #[test]
    fn test_unknown_usage_event_decodes_as_other_and_does_not_poison_the_batch() {
        /// Mirror of o2-enterprise `metering::common::UsageResult`.
        #[derive(Debug, Deserialize)]
        #[allow(dead_code)]
        struct UsageResult {
            org_id: String,
            event: UsageEvent,
            value: f64,
        }

        const UNKNOWN_TO_THIS_BUILD: &str = "SyntheticsFutureEventFromANewerNode";

        let decoded: UsageResult = serde_json::from_value(
            serde_json::json!({"org_id": "org_b", "event": UNKNOWN_TO_THIS_BUILD, "value": 7.0}),
        )
        .expect("an unknown event string must decode, not error");
        assert_eq!(
            decoded.event,
            UsageEvent::Other,
            "unknown events must land on the non-billable Other"
        );

        // The metering loop's exact collect: the batch survives intact.
        let rows = vec![
            serde_json::json!({"org_id": "org_a", "event": "Ingestion", "value": 10.0}),
            serde_json::json!({"org_id": "org_a", "event": "SyntheticsBrowserSteps", "value": 84.0}),
            serde_json::json!({"org_id": "org_b", "event": UNKNOWN_TO_THIS_BUILD, "value": 7.0}),
            serde_json::json!({"org_id": "org_c", "event": "Pipeline", "value": 3.0}),
        ];
        let collected = rows
            .into_iter()
            .map(serde_json::from_value::<UsageResult>)
            .collect::<Result<Vec<_>, _>>()
            .expect("one unknown row must not abort the cycle for every other org");
        assert_eq!(collected.len(), 4);
    }

    /// Every `TriggerData` writer shares one inferred schema, so an unset field must stay ABSENT.
    #[test]
    fn trigger_data_synthetics_fields_round_trip_and_omit_when_none() {
        let bare = TriggerData::default();
        assert_eq!(bare.synthetics_error_source, None);
        assert_eq!(bare.synthetics_location, None);

        let json = serde_json::to_value(&bare).expect("TriggerData must serialize");
        assert!(json.get("synthetics_error_source").is_none());
        assert!(json.get("synthetics_location").is_none());

        let tagged = TriggerData {
            synthetics_error_source: Some("quota".to_string()),
            synthetics_location: Some("aws-us-east-1".to_string()),
            ..TriggerData::default()
        };
        let json = serde_json::to_value(&tagged).expect("TriggerData must serialize");
        assert_eq!(json["synthetics_error_source"], "quota");
        assert_eq!(json["synthetics_location"], "aws-us-east-1");

        let back: TriggerData =
            serde_json::from_value(json).expect("a tagged row must read back unchanged");
        assert_eq!(back, tagged);

        let untagged: TriggerData = serde_json::from_value(
            serde_json::to_value(&bare).expect("TriggerData must serialize"),
        )
        .expect("a row written before these fields existed must still deserialize");
        assert_eq!(untagged.synthetics_error_source, None);
        assert_eq!(untagged.synthetics_location, None);

        let names = TriggerData::get_field_names();
        for field in ["synthetics_error_source", "synthetics_location"] {
            assert!(
                names.iter().any(|i| i == field),
                "`skip_serializing_if` keeps `{field}` out of the reflection sample unless \
                 `init_for_reflection` sets it, and a `triggers` schema without the column is a \
                 column the quota alert rule can never fire on"
            );
        }
    }

    #[test]
    fn trigger_data_delivery_attempted_reads_legacy_rows_as_unknown() {
        let json =
            serde_json::to_value(TriggerData::default()).expect("TriggerData must serialize");
        assert!(json.get("delivery_attempted").is_none());
        let legacy: TriggerData =
            serde_json::from_value(json).expect("a row written before the field must deserialize");
        assert_eq!(legacy.delivery_attempted, None);

        for attempted in [true, false] {
            let row = TriggerData {
                delivery_attempted: Some(attempted),
                ..TriggerData::default()
            };
            let json = serde_json::to_value(&row).expect("TriggerData must serialize");
            assert_eq!(json["delivery_attempted"], attempted);
            let back: TriggerData = serde_json::from_value(json).expect("must read back");
            assert_eq!(back.delivery_attempted, Some(attempted));
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Stats {
    pub records: i64,
    pub stream_type: StreamType,
    pub org_id: String,
    pub stream_name: String,
    pub original_size: f64,
    #[serde(default)]
    pub _timestamp: i64,
    #[serde(default)]
    pub min_ts: i64,
    #[serde(default)]
    pub max_ts: i64,
    #[serde(default)]
    pub compressed_size: Option<f64>,
    #[serde(default)]
    pub index_size: Option<f64>,
    #[serde(default)]
    pub mindex_size: Option<f64>,
}
