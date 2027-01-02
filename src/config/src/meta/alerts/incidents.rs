// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// utoipa builds every IncidentEventType variant's schema in one generated function.
#![allow(clippy::large_unopt_stack_frames)]

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::rca_steering::SteerKind;
use crate::meta::{audit::ChangeAction, oncall::ResolutionCause};

/// The `Reopened` reason of a manual status change; an unacknowledge writes another one.
pub const MANUAL_REOPEN_REASON: &str = "Manually reopened";

/// The `Resolved` reason of a security case the sweep closed after it went quiet.
pub const NO_FURTHER_ACTIVITY_REASON: &str = "No further activity";

/// The author of the events and verdicts the system records on its own.
pub const SYSTEM_USER_EMAIL: &str = "system@openobserve.ai";
/// The author of system notes on a timeline, as `incident_events::SYSTEM_COMMENTER` writes them.
const SYSTEM_COMMENTER: &str = "system";

pub const FIRING_LABELS_MAX_KEYS: usize = 64;
pub const FIRING_LABELS_MAX_BYTES: usize = 4096;
const FIRING_LABEL_VALUE_MAX_BYTES: usize = 256;
/// Related cases a case's detail lists; the rest are counted in `related_more`.
pub const MAX_RELATED_CASES: usize = 10;
/// Shared entities a related case names; `shared_count` counts them all.
pub const MAX_SHARED_ENTITIES: usize = 3;
/// Other-row label sets one firing stores in `row_labels`; the rest are cut.
pub const ROW_LABEL_SETS_MAX: usize = 200;
/// Bytes of one firing's serialized `row_labels`; sets past it are cut.
pub const ROW_LABELS_MAX_BYTES: usize = 32 * 1024;
/// Characters of the note a person leaves when resolving an incident.
pub const RESOLVE_NOTE_MAX_CHARS: usize = 2_000;
/// Stored in `rca_off_reason` when `start_run`, or the incident read before it, failed.
pub const RCA_OFF_START_FAILED: &str = "start_failed";

/// The anchor keys of a firing's other rows, as `alert_incident_alerts.row_labels` stores them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RowLabels {
    pub sets: Vec<BTreeMap<String, String>>,
    /// Sets were left out at a cap.
    pub cut: bool,
}

impl RowLabels {
    /// `None` for a value that is not this shape, so one bad row never hides its incident.
    pub fn parse(json: &str) -> Option<Self> {
        serde_json::from_str(json).ok()
    }
}

/// Where a firing's labels come from, resolved once per alert instead of once per row.
pub enum LabelSource {
    Series,
    Columns(Vec<String>),
    Nothing,
}

impl LabelSource {
    pub fn labels(
        &self,
        row: &serde_json::Map<String, serde_json::Value>,
    ) -> HashMap<String, String> {
        match self {
            Self::Series => super::dispatch::promql_series_labels(row)
                .into_iter()
                .collect(),
            Self::Columns(columns) => super::dispatch::row_group_labels(row, columns)
                .into_iter()
                .collect(),
            Self::Nothing => HashMap::new(),
        }
    }
}

/// Incident status lifecycle: Open → Acknowledged → Resolved
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum IncidentStatus {
    #[default]
    Open,
    Acknowledged,
    Resolved,
}

impl std::fmt::Display for IncidentStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Open => write!(f, "open"),
            Self::Acknowledged => write!(f, "acknowledged"),
            Self::Resolved => write!(f, "resolved"),
        }
    }
}

impl std::str::FromStr for IncidentStatus {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_lowercase().as_str() {
            "open" => Ok(Self::Open),
            "acknowledged" => Ok(Self::Acknowledged),
            "resolved" => Ok(Self::Resolved),
            _ => Err("invalid incident status"),
        }
    }
}

/// Incident severity levels (P1 = highest priority)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
pub enum IncidentSeverity {
    P1,
    P2,
    #[default]
    P3,
    P4,
}

impl IncidentSeverity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::P1 => "P1",
            Self::P2 => "P2",
            Self::P3 => "P3",
            Self::P4 => "P4",
        }
    }
}

impl std::fmt::Display for IncidentSeverity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::P1 => write!(f, "P1"),
            Self::P2 => write!(f, "P2"),
            Self::P3 => write!(f, "P3"),
            Self::P4 => write!(f, "P4"),
        }
    }
}

impl std::str::FromStr for IncidentSeverity {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_uppercase().as_str() {
            "P1" => Ok(Self::P1),
            "P2" => Ok(Self::P2),
            "P3" => Ok(Self::P3),
            "P4" => Ok(Self::P4),
            _ => Err("invalid incident severity"),
        }
    }
}

/// How an alert was correlated to an incident
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CorrelationReason {
    /// Correlation key from Service Discovery
    ServiceDiscovery,
    /// Correlated by matching primary dimensions (cluster, region, namespace)
    PrimaryMatch,
    /// Correlated by matching secondary dimensions (service, deployment)
    SecondaryMatch,
    /// Fallback: no dimensions found, isolated by alert ID
    AlertId,
    /// A security firing on the same host, user or address as the case
    Entity,
}

impl std::fmt::Display for CorrelationReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ServiceDiscovery => write!(f, "service_discovery"),
            Self::PrimaryMatch => write!(f, "primary_match"),
            Self::SecondaryMatch => write!(f, "secondary_match"),
            Self::AlertId => write!(f, "alert_id"),
            Self::Entity => write!(f, "entity"),
        }
    }
}

impl std::str::FromStr for CorrelationReason {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.to_lowercase().as_str() {
            "service_discovery" => Ok(Self::ServiceDiscovery),
            "primary_match" => Ok(Self::PrimaryMatch),
            "secondary_match" => Ok(Self::SecondaryMatch),
            "alert_id" => Ok(Self::AlertId),
            "entity" => Ok(Self::Entity),
            unmatched => Err(format!("'{unmatched}' is not a valid CorrelationReason")),
        }
    }
}

/// Classification of correlation key strength for hierarchical upgrade logic
///
/// Hierarchy: AlertId (weakest) → Secondary → Primary (strongest)
/// Upgrades only move UP the hierarchy, never down.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, Serialize, Deserialize, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum KeyType {
    /// Weakest: No stable dimensions found, isolated by alert ID
    #[default]
    AlertId,
    Secondary,
    Primary,
}

impl KeyType {
    pub fn from_stored(s: &str) -> Self {
        match s {
            "Primary" => Self::Primary,
            "Secondary" => Self::Secondary,
            _ => Self::AlertId,
        }
    }

    pub const fn can_upgrade_to(&self, target: Self) -> bool {
        matches!(
            (self, target),
            (Self::AlertId, Self::Secondary | Self::Primary)
                | (Self::Secondary, Self::Primary | Self::Secondary)
                | (Self::Primary, Self::Primary)
        )
    }
}

impl std::fmt::Display for KeyType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AlertId => write!(f, "AlertId"),
            Self::Secondary => write!(f, "Secondary"),
            Self::Primary => write!(f, "Primary"),
        }
    }
}

/// Dimension relationship for Venn diagram subset/superset matching
///
/// Used to determine if an incoming alert's dimensions are compatible
/// with an existing incident's dimensions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DimensionRelationship {
    /// New alert has MORE specific dimensions (superset)
    /// Example: existing={ns:prod}, new={ns:prod, cluster:us-east}
    /// Action: UPGRADE incident dimensions
    NewIsSuperset,

    /// New alert has LESS specific dimensions (subset)
    /// Example: existing={ns:prod, cluster:us-east}, new={ns:prod}
    /// Action: ADD alert, keep existing dimensions
    NewIsSubset,

    /// Same dimensions (all keys and values match)
    /// Example: existing={ns:prod}, new={ns:prod}
    /// Action: ADD alert to incident
    Equal,

    /// Some dimensions match, some don't (ambiguous)
    /// Example: existing={ns:prod, db:postgres}, new={ns:prod, db:redis}
    /// Action: CREATE separate incident
    PartialOverlap,

    /// Same keys but DIFFERENT values (conflicting)
    /// Example: existing={region:us-east}, new={region:us-west}
    /// Action: CREATE separate incident (incompatible)
    Incompatible,
}

impl DimensionRelationship {
    pub fn check(
        existing_dims: &HashMap<String, String>,
        new_dims: &HashMap<String, String>,
    ) -> Self {
        if existing_dims.is_empty() && new_dims.is_empty() {
            return Self::Equal;
        }
        if new_dims.is_empty() {
            return Self::PartialOverlap;
        }
        if existing_dims.is_empty() {
            return Self::NewIsSuperset;
        }

        for (key, existing_value) in existing_dims {
            if let Some(new_value) = new_dims.get(key)
                && new_value != existing_value
            {
                return Self::Incompatible;
            }
        }

        let all_existing_in_new = existing_dims
            .iter()
            .all(|(k, v)| new_dims.get(k) == Some(v));
        if all_existing_in_new {
            return if new_dims.len() > existing_dims.len() {
                Self::NewIsSuperset
            } else {
                Self::Equal
            };
        }

        let all_new_in_existing = new_dims
            .iter()
            .all(|(k, v)| existing_dims.get(k) == Some(v));
        if all_new_in_existing {
            return Self::NewIsSubset;
        }

        Self::PartialOverlap
    }
}

/// Alert flow graph showing how alerts cascaded across services over time
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
pub struct IncidentTopology {
    /// Alert nodes - each unique (service, alert) pair
    pub nodes: Vec<AlertNode>,
    /// Deprecated: always serialized empty, kept because released nodes need the key to parse;
    /// legacy edges are still accepted on read.
    #[schema(deprecated)]
    #[serde(default, serialize_with = "empty_edges")]
    pub edges: Vec<AlertEdge>,
    /// Related incident IDs (for cross-incident correlation)
    pub related_incident_ids: Vec<String>,
}

/// Node in the alert flow graph
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AlertNode {
    /// Unique alert identifier (from alert definition)
    pub alert_id: String,
    /// Human-readable alert name for display
    pub alert_name: String,
    /// Service name (may be "unknown")
    pub service_name: String,
    /// Number of times this alert fired
    pub alert_count: u32,
    /// Timestamp of first occurrence (microseconds)
    pub first_fired_at: i64,
    /// Timestamp of last occurrence (microseconds)
    pub last_fired_at: i64,
    /// Display name of `service_name`, set on response copies only and never stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

/// Edge in the alert flow graph
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AlertEdge {
    /// Source node index
    pub from_node_index: usize,
    /// Target node index
    pub to_node_index: usize,
    /// Type of relationship
    pub edge_type: EdgeType,
}

/// Type of relationship between alert nodes
#[derive(Debug, Clone, Copy, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum EdgeType {
    /// Same service, chronological progression
    Temporal,
    /// Different services, dependency from Service Graph
    ServiceDependency,
}

/// Main incident entity - a group of correlated alerts
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Incident {
    /// KSUID (27 chars)
    pub id: String,
    pub org_id: String,

    pub status: IncidentStatus,
    pub severity: IncidentSeverity,

    /// Timestamps in microseconds
    pub first_alert_at: i64,
    pub last_alert_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    /// Who closed it, [`SYSTEM_USER_EMAIL`] when it closed on its own; `null` is not recorded.
    #[serde(default)]
    pub resolved_by: Option<String>,
    #[serde(default)]
    pub resolve_cause: Option<ResolutionCause>,
    #[serde(default)]
    pub resolve_note: Option<String>,

    pub alert_count: i32,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assigned_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acknowledged_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acknowledged_at: Option<i64>,

    pub created_at: i64,
    pub updated_at: i64,

    #[serde(default)]
    pub group_values: serde_json::Value,
    #[serde(default)]
    pub key_type: KeyType,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub topology_context: Option<IncidentTopology>,

    /// Set while a downtime mutes this incident (D3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub muted_by_downtime_id: Option<String>,

    /// Latest run summary, `null` when never analyzed; the detail response fills its detail
    /// fields.
    #[serde(default)]
    pub rca: Option<super::rca_runs::RcaSummary>,
    /// Why automatic analysis runs never start for this incident (`l0_off`).
    #[serde(default)]
    pub rca_off_reason: Option<String>,
    /// `{"service": display}` for `group_values`, set on response copies only and never stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_values_display: Option<std::collections::HashMap<String, String>>,

    /// Every alert that fired into the incident and how often, most-fired first; list only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_groups: Option<Vec<IncidentAlertGroup>>,

    /// A security case only backfills over past data fired into.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub historical: bool,

    /// When a different detection last joined the security case while someone was working it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_detection_at: Option<i64>,

    /// The incidents a security case escalated to, or the cases escalated to this incident.
    #[serde(default)]
    pub linked_ids: Vec<String>,

    /// Security case only: the cases a promotion split it from or into; never in `linked_ids`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked_case_ids: Option<Vec<String>>,

    /// Security case only: why it is a case of its own; absent for a detection's one case.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<CaseOrigin>,

    /// Security case only: set when none of its detections exists any more.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detection_gone: Option<DetectionGone>,

    /// `null` for a security case and for an incident that opened before the window.
    #[serde(default)]
    pub repeat: Option<IncidentRepeat>,
}

/// How often the incident's opening alert opened one on the same target since `since`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct IncidentRepeat {
    /// This incident included.
    pub count: i64,
    /// This incident's place among them, oldest first, from 1.
    pub position: i64,
    pub since: i64,
    /// The newest cause recorded on another of them, however long ago.
    pub last_cause: Option<RecordedCause>,
}

/// A cause a person recorded when resolving an incident.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RecordedCause {
    pub incident_id: String,
    pub cause: ResolutionCause,
    pub note: Option<String>,
    pub by: Option<String>,
    pub at: i64,
}

/// Who closed an incident and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Resolution {
    pub by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<ResolutionCause>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Resolution {
    /// Whether it says why; an automatic close never does.
    pub fn is_explained(&self) -> bool {
        self.cause.is_some() || self.note.is_some()
    }
}

/// One alert's firings within an incident, for the list row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct IncidentAlertGroup {
    pub alert_id: String,
    pub alert_name: String,
    /// Times this alert fired into the incident
    pub count: i32,
}

/// Alert info within an incident (junction table representation)
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct IncidentAlert {
    pub incident_id: String,
    pub alert_id: String,
    pub alert_name: String,
    #[serde(default)]
    pub alert_kind: AlertKind,
    pub alert_fired_at: i64,
    pub correlation_reason: CorrelationReason,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<std::collections::HashMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotations: Option<std::collections::HashMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detected_source: Option<String>,
    /// The key `mute` takes for this firing's group; absent when the alert keeps no such group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_key: Option<String>,
    /// The value that fired it; absent when it was not recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actual_value: Option<f64>,
}

/// The membership check's verdict on an alert that joined an incident.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberVerdict {
    Related,
    Unrelated,
    Unsure,
}

impl MemberVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Related => "related",
            Self::Unrelated => "unrelated",
            Self::Unsure => "unsure",
        }
    }
}

/// What a membership verdict was inferred from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum InferredBy {
    Ai,
    AlertHistory,
    ServiceGraph,
    Workload,
}

impl InferredBy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ai => "ai",
            Self::AlertHistory => "alert_history",
            Self::ServiceGraph => "service_graph",
            Self::Workload => "workload",
        }
    }

    pub fn from_stored(s: &str) -> Option<Self> {
        match s {
            "ai" => Some(Self::Ai),
            "alert_history" => Some(Self::AlertHistory),
            "service_graph" => Some(Self::ServiceGraph),
            "workload" => Some(Self::Workload),
            _ => None,
        }
    }
}

/// Why and by what an alert was moved out of an incident it had joined.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SplitNote {
    pub alert_id: String,
    pub alert_name: String,
    pub inferred_by: InferredBy,
    pub reason: String,
}

/// A composite alert's light summary, for the incident's live-definition list.
/// Composites have no `alerts` row, so they cannot be a [`super::alert::Alert`];
/// this carries the fields the topology/detail surface needs.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CompositeAlertSummary {
    pub id: String,
    pub name: String,
    pub alert_type: String,
    pub enabled: bool,
    pub folder_id: String,
}

/// Incident with its alerts (for detail view)
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct IncidentWithAlerts {
    #[serde(flatten)]
    pub incident: Incident,
    /// Alert triggers (each alert firing is a separate trigger)
    pub triggers: Vec<IncidentAlert>,
    /// Unique alerts with full details
    pub alerts: Vec<super::alert::Alert>,
    /// Live composite definitions for incident members (`alert_type="composite"`).
    #[serde(default)]
    pub composite_alerts: Vec<CompositeAlertSummary>,
    /// Security case only, so an ops incident's response is unchanged: the other open cases
    /// naming one of its entities ([related_cases]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub related_cases: Option<Vec<RelatedCase>>,
    /// Security case only: related cases past the listed ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub related_more: Option<usize>,
    /// Security case only: the latest case of a removed detection whose alerts now come here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub older_case: Option<OlderCase>,
    /// Links to other incidents whose trace streams the viewer can read; omitted when the viewer
    /// may not list incidents, or when their streams or the links cannot be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<super::incident_links::DetailLink>>,
}

/// Another open security case naming an entity the case read names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RelatedCase {
    pub id: String,
    pub title: Option<String>,
    pub status: IncidentStatus,
    pub severity: IncidentSeverity,
    pub last_alert_at: i64,
    /// The first [MAX_SHARED_ENTITIES] shared entities, in the related case's own order.
    pub shared: Vec<JoinedEntity>,
    pub shared_count: usize,
}

/// Why a security case is one of its own rather than its detection's one case.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CaseOrigin {
    pub kind: CaseOriginKind,
    /// `moved_out`: the case it moved out of; `came_back`: the earlier, closed case.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_case: Option<CaseRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity: Option<JoinedEntity>,
    /// `moved_out`: the evaluations counted when it moved; absent for older moves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span_secs: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CaseOriginKind {
    /// Its entity kept alerting and was promoted out of the detection's case.
    MovedOut,
    /// It opened as a recurrence of a closed case.
    CameBack,
    /// Its detection's grouping setting gives each entity its own case.
    OwnCaseBySetting,
}

/// Another security case, as a reason names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CaseRef {
    pub id: String,
    pub title: Option<String>,
}

/// A security case none of whose detections exists any more.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DetectionGone {
    /// A live security detection has the detection title this case was named from.
    pub replaced: bool,
    /// The open case that live detection files this case's alerts in now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub newer_case: Option<NewerCase>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct NewerCase {
    pub id: String,
    pub title: Option<String>,
    pub status: IncidentStatus,
    pub alert_count: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OlderCase {
    pub id: String,
    pub title: Option<String>,
    pub first_alert_at: i64,
    pub last_alert_at: i64,
    pub alert_count: i32,
}

/// The evaluations that promoted an entity to its own case and their span.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PromotionCount {
    pub evaluations: u32,
    pub span_secs: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct ManualIncidentRequest {
    pub title: String,
    pub severity: String,
    pub service: String,
    pub where_key: String,
    #[serde(default)]
    pub env: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub baseline_version: String,
    #[serde(default)]
    pub verdict_key: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub link: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IncidentCorrelationOutcome {
    /// A brand new incident was created for this alert firing.
    /// Notification should be sent.
    NewIncidentCreated {
        incident_id: String,
        service_name: String,
    },
    /// This alert type appeared in an existing incident for the first time.
    /// Notification should be sent.
    NewAlertTypeJoined {
        incident_id: String,
        service_name: String,
    },
    /// This alert type already existed in the incident — repeated firing.
    /// Notification should be suppressed.
    ExistingAlertRepeated {
        incident_id: String,
        service_name: String,
    },
    /// The alert re-fired at a HIGHER severity than the incident currently
    /// carries (Warning→Critical, T-8). The incident's severity was upgraded
    /// and a notification must be sent — an escalation is never a repeat.
    SeverityEscalated {
        incident_id: String,
        service_name: String,
    },
    /// A member alert's first firing after a manual reopen; notification should be sent.
    FiredAfterReopen {
        incident_id: String,
        service_name: String,
    },
}

impl IncidentCorrelationOutcome {
    /// A member alert firing again sends only when a manual reopen still waited for it.
    pub fn repeated(incident_id: String, service_name: String, after_reopen: bool) -> Self {
        if after_reopen {
            Self::FiredAfterReopen {
                incident_id,
                service_name,
            }
        } else {
            Self::ExistingAlertRepeated {
                incident_id,
                service_name,
            }
        }
    }

    pub fn incident_id(&self) -> &str {
        match self {
            Self::NewIncidentCreated { incident_id, .. }
            | Self::NewAlertTypeJoined { incident_id, .. }
            | Self::ExistingAlertRepeated { incident_id, .. }
            | Self::SeverityEscalated { incident_id, .. }
            | Self::FiredAfterReopen { incident_id, .. } => incident_id,
        }
    }

    pub fn service_name(&self) -> &str {
        match self {
            Self::NewIncidentCreated { service_name, .. }
            | Self::NewAlertTypeJoined { service_name, .. }
            | Self::ExistingAlertRepeated { service_name, .. }
            | Self::SeverityEscalated { service_name, .. }
            | Self::FiredAfterReopen { service_name, .. } => service_name,
        }
    }

    /// The change this correlation made to its incident, naming the firing as `alert`.
    pub fn change(&self, alert: &str) -> Option<(ChangeAction, String)> {
        match self {
            Self::NewIncidentCreated { .. } => {
                Some((ChangeAction::Create, format!("alert {alert} fired")))
            }
            Self::NewAlertTypeJoined { .. } => {
                Some((ChangeAction::Update, format!("alert {alert} joined")))
            }
            Self::SeverityEscalated { .. } => Some((
                ChangeAction::Update,
                format!("alert {alert} fired at a higher severity"),
            )),
            Self::ExistingAlertRepeated { .. } | Self::FiredAfterReopen { .. } => None,
        }
    }

    /// The incident a NEW alert just joined; `None` for a new incident or a member firing again.
    pub fn joined_by_new_alert(&self) -> Option<&str> {
        match self {
            Self::NewAlertTypeJoined { incident_id, .. } => Some(incident_id),
            Self::NewIncidentCreated { .. }
            | Self::ExistingAlertRepeated { .. }
            | Self::SeverityEscalated { .. }
            | Self::FiredAfterReopen { .. } => None,
        }
    }
}

/// Whether an incident's member alert is an OpenObserve alert or an
/// externally-ingested one (External Alert Sources feature).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    #[default]
    Internal,
    External,
    /// A finding AutoObserve paged for; snake_case would read `auto_observe`.
    #[serde(rename = "autoobserve")]
    AutoObserve,
}

impl AlertKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            AlertKind::Internal => "internal",
            AlertKind::External => "external",
            AlertKind::AutoObserve => "autoobserve",
        }
    }

    pub fn from_stored(s: &str) -> Self {
        match s {
            "external" => AlertKind::External,
            "autoobserve" => AlertKind::AutoObserve,
            _ => AlertKind::Internal,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ExternalAlertStatus {
    #[default]
    Firing,
    Resolved,
}

/// One normalized alert event from an external source (Grafana, Alertmanager,
/// generic JSON). Produced by the normalizers, consumed by persistence +
/// correlation. Self-contained: `raw` keeps the per-alert slice of the
/// original payload.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ExternalAlertEvent {
    pub status: ExternalAlertStatus,
    pub dedup_key: String,
    pub title: String,
    pub severity: IncidentSeverity,
    pub labels: HashMap<String, String>,
    /// Source event time (startsAt/endsAt) in epoch micros — NOT receipt time.
    pub event_ts: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default)]
    pub raw: serde_json::Value,
}

/// Built-in default severity mapping (spec §4.9: "no JSON for humans").
/// critical→P1, error/major→P2, warning/minor→P3, info→P4, P1..P4 passthrough,
/// anything else → P3.
pub fn map_external_severity(s: &str) -> IncidentSeverity {
    match s.to_ascii_lowercase().as_str() {
        "critical" | "crit" | "fatal" | "p1" => IncidentSeverity::P1,
        "error" | "major" | "high" | "p2" => IncidentSeverity::P2,
        "warning" | "warn" | "minor" | "p3" => IncidentSeverity::P3,
        "info" | "low" | "ok" | "p4" => IncidentSeverity::P4,
        _ => IncidentSeverity::P3,
    }
}

/// Statistics for incidents dashboard
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct IncidentStats {
    pub total_incidents: i64,
    /// Open or acknowledged.
    pub open_incidents: i64,
    pub acknowledged_incidents: i64,
    pub resolved_incidents: i64,
    /// Open or acknowledged, assigned to nobody.
    #[serde(default)]
    pub unowned_open: i64,
    pub by_severity: HashMap<String, i64>,
    pub by_service: HashMap<String, i64>,
    /// Mean time to resolve in minutes
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mttr_minutes: Option<f64>,
    /// Average alerts per incident
    pub alerts_per_incident_avg: f64,
}

/// The span SOC metrics are read over.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub enum StatsWindow {
    #[serde(rename = "24h")]
    Day,
    #[default]
    #[serde(rename = "7d")]
    Week,
    #[serde(rename = "30d")]
    Month,
}

impl StatsWindow {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Day => "24h",
            Self::Week => "7d",
            Self::Month => "30d",
        }
    }

    pub fn micros(&self) -> i64 {
        const HOUR: i64 = 3_600_000_000;
        match self {
            Self::Day => 24 * HOUR,
            Self::Week => 7 * 24 * HOUR,
            Self::Month => 30 * 24 * HOUR,
        }
    }
}

impl std::str::FromStr for StatsWindow {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "24h" => Ok(Self::Day),
            "7d" => Ok(Self::Week),
            "30d" => Ok(Self::Month),
            other => Err(format!("window is 24h, 7d or 30d, not {other:?}")),
        }
    }
}

/// Median, p90 and mean of a set of durations, in whole seconds; all `None` when it is empty.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct DurationSummary {
    pub count: u64,
    pub median_seconds: Option<i64>,
    pub p90_seconds: Option<i64>,
    pub mean_seconds: Option<i64>,
}

/// The security cases not yet closed, whatever their age.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct OpenCaseStats {
    pub total: u64,
    pub by_status: BTreeMap<String, u64>,
    pub by_severity: BTreeMap<String, u64>,
    pub oldest_age_seconds: Option<i64>,
    pub median_age_seconds: Option<i64>,
}

/// The security cases closed within the window; a close without a verdict counts as `none`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ClosedCaseStats {
    pub total: u64,
    pub by_verdict: BTreeMap<String, u64>,
    pub by_severity: BTreeMap<String, u64>,
}

/// Verdicts on one detection's cases closed within the window.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct DetectionVerdicts {
    pub fp: u64,
    pub tp: u64,
    pub benign: u64,
    /// Every verdict on the merits, stale included, so it can exceed `fp + tp + benign`.
    pub total: u64,
    pub fp_rate: Option<f64>,
}

/// SOC metrics of an org's security cases over a window.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct SecurityCaseStats {
    pub window: StatsWindow,
    /// Microseconds.
    pub from: i64,
    pub to: i64,
    /// Creation to first acknowledgement, of cases first acknowledged in the window.
    pub mtta: DurationSummary,
    /// Creation to close, of cases closed in the window.
    pub mttr: DurationSummary,
    pub open: OpenCaseStats,
    pub closed: ClosedCaseStats,
    /// By detection id; only when asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by_detection: Option<BTreeMap<String, DetectionVerdicts>>,
}

// ==================== INCIDENT EVENTS ====================

/// Classification of how AI/RCA analysis was triggered
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AnalysisTriggerType {
    /// Triggered automatically when new incident is created
    AutomaticNewIncident,
    /// Triggered automatically when alert is added to existing incident
    AutomaticReanalysis,
    /// Triggered manually by user via API
    Manual,
    /// Triggered automatically when incident is reopened
    AutomaticReopened,
}

impl std::fmt::Display for AnalysisTriggerType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AutomaticNewIncident => write!(f, "automatic_new_incident"),
            Self::AutomaticReanalysis => write!(f, "automatic_reanalysis"),
            Self::Manual => write!(f, "manual"),
            Self::AutomaticReopened => write!(f, "automatic_reopened"),
        }
    }
}

/// An analyst's verdict when closing a security case.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CaseVerdict {
    TruePositive,
    FalsePositive,
    Benign,
    Duplicate,
    /// Real activity, but too old to act on, such as a backfill over past data.
    Stale,
    /// Closed without an analyst's verdict, such as a quiet case the sweep closed.
    Undetermined,
}

impl CaseVerdict {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::TruePositive => "true_positive",
            Self::FalsePositive => "false_positive",
            Self::Benign => "benign",
            Self::Duplicate => "duplicate",
            Self::Stale => "stale",
            Self::Undetermined => "undetermined",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        [
            Self::TruePositive,
            Self::FalsePositive,
            Self::Benign,
            Self::Duplicate,
            Self::Stale,
            Self::Undetermined,
        ]
        .into_iter()
        .find(|v| v.as_str() == s)
    }

    /// A judgement of the activity itself, as a detection's false-positive rate counts it.
    pub fn on_the_merits(&self) -> bool {
        matches!(
            self,
            Self::TruePositive | Self::FalsePositive | Self::Benign | Self::Stale
        )
    }
}

/// A single event in an incident's lifecycle timeline
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct IncidentEvent {
    /// Microseconds since epoch
    pub timestamp: i64,
    /// What happened
    #[serde(flatten)]
    pub event_type: IncidentEventType,
}

/// Tagged enum of all possible incident event types
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(tag = "type", content = "data")]
pub enum IncidentEventType {
    /// Incident was created
    Created,

    /// Alert correlated to this incident.
    /// Compacted: same alert_id increments count instead of appending new event.
    Alert {
        alert_id: String,
        alert_name: String,
        count: u32,
        first_at: i64,
        last_at: i64,
    },

    /// Severity escalated automatically
    SeverityUpgrade {
        from: IncidentSeverity,
        to: IncidentSeverity,
        reason: String,
        /// The alert whose firing raised it, so a later "unrelated" verdict can put it back.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        alert_id: Option<String>,
    },

    /// Severity changed manually by user (any direction)
    SeverityOverride {
        from: IncidentSeverity,
        to: IncidentSeverity,
        user_id: String,
    },

    /// Status changed to Acknowledged
    Acknowledged {
        user_id: String,
    },

    /// Status changed to Resolved
    Resolved {
        /// None = auto-resolved by background job
        user_id: Option<String>,
        /// Why the system closed it, such as [`NO_FURTHER_ACTIVITY_REASON`]; older events have
        /// none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        /// The cause and note the person who closed it recorded.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cause: Option<ResolutionCause>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },

    /// Resolved incident reopened
    Reopened {
        user_id: String,
        reason: String,
    },

    /// A person resolved one of the incident's pages, which ended its acknowledgement.
    AckEndedByPageResolve {
        user_id: String,
    },

    DimensionsUpgraded {
        from_key: String,
        to_key: String,
    },

    /// Incident title edited by user
    TitleChanged {
        from: String,
        to: String,
        user_id: String,
    },

    /// Incident assigned/unassigned
    AssignmentChanged {
        from: Option<String>,
        to: Option<String>,
        /// Who changed it; absent on events written before it was recorded.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user_id: Option<String>,
    },

    /// A security case closed with the analyst's verdict.
    Verdict {
        user_id: String,
        verdict: CaseVerdict,
        reason: String,
    },

    /// Firings an analyst attached to the case by hand.
    AlertsAttached {
        user_id: String,
        alert_ids: Vec<String>,
        alert_names: Vec<String>,
    },

    /// An event an analyst opened the case from, or attached to it.
    EventAttached {
        user_id: String,
        stream: String,
        /// The event's own time, in microseconds.
        event_at: i64,
    },

    /// A different detection joined the security case.
    DetectionJoined {
        alert_id: String,
        alert_name: String,
        /// The detection's rule title.
        rule: String,
        /// The rule's Sigma level, e.g. `high`.
        level: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_severity: Option<IncidentSeverity>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to_severity: Option<IncidentSeverity>,
    },

    /// User comment
    Comment {
        user_id: String,
        comment: String,
    },

    /// AI/RCA analysis started
    #[serde(rename = "ai_analysis_begin")]
    AIAnalysisBegin,

    /// AI/RCA analysis completed
    #[serde(rename = "ai_analysis_complete")]
    AIAnalysisComplete,

    /// AI/RCA analysis failed
    #[serde(rename = "ai_analysis_failed")]
    AIAnalysisFailed {
        /// Reason for the failure
        reason: String,
        /// Context in which the analysis was triggered
        trigger_type: AnalysisTriggerType,
        /// Optional error details for debugging
        error_details: Option<String>,
    },

    /// AI/RCA analysis cancelled by a user.
    /// Terminal, like Complete/Failed: clears the in-flight guard immediately so a
    /// retry can start without waiting for the stale threshold.
    #[serde(rename = "ai_analysis_cancelled")]
    AIAnalysisCancelled {
        /// User who cancelled the run. `None` when cancelled by the system.
        user_id: Option<String>,
    },

    /// A responder's steering message reached the live run. Never starts a reanalysis.
    #[serde(rename = "ai_analysis_steered")]
    AiAnalysisSteered {
        run_id: String,
        /// `stg_` + KSUID.
        steer_id: String,
        /// The responder who sent the message.
        user_id: String,
        /// `message` | `answer` | `hypothesis_action` | `guidance`.
        kind: String,
    },

    /// The run asked the responders a question and paused. Never starts a reanalysis.
    #[serde(rename = "ai_analysis_needs_input")]
    AiAnalysisNeedsInput {
        run_id: String,
        /// `callID` of the `ask_responders` call.
        question_id: String,
        need: String,
        question: String,
        /// Answer deadline, µs.
        deadline_at: i64,
    },

    /// Opens an incident an alert was moved into, found unrelated to the one it had joined.
    /// A recovery naming `from_incident_id` follows the firings here.
    SplitFrom {
        from_incident_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from_title: Option<String>,
        alert_id: String,
        alert_name: String,
        inferred_by: InferredBy,
        reason: String,
    },

    /// Opens a security case that carries on one whose span ran out; that case stays open.
    ContinuationOf {
        incident_id: String,
    },

    /// On a security case whose span ran out: the case its later firings opened.
    ContinuedAs {
        incident_id: String,
    },

    /// Opens a security case for a firing whose matching case was resolved.
    RecurrenceOf {
        incident_id: String,
    },

    /// On a resolved security case: the case its recurrence opened.
    RecurredAs {
        incident_id: String,
    },

    /// Opens an entity's own security case once it fired often enough in its detection's case.
    PromotedFrom {
        incident_id: String,
        /// The evaluations that promoted the entity; absent on events written before it was kept.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        evaluations: Option<u32>,
        /// Seconds from the first to the last of those evaluations.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        span_secs: Option<i64>,
    },

    /// On a detection's security case: the case one of its entities was promoted to.
    PromotedTo {
        incident_id: String,
        entity: JoinedEntity,
    },

    /// A detection opened `limit` entity cases within the hour, so its next entities file here.
    Overflow {
        alert_id: String,
        alert_name: String,
        limit: u32,
    },

    /// Entities that joined the case since its last digest, as sent to its destinations.
    EntitiesDigest {
        entities: Vec<JoinedEntity>,
    },

    /// Entities new to the case, which its next digest names.
    EntitiesJoined {
        entities: Vec<JoinedEntity>,
    },

    /// A node is sending the case's digest; another may claim it once `until` passes.
    EntitiesDigestClaimed {
        until: i64,
    },

    /// On a security case: the observability incident it was escalated to.
    EscalatedTo {
        incident_id: String,
    },

    /// On an observability incident: the security case escalated to it.
    EscalatedFrom {
        case_id: String,
        /// Set when the escalation opened the incident: its announcement steps done so far.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        announced: Option<Vec<String>>,
    },

    /// An AutoResolve run planned a change for these entities and waits for approval.
    #[serde(rename = "autoresolve_proposed")]
    AutoResolveProposed {
        run_id: String,
        entities: Vec<JoinedEntity>,
    },

    /// A run's plan was approved or declined; `reason` is `standing_approval`, `case_closed`,
    /// `lapsed` or `standing_stopped` when no person decided on this plan.
    #[serde(rename = "autoresolve_decided")]
    AutoResolveDecided {
        run_id: String,
        approved: bool,
        by: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },

    /// A run ended in `verdict`; `skipped` names the allowlist that kept its entities out of a run.
    #[serde(rename = "autoresolve_ended")]
    AutoResolveEnded {
        run_id: String,
        verdict: String,
        entities: Vec<JoinedEntity>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        allowlist: Option<String>,
        /// Whether a change step of the approved option started; unset for a run never approved.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        change_started: Option<bool>,
    },

    /// A note for the people following the incident; nothing reminds anyone of `next_update_at`.
    #[serde(rename = "status_update")]
    StatusUpdate {
        user_id: String,
        message: String,
        /// The incident's status when it was posted.
        state: IncidentStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        next_update_at: Option<i64>,
    },

    /// Forward-compatibility catch-all for event types this binary does not know.
    ///
    /// During a rolling deploy an old node reads rows written by a newer node. Without
    /// this variant a single unrecognized `type` tag fails the whole `Vec<IncidentEvent>`
    /// parse; combined with `unwrap_or_default()` on the read path that silently yields an
    /// empty timeline, which the next `append` then writes back — destroying every prior
    /// event. Capturing unknown events verbatim keeps them intact across the round-trip.
    ///
    /// CAUTION: this variant absorbs MORE than genuinely-unknown event types. Because
    /// serde falls back to it whenever the tagged variants fail, a *known* tag carrying a
    /// malformed payload (e.g. `{"type":"Comment","data":{"user_id":5}}` — `user_id` must
    /// be a string) also lands here rather than raising a decode error. Preserving the row
    /// is still the right trade, but it means an unknown-variant count is NOT a schema-drift
    /// alarm on its own. Use [`IncidentEventType::is_known_tag`] to tell the two apart.
    ///
    /// Must stay LAST: `#[serde(untagged)]` variants are only tried after all tagged ones.
    #[serde(untagged)]
    Unknown(serde_json::Value),
}

impl IncidentEventType {
    /// Every `type` tag this binary can decode, in serialized form.
    ///
    /// Kept next to the enum so a new variant that omits its tag here is easy to spot in
    /// review; `test_known_tags_matches_variants` fails if the two drift apart.
    pub const KNOWN_TAGS: &'static [&'static str] = &[
        "Created",
        "Alert",
        "SeverityUpgrade",
        "SeverityOverride",
        "Acknowledged",
        "Resolved",
        "Reopened",
        "AckEndedByPageResolve",
        "DimensionsUpgraded",
        "TitleChanged",
        "AssignmentChanged",
        "Verdict",
        "AlertsAttached",
        "EventAttached",
        "DetectionJoined",
        "Comment",
        "ai_analysis_begin",
        "ai_analysis_complete",
        "ai_analysis_failed",
        "ai_analysis_cancelled",
        "ai_analysis_steered",
        "ai_analysis_needs_input",
        "SplitFrom",
        "ContinuationOf",
        "ContinuedAs",
        "RecurrenceOf",
        "RecurredAs",
        "PromotedFrom",
        "PromotedTo",
        "Overflow",
        "EntitiesDigest",
        "EntitiesJoined",
        "EntitiesDigestClaimed",
        "EscalatedTo",
        "EscalatedFrom",
        "autoresolve_proposed",
        "autoresolve_decided",
        "autoresolve_ended",
        "status_update",
    ];

    /// True when `raw` carries a `type` tag this binary recognizes.
    ///
    /// Distinguishes the two populations that both decode to [`Self::Unknown`]:
    /// a tag from a newer node (benign, expected during a rolling deploy) versus a known
    /// tag whose payload failed to parse (a real schema bug worth alerting on).
    pub fn is_known_tag(raw: &serde_json::Value) -> bool {
        raw.get("type")
            .and_then(|t| t.as_str())
            .is_some_and(|tag| Self::KNOWN_TAGS.contains(&tag))
    }

    /// An analysis run's own activity; an unknown `ai_analysis*` tag counts, so history stays
    /// hidden from an older node.
    pub fn is_ai_analysis(&self) -> bool {
        match self {
            Self::AIAnalysisBegin
            | Self::AIAnalysisComplete
            | Self::AIAnalysisFailed { .. }
            | Self::AIAnalysisCancelled { .. }
            | Self::AiAnalysisSteered { .. }
            | Self::AiAnalysisNeedsInput { .. } => true,
            Self::Unknown(raw) => raw
                .get("type")
                .and_then(|t| t.as_str())
                .is_some_and(|tag| tag.starts_with("ai_analysis")),
            _ => false,
        }
    }

    /// A person acting on the case, which ends its wait for an acknowledgement (MTTA).
    pub fn person_triage(&self) -> bool {
        match self {
            Self::Acknowledged { user_id }
            | Self::SeverityOverride { user_id, .. }
            | Self::TitleChanged { user_id, .. }
            | Self::Verdict { user_id, .. }
            | Self::AlertsAttached { user_id, .. }
            | Self::EventAttached { user_id, .. }
            | Self::Comment { user_id, .. } => is_person(user_id),
            Self::Resolved {
                user_id: Some(user_id),
                ..
            }
            | Self::AssignmentChanged {
                to: Some(_),
                user_id: Some(user_id),
                ..
            } => is_person(user_id),
            Self::AutoResolveDecided {
                by, reason: None, ..
            } => is_person(by),
            _ => false,
        }
    }
}

impl IncidentEvent {
    fn now(event_type: IncidentEventType) -> Self {
        Self {
            timestamp: chrono::Utc::now().timestamp_micros(),
            event_type,
        }
    }

    pub fn created() -> Self {
        Self::now(IncidentEventType::Created)
    }

    pub fn alert(
        alert_id: impl Into<String>,
        alert_name: impl Into<String>,
        triggered_at: i64,
    ) -> Self {
        Self::now(IncidentEventType::Alert {
            alert_id: alert_id.into(),
            alert_name: alert_name.into(),
            count: 1,
            first_at: triggered_at,
            last_at: triggered_at,
        })
    }

    pub fn severity_upgrade(
        from: IncidentSeverity,
        to: IncidentSeverity,
        reason: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::SeverityUpgrade {
            from,
            to,
            reason: reason.into(),
            alert_id: None,
        })
    }

    /// A severity change made by one alert's firing, or put back after that alert moved out.
    pub fn severity_changed_by_alert(
        from: IncidentSeverity,
        to: IncidentSeverity,
        reason: impl Into<String>,
        alert_id: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::SeverityUpgrade {
            from,
            to,
            reason: reason.into(),
            alert_id: Some(alert_id.into()),
        })
    }

    pub fn split_from(
        split: &SplitNote,
        from_incident_id: &str,
        from_title: Option<String>,
    ) -> Self {
        Self::now(IncidentEventType::SplitFrom {
            from_incident_id: from_incident_id.to_string(),
            from_title,
            alert_id: split.alert_id.clone(),
            alert_name: split.alert_name.clone(),
            inferred_by: split.inferred_by,
            reason: split.reason.clone(),
        })
    }

    pub fn severity_override(
        from: IncidentSeverity,
        to: IncidentSeverity,
        user_id: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::SeverityOverride {
            from,
            to,
            user_id: user_id.into(),
        })
    }

    pub fn acknowledged(user_id: impl Into<String>) -> Self {
        Self::now(IncidentEventType::Acknowledged {
            user_id: user_id.into(),
        })
    }

    pub fn resolved(user_id: Option<String>) -> Self {
        Self::now(IncidentEventType::Resolved {
            user_id,
            reason: None,
            cause: None,
            note: None,
        })
    }

    /// A person's close, with the cause and note they recorded.
    pub fn resolved_with(resolution: &Resolution) -> Self {
        Self::now(IncidentEventType::Resolved {
            user_id: Some(resolution.by.clone()),
            reason: None,
            cause: resolution.cause,
            note: resolution.note.clone(),
        })
    }

    /// The sweep's close of a quiet security case.
    pub fn auto_closed() -> Self {
        Self::now(IncidentEventType::Resolved {
            user_id: None,
            reason: Some(NO_FURTHER_ACTIVITY_REASON.to_string()),
            cause: None,
            note: None,
        })
    }

    pub fn continuation_of(incident_id: impl Into<String>) -> Self {
        Self::now(IncidentEventType::ContinuationOf {
            incident_id: incident_id.into(),
        })
    }

    pub fn continued_as(incident_id: impl Into<String>) -> Self {
        Self::now(IncidentEventType::ContinuedAs {
            incident_id: incident_id.into(),
        })
    }

    pub fn recurrence_of(incident_id: impl Into<String>) -> Self {
        Self::now(IncidentEventType::RecurrenceOf {
            incident_id: incident_id.into(),
        })
    }

    pub fn recurred_as(incident_id: impl Into<String>) -> Self {
        Self::now(IncidentEventType::RecurredAs {
            incident_id: incident_id.into(),
        })
    }

    pub fn promoted_from(incident_id: impl Into<String>, counted: Option<PromotionCount>) -> Self {
        Self::now(IncidentEventType::PromotedFrom {
            incident_id: incident_id.into(),
            evaluations: counted.map(|c| c.evaluations),
            span_secs: counted.map(|c| c.span_secs),
        })
    }

    pub fn promoted_to(incident_id: impl Into<String>, entity: JoinedEntity) -> Self {
        Self::now(IncidentEventType::PromotedTo {
            incident_id: incident_id.into(),
            entity,
        })
    }

    pub fn escalated_to(incident_id: impl Into<String>) -> Self {
        Self::now(IncidentEventType::EscalatedTo {
            incident_id: incident_id.into(),
        })
    }

    /// `opened` when the escalation opened the incident, so its announcement can be resumed.
    pub fn escalated_from(case_id: impl Into<String>, opened: bool) -> Self {
        Self::now(IncidentEventType::EscalatedFrom {
            case_id: case_id.into(),
            announced: opened.then(Vec::new),
        })
    }

    pub fn autoresolve_proposed(run_id: impl Into<String>, entities: Vec<JoinedEntity>) -> Self {
        Self::now(IncidentEventType::AutoResolveProposed {
            run_id: run_id.into(),
            entities,
        })
    }

    pub fn autoresolve_decided(
        run_id: impl Into<String>,
        approved: bool,
        by: impl Into<String>,
        reason: Option<&str>,
    ) -> Self {
        Self::now(IncidentEventType::AutoResolveDecided {
            run_id: run_id.into(),
            approved,
            by: by.into(),
            reason: reason.map(str::to_string),
        })
    }

    pub fn autoresolve_ended(
        run_id: impl Into<String>,
        verdict: impl Into<String>,
        entities: Vec<JoinedEntity>,
        (allowlist, change_started): (Option<String>, Option<bool>),
    ) -> Self {
        Self::now(IncidentEventType::AutoResolveEnded {
            run_id: run_id.into(),
            verdict: verdict.into(),
            entities,
            allowlist,
            change_started,
        })
    }

    pub fn overflow(
        alert_id: impl Into<String>,
        alert_name: impl Into<String>,
        limit: u32,
    ) -> Self {
        Self::now(IncidentEventType::Overflow {
            alert_id: alert_id.into(),
            alert_name: alert_name.into(),
            limit,
        })
    }

    pub fn entities_digest(entities: Vec<JoinedEntity>) -> Self {
        Self::now(IncidentEventType::EntitiesDigest { entities })
    }

    pub fn entities_joined(entities: Vec<JoinedEntity>) -> Self {
        Self::now(IncidentEventType::EntitiesJoined { entities })
    }

    pub fn ack_ended_by_page_resolve(user_id: impl Into<String>) -> Self {
        Self::now(IncidentEventType::AckEndedByPageResolve {
            user_id: user_id.into(),
        })
    }

    pub fn manually_reopened(user_id: impl Into<String>) -> Self {
        Self::reopened(user_id, MANUAL_REOPEN_REASON)
    }

    pub fn reopened(user_id: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::now(IncidentEventType::Reopened {
            user_id: user_id.into(),
            reason: reason.into(),
        })
    }

    pub fn dimensions_upgraded(from_key: impl Into<String>, to_key: impl Into<String>) -> Self {
        Self::now(IncidentEventType::DimensionsUpgraded {
            from_key: from_key.into(),
            to_key: to_key.into(),
        })
    }

    pub fn title_changed(
        from: impl Into<String>,
        to: impl Into<String>,
        user_id: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::TitleChanged {
            from: from.into(),
            to: to.into(),
            user_id: user_id.into(),
        })
    }

    pub fn assignment_changed(
        from: Option<String>,
        to: Option<String>,
        user_id: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::AssignmentChanged {
            from,
            to,
            user_id: Some(user_id.into()),
        })
    }

    pub fn verdict(
        user_id: impl Into<String>,
        verdict: CaseVerdict,
        reason: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::Verdict {
            user_id: user_id.into(),
            verdict,
            reason: reason.into(),
        })
    }

    pub fn alerts_attached(
        user_id: impl Into<String>,
        alert_ids: Vec<String>,
        alert_names: Vec<String>,
    ) -> Self {
        Self::now(IncidentEventType::AlertsAttached {
            user_id: user_id.into(),
            alert_ids,
            alert_names,
        })
    }

    pub fn event_attached(
        user_id: impl Into<String>,
        stream: impl Into<String>,
        event_at: i64,
    ) -> Self {
        Self::now(IncidentEventType::EventAttached {
            user_id: user_id.into(),
            stream: stream.into(),
            event_at,
        })
    }

    pub fn detection_joined(
        alert_id: impl Into<String>,
        alert_name: impl Into<String>,
        rule: impl Into<String>,
        level: impl Into<String>,
        raised: Option<(IncidentSeverity, IncidentSeverity)>,
    ) -> Self {
        Self::now(IncidentEventType::DetectionJoined {
            alert_id: alert_id.into(),
            alert_name: alert_name.into(),
            rule: rule.into(),
            level: level.into(),
            from_severity: raised.map(|(from, _)| from),
            to_severity: raised.map(|(_, to)| to),
        })
    }

    pub fn comment(user_id: impl Into<String>, comment: impl Into<String>) -> Self {
        Self::now(IncidentEventType::Comment {
            user_id: user_id.into(),
            comment: comment.into(),
        })
    }

    pub fn status_update(
        user_id: impl Into<String>,
        message: impl Into<String>,
        state: IncidentStatus,
        next_update_at: Option<i64>,
    ) -> Self {
        Self::now(IncidentEventType::StatusUpdate {
            user_id: user_id.into(),
            message: message.into(),
            state,
            next_update_at,
        })
    }

    pub fn ai_analysis_begin() -> Self {
        Self::now(IncidentEventType::AIAnalysisBegin)
    }

    pub fn ai_analysis_complete() -> Self {
        Self::now(IncidentEventType::AIAnalysisComplete)
    }

    pub fn ai_analysis_failed(
        reason: impl Into<String>,
        trigger_type: AnalysisTriggerType,
        error_details: Option<String>,
    ) -> Self {
        Self::now(IncidentEventType::AIAnalysisFailed {
            reason: reason.into(),
            trigger_type,
            error_details,
        })
    }

    pub fn ai_analysis_cancelled(user_id: Option<String>) -> Self {
        Self::now(IncidentEventType::AIAnalysisCancelled { user_id })
    }

    pub fn ai_analysis_steered(
        run_id: impl Into<String>,
        steer_id: impl Into<String>,
        user_id: impl Into<String>,
        kind: SteerKind,
    ) -> Self {
        Self::now(IncidentEventType::AiAnalysisSteered {
            run_id: run_id.into(),
            steer_id: steer_id.into(),
            user_id: user_id.into(),
            kind: kind.as_str().to_string(),
        })
    }

    pub fn ai_analysis_needs_input(
        run_id: impl Into<String>,
        question_id: impl Into<String>,
        need: impl Into<String>,
        question: impl Into<String>,
        deadline_at: i64,
    ) -> Self {
        Self::now(IncidentEventType::AiAnalysisNeedsInput {
            run_id: run_id.into(),
            question_id: question_id.into(),
            need: need.into(),
            question: question.into(),
            deadline_at,
        })
    }

    /// Increment alert count if this is an Alert event for the given alert_id.
    /// No-op if not an Alert or different alert_id.
    pub fn increment_alert(&mut self, alert_id: &str, triggered_at: i64) -> bool {
        if let IncidentEventType::Alert {
            alert_id: id,
            count,
            last_at,
            ..
        } = &mut self.event_type
            && id == alert_id
        {
            *count += 1;
            *last_at = triggered_at;
            self.timestamp = chrono::Utc::now().timestamp_micros();
            return true;
        }

        false
    }

    pub fn is_manual_reopen(&self) -> bool {
        matches!(
            &self.event_type,
            IncidentEventType::Reopened { reason, .. } if reason == MANUAL_REOPEN_REASON
        )
    }

    /// Check if this event is any Alert event (regardless of alert_id)
    pub fn is_alert(&self) -> bool {
        matches!(&self.event_type, IncidentEventType::Alert { .. })
    }

    /// Check if this event is an Alert for the given alert_id
    pub fn is_alert_for(&self, alert_id: &str) -> bool {
        matches!(
            &self.event_type,
            IncidentEventType::Alert { alert_id: id, .. } if id == alert_id
        )
    }
}

/// An entity a case names, as [`IncidentEventType::EntitiesJoined`] or a [RelatedCase] lists it.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
pub struct JoinedEntity {
    /// `ip`, `user` or `host`.
    pub kind: String,
    pub value: String,
}

/// The digest line for entities joining a case, e.g. "4 new source IPs joined Path Traversal: a,
/// b, c and 1 more"; names past the third are counted, not listed.
pub fn entities_joined_text(entities: &[JoinedEntity], detection: &str) -> String {
    const NAMED: usize = 3;
    let kind = entities
        .first()
        .map(|e| e.kind.as_str())
        .filter(|kind| entities.iter().all(|e| e.kind == *kind));
    let (one, many) = match kind {
        Some("ip") => ("source IP", "source IPs"),
        Some("user") => ("user", "users"),
        Some("host") => ("host", "hosts"),
        _ => ("entity", "entities"),
    };
    let count = entities.len();
    let noun = if count == 1 { one } else { many };
    let names: Vec<&str> = entities
        .iter()
        .take(NAMED)
        .map(|e| e.value.as_str())
        .collect();
    let listed = match (names.split_last(), count.saturating_sub(NAMED)) {
        (None, _) => String::new(),
        (Some((last, [])), 0) => (*last).to_string(),
        (Some((last, rest)), 0) => format!("{} and {last}", rest.join(", ")),
        (Some(_), more) => format!("{} and {more} more", names.join(", ")),
    };
    format!("{count} new {noun} joined {detection}: {listed}")
}

/// The cases of `open` other than `case_id` naming one of `entities` (same kind and value), P1
/// first and then latest first, capped at [MAX_RELATED_CASES], and how many more there are.
pub fn related_cases(
    case_id: &str,
    entities: &[(&str, String)],
    open: impl IntoIterator<Item = (RelatedCase, Vec<(&'static str, String)>)>,
) -> (Vec<RelatedCase>, usize) {
    let mut related: Vec<RelatedCase> = open
        .into_iter()
        .filter(|(case, _)| case.id != case_id)
        .filter_map(|(mut case, theirs)| {
            let shared: Vec<JoinedEntity> = theirs
                .into_iter()
                .filter(|entity| entities.contains(entity))
                .map(|(kind, value)| JoinedEntity {
                    kind: kind.to_string(),
                    value,
                })
                .collect();
            case.shared_count = shared.len();
            case.shared = shared;
            case.shared.truncate(MAX_SHARED_ENTITIES);
            (case.shared_count > 0).then_some(case)
        })
        .collect();
    related.sort_by(|a, b| {
        (a.severity.as_str().cmp(b.severity.as_str()))
            .then(b.last_alert_at.cmp(&a.last_alert_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    let more = related.len().saturating_sub(MAX_RELATED_CASES);
    related.truncate(MAX_RELATED_CASES);
    (related, more)
}

pub fn affected_services(
    group_values: &serde_json::Value,
    topology: Option<&IncidentTopology>,
) -> Vec<String> {
    let grouped = group_values
        .get("service")
        .and_then(serde_json::Value::as_str);
    let nodes = topology.into_iter().flat_map(|topology| &topology.nodes);
    let mut services = Vec::new();
    for service in grouped
        .into_iter()
        .chain(nodes.map(|node| node.service_name.as_str()))
    {
        if service.is_empty() || service == "unknown" || services.iter().any(|s| s == service) {
            continue;
        }
        services.push(service.to_string());
        if services.len() == 20 {
            break;
        }
    }
    services
}

/// Counts a firing into the trailing block of Alert events, or appends a new Alert event.
pub fn push_alert_event(
    events: &mut Vec<IncidentEvent>,
    alert_id: &str,
    alert_name: &str,
    triggered_at: i64,
) {
    for event in events.iter_mut().rev() {
        if !event.is_alert() {
            break;
        }
        if event.is_alert_for(alert_id) {
            event.increment_alert(alert_id, triggered_at);
            return;
        }
    }
    events.push(IncidentEvent::alert(alert_id, alert_name, triggered_at));
}

/// A firing's labels as stored on its membership row; `None` when it has none.
pub fn firing_labels_json(labels: &HashMap<String, String>) -> Option<String> {
    let kept = capped_labels(labels);
    if kept.is_empty() {
        return None;
    }
    serde_json::to_string(&kept).ok()
}

/// `labels` cut to the stored firing's bounds: values, keys and total size.
pub fn capped_labels(labels: &HashMap<String, String>) -> BTreeMap<String, String> {
    let mut kept: BTreeMap<&str, &str> = labels
        .iter()
        .map(|(k, v)| (k.as_str(), truncate_utf8(v, FIRING_LABEL_VALUE_MAX_BYTES)))
        .collect();
    while kept.len() > FIRING_LABELS_MAX_KEYS {
        kept.pop_last();
    }
    while !kept.is_empty()
        && serde_json::to_string(&kept).is_ok_and(|json| json.len() > FIRING_LABELS_MAX_BYTES)
    {
        kept.pop_last();
    }
    kept.into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// The text, number and boolean members of a JSON object, each as text.
pub fn scalar_labels(object: &serde_json::Value) -> BTreeMap<String, String> {
    let Some(members) = object.as_object() else {
        return BTreeMap::new();
    };
    members
        .iter()
        .filter_map(|(key, value)| {
            let text = match value {
                serde_json::Value::String(text) => text.clone(),
                serde_json::Value::Number(_) | serde_json::Value::Bool(_) => value.to_string(),
                serde_json::Value::Null
                | serde_json::Value::Array(_)
                | serde_json::Value::Object(_) => return None,
            };
            Some((key.clone(), text))
        })
        .collect()
}

/// What an incident opened on: its group values, or its first firing's labels when it has none.
pub fn repeat_target(
    group_values: &serde_json::Value,
    first_labels: Option<&str>,
) -> BTreeMap<String, String> {
    let grouped = scalar_labels(group_values);
    if !grouped.is_empty() {
        return grouped;
    }
    first_labels
        .and_then(|labels| serde_json::from_str(labels).ok())
        .map(|labels| scalar_labels(&labels))
        .unwrap_or_default()
}

/// Two incidents share it when one alert opened both on one target; severity is left out, as it
/// can change per firing.
pub fn repeat_key(opening_alert_id: &str, target: &BTreeMap<String, String>) -> String {
    let target = super::grouping::group_key(target);
    // Length-prefixed, so an alert id can never run into the target.
    sha256::digest(format!(
        "{}:{opening_alert_id};{target}",
        opening_alert_id.len()
    ))
}

/// The resolve note as stored: trimmed, `None` when blank, refused over the limit.
pub fn checked_resolve_note(note: Option<&str>) -> Result<Option<String>, String> {
    let Some(note) = note.map(str::trim).filter(|note| !note.is_empty()) else {
        return Ok(None);
    };
    if note.chars().count() > RESOLVE_NOTE_MAX_CHARS {
        return Err(format!(
            "The note may have at most {RESOLVE_NOTE_MAX_CHARS} characters"
        ));
    }
    Ok(Some(note.to_string()))
}

/// A firing's group-by dimensions, SQL GROUP BY columns included: never its measured values or the
/// WHERE clause's fixed fields, so an ungrouped alert has none.
pub fn firing_labels(
    query: &super::QueryCondition,
    row: &serde_json::Map<String, serde_json::Value>,
) -> HashMap<String, String> {
    firing_label_source(query).labels(row)
}

/// The label source of `query`, which parses its SQL at most once.
pub fn firing_label_source(query: &super::QueryCondition) -> LabelSource {
    let group_by = query
        .aggregation
        .as_ref()
        .and_then(|a| a.group_by.as_deref())
        .filter(|g| !g.is_empty());
    match (&query.query_type, group_by) {
        (super::QueryType::PromQL, _) => LabelSource::Series,
        (_, Some(group_by)) => LabelSource::Columns(group_by.to_vec()),
        (super::QueryType::SQL, None) => {
            let sql = query.sql.as_deref().unwrap_or_default();
            LabelSource::Columns(crate::utils::sql::group_by_columns(sql))
        }
        _ => LabelSource::Nothing,
    }
}

/// Whether `user` is a person rather than the system writing on its own.
pub fn is_person(user: &str) -> bool {
    let user = user.trim();
    !user.is_empty() && user != SYSTEM_USER_EMAIL && user != SYSTEM_COMMENTER
}

/// Whether no firing followed the latest manual reopen; metadata edits do not end the wait.
pub fn manual_reopen_awaits_firing(events: &[IncidentEvent]) -> bool {
    for event in events.iter().rev() {
        if event.is_manual_reopen() {
            return true;
        }
        if event.is_alert() {
            return false;
        }
    }
    false
}

/// Legacy edges index nodes that may since have been rebuilt, so none are written back.
fn empty_edges<S: serde::Serializer>(_: &[AlertEdge], serializer: S) -> Result<S::Ok, S::Error> {
    serde::ser::SerializeSeq::end(serializer.serialize_seq(Some(0))?)
}

fn truncate_utf8(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    // Mirrors record_alert: decide on the timeline, then record the firing into it.
    fn fire_repeat(events: &mut Vec<IncidentEvent>, alert_id: &str) -> bool {
        let after_reopen = manual_reopen_awaits_firing(events);
        push_alert_event(events, alert_id, alert_id, 1);
        matches!(
            IncidentCorrelationOutcome::repeated("inc_1".into(), "checkout".into(), after_reopen),
            IncidentCorrelationOutcome::FiredAfterReopen { .. }
        )
    }

    #[test]
    fn a_manual_reopen_sends_the_next_firing_once() {
        let title = || IncidentEvent::title_changed("old", "new", "u@x.io");
        let cases: Vec<(&str, Vec<IncidentEvent>, Vec<bool>)> = vec![
            (
                "reopen, two firings",
                vec![IncidentEvent::manually_reopened("u@x.io")],
                vec![true, false],
            ),
            (
                "reopen, title change, two firings",
                vec![IncidentEvent::manually_reopened("u@x.io"), title()],
                vec![true, false],
            ),
            (
                "reopen, title change, assignment, two firings",
                vec![
                    IncidentEvent::manually_reopened("u@x.io"),
                    title(),
                    IncidentEvent::assignment_changed(None, Some("v@x.io".into()), "u@x.io"),
                ],
                vec![true, false],
            ),
            (
                "unacknowledge is not a manual reopen",
                vec![IncidentEvent::reopened("u@x.io", "Unacknowledged")],
                vec![false, false],
            ),
            (
                "an acknowledge and unacknowledge after the reopen keep the wait",
                vec![
                    IncidentEvent::manually_reopened("u@x.io"),
                    IncidentEvent::acknowledged("u@x.io"),
                    IncidentEvent::reopened("u@x.io", "Unacknowledged"),
                ],
                vec![true, false],
            ),
            ("no reopen", vec![], vec![false, false]),
        ];
        for (name, after_reopen, want) in cases {
            // The alert's pre-reopen Alert event must not end the wait.
            let mut events = vec![
                IncidentEvent::created(),
                IncidentEvent::alert("a1", "a1", 0),
                IncidentEvent::resolved(Some("u@x.io".into())),
            ];
            events.extend(after_reopen);
            let got: Vec<bool> = want
                .iter()
                .map(|_| fire_repeat(&mut events, "a1"))
                .collect();
            assert_eq!(got, want, "{name}");
        }
    }

    #[test]
    fn another_member_firing_first_uses_up_the_reopen() {
        let mut events = vec![
            IncidentEvent::alert("a1", "a1", 0),
            IncidentEvent::alert("a2", "a2", 0),
            IncidentEvent::manually_reopened("u@x.io"),
        ];
        assert!(fire_repeat(&mut events, "a2"));
        assert!(!fire_repeat(&mut events, "a1"));
    }

    #[test]
    fn each_manual_reopen_sends_its_first_firing() {
        let mut events = vec![IncidentEvent::manually_reopened("u@x.io")];
        assert!(fire_repeat(&mut events, "a1"));
        assert!(!fire_repeat(&mut events, "a1"));
        events.push(IncidentEvent::resolved(Some("u@x.io".into())));
        events.push(IncidentEvent::manually_reopened("u@x.io"));
        assert!(fire_repeat(&mut events, "a1"));
        assert!(!fire_repeat(&mut events, "a1"));
    }

    #[test]
    fn push_alert_event_compacts_only_the_trailing_alert_block() {
        let mut events = vec![IncidentEvent::alert("a1", "a1", 0)];
        push_alert_event(&mut events, "a1", "a1", 5);
        assert_eq!(events.len(), 1);
        events.push(IncidentEvent::manually_reopened("u@x.io"));
        push_alert_event(&mut events, "a1", "a1", 9);
        assert_eq!(events.len(), 3);
        assert!(events[2].is_alert_for("a1"));
    }

    /// Only a new alert joining counts; the same alert firing again never re-pages.
    #[test]
    fn test_only_a_new_alert_joining_names_the_incident() {
        let (id, svc) = (|| "inc_1".to_string(), || "checkout".to_string());
        let cases = [
            (
                IncidentCorrelationOutcome::NewAlertTypeJoined {
                    incident_id: id(),
                    service_name: svc(),
                },
                Some("inc_1"),
            ),
            (
                IncidentCorrelationOutcome::ExistingAlertRepeated {
                    incident_id: id(),
                    service_name: svc(),
                },
                None,
            ),
            (
                IncidentCorrelationOutcome::SeverityEscalated {
                    incident_id: id(),
                    service_name: svc(),
                },
                None,
            ),
            (
                IncidentCorrelationOutcome::NewIncidentCreated {
                    incident_id: id(),
                    service_name: svc(),
                },
                None,
            ),
            (
                IncidentCorrelationOutcome::FiredAfterReopen {
                    incident_id: id(),
                    service_name: svc(),
                },
                None,
            ),
        ];
        for (outcome, want) in cases {
            assert_eq!(outcome.joined_by_new_alert(), want, "{outcome:?}");
        }
    }

    /// A node that predates an event type must still recover the whole timeline.
    ///
    /// Without the `Unknown` catch-all the array parse fails on the first unrecognized
    /// tag, and callers that decode-then-write persist the truncated result — silently
    /// destroying every prior event during a rolling deploy.
    #[test]
    fn test_unknown_event_type_preserves_timeline() {
        let stored = serde_json::json!([
            {"timestamp": 1, "type": "Created"},
            {"timestamp": 2, "type": "some_future_event", "data": {"foo": "bar"}},
            {"timestamp": 3, "type": "ai_analysis_complete"},
        ]);

        let events: Vec<IncidentEvent> = serde_json::from_value(stored.clone()).unwrap();
        assert_eq!(events.len(), 3, "unknown tag must not discard other events");
        assert!(matches!(
            events[1].event_type,
            IncidentEventType::Unknown(_)
        ));

        // The unknown event must survive a read/write cycle byte-for-byte, otherwise an
        // old node rewriting the row would strip data a newer node depends on.
        let rewritten = serde_json::to_value(&events).unwrap();
        assert_eq!(rewritten, stored, "unknown events must round-trip verbatim");
    }

    /// A known tag with a malformed payload is absorbed by `Unknown` rather than erroring.
    ///
    /// This is the wide net documented on the variant: it preserves the row, but it means
    /// an `Unknown` count alone cannot be read as "events from a newer node". `is_known_tag`
    /// is what separates the two, and the read path logs them at different levels.
    #[test]
    fn test_malformed_known_event_is_absorbed_but_detectable() {
        // `user_id` must be a string; a number makes the tagged variant fail to decode.
        let raw = serde_json::json!({
            "timestamp": 9,
            "type": "Comment",
            "data": {"user_id": 5, "comment": "hi"},
        });

        let event: IncidentEvent = serde_json::from_value(raw).unwrap();
        let IncidentEventType::Unknown(inner) = &event.event_type else {
            panic!("malformed known event should fall through to Unknown");
        };

        // The distinguishing signal: the tag is one we own, so this is schema drift, not
        // a forward-compatible event from a newer binary.
        assert!(
            IncidentEventType::is_known_tag(inner),
            "known tag must be detectable inside Unknown"
        );

        // A genuinely unknown type must NOT be flagged as drift.
        let future = serde_json::json!({"timestamp": 1, "type": "some_future_event"});
        let future_event: IncidentEvent = serde_json::from_value(future).unwrap();
        let IncidentEventType::Unknown(future_inner) = &future_event.event_type else {
            panic!("unknown type should decode to Unknown");
        };
        assert!(!IncidentEventType::is_known_tag(future_inner));
    }

    #[test]
    fn firing_labels_keep_only_the_group_by_dimensions() {
        use super::super::{
            AggFunction, Aggregation, Condition, Operator, QueryCondition, QueryType,
        };
        let row = serde_json::json!({
            "pod": "api-1", "service": "checkout", "hits": 12, "value": 3.5, "_timestamp": 1,
            "level": "error", "message": "timeout", "code": 500, "ns": "prod", "t": "2026-11-16",
            "service_group": "checkout"
        });
        let row = row.as_object().unwrap();
        let sql = |sql: &str| QueryCondition {
            query_type: QueryType::SQL,
            sql: Some(sql.to_string()),
            ..Default::default()
        };
        let grouped = QueryCondition {
            aggregation: Some(Aggregation {
                group_by: Some(vec!["pod".to_string(), "absent".to_string()]),
                function: AggFunction::Count,
                having: Condition {
                    column: "hits".to_string(),
                    operator: Operator::GreaterThan,
                    value: serde_json::json!(10),
                    ignore_case: false,
                    case_insensitive: None,
                },
                warning_value: None,
                multi_alert: false,
            }),
            ..Default::default()
        };
        let promql = QueryCondition {
            query_type: QueryType::PromQL,
            ..Default::default()
        };
        let labels = |pairs: &[(&str, &str)]| -> HashMap<String, String> {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        let all = labels(&[
            ("pod", "api-1"),
            ("service", "checkout"),
            ("hits", "12"),
            ("level", "error"),
            ("message", "timeout"),
            ("code", "500"),
            ("ns", "prod"),
            ("t", "2026-11-16"),
            ("service_group", "checkout"),
        ]);
        for (query, want) in [
            (grouped, labels(&[("pod", "api-1")])),
            (QueryCondition::default(), labels(&[])),
            (sql("SELECT * FROM logs WHERE level = 'error'"), labels(&[])),
            (
                sql(
                    "SELECT pod, code, count(*) AS hits FROM logs WHERE level = 'error' GROUP BY pod, code",
                ),
                labels(&[("pod", "api-1"), ("code", "500")]),
            ),
            (
                sql(
                    "SELECT histogram(_timestamp) AS t, k8s_ns AS ns, count(*) AS hits FROM logs GROUP BY t, k8s_ns, _timestamp",
                ),
                labels(&[("ns", "prod")]),
            ),
            (
                sql(
                    "SELECT histogram(_timestamp) AS t, service, count(*) AS hits FROM logs GROUP BY 1, 2",
                ),
                labels(&[("service", "checkout")]),
            ),
            (
                sql(
                    "SELECT lower(service) AS service_group, count(*) AS hits FROM logs GROUP BY lower(service)",
                ),
                labels(&[("service_group", "checkout")]),
            ),
            (
                sql(
                    "SELECT histogram(_timestamp) AS t, k8s_ns AS ns, pod, lower(service) AS service_group, max(code) AS code, count(*) AS hits FROM logs GROUP BY ALL",
                ),
                labels(&[
                    ("ns", "prod"),
                    ("pod", "api-1"),
                    ("service_group", "checkout"),
                ]),
            ),
            (
                sql("SELECT pod, round(avg(code), 2) AS code FROM logs GROUP BY ALL"),
                labels(&[("pod", "api-1")]),
            ),
            (sql("SELECT FROM WHERE GROUP"), labels(&[])),
            (promql, all),
        ] {
            assert_eq!(firing_labels(&query, row), want, "{:?}", query.sql);
        }
    }

    #[test]
    fn row_labels_without_cut_do_not_parse() {
        assert!(RowLabels::parse(r#"{"sets":[{"a":"b"}],"cut":false}"#).is_some());
        assert!(RowLabels::parse(r#"{"sets":[{"a":"b"}]}"#).is_none());
    }

    #[test]
    fn firing_labels_are_sorted_and_capped_by_keys_and_bytes() {
        let many: HashMap<String, String> = (0..100)
            .map(|i| (format!("k{i:03}"), "v".to_string()))
            .collect();
        let long: HashMap<String, String> = (0..40)
            .map(|i| (format!("k{i:02}"), "é".repeat(400)))
            .collect();
        for (labels, keys, first) in [
            (HashMap::new(), 0, None),
            (
                HashMap::from([("b".into(), "2".into()), ("a".into(), "1".into())]),
                2,
                Some("a"),
            ),
            (many, FIRING_LABELS_MAX_KEYS, Some("k000")),
            (long, 15, Some("k00")),
        ] {
            let Some(json) = firing_labels_json(&labels) else {
                assert_eq!(keys, 0);
                continue;
            };
            assert!(
                json.len() <= FIRING_LABELS_MAX_BYTES,
                "{} bytes",
                json.len()
            );
            let parsed: serde_json::Map<String, serde_json::Value> =
                serde_json::from_str(&json).unwrap();
            assert_eq!(parsed.len(), keys);
            assert_eq!(parsed.keys().next().map(String::as_str), first);
        }
    }

    /// `KNOWN_TAGS` must list exactly the tags the enum actually serializes.
    ///
    /// Guards the hand-maintained list: a new variant whose tag is not added here would
    /// make its malformed payloads look like benign forward-compat events.
    #[test]
    fn test_known_tags_matches_variants() {
        // One representative value per variant; the payloads are irrelevant, only the tag.
        let variants = vec![
            IncidentEventType::Created,
            IncidentEventType::Alert {
                alert_id: "a".into(),
                alert_name: "n".into(),
                count: 1,
                first_at: 1,
                last_at: 1,
            },
            IncidentEventType::SeverityUpgrade {
                from: IncidentSeverity::P3,
                to: IncidentSeverity::P1,
                reason: "r".into(),
                alert_id: None,
            },
            IncidentEventType::SeverityOverride {
                from: IncidentSeverity::P3,
                to: IncidentSeverity::P1,
                user_id: "u".into(),
            },
            IncidentEventType::Acknowledged {
                user_id: "u".into(),
            },
            IncidentEventType::Resolved {
                user_id: None,
                reason: None,
                cause: None,
                note: None,
            },
            IncidentEventType::Reopened {
                user_id: "u".into(),
                reason: "r".into(),
            },
            IncidentEventType::AckEndedByPageResolve {
                user_id: "u".into(),
            },
            IncidentEventType::DimensionsUpgraded {
                from_key: "a".into(),
                to_key: "b".into(),
            },
            IncidentEventType::TitleChanged {
                from: "a".into(),
                to: "b".into(),
                user_id: "u".into(),
            },
            IncidentEventType::AssignmentChanged {
                from: None,
                to: None,
                user_id: None,
            },
            IncidentEventType::Verdict {
                user_id: "u".into(),
                verdict: CaseVerdict::FalsePositive,
                reason: "r".into(),
            },
            IncidentEventType::AlertsAttached {
                user_id: "u".into(),
                alert_ids: vec!["a".into()],
                alert_names: vec!["n".into()],
            },
            IncidentEventType::EventAttached {
                user_id: "u".into(),
                stream: "s".into(),
                event_at: 1,
            },
            IncidentEventType::DetectionJoined {
                alert_id: "a".into(),
                alert_name: "n".into(),
                rule: "r".into(),
                level: "high".into(),
                from_severity: None,
                to_severity: None,
            },
            IncidentEventType::Comment {
                user_id: "u".into(),
                comment: "c".into(),
            },
            IncidentEventType::AIAnalysisBegin,
            IncidentEventType::AIAnalysisComplete,
            IncidentEventType::AIAnalysisFailed {
                reason: "r".into(),
                trigger_type: AnalysisTriggerType::Manual,
                error_details: None,
            },
            IncidentEventType::AIAnalysisCancelled { user_id: None },
            IncidentEventType::AiAnalysisSteered {
                run_id: "r".into(),
                steer_id: "s".into(),
                user_id: "u".into(),
                kind: "message".into(),
            },
            IncidentEventType::AiAnalysisNeedsInput {
                run_id: "r".into(),
                question_id: "q".into(),
                need: "n".into(),
                question: "?".into(),
                deadline_at: 1,
            },
            IncidentEventType::SplitFrom {
                from_incident_id: "i".into(),
                from_title: None,
                alert_id: "a".into(),
                alert_name: "n".into(),
                inferred_by: InferredBy::Ai,
                reason: "r".into(),
            },
            IncidentEventType::ContinuationOf {
                incident_id: "i".into(),
            },
            IncidentEventType::ContinuedAs {
                incident_id: "i".into(),
            },
            IncidentEventType::RecurrenceOf {
                incident_id: "i".into(),
            },
            IncidentEventType::RecurredAs {
                incident_id: "i".into(),
            },
            IncidentEventType::PromotedFrom {
                incident_id: "i".into(),
                evaluations: Some(5),
                span_secs: Some(7200),
            },
            IncidentEventType::PromotedTo {
                incident_id: "i".into(),
                entity: JoinedEntity {
                    kind: "ip".into(),
                    value: "203.0.113.4".into(),
                },
            },
            IncidentEventType::Overflow {
                alert_id: "a".into(),
                alert_name: "n".into(),
                limit: 5,
            },
            IncidentEventType::EntitiesDigest { entities: vec![] },
            IncidentEventType::EntitiesJoined { entities: vec![] },
            IncidentEventType::EntitiesDigestClaimed { until: 1 },
            IncidentEventType::EscalatedTo {
                incident_id: "i".into(),
            },
            IncidentEventType::EscalatedFrom {
                case_id: "c".into(),
                announced: None,
            },
            IncidentEventType::AutoResolveProposed {
                run_id: "r".into(),
                entities: Vec::new(),
            },
            IncidentEventType::AutoResolveDecided {
                run_id: "r".into(),
                approved: true,
                by: "b".into(),
                reason: None,
            },
            IncidentEventType::AutoResolveEnded {
                run_id: "r".into(),
                verdict: "worked".into(),
                entities: Vec::new(),
                allowlist: None,
                change_started: None,
            },
            IncidentEventType::StatusUpdate {
                user_id: "u".into(),
                message: "m".into(),
                state: IncidentStatus::Open,
                next_update_at: None,
            },
        ];

        let mut actual: Vec<String> = variants
            .iter()
            .map(|v| {
                serde_json::to_value(v).unwrap()["type"]
                    .as_str()
                    .expect("every known variant serializes a string tag")
                    .to_string()
            })
            .collect();
        let mut expected: Vec<String> = IncidentEventType::KNOWN_TAGS
            .iter()
            .map(|s| s.to_string())
            .collect();
        actual.sort();
        expected.sort();
        assert_eq!(
            actual, expected,
            "KNOWN_TAGS is out of sync with the enum variants"
        );
    }

    /// Steering and question events serialize with their tag and round-trip to their own variant.
    #[test]
    fn sg5_sg42_steering_events_round_trip() {
        use crate::meta::alerts::rca_steering::SteerKind;
        let steered =
            IncidentEvent::ai_analysis_steered("r1", "stg_x", "a.rao@acme.io", SteerKind::Answer);
        let v = serde_json::to_value(&steered).unwrap();
        assert_eq!(v["type"], "ai_analysis_steered");
        assert_eq!(
            v["data"],
            serde_json::json!({"run_id": "r1", "steer_id": "stg_x",
                               "user_id": "a.rao@acme.io", "kind": "answer"})
        );
        assert!(IncidentEventType::is_known_tag(&v));
        let back: IncidentEvent = serde_json::from_value(v.clone()).unwrap();
        assert!(matches!(
            back.event_type,
            IncidentEventType::AiAnalysisSteered { .. }
        ));
        assert_eq!(serde_json::to_value(&back).unwrap(), v);

        let asked = IncidentEvent::ai_analysis_needs_input("r1", "call_7f", "pool size", "q?", 42);
        let v = serde_json::to_value(&asked).unwrap();
        assert_eq!(v["type"], "ai_analysis_needs_input");
        assert_eq!(
            v["data"],
            serde_json::json!({"run_id": "r1", "question_id": "call_7f", "need": "pool size",
                               "question": "q?", "deadline_at": 42})
        );
        assert!(IncidentEventType::is_known_tag(&v));
        let back: IncidentEvent = serde_json::from_value(v.clone()).unwrap();
        assert!(matches!(
            back.event_type,
            IncidentEventType::AiAnalysisNeedsInput { .. }
        ));
        assert_eq!(serde_json::to_value(&back).unwrap(), v);
    }

    #[test]
    fn only_analysis_events_and_unknown_analysis_tags_are_ai_analysis() {
        let asked = IncidentEvent::ai_analysis_needs_input("r1", "q1", "need", "q?", 42);
        assert!(asked.event_type.is_ai_analysis());
        assert!(
            IncidentEvent::ai_analysis_begin()
                .event_type
                .is_ai_analysis()
        );
        assert!(!IncidentEvent::created().event_type.is_ai_analysis());
        let newer: IncidentEvent = serde_json::from_value(serde_json::json!(
            {"timestamp": 1, "type": "ai_analysis_paused", "data": {"need": "secret"}}
        ))
        .unwrap();
        assert!(newer.event_type.is_ai_analysis());
        let other: IncidentEvent =
            serde_json::from_value(serde_json::json!({"timestamp": 1, "type": "Pinned"})).unwrap();
        assert!(!other.event_type.is_ai_analysis());
    }

    /// Known variants must still win over the untagged catch-all.
    #[test]
    fn test_known_event_types_not_captured_as_unknown() {
        let event = IncidentEvent {
            timestamp: 5,
            event_type: IncidentEventType::AIAnalysisCancelled {
                user_id: Some("bob".into()),
            },
        };
        let json = serde_json::to_value(&event).unwrap();
        let roundtrip: IncidentEvent = serde_json::from_value(json).unwrap();
        assert!(matches!(
            roundtrip.event_type,
            IncidentEventType::AIAnalysisCancelled { .. }
        ));
    }

    #[test]
    fn test_incident_event_serde_created() {
        let event = IncidentEvent {
            timestamp: 1000000,
            event_type: IncidentEventType::Created,
        };
        let json = serde_json::to_string(&event).unwrap();
        println!("Created: {json}");
        let roundtrip: IncidentEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(roundtrip.timestamp, 1000000);
    }

    #[test]
    fn test_incident_event_serde_alert() {
        let event = IncidentEvent {
            timestamp: 2000000,
            event_type: IncidentEventType::Alert {
                alert_id: "abc".into(),
                alert_name: "CPU High".into(),
                count: 5,
                first_at: 1000000,
                last_at: 2000000,
            },
        };
        let json = serde_json::to_string(&event).unwrap();
        println!("Alert: {json}");
        let roundtrip: IncidentEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(roundtrip.timestamp, 2000000);
    }

    #[test]
    fn test_incident_event_serde_ai_analysis() {
        let event = IncidentEvent::now(IncidentEventType::AIAnalysisBegin);
        let json = serde_json::to_string(&event).unwrap();
        println!("AIAnalysisBegin: {json}");
        assert!(json.contains("\"type\":\"ai_analysis_begin\""));

        let event2 = IncidentEvent::now(IncidentEventType::AIAnalysisComplete);
        let json2 = serde_json::to_string(&event2).unwrap();
        println!("AIAnalysisComplete: {json2}");
        assert!(json2.contains("\"type\":\"ai_analysis_complete\""));
    }

    #[test]
    fn test_incident_event_serde_comment() {
        let event = IncidentEvent {
            timestamp: 3000000,
            event_type: IncidentEventType::Comment {
                user_id: "user@test.com".into(),
                comment: "investigating".into(),
            },
        };
        let json = serde_json::to_string(&event).unwrap();
        println!("Comment: {json}");
        let roundtrip: IncidentEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(roundtrip.timestamp, 3000000);
    }

    #[test]
    fn test_incident_event_serde_title_changed() {
        let event = IncidentEvent {
            timestamp: 4000000,
            event_type: IncidentEventType::TitleChanged {
                from: "Old Title".into(),
                to: "New Title".into(),
                user_id: "user@test.com".into(),
            },
        };
        let json = serde_json::to_string(&event).unwrap();
        println!("TitleChanged: {json}");
        assert!(json.contains("\"type\":\"TitleChanged\""));
        assert!(json.contains("\"from\":\"Old Title\""));
        assert!(json.contains("\"to\":\"New Title\""));
        let roundtrip: IncidentEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(roundtrip.timestamp, 4000000);
        assert!(matches!(
            roundtrip.event_type,
            IncidentEventType::TitleChanged { ref from, ref to, .. }
            if from == "Old Title" && to == "New Title"
        ));
    }

    #[test]
    fn test_incident_status_roundtrip() {
        for status in [
            IncidentStatus::Open,
            IncidentStatus::Acknowledged,
            IncidentStatus::Resolved,
        ] {
            let s = status.to_string();
            let parsed: IncidentStatus = s.parse().unwrap();
            assert_eq!(status, parsed);
        }
    }

    #[test]
    fn test_incident_severity_roundtrip() {
        for severity in [
            IncidentSeverity::P1,
            IncidentSeverity::P2,
            IncidentSeverity::P3,
            IncidentSeverity::P4,
        ] {
            let s = severity.to_string();
            let parsed: IncidentSeverity = s.parse().unwrap();
            assert_eq!(severity, parsed);
        }
    }

    #[test]
    fn test_incident_status_from_str_case_insensitive() {
        assert_eq!(
            "OPEN".parse::<IncidentStatus>().unwrap(),
            IncidentStatus::Open
        );
        assert_eq!(
            "Open".parse::<IncidentStatus>().unwrap(),
            IncidentStatus::Open
        );
        assert_eq!(
            "open".parse::<IncidentStatus>().unwrap(),
            IncidentStatus::Open
        );
        assert_eq!(
            "ACKNOWLEDGED".parse::<IncidentStatus>().unwrap(),
            IncidentStatus::Acknowledged
        );
        assert_eq!(
            "resolved".parse::<IncidentStatus>().unwrap(),
            IncidentStatus::Resolved
        );
    }

    #[test]
    fn test_incident_status_from_str_invalid() {
        assert!("invalid".parse::<IncidentStatus>().is_err());
        assert!("".parse::<IncidentStatus>().is_err());
        assert!("pending".parse::<IncidentStatus>().is_err());
    }

    #[test]
    fn test_incident_severity_from_str_case_insensitive() {
        assert_eq!(
            "p1".parse::<IncidentSeverity>().unwrap(),
            IncidentSeverity::P1
        );
        assert_eq!(
            "P1".parse::<IncidentSeverity>().unwrap(),
            IncidentSeverity::P1
        );
        assert_eq!(
            "p2".parse::<IncidentSeverity>().unwrap(),
            IncidentSeverity::P2
        );
        assert_eq!(
            "P3".parse::<IncidentSeverity>().unwrap(),
            IncidentSeverity::P3
        );
        assert_eq!(
            "p4".parse::<IncidentSeverity>().unwrap(),
            IncidentSeverity::P4
        );
    }

    #[test]
    fn test_incident_severity_from_str_invalid() {
        assert!("P0".parse::<IncidentSeverity>().is_err());
        assert!("P5".parse::<IncidentSeverity>().is_err());
        assert!("invalid".parse::<IncidentSeverity>().is_err());
        assert!("".parse::<IncidentSeverity>().is_err());
    }

    #[test]
    fn test_incident_status_default() {
        let status = IncidentStatus::default();
        assert_eq!(status, IncidentStatus::Open);
    }

    #[test]
    fn test_incident_severity_default() {
        let severity = IncidentSeverity::default();
        assert_eq!(severity, IncidentSeverity::P3);
    }

    #[test]
    fn test_correlation_reason_display() {
        assert_eq!(
            CorrelationReason::ServiceDiscovery.to_string(),
            "service_discovery"
        );
        assert_eq!(CorrelationReason::PrimaryMatch.to_string(), "primary_match");
        assert_eq!(
            CorrelationReason::SecondaryMatch.to_string(),
            "secondary_match"
        );
    }

    #[test]
    fn test_incident_topology_default() {
        let topology = IncidentTopology::default();
        assert!(topology.nodes.is_empty());
        assert!(topology.edges.is_empty());
        assert!(topology.related_incident_ids.is_empty());
    }

    #[test]
    fn test_incident_status_equality() {
        assert_eq!(IncidentStatus::Open, IncidentStatus::Open);
        assert_ne!(IncidentStatus::Open, IncidentStatus::Acknowledged);
        assert_ne!(IncidentStatus::Acknowledged, IncidentStatus::Resolved);
    }

    #[test]
    fn test_incident_severity_ordering() {
        // Test that different severities are not equal
        assert_ne!(IncidentSeverity::P1, IncidentSeverity::P2);
        assert_ne!(IncidentSeverity::P2, IncidentSeverity::P3);
        assert_ne!(IncidentSeverity::P3, IncidentSeverity::P4);
    }

    #[test]
    fn test_correlation_reason_equality() {
        assert_eq!(
            CorrelationReason::ServiceDiscovery,
            CorrelationReason::ServiceDiscovery
        );
        assert_ne!(
            CorrelationReason::ServiceDiscovery,
            CorrelationReason::PrimaryMatch
        );
        assert_ne!(
            CorrelationReason::PrimaryMatch,
            CorrelationReason::SecondaryMatch
        );
    }

    #[test]
    fn test_incident_topology_with_alert_nodes() {
        let node1 = AlertNode {
            alert_id: "alert_cpu_high".to_string(),
            alert_name: "High CPU Usage".to_string(),
            service_name: "api-gateway".to_string(),
            alert_count: 2,
            first_fired_at: 1000,
            last_fired_at: 2000,
            display_name: None,
        };

        let node2 = AlertNode {
            alert_id: "alert_db_pool".to_string(),
            alert_name: "Connection Pool Exhausted".to_string(),
            service_name: "database".to_string(),
            alert_count: 1,
            first_fired_at: 1500,
            last_fired_at: 1500,
            display_name: None,
        };

        let topology = IncidentTopology {
            nodes: vec![node1, node2],
            edges: vec![],
            related_incident_ids: vec!["incident-1".to_string()],
        };

        assert_eq!(topology.nodes.len(), 2);
        assert_eq!(topology.nodes[0].alert_id, "alert_cpu_high");
        assert_eq!(topology.nodes[1].service_name, "database");
        assert_eq!(topology.related_incident_ids.len(), 1);
    }

    #[test]
    fn test_serde_incident_status() {
        // Test serialization to lowercase
        let status = IncidentStatus::Acknowledged;
        let json = serde_json::to_string(&status).unwrap();
        assert_eq!(json, "\"acknowledged\"");

        // Test deserialization from lowercase
        let deserialized: IncidentStatus = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized, IncidentStatus::Acknowledged);
    }

    #[test]
    fn test_serde_incident_severity() {
        let severity = IncidentSeverity::P1;
        let json = serde_json::to_string(&severity).unwrap();
        assert_eq!(json, "\"P1\"");

        let deserialized: IncidentSeverity = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized, IncidentSeverity::P1);
    }

    #[test]
    fn test_serde_correlation_reason() {
        let reason = CorrelationReason::ServiceDiscovery;
        let json = serde_json::to_string(&reason).unwrap();
        assert_eq!(json, "\"service_discovery\"");

        let deserialized: CorrelationReason = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized, CorrelationReason::ServiceDiscovery);
    }

    // ========== KeyType Tests ==========

    #[test]
    fn test_key_type_from_stored() {
        assert_eq!(KeyType::from_stored("Primary"), KeyType::Primary);
        assert_eq!(KeyType::from_stored("Secondary"), KeyType::Secondary);
        assert_eq!(KeyType::from_stored("AlertId"), KeyType::AlertId);
        assert_eq!(KeyType::from_stored("unknown"), KeyType::AlertId);
    }

    // ========== DimensionRelationship Tests ==========

    #[test]
    fn test_dimension_relationship_superset() {
        let existing = HashMap::from([("namespace".to_string(), "prod".to_string())]);
        let new = HashMap::from([
            ("namespace".to_string(), "prod".to_string()),
            ("cluster".to_string(), "us-east".to_string()),
        ]);

        let rel = DimensionRelationship::check(&existing, &new);
        assert_eq!(rel, DimensionRelationship::NewIsSuperset);
    }

    #[test]
    fn test_dimension_relationship_subset() {
        let existing = HashMap::from([
            ("namespace".to_string(), "prod".to_string()),
            ("cluster".to_string(), "us-east".to_string()),
        ]);
        let new = HashMap::from([("namespace".to_string(), "prod".to_string())]);

        let rel = DimensionRelationship::check(&existing, &new);
        assert_eq!(rel, DimensionRelationship::NewIsSubset);
    }

    #[test]
    fn test_dimension_relationship_equal() {
        let existing = HashMap::from([
            ("namespace".to_string(), "prod".to_string()),
            ("cluster".to_string(), "us-east".to_string()),
        ]);
        let new = HashMap::from([
            ("namespace".to_string(), "prod".to_string()),
            ("cluster".to_string(), "us-east".to_string()),
        ]);

        let rel = DimensionRelationship::check(&existing, &new);
        assert_eq!(rel, DimensionRelationship::Equal);
    }

    #[test]
    fn test_dimension_relationship_incompatible() {
        let existing = HashMap::from([("region".to_string(), "us-east".to_string())]);
        let new = HashMap::from([("region".to_string(), "us-west".to_string())]);

        let rel = DimensionRelationship::check(&existing, &new);
        assert_eq!(rel, DimensionRelationship::Incompatible);
    }

    #[test]
    fn test_dimension_relationship_incompatible_multiple_keys() {
        let existing = HashMap::from([
            ("namespace".to_string(), "prod".to_string()),
            ("region".to_string(), "us-east".to_string()),
        ]);
        let new = HashMap::from([
            ("namespace".to_string(), "prod".to_string()),
            ("region".to_string(), "us-west".to_string()), // Conflict!
        ]);

        let rel = DimensionRelationship::check(&existing, &new);
        assert_eq!(rel, DimensionRelationship::Incompatible);
    }

    #[test]
    fn test_dimension_relationship_partial_overlap() {
        let existing = HashMap::from([
            ("namespace".to_string(), "prod".to_string()),
            ("database".to_string(), "postgres".to_string()),
        ]);
        let new = HashMap::from([
            ("namespace".to_string(), "prod".to_string()),
            ("cache".to_string(), "redis".to_string()), // Different key
        ]);

        let rel = DimensionRelationship::check(&existing, &new);
        assert_eq!(rel, DimensionRelationship::PartialOverlap);
    }

    #[test]
    fn test_dimension_relationship_empty_existing() {
        let existing = HashMap::new();
        let new = HashMap::from([("namespace".to_string(), "prod".to_string())]);

        let rel = DimensionRelationship::check(&existing, &new);
        // New has more keys, all existing keys (0) match -> Superset
        assert_eq!(rel, DimensionRelationship::NewIsSuperset);
    }

    #[test]
    fn test_dimension_relationship_empty_new() {
        let existing = HashMap::from([("namespace".to_string(), "prod".to_string())]);
        let new = HashMap::new();

        let rel = DimensionRelationship::check(&existing, &new);
        // Empty dimensions should not match any incident (create new incident with alert_id key)
        assert_eq!(rel, DimensionRelationship::PartialOverlap);
    }

    #[test]
    fn test_dimension_relationship_both_empty() {
        let existing = HashMap::new();
        let new = HashMap::new();

        let rel = DimensionRelationship::check(&existing, &new);
        assert_eq!(rel, DimensionRelationship::Equal);
    }

    #[test]
    fn test_incident_event_is_alert() {
        let alert_event = IncidentEvent::alert("alert-1", "High CPU", 1000);
        assert!(alert_event.is_alert());

        let created_event = IncidentEvent::created();
        assert!(!created_event.is_alert());

        let resolved_event = IncidentEvent::resolved(None);
        assert!(!resolved_event.is_alert());
    }

    #[test]
    fn test_incident_event_is_alert_for() {
        let event = IncidentEvent::alert("alert-abc", "High CPU", 1000);
        assert!(event.is_alert_for("alert-abc"));
        assert!(!event.is_alert_for("alert-xyz"));
        assert!(!event.is_alert_for(""));

        // Non-alert event is never alert_for any id
        let created = IncidentEvent::created();
        assert!(!created.is_alert_for("alert-abc"));
    }

    #[test]
    fn test_incident_event_increment_alert_matching() {
        let mut event = IncidentEvent::alert("alert-1", "CPU spike", 1000);

        // First increment: count goes 1→2, last_at updated
        let result = event.increment_alert("alert-1", 2000);
        assert!(result);

        if let IncidentEventType::Alert {
            count,
            last_at,
            first_at,
            ..
        } = &event.event_type
        {
            assert_eq!(*count, 2);
            assert_eq!(*last_at, 2000);
            assert_eq!(*first_at, 1000); // first_at unchanged
        } else {
            panic!("expected Alert variant");
        }

        // Second increment
        let result2 = event.increment_alert("alert-1", 3000);
        assert!(result2);
        if let IncidentEventType::Alert { count, last_at, .. } = &event.event_type {
            assert_eq!(*count, 3);
            assert_eq!(*last_at, 3000);
        }
    }

    #[test]
    fn test_incident_event_increment_alert_wrong_id() {
        let mut event = IncidentEvent::alert("alert-1", "CPU spike", 1000);
        let result = event.increment_alert("alert-2", 2000);
        assert!(!result);

        // count unchanged
        if let IncidentEventType::Alert { count, last_at, .. } = &event.event_type {
            assert_eq!(*count, 1);
            assert_eq!(*last_at, 1000);
        }
    }

    #[test]
    fn test_incident_event_increment_alert_non_alert_event() {
        let mut event = IncidentEvent::created();
        let result = event.increment_alert("alert-1", 2000);
        assert!(!result);
    }

    // ── IncidentStatus Display + FromStr ─────────────────────────────────────

    #[test]
    fn test_incident_status_display() {
        assert_eq!(IncidentStatus::Open.to_string(), "open");
        assert_eq!(IncidentStatus::Acknowledged.to_string(), "acknowledged");
        assert_eq!(IncidentStatus::Resolved.to_string(), "resolved");
    }

    #[test]
    fn test_incident_status_from_str() {
        use std::str::FromStr;
        assert_eq!(
            IncidentStatus::from_str("open").unwrap(),
            IncidentStatus::Open
        );
        assert_eq!(
            IncidentStatus::from_str("ACKNOWLEDGED").unwrap(),
            IncidentStatus::Acknowledged
        );
        assert_eq!(
            IncidentStatus::from_str("resolved").unwrap(),
            IncidentStatus::Resolved
        );
        assert!(IncidentStatus::from_str("unknown").is_err());
    }

    // ── IncidentSeverity Display + FromStr ────────────────────────────────────

    #[test]
    fn test_incident_severity_display() {
        assert_eq!(IncidentSeverity::P1.to_string(), "P1");
        assert_eq!(IncidentSeverity::P2.to_string(), "P2");
        assert_eq!(IncidentSeverity::P3.to_string(), "P3");
        assert_eq!(IncidentSeverity::P4.to_string(), "P4");
    }

    #[test]
    fn test_incident_severity_from_str() {
        use std::str::FromStr;
        assert_eq!(
            IncidentSeverity::from_str("p1").unwrap(),
            IncidentSeverity::P1
        );
        assert_eq!(
            IncidentSeverity::from_str("P2").unwrap(),
            IncidentSeverity::P2
        );
        assert_eq!(
            IncidentSeverity::from_str("P3").unwrap(),
            IncidentSeverity::P3
        );
        assert_eq!(
            IncidentSeverity::from_str("P4").unwrap(),
            IncidentSeverity::P4
        );
        assert!(IncidentSeverity::from_str("P5").is_err());
    }

    // ── CorrelationReason TryFrom ─────────────────────────────────────────────

    #[test]
    fn test_correlation_reason_try_from() {
        assert_eq!(
            "service_discovery".parse::<CorrelationReason>().unwrap(),
            CorrelationReason::ServiceDiscovery
        );
        assert_eq!(
            "PRIMARY_MATCH".parse::<CorrelationReason>().unwrap(),
            CorrelationReason::PrimaryMatch
        );
        assert!("bad_value".parse::<CorrelationReason>().is_err());
    }

    // ── KeyType ───────────────────────────────────────────────────────────────

    #[test]
    fn test_key_type_display() {
        assert_eq!(KeyType::AlertId.to_string(), "AlertId");
        assert_eq!(KeyType::Secondary.to_string(), "Secondary");
        assert_eq!(KeyType::Primary.to_string(), "Primary");
    }

    #[test]
    fn test_key_type_can_upgrade_to() {
        // AlertId can upgrade to Secondary or Primary
        assert!(KeyType::AlertId.can_upgrade_to(KeyType::Secondary));
        assert!(KeyType::AlertId.can_upgrade_to(KeyType::Primary));
        // Secondary can upgrade to Primary or stay Secondary
        assert!(KeyType::Secondary.can_upgrade_to(KeyType::Primary));
        assert!(KeyType::Secondary.can_upgrade_to(KeyType::Secondary));
        // Secondary cannot downgrade to AlertId
        assert!(!KeyType::Secondary.can_upgrade_to(KeyType::AlertId));
        // Primary can only upgrade to itself
        assert!(KeyType::Primary.can_upgrade_to(KeyType::Primary));
        assert!(!KeyType::Primary.can_upgrade_to(KeyType::Secondary));
        assert!(!KeyType::Primary.can_upgrade_to(KeyType::AlertId));
    }

    // ── DimensionRelationship::check ──────────────────────────────────────────

    #[test]
    fn test_dimension_relationship_new_empty_existing_not() {
        let existing: HashMap<String, String> = [("ns".to_string(), "prod".to_string())].into();
        let result = DimensionRelationship::check(&existing, &HashMap::new());
        assert_eq!(result, DimensionRelationship::PartialOverlap);
    }

    #[test]
    fn test_dimension_relationship_new_is_superset() {
        let existing: HashMap<String, String> = [("ns".to_string(), "prod".to_string())].into();
        let new: HashMap<String, String> = [
            ("ns".to_string(), "prod".to_string()),
            ("cluster".to_string(), "us-east".to_string()),
        ]
        .into();
        let result = DimensionRelationship::check(&existing, &new);
        assert_eq!(result, DimensionRelationship::NewIsSuperset);
    }

    #[test]
    fn test_dimension_relationship_new_is_subset() {
        let existing: HashMap<String, String> = [
            ("ns".to_string(), "prod".to_string()),
            ("cluster".to_string(), "us-east".to_string()),
        ]
        .into();
        let new: HashMap<String, String> = [("ns".to_string(), "prod".to_string())].into();
        let result = DimensionRelationship::check(&existing, &new);
        assert_eq!(result, DimensionRelationship::NewIsSubset);
    }

    fn make_incident(
        resolved_at: Option<i64>,
        title: Option<String>,
        assigned_to: Option<String>,
        topology_context: Option<IncidentTopology>,
    ) -> Incident {
        Incident {
            id: "abc123".to_string(),
            org_id: "org1".to_string(),
            status: IncidentStatus::default(),
            severity: IncidentSeverity::default(),
            first_alert_at: 1000,
            last_alert_at: 2000,
            resolved_at,
            resolved_by: None,
            resolve_cause: None,
            resolve_note: None,
            alert_count: 1,
            title,
            assigned_to,
            acknowledged_by: None,
            acknowledged_at: None,
            created_at: 1000,
            updated_at: 2000,
            group_values: serde_json::Value::Null,
            key_type: KeyType::default(),
            topology_context,
            muted_by_downtime_id: None,
            rca: None,
            rca_off_reason: None,
            alert_groups: None,
            historical: false,
            group_values_display: None,
            last_detection_at: None,
            linked_ids: vec![],
            linked_case_ids: None,
            origin: None,
            detection_gone: None,
            repeat: None,
        }
    }

    #[test]
    fn test_incident_optional_fields_none_absent_from_json() {
        let incident = make_incident(None, None, None, None);
        let json = serde_json::to_value(&incident).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("resolved_at"));
        assert!(!obj.contains_key("title"));
        assert!(!obj.contains_key("assigned_to"));
        assert!(!obj.contains_key("topology_context"));
        assert!(!obj.contains_key("acknowledged_by"));
        assert!(!obj.contains_key("acknowledged_at"));
        assert!(!obj.contains_key("muted_by_downtime_id"));
    }

    #[test]
    fn a_muted_incident_names_its_downtime_and_old_rows_read_unmuted() {
        let mut incident = make_incident(None, None, None, None);
        incident.muted_by_downtime_id = Some("2f9K".to_string());
        let json = serde_json::to_value(&incident).unwrap();
        assert_eq!(json["muted_by_downtime_id"], "2f9K");
        let mut old = json.as_object().unwrap().clone();
        old.remove("muted_by_downtime_id");
        let back: Incident = serde_json::from_value(serde_json::Value::Object(old)).unwrap();
        assert_eq!(back.muted_by_downtime_id, None);
    }

    #[test]
    fn test_incident_optional_fields_some_present_in_json() {
        let incident = make_incident(
            Some(3000),
            Some("High CPU".to_string()),
            Some("oncall@example.com".to_string()),
            None,
        );
        let json = serde_json::to_value(&incident).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("resolved_at"));
        assert_eq!(obj["resolved_at"], serde_json::json!(3000_i64));
        assert!(obj.contains_key("title"));
        assert_eq!(obj["title"], serde_json::json!("High CPU"));
        assert!(obj.contains_key("assigned_to"));
    }

    #[test]
    fn test_incident_acknowledged_by_at_present_in_json() {
        let mut incident = make_incident(None, None, None, None);
        incident.acknowledged_by = Some("user@example.com".to_string());
        incident.acknowledged_at = Some(1500);
        let json = serde_json::to_value(&incident).unwrap();
        let obj = json.as_object().unwrap();
        assert_eq!(
            obj["acknowledged_by"],
            serde_json::json!("user@example.com")
        );
        assert_eq!(obj["acknowledged_at"], serde_json::json!(1500_i64));
    }

    #[test]
    fn test_incident_stats_mttr_none_absent_from_json() {
        let stats = IncidentStats {
            total_incidents: 10,
            open_incidents: 5,
            acknowledged_incidents: 2,
            resolved_incidents: 3,
            unowned_open: 4,
            by_severity: Default::default(),
            by_service: Default::default(),
            mttr_minutes: None,
            alerts_per_incident_avg: 2.5,
        };
        let json = serde_json::to_value(&stats).unwrap();
        assert!(!json.as_object().unwrap().contains_key("mttr_minutes"));
    }

    #[test]
    fn test_incident_stats_mttr_some_present_in_json() {
        let stats = IncidentStats {
            total_incidents: 5,
            open_incidents: 1,
            acknowledged_incidents: 0,
            resolved_incidents: 4,
            unowned_open: 0,
            by_severity: Default::default(),
            by_service: Default::default(),
            mttr_minutes: Some(15.5),
            alerts_per_incident_avg: 3.0,
        };
        let json = serde_json::to_value(&stats).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("mttr_minutes"));
        assert_eq!(obj["mttr_minutes"], serde_json::json!(15.5_f64));
    }

    #[test]
    fn test_incident_event_factory_severity_upgrade() {
        let event = IncidentEvent::severity_upgrade(
            IncidentSeverity::P3,
            IncidentSeverity::P1,
            "latency spike",
        );
        assert!(event.timestamp > 0);
        assert!(matches!(
            event.event_type,
            IncidentEventType::SeverityUpgrade {
                from: IncidentSeverity::P3,
                to: IncidentSeverity::P1,
                ..
            }
        ));
    }

    #[test]
    fn test_incident_event_factory_severity_override() {
        let event = IncidentEvent::severity_override(
            IncidentSeverity::P1,
            IncidentSeverity::P4,
            "user@example.com",
        );
        assert!(event.timestamp > 0);
        assert!(matches!(
            event.event_type,
            IncidentEventType::SeverityOverride {
                from: IncidentSeverity::P1,
                to: IncidentSeverity::P4,
                ..
            }
        ));
    }

    #[test]
    fn test_incident_event_factory_acknowledged() {
        let event = IncidentEvent::acknowledged("user@example.com");
        assert!(event.timestamp > 0);
        if let IncidentEventType::Acknowledged { user_id } = &event.event_type {
            assert_eq!(user_id, "user@example.com");
        } else {
            panic!("Expected Acknowledged event");
        }
    }

    #[test]
    fn test_incident_event_factory_reopened() {
        let event = IncidentEvent::reopened("user@example.com", "false positive");
        assert!(event.timestamp > 0);
        if let IncidentEventType::Reopened { user_id, reason } = &event.event_type {
            assert_eq!(user_id, "user@example.com");
            assert_eq!(reason, "false positive");
        } else {
            panic!("Expected Reopened event");
        }
    }

    #[test]
    fn test_incident_event_factory_dimensions_upgraded() {
        let event = IncidentEvent::dimensions_upgraded("alert-id-key", "secondary-key");
        assert!(event.timestamp > 0);
        if let IncidentEventType::DimensionsUpgraded { from_key, to_key } = &event.event_type {
            assert_eq!(from_key, "alert-id-key");
            assert_eq!(to_key, "secondary-key");
        } else {
            panic!("Expected DimensionsUpgraded event");
        }
    }

    #[test]
    fn test_incident_event_factory_title_changed() {
        let event = IncidentEvent::title_changed("Old Title", "New Title", "user@example.com");
        assert!(event.timestamp > 0);
        if let IncidentEventType::TitleChanged { from, to, user_id } = &event.event_type {
            assert_eq!(from, "Old Title");
            assert_eq!(to, "New Title");
            assert_eq!(user_id, "user@example.com");
        } else {
            panic!("Expected TitleChanged event");
        }
    }

    #[test]
    fn test_incident_event_factory_comment() {
        let event = IncidentEvent::comment("user@example.com", "investigating now");
        assert!(event.timestamp > 0);
        if let IncidentEventType::Comment { user_id, comment } = &event.event_type {
            assert_eq!(user_id, "user@example.com");
            assert_eq!(comment, "investigating now");
        } else {
            panic!("Expected Comment event");
        }
    }

    #[test]
    fn test_incident_event_factory_ai_analysis_failed() {
        let event = IncidentEvent::ai_analysis_failed(
            "timeout",
            AnalysisTriggerType::AutomaticNewIncident,
            Some("request timed out".to_string()),
        );
        assert!(event.timestamp > 0);
        assert!(matches!(
            event.event_type,
            IncidentEventType::AIAnalysisFailed { .. }
        ));
    }

    #[test]
    fn test_incident_correlation_outcome_incident_id_all_variants() {
        let created = IncidentCorrelationOutcome::NewIncidentCreated {
            incident_id: "inc-001".to_string(),
            service_name: "svc-a".to_string(),
        };
        assert_eq!(created.incident_id(), "inc-001");

        let joined = IncidentCorrelationOutcome::NewAlertTypeJoined {
            incident_id: "inc-002".to_string(),
            service_name: "svc-b".to_string(),
        };
        assert_eq!(joined.incident_id(), "inc-002");

        let repeated = IncidentCorrelationOutcome::ExistingAlertRepeated {
            incident_id: "inc-003".to_string(),
            service_name: "svc-c".to_string(),
        };
        assert_eq!(repeated.incident_id(), "inc-003");
    }

    #[test]
    fn test_incident_correlation_outcome_service_name_all_variants() {
        let created = IncidentCorrelationOutcome::NewIncidentCreated {
            incident_id: "inc-001".to_string(),
            service_name: "service-x".to_string(),
        };
        assert_eq!(created.service_name(), "service-x");

        let joined = IncidentCorrelationOutcome::NewAlertTypeJoined {
            incident_id: "inc-001".to_string(),
            service_name: "service-y".to_string(),
        };
        assert_eq!(joined.service_name(), "service-y");

        let repeated = IncidentCorrelationOutcome::ExistingAlertRepeated {
            incident_id: "inc-001".to_string(),
            service_name: "service-z".to_string(),
        };
        assert_eq!(repeated.service_name(), "service-z");
    }

    #[test]
    fn test_incident_event_factory_resolved_with_user() {
        let event = IncidentEvent::resolved(Some("user@test.com".to_string()));
        assert!(event.timestamp > 0);
        assert!(matches!(
            event.event_type,
            IncidentEventType::Resolved { user_id: Some(ref u), .. } if u == "user@test.com"
        ));
    }

    #[test]
    fn test_the_entity_digest_line_reads_well_for_one_a_few_and_many() {
        let of = |kind: &str, values: &[&str]| -> Vec<JoinedEntity> {
            values
                .iter()
                .map(|v| JoinedEntity {
                    kind: kind.to_string(),
                    value: v.to_string(),
                })
                .collect()
        };
        let mut mixed = of("ip", &["1.1.1.1"]);
        mixed.extend(of("user", &["bob"]));
        for (entities, line) in [
            (
                of("ip", &["1.1.1.1"]),
                "1 new source IP joined Scan: 1.1.1.1",
            ),
            (of("user", &["a", "b"]), "2 new users joined Scan: a and b"),
            (
                of("host", &["a", "b", "c"]),
                "3 new hosts joined Scan: a, b and c",
            ),
            (
                of("ip", &["a", "b", "c", "d", "e"]),
                "5 new source IPs joined Scan: a, b, c and 2 more",
            ),
            (mixed, "2 new entities joined Scan: 1.1.1.1 and bob"),
        ] {
            assert_eq!(entities_joined_text(&entities, "Scan"), line);
        }
    }

    #[test]
    fn test_a_resolved_event_reads_without_a_reason_and_round_trips_with_one() {
        let stored: IncidentEvent =
            serde_json::from_str(r#"{"timestamp":1,"type":"Resolved","data":{"user_id":null}}"#)
                .unwrap();
        assert!(matches!(
            stored.event_type,
            IncidentEventType::Resolved {
                user_id: None,
                reason: None,
                cause: None,
                note: None
            }
        ));
        let plain = serde_json::to_value(IncidentEvent::resolved(None)).unwrap();
        assert_eq!(plain["data"], serde_json::json!({"user_id": null}));

        let closed = serde_json::to_value(IncidentEvent::auto_closed()).unwrap();
        let back: IncidentEvent = serde_json::from_value(closed.clone()).unwrap();
        assert!(matches!(
            &back.event_type,
            IncidentEventType::Resolved { user_id: None, reason: Some(r), cause: None, note: None } if r == NO_FURTHER_ACTIVITY_REASON
        ));
        assert_eq!(serde_json::to_value(&back).unwrap(), closed);
    }

    #[test]
    fn a_persons_close_carries_its_cause_and_note() {
        let resolution = Resolution {
            by: "ana@example.com".to_string(),
            cause: Some(ResolutionCause::ConfigChangeOrDeploy),
            note: Some("Rolled back the flag".to_string()),
        };
        let stored = serde_json::to_value(IncidentEvent::resolved_with(&resolution)).unwrap();
        assert_eq!(
            stored["data"],
            serde_json::json!({
                "user_id": "ana@example.com",
                "cause": "config_change_or_deploy",
                "note": "Rolled back the flag",
            })
        );
        let back: IncidentEvent = serde_json::from_value(stored).unwrap();
        assert!(matches!(
            back.event_type,
            IncidentEventType::Resolved {
                cause: Some(ResolutionCause::ConfigChangeOrDeploy),
                note: Some(_),
                ..
            }
        ));
    }

    #[test]
    fn a_status_update_round_trips_with_and_without_its_next_time() {
        for next in [None, Some(1_798_000_000_000_000)] {
            let event = IncidentEvent::status_update(
                "ana@example.com",
                "On it",
                IncidentStatus::Open,
                next,
            );
            let stored = serde_json::to_value(&event).unwrap();
            assert_eq!(stored["type"], "status_update");
            assert_eq!(stored["data"]["state"], "open");
            assert_eq!(
                stored["data"].get("next_update_at").is_some(),
                next.is_some()
            );
            let back: IncidentEvent = serde_json::from_value(stored).unwrap();
            assert!(matches!(
                back.event_type,
                IncidentEventType::StatusUpdate { next_update_at, .. } if next_update_at == next
            ));
        }
    }

    #[test]
    fn an_incident_says_null_for_a_close_or_repeat_it_does_not_know() {
        let json = serde_json::to_value(make_incident(Some(3000), None, None, None)).unwrap();
        for key in ["resolved_by", "resolve_cause", "resolve_note", "repeat"] {
            assert_eq!(json.get(key), Some(&serde_json::Value::Null), "{key}");
        }
        let mut old = json.as_object().unwrap().clone();
        for key in ["resolved_by", "resolve_cause", "resolve_note", "repeat"] {
            old.remove(key);
        }
        let back: Incident = serde_json::from_value(serde_json::Value::Object(old)).unwrap();
        assert_eq!((back.resolved_by, back.repeat), (None, None));
    }

    fn target(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn a_repeat_key_is_the_alert_and_its_target_and_nothing_else() {
        let key = repeat_key("a1", &target(&[("pod", "p"), ("ns", "n")]));
        assert_eq!(key.len(), 64);
        assert_eq!(key, repeat_key("a1", &target(&[("ns", "n"), ("pod", "p")])));
        for (alert, other) in [
            ("a2", target(&[("pod", "p"), ("ns", "n")])),
            ("a1", target(&[("pod", "p")])),
            ("a1", BTreeMap::new()),
        ] {
            assert_ne!(key, repeat_key(alert, &other), "{alert} {other:?}");
        }
        assert_ne!(
            repeat_key("a1", &target(&[("a", "b,c=d")])),
            repeat_key("a1", &target(&[("a", "b"), ("c", "d")]))
        );
    }

    #[test]
    fn a_repeat_target_is_the_group_values_or_else_the_first_firings_labels() {
        let grouped = serde_json::json!({"service": "api", "shard": 3, "up": true, "x": null});
        let labels = Some(r#"{"host":"h1"}"#);
        assert_eq!(
            repeat_target(&grouped, labels),
            target(&[("service", "api"), ("shard", "3"), ("up", "true")])
        );
        let none = serde_json::json!({});
        assert_eq!(repeat_target(&none, labels), target(&[("host", "h1")]));
        for unusable in [None, Some("not json"), Some("[1]")] {
            assert!(repeat_target(&none, unusable).is_empty(), "{unusable:?}");
        }
    }

    #[test]
    fn a_resolve_note_is_trimmed_dropped_when_blank_and_counted_in_characters() {
        let longest = "é".repeat(RESOLVE_NOTE_MAX_CHARS);
        for (raw, stored) in [
            (None, None),
            (Some("  \n "), None),
            (Some(" Rolled back "), Some("Rolled back")),
            (Some(longest.as_str()), Some(longest.as_str())),
        ] {
            assert_eq!(checked_resolve_note(raw).unwrap().as_deref(), stored);
        }
        assert!(checked_resolve_note(Some(&format!("{longest}x"))).is_err());
    }

    #[test]
    fn test_escalation_events_round_trip_under_their_own_tag() {
        for (event, tag, data) in [
            (
                IncidentEvent::escalated_to("inc"),
                "EscalatedTo",
                serde_json::json!({"incident_id": "inc"}),
            ),
            (
                IncidentEvent::escalated_from("case", false),
                "EscalatedFrom",
                serde_json::json!({"case_id": "case"}),
            ),
            (
                IncidentEvent::escalated_from("case", true),
                "EscalatedFrom",
                serde_json::json!({"case_id": "case", "announced": []}),
            ),
        ] {
            let v = serde_json::to_value(&event).unwrap();
            assert_eq!((&v["type"], &v["data"]), (&serde_json::json!(tag), &data));
            let back: IncidentEvent = serde_json::from_value(v.clone()).unwrap();
            assert!(
                !matches!(back.event_type, IncidentEventType::Unknown(_)),
                "{tag}"
            );
            assert_eq!(serde_json::to_value(&back).unwrap(), v, "{tag}");
        }
    }

    #[test]
    fn test_topology_with_pre_run_report_keys_decodes_without_owning_them() {
        // `update_topology` carries the pre-run report keys over; the struct never writes them.
        let json = r#"{"nodes":[],"edges":[],"related_incident_ids":[],
            "suggested_root_cause":"legacy report",
            "previous_analyses":[{"content":"older","archived_at":1}]}"#;
        let t: IncidentTopology = serde_json::from_str(json).unwrap();
        assert!(t.nodes.is_empty());
        let back = serde_json::to_value(&t).unwrap();
        assert!(back.get("suggested_root_cause").is_none());
        assert!(back.get("previous_analyses").is_none());
    }

    #[test]
    fn test_topology_reads_legacy_edges() {
        let json = r#"{"nodes":[],"related_incident_ids":[],
            "edges":[{"from_node_index":0,"to_node_index":1,"edge_type":"temporal"}]}"#;
        let t: IncidentTopology = serde_json::from_str(json).unwrap();
        assert_eq!(t.edges.len(), 1);
    }

    #[test]
    fn test_incident_event_factory_ai_analysis_begin() {
        let event = IncidentEvent::ai_analysis_begin();
        assert!(event.timestamp > 0);
        assert!(matches!(
            event.event_type,
            IncidentEventType::AIAnalysisBegin
        ));
    }

    #[test]
    fn test_incident_event_factory_ai_analysis_complete() {
        let event = IncidentEvent::ai_analysis_complete();
        assert!(event.timestamp > 0);
        assert!(matches!(
            event.event_type,
            IncidentEventType::AIAnalysisComplete
        ));
    }

    #[test]
    fn test_alert_kind_serde_and_stored() {
        assert_eq!(
            serde_json::to_string(&AlertKind::External).unwrap(),
            "\"external\""
        );
        assert_eq!(AlertKind::from_stored("external"), AlertKind::External);
        assert_eq!(AlertKind::from_stored("internal"), AlertKind::Internal);
        assert_eq!(AlertKind::from_stored("garbage"), AlertKind::Internal); // safe default
        assert_eq!(AlertKind::External.as_str(), "external");
    }

    #[test]
    fn the_autoobserve_kind_round_trips() {
        let kind = AlertKind::AutoObserve;
        assert_eq!(kind.as_str(), "autoobserve");
        assert_eq!(serde_json::to_string(&kind).unwrap(), "\"autoobserve\"");
        assert_eq!(
            serde_json::from_str::<AlertKind>("\"autoobserve\"").unwrap(),
            kind
        );
        assert_eq!(AlertKind::from_stored(kind.as_str()), kind);
        assert_eq!(AlertKind::from_stored("x"), AlertKind::Internal);
    }

    #[test]
    fn test_incident_alert_external_fields_serde() {
        let alert = IncidentAlert {
            incident_id: "inc1".to_string(),
            alert_id: "ext1".to_string(),
            alert_name: "External Alert".to_string(),
            alert_kind: AlertKind::External,
            alert_fired_at: 1000,
            correlation_reason: CorrelationReason::AlertId,
            created_at: 1000,
            source_url: Some("https://example.com/alert/1".to_string()),
            labels: Some(std::collections::HashMap::from([(
                "service".to_string(),
                "checkout".to_string(),
            )])),
            annotations: Some(std::collections::HashMap::from([(
                "description".to_string(),
                "p99 disk latency > 2s".to_string(),
            )])),
            detected_source: Some("pagerduty".to_string()),
            group_key: None,
            actual_value: None,
        };

        let json = serde_json::to_value(&alert).unwrap();
        assert_eq!(json["alert_kind"], "external");
        assert_eq!(json["source_url"], "https://example.com/alert/1");
        assert_eq!(json["detected_source"], "pagerduty");
        assert_eq!(json["annotations"]["description"], "p99 disk latency > 2s");

        let round_tripped: IncidentAlert = serde_json::from_value(json).unwrap();
        assert_eq!(round_tripped.alert_kind, AlertKind::External);
        assert_eq!(
            round_tripped.source_url,
            Some("https://example.com/alert/1".to_string())
        );
        assert_eq!(round_tripped.annotations, alert.annotations);
    }

    #[test]
    fn test_incident_alert_legacy_json_defaults_to_internal() {
        // Legacy stored/older payloads have no alert_kind or external fields at all.
        let legacy_json = serde_json::json!({
            "incident_id": "inc1",
            "alert_id": "alert1",
            "alert_name": "My Alert",
            "alert_fired_at": 1000,
            "correlation_reason": "alert_id",
            "created_at": 1000,
        });

        let alert: IncidentAlert = serde_json::from_value(legacy_json).unwrap();
        assert_eq!(alert.alert_kind, AlertKind::Internal);
        assert_eq!(alert.source_url, None);
        assert_eq!(alert.labels, None);
        assert_eq!(alert.detected_source, None);
        assert_eq!(alert.annotations, None);
        let json = serde_json::to_value(&alert).unwrap();
        assert!(json.get("annotations").is_none());
    }

    #[test]
    fn test_external_alert_status_serde() {
        assert_eq!(
            serde_json::to_string(&ExternalAlertStatus::Firing).unwrap(),
            "\"firing\""
        );
        let s: ExternalAlertStatus = serde_json::from_str("\"resolved\"").unwrap();
        assert_eq!(s, ExternalAlertStatus::Resolved);
    }

    #[test]
    fn test_map_external_severity() {
        assert_eq!(map_external_severity("critical"), IncidentSeverity::P1);
        assert_eq!(map_external_severity("CRITICAL"), IncidentSeverity::P1);
        assert_eq!(map_external_severity("error"), IncidentSeverity::P2);
        assert_eq!(map_external_severity("warning"), IncidentSeverity::P3);
        assert_eq!(map_external_severity("info"), IncidentSeverity::P4);
        assert_eq!(map_external_severity("p2"), IncidentSeverity::P2);
        assert_eq!(
            map_external_severity("unknown-things"),
            IncidentSeverity::P3
        ); // default
    }

    #[test]
    fn test_external_alert_event_serde_roundtrip() {
        let ev = ExternalAlertEvent {
            status: ExternalAlertStatus::Firing,
            dedup_key: "abc123".into(),
            title: "High CPU".into(),
            severity: IncidentSeverity::P1,
            labels: std::collections::HashMap::from([(
                "namespace".to_string(),
                "prod".to_string(),
            )]),
            event_ts: 1_722_300_000_000_000,
            source_url: Some("https://grafana.example/alerting/x".into()),
            raw: serde_json::json!({"k": "v"}),
        };
        let json = serde_json::to_string(&ev).unwrap();
        let back: ExternalAlertEvent = serde_json::from_str(&json).unwrap();
        assert_eq!(back.dedup_key, "abc123");
        assert_eq!(back.severity, IncidentSeverity::P1);
    }

    #[test]
    fn test_assignment_event_without_actor_still_parses() {
        let old = serde_json::json!({
            "timestamp": 1,
            "type": "AssignmentChanged",
            "data": {"from": null, "to": "a@acme.io"}
        });
        let event: IncidentEvent = serde_json::from_value(old).unwrap();
        assert!(matches!(
            event.event_type,
            IncidentEventType::AssignmentChanged { user_id: None, .. }
        ));
    }

    #[test]
    fn test_verdict_event_round_trips_with_snake_case_verdict() {
        let event = IncidentEvent::verdict("a@acme.io", CaseVerdict::TruePositive, "confirmed");
        let v = serde_json::to_value(&event).unwrap();
        assert_eq!(v["type"], "Verdict");
        assert_eq!(v["data"]["verdict"], "true_positive");
        let back: IncidentEvent = serde_json::from_value(v).unwrap();
        assert!(matches!(
            back.event_type,
            IncidentEventType::Verdict {
                verdict: CaseVerdict::TruePositive,
                ..
            }
        ));
    }

    #[test]
    fn display_fields_serde_round_trip_and_old_json() {
        let mut incident = make_incident(None, None, None, None);
        let plain = serde_json::to_string(&incident).unwrap();
        assert!(!plain.contains("group_values_display"));
        incident.group_values_display = Some(std::collections::HashMap::from([(
            "service".to_string(),
            "CheckoutService".to_string(),
        )]));
        let back: Incident =
            serde_json::from_str(&serde_json::to_string(&incident).unwrap()).unwrap();
        assert_eq!(
            back.group_values_display.unwrap()["service"],
            "CheckoutService"
        );
        let old: Incident = serde_json::from_str(&plain).unwrap();
        assert!(old.group_values_display.is_none());

        let node: AlertNode = serde_json::from_str(
            r#"{"alert_id":"a","alert_name":"n","service_name":"checkoutservice","alert_count":1,"first_fired_at":1,"last_fired_at":2}"#,
        )
        .unwrap();
        assert!(node.display_name.is_none());
        assert_eq!(
            serde_json::to_string(&node).unwrap(),
            r#"{"alert_id":"a","alert_name":"n","service_name":"checkoutservice","alert_count":1,"first_fired_at":1,"last_fired_at":2}"#
        );
    }

    #[test]
    fn related_cases_share_an_entity_most_severe_and_latest_first() {
        use IncidentSeverity::{P1, P2, P3, P4};
        let ip = |v: &str| ("ip", v.to_string());
        let user = |v: &str| ("user", v.to_string());
        let case = |id: &str, severity, at, entities: Vec<(&'static str, String)>| {
            let case = RelatedCase {
                id: id.to_string(),
                title: Some(id.to_string()),
                status: IncidentStatus::Open,
                severity,
                last_alert_at: at,
                shared: vec![],
                shared_count: 0,
            };
            (case, entities)
        };
        let probing = vec![ip("198.51.100.47"), ip("198.51.100.77")];
        let success = vec![ip("198.51.100.77"), user("svc")];
        let pair = || {
            vec![
                case("probing", P3, 1, probing.clone()),
                case("success", P1, 2, success.clone()),
            ]
        };
        let wide: Vec<_> = (1..=4).map(|i| ip(&format!("10.0.0.{i}"))).collect();
        let many = (0..12)
            .map(|i| {
                case(
                    &format!("c{i:02}"),
                    [P2, P1][i % 2],
                    i as i64,
                    vec![user("dave")],
                )
            })
            .collect();
        let newest = [11, 9, 7, 5, 3, 1, 10, 8, 6, 4].map(|i| format!("c{i:02}"));
        // (row, case read, its entities, open cases, listed (id, shared_count, named), more)
        for (row, id, entities, open, want, more) in [
            (
                "an IP, one way",
                "probing",
                probing.clone(),
                pair(),
                vec![("success", 1, 1)],
                0,
            ),
            (
                "an IP, the other way",
                "success",
                success.clone(),
                pair(),
                vec![("probing", 1, 1)],
                0,
            ),
            (
                "a user; a host spelled as the IP is another kind",
                "x",
                vec![user("dave"), ip("10.0.0.9")],
                vec![
                    case("u", P4, 1, vec![("host", "10.0.0.9".into()), user("dave")]),
                    case("eve", P1, 9, vec![user("eve")]),
                ],
                vec![("u", 1, 1)],
                0,
            ),
            (
                "four shared, three named",
                "x",
                wide.clone(),
                vec![case("w", P2, 1, wide)],
                vec![("w", 4, 3)],
                0,
            ),
            (
                "12 related",
                "x",
                vec![user("dave")],
                many,
                newest.iter().map(|id| (id.as_str(), 1, 1)).collect(),
                2,
            ),
        ] {
            let (related, rest) = related_cases(id, &entities, open);
            let got: Vec<(&str, usize, usize)> = (related.iter())
                .map(|c| (c.id.as_str(), c.shared_count, c.shared.len()))
                .collect();
            assert_eq!((got, rest), (want, more), "{row}");
        }
        for (related_cases, related_more, present) in
            [(None, None, false), (Some(vec![]), Some(0), true)]
        {
            let detail = IncidentWithAlerts {
                incident: make_incident(None, None, None, None),
                triggers: vec![],
                alerts: vec![],
                composite_alerts: vec![],
                related_cases,
                related_more,
                older_case: None,
                links: None,
            };
            let json = serde_json::to_value(&detail).unwrap();
            let keys = ["related_cases", "related_more"].map(|k| json.get(k).is_some());
            assert_eq!(keys, [present; 2], "{json}");
            assert!(
                json.get("links").is_none(),
                "links are omitted until filled"
            );
        }
    }

    #[test]
    fn affected_services_prefers_group_then_topology_and_caps_unique_services() {
        let topology = IncidentTopology {
            nodes: ["checkout".to_string(), "unknown".to_string(), String::new()]
                .into_iter()
                .chain((0..25).map(|n| format!("service-{n}")))
                .map(|service_name| AlertNode {
                    alert_id: String::new(),
                    alert_name: String::new(),
                    service_name,
                    alert_count: 1,
                    first_fired_at: 1,
                    last_fired_at: 1,
                    display_name: None,
                })
                .collect(),
            ..Default::default()
        };
        let services =
            affected_services(&serde_json::json!({"service": "checkout"}), Some(&topology));
        assert_eq!(services.len(), 20);
        assert_eq!(services[0], "checkout");
        assert_eq!(services[1], "service-0");
        assert_eq!(services[19], "service-18");
        assert_eq!(services.iter().filter(|s| *s == "checkout").count(), 1);
        assert!(!services.iter().any(|s| s == "unknown" || s.is_empty()));
        assert!(affected_services(&serde_json::json!({"service": "unknown"}), None).is_empty());
    }

    #[test]
    fn person_triage_counts_a_persons_action_and_never_the_systems() {
        let analyst = "a@acme.io";
        let person = [
            IncidentEventType::Acknowledged {
                user_id: analyst.into(),
            },
            IncidentEventType::Comment {
                user_id: analyst.into(),
                comment: "looking".into(),
            },
            IncidentEventType::AssignmentChanged {
                from: None,
                to: Some("b@acme.io".into()),
                user_id: Some(analyst.into()),
            },
            IncidentEventType::Resolved {
                user_id: Some(analyst.into()),
                reason: None,
                cause: None,
                note: None,
            },
            IncidentEvent::verdict(analyst, CaseVerdict::Benign, "ok").event_type,
        ];
        for event in &person {
            assert!(event.person_triage(), "{event:?}");
        }
        let not = [
            IncidentEventType::Comment {
                user_id: "system".into(),
                comment: "Resolved while muted".into(),
            },
            IncidentEvent::verdict(SYSTEM_USER_EMAIL, CaseVerdict::Undetermined, "quiet")
                .event_type,
            IncidentEventType::AssignmentChanged {
                from: None,
                to: Some("b@acme.io".into()),
                user_id: None,
            },
            IncidentEventType::AssignmentChanged {
                from: Some("b@acme.io".into()),
                to: None,
                user_id: Some(analyst.into()),
            },
            IncidentEventType::Resolved {
                user_id: None,
                reason: Some(NO_FURTHER_ACTIVITY_REASON.into()),
                cause: None,
                note: None,
            },
            IncidentEventType::Reopened {
                user_id: analyst.into(),
                reason: MANUAL_REOPEN_REASON.into(),
            },
            IncidentEventType::Created,
        ];
        for event in &not {
            assert!(!event.person_triage(), "{event:?}");
        }
    }

    #[test]
    fn verdicts_parse_back_and_only_judgements_count_on_the_merits() {
        for verdict in [
            CaseVerdict::TruePositive,
            CaseVerdict::FalsePositive,
            CaseVerdict::Benign,
            CaseVerdict::Duplicate,
            CaseVerdict::Stale,
            CaseVerdict::Undetermined,
        ] {
            assert_eq!(CaseVerdict::parse(verdict.as_str()), Some(verdict));
        }
        assert_eq!(CaseVerdict::parse("maybe"), None);
        assert!(CaseVerdict::Stale.on_the_merits());
        assert!(!CaseVerdict::Duplicate.on_the_merits());
        assert!(!CaseVerdict::Undetermined.on_the_merits());
    }

    #[test]
    fn stats_windows_parse_and_serialize_as_the_query_spells_them() {
        assert_eq!("24h".parse::<StatsWindow>(), Ok(StatsWindow::Day));
        assert_eq!("30d".parse::<StatsWindow>(), Ok(StatsWindow::Month));
        assert!("1y".parse::<StatsWindow>().is_err());
        assert_eq!(StatsWindow::default(), StatsWindow::Week);
        assert_eq!(StatsWindow::Week.micros(), 7 * 86_400_000_000);
        assert_eq!(
            serde_json::to_value(StatsWindow::Day).unwrap(),
            serde_json::json!("24h")
        );
        let stats = SecurityCaseStats::default();
        let json = serde_json::to_value(&stats).unwrap();
        assert!(json.get("by_detection").is_none());
        assert!(json["mtta"]["median_seconds"].is_null());
    }
}
