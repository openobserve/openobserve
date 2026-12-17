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

pub mod requests;
pub mod responses;

use config::meta::{
    alerts::{self as meta_alerts, default_align_time},
    search as meta_search, stream as meta_stream,
    triggers::Trigger,
};
use hashbrown::HashMap;
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use svix_ksuid::Ksuid;
use utoipa::ToSchema;

/// Deserialize an optional float that has to survive a `#[serde(flatten)]`.
///
/// `serde_json` is built workspace-wide with `arbitrary_precision` (root
/// `Cargo.toml`), which represents a non-integer number as a magic one-key
/// map rather than visiting `f64`. `CreateAlertRequestBody`/`UpdateAlert...`
/// flatten the whole `Alert`, and `flatten` makes serde buffer the body
/// through its `Content` type first — at which point that map can no longer
/// be visited as an `f64`. A plain `Option<f64>` field therefore rejects
/// `99.5` with "invalid type: map, expected f64" while quietly accepting
/// `99`, so a fractional warning threshold is unreachable over the API.
///
/// Routing through `serde_json::Number` reads both the buffered map and a
/// direct number, and still rejects strings and non-numeric values.
fn de_opt_f64<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let parsed = Option::<serde_json::Number>::deserialize(deserializer)?;
    parsed
        .map(|n| {
            n.as_f64().ok_or_else(|| {
                serde::de::Error::custom(format!("`{n}` is not representable as a number"))
            })
        })
        .transpose()
}

/// Alert configuration for monitoring streams and triggering notifications.
///
/// An alert watches a stream (logs, metrics, or traces) using SQL or PromQL queries,
/// and sends notifications to configured destinations when trigger conditions are met.
#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct Alert {
    /// Unique identifier for the alert. Auto-generated on creation.
    #[serde(default)]
    #[schema(read_only)]
    #[schema(value_type = Option<String>)]
    pub id: Option<Ksuid>,

    /// Human-readable name for the alert. Must be unique within the organization.
    #[serde(default)]
    #[schema(example = "High Error Rate Alert")]
    pub name: String,

    /// Organization ID. Usually set automatically from the request context.
    #[serde(default)]
    pub org_id: String,

    /// Type of stream to monitor: logs, metrics, or traces.
    #[serde(default)]
    pub stream_type: StreamType,

    /// Name of the stream to monitor.
    #[serde(default)]
    #[schema(example = "default")]
    pub stream_name: String,

    /// If true, alert evaluates in real-time as data arrives.
    /// If false, alert runs on a schedule defined by trigger_condition.frequency.
    #[serde(default)]
    pub is_real_time: bool,

    /// Query configuration: SQL query or PromQL expression to evaluate.
    #[serde(default)]
    pub query_condition: QueryCondition,

    /// Trigger configuration: when and how often to evaluate, thresholds.
    #[serde(default)]
    pub trigger_condition: TriggerCondition,

    /// List of destination names to notify when alert fires.
    /// Destinations must be pre-configured in the system.
    /// Accepts either `destinations` or `alert_destinations` as the JSON field name.
    #[serde(default, alias = "alert_destinations")]
    #[schema(example = json!(["slack-alerts", "pagerduty"]))]
    pub destinations: Vec<String>,

    /// Optional template name. When specified, this template is used for all
    /// destinations instead of destination-level templates. This allows using
    /// different templates for different alerts while reusing the same destinations.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,

    /// Optional key-value attributes to include in alert notifications.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_attributes: Option<HashMap<String, String>>,

    /// Template for formatting individual rows in the alert message.
    #[serde(default)]
    pub row_template: String,

    /// Format type for the row template.
    #[serde(default)]
    pub row_template_type: meta_alerts::alert::RowTemplateType,

    /// Human-readable description of what this alert monitors.
    #[serde(default)]
    #[schema(example = "Fires when error count exceeds threshold in the specified time window")]
    pub description: String,

    /// Whether the alert is active. Disabled alerts are not evaluated.
    #[serde(default)]
    pub enabled: bool,

    /// Timezone offset in minutes. Negative values for western hemisphere.
    #[serde(default)]
    pub tz_offset: i32,

    /// Unix timestamp of when alert was last triggered.
    #[serde(default)]
    #[schema(read_only)]
    pub last_triggered_at: Option<i64>,

    /// Unix timestamp of when alert condition was last satisfied.
    #[serde(default)]
    #[schema(read_only)]
    pub last_satisfied_at: Option<i64>,

    /// Username of the alert owner.
    #[serde(default)]
    pub owner: Option<String>,

    /// Unix timestamp of last modification.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(read_only)]
    pub updated_at: Option<i64>,

    /// Username who last edited the alert.
    #[serde(default)]
    #[schema(read_only)]
    pub last_edited_by: Option<String>,

    /// When true, this alert routes notifications through the incident system
    /// instead of sending direct alert notifications.
    #[serde(default)]
    pub creates_incident: bool,

    /// workflows to trigger when alert triggers
    #[serde(default)]
    #[schema(example = json!(["abcde12345"]))]
    pub workflows: Vec<String>,

    /// Priority 1..=5 (P1 = most urgent), Feature 2 / PT-1.
    ///
    /// Mutable configuration; display + propagation only — it does not affect
    /// when the alert fires. Omitted = unset.
    ///
    /// `value_type` is required because the enum serializes as an integer via
    /// serde `try_from`/`into`; without it the OpenAPI schema would advertise a
    /// string enum and lie about the payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<u8>, example = 3)]
    pub priority: Option<config::meta::alerts::priority::AlertPriority>,

    /// Selection tags (PT-6): `prod`, `service:checkout`. Normalized and
    /// validated on save; omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(example = json!(["prod", "service:checkout"]))]
    pub tags: Vec<String>,

    /// On-call team (a team id) this alert pages, taking precedence over
    /// ownership discovery. Omitted or `null` means "work the owner out from the
    /// identity dimensions", which is the normal case.
    ///
    /// Validated at save against the on-call teams of the same org: a team id
    /// that names nothing routes nowhere, and a page that routes nowhere is
    /// silence rather than an error.
    ///
    /// Save is a full replace, like `tags` — sending the alert back without this
    /// field clears the binding.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(example = "2f9K3mXQpLrTgYw8vN1cBzHd0Ae")]
    pub oncall_team: Option<String>,

    /// Where the fix for this alert is written down.
    ///
    /// Copied onto every on-call response record the alert opens, so whoever is
    /// woken is handed the link in the page instead of going to find it while
    /// the thing is on fire.
    ///
    /// Validated at save: `http://` or `https://` with a host, or the save is
    /// refused. A malformed link stored today is a dead click at 3am, and the
    /// moment it is read is the worst possible moment to discover it.
    ///
    /// Full replace, like `oncall_team`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(example = "https://wiki.example.com/runbooks/checkout")]
    pub runbook_url: Option<String>,

    /// Incident title template; the generated title is used when no variable resolves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(example = "{service_name} errors on {host}")]
    pub incident_title_template: Option<String>,

    /// Whether a scheduler job exists for this alert (runtime status, not a
    /// stored field). Populated on the composite detail path; omitted otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(read_only)]
    pub scheduler_job_present: Option<bool>,

    #[serde(default)]
    #[schema(example = 10)]
    pub pending_period_sec: i64,

    /// Send one notification when this alert recovers; a multi-alert sends one per recovered
    /// group.
    #[serde(default)]
    pub notify_on_recovery: bool,

    /// Where the recovery message goes. Empty = the firing's own destinations. Ticket closes are
    /// unaffected: a resolve must reach whatever the firing opened.
    #[serde(default)]
    pub recovery_destinations: Vec<String>,

    /// Where WARNING-level notifications go. Empty = every level uses `destinations`; CRITICAL
    /// always uses `destinations`.
    #[serde(default)]
    pub warning_destinations: Vec<String>,

    /// Seconds the condition must stay clear before the alert recovers.
    /// 0 recovers on the first clear evaluation.
    #[serde(default)]
    #[schema(example = 0)]
    pub keep_firing_for: i64,

    /// Notify once per state change instead of on every firing evaluation. Enterprise only.
    #[serde(default)]
    pub suppress_repeats: bool,

    /// Withholds the notification while the rule holds; scheduled alerts only. Enterprise only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<config::meta::alerts::suppression::Suppression>)]
    pub suppression: Option<config::meta::alerts::suppression::SuppressionRule>,
}

/// Configuration for when and how an alert should be triggered.
///
/// ## Example
/// ```json
/// {
///     "period": 15,
///     "operator": ">=",
///     "threshold": 100,
///     "frequency": 5,
///     "frequency_type": "minutes",
///     "silence": 60
/// }
/// ```
#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema, PartialEq)]
pub struct TriggerCondition {
    /// Time window in minutes to evaluate. The query looks back this many minutes.
    /// Defaulted to `0` so composite alerts — which send only `silence` — can
    /// omit it; the composite path rejects any non-default period explicitly.
    #[serde(rename = "period", default)]
    #[schema(example = 15)]
    pub period_minutes: i64,

    /// Comparison operator for threshold: =, !=, >, >=, <, <=
    #[serde(default)]
    pub operator: Operator,

    /// Threshold value to compare against the query result.
    #[serde(rename = "threshold")]
    #[serde(default)]
    #[schema(example = 100)]
    pub threshold_count: i64,

    /// Optional WARNING threshold, sharing `operator` with `threshold` — one
    /// operator for both levels, no mixed directions. Omitted = single-level
    /// alert, i.e. exactly the current behaviour. Must be strictly less severe than `threshold` —
    /// "less severe" is operator-dependent, so `>` requires a smaller value and
    /// `<` a larger one; `=`/`!=`/`contains` reject it outright.
    #[serde(rename = "warning_threshold", skip_serializing_if = "Option::is_none")]
    #[serde(default)]
    #[schema(example = 50)]
    pub warning_threshold_count: Option<i64>,

    /// Whether a Warning-level match sends a notification. Defaults to true —
    /// opting out is explicit. Set false for "page me only on critical" —
    /// warnings still update state, history and the UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(example = true)]
    pub notify_on_warning: Option<bool>,

    /// How often (in minutes) to run the alert query. Used with frequency_type="minutes".
    #[serde(rename = "frequency")]
    #[serde(default)]
    #[schema(example = 5)]
    pub frequency_minutes: i64,

    /// Cron expression for scheduling. Used with frequency_type="cron".
    #[serde(default)]
    #[schema(example = "0 */5 * * *")]
    pub cron: String,

    /// Schedule type: "minutes" for interval-based or "cron" for cron expressions.
    /// `None` means the field was omitted. Kept optional (rather than defaulting
    /// to "minutes") so composite alerts can reject an explicit `frequency_type`
    /// even when its value equals the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frequency_type: Option<FrequencyType>,

    /// Silence period in minutes after an alert fires before it can fire again.
    #[serde(rename = "silence")]
    #[serde(default)]
    #[schema(example = 60)]
    pub silence_minutes: i64,

    /// Timezone for cron scheduling (e.g., "America/New_York").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,

    /// Tolerance in seconds for time-based comparisons.
    #[serde(rename = "tolerance_in_secs")]
    #[serde(default)]
    pub tolerance_seconds: Option<i64>,

    /// Whether to align query time windows to period boundaries.
    #[serde(default = "default_align_time")]
    pub align_time: bool,
}

#[derive(Clone, Default, Debug, Serialize, Deserialize, ToSchema, PartialEq)]
pub struct CompareHistoricData {
    #[serde(rename = "offSet")]
    pub offset: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub enum FrequencyType {
    #[serde(rename = "cron")]
    Cron,

    #[serde(rename = "minutes")]
    #[default]
    Minutes,
}

/// Query configuration for alert evaluation.
///
/// Supports three query types:
/// - **sql**: Use a SQL query that returns aggregated results
/// - **promql**: Use a PromQL expression for metrics
/// - **custom**: Use UI-defined conditions with optional aggregation
///
/// ## SQL Example
/// ```json
/// {
///     "type": "sql",
///     "sql": "SELECT count(*) as count FROM \"default\" WHERE level = 'error'"
/// }
/// ```
///
/// ## PromQL Example
/// ```json
/// {
///     "type": "promql",
///     "promql": "rate(http_requests_total{status=\"500\"}[5m])",
///     "promql_condition": {
///         "column": "value",
///         "operator": ">",
///         "value": 10
///     }
/// }
/// ```
///
/// ## Custom with Aggregation Example
/// ```json
/// {
///     "type": "custom",
///     "aggregation": {
///         "group_by": ["service"],
///         "function": "count",
///         "having": {
///             "column": "count",
///             "operator": ">=",
///             "value": 100
///         }
///     }
/// }
/// ```
#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema, PartialEq)]
pub struct QueryCondition {
    /// Type of query: "sql", "promql", or "custom"
    #[serde(default)]
    #[serde(rename = "type")]
    pub query_type: QueryType,

    /// Filter conditions for "custom" query type. Supports both V1 (flat) and V2 (nested) formats.
    #[schema(value_type = Option<Object>)]
    pub conditions: Option<meta_alerts::AlertConditionParams>,

    /// SQL query string. Used with type="sql". Query should return aggregated results
    /// that can be compared against the trigger threshold.
    #[schema(example = "SELECT count(*) as count FROM \"default\" WHERE level = 'error'")]
    pub sql: Option<String>,

    /// PromQL expression. Used with type="promql".
    #[schema(example = "rate(http_requests_total{status=\"500\"}[5m])")]
    pub promql: Option<String>,

    /// Condition to apply to PromQL results. Required with type="promql".
    pub promql_condition: Option<Condition>,
    /// Optional WARNING value for the PromQL condition, sharing
    /// `promql_condition.operator` with critical. Omitted = single-level.
    // Lenient: reached through CreateAlertRequestBody's `#[serde(flatten)]`,
    // which buffers via `Value`, where `arbitrary_precision` makes a number a
    // map. Without this a FRACTIONAL warning is rejected while an integer one
    // is accepted. Both branches found this independently; `de_opt_f64` is the
    // local helper and `config::meta::slo::lenient_f64` the shared one used
    // where this helper is not reachable.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "de_opt_f64"
    )]
    #[schema(example = 300.0)]
    pub promql_warning_value: Option<f64>,

    /// Evaluate and page per SERIES rather than collapsing the query to one
    /// verdict (M-9). PromQL's counterpart to `aggregation.multi_alert`; the
    /// group key is the series' full label set, chosen by the expression's own
    /// `by (…)` clause.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub promql_multi_alert: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    /// Match returned PromQL series by presence without separate value thresholds.
    pub promql_rule_mode: bool,

    /// Aggregation configuration for "custom" query type.
    pub aggregation: Option<Aggregation>,

    /// Optional VRL (Vector Remap Language) function for data transformation.
    #[serde(default)]
    pub vrl_function: Option<String>,

    /// Search event type classification.
    #[serde(default)]
    pub search_event_type: Option<SearchEventType>,

    /// Historical comparison periods for anomaly detection.
    #[serde(default)]
    pub multi_time_range: Option<Vec<CompareHistoricData>>,

    /// SLO condition. Required with type="slo" (Feature 5, D42).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Object>)]
    pub slo_condition: Option<config::meta::slo::condition::SloCondition>,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema, PartialEq)]
pub struct Aggregation {
    pub group_by: Option<Vec<String>>,
    pub function: AggFunction,
    /// CRITICAL threshold for the aggregate value.
    pub having: Condition,
    /// Optional WARNING threshold, sharing `having.operator` and
    /// `having.column` with critical. Omitted = single-level aggregation
    /// alert. Must be strictly less severe than `having.value` — direction
    /// depends on the operator.
    // Same lenient deserialization as `promql_warning_value`, same reason.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "de_opt_f64"
    )]
    #[schema(example = 50.0)]
    pub warning_value: Option<f64>,
    /// Opt in to per-group evaluation (multi-alerts): each group gets its own
    /// level, state row and notifications. Omitted = `false` = the alert
    /// evaluates as a single collapsed result, exactly as before.
    ///
    /// Requires a non-empty `group_by`, an orderable `having.operator`, and
    /// "any group" count thresholds — see `alerts_2.md` M-9/M-10.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[schema(example = false)]
    pub multi_alert: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub enum AggFunction {
    #[serde(rename = "avg")]
    Avg,
    #[serde(rename = "min")]
    Min,
    #[serde(rename = "max")]
    Max,
    #[serde(rename = "sum")]
    Sum,
    #[serde(rename = "count")]
    Count,
    #[serde(rename = "median")]
    Median,
    #[serde(rename = "p50")]
    P50,
    #[serde(rename = "p75")]
    P75,
    #[serde(rename = "p90")]
    P90,
    #[serde(rename = "p95")]
    P95,
    #[serde(rename = "p99")]
    P99,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub enum QueryType {
    #[default]
    #[serde(rename = "custom")]
    Custom,
    #[serde(rename = "sql")]
    SQL,
    #[serde(rename = "promql")]
    PromQL,
    /// Feature 5 (D28). An SLO alert reads precomputed SLO status rather than
    /// running a query.
    #[serde(rename = "slo")]
    Slo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Condition {
    pub column: String,
    pub operator: Operator,
    #[schema(value_type = Object)]
    pub value: JsonValue,
    #[serde(default)]
    pub ignore_case: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub case_insensitive: Option<bool>,
}

/// Comparison operator; `In` to `ReNotMatch` are only valid in condition trees, not thresholds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema, Default)]
pub enum Operator {
    #[serde(rename = "=")]
    #[default]
    EqualTo,
    #[serde(rename = "!=")]
    NotEqualTo,
    #[serde(rename = ">")]
    GreaterThan,
    #[serde(rename = ">=")]
    GreaterThanEquals,
    #[serde(rename = "<")]
    LessThan,
    #[serde(rename = "<=")]
    LessThanEquals,
    Contains,
    NotContains,
    IsNull,
    IsNotNull,
    IsEmpty,
    IsNotEmpty,
    In,
    NotIn,
    StartsWith,
    EndsWith,
    ReMatch,
    ReNotMatch,
}

#[derive(Hash, Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum SearchEventType {
    UI,
    Dashboards,
    Reports,
    Alerts,
    Values,
    Other,
    RUM,
    DerivedStream,
    SearchJob,
    Download,
    Insights,
    #[serde(rename = "public_dashboard")]
    PublicDashboard,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize, ToSchema, Hash)]
#[serde(rename_all = "lowercase")]
pub enum StreamType {
    #[default]
    Logs,
    Metrics,
    Traces,
    Profiles,
    #[serde(rename = "enrichment_tables")]
    EnrichmentTables,
    #[serde(rename = "file_list")]
    Filelist,
    Metadata,
    Index,
}

// Translation functions from models in the config::meta module to models the
// http::models module.

impl From<(meta_alerts::alert::Alert, Option<Trigger>)> for Alert {
    fn from(value: (meta_alerts::alert::Alert, Option<Trigger>)) -> Self {
        let (alert, trigger) = value;
        let (last_triggered_at, last_satisfied_at) = (
            alert.get_last_triggered_at(trigger.as_ref()),
            alert.get_last_satisfied_at(trigger.as_ref()),
        );
        Self {
            id: alert.id,
            name: alert.name,
            org_id: alert.org_id,
            stream_type: alert.stream_type.into(),
            stream_name: alert.stream_name,
            is_real_time: alert.is_real_time,
            query_condition: alert.query_condition.into(),
            trigger_condition: alert.trigger_condition.into(),
            destinations: alert.destinations,
            recovery_destinations: alert.recovery_destinations,
            warning_destinations: alert.warning_destinations,
            template: alert.template,
            context_attributes: alert.context_attributes,
            row_template: alert.row_template,
            row_template_type: alert.row_template_type,
            description: alert.description,
            enabled: alert.enabled,
            tz_offset: alert.tz_offset,
            last_triggered_at,
            last_satisfied_at,
            owner: alert.owner,
            updated_at: alert.updated_at.map(|t| t.timestamp()),
            last_edited_by: alert.last_edited_by,
            creates_incident: alert.creates_incident,
            workflows: alert.workflows,
            priority: alert.priority,
            tags: alert.tags,
            oncall_team: alert.oncall_team,
            runbook_url: alert.runbook_url,
            incident_title_template: alert.incident_title_template,
            scheduler_job_present: None,
            pending_period_sec: alert.pending_period_sec,
            notify_on_recovery: alert.notify_on_recovery,
            keep_firing_for: alert.keep_firing_for,
            suppress_repeats: alert.suppress_repeats,
            suppression: alert.suppression,
        }
    }
}

impl From<meta_alerts::TriggerCondition> for TriggerCondition {
    fn from(value: meta_alerts::TriggerCondition) -> Self {
        Self {
            period_minutes: value.period,
            operator: value.operator.into(),
            threshold_count: value.threshold,
            warning_threshold_count: value.warning_threshold,
            notify_on_warning: value.notify_on_warning,
            frequency_minutes: value.frequency / 60,
            cron: value.cron,
            frequency_type: Some(value.frequency_type.into()),
            silence_minutes: value.silence,
            timezone: value.timezone,
            tolerance_seconds: value.tolerance_in_secs,
            align_time: value.align_time,
        }
    }
}

impl From<meta_alerts::CompareHistoricData> for CompareHistoricData {
    fn from(value: meta_alerts::CompareHistoricData) -> Self {
        Self {
            offset: value.offset,
        }
    }
}

impl From<meta_alerts::FrequencyType> for FrequencyType {
    fn from(value: meta_alerts::FrequencyType) -> Self {
        match value {
            meta_alerts::FrequencyType::Cron => Self::Cron,
            meta_alerts::FrequencyType::Minutes => Self::Minutes,
        }
    }
}

impl From<meta_alerts::QueryCondition> for QueryCondition {
    fn from(value: meta_alerts::QueryCondition) -> Self {
        Self {
            query_type: value.query_type.into(),
            // Pass AlertConditionParams directly (supports both V1 and V2)
            conditions: value.conditions,
            sql: value.sql,
            promql: value.promql,
            promql_condition: value.promql_condition.map(|pc| pc.into()),
            promql_warning_value: value.promql_warning_value,
            promql_multi_alert: value.promql_multi_alert,
            promql_rule_mode: value.promql_rule_mode,
            aggregation: value.aggregation.map(|a| a.into()),
            vrl_function: value.vrl_function,
            search_event_type: value.search_event_type.map(|t| t.into()),
            multi_time_range: value
                .multi_time_range
                .map(|cs| cs.into_iter().map(|c| c.into()).collect()),
            slo_condition: value.slo_condition,
        }
    }
}

impl From<meta_alerts::Aggregation> for Aggregation {
    fn from(value: meta_alerts::Aggregation) -> Self {
        Self {
            group_by: value.group_by,
            function: value.function.into(),
            having: value.having.into(),
            warning_value: value.warning_value,
            multi_alert: value.multi_alert,
        }
    }
}

impl From<meta_alerts::AggFunction> for AggFunction {
    fn from(value: meta_alerts::AggFunction) -> Self {
        match value {
            meta_alerts::AggFunction::Avg => Self::Avg,
            meta_alerts::AggFunction::Min => Self::Min,
            meta_alerts::AggFunction::Max => Self::Max,
            meta_alerts::AggFunction::Sum => Self::Sum,
            meta_alerts::AggFunction::Count => Self::Count,
            meta_alerts::AggFunction::Median => Self::Median,
            meta_alerts::AggFunction::P50 => Self::P50,
            meta_alerts::AggFunction::P75 => Self::P75,
            meta_alerts::AggFunction::P90 => Self::P90,
            meta_alerts::AggFunction::P95 => Self::P95,
            meta_alerts::AggFunction::P99 => Self::P99,
        }
    }
}

impl From<meta_alerts::QueryType> for QueryType {
    fn from(value: meta_alerts::QueryType) -> Self {
        match value {
            meta_alerts::QueryType::Custom => Self::Custom,
            meta_alerts::QueryType::SQL => Self::SQL,
            meta_alerts::QueryType::PromQL => Self::PromQL,
            meta_alerts::QueryType::Slo => Self::Slo,
        }
    }
}

impl From<meta_alerts::Condition> for Condition {
    fn from(value: meta_alerts::Condition) -> Self {
        Self {
            column: value.column,
            operator: value.operator.into(),
            value: value.value,
            ignore_case: value.ignore_case,
            case_insensitive: value.case_insensitive,
        }
    }
}

impl From<meta_alerts::Operator> for Operator {
    fn from(value: meta_alerts::Operator) -> Self {
        match value {
            meta_alerts::Operator::EqualTo => Self::EqualTo,
            meta_alerts::Operator::NotEqualTo => Self::NotEqualTo,
            meta_alerts::Operator::GreaterThan => Self::GreaterThan,
            meta_alerts::Operator::GreaterThanEquals => Self::GreaterThanEquals,
            meta_alerts::Operator::LessThan => Self::LessThan,
            meta_alerts::Operator::LessThanEquals => Self::LessThanEquals,
            meta_alerts::Operator::Contains => Self::Contains,
            meta_alerts::Operator::NotContains => Self::NotContains,
            meta_alerts::Operator::IsNull => Self::IsNull,
            meta_alerts::Operator::IsNotNull => Self::IsNotNull,
            meta_alerts::Operator::IsEmpty => Self::IsEmpty,
            meta_alerts::Operator::IsNotEmpty => Self::IsNotEmpty,
            meta_alerts::Operator::In => Self::In,
            meta_alerts::Operator::NotIn => Self::NotIn,
            meta_alerts::Operator::StartsWith => Self::StartsWith,
            meta_alerts::Operator::EndsWith => Self::EndsWith,
            meta_alerts::Operator::ReMatch => Self::ReMatch,
            meta_alerts::Operator::ReNotMatch => Self::ReNotMatch,
        }
    }
}

impl From<meta_search::SearchEventType> for SearchEventType {
    fn from(value: meta_search::SearchEventType) -> Self {
        match value {
            meta_search::SearchEventType::UI => Self::UI,
            meta_search::SearchEventType::Dashboards => Self::Dashboards,
            meta_search::SearchEventType::Reports => Self::Reports,
            meta_search::SearchEventType::Alerts => Self::Alerts,
            meta_search::SearchEventType::Values => Self::Values,
            meta_search::SearchEventType::Other => Self::Other,
            meta_search::SearchEventType::RUM => Self::RUM,
            meta_search::SearchEventType::DerivedStream => Self::DerivedStream,
            meta_search::SearchEventType::SearchJob => Self::SearchJob,
            meta_search::SearchEventType::Download => Self::Download,
            meta_search::SearchEventType::Insights => Self::Insights,
            meta_search::SearchEventType::PublicDashboard => Self::PublicDashboard,
            // Not an alert type: an alert saved as the Advisor would leave query history.
            meta_search::SearchEventType::TelemetryAdvisor => Self::Other,
        }
    }
}

impl From<meta_stream::StreamType> for StreamType {
    fn from(value: meta_stream::StreamType) -> Self {
        match value {
            meta_stream::StreamType::Logs => Self::Logs,
            meta_stream::StreamType::Metrics => Self::Metrics,
            meta_stream::StreamType::Traces => Self::Traces,
            meta_stream::StreamType::Profiles => Self::Profiles,
            meta_stream::StreamType::ServiceGraph => Self::Metadata, // ServiceGraph not
            // alertable, map to
            // Metadata
            meta_stream::StreamType::EnrichmentTables => Self::EnrichmentTables,
            meta_stream::StreamType::Filelist => Self::Filelist,
            meta_stream::StreamType::Metadata => Self::Metadata,
            meta_stream::StreamType::Index => Self::Index,
        }
    }
}

// Translation functions from models in the http::models module to models in the
// config::meta module.

impl From<Alert> for meta_alerts::alert::Alert {
    fn from(value: Alert) -> Self {
        let mut alert: meta_alerts::alert::Alert = Default::default();
        alert.id = value.id;
        alert.name = value.name;
        alert.org_id = value.org_id;
        alert.stream_type = value.stream_type.into();
        alert.stream_name = value.stream_name;
        alert.is_real_time = value.is_real_time;
        alert.query_condition = value.query_condition.into();
        alert.trigger_condition = value.trigger_condition.into();
        alert.destinations = value.destinations;
        alert.template = value.template;
        alert.context_attributes = value.context_attributes;
        alert.row_template = value.row_template;
        alert.row_template_type = value.row_template_type;
        alert.description = value.description;
        alert.enabled = value.enabled;
        alert.tz_offset = value.tz_offset;
        alert.owner = value.owner;
        alert.creates_incident = value.creates_incident;
        alert.workflows = value.workflows;
        alert.priority = value.priority;
        alert.tags = value.tags;
        // An empty string is how a form clears a select; it must mean the same
        // as absent, or the alert would carry a team id of "" that matches no
        // team and pages nobody.
        alert.oncall_team = value.oncall_team.filter(|t| !t.trim().is_empty());
        // Same empty-string-is-absent rule: a form clears a text input by
        // sending "", and a stored "" would render as a link to nowhere.
        alert.runbook_url = value.runbook_url.filter(|u| !u.trim().is_empty());
        alert.incident_title_template = value
            .incident_title_template
            .filter(|t| !t.trim().is_empty());
        alert.pending_period_sec = value.pending_period_sec;
        alert.notify_on_recovery = value.notify_on_recovery;
        alert.recovery_destinations = value.recovery_destinations;
        alert.warning_destinations = value.warning_destinations;
        alert.keep_firing_for = value.keep_firing_for.max(0);
        alert.suppress_repeats = value.suppress_repeats;
        alert.suppression = value.suppression;
        alert.normalize_promql_rule_mode();

        alert
    }
}

impl From<TriggerCondition> for meta_alerts::TriggerCondition {
    fn from(value: TriggerCondition) -> Self {
        Self {
            align_time: value.align_time,
            period: value.period_minutes,
            operator: value.operator.into(),
            threshold: value.threshold_count,
            warning_threshold: value.warning_threshold_count,
            notify_on_warning: value.notify_on_warning,
            // `From` cannot fail; `prepare_alert` rejects the saturated value
            frequency: value.frequency_minutes.saturating_mul(60),
            cron: value.cron,
            frequency_type: value.frequency_type.unwrap_or_default().into(),
            silence: value.silence_minutes,
            timezone: value.timezone,
            tolerance_in_secs: value.tolerance_seconds,
        }
    }
}

impl From<CompareHistoricData> for meta_alerts::CompareHistoricData {
    fn from(value: CompareHistoricData) -> Self {
        Self {
            offset: value.offset,
        }
    }
}

impl From<FrequencyType> for meta_alerts::FrequencyType {
    fn from(value: FrequencyType) -> Self {
        match value {
            FrequencyType::Cron => Self::Cron,
            FrequencyType::Minutes => Self::Minutes,
        }
    }
}

impl From<QueryCondition> for meta_alerts::QueryCondition {
    fn from(value: QueryCondition) -> Self {
        Self {
            query_type: value.query_type.into(),
            // Pass AlertConditionParams directly (supports both V1 and V2)
            conditions: value.conditions,
            sql: value.sql,
            promql: value.promql,
            promql_condition: value.promql_condition.map(|pc| pc.into()),
            promql_warning_value: value.promql_warning_value,
            promql_multi_alert: value.promql_multi_alert,
            promql_rule_mode: value.promql_rule_mode,
            aggregation: value.aggregation.map(|a| a.into()),
            vrl_function: value.vrl_function,
            search_event_type: value.search_event_type.map(|t| t.into()),
            multi_time_range: value
                .multi_time_range
                .map(|cs| cs.into_iter().map(|c| c.into()).collect()),
            slo_condition: value.slo_condition,
        }
    }
}

impl From<Aggregation> for meta_alerts::Aggregation {
    fn from(value: Aggregation) -> Self {
        Self {
            group_by: value.group_by,
            function: value.function.into(),
            having: value.having.into(),
            warning_value: value.warning_value,
            multi_alert: value.multi_alert,
        }
    }
}

impl From<AggFunction> for meta_alerts::AggFunction {
    fn from(value: AggFunction) -> Self {
        match value {
            AggFunction::Avg => Self::Avg,
            AggFunction::Min => Self::Min,
            AggFunction::Max => Self::Max,
            AggFunction::Sum => Self::Sum,
            AggFunction::Count => Self::Count,
            AggFunction::Median => Self::Median,
            AggFunction::P50 => Self::P50,
            AggFunction::P75 => Self::P75,
            AggFunction::P90 => Self::P90,
            AggFunction::P95 => Self::P95,
            AggFunction::P99 => Self::P99,
        }
    }
}

impl From<QueryType> for meta_alerts::QueryType {
    fn from(value: QueryType) -> Self {
        match value {
            QueryType::Custom => Self::Custom,
            QueryType::SQL => Self::SQL,
            QueryType::PromQL => Self::PromQL,
            QueryType::Slo => Self::Slo,
        }
    }
}

impl From<Condition> for meta_alerts::Condition {
    fn from(value: Condition) -> Self {
        Self {
            column: value.column,
            operator: value.operator.into(),
            value: value.value,
            ignore_case: value.ignore_case,
            case_insensitive: value.case_insensitive,
        }
    }
}

impl From<Operator> for meta_alerts::Operator {
    fn from(value: Operator) -> Self {
        match value {
            Operator::EqualTo => Self::EqualTo,
            Operator::NotEqualTo => Self::NotEqualTo,
            Operator::GreaterThan => Self::GreaterThan,
            Operator::GreaterThanEquals => Self::GreaterThanEquals,
            Operator::LessThan => Self::LessThan,
            Operator::LessThanEquals => Self::LessThanEquals,
            Operator::Contains => Self::Contains,
            Operator::NotContains => Self::NotContains,
            Operator::IsNull => Self::IsNull,
            Operator::IsNotNull => Self::IsNotNull,
            Operator::IsEmpty => Self::IsEmpty,
            Operator::IsNotEmpty => Self::IsNotEmpty,
            Operator::In => Self::In,
            Operator::NotIn => Self::NotIn,
            Operator::StartsWith => Self::StartsWith,
            Operator::EndsWith => Self::EndsWith,
            Operator::ReMatch => Self::ReMatch,
            Operator::ReNotMatch => Self::ReNotMatch,
        }
    }
}

impl From<SearchEventType> for meta_search::SearchEventType {
    fn from(value: SearchEventType) -> Self {
        match value {
            SearchEventType::UI => Self::UI,
            SearchEventType::Dashboards => Self::Dashboards,
            SearchEventType::Reports => Self::Reports,
            SearchEventType::Alerts => Self::Alerts,
            SearchEventType::Values => Self::Values,
            SearchEventType::Other => Self::Other,
            SearchEventType::RUM => Self::RUM,
            SearchEventType::DerivedStream => Self::DerivedStream,
            SearchEventType::SearchJob => Self::SearchJob,
            SearchEventType::Download => Self::Download,
            SearchEventType::Insights => Self::Insights,
            SearchEventType::PublicDashboard => Self::PublicDashboard,
        }
    }
}

impl From<StreamType> for meta_stream::StreamType {
    fn from(value: StreamType) -> Self {
        match value {
            StreamType::Logs => Self::Logs,
            StreamType::Metrics => Self::Metrics,
            StreamType::Traces => Self::Traces,
            StreamType::Profiles => Self::Profiles,
            StreamType::EnrichmentTables => Self::EnrichmentTables,
            StreamType::Filelist => Self::Filelist,
            StreamType::Metadata => Self::Metadata,
            StreamType::Index => Self::Index,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_query_condition_v2_deserialization() {
        // Test that the API layer can deserialize V2 conditions
        let json = r#"{
            "type": "custom",
            "conditions": {
                "version": 2,
                "conditions": {
                    "filterType": "group",
                    "logicalOperator": "AND",
                    "conditions": [
                        {
                            "filterType": "condition",
                            "type": "condition",
                            "column": "level",
                            "operator": "=",
                            "value": "error",
                            "logicalOperator": "AND"
                        },
                        {
                            "filterType": "condition",
                            "type": "condition",
                            "column": "service",
                            "operator": "=",
                            "value": "api",
                            "logicalOperator": "OR"
                        }
                    ]
                }
            },
            "sql": null,
            "promql": null,
            "aggregation": null,
            "promql_condition": null,
            "vrl_function": null,
            "search_event_type": null,
            "multi_time_range": null
        }"#;

        let result: Result<QueryCondition, _> = serde_json::from_str(json);
        assert!(
            result.is_ok(),
            "V2 deserialization failed: {:?}",
            result.err()
        );

        let query_cond = result.unwrap();
        assert_eq!(query_cond.query_type, QueryType::Custom);
        assert!(query_cond.conditions.is_some());

        // Verify it's V2
        match query_cond.conditions.unwrap() {
            meta_alerts::AlertConditionParams::V2(group) => {
                assert_eq!(group.filter_type, "group");
                assert_eq!(group.conditions.len(), 2);
            }
            _ => panic!("Expected V2 variant"),
        }
    }

    #[test]
    fn test_query_condition_v1_deserialization() {
        // Test that the API layer still supports V1 conditions
        let json = r#"{
            "type": "custom",
            "conditions": {
                "and": [
                    {
                        "column": "level",
                        "operator": "=",
                        "value": "error",
                        "ignore_case": false
                    },
                    {
                        "column": "service",
                        "operator": "=",
                        "value": "api",
                        "ignore_case": false
                    }
                ]
            },
            "sql": null,
            "promql": null,
            "aggregation": null,
            "promql_condition": null,
            "vrl_function": null,
            "search_event_type": null,
            "multi_time_range": null
        }"#;

        let result: Result<QueryCondition, _> = serde_json::from_str(json);
        assert!(
            result.is_ok(),
            "V1 deserialization failed: {:?}",
            result.err()
        );

        let query_cond = result.unwrap();
        assert!(query_cond.conditions.is_some());

        // Verify it's V1
        match query_cond.conditions.unwrap() {
            meta_alerts::AlertConditionParams::V1(_) => {}
            _ => panic!("Expected V1 variant"),
        }
    }

    #[test]
    fn test_agg_function_from_meta_all_variants() {
        use meta_alerts::AggFunction as M;
        assert!(matches!(AggFunction::from(M::Avg), AggFunction::Avg));
        assert!(matches!(AggFunction::from(M::Min), AggFunction::Min));
        assert!(matches!(AggFunction::from(M::Max), AggFunction::Max));
        assert!(matches!(AggFunction::from(M::Sum), AggFunction::Sum));
        assert!(matches!(AggFunction::from(M::Count), AggFunction::Count));
        assert!(matches!(AggFunction::from(M::Median), AggFunction::Median));
        assert!(matches!(AggFunction::from(M::P50), AggFunction::P50));
        assert!(matches!(AggFunction::from(M::P75), AggFunction::P75));
        assert!(matches!(AggFunction::from(M::P90), AggFunction::P90));
        assert!(matches!(AggFunction::from(M::P95), AggFunction::P95));
        assert!(matches!(AggFunction::from(M::P99), AggFunction::P99));
    }

    #[test]
    fn test_agg_function_to_meta_all_variants() {
        use meta_alerts::AggFunction as M;
        assert!(matches!(M::from(AggFunction::Avg), M::Avg));
        assert!(matches!(M::from(AggFunction::Min), M::Min));
        assert!(matches!(M::from(AggFunction::Max), M::Max));
        assert!(matches!(M::from(AggFunction::Sum), M::Sum));
        assert!(matches!(M::from(AggFunction::Count), M::Count));
        assert!(matches!(M::from(AggFunction::Median), M::Median));
        assert!(matches!(M::from(AggFunction::P50), M::P50));
        assert!(matches!(M::from(AggFunction::P75), M::P75));
        assert!(matches!(M::from(AggFunction::P90), M::P90));
        assert!(matches!(M::from(AggFunction::P95), M::P95));
        assert!(matches!(M::from(AggFunction::P99), M::P99));
    }

    #[test]
    fn test_query_type_from_meta_all_variants() {
        use meta_alerts::QueryType as M;
        assert!(matches!(QueryType::from(M::Custom), QueryType::Custom));
        assert!(matches!(QueryType::from(M::SQL), QueryType::SQL));
        assert!(matches!(QueryType::from(M::PromQL), QueryType::PromQL));
    }

    #[test]
    fn test_query_type_to_meta_all_variants() {
        use meta_alerts::QueryType as M;
        assert!(matches!(M::from(QueryType::Custom), M::Custom));
        assert!(matches!(M::from(QueryType::SQL), M::SQL));
        assert!(matches!(M::from(QueryType::PromQL), M::PromQL));
    }

    #[test]
    fn test_operator_from_meta_all_variants() {
        use meta_alerts::Operator as M;
        assert!(matches!(Operator::from(M::EqualTo), Operator::EqualTo));
        assert!(matches!(
            Operator::from(M::NotEqualTo),
            Operator::NotEqualTo
        ));
        assert!(matches!(
            Operator::from(M::GreaterThan),
            Operator::GreaterThan
        ));
        assert!(matches!(
            Operator::from(M::GreaterThanEquals),
            Operator::GreaterThanEquals
        ));
        assert!(matches!(Operator::from(M::LessThan), Operator::LessThan));
        assert!(matches!(
            Operator::from(M::LessThanEquals),
            Operator::LessThanEquals
        ));
        assert!(matches!(Operator::from(M::Contains), Operator::Contains));
        assert!(matches!(
            Operator::from(M::NotContains),
            Operator::NotContains
        ));
    }

    #[test]
    fn test_operator_to_meta_all_variants() {
        use meta_alerts::Operator as M;
        assert!(matches!(M::from(Operator::EqualTo), M::EqualTo));
        assert!(matches!(M::from(Operator::NotEqualTo), M::NotEqualTo));
        assert!(matches!(M::from(Operator::GreaterThan), M::GreaterThan));
        assert!(matches!(
            M::from(Operator::GreaterThanEquals),
            M::GreaterThanEquals
        ));
        assert!(matches!(M::from(Operator::LessThan), M::LessThan));
        assert!(matches!(
            M::from(Operator::LessThanEquals),
            M::LessThanEquals
        ));
        assert!(matches!(M::from(Operator::Contains), M::Contains));
        assert!(matches!(M::from(Operator::NotContains), M::NotContains));
    }

    #[test]
    fn test_search_event_type_from_meta_all_variants() {
        use meta_search::SearchEventType as M;
        assert!(matches!(SearchEventType::from(M::UI), SearchEventType::UI));
        assert!(matches!(
            SearchEventType::from(M::Dashboards),
            SearchEventType::Dashboards
        ));
        assert!(matches!(
            SearchEventType::from(M::Reports),
            SearchEventType::Reports
        ));
        assert!(matches!(
            SearchEventType::from(M::Alerts),
            SearchEventType::Alerts
        ));
        assert!(matches!(
            SearchEventType::from(M::Values),
            SearchEventType::Values
        ));
        assert!(matches!(
            SearchEventType::from(M::Other),
            SearchEventType::Other
        ));
        assert!(matches!(
            SearchEventType::from(M::RUM),
            SearchEventType::RUM
        ));
        assert!(matches!(
            SearchEventType::from(M::DerivedStream),
            SearchEventType::DerivedStream
        ));
        assert!(matches!(
            SearchEventType::from(M::SearchJob),
            SearchEventType::SearchJob
        ));
        assert!(matches!(
            SearchEventType::from(M::Download),
            SearchEventType::Download
        ));
        assert!(matches!(
            SearchEventType::from(M::Insights),
            SearchEventType::Insights
        ));
        assert!(matches!(
            SearchEventType::from(M::TelemetryAdvisor),
            SearchEventType::Other
        ));
    }

    #[test]
    fn test_search_event_type_to_meta_all_variants() {
        use meta_search::SearchEventType as M;
        assert!(matches!(M::from(SearchEventType::UI), M::UI));
        assert!(matches!(
            M::from(SearchEventType::Dashboards),
            M::Dashboards
        ));
        assert!(matches!(M::from(SearchEventType::Reports), M::Reports));
        assert!(matches!(M::from(SearchEventType::Alerts), M::Alerts));
        assert!(matches!(M::from(SearchEventType::Values), M::Values));
        assert!(matches!(M::from(SearchEventType::Other), M::Other));
        assert!(matches!(M::from(SearchEventType::RUM), M::RUM));
        assert!(matches!(
            M::from(SearchEventType::DerivedStream),
            M::DerivedStream
        ));
        assert!(matches!(M::from(SearchEventType::SearchJob), M::SearchJob));
        assert!(matches!(M::from(SearchEventType::Download), M::Download));
        assert!(matches!(M::from(SearchEventType::Insights), M::Insights));
        assert!(matches!(
            M::from(SearchEventType::PublicDashboard),
            M::PublicDashboard
        ));
    }

    #[test]
    fn test_stream_type_from_meta_all_variants() {
        use meta_stream::StreamType as M;
        assert!(matches!(StreamType::from(M::Logs), StreamType::Logs));
        assert!(matches!(StreamType::from(M::Metrics), StreamType::Metrics));
        assert!(matches!(StreamType::from(M::Traces), StreamType::Traces));
        assert!(matches!(
            StreamType::from(M::EnrichmentTables),
            StreamType::EnrichmentTables
        ));
        assert!(matches!(
            StreamType::from(M::Filelist),
            StreamType::Filelist
        ));
        assert!(matches!(
            StreamType::from(M::Metadata),
            StreamType::Metadata
        ));
        assert!(matches!(StreamType::from(M::Index), StreamType::Index));
        // ServiceGraph maps to Metadata
        assert!(matches!(
            StreamType::from(M::ServiceGraph),
            StreamType::Metadata
        ));
    }

    #[test]
    fn test_stream_type_to_meta_all_variants() {
        use meta_stream::StreamType as M;
        assert!(matches!(M::from(StreamType::Logs), M::Logs));
        assert!(matches!(M::from(StreamType::Metrics), M::Metrics));
        assert!(matches!(M::from(StreamType::Traces), M::Traces));
        assert!(matches!(
            M::from(StreamType::EnrichmentTables),
            M::EnrichmentTables
        ));
        assert!(matches!(M::from(StreamType::Filelist), M::Filelist));
        assert!(matches!(M::from(StreamType::Metadata), M::Metadata));
        assert!(matches!(M::from(StreamType::Index), M::Index));
    }

    #[test]
    fn test_frequency_type_roundtrip() {
        use meta_alerts::FrequencyType as M;
        assert!(matches!(FrequencyType::from(M::Cron), FrequencyType::Cron));
        assert!(matches!(
            FrequencyType::from(M::Minutes),
            FrequencyType::Minutes
        ));
        assert!(matches!(M::from(FrequencyType::Cron), M::Cron));
        assert!(matches!(M::from(FrequencyType::Minutes), M::Minutes));
    }

    #[test]
    fn test_alert_skip_fields_absent_when_default() {
        let alert: Alert = serde_json::from_value(serde_json::json!({})).unwrap();
        let json = serde_json::to_value(&alert).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("template"));
        assert!(!obj.contains_key("context_attributes"));
        assert!(!obj.contains_key("updated_at"));
    }

    #[test]
    fn test_alert_skip_fields_present_when_some() {
        let mut alert: Alert = serde_json::from_value(serde_json::json!({})).unwrap();
        alert.template = Some("my-template".to_string());
        alert.context_attributes = Some(HashMap::from([("env".to_string(), "prod".to_string())]));
        alert.updated_at = Some(1_700_000_000);
        let json = serde_json::to_value(&alert).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("template"));
        assert!(obj.contains_key("context_attributes"));
        assert!(obj.contains_key("updated_at"));
    }

    #[test]
    fn test_request_with_deduplication_still_saves_without_it() {
        let alert: Alert = serde_json::from_value(serde_json::json!({
            "name": "a",
            "deduplication": {
                "enabled": true,
                "fingerprint_fields": ["host"],
                "time_window_minutes": 30,
                "grouping": {"enabled": true, "group_wait_seconds": 30}
            }
        }))
        .unwrap();
        let saved: meta_alerts::alert::Alert = alert.into();
        let json = serde_json::to_value(&saved).unwrap();
        assert_eq!(json["name"], "a");
        assert!(!json.as_object().unwrap().contains_key("deduplication"));
    }

    #[test]
    fn test_trigger_condition_timezone_none_absent() {
        let tc = TriggerCondition {
            timezone: None,
            ..TriggerCondition::default()
        };
        let json = serde_json::to_value(&tc).unwrap();
        assert!(!json.as_object().unwrap().contains_key("timezone"));
    }

    #[test]
    fn test_trigger_condition_timezone_some_present() {
        let tc = TriggerCondition {
            timezone: Some("America/New_York".to_string()),
            ..TriggerCondition::default()
        };
        let json = serde_json::to_value(&tc).unwrap();
        assert!(json.as_object().unwrap().contains_key("timezone"));
    }

    #[test]
    fn test_compare_historic_data_from_meta() {
        let meta = meta_alerts::CompareHistoricData {
            offset: "1h".to_string(),
        };
        let converted = CompareHistoricData::from(meta);
        assert_eq!(converted.offset, "1h");
    }

    #[test]
    fn test_condition_roundtrip() {
        use meta_alerts::Condition as MetaCondition;
        let meta = MetaCondition {
            column: "level".to_string(),
            operator: meta_alerts::Operator::EqualTo,
            value: serde_json::Value::String("error".to_string()),
            ignore_case: false,
            case_insensitive: None,
        };
        let local = Condition::from(meta);
        assert_eq!(local.column, "level");
        assert!(matches!(local.operator, Operator::EqualTo));

        let back = meta_alerts::Condition::from(local);
        assert_eq!(back.column, "level");
        assert!(matches!(back.operator, meta_alerts::Operator::EqualTo));
    }

    #[test]
    fn test_trigger_condition_from_meta_converts_frequency_to_minutes() {
        let meta = meta_alerts::TriggerCondition {
            warning_threshold: None,
            notify_on_warning: None,
            period: 15,
            operator: meta_alerts::Operator::GreaterThan,
            threshold: 5,
            frequency: 300, // 300 seconds → 5 minutes
            cron: "".to_string(),
            frequency_type: meta_alerts::FrequencyType::Minutes,
            silence: 60,
            timezone: Some("UTC".to_string()),
            tolerance_in_secs: Some(10),
            align_time: false,
        };
        let tc = TriggerCondition::from(meta);
        assert_eq!(tc.period_minutes, 15);
        assert!(matches!(tc.operator, Operator::GreaterThan));
        assert_eq!(tc.threshold_count, 5);
        assert_eq!(tc.frequency_minutes, 5); // 300 / 60 = 5
        assert_eq!(tc.silence_minutes, 60);
        assert_eq!(tc.timezone, Some("UTC".to_string()));
        assert_eq!(tc.tolerance_seconds, Some(10));
        assert!(!tc.align_time);
    }

    #[test]
    fn test_trigger_condition_to_meta_converts_frequency_to_seconds() {
        let tc = TriggerCondition {
            warning_threshold_count: None,
            notify_on_warning: None,
            period_minutes: 10,
            operator: Operator::LessThan,
            threshold_count: 3,
            frequency_minutes: 5,
            cron: "".to_string(),
            frequency_type: Some(FrequencyType::Minutes),
            silence_minutes: 30,
            timezone: None,
            tolerance_seconds: None,
            align_time: true,
        };
        let meta = meta_alerts::TriggerCondition::from(tc);
        assert_eq!(meta.period, 10);
        assert!(matches!(meta.operator, meta_alerts::Operator::LessThan));
        assert_eq!(meta.threshold, 3);
        assert_eq!(meta.frequency, 300); // 5 * 60 = 300
        assert_eq!(meta.silence, 30);
        assert!(meta.timezone.is_none());
        assert!(meta.tolerance_in_secs.is_none());
        assert!(meta.align_time);
    }

    #[test]
    fn test_aggregation_from_meta() {
        let meta = meta_alerts::Aggregation {
            warning_value: None,
            multi_alert: false,
            group_by: Some(vec!["service".to_string(), "region".to_string()]),
            function: meta_alerts::AggFunction::Count,
            having: meta_alerts::Condition {
                column: "count".to_string(),
                operator: meta_alerts::Operator::GreaterThanEquals,
                value: serde_json::json!(100),
                ignore_case: false,
                case_insensitive: None,
            },
        };
        let agg = Aggregation::from(meta);
        assert_eq!(
            agg.group_by,
            Some(vec!["service".to_string(), "region".to_string()])
        );
        assert!(matches!(agg.function, AggFunction::Count));
        assert_eq!(agg.having.column, "count");
    }

    #[test]
    fn test_aggregation_to_meta() {
        let agg = Aggregation {
            warning_value: None,
            multi_alert: false,
            group_by: None,
            function: AggFunction::Avg,
            having: Condition {
                column: "value".to_string(),
                operator: Operator::GreaterThan,
                value: serde_json::json!(42),
                ignore_case: false,
                case_insensitive: None,
            },
        };
        let meta = meta_alerts::Aggregation::from(agg);
        assert!(meta.group_by.is_none());
        assert!(matches!(meta.function, meta_alerts::AggFunction::Avg));
        assert_eq!(meta.having.column, "value");
    }

    #[test]
    fn test_query_condition_from_meta_sql() {
        let meta = meta_alerts::QueryCondition {
            query_type: meta_alerts::QueryType::SQL,
            conditions: None,
            sql: Some("SELECT count(*) FROM logs".to_string()),
            promql: None,
            promql_condition: None,
            promql_warning_value: None,
            promql_multi_alert: false,
            promql_rule_mode: false,
            aggregation: None,
            vrl_function: None,
            search_event_type: None,
            multi_time_range: None,
            slo_condition: None,
        };
        let qc = QueryCondition::from(meta);
        assert!(matches!(qc.query_type, QueryType::SQL));
        assert_eq!(qc.sql, Some("SELECT count(*) FROM logs".to_string()));
        assert!(qc.conditions.is_none());
        assert!(qc.aggregation.is_none());
    }

    /// The API model is the only path a client can set this flag through, so
    /// a conversion that silently dropped it would make the whole feature
    /// unreachable over HTTP while every layer below it still worked.
    #[test]
    fn test_promql_multi_alert_survives_the_round_trip_through_the_api_model() {
        let qc = QueryCondition {
            query_type: QueryType::PromQL,
            conditions: None,
            sql: None,
            promql: Some("sum by (pod) (rate(errors[5m]))".to_string()),
            promql_condition: None,
            promql_warning_value: None,
            promql_multi_alert: true,
            promql_rule_mode: false,
            aggregation: None,
            vrl_function: None,
            search_event_type: None,
            multi_time_range: None,
            slo_condition: None,
        };
        let meta = meta_alerts::QueryCondition::from(qc);
        assert!(meta.promql_multi_alert);
        assert!(meta.multi_alert_enabled());

        // ...and back out again, for the GET that renders the edit form.
        let back = QueryCondition::from(meta);
        assert!(back.promql_multi_alert);
    }

    #[test]
    fn test_promql_multi_alert_defaults_off_through_the_api_model() {
        let meta = meta_alerts::QueryCondition {
            query_type: meta_alerts::QueryType::PromQL,
            conditions: None,
            sql: None,
            promql: Some("up == 0".to_string()),
            promql_condition: None,
            promql_warning_value: None,
            promql_multi_alert: false,
            promql_rule_mode: false,
            aggregation: None,
            vrl_function: None,
            search_event_type: None,
            multi_time_range: None,
            slo_condition: None,
        };
        assert!(!QueryCondition::from(meta).promql_multi_alert);
    }

    /// A request body that never mentions the field must parse, and parse as
    /// off — that is every PromQL alert any existing client sends.
    #[test]
    fn test_an_api_payload_without_the_field_parses_as_off() {
        let body = serde_json::json!({
            "type": "promql",
            "promql": "up == 0",
        });
        let qc: QueryCondition = serde_json::from_value(body).expect("deserializable");
        assert!(!qc.promql_multi_alert);
    }

    #[test]
    fn test_query_condition_to_meta_sql() {
        let qc = QueryCondition {
            query_type: QueryType::SQL,
            conditions: None,
            sql: Some("SELECT count(*) FROM logs".to_string()),
            promql: None,
            promql_condition: None,
            promql_warning_value: None,
            promql_multi_alert: false,
            promql_rule_mode: false,
            aggregation: None,
            vrl_function: Some("fn".to_string()),
            search_event_type: None,
            multi_time_range: None,
            slo_condition: None,
        };
        let meta = meta_alerts::QueryCondition::from(qc);
        assert!(matches!(meta.query_type, meta_alerts::QueryType::SQL));
        assert_eq!(meta.sql, Some("SELECT count(*) FROM logs".to_string()));
        assert_eq!(meta.vrl_function, Some("fn".to_string()));
        assert!(meta.conditions.is_none());
    }

    #[test]
    fn test_alert_from_meta_without_trigger_maps_fields() {
        let mut meta_alert = meta_alerts::alert::Alert::default();
        meta_alert.name = "test-alert".to_string();
        meta_alert.org_id = "org1".to_string();
        meta_alert.stream_name = "default".to_string();
        meta_alert.enabled = true;
        meta_alert.creates_incident = true;

        let alert = Alert::from((meta_alert, None));
        assert_eq!(alert.name, "test-alert");
        assert_eq!(alert.org_id, "org1");
        assert_eq!(alert.stream_name, "default");
        assert!(alert.enabled);
        assert!(alert.creates_incident);
        assert!(alert.last_triggered_at.is_none());
        assert!(alert.last_satisfied_at.is_none());
    }

    #[test]
    fn test_alert_from_meta_with_trigger_no_timestamps() {
        let mut meta_alert = meta_alerts::alert::Alert::default();
        meta_alert.name = "triggered-alert".to_string();
        let trigger = config::meta::triggers::Trigger::default();

        let alert = Alert::from((meta_alert, Some(trigger)));
        assert_eq!(alert.name, "triggered-alert");
        // default trigger has no start/end time — timestamps remain None
        assert!(alert.last_triggered_at.is_none());
        assert!(alert.last_satisfied_at.is_none());
    }

    #[test]
    fn test_alert_to_meta_maps_basic_fields() {
        let json = serde_json::json!({
            "name": "my-alert",
            "org_id": "myorg",
            "stream_name": "stream1",
            "enabled": true,
            "creates_incident": true
        });
        let alert: Alert = serde_json::from_value(json).unwrap();
        let meta = meta_alerts::alert::Alert::from(alert);
        assert_eq!(meta.name, "my-alert");
        assert_eq!(meta.org_id, "myorg");
        assert_eq!(meta.stream_name, "stream1");
        assert!(meta.enabled);
        assert!(meta.creates_incident);
    }

    /// The create/update bodies flatten this `Alert`, so a field missing here is
    /// a field the API can never set. `oncall_team` was exactly that: the column,
    /// the meta field and the routing tier all existed, and a request carrying
    /// the team returned 200 with the column still empty.
    #[test]
    fn test_oncall_team_survives_the_request_body() {
        let alert: Alert = serde_json::from_value(serde_json::json!({
            "name": "checkout-errors",
            "oncall_team": "team-ksuid-1",
        }))
        .unwrap();
        let meta = meta_alerts::alert::Alert::from(alert);
        assert_eq!(meta.oncall_team.as_deref(), Some("team-ksuid-1"));
    }

    /// Absent, explicit null and empty string must all clear the binding — a
    /// team id of `""` matches no team, so keeping it would page nobody while
    /// looking bound.
    #[test]
    fn test_oncall_team_clears_on_absent_null_and_empty() {
        for body in [
            serde_json::json!({"name": "a"}),
            serde_json::json!({"name": "a", "oncall_team": null}),
            serde_json::json!({"name": "a", "oncall_team": ""}),
            serde_json::json!({"name": "a", "oncall_team": "   "}),
        ] {
            let alert: Alert = serde_json::from_value(body.clone()).unwrap();
            let meta = meta_alerts::alert::Alert::from(alert);
            assert_eq!(meta.oncall_team, None, "{body}");
        }
    }

    /// And it has to come back out on a read, or the UI cannot show what the
    /// alert is bound to.
    #[test]
    fn test_oncall_team_is_returned_on_read() {
        let mut meta_alert = meta_alerts::alert::Alert::default();
        meta_alert.oncall_team = Some("team-ksuid-1".to_string());

        let alert = Alert::from((meta_alert, None));
        assert_eq!(alert.oncall_team.as_deref(), Some("team-ksuid-1"));

        let json = serde_json::to_value(&alert).unwrap();
        assert_eq!(json["oncall_team"], "team-ksuid-1");

        // Unbound alerts serialize exactly as they did before this field.
        let unbound = Alert::from((meta_alerts::alert::Alert::default(), None));
        let json = serde_json::to_value(&unbound).unwrap();
        assert!(json.get("oncall_team").is_none());
    }

    /// A runbook survives the round trip both ways, and clears the same way
    /// `oncall_team` does — absent, null and empty all mean "no runbook".
    #[test]
    fn test_runbook_url_survives_the_request_body_and_clears() {
        let body = serde_json::json!({
            "name": "a",
            "runbook_url": "https://wiki.example.com/runbooks/checkout",
        });
        let alert: Alert = serde_json::from_value(body).unwrap();
        let meta = meta_alerts::alert::Alert::from(alert);
        assert_eq!(
            meta.runbook_url.as_deref(),
            Some("https://wiki.example.com/runbooks/checkout")
        );

        for clearing in [
            serde_json::json!({"name": "a"}),
            serde_json::json!({"name": "a", "runbook_url": null}),
            serde_json::json!({"name": "a", "runbook_url": ""}),
            serde_json::json!({"name": "a", "runbook_url": "   "}),
        ] {
            let alert: Alert = serde_json::from_value(clearing.clone()).unwrap();
            let meta = meta_alerts::alert::Alert::from(alert);
            assert_eq!(meta.runbook_url, None, "{clearing}");
        }
    }

    /// And it comes back on read — an alert whose runbook the API could set but
    /// never return would be a field nobody could edit twice.
    #[test]
    fn test_runbook_url_is_returned_on_read() {
        let mut meta_alert = meta_alerts::alert::Alert::default();
        meta_alert.runbook_url = Some("https://rb/x".to_string());
        let alert = Alert::from((meta_alert, None));
        assert_eq!(alert.runbook_url.as_deref(), Some("https://rb/x"));
        assert_eq!(
            serde_json::to_value(&alert).unwrap()["runbook_url"],
            "https://rb/x"
        );

        // Alerts with no runbook serialize exactly as they did before it.
        let none = Alert::from((meta_alerts::alert::Alert::default(), None));
        assert!(
            serde_json::to_value(&none)
                .unwrap()
                .get("runbook_url")
                .is_none()
        );
    }

    #[test]
    fn test_alert_to_meta_default_fields() {
        let alert: Alert = serde_json::from_value(serde_json::json!({})).unwrap();
        let meta = meta_alerts::alert::Alert::from(alert);
        assert_eq!(meta.name, "");
        assert_eq!(meta.org_id, "");
        assert!(!meta.enabled);
        assert!(!meta.creates_incident);
        assert!(meta.id.is_none());
        assert!(meta.owner.is_none());
    }

    #[test]
    fn an_out_of_range_frequency_saturates_instead_of_overflowing() {
        let trigger = TriggerCondition {
            frequency_minutes: i64::MAX,
            ..Default::default()
        };
        assert_eq!(
            meta_alerts::TriggerCondition::from(trigger).frequency,
            i64::MAX
        );
    }
    #[test]
    fn rule_pending_is_normalized_at_the_api_boundary() {
        for pending in [0, 240] {
            let api: Alert = serde_json::from_value(serde_json::json!({
                "query_condition": {
                    "type": "promql",
                    "promql": "up",
                    "promql_rule_mode": true,
                    "promql_multi_alert": false
                },
                "pending_period_sec": pending
            }))
            .unwrap();
            let meta = meta_alerts::alert::Alert::from(api);
            assert_eq!(meta.query_condition.promql_multi_alert, pending > 0);
            assert_eq!(
                meta.trigger_condition.operator,
                meta_alerts::Operator::GreaterThanEquals
            );
            assert_eq!(meta.trigger_condition.threshold, 1);
            assert!(
                meta_alerts::grouping::validate_multi_alert(
                    &meta.query_condition,
                    &meta.trigger_condition,
                    false,
                )
                .is_ok()
            );
            let response = Alert::from((meta, None));
            assert_eq!(response.query_condition.promql_multi_alert, pending > 0);
        }
    }

    #[test]
    fn test_promql_rule_mode_survives_api_conversion() {
        let meta = meta_alerts::QueryCondition {
            promql_rule_mode: true,
            promql_multi_alert: true,
            query_type: meta_alerts::QueryType::PromQL,
            ..Default::default()
        };
        let api = QueryCondition::from(meta);
        assert!(api.promql_rule_mode);
        let serialized = serde_json::to_value(&api).unwrap();
        assert_eq!(
            serialized.get("promql_rule_mode"),
            Some(&serde_json::json!(true))
        );
        assert!(serialized.get("prom_rule_mode").is_none());
        let api: QueryCondition = serde_json::from_value(serialized).unwrap();
        let meta = meta_alerts::QueryCondition::from(api);
        assert!(meta.promql_rule_mode);
        assert!(meta.promql_condition.is_none());
    }
}
