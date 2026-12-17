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

use std::{collections::HashMap, str::FromStr};

use config::{
    meta::{alerts::alert as meta_alerts, folder as meta_folders, triggers::Trigger},
    utils::time::parse_interval_to_minutes,
};
use serde::{Deserialize, Serialize};
use svix_ksuid::Ksuid;
use utoipa::ToSchema;

use super::{Alert, FrequencyType, QueryCondition, TriggerCondition};

/// HTTP response body for `GetAlert` endpoint.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
pub struct GetAlertResponseBody {
    #[serde(flatten)]
    pub alert: Alert,
    /// Send back as `If-Match` on UpdateAlert so the save fails once someone else saved; 0 for an
    /// alert never saved since its migration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,
    /// Display names of the alert's locked workflows and on-call team, by id, for the edit form.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub locked_target_names: HashMap<String, String>,
    /// Public id of the folder that holds the alert. Set by `GetAlert` only; export omits it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(read_only, example = "default")]
    pub folder_id: Option<String>,
    /// Name of the folder that holds the alert. Set by `GetAlert` only; export omits it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(read_only, example = "default")]
    pub folder_name: Option<String>,
}

/// HTTP response body for `ListAlerts` endpoint.
#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct ListAlertsResponseBody {
    pub list: Vec<ListAlertsResponseBodyItem>,
    /// A live read failed, so the rows' live fields may be blank or incomplete.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub status_unavailable: bool,
}

/// An item in the list returned by the `ListAlerts` endpoint.
///
/// `condition` is always present: a concrete query for `scheduled`/`realtime`,
/// `null` for `composite` and `anomaly_detection` (which have no query). Use
/// `last_trained_at` and `status` for anomaly state. `trigger_condition` is
/// present for `scheduled`/`realtime` and omitted otherwise.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
pub struct ListAlertsResponseBodyItem {
    #[schema(value_type = String)]
    pub alert_id: Ksuid,
    pub folder_id: String,
    pub folder_name: String,
    pub name: String,
    pub owner: Option<String>,
    pub description: Option<String>,
    /// Discriminator: "scheduled" | "realtime" | "slo" | "anomaly_detection" | "composite"
    pub alert_type: String,
    /// The stream this alert watches. Absent for `composite` alerts (which
    /// watch children, not a stream) and for an `anomaly_detection` config
    /// that predates stream selection.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_name: Option<String>,
    /// Paired with `stream_name` — present and absent together.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_type: Option<String>,
    pub condition: Option<QueryCondition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_condition: Option<TriggerCondition>,
    pub enabled: bool,
    pub last_triggered_at: Option<i64>,
    pub last_satisfied_at: Option<i64>,
    pub is_real_time: bool,
    /// Timestamp (µs) when the anomaly model was last successfully trained.
    /// Only present for `anomaly_detection` items.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_trained_at: Option<i64>,
    /// Scheduler status string. Only present for `anomaly_detection` items.
    /// Values: "waiting" | "ready" | "training" | "failed" | "disabled" | "waiting_for_data" |
    /// "not_applicable"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Last error message from training or detection. Only present for `anomaly_detection` items.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Outcome of the most recent evaluation: "firing" | "normal" | "error" |
    /// "notify_failed" | "succeeded". Absent when the alert has never run.
    ///
    /// This is the LAST RUN OUTCOME, not a live "currently firing" flag —
    /// always render it alongside `last_outcome_at`. See Part IV of alerts.md.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_outcome: Option<String>,
    /// When `last_outcome` was recorded (microseconds).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_outcome_at: Option<i64>,
    /// When `last_outcome` last CHANGED (microseconds) — i.e. how long the
    /// alert has been in its current state.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_outcome_since: Option<i64>,
    /// Severity of the last classification: "ok" | "warning" | "critical".
    ///
    /// A SEPARATE axis from `last_outcome`: that says whether the evaluation
    /// fired, this says how bad. An alert can be `firing` at `warning`.
    /// Absent for single-level alerts that never classified.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    /// When `level` last CHANGED — powers "critical for 20 minutes".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level_since: Option<i64>,
    /// Configured priority as the integer storage id 1..=5 (Feature 2, PT-3).
    ///
    /// A THIRD axis: `enabled` is is-it-running, `last_outcome` is
    /// did-it-fire, `level` is how-bad-now, and this is how much humans care.
    /// Absent when unset, which is every pre-Feature-2 alert.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<u8>, example = 3)]
    pub priority: Option<u8>,
    /// The on-call team this alert names, when it names one.
    ///
    /// Routing's highest-precedence tier, and the only tier a list row can
    /// report: every other one resolves from the identity dimensions of the row
    /// that fires, which an alert definition does not carry. Absent means
    /// "resolved at fire time", not "pages nobody".
    ///
    /// The list has always had a column for this and never had the field, so
    /// every alert read as unbound — including ones deliberately pinned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oncall_team: Option<String>,
    /// Normalized selection tags (PT-6). Omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Names of the notification destinations this alert delivers to
    /// (`Alert.destinations`). Lets the destination↔alert dependency view build
    /// the linkage from the list alone; omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub destinations: Vec<String>,
    /// Alert-level template override (`Alert.template`): when set it replaces the
    /// destination-level template for every destination above. Absent when the
    /// alert defers to each destination's own template.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    /// Multi-alerts only (§5.4): how many groups the last evaluation observed,
    /// counted **before** the M-6 cap truncated them. Absent for every alert
    /// that has not opted in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups_observed: Option<i32>,
    /// Multi-alerts only: how many of those groups were warning-or-worse,
    /// also counted pre-cap. With `groups_observed` this is the "N of M groups
    /// firing" chip. Counting retained state rows instead would silently
    /// under-report whenever more than the cap's worth of groups fire, which
    /// is the silent truncation M-6 forbids.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups_firing: Option<i32>,
    /// Whether `groups_observed` is a `>=` lower bound — the bounded fetch
    /// page came back full, so groups beyond it were never seen. Render the
    /// count with a `≥`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups_observed_is_lower_bound: Option<bool>,
    /// Whether `groups_firing` is a `>=` lower bound. Tracked separately
    /// because the two diverge: a full page that still reached healthy groups
    /// has seen every firing group, so this stays exact while
    /// `groups_observed` does not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups_firing_is_lower_bound: Option<bool>,
    /// SIEM detections only: the detection's context attributes minus the rule YAML.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_attributes: Option<HashMap<String, String>>,
    /// Composite rows only: number of referenced children.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_count: Option<usize>,
    /// Count of parent composites currently readable to the caller.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referenced_by_composite_count: Option<usize>,
    /// Composite rows only: the trigger expression with child IDs resolved to names.
    // Omitted when any child is unreadable by the caller, rather than leaking a
    // name or a KSUID through the summary.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expression_summary: Option<String>,
    /// The downtime muting this row now, for the Muted chip. Enterprise only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_downtime: Option<config::meta::downtimes::ActiveDowntime>,
    /// Start of the alert's current firing (µs); absent when not firing or for a multi-alert.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub firing_started_at: Option<i64>,
    /// The acks in force on the alert's current firings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ack: Option<config::meta::alerts::ack::AlertAckSummary>,
    /// Active leases: the alert is temporary, or its incident creation is held for a window.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub leases: Vec<config::meta::alerts::lease::LeaseView>,
    /// The open incident the current firing belongs to. Enterprise only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incident: Option<AlertIncidentLink>,
    /// Whether the alert carries a suppression rule.
    #[serde(default)]
    pub has_suppression: bool,
    /// Why the alert's suppression rule withheld its latest run; absent once a run is not
    /// withheld by the rule, and on disabled alerts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suppression_summary: Option<String>,
    /// Anomaly rows only: the identity the anomaly scheduler matches downtimes on.
    #[serde(skip)]
    pub downtime_dimensions: HashMap<String, String>,
}

/// The incident a list row links to.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
pub struct AlertIncidentLink {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub status: config::meta::alerts::incidents::IncidentStatus,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
pub struct CompositeChildResponse {
    /// Child alert ID.
    pub alert_id: String,
    /// Whether the caller may read this child.
    pub accessible: bool,
    /// Child name; `None` when the child is not accessible to the caller.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Child alert type ("scheduled" | "composite" | "slo").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alert_type: Option<String>,
    /// Folder containing the child.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    /// Whether the child is enabled.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    /// Current severity level of the child's last evaluation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    /// When `level` was last recorded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level_at: Option<i64>,
    /// Effective evaluation cadence in seconds.
    ///
    /// Reserved and currently unpopulated (always omitted) — cadence is not yet
    /// propagated through child evaluation. Do not rely on this field being set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_cadence_seconds: Option<i64>,
    /// Deadline after which a missing evaluation marks the child stale.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_deadline: Option<i64>,
    /// Whether the child's latest state is stale.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale: Option<bool>,
    /// Whether the child currently evaluates true.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truth: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
pub struct CompositeValidationResponse {
    /// Whether the expression is syntactically valid.
    pub valid: bool,
    /// Canonicalized form of the expression.
    pub canonical_expression: Option<String>,
    /// Resolved child references.
    pub children: Vec<CompositeChildResponse>,
    /// Advisory evaluation result (null when indeterminate).
    pub result: Option<bool>,
    /// Advisory severity of the result.
    pub result_level: Option<String>,
    /// Advisory warnings (e.g. disabled or never-evaluated children).
    pub warnings: Vec<CompositeValidationWarning>,
}

/// One advisory warning on a composite validation/preview.
#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
pub struct CompositeValidationWarning {
    /// Machine-readable warning code.
    pub code: String,
    /// Alert ID the warning refers to.
    pub alert_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
pub struct CompositeReferenceItem {
    /// Referencing composite alert ID.
    pub alert_id: String,
    /// Referencing composite alert name.
    pub name: String,
    /// Folder containing the referencing composite alert.
    pub folder_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
pub struct CompositeReferencesResponse {
    /// Composite alerts referencing the queried alert that the caller can read.
    pub references: Vec<CompositeReferenceItem>,
    /// Number of referencing composites hidden from the caller by permissions.
    pub hidden_reference_count: usize,
}

/// One conflict reported by bulk alert deletion: an alert that could not be
/// deleted because one or more composite alerts still reference it.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct BulkDeleteConflict {
    /// Alert ID that could not be deleted.
    pub alert_id: String,
    /// Machine-readable conflict code (e.g. "child_referenced").
    pub code: String,
    /// Referencing composites the caller can read.
    pub references: Vec<serde_json::Value>,
    /// Number of referencing composites hidden from the caller by permissions.
    pub hidden_reference_count: usize,
}

/// Bulk alert deletion result. Carries a `conflicts` field that the shared
/// `BulkDeleteResponse` does not, so generated clients can see which IDs were
/// retained because they are referenced by composite alerts.
#[derive(Default, Serialize, ToSchema)]
pub struct BulkDeleteAlertResponse {
    pub successful: Vec<String>,
    pub unsuccessful: Vec<String>,
    pub err: Option<String>,
    pub conflicts: Vec<BulkDeleteConflict>,
}

/// One child-level change inside a composite status timeline window. `to_level`
/// is in effect from `at` until the next row (or the window end).
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct CompositeTimelineTransition {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_level: Option<String>,
    pub at: i64,
}

/// A single status lane: one child (or the composite itself) over a window.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct CompositeTimelineLane {
    /// Redacted (`None`) when the child is not readable to the caller, so an
    /// inaccessible child never leaks its stable KSUID.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alert_id: Option<String>,
    /// Position among the composite's children (A=0), for the letter chip.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slot: Option<usize>,
    /// `None` when the child is not readable to the caller.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub accessible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_level: Option<String>,
    /// When `current_level` last changed; the lane paints this from now.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level_since: Option<i64>,
    pub transitions: Vec<CompositeTimelineTransition>,
}

/// HTTP response body for the composite status-timeline endpoint.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct CompositeTimelineResponse {
    pub from: i64,
    pub to: i64,
    /// One lane per child, in the same display order as the detail response.
    pub children: Vec<CompositeTimelineLane>,
    /// The composite's own result lane.
    pub result: CompositeTimelineLane,
}

/// One tracked group of a multi-alert (§5.4's group table).
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct AlertGroupResponseItem {
    /// Deterministic hash of the group's label set — the state identity, and
    /// the key the per-group history filter takes.
    pub group_key: String,
    /// Rendered `k=v,k=v` labels, for display only. `group_key` stays the
    /// identity because a readable rendering is ambiguous once a label value
    /// contains the separators.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_labels: Option<String>,
    /// Parsed form of `group_labels`, so the UI does not re-parse the string.
    pub labels: Vec<AlertGroupLabel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    /// When `level` last changed — "critical for 20 minutes".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level_since: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_outcome: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_outcome_at: Option<i64>,
    /// Last evaluation that actually included this group (M-7). A group whose
    /// `last_seen` is falling behind is on its way to being resolved.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen: Option<i64>,
    /// Per-group silence window (MN-2): suppress re-delivery until this
    /// instant. Absent when the group is not silenced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub silenced_until: Option<i64>,
    /// Level of this group's last *successful* delivery — what escalation is
    /// measured against. Absent when it has never paged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_notified_level: Option<String>,
    /// Start of the current firing cycle (µs), the key an ack names; absent when not firing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub firing_started_at: Option<i64>,
    /// Present only while an ack is in force on the current firing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ack: Option<config::meta::alerts::ack::AckView>,
    /// The mute in force on this group, its own or a whole-alert one; absent when none is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downtime: Option<config::meta::downtimes::ActiveDowntime>,
}

/// One `key=value` pair of a group's label set.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct AlertGroupLabel {
    pub name: String,
    pub value: String,
}

/// HTTP response body for `ListAlertGroups`.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct ListAlertGroupsResponseBody {
    /// Tracked groups, most severe first.
    pub list: Vec<AlertGroupResponseItem>,
    /// Pre-cap totals from the rollup row, so the caller can render
    /// "N of M groups firing" without counting the (post-cap) list above.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups_observed: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups_firing: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups_observed_is_lower_bound: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub groups_firing_is_lower_bound: Option<bool>,
    /// True when the last evaluation observed more groups than the M-6 cap
    /// tracks, so `list` is a truncated view. Drives the cap banner — M-6
    /// forbids truncating silently.
    pub capped: bool,
    /// The cap in force, for the banner's wording.
    pub group_cap: usize,
}

/// One per-group state transition (M-8's history source).
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct AlertGroupTransitionItem {
    pub group_key: String,
    /// Carried on the transition itself, so history outlives the state row the
    /// reaper deletes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_labels: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_outcome: Option<String>,
    pub to_outcome: String,
    pub at: i64,
    /// Observed value at transition time. `None` where nothing was observed —
    /// a group that vanished has no reading, and rendering 0 would be a lie.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    /// PromQL sample text preserves NaN and infinities; absent outside rule-mode transitions.
    pub rule_value: Option<String>,
}

/// HTTP response body for `ListAlertGroupTransitions`.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct ListAlertGroupTransitionsResponseBody {
    pub list: Vec<AlertGroupTransitionItem>,
}

/// HTTP response body for `EnableAlert` endpoint.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct EnableAlertResponseBody {
    pub enabled: bool,
}

impl From<(meta_alerts::Alert, Option<Trigger>)> for GetAlertResponseBody {
    fn from(value: (meta_alerts::Alert, Option<Trigger>)) -> Self {
        Self {
            alert: value.into(),
            version: None,
            locked_target_names: HashMap::new(),
            folder_id: None,
            folder_name: None,
        }
    }
}

impl TryFrom<Vec<(meta_folders::Folder, meta_alerts::Alert, Option<Trigger>)>>
    for ListAlertsResponseBody
{
    type Error = ();

    fn try_from(
        value: Vec<(meta_folders::Folder, meta_alerts::Alert, Option<Trigger>)>,
    ) -> Result<Self, Self::Error> {
        let rslt: Result<Vec<_>, _> = value
            .into_iter()
            .map(ListAlertsResponseBodyItem::try_from)
            .collect();
        Ok(Self {
            list: rslt?,
            status_unavailable: false,
        })
    }
}

impl TryFrom<(meta_folders::Folder, meta_alerts::Alert, Option<Trigger>)>
    for ListAlertsResponseBodyItem
{
    type Error = ();

    fn try_from(
        value: (meta_folders::Folder, meta_alerts::Alert, Option<Trigger>),
    ) -> Result<Self, Self::Error> {
        let folder = value.0;
        let alert = value.1;
        let trigger = value.2;
        let (last_triggered_at, last_satisfied_at) = (
            alert.get_last_triggered_at(trigger.as_ref()),
            alert.get_last_satisfied_at(trigger.as_ref()),
        );
        let alert_type = if alert.query_condition.slo_condition.is_some() {
            "slo".to_string()
        } else if alert.is_real_time {
            "realtime".to_string()
        } else {
            "scheduled".to_string()
        };
        #[cfg(feature = "enterprise")]
        let context_attributes = alert
            .context_attributes
            .as_ref()
            .and_then(o2_enterprise::enterprise::security::siem_list_attributes);
        #[cfg(not(feature = "enterprise"))]
        let context_attributes = None;
        // Every scheduled/realtime/slo alert is saved against a real stream —
        // an empty `stream_name` only happens pre-save, never on a stored
        // alert — but treat it as "no stream" defensively rather than send a
        // stream_name/stream_type pair where one half is a lie.
        let has_stream = !alert.stream_name.is_empty();
        // Only a build that evaluates the rule says the alert has one; OSS keeps it stored.
        let has_suppression = alert.active_suppression().is_some();
        Ok(Self {
            alert_id: alert.id.ok_or(())?,
            folder_id: folder.folder_id,
            folder_name: folder.name,
            name: alert.name,
            owner: alert.owner,
            description: Some(alert.description).filter(|d| !d.is_empty()),
            alert_type,
            stream_name: has_stream.then_some(alert.stream_name),
            stream_type: has_stream.then(|| alert.stream_type.to_string()),
            condition: Some(alert.query_condition.into()),
            trigger_condition: Some(alert.trigger_condition.into()),
            enabled: alert.enabled,
            last_triggered_at,
            last_satisfied_at,
            is_real_time: alert.is_real_time,
            last_trained_at: None,
            status: None,
            last_error: None,
            last_outcome: None,
            last_outcome_at: None,
            last_outcome_since: None,
            level: None,
            level_since: None,
            priority: alert.priority.map(|p| p.to_i32() as u8),
            // Blank is the same as unset here: the field is validated at save,
            // so an empty string is a value nothing wrote deliberately, and
            // sending it would render an empty team chip.
            oncall_team: alert.oncall_team.filter(|t| !t.trim().is_empty()),
            tags: alert.tags,
            destinations: alert.destinations,
            template: alert.template,
            // Filled from the rollup state row by `enrich_with_run_state`,
            // alongside the other run-state fields above.
            groups_observed: None,
            groups_firing: None,
            groups_observed_is_lower_bound: None,
            groups_firing_is_lower_bound: None,
            context_attributes,
            child_count: None,
            referenced_by_composite_count: None,
            expression_summary: None,
            active_downtime: None,
            firing_started_at: None,
            ack: None,
            leases: vec![],
            incident: None,
            has_suppression,
            suppression_summary: None,
            downtime_dimensions: HashMap::new(),
        })
    }
}

/// Converts a `serde_json::Value` returned by `anomaly_detection::list_configs`
/// into a `ListAlertsResponseBodyItem`. Returns `None` if required fields are
/// missing or the anomaly_id cannot be parsed as a KSUID.
pub fn anomaly_config_to_list_item(v: &serde_json::Value) -> Option<ListAlertsResponseBodyItem> {
    let anomaly_id_str = v.get("anomaly_id")?.as_str()?;
    let alert_id = Ksuid::from_str(anomaly_id_str).ok()?;

    let folder_id = v
        .get("folder_id")
        .and_then(|f| f.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_string();

    // list_configs runs model_to_api_json which already converts the integer
    // status column to a string label ("waiting", "active", etc.).  Read it
    // directly as a string; the old as_i64() path always returned None here.
    let status = v.get("status").and_then(|s| s.as_str()).map(String::from);

    // Build trigger_condition so the UI can display "Look back window" and "Check every".
    // period  = detection_window_seconds / 60  (look-back window in minutes)
    // frequency = schedule_interval parsed to minutes (e.g. "5m" → 5, "1h" → 60)
    let period_minutes = v
        .get("detection_window_seconds")
        .and_then(|s| s.as_i64())
        .map(|s| s / 60)
        .unwrap_or(0);
    let frequency_minutes = v
        .get("schedule_interval")
        .and_then(|s| s.as_str())
        .map(parse_interval_to_minutes)
        .unwrap_or(0);
    let trigger_condition = Some(TriggerCondition {
        period_minutes,
        frequency_minutes,
        frequency_type: Some(FrequencyType::Minutes),
        ..Default::default()
    });

    // Never inferred: an errored run and an empty one leave the config identical.
    let last_outcome = v
        .get("last_outcome")
        .and_then(|o| o.as_str())
        .map(String::from);
    let last_outcome_at = v.get("last_outcome_at").and_then(|t| t.as_i64());

    let folder_name = v
        .get("folder_name")
        .and_then(|n| n.as_str())
        .unwrap_or("")
        .to_string();

    let stream_name = v
        .get("stream_name")
        .and_then(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let stream_type = v
        .get("stream_type")
        .and_then(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);

    Some(ListAlertsResponseBodyItem {
        alert_id,
        folder_id,
        folder_name,
        name: v.get("name")?.as_str()?.to_string(),
        owner: v.get("owner").and_then(|o| o.as_str()).map(String::from),
        stream_name,
        stream_type,
        description: v
            .get("description")
            .and_then(|d| d.as_str())
            .filter(|d| !d.is_empty())
            .map(String::from),
        alert_type: "anomaly_detection".to_string(),
        condition: None,
        trigger_condition,
        enabled: v.get("enabled").and_then(|e| e.as_bool()).unwrap_or(false),
        last_triggered_at: v.get("last_detection_run").and_then(|t| t.as_i64()),
        last_satisfied_at: v.get("last_anomaly_detected_at").and_then(|t| t.as_i64()),
        is_real_time: false,
        last_trained_at: v.get("training_completed_at").and_then(|t| t.as_i64()),
        status,
        // No `alert_states` row exists, so `enrich_with_run_state` cannot fill these.
        last_outcome,
        last_outcome_at,
        // How long the outcome has HELD is not recorded anywhere.
        last_outcome_since: None,
        // The detector reports a count, never a warning/critical classification.
        level: None,
        level_since: None,
        last_error: v
            .get("last_error")
            .and_then(|e| e.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from),
        // Feature 2: anomaly configs now carry the same triage metadata as
        // alerts, so they filter and sort alongside them instead of being
        // excluded wholesale.
        priority: v
            .get("priority")
            .and_then(|p| p.as_u64())
            .and_then(|p| u8::try_from(p).ok())
            .filter(|p| (1..=5).contains(p)),
        // Read the same way as the alert path, so an anomaly config pinned to
        // a team reads as pinned in the same column rather than falling to
        // "resolved at fire time" purely because it took the other branch.
        oncall_team: v
            .get("oncall_team")
            .and_then(|t| t.as_str())
            .filter(|t| !t.trim().is_empty())
            .map(String::from),
        tags: v
            .get("tags")
            .and_then(|t| serde_json::from_value::<Vec<String>>(t.clone()).ok())
            .unwrap_or_default(),
        // Anomaly configs deliver through their own path, not alert destinations.
        destinations: Vec::new(),
        template: None,
        // Anomaly configs have no grouping, so there is nothing to count.
        groups_observed: None,
        groups_firing: None,
        groups_observed_is_lower_bound: None,
        groups_firing_is_lower_bound: None,
        context_attributes: None,
        child_count: None,
        referenced_by_composite_count: None,
        expression_summary: None,
        active_downtime: None,
        firing_started_at: None,
        ack: None,
        leases: vec![],
        incident: None,
        has_suppression: false,
        suppression_summary: None,
        downtime_dimensions: HashMap::new(),
    })
}

/// The anomaly configs as list items, each with the identity its scheduler mutes it by.
#[cfg(feature = "enterprise")]
pub async fn anomaly_list_items(
    org: &str,
    configs: &[serde_json::Value],
) -> Vec<ListAlertsResponseBodyItem> {
    // Only a downtime row turns the identity into a chip, so skip the SQL parsing without one.
    let groups = if o2_enterprise::enterprise::common::config::get_config()
        .downtimes
        .enabled
        && !db::downtimes::list_cached(org).is_empty()
    {
        Some(db::system_settings::get_semantic_field_groups(org).await)
    } else {
        None
    };
    configs
        .iter()
        .filter_map(|v| {
            let mut item = anomaly_config_to_list_item(v)?;
            if let Some(groups) = &groups {
                item.downtime_dimensions = anomaly_downtime_dimensions(v, &item.tags, groups);
            }
            Some(item)
        })
        .collect()
}

/// The lease chips: one read of the listed alerts' active leases; none shown when it fails.
pub async fn fill_active_leases(org: &str, list: &mut [ListAlertsResponseBodyItem]) {
    let ids: Vec<String> = list.iter().map(|item| item.alert_id.to_string()).collect();
    let leases = match infra::table::alert_leases::active_for_alerts(org, &ids).await {
        Ok(leases) => leases,
        Err(e) => {
            log::warn!("[ALERT LEASE] org {org}: could not read active leases: {e}");
            return;
        }
    };
    for lease in leases {
        if let Some(item) = list
            .iter_mut()
            .find(|item| item.alert_id.to_string() == lease.alert_id)
        {
            item.leases.push(lease.view());
        }
    }
}

/// The suppression chip's reason: one read of the rule summaries the listed alerts' last runs left.
pub async fn fill_suppression_summaries(list: &mut [ListAlertsResponseBodyItem]) {
    let ids: Vec<String> = list
        .iter()
        .filter(|item| shows_rule_suppression(item))
        .map(|item| item.alert_id.to_string())
        .collect();
    if ids.is_empty() {
        return;
    }
    let summaries = match infra::table::alert_states::last_suppressions(&ids).await {
        Ok(summaries) => summaries,
        Err(e) => {
            log::warn!("[ALERTS] could not read suppression summaries: {e}");
            return;
        }
    };
    for item in list.iter_mut().filter(|item| shows_rule_suppression(item)) {
        item.suppression_summary = summaries.get(&item.alert_id.to_string()).cloned();
    }
}

/// The Muted chip, from the cache or from the downtime the last firing recorded.
#[cfg(feature = "enterprise")]
pub async fn fill_active_downtimes(org: &str, list: &mut [ListAlertsResponseBodyItem]) {
    if list.is_empty()
        || !o2_enterprise::enterprise::common::config::get_config()
            .downtimes
            .enabled
    {
        return;
    }
    // No downtime rows, no chip: neither branch below can yield one, so skip the state query.
    let rows = db::downtimes::list_cached(org);
    if rows.is_empty() {
        return;
    }
    let now = config::utils::time::now_micros();
    let ids: Vec<String> = list.iter().map(|item| item.alert_id.to_string()).collect();
    let recorded = infra::table::alert_states::last_downtime_ids(&ids)
        .await
        .unwrap_or_default();
    for item in list.iter_mut() {
        item.active_downtime = list_item_downtime(org, item, now).or_else(|| {
            recorded
                .get(&item.alert_id.to_string())
                .and_then(|id| still_active(&rows, id, now))
        });
    }
}

#[cfg(not(feature = "enterprise"))]
pub async fn fill_active_downtimes(_org: &str, _list: &mut [ListAlertsResponseBodyItem]) {}

/// The rule clears the stored summary on its next unsuppressed run, so a stored one is current.
/// `last_outcome` cannot tell: the state row records a withheld run as `firing`.
fn shows_rule_suppression(item: &ListAlertsResponseBodyItem) -> bool {
    item.has_suppression && item.enabled
}

#[cfg(feature = "enterprise")]
fn list_item_downtime(
    org: &str,
    item: &ListAlertsResponseBodyItem,
    now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    use openobserve_core::alerts::downtimes::{active_for_anomaly, chip_for_alert};

    let id = item.alert_id.to_string();
    let dims = list_item_dimensions(item);
    match item.alert_type.as_str() {
        "anomaly_detection" => active_for_anomaly(org, &id, &item.folder_id, &dims, now),
        _ => chip_for_alert(org, &id, &item.folder_id, &dims, &item.tags, now),
    }
}

/// The identity a list row is matched on, the one its own scheduler matches.
#[cfg(feature = "enterprise")]
fn list_item_dimensions(item: &ListAlertsResponseBodyItem) -> HashMap<String, String> {
    use o2_enterprise::enterprise::downtimes::scope::composite_dimensions;

    match item.alert_type.as_str() {
        "anomaly_detection" => item.downtime_dimensions.clone(),
        "composite" => composite_dimensions(&item.tags),
        _ => HashMap::new(),
    }
}

/// The `anomaly_dimensions` of a config row, read from the keys the anomaly scheduler reads.
#[cfg(feature = "enterprise")]
fn anomaly_downtime_dimensions(
    v: &serde_json::Value,
    tags: &[String],
    semantic_groups: &[config::meta::correlation::FieldAlias],
) -> HashMap<String, String> {
    use openobserve_core::alerts::downtimes::{anomaly_filters, anomaly_sql};

    let query_mode = v
        .get("query_mode")
        .and_then(|m| m.as_str())
        .unwrap_or_default();
    o2_enterprise::enterprise::downtimes::scope::anomaly_dimensions(
        anomaly_sql(query_mode, v.get("custom_sql").and_then(|s| s.as_str())),
        anomaly_filters(query_mode, v.get("filters")),
        tags,
        semantic_groups,
    )
}

#[cfg(feature = "enterprise")]
fn still_active(
    rows: &[config::meta::downtimes::Downtime],
    downtime_id: &str,
    now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    let row = rows
        .iter()
        .find(|row| row.id == downtime_id && row.cancelled_at.is_none())?;
    let window = o2_enterprise::enterprise::downtimes::schedule::window_at(&row.schedule, now)?;
    // The recorded row is not judged against this row, so the chip only links to it.
    Some(config::meta::downtimes::ActiveDowntime {
        id: row.id.clone(),
        name: row.name.clone(),
        ends_at: window.end,
        incident_mode: Default::default(),
        version: row.version,
        alert_groups: row.alert_groups.clone(),
        source: row.source,
        folder_id: row.folder_id.clone(),
        end_here: false,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use svix_ksuid::KsuidLike as _;

    use super::*;

    fn valid_ksuid_str() -> String {
        svix_ksuid::Ksuid::new(None, None).to_string()
    }

    #[test]
    fn test_anomaly_config_to_list_item_missing_anomaly_id_returns_none() {
        let v = serde_json::json!({ "name": "test" });
        assert!(anomaly_config_to_list_item(&v).is_none());
    }

    #[test]
    fn test_anomaly_config_to_list_item_invalid_ksuid_returns_none() {
        let v = serde_json::json!({ "anomaly_id": "not-a-ksuid", "name": "test" });
        assert!(anomaly_config_to_list_item(&v).is_none());
    }

    #[test]
    fn test_anomaly_config_to_list_item_valid_returns_correct_fields() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({
            "anomaly_id": id,
            "name": "my_config",
            "enabled": true,
            "status": "waiting",
            "detection_window_seconds": 3600,
            "schedule_interval": "5m",
            "last_detection_run": 1_700_000_000i64,
        });
        let item = anomaly_config_to_list_item(&v).expect("should parse");
        assert_eq!(item.name, "my_config");
        assert_eq!(item.alert_type, "anomaly_detection");
        assert!(item.enabled);
        assert_eq!(item.status.as_deref(), Some("waiting"));
        assert!(!item.is_real_time);
        assert_eq!(item.last_triggered_at, Some(1_700_000_000));
    }

    #[test]
    fn test_anomaly_config_folder_id_defaults_to_default_when_absent() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({ "anomaly_id": id, "name": "x" });
        let item = anomaly_config_to_list_item(&v).expect("should parse");
        assert_eq!(item.folder_id, "default");
    }

    #[test]
    fn test_list_body_flags_unavailable_status_only_when_true() {
        let body = |status_unavailable| ListAlertsResponseBody {
            list: vec![],
            status_unavailable,
        };
        assert_eq!(
            serde_json::to_string(&body(false)).unwrap(),
            r#"{"list":[]}"#
        );
        assert_eq!(
            serde_json::to_string(&body(true)).unwrap(),
            r#"{"list":[],"status_unavailable":true}"#
        );
    }

    #[test]
    fn test_list_alerts_response_item_skip_fields_absent_when_none() {
        let item = ListAlertsResponseBodyItem {
            alert_id: svix_ksuid::Ksuid::new(None, None),
            folder_id: "f1".to_string(),
            folder_name: "folder".to_string(),
            name: "alert".to_string(),
            owner: None,
            description: None,
            alert_type: "anomaly_detection".to_string(),
            stream_name: None,
            stream_type: None,
            condition: None,
            trigger_condition: None,
            enabled: false,
            last_triggered_at: None,
            last_satisfied_at: None,
            is_real_time: false,
            last_trained_at: None,
            status: None,
            last_error: None,
            last_outcome: None,
            last_outcome_at: None,
            last_outcome_since: None,
            level: None,
            level_since: None,
            priority: None,
            oncall_team: None,
            tags: vec![],
            destinations: vec![],
            template: None,
            groups_observed: None,
            groups_firing: None,
            groups_observed_is_lower_bound: None,
            groups_firing_is_lower_bound: None,
            context_attributes: None,
            child_count: None,
            referenced_by_composite_count: None,
            expression_summary: None,
            active_downtime: None,
            firing_started_at: None,
            ack: None,
            leases: vec![],
            incident: None,
            has_suppression: false,
            suppression_summary: None,
            downtime_dimensions: HashMap::new(),
        };
        let json = serde_json::to_value(&item).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.get("condition").is_some_and(serde_json::Value::is_null));
        assert!(!obj.contains_key("trigger_condition"));
        assert!(!obj.contains_key("last_trained_at"));
        assert!(!obj.contains_key("status"));
        assert!(!obj.contains_key("last_error"));
        // Empty destinations / no override template are omitted from the wire.
        assert!(!obj.contains_key("destinations"));
        assert!(!obj.contains_key("template"));
        // §5.4: a non-multi alert must not advertise a group summary at all —
        // an absent field reads as "not a multi-alert", a zero would read as
        // "observed no groups".
        assert!(!obj.contains_key("groups_observed"));
        assert!(!obj.contains_key("groups_firing"));
        assert!(!obj.contains_key("groups_observed_is_lower_bound"));
        assert!(!obj.contains_key("groups_firing_is_lower_bound"));
        // Absent means "resolved at fire time", which the list renders as its
        // own label. A `null` would be a third state the column has no words
        // for.
        assert!(!obj.contains_key("oncall_team"));
    }

    #[test]
    fn test_generate_sql_response_metadata_none_absent() {
        let r = GenerateSqlResponseBody {
            sql: "SELECT 1".to_string(),
            metadata: None,
        };
        let json = serde_json::to_value(&r).unwrap();
        assert!(!json.as_object().unwrap().contains_key("metadata"));
    }

    #[test]
    fn test_generate_sql_response_metadata_some_present() {
        let r = GenerateSqlResponseBody {
            sql: "SELECT 1".to_string(),
            metadata: Some(GenerateSqlMetadata {
                has_aggregation: true,
                has_conditions: false,
                has_group_by: false,
            }),
        };
        let json = serde_json::to_value(&r).unwrap();
        assert!(json.as_object().unwrap().contains_key("metadata"));
    }

    #[test]
    fn test_anomaly_config_trigger_condition_derived_from_window_and_interval() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({
            "anomaly_id": id,
            "name": "x",
            "detection_window_seconds": 120,
            "schedule_interval": "2m",
        });
        let item = anomaly_config_to_list_item(&v).expect("should parse");
        let tc = item
            .trigger_condition
            .expect("trigger_condition should be set");
        assert_eq!(tc.period_minutes, 2); // 120 / 60
        assert_eq!(tc.frequency_minutes, 2); // "2m" → 2
    }

    #[test]
    fn test_anomaly_config_missing_name_returns_none() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({ "anomaly_id": id });
        assert!(anomaly_config_to_list_item(&v).is_none());
    }

    #[test]
    fn test_anomaly_config_empty_folder_id_defaults_to_default() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({ "anomaly_id": id, "name": "x", "folder_id": "" });
        let item = anomaly_config_to_list_item(&v).expect("should parse");
        assert_eq!(item.folder_id, "default");
    }

    #[test]
    fn test_anomaly_config_last_error_non_empty_is_set() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({ "anomaly_id": id, "name": "x", "last_error": "oops" });
        let item = anomaly_config_to_list_item(&v).expect("should parse");
        assert_eq!(item.last_error, Some("oops".to_string()));
    }

    #[test]
    fn test_anomaly_config_empty_last_error_is_none() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({ "anomaly_id": id, "name": "x", "last_error": "" });
        let item = anomaly_config_to_list_item(&v).expect("should parse");
        assert!(item.last_error.is_none());
    }

    #[test]
    fn test_anomaly_config_training_completed_at_populates_last_trained_at() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({ "anomaly_id": id, "name": "x", "training_completed_at": 1_700_000i64 });
        let item = anomaly_config_to_list_item(&v).expect("should parse");
        assert_eq!(item.last_trained_at, Some(1_700_000i64));
    }

    #[test]
    fn test_anomaly_config_empty_description_is_none() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({ "anomaly_id": id, "name": "x", "description": "" });
        let item = anomaly_config_to_list_item(&v).expect("should parse");
        assert!(item.description.is_none());
    }

    #[test]
    fn test_list_alerts_item_try_from_missing_alert_id_returns_err() {
        let folder = meta_folders::Folder::default();
        let alert = meta_alerts::Alert::default(); // id is None
        let result = ListAlertsResponseBodyItem::try_from((folder, alert, None));
        assert!(result.is_err());
    }

    #[test]
    fn test_list_alerts_body_try_from_propagates_err_when_alert_id_missing() {
        let folder = meta_folders::Folder::default();
        let alert = meta_alerts::Alert::default(); // id is None
        let result = ListAlertsResponseBody::try_from(vec![(folder, alert, None)]);
        assert!(result.is_err());
    }

    #[test]
    fn test_list_alerts_item_try_from_realtime_alert() {
        let mut alert = meta_alerts::Alert::default();
        alert.id = Some(svix_ksuid::Ksuid::new(None, None));
        alert.is_real_time = true;
        let folder = meta_folders::Folder {
            folder_id: "f1".to_string(),
            name: "Folder".to_string(),
            description: String::new(),
            icon: None,
        };
        let item = ListAlertsResponseBodyItem::try_from((folder, alert, None)).unwrap();
        assert_eq!(item.alert_type, "realtime");
        assert!(item.is_real_time);
    }

    /// The defect this field was added for. The list column reads the alert's
    /// bound team, and the field was never on the item — so a deliberately
    /// pinned alert was indistinguishable from an unbound one.
    #[test]
    fn test_a_bound_alert_reports_the_team_it_names() {
        let mut alert = meta_alerts::Alert::default();
        alert.id = Some(svix_ksuid::Ksuid::new(None, None));
        alert.oncall_team = Some("team_payments".to_string());

        let item =
            ListAlertsResponseBodyItem::try_from((meta_folders::Folder::default(), alert, None))
                .unwrap();

        assert_eq!(item.oncall_team.as_deref(), Some("team_payments"));
        let json = serde_json::to_value(&item).unwrap();
        assert_eq!(
            json.get("oncall_team").and_then(|t| t.as_str()),
            Some("team_payments")
        );
    }

    /// Unbound is the absence of the field, not an empty string — the column
    /// renders "resolved at fire time" from absence, and a blank value would
    /// draw an empty team chip instead.
    #[test]
    fn test_an_unbound_alert_omits_the_field_entirely() {
        let mut blank = meta_alerts::Alert::default();
        blank.id = Some(svix_ksuid::Ksuid::new(None, None));
        blank.oncall_team = Some("   ".to_string());

        let item =
            ListAlertsResponseBodyItem::try_from((meta_folders::Folder::default(), blank, None))
                .unwrap();

        assert!(item.oncall_team.is_none(), "whitespace is not a team");
        let json = serde_json::to_value(&item).unwrap();
        assert!(!json.as_object().unwrap().contains_key("oncall_team"));
    }

    /// An anomaly config takes the other construction path. It carried the same
    /// column and would otherwise have kept the bug after the alert path lost it.
    #[test]
    fn test_an_anomaly_config_reports_its_team_too() {
        let id = valid_ksuid_str();
        let v = serde_json::json!({
            "anomaly_id": id,
            "name": "x",
            "oncall_team": "team_search",
        });

        let item = anomaly_config_to_list_item(&v).expect("should parse");

        assert_eq!(item.oncall_team.as_deref(), Some("team_search"));
    }

    #[test]
    fn test_list_alerts_item_try_from_scheduled_alert() {
        let mut alert = meta_alerts::Alert::default();
        alert.id = Some(svix_ksuid::Ksuid::new(None, None));
        alert.is_real_time = false;
        alert.name = "my-alert".to_string();
        let folder = meta_folders::Folder::default();
        let item = ListAlertsResponseBodyItem::try_from((folder, alert, None)).unwrap();
        assert_eq!(item.alert_type, "scheduled");
        assert_eq!(item.name, "my-alert");
        assert!(!item.is_real_time);
    }

    #[test]
    fn slo_alert_list_discriminator_precedes_realtime_and_scheduled() {
        use config::meta::{
            alerts::Operator,
            slo::condition::{SloAlertKind, SloCondition},
        };

        for is_real_time in [false, true] {
            let mut alert = meta_alerts::Alert::default();
            alert.id = Some(svix_ksuid::Ksuid::new(None, None));
            alert.is_real_time = is_real_time;
            alert.query_condition.slo_condition = Some(SloCondition {
                slo_id: "3H0eMU7B6x12345678901234567".to_string(),
                kind: SloAlertKind::ErrorBudget,
                operator: Operator::GreaterThan,
                critical: 10.0,
                warning: None,
                long_window_secs: None,
                short_window_secs: None,
                multi_alert: false,
            });

            let item = ListAlertsResponseBodyItem::try_from((
                meta_folders::Folder::default(),
                alert,
                None,
            ))
            .unwrap();
            assert_eq!(item.alert_type, "slo");
        }
    }

    #[test]
    fn test_list_alerts_body_try_from_empty_vec_ok() {
        let result = ListAlertsResponseBody::try_from(vec![]);
        assert!(result.is_ok());
        assert!(result.unwrap().list.is_empty());
    }
}

#[derive(Default, Serialize, ToSchema)]
pub struct AlertBulkEnableResponse {
    #[schema(value_type = Vec<String>)]
    pub successful: Vec<Ksuid>,
    #[schema(value_type = Vec<String>)]
    pub unsuccessful: Vec<Ksuid>,
    pub err: Option<String>,
}

/// HTTP response body for `GenerateSql` endpoint.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct GenerateSqlResponseBody {
    /// The generated SQL query string
    #[schema(example = "SELECT * FROM \"my_stream\" WHERE field > 100")]
    pub sql: String,

    /// Optional metadata about the generated query
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<GenerateSqlMetadata>,
}

/// Metadata about the generated SQL query.
#[derive(Clone, Debug, Serialize, ToSchema)]
pub struct GenerateSqlMetadata {
    /// Whether aggregation is present
    pub has_aggregation: bool,

    /// Whether WHERE clause is present
    pub has_conditions: bool,

    /// Whether GROUP BY is present
    pub has_group_by: bool,
}
#[cfg(test)]
mod anomaly_priority_tag_tests {
    use super::*;

    fn cfg(extra: serde_json::Value) -> serde_json::Value {
        let mut base = serde_json::json!({
            "anomaly_id": <Ksuid as svix_ksuid::KsuidLike>::new(None, None).to_string(),
            "name": "anom",
            "folder_id": "default",
            "stream_name": "s",
            "stream_type": "logs",
            "enabled": true,
        });
        if let (Some(b), Some(e)) = (base.as_object_mut(), extra.as_object()) {
            for (k, v) in e {
                b.insert(k.clone(), v.clone());
            }
        }
        base
    }

    /// Feature 2: anomaly configs surface priority/tags on the list, so they
    /// render and filter alongside alerts instead of always showing "—".
    #[test]
    fn test_anomaly_list_item_carries_priority_and_tags() {
        let item = anomaly_config_to_list_item(&cfg(serde_json::json!({
            "priority": 2,
            "tags": ["prod", "service:checkout"],
        })))
        .expect("should map");
        assert_eq!(item.priority, Some(2));
        assert_eq!(item.tags, vec!["prod", "service:checkout"]);
    }

    /// Pre-Feature-2 configs have neither key; they must map to unset rather
    /// than failing the whole list.
    #[test]
    fn test_anomaly_list_item_without_the_fields_is_unset() {
        let item = anomaly_config_to_list_item(&cfg(serde_json::json!({}))).expect("should map");
        assert_eq!(item.priority, None);
        assert!(item.tags.is_empty());
    }

    /// A corrupt row must degrade to unset, never take the alert list down:
    /// an out-of-range id is not a valid priority, and a non-array tags blob
    /// is not a tag list.
    #[test]
    fn test_anomaly_list_item_degrades_on_corrupt_values() {
        for bad in [
            serde_json::json!(0),
            serde_json::json!(6),
            serde_json::json!(99),
        ] {
            let item =
                anomaly_config_to_list_item(&cfg(serde_json::json!({ "priority": bad }))).unwrap();
            assert_eq!(item.priority, None, "id {bad} must not decode");
        }
        let item = anomaly_config_to_list_item(&cfg(serde_json::json!({
            "tags": {"not": "an array"}
        })))
        .unwrap();
        assert!(item.tags.is_empty());
    }

    /// The list response omits both when unset, so a pre-Feature-2 anomaly
    /// config serializes exactly as it did before.
    #[test]
    fn test_unset_fields_are_omitted_from_the_response() {
        let item = anomaly_config_to_list_item(&cfg(serde_json::json!({}))).unwrap();
        let json = serde_json::to_value(&item).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("priority"));
        assert!(!obj.contains_key("tags"));
    }

    /// `enrich_with_run_state` cannot reach an anomaly, so the scheduler records
    /// the outcome on the trigger and `list_configs` merges it in.
    #[test]
    fn test_last_outcome_is_read_from_the_recorded_trigger_value() {
        for outcome in ["firing", "normal", "error", "skipped"] {
            let item = anomaly_config_to_list_item(&cfg(serde_json::json!({
                "last_outcome": outcome,
                "last_outcome_at": 1_700,
            })))
            .unwrap();
            assert_eq!(item.last_outcome.as_deref(), Some(outcome));
            // Never presented as live state — always qualified by when it ran.
            assert_eq!(item.last_outcome_at, Some(1_700));
        }
    }

    /// Why the outcome is recorded, not inferred: any derivation from the config
    /// row reports a permanently broken detector as healthy.
    #[test]
    fn test_an_errored_run_is_not_reported_as_normal() {
        let item = anomaly_config_to_list_item(&cfg(serde_json::json!({
            "is_trained": true,
            "enabled": true,
            "last_outcome": "error",
            "last_outcome_at": 2_000,
            // Identical to a clean run: nothing here distinguishes the two.
            "last_detection_run": 2_000,
        })))
        .unwrap();
        assert_eq!(item.last_outcome.as_deref(), Some("error"));
    }

    /// Nothing recorded yet — never run, or last run predates the upgrade.
    #[test]
    fn test_last_outcome_is_unset_when_nothing_was_recorded() {
        let item = anomaly_config_to_list_item(&cfg(serde_json::json!({
            "is_trained": true,
            // Present and zero: `push` binds start_time as a literal 0, so a
            // freshly created trigger reports a run that never happened.
            "last_detection_run": 0,
        })))
        .unwrap();
        assert_eq!(item.last_outcome, None);
        assert_eq!(item.last_outcome_at, None);
        let json = serde_json::to_value(&item).unwrap();
        assert!(!json.as_object().unwrap().contains_key("last_outcome"));
    }

    /// Echoing `last_outcome_at` would claim the outcome changed on every run.
    #[test]
    fn test_last_outcome_since_is_not_faked_from_the_run_timestamp() {
        let item = anomaly_config_to_list_item(&cfg(serde_json::json!({
            "last_outcome": "normal",
            "last_outcome_at": 2_000,
        })))
        .unwrap();
        assert_eq!(item.last_outcome_since, None);
    }

    /// The detector reports a count, never a warning/critical classification.
    #[test]
    fn test_anomaly_configs_have_no_level() {
        let item = anomaly_config_to_list_item(&cfg(serde_json::json!({
            "last_outcome": "firing",
            "last_outcome_at": 2_500,
        })))
        .unwrap();
        assert_eq!(item.level, None);
        assert_eq!(item.level_since, None);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn an_anomaly_on_a_service_in_its_sql_shows_the_chip_of_that_service() {
        use config::meta::{
            correlation::FieldAlias,
            downtimes::{Downtime, TargetModule},
        };
        use o2_enterprise::enterprise::downtimes::scope::{TargetItem, matches, target_for};

        let groups = [FieldAlias {
            id: "service".to_string(),
            display: "Service".to_string(),
            group: None,
            fields: vec!["service".to_string()],
            is_workload_type: false,
            is_location: false,
        }];
        let v = cfg(serde_json::json!({
            "query_mode": "custom_sql",
            "custom_sql": "SELECT count(*) AS c FROM \"logs\" WHERE service = 'payments'",
        }));
        let mut item = anomaly_config_to_list_item(&v).expect("should parse");
        assert!(item.tags.is_empty());
        item.downtime_dimensions = anomaly_downtime_dimensions(&v, &item.tags, &groups);

        let downtime: Downtime = serde_json::from_value(serde_json::json!({
            "id": "dt-1", "org": "default", "name": "payments maintenance",
            "condition": { "type": "pair", "key": "service", "operator": "=", "value": "payments" },
            "targets": [{ "module": "anomaly_detections", "folders": { "kind": "all" } }],
            "schedule": {
                "repeat": "none", "starts_at": 0, "timezone": "UTC", "duration_secs": 60
            },
            "created_by": "lin", "created_at": 0, "updated_by": "lin", "updated_at": 0
        }))
        .unwrap();
        let target = target_for(&downtime.targets, TargetModule::AnomalyDetections).unwrap();
        let id = item.alert_id.to_string();
        let dims = list_item_dimensions(&item);
        let row = TargetItem {
            id: &id,
            folder_id: &item.folder_id,
            dimensions: &dims,
            tags: &[],
        };
        assert!(
            matches(target, downtime.condition.as_ref(), &row),
            "{dims:?}"
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_recorded_downtime_keeps_its_version_folder_groups_and_source_but_never_ends_here() {
        use config::meta::downtimes::{Downtime, MuteSource};

        let row: Downtime = serde_json::from_value(serde_json::json!({
            "id": "dt-1", "org": "default", "folder_id": "ops", "name": "quick mute",
            "targets": [{ "module": "alerts", "folders": { "kind": "all" }, "ids": ["a1"] }],
            "alert_groups": [{ "alert_id": "a1", "group_key": "k1" }],
            "source": "slack",
            "schedule": {
                "repeat": "none", "starts_at": 0, "ends_at": 60_000_000, "timezone": "UTC",
                "duration_secs": 60
            },
            "version": 4,
            "created_by": "lin", "created_at": 0, "updated_by": "lin", "updated_at": 0
        }))
        .unwrap();
        let chip = still_active(std::slice::from_ref(&row), "dt-1", 1_000_000).expect("live");
        assert_eq!(chip.version, 4);
        assert_eq!(chip.folder_id, "ops");
        assert_eq!(chip.source, Some(MuteSource::Slack));
        assert_eq!(chip.alert_groups, row.alert_groups);
        assert_eq!(chip.ends_at, 60_000_000);
        assert!(!chip.end_here);
    }
}
