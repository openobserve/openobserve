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

use serde::{Deserialize, Serialize};

use super::self_reporting::{protected_streams::is_read_protected_stream, usage::is_system_stream};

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
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FactKind {
    RunSummary,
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
    is_system_stream(org_id, stream_name) || is_read_protected_stream(stream_name)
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
        for stream in ["default", "k8s_logs", "o2_app", "_my_logs", "advisor_facts"] {
            assert!(!is_product_owned_stream("acme", stream), "{stream}");
        }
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
        };
        let value = serde_json::to_value(&row).unwrap();
        assert_eq!(value["kind"], "run_summary");
        assert_eq!(value["region"], "us-east");
        assert!(value.get("error").is_none());
    }
}
