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

use crate::{stats::MemorySize, utils::json};

#[derive(Debug, Clone, sqlx::Type, PartialEq, Serialize, Deserialize, Default)]
#[repr(i32)]
pub enum TriggerStatus {
    #[default]
    Waiting,
    Processing,
    Completed,
}

#[derive(
    Debug, Clone, sqlx::Type, PartialEq, Serialize, Deserialize, Default, Eq, std::hash::Hash,
)]
#[repr(i32)]
pub enum TriggerModule {
    Report,
    #[default]
    Alert,
    DerivedStream,
    // Existing rows and replicated messages still use slot 3.
    QueryRecommendations,
    Backfill,
    AnomalyDetection,
    // APPEND ONLY. The implicit discriminant is the value stored in
    // `scheduled_jobs.module` (this enum is persisted via `sqlx::Type` +
    // `#[repr(i32)]`, not by name), so inserting a variant above this line
    // silently remaps every existing row to a different module.
    /// SLI ingest — one job per enabled SLO, cadence = its slice interval.
    Slo,
    /// Bulk historical fill. Its own lane, because a bulk scan sharing a
    /// concurrency budget with latency-sensitive incremental passes would
    /// starve them (§6b.9).
    SloBackfill,
    /// Boolean expression evaluated over durable child-alert rollup states.
    CompositeAlert,
    /// On-call escalation. One job per open response record, re-armed at the
    /// next rung's delay. Its own lane so a paging timer is never queued
    /// behind an alert evaluation backlog.
    OncallEscalation,
    /// Periodic alert calibration pass, one job per org config.
    AlertCalibration,
    /// Fleet rollout engine: one job per rollout with work left, region-local.
    FleetRollout,
    /// Slack sync of one on-call page, keyed by its response id; region-local (SY-8).
    OncallSlackSync,
    /// AutoObserve engine tick: one job per region in the `_meta` org, region-local.
    // Stored by number, so the value is explicit and a variant added above cannot move it.
    AutoObserve = 13,
    /// Telemetry Advisor run: one job per enabled org, only in the region running the scheduler.
    TelemetryAdvisor = 14,
    /// Trace/session online eval job: one region-local row per job; its `data` is the job's cursor.
    EvalJob = 15,
    /// Threat-intel feed sync: one job per feed, keyed by the feed id; region-local.
    ThreatIntelFeed = 16,
    /// Security source-silence check: one job per org, only in the region running the scheduler.
    SourceSilence = 17,
    /// Scheduled saved hunt: one job per scheduled hunt, keyed by its id; region-local.
    SecurityHunt = 18,
}

impl TriggerModule {
    /// Exhaustive, so a new module has to choose; keep-alive must renew the claim it completes by.
    pub fn completes_by_claim(&self) -> bool {
        match self {
            Self::CompositeAlert
            | Self::AlertCalibration
            | Self::FleetRollout
            | Self::OncallSlackSync
            | Self::AutoObserve
            | Self::TelemetryAdvisor
            | Self::EvalJob
            | Self::ThreatIntelFeed
            | Self::SourceSilence
            | Self::SecurityHunt => true,
            Self::Report
            | Self::Alert
            | Self::DerivedStream
            | Self::QueryRecommendations
            | Self::Backfill
            | Self::AnomalyDetection
            | Self::Slo
            | Self::SloBackfill
            | Self::OncallEscalation => false,
        }
    }

    /// Exhaustive; a hidden module's rows are stored realtime, which every older shared pull skips.
    pub fn hidden_from_older_pullers(&self) -> bool {
        match self {
            Self::AutoObserve
            | Self::TelemetryAdvisor
            | Self::EvalJob
            | Self::ThreatIntelFeed
            | Self::SourceSilence
            | Self::SecurityHunt => true,
            Self::Report
            | Self::Alert
            | Self::DerivedStream
            | Self::QueryRecommendations
            | Self::Backfill
            | Self::AnomalyDetection
            | Self::Slo
            | Self::SloBackfill
            | Self::CompositeAlert
            | Self::OncallEscalation
            | Self::AlertCalibration
            | Self::FleetRollout
            | Self::OncallSlackSync => false,
        }
    }
}

impl std::fmt::Display for TriggerModule {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Self::Alert => write!(f, "alert"),
            Self::Report => write!(f, "report"),
            Self::DerivedStream => write!(f, "derived_stream"),
            Self::QueryRecommendations => write!(f, "query_recommendations"),
            Self::Backfill => write!(f, "backfill"),
            Self::AnomalyDetection => write!(f, "anomaly_detection"),
            Self::Slo => write!(f, "slo"),
            Self::SloBackfill => write!(f, "slo_backfill"),
            Self::CompositeAlert => write!(f, "composite_alert"),
            Self::OncallEscalation => write!(f, "oncall_escalation"),
            Self::AlertCalibration => write!(f, "alert_calibration"),
            Self::FleetRollout => write!(f, "fleet_rollout"),
            Self::OncallSlackSync => write!(f, "oncall_slack_sync"),
            Self::AutoObserve => write!(f, "autoobserve"),
            Self::TelemetryAdvisor => write!(f, "telemetry_advisor"),
            Self::EvalJob => write!(f, "eval_job"),
            Self::ThreatIntelFeed => write!(f, "threat_intel_feed"),
            Self::SourceSilence => write!(f, "source_silence"),
            Self::SecurityHunt => write!(f, "security_hunt"),
        }
    }
}

#[derive(sqlx::FromRow, Debug, Clone, Default)]
pub struct TriggerId {
    pub id: i64,
}

#[derive(sqlx::FromRow, Debug, Clone, Serialize, Deserialize, Default)]
pub struct Trigger {
    pub id: i64,
    /// Monotonic physical-claim generation used to fence reclaimed jobs.
    #[serde(default)]
    pub claim_epoch: i64,
    pub org: String,
    pub module: TriggerModule,
    pub module_key: String,
    pub next_run_at: i64,
    pub is_realtime: bool,
    pub is_silenced: bool,
    pub status: TriggerStatus,
    // #[sqlx(default)] only works when the column itself is missing.
    // For NULL value it does not work.
    // TODO: See https://github.com/launchbadge/sqlx/issues/1106
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_time: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_time: Option<i64>,
    pub retries: i32,
    #[serde(default)]
    pub data: String,
}

impl Trigger {
    /// The due time, or `None` once the trigger is Completed and will not run again.
    pub fn pending_next_run_at(&self) -> Option<i64> {
        (self.status != TriggerStatus::Completed).then_some(self.next_run_at)
    }
}

impl MemorySize for Trigger {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<Trigger>()
            + self.org.mem_size()
            + self.module_key.mem_size()
            + self.data.mem_size()
    }
}

#[derive(Default, Serialize, Deserialize, Debug)]
pub struct ScheduledTriggerData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub period_end_time: Option<i64>,
    #[serde(default)]
    pub tolerance: i64,
    #[serde(default)]
    pub last_satisfied_at: Option<i64>,
    /// Last run's outcome as the `RunOutcome` wire string. Written only by
    /// anomaly detection, which has no `alert_states` rollup row to read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_outcome: Option<String>,
    /// When `last_outcome` was recorded (microseconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_outcome_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backfill_job: Option<BackfillJob>,
    // ── Multi-level silence (alerts_2.md §7.1) ──────────────────────────────
    // For alerts WITH a warning threshold, silence stops suppressing
    // *evaluation* and suppresses only *delivery* — otherwise a
    // Warning→Critical escalation during a silence window can never be
    // observed. Single-level alerts keep the legacy behaviour (next_run_at is
    // pushed forward) and never set these.
    /// Deliver nothing until this timestamp, unless the level escalates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_silenced_until: Option<i64>,
    /// Severity of the last DELIVERED notification (`AlertLevel::to_i32`).
    /// Escalation is measured against this, not against the previous
    /// evaluation — otherwise a flap down and back up would re-notify.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_notified_level: Option<i32>,
    // ── Per-destination retry ledger (templates-v2 §6.1) ────────────────────
    /// Destinations already delivered for the in-flight notification cycle.
    /// A retry re-sends ONLY to destinations not listed here; cleared when the
    /// notification cycle completes (full success or max-retries), so it can
    /// never outlive its cycle and suppress the NEXT firing.
    ///
    /// `serde(default)` is load-bearing: during a rolling upgrade a
    /// pre-upgrade node may have written a `trigger.data` row without this
    /// field while a retry is in flight.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notified_destinations: Vec<String>,
    /// Level (`AlertLevel::to_i32`) whose route filled `notified_destinations`; a retry at a
    /// level routed elsewhere owes every destination its own content.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notified_destinations_level: Option<i32>,
    /// The last firing's notification is still owed: a retry follows its failed send, or it
    /// reached nobody. The next firing only retries it, and AutoResolve starts no run on that.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retrying_delivery: bool,
    /// Scheduled pipelines only: destination streams written for a window not yet advanced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written_destinations: Option<WindowLedger>,
    /// Phase-2: rendered chart id, reused across destinations and retries.
    ///
    /// RESERVED AND INTENTIONALLY UNUSED — no reader and no writer exists yet;
    /// it is added now so a Phase-2 upgrade does not have to migrate rows
    /// written by Phase-1a nodes. Do not delete as dead code: Phase 2 (chart
    /// rendering) is its only consumer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chart_id: Option<String>,
    /// SIEM detections only: enterprise evaluation memory (covered window, rows alerted on).
    #[cfg(feature = "enterprise")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub siem: Option<json::Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
/// Dynamic state for backfill job stored in trigger data
/// Static configuration is stored in backfill_jobs table
pub struct BackfillJob {
    /// Progress tracking - current position in the time range
    pub current_position: i64, // microseconds

    /// Deletion phase tracking
    #[serde(default)]
    pub deletion_status: DeletionStatus,

    /// Deletion job IDs for tracking compactor jobs (one per destination stream)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deletion_job_ids: Vec<String>,

    /// Error message if any error occurred during backfill or deletion
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeletionStatus {
    #[default]
    NotRequired,
    Pending,
    InProgress,
    Completed,
}

impl ScheduledTriggerData {
    /// Does not reset the last_satisfied_at field
    pub fn reset(&mut self) {
        self.period_end_time = None;
        self.tolerance = 0;
        // Every `reset()` call site is a cycle-terminating path (max retries
        // reached, or the run abandoned). Clearing the ledger here is what
        // guarantees it cannot outlive its notification cycle and suppress
        // delivery on the NEXT firing.
        self.notified_destinations.clear();
        self.written_destinations = None;
    }

    /// Forgets the delivery cycle, so the next firing pages as the alert's first.
    pub fn clear_delivery(&mut self) {
        self.delivery_silenced_until = None;
        self.last_notified_level = None;
        self.notified_destinations.clear();
        self.retrying_delivery = false;
    }

    /// Whether the evaluation that starts now only retries a notification still owed. Reading
    /// clears the mark, so only a send that leaves it owed again keeps the next firing a retry.
    pub fn take_retrying_delivery(&mut self) -> bool {
        std::mem::take(&mut self.retrying_delivery)
    }

    pub fn to_json_string(&self) -> String {
        json::to_string(self).unwrap()
    }

    pub fn from_json_string(s: &str) -> Result<Self, serde_json::Error> {
        json::from_str(s)
    }
}

/// The destinations a scheduled pipeline run wrote for the window ending at `end`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct WindowLedger {
    pub end: i64,
    pub destinations: Vec<String>,
}

/// Super-cluster payload for an alert run that moved only the per-run fields of its job row.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TriggerRunStamp {
    pub org: String,
    pub module_key: String,
    pub status: TriggerStatus,
    pub retries: i32,
    /// When the run claimed the job; a replica applies a stamp only to a row claimed earlier.
    pub start_time: i64,
    pub end_time: Option<i64>,
    pub next_run_at: i64,
    pub period_end_time: Option<i64>,
    pub tolerance: i64,
    pub last_satisfied_at: Option<i64>,
}

impl TriggerRunStamp {
    /// `data` with this run's three fields set; unreadable `data` starts empty, as the scheduler
    /// starts from the default.
    pub fn patch_data(&self, data: &str) -> String {
        // Edited as JSON, not through the struct, so a field a newer region wrote survives.
        let readable = ScheduledTriggerData::from_json_string(data).is_ok();
        let mut fields = match json::from_str(data) {
            Ok(json::Value::Object(fields)) if readable => fields,
            _ => json::Map::new(),
        };
        fields.insert("tolerance".to_string(), self.tolerance.into());
        fields.insert(
            "last_satisfied_at".to_string(),
            self.last_satisfied_at.into(),
        );
        match self.period_end_time {
            Some(at) => fields.insert("period_end_time".to_string(), at.into()),
            None => fields.remove("period_end_time"),
        };
        json::Value::Object(fields).to_string()
    }
}

/// The `data` of an `OncallSlackSync` row: the retry state of its passes (SY-6).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OncallSlackSyncData {
    /// Failed passes in a row.
    #[serde(default)]
    pub attempt: u32,
    /// No pass before this time, in microseconds; 0 for none.
    #[serde(default)]
    pub not_before: i64,
}

/// How a sync pass ends its row when no arm came in during it (SY-2.3).
#[derive(Debug, Clone, PartialEq)]
pub struct SlackSyncFinish {
    pub status: TriggerStatus,
    pub next_run_at: i64,
    /// Stored as the row's `data`; its `not_before` also bounds an arm made during the pass.
    pub data: OncallSlackSyncData,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_re_enabled_alert_pages_inside_its_old_silence_window() {
        use crate::meta::alerts::level::{AlertLevel, delivery_decision};

        let now = 1_000_000_000;
        let mut data = ScheduledTriggerData {
            period_end_time: Some(7),
            tolerance: 3,
            last_satisfied_at: Some(5),
            delivery_silenced_until: Some(now + 3_600_000_000),
            last_notified_level: Some(AlertLevel::Critical.to_i32()),
            notified_destinations: vec!["slack".to_string()],
            ..Default::default()
        };
        let decide = |data: &ScheduledTriggerData| {
            delivery_decision(
                AlertLevel::Critical,
                data.last_notified_level.and_then(AlertLevel::from_i32),
                data.delivery_silenced_until,
                now,
                None,
            )
            .should_deliver()
        };
        assert!(!decide(&data), "the old window holds the Critical back");

        data.clear_delivery();

        assert!(decide(&data), "the first Critical after re-enable pages");
        assert!(data.notified_destinations.is_empty());
        assert_eq!(
            (data.period_end_time, data.tolerance, data.last_satisfied_at),
            (Some(7), 3, Some(5)),
            "only the delivery cycle is forgotten"
        );
    }

    #[test]
    fn test_completed_trigger_has_no_pending_next_run() {
        let waiting = Trigger {
            next_run_at: 42,
            ..Default::default()
        };
        assert_eq!(waiting.pending_next_run_at(), Some(42));
        let completed = Trigger {
            status: TriggerStatus::Completed,
            ..waiting
        };
        assert_eq!(completed.pending_next_run_at(), None);
    }

    #[test]
    fn test_trigger_module_display() {
        assert_eq!(TriggerModule::Alert.to_string(), "alert");
        assert_eq!(TriggerModule::Report.to_string(), "report");
        assert_eq!(TriggerModule::DerivedStream.to_string(), "derived_stream");
        assert_eq!(
            TriggerModule::QueryRecommendations.to_string(),
            "query_recommendations"
        );
        assert_eq!(TriggerModule::Backfill.to_string(), "backfill");
        assert_eq!(
            TriggerModule::AnomalyDetection.to_string(),
            "anomaly_detection"
        );
        assert_eq!(TriggerModule::Slo.to_string(), "slo");
        assert_eq!(TriggerModule::SloBackfill.to_string(), "slo_backfill");
        assert_eq!(TriggerModule::CompositeAlert.to_string(), "composite_alert");
    }

    /// The discriminant IS the stored value. A variant inserted above an
    /// existing one would remap every `scheduled_jobs` row to a different
    /// module — silently, with no migration to catch it.
    #[test]
    fn trigger_module_discriminants_are_pinned() {
        assert_eq!(TriggerModule::Report as i32, 0);
        assert_eq!(TriggerModule::Alert as i32, 1);
        assert_eq!(TriggerModule::DerivedStream as i32, 2);
        assert_eq!(TriggerModule::QueryRecommendations as i32, 3);
        assert_eq!(TriggerModule::Backfill as i32, 4);
        assert_eq!(TriggerModule::AnomalyDetection as i32, 5);
        assert_eq!(TriggerModule::Slo as i32, 6);
        assert_eq!(TriggerModule::SloBackfill as i32, 7);
        assert_eq!(TriggerModule::CompositeAlert as i32, 8);
        assert_eq!(TriggerModule::OncallEscalation as i32, 9);
        assert_eq!(TriggerModule::AlertCalibration as i32, 10);
        assert_eq!(TriggerModule::FleetRollout as i32, 11);
        assert_eq!(TriggerModule::FleetRollout.to_string(), "fleet_rollout");
        // SY-8: appended after FleetRollout; the stored value is pinned.
        assert_eq!(TriggerModule::OncallSlackSync as i32, 12);
        assert_eq!(
            TriggerModule::OncallSlackSync.to_string(),
            "oncall_slack_sync"
        );
        assert_eq!(TriggerModule::AutoObserve as i32, 13);
        assert_eq!(TriggerModule::AutoObserve.to_string(), "autoobserve");
        assert_eq!(TriggerModule::TelemetryAdvisor as i32, 14);
        assert_eq!(
            TriggerModule::TelemetryAdvisor.to_string(),
            "telemetry_advisor"
        );
        assert_eq!(TriggerModule::EvalJob as i32, 15);
        assert_eq!(TriggerModule::EvalJob.to_string(), "eval_job");
        assert!(TriggerModule::EvalJob.hidden_from_older_pullers());
        assert!(TriggerModule::EvalJob.completes_by_claim());
    }

    #[test]
    fn autoobserve_keeps_slot_13_and_every_slot_is_distinct() {
        assert_eq!(TriggerModule::AutoObserve as i32, 13);
        let taken = [
            TriggerModule::Report,
            TriggerModule::Alert,
            TriggerModule::DerivedStream,
            TriggerModule::QueryRecommendations,
            TriggerModule::Backfill,
            TriggerModule::AnomalyDetection,
            TriggerModule::Slo,
            TriggerModule::SloBackfill,
            TriggerModule::CompositeAlert,
            TriggerModule::OncallEscalation,
            TriggerModule::AlertCalibration,
            TriggerModule::FleetRollout,
            TriggerModule::OncallSlackSync,
            TriggerModule::AutoObserve,
            TriggerModule::TelemetryAdvisor,
            TriggerModule::EvalJob,
            TriggerModule::ThreatIntelFeed,
            TriggerModule::SourceSilence,
            TriggerModule::SecurityHunt,
        ]
        .map(|m| m as i32);
        let distinct: std::collections::HashSet<_> = taken.iter().collect();
        assert_eq!(distinct.len(), taken.len());
    }

    #[test]
    fn autoobserve_module_round_trips_by_name_and_completes_by_claim() {
        let encoded = serde_json::to_string(&TriggerModule::AutoObserve).unwrap();
        assert_eq!(encoded, r#""AutoObserve""#);
        assert_eq!(
            serde_json::from_str::<TriggerModule>(&encoded).unwrap(),
            TriggerModule::AutoObserve
        );
        assert!(TriggerModule::AutoObserve.completes_by_claim());
        assert!(TriggerModule::AutoObserve.hidden_from_older_pullers());
        assert!(!TriggerModule::Alert.hidden_from_older_pullers());
    }

    #[test]
    fn telemetry_advisor_is_pulled_only_by_its_own_lane_and_completes_by_claim() {
        let module = TriggerModule::TelemetryAdvisor;
        let encoded = serde_json::to_string(&module).unwrap();
        assert_eq!(encoded, r#""TelemetryAdvisor""#);
        assert_eq!(
            serde_json::from_str::<TriggerModule>(&encoded).unwrap(),
            module
        );
        assert!(module.hidden_from_older_pullers());
        assert!(module.completes_by_claim());
    }

    #[test]
    fn threat_intel_feed_keeps_slot_16_and_is_pulled_only_by_its_own_lane() {
        let module = TriggerModule::ThreatIntelFeed;
        assert_eq!(module.clone() as i32, 16);
        assert_eq!(module.to_string(), "threat_intel_feed");
        let encoded = serde_json::to_string(&module).unwrap();
        assert_eq!(
            serde_json::from_str::<TriggerModule>(&encoded).unwrap(),
            module
        );
        assert!(module.hidden_from_older_pullers());
        assert!(module.completes_by_claim());
    }

    #[test]
    fn source_silence_keeps_slot_17_and_is_pulled_only_by_its_own_lane() {
        let module = TriggerModule::SourceSilence;
        assert_eq!(module.clone() as i32, 17);
        assert_eq!(module.to_string(), "source_silence");
        let encoded = serde_json::to_string(&module).unwrap();
        assert_eq!(
            serde_json::from_str::<TriggerModule>(&encoded).unwrap(),
            module
        );
        assert!(module.hidden_from_older_pullers());
        assert!(module.completes_by_claim());
    }

    #[test]
    fn security_hunt_keeps_slot_18_and_is_pulled_only_by_its_own_lane() {
        let module = TriggerModule::SecurityHunt;
        assert_eq!(module.clone() as i32, 18);
        assert_eq!(module.to_string(), "security_hunt");
        let encoded = serde_json::to_string(&module).unwrap();
        assert_eq!(
            serde_json::from_str::<TriggerModule>(&encoded).unwrap(),
            module
        );
        assert!(module.hidden_from_older_pullers());
        assert!(module.completes_by_claim());
    }

    #[test]
    fn composite_alert_module_serde_is_append_only_and_round_trips() {
        let encoded = serde_json::to_string(&TriggerModule::CompositeAlert).unwrap();
        assert_eq!(encoded, r#""CompositeAlert""#);
        assert_eq!(
            serde_json::from_str::<TriggerModule>(&encoded).unwrap(),
            TriggerModule::CompositeAlert
        );

        // Pin the pre-composite wire spellings as well as the numeric values:
        // a rolling upgrade must keep reading jobs serialized by older nodes.
        for (variant, wire) in [
            (TriggerModule::Report, "Report"),
            (TriggerModule::Alert, "Alert"),
            (TriggerModule::DerivedStream, "DerivedStream"),
            (TriggerModule::QueryRecommendations, "QueryRecommendations"),
            (TriggerModule::Backfill, "Backfill"),
            (TriggerModule::AnomalyDetection, "AnomalyDetection"),
            (TriggerModule::Slo, "Slo"),
            (TriggerModule::SloBackfill, "SloBackfill"),
        ] {
            assert_eq!(
                serde_json::to_string(&variant).unwrap(),
                format!(r#""{wire}""#)
            );
            assert_eq!(
                serde_json::from_str::<TriggerModule>(&format!(r#""{wire}""#)).unwrap(),
                variant
            );
        }
    }

    #[test]
    fn a_firing_is_a_retry_only_until_its_notification_reaches_someone() {
        // What the scheduler row carries from one evaluation to the node that runs the next.
        let next = |data: &ScheduledTriggerData| {
            ScheduledTriggerData::from_json_string(&data.to_json_string()).unwrap()
        };
        let mut first = ScheduledTriggerData::default();
        assert!(!first.take_retrying_delivery(), "a first firing is new");
        first.retrying_delivery = true;

        let mut retry = next(&first);
        assert!(retry.take_retrying_delivery(), "its send reached nobody");
        let mut after_delivery = next(&retry);
        assert!(
            !after_delivery.take_retrying_delivery(),
            "the retry landed or the alert cleared, so the next firing is new"
        );
        assert!(!after_delivery.to_json_string().contains("retrying"));

        let mut re_enabled = next(&first);
        re_enabled.clear_delivery();
        assert!(!re_enabled.take_retrying_delivery(), "a re-enabled alert");

        // A query that kept failing checked no firing, so what it resets leaves the send owed.
        let mut query_failed = next(&first);
        query_failed.reset();
        assert!(next(&query_failed).take_retrying_delivery());
    }

    #[test]
    fn test_scheduled_trigger_data_reset_preserves_last_satisfied_at() {
        let mut data = ScheduledTriggerData {
            period_end_time: Some(1000),
            tolerance: 42,
            last_satisfied_at: Some(999),
            last_outcome: None,
            last_outcome_at: None,
            backfill_job: None,
            delivery_silenced_until: None,
            last_notified_level: None,
            notified_destinations: vec![],
            notified_destinations_level: None,
            retrying_delivery: false,
            written_destinations: None,
            chart_id: None,
            #[cfg(feature = "enterprise")]
            siem: None,
        };
        data.reset();
        assert!(data.period_end_time.is_none());
        assert_eq!(data.tolerance, 0);
        // reset must NOT clear last_satisfied_at
        assert_eq!(data.last_satisfied_at, Some(999));
    }

    /// The ledger must not survive a cycle-terminating reset: if it did, the
    /// NEXT firing would skip every destination listed here and silently
    /// deliver nothing to them.
    #[test]
    fn reset_clears_notified_destinations_ledger() {
        let mut data = ScheduledTriggerData {
            notified_destinations: vec!["slack-oncall".into(), "pagerduty".into()],
            ..Default::default()
        };
        data.reset();
        assert!(
            data.notified_destinations.is_empty(),
            "ledger outlived its notification cycle"
        );
    }

    #[test]
    fn scheduled_trigger_data_ledger_roundtrip_and_tolerance() {
        // Old JSON without the new fields must parse (retry across upgrade).
        let old: ScheduledTriggerData = serde_json::from_str(r#"{"tolerance":0}"#).unwrap();
        assert!(old.notified_destinations.is_empty());
        assert!(old.chart_id.is_none());

        let with = ScheduledTriggerData {
            notified_destinations: vec!["slack-oncall".into()],
            ..Default::default()
        };
        let s = serde_json::to_string(&with).unwrap();
        let back: ScheduledTriggerData = serde_json::from_str(&s).unwrap();
        assert_eq!(back.notified_destinations, vec!["slack-oncall"]);

        // An empty ledger stays out of the serialized payload entirely, so
        // pre-upgrade nodes reading the row are unaffected.
        let empty = ScheduledTriggerData::default().to_json_string();
        assert!(!empty.contains("notified_destinations"));
        assert!(!empty.contains("chart_id"));
    }

    #[test]
    fn test_scheduled_trigger_data_reset_already_default() {
        let mut data = ScheduledTriggerData::default();
        data.reset(); // should not panic
        assert!(data.period_end_time.is_none());
        assert_eq!(data.tolerance, 0);
    }

    #[test]
    fn test_scheduled_trigger_data_json_roundtrip() {
        let data = ScheduledTriggerData {
            period_end_time: Some(1_234_567),
            tolerance: 10,
            last_satisfied_at: Some(9_999_999),
            last_outcome: None,
            last_outcome_at: None,
            backfill_job: None,
            delivery_silenced_until: None,
            last_notified_level: None,
            notified_destinations: vec![],
            notified_destinations_level: None,
            retrying_delivery: false,
            written_destinations: None,
            chart_id: None,
            #[cfg(feature = "enterprise")]
            siem: None,
        };
        let json = data.to_json_string();
        let restored = ScheduledTriggerData::from_json_string(&json).unwrap();
        assert_eq!(restored.period_end_time, data.period_end_time);
        assert_eq!(restored.tolerance, data.tolerance);
        assert_eq!(restored.last_satisfied_at, data.last_satisfied_at);
    }

    #[test]
    fn test_scheduled_trigger_data_from_invalid_json() {
        let result = ScheduledTriggerData::from_json_string("not json");
        assert!(result.is_err());
    }

    #[test]
    fn test_scheduled_trigger_data_json_omits_none_fields() {
        let data = ScheduledTriggerData::default();
        let json = data.to_json_string();
        // period_end_time is None → skip_serializing_if omits it
        assert!(!json.contains("period_end_time"));
    }

    #[test]
    fn test_deletion_status_default_is_not_required() {
        let s: DeletionStatus = Default::default();
        assert_eq!(s, DeletionStatus::NotRequired);
    }

    #[test]
    fn test_deletion_status_serde_roundtrip_all_variants() {
        for (variant, expected) in [
            (DeletionStatus::NotRequired, "\"not_required\""),
            (DeletionStatus::Pending, "\"pending\""),
            (DeletionStatus::InProgress, "\"in_progress\""),
            (DeletionStatus::Completed, "\"completed\""),
        ] {
            let s = serde_json::to_string(&variant).unwrap();
            assert_eq!(s, expected);
            let back: DeletionStatus = serde_json::from_str(&s).unwrap();
            assert_eq!(back, variant);
        }
    }

    #[test]
    fn test_backfill_job_deletion_job_ids_skip_serializing_when_empty() {
        let job = BackfillJob {
            current_position: 100,
            deletion_status: DeletionStatus::NotRequired,
            deletion_job_ids: vec![],
            error: None,
        };
        let val = serde_json::to_value(&job).unwrap();
        assert!(!val.as_object().unwrap().contains_key("deletion_job_ids"));
        assert!(!val.as_object().unwrap().contains_key("error"));
    }

    #[test]
    fn test_backfill_job_with_ids_and_error_serializes() {
        let job = BackfillJob {
            current_position: 999,
            deletion_status: DeletionStatus::InProgress,
            deletion_job_ids: vec!["job1".to_string(), "job2".to_string()],
            error: Some("oops".to_string()),
        };
        let val = serde_json::to_value(&job).unwrap();
        assert_eq!(val["deletion_job_ids"].as_array().unwrap().len(), 2);
        assert_eq!(val["error"], "oops");
        assert_eq!(val["current_position"], 999_i64);
    }

    #[test]
    fn test_trigger_status_default_is_waiting() {
        let s: TriggerStatus = Default::default();
        assert_eq!(s, TriggerStatus::Waiting);
    }

    #[test]
    fn test_trigger_status_serde_roundtrip() {
        for variant in [
            TriggerStatus::Waiting,
            TriggerStatus::Processing,
            TriggerStatus::Completed,
        ] {
            let s = serde_json::to_string(&variant).unwrap();
            let back: TriggerStatus = serde_json::from_str(&s).unwrap();
            assert_eq!(back, variant);
        }
    }

    #[test]
    fn test_trigger_start_end_time_none_absent_from_json() {
        let t = Trigger {
            id: 1,
            claim_epoch: 0,
            org: "org".to_string(),
            module: TriggerModule::Alert,
            module_key: "k".to_string(),
            next_run_at: 0,
            is_realtime: false,
            is_silenced: false,
            status: TriggerStatus::Waiting,
            start_time: None,
            end_time: None,
            retries: 0,
            data: "{}".to_string(),
        };
        let json = serde_json::to_value(&t).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("start_time"));
        assert!(!obj.contains_key("end_time"));
    }

    #[test]
    fn test_trigger_start_end_time_some_present_in_json() {
        let t = Trigger {
            id: 2,
            claim_epoch: 0,
            org: "org".to_string(),
            module: TriggerModule::Alert,
            module_key: "k".to_string(),
            next_run_at: 0,
            is_realtime: false,
            is_silenced: false,
            status: TriggerStatus::Waiting,
            start_time: Some(1000),
            end_time: Some(2000),
            retries: 0,
            data: "{}".to_string(),
        };
        let json = serde_json::to_value(&t).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("start_time"));
        assert_eq!(obj["start_time"], serde_json::json!(1000_i64));
        assert!(obj.contains_key("end_time"));
        assert_eq!(obj["end_time"], serde_json::json!(2000_i64));
    }

    #[test]
    fn trigger_claim_epoch_defaults_for_pre_migration_payloads_and_round_trips() {
        let old_payload = serde_json::json!({
            "id": 1,
            "org": "org",
            "module": "Alert",
            "module_key": "key",
            "next_run_at": 10,
            "is_realtime": false,
            "is_silenced": false,
            "status": "Waiting",
            "retries": 0,
            "data": "{}"
        });
        let old: Trigger = serde_json::from_value(old_payload).unwrap();
        assert_eq!(old.claim_epoch, 0);

        let claimed = Trigger {
            claim_epoch: 42,
            ..old
        };
        let value = serde_json::to_value(&claimed).unwrap();
        assert_eq!(value["claim_epoch"], 42);
        let restored: Trigger = serde_json::from_value(value).unwrap();
        assert_eq!(restored.claim_epoch, 42);
    }

    #[test]
    fn test_trigger_mem_size_at_least_struct_size() {
        let t = Trigger {
            id: 1,
            claim_epoch: 0,
            org: "myorg".to_string(),
            module: TriggerModule::Alert,
            module_key: "key".to_string(),
            next_run_at: 0,
            is_realtime: false,
            is_silenced: false,
            status: TriggerStatus::Waiting,
            start_time: None,
            end_time: None,
            retries: 0,
            data: "{}".to_string(),
        };
        assert!(t.mem_size() >= std::mem::size_of::<Trigger>());
    }

    #[test]
    fn test_scheduled_trigger_data_with_backfill_job_json_roundtrip() {
        let data = ScheduledTriggerData {
            period_end_time: Some(500),
            tolerance: 5,
            last_satisfied_at: None,
            last_outcome: None,
            last_outcome_at: None,
            delivery_silenced_until: None,
            last_notified_level: None,
            notified_destinations: vec![],
            notified_destinations_level: None,
            retrying_delivery: false,
            written_destinations: None,
            chart_id: None,
            #[cfg(feature = "enterprise")]
            siem: None,
            backfill_job: Some(BackfillJob {
                current_position: 42,
                deletion_status: DeletionStatus::Pending,
                deletion_job_ids: vec!["j1".to_string()],
                error: None,
            }),
        };
        let json = data.to_json_string();
        let restored = ScheduledTriggerData::from_json_string(&json).unwrap();
        let bj = restored.backfill_job.unwrap();
        assert_eq!(bj.current_position, 42);
        assert_eq!(bj.deletion_status, DeletionStatus::Pending);
        assert_eq!(bj.deletion_job_ids.len(), 1);
    }

    fn a_run_stamp() -> TriggerRunStamp {
        TriggerRunStamp {
            org: "org-1".to_string(),
            module_key: "alert-1".to_string(),
            status: TriggerStatus::Waiting,
            retries: 0,
            start_time: 2_000,
            end_time: Some(2_500),
            next_run_at: 3_000,
            period_end_time: Some(1_900),
            tolerance: 7,
            last_satisfied_at: Some(2_000),
        }
    }

    #[test]
    fn a_run_stamp_patches_only_the_three_per_run_fields_of_the_job_data() {
        let before = ScheduledTriggerData {
            period_end_time: Some(900),
            tolerance: 3,
            last_satisfied_at: Some(1_000),
            delivery_silenced_until: Some(9_999),
            last_notified_level: Some(2),
            notified_destinations: vec!["slack".to_string()],
            ..Default::default()
        };

        let after = ScheduledTriggerData::from_json_string(
            &a_run_stamp().patch_data(&before.to_json_string()),
        )
        .unwrap();

        assert_eq!(after.period_end_time, Some(1_900));
        assert_eq!(after.tolerance, 7);
        assert_eq!(after.last_satisfied_at, Some(2_000));
        assert_eq!(after.delivery_silenced_until, Some(9_999));
        assert_eq!(after.last_notified_level, Some(2));
        assert_eq!(after.notified_destinations, vec!["slack".to_string()]);
    }

    fn as_json(text: &str) -> json::Value {
        json::from_str(text).unwrap()
    }

    /// The replica must end with the same job data the evaluating region stored.
    #[test]
    fn a_run_stamp_clears_a_field_the_run_cleared() {
        let before = ScheduledTriggerData {
            period_end_time: Some(900),
            last_satisfied_at: Some(1_000),
            ..Default::default()
        };
        let stamp = TriggerRunStamp {
            period_end_time: None,
            last_satisfied_at: None,
            ..a_run_stamp()
        };
        let expected = ScheduledTriggerData {
            tolerance: 7,
            ..Default::default()
        };

        assert_eq!(
            as_json(&stamp.patch_data(&before.to_json_string())),
            as_json(&expected.to_json_string())
        );
    }

    #[test]
    fn a_run_stamp_keeps_job_data_fields_this_build_does_not_know() {
        let after: json::Value =
            json::from_str(&a_run_stamp().patch_data(r#"{"tolerance":3,"from_a_newer_region":1}"#))
                .unwrap();

        assert_eq!(after["from_a_newer_region"], 1);
        assert_eq!(after["tolerance"], 7);
    }

    #[test]
    fn a_run_stamp_on_unreadable_job_data_starts_from_the_default() {
        let expected = ScheduledTriggerData {
            period_end_time: Some(1_900),
            tolerance: 7,
            last_satisfied_at: Some(2_000),
            ..Default::default()
        };

        for unreadable in ["", "not json", r#"{"notified_destinations":"not a list"}"#] {
            assert_eq!(
                as_json(&a_run_stamp().patch_data(unreadable)),
                as_json(&expected.to_json_string())
            );
        }
    }

    /// The payload is a wire format other regions decode, so its field names are pinned.
    #[test]
    fn a_run_stamp_decodes_from_its_wire_form() {
        let wire = r#"{"org":"org-1","module_key":"alert-1","status":"Waiting","retries":0,
            "start_time":2000,"end_time":2500,"next_run_at":3000,"period_end_time":1900,
            "tolerance":7,"last_satisfied_at":2000}"#;

        let decoded: TriggerRunStamp = json::from_str(wire).unwrap();

        assert_eq!(decoded, a_run_stamp());
    }
}
