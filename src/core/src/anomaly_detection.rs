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

#[cfg(feature = "enterprise")]
mod custom_group_by;
pub mod explore_state;

#[cfg(feature = "enterprise")]
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, RwLock},
    time::{Duration, Instant},
};

use anyhow::Result;
use chrono::Utc;
#[cfg(feature = "enterprise")]
use config::meta::anomaly_detection::{LEGACY_VALUE_COLUMNS, TIMESTAMP_COLUMNS};
use config::{
    meta::{
        folder::{DEFAULT_FOLDER, FolderType},
        stream::StreamType,
        triggers::{ScheduledTriggerData, TriggerModule},
    },
    utils::time::{MIN_ANOMALY_SCHEDULE_SECONDS, now_micros, parse_interval},
};
use db::authz::{remove_ownership, set_ownership};
use infra::{
    db::{get_orm_client_ro, get_orm_client_rw},
    table::anomaly_detection::config as anomaly_config_table,
};
use sea_orm::{IntoActiveModel, Set};
use serde::{Deserialize, Serialize};
use sqlparser::{
    ast::{
        Expr, FunctionArg, FunctionArguments, SelectItem, SetExpr, Statement, visit_expressions,
        visit_statements,
    },
    dialect::PostgreSqlDialect,
    parser::Parser,
};
use svix_ksuid::KsuidLike;
use utoipa::ToSchema;

use crate::common::meta::authz::Authz;

/// G4. Words that name an error subset rather than a population, matched as whole tokens so
/// an unrelated stream cannot be caught by a substring.
const ERROR_VOCABULARY: [&str; 6] = ["error", "errors", "fatal", "critical", "5xx", "50x"];

/// G4. The 5xx band, half-open. 4xx is deliberately outside it: structurally the same fault,
/// but it has legitimate standalone uses and no measured failure behind it.
const SERVER_ERROR_BAND: std::ops::Range<i64> = 500..600;

/// The web form states the same floor through its own i18n key; the two are kept in step by hand.
const WINDOW_FLOOR_RULE: &str =
    "detection_window_seconds must be at least schedule_interval plus histogram_interval";

/// The anomaly search's row limit when the config's bucket count is unknown or smaller.
#[cfg(feature = "enterprise")]
const ANOMALY_SEARCH_SIZE: i64 = 10000;

/// Bounds staleness after an edit on nodes the update-path invalidation cannot reach.
#[cfg(feature = "enterprise")]
const QUERY_METADATA_TTL: Duration = Duration::from_secs(60);

/// Keyed `(org_id, anomaly_id)` so per-tick detection stops PK-reading the meta primary.
#[cfg(feature = "enterprise")]
static QUERY_METADATA_CACHE: LazyLock<RwLock<QueryMetadataCache>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

/// Lowercased aggregations the trainer's `DetectionFunction` can deserialize. A name
/// accepted here but unknown there persists a config that can never train.
const SUPPORTED_DETECTION_FUNCTIONS: [&str; 8] =
    ["count", "avg", "sum", "min", "max", "p50", "p95", "p99"];

/// Lowercased operators the enterprise query builder can express, mirroring its
/// `build_single_filter` arms and the UI's `ANOMALY_FILTER_OPERATORS`. All three must move
/// together: an operator accepted here but unknown there yields an unfiltered query.
const SUPPORTED_FILTER_OPERATORS: [&str; 30] = [
    "=",
    "equals",
    "eq",
    "!=",
    "<>",
    "not_equals",
    "neq",
    ">=",
    "<=",
    ">",
    "<",
    "contains",
    "not contains",
    "not_contains",
    "starts with",
    "starts_with",
    "ends with",
    "ends_with",
    "is null",
    "is_null",
    "is not null",
    "is_not_null",
    "in",
    "not in",
    "not_in",
    "str_match",
    "str_match_ignore_case",
    "match_all",
    "re_match",
    "re_not_match",
];

/// The trainer fetches at least 21 days; 28 adds a spare week.
const DEFAULT_TRAINING_WINDOW_DAYS: i32 = 28;
const RECOVERY_RETRY_DELAY: Duration = Duration::from_secs(60);

/// Stored only because the `rcf_*` columns are NOT NULL; nothing reads them since the band model.
const LEGACY_RCF_NUM_TREES: i32 = 100;
const LEGACY_RCF_TREE_SIZE: i32 = 256;
const LEGACY_RCF_SHINGLE_SIZE: i32 = 4;

/// The manual band half-width bounds in sigmas, mirrored by the UI schema.
const BAND_WIDTH_RANGE: std::ops::RangeInclusive<f64> = 1.0..=10.0;

/// The values the delivery gate's `AlertDirection::from_column` names; NULL also means both.
const ALERT_DIRECTIONS: [&str; 3] = ["both", "above", "below"];

/// Each window bucket is re-fetched as look-back on every run, so the window is capped in time.
const MAX_ALERT_WINDOW_SECONDS: i64 = 86_400;
/// Enterprise clamps stored rows to these same limits, so a row over them cannot exhaust memory.
const MAX_DETECTION_WINDOW_BUCKETS: i64 = 100_000;
/// Higher than detection because the default 28 day window at 1 second must stay valid.
const MAX_TRAINING_WINDOW_BUCKETS: i64 = 3_000_000;

/// Longest destination response body kept in the alert-history error column.
#[cfg(feature = "enterprise")]
const REJECTION_BODY_MAX_CHARS: usize = 512;

/// Slack drops a button whose URL is longer, so every explore link is held to it in full.
#[cfg(feature = "enterprise")]
const MAX_LINK_URL_LEN: usize = 3000;

#[cfg(feature = "enterprise")]
const UNFILTERED_LINK_LABEL: &str = "View stream around the window (detector filter not applied)";

#[cfg(feature = "enterprise")]
const DETAIL_LINK_LABEL: &str = "Open anomaly";

/// A custom SQL that already selects one of these opens unchanged, so no column is shadowed.
#[cfg(feature = "enterprise")]
const LOGS_BAND_COLUMNS: [&str; 3] = ["min_value", "max_value", "expected_value"];

/// The P1.11 save-time error; `{expr}` is the GROUP BY key that is not the time bucket.
#[cfg(feature = "enterprise")]
const SECOND_GROUP_KEY_ERROR: &str = "Anomaly detection reads one value per time bucket. Remove \
                                      '{expr}' from GROUP BY, or use a filter for one value.";
/// `GROUP BY ALL` names no key to remove, so its error names the bucket to group by instead.
#[cfg(feature = "enterprise")]
const GROUP_BY_ALL_ERROR: &str = "Anomaly detection reads one value per time bucket. Replace GROUP BY ALL with GROUP BY {bucket}.";

#[cfg(feature = "enterprise")]
type QueryMetadataCache = HashMap<(String, String), (QueryMetadata, Instant)>;

/// The config facts one run's search reads, cached under one TTL.
#[cfg(feature = "enterprise")]
#[derive(Clone, Debug, Default, PartialEq)]
struct QueryMetadata {
    histogram_interval: String,
    value_column: Option<String>,
}

#[cfg(feature = "enterprise")]
impl QueryMetadata {
    fn from_model(model: &infra::table::entity::anomaly_detection_config::Model) -> Self {
        Self {
            histogram_interval: model.histogram_interval.clone(),
            value_column: declared_value_column(&model.query_mode, &model.detection_function),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct CreateAnomalyConfigRequest {
    pub name: String,
    pub description: Option<String>,
    /// The stream the detector reads. Required in filters mode. In custom_sql mode it can be
    /// left blank when the SQL reads exactly one stream, which then names it.
    pub stream_name: String,
    pub stream_type: String,
    pub query_mode: String,
    pub filters: Option<serde_json::Value>,
    pub custom_sql: Option<String>,
    pub detection_function: String,
    pub detection_function_field: Option<String>,
    pub histogram_interval: String,
    /// At least 1 minute; a stored row below it runs every minute.
    pub schedule_interval: String,
    /// At most 100,000 histogram buckets; a stored row over the limit runs clamped to it.
    pub detection_window_seconds: i64,
    /// At most 3,000,000 histogram buckets; a stored row over the limit trains clamped to it.
    pub training_window_days: Option<i32>,
    pub retrain_interval_days: Option<i32>,
    /// Legacy, read back as `threshold` for read-modify-write; k trains at p99, within 3 to 6.
    #[serde(
        default,
        alias = "threshold",
        deserialize_with = "config::meta::slo::lenient_f64::deserialize_opt"
    )]
    pub percentile: Option<f64>,
    /// Delivered-alert budget per day; mutually exclusive with `percentile` in one request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_budget_per_day: Option<f64>,
    /// Accepted and stored, but ignored by the band model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(deprecated)]
    pub level_half_width_seconds: Option<i64>,
    #[schema(deprecated)]
    pub rcf_num_trees: Option<i32>,
    #[schema(deprecated)]
    pub rcf_tree_size: Option<i32>,
    #[schema(deprecated)]
    pub rcf_shingle_size: Option<i32>,
    /// Manual band half-width k in sigmas, 1 to 10; absent uses the trained k (3 to 6).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub band_width: Option<f64>,
    /// `both`, `above` or `below`; absent means both.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_direction: Option<String>,
    /// Window-share length in buckets, at least 1 and at most 24h of buckets; absent means 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_window_buckets: Option<i32>,
    /// Percent of the window out of band that fires; absent means 100.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_window_fire_pct: Option<f64>,
    /// Percent of the window out of band below which it recovers; absent means the fire percent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_window_recover_pct: Option<f64>,
    pub alert_enabled: Option<bool>,
    #[serde(default)]
    pub alert_destinations: Vec<String>,
    /// Template override for this config's messages; absent, null or "" uses the destination's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    pub enabled: Option<bool>,
    pub folder_id: Option<String>,
    pub owner: Option<String>,
    /// Triage priority P1..P5 (Feature 2, PT-1). Anomaly configs appear in the
    /// same alert list as scheduled/realtime alerts, so they carry the same
    /// metadata. Absent = unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<u8>, example = 3)]
    pub priority: Option<config::meta::alerts::priority::AlertPriority>,
    /// Selection tags (PT-6), normalized and validated on save exactly as for
    /// alerts — one `normalize_tags` serves both.
    #[serde(default)]
    pub tags: Vec<String>,
}

/// Deserializer that keeps "absent" and "explicit null" apart for a
/// `Option<Option<T>>` field.
///
/// Serde's default collapses both to `None`: a plain `Option<Option<T>>`
/// deserializes `null` to the OUTER `None`, so "clear this value" becomes
/// indistinguishable from "field not supplied". That silently made priority
/// unclearable through the direct anomaly endpoint; this restores the
/// distinction (`null` -> `Some(None)`).
fn double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: serde::Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    serde::Deserialize::deserialize(deserializer).map(Some)
}

/// A new `query_mode`, `filters`, `custom_sql`, `detection_function` or `histogram_interval`
/// resets the model, and detection pauses until retraining ends; an unchanged value does not.
#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema)]
pub struct UpdateAnomalyConfigRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub query_mode: Option<String>,
    pub filters: Option<serde_json::Value>,
    pub custom_sql: Option<String>,
    pub detection_function: Option<String>,
    pub detection_function_field: Option<String>,
    pub histogram_interval: Option<String>,
    /// At least 1 minute; a stored row below it runs every minute.
    pub schedule_interval: Option<String>,
    /// At most 100,000 histogram buckets; a stored row over the limit runs clamped to it.
    pub detection_window_seconds: Option<i64>,
    /// At most 3,000,000 histogram buckets; a stored row over the limit trains clamped to it.
    pub training_window_days: Option<i32>,
    /// Legacy, read back as `threshold` for read-modify-write; k trains at p99, within 3 to 6.
    #[serde(
        default,
        alias = "threshold",
        deserialize_with = "config::meta::slo::lenient_f64::deserialize_opt"
    )]
    pub percentile: Option<f64>,
    /// Double-option like `priority`: `None` leaves the stored budget, `Some(None)` clears it
    /// (back to the trained k), `Some(Some(b))` sets it. A plain Option could never clear.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<f64>)]
    pub alert_budget_per_day: Option<Option<f64>>,
    /// Accepted and stored, but ignored by the band model.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<i64>, deprecated)]
    pub level_half_width_seconds: Option<Option<i64>>,
    /// Double-option like the budget: `null` clears back to the trained k.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<f64>)]
    pub band_width: Option<Option<f64>>,
    /// `both`, `above` or `below`; `null` clears to both.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub alert_direction: Option<Option<String>>,
    /// Window-share length in buckets, at least 1 and at most 24h of buckets; `null` clears to 1.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<i32>)]
    pub alert_window_buckets: Option<Option<i32>>,
    /// Percent of the window out of band that fires; `null` clears to 100.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<f64>)]
    pub alert_window_fire_pct: Option<Option<f64>>,
    /// Out-of-band percent below which the window recovers; `null` clears to the fire percent.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<f64>)]
    pub alert_window_recover_pct: Option<Option<f64>>,
    pub retrain_interval_days: Option<i32>,
    pub alert_enabled: Option<bool>,
    pub alert_destinations: Option<Vec<String>>,
    /// Absent leaves the stored override; null or "" clears it.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<String>)]
    pub template: Option<Option<String>>,
    pub enabled: Option<bool>,
    pub folder_id: Option<String>,
    pub owner: Option<String>,
    /// Double-option so "absent" and "explicit null" stay distinguishable
    /// (same shape as `TimedAnnotationUpdate::end_time`):
    ///   * `None`             — field not supplied, leave the stored value
    ///   * `Some(None)`       — clear the priority
    ///   * `Some(Some(p))`    — set it
    ///
    /// A plain `Option` cannot express "clear", which made priority the only
    /// field on an anomaly config that could be set but never unset — and
    /// inconsistent with alerts, where clearing works.
    #[serde(
        default,
        deserialize_with = "double_option",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(value_type = Option<u8>, example = 3)]
    pub priority: Option<Option<config::meta::alerts::priority::AlertPriority>>,
    /// `None` leaves stored tags untouched; `Some(vec![])` clears them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
}

/// The alert values that an anomaly link carries for the banner of the page it opens.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AnomalyLinkSnapshot {
    /// The unpadded anomaly window.
    pub start_us: i64,
    pub end_us: i64,
    /// "value", "absence" or "partial_drop".
    pub kind: String,
    /// Such as "count(*) per 15 min".
    pub measure: String,
    pub actual: Option<f64>,
    pub lower: Option<f64>,
    pub upper: Option<f64>,
    /// The baseline of a partial drop, which has no range.
    pub expected: Option<f64>,
}

/// One explore link; `url` is empty when the detector has no stream to open.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AnomalyExploreLink {
    pub url: String,
    pub label: String,
    /// "logs", "traces" or "metrics".
    pub target: String,
    pub filter_applied: bool,
}

/// The page an explore link opens, chosen by the detector's stream type.
#[cfg(feature = "enterprise")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExplorePage {
    Logs,
    Traces,
    Metrics,
}

#[cfg(feature = "enterprise")]
impl ExplorePage {
    fn of(stream_type: &str) -> Self {
        match stream_type {
            "traces" => Self::Traces,
            "metrics" => Self::Metrics,
            _ => Self::Logs,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Logs => "logs",
            Self::Traces => "traces",
            Self::Metrics => "metrics",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Logs => "View logs",
            Self::Traces => "View traces",
            Self::Metrics => "View metrics",
        }
    }

    /// Logs drops its raw-rows switch before the banner values; the others start at the values.
    fn link_steps(self) -> &'static [LinkStep] {
        const fn step(rung: LinkRung, values: bool, alt_query: bool) -> LinkStep {
            LinkStep {
                rung,
                values,
                alt_query,
            }
        }
        const LOGS: [LinkStep; 4] = [
            step(LinkRung::Filtered, true, true),
            step(LinkRung::Filtered, true, false),
            step(LinkRung::Filtered, false, false),
            step(LinkRung::Unfiltered, false, false),
        ];
        const OTHERS: [LinkStep; 4] = [
            step(LinkRung::Filtered, true, false),
            step(LinkRung::Filtered, false, false),
            step(LinkRung::Unfiltered, false, false),
            step(LinkRung::StreamOnly, false, false),
        ];
        match self {
            Self::Logs => &LOGS,
            Self::Traces | Self::Metrics => &OTHERS,
        }
    }
}

/// How much of the detector a link carries; the next rung is tried while the URL is too long.
#[cfg(feature = "enterprise")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LinkRung {
    Filtered,
    Unfiltered,
    StreamOnly,
}

/// One try of the length check: the rung, whether the banner values go, and the raw-rows query.
#[cfg(feature = "enterprise")]
#[derive(Debug, Clone, Copy)]
struct LinkStep {
    rung: LinkRung,
    values: bool,
    alt_query: bool,
}

/// The fixed inputs of one explore link, shared by every rung.
#[cfg(feature = "enterprise")]
struct ExploreLinkRequest<'a> {
    base: url::Url,
    org_id: &'a str,
    anomaly_id: &'a str,
    stream_type: &'a str,
    page: ExplorePage,
    target: &'a o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget,
    window_end_us: i64,
    /// The Logs band columns, from the full snapshot so they stay when the values go.
    band: Vec<(&'static str, String)>,
}

/// The query pairs of one rung and whether they apply the detector filter.
#[cfg(feature = "enterprise")]
type RungPairs = (Vec<(&'static str, String)>, bool);

/// The Metrics page query and the result columns its line chart plots.
#[cfg(feature = "enterprise")]
struct MetricsChart {
    sql: String,
    x: String,
    y: String,
    filter_applied: bool,
}

/// The band and delivery settings as they stand after a request, so one rule set serves both paths.
struct BandSettings<'a> {
    band_width: Option<f64>,
    alert_direction: Option<&'a str>,
    alert_window_buckets: Option<i32>,
    alert_window_fire_pct: Option<f64>,
    alert_window_recover_pct: Option<f64>,
    histogram_interval: &'a str,
}

/// Resolve a folder name (e.g. "default") to the PK stored in `folders.id`.
///
/// Anomaly detection configs store the same FK as the alerts table — the KSUID primary
/// key of the folder row, NOT the human-readable name.  This helper performs that
/// lookup and is called whenever we write a folder_id value to the DB.
///
/// If the name is "default" and the folder does not yet exist it is auto-created,
/// matching the behaviour of `alert::create` which calls `create_default_alerts_folder`.
async fn resolve_folder_pk(org_id: &str, name: &str) -> Option<String> {
    let pk = infra::table::folders::get_pk_by_name(org_id, name, FolderType::Alerts)
        .await
        .ok()
        .flatten();

    if pk.is_some() {
        return pk;
    }

    // Auto-create the default Alerts folder on first use, same as alert::create does.
    if name == DEFAULT_FOLDER
        && crate::folders::ensure_default_folder(org_id, FolderType::Alerts)
            .await
            .is_ok()
    {
        return infra::table::folders::get_pk_by_name(org_id, name, FolderType::Alerts)
            .await
            .ok()
            .flatten();
    }

    None
}

/// Translate a stored folder PK back to the user-visible name for API responses.
/// Falls back to "default" if the PK cannot be resolved (e.g. folder was deleted).
async fn pk_to_name(pk: Option<&str>) -> String {
    match pk {
        None => "default".to_string(),
        Some(pk) => infra::table::folders::get_name_by_pk(pk)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| "default".to_string()),
    }
}

/// Convert an integer status code to its human-readable string label.
/// This is applied when serializing configs to API responses so the UI
/// continues to receive "waiting"/"ready"/"training"/"failed"/"disabled", plus the
/// data-readiness labels "waiting_for_data"/"not_applicable".
fn status_label(status: i32) -> &'static str {
    o2_enterprise::enterprise::anomaly_detection::types::Status::label(status)
}

/// Enrich a raw serde_json model Value with a `status` string field mapped
/// from the integer `status` column.
fn model_to_api_json(mut val: serde_json::Value) -> serde_json::Value {
    if let Some(obj) = val.as_object_mut()
        && let Some(s) = obj.get("status").and_then(|v| v.as_i64())
    {
        obj.insert(
            "status".to_string(),
            serde_json::Value::String(status_label(s as i32).to_string()),
        );
    }
    add_notice_class(&mut val);
    val
}

/// §4.8: the UI keys on this class, never on the enterprise notice text riding `last_error`.
fn add_notice_class(val: &mut serde_json::Value) {
    let Some(obj) = val.as_object_mut() else {
        return;
    };
    let class = obj
        .get("last_error")
        .and_then(|v| v.as_str())
        .and_then(o2_enterprise::enterprise::anomaly_detection::scheduler::notice_class);
    obj.insert(
        "notice_class".to_string(),
        class.map_or(serde_json::Value::Null, |c| {
            serde_json::Value::String(c.to_string())
        }),
    );
}

/// Merge the run state the scheduler recorded on the trigger into a config row.
///
/// These key names are the contract `anomaly_config_to_list_item` reads; the
/// alert list has no other source for an anomaly's outcome.
fn merge_trigger_run_state(obj: &mut serde_json::Map<String, serde_json::Value>, data: &str) {
    let Ok(td) = ScheduledTriggerData::from_json_string(data) else {
        return;
    };
    if let Some(sat) = td.last_satisfied_at {
        obj.insert(
            "last_anomaly_detected_at".to_string(),
            serde_json::Value::Number(sat.into()),
        );
    }
    if let Some(outcome) = td.last_outcome {
        obj.insert(
            "last_outcome".to_string(),
            serde_json::Value::String(outcome),
        );
    }
    if let Some(at) = td.last_outcome_at {
        obj.insert(
            "last_outcome_at".to_string(),
            serde_json::Value::Number(at.into()),
        );
    }
}

/// The span the in-force model trained on, best-effort: the config row stores only its version.
async fn training_data_span(
    db: &sea_orm::DatabaseConnection,
    config: &infra::table::entity::anomaly_detection_config::Model,
) -> Option<(i64, i64)> {
    if config.current_model_version <= 0 {
        return None;
    }
    let rows = infra::table::anomaly_detection::models::list_by_anomaly_id_desc(
        db,
        &config.anomaly_id,
    )
    .await
    .inspect_err(|e| {
        log::warn!(
            "[anomaly_detection {}] failed to read the model rows for the training span: {e}",
            config.anomaly_id
        )
    })
    .ok()?;
    rows.into_iter()
        .find(|row| row.version == config.current_model_version)
        .map(|row| (row.training_start_time, row.training_end_time))
}

/// List all anomaly detection configurations for an organization.
///
/// Mirrors the alerts list pattern: enriches each config with live trigger state
/// from `scheduled_jobs` so the UI gets accurate timestamps without relying on
/// the config table columns that may lag behind:
///   - `last_detection_run`  ← `trigger.start_time` (set by OSS scheduler pull SQL at the moment
///     Waiting→Processing, i.e. the actual trigger-fired wall-clock time)
///   - `last_anomaly_detected_at` ← `ScheduledTriggerData.last_satisfied_at` stored in
///     `trigger.data` JSON by the handler when `anomaly_count > 0`
pub async fn list_configs(
    org_id: &str,
    folder_name: Option<&str>,
    name_substring: Option<&str>,
) -> Result<Vec<serde_json::Value>> {
    let db = get_orm_client_rw().await;

    let configs = anomaly_config_table::list_by_org(db, org_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    // Build a map of anomaly_id → trigger for O(1) lookups.
    let trigger_map: std::collections::HashMap<String, _> =
        crate::db::scheduler::list_by_org(org_id, Some(TriggerModule::AnomalyDetection))
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|t| (t.module_key.clone(), t))
            .collect();

    // Resolve the folder name filter to a PK so we can filter the in-memory list.
    // (Storing PKs in the DB means we must compare against the PK, not the name.)
    let folder_pk_filter: Option<String> = if let Some(name) = folder_name {
        infra::table::folders::get_pk_by_name(
            org_id,
            name,
            config::meta::folder::FolderType::Alerts,
        )
        .await
        .ok()
        .flatten()
    } else {
        None
    };

    // Filter by folder if a name was provided. When the PK lookup returns None
    // (folder not found), no configs should match — return empty.
    let configs: Vec<_> = if folder_name.is_some() {
        match &folder_pk_filter {
            Some(pk) => configs.into_iter().filter(|m| m.folder_id == *pk).collect(),
            None => vec![],
        }
    } else {
        configs
    };

    // Filter by name substring (case-insensitive) when provided.
    let configs: Vec<_> = if let Some(substr) = name_substring.filter(|s| !s.is_empty()) {
        let lower = substr.to_lowercase();
        configs
            .into_iter()
            .filter(|m| m.name.to_lowercase().contains(&lower))
            .collect()
    } else {
        configs
    };

    // Collect unique folder PKs so we can batch-resolve them to name + display name.
    let unique_pks: std::collections::HashSet<String> =
        configs.iter().map(|m| m.folder_id.clone()).collect();
    // pk → (name, display_name)
    let mut pk_to_folder_map: std::collections::HashMap<String, (String, String)> =
        std::collections::HashMap::new();
    for pk in unique_pks {
        if let Ok(Some(info)) = infra::table::folders::get_name_and_display_name_by_pk(&pk).await {
            pk_to_folder_map.insert(pk, info);
        }
    }

    let result: Vec<serde_json::Value> = configs
        .into_iter()
        .map(|model| {
            let anomaly_id = model.anomaly_id.clone();
            let (folder_name, folder_display_name) = pk_to_folder_map
                .get(&model.folder_id)
                .cloned()
                .unwrap_or_else(|| ("default".to_string(), String::new()));
            let mut val = model_to_api_json(serde_json::to_value(model).unwrap_or_default());
            // Replace stored PK with the user-visible name and add display name.
            if let Some(obj) = val.as_object_mut() {
                obj.insert(
                    "folder_id".to_string(),
                    serde_json::Value::String(folder_name),
                );
                obj.insert(
                    "folder_name".to_string(),
                    serde_json::Value::String(folder_display_name),
                );
            }
            if let Some(obj) = val.as_object_mut()
                && let Some(trigger) = trigger_map.get(&anomaly_id)
            {
                // last_detection_run: use trigger.start_time (last time trigger fired)
                // falling back to whatever is already in the config column.
                if let Some(start_time) = trigger.start_time {
                    obj.insert(
                        "last_detection_run".to_string(),
                        serde_json::Value::Number(start_time.into()),
                    );
                }
                merge_trigger_run_state(obj, &trigger.data);
            }
            val
        })
        .collect();

    Ok(result)
}

/// Get a specific anomaly detection configuration
pub async fn get_config(org_id: &str, anomaly_id: &str) -> Result<Option<serde_json::Value>> {
    let db = get_orm_client_rw().await;

    let config = anomaly_config_table::get_by_id(db, org_id, anomaly_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    match config {
        None => Ok(None),
        Some(model) => {
            let name = pk_to_name(Some(&model.folder_id)).await;
            let (training_start, training_end) = training_data_span(db, &model).await.unzip();
            let mut val = model_to_api_json(serde_json::to_value(model).unwrap_or_default());
            if let Some(obj) = val.as_object_mut() {
                obj.insert("folder_id".to_string(), serde_json::Value::String(name));
                obj.insert(
                    "training_data_start_us".to_string(),
                    serde_json::Value::from(training_start),
                );
                obj.insert(
                    "training_data_end_us".to_string(),
                    serde_json::Value::from(training_end),
                );
            }
            Ok(Some(val))
        }
    }
}

/// Create a new anomaly detection configuration
pub async fn create_config(
    org_id: &str,
    mut req: CreateAnomalyConfigRequest,
) -> Result<serde_json::Value> {
    let normalized_tags = checked_create_body(&mut req)?;
    #[cfg(feature = "enterprise")]
    checked_create_group_by(org_id, &req).await?;
    let template = checked_template(org_id, req.template.as_deref()).await?;
    checked_destinations(org_id, &req.alert_destinations).await?;

    let db = get_orm_client_rw().await;

    let anomaly_id = svix_ksuid::Ksuid::new(None, None).to_string();
    let now_us = Utc::now().timestamp_micros();

    // Resolve the folder name to the FK (folders.id PK), consistent with the alerts table.
    let folder_name = create_folder_name(&req);
    let folder_pk = folder_pk(org_id, folder_name).await?;

    let resolved_threshold = clamped_threshold(req.percentile.unwrap_or(DEFAULT_PERCENTILE));

    use infra::table::entity::anomaly_detection_config::Model as ConfigModel;
    let new_config = ConfigModel {
        anomaly_id: anomaly_id.clone(),
        org_id: org_id.to_string(),
        stream_name: req.stream_name.clone(),
        stream_type: req.stream_type.clone(),
        enabled: req.enabled.unwrap_or(true),
        name: req.name.clone(),
        description: req.description.clone(),
        query_mode: req.query_mode.clone(),
        filters: req.filters.clone(),
        custom_sql: req.custom_sql.clone(),
        detection_function: combine_detection_fn(
            &req.detection_function,
            req.detection_function_field.as_deref(),
        ),
        histogram_interval: req.histogram_interval.clone(),
        schedule_interval: req.schedule_interval.clone(),
        detection_window_seconds: req.detection_window_seconds,
        training_window_days: resolved_training_window_days(req.training_window_days),
        retrain_interval_days: req.retrain_interval_days.unwrap_or(7),
        threshold: resolved_threshold,
        alert_budget_per_day: req.alert_budget_per_day,
        is_trained: false,
        training_started_at: None,
        training_completed_at: None,
        last_error: None,
        last_processed_timestamp: None,
        current_model_version: 0,
        level_half_width_seconds: req.level_half_width_seconds,
        band_width: req.band_width,
        alert_direction: req.alert_direction.clone(),
        alert_window_buckets: req.alert_window_buckets,
        alert_window_fire_pct: req.alert_window_fire_pct,
        alert_window_recover_pct: req.alert_window_recover_pct,
        band_grouping: None,
        band_k: None,
        // NOT NULL but unread since the band model; absent values keep the legacy defaults.
        rcf_num_trees: req.rcf_num_trees.unwrap_or(LEGACY_RCF_NUM_TREES),
        rcf_tree_size: req.rcf_tree_size.unwrap_or(LEGACY_RCF_TREE_SIZE),
        rcf_shingle_size: req.rcf_shingle_size.unwrap_or(LEGACY_RCF_SHINGLE_SIZE),
        alert_enabled: req.alert_enabled.unwrap_or(true),
        alert_destinations: Some(
            serde_json::to_value(&req.alert_destinations).unwrap_or(serde_json::json!([])),
        ),
        folder_id: folder_pk,
        owner: req.owner.clone(),
        // Feature 2. Tags are NORMALIZED here, not merely validated, so the
        // stored form matches what the alerts table stores and one filter
        // compares like with like. NULL rather than 0/[] when unset, so an
        // existing config's row is unchanged.
        priority: req.priority.map(|p| p.to_i32()),
        tags: if normalized_tags.is_empty() {
            None
        } else {
            Some(serde_json::json!(normalized_tags))
        },
        status: 0i32, // 0 = waiting
        retries: 0,
        last_failed_at: None,
        last_alert_fired_at: None,
        last_recovery_notified_at: None,
        template,
        detection_lease_us: None,
        last_updated: now_us,
        // NOT NULL legacy column; `band_grouping` is what training reports now.
        seasonality: "none".to_string(),
        created_at: now_us,
        updated_at: now_us,
    };

    #[cfg(feature = "enterprise")]
    let created_enabled = new_config.enabled;
    let result = anomaly_config_table::create(db, new_config)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    set_ownership(
        org_id,
        "alerts",
        Authz {
            obj_id: result.anomaly_id.clone(),
            parent_type: "alert_folders".to_owned(),
            parent: folder_name.to_owned(),
        },
    )
    .await;

    // Broadcast config creation to all super cluster regions for API-read consistency.
    #[cfg(feature = "enterprise")]
    if o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        && !config::get_config().common.local_mode
        && let Err(e) =
            o2_enterprise::enterprise::super_cluster::queue::anomaly_config_create(result.clone())
                .await
    {
        log::warn!(
            "[anomaly_detection {}] failed to broadcast ConfigCreate to super cluster: {e}",
            result.anomaly_id
        );
    }

    let folder_name_owned = folder_name.to_string();

    // Register a detection trigger in the shared scheduler so it is driven by the
    // same infrastructure as alerts.  The handler will check `is_trained` and skip
    // until training is complete.
    {
        let trigger = crate::db::scheduler::Trigger {
            org: org_id.to_string(),
            module: TriggerModule::AnomalyDetection,
            module_key: anomaly_id.clone(),
            next_run_at: now_micros(),
            is_realtime: false,
            is_silenced: false,
            ..Default::default()
        };
        if let Err(e) = crate::db::scheduler::push(trigger).await {
            log::warn!("[anomaly_detection {anomaly_id}] failed to push detection trigger: {e}");
        }
    }

    // Immediately kick off training in the background rather than waiting up to
    // `training_check_interval_seconds` (default 1h) for the scheduler tick.
    #[cfg(feature = "enterprise")]
    if initial_training_allowed(
        created_enabled,
        o2_enterprise::enterprise::common::config::get_config()
            .anomaly_detection
            .disabled,
    ) {
        let anomaly_id_for_training = anomaly_id.clone();
        tokio::spawn(async move {
            let started =
                o2_enterprise::enterprise::anomaly_detection::scheduler::trigger_training(
                    &anomaly_id_for_training,
                )
                .await;
            if let Some(e) = initial_training_error(started) {
                log::error!(
                    "[anomaly_detection {}] failed to trigger initial training on create: {}",
                    anomaly_id_for_training,
                    e
                );
            }
        });
    }

    let mut val = serde_json::to_value(result)?;
    // §4.8: this path bypasses model_to_api_json, so the class is added here too.
    add_notice_class(&mut val);
    if let Some(obj) = val.as_object_mut() {
        obj.insert(
            "folder_id".to_string(),
            serde_json::Value::String(folder_name_owned),
        );
    }
    Ok(val)
}

/// Runs [`create_config`]'s checks on a copy without writing, so a caller can answer them first.
pub async fn check_create_config(org_id: &str, req: &CreateAnomalyConfigRequest) -> Result<()> {
    let mut req = req.clone();
    checked_create_body(&mut req)?;
    #[cfg(feature = "enterprise")]
    checked_create_group_by(org_id, &req).await?;
    checked_template(org_id, req.template.as_deref()).await?;
    checked_destinations(org_id, &req.alert_destinations).await?;
    folder_pk(org_id, create_folder_name(&req))
        .await
        .map(|_| ())
}

/// Runs [`update_config`]'s checks on a copy without writing, so a caller can answer them first.
pub async fn check_update_config(
    org_id: &str,
    anomaly_id: &str,
    req: &UpdateAnomalyConfigRequest,
) -> Result<()> {
    let existing = config_to_update(get_orm_client_rw().await, org_id, anomaly_id).await?;
    let mut req = req.clone();
    checked_update_body(&mut req, &existing)?;
    #[cfg(feature = "enterprise")]
    checked_update_group_by(org_id, &req, &existing).await?;
    if let Some(template) = &req.template {
        checked_template(org_id, template.as_deref()).await?;
    }
    if let Some(destinations) = &req.alert_destinations {
        checked_destinations(org_id, destinations).await?;
    }
    if let Some(folder) = req.folder_id.as_deref() {
        folder_pk(org_id, folder).await?;
    }
    if let Some(tags) = req.tags.as_deref() {
        config::meta::alerts::tags::normalize_tags(tags).map_err(anyhow::Error::new)?;
    }
    Ok(())
}

/// Update an existing anomaly detection configuration; see [`UpdateAnomalyConfigRequest`] for
/// the edits that reset the model.
pub async fn update_config(
    org_id: &str,
    anomaly_id: &str,
    mut req: UpdateAnomalyConfigRequest,
) -> Result<serde_json::Value> {
    let db = get_orm_client_rw().await;

    // Fetch existing config — into_active_model() on a DB-fetched model sets the PK as
    // Unchanged, which is required for SeaORM to generate UPDATE … WHERE anomaly_id = ?
    let existing = config_to_update(db, org_id, anomaly_id).await?;
    checked_update_body(&mut req, &existing)?;
    #[cfg(feature = "enterprise")]
    checked_update_group_by(org_id, &req, &existing).await?;

    let shape_changed = model_shape_changed(&existing, &req);
    let previous = existing.clone();
    // Only a field that could plausibly fix a failure clears the backoff, so that a bulk
    // folder move or tag edit cannot reset the counter on dozens of configs at once.
    let mut retryable_change = false;

    let mut active_model = existing.into_active_model();

    // Update only provided fields
    // Track whether we need to push a trigger after the DB save (see below).
    let mut push_trigger_after_save = false;
    // Track whether we need to reset (delete + push) an existing trigger after save.
    // Used when schedule_interval changes so next_run_at reflects the new cadence.
    let mut reset_trigger_after_save = false;
    if let Some(enabled) = req.enabled {
        active_model.enabled = Set(enabled);

        if enabled {
            // Defer the push until after active_model.update() so the scheduler
            // always reads enabled=true from the DB when it picks up the trigger.
            // If push() ran before the DB save the scheduler could load enabled=false,
            // hit the skip path, and delay the next run by 60 s.
            push_trigger_after_save = true;
        } else {
            // Do NOT delete the trigger on disable — the scheduler handler already
            // skips and reschedules disabled configs (see handlers.rs). Keeping the
            // trigger row preserves last_detection_run (trigger.start_time) and
            // last_anomaly_detected_at (trigger.data.last_satisfied_at) so they
            // remain visible in the UI after a pause + refresh.
        }
    }
    if let Some(name) = req.name {
        active_model.name = Set(name);
    }
    if let Some(description) = req.description {
        active_model.description = Set(Some(description));
    }
    if let Some(query_mode) = req.query_mode {
        // Clear the opposing field so the DB doesn't hold stale data from the
        // previous mode. query_builder selects the path based on query_mode alone,
        // but stale fields in the DB are confusing when inspecting records.
        match query_mode.as_str() {
            "custom_sql" => {
                active_model.filters = Set(None);
            }
            "filters" => {
                active_model.custom_sql = Set(None);
            }
            _ => {}
        }
        retryable_change |= previous.query_mode != query_mode;
        active_model.query_mode = Set(query_mode);
    }
    if let Some(filters) = normalize_request_filters(req.filters).map_err(validation_error)? {
        // Compared as rows so NULL, `{}` and `[]` all read as the same "no filters".
        let rows = |v: Option<&serde_json::Value>| {
            v.and_then(|v| v.as_array()).cloned().unwrap_or_default()
        };
        retryable_change |= rows(previous.filters.as_ref()) != rows(Some(&filters));
        active_model.filters = Set(Some(filters));
    }
    // A row saved before the create gate existed carries no stream. The next edit repairs it
    // from the SQL it will run, so the row stops reaching the UI with a blank stream.
    if let Some(stream_name) = repaired_stream_name(
        &previous.stream_name,
        &previous.stream_type,
        previous.custom_sql.as_deref(),
        req.custom_sql.as_deref(),
    ) {
        active_model.stream_name = Set(stream_name);
    }
    if let Some(custom_sql) = req.custom_sql {
        retryable_change |= previous.custom_sql.as_deref() != Some(custom_sql.as_str());
        active_model.custom_sql = Set(Some(custom_sql));
    }
    if let Some(detection_function) = req.detection_function {
        let combined =
            combine_detection_fn(&detection_function, req.detection_function_field.as_deref());
        retryable_change |= previous.detection_function != combined;
        active_model.detection_function = Set(combined);
    }
    if let Some(histogram_interval) = req.histogram_interval {
        if previous.histogram_interval != histogram_interval {
            retryable_change = true;
            // §4.2: the edit redefines the grid, so judgment restarts — cursor and watermark.
            active_model.last_processed_timestamp = Set(None);
            if let Err(e) =
                o2_enterprise::enterprise::anomaly_detection::storage::delete_graded_until_blob(
                    org_id, anomaly_id,
                )
                .await
            {
                log::warn!(
                    "[anomaly_detection {anomaly_id}] failed to clear the grading watermark on an interval edit: {e}"
                );
            }
        }
        active_model.histogram_interval = Set(histogram_interval);
    }
    if let Some(schedule_interval) = req.schedule_interval {
        active_model.schedule_interval = Set(schedule_interval);
        // Interval changed — reset the trigger so the new cadence takes effect
        // immediately rather than waiting for the old next_run_at to expire.
        reset_trigger_after_save = true;
    }
    if let Some(detection_window_seconds) = req.detection_window_seconds {
        active_model.detection_window_seconds = Set(detection_window_seconds);
    }
    if let Some(percentile) = req.percentile {
        active_model.threshold = Set(clamped_threshold(percentile));
    }
    if let Some(budget) = req.alert_budget_per_day {
        active_model.alert_budget_per_day = Set(budget);
    }
    if let Some(training_window_days) = req.training_window_days {
        let clamped = training_window_days.max(1);
        retryable_change |= previous.training_window_days != clamped;
        active_model.training_window_days = Set(clamped);
    }
    if let Some(half_width) = req.level_half_width_seconds {
        active_model.level_half_width_seconds = Set(half_width);
    }
    // Read live by detection and delivery, so none of these needs a retrain or a recompute.
    if let Some(band_width) = req.band_width {
        active_model.band_width = Set(band_width);
    }
    if let Some(direction) = req.alert_direction {
        active_model.alert_direction = Set(direction);
    }
    if let Some(buckets) = req.alert_window_buckets {
        active_model.alert_window_buckets = Set(buckets);
    }
    if let Some(fire_pct) = req.alert_window_fire_pct {
        active_model.alert_window_fire_pct = Set(fire_pct);
    }
    if let Some(recover_pct) = req.alert_window_recover_pct {
        active_model.alert_window_recover_pct = Set(recover_pct);
    }
    if let Some(retrain_interval_days) = req.retrain_interval_days {
        active_model.retrain_interval_days = Set(retrain_interval_days);
    }
    if let Some(alert_enabled) = req.alert_enabled {
        active_model.alert_enabled = Set(alert_enabled);
    }
    if let Some(template) = &req.template {
        active_model.template = Set(checked_template(org_id, template.as_deref()).await?);
    }
    if let Some(destinations) = req.alert_destinations {
        checked_destinations(org_id, &destinations).await?;
        active_model.alert_destinations = Set(Some(
            serde_json::to_value(&destinations).unwrap_or(serde_json::json!([])),
        ));
    }
    let mut moved_folders = None;
    if let Some(folder_id_str) = req.folder_id {
        let pk = folder_pk(org_id, &folder_id_str).await?;
        if pk != previous.folder_id {
            moved_folders = Some((pk_to_name(Some(&previous.folder_id)).await, folder_id_str));
        }
        active_model.folder_id = Set(pk);
    }
    if let Some(owner) = req.owner {
        active_model.owner = Set(Some(owner));
    }
    // Feature 2. `None` means "not supplied, leave as-is"; an explicit value
    // replaces it. Tags go through the same normalization as the alerts path,
    // so an edit cannot smuggle in a form the filter will never match.
    // `Some(None)` clears, `Some(Some(_))` sets, `None` leaves alone — so a
    // partial update (e.g. enable/disable) cannot wipe the priority.
    if let Some(priority) = req.priority {
        active_model.priority = Set(priority.map(|p| p.to_i32()));
    }
    if let Some(tags) = req.tags {
        // Typed for the same reason as on create: the API downcasts to 400.
        let normalized =
            config::meta::alerts::tags::normalize_tags(&tags).map_err(anyhow::Error::new)?;
        active_model.tags = Set(if normalized.is_empty() {
            None // an explicit empty list clears the tags
        } else {
            Some(serde_json::json!(normalized))
        });
    }

    // A repaired config must not sit out the inherited backoff before it is retried.
    if retryable_change {
        active_model.retries = Set(0);
    }
    if shape_changed {
        reset_for_model_shape_change(&mut active_model);
    }

    active_model.updated_at = Set(Utc::now().timestamp_micros());

    let mut updated = anomaly_config_table::save_changes(db, active_model)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    if let Some((from, to)) = moved_folders {
        repoint_folder(anomaly_id, &from, &to).await;
    }

    // After the save, so the training it queues reads the repaired config, even over a claim.
    if retryable_change {
        match o2_enterprise::enterprise::anomaly_detection::scheduler::requeue_data_readiness(
            db,
            &updated.anomaly_id,
        )
        .await
        {
            Ok(true) => {
                updated.status =
                    o2_enterprise::enterprise::anomaly_detection::types::Status::Waiting.to_i32();
                updated.retries = 0;
                updated.last_error = None;
                // A verdict between the save and the requeue can revoke the model, and the
                // broadcast below must not restore `is_trained` in a peer region.
                match config_to_update(db, org_id, anomaly_id).await {
                    Ok(row) => updated = row,
                    Err(e) => log::warn!(
                        "[anomaly_detection {anomaly_id}] failed to re-read the config after a requeue: {e}"
                    ),
                }
            }
            Ok(false) => {}
            // The edit is saved, so this logs and continues like the other steps after the save.
            Err(e) => log::warn!(
                "[anomaly_detection {anomaly_id}] failed to requeue a data-readiness config after an edit: {e}"
            ),
        }
    }

    // Evict any cached model for this config — training params may have changed,
    // so the next detection run should load a fresh model from S3.
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::anomaly_detection::cache::invalidate_config(&updated.anomaly_id)
        .await;
    #[cfg(feature = "enterprise")]
    invalidate_query_metadata_cache(org_id, anomaly_id);

    // Broadcast config update to all super cluster regions.
    #[cfg(feature = "enterprise")]
    {
        let sc_enabled = o2_enterprise::enterprise::common::config::get_config()
            .super_cluster
            .enabled;
        let local_mode = config::get_config().common.local_mode;
        if sc_enabled && !local_mode {
            log::debug!(
                "[anomaly_detection {}] ConfigUpdate broadcast check: super_cluster.enabled={sc_enabled} local_mode={local_mode}",
                updated.anomaly_id
            );
            if let Err(e) = o2_enterprise::enterprise::super_cluster::queue::anomaly_config_update(
                updated.clone(),
            )
            .await
            {
                log::warn!(
                    "[anomaly_detection {}] failed to broadcast ConfigUpdate to super cluster: {e}",
                    updated.anomaly_id
                );
            }
        }
    }

    // Push the trigger AFTER the DB save so the scheduler always sees enabled=true
    // when it picks up the newly inserted trigger row.
    if push_trigger_after_save {
        let trigger = crate::db::scheduler::Trigger {
            org: org_id.to_string(),
            module: TriggerModule::AnomalyDetection,
            module_key: anomaly_id.to_string(),
            next_run_at: now_micros(),
            is_realtime: false,
            is_silenced: false,
            ..Default::default()
        };
        // push() is a no-op if the row already exists (ON CONFLICT DO NOTHING);
        // the existing next_run_at is kept, which is fine — it will fire soon.
        if let Err(e) = crate::db::scheduler::push(trigger).await {
            log::warn!("[anomaly_detection {anomaly_id}] failed to push trigger on enable: {e}");
        }
    }

    // When schedule_interval changes, reset the existing trigger's next_run_at to now
    // so the new cadence takes effect immediately (push() alone would be a no-op on an
    // existing row due to ON CONFLICT DO NOTHING).  Only applicable for enabled configs.
    if reset_trigger_after_save && updated.enabled {
        let now = now_micros();
        match crate::db::scheduler::get(org_id, TriggerModule::AnomalyDetection, anomaly_id).await {
            Ok(mut trigger) => {
                trigger.next_run_at = now;
                if let Err(e) = crate::db::scheduler::update_trigger(trigger, false, "").await {
                    log::warn!(
                        "[anomaly_detection {anomaly_id}] failed to reset trigger on interval change: {e}"
                    );
                }
            }
            Err(_) => {
                // No trigger row — create one (config is enabled, so one should exist).
                let trigger = crate::db::scheduler::Trigger {
                    org: org_id.to_string(),
                    module: TriggerModule::AnomalyDetection,
                    module_key: anomaly_id.to_string(),
                    next_run_at: now,
                    is_realtime: false,
                    is_silenced: false,
                    ..Default::default()
                };
                if let Err(e) = crate::db::scheduler::push(trigger).await {
                    log::warn!(
                        "[anomaly_detection {anomaly_id}] failed to push trigger on interval change: {e}"
                    );
                }
            }
        }
    }

    let name = pk_to_name(Some(&updated.folder_id)).await;
    let mut val = serde_json::to_value(updated)?;
    // §4.8: this path bypasses model_to_api_json, so the class is added here too.
    add_notice_class(&mut val);
    if let Some(obj) = val.as_object_mut() {
        obj.insert("folder_id".to_string(), serde_json::Value::String(name));
    }
    Ok(val)
}

/// Moves the config's folder grants from `from` to `to`, as an alert move does. [no-fail]
async fn repoint_folder(anomaly_id: &str, from: &str, to: &str) {
    use o2_openfga::authorizer::authz::{
        get_ofga_type, remove_parent_relation, set_parent_relation,
    };
    if !o2_openfga::config::get_config().enabled {
        return;
    }
    let (alerts, folders) = (get_ofga_type("alerts"), get_ofga_type("alert_folders"));
    set_parent_relation(anomaly_id, &alerts, to, &folders).await;
    remove_parent_relation(anomaly_id, &alerts, from, &folders).await;
}

/// Delete an anomaly detection configuration
pub async fn delete_config(org_id: &str, anomaly_id: &str) -> Result<()> {
    let db = get_orm_client_rw().await;

    // Verify the config exists before deleting (returns 404 if missing).
    let existing = anomaly_config_table::get_by_id(db, org_id, anomaly_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or_else(|| anyhow::anyhow!("Config not found"))?;

    anomaly_config_table::delete_with_slack_rows(db, org_id, anomaly_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    // Clean up FGA ownership tuple so stale grants don't linger.
    let folder_name = pk_to_name(Some(&existing.folder_id)).await;
    remove_ownership(
        org_id,
        "alerts",
        Authz {
            obj_id: anomaly_id.to_string(),
            parent_type: "alert_folders".to_owned(),
            parent: folder_name,
        },
    )
    .await;

    // Broadcast config deletion to all super cluster regions.
    #[cfg(feature = "enterprise")]
    if o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        && !config::get_config().common.local_mode
        && let Err(e) = o2_enterprise::enterprise::super_cluster::queue::anomaly_config_delete(
            org_id, anomaly_id,
        )
        .await
    {
        log::warn!(
            "[anomaly_detection {anomaly_id}] failed to broadcast ConfigDelete to super cluster: {e}"
        );
    }

    // Remove the detection trigger from the shared scheduler.
    {
        if let Err(e) =
            crate::db::scheduler::delete(org_id, TriggerModule::AnomalyDetection, anomaly_id).await
        {
            log::warn!("[anomaly_detection {anomaly_id}] failed to delete detection trigger: {e}");
        }
    }

    // Delete stored model files and clear cache (enterprise only).
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::anomaly_detection::delete_config_models(org_id, anomaly_id).await;

    Ok(())
}

/// Clone an anomaly detection configuration.
///
/// Copies all configuration fields from the source config to a new config with a new
/// KSUID. Runtime/training state is reset: `is_trained=false`, all training timestamps
/// cleared, `status=0` (waiting), and counters zeroed.
///
/// If `new_name` is provided it is used as the cloned config's name; otherwise the
/// source name is suffixed with `"_copy"`.
///
/// If `folder_id` is provided the clone is placed in that folder; otherwise the same
/// folder as the source is used.
pub async fn clone_config(
    org_id: &str,
    anomaly_id: &str,
    new_name: Option<String>,
    folder_id: Option<String>,
) -> Result<serde_json::Value> {
    let db = get_orm_client_rw().await;

    let src = anomaly_config_table::get_by_id(db, org_id, anomaly_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or_else(|| anyhow::anyhow!("Config not found"))?;

    let new_id = svix_ksuid::Ksuid::new(None, None).to_string();
    let now_us = Utc::now().timestamp_micros();

    // If a new folder name is given, resolve it to the PK; otherwise inherit the
    // source's already-stored PK.
    let resolved_folder_id = if let Some(name) = folder_id {
        resolve_folder_pk(org_id, &name)
            .await
            .unwrap_or_else(|| src.folder_id.clone())
    } else {
        src.folder_id.clone()
    };

    use infra::table::entity::anomaly_detection_config::Model as ConfigModel;
    let cloned = ConfigModel {
        anomaly_id: new_id.clone(),
        org_id: src.org_id.clone(),
        stream_name: src.stream_name.clone(),
        stream_type: src.stream_type.clone(),
        enabled: src.enabled,
        name: new_name.unwrap_or_else(|| format!("{}_copy", src.name)),
        description: src.description.clone(),
        query_mode: src.query_mode.clone(),
        filters: src.filters.clone(),
        custom_sql: src.custom_sql.clone(),
        detection_function: src.detection_function.clone(),
        histogram_interval: src.histogram_interval.clone(),
        schedule_interval: src.schedule_interval.clone(),
        detection_window_seconds: src.detection_window_seconds,
        training_window_days: src.training_window_days,
        retrain_interval_days: src.retrain_interval_days,
        threshold: src.threshold,
        alert_budget_per_day: src.alert_budget_per_day,
        level_half_width_seconds: src.level_half_width_seconds,
        band_width: src.band_width,
        alert_direction: src.alert_direction.clone(),
        alert_window_buckets: src.alert_window_buckets,
        alert_window_fire_pct: src.alert_window_fire_pct,
        alert_window_recover_pct: src.alert_window_recover_pct,
        // Training output: the clone has no model until it trains.
        band_grouping: None,
        band_k: None,
        seasonality: src.seasonality.clone(),
        is_trained: false,
        training_started_at: None,
        training_completed_at: None,
        last_error: None,
        last_processed_timestamp: None,
        current_model_version: 0,
        rcf_num_trees: src.rcf_num_trees,
        rcf_tree_size: src.rcf_tree_size,
        rcf_shingle_size: src.rcf_shingle_size,
        alert_enabled: src.alert_enabled,
        alert_destinations: src.alert_destinations.clone(),
        folder_id: resolved_folder_id,
        owner: src.owner.clone(),
        // Feature 2: a clone inherits the original's triage metadata —
        // copying an alert that is P1/tagged and silently dropping both
        // would hand back something that looks configured but is not.
        priority: src.priority,
        tags: src.tags.clone(),
        status: 0i32,
        retries: 0,
        last_failed_at: None,
        last_alert_fired_at: None,
        last_recovery_notified_at: None,
        template: src.template.clone(),
        detection_lease_us: None,
        last_updated: now_us,
        created_at: now_us,
        updated_at: now_us,
    };

    let result = anomaly_config_table::create(db, cloned)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    // Set FGA ownership so non-root users can access the config they just cloned.
    let folder_name = pk_to_name(Some(&result.folder_id)).await;
    set_ownership(
        org_id,
        "alerts",
        Authz {
            obj_id: result.anomaly_id.clone(),
            parent_type: "alert_folders".to_owned(),
            parent: folder_name,
        },
    )
    .await;

    // Broadcast cloned config to all super cluster regions for API-read consistency.
    #[cfg(feature = "enterprise")]
    if o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        && !config::get_config().common.local_mode
        && let Err(e) =
            o2_enterprise::enterprise::super_cluster::queue::anomaly_config_create(result.clone())
                .await
    {
        log::warn!(
            "[anomaly_detection {}] failed to broadcast ConfigCreate (clone) to super cluster: {e}",
            result.anomaly_id
        );
    }

    // Register detection trigger for the new config
    {
        let trigger = crate::db::scheduler::Trigger {
            org: org_id.to_string(),
            module: TriggerModule::AnomalyDetection,
            module_key: new_id.clone(),
            next_run_at: now_micros(),
            is_realtime: false,
            is_silenced: false,
            ..Default::default()
        };
        if let Err(e) = crate::db::scheduler::push(trigger).await {
            log::warn!("[anomaly_detection {new_id}] failed to push detection trigger: {e}");
        }
    }

    let name = pk_to_name(Some(&result.folder_id)).await;
    let mut val = model_to_api_json(serde_json::to_value(result).unwrap_or_default());
    if let Some(obj) = val.as_object_mut() {
        obj.insert("folder_id".to_string(), serde_json::Value::String(name));
    }
    Ok(val)
}

/// Cancel an in-progress training run.
///
/// Resets the config status to `Waiting` and clears `training_started_at` so the
/// enterprise training scheduler stops treating it as an active job.  The background
/// tokio task (if any) completes on its own, and its later writes match no row.
pub async fn cancel_training(org_id: &str, anomaly_id: &str) -> Result<()> {
    let db = get_orm_client_rw().await;

    let config = anomaly_config_table::get_by_id(db, org_id, anomaly_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or_else(|| anyhow::anyhow!("Config not found"))?;

    let mut active = config.into_active_model();
    // Status 0 = Waiting — back to the queue so the user can re-trigger training.
    active.status = Set(0i32);
    // The scheduler's queued fast-path needs retries == 0, so without this it never re-queues.
    active.retries = Set(0);
    active.training_started_at = Set(None);
    active.last_error = Set(Some("Training cancelled by user.".to_string()));
    active.updated_at = Set(Utc::now().timestamp_micros());
    anomaly_config_table::save_changes(db, active)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    log::info!("[anomaly_detection {anomaly_id}] training cancelled by user");
    Ok(())
}

/// Train a model for a configuration
pub async fn train_model(org_id: &str, anomaly_id: &str) -> Result<serde_json::Value> {
    // Verify the config exists and belongs to this org before delegating.
    let db = get_orm_client_ro().await;
    let config = anomaly_config_table::get_by_id(db, org_id, anomaly_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or_else(|| anyhow::anyhow!("Config not found"))?;

    ensure_trainable(&config)?;

    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::anomaly_detection::scheduler::trigger_training(anomaly_id)
            .await?;
        Ok(serde_json::json!({
            "message": "Training started",
            "anomaly_id": anomaly_id,
            "status": "in_progress"
        }))
    }

    #[cfg(not(feature = "enterprise"))]
    anyhow::bail!("Anomaly detection is an enterprise feature")
}

/// Run detection now; `claim_lost` or `ineligible` in the reply means nothing was scored.
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn detect_anomalies(
    org_id: &str,
    anomaly_id: &str,
    requester: &str,
) -> Result<serde_json::Value> {
    let db = get_orm_client_ro().await;

    // Fetched first so an unknown id answers 404 before any claim is attempted.
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
    let config = anomaly_config_table::get_by_id(db, org_id, anomaly_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or_else(|| anyhow::anyhow!("Config not found"))?;

    // The scheduled job run now: scores past the cursor, writes rows, gates delivery itself.
    #[cfg(feature = "enterprise")]
    {
        use config::meta::self_reporting::usage::RunOutcome;

        use crate::alerts::scheduler::handlers::{AnomalyRunRecord, anomaly_run_status};

        let start_us = now_micros();
        let run = o2_enterprise::enterprise::anomaly_detection::scheduler::run_detection_now(
            anomaly_id,
            Some(requester.to_string()),
        )
        .await;
        let end_us = now_micros();
        let (result, outcome) = match run {
            Ok(run) => run,
            Err(e) => {
                let record = AnomalyRunRecord {
                    status: RunOutcome::Error,
                    error: Some(e.to_string()),
                    success_response: None,
                    gate_passed: false,
                    downtime_id: None,
                    start_us,
                    end_us,
                };
                record_manual_anomaly_run(org_id, &config.name, anomaly_id, &record).await;
                return Err(e);
            }
        };
        // A lost claim or an ineligible row never ran, so the history keeps the real last run.
        if !outcome.claim_lost && !outcome.ineligible {
            let record = AnomalyRunRecord {
                status: anomaly_run_status(&outcome),
                error: outcome.notify_error.clone(),
                success_response: Some(
                    serde_json::json!({ "anomalies_found": outcome.anomaly_count }).to_string(),
                ),
                gate_passed: outcome.gate_passed,
                downtime_id: outcome.suppressed_by.clone(),
                start_us,
                end_us,
            };
            record_manual_anomaly_run(org_id, &config.name, anomaly_id, &record).await;
        }

        log::info!(
            "[anomaly_detection {}] manual detection complete: points_scored={}, anomalies_found={}",
            anomaly_id,
            result.data_points_processed,
            result.anomaly_count
        );

        let anomaly_points: Vec<_> = result
            .scored_points
            .iter()
            .filter(|p| p.is_anomaly)
            .collect();
        // Neither a lost claim nor an ineligible row is "no anomalies": nothing was judged.
        let message = if outcome.claim_lost {
            "Detection already running; try again shortly"
        } else if outcome.ineligible {
            result.model_loaded_from.as_str()
        } else {
            "Detection completed"
        };

        Ok(serde_json::json!({
            "message": message,
            "claim_lost": outcome.claim_lost,
            "ineligible": outcome.ineligible,
            "notify_failed": outcome.notify_failed,
            "notify_error": outcome.notify_error,
            "anomaly_id": anomaly_id,
            "anomalies_found": result.anomaly_count,
            "points_scored": result.data_points_processed,
            "anomalies": anomaly_points
        }))
    }

    #[cfg(not(feature = "enterprise"))]
    {
        anyhow::bail!("Anomaly detection is an enterprise feature")
    }
}

/// Get detection history (placeholder - would query from _anomalies stream)
pub async fn get_detection_history(
    _org_id: &str,
    _anomaly_id: &str,
    _limit: i64,
) -> Result<Vec<DetectionHistoryItem>> {
    // TODO: Query _anomalies stream for historical detections
    // This would use the standard query service to query the generated _anomalies stream
    Ok(Vec::new())
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct DetectionHistoryItem {
    pub timestamp: i64,
    pub anomalies_detected: usize,
    pub points_scored: usize,
}

/// G4. Whether a detection target carries the denominator its aggregation needs.
/// `NotACount` is distinct from `Present` so the gate cannot silently widen from counts
/// to every aggregation without a test noticing.
#[derive(Debug, PartialEq, Eq)]
pub enum DenominatorVerdict {
    Present,
    Absent,
    NotACount,
}

/// The fields that decide WHICH series a config scores, merged across a partial update.
/// G4 fires only when a request moves one of these off its persisted value.
struct SeriesDefinition {
    detection_function: String,
    query_mode: String,
    filters: Option<serde_json::Value>,
    custom_sql: Option<String>,
    stream_name: String,
}

impl SeriesDefinition {
    /// The inputs G4 reads. The bucket size is excluded: it cannot create or remove a
    /// denominator, so an interval edit must not drag a grandfathered row through the gate.
    fn defines_the_same_query_as(&self, other: &Self) -> bool {
        self.detection_function == other.detection_function
            && self.query_mode == other.query_mode
            && filter_rows(self.filters.as_ref()) == filter_rows(other.filters.as_ref())
            && self.custom_sql == other.custom_sql
            && self.stream_name == other.stream_name
    }
}

/// Startup recovery: ensure every enabled anomaly config has a live detection trigger
/// in `scheduled_jobs`.
///
/// Called once at startup (in `job/mod.rs`) before the alert scheduler starts.
/// Handles two failure modes: trigger row missing entirely (e.g. DB was reset, row never
/// created), and a row an older kill switch parked as Completed. Processing→Waiting recovery is
/// intentionally NOT done here — the OSS scheduler's `watch_timeout()` job already resets any
/// `Processing` rows whose `end_time` has passed, exactly as it does for alert triggers.
pub async fn recover_detection_triggers_on_startup() {
    let db = get_orm_client_ro().await;

    let configs = match anomaly_config_table::list_all_enabled(db).await {
        Ok(c) => c,
        Err(e) => {
            log::warn!(
                "[anomaly_detection] Failed to query configs for startup trigger recovery: {e}"
            );
            return;
        }
    };
    // A re-created trigger would bring detection back for a pending or deleting org.
    let (configs, unresolved) = configs_of_active_orgs(configs, |org_id| async move {
        db::org_status::read_active(&org_id).await
    })
    .await;

    log::info!(
        "[anomaly_detection] Startup trigger recovery: checking {} enabled config(s)",
        configs.len()
    );
    recreate_missing_triggers(&configs).await;
    resume_parked_triggers().await;
    if !unresolved.is_empty() {
        tokio::spawn(retry_unresolved_recovery(unresolved));
    }
}

/// Re-checks configs whose org status could not be read, until every one has a verdict.
async fn retry_unresolved_recovery(
    mut pending: Vec<infra::table::entity::anomaly_detection_config::Model>,
) {
    while !pending.is_empty() {
        tokio::time::sleep(RECOVERY_RETRY_DELAY).await;
        let enabled = match anomaly_config_table::list_all_enabled(get_orm_client_ro().await).await
        {
            Ok(enabled) => enabled,
            Err(e) => {
                log::warn!("[anomaly_detection] Trigger recovery retry cannot list configs: {e}");
                continue;
            }
        };
        // A config deleted or disabled since startup must not get its trigger back.
        pending = still_enabled(&pending, enabled);
        let (active, unresolved) = configs_of_active_orgs(pending, |org_id| async move {
            db::org_status::read_active(&org_id).await
        })
        .await;
        recreate_missing_triggers(&active).await;
        pending = unresolved;
    }
}

/// Re-arms triggers an older kill switch parked as Completed. [weak: a failed one waits a rerun]
async fn resume_parked_triggers() {
    let triggers = match crate::db::scheduler::list(Some(TriggerModule::AnomalyDetection)).await {
        Ok(triggers) => triggers,
        Err(e) => {
            log::warn!("[anomaly_detection] Failed to list triggers to resume parked ones: {e}");
            return;
        }
    };
    let now = now_micros();
    for trigger in triggers
        .into_iter()
        .filter_map(|trigger| resumed_trigger(trigger, now))
    {
        let key = trigger.module_key.clone();
        log::info!("[anomaly_detection] Resuming trigger {key} parked by the kill switch");
        if let Err(e) = crate::db::scheduler::update_trigger(trigger, false, "").await {
            log::warn!("[anomaly_detection] Failed to resume parked trigger {key}: {e}");
        }
    }
}

/// `trigger` due at `now` when it is parked as Completed, else `None`. [pure]
fn resumed_trigger(
    mut trigger: crate::db::scheduler::Trigger,
    now: i64,
) -> Option<crate::db::scheduler::Trigger> {
    if trigger.status != crate::db::scheduler::TriggerStatus::Completed {
        return None;
    }
    trigger.status = crate::db::scheduler::TriggerStatus::Waiting;
    trigger.next_run_at = now;
    Some(trigger)
}

/// The current rows of the `pending` configs, among the configs enabled now.
fn still_enabled(
    pending: &[infra::table::entity::anomaly_detection_config::Model],
    enabled: Vec<infra::table::entity::anomaly_detection_config::Model>,
) -> Vec<infra::table::entity::anomaly_detection_config::Model> {
    let ids: std::collections::HashSet<&str> =
        pending.iter().map(|c| c.anomaly_id.as_str()).collect();
    enabled
        .into_iter()
        .filter(|c| ids.contains(c.anomaly_id.as_str()))
        .collect()
}

async fn recreate_missing_triggers(
    configs: &[infra::table::entity::anomaly_detection_config::Model],
) {
    for config in configs {
        let org = &config.org_id;
        let key = &config.anomaly_id;

        match crate::db::scheduler::get(org, TriggerModule::AnomalyDetection, key).await {
            Ok(_) => {
                // Trigger exists — OSS scheduler will fire it when next_run_at passes.
                // Processing→Waiting recovery is handled by watch_timeout().
            }
            Err(_) => {
                // Row missing — create a fresh trigger due immediately.
                log::info!("[anomaly_detection] Re-creating missing trigger for {key}");
                let trigger = crate::db::scheduler::Trigger {
                    org: org.clone(),
                    module: TriggerModule::AnomalyDetection,
                    module_key: key.clone(),
                    next_run_at: now_micros(),
                    is_realtime: false,
                    is_silenced: false,
                    ..Default::default()
                };
                if let Err(e) = crate::db::scheduler::push(trigger).await {
                    log::warn!("[anomaly_detection] Failed to re-create trigger for {key}: {e}");
                }
            }
        }
    }
}

/// Splits configs into those of active orgs and those whose org status could not be read.
async fn configs_of_active_orgs<F, Fut, E>(
    configs: Vec<infra::table::entity::anomaly_detection_config::Model>,
    read_active: F,
) -> (
    Vec<infra::table::entity::anomaly_detection_config::Model>,
    Vec<infra::table::entity::anomaly_detection_config::Model>,
)
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<bool, E>>,
    E: std::fmt::Display,
{
    let mut verdicts: HashMap<String, Option<bool>> = HashMap::new();
    let (mut kept, mut unresolved) = (Vec::with_capacity(configs.len()), Vec::new());
    for config in configs {
        let verdict = match verdicts.get(&config.org_id) {
            Some(verdict) => *verdict,
            None => {
                let verdict = match read_active(config.org_id.clone()).await {
                    Ok(active) => Some(active),
                    Err(e) => {
                        log::warn!(
                            "[anomaly_detection] Cannot read the status of org {}, retrying \
                             its trigger recovery later: {e}",
                            config.org_id
                        );
                        None
                    }
                };
                verdicts.insert(config.org_id.clone(), verdict);
                verdict
            }
        };
        match verdict {
            Some(true) => kept.push(config),
            Some(false) => log::info!(
                "[anomaly_detection] Skipping trigger recovery for {}: org {} is not active",
                config.anomaly_id,
                config.org_id
            ),
            None => unresolved.push(config),
        }
    }
    (kept, unresolved)
}

/// History row only: `scheduled_jobs` belongs to the scheduler, and a write here races its pull.
#[cfg(feature = "enterprise")]
async fn record_manual_anomaly_run(
    org_id: &str,
    config_name: &str,
    anomaly_id: &str,
    record: &crate::alerts::scheduler::handlers::AnomalyRunRecord,
) {
    match crate::db::scheduler::get(org_id, TriggerModule::AnomalyDetection, anomaly_id).await {
        Ok(trigger) => crate::alerts::scheduler::handlers::publish_anomaly_run(
            &trigger,
            config_name,
            record,
            trigger.next_run_at,
        ),
        Err(e) => {
            log::warn!("[anomaly_detection {anomaly_id}] no trigger to record the manual run: {e}")
        }
    }
}

/// Validate configuration request
fn validate_config_request(req: &CreateAnomalyConfigRequest) -> Result<()> {
    // Validate query_mode
    if req.query_mode != "filters" && req.query_mode != "custom_sql" {
        anyhow::bail!("query_mode must be 'filters' or 'custom_sql'");
    }

    // Validate filters mode
    if req.query_mode == "filters" && req.filters.is_none() {
        anyhow::bail!("filters required when query_mode is 'filters'");
    }

    // Validate custom_sql mode
    if req.query_mode == "custom_sql" && req.custom_sql.is_none() {
        anyhow::bail!("custom_sql required when query_mode is 'custom_sql'");
    }

    validated_budget_create(req.percentile, req.alert_budget_per_day)?;
    validate_band_settings(
        &BandSettings {
            band_width: req.band_width,
            alert_direction: req.alert_direction.as_deref(),
            alert_window_buckets: req.alert_window_buckets,
            alert_window_fire_pct: req.alert_window_fire_pct,
            alert_window_recover_pct: req.alert_window_recover_pct,
            histogram_interval: &req.histogram_interval,
        },
        req.alert_budget_per_day,
    )?;
    if let Some(days) = req.retrain_interval_days {
        validate_retrain_interval_days(days)?;
    }

    // Delegated so create and update cannot drift to two differently-worded rules.
    validate_interval_pair(&req.schedule_interval, &req.histogram_interval)?;
    validate_detection_window(
        &req.schedule_interval,
        &req.histogram_interval,
        req.detection_window_seconds,
    )?;
    validate_detection_window_cap(&req.histogram_interval, req.detection_window_seconds)?;
    validate_training_window(
        &req.histogram_interval,
        resolved_training_window_days(req.training_window_days),
    )?;

    // §4.1.1: a custom query's own histogram() must sit on the config's grid.
    if req.query_mode == "custom_sql"
        && let Some(sql) = req.custom_sql.as_deref()
    {
        validate_custom_sql_grid(sql, &req.histogram_interval, None)?;
    }

    // The COMBINED form is what the row stores, what update sees, and what the trainer reads,
    // so both rules below are spelled against it rather than the two raw fields.
    let combined = combine_detection_fn(
        &req.detection_function,
        req.detection_function_field.as_deref(),
    );

    validate_denominator(
        &combined,
        &req.stream_name,
        &req.query_mode,
        req.filters.as_ref(),
        req.custom_sql.as_deref(),
    )?;

    // Last, because G4 reads a count case-insensitively: `COUNT(*)` has to reach the
    // denominator verdict before this stricter spelling rule can short-circuit it.
    validate_detection_function(&combined)
}

/// Splits a combined `fn(field)` into its parts; a bare name yields no field.
fn split_combined_detection_fn(combined: &str) -> Result<(&str, Option<&str>)> {
    let combined = combined.trim();
    let Some((name, rest)) = combined.split_once('(') else {
        return Ok((combined, None));
    };
    let Some(field) = rest.strip_suffix(')') else {
        anyhow::bail!("detection_function is malformed: {combined}");
    };
    Ok((name.trim(), Some(field.trim())))
}

/// Rejects an aggregation the trainer cannot deserialize, and a non-count one with no field:
/// both persist a config that saves with a 200 and then fails every training run.
///
/// Matched case-SENSITIVELY on purpose. The trainer does
/// `serde_json::from_str("\"{name}\"")` into its `DetectionFunction`, and serde matches
/// variants exactly, so `AVG` is as untrainable as `p75`. Lowercasing here would widen this
/// gate past the one it is mirroring and re-open the bug for a different spelling.
fn validate_detection_function(combined: &str) -> Result<()> {
    let (name, field) = split_combined_detection_fn(combined)?;
    if !SUPPORTED_DETECTION_FUNCTIONS.contains(&name) {
        if SUPPORTED_DETECTION_FUNCTIONS.contains(&name.to_ascii_lowercase().as_str()) {
            anyhow::bail!(
                "detection_function is case-sensitive: use '{}', not '{name}'",
                name.to_ascii_lowercase()
            );
        }
        anyhow::bail!(
            "unsupported detection_function: {name}. Supported: {}",
            SUPPORTED_DETECTION_FUNCTIONS.join(", ")
        );
    }
    // `count` is the one aggregation with no operand; every other reads a column.
    if name == "count" {
        return Ok(());
    }
    match field {
        Some(f) if !f.is_empty() && f != "*" => Ok(()),
        _ => anyhow::bail!("detection_function {name} requires detection_function_field"),
    }
}

/// A budget the meter arithmetic cannot enforce (0, negative, NaN, inf) must never be stored.
fn validate_budget_value(budget: f64) -> Result<()> {
    if !budget.is_finite() || budget <= 0.0 {
        anyhow::bail!("alert_budget_per_day must be a finite value greater than 0");
    }
    Ok(())
}

/// `0` is "Never"; a negative value would put the due-time in the future and retrain on every tick.
fn validate_retrain_interval_days(days: i32) -> Result<()> {
    const MAX_RETRAIN_INTERVAL_DAYS: i32 = 36_500;
    if days < 0 {
        anyhow::bail!("retrain_interval_days must be 0 (never) or greater");
    }
    if days > MAX_RETRAIN_INTERVAL_DAYS {
        anyhow::bail!(
            "retrain_interval_days must be at most {MAX_RETRAIN_INTERVAL_DAYS} (100 years); \
             use 0 to never auto-retrain"
        );
    }
    Ok(())
}

/// Create-time rule: one sensitivity primitive per request, never both.
fn validated_budget_create(percentile: Option<f64>, budget: Option<f64>) -> Result<()> {
    if percentile.is_some() && budget.is_some() {
        anyhow::bail!("supply either percentile or alert_budget_per_day, not both");
    }
    if let Some(b) = budget {
        validate_budget_value(b)?;
    }
    Ok(())
}

/// The ceiling reads 99 because the column is `i32`: `99.9 as i32` is already 99.
fn clamped_threshold(percentile: f64) -> i32 {
    if percentile.is_nan() {
        return DEFAULT_PERCENTILE as i32;
    }
    percentile.clamp(50.0, MAX_STORABLE_PERCENTILE) as i32
}

/// The percentile a create request gets when it names none.
const DEFAULT_PERCENTILE: f64 = 97.0;

/// The highest percentile the `i32` `threshold` column can store without truncating.
const MAX_STORABLE_PERCENTILE: f64 = 99.0;

/// While a budget is in force the percentile is derived, so only a CHANGE to it is rejected.
fn validated_budget_update(
    percentile: Option<f64>,
    budget: Option<Option<f64>>,
    existing_budget: Option<f64>,
    existing_threshold: i32,
) -> Result<()> {
    let percentile_changed = percentile.is_some_and(|p| clamped_threshold(p) != existing_threshold);
    if let Some(Some(b)) = budget {
        validate_budget_value(b)?;
        if percentile_changed {
            anyhow::bail!("supply either percentile or alert_budget_per_day, not both");
        }
    }
    let budget_after = match budget {
        None => existing_budget,
        Some(b) => b,
    };
    if percentile_changed && budget_after.is_some() {
        anyhow::bail!(
            "percentile is derived while alert_budget_per_day is set; clear the budget \
             (alert_budget_per_day: null) to set a percentile"
        );
    }
    Ok(())
}

/// An explicit value is always honoured; only an absent one takes the default.
fn resolved_training_window_days(requested: Option<i32>) -> i32 {
    requested.map_or(DEFAULT_TRAINING_WINDOW_DAYS, |days| days.max(1))
}

/// Shared by create and update; a band width beside a budget leaves the budget controller inert.
fn validate_band_settings(
    settings: &BandSettings<'_>,
    alert_budget_per_day: Option<f64>,
) -> Result<()> {
    if let Some(band_width) = settings.band_width {
        if !band_width.is_finite() || !BAND_WIDTH_RANGE.contains(&band_width) {
            anyhow::bail!(
                "band_width must be a finite value between {} and {}",
                BAND_WIDTH_RANGE.start(),
                BAND_WIDTH_RANGE.end()
            );
        }
        if alert_budget_per_day.is_some() {
            anyhow::bail!(
                "band_width cannot be set while alert_budget_per_day is set: the budget sets the \
                 band width; clear one of them"
            );
        }
    }
    if let Some(direction) = settings.alert_direction
        && !ALERT_DIRECTIONS.contains(&direction)
    {
        anyhow::bail!(
            "alert_direction must be one of {}, not '{direction}'",
            ALERT_DIRECTIONS.join(", ")
        );
    }
    if let Some(buckets) = settings.alert_window_buckets
        && buckets < 1
    {
        anyhow::bail!("alert_window_buckets must be at least 1");
    }
    // One bucket looks back nowhere, so it passes at any resolution.
    if let Some(buckets) = settings.alert_window_buckets.filter(|n| *n > 1)
        && let Ok(histogram_secs) = parse_interval(settings.histogram_interval)
        && i64::from(buckets).saturating_mul(histogram_secs) > MAX_ALERT_WINDOW_SECONDS
    {
        anyhow::bail!(
            "alert_window_buckets ({buckets}) times histogram_interval ({}) must span at most 24h",
            settings.histogram_interval
        );
    }
    let fire = settings.alert_window_fire_pct.unwrap_or(100.0);
    let recover = settings.alert_window_recover_pct.unwrap_or(fire);
    if !(fire.is_finite()
        && recover.is_finite()
        && 0.0 < recover
        && recover <= fire
        && fire <= 100.0)
    {
        anyhow::bail!(
            "alert window percentages must satisfy 0 < alert_window_recover_pct <= \
             alert_window_fire_pct <= 100"
        );
    }
    Ok(())
}

/// Merged with the stored row, since a partial update can break a cross-field rule.
fn validated_band_settings(
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> Result<()> {
    let alert_direction = match &req.alert_direction {
        Some(direction) => direction.as_deref(),
        None => existing.alert_direction.as_deref(),
    };
    validate_band_settings(
        &BandSettings {
            band_width: req.band_width.unwrap_or(existing.band_width),
            alert_direction,
            alert_window_buckets: req
                .alert_window_buckets
                .unwrap_or(existing.alert_window_buckets),
            alert_window_fire_pct: req
                .alert_window_fire_pct
                .unwrap_or(existing.alert_window_fire_pct),
            alert_window_recover_pct: req
                .alert_window_recover_pct
                .unwrap_or(existing.alert_window_recover_pct),
            histogram_interval: req
                .histogram_interval
                .as_deref()
                .unwrap_or(&existing.histogram_interval),
        },
        req.alert_budget_per_day
            .unwrap_or(existing.alert_budget_per_day),
    )
}

/// Marks a rejected request with the prefix the API layer matches to answer 400, not 500.
fn validation_error(e: anyhow::Error) -> anyhow::Error {
    // Idempotent: a rule that already marked itself must not be double-prefixed on its way
    // out through create_config, which wraps every rule indiscriminately.
    if e.to_string().starts_with("validation error: ") {
        return e;
    }
    anyhow::anyhow!("validation error: {e}")
}

/// A template override must name a user template that applies to anomaly; "" means none.
async fn checked_template(org_id: &str, name: Option<&str>) -> Result<Option<String>> {
    let Some(name) = name.map(str::trim).filter(|n| !n.is_empty()) else {
        return Ok(None);
    };
    crate::alerts::templates::check_binding(
        org_id,
        name,
        config::meta::alerts::notification_kind::NotificationKind::Anomaly,
    )
    .await
    .map_err(|e| validation_error(anyhow::anyhow!(e)))?;
    Ok(Some(name.to_string()))
}

/// A destination that does not resolve would drop every notification without a word.
async fn checked_destinations(org_id: &str, names: &[String]) -> Result<()> {
    crate::alerts::alert::validate_template_and_destinations(org_id, None, names)
        .await
        .map_err(|e| validation_error(anyhow::anyhow!(e)))
}

/// Normalizes and validates a create body; returns its normalized tags.
fn checked_create_body(req: &mut CreateAnomalyConfigRequest) -> Result<Vec<String>> {
    req.filters = normalize_request_filters(req.filters.take()).map_err(validation_error)?;
    // Before the rules: the denominator rule reads the stream name, so it must see the real one.
    req.stream_name = resolved_stream_name(req).map_err(validation_error)?;
    validate_config_request(req).map_err(validation_error)?;

    // Feature 2 (PT-7): normalized as the alerts path does, kept typed so the API answers 400.
    config::meta::alerts::tags::normalize_tags(&req.tags).map_err(anyhow::Error::new)
}

/// The stream a create body is about: the named one, or in custom_sql mode the one its SQL
/// reads when the body left the name blank.
///
/// A client that builds the body from a query (the AI assistant does) can send an empty
/// `stream_name`. The row then saved with a 200 and reached the UI with no stream, so the
/// preview, the edit form and the stream-scoped access check all read a blank name.
fn resolved_stream_name(req: &CreateAnomalyConfigRequest) -> Result<String> {
    let named = req.stream_name.trim();
    if !named.is_empty() {
        return Ok(req.stream_name.clone());
    }
    if req.query_mode != "custom_sql" {
        anyhow::bail!("stream_name is required");
    }
    let Some(sql) = req.custom_sql.as_deref().filter(|s| !s.trim().is_empty()) else {
        anyhow::bail!("stream_name is required");
    };
    stream_name_from_sql(sql, &req.stream_type)
        .map_err(|e| anyhow::anyhow!("stream_name is required: {e}"))
}

/// The one stream a custom query reads, which must be of the config's own stream type.
///
/// Streams are told apart by type AND name: `logs.prod` and `metrics.prod` are two streams,
/// not one. A stream of another type is refused rather than adopted, because the row would
/// then name a `{stream_type}/{name}` stream the SQL never reads, and every later access
/// check would ask for it. A query over several streams has no single stream to name, so
/// the caller must say which one the config belongs to.
fn stream_name_from_sql(sql: &str, stream_type: &str) -> Result<String> {
    use config::meta::sql::TableReferenceExt;

    let own_type = StreamType::from(stream_type);
    let mut streams: Vec<(String, String)> = config::meta::sql::resolve_stream_names_with_type(sql)
        .map_err(|e| anyhow::anyhow!("custom_sql could not be parsed: {e}"))?
        .into_iter()
        .map(|table| {
            (
                table.get_stream_type(own_type).to_string(),
                table.stream_name(),
            )
        })
        .collect();
    streams.sort();
    streams.dedup();
    match streams.as_slice() {
        [(read_type, name)] => {
            // `FROM ""` parses: the quoted identifier is legal SQL and names nothing.
            if name.trim().is_empty() {
                anyhow::bail!("custom_sql names no stream");
            }
            if *read_type != own_type.to_string() {
                anyhow::bail!(
                    "custom_sql reads {read_type}/{name}, not a {own_type} stream; set \
                     stream_type to {read_type} or name the stream"
                );
            }
            Ok(name.clone())
        }
        [] => anyhow::bail!("custom_sql reads no stream"),
        many => anyhow::bail!(
            "custom_sql reads several streams ({}), so name the one the config is for",
            many.iter()
                .map(|(t, n)| format!("{t}/{n}"))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

/// The stream an update writes onto a row that has none, read from the SQL the row will
/// run after the update: the submitted one, else the stored one. `None` leaves the row as
/// it is, so a legacy row never blocks an unrelated edit.
fn repaired_stream_name(
    stored_name: &str,
    stored_type: &str,
    stored_sql: Option<&str>,
    submitted_sql: Option<&str>,
) -> Option<String> {
    if !stored_name.trim().is_empty() {
        return None;
    }
    let sql = submitted_sql.or(stored_sql)?;
    stream_name_from_sql(sql, stored_type).ok()
}

fn create_folder_name(req: &CreateAnomalyConfigRequest) -> &str {
    req.folder_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
}

async fn folder_pk(org_id: &str, folder_name: &str) -> Result<String> {
    resolve_folder_pk(org_id, folder_name)
        .await
        .ok_or_else(|| anyhow::anyhow!("Folder '{}' not found", folder_name))
}

async fn config_to_update(
    db: &sea_orm::DatabaseConnection,
    org_id: &str,
    anomaly_id: &str,
) -> Result<infra::table::entity::anomaly_detection_config::Model> {
    anomaly_config_table::get_by_id(db, org_id, anomaly_id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .ok_or_else(|| anyhow::anyhow!("Config not found"))
}

/// The update's gates, run against the stored config before anything is written.
fn checked_update_body(
    req: &mut UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> Result<()> {
    // Before the gates so `{}` and `null` read as the stored `[]`; after the fetch so 404 wins.
    req.filters = normalize_request_filters(req.filters.take()).map_err(validation_error)?;

    validated_intervals(req, existing).map_err(validation_error)?;
    validated_detection_window(req, existing).map_err(validation_error)?;
    validated_training_window(req, existing).map_err(validation_error)?;
    validated_detection_function(req, existing).map_err(validation_error)?;
    validated_custom_sql(req, existing).map_err(validation_error)?;
    validated_denominator(req, existing).map_err(validation_error)?;
    validated_budget_update(
        req.percentile,
        req.alert_budget_per_day,
        existing.alert_budget_per_day,
        existing.threshold,
    )
    .map_err(validation_error)?;
    if let Some(days) = req.retrain_interval_days {
        validate_retrain_interval_days(days).map_err(validation_error)?;
    }
    validated_band_settings(req, existing).map_err(validation_error)
}

/// Whether the update changes what the trained model describes, compared as `retryable_change` is.
fn model_shape_changed(
    previous: &infra::table::entity::anomaly_detection_config::Model,
    req: &UpdateAnomalyConfigRequest,
) -> bool {
    let rows =
        |v: Option<&serde_json::Value>| v.and_then(|v| v.as_array()).cloned().unwrap_or_default();
    req.query_mode
        .as_ref()
        .is_some_and(|mode| *mode != previous.query_mode)
        || req
            .filters
            .as_ref()
            .is_some_and(|filters| rows(previous.filters.as_ref()) != rows(Some(filters)))
        || req
            .custom_sql
            .as_deref()
            .is_some_and(|sql| previous.custom_sql.as_deref() != Some(sql))
        || req.detection_function.as_deref().is_some_and(|function| {
            previous.detection_function
                != combine_detection_fn(function, req.detection_function_field.as_deref())
        })
        || req
            .histogram_interval
            .as_ref()
            .is_some_and(|interval| *interval != previous.histogram_interval)
}

/// Never reads the fetched row: training can publish between this update's read and its write.
fn reset_for_model_shape_change(
    active: &mut infra::table::entity::anomaly_detection_config::ActiveModel,
) {
    active.is_trained = Set(false);
    active.status = Set(0i32);
    active.retries = Set(0);
}

/// Only `enabled` gates training: `alert_enabled` gates dispatch and `status` gates nothing.
fn ensure_trainable(config: &infra::table::entity::anomaly_detection_config::Model) -> Result<()> {
    if !config.enabled {
        return Err(validation_error(anyhow::anyhow!(
            "config is disabled: enable it before training"
        )));
    }
    Ok(())
}

/// The create-time training error worth logging; a license hold only defers training.
#[cfg(feature = "enterprise")]
fn initial_training_error(started: Result<()>) -> Option<anyhow::Error> {
    started
        .err()
        .filter(|e| !o2_enterprise::enterprise::anomaly_detection::scheduler::training_deferred(e))
}

/// Create-time training gate: the config's own `enabled`, not just the global kill-switch.
fn initial_training_allowed(enabled: bool, globally_disabled: bool) -> bool {
    enabled && !globally_disabled
}

/// The two time grids agree only where the interval divides the origin.
fn validate_origin_aligned_interval(histogram_interval: &str, histogram_secs: i64) -> Result<()> {
    use config::meta::histogram_origin::{DATE_BIN_ORIGIN_SECS, histogram_origin_skew};
    let skew = histogram_origin_skew(histogram_secs);
    if skew != 0 {
        anyhow::bail!(
            "histogram_interval ({}) must divide the date_bin origin of {}s (2001-01-01): it \
             leaves a remainder of {}s, so indexed and unindexed runs would bucket the same rows \
             onto grids that do not line up",
            histogram_interval,
            DATE_BIN_ORIGIN_SECS,
            skew,
        );
    }
    Ok(())
}

/// The pure interval rule create and update share, so the two cannot drift apart.
fn validate_interval_pair(schedule_interval: &str, histogram_interval: &str) -> Result<()> {
    let schedule_secs = parse_interval(schedule_interval)?;
    let histogram_secs = parse_interval(histogram_interval)?;

    // Must precede the `%` below, which panics on a zero divisor.
    if schedule_secs <= 0 || histogram_secs <= 0 {
        anyhow::bail!(
            "schedule_interval ({}) and histogram_interval ({}) must both be positive",
            schedule_interval,
            histogram_interval
        );
    }

    validate_origin_aligned_interval(histogram_interval, histogram_secs)?;

    if schedule_secs < MIN_ANOMALY_SCHEDULE_SECONDS {
        anyhow::bail!(
            "schedule_interval ({schedule_interval}) must be at least \
             {MIN_ANOMALY_SCHEDULE_SECONDS} seconds"
        );
    }

    // A short schedule scores a partial bucket against a full-bucket baseline, forever.
    if schedule_secs < histogram_secs {
        anyhow::bail!(
            "schedule_interval ({}) must not be shorter than histogram_interval ({}): each run \
             would score a partial bucket against a full-bucket baseline",
            schedule_interval,
            histogram_interval
        );
    }
    if schedule_secs % histogram_secs != 0 {
        anyhow::bail!(
            "schedule_interval ({}) must be a whole multiple of histogram_interval ({}): \
             otherwise runs straddle bucket boundaries and rescore partial data",
            schedule_interval,
            histogram_interval
        );
    }
    Ok(())
}

/// The look-back caps the cursor (`detect_start = max(cursor, now - detection_window)`), so a
/// window shorter than the gap between runs drops every bucket in between, permanently.
fn validate_detection_window(
    schedule_interval: &str,
    histogram_interval: &str,
    detection_window_seconds: i64,
) -> Result<()> {
    // §4.5 (D9): W > 0 is unconditional; each later comparison skips only on its own parse.
    if detection_window_seconds <= 0 {
        anyhow::bail!(
            "detection_window_seconds ({}) must be positive",
            detection_window_seconds
        );
    }
    if let Ok(schedule_secs) = parse_interval(schedule_interval)
        && detection_window_seconds < schedule_secs
    {
        anyhow::bail!(
            "detection_window_seconds ({}) must not be shorter than schedule_interval ({}): the \
             look-back caps the cursor, so buckets between runs would never be scored",
            detection_window_seconds,
            schedule_interval
        );
    }
    validate_coverage_floor(
        schedule_interval,
        histogram_interval,
        detection_window_seconds,
    )
}

/// A detection run expands its whole look-back into a bucket grid, so the window has a maximum.
fn validate_detection_window_cap(
    histogram_interval: &str,
    detection_window_seconds: i64,
) -> Result<()> {
    // §4.5 (D9): an unparsable interval skips only this rule.
    if let Ok(histogram_secs) = parse_interval(histogram_interval) {
        let maximum = MAX_DETECTION_WINDOW_BUCKETS.saturating_mul(histogram_secs);
        if histogram_secs > 0 && detection_window_seconds > maximum {
            anyhow::bail!(
                "detection_window_seconds ({}) is over the maximum of {} for histogram_interval \
                 ({}): a detection run must not hold more than {} buckets",
                detection_window_seconds,
                maximum,
                histogram_interval,
                MAX_DETECTION_WINDOW_BUCKETS
            );
        }
    }
    Ok(())
}

/// Training expands its whole window into a bucket grid, so the window needs a maximum too.
fn validate_training_window(histogram_interval: &str, training_window_days: i32) -> Result<()> {
    let Ok(histogram_secs) = parse_interval(histogram_interval) else {
        return Ok(());
    };
    let window_secs = i64::from(training_window_days).saturating_mul(86_400);
    if histogram_secs > 0
        && window_secs > MAX_TRAINING_WINDOW_BUCKETS.saturating_mul(histogram_secs)
    {
        anyhow::bail!(
            "training_window_days ({}) is too long for histogram_interval ({}): a training run \
             must not hold more than {} buckets",
            training_window_days,
            histogram_interval,
            MAX_TRAINING_WINDOW_BUCKETS
        );
    }
    Ok(())
}

/// A validity floor, not health: below it no cadence holds a complete bucket at an off-grid phase.
fn validate_coverage_floor(
    schedule_interval: &str,
    histogram_interval: &str,
    detection_window_seconds: i64,
) -> Result<()> {
    // §4.5 (D9): the floor needs both parses, so an unparsable value skips only this rule.
    let (Ok(schedule_secs), Ok(histogram_secs)) = (
        parse_interval(schedule_interval),
        parse_interval(histogram_interval),
    ) else {
        return Ok(());
    };
    let minimum = schedule_secs.saturating_add(histogram_secs);
    if detection_window_seconds < minimum {
        anyhow::bail!(
            "{WINDOW_FLOOR_RULE}: detection_window_seconds ({}) is under the floor of {} \
             (schedule_interval {} + histogram_interval {})",
            detection_window_seconds,
            minimum,
            schedule_interval,
            histogram_interval
        );
    }
    Ok(())
}

/// The pair a partial update lands on: a submitted field wins, an absent one keeps the row's.
fn merged_interval_pair(
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> (String, String) {
    (
        req.schedule_interval
            .clone()
            .unwrap_or_else(|| existing.schedule_interval.clone()),
        req.histogram_interval
            .clone()
            .unwrap_or_else(|| existing.histogram_interval.clone()),
    )
}

/// Skips unchanged pairs: the full-body PUT resends them, and rejecting would strand rows.
fn validated_intervals(
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> Result<()> {
    let (schedule, histogram) = merged_interval_pair(req, existing);
    // A row whose persisted interval cannot parse must still accept an edit that leaves it alone.
    if req
        .schedule_interval
        .as_ref()
        .is_none_or(|v| *v == existing.schedule_interval)
        && req
            .histogram_interval
            .as_ref()
            .is_none_or(|v| *v == existing.histogram_interval)
    {
        return Ok(());
    }
    // An unparseable value never matches, so it reaches the rule instead of being skipped.
    if let (Ok(schedule_secs), Ok(histogram_secs), Ok(stored_schedule), Ok(stored_histogram)) = (
        parse_interval(&schedule),
        parse_interval(&histogram),
        parse_interval(&existing.schedule_interval),
        parse_interval(&existing.histogram_interval),
    ) && (schedule_secs, histogram_secs) == (stored_schedule, stored_histogram)
    {
        return Ok(());
    }
    validate_interval_pair(&schedule, &histogram)
}

/// Same grandfathering as `validated_intervals`: a stored row that already violates the rule
/// stays editable, and only an edit that touches either field is held to it.
fn validated_detection_window(
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> Result<()> {
    let (schedule, histogram) = merged_interval_pair(req, existing);
    let window = req
        .detection_window_seconds
        .unwrap_or(existing.detection_window_seconds);
    // The coverage floor reads histogram_interval, so an edit to it is held to the rule too.
    if req
        .schedule_interval
        .as_ref()
        .is_none_or(|v| *v == existing.schedule_interval)
        && req
            .histogram_interval
            .as_ref()
            .is_none_or(|v| *v == existing.histogram_interval)
        && req
            .detection_window_seconds
            .is_none_or(|v| v == existing.detection_window_seconds)
    {
        return Ok(());
    }
    validate_detection_window(&schedule, &histogram, window)?;
    // The schedule does not size the grid, so a schedule-only edit keeps an over-limit row
    // editable.
    if req
        .histogram_interval
        .as_ref()
        .is_none_or(|v| *v == existing.histogram_interval)
        && req
            .detection_window_seconds
            .is_none_or(|v| v == existing.detection_window_seconds)
    {
        return Ok(());
    }
    validate_detection_window_cap(&histogram, window)
}

/// Same grandfathering as `validated_detection_window`: only an edit to either field is judged.
fn validated_training_window(
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> Result<()> {
    if req
        .training_window_days
        .is_none_or(|v| v == existing.training_window_days)
        && req
            .histogram_interval
            .as_ref()
            .is_none_or(|v| *v == existing.histogram_interval)
    {
        return Ok(());
    }
    let (_, histogram) = merged_interval_pair(req, existing);
    let days = req
        .training_window_days
        .unwrap_or(existing.training_window_days)
        .max(1);
    validate_training_window(&histogram, days)
}

/// §4.1.1 grandfathering: a stored violating row stays editable; a grid-touching edit is not.
fn validated_custom_sql(
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> Result<()> {
    match custom_sql_to_validate(req, existing) {
        Some((sql, histogram)) => validate_custom_sql_grid(sql, &histogram, None),
        None => Ok(()),
    }
}

/// The SQL and interval an update must validate; None when the edit leaves them as stored.
fn custom_sql_to_validate<'a>(
    req: &'a UpdateAnomalyConfigRequest,
    existing: &'a infra::table::entity::anomaly_detection_config::Model,
) -> Option<(&'a str, String)> {
    if req
        .custom_sql
        .as_ref()
        .is_none_or(|v| existing.custom_sql.as_deref() == Some(v.as_str()))
        && req
            .histogram_interval
            .as_ref()
            .is_none_or(|v| *v == existing.histogram_interval)
        && req
            .query_mode
            .as_ref()
            .is_none_or(|v| *v == existing.query_mode)
    {
        return None;
    }
    let query_mode = req.query_mode.as_deref().unwrap_or(&existing.query_mode);
    // The other mode's leftover SQL is not the query the detector runs (see G4's verdict).
    if !query_mode.eq_ignore_ascii_case("custom_sql") {
        return None;
    }
    let sql = req
        .custom_sql
        .as_deref()
        .or(existing.custom_sql.as_deref())?;
    let (_, histogram) = merged_interval_pair(req, existing);
    Some((sql, histogram))
}

/// P1.11 on create: the GROUP BY guard needs the stream's fields, which only a schema read gives.
#[cfg(feature = "enterprise")]
async fn checked_create_group_by(org_id: &str, req: &CreateAnomalyConfigRequest) -> Result<()> {
    let Some(sql) = req
        .custom_sql
        .as_deref()
        .filter(|_| req.query_mode == "custom_sql")
    else {
        return Ok(());
    };
    // An unreadable schema skips the guard; the run notice still reports the dropped rows.
    let Some(fields) = stream_field_names(org_id, "new", &req.stream_name, &req.stream_type).await
    else {
        return Ok(());
    };
    validate_custom_sql_grid(sql, &req.histogram_interval, Some(&fields)).map_err(validation_error)
}

/// P1.11 on update, only when the SQL, interval or mode changes, so an old detector still saves.
#[cfg(feature = "enterprise")]
async fn checked_update_group_by(
    org_id: &str,
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> Result<()> {
    let Some((sql, histogram)) = custom_sql_to_validate(req, existing) else {
        return Ok(());
    };
    let stream = group_by_stream(sql, existing);
    let Some(fields) =
        stream_field_names(org_id, &existing.anomaly_id, &stream, &existing.stream_type).await
    else {
        return Ok(());
    };
    validate_custom_sql_grid(sql, &histogram, Some(&fields)).map_err(validation_error)
}

/// The stream the edited SQL reads; a SQL with no single stream keeps the stored one.
#[cfg(feature = "enterprise")]
fn group_by_stream(
    sql: &str,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> String {
    stream_name_from_sql(sql, &existing.stream_type)
        .unwrap_or_else(|_| existing.stream_name.clone())
}

/// §4.1.1: an AST walk, because substring checks lose to nesting, comments and IANA names.
/// With `stream_fields` it also holds GROUP BY to the bucket alone (P1.11).
fn validate_custom_sql_grid(
    sql: &str,
    histogram_interval: &str,
    stream_fields: Option<&HashSet<String>>,
) -> Result<()> {
    use std::ops::ControlFlow;
    let statements = Parser::parse_sql(&PostgreSqlDialect {}, sql)
        .map_err(|e| anyhow::anyhow!("custom_sql could not be parsed: {e}"))?;
    // visit_statements, because a Query can hold a DELETE behind WITH or in a subquery.
    if !matches!(statements.as_slice(), [Statement::Query(_)])
        || visit_statements(&statements, |statement| {
            if matches!(statement, Statement::Query(_)) {
                ControlFlow::Continue(())
            } else {
                ControlFlow::Break(())
            }
        })
        .is_break()
    {
        anyhow::bail!("custom_sql must be exactly one SELECT statement");
    }
    // §4.5 (D9): only the interval-equality rule needs the stored interval's parse.
    let config_interval_secs = parse_interval(histogram_interval).ok();
    let walk = visit_expressions(&statements, |expr| {
        match validated_histogram_call(expr, config_interval_secs, histogram_interval) {
            Ok(()) => ControlFlow::Continue(()),
            Err(e) => ControlFlow::Break(e),
        }
    });
    if let ControlFlow::Break(e) = walk {
        return Err(e);
    }
    #[cfg(feature = "enterprise")]
    if let Some(error) =
        stream_fields.and_then(|fields| custom_group_by::custom_group_by_error(sql, fields))
    {
        anyhow::bail!(error);
    }
    #[cfg(not(feature = "enterprise"))]
    let _ = stream_fields;
    Ok(())
}

/// One `histogram()` call held to §4.1.1's four rules; every other expression passes through.
fn validated_histogram_call(
    expr: &Expr,
    config_interval_secs: Option<i64>,
    configured_interval: &str,
) -> Result<()> {
    let Expr::Function(func) = expr else {
        return Ok(());
    };
    if !func.name.to_string().eq_ignore_ascii_case("histogram") {
        return Ok(());
    }
    let args: &[FunctionArg] = match &func.args {
        FunctionArguments::List(list) => &list.args,
        _ => &[],
    };
    if args.len() > 2 {
        anyhow::bail!(
            "custom_sql histogram() must not take a timezone or origin argument: the detector's \
             grid is UTC on the date_bin origin, and a shifted grid never lines up with it"
        );
    }
    let Some(interval_arg) = args.get(1) else {
        anyhow::bail!(
            "custom_sql histogram() must state its interval explicitly, e.g. \
             histogram(_timestamp, '{configured_interval}'): an omitted interval is injected \
             at query time and desyncs from the config's grid"
        );
    };
    let raw = interval_arg.to_string();
    let raw = raw.trim().trim_matches(|c| c == '\'' || c == '"');
    let sql_secs = custom_sql_interval_seconds(raw)?;
    if let Some(config_secs) = config_interval_secs
        && sql_secs != config_secs
    {
        anyhow::bail!(
            "custom_sql histogram() interval '{raw}' does not equal the config's \
             histogram_interval '{configured_interval}': the two grids would never line up"
        );
    }
    Ok(())
}

/// The engine's own interval grammar, compared as µs-equivalent seconds ("300s" == "5m").
fn custom_sql_interval_seconds(interval: &str) -> Result<i64> {
    let interval = interval.trim();
    let split = interval
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(interval.len());
    let (number, unit) = interval.split_at(split);
    let number: i64 = number.parse().map_err(|_| {
        anyhow::anyhow!("custom_sql histogram() interval '{interval}' is not a number plus unit")
    })?;
    let unit_seconds = match unit.trim().to_ascii_lowercase().as_str() {
        "second" | "seconds" | "sec" | "secs" | "s" => 1,
        "minute" | "minutes" | "min" | "mins" | "m" => 60,
        "hour" | "hours" | "hr" | "hrs" | "h" => 3600,
        "day" | "days" | "d" => 86400,
        "month" | "months" | "mon" | "year" | "years" | "y" => anyhow::bail!(
            "custom_sql histogram() interval '{interval}' uses a calendar unit with no fixed \
             stride; use seconds, minutes, hours or days"
        ),
        _ => anyhow::bail!(
            "custom_sql histogram() interval '{interval}' has an unsupported unit; use seconds, \
             minutes, hours or days"
        ),
    };
    number.checked_mul(unit_seconds).ok_or_else(|| {
        anyhow::anyhow!("custom_sql histogram() interval '{interval}' is out of range")
    })
}

/// G4. True for the aggregations that grow with population size and carry no normalizer.
/// Reads the combined form the row stores, so `count` and `count(*)` are one config.
fn is_count_aggregation(detection_function: &str) -> bool {
    let normalized = detection_function.trim().to_ascii_lowercase();
    normalized == "count" || normalized.starts_with("count(")
}

/// G4. Whether one predicate restricts the population to an error subset.
fn is_error_predicate(field: &str, operator: &str, value: &str) -> bool {
    let operator = operator.trim();
    // A negated or downward comparison selects the healthy majority, not the error subset.
    if !matches!(operator, "=" | "==" | ">" | ">=") {
        return false;
    }
    let value = value.trim().trim_matches('\'').trim_matches('"');
    // `priority = 'critical'` on a ticket stream is an ordinary slice, so the severity word
    // only restricts when the column it sits on is a severity column.
    if field_has_token(field, &["level", "severity", "status"]) && is_error_word(value) {
        return true;
    }
    // A bare 5xx number carries no error meaning off a status column: `zip_code = 500` and
    // `area_code = 503` are ordinary values, which a `contains("code")` test would refuse.
    if !field_has_token(field, &["status"]) {
        return false;
    }
    let Ok(parsed) = value.parse::<i64>() else {
        return false;
    };
    let lower_bound = if operator == ">" {
        // `status > 499` names the same band as `>= 500`; saturating keeps a huge literal out.
        parsed.saturating_add(1)
    } else {
        parsed
    };
    SERVER_ERROR_BAND.contains(&lower_bound)
}

/// G4. Matches whole tokens rather than substrings, so `terror_logs` is not an error stream.
fn is_error_word(token: &str) -> bool {
    let token = token.trim().to_ascii_lowercase();
    ERROR_VOCABULARY.contains(&token.as_str())
}

/// G4. Whole-token field matching, so `status_code` counts as a status column but
/// `zip_code` and `error_code` do not.
fn field_has_token(field: &str, wanted: &[&str]) -> bool {
    field
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|token| wanted.contains(&token.to_ascii_lowercase().as_str()))
}

/// G4. An error-named stream is the error subset of an application's activity, so a bare
/// count of it carries the same ambiguity as a filtered one.
fn stream_name_is_error_restricted(stream_name: &str) -> bool {
    stream_name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(is_error_word)
}

/// G4. Reads the structured filter list; an entry it cannot parse is not a restriction,
/// because an unrelated payload bug must not surface as a denominator refusal.
fn filters_are_error_restricted(filters: Option<&serde_json::Value>) -> bool {
    let Some(serde_json::Value::Array(entries)) = filters else {
        return false;
    };
    entries.iter().any(|entry| {
        let (Some(field), Some(operator), Some(value)) = (
            entry.get("field").and_then(|v| v.as_str()),
            entry.get("operator").and_then(|v| v.as_str()),
            entry.get("value").and_then(json_scalar_as_string),
        ) else {
            return false;
        };
        is_error_predicate(field, operator, &value)
    })
}

/// G4. The filter `value` arrives as a string from the UI but a client may post a number.
fn json_scalar_as_string(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// G4. Finds an error restriction anywhere in the SQL, not only in a WHERE clause: the same
/// defect is expressible as a CASE inside the aggregate.
fn custom_sql_is_error_restricted(sql: &str) -> bool {
    sql_tokens(sql)
        .windows(3)
        .any(|w| is_error_predicate(&w[0], &w[1], &w[2]))
}

/// G4. custom_sql is the only mode that can carry a denominator, and a division is how it
/// does: `errors / total` is a rate, `errors` alone is not.
fn custom_sql_has_division(sql: &str) -> bool {
    sql_tokens(sql).iter().any(|token| token == "/")
}

/// G4. A crude scanner, deliberately: it only has to surface `field op value` triples and
/// bare operators, and a full SQL parse here would be a second dialect to keep in step.
fn sql_tokens(sql: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut chars = sql.chars().peekable();
    let mut in_string = false;
    while let Some(c) = chars.next() {
        if in_string {
            current.push(c);
            if c == '\'' {
                in_string = false;
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        // A comment's own slashes and dashes would otherwise read as a division or operator.
        if c == '-' && chars.peek() == Some(&'-') {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            for skipped in chars.by_ref() {
                if skipped == '\n' {
                    break;
                }
            }
            continue;
        }
        if c == '/' && chars.peek() == Some(&'*') {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            let mut previous = ' ';
            for skipped in chars.by_ref() {
                if previous == '*' && skipped == '/' {
                    break;
                }
                previous = skipped;
            }
            continue;
        }
        if c.is_ascii_alphanumeric() || c == '_' || c == '.' {
            current.push(c);
            continue;
        }
        if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
        if c == '\'' {
            in_string = true;
            current.push(c);
            continue;
        }
        if "<>=!/".contains(c) {
            // `>=` and `!=` must stay one token or the operator reads as a bare `>`.
            match tokens.last_mut() {
                Some(last) if last.len() == 1 && "<>=!".contains(last.as_str()) => last.push(c),
                _ => tokens.push(c.to_string()),
            }
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// G4. Classifies a detection target's denominator from the config alone.
fn count_denominator_verdict(
    detection_function: &str,
    stream_name: &str,
    query_mode: &str,
    filters: Option<&serde_json::Value>,
    custom_sql: Option<&str>,
) -> DenominatorVerdict {
    if !is_count_aggregation(detection_function) {
        return DenominatorVerdict::NotACount;
    }
    // The mode picks the query the detector actually runs, so the other mode's leftover
    // field on the row is not part of this config and must not decide the verdict.
    let custom_sql_mode = query_mode.eq_ignore_ascii_case("custom_sql");
    let sql = custom_sql_mode.then_some(custom_sql).flatten();
    let error_restricted = stream_name_is_error_restricted(stream_name)
        || (!custom_sql_mode && filters_are_error_restricted(filters))
        || sql.is_some_and(custom_sql_is_error_restricted);
    if !error_restricted {
        // An unrestricted count IS its own population; nothing is missing.
        return DenominatorVerdict::Present;
    }
    // Filters mode expresses exactly one aggregate, so a denominator is inexpressible there.
    match sql {
        Some(sql) if custom_sql_has_division(sql) => DenominatorVerdict::Present,
        _ => DenominatorVerdict::Absent,
    }
}

/// G4. The pure denominator rule create and update share, so the two cannot drift apart.
fn validate_denominator(
    detection_function: &str,
    stream_name: &str,
    query_mode: &str,
    filters: Option<&serde_json::Value>,
    custom_sql: Option<&str>,
) -> Result<()> {
    match count_denominator_verdict(
        detection_function,
        stream_name,
        query_mode,
        filters,
        custom_sql,
    ) {
        // Self-marked as a 400: this rule is reached through `validate_config_request`, whose
        // other callers read its error directly rather than through `create_config`'s wrapper.
        DenominatorVerdict::Absent => Err(validation_error(anyhow::anyhow!(
            "a count over an error-restricted population carries no denominator, so 20 errors \
             in 330,000 requests and 20 in 200 are the same number to the detector. Express it \
             as a rate or ratio instead: in custom_sql mode divide the error count by the total \
             count, or pick an aggregation that is already normalized."
        ))),
        DenominatorVerdict::Present | DenominatorVerdict::NotACount => Ok(()),
    }
}

/// The series a partial update lands on: a submitted field wins, an absent one keeps the
/// row's. The function is compared in its combined form because that is what the row stores.
fn merged_series_definition(
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> SeriesDefinition {
    SeriesDefinition {
        detection_function: req
            .detection_function
            .as_deref()
            .map(|f| combine_detection_fn(f, req.detection_function_field.as_deref()))
            .unwrap_or_else(|| existing.detection_function.clone()),
        query_mode: req
            .query_mode
            .clone()
            .unwrap_or_else(|| existing.query_mode.clone()),
        filters: req.filters.clone().or_else(|| existing.filters.clone()),
        custom_sql: req
            .custom_sql
            .clone()
            .or_else(|| existing.custom_sql.clone()),
        stream_name: existing.stream_name.clone(),
    }
}

/// The filter list as rows, so absent, `null`, `{}` and `[]` all compare as "no filters" —
/// the same equivalence `update_config` applies when it decides what to persist.
fn filter_rows(filters: Option<&serde_json::Value>) -> Vec<serde_json::Value> {
    filters
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
}

/// The persisted series, for comparison against the merged one.
fn stored_series_definition(
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> SeriesDefinition {
    SeriesDefinition {
        detection_function: existing.detection_function.clone(),
        query_mode: existing.query_mode.clone(),
        filters: existing.filters.clone(),
        custom_sql: existing.custom_sql.clone(),
        stream_name: existing.stream_name.clone(),
    }
}

/// G4. Validates the merged row only when the submitted fields actually differ from the
/// persisted ones, so a row already broken on disk stays administrable — including a row
/// whose stored function cannot be read, which never reaches the rule while it is untouched.
fn validated_denominator(
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> Result<()> {
    let merged = merged_series_definition(req, existing);
    if merged.defines_the_same_query_as(&stored_series_definition(existing)) {
        return Ok(());
    }
    validate_denominator(
        &merged.detection_function,
        &merged.stream_name,
        &merged.query_mode,
        merged.filters.as_ref(),
        merged.custom_sql.as_deref(),
    )
}

/// Validates the merged function only when it differs from the persisted one, so a row
/// already carrying an unusable function stays administrable — it can still be renamed,
/// moved, disabled or repaired, exactly as the denominator rule allows.
fn validated_detection_function(
    req: &UpdateAnomalyConfigRequest,
    existing: &infra::table::entity::anomaly_detection_config::Model,
) -> Result<()> {
    let merged = merged_series_definition(req, existing);
    if merged.detection_function == existing.detection_function {
        return Ok(());
    }
    validate_detection_function(&merged.detection_function)
}

/// Collapses the `filters` shapes that mean "no filters" to `[]`; rejects any other non-array.
fn normalize_request_filters(
    filters: Option<serde_json::Value>,
) -> Result<Option<serde_json::Value>> {
    let Some(value) = filters else {
        return Ok(None);
    };
    match value {
        serde_json::Value::Array(ref entries) => {
            validate_filter_operators(entries)?;
            Ok(Some(value))
        }
        serde_json::Value::Null => Ok(Some(serde_json::json!([]))),
        serde_json::Value::Object(ref map) if map.is_empty() => Ok(Some(serde_json::json!([]))),
        // The value itself is never echoed back: it is caller-controlled JSON.
        other => anyhow::bail!(
            "filters must be a JSON array, got a JSON {}",
            json_type(&other)
        ),
    }
}

/// Rejects an operator the enterprise query builder cannot express. Accepting one would
/// persist a filter that silently drops out of the query, scoring the unfiltered stream.
fn validate_filter_operators(entries: &[serde_json::Value]) -> Result<()> {
    for entry in entries {
        let Some(operator) = entry.get("operator").and_then(|v| v.as_str()) else {
            continue;
        };
        if !SUPPORTED_FILTER_OPERATORS.contains(&operator.trim().to_lowercase().as_str()) {
            anyhow::bail!("unsupported filter operator: {operator}");
        }
    }
    Ok(())
}

/// Names a JSON value's type for an error message, without disclosing the value.
fn json_type(value: &serde_json::Value) -> &'static str {
    match value {
        serde_json::Value::Null => "null",
        serde_json::Value::Bool(_) => "boolean",
        serde_json::Value::Number(_) => "number",
        serde_json::Value::String(_) => "string",
        serde_json::Value::Array(_) => "array",
        serde_json::Value::Object(_) => "object",
    }
}

/// Combine a detection function name and optional field into the DB storage form.
/// E.g. ("avg", Some("cpu_millicores")) → "avg(cpu_millicores)"
///      ("count", _) → "count(*)"
///      ("avg(cpu_millicores)", _) → "avg(cpu_millicores)"  (already combined, pass-through)
fn combine_detection_fn(function: &str, field: Option<&str>) -> String {
    if function.contains('(') {
        return function.to_string();
    }
    match function {
        "count" => "count(*)".to_string(),
        other => match field {
            Some(f) if !f.is_empty() => format!("{}({})", other, f),
            _ => function.to_string(),
        },
    }
}

/// Execute a SQL query for anomaly detection and return time-series data points
///
/// `start_time` and `end_time` are microseconds since epoch. The search service uses
/// these for partition pruning — the SQL itself does not need a WHERE _timestamp clause.
#[cfg(feature = "enterprise")]
pub async fn execute_anomaly_query(
    org_id: &str,
    query_sql: &str,
    start_time: i64,
    end_time: i64,
    anomaly_id: &str,
    stream_type: &str,
) -> Result<Vec<o2_enterprise::enterprise::anomaly_detection::types::QueryDataPoint>> {
    log::info!(
        "[anomaly_detection {}] executing query: sql={}, start_time_us={}, end_time_us={}",
        anomaly_id,
        query_sql,
        start_time,
        end_time
    );

    // Resolved here rather than threaded through the enterprise query-executor boundary,
    // whose registered Fn signature is fixed and shared by every anomaly query path.
    let metadata = resolve_query_metadata(org_id, anomaly_id).await;
    let size = anomaly_search_size(metadata.as_ref(), start_time, end_time);
    let value_column = metadata.and_then(|m| m.value_column);
    let trace_id = config::ider::generate_trace_id();
    let mut req = anomaly_search_request(query_sql, start_time, end_time, size);
    let streams = config::meta::sql::resolve_stream_names(query_sql)
        .map_err(|e| anyhow::anyhow!("[anomaly_detection {anomaly_id}] invalid SQL: {e}"))?;
    let resp = search_service::streaming::collect::search_partition_mode(
        &trace_id,
        org_id,
        "",
        &mut req,
        StreamType::from(stream_type),
        streams,
        None,
        String::new(),
        tracing::Span::current(),
        false,
    )
    .await
    .map_err(|e| anyhow::anyhow!("[anomaly_detection {anomaly_id}] search failed: {e}"))?;

    log::info!(
        "[anomaly_detection {anomaly_id}] trace_id {trace_id}: search returned {} hits, took {} ms",
        resp.hits.len(),
        resp.took
    );
    // A full page may have dropped buckets, and a sparse series could revoke a healthy model.
    if resp.hits.len() as i64 >= size {
        anyhow::bail!(
            "[anomaly_detection {anomaly_id}] search reached its {size}-row limit, so the series may be cut"
        );
    }
    parse_search_results_to_timeseries(&resp, anomaly_id, value_column.as_deref())
}

/// Rows a complete series fits in: every bucket the window meets, never below the legacy size.
#[cfg(feature = "enterprise")]
fn anomaly_search_size(metadata: Option<&QueryMetadata>, start_time: i64, end_time: i64) -> i64 {
    let buckets = metadata
        .and_then(|m| parse_interval(&m.histogram_interval).ok())
        .filter(|secs| *secs > 0)
        .map(|secs| {
            let interval_us = secs.saturating_mul(1_000_000);
            let window_us = end_time.saturating_sub(start_time).max(0);
            // At most `ceil(window / interval) + 1` buckets meet the window; one more spots a cut.
            window_us / interval_us + i64::from(window_us % interval_us != 0) + 2
        });
    buckets.map_or(ANOMALY_SEARCH_SIZE, |b| b.max(ANOMALY_SEARCH_SIZE))
}

/// The anomaly search request; only the window and size vary.
#[cfg(feature = "enterprise")]
fn anomaly_search_request(
    query_sql: &str,
    start_time: i64,
    end_time: i64,
    size: i64,
) -> config::meta::search::Request {
    config::meta::search::Request {
        query: config::meta::search::Query {
            sql: query_sql.to_string(),
            from: 0,
            size,
            start_time,
            end_time,
            track_total_hits: false,
            uses_zo_fn: false,
            query_fn: None,
            ..Default::default()
        },
        encoding: config::meta::search::RequestEncoding::Empty,
        regions: vec![],
        clusters: vec![],
        timeout: 0,
        // Untagged, this multi-day training scan routes to the interactive nodes serving the UI.
        search_type: Some(config::meta::search::SearchEventType::DerivedStream),
        search_event_context: None,
        // Late data never invalidates a cached window, so every run rescans its window.
        use_cache: false,
        use_index: true,
        clear_cache: false,
        local_mode: None,
        agent_options: None,
        raw_streams: None,
    }
}

/// The config snapshot one run reads; `None` on lookup failure keeps the legacy fallback.
#[cfg(feature = "enterprise")]
async fn resolve_query_metadata(org_id: &str, anomaly_id: &str) -> Option<QueryMetadata> {
    let key = (org_id.to_string(), anomaly_id.to_string());
    if let Ok(cache) = QUERY_METADATA_CACHE.read()
        && let Some((metadata, cached_at)) = cache.get(&key)
        && cached_at.elapsed() < QUERY_METADATA_TTL
    {
        return Some(metadata.clone());
    }

    let db = get_orm_client_ro().await;
    // A failed read is not cached, so the legacy fallback lasts one run, not a full TTL.
    let model = anomaly_config_table::get_by_id(db, org_id, anomaly_id)
        .await
        .inspect_err(|e| {
            log::warn!(
                "[anomaly_detection {anomaly_id}] could not load config for query metadata: {e}"
            )
        })
        .ok()??;

    let metadata = QueryMetadata::from_model(&model);
    if let Ok(mut cache) = QUERY_METADATA_CACHE.write() {
        cache.insert(key, (metadata.clone(), Instant::now()));
    }
    Some(metadata)
}

/// The stream's field names, or `None` when the schema cannot be read, which keeps the single call.
#[cfg(feature = "enterprise")]
async fn stream_field_names(
    org_id: &str,
    anomaly_id: &str,
    stream_name: &str,
    stream_type: &str,
) -> Option<HashSet<String>> {
    match infra::schema::get_cache(org_id, stream_name, StreamType::from(stream_type)).await {
        Ok(cache) => Some(cache.fields_map().keys().cloned().collect()),
        Err(e) => {
            log::warn!(
                "[anomaly_detection {anomaly_id}] could not read the schema of '{stream_name}': {e}"
            );
            None
        }
    }
}

/// Update-path hook; only bounds staleness on the serving node, the TTL covers the rest.
#[cfg(feature = "enterprise")]
fn invalidate_query_metadata_cache(org_id: &str, anomaly_id: &str) {
    if let Ok(mut cache) = QUERY_METADATA_CACHE.write() {
        cache.remove(&(org_id.to_string(), anomaly_id.to_string()));
    }
}

/// The value column a config declares, or `None` when it declares none.
///
/// Only custom_sql mode has one: filter mode's builder emits `AS value` itself, and there
/// `detection_function`'s field names the input column to aggregate, not the output column.
#[cfg(feature = "enterprise")]
fn declared_value_column(query_mode: &str, detection_function: &str) -> Option<String> {
    use o2_enterprise::enterprise::anomaly_detection::detector::split_detection_function;

    if !query_mode.eq_ignore_ascii_case("custom_sql") {
        return None;
    }
    let (_, field) = split_detection_function(detection_function);
    field.filter(|f| !f.trim().is_empty())
}

/// Parse search results into time-series data points.
///
///
/// `value_column` is the config-declared column carrying the metric; `None` keeps the
/// legacy name fallback.
#[cfg(feature = "enterprise")]
fn parse_search_results_to_timeseries(
    results: &config::meta::search::Response,
    anomaly_id: &str,
    value_column: Option<&str>,
) -> Result<Vec<o2_enterprise::enterprise::anomaly_detection::types::QueryDataPoint>> {
    use o2_enterprise::enterprise::anomaly_detection::types::QueryDataPoint;

    // A truncated hit set would read as a sparse series and could revoke a healthy model.
    if results.is_partial {
        anyhow::bail!(
            "[anomaly_detection {anomaly_id}] search returned partial results — not usable as evidence"
        );
    }

    let mut data_points = Vec::new();
    let mut skipped = 0usize;
    let mut timestamp_failures = 0usize;
    let mut value_failures = 0usize;

    if let Some(first) = results.hits.first()
        && let Some(obj) = first.as_object()
    {
        let keys: Vec<&str> = obj.keys().map(|s| s.as_str()).collect();
        log::info!(
            "[anomaly_detection {}] result fields: {:?}",
            anomaly_id,
            keys
        );
    }

    for hit in &results.hits {
        let timestamp_us = match extract_timestamp_from_hit(hit) {
            Ok(ts) => ts,
            Err(e) => {
                log::warn!(
                    "[anomaly_detection {}] skipping hit — timestamp parse failed: {} | hit={}",
                    anomaly_id,
                    e,
                    hit
                );
                skipped += 1;
                timestamp_failures += 1;
                continue;
            }
        };
        let value = match extract_value_from_hit(hit, value_column) {
            Ok(v) => v,
            Err(e) => {
                log::warn!(
                    "[anomaly_detection {}] skipping hit — value parse failed: {} | hit={}",
                    anomaly_id,
                    e,
                    hit
                );
                skipped += 1;
                value_failures += 1;
                continue;
            }
        };

        data_points.push(QueryDataPoint {
            timestamp_us,
            value,
        });
    }

    if skipped > 0 {
        log::warn!(
            "[anomaly_detection {}] parsed {}/{} hits ({} skipped)",
            anomaly_id,
            data_points.len(),
            results.hits.len(),
            skipped
        );
    }

    // Total extraction loss on a non-empty result set is a misconfigured column, not an
    // absence of data. Returning Ok(empty) here is what made that present as "no data".
    // The message names the column that actually failed: value is only read once the
    // timestamp parsed, so a timestamp failure must never be reported as a value one.
    if data_points.is_empty() && !results.hits.is_empty() {
        let timestamp_problem = format!(
            "no usable timestamp column (expected one of: {})",
            TIMESTAMP_COLUMNS.join(", ")
        );
        let value_problem = format!(
            "no usable value column ({})",
            match value_column {
                Some(c) => format!("configured: '{c}'"),
                None => format!("expected one of: {}", LEGACY_VALUE_COLUMNS.join(", ")),
            }
        );
        let problem = match (timestamp_failures, value_failures) {
            (_, 0) => timestamp_problem,
            (0, _) => value_problem,
            (t, v) => format!("{t} rows had {timestamp_problem}, {v} rows had {value_problem}"),
        };
        anyhow::bail!(
            "[anomaly_detection {anomaly_id}] query returned {} rows but none were usable: {problem}; \
             columns present: [{}]",
            results.hits.len(),
            columns_present(&results.hits).join(", "),
        );
    }

    data_points.sort_by_key(|p| p.timestamp_us);

    Ok(data_points)
}

/// Extract timestamp from a search hit
#[cfg(feature = "enterprise")]
fn extract_timestamp_from_hit(hit: &serde_json::Value) -> Result<i64> {
    // Try different timestamp field names
    TIMESTAMP_COLUMNS
        .iter()
        .find_map(|field_name| hit.get(field_name).and_then(timestamp_from_value))
        .ok_or_else(|| anyhow::anyhow!("No timestamp field found in search result"))
}

/// One timestamp cell as microseconds, or `None` when it is not a recognised format.
#[cfg(feature = "enterprise")]
fn timestamp_from_value(ts_value: &serde_json::Value) -> Option<i64> {
    // Numeric microseconds
    if let Some(ts_num) = ts_value.as_i64() {
        return Some(ts_num);
    }
    let ts_str = ts_value.as_str()?;
    // RFC3339 with timezone: "2026-02-20T13:15:00Z" or "2026-02-20T13:15:00+00:00"
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(ts_str) {
        return Some(dt.timestamp_micros());
    }
    // Naive datetime without timezone (OpenObserve histogram output):
    // "2026-02-20T13:15:00" — treat as UTC.
    //
    // TODO(timezone): OpenObserve histogram() always outputs UTC (origin
    // hardcoded to "2001-01-01T00:00:00", no timezone field in SearchQuery
    // proto). Arrow JSON serializer emits Timestamp(Microsecond, None) as
    // ISO 8601 strings without a "Z" or "+00:00" suffix, so we parse as
    // NaiveDateTime and attach UTC. If OpenObserve ever adds per-query
    // timezone support, update this to use the configured timezone.
    if let Ok(ndt) = chrono::NaiveDateTime::parse_from_str(ts_str, "%Y-%m-%dT%H:%M:%S") {
        return Some(ndt.and_utc().timestamp_micros());
    }
    // With fractional seconds: "2026-02-20T13:15:00.000"
    chrono::NaiveDateTime::parse_from_str(ts_str, "%Y-%m-%dT%H:%M:%S%.f")
        .ok()
        .map(|ndt| ndt.and_utc().timestamp_micros())
}

/// A declared `value_column` is authoritative: a missing one errors, never legacy-falls-back.
#[cfg(feature = "enterprise")]
fn extract_value_from_hit(hit: &serde_json::Value, value_column: Option<&str>) -> Result<f64> {
    if let Some(column) = value_column.map(str::trim).filter(|c| !c.is_empty()) {
        return hit.get(column).and_then(json_value_as_f64).ok_or_else(|| {
            anyhow::anyhow!("declared value column '{column}' is missing or non-numeric")
        });
    }

    for field_name in LEGACY_VALUE_COLUMNS {
        if let Some(val) = hit.get(field_name).and_then(json_value_as_f64) {
            return Ok(val);
        }
    }

    anyhow::bail!("No value field found in search result")
}

/// Numeric coercion shared by the declared-column and legacy-fallback paths.
#[cfg(feature = "enterprise")]
fn json_value_as_f64(value: &serde_json::Value) -> Option<f64> {
    value.as_f64().or_else(|| value.as_i64().map(|v| v as f64))
}

/// Column names the result set actually carried, for the misconfiguration diagnostic.
#[cfg(feature = "enterprise")]
fn columns_present(hits: &[serde_json::Value]) -> Vec<String> {
    hits.first()
        .and_then(|h| h.as_object())
        .map(|obj| obj.keys().cloned().collect())
        .unwrap_or_default()
}

/// Write anomaly events to the _anomalies stream.
///
/// Goes through internal gRPC ingestion so this works from any node role (including
/// scheduler nodes, which are not ingesters) and never depends on a user login: root
/// Basic auth is refused wherever native login is disabled, as on cloud.
#[cfg(feature = "enterprise")]
pub async fn write_anomalies_to_stream(
    org_id: &str,
    anomalies: Vec<serde_json::Value>,
) -> Result<()> {
    use proto::cluster_rpc;

    if anomalies.is_empty() {
        return Ok(());
    }

    let anomaly_count = anomalies.len();
    let req = cluster_rpc::IngestionRequest {
        org_id: org_id.to_string(),
        stream_type: StreamType::Logs.as_str().to_string(),
        stream_name: "_anomalies".to_string(),
        data: Some(cluster_rpc::IngestionData::from(anomalies)),
        ingestion_type: Some(cluster_rpc::IngestionType::Json.into()),
        metadata: None,
    };

    let resp = crate::ingestion::ingestion_service::ingest(req)
        .await
        .map_err(|e| anyhow::anyhow!("internal ingestion of _anomalies failed: {e}"))?;
    if resp.status_code != 200 {
        anyhow::bail!(
            "ingester returned {} writing _anomalies: {}",
            resp.status_code,
            resp.message
        );
    }

    tracing::info!(
        org_id = %org_id,
        anomaly_count,
        "Wrote anomalies to _anomalies stream"
    );

    Ok(())
}

/// Format a microsecond timestamp for alert text.
#[cfg(feature = "enterprise")]
fn fmt_alert_us(us: i64) -> String {
    chrono::DateTime::from_timestamp_micros(us)
        .map(|dt| dt.format("%Y-%m-%d %H:%M UTC").to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

/// Deep link to the detector's detail page (`alerts/detail/:id`, anomaly tab), where the
/// operator sees the score timeline and threshold behind this alert.
#[cfg(feature = "enterprise")]
fn anomaly_detail_link(org_id: &str, anomaly_id: &str) -> String {
    let cfg = config::get_config();
    format!(
        "{}{}/web/alerts/detail/{}?org_identifier={}&tab=anomalyDetection",
        cfg.common.web_url.trim_end_matches('/'),
        cfg.common.base_uri,
        anomaly_id,
        org_id
    )
}

/// `HH:MM UTC`, the clock time of the body's "since" fragment.
#[cfg(feature = "enterprise")]
fn fmt_alert_clock(us: i64) -> String {
    chrono::DateTime::from_timestamp_micros(us)
        .map(|dt| dt.format("%H:%M UTC").to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

/// What the detector measures, such as "count(*) per 15 min"; empty when the target names nothing.
#[cfg(feature = "enterprise")]
pub fn anomaly_measure(
    target: &o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget,
) -> String {
    let what = match (
        target.aggregate.as_deref().map(str::trim),
        &target.custom_sql,
    ) {
        (Some(aggregate), _) if !aggregate.is_empty() => aggregate.to_string(),
        (_, Some(_)) => "custom SQL value".to_string(),
        _ => return String::new(),
    };
    let per = parse_interval(target.histogram_interval.trim())
        .ok()
        .and_then(bucket_unit)
        .map(|(n, unit)| {
            let plural = n > 1 && matches!(unit, "hour" | "day");
            format!(" per {n} {unit}{}", if plural { "s" } else { "" })
        })
        .unwrap_or_default();
    format!("{what}{per}")
}

/// Opens the anomaly's data with the banner snapshot. Over the Slack URL limit it drops the Logs
/// raw-rows query, then the snapshot values, then the filter, then all but the stream and time.
#[cfg(feature = "enterprise")]
pub fn anomaly_explore_link(
    org_id: &str,
    anomaly_id: &str,
    stream_type: &str,
    target: &o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget,
    window_end_us: i64,
    snapshot: Option<&AnomalyLinkSnapshot>,
) -> AnomalyExploreLink {
    if window_end_us == 0 || window_end_us <= target.start_us {
        return AnomalyExploreLink::default();
    }
    let cfg = config::get_config();
    let base = format!(
        "{}{}",
        cfg.common.web_url.trim_end_matches('/'),
        cfg.common.base_uri
    );
    let Ok(base) = url::Url::parse(&base) else {
        return AnomalyExploreLink::default();
    };
    let req = ExploreLinkRequest {
        base,
        org_id,
        anomaly_id,
        stream_type,
        page: ExplorePage::of(stream_type),
        target,
        window_end_us,
        band: logs_band_columns(snapshot),
    };
    let lean = snapshot.map(|s| AnomalyLinkSnapshot {
        measure: String::new(),
        actual: None,
        lower: None,
        upper: None,
        expected: None,
        ..s.clone()
    });
    let mut last = AnomalyExploreLink::default();
    for step in req.page.link_steps() {
        let snap = if step.values { snapshot } else { lean.as_ref() };
        let Some(link) = explore_link_rung(&req, *step, snap) else {
            continue;
        };
        if link.url.len() <= MAX_LINK_URL_LEN {
            return link;
        }
        last = link;
    }
    last
}

/// One rung of [`anomaly_explore_link`]; None when the rung has nothing new to offer.
#[cfg(feature = "enterprise")]
fn explore_link_rung(
    req: &ExploreLinkRequest<'_>,
    step: LinkStep,
    snapshot: Option<&AnomalyLinkSnapshot>,
) -> Option<AnomalyExploreLink> {
    let (pairs, filter_applied) = match req.page {
        ExplorePage::Logs => logs_link_pairs(req, step.rung, step.alt_query)?,
        ExplorePage::Traces => traces_link_pairs(req, step.rung)?,
        ExplorePage::Metrics => metrics_link_pairs(req, step.rung)?,
    };
    let mut url = req.base.clone();
    let path = format!(
        "{}/web/{}",
        url.path().trim_end_matches('/'),
        req.page.name()
    );
    url.set_path(&path);
    {
        let mut query = url.query_pairs_mut();
        for (key, value) in &pairs {
            query.append_pair(key, value);
        }
        query
            .append_pair("from_anomaly", req.anomaly_id)
            .append_pair(
                "anomaly_filter_applied",
                if filter_applied { "1" } else { "0" },
            );
        for (key, value) in snapshot.map(snapshot_pairs).unwrap_or_default() {
            query.append_pair(key, &value);
        }
    }
    let label = if filter_applied {
        req.page.label()
    } else {
        UNFILTERED_LINK_LABEL
    };
    Some(AnomalyExploreLink {
        url: url.to_string(),
        label: label.to_string(),
        target: req.page.name().to_string(),
        filter_applied,
    })
}

/// Logs opens the detector's aggregate with the band, and `alt_query` carries its raw rows.
/// Its unfiltered rung already is the stream and time only.
#[cfg(feature = "enterprise")]
fn logs_link_pairs(
    req: &ExploreLinkRequest<'_>,
    rung: LinkRung,
    alt_query: bool,
) -> Option<RungPairs> {
    if rung == LinkRung::StreamOnly {
        return None;
    }
    let t = req.target;
    // The band belongs to the filtered data, so a dropped filter opens raw rows only.
    let filtered = rung == LinkRung::Filtered && !t.filter_dropped;
    let raw = logs_raw_sql(t);
    let aggregate = filtered.then(|| logs_aggregate_sql(t, &req.band)).flatten();
    if alt_query && aggregate.is_none() {
        return None;
    }
    let query = aggregate
        .or_else(|| detector_filter(t).filter(|_| filtered).map(|_| raw.clone()))
        .map(|q| config::utils::base64::encode_url(&q));
    let mut pairs = vec![
        ("stream_type", req.stream_type.to_string()),
        ("stream", t.stream.clone()),
        ("stream_value", t.stream.clone()),
        ("from", t.start_us.to_string()),
        ("to", req.window_end_us.to_string()),
        ("sql_mode", "true".to_string()),
    ];
    pairs.extend(query.map(|q| ("query", q)));
    if alt_query {
        pairs.push(("anomaly_alt_query", config::utils::base64::encode_url(&raw)));
    }
    pairs.extend([
        ("org_identifier", req.org_id.to_string()),
        ("show_histogram", "true".to_string()),
        // A URL-driven type, so Logs applies this query and time over a cached search.
        ("type", "search_scheduler".to_string()),
    ]);
    Some((pairs, filtered))
}

/// The raw rows the detector reads: its table and its WHERE, or the whole stream with no filter.
#[cfg(feature = "enterprise")]
fn logs_raw_sql(t: &o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget) -> String {
    let predicate = detector_filter(t)
        .map(|f| format!(" WHERE {f}"))
        .unwrap_or_default();
    format!("SELECT * FROM {}{predicate}", quoted_stream(&t.stream))
}

/// The detector's value per bucket with the band; None when the target names no aggregate.
#[cfg(feature = "enterprise")]
fn logs_aggregate_sql(
    t: &o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget,
    band: &[(&'static str, String)],
) -> Option<String> {
    if let Some(sql) = nonempty_text(&t.custom_sql) {
        return Some(custom_sql_with_band(&sql, band).unwrap_or(sql));
    }
    let aggregate = nonempty_text(&t.aggregate)?;
    let columns: String = band
        .iter()
        .map(|(name, value)| format!(", {value} AS {name}"))
        .collect();
    let predicate = detector_filter(t)
        .map(|f| format!(" WHERE {f}"))
        .unwrap_or_default();
    Some(format!(
        "SELECT {} AS time_bucket, {aggregate} AS value{columns} FROM {}{predicate} GROUP BY \
         time_bucket ORDER BY time_bucket",
        histogram_bucket(&t.histogram_interval),
        quoted_stream(&t.stream)
    ))
}

/// Custom SQL with the band columns added; None leaves it unchanged, as when it has its own.
#[cfg(feature = "enterprise")]
fn custom_sql_with_band(sql: &str, band: &[(&'static str, String)]) -> Option<String> {
    if band.is_empty() {
        return None;
    }
    let dialect = PostgreSqlDialect {};
    let mut statements = Parser::parse_sql(&dialect, sql).ok()?;
    let [Statement::Query(query)] = statements.as_mut_slice() else {
        return None;
    };
    let SetExpr::Select(select) = query.body.as_mut() else {
        return None;
    };
    let is_band = |name: &str| LOGS_BAND_COLUMNS.contains(&name.to_ascii_lowercase().as_str());
    let taken = select.projection.iter().any(|item| match item {
        SelectItem::ExprWithAlias { alias, .. } => is_band(&alias.value),
        SelectItem::UnnamedExpr(Expr::Identifier(ident)) => is_band(&ident.value),
        SelectItem::UnnamedExpr(Expr::CompoundIdentifier(parts)) => {
            parts.last().is_some_and(|p| is_band(&p.value))
        }
        SelectItem::UnnamedExpr(_) => false,
        // A wildcard can hold a stream column of the same name.
        _ => true,
    });
    if taken {
        return None;
    }
    let columns: Vec<String> = band
        .iter()
        .map(|(name, value)| format!("{value} AS {name}"))
        .collect();
    let mut extra = Parser::parse_sql(&dialect, &format!("SELECT {}", columns.join(", "))).ok()?;
    let [Statement::Query(extra)] = extra.as_mut_slice() else {
        return None;
    };
    let SetExpr::Select(extra) = extra.body.as_mut() else {
        return None;
    };
    select.projection.append(&mut extra.projection);
    Some(query.to_string())
}

/// The band of the alert bucket as SQL columns: a range for a value alert, the baseline of a
/// partial drop, nothing otherwise. A value whose text is not a finite number is left out.
#[cfg(feature = "enterprise")]
fn logs_band_columns(snapshot: Option<&AnomalyLinkSnapshot>) -> Vec<(&'static str, String)> {
    let Some(s) = snapshot else {
        return Vec::new();
    };
    let values = match s.kind.as_str() {
        "value" => vec![("min_value", s.lower), ("max_value", s.upper)],
        "partial_drop" => vec![("expected_value", s.expected)],
        _ => Vec::new(),
    };
    values
        .into_iter()
        .filter_map(|(name, v)| v.and_then(link_number).map(|text| (name, text)))
        .collect()
}

/// Traces reads `filter` as plain search text; an empty one clears a search left in the box.
#[cfg(feature = "enterprise")]
fn traces_link_pairs(req: &ExploreLinkRequest<'_>, rung: LinkRung) -> Option<RungPairs> {
    if rung == LinkRung::StreamOnly {
        return None;
    }
    let t = req.target;
    let filtered = rung == LinkRung::Filtered;
    let filter = detector_filter(t).filter(|_| filtered).unwrap_or_default();
    let pairs = vec![
        ("stream", t.stream.clone()),
        ("from", t.start_us.to_string()),
        ("to", req.window_end_us.to_string()),
        ("org_identifier", req.org_id.to_string()),
        ("tab", "spans".to_string()),
        ("show_histogram", "true".to_string()),
        ("filter", filter.to_string()),
    ];
    Some((pairs, filtered && !t.filter_dropped))
}

/// Metrics opens Visualize with the detector's own query and both chart axes.
#[cfg(feature = "enterprise")]
fn metrics_link_pairs(req: &ExploreLinkRequest<'_>, rung: LinkRung) -> Option<RungPairs> {
    let t = req.target;
    let mut pairs = vec![
        ("org_identifier", req.org_id.to_string()),
        ("stream_name", t.stream.clone()),
    ];
    let time = [
        ("from", t.start_us.to_string()),
        ("to", req.window_end_us.to_string()),
    ];
    let chart = match rung {
        LinkRung::StreamOnly => {
            pairs.extend(time);
            return Some((pairs, false));
        }
        LinkRung::Filtered => metrics_chart(t, true)?,
        // Custom SQL with no WHERE has no unfiltered rung; metrics_chart then gives None.
        LinkRung::Unfiltered if t.custom_sql.is_some() || detector_filter(t).is_some() => {
            metrics_chart(t, false)?
        }
        LinkRung::Unfiltered => return None,
    };
    pairs.extend([
        ("query_type", "sql".to_string()),
        ("query", config::utils::base64::encode_url(&chart.sql)),
        (
            "metrics_data",
            metrics_panel_seed(&t.stream, &chart.sql, &chart.x, &chart.y),
        ),
    ]);
    pairs.extend(time);
    Some((pairs, chart.filter_applied))
}

/// The detector's custom SQL with its own axes, else its aggregate per bucket.
#[cfg(feature = "enterprise")]
fn metrics_chart(
    t: &o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget,
    with_filter: bool,
) -> Option<MetricsChart> {
    if let Some(sql) = nonempty_text(&t.custom_sql) {
        let sql = if with_filter {
            sql
        } else {
            custom_sql_without_where(&sql)?
        };
        return Some(MetricsChart {
            sql,
            x: nonempty_text(&t.x_alias)?,
            y: nonempty_text(&t.y_alias)?,
            filter_applied: with_filter,
        });
    }
    let aggregate = nonempty_text(&t.aggregate)?;
    let bucket = histogram_bucket(&t.histogram_interval);
    let filter = detector_filter(t).filter(|_| with_filter);
    let predicate = filter.map(|f| format!(" WHERE {f}")).unwrap_or_default();
    Some(MetricsChart {
        sql: format!(
            "SELECT {bucket} AS x_axis_1, {aggregate} AS y_axis_1 FROM {}{predicate} GROUP BY \
             x_axis_1 ORDER BY x_axis_1",
            quoted_stream(&t.stream)
        ),
        x: "x_axis_1".to_string(),
        y: "y_axis_1".to_string(),
        filter_applied: with_filter && !t.filter_dropped,
    })
}

#[cfg(feature = "enterprise")]
fn nonempty_text(s: &Option<String>) -> Option<String> {
    s.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The detector's bucket expression; no interval lets the histogram pick its own.
#[cfg(feature = "enterprise")]
fn histogram_bucket(interval: &str) -> String {
    let interval = interval.trim();
    if interval.is_empty() {
        "histogram(_timestamp)".to_string()
    } else {
        format!("histogram(_timestamp, '{}')", interval.replace('\'', "''"))
    }
}

/// Custom SQL with its WHERE removed; None when it has no WHERE or does not parse as one SELECT.
#[cfg(feature = "enterprise")]
fn custom_sql_without_where(sql: &str) -> Option<String> {
    let mut statements = Parser::parse_sql(&PostgreSqlDialect {}, sql).ok()?;
    let [Statement::Query(query)] = statements.as_mut_slice() else {
        return None;
    };
    let SetExpr::Select(select) = query.body.as_mut() else {
        return None;
    };
    select.selection.take()?;
    Some(query.to_string())
}

/// The `metrics_data` blob (v1) that Visualize decodes; `query` alone leaves the axes empty.
#[cfg(feature = "enterprise")]
fn metrics_panel_seed(stream: &str, sql: &str, x: &str, y: &str) -> String {
    let axis = |name: &str| serde_json::json!({"label": name, "alias": name, "column": name, "color": null});
    let blob = serde_json::json!({
        "v": 1,
        "data": {
            "type": "line",
            "queryType": "sql",
            "queries": [{
                "query": sql,
                "customQuery": true,
                "fields": {
                    "stream": stream,
                    "stream_type": "metrics",
                    "x": [axis(x)],
                    "y": [axis(y)],
                },
            }],
        },
    });
    config::utils::base64::encode_url(&blob.to_string())
}

#[cfg(feature = "enterprise")]
fn detector_filter(
    t: &o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget,
) -> Option<&str> {
    t.filter.as_deref().map(str::trim).filter(|f| !f.is_empty())
}

#[cfg(feature = "enterprise")]
fn quoted_stream(stream: &str) -> String {
    format!("\"{}\"", stream.replace('"', "\"\""))
}

/// The banner values; a value the alert does not have is left out.
#[cfg(feature = "enterprise")]
fn snapshot_pairs(s: &AnomalyLinkSnapshot) -> Vec<(&'static str, String)> {
    let mut pairs = vec![
        ("anomaly_start", s.start_us.to_string()),
        ("anomaly_end", s.end_us.to_string()),
    ];
    if !s.kind.is_empty() {
        pairs.push(("anomaly_kind", s.kind.clone()));
    }
    if !s.measure.is_empty() {
        pairs.push(("anomaly_measure", s.measure.clone()));
    }
    for (key, value) in [
        ("anomaly_actual", s.actual),
        ("anomaly_lower", s.lower),
        ("anomaly_upper", s.upper),
        ("anomaly_expected", s.expected),
    ] {
        if let Some(text) = value.and_then(link_number) {
            pairs.push((key, text));
        }
    }
    pairs
}

/// A link value to four places; None when the text is not finite, as rounding a huge one gives inf.
#[cfg(feature = "enterprise")]
fn link_number(v: f64) -> Option<String> {
    let text = ((v * 10_000.0).round() / 10_000.0).to_string();
    text.parse::<f64>()
        .is_ok_and(f64::is_finite)
        .then_some(text)
}

/// The count and unit of a bucket width, the largest unit that divides it.
#[cfg(feature = "enterprise")]
fn bucket_unit(secs: i64) -> Option<(i64, &'static str)> {
    match secs {
        s if s <= 0 => None,
        s if s % 86_400 == 0 => Some((s / 86_400, "day")),
        s if s % 3600 == 0 => Some((s / 3600, "hour")),
        s if s % 60 == 0 => Some((s / 60, "min")),
        s => Some((s, "sec")),
    }
}

/// One honestly-labeled message per alert kind: a score-space deviation, a value-space
/// drop, an absence, and a recovery are different claims and must not share a phrasing.
#[cfg(feature = "enterprise")]
fn anomaly_alert_message(
    ctx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
    link: &str,
) -> String {
    let body = anomaly_alert_body(ctx);
    let verb = if ctx.kind
        == o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertKind::Recovery
    {
        "Anomaly recovered"
    } else {
        "Anomaly detected"
    };
    format!(
        "{verb} in stream '{}' (anomaly name: '{}'): {body} | details: {link}",
        ctx.stream_name, ctx.config_name
    )
}

/// The kind specific middle of the message, which a template reads as `{alert_description}`.
#[cfg(feature = "enterprise")]
fn anomaly_alert_body(
    ctx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> String {
    use o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertKind;
    let window = format!(
        "{}\u{2013}{}",
        fmt_alert_us(ctx.window_start_us),
        fmt_alert_us(ctx.window_end_us)
    );
    match ctx.kind {
        // A continuing absence stores only its first bucket, so the body names no end time.
        AnomalyAlertKind::Absence => format!(
            "No data for this detector's query since {}",
            absence_clock(ctx)
        ),
        AnomalyAlertKind::PartialDrop => {
            let worst = ctx.worst_actual_value.unwrap_or(0.0);
            match (ctx.max_deviation_percent, ctx.worst_expected) {
                (Some(dev), Some(expected)) => format!(
                    "data volume dropped in window {window} | worst value: {worst:.2}, \
                     {dev:.1}% below its learned median ~{expected:.2}"
                ),
                _ => format!("data volume dropped in window {window} | worst value: {worst:.2}"),
            }
        }
        AnomalyAlertKind::Recovery => {
            format!("a full detection run found no anomalies in window {window}")
        }
        AnomalyAlertKind::Value => value_anomaly_body(ctx, &window),
    }
}

/// The headline, the reading line and the count; a fragment drops when its value is missing,
/// and the score stays a template variable, because the body speaks in the metric's units.
#[cfg(feature = "enterprise")]
fn value_anomaly_body(
    ctx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
    window: &str,
) -> String {
    let mut parts = vec![anomaly_headline(ctx)];
    parts.extend(reading_line(ctx));
    parts.push(format!(
        "{} in window {window}",
        anomaly_count_phrase(ctx.anomaly_count)
    ));
    parts.join(" | ")
}

/// "Actual X, expected L to U, since HH:MM UTC", or the fragments of it the run has.
#[cfg(feature = "enterprise")]
fn reading_line(
    ctx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(actual) = ctx.worst_actual_value {
        parts.push(format!("Actual {actual:.2}"));
        if let (Some(lower), Some(upper)) = (ctx.worst_expected_lower, ctx.worst_expected_upper) {
            parts.push(format!("expected {lower:.2} to {upper:.2}"));
        }
    }
    if let Some(us) = ctx.first_anomaly_us {
        parts.push(format!("since {}", fmt_alert_clock(us)));
    }
    let mut line = parts.join(", ");
    if let Some(first) = line.get_mut(0..1) {
        first.make_ascii_uppercase();
    }
    (!line.is_empty()).then_some(line)
}

#[cfg(feature = "enterprise")]
fn anomaly_count_phrase(count: i32) -> String {
    if count == 1 {
        "1 anomaly".to_string()
    } else {
        format!("{count} anomalies")
    }
}

/// The worst point's change from its expected value in the metric's own units, one decimal.
/// None when either side is missing or the expected value is 0.
#[cfg(feature = "enterprise")]
fn value_change_percent(
    ctx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> Option<f64> {
    let (actual, expected) = (ctx.worst_actual_value?, ctx.worst_expected?);
    if expected == 0.0 || !actual.is_finite() || !expected.is_finite() {
        return None;
    }
    let change = ((actual - expected) / expected.abs() * 1000.0).round() / 10.0;
    Some(if change == 0.0 { 0.0 } else { change })
}

/// The start of an absence as the body and the headline name it.
#[cfg(feature = "enterprise")]
fn absence_clock(
    ctx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> String {
    fmt_alert_clock(ctx.window_start_us)
}

/// One sentence of what went wrong, in value space only: never the score, which is not the metric.
#[cfg(feature = "enterprise")]
fn anomaly_headline(
    ctx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> String {
    use o2_enterprise::enterprise::anomaly_detection::types::{AnomalyAlertKind, BandDirection};
    let stream = &ctx.stream_name;
    match ctx.kind {
        AnomalyAlertKind::Recovery => format!("{stream} recovered"),
        // P1.12 step 5: the body sentence, lower-cased, as the reply puts it after a prefix.
        AnomalyAlertKind::Absence => {
            format!(
                "no data for this detector's query since {}",
                absence_clock(ctx)
            )
        }
        AnomalyAlertKind::Value | AnomalyAlertKind::PartialDrop => {
            match value_change_percent(ctx) {
                Some(change) if change > 0.0 => {
                    format!("{stream} rose {change:.1}% above expected")
                }
                Some(change) if change < 0.0 => {
                    format!("{stream} dropped {:.1}% below expected", -change)
                }
                _ => match ctx.worst_direction {
                    Some(BandDirection::Above) => {
                        format!("{stream} is above the expected range")
                    }
                    Some(BandDirection::Below) => {
                        format!("{stream} is below the expected range")
                    }
                    None => format!("{stream} is anomalous"),
                },
            }
        }
    }
}

/// The webhook JSON body; `deviation_kind` names which space `max_deviation_percent` is in.
#[cfg(feature = "enterprise")]
fn anomaly_alert_payload(
    ctx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
    message: &str,
    link: &str,
) -> serde_json::Value {
    use o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertKind;
    let alert_type = match ctx.kind {
        AnomalyAlertKind::Recovery => "anomaly_detection_recovery",
        _ => "anomaly_detection",
    };
    let deviation_kind = match ctx.kind {
        AnomalyAlertKind::Value => Some("score_over_threshold"),
        AnomalyAlertKind::PartialDrop => Some("value_below_expected"),
        _ => None,
    };
    serde_json::json!({
        "text": message,
        "alert_type": alert_type,
        // The same field an alert recovery carries, so one webhook can read
        // both message classes without knowing which produced it.
        "alert_status": if ctx.kind == AnomalyAlertKind::Recovery { "resolved" } else { "firing" },
        "kind": ctx.kind,
        "anomaly_id": ctx.anomaly_id,
        "config_name": ctx.config_name,
        "org_id": ctx.org_id,
        "stream_name": ctx.stream_name,
        "anomaly_count": ctx.anomaly_count,
        // Both predate the nullable kinds and were always numeric; strict parsers break on null.
        "max_deviation_percent": ctx.max_deviation_percent.unwrap_or(0.0),
        "deviation_kind": deviation_kind,
        "worst_actual_value": ctx.worst_actual_value.unwrap_or(0.0),
        "expected_value": ctx.worst_expected,
        "score": ctx.score,
        "threshold": ctx.threshold,
        "window_start": fmt_alert_us(ctx.window_start_us),
        "window_end": fmt_alert_us(ctx.window_end_us),
        "link": link,
        "message": message,
        "timestamp": chrono::Utc::now().to_rfc3339(),
        // D20 rule 7: set by the chart attach, and empty with no reachable chart.
        "chart_url": "",
    })
}

/// Send an anomaly alert (or recovery message) to the configured destination.
///
/// The downtime check the anomaly scheduler asks before it sends, registered next to the sender.
#[cfg(feature = "enterprise")]
pub fn downtime_is_muted(
    org_id: &str,
    anomaly_id: &str,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<String>> + Send>> {
    let (org_id, anomaly_id) = (org_id.to_string(), anomaly_id.to_string());
    Box::pin(async move { muted_by_downtime(&org_id, &anomaly_id).await })
}

/// `custom_sql` equalities, then plain `=` filters, then `key:value` tags, on the Anomaly target.
#[cfg(feature = "enterprise")]
async fn muted_by_downtime(org_id: &str, anomaly_id: &str) -> Option<String> {
    if !crate::alerts::downtimes::any_for(
        org_id,
        config::meta::downtimes::TargetModule::AnomalyDetections,
    ) {
        return None;
    }
    let row = anomaly_config_table::get_by_id(get_orm_client_rw().await, org_id, anomaly_id)
        .await
        .ok()
        .flatten()?;
    let folder_id = pk_to_name(Some(&row.folder_id)).await;
    let tags: Vec<String> = row
        .tags
        .and_then(|tags| serde_json::from_value(tags).ok())
        .unwrap_or_default();
    let semantic_groups = crate::db::system_settings::get_semantic_field_groups(org_id).await;
    let dims = o2_enterprise::enterprise::downtimes::scope::anomaly_dimensions(
        crate::alerts::downtimes::anomaly_sql(&row.query_mode, row.custom_sql.as_deref()),
        crate::alerts::downtimes::anomaly_filters(&row.query_mode, row.filters.as_ref()),
        &tags,
        &semantic_groups,
    );
    crate::alerts::downtimes::active_for_anomaly(
        org_id,
        anomaly_id,
        &folder_id,
        &dims,
        config::utils::time::now_micros(),
    )
    .map(|downtime| downtime.id)
}

/// `Ok(false)` for a skip that never delivers; a non 2xx answer is a `DestinationRejected`.
#[cfg(feature = "enterprise")]
pub async fn send_anomaly_alert(
    destination_id: String,
    actx: o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> anyhow::Result<bool> {
    // A manual run's send re-checks the requester: the destination may have changed since.
    match actx.requester.clone() {
        Some(user) => {
            let send = deliver_anomaly_alert(destination_id, actx);
            crate::alerts::notifications::send::as_human_sender(user, send).await
        }
        None => deliver_anomaly_alert(destination_id, actx).await,
    }
}

#[cfg(feature = "enterprise")]
async fn deliver_anomaly_alert(
    destination_id: String,
    actx: o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> anyhow::Result<bool> {
    use crate::alerts::notifications::notify::{resolve, send};
    let org_id = actx.org_id.clone();
    let explicit =
        crate::alerts::notifications::org_default::load_override(&org_id, actx.template.as_deref())
            .await;
    let mut ctx = anomaly_notification_context(&actx);
    let result = match resolve(&org_id, &destination_id, &explicit, ctx.kind).await {
        Ok(resolved) => {
            attach_anomaly_chart(&actx, &resolved, &mut ctx).await;
            send(&org_id, &resolved, None, &mut ctx).await.map(|_| ())
        }
        Err(e) => Err(e),
    };
    anomaly_send_outcome(result, &actx.anomaly_id)
}

/// D20: each Content template, and a custom one with `{chart_url}`, gets the chart. The bytes
/// go only to the channels that carry them, and a local base drops the URL (rule 12).
#[cfg(feature = "enterprise")]
async fn attach_anomaly_chart(
    actx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
    resolved: &crate::alerts::notifications::notify::Resolved,
    ctx: &mut crate::alerts::notifications::NotificationContext,
) {
    use crate::alerts::notifications::chart;
    if !template_wants_anomaly_chart(&resolved.effective) {
        log::info!(
            "[ALERT_CHART] anomaly {} template has no chart",
            actx.anomaly_id
        );
        chart::chart_event("template_off");
        return;
    }
    let (wants_url, wants_png) = anomaly_chart_use(
        &resolved.effective.template.kind,
        &resolved.destination_type,
        chart::web_url_is_local(),
    );
    if !wants_url && !wants_png {
        log::info!(
            "[ALERT_CHART] anomaly {} sends without a chart: ZO_WEB_URL is a local or private \
             address that the receiver cannot load",
            actx.anomaly_id
        );
        chart::chart_event("local_base");
        return;
    }
    let current: Vec<chart::AnomalySeriesPoint> = actx
        .current_points
        .iter()
        .map(|p| chart::AnomalySeriesPoint {
            ts_us: p.ts_us,
            value: p.value,
            lower: p.lower,
            upper: p.upper,
            is_anomaly: p.is_anomaly,
            is_absence: p.is_absence,
            is_partial_drop: p.is_partial_drop,
        })
        .collect();
    let req = chart::AnomalyChartRequest {
        org_id: &actx.org_id,
        anomaly_id: &actx.anomaly_id,
        anomaly_name: &actx.config_name,
        stream_name: &actx.stream_name,
        model_version: actx.model_version,
        window_end_us: actx.window_end_us,
        judged_end_us: actx.judged_end_us,
        bucket_seconds: actx.bucket_seconds,
        current: &current,
    };
    let Some((url, payload)) = chart::build_anomaly_chart(&req).await else {
        return;
    };
    set_anomaly_chart_url(ctx, wants_url.then_some(url));
    // Several detectors fire on one tick, so an anomaly send waits briefly for a render permit.
    ctx.chart_png = if wants_png {
        chart::render_png_waiting(&payload, &actx.anomaly_id)
            .await
            .map(Arc::new)
    } else {
        None
    };
}

/// `(url, png)` a send takes of a built chart; on a local base only a byte destination of a
/// Content template keeps it (rule 12).
#[cfg(feature = "enterprise")]
fn anomaly_chart_use(
    kind: &config::meta::destinations::TemplateKind,
    destination: &config::meta::destinations::DestinationType,
    local_base: bool,
) -> (bool, bool) {
    use config::meta::destinations::{DestinationType, TemplateKind};

    use crate::alerts::notifications::{ChannelFormat, derive_channel_format};
    let slack_app = matches!(destination, DestinationType::SlackApp(_));
    let bytes = slack_app
        || matches!(destination, DestinationType::Email(_))
        || matches!(derive_channel_format(destination), ChannelFormat::Discord);
    match kind {
        TemplateKind::Content if bytes => (true, true),
        // A custom body carries the chart as a link, except on the Slack app, which uploads it.
        _ => (!local_base, slack_app),
    }
}

/// The chart URL of the send, also in the `chart_url` field of the legacy webhook body.
#[cfg(feature = "enterprise")]
fn set_anomaly_chart_url(
    ctx: &mut crate::alerts::notifications::NotificationContext,
    url: Option<String>,
) {
    if let Some(url) = url.clone()
        && let Some(legacy) = ctx.legacy_payload.take()
    {
        ctx.legacy_payload = Some(crate::alerts::notifications::LegacyPayload::new(
            move || {
                let mut body = legacy.build();
                body["chart_url"] = serde_json::Value::from(url.as_str());
                body
            },
        ));
    }
    ctx.chart_url = url;
}

/// Each Content template charts, whatever `chart.enabled` says; a custom one only with
/// `{chart_url}` in its body (D20 rules 2 and 3).
#[cfg(feature = "enterprise")]
fn template_wants_anomaly_chart(
    effective: &crate::alerts::notifications::org_default::EffectiveTemplate,
) -> bool {
    use config::meta::destinations::TemplateKind;
    let template = &effective.template;
    match template.kind {
        TemplateKind::Content => true,
        TemplateKind::Custom => template.body.contains("{chart_url}"),
    }
}

/// Unsendable destinations (missing, pipeline, no org member recipient) skip as `Ok(false)`.
#[cfg(feature = "enterprise")]
fn anomaly_send_outcome(
    result: Result<(), crate::alerts::notifications::notify::NotifyError>,
    anomaly_id: &str,
) -> anyhow::Result<bool> {
    use crate::alerts::notifications::notify::{NotifyError, SkipReason};
    match result {
        Ok(()) => Ok(true),
        Err(NotifyError::Skipped(SkipReason::NoOrgMemberRecipient)) => Ok(false),
        Err(NotifyError::Skipped(_)) => Ok(true),
        Err(e @ (NotifyError::DestinationNotFound(_) | NotifyError::NotAlertDestination(_))) => {
            log::warn!("[anomaly_detection {anomaly_id}] {e}");
            Ok(false)
        }
        Err(NotifyError::Rejected { status, body }) => Err(
            o2_enterprise::enterprise::anomaly_detection::query_executor::DestinationRejected {
                status,
                // The body lands in the run history error column, so a long page is cut.
                body: body.chars().take(REJECTION_BODY_MAX_CHARS).collect(),
            }
            .into(),
        ),
        Err(e) => Err(e.into()),
    }
}

/// The shared path's context for one anomaly message (Backend section 6 field mapping).
#[cfg(feature = "enterprise")]
fn anomaly_notification_context(
    actx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> crate::alerts::notifications::NotificationContext {
    use config::meta::alerts::{
        level::AlertLevel,
        notification_kind::{NotificationEvent, NotificationKind},
    };
    use o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertKind;

    use crate::alerts::notifications::{
        LegacyPayload, NotificationContext, STATUS_FIRING, STATUS_RESOLVED,
    };

    let link = anomaly_detail_link(&actx.org_id, &actx.anomaly_id);
    let explore = alert_explore_link(actx);
    // Without a data link the detail page takes the green button, so no second button repeats it.
    let (alert_url, alert_url_label, alert_detail_url, alert_detail_label) =
        if explore.url.is_empty() {
            (
                link.clone(),
                DETAIL_LINK_LABEL.to_string(),
                String::new(),
                String::new(),
            )
        } else {
            (
                explore.url.clone(),
                explore.label.clone(),
                link.clone(),
                DETAIL_LINK_LABEL.to_string(),
            )
        };
    let recovery = actx.kind == AnomalyAlertKind::Recovery;
    let (level, level_str) = match actx.kind {
        AnomalyAlertKind::Value => (AlertLevel::Critical, "critical"),
        AnomalyAlertKind::PartialDrop => (AlertLevel::Warning, "warning"),
        AnomalyAlertKind::Absence => (AlertLevel::NoData, "no_data"),
        AnomalyAlertKind::Recovery => (AlertLevel::Ok, "ok"),
    };
    let event = if recovery {
        NotificationEvent::Resolved
    } else {
        actx.event
    };
    let legacy_ctx = actx.clone();
    let legacy_link = link.clone();
    let now = now_micros();
    NotificationContext {
        org_name: actx.org_id.clone(),
        stream_type: actx.stream_type.clone(),
        stream_name: actx.stream_name.clone(),
        alert_name: actx.config_name.clone(),
        alert_agg_value: actx
            .worst_actual_value
            .map(|v| format!("{v:.2}"))
            .unwrap_or_default(),
        alert_level: level_str.to_string(),
        alert_status: if recovery {
            STATUS_RESOLVED
        } else {
            STATUS_FIRING
        }
        .to_string(),
        episode_id: Some(actx.anomaly_id.clone()),
        alert_start_time: fmt_local_us(actx.window_start_us),
        alert_end_time: fmt_local_us(actx.window_end_us),
        alert_start_time_millis: (actx.window_start_us / 1000).to_string(),
        alert_end_time_millis: (actx.window_end_us / 1000).to_string(),
        alert_url,
        alert_url_label,
        alert_detail_url,
        alert_detail_label,
        alert_trigger_time: now,
        alert_trigger_time_str: fmt_local_us(now),
        alert_description: anomaly_alert_body(actx),
        context_attributes: anomaly_attributes(actx, &link, &explore),
        level: Some(level),
        kind: NotificationKind::Anomaly,
        event,
        cluster_name: config::get_cluster_name(),
        legacy_payload: Some(LegacyPayload::new(move || {
            let message = anomaly_alert_message(&legacy_ctx, &legacy_link);
            anomaly_alert_payload(&legacy_ctx, &message, &legacy_link)
        })),
        // A detector name is free text, so a Custom email escapes it as the other kinds do.
        render_hints: crate::alerts::notifications::context::RenderHints {
            escape_email_attributes: true,
            ..Default::default()
        },
        slack_thread: anomaly_thread_hint(actx),
        ..Default::default()
    }
}

/// The data link of one alert, with the alert's own readings for the banner of the page.
#[cfg(feature = "enterprise")]
fn alert_explore_link(
    actx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> AnomalyExploreLink {
    let Some(target) = actx
        .explore
        .as_ref()
        .filter(|_| actx.window_start_us != 0 && actx.window_end_us > actx.window_start_us)
    else {
        return AnomalyExploreLink::default();
    };
    let snapshot = alert_link_snapshot(actx, target);
    anomaly_explore_link(
        &actx.org_id,
        &actx.anomaly_id,
        &actx.stream_type,
        target,
        alert_link_end_us(actx),
        snapshot.as_ref(),
    )
}

/// An absence run window is its first empty bucket only, so its link runs to the firing run's end.
#[cfg(feature = "enterprise")]
fn alert_link_end_us(
    actx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> i64 {
    use o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertKind;
    match actx.kind {
        AnomalyAlertKind::Absence => actx.window_end_us.max(actx.judged_end_us),
        _ => actx.window_end_us,
    }
}

/// A recovery has no worst reading, so its link carries no snapshot; an absence carries no numbers.
#[cfg(feature = "enterprise")]
fn alert_link_snapshot(
    actx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
    target: &o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget,
) -> Option<AnomalyLinkSnapshot> {
    use o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertKind;
    let (kind, readings) = match actx.kind {
        AnomalyAlertKind::Value => ("value", true),
        AnomalyAlertKind::PartialDrop => ("partial_drop", true),
        AnomalyAlertKind::Absence => ("absence", false),
        AnomalyAlertKind::Recovery => return None,
    };
    let reading = |v: Option<f64>| v.filter(|_| readings);
    Some(AnomalyLinkSnapshot {
        start_us: actx.window_start_us,
        end_us: alert_link_end_us(actx),
        kind: kind.to_string(),
        measure: anomaly_measure(target),
        actual: reading(actx.worst_actual_value),
        lower: reading(actx.worst_expected_lower),
        upper: reading(actx.worst_expected_upper),
        expected: actx
            .worst_expected
            .filter(|_| matches!(actx.kind, AnomalyAlertKind::PartialDrop)),
    })
}

/// The Slack app threads on this; a context from before `judged_end_us` posts one-off as before,
/// because the leader's order check would drop an event with no data time.
#[cfg(feature = "enterprise")]
fn anomaly_thread_hint(
    actx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
) -> Option<crate::alerts::notifications::context::SlackThreadHint> {
    use o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertKind;
    (actx.judged_end_us > 0).then(|| crate::alerts::notifications::context::SlackThreadHint {
        first_anomaly_us: actx.first_anomaly_us,
        data_us: actx.judged_end_us,
        bucket_end_us: actx.window_end_us,
        gap_us: actx.thread_gap_secs.saturating_mul(1_000_000),
        closes: actx.kind == AnomalyAlertKind::Recovery,
        thread_headline: Some(anomaly_headline(actx)),
        model_version: actx.model_version,
        recovered_at_us: actx.recovered_at_us,
    })
}

/// The anomaly variables, formatted as `value_anomaly_body` formats them.
#[cfg(feature = "enterprise")]
fn anomaly_attributes(
    actx: &o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertContext,
    link: &str,
    explore: &AnomalyExploreLink,
) -> Vec<(String, String)> {
    use o2_enterprise::enterprise::anomaly_detection::types::AnomalyAlertKind;
    let two = |v: Option<f64>| v.map(|v| format!("{v:.2}")).unwrap_or_default();
    let kind = serde_json::to_value(actx.kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    let deviation_kind = match actx.kind {
        AnomalyAlertKind::Value => "score_over_threshold",
        AnomalyAlertKind::PartialDrop => "value_below_expected",
        _ => "",
    };
    let bucket = bucket_unit(actx.bucket_seconds)
        .map(|(n, unit)| format!("{n}-{unit} buckets"))
        .unwrap_or_default();
    [
        ("anomaly_id", actx.anomaly_id.clone()),
        ("anomaly_name", actx.config_name.clone()),
        ("anomaly_kind", kind),
        ("anomaly_count", actx.anomaly_count.to_string()),
        ("anomaly_headline", anomaly_headline(actx)),
        (
            "max_deviation_percent",
            actx.max_deviation_percent
                .map(|v| format!("{v:.1}"))
                .unwrap_or_default(),
        ),
        ("deviation_kind", deviation_kind.to_string()),
        ("worst_actual_value", two(actx.worst_actual_value)),
        ("worst_expected", two(actx.worst_expected)),
        ("expected_lower", two(actx.worst_expected_lower)),
        ("expected_upper", two(actx.worst_expected_upper)),
        (
            "value_change_percent",
            value_change_percent(actx)
                .map(|v| format!("{v:+.1}"))
                .unwrap_or_default(),
        ),
        (
            "anomaly_started",
            actx.first_anomaly_us.map(fmt_alert_us).unwrap_or_default(),
        ),
        ("anomaly_bucket", bucket),
        ("score", two(actx.score)),
        ("threshold", two(actx.threshold)),
        ("anomaly_score", score_line(actx.score, actx.threshold)),
        ("window_start", fmt_alert_us(actx.window_start_us)),
        ("window_end", fmt_alert_us(actx.window_end_us)),
        ("anomaly_url", link.to_string()),
        ("anomaly_explore_url", explore.url.clone()),
        ("anomaly_explore_label", explore.label.clone()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect()
}

/// `0.91 vs 0.80`, or the score alone when the config has no threshold.
#[cfg(feature = "enterprise")]
fn score_line(score: Option<f64>, threshold: Option<f64>) -> String {
    match (score, threshold) {
        (Some(s), Some(t)) => format!("{s:.2} vs {t:.2}"),
        (Some(s), None) => format!("{s:.2}"),
        _ => String::new(),
    }
}

/// The alert convention for the standard time fields: server local time with no suffix.
#[cfg(feature = "enterprise")]
pub(crate) fn fmt_local_us(us: i64) -> String {
    use chrono::TimeZone;
    chrono::Local
        .timestamp_micros(us)
        .single()
        .map(|t| t.format("%Y-%m-%dT%H:%M:%S").to_string())
        .unwrap_or_else(|| "N/A".to_string())
}

#[cfg(test)]
mod tests {
    // ── Feature 2: priority & tags on anomaly configs ───────────────────────

    /// Tags round-trip through the create request, and an absent `tags` key
    /// yields an empty list rather than failing — every pre-Feature-2 client
    /// omits it.
    #[test]
    fn test_create_request_tags_default_to_empty() {
        let without: CreateAnomalyConfigRequest = serde_json::from_str(
            r#"{"name":"a","stream_name":"s","stream_type":"logs","query_mode":"filters",
                "detection_function":"count","histogram_interval":"5m",
                "schedule_interval":"15m","detection_window_seconds":3600}"#,
        )
        .unwrap();
        assert!(without.tags.is_empty());
        assert_eq!(without.priority, None);
    }

    /// The create path must store the NORMALIZED form, so a tag means the same
    /// thing on an anomaly config as on an alert and one filter matches both.
    #[test]
    fn test_anomaly_tags_normalize_exactly_like_alert_tags() {
        let raw = vec![
            "  PROD  ".to_string(),
            "Service:Checkout".to_string(),
            "prod".to_string(),
            "".to_string(),
        ];
        let normalized = config::meta::alerts::tags::normalize_tags(&raw).unwrap();
        assert_eq!(normalized, vec!["prod", "service:checkout"]);
    }

    /// Invalid tags are rejected on anomaly configs too, naming the offender —
    /// the same contract the alerts path has.
    #[test]
    fn test_anomaly_invalid_tag_is_rejected_and_named() {
        let err = config::meta::alerts::tags::normalize_tags(&["1bad".to_string()]).unwrap_err();
        assert!(err.to_string().contains("1bad"), "got: {err}");
    }

    /// Priority ids must be the SAME as the alerts table's, since one column
    /// mapping and one enum serve both. If these ever diverge, a P2 anomaly
    /// and a P2 alert would store different integers.
    #[test]
    fn test_anomaly_priority_ids_match_the_alert_scale() {
        use config::meta::alerts::priority::AlertPriority;
        for (p, id) in [
            (AlertPriority::P1, 1),
            (AlertPriority::P2, 2),
            (AlertPriority::P3, 3),
            (AlertPriority::P4, 4),
            (AlertPriority::P5, 5),
        ] {
            assert_eq!(p.to_i32(), id);
        }
    }

    /// PROBE: does serde distinguish "absent" from "explicit null" for the
    /// double option? Written first because the answer decides whether the
    /// clear-via-null path works, or whether only the Rust-constructed
    /// `Some(None)` from the v2 handler does.
    #[test]
    fn test_update_request_priority_absent_vs_null() {
        let absent: UpdateAnomalyConfigRequest = serde_json::from_str("{}").unwrap();
        let null: UpdateAnomalyConfigRequest =
            serde_json::from_str(r#"{"priority": null}"#).unwrap();
        let set: UpdateAnomalyConfigRequest = serde_json::from_str(r#"{"priority": 3}"#).unwrap();
        assert_eq!(absent.priority, None, "absent must leave the value alone");
        assert_eq!(
            null.priority,
            Some(None),
            "explicit null must mean CLEAR, distinct from absent"
        );
        assert_eq!(
            set.priority,
            Some(Some(config::meta::alerts::priority::AlertPriority::P3))
        );
    }

    use super::*;
    // ── combine_detection_fn ────────────────────────────────────────────────

    #[test]
    fn test_combine_already_has_parens() {
        assert_eq!(combine_detection_fn("avg(cpu)", None), "avg(cpu)");
    }

    #[test]
    fn test_combine_count_returns_star() {
        assert_eq!(combine_detection_fn("count", None), "count(*)");
        assert_eq!(combine_detection_fn("count", Some("ignored")), "count(*)");
    }

    #[test]
    fn test_combine_other_with_field() {
        assert_eq!(combine_detection_fn("avg", Some("cpu")), "avg(cpu)");
        assert_eq!(combine_detection_fn("sum", Some("bytes")), "sum(bytes)");
    }

    #[test]
    fn test_combine_other_no_field() {
        assert_eq!(combine_detection_fn("avg", None), "avg");
    }

    #[test]
    fn test_combine_other_empty_field() {
        assert_eq!(combine_detection_fn("avg", Some("")), "avg");
    }

    // ── parse_interval ──────────────────────────────────────────────────────

    #[test]
    fn test_parse_interval_hours() {
        assert_eq!(parse_interval("1h").unwrap(), 3600);
        assert_eq!(parse_interval("2h").unwrap(), 7200);
        assert_eq!(parse_interval("0h").unwrap(), 0);
    }

    #[test]
    fn test_parse_interval_minutes() {
        assert_eq!(parse_interval("30m").unwrap(), 1800);
        assert_eq!(parse_interval("5m").unwrap(), 300);
    }

    #[test]
    fn test_parse_interval_seconds_and_days() {
        assert_eq!(parse_interval("10s").unwrap(), 10);
        assert_eq!(parse_interval("90s").unwrap(), 90);
        assert_eq!(parse_interval("1d").unwrap(), 86400);
    }

    #[test]
    fn test_parse_interval_invalid_suffix() {
        assert!(parse_interval("10x").is_err());
        assert!(parse_interval("abc").is_err());
        assert!(parse_interval("5").is_err());
    }

    #[test]
    fn test_parse_interval_invalid_number() {
        assert!(parse_interval("xh").is_err());
        assert!(parse_interval("xm").is_err());
    }

    // ── validate_config_request ─────────────────────────────────────────────

    fn make_valid_filters_req() -> CreateAnomalyConfigRequest {
        CreateAnomalyConfigRequest {
            name: "test".to_string(),
            description: None,
            level_half_width_seconds: None,
            stream_name: "logs".to_string(),
            stream_type: "logs".to_string(),
            query_mode: "filters".to_string(),
            filters: Some(serde_json::json!([])),
            custom_sql: None,
            detection_function: "count".to_string(),
            detection_function_field: None,
            histogram_interval: "5m".to_string(),
            schedule_interval: "1h".to_string(),
            detection_window_seconds: 7200,
            training_window_days: Some(7),
            retrain_interval_days: Some(7),
            percentile: Some(97.0),
            alert_budget_per_day: None,
            rcf_num_trees: None,
            rcf_tree_size: None,
            rcf_shingle_size: None,
            band_width: None,
            alert_direction: None,
            alert_window_buckets: None,
            alert_window_fire_pct: None,
            alert_window_recover_pct: None,
            alert_enabled: None,
            alert_destinations: vec![],
            enabled: None,
            folder_id: None,
            owner: None,
            priority: None,
            tags: vec![],
            template: None,
        }
    }

    #[test]
    fn test_validate_valid_filters_mode() {
        assert!(validate_config_request(&make_valid_filters_req()).is_ok());
    }

    /// The HTTP layer selects 400 by matching this marker, so both must move together.
    #[test]
    fn test_validation_error_is_recognisable_to_the_http_layer() {
        let err = normalize_request_filters(Some(serde_json::json!({"action": "login"})))
            .map_err(validation_error)
            .unwrap_err()
            .to_string();
        assert!(err.contains("validation error"), "unexpected error: {err}");
        assert!(err.contains("must be a JSON array"), "detail lost: {err}");
    }

    /// A row already holding `{}` would otherwise 400 the moment anything re-saved it.
    #[test]
    fn test_normalize_request_filters_collapses_the_no_filter_shapes() {
        let empty = serde_json::json!([]);
        assert_eq!(
            normalize_request_filters(Some(serde_json::json!({}))).unwrap(),
            Some(empty.clone())
        );
        assert_eq!(
            normalize_request_filters(Some(serde_json::Value::Null)).unwrap(),
            Some(empty)
        );
        assert_eq!(normalize_request_filters(None).unwrap(), None);
    }

    #[test]
    fn test_normalize_request_filters_passes_arrays_through_untouched() {
        for value in [
            serde_json::json!([]),
            serde_json::json!([{"field": "action", "operator": "=", "value": "login"}]),
        ] {
            assert_eq!(
                normalize_request_filters(Some(value.clone())).unwrap(),
                Some(value)
            );
        }
    }

    /// Every operator the UI can persist must survive validation, or a saved config would
    /// carry a filter the query builder drops — scoring the unfiltered stream.
    #[test]
    fn test_normalize_request_filters_accepts_every_ui_operator() {
        for op in [
            "=",
            "<>",
            ">=",
            "<=",
            ">",
            "<",
            "IN",
            "NOT IN",
            "str_match",
            "str_match_ignore_case",
            "match_all",
            "re_match",
            "re_not_match",
            "Contains",
            "Starts With",
            "Ends With",
            "Not Contains",
            "Is Null",
            "Is Not Null",
        ] {
            let filters = serde_json::json!([{"field": "host", "operator": op, "value": "api"}]);
            assert!(
                normalize_request_filters(Some(filters)).is_ok(),
                "UI operator `{op}` must be accepted at save time"
            );
        }
    }

    /// An operator the query builder cannot express is refused at save time rather than
    /// persisted to fail silently later.
    #[test]
    fn test_normalize_request_filters_rejects_an_unbuildable_operator() {
        let filters =
            serde_json::json!([{"field": "host", "operator": "sounds_like", "value": "api"}]);
        let err = normalize_request_filters(Some(filters))
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("unsupported filter operator"),
            "unexpected error: {err}"
        );
    }

    /// Refused rather than dropped, and the caller-controlled value is never echoed back.
    #[test]
    fn test_normalize_request_filters_rejects_any_other_shape() {
        let err = normalize_request_filters(Some(serde_json::json!({"action": "login"})))
            .unwrap_err()
            .to_string();
        assert!(err.contains("a JSON object"), "unexpected error: {err}");
        assert!(!err.contains("login"), "error echoed the value: {err}");

        assert!(normalize_request_filters(Some(serde_json::json!("a = b"))).is_err());
        assert!(normalize_request_filters(Some(serde_json::json!(7))).is_err());
        assert!(normalize_request_filters(Some(serde_json::json!(true))).is_err());
    }

    #[test]
    fn test_json_type_names_every_variant() {
        assert_eq!(json_type(&serde_json::Value::Null), "null");
        assert_eq!(json_type(&serde_json::json!(true)), "boolean");
        assert_eq!(json_type(&serde_json::json!(1)), "number");
        assert_eq!(json_type(&serde_json::json!("s")), "string");
        assert_eq!(json_type(&serde_json::json!([])), "array");
        assert_eq!(json_type(&serde_json::json!({})), "object");
    }

    #[test]
    fn test_validate_valid_custom_sql_mode() {
        let mut req = make_valid_filters_req();
        req.query_mode = "custom_sql".to_string();
        req.filters = None;
        req.custom_sql = Some("SELECT count(*) FROM logs".to_string());
        assert!(validate_config_request(&req).is_ok());
    }

    /// A negative cadence puts the due-time in the future, retraining on every tick forever.
    #[test]
    fn a_negative_or_absurd_retrain_cadence_is_rejected_at_validation() {
        assert!(validate_retrain_interval_days(0).is_ok(), "0 is Never");
        for days in [1, 7, 14, 30, 365, 36_500] {
            assert!(validate_retrain_interval_days(days).is_ok(), "{days}d");
        }
        for days in [-1, -7, -36_500, i32::MIN] {
            assert!(
                validate_retrain_interval_days(days).is_err(),
                "{days}d must be rejected"
            );
        }
        for days in [36_501, i32::MAX] {
            assert!(
                validate_retrain_interval_days(days).is_err(),
                "{days}d must be rejected"
            );
        }

        // And it is actually wired into the create path, not merely defined.
        let mut req = make_valid_filters_req();
        req.retrain_interval_days = Some(-5);
        assert!(validate_config_request(&req).is_err());
        req.retrain_interval_days = Some(0);
        assert!(validate_config_request(&req).is_ok());
    }

    #[test]
    fn test_validate_invalid_query_mode() {
        let mut req = make_valid_filters_req();
        req.query_mode = "invalid".to_string();
        assert!(validate_config_request(&req).is_err());
    }

    #[test]
    fn test_validate_filters_mode_missing_filters() {
        let mut req = make_valid_filters_req();
        req.filters = None;
        assert!(validate_config_request(&req).is_err());
    }

    #[test]
    fn test_validate_custom_sql_mode_missing_sql() {
        let mut req = make_valid_filters_req();
        req.query_mode = "custom_sql".to_string();
        req.filters = None;
        req.custom_sql = None;
        assert!(validate_config_request(&req).is_err());
    }

    mod stream_name_gate {
        use super::*;

        fn custom_sql_req(sql: &str) -> CreateAnomalyConfigRequest {
            let mut req = make_valid_filters_req();
            req.query_mode = "custom_sql".to_string();
            req.filters = None;
            req.custom_sql = Some(sql.to_string());
            req.stream_name = String::new();
            req
        }

        /// The body the AI assistant sent: a complete query and a blank stream_name.
        #[test]
        fn a_blank_stream_name_is_filled_from_the_custom_sql() {
            let mut req = custom_sql_req(
                "SELECT histogram(_timestamp, '5 minute') AS time_bucket, count(*) AS value \
                 FROM prod WHERE service_name = 'payments' GROUP BY time_bucket \
                 ORDER BY time_bucket",
            );
            checked_create_body(&mut req).expect("the stream is readable from the SQL");
            assert_eq!(req.stream_name, "prod");
        }

        #[test]
        fn a_quoted_stream_in_the_sql_is_read_unquoted() {
            let mut req = custom_sql_req(
                "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value \
                 FROM \"k8s_logs\" GROUP BY time_bucket",
            );
            checked_create_body(&mut req).unwrap();
            assert_eq!(req.stream_name, "k8s_logs");
        }

        #[test]
        fn whitespace_counts_as_blank() {
            let mut req = custom_sql_req("SELECT count(*) FROM prod");
            req.stream_name = "   ".to_string();
            checked_create_body(&mut req).unwrap();
            assert_eq!(req.stream_name, "prod");
        }

        /// A named stream is the caller's choice; the SQL does not override it.
        #[test]
        fn a_named_stream_is_kept() {
            let mut req = custom_sql_req("SELECT count(*) FROM prod");
            req.stream_name = "other".to_string();
            checked_create_body(&mut req).unwrap();
            assert_eq!(req.stream_name, "other");
        }

        #[test]
        fn filters_mode_cannot_leave_the_stream_blank() {
            let mut req = make_valid_filters_req();
            req.stream_name = String::new();
            let err = checked_create_body(&mut req).unwrap_err().to_string();
            assert!(err.contains("validation error"), "got: {err}");
            assert!(err.contains("stream_name is required"), "got: {err}");
        }

        #[test]
        fn a_query_over_several_streams_needs_the_name() {
            let mut req = custom_sql_req("SELECT count(*) FROM a JOIN b ON a.id = b.id");
            let err = checked_create_body(&mut req).unwrap_err().to_string();
            assert!(err.contains("stream_name is required"), "got: {err}");
            assert!(err.contains("several streams"), "got: {err}");
        }

        #[test]
        fn an_unparsable_query_names_the_stream_as_the_missing_piece() {
            let mut req = custom_sql_req("SELECT count(*) FROM");
            let err = checked_create_body(&mut req).unwrap_err().to_string();
            assert!(err.contains("stream_name is required"), "got: {err}");
        }

        /// `logs.prod` and `metrics.prod` share a name and are still two streams.
        #[test]
        fn two_streams_of_different_types_with_one_name_are_several() {
            let mut req = custom_sql_req(
                "SELECT count(*) FROM logs.prod a JOIN metrics.prod b ON a.id = b.id",
            );
            let err = checked_create_body(&mut req).unwrap_err().to_string();
            assert!(err.contains("several streams"), "got: {err}");
            assert!(err.contains("logs/prod"), "got: {err}");
            assert!(err.contains("metrics/prod"), "got: {err}");
        }

        /// A `logs` config over a metrics stream would name `logs/cpu`, a stream the SQL
        /// never reads, and every later access check would ask for it.
        #[test]
        fn a_stream_of_another_type_is_refused_not_adopted() {
            let mut req = custom_sql_req("SELECT count(*) FROM metrics.cpu");
            let err = checked_create_body(&mut req).unwrap_err().to_string();
            assert!(err.contains("stream_name is required"), "got: {err}");
            assert!(err.contains("metrics/cpu"), "got: {err}");
            assert!(err.contains("not a logs stream"), "got: {err}");
        }

        #[test]
        fn a_qualifier_of_the_configs_own_type_is_accepted() {
            let mut req = custom_sql_req("SELECT count(*) FROM logs.prod");
            checked_create_body(&mut req).unwrap();
            assert_eq!(req.stream_name, "prod");
            let mut req = custom_sql_req("SELECT count(*) FROM metrics.cpu");
            req.stream_type = "metrics".to_string();
            checked_create_body(&mut req).unwrap();
            assert_eq!(req.stream_name, "cpu");
        }

        /// `FROM ""` is legal SQL: the parser accepts the empty quoted identifier, so the
        /// gate must refuse it itself or the blank row comes back.
        #[test]
        fn an_empty_quoted_identifier_does_not_pass_as_a_stream() {
            for sql in [
                "SELECT count(*) FROM \"\"",
                "SELECT count(*) FROM \"   \"",
                "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value \
                 FROM \"\" GROUP BY time_bucket",
            ] {
                let mut req = custom_sql_req(sql);
                let err = checked_create_body(&mut req).expect_err(sql).to_string();
                assert!(err.contains("stream_name is required"), "{sql}: {err}");
                assert!(req.stream_name.trim().is_empty(), "{sql} wrote a name");
            }
        }

        /// The repair the update path runs on a row saved before this gate existed.
        #[test]
        fn a_blank_legacy_row_is_repaired_from_the_sql_it_will_run() {
            let stored = Some("SELECT count(*) FROM prod WHERE x = 1");
            assert_eq!(
                repaired_stream_name("", "logs", stored, None).as_deref(),
                Some("prod")
            );
            // The submitted SQL is what the row will run, so it wins over the stored one.
            assert_eq!(
                repaired_stream_name("", "logs", stored, Some("SELECT count(*) FROM other"))
                    .as_deref(),
                Some("other")
            );
        }

        #[test]
        fn the_update_repair_leaves_every_other_row_alone() {
            let stored = Some("SELECT count(*) FROM prod");
            // A named row is never renamed by its SQL.
            assert_eq!(repaired_stream_name("app", "logs", stored, None), None);
            // Nothing to read from.
            assert_eq!(repaired_stream_name("", "logs", None, None), None);
            // A blank legacy row whose SQL does not name one stream of its own type stays
            // blank rather than failing the edit.
            assert_eq!(
                repaired_stream_name("", "logs", Some("SELECT count(*) FROM metrics.cpu"), None),
                None
            );
            assert_eq!(
                repaired_stream_name("", "logs", Some("SELECT count(*) FROM \"\""), None),
                None
            );
            assert_eq!(
                repaired_stream_name(
                    "",
                    "logs",
                    Some("SELECT count(*) FROM a JOIN b ON true"),
                    None
                ),
                None
            );
        }
    }

    #[test]
    fn test_validate_invalid_histogram_interval() {
        let mut req = make_valid_filters_req();
        req.histogram_interval = "10x".to_string();
        assert!(validate_config_request(&req).is_err());
    }

    #[test]
    fn test_validate_schedule_floor() {
        let mut req = make_valid_filters_req();
        req.histogram_interval = "1s".to_string();
        req.schedule_interval = "59s".to_string();
        let err = validate_config_request(&req).unwrap_err().to_string();
        assert!(err.contains("at least 60 seconds"), "{err}");
        req.schedule_interval = "1m".to_string();
        assert!(validate_config_request(&req).is_ok());
    }

    #[test]
    fn test_validate_invalid_schedule_interval() {
        let mut req = make_valid_filters_req();
        req.schedule_interval = "bad".to_string();
        assert!(validate_config_request(&req).is_err());
    }

    // A window shorter than the schedule silently drops every bucket between two runs,
    // because the look-back caps the cursor rather than extending it.
    #[test]
    fn test_detection_window_shorter_than_schedule_is_rejected() {
        let mut req = make_valid_filters_req();
        req.schedule_interval = "1h".to_string();
        req.detection_window_seconds = 900;
        let err = validate_config_request(&req).expect_err("15m window under a 1h schedule");
        assert!(
            err.to_string().contains("never be scored"),
            "unexpected message: {err}"
        );
    }

    /// §4.3: `W == schedule` clears the cadence rule yet still misses every off-grid phase.
    #[test]
    fn test_detection_window_equal_to_schedule_is_under_the_floor() {
        let mut req = make_valid_filters_req();
        req.schedule_interval = "1h".to_string();
        req.detection_window_seconds = 3600;
        assert!(validate_config_request(&req).is_err());
        req.detection_window_seconds = 3900;
        assert!(validate_config_request(&req).is_ok());
    }

    #[test]
    fn test_non_positive_detection_window_is_rejected() {
        let mut req = make_valid_filters_req();
        req.detection_window_seconds = 0;
        assert!(validate_config_request(&req).is_err());
    }

    /// The live defect shape: it passed both older rules yet could never judge a bucket off-grid.
    #[test]
    fn the_window_that_can_never_judge_a_bucket_is_rejected() {
        let mut req = make_valid_filters_req();
        req.schedule_interval = "5m".to_string();
        req.histogram_interval = "5m".to_string();
        req.detection_window_seconds = 300;
        let err = validate_config_request(&req).expect_err("the live broken config's shape");
        let msg = err.to_string();
        assert!(
            msg.contains("600"),
            "the message must state the locally computed floor: {msg}"
        );
        assert!(
            !msg.contains("O2_ANOMALY_EDGE_SETTLE_SECONDS"),
            "the deleted margin must not be named anywhere: {msg}"
        );
    }

    /// Boundary-exact on both sides, with the schedule rule unable to fake either verdict.
    #[test]
    fn the_coverage_floor_is_boundary_exact() {
        for (histogram, histogram_secs) in [("1m", 60i64), ("5m", 300)] {
            let minimum = 1800 + histogram_secs;
            let mut req = make_valid_filters_req();
            req.schedule_interval = "30m".to_string();
            req.histogram_interval = histogram.to_string();
            req.detection_window_seconds = minimum;
            assert!(
                validate_config_request(&req).is_ok(),
                "exactly the floor must be accepted ({histogram})"
            );
            req.detection_window_seconds = minimum - 1;
            assert!(
                validate_config_request(&req).is_err(),
                "one second under the floor must be refused ({histogram})"
            );
        }
    }

    /// N7's other half: both dead formulas' minima give the wrong verdict under this floor.
    #[test]
    fn the_coverage_floor_rejects_both_dead_formulas_minima() {
        // The schedule-only formula (`W >= schedule`) accepted 1800 here; the floor refuses.
        let mut req = make_valid_filters_req();
        req.schedule_interval = "30m".to_string();
        req.histogram_interval = "5m".to_string();
        req.detection_window_seconds = 1800;
        assert!(
            validate_config_request(&req).is_err(),
            "the schedule-only minimum must be refused"
        );
        // Margin-free, this band is valid; refusing it would strand working configs.
        let mut req = make_valid_filters_req();
        req.schedule_interval = "5m".to_string();
        req.histogram_interval = "5m".to_string();
        req.detection_window_seconds = 600;
        assert!(
            validate_config_request(&req).is_ok(),
            "the margin-free floor sits at 600, not the settle-inclusive 900"
        );
        req.detection_window_seconds = 899;
        assert!(
            validate_config_request(&req).is_ok(),
            "the settle-inclusive formula must not resurrect"
        );
        req.detection_window_seconds = 599;
        assert!(validate_config_request(&req).is_err());
    }

    /// §4.6: the floor is computed locally and every surface shares one message constant.
    #[test]
    fn the_floor_message_is_the_shared_constant_with_the_computed_minimum() {
        let mut req = make_valid_filters_req();
        req.schedule_interval = "1h".to_string();
        req.histogram_interval = "5m".to_string();
        req.detection_window_seconds = 3899;
        let msg = validate_config_request(&req).unwrap_err().to_string();
        assert!(msg.contains(WINDOW_FLOOR_RULE), "one rule text: {msg}");
        assert!(msg.contains("3900"), "the computed minimum: {msg}");
    }

    // ── model_to_api_json ───────────────────────────────────────────────────

    #[test]
    fn test_model_to_api_json_replaces_integer_status() {
        let val = serde_json::json!({"name": "test", "status": 0i64});
        let result = model_to_api_json(val);
        assert!(result["status"].is_string());
    }

    #[test]
    fn test_model_to_api_json_no_status_field_unchanged() {
        let val = serde_json::json!({"name": "test"});
        let result = model_to_api_json(val);
        assert!(result.get("status").is_none());
        assert_eq!(result["name"], "test");
    }

    #[test]
    fn test_model_to_api_json_non_object_unchanged() {
        let val = serde_json::json!("just a string");
        let result = model_to_api_json(val.clone());
        assert_eq!(result, val);
    }

    // ── extract_timestamp_from_hit ──────────────────────────────────────────

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_timestamp_numeric_underscore_field() {
        let hit = serde_json::json!({"_timestamp": 1_700_000_000_000_000i64});
        assert_eq!(
            extract_timestamp_from_hit(&hit).unwrap(),
            1_700_000_000_000_000i64
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_timestamp_rfc3339_string() {
        let hit = serde_json::json!({"timestamp": "2026-02-20T13:15:00Z"});
        let ts = extract_timestamp_from_hit(&hit).unwrap();
        assert!(ts > 0);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_timestamp_naive_datetime_string() {
        let hit = serde_json::json!({"time_bucket": "2026-02-20T13:15:00"});
        let ts = extract_timestamp_from_hit(&hit).unwrap();
        assert!(ts > 0);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_timestamp_fractional_seconds() {
        let hit = serde_json::json!({"time": "2026-02-20T13:15:00.000"});
        let ts = extract_timestamp_from_hit(&hit).unwrap();
        assert!(ts > 0);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_timestamp_no_field_returns_error() {
        let hit = serde_json::json!({"value": 42.0});
        assert!(extract_timestamp_from_hit(&hit).is_err());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_timestamp_non_numeric_non_string_value() {
        let hit = serde_json::json!({"_timestamp": true});
        assert!(extract_timestamp_from_hit(&hit).is_err());
    }

    // ── extract_value_from_hit ──────────────────────────────────────────────

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_value_from_hit_value_field_f64() {
        let hit = serde_json::json!({"value": 3.25});
        assert!((extract_value_from_hit(&hit, None).unwrap() - 3.25).abs() < f64::EPSILON);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_value_from_hit_underscore_count_field() {
        let hit = serde_json::json!({"_count": 7});
        assert!((extract_value_from_hit(&hit, None).unwrap() - 7.0).abs() < f64::EPSILON);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_value_from_hit_metric_field() {
        let hit = serde_json::json!({"metric": 100.5});
        assert!((extract_value_from_hit(&hit, None).unwrap() - 100.5).abs() < f64::EPSILON);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_value_from_hit_result_field() {
        let hit = serde_json::json!({"result": 0.0});
        assert!((extract_value_from_hit(&hit, None).unwrap() - 0.0).abs() < f64::EPSILON);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_value_from_hit_no_value_field_returns_error() {
        let hit = serde_json::json!({"other_field": 99.0});
        assert!(extract_value_from_hit(&hit, None).is_err());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extract_value_from_hit_non_numeric_value_field_returns_error() {
        let hit = serde_json::json!({"value": "not_a_number"});
        assert!(extract_value_from_hit(&hit, None).is_err());
    }

    // ── (a) config-declared value column ────────────────────────────────────

    /// The data-loss bug: custom SQL naming its output column anything outside the
    /// hardcoded list produced rows that all failed extraction and were dropped.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_declared_value_column_outside_the_hardcoded_list_is_extracted() {
        let hit = serde_json::json!({"p95_value": 12.5});
        assert!(
            (extract_value_from_hit(&hit, Some("p95_value")).unwrap() - 12.5).abs() < f64::EPSILON
        );
    }

    /// Backward compatibility: a config that declares nothing keeps the legacy fallback.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_no_declared_column_still_falls_back_to_the_legacy_names() {
        let hit = serde_json::json!({"count": 42});
        assert!((extract_value_from_hit(&hit, None).unwrap() - 42.0).abs() < f64::EPSILON);
    }

    /// A declared column must win over a legacy name present in the same row, or a
    /// query selecting both its own metric and a raw `count` would score the wrong one.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_declared_column_wins_over_a_legacy_name_in_the_same_hit() {
        let hit = serde_json::json!({"count": 1.0, "latency_ms": 250.0});
        assert!(
            (extract_value_from_hit(&hit, Some("latency_ms")).unwrap() - 250.0).abs()
                < f64::EPSILON
        );
    }

    /// A declared column that the result set does not contain must not silently fall
    /// through to a legacy name: that would score a different series than configured.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_declared_column_missing_from_the_hit_is_an_error_not_a_fallback() {
        let hit = serde_json::json!({"count": 42});
        assert!(extract_value_from_hit(&hit, Some("p95_value")).is_err());
    }

    /// custom_sql mode carries the declaration in `detection_function`'s field slot, which
    /// that mode's query builder never reads — no new column, no migration.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_custom_sql_mode_declares_its_value_column() {
        assert_eq!(
            declared_value_column("custom_sql", "max(p95_value)"),
            Some("p95_value".to_string())
        );
    }

    /// Filter mode's builder emits `AS value` itself, so its field names the aggregated
    /// input column — reading it as an output column would score the wrong thing.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_filter_mode_declares_nothing() {
        assert_eq!(
            declared_value_column("filters", "avg(cpu_millicores)"),
            None
        );
    }

    /// Backward compatibility: a pre-existing custom_sql config declares nothing.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_custom_sql_config_without_a_field_declares_nothing() {
        assert_eq!(declared_value_column("custom_sql", "count(*)"), None);
        assert_eq!(declared_value_column("custom_sql", "count"), None);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn anomaly_search_size_fits_every_bucket_the_window_meets() {
        let metadata = |interval: &str| QueryMetadata {
            histogram_interval: interval.to_string(),
            value_column: None,
        };
        let day = 86_400_000_000;
        assert_eq!(
            anomaly_search_size(Some(&metadata("1m")), 0, 30 * day),
            43_202
        );
        assert_eq!(
            anomaly_search_size(Some(&metadata("1h")), 0, day),
            ANOMALY_SEARCH_SIZE
        );
        assert_eq!(
            anomaly_search_size(Some(&metadata("bogus")), 0, 30 * day),
            ANOMALY_SEARCH_SIZE
        );
        assert_eq!(anomaly_search_size(None, 0, 30 * day), ANOMALY_SEARCH_SIZE);
    }

    // ── (b) loud failure on a fully-unextractable result set ────────────────

    /// The bug presented as "no data" rather than "bad config". A non-empty result set
    /// that yields zero usable points must fail loudly and name the columns it did find.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_result_set_with_no_usable_value_column_is_a_named_error() {
        let resp = config::meta::search::Response {
            hits: vec![
                serde_json::json!({"time_bucket": "2026-02-20T13:15:00", "p95_value": 1.0,
                                   "request_count": 9}),
                serde_json::json!({"time_bucket": "2026-02-20T13:20:00", "p95_value": 2.0,
                                   "request_count": 8}),
            ],
            ..Default::default()
        };
        let err = parse_search_results_to_timeseries(&resp, "a1", None).unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains('2'), "hit count not reported: {msg}");
        assert!(
            msg.contains("p95_value"),
            "present columns not named: {msg}"
        );
        assert!(
            msg.contains("request_count"),
            "present columns not named: {msg}"
        );
    }

    /// A result set whose only time column has an unrecognised name must be reported as a
    /// timestamp problem. It used to blame the value column, which was present and fine.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_an_unrecognised_timestamp_column_is_named_as_the_failure() {
        let resp = config::meta::search::Response {
            hits: vec![
                serde_json::json!({"value": 5, "bucket_start": "2026-02-20T13:15:00"}),
                serde_json::json!({"value": 6, "bucket_start": "2026-02-20T13:30:00"}),
            ],
            ..Default::default()
        };
        let msg = parse_search_results_to_timeseries(&resp, "a1", None)
            .unwrap_err()
            .to_string();
        assert!(msg.contains("no usable timestamp column"), "{msg}");
        assert!(!msg.contains("value column"), "value blamed: {msg}");
        assert!(
            msg.contains("bucket_start"),
            "present columns not named: {msg}"
        );
    }

    /// `zo_sql_timestamp` is the Logs page's histogram alias; a query copied from there
    /// must train without renaming it.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_the_logs_page_histogram_alias_is_accepted_as_the_timestamp() {
        let resp = config::meta::search::Response {
            hits: vec![
                serde_json::json!({"value": 6, "zo_sql_timestamp": "2026-02-20T13:30:00"}),
                serde_json::json!({"value": 5, "zo_sql_timestamp": "2026-02-20T13:15:00"}),
            ],
            ..Default::default()
        };
        let points = parse_search_results_to_timeseries(&resp, "a1", None).unwrap();
        assert_eq!(points.len(), 2);
        assert!(points[0].timestamp_us < points[1].timestamp_us);
        assert!((points[0].value - 5.0).abs() < f64::EPSILON);
    }

    /// The same result set becomes usable once the config declares its column — the
    /// error above is a configuration diagnosis, not a dead end.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_declaring_the_column_makes_that_same_result_set_parse() {
        let resp = config::meta::search::Response {
            hits: vec![
                serde_json::json!({"time_bucket": "2026-02-20T13:15:00", "p95_value": 1.0}),
                serde_json::json!({"time_bucket": "2026-02-20T13:20:00", "p95_value": 2.0}),
            ],
            ..Default::default()
        };
        let points = parse_search_results_to_timeseries(&resp, "a1", Some("p95_value")).unwrap();
        assert_eq!(points.len(), 2);
        assert!((points[0].value - 1.0).abs() < f64::EPSILON);
        assert!((points[1].value - 2.0).abs() < f64::EPSILON);
    }

    /// A partially-usable result set must still parse: the loud failure is for total
    /// loss only, so one malformed bucket cannot abort an otherwise healthy run.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_partially_extractable_result_set_still_parses() {
        let resp = config::meta::search::Response {
            hits: vec![
                serde_json::json!({"time_bucket": "2026-02-20T13:15:00", "value": 1.0}),
                serde_json::json!({"time_bucket": "2026-02-20T13:20:00", "nothing_usable": 2.0}),
            ],
            ..Default::default()
        };
        let points = parse_search_results_to_timeseries(&resp, "a1", None).unwrap();
        assert_eq!(points.len(), 1);
    }

    /// A truncated hit set fed to the trainer reads as a sparse series and can revoke a model.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_partial_search_result_is_an_error_not_evidence() {
        let resp = config::meta::search::Response {
            is_partial: true,
            ..Default::default()
        };
        let err = parse_search_results_to_timeseries(&resp, "a1", None).unwrap_err();
        assert!(err.to_string().contains("partial"), "{err}");
    }

    /// The guard must reject only partiality, never an ordinary complete (even empty) response.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_complete_search_result_still_parses() {
        let resp = config::meta::search::Response::default();
        assert!(
            parse_search_results_to_timeseries(&resp, "a1", None)
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn test_recovery_skips_inactive_orgs() {
        let of_org = |anomaly_id: &str, org_id: &str| {
            infra::table::entity::anomaly_detection_config::Model {
                anomaly_id: anomaly_id.to_string(),
                org_id: org_id.to_string(),
                ..update_interval_validation::stored_config()
            }
        };
        let configs = vec![
            of_org("a1", "acme"),
            of_org("g1", "gone"),
            of_org("a2", "acme"),
            of_org("g2", "gone"),
        ];
        let lookups = std::sync::Mutex::new(Vec::new());
        let (kept, unresolved) = configs_of_active_orgs(configs, |org_id| {
            lookups.lock().unwrap().push(org_id.clone());
            async move { Ok::<_, String>(org_id != "gone") }
        })
        .await;
        let ids: Vec<&str> = kept.iter().map(|c| c.anomaly_id.as_str()).collect();
        assert_eq!(
            ids,
            ["a1", "a2"],
            "an inactive org's trigger must not be re-created"
        );
        assert!(unresolved.is_empty());
        assert_eq!(
            *lookups.lock().unwrap(),
            ["acme", "gone"],
            "one lookup per org"
        );
    }

    #[tokio::test]
    async fn test_recovery_keeps_configs_of_an_unreadable_org_for_a_retry() {
        let of_org = |anomaly_id: &str, org_id: &str| {
            infra::table::entity::anomaly_detection_config::Model {
                anomaly_id: anomaly_id.to_string(),
                org_id: org_id.to_string(),
                ..update_interval_validation::stored_config()
            }
        };
        let configs = vec![
            of_org("a1", "acme"),
            of_org("u1", "unreadable"),
            of_org("u2", "unreadable"),
        ];
        let (kept, unresolved) = configs_of_active_orgs(configs, |org_id| async move {
            if org_id == "unreadable" {
                Err("db down".to_string())
            } else {
                Ok(true)
            }
        })
        .await;
        let ids = |c: &[infra::table::entity::anomaly_detection_config::Model]| {
            c.iter().map(|c| c.anomaly_id.clone()).collect::<Vec<_>>()
        };
        assert_eq!(ids(&kept), ["a1"]);
        assert_eq!(
            ids(&unresolved),
            ["u1", "u2"],
            "a failed status read must neither drop nor recover the trigger"
        );
    }

    #[test]
    fn test_recovery_retry_drops_configs_deleted_or_disabled_since_startup() {
        let config = |anomaly_id: &str, org_id: &str| {
            infra::table::entity::anomaly_detection_config::Model {
                anomaly_id: anomaly_id.to_string(),
                org_id: org_id.to_string(),
                ..update_interval_validation::stored_config()
            }
        };
        let pending = vec![config("kept", "acme"), config("gone", "acme")];
        let enabled_now = vec![config("kept", "acme-renamed"), config("other", "acme")];

        let retried = still_enabled(&pending, enabled_now);

        let rows: Vec<(String, String)> = retried
            .into_iter()
            .map(|c| (c.anomaly_id, c.org_id))
            .collect();
        assert_eq!(rows, [("kept".to_string(), "acme-renamed".to_string())]);
    }

    #[test]
    fn test_recovery_resumes_only_a_trigger_the_kill_switch_parked() {
        use crate::db::scheduler::{Trigger, TriggerStatus};
        let now = 1_700_000_000_000_000;
        let cases = [
            (
                TriggerStatus::Completed,
                Some((TriggerStatus::Waiting, now)),
            ),
            (TriggerStatus::Waiting, None),
            (TriggerStatus::Processing, None),
        ];
        for (status, expected) in cases {
            let trigger = Trigger {
                status: status.clone(),
                next_run_at: 5,
                ..Default::default()
            };
            let resumed = resumed_trigger(trigger, now).map(|t| (t.status, t.next_run_at));
            assert_eq!(resumed, expected, "{status:?}");
        }
    }

    /// The key names here are a cross-crate contract:
    /// `anomaly_config_to_list_item` reads them by these exact strings, and a
    /// rename on either side silently blanks the list's Last Outcome column.
    mod merge_trigger_run_state_tests {
        use config::meta::triggers::ScheduledTriggerData;

        use super::*;

        #[test]
        fn emits_the_keys_the_api_layer_reads() {
            let td = ScheduledTriggerData {
                last_satisfied_at: Some(900),
                last_outcome: Some("firing".to_string()),
                last_outcome_at: Some(1_000),
                ..Default::default()
            };

            let mut obj = serde_json::Map::new();
            merge_trigger_run_state(&mut obj, &td.to_json_string());

            assert_eq!(obj["last_anomaly_detected_at"], serde_json::json!(900));
            assert_eq!(obj["last_outcome"], serde_json::json!("firing"));
            assert_eq!(obj["last_outcome_at"], serde_json::json!(1_000));
        }

        /// A config that has not run since the upgrade has no recorded outcome;
        /// absent keys are what make the list render an em dash.
        #[test]
        fn omits_what_was_never_recorded() {
            let mut obj = serde_json::Map::new();
            merge_trigger_run_state(&mut obj, "{}");

            assert!(!obj.contains_key("last_outcome"));
            assert!(!obj.contains_key("last_outcome_at"));
        }

        #[test]
        fn ignores_an_unparseable_blob() {
            let mut obj = serde_json::Map::new();
            merge_trigger_run_state(&mut obj, "{not json");

            assert!(obj.is_empty());
        }
    }

    /// Both directions of interval mismatch are live production faults, so both
    /// must be rejected at creation rather than producing silently wrong scores.
    #[test]
    fn test_validate_rejects_schedule_shorter_than_histogram() {
        // default/ingester_health: 1m schedule, 5m buckets -> scores 0.2 of a bucket.
        let mut req = make_valid_filters_req();
        req.schedule_interval = "1m".to_string();
        req.histogram_interval = "5m".to_string();
        let err = validate_config_request(&req).unwrap_err().to_string();
        assert!(err.contains("must not be shorter"), "got: {err}");
    }

    #[test]
    fn test_validate_rejects_schedule_not_a_multiple_of_histogram() {
        // default/ingester_offline: 5m schedule, 1m buckets is a clean multiple and
        // allowed; 7m against 5m straddles boundaries and is not.
        let mut req = make_valid_filters_req();
        req.schedule_interval = "7m".to_string();
        req.histogram_interval = "5m".to_string();
        let err = validate_config_request(&req).unwrap_err().to_string();
        assert!(err.contains("whole multiple"), "got: {err}");
    }

    #[test]
    fn test_validate_accepts_matching_and_multiple_intervals() {
        for (sched, hist) in [("5m", "5m"), ("1h", "5m"), ("10m", "5m"), ("5m", "1m")] {
            let mut req = make_valid_filters_req();
            req.schedule_interval = sched.to_string();
            req.histogram_interval = hist.to_string();
            assert!(
                validate_config_request(&req).is_ok(),
                "{sched} against {hist} must be accepted"
            );
        }
    }

    // ── P0.4: the interval rule as a shared pure seam ───────────────────────

    /// A value the create path rejects can never reach `SeasonalBaseline::fit`.
    mod interval_pair_rule {
        use super::*;

        /// 2d is the trap: every smaller day-multiple divides the origin, but 11,323 is odd.
        #[test]
        fn a_two_day_bucket_is_rejected_even_though_one_day_is_not() {
            assert!(validate_origin_aligned_interval("1d", 86_400).is_ok());
            let err = validate_origin_aligned_interval("2d", 172_800)
                .expect_err("11323 is odd, so 2d leaves a full day of skew");
            assert!(
                err.to_string().contains("86400s"),
                "the message must state the remainder: {err}"
            );
        }

        /// An off-grid bucket is refused even when the schedule/histogram ratio is legal.
        #[test]
        fn an_off_grid_bucket_is_rejected_through_the_shared_pair_rule() {
            assert_eq!(2940 % 420, 0, "49m is a whole multiple of 7m");
            let err = validate_interval_pair("49m", "7m")
                .expect_err("a clean ratio must not launder an off-grid bucket");
            assert!(
                err.to_string().contains("date_bin origin"),
                "the origin rule must be the one that fired: {err}"
            );
        }

        #[test]
        fn accepts_equal_intervals() {
            assert!(validate_interval_pair("5m", "5m").is_ok());
            assert!(validate_interval_pair("1h", "1h").is_ok());
        }

        #[test]
        fn accepts_whole_multiples() {
            assert!(validate_interval_pair("10m", "5m").is_ok(), "2x");
            assert!(validate_interval_pair("1h", "5m").is_ok(), "12x");
            assert!(validate_interval_pair("5m", "1m").is_ok(), "5x");
        }

        /// default/ingester_health, live: 1m schedule against 5m buckets scores a fifth of
        /// a bucket against a full-bucket baseline -- a permanent apparent 80% drop.
        #[test]
        fn rejects_prod_shape_ingester_health() {
            let err = validate_interval_pair("1m", "5m").unwrap_err().to_string();
            assert!(err.contains("must not be shorter"), "got: {err}");
        }

        /// default/ingester_offline, live: 5m against 1m is a clean multiple and must stay
        /// allowed, so the case that pins its class is the non-multiple 7m/5m.
        #[test]
        fn rejects_non_multiples() {
            let err = validate_interval_pair("7m", "5m").unwrap_err().to_string();
            assert!(err.contains("whole multiple"), "got: {err}");
            assert!(validate_interval_pair("7m", "2m").is_err());
        }

        /// Pinned to the parse contract's own wording: an impl that swallowed the parse
        /// error and substituted its own text would otherwise satisfy a bare `is_err()`.
        #[test]
        fn rejects_unparseable_intervals_rather_than_ignoring_them() {
            for bad in ["bad", "10x", "", "5"] {
                let err = validate_interval_pair(bad, "5m").unwrap_err().to_string();
                assert!(err.contains("Invalid interval format"), "{bad}: {err}");
            }
            let err = validate_interval_pair("5m", "10x").unwrap_err().to_string();
            assert!(err.contains("Invalid interval format"), "got: {err}");
        }

        /// `%` by a zero divisor panics, so a zero histogram must be refused BEFORE the
        /// multiple check -- `0m` clears the `schedule < histogram` guard and reaches it.
        #[test]
        fn rejects_zero_histogram_without_panicking() {
            assert!(validate_interval_pair("5m", "0m").is_err());
            assert!(validate_interval_pair("0h", "0m").is_err());
        }

        /// `"-5m"` parses to -300 via i64, so a signed interval reaches the rule and would
        /// otherwise pass `schedule >= histogram` against a negative bucket width.
        #[test]
        fn rejects_negative_intervals() {
            assert!(validate_interval_pair("-5m", "5m").is_err());
            assert!(validate_interval_pair("5m", "-5m").is_err());
        }

        /// `hours * 3600` is unguarded. A NEGATIVE wrap is already caught by the positivity
        /// guard, so the real threat is a POSITIVE wrap: 384307168202282400h lands on exactly
        /// 268800s (74h), which clears `schedule >= histogram` AND divides 300 evenly, so a
        /// wrapping multiply accepts it as a plausible schedule. Only `checked_mul` rejects it.
        #[test]
        fn rejects_intervals_that_overflow_the_seconds_conversion() {
            // Pins the debug-build panic; in release this one wraps negative.
            assert!(validate_interval_pair("9223372036854775807h", "5m").is_err());

            for (schedule, histogram) in
                [("384307168202282400h", "5m"), ("5m", "384307168202282400h")]
            {
                let err = validate_interval_pair(schedule, histogram)
                    .unwrap_err()
                    .to_string();
                assert!(
                    err.contains("out of range"),
                    "{schedule}/{histogram} must be refused as overflow, not merely as \
                     non-positive -- the two are indistinguishable otherwise: {err}"
                );
            }
        }
    }

    /// Template bindings checked against a migrated store in a child process of their own.
    mod template_binding {
        use config::meta::{
            alerts::notification_kind::NotificationKind::{self, *},
            destinations::{Template, TemplateKind},
        };
        use db::alerts::templates::TemplateError;

        use crate::{alerts::templates as svc, ssrf_test_support::isolated};

        fn run<F: std::future::Future<Output = ()>>(path: &str, task: impl FnOnce() -> F) {
            let name = path.rsplit("::").next().unwrap_or(path);
            let dir = std::env::temp_dir()
                .join(format!("o2-template-binding-{name}-{}", std::process::id()));
            let dir = format!("{}/", dir.display());
            isolated(path, &[("ZO_DATA_DIR", dir.as_str())], task);
        }

        async fn store() {
            infra::db_init().await.unwrap();
            infra::table::migrate().await.unwrap();
        }

        fn content(org: &str, name: &str, applies_to: Vec<NotificationKind>) -> Template {
            Template {
                org_id: org.to_string(),
                name: name.to_string(),
                body: serde_json::to_string(
                    &crate::alerts::notifications::default_template::compiled_default_content(),
                )
                .unwrap(),
                kind: TemplateKind::Content,
                applies_to,
                ..Default::default()
            }
        }

        async fn bind_anomaly(org: &str, config: &str, template: &str) {
            let mut model = super::update_interval_validation::stored_config();
            model.anomaly_id = config::ider::ksuid();
            model.org_id = org.to_string();
            model.name = config.to_string();
            model.template = Some(template.to_string());
            let (folder, _) = infra::table::folders::put(
                org,
                None,
                config::meta::folder::Folder {
                    folder_id: format!("f-{}", model.anomaly_id),
                    name: format!("f-{}", model.anomaly_id),
                    description: String::new(),
                    icon: None,
                },
                config::meta::folder::FolderType::Alerts,
            )
            .await
            .unwrap();
            model.folder_id = folder.to_string();
            infra::table::anomaly_detection::config::create(
                infra::db::get_orm_client_rw().await,
                model,
            )
            .await
            .unwrap();
        }

        #[test]
        fn narrowing_a_template_an_anomaly_config_names_is_refused_and_leaves_the_row() {
            run(
                concat!(
                    module_path!(),
                    "::narrowing_a_template_an_anomaly_config_names_is_refused_and_leaves_the_row"
                ),
                || async {
                    store().await;
                    db::alerts::templates::set(content("acme", "ops-card", vec![]))
                        .await
                        .unwrap();
                    bind_anomaly("acme", "error rate on web-logs", "ops-card").await;

                    let err = svc::save(
                        "ops-card",
                        content("acme", "ops-card", vec![]),
                        Some(TemplateKind::Content),
                        Some(vec![Incident]),
                        false,
                    )
                    .await
                    .unwrap_err();
                    assert_eq!(
                        err.to_string(),
                        "template is used for anomaly by: anomaly config 'error rate on web-logs'; \
                         remove the binding first"
                    );
                    let stored = infra::table::templates::get("acme", "ops-card")
                        .await
                        .unwrap()
                        .unwrap();
                    assert!(stored.applies_to.is_empty());

                    // Keeping anomaly in the list narrows nothing the config uses.
                    let saved = svc::save(
                        "ops-card",
                        content("acme", "ops-card", vec![]),
                        Some(TemplateKind::Content),
                        Some(vec![Anomaly, Incident]),
                        false,
                    )
                    .await
                    .unwrap();
                    assert_eq!(saved.applies_to, vec![Anomaly, Incident]);
                    // An update that omits applies_to keeps the stored list.
                    let kept = svc::save(
                        "ops-card",
                        content("acme", "ops-card", vec![]),
                        None,
                        None,
                        false,
                    )
                    .await
                    .unwrap();
                    assert_eq!(kept.applies_to, vec![Anomaly, Incident]);
                },
            );
        }

        #[test]
        fn an_override_must_be_a_user_template_that_applies_to_anomaly() {
            run(
                concat!(
                    module_path!(),
                    "::an_override_must_be_a_user_template_that_applies_to_anomaly"
                ),
                || async {
                    store().await;
                    db::alerts::templates::set(content("acme", "incident-only", vec![Incident]))
                        .await
                        .unwrap();
                    db::alerts::templates::set(content("acme", "ops-card", vec![Anomaly]))
                        .await
                        .unwrap();
                    infra::table::templates::put(content(
                        config::META_ORG_ID,
                        "prebuilt_default",
                        vec![],
                    ))
                    .await
                    .unwrap();

                    let err = |name: &'static str| async move {
                        super::super::checked_template("acme", Some(name))
                            .await
                            .unwrap_err()
                            .to_string()
                    };
                    assert_eq!(
                        err("incident-only").await,
                        "validation error: template 'incident-only' does not apply to anomaly"
                    );
                    assert_eq!(
                        err("prebuilt_default").await,
                        "validation error: template 'prebuilt_default' is reserved"
                    );
                    assert_eq!(
                        err("gone").await,
                        "validation error: template 'gone' does not exist"
                    );
                    assert_eq!(
                        super::super::checked_template("acme", Some("ops-card"))
                            .await
                            .unwrap()
                            .as_deref(),
                        Some("ops-card")
                    );
                    // "" and null clear the override.
                    assert_eq!(
                        super::super::checked_template("acme", Some(" "))
                            .await
                            .unwrap(),
                        None
                    );
                },
            );
        }

        #[test]
        fn used_by_counts_bindings_and_a_bound_template_cannot_be_deleted() {
            run(
                concat!(
                    module_path!(),
                    "::used_by_counts_bindings_and_a_bound_template_cannot_be_deleted"
                ),
                || async {
                    store().await;
                    db::alerts::templates::set(content("acme", "ops-card", vec![]))
                        .await
                        .unwrap();
                    bind_anomaly("acme", "error rate on web-logs", "ops-card").await;

                    let used = svc::used_by("acme", "ops-card").await.unwrap();
                    assert_eq!(used.anomaly, 1);
                    assert_eq!(used.destinations, 0);

                    // Narrowing away anomaly is refused because an anomaly config names it.
                    let err = svc::save(
                        "ops-card",
                        content("acme", "ops-card", vec![]),
                        None,
                        Some(vec![Incident]),
                        false,
                    )
                    .await
                    .unwrap_err();
                    assert!(
                        matches!(&err, TemplateError::InUseForKind { kind, by } if kind == "anomaly" && by.contains("anomaly config 'error rate on web-logs'")),
                        "{err}"
                    );

                    let err = svc::delete("acme", "ops-card").await.unwrap_err();
                    assert!(
                        matches!(&err, TemplateError::DeleteWithBinding(by)
                            if by.contains("anomaly config 'error rate on web-logs'")),
                        "{err}"
                    );
                    assert!(
                        infra::table::templates::get("acme", "ops-card")
                            .await
                            .unwrap()
                            .is_some()
                    );
                },
            );
        }
    }

    mod destination_binding {
        use config::meta::{
            destinations::{Destination, DestinationType, Endpoint, Module},
            folder::{Folder, FolderType},
        };

        use super::{UpdateAnomalyConfigRequest, make_valid_filters_req};
        use crate::ssrf_test_support::isolated;

        const MISSING: &str = "validation error: Alert destination nope not found";

        fn run<F: std::future::Future<Output = ()>>(path: &str, task: impl FnOnce() -> F) {
            let name = path.rsplit("::").next().unwrap_or(path);
            let dir = std::env::temp_dir().join(format!(
                "o2-destination-binding-{name}-{}",
                std::process::id()
            ));
            let dir = format!("{}/", dir.display());
            isolated(path, &[("ZO_DATA_DIR", dir.as_str())], task);
        }

        async fn store_with_destination(org: &str) -> String {
            infra::db_init().await.unwrap();
            infra::table::migrate().await.unwrap();
            infra::table::destinations::put(Destination {
                org_id: org.to_string(),
                name: "ops".to_string(),
                module: Module::Alert {
                    template: None,
                    destination_type: DestinationType::Http(Endpoint::default()),
                },
                ..Default::default()
            })
            .await
            .unwrap();
            let folder = Folder {
                folder_id: "default".to_string(),
                name: "default".to_string(),
                description: String::new(),
                icon: None,
            };
            let (pk, _) = infra::table::folders::put(org, None, folder, FolderType::Alerts)
                .await
                .unwrap();
            pk.to_string()
        }

        fn sending_to(dest: &str) -> super::CreateAnomalyConfigRequest {
            let mut req = make_valid_filters_req();
            req.alert_destinations = vec![dest.to_string()];
            req
        }

        fn retarget(dest: &str) -> UpdateAnomalyConfigRequest {
            UpdateAnomalyConfigRequest {
                alert_destinations: Some(vec![dest.to_string()]),
                ..Default::default()
            }
        }

        #[test]
        fn create_refuses_a_destination_the_org_lacks() {
            run(
                concat!(
                    module_path!(),
                    "::create_refuses_a_destination_the_org_lacks"
                ),
                || async {
                    store_with_destination("acme").await;

                    let err = super::super::check_create_config("acme", &sending_to("nope"))
                        .await
                        .unwrap_err();
                    assert_eq!(err.to_string(), MISSING);
                    let err = super::super::create_config("acme", sending_to("nope"))
                        .await
                        .unwrap_err();
                    assert_eq!(err.to_string(), MISSING);
                    super::super::check_create_config("acme", &sending_to("ops"))
                        .await
                        .unwrap();
                },
            );
        }

        #[test]
        fn update_refuses_a_destination_the_org_lacks() {
            run(
                concat!(
                    module_path!(),
                    "::update_refuses_a_destination_the_org_lacks"
                ),
                || async {
                    let folder = store_with_destination("acme").await;
                    let mut model = super::update_interval_validation::stored_config();
                    model.anomaly_id = config::ider::ksuid();
                    model.org_id = "acme".to_string();
                    model.folder_id = folder;
                    let id = model.anomaly_id.clone();
                    infra::table::anomaly_detection::config::create(
                        infra::db::get_orm_client_rw().await,
                        model,
                    )
                    .await
                    .unwrap();

                    let err = super::super::check_update_config("acme", &id, &retarget("nope"))
                        .await
                        .unwrap_err();
                    assert_eq!(err.to_string(), MISSING);
                    let err = super::super::update_config("acme", &id, retarget("nope"))
                        .await
                        .unwrap_err();
                    assert_eq!(err.to_string(), MISSING);
                    super::super::check_update_config("acme", &id, &retarget("ops"))
                        .await
                        .unwrap();
                },
            );
        }
    }

    // ── P0.4: partial updates validate the MERGED row, not just the payload ──

    mod update_interval_validation {
        use super::*;

        /// The persisted side of a partial update: 1h schedule against 5m buckets, valid.
        /// `pub(super)` so the G4 grandfathering fixtures build on one persisted row
        /// rather than three copies that can drift apart field by field.
        pub(super) fn stored_config() -> infra::table::entity::anomaly_detection_config::Model {
            infra::table::entity::anomaly_detection_config::Model {
                anomaly_id: "a1".to_string(),
                org_id: "default".to_string(),
                level_half_width_seconds: None,
                band_width: None,
                alert_direction: None,
                alert_window_buckets: None,
                alert_window_fire_pct: None,
                alert_window_recover_pct: None,
                band_grouping: None,
                band_k: None,
                stream_name: "logs".to_string(),
                stream_type: "logs".to_string(),
                enabled: true,
                name: "test".to_string(),
                description: None,
                query_mode: "filters".to_string(),
                filters: Some(serde_json::json!([])),
                custom_sql: None,
                detection_function: "count(*)".to_string(),
                histogram_interval: "5m".to_string(),
                schedule_interval: "1h".to_string(),
                detection_window_seconds: 3600,
                training_window_days: 7,
                retrain_interval_days: 7,
                threshold: 97,
                alert_budget_per_day: None,
                seasonality: "none".to_string(),
                is_trained: false,
                training_started_at: None,
                training_completed_at: None,
                last_error: None,
                last_processed_timestamp: None,
                current_model_version: 0,
                rcf_num_trees: 50,
                rcf_tree_size: 256,
                rcf_shingle_size: 8,
                alert_enabled: false,
                alert_destinations: None,
                folder_id: "f1".to_string(),
                owner: None,
                priority: None,
                tags: None,
                status: 0,
                retries: 0,
                last_failed_at: None,
                last_alert_fired_at: None,
                last_recovery_notified_at: None,
                template: None,
                detection_lease_us: None,
                last_updated: 0,
                created_at: 1000,
                updated_at: 1000,
            }
        }

        /// The ingester_health shape, as already persisted: a row that create would now
        /// refuse but that exists in production and must stay administrable.
        fn broken_legacy_config() -> infra::table::entity::anomaly_detection_config::Model {
            let mut stored = stored_config();
            stored.schedule_interval = "1m".to_string();
            stored.histogram_interval = "5m".to_string();
            stored
        }

        /// The other live broken row, ingester_offline: 5m schedule over 1m buckets is a
        /// clean multiple, so what is wrong with it is the skipped buckets, not the ratio.
        fn ingester_offline_config() -> infra::table::entity::anomaly_detection_config::Model {
            let mut stored = stored_config();
            stored.schedule_interval = "5m".to_string();
            stored.histogram_interval = "1m".to_string();
            stored
        }

        /// A full-body PUT replay: every interval resent at exactly its persisted value.
        fn full_body_replay(
            existing: &infra::table::entity::anomaly_detection_config::Model,
        ) -> UpdateAnomalyConfigRequest {
            UpdateAnomalyConfigRequest {
                name: Some("renamed in the UI".to_string()),
                schedule_interval: Some(existing.schedule_interval.clone()),
                histogram_interval: Some(existing.histogram_interval.clone()),
                ..Default::default()
            }
        }

        /// Targets the same fn `update_config` calls, so tests cannot drift from the product.
        fn update_result(req: UpdateAnomalyConfigRequest) -> Result<()> {
            validated_intervals(&req, &stored_config()).map_err(validation_error)
        }

        /// Structural proof that create DELEGATES rather than keeping a copy: a `0m`
        /// histogram panics on `% 0` in the old inline rule, so only a create path routed
        /// through the shared guard can return Err here. Copy-paste cannot satisfy this.
        #[test]
        fn create_delegates_so_the_zero_histogram_panic_is_gone() {
            let mut req = make_valid_filters_req();
            req.schedule_interval = "5m".to_string();
            req.histogram_interval = "0m".to_string();
            assert!(validate_config_request(&req).is_err());
        }

        /// Update must reuse the create rule verbatim, otherwise update could drift to a
        /// second, differently-worded rule saying the same thing.
        #[test]
        fn shares_the_create_paths_wording_for_the_same_pair() {
            for (schedule, histogram) in [("1m", "5m"), ("7m", "5m")] {
                let mut req = make_valid_filters_req();
                req.schedule_interval = schedule.to_string();
                req.histogram_interval = histogram.to_string();
                let from_create = validate_config_request(&req).unwrap_err().to_string();
                let from_rule = validate_interval_pair(schedule, histogram)
                    .unwrap_err()
                    .to_string();
                assert_eq!(from_create, from_rule, "{schedule}/{histogram} diverged");
            }
        }

        #[test]
        fn absent_intervals_fall_back_to_the_persisted_values() {
            let stored = stored_config();
            let (schedule, histogram) =
                merged_interval_pair(&UpdateAnomalyConfigRequest::default(), &stored);
            assert_eq!(schedule, "1h");
            assert_eq!(histogram, "5m");
        }

        #[test]
        fn a_submitted_interval_overrides_the_persisted_one() {
            let stored = stored_config();
            let req = UpdateAnomalyConfigRequest {
                schedule_interval: Some("10m".to_string()),
                ..Default::default()
            };
            let (schedule, histogram) = merged_interval_pair(&req, &stored);
            assert_eq!(schedule, "10m");
            assert_eq!(histogram, "5m", "unchanged field keeps the stored value");
        }

        /// Mutation shape 1: schedule alone, conflicting with the UNCHANGED stored histogram.
        /// Validating only the submitted field would miss this entirely.
        #[test]
        fn rejects_changing_schedule_alone_into_a_conflict() {
            let req = UpdateAnomalyConfigRequest {
                schedule_interval: Some("1m".to_string()),
                ..Default::default()
            };
            let err = update_result(req).unwrap_err().to_string();
            assert!(err.contains("validation error"), "got: {err}");
            assert!(err.contains("must not be shorter"), "got: {err}");
        }

        /// 8m is on the date_bin grid, so the ratio rule fires here, not the origin rule.
        #[test]
        fn rejects_changing_histogram_alone_into_a_conflict() {
            let req = UpdateAnomalyConfigRequest {
                histogram_interval: Some("8m".to_string()),
                ..Default::default()
            };
            let err = update_result(req).unwrap_err().to_string();
            assert!(err.contains("validation error"), "got: {err}");
            assert!(err.contains("whole multiple"), "got: {err}");
        }

        /// Mutation shape 3: both fields at once, recreating the live ingester_health row.
        #[test]
        fn rejects_changing_both_into_the_ingester_health_shape() {
            let req = UpdateAnomalyConfigRequest {
                schedule_interval: Some("1m".to_string()),
                histogram_interval: Some("5m".to_string()),
                ..Default::default()
            };
            let err = update_result(req).unwrap_err().to_string();
            assert!(err.contains("validation error"), "got: {err}");
            assert!(err.contains("must not be shorter"), "got: {err}");
        }

        /// A histogram larger than the stored 1h schedule: valid read on its own, broken
        /// against the row it lands in. Only merged-state validation catches it.
        #[test]
        fn rejects_a_lone_field_that_only_conflicts_once_merged() {
            let req = UpdateAnomalyConfigRequest {
                histogram_interval: Some("2h".to_string()),
                ..Default::default()
            };
            let err = update_result(req).unwrap_err().to_string();
            assert!(err.contains("must not be shorter"), "got: {err}");
        }

        #[test]
        fn accepts_a_valid_interval_change() {
            for (schedule, histogram) in [
                (Some("10m"), Some("5m")),
                (Some("30m"), None),
                (None, Some("1m")),
            ] {
                let req = UpdateAnomalyConfigRequest {
                    schedule_interval: schedule.map(str::to_string),
                    histogram_interval: histogram.map(str::to_string),
                    ..Default::default()
                };
                assert!(
                    update_result(req).is_ok(),
                    "{schedule:?}/{histogram:?} must be accepted"
                );
            }
        }

        /// Grandfathering case 1 of 4, split so always-validate fails four separate tests
        /// rather than one: a folder move must not re-litigate a row broken on disk.
        #[test]
        fn a_broken_row_can_still_be_moved_between_folders() {
            let req = UpdateAnomalyConfigRequest {
                folder_id: Some("other".to_string()),
                ..Default::default()
            };
            assert!(validated_intervals(&req, &broken_legacy_config()).is_ok());
        }

        /// The case that matters most operationally: ingester_health is Slack-wired at a
        /// ceiling of 1440 alerts/day, and validating here would make it undisableable.
        #[test]
        fn a_broken_row_can_still_be_disabled() {
            let req = UpdateAnomalyConfigRequest {
                enabled: Some(false),
                ..Default::default()
            };
            assert!(validated_intervals(&req, &broken_legacy_config()).is_ok());
        }

        /// Bulk enable reaches `update_config` with no 400 path at all, so a rejection here
        /// surfaces as a 500 on a row the operator never asked to change.
        #[test]
        fn a_broken_row_can_still_be_bulk_enabled() {
            let req = UpdateAnomalyConfigRequest {
                enabled: Some(true),
                ..Default::default()
            };
            assert!(validated_intervals(&req, &broken_legacy_config()).is_ok());
        }

        #[test]
        fn the_other_broken_prod_row_is_equally_administrable() {
            let req = UpdateAnomalyConfigRequest {
                enabled: Some(false),
                ..Default::default()
            };
            assert!(validated_intervals(&req, &ingester_offline_config()).is_ok());
        }

        /// The alerts v2 PUT replays the FULL body, so a rename resends both intervals at
        /// their stored values. Keyed on presence this reads as "touching both" and blocks
        /// the edit through the primary UI path; keyed on change it is correctly a no-op.
        #[test]
        fn a_full_body_replay_of_unchanged_intervals_is_not_a_change() {
            for broken in [broken_legacy_config(), ingester_offline_config()] {
                let req = full_body_replay(&broken);
                assert!(
                    validated_intervals(&req, &broken).is_ok(),
                    "a UI rename must not be rejected by resent-but-identical intervals"
                );
            }
        }

        /// The single-field twin of the replay: resending one interval at its stored value.
        #[test]
        fn resubmitting_one_interval_unchanged_is_not_a_change() {
            let broken = broken_legacy_config();
            let req = UpdateAnomalyConfigRequest {
                schedule_interval: Some(broken.schedule_interval.clone()),
                ..Default::default()
            };
            assert!(validated_intervals(&req, &broken).is_ok());
        }

        /// Compared in parsed seconds, not strings: the UI re-spelling an interval is not an
        /// edit. A string compare would re-validate here and make the broken row uneditable
        /// again -- precisely what grandfathering exists to prevent.
        #[test]
        fn a_respelled_interval_of_equal_length_is_not_a_change() {
            let mut stored = broken_legacy_config();
            stored.schedule_interval = "1h".to_string();
            stored.histogram_interval = "5m".to_string();
            // 1h and 60m are the same duration, so this row is untouched, not repaired.
            let req = UpdateAnomalyConfigRequest {
                schedule_interval: Some("60m".to_string()),
                ..Default::default()
            };
            assert!(validated_intervals(&req, &stored).is_ok());

            let broken = broken_legacy_config();
            let zero_padded = UpdateAnomalyConfigRequest {
                schedule_interval: Some("01m".to_string()),
                ..Default::default()
            };
            assert!(validated_intervals(&zero_padded, &broken).is_ok());
        }

        /// An empty interval must reach the rule and be refused, not be mistaken for
        /// "unchanged" by an implementation that filters blanks before comparing.
        #[test]
        fn an_empty_interval_string_is_refused_not_grandfathered() {
            let req = UpdateAnomalyConfigRequest {
                schedule_interval: Some(String::new()),
                ..Default::default()
            };
            let err = validated_intervals(&req, &broken_legacy_config())
                .unwrap_err()
                .to_string();
            assert!(err.contains("Invalid interval format"), "got: {err}");
        }

        /// Grandfathering does not extend to a genuine edit: changing one interval on a
        /// broken row is validated against the persisted other, so it can only improve.
        #[test]
        fn genuinely_changing_one_interval_on_a_broken_row_is_still_validated() {
            let broken = broken_legacy_config();
            let worse = UpdateAnomalyConfigRequest {
                schedule_interval: Some("2m".to_string()),
                ..Default::default()
            };
            let err = validated_intervals(&worse, &broken)
                .unwrap_err()
                .to_string();
            assert!(err.contains("must not be shorter"), "got: {err}");
        }

        #[test]
        fn repairing_a_broken_row_from_either_side_is_allowed() {
            let broken = broken_legacy_config();
            let by_schedule = UpdateAnomalyConfigRequest {
                schedule_interval: Some("10m".to_string()),
                ..Default::default()
            };
            assert!(validated_intervals(&by_schedule, &broken).is_ok());

            // The symmetric repair: 1m buckets under the stored 1m schedule is 1:1.
            let by_histogram = UpdateAnomalyConfigRequest {
                histogram_interval: Some("1m".to_string()),
                ..Default::default()
            };
            assert!(validated_intervals(&by_histogram, &broken).is_ok());
        }

        /// The boundary of the `<` comparison, reached through a merge rather than the
        /// pure rule: equal intervals are the tightest pair that must still be accepted.
        #[test]
        fn a_merge_landing_on_equal_intervals_is_accepted() {
            let req = UpdateAnomalyConfigRequest {
                schedule_interval: Some("5m".to_string()),
                ..Default::default()
            };
            assert!(validated_intervals(&req, &stored_config()).is_ok());
        }

        /// The grandfathering rule: a stored row already violating the bound stays
        /// editable so long as the edit leaves both fields alone.
        #[test]
        fn an_edit_elsewhere_leaves_a_violating_stored_window_alone() {
            let mut stored = stored_config();
            stored.schedule_interval = "1h".to_string();
            stored.detection_window_seconds = 900;
            let req = UpdateAnomalyConfigRequest {
                description: Some("untouched".to_string()),
                ..Default::default()
            };
            assert!(validated_detection_window(&req, &stored).is_ok());
            // Pins that grandfathering spared it: touching the histogram re-enters the rules.
            let err = validated_intervals(
                &UpdateAnomalyConfigRequest {
                    histogram_interval: Some("7m".to_string()),
                    ..Default::default()
                },
                &stored,
            )
            .expect_err("an edit that moves the interval is held to the origin rule");
            assert!(
                err.to_string().contains("date_bin origin"),
                "the origin rule must be what refused it: {err}"
            );
        }

        #[test]
        fn shortening_the_window_below_the_schedule_is_rejected() {
            let mut stored = stored_config();
            stored.schedule_interval = "1h".to_string();
            stored.detection_window_seconds = 3600;
            let req = UpdateAnomalyConfigRequest {
                detection_window_seconds: Some(900),
                ..Default::default()
            };
            assert!(validated_detection_window(&req, &stored).is_err());
        }

        /// Held to the rule, or grandfathering becomes a back door to the broken shape.
        #[test]
        fn widening_the_histogram_under_the_coverage_floor_is_rejected() {
            let mut stored = stored_config();
            stored.schedule_interval = "5m".to_string();
            stored.histogram_interval = "1m".to_string();
            stored.detection_window_seconds = 400;
            let req = UpdateAnomalyConfigRequest {
                histogram_interval: Some("5m".to_string()),
                ..Default::default()
            };
            assert!(
                validated_detection_window(&req, &stored).is_err(),
                "400 clears 300+60 but not 300+300"
            );
        }

        /// Only an edit that actually moves an interval is held to the rule.
        #[test]
        fn a_stored_off_grid_interval_survives_an_edit_that_leaves_it_alone() {
            let mut stored = stored_config();
            stored.schedule_interval = "7m".to_string();
            stored.histogram_interval = "7m".to_string();
            assert!(
                validate_interval_pair("7m", "7m").is_err(),
                "the row must be one create would now refuse"
            );

            let elsewhere = UpdateAnomalyConfigRequest {
                description: Some("untouched".to_string()),
                ..Default::default()
            };
            assert!(validated_intervals(&elsewhere, &stored).is_ok());

            assert!(
                validated_intervals(&full_body_replay(&stored), &stored).is_ok(),
                "a full-body PUT resends the interval unchanged and must not strand the row"
            );

            let respelled = UpdateAnomalyConfigRequest {
                histogram_interval: Some("420s".to_string()),
                ..Default::default()
            };
            assert!(
                validated_intervals(&respelled, &stored).is_ok(),
                "420s is the same duration as 7m, so the row is untouched, not repaired"
            );
        }

        /// Off-grid to off-grid is a real edit, so grandfathering cannot admit new bad values.
        #[test]
        fn moving_a_stored_interval_to_another_off_grid_value_is_rejected() {
            let mut stored = stored_config();
            stored.schedule_interval = "1h".to_string();
            stored.histogram_interval = "7m".to_string();
            let req = UpdateAnomalyConfigRequest {
                histogram_interval: Some("11m".to_string()),
                ..Default::default()
            };
            let err = validated_intervals(&req, &stored)
                .expect_err("11m is a new off-grid value, not the stored one");
            assert!(
                err.to_string().contains("date_bin origin"),
                "the origin rule must be the one that fired: {err}"
            );
        }

        /// Repair onto the grid must be allowed, or the rule traps the rows it exists to fix.
        #[test]
        fn repairing_an_off_grid_interval_onto_the_grid_is_accepted() {
            let mut stored = stored_config();
            stored.schedule_interval = "1h".to_string();
            stored.histogram_interval = "7m".to_string();
            let req = UpdateAnomalyConfigRequest {
                histogram_interval: Some("5m".to_string()),
                ..Default::default()
            };
            assert!(validated_intervals(&req, &stored).is_ok());
            // Pins that the repair was judged, not waved through.
            let err = validated_intervals(
                &UpdateAnomalyConfigRequest {
                    histogram_interval: Some("11m".to_string()),
                    ..Default::default()
                },
                &stored,
            )
            .expect_err("11m is off the grid and must not pass as a repair");
            assert!(
                err.to_string().contains("date_bin origin"),
                "the origin rule must be what refused it: {err}"
            );
        }

        /// A pre-existing violation stays administrable while the edit touches none of the fields.
        #[test]
        fn an_edit_elsewhere_leaves_a_violating_coverage_floor_alone() {
            let mut stored = stored_config();
            stored.schedule_interval = "5m".to_string();
            stored.histogram_interval = "5m".to_string();
            stored.detection_window_seconds = 300;
            let req = UpdateAnomalyConfigRequest {
                description: Some("untouched".to_string()),
                ..Default::default()
            };
            assert!(validated_detection_window(&req, &stored).is_ok());
        }
    }

    // ── §4.1.1: the custom-SQL grid rules, enforced by AST walk ─────────────

    mod custom_sql_grid_rules {
        use super::*;

        fn custom_sql_req(sql: &str) -> CreateAnomalyConfigRequest {
            let mut req = make_valid_filters_req();
            req.query_mode = "custom_sql".to_string();
            req.filters = None;
            req.custom_sql = Some(sql.to_string());
            req
        }

        /// A stored custom-SQL row; the SQL passed in may deliberately violate the rules.
        fn stored_custom_sql_config(
            sql: &str,
        ) -> infra::table::entity::anomaly_detection_config::Model {
            let mut stored = update_interval_validation::stored_config();
            stored.query_mode = "custom_sql".to_string();
            stored.custom_sql = Some(sql.to_string());
            stored
        }

        /// Rule (iii) is semantic µs equality: "300s" and "5m" name the same grid.
        #[test]
        fn a_respelled_equal_interval_is_accepted() {
            for interval in ["5m", "300s", "300 seconds", "300sec"] {
                let sql = format!(
                    "SELECT histogram(_timestamp, '{interval}') AS ts, count(*) AS value \
                     FROM logs GROUP BY ts"
                );
                assert!(
                    validate_config_request(&custom_sql_req(&sql)).is_ok(),
                    "'{interval}' equals the config's 5m and must be accepted"
                );
            }
        }

        /// Rule (iii): a mismatched interval is a permanent grid desync.
        #[test]
        fn a_mismatched_interval_is_rejected() {
            let err = validate_config_request(&custom_sql_req(
                "SELECT histogram(_timestamp, '10m') AS ts, count(*) AS value \
                 FROM logs GROUP BY ts",
            ))
            .unwrap_err()
            .to_string();
            assert!(err.contains("does not equal"), "got: {err}");
        }

        /// Rule (iv): the argless form's interval is injected at query time — guaranteed desync.
        #[test]
        fn the_argless_histogram_form_is_rejected() {
            let err = validate_config_request(&custom_sql_req(
                "SELECT histogram(_timestamp) AS ts, count(*) AS value FROM logs GROUP BY ts",
            ))
            .unwrap_err()
            .to_string();
            assert!(err.contains("explicitly"), "got: {err}");
        }

        /// Rule (i): a third argument shifts the grid off the detector's, IANA names included.
        #[test]
        fn a_timezone_argument_is_rejected() {
            for timezone in ["'+05:30'", "'America/Los_Angeles'", "'UTC'"] {
                let sql = format!(
                    "SELECT histogram(_timestamp, '5m', {timezone}) AS ts, count(*) AS value \
                     FROM logs GROUP BY ts"
                );
                let err = validate_config_request(&custom_sql_req(&sql))
                    .unwrap_err()
                    .to_string();
                assert!(err.contains("timezone"), "{timezone}: {err}");
            }
        }

        /// Rule (ii): calendar units have no fixed stride, so no grid exists to match.
        #[test]
        fn a_calendar_unit_interval_is_rejected() {
            for interval in ["1 month", "1 year", "2 months"] {
                let sql = format!(
                    "SELECT histogram(_timestamp, '{interval}') AS ts, count(*) AS value \
                     FROM logs GROUP BY ts"
                );
                let err = validate_config_request(&custom_sql_req(&sql))
                    .unwrap_err()
                    .to_string();
                assert!(err.contains("calendar"), "'{interval}': {err}");
            }
        }

        /// The defeats that beat a substring check — nesting, comments, casing — reach the AST.
        #[test]
        fn substring_defeats_are_caught_by_the_ast_walk() {
            for sql in [
                "SELECT ts, value FROM (SELECT histogram(_timestamp, '10m') AS ts, \
                 count(*) AS value FROM logs GROUP BY ts) sub",
                "SELECT histogram /* tz */ (_timestamp, '10m') AS ts, count(*) AS value \
                 FROM logs GROUP BY ts",
                "SELECT HISTOGRAM(_timestamp, '10m') AS ts, count(*) AS value \
                 FROM logs GROUP BY ts",
            ] {
                assert!(
                    validate_config_request(&custom_sql_req(sql)).is_err(),
                    "a violation a substring check would miss must still be caught: {sql}"
                );
            }
        }

        /// Refused rather than waved through unexamined: what cannot be parsed cannot be walked.
        #[test]
        fn unparsable_sql_is_rejected() {
            assert!(validate_config_request(&custom_sql_req("SELECT FROM WHERE ((")).is_err());
        }

        /// §4.1.1 grandfathering: an unrelated edit on a stored violating row still passes.
        #[test]
        fn an_unrelated_edit_on_a_violating_row_is_grandfathered() {
            let stored = stored_custom_sql_config(
                "SELECT histogram(_timestamp) AS ts, count(*) AS value FROM logs GROUP BY ts",
            );
            let req = UpdateAnomalyConfigRequest {
                description: Some("untouched".to_string()),
                ..Default::default()
            };
            assert!(validated_custom_sql(&req, &stored).is_ok());
        }

        /// A full-body PUT resends the stored SQL byte-identically; that is not an edit.
        #[test]
        fn a_resent_identical_custom_sql_is_not_a_change() {
            let stored = stored_custom_sql_config(
                "SELECT histogram(_timestamp) AS ts, count(*) AS value FROM logs GROUP BY ts",
            );
            let req = UpdateAnomalyConfigRequest {
                custom_sql: stored.custom_sql.clone(),
                ..Default::default()
            };
            assert!(validated_custom_sql(&req, &stored).is_ok());
        }

        /// An edit that touches `custom_sql` is held to the rules.
        #[test]
        fn an_edit_touching_custom_sql_is_validated() {
            let stored = stored_custom_sql_config(
                "SELECT histogram(_timestamp, '5m') AS ts, count(*) AS value \
                 FROM logs GROUP BY ts",
            );
            let req = UpdateAnomalyConfigRequest {
                custom_sql: Some(
                    "SELECT histogram(_timestamp, '10m') AS ts, count(*) AS value \
                     FROM logs GROUP BY ts"
                        .to_string(),
                ),
                ..Default::default()
            };
            assert!(validated_custom_sql(&req, &stored).is_err());
        }

        /// An interval edit under a custom query desyncs the same grid through the back door.
        #[test]
        fn an_interval_edit_under_a_custom_query_is_validated() {
            let stored = stored_custom_sql_config(
                "SELECT histogram(_timestamp, '5m') AS ts, count(*) AS value \
                 FROM logs GROUP BY ts",
            );
            let req = UpdateAnomalyConfigRequest {
                histogram_interval: Some("10m".to_string()),
                ..Default::default()
            };
            assert!(validated_custom_sql(&req, &stored).is_err());
        }

        /// Filters mode's leftover `custom_sql` column is not the running query (G4's rule).
        #[test]
        fn a_filters_mode_row_is_not_held_to_the_sql_rules() {
            let mut stored = stored_custom_sql_config(
                "SELECT histogram(_timestamp, '10m') AS ts, count(*) AS value \
                 FROM logs GROUP BY ts",
            );
            stored.query_mode = "filters".to_string();
            let req = UpdateAnomalyConfigRequest {
                histogram_interval: Some("1m".to_string()),
                ..Default::default()
            };
            assert!(validated_custom_sql(&req, &stored).is_ok());
        }
    }

    // ── P0.6: `enabled` gates training on EVERY entry point, not just the SELECT ──

    mod training_flag_hygiene {
        use super::*;

        /// An enabled, never-trained config: the row every manual entry point starts from.
        fn trainable_config() -> infra::table::entity::anomaly_detection_config::Model {
            infra::table::entity::anomaly_detection_config::Model {
                anomaly_id: "a1".to_string(),
                org_id: "default".to_string(),
                level_half_width_seconds: None,
                band_width: None,
                alert_direction: None,
                alert_window_buckets: None,
                alert_window_fire_pct: None,
                alert_window_recover_pct: None,
                band_grouping: None,
                band_k: None,
                stream_name: "logs".to_string(),
                stream_type: "logs".to_string(),
                enabled: true,
                name: "test".to_string(),
                description: None,
                query_mode: "filters".to_string(),
                filters: Some(serde_json::json!([])),
                custom_sql: None,
                detection_function: "count(*)".to_string(),
                histogram_interval: "5m".to_string(),
                schedule_interval: "1h".to_string(),
                detection_window_seconds: 3600,
                training_window_days: 7,
                retrain_interval_days: 7,
                threshold: 97,
                alert_budget_per_day: None,
                seasonality: "none".to_string(),
                is_trained: false,
                training_started_at: None,
                training_completed_at: None,
                last_error: None,
                last_processed_timestamp: None,
                current_model_version: 0,
                rcf_num_trees: 50,
                rcf_tree_size: 256,
                rcf_shingle_size: 8,
                alert_enabled: true,
                alert_destinations: None,
                folder_id: "f1".to_string(),
                owner: None,
                priority: None,
                tags: None,
                status: 0,
                retries: 0,
                last_failed_at: None,
                last_alert_fired_at: None,
                last_recovery_notified_at: None,
                template: None,
                detection_lease_us: None,
                last_updated: 0,
                created_at: 1000,
                updated_at: 1000,
            }
        }

        /// The gap this task closes: the automatic SELECT filters `Enabled.eq(true)` but the
        /// manual path does not, so a disabled config can still be retrained by hand.
        #[test]
        fn a_disabled_config_is_refused_by_the_manual_training_guard() {
            let mut disabled = trainable_config();
            disabled.enabled = false;
            assert!(ensure_trainable(&disabled).is_err());
        }

        /// The guard must not become a second obstacle for the normal path.
        #[test]
        fn an_enabled_config_is_accepted() {
            assert!(ensure_trainable(&trainable_config()).is_ok());
        }

        /// The exact conflation this task exists to prevent: an implementation that reads
        /// `alert_enabled` where `enabled` was meant passes every other test but fails here.
        #[test]
        fn the_guard_reads_enabled_and_never_alert_enabled() {
            let mut alerts_off = trainable_config();
            alerts_off.alert_enabled = false;
            assert!(
                ensure_trainable(&alerts_off).is_ok(),
                "alert_enabled gates dispatch, never training"
            );

            let mut disabled_but_alerting = trainable_config();
            disabled_but_alerting.enabled = false;
            disabled_but_alerting.alert_enabled = true;
            assert!(ensure_trainable(&disabled_but_alerting).is_err());
        }

        /// Pinned policy: `default/test` sat at 44,572 retries with `alert_enabled=false`.
        /// Turning alerts off is not a training kill switch and must not become one.
        #[test]
        fn alert_enabled_false_does_not_stop_a_failing_config_from_retraining() {
            let mut burning = trainable_config();
            burning.alert_enabled = false;
            burning.retries = 44_572;
            burning.last_failed_at = Some(1_700_000_000_000_000);
            assert!(ensure_trainable(&burning).is_ok());
        }

        /// `Status::Disabled` (4) is dead: nothing writes it, and the guard keys off
        /// `enabled`, so a row carrying it is still trainable. Documents current reality.
        #[test]
        fn status_disabled_is_dead_and_does_not_gate_the_guard() {
            let mut odd = trainable_config();
            odd.status = 4;
            assert!(ensure_trainable(&odd).is_ok());

            let mut disabled_and_status_four = trainable_config();
            disabled_and_status_four.enabled = false;
            disabled_and_status_four.status = 4;
            assert!(ensure_trainable(&disabled_and_status_four).is_err());
        }

        /// A config created with `enabled: Some(false)` must not train on create. The spawn
        /// at the create site is gated only on the global kill-switch, so a disabled config
        /// trains immediately today.
        #[test]
        fn a_config_created_disabled_does_not_train_on_create() {
            assert!(!initial_training_allowed(false, false));
        }

        /// The create-time gate keeps its existing kill-switch behaviour for enabled configs.
        #[test]
        fn create_time_training_respects_both_the_flag_and_the_kill_switch() {
            assert!(initial_training_allowed(true, false));
            assert!(!initial_training_allowed(true, true));
            assert!(!initial_training_allowed(false, true));
        }
    }

    // ── G4: a denominator-free error count is not a detection target ─────────

    /// Phase 1H's headline "miss" was not a detector fault. `nginx_5xx_1h` took a x1352
    /// excursion and scored 0.4771 because z = 0.348: the training window already held 29
    /// values >= 1352, ten of them 9-54x larger, max 72,738. A bare error COUNT cannot
    /// separate 20 errors in 330,000 requests from 20 errors in 200, so no forest and no
    /// thresholder can rescue it -- only refusing the config can. The rate form of the same
    /// signal, `nginx_5xx_rate_1h`, is servable and did detect the same platform outage.
    mod detection_function_rule {
        use super::*;

        fn req_with(function: &str, field: Option<&str>) -> CreateAnomalyConfigRequest {
            let mut req = make_valid_filters_req();
            req.detection_function = function.to_string();
            req.detection_function_field = field.map(str::to_string);
            req
        }

        fn stored_with(function: &str) -> infra::table::entity::anomaly_detection_config::Model {
            let mut model = update_interval_validation::stored_config();
            model.detection_function = function.to_string();
            model
        }

        #[test]
        fn every_supported_function_is_accepted() {
            for function in ["avg", "sum", "min", "max", "p50", "p95", "p99"] {
                assert!(
                    validate_config_request(&req_with(function, Some("latency_ms"))).is_ok(),
                    "{function} is a supported aggregation and must be accepted"
                );
            }
            assert!(validate_config_request(&req_with("count", None)).is_ok());
        }

        #[test]
        fn the_retired_percentiles_are_refused_at_create() {
            for function in ["p75", "p90"] {
                let err = validate_config_request(&req_with(function, Some("latency_ms")))
                    .expect_err("the trainer cannot deserialize this name");
                assert!(
                    err.to_string().contains("unsupported detection_function"),
                    "{function} must name itself in the refusal, got: {err}"
                );
            }
        }

        #[test]
        fn a_function_the_trainer_cannot_read_is_refused_even_with_runnable_sql() {
            // `median` is real DataFusion, so only the trainer's enum rejects it: the gap that
            // let it save with a 200 and then fail every run.
            let err = validate_config_request(&req_with("median", Some("latency_ms")))
                .expect_err("median is not a DetectionFunction variant");
            assert!(err.to_string().contains("median"), "got: {err}");
        }

        #[test]
        fn an_arbitrary_name_is_refused() {
            assert!(validate_config_request(&req_with("totally_made_up", Some("x"))).is_err());
        }

        #[test]
        fn the_refusal_lists_what_is_supported() {
            let err = validate_config_request(&req_with("p75", Some("latency_ms")))
                .expect_err("p75 is refused");
            let msg = err.to_string();
            for supported in SUPPORTED_DETECTION_FUNCTIONS {
                assert!(msg.contains(supported), "{supported} missing from: {msg}");
            }
        }

        #[test]
        fn a_non_count_function_without_a_field_is_refused() {
            // `combine_detection_fn` leaves this bare as `avg`, which reads as a column name.
            let err = validate_config_request(&req_with("avg", None))
                .expect_err("avg has no operand to aggregate");
            assert!(
                err.to_string()
                    .contains("requires detection_function_field"),
                "got: {err}"
            );
        }

        #[test]
        fn an_empty_field_is_not_a_field() {
            assert!(validate_config_request(&req_with("avg", Some(""))).is_err());
            assert!(validate_config_request(&req_with("avg", Some("   "))).is_err());
        }

        #[test]
        fn count_needs_no_field_in_either_spelling() {
            assert!(validate_config_request(&req_with("count", None)).is_ok());
            assert!(validate_config_request(&req_with("count(*)", None)).is_ok());
        }

        #[test]
        fn a_pre_combined_request_reaches_the_same_verdict() {
            assert!(validate_config_request(&req_with("p95(latency_ms)", None)).is_ok());
            assert!(validate_config_request(&req_with("p75(latency_ms)", None)).is_err());
        }

        #[test]
        fn an_uppercase_spelling_of_a_supported_function_is_refused() {
            // Measured: `AVG`, `Avg`, `P95` and `COUNT` all save with a 200 today and then fail
            // training with `unknown variant`. serde matches enum variants exactly, so a
            // case-insensitive gate here would leave the bug open under a different spelling.
            for function in ["AVG", "Avg", "P95", "COUNT", "Sum"] {
                let err = validate_config_request(&req_with(function, Some("latency_ms")))
                    .expect_err("the trainer deserializes variants case-sensitively");
                assert!(
                    err.to_string().contains("case-sensitive"),
                    "{function} must be told it is a case problem, got: {err}"
                );
            }
        }

        #[test]
        fn the_case_refusal_names_the_spelling_that_works() {
            let err = validate_config_request(&req_with("AVG", Some("latency_ms")))
                .expect_err("AVG is refused");
            assert!(err.to_string().contains("'avg'"), "got: {err}");
        }

        #[test]
        fn an_uppercase_unsupported_function_is_refused_as_unsupported() {
            let err = validate_config_request(&req_with("P75", Some("latency_ms")))
                .expect_err("p75 is refused in any spelling");
            assert!(
                err.to_string().contains("unsupported detection_function"),
                "case is not the reason p75 fails, got: {err}"
            );
        }

        #[test]
        fn a_malformed_combined_form_is_named_not_ignored() {
            let err = validate_config_request(&req_with("avg(latency_ms", None))
                .expect_err("an unclosed paren is not a function");
            assert!(err.to_string().contains("malformed"), "got: {err}");
        }

        #[test]
        fn the_rule_is_reported_as_a_400_not_a_500() {
            let err = validate_config_request(&req_with("p75", Some("latency_ms")))
                .expect_err("p75 is refused");
            assert!(
                validation_error(err)
                    .to_string()
                    .starts_with("validation error: "),
                "the HTTP layer answers 400 only on this prefix"
            );
        }

        #[test]
        fn changing_a_stored_function_into_an_unusable_one_is_refused() {
            let existing = stored_with("avg(latency_ms)");
            let req = UpdateAnomalyConfigRequest {
                detection_function: Some("p75".to_string()),
                detection_function_field: Some("latency_ms".to_string()),
                ..Default::default()
            };
            assert!(validated_detection_function(&req, &existing).is_err());
        }

        #[test]
        fn a_row_already_carrying_an_unusable_function_stays_administrable() {
            // The mirror of the denominator rule's grandfathering: a config stored before this
            // gate existed must still be renamable, movable and disableable.
            let existing = stored_with("p75(latency_ms)");
            let req = UpdateAnomalyConfigRequest {
                enabled: Some(false),
                ..Default::default()
            };
            assert!(
                validated_detection_function(&req, &existing).is_ok(),
                "an untouched function must not be re-litigated by an unrelated edit"
            );
        }

        #[test]
        fn a_replay_of_the_stored_unusable_function_is_not_a_change() {
            let existing = stored_with("p75(latency_ms)");
            let req = UpdateAnomalyConfigRequest {
                detection_function: Some("p75".to_string()),
                detection_function_field: Some("latency_ms".to_string()),
                ..Default::default()
            };
            assert!(
                validated_detection_function(&req, &existing).is_ok(),
                "a full-body replay re-sends the stored value and changes nothing"
            );
        }

        #[test]
        fn repairing_a_broken_row_is_allowed() {
            let existing = stored_with("p75(latency_ms)");
            let req = UpdateAnomalyConfigRequest {
                detection_function: Some("p95".to_string()),
                detection_function_field: Some("latency_ms".to_string()),
                ..Default::default()
            };
            assert!(validated_detection_function(&req, &existing).is_ok());
        }

        #[test]
        fn dropping_the_field_from_a_stored_function_is_refused() {
            let existing = stored_with("avg(latency_ms)");
            let req = UpdateAnomalyConfigRequest {
                detection_function: Some("avg".to_string()),
                ..Default::default()
            };
            assert!(
                validated_detection_function(&req, &existing).is_err(),
                "an edit that strips the operand must not save a bare aggregation"
            );
        }
    }

    mod denominator_rule {
        use super::*;

        /// A count restricted to an error subset, in filters mode: the shape that missed.
        fn nginx_5xx_count_req() -> CreateAnomalyConfigRequest {
            let mut req = make_valid_filters_req();
            req.stream_name = "nginx_access".to_string();
            req.detection_function = "count".to_string();
            req.detection_function_field = None;
            req.filters = Some(serde_json::json!([
                {"field": "status", "operator": ">=", "value": "500"}
            ]));
            req
        }

        // ── the rejected class ──────────────────────────────────────────────

        /// The live config the phase measured. Rejected because filters mode can express
        /// exactly one aggregate, so a denominator is not merely absent here but
        /// inexpressible: no edit short of switching to custom_sql can supply one.
        #[test]
        fn rejects_the_measured_nginx_5xx_count_config() {
            let err = validate_config_request(&nginx_5xx_count_req())
                .unwrap_err()
                .to_string();
            assert!(err.contains("denominator"), "got: {err}");
        }

        /// Pins the verdict itself, not just that an error came back, so an implementation
        /// that refuses this config for some unrelated reason cannot satisfy the suite.
        #[test]
        fn the_measured_config_is_classified_absent_not_merely_refused() {
            let req = nginx_5xx_count_req();
            assert_eq!(
                count_denominator_verdict(
                    &combine_detection_fn(&req.detection_function, None),
                    &req.stream_name,
                    &req.query_mode,
                    req.filters.as_ref(),
                    req.custom_sql.as_deref(),
                ),
                DenominatorVerdict::Absent
            );
        }

        /// The error vocabulary must be read from the FILTER, not only from the stream name:
        /// `nginx_access` is a neutral name and the 5xx restriction lives in the predicate.
        /// An implementation keyed on stream name alone passes the test above and fails here.
        #[test]
        fn an_error_restriction_is_recognised_in_the_filter_on_a_neutral_stream() {
            for filter in [
                serde_json::json!([{"field": "status", "operator": ">=", "value": "500"}]),
                serde_json::json!([{"field": "status_code", "operator": "=", "value": "503"}]),
                serde_json::json!([{"field": "level", "operator": "=", "value": "error"}]),
                serde_json::json!([{"field": "severity", "operator": "=", "value": "fatal"}]),
                serde_json::json!([{"field": "log_level", "operator": "=", "value": "critical"}]),
            ] {
                let mut req = nginx_5xx_count_req();
                req.filters = Some(filter.clone());
                assert!(
                    validate_config_request(&req).is_err(),
                    "{filter} restricts to an error subset and must be refused"
                );
            }
        }

        /// The symmetric half: a stream NAMED for its error subset, counted without any
        /// filter, is the same denominator-free count. Keying on the filter alone misses it.
        ///
        /// This is deliberately NOT the `usage_records` case, though both are unfiltered
        /// counts. `usage_records` is the population of interest itself; an error stream is
        /// the error subset of an application's activity, and its count carries exactly the
        /// 20-in-330,000 versus 20-in-200 ambiguity the gate exists to refuse. The repair is
        /// reachable: `build_custom_sql_incremental_query` passes user SQL through verbatim,
        /// so the denominator can be joined in from the request-volume stream.
        #[test]
        fn an_error_restriction_is_recognised_in_the_stream_name_with_no_filter() {
            for stream in ["nginx_5xx", "nginx_5xx_1h", "app_errors", "error_log"] {
                let mut req = nginx_5xx_count_req();
                req.stream_name = stream.to_string();
                req.filters = Some(serde_json::json!([]));
                assert!(
                    validate_config_request(&req).is_err(),
                    "{stream} is an error subset stream and a bare count of it must be refused"
                );
            }
        }

        /// custom_sql is the only mode that CAN carry a denominator, so a custom_sql count
        /// that does not is refused too. Restricting the gate to filters mode would leave
        /// the identical defect reachable through the other mode.
        #[test]
        fn rejects_an_error_count_written_in_custom_sql_without_a_denominator() {
            let mut req = make_valid_filters_req();
            req.query_mode = "custom_sql".to_string();
            req.filters = None;
            req.detection_function = "count".to_string();
            req.custom_sql = Some(
                "SELECT histogram(_timestamp, '5m') AS ts, count(*) AS value FROM nginx_access \
                 WHERE status >= 500 GROUP BY ts"
                    .to_string(),
            );
            let err = validate_config_request(&req).unwrap_err().to_string();
            assert!(err.contains("denominator"), "got: {err}");
        }

        /// The same defect written without a WHERE clause: the error restriction lives in a
        /// CASE inside the aggregate, and nothing divides. An implementation scanning for an
        /// error predicate only in a WHERE clause admits this, and it is the identical fault.
        #[test]
        fn rejects_an_error_count_restricted_inside_the_aggregate_with_no_division() {
            let mut req = make_valid_filters_req();
            req.query_mode = "custom_sql".to_string();
            req.filters = None;
            req.detection_function = "count".to_string();
            req.custom_sql = Some(
                "SELECT histogram(_timestamp, '5m') AS ts, \
                 count(CASE WHEN status >= 500 THEN 1 END) AS value \
                 FROM nginx_access GROUP BY ts"
                    .to_string(),
            );
            let err = validate_config_request(&req).unwrap_err().to_string();
            assert!(err.contains("denominator"), "got: {err}");
        }

        // ── the admitted class: this is the hard half ───────────────────────

        /// `usage_records_1h` is a COUNT series carrying a real labelled positive (x9.6), so
        /// a blanket "reject every count" rule is wrong. It counts the whole population
        /// rather than an error subset, and needs no denominator to be interpretable.
        #[test]
        fn admits_the_labelled_positive_usage_records_count() {
            let mut req = make_valid_filters_req();
            req.stream_name = "usage_records".to_string();
            req.detection_function = "count".to_string();
            req.filters = Some(serde_json::json!([]));
            assert!(
                validate_config_request(&req).is_ok(),
                "usage_records_1h is a servable count with a labelled positive"
            );
            assert_eq!(
                count_denominator_verdict("count(*)", "usage_records", "filters", None, None),
                DenominatorVerdict::Present,
                "an unrestricted count IS its own population; nothing is missing"
            );
        }

        /// The rate/ratio form of the very same signal must stay servable: `nginx_5xx_rate_1h`
        /// is a live config that detected the platform outage the count series could not
        /// express. A gate that took the rate form down would remove the only working option.
        #[test]
        fn admits_the_rate_form_of_the_rejected_signal() {
            let mut req = make_valid_filters_req();
            req.query_mode = "custom_sql".to_string();
            req.filters = None;
            req.detection_function = "count".to_string();
            req.custom_sql = Some(
                "SELECT histogram(_timestamp, '5m') AS ts, \
                 count(CASE WHEN status >= 500 THEN 1 END) / count(*) AS value \
                 FROM nginx_access GROUP BY ts"
                    .to_string(),
            );
            assert!(
                validate_config_request(&req).is_ok(),
                "the ratio form carries its own denominator and is the servable answer"
            );
        }

        /// A non-count aggregation over an error stream is not this defect: avg/p50/max of a
        /// latency or size field is already a normalized quantity. Refusing it would be
        /// scope creep, and would take `nginx_latency_p50_1h` down for the wrong reason.
        #[test]
        fn admits_non_count_aggregations_over_an_error_restricted_stream() {
            for function in ["avg", "sum", "min", "max", "p50", "p95"] {
                let mut req = nginx_5xx_count_req();
                req.detection_function = function.to_string();
                req.detection_function_field = Some("response_time".to_string());
                assert_eq!(
                    count_denominator_verdict(
                        &combine_detection_fn(function, Some("response_time")),
                        &req.stream_name,
                        &req.query_mode,
                        req.filters.as_ref(),
                        None,
                    ),
                    DenominatorVerdict::NotACount,
                    "{function} is not a count and this gate must not touch it"
                );
                assert!(validate_config_request(&req).is_ok(), "{function} refused");

                // With no field `combine_detection_fn` returns the bare name, so the gate
                // sees "p50" rather than "p50(response_time)". The verdict must not change.
                assert_eq!(
                    count_denominator_verdict(
                        &combine_detection_fn(function, None),
                        &req.stream_name,
                        &req.query_mode,
                        req.filters.as_ref(),
                        None,
                    ),
                    DenominatorVerdict::NotACount,
                    "the bare {function} is still not a count"
                );
            }
        }

        /// `sum` deserves its own arm: it is the aggregation most easily mistaken for a count
        /// (both grow with volume) yet a sum of a measured field is not the defect this gate
        /// describes, and folding it in would silently widen the rule.
        #[test]
        fn a_sum_over_an_error_subset_is_not_a_count() {
            let mut req = nginx_5xx_count_req();
            req.detection_function = "sum".to_string();
            req.detection_function_field = Some("bytes_sent".to_string());
            assert!(validate_config_request(&req).is_ok());
        }

        /// A non-error filter is a legitimate slice, not a numerator: counting one tenant's
        /// or one endpoint's traffic is interpretable on its own. Rejecting every filtered
        /// count would be the over-wide rule, and this is the test that stops it.
        #[test]
        fn admits_a_count_restricted_by_a_non_error_predicate() {
            for filter in [
                serde_json::json!([{"field": "org_id", "operator": "=", "value": "acme"}]),
                serde_json::json!([{"field": "endpoint", "operator": "=", "value": "/api/v1"}]),
                serde_json::json!([{"field": "status", "operator": "=", "value": "200"}]),
                serde_json::json!([{"field": "method", "operator": "=", "value": "POST"}]),
            ] {
                let mut req = nginx_5xx_count_req();
                req.filters = Some(filter.clone());
                assert!(
                    validate_config_request(&req).is_ok(),
                    "{filter} is an ordinary slice, not an error numerator"
                );
            }
        }

        /// The boundary INSIDE the error vocabulary, from both sides. `status = 200` and
        /// `status = 404` are not the 5xx class this gate is about; a rule that matched the
        /// FIELD name `status` regardless of value would reject both and is killed here.
        #[test]
        fn the_status_field_alone_is_not_an_error_restriction() {
            for (value, refused) in [
                ("200", false),
                ("204", false),
                ("301", false),
                ("400", false),
                ("404", false),
                ("500", true),
                ("503", true),
            ] {
                let mut req = nginx_5xx_count_req();
                req.filters =
                    Some(serde_json::json!([{"field": "status", "operator": "=", "value": value}]));
                assert_eq!(
                    validate_config_request(&req).is_err(),
                    refused,
                    "status = {value} must {} be refused",
                    if refused { "" } else { "not" }
                );
            }
        }

        /// The same value under different operators must reach different verdicts, or the
        /// operator is being ignored. `status >= 200` is every request there is and must be
        /// admitted; `status >= 500` is the error subset. An implementation reading only the
        /// value refuses the first, which is the most ordinary count in the product.
        #[test]
        fn the_operator_is_read_and_not_only_the_value() {
            for (operator, value, refused) in [
                (">=", "200", false),
                (">=", "500", true),
                ("=", "500", true),
                ("<", "500", false),
            ] {
                let mut req = nginx_5xx_count_req();
                req.filters = Some(
                    serde_json::json!([{"field": "status", "operator": operator, "value": value}]),
                );
                assert_eq!(
                    validate_config_request(&req).is_err(),
                    refused,
                    "status {operator} {value}: expected refused={refused}"
                );
            }
        }

        /// The `>=` boundary on the 5xx band, pinned from both sides so an off-by-one on the
        /// threshold (>= 499, or > 500 missing 500 itself) cannot survive. Values inside the
        /// band beyond the endpoints are included so a hardcoded {500, 503, 599} value list
        /// is not indistinguishable from a real range check.
        ///
        /// DELIBERATE SCOPE: a 4xx count is structurally just as denominator-free, and is
        /// admitted anyway. The gate is drawn at the class Phase 1H actually measured, and
        /// 4xx carries far more legitimate standalone uses (404 hunts, auth-failure spikes)
        /// than 5xx does, so widening it would refuse working configs to catch a fault
        /// nobody has observed. Extending the band is a decision with its own evidence bar,
        /// not an oversight -- and this test is where that decision would be re-litigated.
        #[test]
        fn the_five_hundred_boundary_is_pinned_from_both_sides() {
            for (value, refused) in [
                ("499", false),
                ("500", true),
                ("502", true),
                ("550", true),
                ("599", true),
                ("600", false),
            ] {
                let mut req = nginx_5xx_count_req();
                req.filters =
                    Some(serde_json::json!([{"field": "status", "operator": "=", "value": value}]));
                assert_eq!(
                    validate_config_request(&req).is_err(),
                    refused,
                    "status = {value}: expected refused={refused}"
                );
            }
        }

        /// The error clause is not always first. An implementation reading only `filters[0]`
        /// passes every other test here and admits the exact config the gate exists to
        /// refuse, so the clause is placed last as well as first.
        #[test]
        fn an_error_clause_is_found_wherever_it_sits_in_the_filter_list() {
            let benign = serde_json::json!({"field": "org_id", "operator": "=", "value": "acme"});
            let error = serde_json::json!({"field": "status", "operator": ">=", "value": "500"});
            for filters in [
                serde_json::json!([benign, error]),
                serde_json::json!([benign, benign, error]),
                serde_json::json!([error, benign]),
            ] {
                let mut req = nginx_5xx_count_req();
                req.filters = Some(filters.clone());
                assert!(
                    validate_config_request(&req).is_err(),
                    "{filters} carries an error clause and must be refused"
                );
            }
        }

        /// A NEGATED error predicate selects the healthy majority, not the error subset, so
        /// it is an ordinary slice. An operator-blind implementation that matches the field
        /// and value while ignoring `!=` refuses it, and refuses a legitimate config.
        #[test]
        fn a_negated_error_predicate_is_not_an_error_restriction() {
            for operator in ["!=", "<"] {
                let mut req = nginx_5xx_count_req();
                req.filters = Some(
                    serde_json::json!([{"field": "status", "operator": operator, "value": "500"}]),
                );
                assert!(
                    validate_config_request(&req).is_ok(),
                    "status {operator} 500 selects non-errors and is an ordinary slice"
                );
            }
        }

        /// A count restricted by an error predicate AND divided in custom_sql is the repair
        /// path a user takes after being refused. It must actually work, or the error message
        /// sends them somewhere that also fails.
        #[test]
        fn the_documented_repair_path_is_accepted() {
            let mut req = make_valid_filters_req();
            req.query_mode = "custom_sql".to_string();
            req.filters = None;
            req.detection_function = "count".to_string();
            for sql in [
                "SELECT histogram(_timestamp, '5m') AS ts, \
                 sum(CASE WHEN status >= 500 THEN 1 ELSE 0 END) * 1.0 / count(*) AS value \
                 FROM nginx_access GROUP BY ts",
                "SELECT histogram(_timestamp, '5m') AS ts, \
                 count(*) FILTER (WHERE status >= 500) / count(*) AS value \
                 FROM nginx_access GROUP BY ts",
            ] {
                req.custom_sql = Some(sql.to_string());
                assert!(
                    validate_config_request(&req).is_ok(),
                    "the repair the error message points at must be servable: {sql}"
                );
            }
        }

        /// The message has to name the fix, not just the fault: a user told only "refused"
        /// cannot act, and the rate form is the whole point of the gate.
        #[test]
        fn the_refusal_names_the_actionable_repair() {
            let err = validate_config_request(&nginx_5xx_count_req())
                .unwrap_err()
                .to_string();
            assert!(err.contains("validation error"), "not a 400: {err}");
            assert!(
                err.contains("rate") || err.contains("ratio"),
                "the message must point at the rate/ratio form: {err}"
            );
        }

        // ── the producer: what actually builds the value being validated ────

        /// The gate reads the COMBINED detection function, which `create_config` builds with
        /// `combine_detection_fn` rather than taking from the request verbatim. A gate that
        /// read `req.detection_function` would see "count" where the row stores "count(*)",
        /// and would then disagree with itself on update, where only the stored form exists.
        #[test]
        fn the_gate_reads_the_combined_form_the_row_actually_stores() {
            // `count` + a field still combines to `count(*)`, so both spellings a client can
            // post land on the one string the row stores, and the gate must read that string.
            assert_eq!(
                combine_detection_fn("count", Some("request_id")),
                "count(*)"
            );
            assert_eq!(
                count_denominator_verdict(
                    &combine_detection_fn("count", None),
                    "nginx_5xx",
                    "filters",
                    Some(&serde_json::json!([])),
                    None,
                ),
                DenominatorVerdict::Absent,
                "count(*) over an error stream is denominator-free"
            );

            // The other combined shape the producer emits: a named field on a real
            // aggregation. Reading the request's bare "avg" instead would lose the field.
            assert_eq!(
                count_denominator_verdict(
                    &combine_detection_fn("avg", Some("response_time")),
                    "nginx_5xx",
                    "filters",
                    Some(&serde_json::json!([])),
                    None,
                ),
                DenominatorVerdict::NotACount
            );
        }

        /// `combine_detection_fn` passes an already-combined string through untouched, so a
        /// client posting "count(*)" directly reaches the gate in that form. Both spellings
        /// of the same config must land on the same verdict or the gate is bypassable.
        #[test]
        fn a_pre_combined_request_reaches_the_same_verdict() {
            let mut split = nginx_5xx_count_req();
            split.detection_function = "count".to_string();
            let mut pre_combined = nginx_5xx_count_req();
            pre_combined.detection_function = "count(*)".to_string();
            assert!(validate_config_request(&split).is_err());
            assert!(
                validate_config_request(&pre_combined).is_err(),
                "posting the combined form must not bypass the gate"
            );
        }

        /// Case must not be a bypass. A gate comparing raw strings lets `COUNT(*)` or a
        /// `Status`/`ERROR` filter through, which is a one-character evasion.
        #[test]
        fn case_is_not_a_bypass() {
            let mut upper_fn = nginx_5xx_count_req();
            upper_fn.detection_function = "COUNT(*)".to_string();
            assert!(validate_config_request(&upper_fn).is_err());

            let mut upper_filter = nginx_5xx_count_req();
            upper_filter.filters =
                Some(serde_json::json!([{"field": "LEVEL", "operator": "=", "value": "ERROR"}]));
            assert!(validate_config_request(&upper_filter).is_err());

            let mut upper_stream = nginx_5xx_count_req();
            upper_stream.stream_name = "APP_ERRORS".to_string();
            upper_stream.filters = Some(serde_json::json!([]));
            assert!(validate_config_request(&upper_stream).is_err());
        }

        /// A filters-mode config whose `filters` is the empty array and whose stream is
        /// neutral is the most ordinary count there is. It anchors the default answer as
        /// ADMIT, so a gate that inverted its comparison fails here rather than passing
        /// every rejection test by refusing everything.
        #[test]
        fn the_default_answer_for_an_ordinary_count_is_admit() {
            let mut req = make_valid_filters_req();
            req.stream_name = "app_logs".to_string();
            req.detection_function = "count".to_string();
            req.filters = Some(serde_json::json!([]));
            assert!(validate_config_request(&req).is_ok());
        }

        /// Malformed filter entries must not decide the verdict. Refusing on a shape the
        /// gate cannot read would turn an unrelated payload bug into a denominator refusal.
        #[test]
        fn an_unreadable_filter_shape_does_not_trigger_a_refusal() {
            for filter in [
                serde_json::json!([{"no_field_key": "status"}]),
                serde_json::json!([7]),
                serde_json::json!(["status >= 500"]),
                serde_json::json!([{"field": null, "value": null}]),
            ] {
                let mut req = nginx_5xx_count_req();
                req.stream_name = "app_logs".to_string();
                req.filters = Some(filter.clone());
                assert!(
                    validate_config_request(&req).is_ok(),
                    "{filter} is unreadable, not an error restriction"
                );
            }
        }

        // ── grandfathering: the same discipline `validated_intervals` encodes ──

        /// The persisted twin of `nginx_5xx_count_req`: a row create would now refuse.
        fn broken_count_config() -> infra::table::entity::anomaly_detection_config::Model {
            let mut stored = update_interval_validation::stored_config();
            stored.stream_name = "nginx_5xx".to_string();
            stored.detection_function = "count(*)".to_string();
            stored.query_mode = "filters".to_string();
            stored.filters = Some(serde_json::json!([]));
            stored
        }

        /// Grandfathering 1 of 3, split so an always-validate implementation fails three
        /// separate tests: an existing denominator-free row must stay disableable. This is
        /// the operationally urgent one -- it is how an operator silences a bad config.
        #[test]
        fn a_broken_row_can_still_be_disabled() {
            let req = UpdateAnomalyConfigRequest {
                enabled: Some(false),
                ..Default::default()
            };
            assert!(validated_denominator(&req, &broken_count_config()).is_ok());
        }

        #[test]
        fn a_broken_row_can_still_be_renamed_and_moved() {
            let req = UpdateAnomalyConfigRequest {
                name: Some("renamed".to_string()),
                folder_id: Some("other".to_string()),
                ..Default::default()
            };
            assert!(validated_denominator(&req, &broken_count_config()).is_ok());
        }

        /// The full-body PUT the alerts v2 UI sends: every field resent at its stored value.
        /// Keyed on PRESENCE this reads as "touching the detection function" and blocks the
        /// rename; keyed on CHANGE it is correctly a no-op. Exactly the trap P0.4 hit.
        #[test]
        fn a_full_body_replay_of_the_unchanged_config_is_not_a_change() {
            let broken = broken_count_config();
            let req = UpdateAnomalyConfigRequest {
                name: Some("renamed in the UI".to_string()),
                detection_function: Some(broken.detection_function.clone()),
                query_mode: Some(broken.query_mode.clone()),
                filters: broken.filters.clone(),
                ..Default::default()
            };
            assert!(
                validated_denominator(&req, &broken).is_ok(),
                "a UI rename must not be rejected by resent-but-identical fields"
            );
        }

        /// The replay resends the SPLIT spelling too, because the UI renders the stored
        /// `count(*)` back into a function box and a field box. `count` + no field recombines
        /// to exactly the stored `count(*)`, so this is still not a change -- an
        /// implementation comparing the raw request string to the stored one rejects it.
        #[test]
        fn a_replay_that_recombines_to_the_stored_function_is_not_a_change() {
            let broken = broken_count_config();
            let req = UpdateAnomalyConfigRequest {
                detection_function: Some("count".to_string()),
                ..Default::default()
            };
            assert!(validated_denominator(&req, &broken).is_ok());
        }

        /// Bulk enable reaches `update_config` with no 400 path at all, so a rejection here
        /// surfaces as a 500 on a row the operator never asked to change. Split from the
        /// disable case because the two travel different code paths in the UI.
        #[test]
        fn a_broken_row_can_still_be_bulk_enabled() {
            let req = UpdateAnomalyConfigRequest {
                enabled: Some(true),
                ..Default::default()
            };
            assert!(validated_denominator(&req, &broken_count_config()).is_ok());
        }

        /// The counterpart of the interval gate's unparseable-stored-value case: a row whose
        /// persisted `detection_function` cannot be read at all must still accept an edit
        /// that leaves that field alone. An implementation that classifies the merged row
        /// before checking whether anything changed refuses these rows forever.
        #[test]
        fn a_row_with_an_unreadable_stored_function_still_accepts_an_unrelated_edit() {
            for stored_function in ["", "count(", "???"] {
                let mut broken = broken_count_config();
                broken.detection_function = stored_function.to_string();
                let req = UpdateAnomalyConfigRequest {
                    enabled: Some(false),
                    ..Default::default()
                };
                assert!(
                    validated_denominator(&req, &broken).is_ok(),
                    "a row storing {stored_function:?} must stay administrable"
                );
            }
        }

        /// Grandfathering does not extend to a genuine edit. Adding a 5xx filter to an
        /// already-error-named stream is still denominator-free, and the row was not
        /// previously carrying that filter, so this IS a change and must be validated.
        #[test]
        fn genuinely_changing_the_config_on_a_broken_row_is_still_validated() {
            let mut broken = broken_count_config();
            broken.stream_name = "nginx_access".to_string();
            let req = UpdateAnomalyConfigRequest {
                filters: Some(serde_json::json!([
                    {"field": "status", "operator": ">=", "value": "500"}
                ])),
                ..Default::default()
            };
            let err = validated_denominator(&req, &broken)
                .unwrap_err()
                .to_string();
            assert!(err.contains("denominator"), "got: {err}");
        }

        /// Repairing a broken row must be allowed from every side, or grandfathering
        /// becomes a trap that preserves the fault forever.
        #[test]
        fn repairing_a_broken_row_is_allowed() {
            let broken = broken_count_config();

            let to_an_average = UpdateAnomalyConfigRequest {
                detection_function: Some("avg".to_string()),
                detection_function_field: Some("response_time".to_string()),
                ..Default::default()
            };
            assert!(validated_denominator(&to_an_average, &broken).is_ok());

            let to_a_ratio = UpdateAnomalyConfigRequest {
                query_mode: Some("custom_sql".to_string()),
                custom_sql: Some(
                    "SELECT histogram(_timestamp, '5m') AS ts, \
                     count(CASE WHEN status >= 500 THEN 1 END) / count(*) AS value \
                     FROM nginx_access GROUP BY ts"
                        .to_string(),
                ),
                ..Default::default()
            };
            assert!(validated_denominator(&to_a_ratio, &broken).is_ok());
        }

        /// A healthy row must not be edited INTO the broken shape. Grandfathering exempts
        /// what is already on disk, never a new fault introduced by this very request.
        #[test]
        fn a_healthy_row_cannot_be_edited_into_the_broken_shape() {
            let mut healthy = update_interval_validation::stored_config();
            healthy.stream_name = "nginx_access".to_string();
            healthy.detection_function = "avg(response_time)".to_string();
            let req = UpdateAnomalyConfigRequest {
                detection_function: Some("count".to_string()),
                filters: Some(serde_json::json!([
                    {"field": "status", "operator": ">=", "value": "500"}
                ])),
                ..Default::default()
            };
            let err = validated_denominator(&req, &healthy)
                .unwrap_err()
                .to_string();
            assert!(err.contains("denominator"), "got: {err}");
        }

        /// Update must reuse the create rule verbatim rather than growing a second,
        /// differently-worded copy that can drift.
        #[test]
        fn update_shares_the_create_paths_wording() {
            let from_create = validate_config_request(&nginx_5xx_count_req())
                .unwrap_err()
                .to_string();
            let mut healthy = update_interval_validation::stored_config();
            healthy.stream_name = "nginx_access".to_string();
            healthy.detection_function = "avg(response_time)".to_string();
            let req = UpdateAnomalyConfigRequest {
                detection_function: Some("count".to_string()),
                filters: Some(serde_json::json!([
                    {"field": "status", "operator": ">=", "value": "500"}
                ])),
                ..Default::default()
            };
            let from_update = validated_denominator(&req, &healthy)
                .unwrap_err()
                .to_string();
            assert_eq!(
                from_create, from_update,
                "create and update wording diverged"
            );
        }

        /// The merge the update path lands on: an absent field keeps the row's value, a
        /// submitted one wins. Validating only the payload would miss a change to the
        /// function that conflicts with the UNCHANGED stored filters, and vice versa.
        #[test]
        fn an_absent_field_falls_back_to_the_persisted_value() {
            let mut healthy = update_interval_validation::stored_config();
            healthy.stream_name = "nginx_access".to_string();
            healthy.detection_function = "avg(response_time)".to_string();
            healthy.filters = Some(serde_json::json!([
                {"field": "status", "operator": ">=", "value": "500"}
            ]));

            // Only the function is submitted; the 5xx restriction it conflicts with is stored.
            let function_alone = UpdateAnomalyConfigRequest {
                detection_function: Some("count".to_string()),
                ..Default::default()
            };
            assert!(
                validated_denominator(&function_alone, &healthy).is_err(),
                "a lone function change must be judged against the stored filters"
            );

            let mut counting = update_interval_validation::stored_config();
            counting.stream_name = "nginx_access".to_string();
            counting.detection_function = "count(*)".to_string();
            counting.filters = Some(serde_json::json!([]));
            // Only the filter is submitted; the count it conflicts with is stored.
            let filter_alone = UpdateAnomalyConfigRequest {
                filters: Some(serde_json::json!([
                    {"field": "status", "operator": ">=", "value": "500"}
                ])),
                ..Default::default()
            };
            assert!(
                validated_denominator(&filter_alone, &counting).is_err(),
                "a lone filter change must be judged against the stored function"
            );
        }
    }

    // ── Alert message rendering: one honest label per deviation space ──────

    mod alert_rendering {
        use o2_enterprise::enterprise::anomaly_detection::types::{
            AnomalyAlertContext, AnomalyAlertKind,
        };

        use super::super::{anomaly_alert_message, anomaly_alert_payload};

        const LINK: &str =
            "https://o2.example/web/alerts/detail/id1?org_identifier=org&tab=anomalyDetection";

        fn ctx(kind: AnomalyAlertKind) -> AnomalyAlertContext {
            AnomalyAlertContext {
                org_id: "org".to_string(),
                config_name: "login-errors".to_string(),
                anomaly_id: "id1".to_string(),
                anomaly_count: 3,
                stream_name: "app_logs".to_string(),
                kind,
                max_deviation_percent: None,
                worst_actual_value: None,
                worst_expected: None,
                score: None,
                threshold: None,
                // 2024-01-01T00:00:00Z .. +1h, so the window text is deterministic.
                window_start_us: 1_704_067_200_000_000,
                window_end_us: 1_704_070_800_000_000,
                template: None,
                stream_type: "logs".to_string(),
                event: Default::default(),
                explore: None,
                worst_expected_lower: None,
                worst_expected_upper: None,
                first_anomaly_us: None,
                bucket_seconds: 0,
                worst_direction: None,
                thread_gap_secs: 0,
                judged_end_us: 0,
                requester: None,
                model_version: None,
                current_points: Vec::new(),
                recovered_at_us: None,
            }
        }

        fn resolved_for(
            dest_type: config::meta::destinations::DestinationType,
        ) -> crate::alerts::notifications::notify::Resolved {
            use crate::alerts::notifications::org_default::{
                EffectiveTemplate, TemplateSource, compiled_fallback,
            };
            crate::alerts::notifications::notify::Resolved {
                destination: Default::default(),
                channel: crate::alerts::notifications::derive_channel_format(&dest_type),
                destination_type: dest_type,
                effective: EffectiveTemplate {
                    template: compiled_fallback("org"),
                    source: TemplateSource::Compiled,
                    skipped: vec![],
                },
            }
        }

        fn http(
            destination_type: &str,
            payload_format: Option<&str>,
        ) -> config::meta::destinations::DestinationType {
            let mut endpoint = config::meta::destinations::Endpoint {
                destination_type: Some(destination_type.to_string()).filter(|t| !t.is_empty()),
                url: "https://hooks.example/x".into(),
                ..Default::default()
            };
            if let Some(f) = payload_format {
                endpoint.metadata.insert("payload_format".into(), f.into());
            }
            config::meta::destinations::DestinationType::Http(endpoint)
        }

        #[test]
        fn the_context_gives_jira_the_detector_id_and_kind() {
            let c = super::super::anomaly_notification_context(&ctx(AnomalyAlertKind::PartialDrop));
            let attribute = |key: &str| {
                c.context_attributes
                    .iter()
                    .find(|(k, _)| k == key)
                    .map(|(_, v)| v.as_str())
            };
            assert_eq!(attribute("anomaly_id"), Some("id1"));
            assert_eq!(attribute("anomaly_kind"), Some("partial_drop"));
            assert!(c.alert_id.is_empty() && c.incident_id.is_empty());
        }

        #[test]
        fn the_context_is_keyed_by_the_anomaly_id_and_the_recovery_resolves() {
            use config::meta::alerts::notification_kind::{NotificationEvent, NotificationKind};
            let firing = super::super::anomaly_notification_context(&ctx(AnomalyAlertKind::Value));
            assert_eq!(firing.kind, NotificationKind::Anomaly);
            assert_eq!(firing.event, NotificationEvent::Firing);
            assert_eq!(firing.episode_id.as_deref(), Some("id1"));
            assert_eq!(firing.alert_status, "firing");
            assert_eq!(
                firing.alert_description,
                super::super::anomaly_alert_body(&ctx(AnomalyAlertKind::Value))
            );
            let recovery =
                super::super::anomaly_notification_context(&ctx(AnomalyAlertKind::Recovery));
            assert_eq!(recovery.event, NotificationEvent::Resolved);
            assert_eq!(recovery.episode_id.as_deref(), Some("id1"));
            assert_eq!(recovery.alert_status, "resolved");
        }

        #[test]
        fn a_generic_webhook_keeps_todays_json_until_a_template_or_payload_format_applies() {
            use crate::alerts::notifications::notify::{Route, route};
            let c = ctx(AnomalyAlertKind::Value);
            let n = super::super::anomaly_notification_context(&c);
            let link = super::super::anomaly_detail_link(&c.org_id, &c.anomaly_id);
            let Route::Legacy(body) = route(&resolved_for(http("", None)), &n).unwrap() else {
                panic!("expected the legacy body");
            };
            assert_eq!(body["text"], anomaly_alert_message(&c, &link));
            assert_eq!(body["alert_type"], "anomaly_detection");
            assert_eq!(
                route(&resolved_for(http("", Some("rendered"))), &n).unwrap(),
                Route::Render
            );
            assert_eq!(
                route(&resolved_for(http("slack", None)), &n).unwrap(),
                Route::Render
            );
        }

        #[test]
        fn platforms_get_a_keyed_trigger_and_one_resolve_on_recovery() {
            use crate::alerts::notifications::{
                notify::{Route, route},
                platform::Platform,
            };
            let firing = super::super::anomaly_notification_context(&ctx(AnomalyAlertKind::Value));
            assert_eq!(
                route(&resolved_for(http("pagerduty", None)), &firing).unwrap(),
                Route::Render
            );
            let recovery =
                super::super::anomaly_notification_context(&ctx(AnomalyAlertKind::Recovery));
            for (name, platform) in [
                ("pagerduty", Platform::PagerDuty),
                ("opsgenie", Platform::Opsgenie),
                ("servicenow", Platform::ServiceNow),
            ] {
                assert_eq!(
                    route(&resolved_for(http(name, None)), &recovery).unwrap(),
                    Route::PlatformResolve(platform)
                );
            }
        }

        #[test]
        fn a_pagerduty_trigger_carries_the_anomaly_id_as_dedup_key() {
            let firing = super::super::anomaly_notification_context(&ctx(AnomalyAlertKind::Value));
            let dest = http("pagerduty", None);
            let body = crate::alerts::notifications::send::stamp_platform_key(
                &dest,
                &firing,
                r#"{"event_action":"trigger","payload":{}}"#.to_string(),
            );
            let body: serde_json::Value = serde_json::from_str(&body).unwrap();
            assert_eq!(body["dedup_key"], "id1");
        }

        #[test]
        fn a_value_alert_leads_with_the_headline_and_the_reading_line() {
            let mut c = ctx(AnomalyAlertKind::Value);
            c.worst_actual_value = Some(612.0);
            c.worst_expected = Some(180.0);
            c.worst_expected_lower = Some(150.0);
            c.worst_expected_upper = Some(210.0);
            c.first_anomaly_us = Some(c.window_start_us + 15 * 60 * 1_000_000);
            c.score = Some(3.2);
            c.threshold = Some(2.1);
            c.max_deviation_percent = Some(52.4);
            let body = super::super::anomaly_alert_body(&c);
            assert_eq!(
                body,
                "app_logs rose 240.0% above expected | Actual 612.00, expected 150.00 to 210.00, \
                 since 00:15 UTC | 3 anomalies in window 2024-01-01 00:00 UTC\u{2013}2024-01-01 \
                 01:00 UTC"
            );
            let msg = anomaly_alert_message(&c, LINK);
            assert!(
                !msg.contains("score"),
                "the score left the default body: {msg}"
            );
            assert!(msg.ends_with(&format!("details: {LINK}")), "{msg}");
        }

        #[test]
        fn the_reading_line_drops_one_fragment_at_a_time() {
            let mut c = ctx(AnomalyAlertKind::Value);
            c.worst_actual_value = Some(612.0);
            let body = super::super::anomaly_alert_body(&c);
            assert!(body.contains(" | Actual 612.00 | "), "{body}");
            assert!(
                !body.contains("expected"),
                "no baseline, no expected: {body}"
            );
            c.first_anomaly_us = Some(c.window_start_us);
            let body = super::super::anomaly_alert_body(&c);
            assert!(
                body.contains(" | Actual 612.00, since 00:00 UTC | "),
                "{body}"
            );
            c.worst_actual_value = None;
            let body = super::super::anomaly_alert_body(&c);
            assert!(body.contains(" | Since 00:00 UTC | "), "{body}");
            c.first_anomaly_us = None;
            assert_eq!(
                super::super::anomaly_alert_body(&c),
                "app_logs is anomalous | 3 anomalies in window 2024-01-01 00:00 \
                 UTC\u{2013}2024-01-01 01:00 UTC"
            );
        }

        /// o2-enterprise#3763: "-18.12-25.25" read as one number; the range now says "to".
        #[test]
        fn the_expected_range_reads_lower_to_upper_for_any_sign() {
            let mut c = ctx(AnomalyAlertKind::Value);
            c.worst_actual_value = Some(40.0);
            c.worst_expected_lower = Some(0.0);
            c.worst_expected_upper = Some(25.25);
            let body = super::super::anomaly_alert_body(&c);
            assert!(body.contains("expected 0.00 to 25.25"), "{body}");
            c.worst_expected_lower = Some(-5.0);
            c.worst_expected_upper = Some(3.0);
            let body = super::super::anomaly_alert_body(&c);
            assert!(body.contains("expected -5.00 to 3.00"), "{body}");
            assert!(!body.contains("-5.00-"), "{body}");
        }

        #[test]
        fn one_anomaly_is_singular_and_more_are_plural() {
            let mut c = ctx(AnomalyAlertKind::Value);
            c.anomaly_count = 1;
            assert!(super::super::anomaly_alert_body(&c).contains("| 1 anomaly in window"));
            c.anomaly_count = 4;
            assert!(super::super::anomaly_alert_body(&c).contains("| 4 anomalies in window"));
        }

        #[test]
        fn the_headline_and_the_change_are_in_value_space() {
            use o2_enterprise::enterprise::anomaly_detection::types::BandDirection;
            let case =
                |actual: Option<f64>, expected: Option<f64>, direction: Option<BandDirection>| {
                    let mut c = ctx(AnomalyAlertKind::Value);
                    c.worst_actual_value = actual;
                    c.worst_expected = expected;
                    c.worst_direction = direction;
                    // A score-space deviation must never reach the headline.
                    c.max_deviation_percent = Some(999.0);
                    let n = super::super::anomaly_notification_context(&c);
                    (
                        attr_of(&n, "anomaly_headline").unwrap(),
                        attr_of(&n, "value_change_percent").unwrap(),
                    )
                };
            assert_eq!(
                case(Some(208.0), Some(138.8), Some(BandDirection::Above)),
                ("app_logs rose 49.9% above expected".into(), "+49.9".into())
            );
            assert_eq!(
                case(Some(43.0), Some(180.0), Some(BandDirection::Below)),
                (
                    "app_logs dropped 76.1% below expected".into(),
                    "-76.1".into()
                )
            );
            assert_eq!(
                case(Some(5.0), Some(0.0), Some(BandDirection::Above)),
                ("app_logs is above the expected range".into(), String::new())
            );
            assert_eq!(
                case(Some(5.0), None, Some(BandDirection::Below)),
                ("app_logs is below the expected range".into(), String::new())
            );
            assert_eq!(
                case(Some(5.0), None, None),
                ("app_logs is anomalous".into(), String::new())
            );
            assert_eq!(
                case(Some(-5.0), Some(-10.0), None),
                ("app_logs rose 50.0% above expected".into(), "+50.0".into()),
                "a negative expected divides by its magnitude"
            );
        }

        #[test]
        fn headlines_name_no_internal_stream_score_or_sigma() {
            for kind in [
                AnomalyAlertKind::Value,
                AnomalyAlertKind::PartialDrop,
                AnomalyAlertKind::Absence,
                AnomalyAlertKind::Recovery,
            ] {
                let mut c = ctx(kind);
                c.worst_actual_value = Some(1.0);
                c.worst_expected = Some(2.0);
                c.score = Some(3.0);
                let n = super::super::anomaly_notification_context(&c);
                let headline = attr_of(&n, "anomaly_headline").unwrap().to_lowercase();
                for word in ["_anomalies", "score", "sigma"] {
                    assert!(!headline.contains(word), "{kind:?}: {headline}");
                }
            }
            let headline = |kind| {
                attr_of(
                    &super::super::anomaly_notification_context(&ctx(kind)),
                    "anomaly_headline",
                )
                .unwrap()
            };
            assert_eq!(
                headline(AnomalyAlertKind::Absence),
                "no data for this detector's query since 00:00 UTC",
                "the body text, with the absence start"
            );
            let mut absent = ctx(AnomalyAlertKind::Absence);
            absent.judged_end_us = absent.window_end_us;
            let hint = super::super::anomaly_notification_context(&absent).slack_thread;
            assert_eq!(
                hint.and_then(|h| h.thread_headline).as_deref(),
                Some("no data for this detector's query since 00:00 UTC")
            );
            assert_eq!(headline(AnomalyAlertKind::Recovery), "app_logs recovered");
        }

        #[test]
        fn the_new_variables_read_the_context_and_blank_when_missing() {
            let mut c = ctx(AnomalyAlertKind::Value);
            let n = super::super::anomaly_notification_context(&c);
            for key in [
                "expected_lower",
                "expected_upper",
                "value_change_percent",
                "anomaly_started",
                "anomaly_bucket",
            ] {
                assert_eq!(attr_of(&n, key), Some(String::new()), "{key}");
            }
            c.worst_expected_lower = Some(120.4);
            c.worst_expected_upper = Some(157.2);
            c.first_anomaly_us = Some(c.window_start_us);
            c.bucket_seconds = 900;
            let n = super::super::anomaly_notification_context(&c);
            assert_eq!(attr_of(&n, "expected_lower").as_deref(), Some("120.40"));
            assert_eq!(attr_of(&n, "expected_upper").as_deref(), Some("157.20"));
            assert_eq!(
                attr_of(&n, "anomaly_started").as_deref(),
                Some("2024-01-01 00:00 UTC")
            );
            assert_eq!(
                attr_of(&n, "anomaly_bucket").as_deref(),
                Some("15-min buckets")
            );
            c.bucket_seconds = 3600;
            let n = super::super::anomaly_notification_context(&c);
            assert_eq!(
                attr_of(&n, "anomaly_bucket").as_deref(),
                Some("1-hour buckets")
            );
        }

        #[test]
        fn the_thread_hint_carries_both_clocks_and_closes_on_recovery() {
            let mut c = ctx(AnomalyAlertKind::Value);
            assert!(
                super::super::anomaly_notification_context(&c)
                    .slack_thread
                    .is_none(),
                "a context with no judged end posts one-off"
            );
            c.judged_end_us = c.window_end_us + 7;
            c.thread_gap_secs = 7200;
            c.first_anomaly_us = Some(c.window_start_us);
            c.model_version = Some(42);
            let hint = super::super::anomaly_notification_context(&c)
                .slack_thread
                .unwrap();
            assert_eq!(hint.data_us, c.window_end_us + 7);
            assert_eq!(hint.bucket_end_us, c.window_end_us);
            assert_eq!(hint.gap_us, 7_200_000_000);
            assert_eq!(hint.first_anomaly_us, Some(c.window_start_us));
            assert_eq!(hint.model_version, Some(42));
            assert!(!hint.closes);
            assert_eq!(
                hint.thread_headline.as_deref(),
                Some("app_logs is anomalous")
            );
            c.kind = AnomalyAlertKind::Recovery;
            let hint = super::super::anomaly_notification_context(&c)
                .slack_thread
                .unwrap();
            assert!(hint.closes);
            assert_eq!(hint.thread_headline.as_deref(), Some("app_logs recovered"));
        }

        #[test]
        fn a_drop_alert_speaks_value_space_against_its_median() {
            let mut c = ctx(AnomalyAlertKind::PartialDrop);
            c.worst_actual_value = Some(43.0);
            c.worst_expected = Some(180.0);
            c.max_deviation_percent = Some(76.1);
            let msg = anomaly_alert_message(&c, LINK);
            assert!(
                msg.contains("worst value: 43.00, 76.1% below its learned median ~180.00"),
                "{msg}"
            );
            assert!(
                !msg.contains("score"),
                "the drop sentinel is not a model verdict: {msg}"
            );
        }

        #[test]
        fn an_absence_alert_has_no_numeric_framing() {
            let msg = anomaly_alert_message(&ctx(AnomalyAlertKind::Absence), LINK);
            assert!(
                msg.contains("No data for this detector's query since "),
                "{msg}"
            );
            assert!(
                !msg.contains('\u{2013}'),
                "an absence names no end time: {msg}"
            );
            assert!(
                !msg.contains('%'),
                "absence has no honest percentage: {msg}"
            );
            assert!(msg.contains("details:"), "{msg}");
        }

        #[test]
        fn a_recovery_message_reads_as_recovery_not_as_an_alert() {
            let mut c = ctx(AnomalyAlertKind::Recovery);
            c.anomaly_count = 0;
            let msg = anomaly_alert_message(&c, LINK);
            assert!(msg.starts_with("Anomaly recovered"), "{msg}");
            assert!(msg.contains("no anomalies"), "{msg}");
            assert!(msg.contains("details:"), "{msg}");
        }

        #[test]
        fn the_payload_names_the_deviation_space_and_the_recovery_class() {
            let mut value = ctx(AnomalyAlertKind::Value);
            value.max_deviation_percent = Some(52.4);
            let p = anomaly_alert_payload(&value, "m", LINK);
            assert_eq!(p["alert_type"], "anomaly_detection");
            assert_eq!(p["deviation_kind"], "score_over_threshold");
            assert_eq!(p["link"], LINK);

            let absent = ctx(AnomalyAlertKind::Absence);
            let p = anomaly_alert_payload(&absent, "m", LINK);
            assert_eq!(
                p["max_deviation_percent"], 0.0,
                "neither the absence sentinel 100.0 nor a null may reach the wire payload"
            );
            assert!(p["deviation_kind"].is_null());

            let p = anomaly_alert_payload(&ctx(AnomalyAlertKind::Recovery), "m", LINK);
            assert_eq!(p["alert_type"], "anomaly_detection_recovery");
            assert_eq!(p["kind"], "recovery");
        }

        /// Pre-recovery webhooks always carried numbers here; strict parsers break on null.
        #[test]
        fn the_payload_keeps_legacy_numeric_fields_numeric_for_every_kind() {
            for kind in [
                AnomalyAlertKind::Value,
                AnomalyAlertKind::PartialDrop,
                AnomalyAlertKind::Absence,
                AnomalyAlertKind::Recovery,
            ] {
                let p = anomaly_alert_payload(&ctx(kind), "m", LINK);
                assert_eq!(p["max_deviation_percent"], 0.0, "{kind:?}");
                assert_eq!(p["worst_actual_value"], 0.0, "{kind:?}");
            }
            let mut c = ctx(AnomalyAlertKind::Value);
            c.max_deviation_percent = Some(52.4);
            c.worst_actual_value = Some(612.0);
            let p = anomaly_alert_payload(&c, "m", LINK);
            assert_eq!(p["max_deviation_percent"], 52.4);
            assert_eq!(p["worst_actual_value"], 612.0);
        }

        fn explore_ctx(
            stream_type: &str,
            filter: Option<&str>,
            filter_dropped: bool,
        ) -> AnomalyAlertContext {
            use o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget;
            let mut c = ctx(AnomalyAlertKind::Value);
            c.stream_type = stream_type.to_string();
            c.explore = Some(ExploreTarget {
                stream: "app_logs".to_string(),
                filter: filter.map(str::to_string),
                filter_dropped,
                start_us: 1_704_063_600_000_000,
                aggregate: Some("count(*)".to_string()),
                histogram_interval: "15m".to_string(),
                ..Default::default()
            });
            c
        }

        fn link_with(
            c: &AnomalyAlertContext,
            snapshot: Option<&super::super::AnomalyLinkSnapshot>,
        ) -> super::super::AnomalyExploreLink {
            super::super::anomaly_explore_link(
                &c.org_id,
                &c.anomaly_id,
                &c.stream_type,
                c.explore.as_ref().expect("an explore target"),
                c.window_end_us,
                snapshot,
            )
        }

        fn explore_link(c: &AnomalyAlertContext) -> (String, String) {
            let Some(t) = c.explore.as_ref() else {
                return (String::new(), String::new());
            };
            if c.window_start_us == 0 || c.window_end_us <= c.window_start_us {
                return (String::new(), String::new());
            }
            let l = super::super::anomaly_explore_link(
                &c.org_id,
                &c.anomaly_id,
                &c.stream_type,
                t,
                c.window_end_us,
                None,
            );
            (l.url, l.label)
        }

        fn snapshot() -> super::super::AnomalyLinkSnapshot {
            super::super::AnomalyLinkSnapshot {
                start_us: 1_704_067_200_000_000,
                end_us: 1_704_070_800_000_000,
                kind: "value".to_string(),
                measure: "count(*) per 15 min".to_string(),
                actual: Some(208.0),
                lower: Some(120.4),
                upper: Some(157.25),
                expected: None,
            }
        }

        fn pairs(url: &str) -> (url::Url, Vec<(String, String)>) {
            let u = url::Url::parse(url).expect("explore url parses");
            let p = u
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            (u, p)
        }

        fn get<'a>(p: &'a [(String, String)], key: &str) -> Option<&'a str> {
            p.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
        }

        fn decoded(p: &[(String, String)], key: &str) -> String {
            config::utils::base64::decode_url(get(p, key).expect("encoded pair")).unwrap()
        }

        fn decoded_query(p: &[(String, String)]) -> String {
            decoded(p, "query")
        }

        /// The SQL and the x and y columns of the Metrics panel seed.
        fn panel_seed(p: &[(String, String)]) -> (String, String, String) {
            let blob: serde_json::Value =
                serde_json::from_str(&decoded(p, "metrics_data")).unwrap();
            assert_eq!(blob["v"], 1);
            assert_eq!(blob["data"]["type"], "line");
            assert_eq!(blob["data"]["queryType"], "sql");
            let q = &blob["data"]["queries"][0];
            assert_eq!(q["customQuery"], true);
            assert_eq!(q["fields"]["stream_type"], "metrics");
            let column = |axis: &str| q["fields"][axis][0]["column"].as_str().unwrap().to_string();
            (
                q["query"].as_str().unwrap().to_string(),
                column("x"),
                column("y"),
            )
        }

        const UNFILTERED: &str = "View stream around the window (detector filter not applied)";

        #[test]
        fn the_logs_explore_link_carries_the_window_and_the_filter_as_sql() {
            let c = explore_ctx("logs", Some("status >= 500"), false);
            let (url, label) = explore_link(&c);
            let (u, p) = pairs(&url);
            assert!(u.path().ends_with("/web/logs"), "{url}");
            assert_eq!(
                decoded_query(&p),
                "SELECT histogram(_timestamp, '15m') AS time_bucket, count(*) AS value FROM \
                 \"app_logs\" WHERE status >= 500 GROUP BY time_bucket ORDER BY time_bucket"
            );
            assert_eq!(
                decoded(&p, "anomaly_alt_query"),
                r#"SELECT * FROM "app_logs" WHERE status >= 500"#
            );
            assert_eq!(label, "View logs");
            let keys: Vec<&str> = p.iter().map(|(k, _)| k.as_str()).collect();
            assert_eq!(
                keys,
                [
                    "stream_type",
                    "stream",
                    "stream_value",
                    "from",
                    "to",
                    "sql_mode",
                    "query",
                    "anomaly_alt_query",
                    "org_identifier",
                    "show_histogram",
                    "type",
                    "from_anomaly",
                    "anomaly_filter_applied",
                ]
            );
            assert_eq!(get(&p, "stream_type"), Some("logs"));
            assert_eq!(get(&p, "stream"), Some("app_logs"));
            assert_eq!(get(&p, "from"), Some("1704063600000000"));
            assert_eq!(get(&p, "to"), Some("1704070800000000"));
            assert_eq!(get(&p, "type"), Some("search_scheduler"));
            assert_eq!(get(&p, "from_anomaly"), Some("id1"));
            assert_eq!(get(&p, "anomaly_filter_applied"), Some("1"));
        }

        fn logs_sql(snapshot: Option<&super::super::AnomalyLinkSnapshot>) -> String {
            let link = link_with(&explore_ctx("logs", Some("a = 1"), false), snapshot);
            decoded_query(&pairs(&link.url).1)
        }

        const LOGS_AGGREGATE_HEAD: &str =
            "SELECT histogram(_timestamp, '15m') AS time_bucket, count(*) AS value";
        const LOGS_AGGREGATE_TAIL: &str =
            " FROM \"app_logs\" WHERE a = 1 GROUP BY time_bucket ORDER BY time_bucket";

        #[test]
        fn the_logs_link_carries_the_alert_band_as_columns() {
            let link = link_with(
                &explore_ctx("logs", Some("a = 1"), false),
                Some(&snapshot()),
            );
            let (_, p) = pairs(&link.url);
            assert_eq!(
                decoded_query(&p),
                format!(
                    "{LOGS_AGGREGATE_HEAD}, 120.4 AS min_value, 157.25 AS max_value\
                     {LOGS_AGGREGATE_TAIL}"
                )
            );
            assert_eq!(
                get(&p, "anomaly_lower"),
                Some("120.4"),
                "same text as the SQL"
            );
            assert_eq!(get(&p, "anomaly_upper"), Some("157.25"));
            assert_eq!(get(&p, "anomaly_view"), None);
            let drop = super::super::AnomalyLinkSnapshot {
                kind: "partial_drop".to_string(),
                lower: None,
                upper: None,
                expected: Some(40.5),
                ..snapshot()
            };
            assert_eq!(
                logs_sql(Some(&drop)),
                format!("{LOGS_AGGREGATE_HEAD}, 40.5 AS expected_value{LOGS_AGGREGATE_TAIL}")
            );
            let bare = format!("{LOGS_AGGREGATE_HEAD}{LOGS_AGGREGATE_TAIL}");
            // An absence of the popover can still hold a range; its kind decides.
            let absence = super::super::AnomalyLinkSnapshot {
                kind: "absence".to_string(),
                ..snapshot()
            };
            assert_eq!(logs_sql(Some(&absence)), bare);
            assert_eq!(logs_sql(None), bare, "a recovery passes no snapshot");
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            c.kind = AnomalyAlertKind::Recovery;
            let (_, p) = pairs(&super::super::alert_explore_link(&c).url);
            assert_eq!(decoded_query(&p), bare);
        }

        #[test]
        fn a_band_value_whose_text_is_not_finite_is_left_out() {
            let snap = super::super::AnomalyLinkSnapshot {
                lower: Some(f64::MAX),
                upper: Some(f64::NAN),
                ..snapshot()
            };
            assert_eq!(
                logs_sql(Some(&snap)),
                format!("{LOGS_AGGREGATE_HEAD}{LOGS_AGGREGATE_TAIL}")
            );
            let snap = super::super::AnomalyLinkSnapshot {
                lower: Some(f64::MAX),
                ..snapshot()
            };
            let link = link_with(&explore_ctx("logs", Some("a = 1"), false), Some(&snap));
            let (_, p) = pairs(&link.url);
            assert_eq!(
                decoded_query(&p),
                format!("{LOGS_AGGREGATE_HEAD}, 157.25 AS max_value{LOGS_AGGREGATE_TAIL}")
            );
            assert_eq!(get(&p, "anomaly_lower"), None, "inf after rounding");
        }

        fn custom_logs_ctx(sql: &str) -> AnomalyAlertContext {
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            let t = c.explore.as_mut().unwrap();
            t.aggregate = None;
            t.custom_sql = Some(sql.to_string());
            t.x_alias = Some("time_bucket".to_string());
            t.y_alias = Some("value".to_string());
            c
        }

        #[test]
        fn a_custom_sql_logs_link_opens_its_own_sql_with_the_band() {
            let sql = "SELECT histogram(_timestamp, '15m') AS time_bucket, count(*) AS value FROM \
                       \"app_logs\" WHERE a = 1 GROUP BY time_bucket";
            let link = link_with(&custom_logs_ctx(sql), Some(&snapshot()));
            let (_, p) = pairs(&link.url);
            assert!(link.filter_applied);
            assert_eq!(
                decoded_query(&p),
                "SELECT histogram(_timestamp, '15m') AS time_bucket, count(*) AS value, 120.4 AS \
                 min_value, 157.25 AS max_value FROM \"app_logs\" WHERE a = 1 GROUP BY time_bucket"
            );
            assert_eq!(
                decoded(&p, "anomaly_alt_query"),
                r#"SELECT * FROM "app_logs" WHERE a = 1"#
            );
            for own in [
                "SELECT histogram(_timestamp, '15m') AS time_bucket, min(x) AS MIN_VALUE FROM \
                 \"app_logs\" WHERE a = 1 GROUP BY time_bucket",
                "SELECT histogram(_timestamp, '15m') AS time_bucket, max_value FROM \"app_logs\" \
                 GROUP BY time_bucket, max_value",
                "not sql at all",
            ] {
                let link = link_with(&custom_logs_ctx(own), Some(&snapshot()));
                assert_eq!(decoded_query(&pairs(&link.url).1), own, "opens unchanged");
            }
            let link = link_with(&custom_logs_ctx(sql), None);
            assert_eq!(
                decoded_query(&pairs(&link.url).1),
                sql,
                "no band, no rewrite"
            );
        }

        /// `explore_target` drops the custom SQL of a UNION and flags the filter as dropped.
        #[test]
        fn a_dropped_filter_opens_the_raw_fallback_and_never_an_aggregate() {
            let mut c = explore_ctx("logs", None, true);
            c.explore.as_mut().unwrap().custom_sql = None;
            let link = link_with(&c, Some(&snapshot()));
            let (_, p) = pairs(&link.url);
            assert!(!link.filter_applied);
            assert_eq!(link.label, UNFILTERED);
            assert_eq!(get(&p, "query"), None);
            assert_eq!(get(&p, "anomaly_alt_query"), None);
            assert_eq!(get(&p, "anomaly_filter_applied"), Some("0"));
            assert_eq!(get(&p, "anomaly_lower"), Some("120.4"));
        }

        #[test]
        fn every_link_carries_the_snapshot_for_the_banner() {
            for stream_type in ["logs", "traces", "metrics"] {
                let c = explore_ctx(stream_type, Some("a = 1"), false);
                let link = link_with(&c, Some(&snapshot()));
                let (_, p) = pairs(&link.url);
                assert_eq!(link.target, stream_type);
                assert!(link.filter_applied, "{stream_type}");
                assert_eq!(get(&p, "from_anomaly"), Some("id1"), "{stream_type}");
                assert_eq!(get(&p, "anomaly_start"), Some("1704067200000000"));
                assert_eq!(get(&p, "anomaly_end"), Some("1704070800000000"));
                assert_eq!(get(&p, "anomaly_kind"), Some("value"));
                assert_eq!(get(&p, "anomaly_measure"), Some("count(*) per 15 min"));
                assert_eq!(get(&p, "anomaly_actual"), Some("208"));
                assert_eq!(get(&p, "anomaly_lower"), Some("120.4"));
                assert_eq!(get(&p, "anomaly_upper"), Some("157.25"));
            }
            let absence = super::super::AnomalyLinkSnapshot {
                kind: "absence".to_string(),
                actual: None,
                lower: None,
                upper: None,
                ..snapshot()
            };
            let link = link_with(&explore_ctx("logs", None, false), Some(&absence));
            let (_, p) = pairs(&link.url);
            assert_eq!(get(&p, "anomaly_kind"), Some("absence"));
            for key in [
                "anomaly_actual",
                "anomaly_lower",
                "anomaly_upper",
                "anomaly_expected",
            ] {
                assert_eq!(get(&p, key), None, "a value the alert lacks is left out");
            }
            let drop = super::super::AnomalyLinkSnapshot {
                kind: "partial_drop".to_string(),
                actual: Some(12.0),
                lower: None,
                upper: None,
                expected: Some(40.0),
                ..snapshot()
            };
            let link = link_with(&explore_ctx("logs", None, false), Some(&drop));
            let (_, p) = pairs(&link.url);
            assert_eq!(get(&p, "anomaly_expected"), Some("40"));
            assert_eq!(get(&p, "anomaly_lower"), None);
            let long = "x".repeat(2500);
            let link = link_with(&explore_ctx("logs", Some(&long), false), Some(&drop));
            let (_, p) = pairs(&link.url);
            assert_eq!(get(&p, "anomaly_expected"), None, "dropped with the values");
        }

        #[test]
        fn the_alert_fills_the_snapshot_and_a_recovery_passes_none() {
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            c.worst_actual_value = Some(208.0);
            c.worst_expected = Some(138.8);
            c.worst_expected_lower = Some(120.4);
            c.worst_expected_upper = Some(157.2);
            let n = super::super::anomaly_notification_context(&c);
            let (_, p) = pairs(&n.alert_url);
            assert_eq!(get(&p, "anomaly_start"), Some("1704067200000000"));
            assert_eq!(get(&p, "anomaly_measure"), Some("count(*) per 15 min"));
            assert_eq!(get(&p, "anomaly_actual"), Some("208"));
            assert_eq!(get(&p, "anomaly_upper"), Some("157.2"));
            c.kind = AnomalyAlertKind::Recovery;
            let n = super::super::anomaly_notification_context(&c);
            let (_, p) = pairs(&n.alert_url);
            assert_eq!(get(&p, "from_anomaly"), Some("id1"));
            assert_eq!(get(&p, "anomaly_start"), None);
            assert_eq!(get(&p, "anomaly_kind"), None);
        }

        #[test]
        fn the_traces_link_always_sends_a_plain_filter() {
            let c = explore_ctx("traces", Some("service_name = 'api'"), false);
            let (url, label) = explore_link(&c);
            let (u, p) = pairs(&url);
            assert!(u.path().ends_with("/web/traces"), "{url}");
            assert_eq!(get(&p, "stream"), Some("app_logs"));
            assert_eq!(get(&p, "tab"), Some("spans"));
            assert_eq!(get(&p, "stream_type"), None);
            assert_eq!(get(&p, "query"), None);
            assert_eq!(get(&p, "filter"), Some("service_name = 'api'"));
            assert_eq!(label, "View traces");
            let (url, label) = explore_link(&explore_ctx("traces", None, false));
            let (_, p) = pairs(&url);
            assert_eq!(
                get(&p, "filter"),
                Some(""),
                "an empty filter clears the box"
            );
            assert_eq!(label, "View traces");
            let (url, label) = explore_link(&explore_ctx("traces", None, true));
            let (_, p) = pairs(&url);
            assert_eq!(get(&p, "filter"), Some(""));
            assert_eq!(get(&p, "anomaly_filter_applied"), Some("0"));
            assert_eq!(label, UNFILTERED);
        }

        #[test]
        fn the_metrics_link_opens_visualize_with_the_detectors_aggregate() {
            for (aggregate, interval) in [
                ("count(*)", "15m"),
                ("avg(latency)", "5m"),
                ("approx_percentile_cont(latency, 0.95)", "1h"),
            ] {
                let mut c = explore_ctx("metrics", Some("job = 'api'"), false);
                let t = c.explore.as_mut().unwrap();
                t.aggregate = Some(aggregate.to_string());
                t.histogram_interval = interval.to_string();
                let link = link_with(&c, None);
                let (u, p) = pairs(&link.url);
                assert!(u.path().ends_with("/web/metrics"), "{}", link.url);
                assert_eq!(link.label, "View metrics");
                assert_eq!(get(&p, "stream_name"), Some("app_logs"));
                assert_eq!(get(&p, "query_type"), Some("sql"));
                assert_eq!(get(&p, "from"), Some("1704063600000000"));
                assert_eq!(get(&p, "to"), Some("1704070800000000"));
                assert_eq!(get(&p, "org_identifier"), Some("org"));
                let sql = format!(
                    "SELECT histogram(_timestamp, '{interval}') AS x_axis_1, {aggregate} AS \
                     y_axis_1 FROM \"app_logs\" WHERE job = 'api' GROUP BY x_axis_1 ORDER BY \
                     x_axis_1"
                );
                assert_eq!(decoded_query(&p), sql, "{aggregate}");
                assert_eq!(
                    panel_seed(&p),
                    (sql, "x_axis_1".to_string(), "y_axis_1".to_string())
                );
            }
        }

        #[test]
        fn a_custom_sql_metrics_link_opens_its_own_sql_and_value_column() {
            let sql = "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value \
                       FROM \"app_logs\" GROUP BY time_bucket";
            let mut c = explore_ctx("metrics", None, true);
            let t = c.explore.as_mut().unwrap();
            t.aggregate = None;
            t.custom_sql = Some(sql.to_string());
            t.x_alias = Some("time_bucket".to_string());
            t.y_alias = Some("value".to_string());
            let link = link_with(&c, None);
            let (_, p) = pairs(&link.url);
            assert!(link.filter_applied, "its own SQL carries its own filter");
            assert_eq!(decoded_query(&p), sql);
            assert_eq!(
                panel_seed(&p),
                (
                    sql.to_string(),
                    "time_bucket".to_string(),
                    "value".to_string()
                )
            );

            let two = "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS errs, \
                       count(*) AS total FROM \"app_logs\" WHERE level = 'error' GROUP BY \
                       time_bucket";
            let t = c.explore.as_mut().unwrap();
            t.custom_sql = Some(two.to_string());
            t.y_alias = Some("errs".to_string());
            let (_, p) = pairs(&link_with(&c, None).url);
            assert_eq!(
                panel_seed(&p),
                (
                    two.to_string(),
                    "time_bucket".to_string(),
                    "errs".to_string()
                )
            );
        }

        #[test]
        fn a_metrics_link_with_no_query_opens_the_stream_and_time() {
            let mut c = explore_ctx("metrics", Some("a = 1"), false);
            c.explore.as_mut().unwrap().aggregate = None;
            let link = link_with(&c, None);
            let (u, p) = pairs(&link.url);
            assert!(u.path().ends_with("/web/metrics"));
            assert_eq!(get(&p, "query"), None);
            assert_eq!(get(&p, "metrics_data"), None);
            assert_eq!(get(&p, "stream_name"), Some("app_logs"));
            assert_eq!(link.label, UNFILTERED);
        }

        #[test]
        fn a_detector_without_a_filter_links_its_aggregate_without_a_where() {
            let (url, label) = explore_link(&explore_ctx("logs", None, false));
            let (_, p) = pairs(&url);
            assert_eq!(
                decoded_query(&p),
                "SELECT histogram(_timestamp, '15m') AS time_bucket, count(*) AS value FROM \
                 \"app_logs\" GROUP BY time_bucket ORDER BY time_bucket"
            );
            assert_eq!(
                decoded(&p, "anomaly_alt_query"),
                r#"SELECT * FROM "app_logs""#
            );
            assert_eq!(get(&p, "sql_mode"), Some("true"));
            assert_eq!(get(&p, "anomaly_filter_applied"), Some("1"));
            assert_eq!(label, "View logs");
            // A target from before the aggregate field opens the stream as before.
            let mut c = explore_ctx("logs", None, false);
            c.explore.as_mut().unwrap().aggregate = None;
            let (url, _) = explore_link(&c);
            let (_, p) = pairs(&url);
            assert_eq!(get(&p, "query"), None);
            assert_eq!(get(&p, "anomaly_alt_query"), None);
        }

        #[test]
        fn a_dropped_filter_gets_the_unfiltered_label_and_flag() {
            for stream_type in ["logs", "metrics"] {
                let link = link_with(&explore_ctx(stream_type, None, true), None);
                let (_, p) = pairs(&link.url);
                assert!(!link.filter_applied, "{stream_type}");
                assert_eq!(get(&p, "anomaly_filter_applied"), Some("0"));
                assert_eq!(link.label, UNFILTERED, "{stream_type}");
            }
            let (_, p) = pairs(&link_with(&explore_ctx("logs", None, true), None).url);
            assert_eq!(get(&p, "query"), None);
            let (_, p) = pairs(&link_with(&explore_ctx("metrics", None, true), None).url);
            assert!(!decoded_query(&p).contains("WHERE"));
        }

        #[test]
        fn no_window_or_no_target_gives_no_link() {
            let empty = (String::new(), String::new());
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            c.window_start_us = 0;
            assert_eq!(explore_link(&c), empty);
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            c.window_end_us = 0;
            assert_eq!(explore_link(&c), empty);
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            c.window_end_us = c.window_start_us;
            assert_eq!(explore_link(&c), empty);
            c.window_end_us = c.window_start_us - 1;
            assert_eq!(explore_link(&c), empty);
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            c.explore = None;
            assert_eq!(explore_link(&c), empty);
        }

        /// A detector that scores one bucket per run gets a window one interval wide,
        /// so the link survives the guard and `from`..`to` is the lead-in plus that bucket.
        #[test]
        fn a_one_bucket_window_keeps_the_link_and_spans_the_bucket() {
            const MIN_US: i64 = 60 * 1_000_000;
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            c.window_start_us = 1_704_067_200_000_000;
            c.window_end_us = c.window_start_us + 5 * MIN_US;
            c.explore.as_mut().unwrap().start_us = c.window_start_us - 15 * MIN_US;
            let (url, label) = explore_link(&c);
            let (_, p) = pairs(&url);
            let from: i64 = get(&p, "from").unwrap().parse().unwrap();
            let to: i64 = get(&p, "to").unwrap().parse().unwrap();
            assert_eq!(to - from, 20 * MIN_US);
            assert_eq!(label, "View logs");
        }

        #[test]
        fn an_absence_alert_link_runs_to_the_end_of_the_firing_run() {
            let mut c = explore_ctx("logs", None, false);
            c.kind = AnomalyAlertKind::Absence;
            let fired = c.window_end_us + 9 * 60_000_000;
            c.judged_end_us = fired;
            let link = super::super::alert_explore_link(&c);
            let (_, p) = pairs(&link.url);
            assert_eq!(get(&p, "to"), Some(fired.to_string().as_str()));
            assert_eq!(get(&p, "anomaly_end"), Some(fired.to_string().as_str()));
            c.kind = AnomalyAlertKind::Value;
            let (_, p) = pairs(&super::super::alert_explore_link(&c).url);
            assert_eq!(get(&p, "to"), Some(c.window_end_us.to_string().as_str()));
        }

        /// A catch-up run with in-range buckets before its gap: the absence starts at the gap.
        #[test]
        fn an_absence_starts_at_its_window_start_not_the_first_chart_point() {
            use o2_enterprise::enterprise::anomaly_detection::types::ChartPoint;
            let mut c = explore_ctx("logs", None, false);
            c.kind = AnomalyAlertKind::Absence;
            let run_start = c.window_start_us;
            let gap = run_start + 15 * 60_000_000;
            c.window_start_us = gap;
            c.first_anomaly_us = Some(gap);
            c.judged_end_us = c.window_end_us;
            let point = |ts_us: i64, absent: bool| ChartPoint {
                ts_us,
                value: if absent { 0.0 } else { 100.0 },
                lower: None,
                upper: None,
                is_anomaly: absent,
                is_absence: absent,
                is_partial_drop: false,
            };
            c.current_points = vec![point(run_start, false), point(gap, true)];
            let msg = anomaly_alert_message(&c, LINK);
            assert!(
                msg.contains(&format!("since {}", super::super::fmt_alert_clock(gap))),
                "{msg}"
            );
            let target = c.explore.clone().unwrap();
            let snapshot = super::super::alert_link_snapshot(&c, &target).unwrap();
            assert_eq!(snapshot.start_us, gap);
            let (_, p) = pairs(&super::super::alert_explore_link(&c).url);
            assert_eq!(get(&p, "anomaly_start"), Some(gap.to_string().as_str()));
        }

        #[test]
        fn an_over_long_link_falls_back_to_the_unfiltered_stream() {
            // Traces sends the filter as plain text, so it needs more than the base64 SQL of logs.
            let long = "x".repeat(3200);
            for stream_type in ["logs", "traces", "metrics"] {
                let c = explore_ctx(stream_type, Some(&long), false);
                let link = link_with(&c, Some(&snapshot()));
                let (_, p) = pairs(&link.url);
                assert!(link.url.len() <= 3000, "{stream_type}: {}", link.url.len());
                assert!(!link.filter_applied, "{stream_type}");
                assert_eq!(link.label, UNFILTERED, "{stream_type}");
                assert_eq!(get(&p, "anomaly_filter_applied"), Some("0"));
                assert!(!link.url.contains("xxxx"), "{stream_type}");
                assert_eq!(get(&p, "anomaly_kind"), Some("value"));
                assert_eq!(get(&p, "anomaly_measure"), None, "values go first");
            }
        }

        #[test]
        fn an_over_long_custom_sql_metrics_link_drops_its_where_and_keeps_the_axes() {
            let mut c = explore_ctx("metrics", None, false);
            let t = c.explore.as_mut().unwrap();
            t.aggregate = None;
            t.custom_sql = Some(format!(
                "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value FROM \
                 \"app_logs\" WHERE a = '{}' GROUP BY time_bucket",
                "x".repeat(1500)
            ));
            t.x_alias = Some("time_bucket".to_string());
            t.y_alias = Some("value".to_string());
            let link = link_with(&c, None);
            let (_, p) = pairs(&link.url);
            assert!(link.url.len() <= 3000, "{}", link.url.len());
            assert!(!link.filter_applied);
            assert_eq!(link.label, UNFILTERED);
            let sql = "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value FROM \
                       \"app_logs\" GROUP BY time_bucket";
            assert_eq!(decoded_query(&p), sql);
            assert_eq!(
                panel_seed(&p),
                (
                    sql.to_string(),
                    "time_bucket".to_string(),
                    "value".to_string()
                )
            );
        }

        #[test]
        fn an_over_long_metrics_link_ends_at_the_stream_and_time() {
            let mut c = explore_ctx("metrics", None, false);
            let t = c.explore.as_mut().unwrap();
            t.aggregate = None;
            t.custom_sql = Some(format!(
                "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value, '{}' AS \
                 pad FROM \"app_logs\" WHERE a = 1 GROUP BY time_bucket",
                "x".repeat(1500)
            ));
            t.x_alias = Some("time_bucket".to_string());
            t.y_alias = Some("value".to_string());
            let link = link_with(&c, None);
            let (_, p) = pairs(&link.url);
            assert!(link.url.len() <= 3000, "{}", link.url.len());
            assert_eq!(get(&p, "query"), None);
            assert_eq!(get(&p, "metrics_data"), None);
            assert_eq!(get(&p, "stream_name"), Some("app_logs"));
            assert_eq!(link.label, UNFILTERED);
        }

        #[test]
        fn over_the_limit_the_values_drop_before_the_filter() {
            let mut snap = snapshot();
            snap.measure = "m".repeat(150);
            for stream_type in ["traces", "metrics"] {
                // (values kept, filter applied) as the filter grows.
                let states = length_states(stream_type, &snap, |link, p| {
                    assert_eq!(get(p, "anomaly_alt_query"), None, "{stream_type}");
                    assert_eq!(get(p, "anomaly_start"), Some("1704067200000000"));
                    assert_eq!(get(p, "anomaly_kind"), Some("value"));
                    (get(p, "anomaly_actual").is_some(), link.filter_applied)
                });
                assert_eq!(
                    states,
                    [(true, true), (false, true), (false, false)],
                    "{stream_type}"
                );
            }
        }

        /// Logs drops the raw-rows switch, then the values with the band kept, then the filter.
        #[test]
        fn over_the_limit_a_logs_link_follows_its_own_order() {
            let mut snap = snapshot();
            snap.measure = "m".repeat(150);
            let states = length_states("logs", &snap, |link, p| {
                let sql = get(p, "query")
                    .map(|_| decoded_query(p))
                    .unwrap_or_default();
                let band = sql.contains("120.4 AS min_value, 157.25 AS max_value");
                assert_eq!(band, sql.contains("time_bucket"), "{sql}");
                (
                    get(p, "anomaly_alt_query").is_some(),
                    get(p, "anomaly_lower").is_some(),
                    link.filter_applied,
                    band,
                )
            });
            assert_eq!(
                states,
                [
                    (true, true, true, true),
                    (false, true, true, true),
                    (false, false, true, true),
                    (false, false, false, false),
                ]
            );
        }

        /// Each distinct state of a link whose filter grows past the limit, in order.
        fn length_states<S: PartialEq>(
            stream_type: &str,
            snap: &super::super::AnomalyLinkSnapshot,
            state: impl Fn(&super::super::AnomalyExploreLink, &[(String, String)]) -> S,
        ) -> Vec<S> {
            let mut states: Vec<S> = Vec::new();
            for n in (100..3200).step_by(7) {
                let c = explore_ctx(
                    stream_type,
                    Some(&format!("a = '{}'", "x".repeat(n))),
                    false,
                );
                let link = link_with(&c, Some(snap));
                assert!(
                    link.url.len() <= 3000,
                    "{stream_type} {n}: {}",
                    link.url.len()
                );
                let (_, p) = pairs(&link.url);
                let s = state(&link, &p);
                if states.last() != Some(&s) {
                    states.push(s);
                }
            }
            states
        }

        #[test]
        fn odd_stream_and_org_names_round_trip_and_the_stream_is_quoted() {
            let odd = r#"my "odd" stream & #1 é"#;
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            c.org_id = "a&b".to_string();
            c.explore.as_mut().unwrap().stream = odd.to_string();
            let (url, _) = explore_link(&c);
            let (u, p) = pairs(&url);
            assert!(u.fragment().is_none(), "{url}");
            assert_eq!(get(&p, "stream"), Some(odd));
            assert_eq!(get(&p, "stream_value"), Some(odd));
            assert_eq!(get(&p, "org_identifier"), Some("a&b"));
            assert_eq!(
                decoded(&p, "anomaly_alt_query"),
                r#"SELECT * FROM "my ""odd"" stream & #1 é" WHERE a = 1"#
            );
            assert!(decoded_query(&p).contains(r#"FROM "my ""odd"" stream & #1 é" WHERE a = 1"#));
        }

        #[test]
        fn the_measure_names_the_aggregate_and_the_bucket() {
            let mut t = explore_ctx("logs", None, false).explore.unwrap();
            let measure =
                |t: &o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget| {
                    super::super::anomaly_measure(t)
                };
            assert_eq!(measure(&t), "count(*) per 15 min");
            t.aggregate = Some("avg(latency)".to_string());
            t.histogram_interval = "5m".to_string();
            assert_eq!(measure(&t), "avg(latency) per 5 min");
            t.histogram_interval = "1h".to_string();
            assert_eq!(measure(&t), "avg(latency) per 1 hour");
            t.histogram_interval = "2h".to_string();
            assert_eq!(measure(&t), "avg(latency) per 2 hours");
            t.aggregate = None;
            t.custom_sql = Some("SELECT ...".to_string());
            t.histogram_interval = "15m".to_string();
            assert_eq!(measure(&t), "custom SQL value per 15 min");
            t.custom_sql = None;
            assert_eq!(measure(&t), "");
        }

        #[test]
        fn the_data_button_is_the_explore_link_and_the_detail_page_is_open_anomaly() {
            let c = explore_ctx("logs", Some("a = 1"), false);
            let n = super::super::anomaly_notification_context(&c);
            let detail = super::super::anomaly_detail_link(&c.org_id, &c.anomaly_id);
            assert!(n.alert_url.contains("/web/logs?"), "{}", n.alert_url);
            assert_eq!(n.alert_url_label, "View logs");
            assert_eq!(n.alert_detail_url, detail);
            assert_eq!(n.alert_detail_label, "Open anomaly");
            assert_eq!(attr_of(&n, "anomaly_url"), Some(detail.clone()));
            assert_eq!(
                attr_of(&n, "anomaly_explore_url"),
                Some(n.alert_url.clone())
            );
            assert_eq!(
                attr_of(&n, "anomaly_explore_label"),
                Some("View logs".into())
            );

            let dropped =
                super::super::anomaly_notification_context(&explore_ctx("logs", None, true));
            assert_eq!(dropped.alert_url_label, UNFILTERED);

            let bare = super::super::anomaly_notification_context(&ctx(AnomalyAlertKind::Value));
            assert_eq!(bare.alert_url, detail);
            assert_eq!(bare.alert_url_label, "Open anomaly");
            assert!(bare.alert_detail_url.is_empty());
            assert!(bare.alert_detail_label.is_empty());
            assert_eq!(attr_of(&bare, "anomaly_explore_url"), Some(String::new()));
        }

        #[test]
        fn the_default_template_shows_one_data_button_and_the_detail_button() {
            use crate::alerts::notifications::{
                default_template::compiled_default_content,
                resolve::{LinkRole, resolve_content},
            };
            let mut c = explore_ctx("logs", Some("a = 1"), false);
            c.worst_actual_value = Some(208.0);
            c.worst_expected = Some(138.8);
            c.worst_expected_lower = Some(120.4);
            c.worst_expected_upper = Some(157.2);
            c.first_anomaly_us = Some(c.window_start_us);
            c.score = Some(3.0);
            c.threshold = Some(2.0);
            let n = super::super::anomaly_notification_context(&c);
            let content = resolve_content(&compiled_default_content(), &n, "slack");
            let links: Vec<(LinkRole, String)> = content
                .links
                .iter()
                .map(|l| (l.role, l.label.clone()))
                .collect();
            assert_eq!(
                links,
                [
                    (LinkRole::Primary, "View logs".to_string()),
                    (LinkRole::Detail, "Open anomaly".to_string())
                ]
            );
            let fields: Vec<(&str, &str)> = content
                .fields
                .iter()
                .map(|(l, v)| (l.as_str(), v.as_str()))
                .collect();
            assert!(
                fields.contains(&("Expected", "120.40 to 157.20")),
                "{fields:?}"
            );
            assert!(fields.contains(&("Change", "+49.9%")), "{fields:?}");
            assert!(
                fields.contains(&("Started", "2024-01-01 00:00 UTC")),
                "{fields:?}"
            );
            assert!(!fields.iter().any(|(l, _)| *l == "Score"), "{fields:?}");
        }

        #[test]
        fn the_webhook_legacy_link_stays_the_detail_page() {
            use crate::alerts::notifications::notify::{Route, route};
            let c = explore_ctx("logs", Some("a = 1"), false);
            let n = super::super::anomaly_notification_context(&c);
            let Route::Legacy(body) = route(&resolved_for(http("", None)), &n).unwrap() else {
                panic!("expected the legacy body");
            };
            assert_eq!(
                body["link"],
                super::super::anomaly_detail_link(&c.org_id, &c.anomaly_id)
            );
        }

        /// AC1.32 and AC1.21: the chart flag of a Content template no longer gates an anomaly.
        #[test]
        fn each_content_template_and_a_custom_one_with_chart_url_gets_the_anomaly_chart() {
            use config::meta::destinations::{Template, TemplateKind, TemplateType};

            use crate::alerts::notifications::org_default::{
                EffectiveTemplate, TemplateSource, compiled_fallback,
            };
            let effective = |template: Template, source| EffectiveTemplate {
                template,
                source,
                skipped: vec![],
            };
            let wants = super::super::template_wants_anomaly_chart;
            assert!(wants(&effective(
                compiled_fallback("org"),
                TemplateSource::Compiled
            )));
            let content = |enabled: bool| {
                let mut spec =
                    crate::alerts::notifications::default_template::compiled_default_content();
                spec.chart.enabled = enabled;
                Template {
                    name: format!("p1_chart_{enabled}"),
                    kind: TemplateKind::Content,
                    template_type: TemplateType::Http,
                    body: serde_json::to_string(&spec).unwrap(),
                    ..compiled_fallback("org")
                }
            };
            assert!(wants(&effective(content(true), TemplateSource::Explicit)));
            assert!(
                wants(&effective(content(false), TemplateSource::Explicit)),
                "chart.enabled is the switch of scheduled alerts only"
            );
            let custom = |body: &str| Template {
                kind: TemplateKind::Custom,
                body: body.to_string(),
                ..content(true)
            };
            assert!(!wants(&effective(
                custom(r#"{"text":"{alert_name}"}"#),
                TemplateSource::Destination
            )));
            assert!(wants(&effective(
                custom(r#"{"text":"{alert_name}","image":"{chart_url}"}"#),
                TemplateSource::Destination
            )));
        }

        /// AC1.33: a local base drops the URL on URL transports; bytes destinations keep it.
        #[test]
        fn a_local_base_drops_the_chart_url_of_url_transports_only() {
            use config::meta::destinations::{DestinationType, TemplateKind};
            let chart_use = super::super::anomaly_chart_use;
            let email = DestinationType::Email(Default::default());
            let app = DestinationType::SlackApp(Default::default());
            let url_sends = [
                http("slack", None),
                http("teams", None),
                http("pagerduty", None),
                http("", None),
            ];
            for dest in &url_sends {
                let c = TemplateKind::Content;
                assert_eq!(chart_use(&c, dest, false), (true, false), "{dest:?}");
                assert_eq!(chart_use(&c, dest, true), (false, false), "{dest:?}");
            }
            for dest in [&email, &app, &http("discord", None)] {
                let c = TemplateKind::Content;
                assert_eq!(chart_use(&c, dest, false), (true, true), "{dest:?}");
                assert_eq!(chart_use(&c, dest, true), (true, true), "{dest:?}");
            }
            let custom = TemplateKind::Custom;
            for dest in [&email, &http("discord", None), &http("slack", None)] {
                assert_eq!(chart_use(&custom, dest, false), (true, false), "{dest:?}");
                assert_eq!(chart_use(&custom, dest, true), (false, false), "{dest:?}");
            }
            assert_eq!(
                chart_use(&custom, &app, true),
                (false, true),
                "the Slack app uploads the bytes of a custom template"
            );
        }

        /// AC1.32 rule 7: the default webhook body carries `chart_url`, empty with no chart.
        #[test]
        fn the_legacy_webhook_body_carries_the_chart_url() {
            use crate::alerts::notifications::notify::{Route, route};
            let c = ctx(AnomalyAlertKind::Value);
            let legacy = |n: &crate::alerts::notifications::NotificationContext| {
                let Route::Legacy(body) = route(&resolved_for(http("", None)), n).unwrap() else {
                    panic!("expected the legacy body");
                };
                body
            };
            let mut n = super::super::anomaly_notification_context(&c);
            super::super::set_anomaly_chart_url(&mut n, None);
            assert_eq!(legacy(&n)["chart_url"], "");
            assert_eq!(n.chart_url, None);
            let url = "https://o2.example/api/v2/org/alerts/charts/render?d=a&s=b";
            super::super::set_anomaly_chart_url(&mut n, Some(url.to_string()));
            assert_eq!(legacy(&n)["chart_url"], url);
            assert_eq!(n.chart_url.as_deref(), Some(url));
            assert_eq!(legacy(&n)["alert_type"], "anomaly_detection");
        }

        fn attr_of(
            n: &crate::alerts::notifications::NotificationContext,
            k: &str,
        ) -> Option<String> {
            n.context_attributes
                .iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.clone())
        }
    }

    // ── Phase B: the alert budget as the sensitivity primitive ──────────────
    mod budget_rules {
        use super::super::*;

        #[test]
        fn create_rejects_both_sensitivity_primitives_at_once() {
            let err = validated_budget_create(Some(97.0), Some(1.0)).unwrap_err();
            assert!(err.to_string().contains("not both"), "{err}");
            assert!(validated_budget_create(Some(97.0), None).is_ok());
            assert!(validated_budget_create(None, Some(1.0)).is_ok());
            assert!(validated_budget_create(None, None).is_ok());
        }

        #[test]
        fn unusable_budget_values_are_rejected_not_clamped() {
            for bad in [0.0, -1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
                let err = validated_budget_create(None, Some(bad)).unwrap_err();
                assert!(
                    err.to_string().contains("finite value greater than 0"),
                    "{bad}: {err}"
                );
                assert!(validated_budget_update(None, Some(Some(bad)), None, 95).is_err());
            }
            assert!(validated_budget_create(None, Some(1.0 / 7.0)).is_ok());
        }

        /// While a budget is stored `threshold` is derived state (B.3), so a CHANGE is refused.
        #[test]
        fn update_refuses_a_changed_percentile_while_a_budget_is_in_force() {
            let err = validated_budget_update(Some(95.0), None, Some(1.0), 90).unwrap_err();
            assert!(err.to_string().contains("derived"), "{err}");
            // Same request setting both is the create-time rule.
            let err = validated_budget_update(Some(95.0), Some(Some(1.0)), None, 90).unwrap_err();
            assert!(err.to_string().contains("not both"), "{err}");
        }

        /// A full-body RMW echoes the derived percentile; an unchanged echo must pass.
        #[test]
        fn update_accepts_an_unchanged_percentile_echo_while_a_budget_is_in_force() {
            assert!(validated_budget_update(Some(95.0), None, Some(1.0), 95).is_ok());
            assert!(validated_budget_update(Some(95.0), Some(Some(1.0)), Some(1.0), 95).is_ok());
            // Unchanged is judged post-clamp, the form the row stores.
            assert!(validated_budget_update(Some(95.4), None, Some(1.0), 95).is_ok());
            assert!(validated_budget_update(Some(120.0), None, Some(1.0), 99).is_ok());
        }

        /// The atomic switch back: clearing the budget and supplying a percentile in ONE
        /// request must be allowed, or percentile mode is unreachable without two calls.
        #[test]
        fn update_allows_clear_budget_and_set_percentile_together() {
            assert!(validated_budget_update(Some(95.0), Some(None), Some(1.0), 90).is_ok());
            // And plain edits in each mode stay legal.
            assert!(validated_budget_update(Some(95.0), None, None, 90).is_ok());
            assert!(validated_budget_update(None, Some(Some(2.0)), Some(1.0), 95).is_ok());
            assert!(validated_budget_update(None, None, Some(1.0), 95).is_ok());
        }

        /// The double-option contract: absent leaves, null clears, a value sets.
        #[test]
        fn update_budget_field_keeps_absent_and_null_apart() {
            let absent: UpdateAnomalyConfigRequest = serde_json::from_str("{}").unwrap();
            assert_eq!(absent.alert_budget_per_day, None);
            let null: UpdateAnomalyConfigRequest =
                serde_json::from_str(r#"{"alert_budget_per_day":null}"#).unwrap();
            assert_eq!(null.alert_budget_per_day, Some(None));
            let set: UpdateAnomalyConfigRequest =
                serde_json::from_str(r#"{"alert_budget_per_day":0.25}"#).unwrap();
            assert_eq!(set.alert_budget_per_day, Some(Some(0.25)));
        }

        /// Pre-budget clients omit the field entirely; both request shapes must accept that.
        #[test]
        fn create_budget_field_defaults_to_absent() {
            let req: CreateAnomalyConfigRequest = serde_json::from_str(
                r#"{"name":"a","stream_name":"s","stream_type":"logs","query_mode":"filters",
                    "detection_function":"count","histogram_interval":"5m",
                    "schedule_interval":"15m","detection_window_seconds":3600}"#,
            )
            .unwrap();
            assert_eq!(req.alert_budget_per_day, None);
        }
    }

    #[test]
    fn an_explicit_training_window_is_honoured_and_only_an_omitted_one_takes_the_default() {
        for explicit in [1_i32, 3, 7, 30, 365, i32::MAX] {
            assert_eq!(resolved_training_window_days(Some(explicit)), explicit);
        }
        for explicit in [0_i32, -1, i32::MIN] {
            assert_eq!(resolved_training_window_days(Some(explicit)), 1);
        }
        assert_eq!(resolved_training_window_days(None), 28);
    }

    mod band_settings_rule {
        use super::*;

        fn defaults() -> BandSettings<'static> {
            BandSettings {
                band_width: None,
                alert_direction: None,
                alert_window_buckets: None,
                alert_window_fire_pct: None,
                alert_window_recover_pct: None,
                histogram_interval: "5m",
            }
        }

        #[test]
        fn all_absent_is_valid() {
            assert!(validate_band_settings(&defaults(), None).is_ok());
            assert!(validate_band_settings(&defaults(), Some(2.0)).is_ok());
        }

        #[test]
        fn band_width_is_bounded_and_finite() {
            for ok in [1.0, 3.5, 10.0] {
                let s = BandSettings {
                    band_width: Some(ok),
                    ..defaults()
                };
                assert!(validate_band_settings(&s, None).is_ok(), "{ok}");
            }
            for bad in [0.99, 10.01, -3.0, f64::NAN, f64::INFINITY] {
                let s = BandSettings {
                    band_width: Some(bad),
                    ..defaults()
                };
                assert!(validate_band_settings(&s, None).is_err(), "{bad}");
            }
        }

        #[test]
        fn band_width_beside_a_budget_is_rejected() {
            let s = BandSettings {
                band_width: Some(4.0),
                ..defaults()
            };
            let err = validate_band_settings(&s, Some(1.0))
                .unwrap_err()
                .to_string();
            assert!(err.contains("alert_budget_per_day"), "{err}");
        }

        #[test]
        fn direction_must_be_a_known_value() {
            for ok in ["both", "above", "below"] {
                let s = BandSettings {
                    alert_direction: Some(ok),
                    ..defaults()
                };
                assert!(validate_band_settings(&s, None).is_ok(), "{ok}");
            }
            for bad in ["Above", "up", ""] {
                let s = BandSettings {
                    alert_direction: Some(bad),
                    ..defaults()
                };
                assert!(validate_band_settings(&s, None).is_err(), "{bad:?}");
            }
        }

        #[test]
        fn window_buckets_are_at_least_one() {
            for (n, ok) in [(0, false), (1, true), (288, true), (-1, false)] {
                let s = BandSettings {
                    alert_window_buckets: Some(n),
                    ..defaults()
                };
                assert_eq!(validate_band_settings(&s, None).is_ok(), ok, "{n}");
            }
        }

        #[test]
        fn the_window_spans_at_most_a_day_of_histogram_buckets() {
            for (interval, n, ok) in [
                ("5m", 288, true),
                ("5m", 289, false),
                ("1m", 720, true),
                ("1m", 1440, true),
                ("1m", 1441, false),
                ("1h", 24, true),
                ("1h", 25, false),
                ("1d", 1, true),
                ("1d", 2, false),
                ("13d", 1, true),
                ("13d", 2, false),
                ("junk", 288, true),
            ] {
                let s = BandSettings {
                    alert_window_buckets: Some(n),
                    histogram_interval: interval,
                    ..defaults()
                };
                assert_eq!(
                    validate_band_settings(&s, None).is_ok(),
                    ok,
                    "{n} x {interval}"
                );
            }
        }

        #[test]
        fn recover_must_sit_in_zero_to_fire_and_fire_at_most_one_hundred() {
            let cases = [
                (Some(80.0), Some(60.0), true),
                (Some(80.0), Some(80.0), true),
                (Some(80.0), None, true),
                (None, Some(50.0), true),
                (Some(80.0), Some(90.0), false),
                (None, Some(0.0), false),
                (Some(0.0), None, false),
                (Some(100.5), None, false),
                (Some(f64::NAN), None, false),
            ];
            for (fire, recover, ok) in cases {
                let s = BandSettings {
                    alert_window_fire_pct: fire,
                    alert_window_recover_pct: recover,
                    ..defaults()
                };
                assert_eq!(
                    validate_band_settings(&s, None).is_ok(),
                    ok,
                    "fire={fire:?} recover={recover:?}"
                );
            }
        }

        #[test]
        fn an_update_is_judged_against_the_stored_row() {
            let mut stored = super::update_interval_validation::stored_config();
            stored.band_width = Some(4.0);
            let budget_only = UpdateAnomalyConfigRequest {
                alert_budget_per_day: Some(Some(1.0)),
                ..Default::default()
            };
            assert!(validated_band_settings(&budget_only, &stored).is_err());
            let budget_and_clear = UpdateAnomalyConfigRequest {
                alert_budget_per_day: Some(Some(1.0)),
                band_width: Some(None),
                ..Default::default()
            };
            assert!(validated_band_settings(&budget_and_clear, &stored).is_ok());
            stored.alert_window_fire_pct = Some(50.0);
            let recover_above_stored_fire = UpdateAnomalyConfigRequest {
                alert_window_recover_pct: Some(Some(60.0)),
                ..Default::default()
            };
            assert!(validated_band_settings(&recover_above_stored_fire, &stored).is_err());
            let four_hours_of_five_minute_buckets = UpdateAnomalyConfigRequest {
                alert_window_buckets: Some(Some(48)),
                ..Default::default()
            };
            assert!(validated_band_settings(&four_hours_of_five_minute_buckets, &stored).is_ok());
            let hourly = UpdateAnomalyConfigRequest {
                histogram_interval: Some("1h".to_string()),
                ..Default::default()
            };
            stored.alert_window_buckets = Some(48);
            assert!(validated_band_settings(&hourly, &stored).is_err());
        }

        #[test]
        fn update_band_fields_keep_absent_and_null_apart() {
            let absent: UpdateAnomalyConfigRequest = serde_json::from_str("{}").unwrap();
            assert_eq!(absent.band_width, None);
            assert_eq!(absent.alert_direction, None);
            let null: UpdateAnomalyConfigRequest = serde_json::from_str(
                r#"{"band_width":null,"alert_direction":null,"alert_window_buckets":null,
                    "alert_window_fire_pct":null,"alert_window_recover_pct":null}"#,
            )
            .unwrap();
            assert_eq!(null.band_width, Some(None));
            assert_eq!(null.alert_direction, Some(None));
            assert_eq!(null.alert_window_buckets, Some(None));
            assert_eq!(null.alert_window_fire_pct, Some(None));
            assert_eq!(null.alert_window_recover_pct, Some(None));
        }
    }

    #[test]
    fn the_percentile_ceiling_change_moves_no_finite_value() {
        // The i32 column truncates, so p99.9 was ALREADY 99; pinned so nobody "fixes" it back.
        assert_eq!(clamped_threshold(99.9), 99);
        assert_eq!(clamped_threshold(99.0), 99);
        assert_eq!(clamped_threshold(97.0), 97);
        assert_eq!(clamped_threshold(50.0), 50);
        assert_eq!(clamped_threshold(0.0), 50);
        assert_eq!(clamped_threshold(1000.0), 99);
        let mut value = -200.0_f64;
        while value < 300.0 {
            assert_eq!(
                value.clamp(50.0, 99.9) as i32,
                clamped_threshold(value),
                "the ceiling change must be a no-op at {value}"
            );
            value += 0.01;
        }
        // `NaN as i32` saturates to 0, which would have stored percentile 0.
        assert_eq!(f64::NAN.clamp(50.0, 99.9) as i32, 0);
        assert_eq!(clamped_threshold(f64::NAN), 97);
    }

    #[test]
    fn threshold_is_accepted_as_an_alias_for_percentile_on_both_request_bodies() {
        let create: CreateAnomalyConfigRequest = serde_json::from_value(serde_json::json!({
            "name": "a",
            "stream_name": "s",
            "stream_type": "logs",
            "query_mode": "filters",
            "detection_function": "count",
            "histogram_interval": "5m",
            "schedule_interval": "5m",
            "detection_window_seconds": 1200,
            "threshold": 99,
        }))
        .expect("threshold must deserialize into percentile");
        assert_eq!(create.percentile, Some(99.0));

        let update: UpdateAnomalyConfigRequest =
            serde_json::from_value(serde_json::json!({ "threshold": 99.9 }))
                .expect("threshold must deserialize into percentile");
        assert_eq!(update.percentile, Some(99.9));

        let canonical: UpdateAnomalyConfigRequest =
            serde_json::from_value(serde_json::json!({ "percentile": 55.0 })).unwrap();
        assert_eq!(canonical.percentile, Some(55.0));
    }

    #[test]
    fn the_training_search_type_routes_to_background_nodes() {
        use config::meta::{cluster::RoleGroup, search::SearchEventType};

        assert_eq!(
            RoleGroup::from(SearchEventType::DerivedStream),
            RoleGroup::Background,
            "training scans must not land on the interactive nodes serving the UI"
        );
        // An untagged request yields no role group at all, which is the bug this pins.
        assert_ne!(RoleGroup::from(SearchEventType::UI), RoleGroup::Background);
    }

    #[test]
    fn red_insights_templates_pass_create_validation() {
        use crate::traces::red_insights::{RedSignal, StreamColumns, template};

        for has_parent in [true, false] {
            let cols = StreamColumns {
                has_parent,
                has_status: true,
                has_duration: true,
            };
            for (stream, service) in [
                ("default", "checkout"),
                ("a\"b", "o'brien"),
                ("t/x", "api/v1"),
            ] {
                for signal in RedSignal::ALL {
                    let req = template(stream, service, signal, &cols)
                        .expect("every signal is eligible here")
                        .into_request("default");
                    validate_config_request(&req)
                        .unwrap_or_else(|e| panic!("{signal:?} on {stream}/{service}: {e}"));
                    config::meta::alerts::tags::normalize_tags(&req.tags).unwrap();
                }
            }
        }
    }

    #[test]
    fn red_insights_skips_exactly_the_rate_detectors_g4_rejects() {
        use crate::traces::red_insights::{RedSignal, StreamColumns, template};

        let cols = StreamColumns {
            has_parent: true,
            has_status: true,
            has_duration: true,
        };
        for word in ERROR_VOCABULARY {
            let stream = format!("app-{word}");
            assert!(
                template(&stream, "svc", RedSignal::Rate, &cols).is_none(),
                "{stream}"
            );
            let mut req = template("default", "svc", RedSignal::Rate, &cols)
                .unwrap()
                .into_request("default");
            req.stream_name = stream.clone();
            assert!(validate_config_request(&req).is_err(), "{stream}");
            for signal in [RedSignal::ErrorRatio, RedSignal::P95Latency] {
                let req = template(&stream, "svc", signal, &cols)
                    .unwrap()
                    .into_request("default");
                validate_config_request(&req).unwrap_or_else(|e| panic!("{signal:?}: {e}"));
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_license_hold_defers_initial_training_instead_of_failing_it() {
        use o2_enterprise::enterprise::{
            anomaly_detection::scheduler::trigger_training, license::close_search_gate_for_tests,
        };

        let _gate = close_search_gate_for_tests().await;
        assert!(initial_training_error(trigger_training("no-such-id").await).is_none());
        assert!(initial_training_error(Err(anyhow::anyhow!("db down"))).is_some());
        assert!(initial_training_error(Ok(())).is_none());
    }

    mod p1_window_limits {
        use super::{update_interval_validation::stored_config, *};

        const ONE_YEAR_SECS: i64 = 365 * 86_400;

        fn one_second_create() -> CreateAnomalyConfigRequest {
            CreateAnomalyConfigRequest {
                histogram_interval: "1s".to_string(),
                schedule_interval: "1m".to_string(),
                detection_window_seconds: 3600,
                ..make_valid_filters_req()
            }
        }

        fn update_body(body: serde_json::Value) -> UpdateAnomalyConfigRequest {
            serde_json::from_value(body).unwrap()
        }

        #[cfg(feature = "enterprise")]
        #[test]
        fn enterprise_clamps_to_the_limits_validation_enforces() {
            use o2_enterprise::enterprise::anomaly_detection::absence;
            assert_eq!(
                MAX_DETECTION_WINDOW_BUCKETS,
                absence::MAX_DETECTION_WINDOW_BUCKETS
            );
            assert_eq!(
                MAX_TRAINING_WINDOW_BUCKETS,
                absence::MAX_TRAINING_WINDOW_BUCKETS
            );
        }

        #[test]
        fn create_rejects_a_one_year_window_at_one_second() {
            let mut req = CreateAnomalyConfigRequest {
                detection_window_seconds: ONE_YEAR_SECS,
                ..one_second_create()
            };
            let err = checked_create_body(&mut req).unwrap_err().to_string();
            assert!(err.contains("detection_window_seconds"), "{err}");
        }

        #[test]
        fn create_keeps_a_one_hour_window_at_one_second() {
            assert!(checked_create_body(&mut one_second_create()).is_ok());
        }

        #[test]
        fn create_keeps_a_window_at_exactly_the_bucket_limit() {
            let mut req = CreateAnomalyConfigRequest {
                detection_window_seconds: 100_000,
                ..one_second_create()
            };
            assert!(checked_create_body(&mut req).is_ok());
        }

        #[test]
        fn create_rejects_an_oversized_training_window() {
            let mut req = CreateAnomalyConfigRequest {
                training_window_days: Some(35),
                ..one_second_create()
            };
            let err = checked_create_body(&mut req).unwrap_err().to_string();
            assert!(err.contains("training_window_days"), "{err}");
        }

        #[test]
        fn create_accepts_the_default_training_window_at_one_second() {
            for days in [None, Some(28), Some(34)] {
                let mut req = CreateAnomalyConfigRequest {
                    training_window_days: days,
                    ..one_second_create()
                };
                assert!(checked_create_body(&mut req).is_ok(), "{days:?}");
            }
        }

        #[test]
        fn update_rejects_a_one_year_window_at_one_second() {
            let stored = infra::table::entity::anomaly_detection_config::Model {
                histogram_interval: "1s".to_string(),
                schedule_interval: "1m".to_string(),
                ..stored_config()
            };
            let mut req = update_body(serde_json::json!({
                "detection_window_seconds": ONE_YEAR_SECS
            }));
            assert!(checked_update_body(&mut req, &stored).is_err());
            let mut req = update_body(serde_json::json!({ "detection_window_seconds": 3600 }));
            assert!(checked_update_body(&mut req, &stored).is_ok());
        }

        #[test]
        fn a_row_below_the_schedule_floor_stays_editable_until_its_schedule_changes() {
            let stored = infra::table::entity::anomaly_detection_config::Model {
                histogram_interval: "10s".to_string(),
                schedule_interval: "30s".to_string(),
                ..stored_config()
            };
            let req = update_body(serde_json::json!({ "name": "renamed" }));
            assert!(validated_intervals(&req, &stored).is_ok());
            let req = update_body(serde_json::json!({ "schedule_interval": "30s" }));
            assert!(validated_intervals(&req, &stored).is_ok());
            let req = update_body(serde_json::json!({ "schedule_interval": "40s" }));
            assert!(validated_intervals(&req, &stored).is_err());
            let req = update_body(serde_json::json!({ "schedule_interval": "1m" }));
            assert!(validated_intervals(&req, &stored).is_ok());
        }

        #[test]
        fn a_schedule_only_edit_keeps_an_over_limit_row_editable() {
            let stored = infra::table::entity::anomaly_detection_config::Model {
                histogram_interval: "1s".to_string(),
                schedule_interval: "1m".to_string(),
                detection_window_seconds: ONE_YEAR_SECS,
                ..stored_config()
            };
            let mut req = update_body(serde_json::json!({ "schedule_interval": "2m" }));
            assert!(checked_update_body(&mut req, &stored).is_ok());
        }

        #[test]
        fn update_rejects_an_oversized_training_window() {
            let stored = infra::table::entity::anomaly_detection_config::Model {
                histogram_interval: "1s".to_string(),
                schedule_interval: "1m".to_string(),
                ..stored_config()
            };
            let mut req = update_body(serde_json::json!({ "training_window_days": 35 }));
            assert!(checked_update_body(&mut req, &stored).is_err());
            let mut req = update_body(serde_json::json!({ "training_window_days": 28 }));
            assert!(checked_update_body(&mut req, &stored).is_ok());
        }

        #[test]
        fn a_histogram_only_update_cannot_cross_the_detection_limit() {
            let stored = infra::table::entity::anomaly_detection_config::Model {
                detection_window_seconds: 30 * 86_400,
                training_window_days: 1,
                ..stored_config()
            };
            let mut req = update_body(serde_json::json!({ "histogram_interval": "1s" }));
            let err = checked_update_body(&mut req, &stored)
                .unwrap_err()
                .to_string();
            assert!(err.contains("detection_window_seconds"), "{err}");
        }

        #[test]
        fn a_histogram_only_update_cannot_cross_the_training_limit() {
            let stored = infra::table::entity::anomaly_detection_config::Model {
                detection_window_seconds: 7200,
                training_window_days: 60,
                ..stored_config()
            };
            let mut req = update_body(serde_json::json!({ "histogram_interval": "1s" }));
            let err = checked_update_body(&mut req, &stored)
                .unwrap_err()
                .to_string();
            assert!(err.contains("training_window_days"), "{err}");
        }

        #[test]
        fn a_stored_oversized_row_stays_editable_when_its_windows_are_left_alone() {
            let stored = infra::table::entity::anomaly_detection_config::Model {
                histogram_interval: "1s".to_string(),
                schedule_interval: "1m".to_string(),
                detection_window_seconds: ONE_YEAR_SECS,
                training_window_days: 365,
                ..stored_config()
            };
            let mut req = update_body(serde_json::json!({
                "name": "renamed",
                "histogram_interval": "1s",
                "detection_window_seconds": ONE_YEAR_SECS,
                "training_window_days": 365
            }));
            assert!(checked_update_body(&mut req, &stored).is_ok());
        }
    }

    mod p1_model_shape {
        use infra::table::entity::anomaly_detection_config::{Column, Entity, Model};
        use sea_orm::{ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter};

        use super::{update_interval_validation::stored_config, *};

        fn body(body: serde_json::Value) -> UpdateAnomalyConfigRequest {
            serde_json::from_value(body).unwrap()
        }

        fn custom_sql_row() -> Model {
            Model {
                query_mode: "custom_sql".to_string(),
                filters: None,
                custom_sql: Some("SELECT 1".to_string()),
                ..stored_config()
            }
        }

        #[test]
        fn each_shaping_field_marks_the_model_stale() {
            let filters_row = Model {
                filters: Some(serde_json::json!([{ "field": "a", "operator": "=", "value": "b" }])),
                ..stored_config()
            };
            let cases = [
                (
                    "query_mode",
                    stored_config(),
                    serde_json::json!({ "query_mode": "custom_sql" }),
                ),
                (
                    "filters",
                    filters_row,
                    serde_json::json!({ "filters": [{ "field": "a", "operator": "=", "value": "c" }] }),
                ),
                (
                    "custom_sql",
                    custom_sql_row(),
                    serde_json::json!({ "custom_sql": "SELECT 2" }),
                ),
                (
                    "detection_function",
                    stored_config(),
                    serde_json::json!({ "detection_function": "avg", "detection_function_field": "v" }),
                ),
                (
                    "histogram_interval",
                    stored_config(),
                    serde_json::json!({ "histogram_interval": "1m" }),
                ),
            ];
            for (field, row, change) in cases {
                assert!(model_shape_changed(&row, &body(change)), "{field}");
            }
        }

        #[test]
        fn a_field_the_model_does_not_depend_on_keeps_the_model() {
            for change in [
                serde_json::json!({ "band_width": 4.0 }),
                serde_json::json!({ "percentile": 99.0 }),
                serde_json::json!({ "alert_enabled": true }),
                serde_json::json!({ "alert_direction": "above" }),
                serde_json::json!({ "alert_destinations": ["d1"] }),
                serde_json::json!({ "training_window_days": 30 }),
                serde_json::json!({ "schedule_interval": "2h" }),
                serde_json::json!({ "detection_window_seconds": 7200 }),
                serde_json::json!({ "name": "renamed" }),
            ] {
                assert!(
                    !model_shape_changed(&stored_config(), &body(change.clone())),
                    "{change}"
                );
            }
        }

        #[test]
        fn resaving_the_same_body_keeps_the_model() {
            let filters = serde_json::json!({
                "query_mode": "filters",
                "filters": [],
                "custom_sql": null,
                "detection_function": "count(*)",
                "histogram_interval": "5m"
            });
            assert!(!model_shape_changed(&stored_config(), &body(filters)));
            let sql = serde_json::json!({
                "query_mode": "custom_sql",
                "filters": null,
                "custom_sql": "SELECT 1",
                "histogram_interval": "5m"
            });
            assert!(!model_shape_changed(&custom_sql_row(), &body(sql)));
            let no_filters = Model {
                filters: None,
                ..stored_config()
            };
            assert!(!model_shape_changed(
                &no_filters,
                &body(serde_json::json!({ "filters": [] }))
            ));
        }

        async fn config_db(row: Model) -> sea_orm::DatabaseConnection {
            let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
            let schema = sea_orm::Schema::new(sea_orm::DatabaseBackend::Sqlite);
            let statement = schema.create_table_from_entity(Entity);
            db.execute(db.get_database_backend().build(&statement))
                .await
                .unwrap();
            Entity::insert(row.into_active_model())
                .exec(&db)
                .await
                .unwrap();
            db
        }

        /// The trainer's publish landing between the edit's read and the edit's write.
        #[tokio::test]
        async fn an_edit_that_read_an_untrained_row_still_untrains_a_model_published_since() {
            let db = config_db(stored_config()).await;
            let read_by_edit = Entity::find_by_id("a1").one(&db).await.unwrap().unwrap();
            assert!(!read_by_edit.is_trained);

            Entity::update_many()
                .col_expr(Column::IsTrained, sea_orm::sea_query::Expr::value(true))
                .col_expr(Column::Status, sea_orm::sea_query::Expr::value(2))
                .col_expr(Column::Retries, sea_orm::sea_query::Expr::value(4))
                .filter(Column::AnomalyId.eq("a1"))
                .exec(&db)
                .await
                .unwrap();

            let mut active = read_by_edit.into_active_model();
            reset_for_model_shape_change(&mut active);
            active.updated_at = Set(2000);
            active.update(&db).await.unwrap();

            let stored = Entity::find_by_id("a1").one(&db).await.unwrap().unwrap();
            assert!(!stored.is_trained);
            assert_eq!(stored.status, 0);
            assert_eq!(stored.retries, 0);
        }

        #[cfg(feature = "enterprise")]
        #[test]
        fn status_zero_is_the_waiting_state_the_scheduler_queues() {
            use o2_enterprise::enterprise::anomaly_detection::types::Status;
            assert_eq!(Status::Waiting.to_i32(), 0);
        }
    }

    mod p1_custom_sql_statement {
        use super::*;

        const GRID: &str = "SELECT histogram(_timestamp, '5m') AS ts, count(*) AS c FROM logs";

        #[test]
        fn a_column_or_value_that_contains_a_destructive_word_is_kept() {
            for clause in [
                "WHERE updated_at > 0",
                "WHERE is_deleted = false",
                "WHERE inserted_at > 0",
                "WHERE dropped_count > 0",
                "WHERE op = 'update'",
            ] {
                let sql = format!("{GRID} {clause} GROUP BY ts");
                assert!(
                    validate_custom_sql_grid(&sql, "5m", None).is_ok(),
                    "{clause}"
                );
            }
        }

        #[test]
        fn only_one_select_statement_is_kept() {
            for sql in [
                "DELETE FROM logs WHERE a = 1",
                "WITH a AS (SELECT 1) DELETE FROM logs",
                "WITH a AS (DELETE FROM logs RETURNING *) SELECT 1 FROM a",
                "SELECT 1 FROM (DELETE FROM logs RETURNING *) t",
                "DROP TABLE logs",
                "UPDATE logs SET a = 1",
                "INSERT INTO logs VALUES (1)",
                "SELECT 1; DROP TABLE t",
            ] {
                let err = validate_custom_sql_grid(sql, "5m", None)
                    .unwrap_err()
                    .to_string();
                assert!(err.contains("one SELECT"), "{sql}: {err}");
            }
        }

        #[test]
        fn create_refuses_a_statement_that_is_not_a_select() {
            let mut req = CreateAnomalyConfigRequest {
                query_mode: "custom_sql".to_string(),
                filters: None,
                custom_sql: Some("DELETE FROM logs".to_string()),
                ..make_valid_filters_req()
            };
            let err = checked_create_body(&mut req).unwrap_err().to_string();
            assert!(err.contains("one SELECT"), "{err}");
        }
    }

    #[cfg(feature = "enterprise")]
    mod p1_group_by_guard {
        use std::collections::HashSet;

        use super::*;

        const SELECT: &str = "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value \
                              FROM logs";

        fn fields(names: &[&str]) -> HashSet<String> {
            names.iter().map(|n| n.to_string()).collect()
        }

        fn guard(group_by: &str, stream_fields: &[&str]) -> Result<()> {
            let sql = format!("{SELECT} {group_by}");
            validate_custom_sql_grid(&sql, "5m", Some(&fields(stream_fields)))
        }

        #[test]
        fn a_second_group_by_key_is_rejected_with_the_p1_11_message() {
            let err = guard("GROUP BY time_bucket, service", &["service"])
                .unwrap_err()
                .to_string();
            assert_eq!(
                err,
                "Anomaly detection reads one value per time bucket. Remove 'service' from GROUP \
                 BY, or use a filter for one value."
            );
        }

        #[test]
        fn group_by_all_and_grouping_modifiers_are_rejected() {
            for group_by in [
                "GROUP BY ALL",
                "GROUP BY ROLLUP (time_bucket, service)",
                "GROUP BY CUBE (time_bucket, service)",
                "GROUP BY GROUPING SETS ((time_bucket), (service))",
                "GROUP BY service, time_bucket",
                "GROUP BY 1, 3",
            ] {
                let err = guard(group_by, &["service"]).unwrap_err().to_string();
                assert!(
                    err.starts_with("Anomaly detection reads one value"),
                    "{group_by}: {err}"
                );
            }
        }

        #[test]
        fn group_by_all_names_the_bucket_to_group_by() {
            let err = guard("GROUP BY ALL", &["service"]).unwrap_err().to_string();
            assert_eq!(
                err,
                "Anomaly detection reads one value per time bucket. Replace GROUP BY ALL with \
                 GROUP BY time_bucket."
            );
        }

        #[test]
        fn the_bucket_alone_passes_by_alias_ordinal_or_call() {
            for group_by in [
                "GROUP BY time_bucket",
                "GROUP BY 1",
                "GROUP BY histogram(_timestamp, '5m')",
            ] {
                assert!(guard(group_by, &["service"]).is_ok(), "{group_by}");
            }
        }

        #[test]
        fn a_quoted_or_qualified_timestamp_still_gets_the_group_by_check() {
            for column in ["\"_timestamp\"", "logs._timestamp"] {
                let select = format!(
                    "SELECT histogram({column}, '5m') AS time_bucket, count(*) AS value FROM logs"
                );
                let offender = format!("{select} GROUP BY time_bucket, service");
                let err = validate_custom_sql_grid(&offender, "5m", Some(&fields(&["service"])))
                    .unwrap_err()
                    .to_string();
                assert!(err.contains("Remove 'service'"), "{column}: {err}");
                let alone = format!("{select} GROUP BY time_bucket");
                assert!(
                    validate_custom_sql_grid(&alone, "5m", Some(&fields(&["service"]))).is_ok(),
                    "{column}"
                );
            }
        }

        #[test]
        fn rollup_cube_and_grouping_sets_are_rejected_also_with_a_parenthesized_bucket() {
            let check = |projection: &str, group_by: &str| {
                let sql = format!("SELECT {projection}, count(*) AS value FROM logs {group_by}");
                validate_custom_sql_grid(&sql, "5m", Some(&fields(&["service"])))
            };
            for projection in [
                "(histogram(_timestamp, '5m')) AS time_bucket",
                "histogram(_timestamp, '5m') AS time_bucket",
            ] {
                for group_by in [
                    "GROUP BY ROLLUP((histogram(_timestamp, '5m')), service)",
                    "GROUP BY CUBE(time_bucket, service)",
                    "GROUP BY GROUPING SETS ((time_bucket), (time_bucket, service))",
                    "GROUP BY ROLLUP(time_bucket)",
                ] {
                    assert!(
                        check(projection, group_by).is_err(),
                        "{projection} {group_by}"
                    );
                }
                assert!(
                    check(projection, "GROUP BY time_bucket").is_ok(),
                    "{projection}"
                );
                assert!(
                    check(projection, "GROUP BY (histogram(_timestamp, '5m'))").is_ok(),
                    "{projection}"
                );
            }
            let mut stored =
                custom_sql_grid_rules_stored(&format!("{SELECT} GROUP BY time_bucket"));
            stored.histogram_interval = "5m".to_string();
            let rollup = "SELECT (histogram(_timestamp, '5m')) AS time_bucket, count(*) AS value FROM \
                          logs GROUP BY ROLLUP((histogram(_timestamp, '5m')), service)";
            let edit = UpdateAnomalyConfigRequest {
                custom_sql: Some(rollup.to_string()),
                ..Default::default()
            };
            let (sql, histogram) = custom_sql_to_validate(&edit, &stored).unwrap();
            assert!(
                validate_custom_sql_grid(sql, &histogram, Some(&fields(&["service"]))).is_err()
            );
        }

        #[test]
        fn a_second_group_by_key_in_a_cte_or_a_union_branch_is_rejected() {
            let bucketed = "SELECT histogram(_timestamp, '5m') AS time_bucket, service, \
                            count(*) AS value FROM logs";
            let check = |sql: String| {
                validate_custom_sql_grid(&sql, "5m", Some(&fields(&["service"])))
                    .map_err(|e| e.to_string())
            };
            let cte = |group_by: &str| {
                format!("WITH s AS ({bucketed} {group_by}) SELECT time_bucket, value FROM s")
            };
            let err = check(cte("GROUP BY time_bucket, service")).unwrap_err();
            assert!(err.contains("Remove 'service'"), "{err}");
            assert!(check(cte("GROUP BY time_bucket")).is_ok());
            let union = format!(
                "{SELECT} GROUP BY time_bucket UNION ALL {bucketed} GROUP BY time_bucket, service"
            );
            let err = check(union).unwrap_err();
            assert!(err.contains("Remove 'service'"), "{err}");
            let helper = format!(
                "WITH h AS (SELECT service, host, count(*) AS n FROM logs GROUP BY service, host) \
                 {SELECT} GROUP BY time_bucket"
            );
            assert!(
                check(helper).is_ok(),
                "a CTE with no bucket is not a row source"
            );
        }

        #[test]
        fn a_second_group_by_key_in_a_from_subquery_is_rejected() {
            let inner = "SELECT histogram(_timestamp, '5m') AS time_bucket, service, count(*) AS \
                         value FROM logs";
            let check = |sql: String| {
                validate_custom_sql_grid(&sql, "5m", Some(&fields(&["service"])))
                    .map_err(|e| e.to_string())
            };
            let nested = |inner_group_by: &str, outer_group_by: &str| {
                format!(
                    "SELECT time_bucket, max(value) AS value FROM ({inner} {inner_group_by}) s \
                     {outer_group_by}"
                )
            };
            let err = check(nested("GROUP BY time_bucket, service", "")).unwrap_err();
            assert!(err.contains("Remove 'service'"), "{err}");
            let err = check(nested(
                "GROUP BY time_bucket",
                "GROUP BY time_bucket, service",
            ))
            .unwrap_err();
            assert!(err.contains("Remove 'service'"), "{err}");
            assert!(check(nested("GROUP BY time_bucket", "GROUP BY time_bucket")).is_ok());
            assert!(check(nested("GROUP BY 1", "")).is_ok());
        }

        #[test]
        fn unquoted_names_match_in_any_case_and_quoted_ones_exactly() {
            let check = |alias: &str, group_by: &str| {
                let sql = format!(
                    "SELECT histogram(_timestamp, '5m') AS {alias}, count(*) AS value FROM logs \
                     GROUP BY {group_by}"
                );
                validate_custom_sql_grid(&sql, "5m", Some(&fields(&["service"])))
            };
            assert!(check("TIME_BUCKET", "time_bucket").is_ok());
            assert!(check("time_bucket", "Time_Bucket").is_ok());
            assert!(check("\"time_bucket\"", "time_bucket").is_ok());
            assert!(check("\"TIME_BUCKET\"", "TIME_BUCKET").is_err());
            assert!(check("\"TIME_BUCKET\"", "\"TIME_BUCKET\"").is_ok());
        }

        #[test]
        fn an_alias_that_a_stream_field_shadows_is_not_the_bucket() {
            let err = guard("GROUP BY time_bucket", &["time_bucket"])
                .unwrap_err()
                .to_string();
            assert!(err.contains("Remove 'time_bucket'"), "{err}");
        }

        #[test]
        fn without_the_stream_fields_the_guard_does_not_run() {
            let sql = format!("{SELECT} GROUP BY time_bucket, service");
            assert!(validate_custom_sql_grid(&sql, "5m", None).is_ok());
            assert!(
                validate_config_request(&{
                    let mut req = make_valid_filters_req();
                    req.query_mode = "custom_sql".to_string();
                    req.filters = None;
                    req.custom_sql = Some(sql.clone());
                    req
                })
                .is_ok()
            );
        }

        #[test]
        fn an_unchanged_stored_sql_is_not_revalidated_and_a_changed_one_is() {
            let stored_sql = format!("{SELECT} GROUP BY time_bucket, service");
            let mut stored = custom_sql_grid_rules_stored(&stored_sql);
            stored.histogram_interval = "5m".to_string();
            let unrelated = UpdateAnomalyConfigRequest {
                description: Some("renamed".to_string()),
                ..Default::default()
            };
            assert!(custom_sql_to_validate(&unrelated, &stored).is_none());
            let resent = UpdateAnomalyConfigRequest {
                custom_sql: Some(stored_sql.clone()),
                ..Default::default()
            };
            assert!(custom_sql_to_validate(&resent, &stored).is_none());
            let changed_sql = format!("{SELECT} WHERE a = 1 GROUP BY time_bucket, service");
            let changed = UpdateAnomalyConfigRequest {
                custom_sql: Some(changed_sql.clone()),
                ..Default::default()
            };
            let (sql, histogram) = custom_sql_to_validate(&changed, &stored).unwrap();
            assert_eq!(sql, changed_sql);
            let err = validate_custom_sql_grid(sql, &histogram, Some(&fields(&["service"])))
                .unwrap_err()
                .to_string();
            assert!(err.contains("Remove 'service'"), "{err}");
        }

        #[test]
        fn an_update_probes_the_stream_its_new_sql_reads() {
            let mut stored =
                custom_sql_grid_rules_stored(&format!("{SELECT} GROUP BY time_bucket"));
            stored.stream_name = "a".to_string();
            let sql = "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value FROM b \
                       GROUP BY time_bucket";
            assert_eq!(group_by_stream(sql, &stored), "b");
            assert!(
                validate_custom_sql_grid(sql, "5m", Some(&fields(&["service"]))).is_ok(),
                "b has no physical time_bucket, so the alias is the bucket"
            );
            assert!(
                validate_custom_sql_grid(sql, "5m", Some(&fields(&["time_bucket"]))).is_err(),
                "a's physical time_bucket would reject it"
            );
            let joined = "SELECT histogram(_timestamp, '5m') AS time_bucket, count(*) AS value FROM \
                          b JOIN c ON b.x = c.x GROUP BY time_bucket";
            assert_eq!(
                group_by_stream(joined, &stored),
                "a",
                "no single stream keeps the stored one"
            );
        }

        fn custom_sql_grid_rules_stored(
            sql: &str,
        ) -> infra::table::entity::anomaly_detection_config::Model {
            let mut stored = update_interval_validation::stored_config();
            stored.query_mode = "custom_sql".to_string();
            stored.custom_sql = Some(sql.to_string());
            stored
        }
    }

    /// A pipeline destination (and a missing one) is a skip, not a retryable error (B39).
    #[cfg(feature = "enterprise")]
    #[test]
    fn unsendable_destinations_are_skips_not_errors() {
        use crate::alerts::notifications::notify::{NotifyError, SkipReason};
        let skip = |e: NotifyError| super::anomaly_send_outcome(Err(e), "a1").unwrap();
        assert!(!skip(NotifyError::NotAlertDestination("pipe".into())));
        assert!(!skip(NotifyError::DestinationNotFound("gone".into())));
        assert!(!skip(NotifyError::Skipped(
            SkipReason::NoOrgMemberRecipient
        )));
        assert!(super::anomaly_send_outcome(Ok(()), "a1").unwrap());
        assert!(
            super::anomaly_send_outcome(
                Err(NotifyError::Rejected {
                    status: 503,
                    body: String::new()
                }),
                "a1"
            )
            .is_err()
        );
    }
}
