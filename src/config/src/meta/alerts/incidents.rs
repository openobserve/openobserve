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

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    ack::AckSource,
    action_items::ActionItemChange,
    incident_chat::{ChatProvider, ChatRoomView},
    incident_custom_fields::FieldValueInput,
    incident_fields::ResolutionDetails,
    incident_workflows::ActionOutcome,
    rca_runs::SkipReason,
    rca_steering::SteerKind,
    recovery::{RecoveryCondition, transitions::Phase},
    reviews::ReviewState,
};
use crate::meta::{
    autoresolve::{PlatformVerdict, RunState, StepState, TriggerKind, Verdict},
    oncall::{confidence::SignalClass, response::ResolutionCause},
    stream::StreamType,
    user::{SRE_AGENT_EMAIL_PREFIX, SRE_AGENT_EMAIL_SUFFIX},
};

/// The `Reopened` reason of a manual status change; an unacknowledge writes another one.
pub const MANUAL_REOPEN_REASON: &str = "Manually reopened";

/// `AssignmentChanged.role` of the comms owner; an event without a role is the lead's.
pub const COMMS_ROLE: &str = "comms";
pub const FIRING_LABELS_MAX_KEYS: usize = 64;
pub const FIRING_LABELS_MAX_BYTES: usize = 4096;
pub const INCIDENT_EVENTS_STREAM: &str = "_o2_incident_events";
const FIRING_LABEL_VALUE_MAX_BYTES: usize = 256;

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
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, Serialize, Deserialize, ToSchema,
)]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum LinkKind {
    Similar,
    Recurrence,
    Duplicate,
    MergedInto,
    SplitFrom,
    Related,
}

impl LinkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Similar => "similar",
            Self::Recurrence => "recurrence",
            Self::Duplicate => "duplicate",
            Self::MergedInto => "merged_into",
            Self::SplitFrom => "split_from",
            Self::Related => "related",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum LinkState {
    Suggested,
    Confirmed,
    Dismissed,
    Undone,
}

impl LinkState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Suggested => "suggested",
            Self::Confirmed => "confirmed",
            Self::Dismissed => "dismissed",
            Self::Undone => "undone",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct IncidentLink {
    pub id: String,
    pub org_id: String,
    pub incident_id: String,
    pub related_incident_id: String,
    pub kind: LinkKind,
    pub score: Option<f64>,
    pub reasons: Vec<String>,
    pub merge_record: Option<serde_json::Value>,
    pub source: String,
    pub state: LinkState,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

impl IncidentLink {
    pub fn other_incident(&self, incident: &str) -> &str {
        if self.incident_id == incident {
            &self.related_incident_id
        } else {
            &self.incident_id
        }
    }
}

/// Alert flow graph showing how alerts cascaded across services over time
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
pub struct IncidentTopology {
    /// Alert nodes - each unique (service, alert) pair
    pub nodes: Vec<AlertNode>,
    /// Edges showing temporal and service dependency relationships
    pub edges: Vec<AlertEdge>,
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
    /// Per-org human number, shown as INC-<n>
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<i64>,
    #[serde(default)]
    pub incident_type_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incident_type: Option<super::incident_custom_fields::IncidentTypeSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<super::incident_custom_fields::FieldValue>>,

    pub status: IncidentStatus,
    pub severity: IncidentSeverity,

    /// Timestamps in microseconds
    pub first_alert_at: i64,
    pub last_alert_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    /// Unix time of archival in microseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
    /// The archiving actor's email, or `system`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_by: Option<String>,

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

    /// The on-call team that owns the incident; a person's edit wins over routing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comms_owner: Option<String>,
    /// Start and end of customer impact, in microseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub impact_start_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub impact_end_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub customer_impact: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution_cause: Option<ResolutionCause>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_reviewed_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_reviewed_at: Option<i64>,
    #[serde(default)]
    pub phase: Phase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix_applied_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix_applied_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix_attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_recovering_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_due_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mitigated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub impact_headline: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub impact_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declared_from: Option<ContextKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause_line: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub security_case: bool,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize, ToSchema)]
pub struct ListViewCounts {
    pub needs_response: u64,
    pub assigned_to_me: u64,
    pub my_team: u64,
    pub all: u64,
    pub archived: u64,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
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
    Person,
    ServiceGraph,
    Workload,
}

impl InferredBy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ai => "ai",
            Self::AlertHistory => "alert_history",
            Self::Person => "person",
            Self::ServiceGraph => "service_graph",
            Self::Workload => "workload",
        }
    }

    pub fn from_stored(s: &str) -> Option<Self> {
        match s {
            "ai" => Some(Self::Ai),
            "alert_history" => Some(Self::AlertHistory),
            "person" => Some(Self::Person),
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub no_impact_resolutions: Vec<AlertNoImpactCount>,
    #[serde(default)]
    pub chat: Vec<ChatRoomView>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AlertNoImpactCount {
    pub alert_id: String,
    pub count: u64,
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

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DeclareRequest {
    pub title: String,
    pub severity: IncidentSeverity,
    pub service: Option<String>,
    pub env: Option<String>,
    pub region: Option<String>,
    pub note: Option<String>,
    pub source: Option<ContextSource>,
    pub impact_start_at: Option<i64>,
    pub page_team_id: Option<String>,
    #[serde(default)]
    pub page_through_downtime: bool,
    pub type_id: Option<String>,
    #[serde(default)]
    pub fields: Vec<FieldValueInput>,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct AddContextRequest {
    #[serde(flatten)]
    pub source: ContextSource,
    pub note: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct ContextSource {
    pub kind: ContextKind,
    pub title: String,
    pub target: ContextTarget,
    pub origin: ContextOrigin,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ContextKind {
    Logs,
    Panel,
    Traces,
    Metrics,
    Page,
}

impl ContextKind {
    pub fn from_str_opt(value: &str) -> Option<Self> {
        match value {
            "logs" => Some(Self::Logs),
            "panel" => Some(Self::Panel),
            "traces" => Some(Self::Traces),
            "metrics" => Some(Self::Metrics),
            "page" => Some(Self::Page),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Logs => "logs",
            Self::Panel => "panel",
            Self::Traces => "traces",
            Self::Metrics => "metrics",
            Self::Page => "page",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ContextTarget {
    pub signal: SignalClass,
    #[serde(default)]
    pub streams: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_type: Option<StreamType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sql: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub promql: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<String>,
    #[serde(alias = "query_fn", skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
    pub start_us: i64,
    pub end_us: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

impl ContextTarget {
    pub fn has_query(&self) -> bool {
        self.sql.is_some() || self.promql.is_some() || self.filter.is_some()
    }

    pub fn stream_type(&self) -> StreamType {
        self.stream_type.unwrap_or(match self.signal {
            SignalClass::Metrics => StreamType::Metrics,
            SignalClass::Traces => StreamType::Traces,
            _ => StreamType::Logs,
        })
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ContextOrigin {
    pub route: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alert_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dashboard_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub panel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dashboard_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variables: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection_start_us: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection_end_us: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_link: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema)]
pub struct ResultSummary {
    pub rows: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub columns: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sample: Vec<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub series: Option<SummarySeries>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub buckets: Vec<(u32, u64)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct SummarySeries {
    pub min: f64,
    pub max: f64,
    pub last: f64,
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

/// Statistics for incidents dashboard
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct IncidentStats {
    pub total_incidents: i64,
    pub open_incidents: i64,
    pub acknowledged_incidents: i64,
    pub resolved_incidents: i64,
    pub by_severity: HashMap<String, i64>,
    pub by_service: HashMap<String, i64>,
    /// Mean time to resolve in minutes
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mttr_minutes: Option<f64>,
    /// Average alerts per incident
    pub alerts_per_incident_avg: f64,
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
}

impl CaseVerdict {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::TruePositive => "true_positive",
            Self::FalsePositive => "false_positive",
            Self::Benign => "benign",
            Self::Duplicate => "duplicate",
            Self::Stale => "stale",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeclareIntent {
    pub transition: String,
    pub at: i64,
    pub title: String,
    pub severity: IncidentSeverity,
    pub dimensions: HashMap<String, String>,
    pub request_dimensions: HashMap<String, String>,
    pub team: Option<String>,
    pub source_less_guidance: Option<String>,
    pub page_through_downtime: bool,
    pub reopen_count: i32,
    pub effects: Vec<DeclareEffectEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeclareEffectEntry {
    pub kind: DeclareEffectKind,
    pub state: DeclareEffectState,
    pub possible_duplicate: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclareEffectKind {
    Page,
    Rca,
    Notify { destination: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclareEffectState {
    Pending,
    Claimed { at: i64 },
    Complete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryRelapsePhase {
    Soak,
    HeldWatch,
    AfterResolve,
}

impl RecoveryRelapsePhase {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Soak => "soak",
            Self::HeldWatch => "held_watch",
            Self::AfterResolve => "after_resolve",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryFailureReason {
    NotRecovering,
    Expired,
    Unverified,
    Denied,
}

impl RecoveryFailureReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NotRecovering => "not_recovering",
            Self::Expired => "expired",
            Self::Unverified => "unverified",
            Self::Denied => "denied",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum StakeholderAudience {
    Team,
    Leadership,
}

impl StakeholderAudience {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Team => "team",
            Self::Leadership => "leadership",
        }
    }
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct StakeholderDraftRequest {
    pub audience: StakeholderAudience,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct StakeholderSendRequest {
    pub audience: StakeholderAudience,
    #[schema(max_length = 4000)]
    pub text: String,
    #[serde(default)]
    pub also_status_page: Option<bool>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct StakeholderDraft {
    pub text: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct StakeholderSent {
    pub sent_at: i64,
    pub destination_id: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct StakeholderUpdateTiming {
    pub last_sent_at: Option<i64>,
    pub last_audience: Option<StakeholderAudience>,
    pub interval_min: u32,
    pub next_due_at: Option<i64>,
}

/// A single event in an incident's lifecycle timeline
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct IncidentEvent {
    /// Microseconds since epoch
    pub timestamp: i64,
    /// The timeline's `seq` after the last write that added or changed this event; 0 for events
    /// written before it.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub seq: i64,
    /// What happened
    #[serde(flatten)]
    pub event_type: IncidentEventType,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FixProvenance {
    pub source: String,
    pub run_id: String,
    pub revision: i32,
    pub option_id: String,
    pub executor: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OmittedSignal {
    pub alert_id: String,
    pub name: String,
    pub reason: OmittedSignalReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum OmittedSignalReason {
    NoReadAccess,
    OverCap,
    OverBudget,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PromptReason {
    AgentCheckMissing,
    AgentCheckWorse,
    WorseLatched,
    CoverageIncomplete,
    RequiredFields,
    RecentPersonAct,
    SettingOff,
    FixRunning,
    RevisionChanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WatchLimit {
    Org,
    Attempt,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<AckSource>,
    },

    /// Status changed to Resolved
    Resolved {
        /// None = auto-resolved by background job
        user_id: Option<String>,
    },

    Archived {
        user_id: String,
    },

    Restored {
        user_id: String,
    },

    /// Resolved incident reopened
    Reopened {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transition_id: Option<String>,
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
        /// `comms` for the comms owner; absent means the lead.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        via: Option<String>,
    },

    /// A person moved the incident to another owner team, or cleared it.
    OwnerTeamChanged {
        from: Option<String>,
        to: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user_id: Option<String>,
    },

    /// A person edited the impact window; the onset detector never writes this.
    ImpactWindowChanged {
        from_start: Option<i64>,
        from_end: Option<i64>,
        to_start: Option<i64>,
        to_end: Option<i64>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_code: Option<String>,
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

    CauseTheoryChanged {
        run_id: String,
        was: String,
        theory: String,
        part_id: String,
        unconfirmed: bool,
    },

    /// An automatic page started no run because another run covered it.
    AnalysisSkipped {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        response_id: Option<String>,
        reason: SkipReason,
        covering_run_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        covering_run_number: Option<u32>,
        /// `cooling_down` only: the covering run's end plus the cooldown, µs.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retry_after_us: Option<i64>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        actor: Option<String>,
    },

    Merged {
        source: String,
        target: String,
        actor: String,
        transition_id: String,
    },

    Unmerged {
        source: String,
        target: String,
        actor: String,
        transition_id: String,
    },

    Declared {
        declared_by: String,
    },

    ContextAttached {
        context_id: String,
        kind: ContextKind,
    },

    FixApplied {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transition_id: Option<String>,
        attempt_id: String,
        summary: String,
        kind: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        option_key: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        source_ref: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        observed_ref: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        watch_refused: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provenance: Option<FixProvenance>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        omitted_signals: Vec<OmittedSignal>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        watch_cap: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        watch_limit: Option<WatchLimit>,
        actor: String,
    },
    AutoResolveStarted {
        run_id: String,
        trigger: TriggerKind,
    },
    AutoResolveApproved {
        run_id: String,
        revision: i32,
        option_id: String,
        by: String,
    },
    AutoResolveApplying {
        run_id: String,
        revision: i32,
        step_id: String,
        title: String,
    },
    AutoResolveEnded {
        run_id: String,
        state: RunState,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    AutoResolveLateResult {
        run_id: String,
        step_id: String,
        outcome: StepState,
    },
    AutoResolveVerdict {
        run_id: String,
        attempt_id: String,
        verdict: PlatformVerdict,
    },
    RecoveryWorse {
        transition_id: String,
        check_id: String,
        attempt_id: String,
        generation: i64,
    },
    AutoResolveLaterStepFailed {
        #[serde(default)]
        attempt_id: String,
        #[serde(default)]
        step_id: String,
        #[serde(default)]
        message: String,
    },
    FixSuperseded {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transition_id: Option<String>,
        attempt_id: String,
        superseded_attempt_id: String,
    },
    FixRetracted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transition_id: Option<String>,
        attempt_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        revived_attempt_id: Option<String>,
    },
    FixClaimed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        transition_id: Option<String>,
        option_key: String,
        summary: String,
        actor: String,
        expires_at: i64,
    },

    RollbackObserved {
        transition_id: String,
        attempt_id: String,
        change_ref: String,
        at: i64,
    },
    RecoveryVerified {
        transition_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<i64>,
    },
    RecoveryHeld {
        transition_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_reason: Option<PromptReason>,
    },
    RecoveryRelapsed {
        transition_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<i64>,
        check_id: String,
        phase: RecoveryRelapsePhase,
    },
    RecoveryFailed {
        transition_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<i64>,
        check_id: String,
        reason: RecoveryFailureReason,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt_id: Option<String>,
    },
    TeamPaged {
        team_id: String,
        actor: String,
        transition_id: String,
    },
    StakeholderUpdateSent {
        audience: StakeholderAudience,
        actor: String,
        destination_id: String,
        transition_id: String,
    },
    StatusPagePosted {
        page_id: String,
        notice_id: String,
        by: String,
    },
    StatusPageUpdated {
        notice_id: String,
    },
    StatusPageResolved {
        rule: String,
    },
    ChatRoomCreated {
        provider: ChatProvider,
        channel: String,
    },
    ChatRoomArchived {
        provider: ChatProvider,
        channel: String,
        reason: String,
    },
    CauseReviewed {
        cause_class: ResolutionCause,
        cause_text: String,
        actor: String,
        transition_id: String,
    },
    FeedbackGiven {
        run_id: String,
        target_kind: String,
        target_id: String,
        verdict: String,
        actor: String,
    },
    ResolutionRecorded {
        transition_id: String,
        actor: String,
        #[serde(flatten)]
        details: ResolutionDetails,
    },
    RecoveryConditionChanged {
        check_id: String,
        old: RecoveryCondition,
        new: RecoveryCondition,
        actor: String,
        transition_id: String,
    },

    WorkflowRan {
        workflow_id: String,
        name: String,
        results: Vec<ActionOutcome>,
    },
    ReviewStateChanged {
        review_id: String,
        from: super::reviews::ReviewState,
        to: super::reviews::ReviewState,
        version: i32,
        actor: String,
    },
    ActionItemChanged {
        item_id: String,
        change: ActionItemChange,
        actor: String,
    },

    FieldChanged {
        field_key: String,
        from: Option<String>,
        to: Option<String>,
        by: String,
    },
    TypeChanged {
        from: Option<String>,
        to: Option<String>,
        by: String,
    },
    MissingFields {
        keys: Vec<String>,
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
        "Archived",
        "Restored",
        "Reopened",
        "AckEndedByPageResolve",
        "DimensionsUpgraded",
        "TitleChanged",
        "AssignmentChanged",
        "OwnerTeamChanged",
        "ImpactWindowChanged",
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
        "CauseTheoryChanged",
        "AnalysisSkipped",
        "SplitFrom",
        "Merged",
        "Unmerged",
        "Declared",
        "ContextAttached",
        "FixApplied",
        "AutoResolveStarted",
        "AutoResolveApproved",
        "AutoResolveApplying",
        "AutoResolveEnded",
        "AutoResolveLateResult",
        "AutoResolveVerdict",
        "RecoveryWorse",
        "AutoResolveLaterStepFailed",
        "FixSuperseded",
        "FixRetracted",
        "FixClaimed",
        "RollbackObserved",
        "RecoveryVerified",
        "RecoveryHeld",
        "RecoveryRelapsed",
        "RecoveryFailed",
        "TeamPaged",
        "StakeholderUpdateSent",
        "StatusPagePosted",
        "StatusPageUpdated",
        "StatusPageResolved",
        "ChatRoomCreated",
        "ChatRoomArchived",
        "CauseReviewed",
        "FeedbackGiven",
        "ResolutionRecorded",
        "RecoveryConditionChanged",
        "ReviewStateChanged",
        "WorkflowRan",
        "ActionItemChanged",
        "FieldChanged",
        "TypeChanged",
        "MissingFields",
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
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    Opened,
    Acknowledged,
    LeadChanged,
    OwnerTeamChanged,
    SeverityChanged,
    FixApplied,
    RecoveryVerified,
    RecoveryHeld,
    RecoveryRelapsed,
    RecoveryFailed,
    AutoResolveStarted,
    AutoResolveApproved,
    AutoResolveEnded,
    AutoResolveVerdict,
    RecoveryWorse,
    // Some changes to a verdict have no public activity of their own.
    RecoveryChanged,
    Resolved,
    Reopened,
    TeamPaged,
    CauseReviewed,
    FeedbackGiven,
    ReclassifiedCase,
    StatusPagePosted,
    StatusPageUpdated,
    StatusPageResolved,
    FieldChanged,
    TypeChanged,
    ReviewPublished,
    WorkflowRan,
}

impl ActivityKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Opened => "opened",
            Self::Acknowledged => "acknowledged",
            Self::LeadChanged => "lead_changed",
            Self::OwnerTeamChanged => "owner_team_changed",
            Self::SeverityChanged => "severity_changed",
            Self::FixApplied => "fix_applied",
            Self::RecoveryVerified => "recovery_verified",
            Self::RecoveryHeld => "recovery_held",
            Self::RecoveryRelapsed => "recovery_relapsed",
            Self::RecoveryFailed => "recovery_failed",
            Self::AutoResolveStarted => "autoresolve_started",
            Self::AutoResolveApproved => "autoresolve_approved",
            Self::AutoResolveEnded => "autoresolve_ended",
            Self::AutoResolveVerdict => "autoresolve_verdict",
            Self::RecoveryWorse => "recovery_worse",
            Self::RecoveryChanged => "recovery_changed",
            Self::Resolved => "resolved",
            Self::Reopened => "reopened",
            Self::TeamPaged => "team_paged",
            Self::CauseReviewed => "cause_reviewed",
            Self::FeedbackGiven => "feedback_given",
            Self::ReclassifiedCase => "reclassified_case",
            Self::StatusPagePosted => "status_page_posted",
            Self::StatusPageUpdated => "status_page_updated",
            Self::StatusPageResolved => "status_page_resolved",
            Self::FieldChanged => "field_changed",
            Self::TypeChanged => "type_changed",
            Self::ReviewPublished => "review_published",
            Self::WorkflowRan => "workflow_ran",
        }
    }

    pub fn is_autoresolve(kind: &str) -> bool {
        [
            Self::AutoResolveStarted,
            Self::AutoResolveApproved,
            Self::AutoResolveEnded,
            Self::AutoResolveVerdict,
        ]
        .iter()
        .any(|candidate| candidate.as_str() == kind)
    }

    pub fn of(
        event: &IncidentEventType,
    ) -> Option<(Self, ActorKind, Option<String>, Option<String>)> {
        use IncidentEventType as E;

        let (kind, actor, detail) = match event {
            E::Created => (Self::Opened, None, None),
            E::Declared { declared_by } => (Self::Opened, Some(declared_by.as_str()), None),
            E::Acknowledged { user_id, .. } => (Self::Acknowledged, Some(user_id.as_str()), None),
            E::AssignmentChanged { user_id, role, .. }
                if role.as_deref().is_none_or(|r| r == "lead") =>
            {
                (Self::LeadChanged, user_id.as_deref(), None)
            }
            E::OwnerTeamChanged { from, to, user_id } => (
                Self::OwnerTeamChanged,
                user_id.as_deref(),
                Some(format!(
                    "{}>{}",
                    from.as_deref().unwrap_or(""),
                    to.as_deref().unwrap_or("")
                )),
            ),
            E::SeverityUpgrade { from, to, .. } => {
                (Self::SeverityChanged, None, Some(format!("{from}>{to}")))
            }
            E::SeverityOverride { from, to, user_id } => (
                Self::SeverityChanged,
                Some(user_id.as_str()),
                Some(format!("{from}>{to}")),
            ),
            E::FixApplied {
                attempt_id, actor, ..
            } => (
                Self::FixApplied,
                Some(actor.as_str()),
                Some(attempt_id.clone()),
            ),
            E::RecoveryVerified { .. } => (Self::RecoveryVerified, None, None),
            E::RecoveryHeld { .. } => (Self::RecoveryHeld, None, None),
            E::RecoveryRelapsed { transition_id, .. } => {
                (Self::RecoveryRelapsed, None, Some(transition_id.clone()))
            }
            E::AutoResolveStarted { run_id, .. } => {
                (Self::AutoResolveStarted, None, Some(run_id.clone()))
            }
            E::AutoResolveApproved { run_id, by, .. } => {
                return Some((
                    Self::AutoResolveApproved,
                    ActorKind::Person,
                    Some(by.clone()),
                    Some(run_id.clone()),
                ));
            }
            E::AutoResolveEnded { run_id, .. } => {
                (Self::AutoResolveEnded, None, Some(run_id.clone()))
            }
            E::AutoResolveVerdict { run_id, .. } => {
                (Self::AutoResolveVerdict, None, Some(run_id.clone()))
            }
            E::RecoveryWorse { .. } => (Self::RecoveryWorse, None, None),
            E::FixSuperseded {
                superseded_attempt_id,
                ..
            } => (
                Self::RecoveryChanged,
                None,
                Some(superseded_attempt_id.clone()),
            ),
            E::FixRetracted { attempt_id, .. } => {
                (Self::RecoveryChanged, None, Some(attempt_id.clone()))
            }
            E::RecoveryConditionChanged {
                check_id, actor, ..
            } => (
                Self::RecoveryChanged,
                Some(actor.as_str()),
                Some(check_id.clone()),
            ),
            E::Merged { source, actor, .. } => (
                Self::RecoveryChanged,
                Some(actor.as_str()),
                Some(source.clone()),
            ),
            E::RecoveryFailed { .. } => (Self::RecoveryFailed, None, None),
            E::Resolved { user_id } => (Self::Resolved, user_id.as_deref(), None),
            E::ResolutionRecorded { actor, .. } => (Self::Resolved, Some(actor.as_str()), None),
            E::Reopened { user_id, .. } => (Self::Reopened, Some(user_id.as_str()), None),
            E::TeamPaged { team_id, actor, .. } => {
                (Self::TeamPaged, Some(actor.as_str()), Some(team_id.clone()))
            }
            E::StatusPagePosted {
                page_id,
                notice_id,
                by,
            } => (
                Self::StatusPagePosted,
                Some(by.as_str()),
                Some(format!("{page_id}:{notice_id}")),
            ),
            E::StatusPageUpdated { notice_id } => {
                (Self::StatusPageUpdated, None, Some(notice_id.clone()))
            }
            E::StatusPageResolved { rule } => (Self::StatusPageResolved, None, Some(rule.clone())),
            E::CauseReviewed { actor, .. } => (Self::CauseReviewed, Some(actor.as_str()), None),
            E::FeedbackGiven {
                actor, target_kind, ..
            } => (
                Self::FeedbackGiven,
                Some(actor.as_str()),
                (target_kind == "run").then(|| "run".to_owned()),
            ),
            E::FieldChanged { field_key, by, .. } => (
                Self::FieldChanged,
                Some(by.as_str()),
                Some(field_key.clone()),
            ),
            E::TypeChanged { from, to, by } => (
                Self::TypeChanged,
                Some(by.as_str()),
                Some(format!(
                    "{}>{}",
                    from.as_deref().unwrap_or(""),
                    to.as_deref().unwrap_or("")
                )),
            ),
            E::ReviewStateChanged {
                to: ReviewState::Published,
                actor,
                ..
            } => (Self::ReviewPublished, Some(actor.as_str()), None),
            E::WorkflowRan { workflow_id, .. } => {
                (Self::WorkflowRan, None, Some(workflow_id.clone()))
            }
            E::MissingFields { .. }
            | E::Alert { .. }
            | E::Archived { .. }
            | E::Restored { .. }
            | E::AckEndedByPageResolve { .. }
            | E::DimensionsUpgraded { .. }
            | E::TitleChanged { .. }
            | E::AssignmentChanged { .. }
            | E::ImpactWindowChanged { .. }
            | E::Verdict { .. }
            | E::AlertsAttached { .. }
            | E::EventAttached { .. }
            | E::DetectionJoined { .. }
            | E::Comment { .. }
            | E::AutoResolveLateResult { .. }
            | E::AIAnalysisBegin
            | E::AIAnalysisComplete
            | E::AIAnalysisFailed { .. }
            | E::AIAnalysisCancelled { .. }
            | E::AiAnalysisSteered { .. }
            | E::AiAnalysisNeedsInput { .. }
            | E::CauseTheoryChanged { .. }
            | E::AnalysisSkipped { .. }
            | E::SplitFrom { .. }
            | E::Unmerged { .. }
            | E::ContextAttached { .. }
            | E::AutoResolveApplying { .. }
            | E::AutoResolveLaterStepFailed { .. }
            | E::FixClaimed { .. }
            | E::RollbackObserved { .. }
            | E::StakeholderUpdateSent { .. }
            | E::ChatRoomCreated { .. }
            | E::ChatRoomArchived { .. }
            | E::ReviewStateChanged { .. }
            | E::ActionItemChanged { .. }
            | E::Unknown(_) => return None,
        };
        let (actor_kind, actor_id) = ActorKind::of_user(actor);
        let detail = detail.map(|value| value.chars().take(1_000).collect());
        Some((kind, actor_kind, actor_id, detail))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActorKind {
    Person,
    System,
    Ai,
    Workflow,
}

impl ActorKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Person => "person",
            Self::System => "system",
            Self::Ai => "ai",
            Self::Workflow => "workflow",
        }
    }

    pub fn of_user(actor: Option<&str>) -> (Self, Option<String>) {
        match actor {
            None | Some("" | "system" | "system@openobserve.ai" | "system (relapse)") => {
                (Self::System, None)
            }
            Some(id)
                if id.starts_with(SRE_AGENT_EMAIL_PREFIX)
                    && id.ends_with(SRE_AGENT_EMAIL_SUFFIX) =>
            {
                (Self::Ai, Some(id.to_owned()))
            }
            Some(id) => (Self::Person, Some(id.to_owned())),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActivityOrigin {
    pub actor_kind: ActorKind,
    pub actor_id: String,
    pub root_id: String,
    pub depth: i16,
}

impl ActivityOrigin {
    pub fn workflow(workflow_id: &str, root_id: &str, trigger_depth: i16) -> Self {
        Self {
            actor_kind: ActorKind::Workflow,
            actor_id: format!("workflow:{workflow_id}"),
            root_id: root_id.to_owned(),
            depth: trigger_depth + 1,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ActivitySnapshot {
    pub severity: String,
    pub phase: String,
    pub owner_team_id: Option<String>,
    pub type_id: Option<String>,
    pub services: Vec<String>,
    pub fields: BTreeMap<String, String>,
    pub security_case: bool,
    pub impact_start_us: Option<i64>,
    pub impact_end_us: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub measured_recovery_end_us: Option<i64>,
    pub customer_impact: Option<String>,
    pub cause_class: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autoresolve: Option<AutoResolveActivity>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AutoResolveActivity {
    pub run_revision: Option<i32>,
    pub platform_verdict: Option<PlatformVerdict>,
    pub agent_verdict: Option<Verdict>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Consumer {
    Stream,
    AutoResolve,
    Grading,
    StatusPage,
    ChatSlack,
    Workflows,
    ChatTeams,
}

impl Consumer {
    pub const ALL: [Self; 7] = [
        Self::Stream,
        Self::AutoResolve,
        Self::Grading,
        Self::StatusPage,
        Self::ChatSlack,
        Self::Workflows,
        Self::ChatTeams,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stream => "stream",
            Self::AutoResolve => "autoresolve",
            Self::Grading => "grading",
            Self::StatusPage => "status_page",
            Self::ChatSlack => "chat_slack",
            Self::Workflows => "workflows",
            Self::ChatTeams => "chat_teams",
        }
    }
}

impl IncidentEvent {
    fn now(event_type: IncidentEventType) -> Self {
        Self {
            timestamp: chrono::Utc::now().timestamp_micros(),
            seq: 0,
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
            actor: split.actor.clone(),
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

    pub fn acknowledged(user_id: impl Into<String>, source: Option<AckSource>) -> Self {
        Self::now(IncidentEventType::Acknowledged {
            user_id: user_id.into(),
            source,
        })
    }

    pub fn resolved(user_id: Option<String>) -> Self {
        Self::now(IncidentEventType::Resolved { user_id })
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
            transition_id: None,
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
            role: None,
            via: Some("assign".to_string()),
        })
    }

    pub fn assignment_changed_via_ack(
        from: Option<String>,
        to: Option<String>,
        user_id: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::AssignmentChanged {
            from,
            to,
            user_id: Some(user_id.into()),
            role: None,
            via: Some("ack".to_string()),
        })
    }

    pub fn comms_owner_changed(
        from: Option<String>,
        to: Option<String>,
        user_id: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::AssignmentChanged {
            from,
            to,
            user_id: Some(user_id.into()),
            role: Some(COMMS_ROLE.to_string()),
            via: Some("assign".to_string()),
        })
    }

    pub fn owner_team_changed(
        from: Option<String>,
        to: Option<String>,
        user_id: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::OwnerTeamChanged {
            from,
            to,
            user_id: Some(user_id.into()),
        })
    }

    pub fn impact_window_changed(
        from: (Option<i64>, Option<i64>),
        to: (Option<i64>, Option<i64>),
        user_id: impl Into<String>,
    ) -> Self {
        Self::now(IncidentEventType::ImpactWindowChanged {
            from_start: from.0,
            from_end: from.1,
            to_start: to.0,
            to_end: to.1,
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
            error_code: None,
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

/// The built-in mapping lets external sources omit custom severity rules (§4.9).
pub fn map_external_severity(s: &str) -> IncidentSeverity {
    match s.to_ascii_lowercase().as_str() {
        "critical" | "crit" | "fatal" | "p1" => IncidentSeverity::P1,
        "error" | "major" | "high" | "p2" => IncidentSeverity::P2,
        "warning" | "warn" | "minor" | "p3" => IncidentSeverity::P3,
        "info" | "low" | "ok" | "p4" => IncidentSeverity::P4,
        _ => IncidentSeverity::P3,
    }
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

/// Counts a firing into the trailing block of Alert events, or appends a new Alert event; returns
/// the index of the event it counted into or added.
pub fn push_alert_event(
    events: &mut Vec<IncidentEvent>,
    alert_id: &str,
    alert_name: &str,
    triggered_at: i64,
) -> usize {
    for (index, event) in events.iter_mut().enumerate().rev() {
        if !event.is_alert() {
            break;
        }
        if event.is_alert_for(alert_id) {
            event.increment_alert(alert_id, triggered_at);
            return index;
        }
    }
    events.push(IncidentEvent::alert(alert_id, alert_name, triggered_at));
    events.len() - 1
}

/// A firing's labels as stored on its membership row; `None` when it has none.
pub fn firing_labels_json(labels: &HashMap<String, String>) -> Option<String> {
    let mut kept: std::collections::BTreeMap<&str, &str> = labels
        .iter()
        .map(|(k, v)| (k.as_str(), truncate_utf8(v, FIRING_LABEL_VALUE_MAX_BYTES)))
        .collect();
    while kept.len() > FIRING_LABELS_MAX_KEYS {
        kept.pop_last();
    }
    loop {
        if kept.is_empty() {
            return None;
        }
        let json = serde_json::to_string(&kept).ok()?;
        if json.len() <= FIRING_LABELS_MAX_BYTES {
            return Some(json);
        }
        kept.pop_last();
    }
}

/// UTF-8 truncation can stop up to three bytes before the stored limit.
pub fn firing_label_may_be_truncated(value: &str) -> bool {
    value.len() > FIRING_LABEL_VALUE_MAX_BYTES - char::MAX.len_utf8()
}

/// A firing's group-by dimensions, SQL GROUP BY columns included: never its measured values or the
/// WHERE clause's fixed fields, so an ungrouped alert has none.
pub fn firing_labels(
    query: &super::QueryCondition,
    row: &serde_json::Map<String, serde_json::Value>,
) -> HashMap<String, String> {
    let group_by = query
        .aggregation
        .as_ref()
        .and_then(|a| a.group_by.as_deref())
        .filter(|g| !g.is_empty());
    match (&query.query_type, group_by) {
        (super::QueryType::PromQL, _) => super::dispatch::promql_series_labels(row)
            .into_iter()
            .collect(),
        (_, Some(group_by)) => super::dispatch::row_group_labels(row, group_by)
            .into_iter()
            .collect(),
        (super::QueryType::SQL, None) => {
            let sql = query.sql.as_deref().unwrap_or_default();
            let group_by = crate::utils::sql::group_by_columns(sql);
            super::dispatch::row_group_labels(row, &group_by)
                .into_iter()
                .collect()
        }
        _ => HashMap::new(),
    }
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

fn is_zero(n: &i64) -> bool {
    *n == 0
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

    #[test]
    fn recovery_held_prompt_reason_is_backward_compatible() {
        let legacy = serde_json::json!({
            "timestamp": 1,
            "type": "RecoveryHeld",
            "data": {"transition_id": "transition"}
        });
        let event: IncidentEvent = serde_json::from_value(legacy.clone()).unwrap();
        assert!(matches!(
            event.event_type,
            IncidentEventType::RecoveryHeld {
                prompt_reason: None,
                ..
            }
        ));
        assert_eq!(serde_json::to_value(event).unwrap(), legacy);

        for (reason, code) in [
            (PromptReason::AgentCheckMissing, "agent_check_missing"),
            (PromptReason::AgentCheckWorse, "agent_check_worse"),
            (PromptReason::WorseLatched, "worse_latched"),
            (PromptReason::CoverageIncomplete, "coverage_incomplete"),
            (PromptReason::RequiredFields, "required_fields"),
            (PromptReason::RecentPersonAct, "recent_person_act"),
            (PromptReason::SettingOff, "setting_off"),
            (PromptReason::FixRunning, "fix_running"),
            (PromptReason::RevisionChanged, "revision_changed"),
        ] {
            let mut raw = legacy.clone();
            raw["data"]["prompt_reason"] = serde_json::json!(code);
            let event: IncidentEvent = serde_json::from_value(raw.clone()).unwrap();
            assert!(matches!(
                event.event_type,
                IncidentEventType::RecoveryHeld { prompt_reason: Some(actual), .. }
                if actual == reason
            ));
            assert_eq!(serde_json::to_value(event).unwrap(), raw);
        }
    }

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
    fn consumers_use_the_same_storage_and_serde_names() {
        let expected = [
            "stream",
            "grading",
            "status_page",
            "chat_slack",
            "chat_teams",
        ];
        assert_eq!(Consumer::ALL.map(Consumer::as_str), expected);
        for (consumer, name) in Consumer::ALL.into_iter().zip(expected) {
            let serialized = serde_json::Value::String(name.to_owned());
            assert_eq!(serde_json::to_value(consumer).unwrap(), serialized);
            assert_eq!(
                serde_json::from_value::<Consumer>(serialized).unwrap(),
                consumer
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
    fn chat_room_events_are_timeline_only() {
        for event in [
            IncidentEventType::ChatRoomCreated {
                provider: ChatProvider::Slack,
                channel: "C01".into(),
            },
            IncidentEventType::ChatRoomArchived {
                provider: ChatProvider::Slack,
                channel: "C01".into(),
                reason: "resolved".into(),
            },
        ] {
            assert!(ActivityKind::of(&event).is_none());
        }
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
                    IncidentEvent::acknowledged("u@x.io", None),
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

    #[test]
    fn declare_rejects_unknown_fields() {
        let mut request = serde_json::json!({"title": "Elevated errors", "severity": "P2"});
        assert!(serde_json::from_value::<DeclareRequest>(request.clone()).is_ok());
        request["result_summary"] = serde_json::json!({"rows": 100});
        assert!(serde_json::from_value::<DeclareRequest>(request).is_err());
    }

    #[test]
    fn only_publication_maps_to_review_published_activity() {
        for to in [
            ReviewState::Draft,
            ReviewState::InReview,
            ReviewState::Published,
            ReviewState::Skipped,
        ] {
            let event = IncidentEventType::ReviewStateChanged {
                review_id: "review".into(),
                from: ReviewState::InReview,
                to,
                version: 1,
                actor: "person".into(),
            };
            let kind = ActivityKind::of(&event).map(|(kind, ..)| kind);
            assert_eq!(
                kind,
                (to == ReviewState::Published).then_some(ActivityKind::ReviewPublished)
            );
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
                source: None,
            },
            IncidentEventType::Resolved { user_id: None },
            IncidentEventType::Archived {
                user_id: "u".into(),
            },
            IncidentEventType::Restored {
                user_id: "u".into(),
            },
            IncidentEventType::Reopened {
                transition_id: None,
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
                role: None,
                via: None,
            },
            IncidentEventType::OwnerTeamChanged {
                from: None,
                to: Some("t".into()),
                user_id: None,
            },
            IncidentEventType::ImpactWindowChanged {
                from_start: None,
                from_end: None,
                to_start: Some(1),
                to_end: None,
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
                error_code: None,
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
            IncidentEventType::AnalysisSkipped {
                response_id: None,
                reason: SkipReason::InFlight,
                covering_run_id: "r".into(),
                covering_run_number: None,
                retry_after_us: None,
            },
            IncidentEventType::Declared {
                declared_by: "u".into(),
            },
            IncidentEventType::FixApplied {
                transition_id: None,
                attempt_id: "attempt".to_owned(),
                summary: "summary".to_owned(),
                kind: "manual".to_owned(),
                option_key: None,
                command: None,
                source_ref: None,
                observed_ref: None,
                watch_refused: None,
                provenance: None,
                omitted_signals: Vec::new(),
                watch_cap: None,
                watch_limit: None,
                actor: "actor".to_owned(),
            },
            IncidentEventType::AutoResolveStarted {
                run_id: "run".into(),
                trigger: TriggerKind::Person,
            },
            IncidentEventType::AutoResolveApproved {
                run_id: "run".into(),
                revision: 1,
                option_id: "A".into(),
                by: "person".into(),
            },
            IncidentEventType::AutoResolveApplying {
                run_id: "run".into(),
                revision: 1,
                step_id: "step".into(),
                title: "Change".into(),
            },
            IncidentEventType::AutoResolveEnded {
                run_id: "run".into(),
                state: RunState::OutcomeUnknown,
                reason: Some("outcome_unknown".into()),
            },
            IncidentEventType::AutoResolveLateResult {
                run_id: "run".into(),
                step_id: "step".into(),
                outcome: StepState::Done,
            },
            IncidentEventType::AutoResolveVerdict {
                run_id: "run".into(),
                attempt_id: "attempt".into(),
                verdict: PlatformVerdict::Checking,
            },
            IncidentEventType::RecoveryWorse {
                transition_id: "transition".into(),
                check_id: "check".into(),
                attempt_id: "attempt".into(),
                generation: 1,
            },
            IncidentEventType::AutoResolveLaterStepFailed {
                attempt_id: "attempt".into(),
                step_id: "step".into(),
                message: "a later step failed".into(),
            },
            IncidentEventType::FixSuperseded {
                transition_id: None,
                attempt_id: "attempt".to_owned(),
                superseded_attempt_id: "previous".to_owned(),
            },
            IncidentEventType::FixRetracted {
                transition_id: None,
                attempt_id: "attempt".to_owned(),
                revived_attempt_id: None,
            },
            IncidentEventType::FixClaimed {
                transition_id: None,
                option_key: "option".to_owned(),
                summary: "summary".to_owned(),
                actor: "actor".to_owned(),
                expires_at: 1,
            },
            IncidentEventType::RollbackObserved {
                transition_id: "transition".into(),
                attempt_id: "attempt".into(),
                change_ref: "change".into(),
                at: 1,
            },
            IncidentEventType::RecoveryVerified {
                transition_id: "transition".into(),
                generation: Some(1),
                attempt_id: Some("attempt".into()),
            },
            IncidentEventType::RecoveryHeld {
                transition_id: "transition".into(),
                generation: Some(1),
                attempt_id: Some("attempt".into()),
                prompt_reason: Some(PromptReason::RequiredFields),
            },
            IncidentEventType::RecoveryRelapsed {
                transition_id: "transition".into(),
                generation: Some(1),
                attempt_id: Some("attempt".into()),
                check_id: "check".into(),
                phase: RecoveryRelapsePhase::Soak,
            },
            IncidentEventType::RecoveryFailed {
                transition_id: "transition".into(),
                generation: Some(1),
                check_id: "check".into(),
                reason: RecoveryFailureReason::NotRecovering,
                attempt_id: Some("attempt".into()),
            },
            IncidentEventType::TeamPaged {
                team_id: "team".into(),
                actor: "actor".into(),
                transition_id: "transition".into(),
            },
            IncidentEventType::StakeholderUpdateSent {
                audience: StakeholderAudience::Team,
                actor: "actor".into(),
                destination_id: "destination".into(),
                transition_id: "transition".into(),
            },
            IncidentEventType::StatusPagePosted {
                page_id: "page".into(),
                notice_id: "notice".into(),
                by: "system".into(),
            },
            IncidentEventType::StatusPageUpdated {
                notice_id: "notice".into(),
            },
            IncidentEventType::StatusPageResolved {
                rule: "manual".into(),
            },
            IncidentEventType::ChatRoomCreated {
                provider: ChatProvider::Slack,
                channel: "C01".into(),
            },
            IncidentEventType::ChatRoomArchived {
                provider: ChatProvider::Slack,
                channel: "C01".into(),
                reason: "resolved".into(),
            },
            IncidentEventType::CauseReviewed {
                cause_class: ResolutionCause::GenuineDefect,
                cause_text: "cause".into(),
                actor: "actor".into(),
                transition_id: "transition".into(),
            },
            IncidentEventType::CauseTheoryChanged {
                run_id: "run".into(),
                was: "old".into(),
                theory: "new".into(),
                part_id: "part".into(),
                unconfirmed: true,
            },
            IncidentEventType::FeedbackGiven {
                run_id: "run".into(),
                target_kind: "run".into(),
                target_id: String::new(),
                verdict: "correct".into(),
                actor: "actor".into(),
            },
            IncidentEventType::ResolutionRecorded {
                transition_id: "transition".into(),
                actor: "actor".into(),
                details: ResolutionDetails::default(),
            },
            IncidentEventType::WorkflowRan {
                workflow_id: "workflow".into(),
                name: "Workflow".into(),
                results: Vec::new(),
            },
            IncidentEventType::ReviewStateChanged {
                review_id: "review".into(),
                from: super::super::reviews::ReviewState::InReview,
                to: super::super::reviews::ReviewState::Published,
                version: 1,
                actor: "actor".into(),
            },
            IncidentEventType::ActionItemChanged {
                item_id: "item".into(),
                change: ActionItemChange::Created,
                actor: "actor".into(),
            },
            IncidentEventType::RecoveryConditionChanged {
                check_id: "check".into(),
                old: RecoveryCondition {
                    recover_threshold: 1.0,
                    alert_threshold: 2.0,
                    expect_effect_secs: 60,
                    volume_floor_pct: 50,
                },
                new: RecoveryCondition {
                    recover_threshold: 1.1,
                    alert_threshold: 2.0,
                    expect_effect_secs: 60,
                    volume_floor_pct: 50,
                },
                actor: "actor".into(),
                transition_id: "transition".into(),
            },
            IncidentEventType::ContextAttached {
                context_id: "c".into(),
                kind: ContextKind::Panel,
            },
            IncidentEventType::SplitFrom {
                from_incident_id: "i".into(),
                from_title: None,
                alert_id: "a".into(),
                alert_name: "n".into(),
                inferred_by: InferredBy::Ai,
                reason: "r".into(),
                actor: None,
            },
            IncidentEventType::Merged {
                source: "source".into(),
                target: "target".into(),
                actor: "actor".into(),
                transition_id: "transition".into(),
            },
            IncidentEventType::Unmerged {
                source: "source".into(),
                target: "target".into(),
                actor: "actor".into(),
                transition_id: "transition".into(),
            },
            IncidentEventType::FieldChanged {
                field_key: "region".into(),
                from: None,
                to: Some("west".into()),
                by: "actor".into(),
            },
            IncidentEventType::TypeChanged {
                from: None,
                to: Some("type".into()),
                by: "actor".into(),
            },
            IncidentEventType::MissingFields {
                keys: vec!["region".into()],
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

    /// Known variants must still win over the untagged catch-all.
    #[test]
    fn test_known_event_types_not_captured_as_unknown() {
        let event = IncidentEvent {
            timestamp: 5,
            seq: 0,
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
            seq: 0,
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
            seq: 0,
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
            seq: 0,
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
            seq: 0,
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

        let edge = AlertEdge {
            from_node_index: 0,
            to_node_index: 1,
            edge_type: EdgeType::ServiceDependency,
        };

        let topology = IncidentTopology {
            nodes: vec![node1, node2],
            edges: vec![edge],
        };

        assert_eq!(topology.nodes.len(), 2);
        assert_eq!(topology.edges.len(), 1);
        assert_eq!(topology.nodes[0].alert_id, "alert_cpu_high");
        assert_eq!(topology.nodes[1].service_name, "database");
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
            number: None,
            incident_type_id: None,
            incident_type: None,
            fields: None,
            status: IncidentStatus::default(),
            severity: IncidentSeverity::default(),
            first_alert_at: 1000,
            last_alert_at: 2000,
            resolved_at,
            archived_at: None,
            archived_by: None,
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
            owner_team_id: None,
            comms_owner: None,
            impact_start_at: None,
            impact_end_at: None,
            customer_impact: None,
            resolution_cause: None,
            cause_reviewed_by: None,
            cause_reviewed_at: None,
            phase: Phase::default(),
            fix_applied_at: None,
            fix_applied_by: None,
            fix_attempt_id: None,
            not_recovering_at: None,
            recovery_due_at: None,
            mitigated_at: None,
            impact_headline: None,
            impact_source: None,
            declared_from: None,
            cause_line: None,
            security_case: false,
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
    fn incident_wire_fields_default_for_legacy_json() {
        let legacy = serde_json::json!({
            "id": "inc-1",
            "org_id": "default",
            "status": "open",
            "severity": "P2",
            "first_alert_at": 1,
            "last_alert_at": 2,
            "alert_count": 1,
            "created_at": 1,
            "updated_at": 2,
        });
        let mut incident: Incident = serde_json::from_value(legacy).unwrap();
        assert_eq!(incident.number, None);
        assert_eq!(incident.phase, Phase::Open);
        assert_eq!(incident.fix_applied_at, None);
        assert_eq!(incident.fix_applied_by, None);
        assert_eq!(incident.fix_attempt_id, None);
        assert_eq!(incident.not_recovering_at, None);
        assert_eq!(incident.recovery_due_at, None);
        assert_eq!(incident.mitigated_at, None);
        assert_eq!(incident.impact_headline, None);
        assert_eq!(incident.cause_line, None);
        assert!(!incident.security_case);

        let json = serde_json::to_value(&incident).unwrap();
        let fields = json.as_object().unwrap();
        for key in [
            "number",
            "fix_applied_at",
            "fix_applied_by",
            "fix_attempt_id",
            "not_recovering_at",
            "recovery_due_at",
            "mitigated_at",
            "impact_headline",
            "cause_line",
            "security_case",
        ] {
            assert!(!fields.contains_key(key), "{key}");
        }

        incident.number = Some(7);
        let json = serde_json::to_value(&incident).unwrap();
        assert_eq!(json["number"], serde_json::json!(7));

        for (phase, wire) in [
            (Phase::Open, "open"),
            (Phase::Mitigated, "mitigated"),
            (Phase::Resolved, "resolved"),
            (Phase::MergedAway, "merged_away"),
        ] {
            incident.phase = phase;
            let json = serde_json::to_value(&incident).unwrap();
            assert_eq!(json["phase"], wire);
            let decoded: Incident = serde_json::from_value(json).unwrap();
            assert_eq!(decoded.phase, phase);
        }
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
    fn gaps_b2_acknowledged_event_round_trips_with_and_without_source() {
        for (source, wire_source) in [
            (Some(AckSource::Ui), Some("ui")),
            (Some(AckSource::Api), Some("api")),
            (Some(AckSource::Slack), Some("slack")),
            (Some(AckSource::Teams), Some("teams")),
            (Some(AckSource::Oncall), Some("oncall")),
            (Some(AckSource::Incident), Some("incident")),
            (None, None),
        ] {
            let event = IncidentEvent::acknowledged("user@example.com", source);
            assert!(event.timestamp > 0);
            let wire = serde_json::to_value(&event).unwrap();
            assert_eq!(
                wire["data"].get("source"),
                wire_source.map(serde_json::Value::from).as_ref()
            );
            let decoded: IncidentEvent = serde_json::from_value(wire).unwrap();
            assert!(matches!(
                decoded.event_type,
                IncidentEventType::Acknowledged { user_id, source: decoded_source }
                    if user_id == "user@example.com" && decoded_source == source
            ));
        }
    }

    #[test]
    fn test_incident_event_factory_reopened() {
        let event = IncidentEvent::reopened("user@example.com", "false positive");
        assert!(event.timestamp > 0);
        if let IncidentEventType::Reopened {
            user_id, reason, ..
        } = &event.event_type
        {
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
            IncidentEventType::Resolved { user_id: Some(ref u) } if u == "user@test.com"
        ));
    }

    #[test]
    fn test_incident_event_factory_resolved_without_user() {
        let event = IncidentEvent::resolved(None);
        assert!(matches!(
            event.event_type,
            IncidentEventType::Resolved { user_id: None }
        ));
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
            severity: Some("P2".to_owned()),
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
        };

        let json = serde_json::to_value(&alert).unwrap();
        assert_eq!(json["alert_kind"], "external");
        assert_eq!(json["severity"], "P2");
        assert_eq!(json["source_url"], "https://example.com/alert/1");
        assert_eq!(json["detected_source"], "pagerduty");
        assert_eq!(json["annotations"]["description"], "p99 disk latency > 2s");

        let round_tripped: IncidentAlert = serde_json::from_value(json).unwrap();
        assert_eq!(round_tripped.alert_kind, AlertKind::External);
        assert_eq!(round_tripped.severity, alert.severity);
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
        assert!(json.get("severity").is_none());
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
    fn test_a_comms_assignment_carries_its_role_and_an_old_one_reads_as_the_lead() {
        let comms = IncidentEvent::comms_owner_changed(None, Some("c@acme.io".into()), "u");
        let v = serde_json::to_value(&comms).unwrap();
        assert_eq!(v["data"]["role"], "comms");
        let lead = IncidentEvent::assignment_changed(None, Some("a@acme.io".into()), "u");
        let v = serde_json::to_value(&lead).unwrap();
        assert!(v["data"].get("role").is_none());
        let old = serde_json::json!({
            "timestamp": 1, "type": "AssignmentChanged", "data": {"from": null, "to": "a"}
        });
        let event: IncidentEvent = serde_json::from_value(old).unwrap();
        assert!(matches!(
            event.event_type,
            IncidentEventType::AssignmentChanged { role: None, .. }
        ));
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
    fn assignment_via_decodes_legacy_events_and_distinguishes_ack_from_assign() {
        let legacy: IncidentEvent = serde_json::from_value(serde_json::json!({
            "timestamp": 1,
            "type": "AssignmentChanged",
            "data": {"from": null, "to": "ana", "user_id": "ana"}
        }))
        .unwrap();
        assert!(matches!(
            legacy.event_type,
            IncidentEventType::AssignmentChanged { via: None, .. }
        ));
        for (event, expected) in [
            (
                IncidentEvent::assignment_changed(None, Some("ana".into()), "ana"),
                "assign",
            ),
            (
                IncidentEvent::assignment_changed_via_ack(None, Some("ana".into()), "ana"),
                "ack",
            ),
        ] {
            let decoded: IncidentEvent =
                serde_json::from_value(serde_json::to_value(event).unwrap()).unwrap();
            assert!(matches!(decoded.event_type,
                IncidentEventType::AssignmentChanged { via: Some(via), .. } if via == expected));
        }
    }
}
