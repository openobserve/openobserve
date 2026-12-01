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

//! Alert Incident Correlation Service
//!
//! Correlates fired alerts into unified incidents to reduce alert fatigue.

pub mod action_items;
#[cfg(all(test, feature = "enterprise"))]
mod archive_tests;
mod auto_resolve;
#[cfg(feature = "enterprise")]
pub mod brief_impact;
pub mod custom_fields;
#[cfg(feature = "enterprise")]
pub mod declare;
mod duplicates;
#[cfg(feature = "enterprise")]
mod facts;
pub(crate) mod fanout;
pub mod feedback;
mod first_open;
#[cfg(feature = "enterprise")]
pub(crate) mod housekeeping;
#[cfg(feature = "enterprise")]
pub mod insights;
pub mod mitigations;
#[cfg(feature = "enterprise")]
pub mod page_team;
#[cfg(feature = "enterprise")]
pub mod recovery;
#[cfg(feature = "enterprise")]
mod relapse_repage;
pub mod reviews;
pub mod status_page;
#[cfg(feature = "enterprise")]
pub mod status_update;
pub mod v2_fields;
pub mod workflows;

use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    sync::LazyLock,
};

use config::{
    meta::{
        alerts::{
            alert::Alert,
            incidents::{
                AlertEdge, AlertKind, AlertNode, CompositeAlertSummary, CorrelationReason,
                EdgeType, Incident, IncidentAlert, IncidentCorrelationOutcome, IncidentEvent,
                IncidentTopology, IncidentWithAlerts,
            },
        },
        correlation::{FieldAlias, ServiceIdentityConfig},
    },
    utils::json::{Map, Value},
};

pub use self::v2_fields::{mark_opened, update_fields};

/// What `extract_service_name` returns when it finds no service.
///
/// Named because it is a sentinel and not a name. Routing must refuse it: an
/// alert nobody can identify belongs in the unrouted queue, not on the pager of
/// whichever team happens to own this string.
const UNKNOWN_SERVICE: &str = "unknown";
/// The user that automatic runs act and are metered as.
pub(crate) const SYSTEM_USER_EMAIL: &str = "system@openobserve.ai";
/// The `incident_event` of the first notification after a manual reopen.
const FIRED_AFTER_REOPEN_EVENT: &str = "alert_fired_after_reopen";
/// Window behind the alert in which a service-graph edge counts as a dependency.
const INCIDENT_EDGE_RANGE_SECS: i64 = 3600;
/// How many of an alert's latest firings a Firing run after a window looks through for open pages.
const MUTED_RESOLVES_SCANNED: u64 = 10;
/// Pause between two attempts of one incident notification.
#[cfg(feature = "enterprise")]
const INCIDENT_NOTIFY_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);
/// Pause between two attempts of a recovery following its moved firings.
const RECOVERY_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);
/// Most other detections read for a case's tactics; past it the entity is multi-stage anyway.
const MAX_RISK_RELATED_DETECTIONS: usize = 20;
/// AutoObserve paging teams found deleted, so each is warned about once per process.
#[cfg(feature = "enterprise")]
static DELETED_PAGE_TEAMS: LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    LazyLock::new(Default::default);
/// Per-entity case lock, so detections firing in one tick join one case; striped to stay bounded.
static SIEM_CASE_LOCKS: LazyLock<Vec<tokio::sync::Mutex<()>>> =
    LazyLock::new(|| (0..64).map(|_| tokio::sync::Mutex::new(())).collect());
/// The newest finding incidents a cohort's next id is drawn from; racers read the same ones.
#[cfg(feature = "enterprise")]
const COHORT_IDS_SCANNED: u64 = 64;
/// The group values of a finding's incident: which finding, on which stream.
pub const FINDING_KIND_DIMENSION: &str = "autoobserve_finding";
pub const FINDING_STREAM_TYPE_DIMENSION: &str = "stream_type";
pub const FINDING_STREAM_NAME_DIMENSION: &str = "stream_name";
/// Stored in `rca_off_reason` when `O2_INCIDENTS_RCA_ENABLED` (or incidents) is off.
pub const RCA_OFF_DISABLED: &str = "rca_disabled";
/// Stored when AI is off, no agent is set or the licence lacks AI (`rca_agent_available`).
pub const RCA_OFF_AI_UNAVAILABLE: &str = "ai_unavailable";
/// Stored when the org's AI quota refused the run (`trial_quota::precheck_ai_usage`).
pub const RCA_OFF_QUOTA: &str = "quota_exceeded";
/// Stored when the last run is too recent for another (`StartOutcome::CoolingDown`).
pub const RCA_OFF_COOLING_DOWN: &str = "cooling_down";
/// Stored when `start_run`, or the incident read before it, failed.
pub const RCA_OFF_START_FAILED: &str = "start_failed";
/// Turn locks for findings' incident work on a node; one finding always maps to one lock.
#[cfg(feature = "enterprise")]
const FINDING_TURNS: usize = 64;
#[cfg(feature = "enterprise")]
static FINDING_TURN_LOCKS: std::sync::LazyLock<Vec<std::sync::Arc<tokio::sync::Mutex<()>>>> =
    std::sync::LazyLock::new(|| {
        (0..FINDING_TURNS)
            .map(|_| std::sync::Arc::new(tokio::sync::Mutex::new(())))
            .collect()
    });
/// Status turn locks for incidents on a node, as many as the finding turns for the same spread.
const INCIDENT_TURNS: usize = 64;
static INCIDENT_TURN_LOCKS: std::sync::LazyLock<Vec<std::sync::Arc<tokio::sync::Mutex<()>>>> =
    std::sync::LazyLock::new(|| {
        (0..INCIDENT_TURNS)
            .map(|_| std::sync::Arc::new(tokio::sync::Mutex::new(())))
            .collect()
    });
/// Per-entity lock taken before [`SIEM_CASE_LOCKS`], so two detections cannot each open a case.
static SIEM_ENTITY_LOCKS: LazyLock<Vec<tokio::sync::Mutex<()>>> =
    LazyLock::new(|| (0..64).map(|_| tokio::sync::Mutex::new(())).collect());

/// Service Discovery correlation result
struct ServiceDiscoveryResult {
    group_values: HashMap<String, String>,
    key_type: config::meta::alerts::incidents::KeyType,
    /// Empty when the firing names no service and its location holds several.
    service_name: String,
    /// `service_name` is the name of the stream this service was discovered in,
    /// not anything about the service. Fine to show; never route on it.
    service_name_from_stream: bool,
}

/// Result from filtered semantic extraction using distinguish_by groups
struct FilteredSemanticResult {
    group_values: HashMap<String, String>,
    key_type: config::meta::alerts::incidents::KeyType,
}

/// One rendering of an incident notification and the destinations it goes to.
#[cfg(feature = "enterprise")]
struct IncidentSend<'a> {
    ctx: crate::alerts::notifications::NotificationContext,
    dest_names: Vec<String>,
    alert_template: Option<&'a config::meta::destinations::Template>,
}

/// The incident an [`IncidentSend`] announces, as its notification shows it.
#[cfg(feature = "enterprise")]
struct IncidentNotice<'a> {
    org_id: &'a str,
    incident_id: &'a str,
    event: &'a str,
    title: &'a str,
    severity: &'a str,
    service_name: &'a str,
    incident_url: &'a str,
}

/// Identity being correlated into an incident.
///
/// Decouples correlation/incident-creation from the concrete `Alert` type so that
/// non-alert identities (e.g. external alert sources) can be correlated using the
/// same machinery. For the internal alert path this is built from an `Alert`.
#[derive(Debug, Clone)]
pub struct CorrelationSubject<'a> {
    /// internal: `alert.get_unique_key()`; external: `external_alerts.id`
    pub id: String,
    pub name: String,
    pub org_id: String,
    pub kind: config::meta::alerts::incidents::AlertKind,
    pub base_destinations: Vec<String>,
    /// Pre-mapped severity: external events carry their own; internal alerts
    /// carry `alert.priority` mapped through `determine_severity`, when set.
    /// `None` → eval_level default (Critical→P2, Warning→P3).
    pub severity: Option<config::meta::alerts::incidents::IncidentSeverity>,
    /// The evaluated level as a severity; a firing without `severity` is stored at it.
    pub evaluated_severity: Option<config::meta::alerts::incidents::IncidentSeverity>,
    pub title_inputs: Option<super::incident_title::TitleInputs<'a>>,
    /// The firing's labels as stored on its membership row.
    pub labels: Option<String>,
    /// Title for a new incident when no template renders one.
    pub case_title: Option<String>,
    /// Case window (µs): join a recent open case with exactly these values, never an ops incident.
    pub siem_case_window: Option<i64>,
    /// A SIEM detection: the incident it opens or joins is marked a security case.
    pub security_case: bool,
    /// A SIEM backfill firing whose evidence all predates its run's own window.
    pub historical: bool,
    /// Security case only: the firing's evidence span, the case's first and last seen.
    pub case_activity: Option<infra::table::alert_incidents::CaseActivity>,
    /// Security case only: the entity a case growing to several detections is retitled on.
    pub case_entity: Option<o2_enterprise::enterprise::security::cases::Entity>,
    /// A fixed id for a new incident, so two attempts at one finding cannot both open one.
    pub incident_id: Option<String>,
    /// Awaited before each correlation step; the finding path stops there off its turn.
    pub(crate) fence: Option<std::sync::Arc<dyn TurnFence>>,
    /// Security case only: another detection's open P1/P2 case on the same entity to join.
    pub entity_case: Option<String>,
    /// Security case only: the detection firing, as its case timeline names it.
    pub detection: Option<CaseDetection>,
}

impl CorrelationSubject<'_> {
    /// A finding's: its firing lands in one incident only, placed under its alert's row locks.
    fn places_once(&self) -> bool {
        self.incident_id.is_some()
    }

    /// The membership check judges ops alerts only; cases and AutoObserve findings never.
    fn membership_checked(&self) -> bool {
        self.incident_id.is_none()
            && !self.security_case
            && self.siem_case_window.is_none()
            && self.kind != AlertKind::AutoObserve
    }

    fn first_alert<'s>(
        &'s self,
        correlation_reason: &'s str,
    ) -> infra::table::alert_incidents::FirstAlert<'s> {
        infra::table::alert_incidents::FirstAlert {
            alert_id: &self.id,
            alert_name: &self.name,
            alert_kind: self.kind.as_str(),
            correlation_reason,
            labels: self.labels.as_deref(),
            severity: self
                .severity
                .or(self.evaluated_severity)
                .map(config::meta::alerts::incidents::IncidentSeverity::as_str),
        }
    }

    async fn fence_at(&self, step: FenceStep) -> anyhow::Result<()> {
        match &self.fence {
            Some(fence) => fence.before(step).await,
            None => Ok(()),
        }
    }
}

/// A check a caller runs before each correlation step that decides or writes.
#[async_trait::async_trait]
pub(crate) trait TurnFence: Send + Sync + std::fmt::Debug {
    async fn before(&self, step: FenceStep) -> anyhow::Result<()>;
}

/// The steps a [TurnFence] runs before: correlation's, then a status change's follow-ups.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FenceStep {
    Lookup,
    Join,
    Open,
    OncallRecovery,
    StatusEvent,
    Analysis,
    ReviewDraft,
    StatusPublish,
}

impl FenceStep {
    fn doing(self) -> &'static str {
        match self {
            Self::Lookup => "looking up the open incident",
            Self::Join => "joining the incident",
            Self::Open => "opening the incident",
            Self::OncallRecovery => "recovering on-call",
            Self::StatusEvent => "recording the status event",
            Self::Analysis => "stopping or starting the analysis",
            Self::ReviewDraft => "creating the review draft",
            Self::StatusPublish => "publishing the status",
        }
    }
}

/// The detection behind a security firing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaseDetection {
    /// [`o2_enterprise::enterprise::security::cases::detection_key`] of the detection.
    pub key: String,
    pub rule: String,
    /// Sigma level, e.g. `high`.
    pub level: String,
}

/// One event an analyst opens a security case from.
#[derive(Debug, Clone)]
pub struct CaseEvent {
    pub stream: String,
    /// The event's `_timestamp`, in microseconds.
    pub at: i64,
    /// The event's fields; they name the case's host, user or address.
    pub fields: Map<String, Value>,
    /// What the analyst confirmed when opening the case; empty keeps the derived defaults.
    pub opening: EventCaseOpening,
}

/// A new event case's priority, entities and first note, as the analyst set them.
#[derive(Debug, Clone, Default)]
pub struct EventCaseOpening {
    pub severity: Option<config::meta::alerts::incidents::IncidentSeverity>,
    /// Replaces the entity derived from the fields; the first one titles the case.
    pub entities: Vec<o2_enterprise::enterprise::security::cases::Entity>,
    pub note: Option<String>,
}

/// An alert's incident correlation, and why its incident notification missed a destination.
#[derive(Debug, Clone)]
pub struct CorrelatedIncident {
    pub outcome: IncidentCorrelationOutcome,
    /// `None` when every destination was notified, or no notification was due.
    pub notify_error: Option<String>,
    /// Whether a notification was due and had a destination to go to.
    pub notify_attempted: bool,
}

/// A finding to open or join an incident for, as the AutoObserve investigation port hands it over.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindingIncident {
    pub org_id: String,
    /// The trigger's `alert_id`: one per finding, so its open incident is joined, not copied.
    pub subject_id: String,
    pub title: String,
    pub dimensions: HashMap<String, String>,
    pub triggered_at: i64,
    /// The streams its page routes on, as (type, name): itself first, then its compatible peers.
    pub streams: Vec<(String, String)>,
    /// What its page says: the cohort's size when peers were dispatched with it.
    pub page_title: String,
    /// R6': joins the open stop incident of its kind it shares an onset and catalogue dims with.
    pub cohort: bool,
    /// The catalogue dimensions every service writing to its stream agrees on.
    pub dims: HashMap<String, String>,
}

/// What on-call routing did for a new incident: the record that paged, and what failed.
#[cfg(feature = "enterprise")]
pub(crate) struct RoutedIncident {
    pub record: Option<config::meta::oncall::Response>,
    /// Paging or linking the record failed; a record that paged is kept beside the error.
    pub error: Option<anyhow::Error>,
    impacted_error: Option<anyhow::Error>,
}

/// The kv marker of an incident the org's page budget held back, naming the page that used it.
#[cfg(feature = "enterprise")]
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct BudgetedPage {
    pub record_id: String,
    pub pages_per_day: u32,
}

/// How a finding's incident reaches on-call, behind a seam so routing failures can be tested.
#[cfg(feature = "enterprise")]
#[async_trait::async_trait]
pub(crate) trait FindingPager: Send + Sync {
    /// The incident's on-call record, open or closed, if one was ever opened.
    async fn record(
        &self,
        org_id: &str,
        incident_id: &str,
    ) -> anyhow::Result<Option<config::meta::oncall::Response>>;
    async fn route(
        &self,
        org_id: &str,
        incident_id: &str,
        title: &str,
        streams: &[(String, String)],
    ) -> RoutedIncident;
    async fn attach(&self, org_id: &str, record_id: &str, incident_id: &str) -> anyhow::Result<()>;
    /// The org's page budget; a failed read is an error, so the incident retries unheld.
    async fn pages_per_day(&self, org_id: &str) -> anyhow::Result<u32>;
    /// The newest `limit` of the org's AutoObserve incident pages opened after `since` that name a
    /// team, one per incident, newest first.
    async fn pages_since(
        &self,
        org_id: &str,
        since: i64,
        limit: u32,
    ) -> anyhow::Result<Vec<infra::table::oncall_responses::TeamPage>>;
}

/// The production [FindingPager]: on-call routing on the streams' catalogued services, at P2.
#[cfg(feature = "enterprise")]
pub(crate) struct OncallPager;

#[cfg(feature = "enterprise")]
#[async_trait::async_trait]
impl FindingPager for OncallPager {
    async fn record(
        &self,
        org_id: &str,
        incident_id: &str,
    ) -> anyhow::Result<Option<config::meta::oncall::Response>> {
        let latest = infra::table::oncall_responses::history_for_source(
            org_id,
            config::meta::oncall::SubjectType::Incident,
            incident_id,
            1,
        )
        .await?;
        Ok(latest.into_iter().next())
    }

    async fn route(
        &self,
        org_id: &str,
        incident_id: &str,
        title: &str,
        streams: &[(String, String)],
    ) -> RoutedIncident {
        let team = match autoobserve_page_team(org_id).await {
            Ok(team) => team,
            Err(e) => {
                return RoutedIncident {
                    record: None,
                    impacted_error: None,
                    error: Some(e.context(format!(
                        "reading the AutoObserve paging team for {org_id}/{incident_id}"
                    ))),
                };
            }
        };
        let dimensions = o2_enterprise::enterprise::autoobserve::page_routing::cohort_dimensions(
            org_id, streams,
        )
        .await;
        // Firing 1 only: a holder that lost its lease mid-route meets the subject's unique index.
        let started = o2_enterprise::enterprise::oncall::escalation::start_once_for_incident(
            org_id,
            incident_id,
            title,
            config::meta::oncall::DEFAULT_PAGING_PRIORITY,
            team.as_deref(),
            &dimensions,
        )
        .await;
        routed_from(org_id, incident_id, &dimensions, started).await
    }

    async fn attach(&self, org_id: &str, record_id: &str, incident_id: &str) -> anyhow::Result<()> {
        infra::table::oncall_responses::attach_incident(org_id, record_id, incident_id).await?;
        Ok(())
    }

    async fn pages_since(
        &self,
        org_id: &str,
        since: i64,
        limit: u32,
    ) -> anyhow::Result<Vec<infra::table::oncall_responses::TeamPage>> {
        use config::meta::oncall::{SubjectRef, SubjectType};
        use o2_enterprise::enterprise::autoobserve::plugins::stream::page_cohort_max_age_us;

        // A member's settle can route its incident up to a cohort's age after the incident opened.
        let incidents = infra::table::alert_incidents::created_with_alert_kind_since(
            org_id,
            AlertKind::AutoObserve.as_str(),
            since - page_cohort_max_age_us(),
        )
        .await?;
        // `route` opens firing 1 only, so each incident has one exact subject id to look up.
        let subjects: Vec<String> = incidents
            .into_iter()
            .map(|i| SubjectRef::new(SubjectType::Incident, i.id, 1).subject_id())
            .collect();
        // Page order, not incident order: an older incident can be routed after a newer one.
        let pages = infra::table::oncall_responses::team_pages_of(
            org_id,
            SubjectType::Incident,
            &subjects,
            since,
            limit.into(),
        )
        .await?;
        Ok(pages)
    }

    async fn pages_per_day(&self, org_id: &str) -> anyhow::Result<u32> {
        use o2_enterprise::enterprise::autoobserve::{
            marks::TableKvReader, paging_settings::try_paging_settings,
        };

        let settings = try_paging_settings(&TableKvReader, org_id).await?;
        Ok(settings.pages_per_day())
    }
}

/// How an external alert's new incident reaches on-call, behind a seam so routing can be tested.
#[cfg(feature = "enterprise")]
#[async_trait::async_trait]
pub(crate) trait ExternalPager: Send + Sync {
    fn enabled(&self) -> bool;
    async fn route(
        &self,
        org_id: &str,
        incident_id: &str,
        title: &str,
        priority: config::meta::alerts::priority::AlertPriority,
        team: Option<&str>,
        dimensions: &HashMap<String, String>,
    ) -> RoutedIncident;
}

/// The production [ExternalPager]: the on-call routing internal alerts page through.
#[cfg(feature = "enterprise")]
pub(crate) struct OncallExternalPager;

#[cfg(feature = "enterprise")]
#[async_trait::async_trait]
impl ExternalPager for OncallExternalPager {
    fn enabled(&self) -> bool {
        o2_enterprise::enterprise::oncall::is_enabled()
    }

    async fn route(
        &self,
        org_id: &str,
        incident_id: &str,
        title: &str,
        priority: config::meta::alerts::priority::AlertPriority,
        team: Option<&str>,
        dimensions: &HashMap<String, String>,
    ) -> RoutedIncident {
        route_new_incident(org_id, incident_id, title, priority, team, dimensions).await
    }
}

/// Where a finding's incident work takes turns, behind a seam so two nodes can be tested.
#[cfg(feature = "enterprise")]
#[async_trait::async_trait]
pub(crate) trait FindingTurns: Send + Sync {
    async fn take(&self, org_id: &str, subject_id: &str) -> anyhow::Result<FindingTurn>;
}

/// The production [FindingTurns]: the node's stripe, then the cluster lock (none in local mode).
#[cfg(feature = "enterprise")]
pub(crate) struct ClusterTurns;

#[cfg(feature = "enterprise")]
#[async_trait::async_trait]
impl FindingTurns for ClusterTurns {
    async fn take(&self, org_id: &str, subject_id: &str) -> anyhow::Result<FindingTurn> {
        let stripe = finding_turn(subject_id).clone().lock_owned().await;
        let key = finding_lock_key(org_id, subject_id);
        let cluster = infra::dist_lock::lock(&key, 0).await?;
        let lease = LeaseWatch {
            key,
            lost: cluster.as_ref().map(infra::dist_lock::Locker::lost),
        };
        Ok(FindingTurn {
            held: vec![Box::new(stripe) as Box<dyn Send + Sync>],
            cluster,
            fence: std::sync::Arc::new(lease.clone()),
            lease,
        })
    }
}

/// A finding's turn while held: the local locks, and the cluster lock when there is one.
#[cfg(feature = "enterprise")]
pub(crate) struct FindingTurn {
    held: Vec<Box<dyn Send + Sync>>,
    cluster: Option<infra::dist_lock::Locker>,
    lease: LeaseWatch,
    /// Run before each correlation step; the DB fences, not this check, keep the incident single.
    fence: std::sync::Arc<dyn TurnFence>,
}

#[cfg(feature = "enterprise")]
impl FindingTurn {
    /// Fails once the lease is lost, so a step about to page, link or analyse goes no further.
    fn held(&self, step: &str) -> anyhow::Result<()> {
        self.lease.held(step)
    }

    /// A failed release only logs: its keep-alive has stopped, so the cluster lock expires.
    async fn end(self) {
        if let Err(e) = infra::dist_lock::unlock(&self.cluster).await {
            log::error!(
                "[incidents] releasing the finding lock {} failed: {e}",
                self.lease.key
            );
        }
        drop(self.held);
    }
}

/// A turn's cluster lease as any step reads it.
#[derive(Clone, Debug)]
pub(crate) struct LeaseWatch {
    key: String,
    /// Turns `true` once the cluster lock lapsed and another node may hold this turn.
    lost: Option<tokio::sync::watch::Receiver<bool>>,
}

impl LeaseWatch {
    fn held(&self, step: &str) -> anyhow::Result<()> {
        if self.lost.as_ref().is_some_and(|lost| *lost.borrow()) {
            anyhow::bail!(
                "lost the lock {} before {step}; the act retries under a new one",
                self.key
            );
        }
        Ok(())
    }
}

#[async_trait::async_trait]
impl TurnFence for LeaseWatch {
    async fn before(&self, step: FenceStep) -> anyhow::Result<()> {
        self.held(step.doing())
    }
}

/// Where an incident's status changes take turns, behind a seam so a reopen can be raced in tests.
#[async_trait::async_trait]
pub(crate) trait IncidentTurns: Send + Sync {
    async fn take(&self, org_id: &str, incident_id: &str) -> anyhow::Result<IncidentTurn>;
}

/// The production [IncidentTurns]: the node's stripe, then the cluster lock (none in local mode).
pub(crate) struct ClusterIncidentTurns;

#[async_trait::async_trait]
impl IncidentTurns for ClusterIncidentTurns {
    async fn take(&self, org_id: &str, incident_id: &str) -> anyhow::Result<IncidentTurn> {
        let stripe = incident_turn(incident_id).clone().lock_owned().await;
        let key = format!("/incidents/status/{org_id}/{incident_id}");
        let cluster = infra::dist_lock::lock(&key, 0).await?;
        let lease = LeaseWatch {
            key,
            lost: cluster.as_ref().map(infra::dist_lock::Locker::lost),
        };
        Ok(IncidentTurn {
            stripe,
            cluster,
            fence: std::sync::Arc::new(lease),
        })
    }
}

/// An incident's status turn: a status write and its follow-up steps run inside one.
pub(crate) struct IncidentTurn {
    stripe: tokio::sync::OwnedMutexGuard<()>,
    cluster: Option<infra::dist_lock::Locker>,
    /// Run before each follow-up step; a step after a lost lease is left for a retry.
    fence: std::sync::Arc<dyn TurnFence>,
}

impl IncidentTurn {
    /// A failed release only logs: its keep-alive has stopped, so the cluster lock expires.
    async fn end(self) {
        if let Err(e) = infra::dist_lock::unlock(&self.cluster).await {
            log::error!("[incidents] releasing an incident status lock failed: {e}");
        }
        drop(self.stripe);
    }
}

/// What one detection firing's risk reads, loaded once for all of its entity partitions.
#[derive(Default)]
struct RiskScan {
    tuning: std::sync::Arc<o2_enterprise::enterprise::security::tuning::TuningSettings>,
    /// The group values of the org's open cases.
    open_cases: Vec<HashMap<String, String>>,
}

/// Combined correlation result from both Service Discovery and semantic extraction
struct ParallelCorrelationResult {
    service_discovery: Option<ServiceDiscoveryResult>,
    semantic_extraction: Option<FilteredSemanticResult>,
    final_group_values: HashMap<String, String>,
    final_key_type: config::meta::alerts::incidents::KeyType,
    correlation_reason: String,
}

/// What a firing does to the downtime mute of the incident it joins.
#[derive(Debug, PartialEq)]
enum MuteChange<'a> {
    Keep,
    Unmute(&'a str),
    Retarget { from: &'a str, to: &'a str },
}

/// What an automatic start did; `NotStarted(None)` has nothing new to record.
#[cfg(feature = "enterprise")]
#[derive(Debug, PartialEq)]
pub(crate) enum AutoStart {
    Started,
    NotStarted(Option<&'static str>),
}

#[cfg(feature = "enterprise")]
impl AutoStart {
    /// Why no run started, `None` when one did or runs.
    pub(crate) fn off_reason(&self) -> Option<&'static str> {
        match self {
            Self::Started => None,
            Self::NotStarted(reason) => *reason,
        }
    }
}

/// Extract semantic dimensions using configured distinguish_by groups only
/// This replaces the current fallback that uses ALL labels
#[cfg(feature = "enterprise")]
async fn extract_filtered_semantic_dimensions(
    org_id: &str,
    labels: &HashMap<String, String>,
    identity_config: &ServiceIdentityConfig,
    semantic_groups: &[FieldAlias],
) -> Option<FilteredSemanticResult> {
    use config::meta::alerts::incidents::KeyType;

    // No identity sets configured AND service is opted out — nothing to extract.
    // Otherwise fall through: "service" alone is a viable dimension even with zero sets.
    if identity_config.sets.is_empty() && identity_config.service_optional {
        log::debug!(
            "[incidents] ServiceIdentityConfig for org {} has no identity sets and service is optional, semantic extraction skipped",
            org_id
        );
        return None;
    }

    // Collect all distinguish_by group IDs from ALL identity sets (flattened)
    // Don't require a specific set to "match" - extract whatever we can
    let mut all_distinguish_by: Vec<String> = Vec::new();
    for set in &identity_config.sets {
        all_distinguish_by.extend(set.distinguish_by.iter().cloned());
    }
    // "service" is always a correlation dimension unless the org has explicitly
    // opted out via service_optional (same toggle Service Discovery uses to match
    // streams without requiring the service attribute).
    if !identity_config.service_optional {
        all_distinguish_by.push("service".to_string());
    }
    // Remove duplicates and sort for deterministic processing
    all_distinguish_by.sort();
    all_distinguish_by.dedup();

    if all_distinguish_by.is_empty() {
        log::warn!(
            "[incidents] No distinguish_by fields found in any identity sets for org {}",
            org_id
        );
        return None;
    }

    // Extract dimensions by resolving field names through semantic groups
    let mut group_values = HashMap::new();
    for group_id in &all_distinguish_by {
        if let Some(alias_group) = semantic_groups.iter().find(|g| g.id == *group_id) {
            // Find first matching field from this semantic group's aliases
            for field_name in &alias_group.fields {
                if let Some(value) = labels.get(field_name)
                    && !value.is_empty()
                {
                    // Store using the group ID (canonical name), not the original field name
                    group_values.insert(group_id.clone(), value.clone());
                    break; // Take first match from this group
                }
            }
        }
    }

    if group_values.is_empty() {
        log::debug!(
            "[incidents] No dimensions extracted from configured distinguish_by groups for org {}",
            org_id
        );
        return None;
    }

    // Use Secondary key type for semantic extraction (lower priority than Service Discovery)
    let key_type = KeyType::Secondary;

    Some(FilteredSemanticResult {
        group_values,
        key_type,
    })
}

#[cfg(not(feature = "enterprise"))]
async fn extract_filtered_semantic_dimensions(
    _org_id: &str,
    _labels: &HashMap<String, String>,
    _identity_config: &ServiceIdentityConfig,
    _semantic_groups: &[FieldAlias],
) -> Option<FilteredSemanticResult> {
    None
}

/// Execute Service Discovery and semantic extraction in parallel
async fn correlate_parallel(
    org_id: &str,
    labels: &HashMap<String, String>,
    semantic_groups: &[FieldAlias],
) -> ParallelCorrelationResult {
    let identity_config = crate::db::system_settings::get_service_identity_config(org_id).await;
    // Execute both approaches in parallel
    let (sd_result, semantic_result) = tokio::join!(
        query_service_discovery_key(org_id, labels, &identity_config, semantic_groups),
        extract_filtered_semantic_dimensions(org_id, labels, &identity_config, semantic_groups)
    );

    log::debug!(
        "[incidents] Parallel correlation results: service_discovery_success={}, semantic_extraction_success={}",
        sd_result.is_some(),
        semantic_result.is_some()
    );

    // Merge results using priority system
    let (final_group_values, final_key_type, correlation_reason) =
        merge_correlation_results(&sd_result, &semantic_result);

    ParallelCorrelationResult {
        service_discovery: sd_result,
        semantic_extraction: semantic_result,
        final_group_values,
        final_key_type,
        correlation_reason,
    }
}

/// Merge correlation results from Service Discovery and semantic extraction using priority system
fn merge_correlation_results(
    sd_result: &Option<ServiceDiscoveryResult>,
    semantic_result: &Option<FilteredSemanticResult>,
) -> (
    HashMap<String, String>,
    config::meta::alerts::incidents::KeyType,
    String,
) {
    use config::meta::alerts::incidents::KeyType;

    match (sd_result, semantic_result) {
        // Service Discovery success - highest priority
        (Some(sd), _) => {
            log::debug!(
                "[incidents] Using Service Discovery result: service='{}', dimensions={:?}",
                sd.service_name,
                sd.group_values
            );
            (
                sd.group_values.clone(),
                sd.key_type,
                "service_discovery".to_string(),
            )
        }
        // Semantic extraction success - medium priority
        (None, Some(sem)) => {
            log::debug!(
                "[incidents] Using filtered semantic extraction result: dimensions={:?}",
                sem.group_values
            );
            (
                sem.group_values.clone(),
                sem.key_type,
                "semantic_extraction".to_string(),
            )
        }
        // Both failed - fallback to AlertId isolation
        (None, None) => {
            log::debug!(
                "[incidents] Both Service Discovery and semantic extraction failed, using AlertId fallback"
            );
            (
                HashMap::new(),
                KeyType::AlertId,
                "alert_id_fallback".to_string(),
            )
        }
    }
}

/// The service the firing's labels name through the service group's aliases.
fn named_service(
    labels: &HashMap<String, String>,
    semantic_groups: &[FieldAlias],
) -> Option<String> {
    use crate::service_identity::signals::record_services::SERVICE_DIMENSION;
    semantic_groups
        .iter()
        .filter(|group| group.id == SERVICE_DIMENSION)
        .flat_map(|group| group.fields.iter())
        .find_map(|field| labels.get(field).filter(|service| !service.is_empty()))
        .cloned()
}

/// The spans a firing's correlation reads: none once it names its service, which wins anyway.
#[cfg(feature = "enterprise")]
fn firing_spans(
    named: &Option<String>,
) -> crate::service_identity::signals::record_services::Spans {
    use crate::service_identity::signals::record_services::Spans;
    if named.is_some() {
        Spans::Skip
    } else {
        Spans::Recent
    }
}

/// Extract service name from both parallel correlation results
fn extract_service_name_parallel(
    labels: &HashMap<String, String>,
    semantic_groups: &[FieldAlias],
    sd_result: &Option<ServiceDiscoveryResult>,
) -> String {
    // Priority 1: Service Discovery result
    if let Some(sd) = sd_result
        && !sd.service_name.is_empty()
    {
        return sd.service_name.clone();
    }

    // Priority 2: the service the firing's labels name
    if let Some(service) = named_service(labels, semantic_groups) {
        return service;
    }

    // Priority 3: Default fallback
    log::debug!("[incidents] No service name found in labels, using '{UNKNOWN_SERVICE}'");
    UNKNOWN_SERVICE.to_string()
}

/// Collect the union of notification destinations from all alerts correlated to an incident.
///
/// `base_destinations` (the current alert's destinations) are always included.
/// Any additional destinations from other alerts in the incident are appended,
/// deduplicated by name.
#[cfg(feature = "enterprise")]
async fn collect_incident_destinations(
    org_id: &str,
    incident_id: &str,
    base_destinations: &[String],
) -> Vec<String> {
    let incident_alerts = match infra::table::alert_incidents::get_incident_alerts(incident_id)
        .await
    {
        Ok(v) => v,
        Err(e) => {
            log::warn!(
                "[incidents] Failed to fetch alert list for destination merge (incident {org_id}/{incident_id}): {e}"
            );
            return base_destinations.to_vec();
        }
    };

    merge_incident_destinations(org_id, base_destinations, &incident_alerts).await
}

#[cfg(feature = "enterprise")]
async fn merge_incident_destinations(
    org_id: &str,
    base_destinations: &[String],
    incident_alerts: &[infra::table::entity::alert_incident_alerts::Model],
) -> Vec<String> {
    let mut seen: std::collections::HashSet<String> = base_destinations.iter().cloned().collect();
    let mut destinations: Vec<String> = base_destinations.to_vec();

    for ia in incident_alerts {
        if let Some((_folder, other_alert)) =
            crate::db::alerts::alert::get_alert_from_cache(org_id, &ia.alert_id).await
        {
            for dest in &other_alert.destinations {
                if seen.insert(dest.clone()) {
                    destinations.push(dest.clone());
                }
            }
        }
    }

    destinations
}

/// Send an incident notification: `alert`'s own destinations get its rows and template, merged-in
/// ones a rowless context and their own template.
#[cfg(feature = "enterprise")]
#[allow(clippy::too_many_arguments)]
async fn send_incident_notifications(
    alert: &Alert,
    notify_rows: &[Map<String, Value>],
    level: Option<config::meta::alerts::level::AlertLevel>,
    actual_value: Option<f64>,
    incident_id: &str,
    event: &str,
    triggered_at: i64,
    dest_names: &[String],
) -> Option<String> {
    if dest_names.is_empty() {
        return None;
    }
    // The rows are this alert's data; destinations merged in from other alerts never received it.
    let (own, others): (Vec<String>, Vec<String>) = dest_names
        .iter()
        .cloned()
        .partition(|name| alert.destinations.contains(name));
    let alert_template = match alert.template.as_ref().filter(|n| !n.is_empty()) {
        Some(name) => crate::db::alerts::templates::get(&alert.org_id, name)
            .await
            .ok(),
        None => None,
    };

    let mut sends = Vec::with_capacity(2);
    if !own.is_empty() {
        let ctx = crate::alerts::alert::build_send_context(
            alert,
            notify_rows,
            triggered_at,
            None,
            triggered_at,
            level,
            actual_value,
            None,
            None,
            false,
        )
        .await;
        sends.push(IncidentSend {
            ctx,
            dest_names: own,
            alert_template: alert_template.as_ref(),
        });
    }
    if !others.is_empty() {
        let ctx = crate::alerts::alert::build_send_context(
            alert,
            &[],
            triggered_at,
            None,
            triggered_at,
            level,
            None,
            None,
            None,
            false,
        )
        .await;
        sends.push(IncidentSend {
            ctx,
            dest_names: others,
            alert_template: None,
        });
    }
    send_incident_notifications_inner(&alert.org_id, incident_id, event, sends).await
}

/// Render the incident into each send's context and deliver it through each destination's template.
#[cfg(feature = "enterprise")]
async fn send_incident_notifications_inner(
    org_id: &str,
    incident_id: &str,
    event: &str,
    sends: Vec<IncidentSend<'_>>,
) -> Option<String> {
    send_incident_notices(org_id, incident_id, event, None, sends).await
}

/// [`send_incident_notifications_inner`] with a notice's own sentence as the subject.
#[cfg(feature = "enterprise")]
async fn send_incident_notices(
    org_id: &str,
    incident_id: &str,
    event: &str,
    message: Option<String>,
    sends: Vec<IncidentSend<'_>>,
) -> Option<String> {
    if sends.iter().all(|send| send.dest_names.is_empty()) {
        return None;
    }

    // Load incident to get severity, title and service_name.
    let (severity, title, service_name) =
        match infra::table::alert_incidents::get(org_id, incident_id).await {
            Ok(Some(model)) => {
                let gv: std::collections::HashMap<String, String> =
                    serde_json::from_value(model.group_values).unwrap_or_default();
                let svc = gv
                    .get("service_name")
                    .or_else(|| gv.get("service"))
                    .cloned()
                    .unwrap_or_default();
                let title_str = model.title.unwrap_or_default();
                (model.severity, title_str, svc)
            }
            _ => ("P3".to_string(), String::new(), String::new()),
        };

    let cfg = config::get_config();
    let incident_url = incident_page_url(
        &cfg.common.web_url,
        &cfg.common.base_uri,
        org_id,
        incident_id,
    );
    let subject = notice_subject(message, event, &title);
    let notice = IncidentNotice {
        org_id,
        incident_id,
        event,
        title: &title,
        severity: &severity,
        service_name: &service_name,
        incident_url: &incident_url,
    };

    let mut success_parts: Vec<String> = Vec::new();
    let mut err_parts: Vec<String> = Vec::new();

    for mut send in sends {
        apply_incident_to_context(&mut send.ctx, &notice);
        let explicit: Vec<_> = send.alert_template.into_iter().cloned().collect();
        for dest_name in &send.dest_names {
            match notify_incident_destination(org_id, dest_name, &explicit, &subject, &mut send.ctx)
                .await
            {
                Ok(sent) => success_parts.push(format!("{dest_name}: {}", sent.response)),
                Err(e) => {
                    log::error!(
                        "[incidents] Failed to notify {dest_name} for incident {org_id}/{incident_id}: {e}"
                    );
                    err_parts.push(format!("{dest_name}: {e}"));
                }
            }
        }
    }

    if err_parts.is_empty() {
        log::info!(
            "[incidents] Notification sent for incident {incident_id} ({event}): {}",
            success_parts.join("; ")
        );
        None
    } else {
        let error = err_parts.join("; ");
        log::error!(
            "[incidents] Notification partially failed for incident {org_id}/{incident_id} ({event}): {error}"
        );
        Some(error)
    }
}

/// The caller's sentence, never a context attribute an alert author can name.
#[cfg(feature = "enterprise")]
fn notice_subject(message: Option<String>, event: &str, title: &str) -> String {
    message.unwrap_or_else(|| format!("[{event}] {title}"))
}

/// Retries a temporary failure in place: later firings join as repeats and never re-send it.
#[cfg(feature = "enterprise")]
async fn notify_incident_destination(
    org_id: &str,
    dest_name: &str,
    explicit: &[config::meta::destinations::Template],
    subject: &str,
    ctx: &mut crate::alerts::notifications::NotificationContext,
) -> Result<
    crate::alerts::notifications::notify::SendOutcome,
    crate::alerts::notifications::notify::NotifyError,
> {
    let attempts = infra::scheduler::get_scheduler_max_retries();
    let mut attempt = 1;
    loop {
        match crate::alerts::notifications::notify::notify(
            org_id,
            dest_name,
            explicit,
            Some(subject),
            ctx,
        )
        .await
        {
            Err(error) if retries_incident_notify(&error, attempt, attempts) => {
                log::warn!(
                    "[incidents] notify {dest_name} failed for {org_id}, attempt {attempt}/{attempts}: {error}"
                );
                attempt += 1;
                tokio::time::sleep(INCIDENT_NOTIFY_RETRY_DELAY).await;
            }
            result => return result,
        }
    }
}

/// Whether a failed incident send is tried again; a refusal that cannot pass is not.
#[cfg(feature = "enterprise")]
fn retries_incident_notify(
    error: &crate::alerts::notifications::notify::NotifyError,
    attempt: i32,
    attempts: i32,
) -> bool {
    error.is_retryable() && attempt < attempts
}

/// The incident drawer; the app routes it at `/web/incidents/:id`.
#[cfg(feature = "enterprise")]
pub(crate) fn incident_page_url(
    web_url: &str,
    base_uri: &str,
    org_id: &str,
    incident_id: &str,
) -> String {
    format!("{web_url}{base_uri}/web/incidents/{incident_id}?org_identifier={org_id}")
}

/// Point `ctx` at the incident: its link, and the `incident_*` template variables.
#[cfg(feature = "enterprise")]
#[allow(clippy::too_many_arguments)]
fn apply_incident_to_context(
    ctx: &mut crate::alerts::notifications::NotificationContext,
    notice: &IncidentNotice<'_>,
) {
    let IncidentNotice {
        org_id,
        incident_id,
        event,
        title,
        severity,
        service_name,
        incident_url,
    } = *notice;
    // The source alert's page is the object button; the incident page replaces its data link.
    let cfg = config::get_config();
    ctx.alert_detail_url = crate::alerts::notifications::context::alert_detail_url(
        &cfg.common.web_url,
        &cfg.common.base_uri,
        org_id,
        &ctx.alert_id,
    );
    ctx.alert_detail_label = if ctx.alert_detail_url.is_empty() {
        String::new()
    } else {
        "Open alert".to_string()
    };
    ctx.alert_url = incident_url.to_string();
    ctx.alert_url_label = "Open incident".to_string();
    ctx.incident_id = incident_id.to_string();
    ctx.kind = config::meta::alerts::notification_kind::NotificationKind::Incident;
    ctx.event = config::meta::alerts::notification_kind::NotificationEvent::Firing;
    ctx.episode_id = Some(incident_id.to_string());
    // Level, the dot and show_when follow the incident severity, as an on-call priority does.
    ctx.alert_level = severity.to_string();
    // P4 is informational, so it gets no level rather than a warning dot.
    ctx.level = match severity {
        "P1" | "P2" => Some(config::meta::alerts::level::AlertLevel::Critical),
        "P3" => Some(config::meta::alerts::level::AlertLevel::Warning),
        _ => None,
    };
    ctx.context_attributes.extend(
        [
            ("incident_id", incident_id),
            ("incident_title", title),
            ("incident_event", event),
            ("incident_severity", severity),
            ("incident_service", service_name),
            ("incident_url", incident_url),
        ]
        .map(|(key, value)| (key.to_string(), value.to_string())),
    );
}

/// Notification context for an incident subject with no alert behind it.
#[cfg(feature = "enterprise")]
async fn subject_notification_context(
    org_id: &str,
    subject_name: &str,
    triggered_at: i64,
) -> crate::alerts::notifications::NotificationContext {
    crate::alerts::notifications::NotificationContext {
        org_name: org_display_name(org_id).await,
        alert_name: subject_name.to_string(),
        alert_status: crate::alerts::notifications::STATUS_FIRING.to_string(),
        alert_start_time: String::from("N/A"),
        alert_end_time: String::from("N/A"),
        alert_start_time_millis: String::from("N/A"),
        alert_end_time_millis: String::from("N/A"),
        alert_trigger_time: triggered_at,
        alert_trigger_time_str: crate::alerts::alert::format_alert_time(triggered_at),
        ..Default::default()
    }
}

#[cfg(feature = "enterprise")]
async fn org_display_name(org_id: &str) -> String {
    crate::common::infra::config::ORGANIZATIONS
        .read()
        .await
        .get(org_id)
        .map_or_else(|| org_id.to_string(), |org| org.name.clone())
}

/// Send a notification for an incident severity change to all correlated alert destinations.
#[cfg(feature = "enterprise")]
async fn send_incident_severity_notification(org_id: &str, incident_id: &str) {
    let incident_alerts = match infra::table::alert_incidents::get_incident_alerts(incident_id)
        .await
    {
        Ok(v) => v,
        Err(e) => {
            log::warn!(
                "[incidents] Failed to load alerts for severity notification (incident {org_id}/{incident_id}): {e}"
            );
            return;
        }
    };

    let first_alert_id = match incident_alerts.first() {
        Some(ia) => ia.alert_id.as_str(),
        None => {
            log::debug!(
                "[incidents] No alerts in incident {incident_id}, skipping severity notification"
            );
            return;
        }
    };

    let Some((_folder, first_alert)) =
        crate::db::alerts::alert::get_alert_from_cache(org_id, first_alert_id).await
    else {
        log::debug!(
            "[incidents] Alert {first_alert_id} not in cache, skipping severity notification for {incident_id}"
        );
        return;
    };

    let merged_destinations =
        collect_incident_destinations(org_id, incident_id, &first_alert.destinations).await;

    send_incident_notifications(
        &first_alert,
        &[],
        None,
        None,
        incident_id,
        "severity_changed",
        chrono::Utc::now().timestamp_micros(),
        &merged_destinations,
    )
    .await;
}

pub fn install_activity_fanout() {
    fanout::install();
}

/// Whether the operator switched incident correlation on and the license grants it.
#[cfg(feature = "enterprise")]
pub fn incidents_enabled() -> bool {
    o2_enterprise::enterprise::common::config::get_config()
        .incidents
        .enabled
        && o2_enterprise::enterprise::license::check_features(&[
            config::meta::feature::Feature::Incidents,
        ])
}

/// Whether O2's agent may answer an analysis: operator switch, agent target and assistant license.
#[cfg(feature = "enterprise")]
pub fn rca_agent_available() -> bool {
    let cfg = o2_enterprise::enterprise::common::config::get_config();
    cfg.ai.enabled
        && cfg.ai.has_agent_target()
        && o2_enterprise::enterprise::license::check_features(&[
            config::meta::feature::Feature::AiAssistant,
        ])
}

/// Correlate an alert to an incident, and send a notification if appropriate.
///
/// This is the main entry point for incident correlation in the alert execution flow.
/// Called instead of direct notification for `creates_incident=true` alerts.
///
/// Notification behaviour:
/// - `NewIncidentCreated` → sends incident notification to merged destinations of all correlated
///   alerts.
/// - `NewAlertTypeJoined` → same as above (new alert type joining is an escalation signal).
/// - `ExistingAlertRepeated` → notification suppressed (same alert type already in incident).
/// - `FiredAfterReopen` → sends once: the first repeat after a manual reopen.
/// - A failed send is returned in `CorrelatedIncident::notify_error` for the caller to record.
///
/// When `notify_rows` is empty the function still correlates but sends no notification.
/// Pass an empty slice from manual test-trigger paths that send their own notification.
///
/// Correlation priority:
/// 1. Service Discovery — uses labels matched by service_streams to identify service
/// 2. Manual extraction — extracts semantic dimensions from alert labels
#[allow(clippy::too_many_arguments)]
pub async fn correlate_alert_to_incident(
    alert: &Alert,
    result_row: &Map<String, Value>,
    notify_rows: &[Map<String, Value>],
    triggered_at: i64,
    // T-8: the evaluated level drives new-incident severity (Critical → P2,
    // Warning → P3). None (manual triggers, single-level alerts) keeps the
    // enterprise default.
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    // The exact evaluated observation, so `{alert_count}` is not capped at the sampled rows.
    actual_value: Option<f64>,
    downtime: Option<&config::meta::downtimes::ActiveDowntime>,
    // Where a backfill run's own window starts; `None` outside a backfill.
    history_before: Option<i64>,
) -> Result<Option<CorrelatedIncident>, anyhow::Error> {
    use o2_enterprise::enterprise::security::{cases, detection};

    let siem = detection::is_siem(alert.context_attributes.as_ref());
    let role = cases::EntityRole::of_attributes(alert.context_attributes.as_ref());
    let group_by = detection::group_by(alert.context_attributes.as_ref());
    let scan = if siem {
        load_risk_scan(&alert.org_id).await
    } else {
        RiskScan::default()
    };
    if !siem || notify_rows.is_empty() {
        let historical = siem
            && history_before.is_some_and(|cutoff| {
                detection::predates(std::slice::from_ref(result_row), cutoff)
            });
        return correlate_rows(
            alert,
            result_row,
            notify_rows,
            siem.then(|| cases::keyed_entity(result_row, role, &group_by))
                .flatten(),
            triggered_at,
            eval_level,
            actual_value,
            downtime,
            historical,
            &scan,
        )
        .await;
    }
    let group_window = db::organization::read_org_setting(&alert.org_id, |s| s.security_cases)
        .await
        .unwrap_or_else(|e| {
            log::warn!(
                "[SECURITY] case settings of org {} unreadable, using defaults: {e}",
                alert.org_id
            );
            Default::default()
        })
        .group_window_micros();
    // One case per entity and window, so old and current evidence never share a case.
    let mut merged: Option<CorrelatedIncident> = None;
    for part in cases::case_partitions(notify_rows, role, &group_by, group_window, history_before) {
        let Some(first_row) = part.rows.first() else {
            continue;
        };
        let correlated = correlate_rows(
            alert,
            first_row,
            &part.rows,
            part.entity,
            triggered_at,
            eval_level,
            actual_value,
            downtime,
            part.historical,
            &scan,
        )
        .await?;
        merged = merge_correlations(merged, correlated);
    }
    Ok(merged)
}

/// The first partition's incident, with every partition's notification outcome.
fn merge_correlations(
    merged: Option<CorrelatedIncident>,
    next: Option<CorrelatedIncident>,
) -> Option<CorrelatedIncident> {
    match (merged, next) {
        (Some(first), Some(next)) => Some(CorrelatedIncident {
            notify_error: match (first.notify_error, next.notify_error) {
                (Some(a), Some(b)) => Some(format!("{a}; {b}")),
                (a, b) => a.or(b),
            },
            notify_attempted: first.notify_attempted || next.notify_attempted,
            outcome: first.outcome,
        }),
        (first, next) => first.or(next),
    }
}

/// The org's tuning and open cases, read once per firing however many partitions it has.
async fn load_risk_scan(org_id: &str) -> RiskScan {
    let tuning = db::organization::read_org_setting(org_id, |s| s.security_tuning.shared())
        .await
        .unwrap_or_else(|e| {
            log::warn!(
                "[SECURITY] security tuning of org {org_id} unreadable, using defaults: {e}"
            );
            Default::default()
        });
    let open_cases = match infra::table::alert_incidents::find_correlation_candidates(
        org_id,
        infra::table::alert_incidents::CaseFilter::OnlyCases,
    )
    .await
    {
        Ok(candidates) => candidates
            .into_iter()
            .filter_map(|c| serde_json::from_value::<HashMap<String, String>>(c.group_values).ok())
            .collect(),
        Err(e) => {
            log::error!("[incidents] could not read the open cases of {org_id}: {e}");
            Vec::new()
        }
    };
    RiskScan { tuning, open_cases }
}

/// The other detections with an open case on `entity`, at most [`MAX_RISK_RELATED_DETECTIONS`].
fn related_detections(
    open_cases: &[HashMap<String, String>],
    entity: &o2_enterprise::enterprise::security::cases::Entity,
    own_id: &str,
) -> Vec<String> {
    use o2_enterprise::enterprise::security::cases;

    let mut related: Vec<String> = Vec::new();
    for dims in open_cases {
        if dims.get(entity.key) != Some(&entity.value) {
            continue;
        }
        if let Some(other) = dims.get(cases::DETECTION_KEY)
            && other != own_id
            && !related.contains(other)
            && related.len() + 1 < MAX_RISK_RELATED_DETECTIONS
        {
            related.push(other.clone());
        }
    }
    related
}

/// What raises a detection's case above its rule level: the entity, the evidence, its other cases.
async fn siem_case_risk(
    alert: &Alert,
    entity: Option<&o2_enterprise::enterprise::security::cases::Entity>,
    evidence: &[Map<String, Value>],
    scan: &RiskScan,
) -> o2_enterprise::enterprise::security::risk::RiskInputs {
    use o2_enterprise::enterprise::security::{cases, risk};

    let own_id = cases::detection_key(alert.context_attributes.as_ref(), &alert.get_unique_key());
    let tactics_of = |attrs: Option<&hashbrown::HashMap<String, String>>| -> Vec<String> {
        attrs
            .and_then(|a| a.get("mitre_tactics"))
            .map(|t| {
                t.split(',')
                    .map(|v| v.trim().to_ascii_lowercase())
                    .filter(|v| !v.is_empty())
                    .collect()
            })
            .unwrap_or_default()
    };
    let mut detections = std::collections::HashSet::from([own_id.clone()]);
    let mut tactics: std::collections::HashSet<String> =
        tactics_of(alert.context_attributes.as_ref())
            .into_iter()
            .collect();
    if let Some(entity) = entity {
        for other in related_detections(&scan.open_cases, entity, &own_id) {
            if let Some((_, stored)) =
                crate::db::alerts::alert::get_alert_from_cache(&alert.org_id, &other).await
            {
                tactics.extend(tactics_of(stored.context_attributes.as_ref()));
            }
            detections.insert(other);
        }
    }
    let sql = alert.query_condition.sql.as_deref().unwrap_or_default();
    risk::RiskInputs {
        privileged_entity: entity.is_some_and(|e| risk::privileged_entity(e, &scan.tuning)),
        privileged_grant_external: risk::privileged_grant_external(evidence, &scan.tuning),
        related_detections: detections.len(),
        related_tactics: tactics.len(),
        intel_match: risk::reads_intel(sql),
    }
}

/// `entity` is the security case's grouping entity; the overflow partition passes `None`.
#[allow(clippy::too_many_arguments)]
async fn correlate_rows(
    alert: &Alert,
    result_row: &Map<String, Value>,
    notify_rows: &[Map<String, Value>],
    entity: Option<o2_enterprise::enterprise::security::cases::Entity>,
    triggered_at: i64,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    actual_value: Option<f64>,
    downtime: Option<&config::meta::downtimes::ActiveDowntime>,
    historical: bool,
    scan: &RiskScan,
) -> Result<Option<CorrelatedIncident>, anyhow::Error> {
    let mut labels = labels_from_row(result_row);
    let semantic_groups =
        crate::db::system_settings::get_semantic_field_groups(&alert.org_id).await;

    // Enrich with alert condition dimensions (deterministic baseline)
    // Handles SQL WHERE, GUI conditions, and PromQL label matchers
    #[cfg(feature = "enterprise")]
    {
        let condition_dims =
            o2_enterprise::enterprise::alerts::sql_parser::extract_dimensions_from_alert_conditions(
                &alert.query_condition,
                &semantic_groups,
            );

        if !condition_dims.is_empty() {
            let before_count = labels.len();
            for (field_name, value) in condition_dims {
                labels.entry(field_name).or_insert(value);
            }
            let after_count = labels.len();

            if after_count > before_count {
                log::info!(
                    "[incidents] Enriched alert '{}' with {} dimensions from alert conditions",
                    alert.name,
                    after_count - before_count
                );
            }
        }
    }

    log::debug!(
        "[incidents] Alert {} labels after condition enrichment: {:?}",
        alert.name,
        labels
    );

    // Execute Service Discovery and semantic extraction in parallel (non-blocking)
    let parallel_result = correlate_parallel(&alert.org_id, &labels, &semantic_groups).await;

    let mut group_values = parallel_result.final_group_values;
    let mut key_type = parallel_result.final_key_type;
    let mut correlation_reason = parallel_result.correlation_reason;
    let siem =
        o2_enterprise::enterprise::security::detection::is_siem(alert.context_attributes.as_ref());
    let mut siem_case_window = None;
    let mut case_title = None;
    let mut case_activity = None;
    let mut case_entity = None;
    let mut entity_case = None;
    let mut listed_entity = None;
    let mut entity_guard = None;
    let mut detection = None;
    // B-29: a P1 alert must open a P1 incident, not the eval_level default.
    // `alert.priority` is the operator's stated urgency, so when it's set it
    // wins over the Critical/Warning->P2/P3 fallback in `create_new_incident`
    // — otherwise the incident dashboard's severity tiles silently undercount
    // P1s for every alert that only defines a Critical tier.
    let mut severity = alert
        .priority
        .and_then(|p| {
            o2_enterprise::enterprise::alerts::incidents::determine_severity(Some(p.as_str()))
                .parse()
                .ok()
        })
        .or_else(|| {
            siem.then(|| alert.context_attributes.as_ref()?.get("sigma_level"))
                .flatten()
                .and_then(|level| o2_enterprise::enterprise::security::cases::sigma_severity(level))
        });
    if siem {
        use o2_enterprise::enterprise::security::{cases, risk};
        let settings = db::organization::read_org_setting(&alert.org_id, |s| s.security_cases)
            .await
            .unwrap_or_else(|e| {
                log::warn!(
                    "[SECURITY] case settings of org {} unreadable, using defaults: {e}",
                    alert.org_id
                );
                Default::default()
            });
        let entity = settings.group_window_micros().and(entity);
        let evidence = if notify_rows.is_empty() {
            std::slice::from_ref(result_row)
        } else {
            notify_rows
        };
        let inputs = siem_case_risk(alert, entity.as_ref(), evidence, scan).await;
        let raised = risk::risk_priority(severity, &inputs);
        if raised != severity {
            log::info!(
                "[incidents] detection '{}' raised to {raised:?}: {}",
                alert.name,
                inputs.reasons().join(", ")
            );
        }
        severity = raised;
        let (first_event_at, last_event_at) =
            cases::event_span(evidence).unwrap_or((triggered_at, triggered_at));
        if let (Some(entity), Some(window)) = (entity.as_ref(), settings.group_window_micros()) {
            entity_guard = Some(siem_entity_lock(&alert.org_id, entity).lock().await);
            let urgent = matches!(
                severity,
                Some(
                    config::meta::alerts::incidents::IncidentSeverity::P1
                        | config::meta::alerts::incidents::IncidentSeverity::P2
                )
            );
            entity_case = find_entity_case(
                &alert.org_id,
                entity,
                (first_event_at, last_event_at),
                window,
                urgent,
            )
            .await?;
        }
        // Low-priority noise rolls up per detection, so only risky firings get an entity's case.
        let rolls_up = entity_case.is_none() && settings.rolls_up(severity);
        let (entity, rolled) = if rolls_up {
            (None, entity)
        } else {
            (entity, None)
        };
        listed_entity = rolled;
        let rule_title = alert
            .context_attributes
            .as_ref()
            .and_then(|attrs| attrs.get("sigma_title"))
            .filter(|t| !t.trim().is_empty())
            .cloned()
            .unwrap_or_else(|| alert.name.clone());
        case_title = Some(cases::case_title(&rule_title, entity.as_ref()));
        detection = Some(CaseDetection {
            key: cases::detection_key(alert.context_attributes.as_ref(), &alert.get_unique_key()),
            rule: rule_title,
            level: alert
                .context_attributes
                .as_ref()
                .and_then(|attrs| attrs.get("sigma_level"))
                .map(|l| l.trim().to_ascii_lowercase())
                .unwrap_or_default(),
        });
        // Ops dimensions never reach a security case: it groups only on its detection and entity.
        group_values = entity
            .as_ref()
            .map(|e| {
                e.detection_group_values(&cases::detection_key(
                    alert.context_attributes.as_ref(),
                    &alert.get_unique_key(),
                ))
            })
            .unwrap_or_default();
        if entity.is_some() {
            key_type = config::meta::alerts::incidents::KeyType::Primary;
            correlation_reason = cases::ENTITY_REASON.to_string();
        }
        siem_case_window = settings.group_window_micros();
        case_activity = Some(infra::table::alert_incidents::CaseActivity {
            first_event_at,
            last_event_at,
            historical,
        });
        case_entity = entity;
    }

    // Extract service name using both results
    let service_name = extract_service_name_parallel(
        &labels,
        &semantic_groups,
        &parallel_result.service_discovery,
    );

    // If group_values is empty, isolate by alert_id to prevent incorrect grouping
    use config::meta::alerts::incidents::KeyType;
    if group_values.is_empty() {
        key_type = KeyType::AlertId;
        log::warn!(
            "[incidents] Alert {}/{} has no group_values - isolated by alert_id",
            alert.org_id,
            alert.name
        );
    }

    // Enhanced logging for correlation decisions
    log::info!(
        "[incidents] Alert '{}' correlation result: reason={}, key_type={:?}, dimensions={:?}, service_discovery_success={}, semantic_extraction_success={}",
        alert.name,
        correlation_reason,
        key_type,
        group_values,
        parallel_result.service_discovery.is_some(),
        parallel_result.semantic_extraction.is_some()
    );

    if let Some(sem_result) = &parallel_result.semantic_extraction {
        log::debug!(
            "[incidents] Semantic extraction for alert '{}': dimensions={:?}",
            alert.name,
            sem_result.group_values
        );
    }

    // Build the correlation subject for the internal alert path.
    let subject = CorrelationSubject {
        id: alert.get_unique_key(),
        name: alert.name.clone(),
        org_id: alert.org_id.to_string(),
        kind: AlertKind::Internal,
        base_destinations: alert.destinations.clone(),
        severity,
        evaluated_severity: eval_level_severity(eval_level),
        title_inputs: Some(super::incident_title::TitleInputs {
            alert,
            result_row,
            notify_rows,
            labels: &labels,
        }),
        labels: config::meta::alerts::incidents::firing_labels_json(
            &config::meta::alerts::incidents::firing_labels(&alert.query_condition, result_row),
        ),
        case_title,
        siem_case_window,
        security_case: siem,
        historical: siem && historical,
        case_activity,
        case_entity,
        incident_id: None,
        fence: None,
        entity_case,
        detection,
    };

    let _entity_guard = entity_guard;
    let _case_guard = match subject.siem_case_window {
        Some(_) => Some(siem_case_lock(&alert.org_id, &group_values).lock().await),
        None => None,
    };
    let correlation = find_or_create_incident(
        &alert.org_id,
        &group_values,
        key_type,
        &subject,
        triggered_at,
        &correlation_reason,
        &service_name,
        eval_level,
        downtime.map(|d| d.id.as_str()),
    )
    .await?;
    let outcome = correlation.outcome;
    if let Some(entity) = listed_entity.as_ref() {
        list_case_entity(&alert.org_id, outcome.incident_id(), entity).await;
    }
    if let (Some(entity), Some(window), Some(activity)) = (
        subject.case_entity.as_ref(),
        subject.siem_case_window,
        subject.case_activity,
    ) {
        absorb_roll_ups(
            &alert.org_id,
            outcome.incident_id(),
            entity,
            (activity.first_event_at, activity.last_event_at),
            window,
        )
        .await;
    }
    if siem
        && !matches!(
            outcome,
            IncidentCorrelationOutcome::NewIncidentCreated { .. }
        )
        && let Err(e) =
            infra::table::alert_incidents::mark_security_case(&alert.org_id, outcome.incident_id())
                .await
    {
        log::error!(
            "[incidents] could not mark {}/{} a security case: {e}",
            alert.org_id,
            outcome.incident_id()
        );
    }
    // Re-read before paging: a check an earlier join spawned may have moved this alert out.
    if moved_out_since_join(&alert.org_id, &outcome, correlation.created, &subject.id).await {
        return Ok(Some(CorrelatedIncident {
            outcome,
            notify_error: None,
            notify_attempted: false,
        }));
    }
    // D23: a firing joining an acknowledged incident is acknowledged too, so nobody is re-paged.
    if !matches!(
        outcome,
        IncidentCorrelationOutcome::NewIncidentCreated { .. }
    ) && let Some(alert_id) = alert.id.map(|id| id.to_string())
    {
        crate::alerts::ack::join_acked_incident(&alert.org_id, outcome.incident_id(), &alert_id)
            .await;
    }

    // The on-call record routing opened; its team decides L0 for the incident.
    #[cfg(feature = "enterprise")]
    let mut routed_origin: Option<config::meta::oncall::Response> = None;
    // Only on creation: an alert joining an existing incident must not open a second record.
    #[cfg(feature = "enterprise")]
    if let IncidentCorrelationOutcome::NewIncidentCreated {
        incident_id,
        service_name,
    } = &outcome
        && downtime.is_none()
        && o2_enterprise::enterprise::oncall::is_enabled()
    {
        // Single-sourced with `scheduler::handlers`: the row, then the alert's own conditions.
        let mut dimensions = o2_enterprise::enterprise::oncall::routing::dimensions_for_alert(
            &semantic_groups,
            &alert.query_condition,
            result_row,
        );
        // `is_some_and`, not `is_none_or`, or every unidentifiable alert routes on `unknown`.
        let names_a_service = parallel_result
            .service_discovery
            .as_ref()
            .is_some_and(|sd| !sd.service_name_from_stream);
        // Belt and braces: the not-found value is a plain `String` that could reach routing.
        if dimensions.is_empty()
            && names_a_service
            && !service_name.trim().is_empty()
            && service_name != UNKNOWN_SERVICE
        {
            dimensions.insert(
                config::meta::oncall::SERVICE_DIMENSION.to_string(),
                service_name.clone(),
            );
            log::debug!(
                "[incidents] {}/{}: no identity fields in the result row; routing on the \
                 correlated service `{service_name}`",
                alert.org_id,
                alert.name,
            );
        }
        // Single-sourced with the alert path, or `creates_incident` changes how loudly it pages.
        let priority = alert
            .priority
            .unwrap_or(config::meta::oncall::DEFAULT_PAGING_PRIORITY);
        // The stored title, so a templated or reopened incident pages under the name it shows.
        let title = match infra::table::alert_incidents::get(&alert.org_id, incident_id).await {
            Ok(Some(incident)) => incident.title.unwrap_or_else(|| alert.name.clone()),
            _ => alert.name.clone(),
        };
        let routed = route_new_incident(
            &alert.org_id,
            incident_id,
            &title,
            priority,
            alert.oncall_team.as_deref(),
            &dimensions,
        )
        .await;
        if let Some(e) = routed.error {
            log::error!("[incidents] {e:#}");
        }
        routed_origin = routed.record;
    }

    // A new alert is new evidence, so a page whose ladder ran out may page again.
    #[cfg(feature = "enterprise")]
    if let Some(incident_id) = outcome.joined_by_new_alert()
        && downtime.is_none()
        && o2_enterprise::enterprise::oncall::is_enabled()
    {
        page_again_after_new_alert(&alert.org_id, incident_id).await;
    }

    // Starts after routing decides L0; an un-mute keeps an already stored off decision.
    #[cfg(feature = "enterprise")]
    if let IncidentCorrelationOutcome::NewIncidentCreated { incident_id, .. } = &outcome
        && downtime.is_none()
    {
        if correlation.created {
            v2_fields::spawn_onset(alert, incident_id);
            if let Err(e) =
                start_new_incident_rca(&alert.org_id, incident_id, routed_origin.as_ref()).await
            {
                log::error!("[INCIDENTS::RCA] {e:#}");
            }
            crate::autoresolve::triggers::on_incident_created(
                &alert.org_id,
                incident_id,
                &subject.id,
            );
        } else {
            start_unmuted_incident_rca(&alert.org_id, incident_id, routed_origin.as_ref()).await;
        }
    }

    // No notification for the manual-trigger path (no rows), a suppressed firing, or a repeat.
    let mut notify_error = None;
    let mut notify_attempted = false;
    if !notify_rows.is_empty() && downtime.is_none() {
        match &outcome {
            IncidentCorrelationOutcome::NewIncidentCreated { incident_id, .. }
            | IncidentCorrelationOutcome::NewAlertTypeJoined { incident_id, .. }
            | IncidentCorrelationOutcome::SeverityEscalated { incident_id, .. }
            | IncidentCorrelationOutcome::FiredAfterReopen { incident_id, .. } => {
                let event = match &outcome {
                    IncidentCorrelationOutcome::NewIncidentCreated { .. } => "new_incident_created",
                    IncidentCorrelationOutcome::SeverityEscalated { .. } => "severity_escalated",
                    IncidentCorrelationOutcome::FiredAfterReopen { .. } => FIRED_AFTER_REOPEN_EVENT,
                    _ => "new_alert_correlated",
                };
                let merged_destinations =
                    collect_incident_destinations(&alert.org_id, incident_id, &alert.destinations)
                        .await;
                notify_attempted = !merged_destinations.is_empty();
                notify_error = send_incident_notifications(
                    alert,
                    notify_rows,
                    eval_level,
                    actual_value,
                    incident_id,
                    event,
                    triggered_at,
                    &merged_destinations,
                )
                .await;
            }
            IncidentCorrelationOutcome::ExistingAlertRepeated { incident_id, .. } => {
                log::debug!(
                    "[incidents] Suppressing notification for repeated alert type in incident {incident_id}"
                );
            }
        }
    }

    Ok(Some(CorrelatedIncident {
        outcome,
        notify_error,
        notify_attempted,
    }))
}

#[cfg(feature = "enterprise")]
pub async fn open_manual_incident(
    org: &str,
    user: &str,
    request: &config::meta::alerts::incidents::ManualIncidentRequest,
) -> anyhow::Result<(String, bool)> {
    use config::meta::alerts::incidents::{IncidentSeverity, KeyType};
    let service = request.service.trim().to_lowercase();
    let labels = HashMap::from([
        ("service".to_string(), service.clone()),
        ("where".to_string(), request.where_key.clone()),
    ]);
    let semantic_groups = crate::db::system_settings::get_semantic_field_groups(org).await;
    let parallel = correlate_parallel(org, &labels, &semantic_groups).await;
    let service = parallel
        .service_discovery
        .as_ref()
        .map(|result| result.service_name.clone())
        .unwrap_or(service);
    let mut groups = parallel.final_group_values;
    groups.insert("service".into(), service.clone());
    groups.insert("where".into(), request.where_key.clone());
    let subject = CorrelationSubject {
        id: config::meta::service_identity::version_key(
            org,
            &service,
            &request.where_key,
            &request.verdict_key,
        ),
        name: request.title.clone(),
        org_id: org.into(),
        kind: AlertKind::Internal,
        base_destinations: Vec::new(),
        severity: Some(
            request
                .severity
                .parse::<IncidentSeverity>()
                .map_err(anyhow::Error::msg)?,
        ),
        evaluated_severity: None,
        title_inputs: None,
        labels: None,
        case_title: None,
        siem_case_window: None,
        security_case: false,
        historical: false,
        case_activity: None,
        case_entity: None,
        incident_id: None,
        fence: None,
        entity_case: None,
        detection: None,
    };
    let now = config::utils::time::now_micros();
    let Correlation { outcome, .. } = find_or_create_incident(
        org,
        &groups,
        KeyType::Primary,
        &subject,
        now,
        "manual_service_verdict",
        &service,
        None,
        None,
    )
    .await?;
    let id = outcome.incident_id().to_string();
    let created = matches!(
        outcome,
        IncidentCorrelationOutcome::NewIncidentCreated { .. }
    );
    if created {
        infra::table::alert_incidents::update_title(org, &id, &request.title).await?;
        record_routed_owner(org, &id, &groups).await;
    }
    let baseline = if request.baseline_version.is_empty() {
        String::new()
    } else {
        format!(" vs {}", request.baseline_version)
    };
    let body = format!(
        "{}\n\n{} {} in {} ({}){baseline}\n{}",
        request.summary, service, request.version, request.where_key, request.env, request.link
    );
    crate::incidents::append_event(org, &id, IncidentEvent::comment(user, body)).await?;
    if !matches!(
        outcome,
        IncidentCorrelationOutcome::ExistingAlertRepeated { .. }
    ) {
        let destinations = collect_incident_destinations(org, &id, &[]).await;
        let send = IncidentSend {
            ctx: subject_notification_context(org, &request.title, now).await,
            dest_names: destinations,
            alert_template: None,
        };
        send_incident_notifications_inner(
            org,
            &id,
            if created {
                "new_incident_created"
            } else {
                "new_alert_correlated"
            },
            vec![send],
        )
        .await;
    }
    Ok((id, created))
}

/// External-event twin of [`correlate_alert_to_incident`].
///
/// Feeds an externally-ingested alert (from the External Alert Sources feature)
/// through the same incident-correlation machinery as internal alerts. Labels are
/// taken verbatim from the external record — there is no `query_condition` to
/// enrich from, so the condition-dimension enrichment step is skipped.
///
/// `base_destinations` are the integration's configured destinations (for the org
/// default, the default integration's config). Severity is parsed from the
/// external record (falling back to `P3`) rather than resolved by the enterprise
/// default used on the internal path.
///
/// Notification behaviour mirrors the internal path:
/// - `NewIncidentCreated` / `NewAlertTypeJoined` → notify merged destinations.
/// - `ExistingAlertRepeated` → notification suppressed (same subject already in incident).
///
/// The `#[cfg(feature = "cloud")]` AI-credit deduction from the internal path is
/// intentionally NOT replicated here: it is structurally coupled to `&Alert` and
/// P1 external events do not consume incident credits.
///
/// A set `oncall_team` is paged on a new incident instead of the routed team; a join pages no one.
#[cfg(feature = "enterprise")]
pub async fn correlate_external_event(
    org_id: &str,
    external: &infra::table::external_alerts::ExternalAlertRecord,
    base_destinations: Vec<String>,
    oncall_team: Option<&str>,
) -> Result<Option<IncidentCorrelationOutcome>, anyhow::Error> {
    correlate_external_event_with(
        org_id,
        external,
        base_destinations,
        oncall_team,
        &OncallExternalPager,
    )
    .await
}

/// [correlate_external_event] with its paging seam; `oncall_team` wins over routing.
#[cfg(feature = "enterprise")]
async fn correlate_external_event_with(
    org_id: &str,
    external: &infra::table::external_alerts::ExternalAlertRecord,
    base_destinations: Vec<String>,
    oncall_team: Option<&str>,
    pager: &dyn ExternalPager,
) -> Result<Option<IncidentCorrelationOutcome>, anyhow::Error> {
    use config::meta::alerts::incidents::{IncidentSeverity, KeyType};

    // Labels come straight from the external record (no query-condition enrichment).
    let labels: HashMap<String, String> =
        serde_json::from_value(external.labels.clone()).unwrap_or_default();

    log::debug!(
        "[incidents] External event '{}' labels: {:?}",
        external.title,
        labels
    );

    // Same parallel correlation the internal path uses.
    let semantic_groups = crate::db::system_settings::get_semantic_field_groups(org_id).await;
    let parallel_result = correlate_parallel(org_id, &labels, &semantic_groups).await;

    let group_values = parallel_result.final_group_values;
    let mut key_type = parallel_result.final_key_type;
    let correlation_reason = parallel_result.correlation_reason;

    // Extract service name using both results.
    let service_name = extract_service_name_parallel(
        &labels,
        &semantic_groups,
        &parallel_result.service_discovery,
    );

    // If group_values is empty, isolate by subject id to prevent incorrect grouping.
    if group_values.is_empty() {
        key_type = KeyType::AlertId;
        log::warn!(
            "[incidents] External event '{}' has no group_values - isolated by alert_id, org_id: {org_id}",
            external.title
        );
    }

    log::info!(
        "[incidents] External event '{}' correlation result: reason={}, key_type={:?}, dimensions={:?}, service_discovery_success={}, semantic_extraction_success={}",
        external.title,
        correlation_reason,
        key_type,
        group_values,
        parallel_result.service_discovery.is_some(),
        parallel_result.semantic_extraction.is_some()
    );

    // Unparsable is P3, the severity the incident itself gets, so the page matches it.
    let severity = external.severity.parse().unwrap_or(IncidentSeverity::P3);
    // Build the correlation subject for the external path.
    let subject = CorrelationSubject {
        id: external.id.clone(),
        name: external.title.clone(),
        org_id: org_id.to_string(),
        kind: AlertKind::External,
        base_destinations,
        severity: Some(severity),
        evaluated_severity: None,
        title_inputs: None,
        labels: config::meta::alerts::incidents::firing_labels_json(&labels),
        case_title: None,
        siem_case_window: None,
        security_case: false,
        historical: false,
        case_activity: None,
        case_entity: None,
        incident_id: None,
        fence: None,
        entity_case: None,
        detection: None,
    };

    let triggered_at = external.last_seen_at;

    // Find or create incident.
    // An un-mute starts the same way; `rca_off_reason` stays as creation stored it.
    let Correlation { outcome, created } = find_or_create_incident(
        org_id,
        &group_values,
        key_type,
        &subject,
        triggered_at,
        &correlation_reason,
        &service_name,
        None, // external events carry no evaluated alert level
        None,
    )
    .await?;
    if moved_out_since_join(org_id, &outcome, created, &subject.id).await {
        return Ok(Some(outcome));
    }

    // A new external alert is new evidence too, so an unanswered page may page again.
    if let Some(incident_id) = outcome.joined_by_new_alert()
        && o2_enterprise::enterprise::oncall::is_enabled()
    {
        page_again_after_new_alert(org_id, incident_id).await;
    }

    // Only on creation: an alert joining an existing incident must not open a second record.
    if let IncidentCorrelationOutcome::NewIncidentCreated {
        incident_id,
        service_name,
    } = &outcome
    {
        let routed_origin = if pager.enabled() {
            // `is_some_and`, not `is_none_or`, or every unidentifiable alert routes on `unknown`.
            let names_a_service = parallel_result
                .service_discovery
                .as_ref()
                .is_some_and(|sd| !sd.service_name_from_stream);
            let dimensions = external_paging_dimensions(
                &semantic_groups,
                &labels,
                names_a_service.then_some(service_name.as_str()),
            );
            // The stored title, so a templated or reopened incident pages under the name it shows.
            let title = match infra::table::alert_incidents::get(org_id, incident_id).await {
                Ok(Some(incident)) => incident.title.unwrap_or_else(|| external.title.clone()),
                _ => external.title.clone(),
            };
            let routed = pager
                .route(
                    org_id,
                    incident_id,
                    &title,
                    severity.into(),
                    oncall_team,
                    &dimensions,
                )
                .await;
            if let Some(e) = routed.error {
                log::error!("[incidents] {e:#}");
            }
            routed.record
        } else {
            None
        };
        // Starts after routing decides L0; an un-mute keeps an already stored off decision.
        if created {
            if let Err(e) =
                start_new_incident_rca(org_id, incident_id, routed_origin.as_ref()).await
            {
                log::error!("[INCIDENTS::RCA] {e:#}");
            }
        } else {
            start_unmuted_incident_rca(org_id, incident_id, routed_origin.as_ref()).await;
        }
    }

    // Send incident notification unless the outcome is a repeated alert (suppressed
    // by design). External events always carry a single occurrence, so there is no
    // empty-`notify_rows` manual-trigger case to guard against here.
    match &outcome {
        IncidentCorrelationOutcome::NewIncidentCreated { incident_id, .. }
        | IncidentCorrelationOutcome::NewAlertTypeJoined { incident_id, .. }
        | IncidentCorrelationOutcome::SeverityEscalated { incident_id, .. }
        | IncidentCorrelationOutcome::FiredAfterReopen { incident_id, .. } => {
            let event = match &outcome {
                IncidentCorrelationOutcome::NewIncidentCreated { .. } => "new_incident_created",
                IncidentCorrelationOutcome::SeverityEscalated { .. } => "severity_escalated",
                IncidentCorrelationOutcome::FiredAfterReopen { .. } => FIRED_AFTER_REOPEN_EVENT,
                _ => "new_alert_correlated",
            };
            let merged_destinations =
                collect_incident_destinations(org_id, incident_id, &subject.base_destinations)
                    .await;
            let send = IncidentSend {
                ctx: subject_notification_context(org_id, &subject.name, triggered_at).await,
                dest_names: merged_destinations,
                alert_template: None,
            };
            send_incident_notifications_inner(org_id, incident_id, event, vec![send]).await;
        }
        IncidentCorrelationOutcome::ExistingAlertRepeated { incident_id, .. } => {
            log::debug!(
                "[incidents] Suppressing notification for repeated external event in incident {incident_id}"
            );
        }
    }

    Ok(Some(outcome))
}

/// Opens or joins a finding's incident, then makes sure it is paged and its analysis decided.
#[cfg(feature = "enterprise")]
pub async fn open_finding_incident(
    f: &FindingIncident,
) -> Result<IncidentCorrelationOutcome, anyhow::Error> {
    open_finding_incident_with(f, &OncallPager, &ClusterTurns).await
}

/// Write-once: one writer runs under the org's cohort turn, and a rewrite stores the same page.
#[cfg(feature = "enterprise")]
pub(crate) async fn note_budgeted(
    org_id: &str,
    incident_id: &str,
    record_id: &str,
    pages_per_day: u32,
) -> anyhow::Result<()> {
    let marker = BudgetedPage {
        record_id: record_id.to_string(),
        pages_per_day,
    };
    let value = serde_json::to_vec(&marker)?;
    infra::table::kv_store::set(org_id, &budgeted_key(incident_id), &value).await?;
    Ok(())
}

/// Read on the primary, so a retried act sees the marker it wrote and never routes the incident.
#[cfg(feature = "enterprise")]
pub(crate) async fn budgeted_page(
    org_id: &str,
    incident_id: &str,
) -> anyhow::Result<Option<BudgetedPage>> {
    let Some(row) = infra::table::kv_store::get_primary(org_id, &budgeted_key(incident_id)).await?
    else {
        return Ok(None);
    };
    Ok(Some(serde_json::from_slice(&row.value)?))
}

/// Never empty: an open incident with no group values is joined by any later dimensional alert.
pub fn finding_dimensions(
    decision_kind: &str,
    stream_type: &str,
    stream_name: &str,
) -> HashMap<String, String> {
    HashMap::from([
        (
            FINDING_KIND_DIMENSION.to_string(),
            decision_kind.to_string(),
        ),
        (
            FINDING_STREAM_TYPE_DIMENSION.to_string(),
            stream_type.to_string(),
        ),
        (
            FINDING_STREAM_NAME_DIMENSION.to_string(),
            stream_name.to_string(),
        ),
    ])
}

/// One member recovering doesn't end it; acknowledged, assigned and security cases close by hand.
pub async fn resolve_alert_firing(
    event: &config::meta::alerts::recovery::RecoveryEvent,
    muted: bool,
) -> Result<(), anyhow::Error> {
    recover_alert_firing(event, muted, &ClusterIncidentTurns).await
}

/// The finding's firing at `triggered_at` recovered; true only if this call resolved it.
#[cfg(feature = "enterprise")]
pub async fn resolve_finding_firing(
    org_id: &str,
    subject_id: &str,
    triggered_at: i64,
    recovered_at: i64,
) -> Result<bool, anyhow::Error> {
    let turns = &ClusterIncidentTurns;
    let (resolved, repairs) =
        recover_finding_firing(org_id, subject_id, triggered_at, recovered_at, turns).await?;
    finished(resolved, repairs.as_ref())
}

/// The on-call recovery a muted [resolve_alert_firing] skipped, over the recent resolved incidents.
pub async fn recover_muted_resolves(org_id: &str, alert_id: &str) -> Result<(), anyhow::Error> {
    if !o2_enterprise::enterprise::oncall::is_enabled() {
        return Ok(());
    }
    let resolved = infra::table::alert_incidents::resolved_incidents_for_alert(
        org_id,
        alert_id,
        MUTED_RESOLVES_SCANNED,
    )
    .await?;
    let mut records = HashMap::with_capacity(resolved.len());
    for (incident_id, _) in &resolved {
        let held = infra::table::oncall_responses::list_for_incident(org_id, incident_id).await?;
        records.insert(incident_id.clone(), held);
    }
    for (incident_id, episode) in left_open(&resolved, &records) {
        o2_enterprise::enterprise::oncall::escalation::recover_for_resolution(
            org_id,
            incident_id,
            episode,
        )
        .await?;
    }
    Ok(())
}

/// Auto-resolve the open incident containing `external.id` once every `External`-kind alert
/// linked to it is resolved in `external_alerts`.
pub async fn try_auto_resolve_incident_for_external_alert(
    org_id: &str,
    external_alert_id: &str,
) -> Result<(), anyhow::Error> {
    let Some(incident) = infra::table::alert_incidents::find_open_incident_containing_alert(
        org_id,
        external_alert_id,
        infra::table::alert_incidents::CaseFilter::NoCases,
    )
    .await?
    else {
        return Ok(());
    };

    // The other sources are read under the row lock, so a source firing meanwhile keeps it open.
    let turn = ClusterIncidentTurns.take(org_id, &incident.id).await?;
    let cause = infra::table::alert_incidents::CloseCaller::ExternalAlert;
    let fence = turn.fence.as_ref();
    let done = auto_resolve::auto_resolve_guarded(org_id, &incident.id, cause, false, fence).await;
    turn.end().await;
    match done? {
        auto_resolve::AutoResolved::Closed(repairs) => {
            log::info!(
                "[incidents] Auto-resolved incident {}: every contributing external alert resolved",
                incident.id
            );
            let unfinished = repairs.unfinished();
            if !unfinished.is_empty() {
                log::warn!(
                    "[incidents] External close left repairs unfinished for {org_id}/{}: {}",
                    incident.id,
                    unfinished.join(", ")
                );
            }
        }
        auto_resolve::AutoResolved::Kept(reason) => {
            log::debug!("[incidents] Kept incident {} open: {reason}", incident.id)
        }
        auto_resolve::AutoResolved::AlreadyResolved(_) => {}
    }
    Ok(())
}

/// The lock stripe for one org's security case on `group_values`.
fn siem_case_lock(
    org_id: &str,
    group_values: &HashMap<String, String>,
) -> &'static tokio::sync::Mutex<()> {
    let mut dims: Vec<(&String, &String)> = group_values.iter().collect();
    dims.sort();
    let mut hasher = DefaultHasher::new();
    org_id.hash(&mut hasher);
    dims.hash(&mut hasher);
    &SIEM_CASE_LOCKS[(hasher.finish() % SIEM_CASE_LOCKS.len() as u64) as usize]
}

/// The lock stripe for one org's entity, held while a firing picks or opens its case.
fn siem_entity_lock(
    org_id: &str,
    entity: &o2_enterprise::enterprise::security::cases::Entity,
) -> &'static tokio::sync::Mutex<()> {
    let mut hasher = DefaultHasher::new();
    org_id.hash(&mut hasher);
    entity.key.hash(&mut hasher);
    entity.value.hash(&mut hasher);
    &SIEM_ENTITY_LOCKS[(hasher.finish() % SIEM_ENTITY_LOCKS.len() as u64) as usize]
}

/// The open security case with exactly `group_values` active within `window` of `span`.
async fn find_open_siem_case_with<C: sea_orm::ConnectionTrait>(
    client: &C,
    org_id: &str,
    group_values: &HashMap<String, String>,
    span: (i64, i64),
    window: i64,
) -> Result<Option<infra::table::entity::alert_incidents::Model>, anyhow::Error> {
    let mut open = Vec::new();
    for candidate in infra::table::alert_incidents::find_correlation_candidates_with(
        client,
        org_id,
        infra::table::alert_incidents::CaseFilter::OnlyCases,
    )
    .await?
    {
        // Only the exact entity can be this case, so every other candidate stays unread.
        let same_entity =
            &o2_enterprise::enterprise::security::cases::match_key(&candidate.group_values)
                == group_values;
        if same_entity
            && let Some(incident) =
                infra::table::alert_incidents::get_with(client, org_id, &candidate.id).await?
            && incident.status != "resolved"
            && incident.archived_at.is_none()
        {
            open.push(incident);
        }
    }
    Ok(o2_enterprise::enterprise::security::cases::pick_open_case(
        open,
        group_values,
        span,
        window,
    ))
}

/// Another detection's open case on `entity` this firing joins, per `cases::pick_entity_case`.
async fn find_entity_case(
    org_id: &str,
    entity: &o2_enterprise::enterprise::security::cases::Entity,
    span: (i64, i64),
    window: i64,
    urgent: bool,
) -> Result<Option<String>, anyhow::Error> {
    use o2_enterprise::enterprise::security::cases;

    let client = infra::db::get_orm_client_ro().await;
    let mut open = Vec::new();
    for candidate in infra::table::alert_incidents::find_correlation_candidates(
        org_id,
        infra::table::alert_incidents::CaseFilter::OnlyCases,
    )
    .await?
    {
        let dims = cases::match_key(&candidate.group_values);
        if dims.contains_key(cases::DETECTION_KEY)
            && dims.get(entity.key) == Some(&entity.value)
            && let Some(incident) =
                infra::table::alert_incidents::get_with(client, org_id, &candidate.id).await?
        {
            open.push(incident);
        }
    }
    Ok(cases::pick_entity_case(open, entity, span, window, urgent).map(|c| c.id))
}

/// Pulls `entity` out of open roll-ups into its P1/P2 case, so one entity is one case.
async fn absorb_roll_ups(
    org_id: &str,
    case_id: &str,
    entity: &o2_enterprise::enterprise::security::cases::Entity,
    span: (i64, i64),
    window: i64,
) {
    use o2_enterprise::enterprise::security::cases;

    let case = match infra::table::alert_incidents::get(org_id, case_id).await {
        Ok(Some(case))
            if case.status != "resolved" && matches!(case.severity.as_str(), "P1" | "P2") =>
        {
            case
        }
        Ok(_) => return,
        Err(e) => {
            log::error!("[incidents] could not read case {org_id}/{case_id}: {e}");
            return;
        }
    };
    let candidates = match infra::table::alert_incidents::find_correlation_candidates(
        org_id,
        infra::table::alert_incidents::CaseFilter::OnlyCases,
    )
    .await
    {
        Ok(candidates) => candidates,
        Err(e) => {
            log::error!("[incidents] could not read the open cases of {org_id}: {e}");
            return;
        }
    };
    for candidate in candidates {
        if candidate.id == case.id || !cases::rolled_up_listing(&candidate.group_values, entity) {
            continue;
        }
        let roll_up = match infra::table::alert_incidents::get(org_id, &candidate.id).await {
            Ok(Some(roll_up))
                if roll_up.security_case
                    && roll_up.status != "resolved"
                    && cases::within_window(&roll_up, span, window) =>
            {
                roll_up
            }
            Ok(_) => continue,
            Err(e) => {
                log::error!(
                    "[incidents] could not read roll-up {org_id}/{}: {e}",
                    candidate.id
                );
                continue;
            }
        };
        if let Err(e) = absorb_roll_up(org_id, &case, &roll_up, entity).await {
            log::error!(
                "[incidents] could not move {} from roll-up {org_id}/{} into {}: {e}",
                entity.value,
                roll_up.id,
                case.id
            );
        }
    }
}

/// Moves one roll-up's firings on `entity` into `case`; a roll-up left naming nobody closes.
async fn absorb_roll_up(
    org_id: &str,
    case: &infra::table::entity::alert_incidents::Model,
    roll_up: &infra::table::entity::alert_incidents::Model,
    entity: &o2_enterprise::enterprise::security::cases::Entity,
) -> Result<(), anyhow::Error> {
    use o2_enterprise::enterprise::security::cases;

    let only_entity = cases::case_entities(&roll_up.group_values).len() <= 1;
    let links = if only_entity {
        let links = infra::table::alert_incidents::get_incident_alerts(&roll_up.id).await?;
        let closed = infra::table::alert_incidents::merge_cases(
            org_id,
            &case.id,
            std::slice::from_ref(&roll_up.id),
            None,
            infra::table::alert_incidents::SYSTEM_RESOLVER,
        )
        .await?;
        let why = format!(
            "Merged into {}: its only entity, {}, has a higher-priority case",
            case.id, entity.display
        );
        for id in closed {
            for event in [
                IncidentEvent::resolved(None),
                IncidentEvent::verdict(
                    SYSTEM_USER_EMAIL,
                    config::meta::alerts::incidents::CaseVerdict::Duplicate,
                    &why,
                ),
            ] {
                if let Err(e) = infra::table::incident_events::append(org_id, &id, event).await {
                    log::error!(
                        "[incidents] could not record the close of roll-up {org_id}/{id}: {e}"
                    );
                }
            }
        }
        links
    } else {
        infra::table::alert_incidents::absorb_case_firings(
            org_id,
            &case.id,
            &roll_up.id,
            cases::ENTITY_REASON,
            |dims| cases::unlist_entity(dims, entity),
        )
        .await?
    };
    let mut seen = std::collections::HashSet::new();
    for link in links.iter().filter(|l| seen.insert(l.alert_id.clone())) {
        let detection =
            match crate::db::alerts::alert::get_alert_from_cache(org_id, &link.alert_id).await {
                Some((_, alert)) => CaseDetection {
                    key: cases::detection_key(alert.context_attributes.as_ref(), &link.alert_id),
                    rule: alert
                        .context_attributes
                        .as_ref()
                        .and_then(|a| a.get("sigma_title"))
                        .cloned()
                        .unwrap_or_else(|| link.alert_name.clone()),
                    level: alert
                        .context_attributes
                        .as_ref()
                        .and_then(|a| a.get("sigma_level"))
                        .map(|l| l.trim().to_ascii_lowercase())
                        .unwrap_or_default(),
                },
                None => CaseDetection {
                    key: link.alert_id.clone(),
                    rule: link.alert_name.clone(),
                    level: String::new(),
                },
            };
        if cases::joins_another_detection(&case.group_values, &detection.key) {
            record_detection_joined(
                org_id,
                case,
                &link.alert_id,
                &link.alert_name,
                &detection,
                None,
            )
            .await;
        }
    }
    retitle_growing_case(org_id, case, entity).await;
    Ok(())
}

/// Records an entity a rolled-up case absorbed, so analysts and suppressions can name it.
async fn list_case_entity(
    org_id: &str,
    incident_id: &str,
    entity: &o2_enterprise::enterprise::security::cases::Entity,
) {
    if let Err(e) =
        infra::table::alert_incidents::update_group_values(org_id, incident_id, |dims| {
            o2_enterprise::enterprise::security::cases::list_entity(dims, entity)
        })
        .await
    {
        log::error!("[incidents] could not list an entity on case {org_id}/{incident_id}: {e}");
    }
}

/// The open case a detection naming no entity fired into, active within `window` of `span`.
async fn find_open_detection_case_with<C: sea_orm::ConnectionTrait>(
    client: &C,
    org_id: &str,
    alert_id: &str,
    span: (i64, i64),
    window: i64,
) -> Result<Option<infra::table::entity::alert_incidents::Model>, anyhow::Error> {
    let open = infra::table::alert_incidents::find_open_incidents_by_alert_id_with(
        client,
        org_id,
        alert_id,
        infra::table::alert_incidents::CaseFilter::OnlyCases,
    )
    .await?;
    Ok(o2_enterprise::enterprise::security::cases::pick_open_case(
        open,
        &HashMap::new(),
        span,
        window,
    ))
}

/// Links a firing; a security case's span widens to the firing's evidence, not its run time.
async fn link_firing(
    incident_id: &str,
    subject: &CorrelationSubject<'_>,
    triggered_at: i64,
    correlation_reason: &str,
) -> Result<infra::table::alert_incidents::Linked, infra::errors::Error> {
    let alert = subject.first_alert(correlation_reason);
    match subject.case_activity {
        Some(activity) => infra::table::alert_incidents::add_firing_to_case(
            incident_id,
            &alert,
            triggered_at,
            activity,
        )
        .await
        .map(|new_alert_type| infra::table::alert_incidents::Linked::Joined { new_alert_type }),
        None => {
            infra::table::alert_incidents::add_labelled_alert_to_incident(
                incident_id,
                &alert,
                triggered_at,
            )
            .await
        }
    }
}

/// Recounts a case's "N detections on X" title after firings were merged into it.
pub async fn retitle_merged_case(org_id: &str, case_id: &str) {
    let incident = match infra::table::alert_incidents::get(org_id, case_id).await {
        Ok(Some(incident)) => incident,
        Ok(None) => return,
        Err(e) => {
            log::error!("[incidents] could not read merged case {org_id}/{case_id}: {e}");
            return;
        }
    };
    if let Some(entity) = o2_enterprise::enterprise::security::cases::case_key_entity(
        incident.title.as_deref(),
        &incident.group_values,
    ) {
        retitle_growing_case(org_id, &incident, &entity).await;
    }
}

/// Renames a case a second detection joined, unless an analyst already renamed it.
async fn retitle_growing_case(
    org_id: &str,
    incident: &infra::table::entity::alert_incidents::Model,
    entity: &o2_enterprise::enterprise::security::cases::Entity,
) {
    let detections =
        match infra::table::alert_incidents::get_alert_counts(std::slice::from_ref(&incident.id))
            .await
        {
            Ok(counts) => counts.get(&incident.id).map_or(0, |c| c.groups.len()),
            Err(e) => {
                log::error!(
                    "[incidents] could not count detections of case {org_id}/{}: {e}",
                    incident.id
                );
                return;
            }
        };
    let Some(title) = o2_enterprise::enterprise::security::cases::grown_case_title(
        incident.title.as_deref(),
        detections,
        entity,
    ) else {
        return;
    };
    if let Err(e) = infra::table::alert_incidents::update_title(org_id, &incident.id, &title).await
    {
        log::error!(
            "[incidents] could not retitle case {org_id}/{}: {e}",
            incident.id
        );
        return;
    }
    let from = incident.title.clone().unwrap_or_default();
    if let Err(e) = infra::table::incident_events::append(
        org_id,
        &incident.id,
        IncidentEvent::title_changed(from, title, "system@openobserve.ai"),
    )
    .await
    {
        log::error!(
            "[incidents] could not record the retitle of case {org_id}/{}: {e}",
            incident.id
        );
    }
}

/// Notes another detection joining a case, flagging it unread when someone is working it.
async fn record_detection_joined(
    org_id: &str,
    incident: &infra::table::entity::alert_incidents::Model,
    alert_id: &str,
    alert_name: &str,
    detection: &CaseDetection,
    raised: Option<(
        config::meta::alerts::incidents::IncidentSeverity,
        config::meta::alerts::incidents::IncidentSeverity,
    )>,
) {
    if let Err(e) = infra::table::incident_events::append(
        org_id,
        &incident.id,
        IncidentEvent::detection_joined(
            alert_id,
            alert_name,
            &detection.rule,
            &detection.level,
            raised,
        ),
    )
    .await
    {
        log::error!(
            "[incidents] could not record a new detection on case {org_id}/{}: {e}",
            incident.id
        );
    }
    if is_worked_case(incident)
        && let Err(e) = infra::table::alert_incidents::mark_new_detection(
            org_id,
            &incident.id,
            chrono::Utc::now().timestamp_micros(),
        )
        .await
    {
        log::error!(
            "[incidents] could not flag case {org_id}/{} updated: {e}",
            incident.id
        );
    }
}

/// Someone took the case on, so new evidence is news to them.
fn is_worked_case(incident: &infra::table::entity::alert_incidents::Model) -> bool {
    incident.status == "acknowledged"
        || incident
            .assigned_to
            .as_deref()
            .is_some_and(|a| !a.trim().is_empty())
}

/// The scalar columns of a result row, as the labels correlation matches on.
fn labels_from_row(row: &Map<String, Value>) -> HashMap<String, String> {
    row.iter()
        .filter_map(|(k, v)| {
            let value_str = match v {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                _ => return None,
            };
            Some((k.clone(), value_str))
        })
        .collect()
}

/// The service the registry identifies this row as, when it identifies a real
/// service.
///
/// For the alert path, which has no correlation of its own: an alert used to
/// route differently depending on a checkbox about incidents, because only the
/// incident path could reach the registry. `None` when the registry has nothing,
/// or when the name it has is the stream a record arrived in — routing on that
/// is routing on a table name.
#[cfg(feature = "enterprise")]
pub(crate) async fn correlated_service_for_routing(
    org_id: &str,
    row: &Map<String, Value>,
) -> Option<String> {
    let identity_config = crate::db::system_settings::get_service_identity_config(org_id).await;
    let semantic_groups = crate::db::system_settings::get_semantic_field_groups(org_id).await;
    let found = query_service_discovery_key(
        org_id,
        &labels_from_row(row),
        &identity_config,
        &semantic_groups,
    )
    .await?;
    if found.service_name_from_stream || found.service_name.trim().is_empty() {
        return None;
    }
    Some(found.service_name)
}

/// Query Service Discovery for group_values using the correlation API
///
/// Names the service from the firing's own dimensions; returns it for topology enrichment.
async fn query_service_discovery_key(
    org_id: &str,
    labels: &HashMap<String, String>,
    identity_config: &ServiceIdentityConfig,
    semantic_groups: &[FieldAlias],
) -> Option<ServiceDiscoveryResult> {
    #[cfg(feature = "enterprise")]
    {
        use crate::service_identity::signals::record_services::{
            Reader, SERVICE_DIMENSION, correlate_from_source,
        };
        let named = named_service(labels, semantic_groups);
        match correlate_from_source(
            org_id,
            Reader::System,
            labels,
            labels,
            firing_spans(&named),
            identity_config,
            semantic_groups,
        )
        .await
        {
            Ok(Some(response)) => {
                log::debug!(
                    "[incidents] Found service via correlation API: {}, group_values: {:?}",
                    response.service_name,
                    response.matched_dimensions
                );
                let mut group_values = incident_key(&response, identity_config);
                // A service the firing names is its service; correlation only places it.
                let from_stream = named.is_none() && response.service_name_from_stream;
                let service_name = match named {
                    Some(service) => {
                        group_values.insert(SERVICE_DIMENSION.to_string(), service.clone());
                        service
                    }
                    None if names_several_services(&response) => String::new(),
                    None => response.service_name,
                };
                Some(ServiceDiscoveryResult {
                    group_values,
                    key_type: config::meta::alerts::incidents::KeyType::Primary,
                    service_name,
                    service_name_from_stream: from_stream,
                })
            }
            Ok(None) => {
                log::debug!("[incidents] No service found via correlation API");
                None
            }
            Err(e) => {
                log::debug!("[incidents] Correlation API failed: {e}");
                None
            }
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        None
    }
}

/// The selected identity's dimensions and the service: the other record dimensions a source
/// answer echoes, such as a pod, would split one service's incidents.
#[cfg(feature = "enterprise")]
fn incident_key(
    response: &config::meta::service_streams::CorrelationResponse,
    identity: &ServiceIdentityConfig,
) -> HashMap<String, String> {
    use crate::service_identity::signals::record_services::SERVICE_DIMENSION;
    let location = match &response.matched_set_id {
        Some(id) => identity
            .sets
            .iter()
            .find(|set| &set.id == id)
            .map(|set| &set.distinguish_by),
        None => Some(&identity.tracked_alias_ids),
    };
    response
        .matched_dimensions
        .iter()
        .filter(|(id, _)| {
            id.as_str() == SERVICE_DIMENSION || location.is_some_and(|ids| ids.contains(id))
        })
        .map(|(id, value)| (id.clone(), value.clone()))
        .collect()
}

/// Whether the answer is every service of an ambiguous location joined into one name, which names
/// none; one key that several trace names display as is still one service.
#[cfg(feature = "enterprise")]
fn names_several_services(response: &config::meta::service_streams::CorrelationResponse) -> bool {
    use o2_enterprise::enterprise::service_identity::display::SOURCE_AMBIGUOUS;
    let Some(candidates) = response.display_candidates.as_ref().filter(|c| c.len() > 1) else {
        return false;
    };
    let mut joined: Vec<&str> = response.service_name.split(", ").collect();
    let mut listed: Vec<&str> = candidates.iter().map(String::as_str).collect();
    joined.sort_unstable();
    listed.sort_unstable();
    response.display_source.as_deref() == Some(SOURCE_AMBIGUOUS) && joined == listed
}

fn merge_dimensions(
    existing: &mut HashMap<String, String>,
    new: &HashMap<String, String>,
    incident_id: &str,
) -> bool {
    let initial_count = existing.len();
    for (key, new_value) in new {
        use std::collections::hash_map::Entry;
        match existing.entry(key.clone()) {
            Entry::Vacant(e) => {
                e.insert(new_value.clone());
            }
            Entry::Occupied(e) if e.get() != new_value => {
                log::warn!(
                    "[incidents] Dimension conflict in incident {}: {}='{}' vs '{}' - keeping existing",
                    incident_id,
                    key,
                    new_value,
                    e.get()
                );
            }
            _ => {}
        }
    }
    existing.len() > initial_count
}

fn spawn_topology_enrichment(
    org_id: &str,
    incident_id: &str,
    service_name: &str,
    alert_id: &str,
    alert_name: &str,
    triggered_at: i64,
) {
    let (org_id, incident_id, service_name, alert_id, alert_name) = (
        org_id.to_string(),
        incident_id.to_string(),
        service_name.to_string(),
        alert_id.to_string(),
        alert_name.to_string(),
    );

    tokio::spawn(async move {
        if let Err(e) = enrich_with_topology(
            &org_id,
            &incident_id,
            &service_name,
            &alert_id,
            &alert_name,
            triggered_at,
        )
        .await
        {
            log::debug!("[incidents] Topology enrichment failed for {incident_id}: {e}");
        }
    });
}

/// Runs the incident-created workflows; an error must not block the incident flow.
async fn trigger_created_workflows(org_id: &str, incident_id: &str, member: Option<&str>) {
    let created = IncidentEvent::created();
    let member = member.map(str::to_string);
    if let Err(e) =
        crate::incidents::send_member_event_trigger(org_id, incident_id, created, member).await
    {
        log::error!(
            "error triggering workflow for incident created for {org_id} incident id {incident_id} : {e}"
        );
    }
}

/// Clears a downtime mute; `true` only for the compare-and-set winner, so "opened" goes once.
async fn unmute_for_firing(
    org_id: &str,
    incident: &infra::table::entity::alert_incidents::Model,
    muted_by: Option<&str>,
    alert_id: &str,
) -> bool {
    let downtime_id = match mute_change(muted_by, incident.muted_by_downtime_id.as_deref()) {
        MuteChange::Keep => return false,
        MuteChange::Retarget { from, to } => {
            retarget_mute(org_id, &incident.id, from, to).await;
            return false;
        }
        MuteChange::Unmute(downtime_id) => downtime_id,
    };
    match infra::table::alert_incidents::clear_mute_for_member(
        org_id,
        &incident.id,
        downtime_id,
        alert_id,
    )
    .await
    {
        Ok(true) => {}
        Ok(false) => return false,
        Err(e) => {
            log::error!(
                "[incidents] could not un-mute incident {}: {e}",
                incident.id
            );
            return false;
        }
    }
    #[cfg(feature = "enterprise")]
    if db::downtimes::replicates()
        && let Err(e) =
            o2_enterprise::enterprise::super_cluster::queue::incidents_unmute(org_id, &incident.id)
                .await
    {
        log::error!("[SUPER_CLUSTER] Failed to publish incident unmute: {e}");
    }
    log::info!(
        "[incidents] Incident {} un-muted by a firing after downtime {downtime_id}",
        incident.id
    );
    true
}

/// A firing outside every window un-mutes; one muted by another downtime moves the mute to it.
fn mute_change<'a>(muted_by: Option<&'a str>, recorded: Option<&'a str>) -> MuteChange<'a> {
    match (muted_by, recorded) {
        (None, Some(recorded)) => MuteChange::Unmute(recorded),
        (Some(current), Some(recorded)) if current != recorded => MuteChange::Retarget {
            from: recorded,
            to: current,
        },
        _ => MuteChange::Keep,
    }
}

/// Joins first, so a failed join leaves the mute for the next firing to clear and reopen.
async fn join_then_unmute<T, U>(
    join: impl std::future::Future<Output = Result<T, infra::errors::Error>>,
    unmute: impl AsyncFnOnce(&T) -> U,
) -> Result<(T, U), infra::errors::Error> {
    let joined = join.await?;
    let unmuted = unmute(&joined).await;
    Ok((joined, unmuted))
}

/// The chip and the resolved comment name the downtime that mutes the incident now.
async fn retarget_mute(org_id: &str, incident_id: &str, from: &str, to: &str) {
    match infra::table::alert_incidents::retarget_muted_by_downtime_id(
        org_id,
        incident_id,
        from,
        to,
    )
    .await
    {
        Ok(true) => log::info!(
            "[incidents] Incident {incident_id} now muted by downtime {to} instead of {from}"
        ),
        Ok(false) => {}
        Err(e) => log::error!("[incidents] could not re-mute incident {incident_id} by {to}: {e}"),
    }
}

/// An un-muted incident runs as a fresh one; its analysis starts in the correlation caller.
async fn reopened_after_mute(
    org_id: &str,
    incident_id: String,
    service_name: &str,
    alert_id: &str,
) -> IncidentCorrelationOutcome {
    trigger_created_workflows(org_id, &incident_id, Some(alert_id)).await;
    IncidentCorrelationOutcome::NewIncidentCreated {
        incident_id,
        service_name: service_name.to_string(),
    }
}

/// Read on the primary right before paging, so a move out that committed after the join pages
/// nothing in the incident the alert left; a failed read pages as before.
async fn moved_out_since_join(
    org_id: &str,
    outcome: &IncidentCorrelationOutcome,
    created: bool,
    alert_id: &str,
) -> bool {
    if created
        || matches!(
            outcome,
            IncidentCorrelationOutcome::ExistingAlertRepeated { .. }
        )
    {
        return false;
    }
    let incident_id = outcome.incident_id();
    match infra::table::alert_incidents::has_member(incident_id, alert_id).await {
        Ok(member) => !member,
        Err(e) => {
            log::warn!(
                "[incidents] membership of {alert_id} in {org_id}/{incident_id} not read: {e}"
            );
            false
        }
    }
}

/// The un-mute already won, so a failed severity raise is logged and the "opened" page still goes.
async fn escalate_then_reopen(
    org_id: &str,
    incident_id: &str,
    escalate: impl std::future::Future<Output = Result<bool, anyhow::Error>>,
    reopen: impl std::future::Future<Output = IncidentCorrelationOutcome>,
) -> IncidentCorrelationOutcome {
    if let Err(e) = escalate.await {
        log::error!(
            "[incidents] severity of reopened incident {org_id}/{incident_id} not raised: {e}"
        );
    }
    reopen.await
}

/// Create a brand new incident and set up its initial state.
#[allow(clippy::too_many_arguments)]
async fn create_new_incident(
    org_id: &str,
    group_values: &HashMap<String, String>,
    key_type: config::meta::alerts::incidents::KeyType,
    subject: &CorrelationSubject<'_>,
    triggered_at: i64,
    correlation_reason: &str,
    service_name: &str,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    muted_by: Option<&str>,
) -> Result<IncidentCorrelationOutcome, anyhow::Error> {
    let new = prepare_opening(
        org_id,
        group_values,
        key_type,
        subject,
        triggered_at,
        correlation_reason,
        eval_level,
        muted_by,
    )
    .await?;
    let opening = first_open::insert(&new, subject.incident_id.as_deref()).await?;
    settle_opening(&new, opening, service_name).await
}

/// The row a firing opens with; the title renders before any write, and the fence runs last.
#[allow(clippy::too_many_arguments)]
async fn prepare_opening<'a, 's>(
    org_id: &'a str,
    group_values: &'a HashMap<String, String>,
    key_type: config::meta::alerts::incidents::KeyType,
    subject: &'a CorrelationSubject<'s>,
    triggered_at: i64,
    correlation_reason: &'a str,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    muted_by: Option<&'a str>,
) -> Result<first_open::NewIncident<'a, 's>, anyhow::Error> {
    let severity = opening_severity(subject, eval_level);
    let title = opening_title(org_id, subject, group_values, triggered_at).await;
    subject.fence_at(FenceStep::Open).await?;
    Ok(first_open::NewIncident {
        org_id,
        group_values,
        key_type,
        subject,
        triggered_at,
        correlation_reason,
        muted_by,
        severity,
        title,
    })
}

/// Announces an incident the opening wrote, or joins the one that already held its firing or id.
async fn settle_opening(
    new: &first_open::NewIncident<'_, '_>,
    opening: infra::table::alert_incidents::Opening,
    service_name: &str,
) -> Result<IncidentCorrelationOutcome, anyhow::Error> {
    let (org_id, subject, triggered_at, muted_by) =
        (new.org_id, new.subject, new.triggered_at, new.muted_by);
    let opening = match opening {
        infra::table::alert_incidents::Opening::IdTaken => {
            let incident_id = subject
                .incident_id
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("a generated incident id was already taken"))?;
            infra::race_point!("incidents.opening_before_join_taken");
            infra::race_point!("incidents.opening_resume_join_taken");
            let joined = join_taken_incident(
                org_id,
                incident_id,
                subject,
                triggered_at,
                new.correlation_reason,
                service_name,
                muted_by,
            )
            .await;
            match joined {
                Err(error) if archived_join(&error) => {
                    infra::race_point!("incidents.opening_retry_archived");
                    subject.fence_at(FenceStep::Open).await?;
                    // Keep the exact-firing check even if the old id is restored before retry.
                    first_open::insert(new, Some(&config::ider::uuid())).await?
                }
                result => return result,
            }
        }
        opening => opening,
    };
    let incident = match opening {
        infra::table::alert_incidents::Opening::Opened(incident) => *incident,
        infra::table::alert_incidents::Opening::Held(incident_id) => {
            return Ok(IncidentCorrelationOutcome::ExistingAlertRepeated {
                incident_id,
                service_name: service_name.to_string(),
            });
        }
        infra::table::alert_incidents::Opening::IdTaken => {
            anyhow::bail!("a generated incident id was already taken");
        }
    };
    duplicates::suggest(&incident, None).await;
    let opened = Opened {
        incident_id: &incident.id,
        key_type: new.key_type,
        severity: &new.severity,
        group_values: new.group_values,
        title: new.title.clone(),
        triggered_at,
        earlier_firings: &[],
        service_name,
        muted_by,
        replicate: true,
        notify: true,
    };
    announce_opened(org_id, subject, opened).await?;

    // The analysis starts after on-call routing, in the correlation caller.

    Ok(IncidentCorrelationOutcome::NewIncidentCreated {
        incident_id: incident.id,
        service_name: service_name.to_string(),
    })
}

/// A pre-mapped severity (external events) wins, then the evaluated level's; without either
/// (manual trigger, single-level alert) the enterprise default stands.
fn opening_severity(
    subject: &CorrelationSubject<'_>,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
) -> String {
    match subject.severity.or_else(|| eval_level_severity(eval_level)) {
        Some(s) => s.to_string(),
        None => o2_enterprise::enterprise::alerts::incidents::determine_severity(None).to_string(),
    }
}

/// Rendered once at opening, so later firings that join the incident never retitle it.
async fn opening_title(
    org_id: &str,
    subject: &CorrelationSubject<'_>,
    group_values: &HashMap<String, String>,
    triggered_at: i64,
) -> String {
    let custom_title = match subject
        .title_inputs
        .as_ref()
        .filter(|i| i.alert.incident_title_template.is_some())
    {
        Some(inputs) => super::incident_title::render(
            inputs,
            &org_display_name(org_id).await,
            group_values,
            triggered_at,
        ),
        None => None,
    };
    match custom_title.or_else(|| subject.case_title.clone()) {
        Some(title) => title,
        None => {
            // The stored title names the service by display; `group_values` keep the key.
            crate::service_identity::display_feed::ensure(org_id).await;
            let identities = crate::service_identity::display_feed::identities(org_id).await;
            o2_enterprise::enterprise::alerts::incidents::generate_title(
                &subject.name,
                &crate::service_identity::display_feed::title_dimensions(
                    org_id,
                    group_values,
                    &identities,
                ),
            )
        }
    }
}

/// Timeline, workflows, usage, replication and topology of an incident whose row was just written.
async fn announce_opened(
    org_id: &str,
    subject: &CorrelationSubject<'_>,
    opened: Opened<'_>,
) -> Result<(), anyhow::Error> {
    let Opened {
        incident_id,
        key_type,
        severity,
        group_values,
        title,
        triggered_at,
        earlier_firings,
        service_name,
        muted_by,
        replicate,
        notify,
    } = opened;
    if let Err(e) = infra::table::incident_events::init(org_id, incident_id).await {
        log::error!("[Incidents] Failed to init events for incident {org_id}/{incident_id}: {e}");
    }

    if muted_by.is_none() && notify {
        trigger_created_workflows(org_id, incident_id, None).await;
    }

    for at in earlier_firings.iter().copied().chain([triggered_at]) {
        let recorded = infra::table::incident_events::record_alert(
            org_id,
            incident_id,
            &subject.id,
            &subject.name,
            at,
        );
        if let Err(e) = recorded.await {
            log::error!(
                "[Incidents] Failed to record alert event for incident {org_id}/{incident_id}: {e}"
            );
        }
    }

    log::info!(
        "[incidents] Created new incident {incident_id} for alert '{}' (key_type: {key_type:?}, severity: {severity})",
        subject.name,
    );

    // Report incident creation to the usage stream
    usage_reporting::report_request_usage_stats(
        config::meta::self_reporting::usage::RequestStats {
            records: 1,
            request_body: Some(serde_json::json!({"incident_id": incident_id}).to_string()),
            ..Default::default()
        },
        org_id,
        "",
        config::meta::stream::StreamType::Metadata,
        config::meta::self_reporting::usage::UsageType::NewIncident,
        0,
        triggered_at,
    )
    .await;

    #[cfg(feature = "enterprise")]
    if replicate
        && o2_enterprise::enterprise::common::config::get_config()
            .super_cluster
            .enabled
        && !config::get_config().common.local_mode
        && let Err(e) = o2_enterprise::enterprise::super_cluster::queue::incidents_create_with_mute(
            org_id,
            &key_type.to_string(),
            severity,
            serde_json::to_value(group_values)?,
            triggered_at,
            Some(title),
            // Without replication the other region never gets the un-mute, so it gets no mute.
            muted_by
                .filter(|_| db::downtimes::replicates())
                .map(str::to_string),
        )
        .await
    {
        log::error!(
            "[SUPER_CLUSTER] Failed to publish incident create: org_id: {org_id}, error: {e}"
        );
    }

    spawn_topology_enrichment(
        org_id,
        incident_id,
        service_name,
        &subject.id,
        &subject.name,
        triggered_at,
    );
    housekeeping::enqueue_similarity(org_id, incident_id).await;
    Ok(())
}

/// Another creator took this id first and did the creation work; the firing joins it as it is.
async fn join_taken_incident(
    org_id: &str,
    incident_id: &str,
    subject: &CorrelationSubject<'_>,
    triggered_at: i64,
    correlation_reason: &str,
    service_name: &str,
    muted_by: Option<&str>,
) -> Result<IncidentCorrelationOutcome, anyhow::Error> {
    let joined = |incident_id: String| IncidentCorrelationOutcome::ExistingAlertRepeated {
        incident_id,
        service_name: service_name.to_string(),
    };
    let alert = subject.first_alert(correlation_reason);
    if let infra::table::alert_incidents::Joining::Held(holder) =
        infra::table::alert_incidents::add_firing_once(org_id, incident_id, &alert, triggered_at)
            .await?
    {
        return Ok(joined(holder));
    }
    let incident = infra::table::alert_incidents::get_rw(org_id, incident_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("incident {org_id}/{incident_id} is gone"))?;
    if let Err(e) = infra::table::incident_events::record_alert(
        org_id,
        incident_id,
        &subject.id,
        &subject.name,
        triggered_at,
    )
    .await
    {
        log::error!(
            "[Incidents] Failed to record alert event for incident {org_id}/{incident_id}: {e}"
        );
    }
    if muted_by.is_none()
        && incident.status != "resolved"
        && let Err(e) = crate::incidents::send_incident_event_trigger(
            org_id,
            incident_id,
            IncidentEvent::alert(&subject.id, &subject.name, triggered_at),
        )
        .await
    {
        log::error!(
            "error triggering workflow for alert added for {org_id} incident id {incident_id} : {e}"
        );
    }
    Ok(joined(incident_id.to_string()))
}

/// Joins the open incident an alert id matched; a finding's firing goes in once, under its locks.
async fn join_alert_id_incident(
    org_id: &str,
    incident: &infra::table::entity::alert_incidents::Model,
    subject: &CorrelationSubject<'_>,
    triggered_at: i64,
    correlation_reason: &str,
    muted_by: Option<&str>,
) -> Result<AlertIdJoin, anyhow::Error> {
    use infra::table::alert_incidents::Linked;

    if !subject.places_once() {
        let (linked, reopened) = join_then_unmute(
            link_firing(&incident.id, subject, triggered_at, correlation_reason),
            async |linked: &Linked| {
                *linked != Linked::Separated
                    && unmute_for_firing(org_id, incident, muted_by, &subject.id).await
            },
        )
        .await?;
        return Ok(match linked {
            Linked::Joined { new_alert_type } => AlertIdJoin::Joined {
                new_alert_type,
                reopened,
            },
            Linked::Separated => AlertIdJoin::Separated,
        });
    }
    subject.fence_at(FenceStep::Join).await?;
    let alert = subject.first_alert(correlation_reason);
    match infra::table::alert_incidents::add_firing_once(org_id, &incident.id, &alert, triggered_at)
        .await?
    {
        infra::table::alert_incidents::Joining::Held(holder) => Ok(AlertIdJoin::HeldBy(holder)),
        infra::table::alert_incidents::Joining::Joined { new_alert_type } => {
            Ok(AlertIdJoin::Joined {
                new_alert_type,
                reopened: unmute_for_firing(org_id, incident, muted_by, &subject.id).await,
            })
        }
    }
}

/// A repeat at a more urgent level raises the severity; the alert's own priority beats the level.
async fn escalate_severity(
    org_id: &str,
    incident: &infra::table::entity::alert_incidents::Model,
    subject: &CorrelationSubject<'_>,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
) -> Result<bool, anyhow::Error> {
    if escalated_severity(&incident.severity, subject.severity, eval_level).is_none() {
        return Ok(false);
    }
    let (severity, alert_id, alert_name) = (subject.severity, &subject.id, &subject.name);
    // The raise and its event commit together under the incident lock, so a put-back replays both.
    let plan = move |inputs: infra::table::alert_incidents::SeverityPlan<'_>| {
        // A firing a move out already took raises nothing in the incident it left.
        inputs.firings.iter().find(|f| f.alert_id == *alert_id)?;
        let (current, new) = escalated_severity(inputs.current, severity, eval_level)?;
        let reason = format!("alert '{alert_name}' escalated to {new}");
        let event = IncidentEvent::severity_changed_by_alert(current, new, reason, alert_id);
        Some((new.to_string(), event))
    };
    let raised = infra::table::alert_incidents::replan_severity(org_id, &incident.id, plan).await?;
    let Some((from, to)) = raised else {
        return Ok(false);
    };
    log::info!(
        "[Incidents] Incident {} escalated {from} -> {to} by alert '{}'",
        incident.id,
        subject.name
    );
    Ok(true)
}

/// Critical maps to P2 and Warning to P3; other levels name no severity.
fn eval_level_severity(
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
) -> Option<config::meta::alerts::incidents::IncidentSeverity> {
    use config::meta::alerts::{incidents::IncidentSeverity, level::AlertLevel};
    match eval_level? {
        AlertLevel::Critical => Some(IncidentSeverity::P2),
        AlertLevel::Warning => Some(IncidentSeverity::P3),
        _ => None,
    }
}

/// The current and the raised severity when the firing's level is more urgent than the incident.
fn escalated_severity(
    current: &str,
    subject_severity: Option<config::meta::alerts::incidents::IncidentSeverity>,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
) -> Option<(
    config::meta::alerts::incidents::IncidentSeverity,
    config::meta::alerts::incidents::IncidentSeverity,
)> {
    use config::meta::alerts::incidents::IncidentSeverity;
    let level_severity = subject_severity.or_else(|| eval_level_severity(eval_level));
    // P1 is most urgent; higher urgency = escalation.
    let urgency = |s: IncidentSeverity| match s {
        IncidentSeverity::P1 => 4u8,
        IncidentSeverity::P2 => 3,
        IncidentSeverity::P3 => 2,
        IncidentSeverity::P4 => 1,
    };
    let new_severity = level_severity?;
    let current_severity = current.parse::<IncidentSeverity>().ok()?;
    (urgency(new_severity) > urgency(current_severity)).then_some((current_severity, new_severity))
}

/// A suppressed firing, or one that joins a still-muted incident, starts no workflow and no page.
fn firing_is_muted(
    muted_by: Option<&str>,
    incident: &infra::table::entity::alert_incidents::Model,
    reopened: bool,
) -> bool {
    muted_by.is_some() || (incident.muted_by_downtime_id.is_some() && !reopened)
}

/// What correlation did; `created` tells a true creation from an un-mute, which keeps a stored L0
/// decision.
struct Correlation {
    outcome: IncidentCorrelationOutcome,
    created: bool,
}

impl Correlation {
    /// An incident that already existed, un-muted or not.
    fn existing(outcome: IncidentCorrelationOutcome) -> Self {
        Self {
            outcome,
            created: false,
        }
    }

    /// The outcome of an opening, which can still land in an incident another write placed.
    fn opened(outcome: IncidentCorrelationOutcome) -> Self {
        let created = matches!(
            outcome,
            IncidentCorrelationOutcome::NewIncidentCreated { .. }
        );
        Self { outcome, created }
    }
}

fn candidate_can_join(stored: &serde_json::Value, incoming: &HashMap<String, String>) -> bool {
    use config::meta::alerts::incidents::DimensionRelationship;

    let dimensions = serde_json::from_value(stored.clone()).unwrap_or_default();
    matches!(
        DimensionRelationship::check(&dimensions, incoming),
        DimensionRelationship::Equal
            | DimensionRelationship::NewIsSubset
            | DimensionRelationship::NewIsSuperset
    )
}

/// Beyond dimensions: a member always rejoins; anyone else needs stored dimensions and the window.
fn join_allowed(
    member: bool,
    dimensions_empty: bool,
    triggered_at: i64,
    first_alert_at: i64,
    window: i64,
) -> bool {
    member
        || (!dimensions_empty
            && (window <= 0 || triggered_at.abs_diff(first_alert_at) <= window.unsigned_abs()))
}

fn stored_dimensions_empty(stored: &serde_json::Value) -> bool {
    serde_json::from_value::<HashMap<String, String>>(stored.clone())
        .unwrap_or_default()
        .is_empty()
}

/// The join window in microseconds; 0 or less means no time limit.
fn join_window() -> i64 {
    config::get_config()
        .limit
        .incidents_join_window_minutes
        .saturating_mul(60_000_000)
}

async fn select_correlation_candidate<C: sea_orm::ConnectionTrait>(
    client: &C,
    org_id: &str,
    incoming: &HashMap<String, String>,
    (alert_id, triggered_at): (&str, i64),
    candidates: Vec<infra::table::alert_incidents::CorrelationCandidate>,
    pairs: first_open::PairRead,
) -> Result<Option<infra::table::entity::alert_incidents::Model>, infra::errors::Error> {
    if candidates.is_empty() {
        return Ok(None);
    }
    let window = join_window();
    let held = infra::table::alert_incidents::open_incident_ids_holding_alert_with(
        client, org_id, alert_id,
    )
    .await?;
    // A newer incident inside the window must not take a repeat firing from the alert's own one.
    let (own, others): (Vec<_>, Vec<_>) =
        candidates.into_iter().partition(|c| held.contains(&c.id));
    for candidate in own.into_iter().chain(others) {
        if !candidate_can_join(&candidate.group_values, incoming) {
            continue;
        }
        let member = held.contains(&candidate.id);
        let empty = stored_dimensions_empty(&candidate.group_values);
        if !join_allowed(
            member,
            empty,
            triggered_at,
            candidate.first_alert_at,
            window,
        ) {
            continue;
        }
        // The alert was moved out of incidents this one's opener started.
        if !member && separated_from(client, org_id, &candidate.id, alert_id, pairs).await? {
            continue;
        }
        let Some(incident) =
            infra::table::alert_incidents::get_with(client, org_id, &candidate.id).await?
        else {
            continue;
        };
        let empty = stored_dimensions_empty(&incident.group_values);
        // The candidate list can be older than the row's case marker.
        if incident.status != "resolved"
            && incident.archived_at.is_none()
            && !incident.security_case
            && candidate_can_join(&incident.group_values, incoming)
            && join_allowed(member, empty, triggered_at, incident.first_alert_at, window)
        {
            return Ok(Some(incident));
        }
    }
    Ok(None)
}

/// The open ops incident an ops firing on `incoming` joins by its dimensions.
async fn select_ops_incident<C: sea_orm::ConnectionTrait>(
    client: &C,
    org_id: &str,
    incoming: &HashMap<String, String>,
    firing: (&str, i64),
    pairs: first_open::PairRead,
) -> Result<Option<infra::table::entity::alert_incidents::Model>, infra::errors::Error> {
    // Joining would re-key a case to ops dimensions, and its detection could no longer find it.
    let candidates = infra::table::alert_incidents::find_correlation_candidates_with(
        client,
        org_id,
        infra::table::alert_incidents::CaseFilter::NoCases,
    )
    .await?;
    select_correlation_candidate(client, org_id, incoming, firing, candidates, pairs).await
}

/// Whether the alert was moved out of incidents `incident_id`'s opener started.
async fn separated_from<C: sea_orm::ConnectionTrait>(
    client: &C,
    org_id: &str,
    incident_id: &str,
    alert_id: &str,
    pairs: first_open::PairRead,
) -> Result<bool, infra::errors::Error> {
    Ok(match pairs {
        first_open::PairRead::Remembered => {
            o2_enterprise::enterprise::alerts::incident_membership::separated(
                org_id,
                incident_id,
                alert_id,
            )
            .await
        }
        first_open::PairRead::OnConnection => {
            infra::table::incident_membership::separated_with(client, org_id, incident_id, alert_id)
                .await?
        }
    })
}

/// What [announce_opened] says about an incident whose row was just written.
struct Opened<'a> {
    incident_id: &'a str,
    key_type: config::meta::alerts::incidents::KeyType,
    severity: &'a str,
    group_values: &'a HashMap<String, String>,
    title: String,
    triggered_at: i64,
    /// Firings before `triggered_at` that arrived with it, oldest first, as a moved alert's do.
    earlier_firings: &'a [i64],
    service_name: &'a str,
    muted_by: Option<&'a str>,
    /// False when the other regions open it themselves under the same id.
    replicate: bool,
    /// False for an incident that opens resolved, which starts no workflow.
    notify: bool,
}

/// What joining the open incident an alert id matched did.
enum AlertIdJoin {
    /// Linked; `new_alert_type` when the alert had no firing there before, `reopened` when the
    /// firing cleared a downtime mute.
    Joined {
        new_alert_type: bool,
        reopened: bool,
    },
    /// A finding's firing another write already placed, in this incident.
    HeldBy(String),
    /// The alert was moved out of incidents this one's opener started.
    Separated,
}

/// What [resolve_firing] did with one recovered firing.
#[derive(Debug, Default)]
struct FiringResolve {
    /// The link's cross-region publish failed, so another region still holds it open.
    unpublished: bool,
    incident: IncidentAfter,
}

impl FiringResolve {
    /// Whether this call resolved the incident, and what its follow-up steps did, failures kept.
    fn outcome(self) -> (bool, Option<Repairs>) {
        let (resolved, mut repairs) = match self.incident {
            IncidentAfter::Kept | IncidentAfter::Owned => (false, None),
            IncidentAfter::Resolved(r) => (true, Some(r)),
            IncidentAfter::AlreadyResolved(r) => (false, r),
        };
        if self.unpublished {
            repairs.get_or_insert_default().failed.push("link publish");
        }
        (resolved, repairs)
    }
}

/// The incident after one of its firings recovered.
#[derive(Debug, Default)]
enum IncidentAfter {
    /// Missing, or kept open for another firing or a case.
    #[default]
    Kept,
    /// Every firing recovered; a person who acknowledged or was assigned it owns the close.
    Owned,
    /// Resolved before this call; with what its follow-up steps did when the caller repairs.
    AlreadyResolved(Option<Repairs>),
    /// Resolved by this call.
    Resolved(Repairs),
}

/// What a status change's follow-up steps did; a re-sent Resolve runs a failed one again.
#[derive(Debug, Default, PartialEq, Eq)]
struct Repairs {
    oncall: OncallRecovery,
    /// The other follow-up steps that failed.
    failed: Vec<&'static str>,
}

impl Repairs {
    /// The steps a re-sent Resolve would still have to do.
    fn unfinished(&self) -> Vec<&'static str> {
        let oncall = (self.oncall == OncallRecovery::Failed).then_some("on-call recovery");
        oncall
            .into_iter()
            .chain(self.failed.iter().copied())
            .collect()
    }
}

/// The on-call recovery a status change ran or skipped.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum OncallRecovery {
    /// Not a resolve.
    #[default]
    None,
    Muted,
    /// On-call is off or unlicensed.
    Off,
    Ran,
    Failed,
}

/// [resolve_alert_firing] behind its turns seam.
async fn recover_alert_firing(
    event: &config::meta::alerts::recovery::RecoveryEvent,
    muted: bool,
    turns: &dyn IncidentTurns,
) -> Result<(), anyhow::Error> {
    let Some(incident_id) = event.incident_id.as_deref() else {
        return Ok(());
    };
    let (org_id, alert_id, id) = (&event.org_id, &event.alert_id, incident_id);
    let at = event.recovered_at;
    if let Some(target) = infra::table::alert_incidents::record_incident_recovery(event).await? {
        return follow_moved_episode(event, &[], Some(&target), muted, turns).await;
    }
    finish_firing_resolution(org_id, id, alert_id, at, muted, None, turns).await?;
    // One primary read gives the named incident's marker: a replica may not hold a new case yet.
    let held = infra::table::alert_incidents::open_incidents_firing(org_id, alert_id, id, at);
    let held = held.await?;
    let Some((_, case)) = held.iter().find(|(held_id, _)| held_id == id) else {
        return Ok(());
    };
    // Only a switch between SIEM and ops while firing leaves firings the episode no longer names;
    // an alert that kept its kind keeps its other incidents, and a newer episode stays open.
    if held.iter().all(|(_, held_case)| held_case == case) {
        return follow_moved_episode(event, &held, None, muted, turns).await;
    }
    for (left_id, _) in held.iter().filter(|(held_id, _)| held_id != id) {
        resolve_firing(org_id, left_id, alert_id, at, muted, Some(at), turns).await?;
    }
    Ok(())
}

/// A recovery captured before a move still names the incident that lost the firings.
async fn follow_moved_episode(
    event: &config::meta::alerts::recovery::RecoveryEvent,
    held: &[(String, bool)],
    merge_target: Option<&str>,
    muted: bool,
    turns: &dyn IncidentTurns,
) -> Result<(), anyhow::Error> {
    let Some(named) = event.incident_id.as_deref() else {
        return Ok(());
    };
    // The recovery is emitted once and its firings left `named`, so only this retry can finish it.
    let attempts = infra::scheduler::get_scheduler_max_retries().max(1);
    let mut attempt = 1;
    loop {
        let result = match merge_target {
            Some(target) => finish_moved_recovery(event, target, muted, turns).await,
            None => follow_moved_once(event, named, held, muted, turns).await,
        };
        match result {
            Err(e) if attempt < attempts => {
                log::warn!(
                    "[incidents] following the moved firings of {}/{} failed, attempt {attempt}/{attempts}: {e:#}",
                    event.org_id,
                    event.alert_id
                );
                attempt += 1;
                tokio::time::sleep(RECOVERY_RETRY_DELAY).await;
            }
            result => return result,
        }
    }
}

/// One attempt of [follow_moved_episode]; every step is safe to run again.
async fn follow_moved_once(
    event: &config::meta::alerts::recovery::RecoveryEvent,
    named: &str,
    held: &[(String, bool)],
    muted: bool,
    turns: &dyn IncidentTurns,
) -> Result<(), anyhow::Error> {
    let (org_id, alert_id, at) = (&event.org_id, &event.alert_id, event.recovered_at);
    let remains = infra::table::alert_incidents::has_member(named, alert_id).await?;
    for (moved, _) in held.iter().filter(|(id, _)| id != named) {
        if infra::table::alert_incidents::recover_unmerged_firings(event, moved).await? {
            finish_moved_recovery(event, moved, muted, turns).await?;
            continue;
        }
        if remains {
            continue;
        }
        // The primary: the SplitFrom event commits with the move, which `has_member` read there.
        let events = infra::table::incident_events::get_rw(org_id, moved).await?;
        let split_from_named = events.iter().any(|e| {
            matches!(&e.event_type,
                config::meta::alerts::incidents::IncidentEventType::SplitFrom {
                    from_incident_id,
                    alert_id: split,
                    ..
                } if from_incident_id == named && split == alert_id)
        });
        if !split_from_named {
            continue;
        }
        let done = resolve_firing(org_id, moved, alert_id, at, muted, Some(at), turns).await?;
        let (_, repairs) = done.outcome();
        finished(false, repairs.as_ref())?;
    }
    Ok(())
}

async fn finish_moved_recovery(
    event: &config::meta::alerts::recovery::RecoveryEvent,
    incident: &str,
    muted: bool,
    turns: &dyn IncidentTurns,
) -> anyhow::Result<()> {
    let at = event.recovered_at;
    let done = finish_firing_resolution(
        &event.org_id,
        incident,
        &event.alert_id,
        at,
        muted,
        Some(at),
        turns,
    )
    .await?;
    let (_, repairs) = done.outcome();
    finished(false, repairs.as_ref())?;
    Ok(())
}

/// [resolve_alert_firing]'s rules for any firing; a finding's `onset` keeps its later firings open.
async fn resolve_firing(
    org_id: &str,
    incident_id: &str,
    alert_id: &str,
    recovered_at: i64,
    muted: bool,
    onset: Option<i64>,
    turns: &dyn IncidentTurns,
) -> Result<FiringResolve, anyhow::Error> {
    // A retried recovery must not close a firing that started after the onset it is about.
    infra::table::alert_incidents::resolve_firings_fired_by(
        incident_id,
        alert_id,
        onset,
        recovered_at,
    )
    .await?;
    finish_firing_resolution(
        org_id,
        incident_id,
        alert_id,
        recovered_at,
        muted,
        onset,
        turns,
    )
    .await
}

async fn finish_firing_resolution(
    org_id: &str,
    incident_id: &str,
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))] alert_id: &str,
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))] recovered_at: i64,
    muted: bool,
    onset: Option<i64>,
    turns: &dyn IncidentTurns,
) -> Result<FiringResolve, anyhow::Error> {
    let mut done = FiringResolve::default();

    // Published even when no row here changed: the receiver's replica may still be behind.
    #[cfg(feature = "enterprise")]
    if o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        && !config::get_config().common.local_mode
        && let Err(e) = o2_enterprise::enterprise::super_cluster::queue::incidents_resolve_alert(
            org_id,
            incident_id,
            alert_id,
            recovered_at,
            onset,
        )
        .await
    {
        log::error!("[SUPER_CLUSTER] Failed to publish incident resolve_alert: {e}");
        done.unpublished = true;
    }

    if is_security_case(org_id, incident_id).await? {
        return Ok(done);
    }

    // The follow-up steps run inside the turn, so a reopen cannot land before or between them.
    let turn = turns.take(org_id, incident_id).await?;
    let fence = turn.fence.as_ref();
    let repair = onset.is_some();
    let settled = settle_resolution(org_id, incident_id, muted, repair, fence).await;
    turn.end().await;
    done.incident = settled?;
    Ok(done)
}

/// A case is an analyst's to close; the marker decides, since an alert can change kind later.
async fn is_security_case(org_id: &str, incident_id: &str) -> Result<bool, anyhow::Error> {
    let marked = infra::table::alert_incidents::security_case_of(org_id, incident_id).await?;
    Ok(marked.unwrap_or(false))
}

/// Resolves a recovered incident and runs its follow-up steps; `repair` re-runs them if resolved.
async fn settle_resolution(
    org_id: &str,
    incident_id: &str,
    muted: bool,
    repair: bool,
    fence: &dyn TurnFence,
) -> Result<IncidentAfter, anyhow::Error> {
    use auto_resolve::{AutoResolved, auto_resolve_guarded};
    use infra::table::alert_incidents::{CloseCaller, KeptReason};

    let cause = CloseCaller::AlertRecovery;
    Ok(
        match auto_resolve_guarded(org_id, incident_id, cause, muted, fence).await? {
            AutoResolved::Kept(KeptReason::Owned) if quiet_enabled() => IncidentAfter::Owned,
            AutoResolved::Kept(_) => IncidentAfter::Kept,
            AutoResolved::AlreadyResolved(_) if !repair => IncidentAfter::AlreadyResolved(None),
            // A cut-short attempt may have committed the status but not its follow-up steps.
            AutoResolved::AlreadyResolved(snapshot) => {
                let user = SYSTEM_USER_EMAIL;
                let resent =
                    finish_status_change(org_id, incident_id, user, muted, *snapshot, fence, None);
                IncidentAfter::AlreadyResolved(Some(resent.await?.1))
            }
            AutoResolved::Closed(repairs) => IncidentAfter::Resolved(repairs),
        },
    )
}

/// [resolve_finding_firing] with what the resolve's follow-up steps did, when it reached them.
#[cfg(feature = "enterprise")]
async fn recover_finding_firing(
    org_id: &str,
    subject_id: &str,
    triggered_at: i64,
    recovered_at: i64,
    turns: &dyn IncidentTurns,
) -> Result<(bool, Option<Repairs>), anyhow::Error> {
    let held =
        infra::table::alert_incidents::find_incident_with_firing(org_id, subject_id, triggered_at)
            .await?;
    let Some(incident) = held else {
        return Ok((false, None));
    };
    let (id, at) = (&incident.id, recovered_at);
    let onset = Some(triggered_at);
    let done = resolve_firing(org_id, id, subject_id, at, false, onset, turns).await?;
    if matches!(done.incident, IncidentAfter::Owned) && quiet_enabled() {
        note_kept_open(org_id, id, recovered_at, turns).await;
    }
    Ok(done.outcome())
}

/// Z3's note, under the incident's turn so recoveries landing together write it once; only logged.
#[cfg(feature = "enterprise")]
async fn note_kept_open(org_id: &str, id: &str, back: i64, turns: &dyn IncidentTurns) {
    let noted = async {
        let turn = turns.take(org_id, id).await?;
        let noted = crate::autoobserve::incidents::note_kept_open(org_id, id, back).await;
        turn.end().await;
        noted
    };
    if let Err(e) = noted.await {
        log::warn!("[incidents] {org_id}/{id}: the kept-open note was not written: {e}");
    }
}

/// The quiet switch over the kept-open note (Z3); tests set it per thread.
#[cfg(feature = "enterprise")]
fn quiet_enabled() -> bool {
    #[cfg(test)]
    if let Some(on) = tests::findings::QUIET_ON.with(std::cell::Cell::get) {
        return on;
    }
    o2_enterprise::enterprise::autoobserve::holds::enabled()
}

/// Ok only when nothing is left for a retry, so the engine tells a recovery once it is whole.
#[cfg(feature = "enterprise")]
fn finished(resolved: bool, repairs: Option<&Repairs>) -> Result<bool, anyhow::Error> {
    let unfinished = repairs.map(Repairs::unfinished).unwrap_or_default();
    if !unfinished.is_empty() {
        anyhow::bail!("recovery left unfinished: {}", unfinished.join(", "));
    }
    Ok(resolved)
}

/// [open_finding_incident] with its seams; attempts at one finding take turns across the cluster.
#[cfg(feature = "enterprise")]
async fn open_finding_incident_with(
    f: &FindingIncident,
    pager: &dyn FindingPager,
    turns: &dyn FindingTurns,
) -> Result<IncidentCorrelationOutcome, anyhow::Error> {
    // A detached attempt outlives its act and claim, so a retry on another node can overlap it.
    let turn = turns.take(&f.org_id, &finding_turn_key(f)).await?;
    let outcome = settle_finding(f, pager, &turn).await;
    turn.end().await;
    outcome
}

/// Opens or joins the firing's incident, then pages it and decides its analysis.
#[cfg(feature = "enterprise")]
async fn settle_finding(
    f: &FindingIncident,
    pager: &dyn FindingPager,
    turn: &FindingTurn,
) -> Result<IncidentCorrelationOutcome, anyhow::Error> {
    // By the firing itself, on the primary: a resolved or re-keyed incident still holds it.
    let held = infra::table::alert_incidents::find_incident_with_firing(
        &f.org_id,
        &f.subject_id,
        f.triggered_at,
    )
    .await?;
    let outcome = match held {
        Some(incident) => IncidentCorrelationOutcome::ExistingAlertRepeated {
            incident_id: incident.id,
            service_name: UNKNOWN_SERVICE.to_string(),
        },
        None => {
            turn.held("correlating")?;
            correlate_finding(f, turn).await?
        }
    };
    if f.cohort {
        retitle_cohort(&f.org_id, outcome.incident_id()).await;
    }
    finish_finding_incident(f, outcome.incident_id(), pager, turn).await?;
    Ok(outcome)
}

/// Joins a cohort incident inside R6's bounds or opens one; a non-cohort finding rejoins its own.
#[cfg(feature = "enterprise")]
async fn correlate_finding(
    f: &FindingIncident,
    turn: &FindingTurn,
) -> Result<IncidentCorrelationOutcome, anyhow::Error> {
    use config::meta::alerts::incidents::{CorrelationReason, IncidentSeverity, KeyType};

    let reason = CorrelationReason::AlertId.to_string();
    let mut subject = CorrelationSubject {
        id: f.subject_id.clone(),
        name: f.title.clone(),
        org_id: f.org_id.clone(),
        kind: AlertKind::AutoObserve,
        base_destinations: Vec::new(),
        severity: Some(IncidentSeverity::P2),
        evaluated_severity: None,
        title_inputs: None,
        labels: None,
        case_title: None,
        siem_case_window: None,
        security_case: false,
        historical: false,
        case_activity: None,
        case_entity: None,
        incident_id: None,
        fence: Some(turn.fence.clone()),
        entity_case: None,
        detection: None,
    };
    if !f.cohort {
        // Before the open-incident lookup: creators that saw the same incidents name the same id.
        let known =
            infra::table::alert_incidents::incident_ids_for_alert(&f.org_id, &f.subject_id).await?;
        subject.incident_id = Some(finding_incident_id(f, &known));
        let Correlation { outcome, .. } = find_or_create_incident(
            &f.org_id,
            &f.dimensions,
            KeyType::AlertId,
            &subject,
            f.triggered_at,
            &reason,
            UNKNOWN_SERVICE,
            None,
            None,
        )
        .await?;
        return Ok(outcome);
    }
    // No AlertId lookup: a member's own open incident takes it back only inside the bounds.
    subject.fence_at(FenceStep::Lookup).await?;
    let cohort = cohort_of(f, config::utils::time::now_micros()).await?;
    subject.incident_id = cohort.next_id;
    if let Some(incident) = cohort.open {
        match join_cohort(f, &incident, &subject).await {
            Err(error) if archived_join(&error) => {}
            result => return result,
        }
    }
    create_new_incident(
        &f.org_id,
        &f.dimensions,
        KeyType::AlertId,
        &subject,
        f.triggered_at,
        &reason,
        UNKNOWN_SERVICE,
        None,
        None,
    )
    .await
}

/// Pages an incident never paged and decides an analysis never decided; a resolved one rests.
#[cfg(feature = "enterprise")]
async fn finish_finding_incident(
    f: &FindingIncident,
    incident_id: &str,
    pager: &dyn FindingPager,
    turn: &FindingTurn,
) -> Result<(), anyhow::Error> {
    let incident = infra::table::alert_incidents::get_rw(&f.org_id, incident_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("incident {}/{incident_id} is gone", f.org_id))?;
    if incident.status == "resolved" {
        return Ok(());
    }
    let record = match pager.record(&f.org_id, incident_id).await? {
        Some(record) => {
            if record.incident_id.is_none() {
                turn.held("linking the on-call record")?;
                pager.attach(&f.org_id, &record.id, incident_id).await?;
            }
            Some(record)
        }
        None if page_budget_holds(f, incident_id, pager, turn).await? => None,
        None => {
            turn.held("paging")?;
            let routed = pager
                .route(&f.org_id, incident_id, &f.page_title, &f.streams)
                .await;
            if let Some(e) = routed.error {
                return Err(e);
            }
            routed.record
        }
    };
    if incident.rca_run_id.is_some() || incident.rca_off_reason.is_some() {
        return Ok(());
    }
    turn.held("deciding the analysis")?;
    if let Some(reason) = start_new_incident_rca(&f.org_id, incident_id, record.as_ref()).await? {
        infra::table::alert_incidents::set_rca_off_reason(&f.org_id, incident_id, Some(reason))
            .await?;
    }
    Ok(())
}

/// Whether the org's page budget holds this incident's page back; a held incident never routes.
#[cfg(feature = "enterprise")]
async fn page_budget_holds(
    f: &FindingIncident,
    incident_id: &str,
    pager: &dyn FindingPager,
    turn: &FindingTurn,
) -> Result<bool, anyhow::Error> {
    use o2_enterprise::enterprise::autoobserve::paging_settings::page_budget_window_us;

    if budgeted_page(&f.org_id, incident_id).await?.is_some() {
        return Ok(true);
    }
    turn.held("checking the page budget")?;
    let limit = pager.pages_per_day(&f.org_id).await?;
    let now = config::utils::time::now_micros();
    let pages = pager
        .pages_since(&f.org_id, now - page_budget_window_us(), limit)
        .await?;
    let Some(spent) = page_budget_spent(limit, &pages, now) else {
        return Ok(false);
    };
    note_budgeted(&f.org_id, incident_id, &spent.id, limit).await?;
    Ok(true)
}

/// The newest team page once `limit` of them opened inside the window; one exactly a window old
/// is out, so no span one window long holds more than `limit`.
#[cfg(feature = "enterprise")]
fn page_budget_spent(
    limit: u32,
    pages: &[infra::table::oncall_responses::TeamPage],
    now: i64,
) -> Option<&infra::table::oncall_responses::TeamPage> {
    use o2_enterprise::enterprise::autoobserve::paging_settings::page_budget_window_us;

    let since = now - page_budget_window_us();
    let inside: Vec<_> = pages
        .iter()
        .filter(|p| p.team_id.is_some() && p.opened_at > since)
        .collect();
    if inside.len() < limit as usize {
        return None;
    }
    inside.into_iter().max_by_key(|p| p.opened_at)
}

#[cfg(feature = "enterprise")]
fn budgeted_key(incident_id: &str) -> String {
    use o2_enterprise::enterprise::autoobserve::names::kv::PAGE_BUDGETED_PREFIX;

    format!("{PAGE_BUDGETED_PREFIX}{incident_id}")
}

/// The finding's next incident id: a digest of org, finding and the incidents it already has.
#[cfg(feature = "enterprise")]
fn finding_incident_id(f: &FindingIncident, known: &[String]) -> String {
    use sha2::{Digest, Sha256};
    use svix_ksuid::KsuidLike;

    // No onset in it: every onset that saw the same incidents names the same id under the PK.
    let digest = Sha256::digest(format!(
        "{}\n{}\n{}",
        f.org_id,
        f.subject_id,
        known.join("\n")
    ));
    let mut bytes = [0u8; 20];
    bytes.copy_from_slice(&digest[..20]);
    svix_ksuid::Ksuid::from_bytes(bytes).to_string()
}

/// A cohort's next id: org, kind, dims and the newest incident of that kind with compatible dims.
#[cfg(feature = "enterprise")]
fn cohort_incident_id(f: &FindingIncident, latest: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    use svix_ksuid::KsuidLike;

    // No onset and no stream in it: two members racing past the lookup name one id under the PK.
    let kind = f
        .dimensions
        .get(FINDING_KIND_DIMENSION)
        .map_or("", String::as_str);
    let mut dims: Vec<String> = f.dims.iter().map(|(k, v)| format!("{k}={v}")).collect();
    dims.sort();
    let digest = Sha256::digest(format!(
        "{}\ncohort\n{kind}\n{}\n{}",
        f.org_id,
        dims.join("\n"),
        latest.unwrap_or("")
    ));
    let mut bytes = [0u8; 20];
    bytes.copy_from_slice(&digest[..20]);
    svix_ksuid::Ksuid::from_bytes(bytes).to_string()
}

/// One cluster turn per org and finding kind for cohort findings, so members never race to open.
#[cfg(feature = "enterprise")]
fn finding_turn_key(f: &FindingIncident) -> String {
    match (f.cohort, f.dimensions.get(FINDING_KIND_DIMENSION)) {
        (true, Some(kind)) => format!("cohort:{kind}"),
        _ => f.subject_id.clone(),
    }
}

#[cfg(feature = "enterprise")]
struct CohortLookup {
    open: Option<infra::table::entity::alert_incidents::Model>,
    next_id: Option<String>,
}

/// R6': the newest open incident of the finding's kind whose first onset is within the gap and
/// whose lead stream's catalogue dims are compatible with the finding's.
#[cfg(feature = "enterprise")]
async fn cohort_of(f: &FindingIncident, now: i64) -> Result<CohortLookup, anyhow::Error> {
    use o2_enterprise::enterprise::autoobserve::{
        page_routing::{catalogue, compatible, stream_dimensions},
        plugins::stream::{page_cohort_gap_us, page_cohort_max_age_us},
    };

    let kind = AlertKind::AutoObserve.as_str();
    let records = catalogue(&f.org_id).await;
    let same = |i: &infra::table::entity::alert_incidents::Model| {
        let dim = |k: &str| i.group_values.get(k).and_then(|v| v.as_str());
        let (Some(t), Some(n)) = (
            dim(FINDING_STREAM_TYPE_DIMENSION),
            dim(FINDING_STREAM_NAME_DIMENSION),
        ) else {
            return false;
        };
        dim(FINDING_KIND_DIMENSION) == f.dimensions.get(FINDING_KIND_DIMENSION).map(String::as_str)
            && compatible(&stream_dimensions(&records, t, n), &f.dims)
    };
    let newest =
        infra::table::alert_incidents::newest_with_alert_kind(&f.org_id, kind, COHORT_IDS_SCANNED)
            .await?;
    let latest = newest.iter().find(|i| same(i)).map(|i| i.id.clone());
    // Named before the open lookup, so a sibling created in between is joined, never skipped.
    let next_id = free_cohort_id(f, latest).await?;
    let gap = page_cohort_gap_us();
    // Anchored on the first member's onset, which a join never moves, so a cohort cannot drift.
    let open = infra::table::alert_incidents::open_with_alert_kind_since(
        &f.org_id,
        kind,
        now - page_cohort_max_age_us(),
    )
    .await?
    .into_iter()
    .find(|i| (f.triggered_at - i.first_alert_at).abs() <= gap && same(i));
    Ok(CohortLookup { open, next_id })
}

/// The cohort chain's first unused id, else a generated one: a taken id would join that incident.
#[cfg(feature = "enterprise")]
async fn free_cohort_id(
    f: &FindingIncident,
    latest: Option<String>,
) -> Result<Option<String>, anyhow::Error> {
    let mut id = cohort_incident_id(f, latest.as_deref());
    for _ in 0..COHORT_IDS_SCANNED {
        if infra::table::alert_incidents::get_rw(&f.org_id, &id)
            .await?
            .is_none()
        {
            return Ok(Some(id));
        }
        id = cohort_incident_id(f, Some(&id));
    }
    Ok(None)
}

/// Joins a cohort's open incident under the firing's locks; its page and analysis already ran.
#[cfg(feature = "enterprise")]
async fn join_cohort(
    f: &FindingIncident,
    incident: &infra::table::entity::alert_incidents::Model,
    subject: &CorrelationSubject<'_>,
) -> Result<IncidentCorrelationOutcome, anyhow::Error> {
    let reason = config::meta::alerts::incidents::CorrelationReason::AlertId.to_string();
    let joined =
        join_alert_id_incident(&f.org_id, incident, subject, f.triggered_at, &reason, None).await?;
    let incident_id = match joined {
        AlertIdJoin::HeldBy(holder) => holder,
        // A finding is placed once under its locks, a path the separation guard never refuses.
        AlertIdJoin::Separated => anyhow::bail!("finding {} refused as separated", f.subject_id),
        AlertIdJoin::Joined { .. } => {
            if let Err(e) = infra::table::incident_events::record_alert(
                &f.org_id,
                &incident.id,
                &f.subject_id,
                &f.title,
                f.triggered_at,
            )
            .await
            {
                log::error!(
                    "[Incidents] Failed to record alert event for incident {}/{}: {e}",
                    f.org_id,
                    incident.id
                );
            }
            incident.id.clone()
        }
    };
    Ok(IncidentCorrelationOutcome::ExistingAlertRepeated {
        incident_id,
        service_name: UNKNOWN_SERVICE.to_string(),
    })
}

/// A cohort's title counts its member streams; a failure only logs, the title is not the page.
#[cfg(feature = "enterprise")]
async fn retitle_cohort(org_id: &str, incident_id: &str) {
    let read = async {
        let incident = infra::table::alert_incidents::get_rw(org_id, incident_id).await?;
        let links = infra::table::alert_incidents::get_incident_alerts_rw(incident_id).await?;
        Ok::<_, infra::errors::Error>(incident.map(|i| (i, links)))
    };
    let (incident, links) = match read.await {
        Ok(Some(found)) => found,
        Ok(None) => return,
        Err(e) => {
            log::warn!("[incidents] reading cohort {org_id}/{incident_id} to retitle: {e}");
            return;
        }
    };
    let Some(title) = cohort_title_of(&incident, &links) else {
        return;
    };
    if incident.title.as_deref() == Some(title.as_str()) {
        return;
    }
    if let Err(e) = infra::table::alert_incidents::update_title(org_id, incident_id, &title).await {
        log::warn!("[incidents] retitling cohort {org_id}/{incident_id}: {e}");
    }
}

/// None for a lone member, whose title is already its own page title.
#[cfg(feature = "enterprise")]
fn cohort_title_of(
    incident: &infra::table::entity::alert_incidents::Model,
    links: &[infra::table::entity::alert_incident_alerts::Model],
) -> Option<String> {
    let members: std::collections::BTreeSet<&str> = links
        .iter()
        .filter(|l| l.alert_kind == AlertKind::AutoObserve.as_str())
        .map(|l| l.alert_id.as_str())
        .collect();
    if members.len() < 2 {
        return None;
    }
    let dim = |k: &str| incident.group_values.get(k).and_then(|v| v.as_str());
    Some(
        o2_enterprise::enterprise::autoobserve::plugins::stream::cohort_title(
            dim(FINDING_KIND_DIMENSION)?,
            dim(FINDING_STREAM_TYPE_DIMENSION)?,
            dim(FINDING_STREAM_NAME_DIMENSION)?,
            members.len(),
        ),
    )
}

/// The turn an incident's status changes wait on; one incident always maps to one lock.
fn incident_turn(incident_id: &str) -> &'static std::sync::Arc<tokio::sync::Mutex<()>> {
    use std::hash::{Hash, Hasher};

    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    incident_id.hash(&mut hasher);
    let turn = usize::try_from(hasher.finish() % INCIDENT_TURNS as u64).unwrap_or_default();
    &INCIDENT_TURN_LOCKS[turn]
}

/// The turn a finding's incident work waits on, so a detached attempt and its retry never overlap.
#[cfg(feature = "enterprise")]
fn finding_turn(subject_id: &str) -> &'static std::sync::Arc<tokio::sync::Mutex<()>> {
    use std::hash::{Hash, Hasher};

    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    subject_id.hash(&mut hasher);
    let turn = usize::try_from(hasher.finish() % FINDING_TURNS as u64).unwrap_or_default();
    &FINDING_TURN_LOCKS[turn]
}

/// One cluster lock per finding in an org, so every onset of it waits on the same turn.
#[cfg(feature = "enterprise")]
fn finding_lock_key(org_id: &str, subject_id: &str) -> String {
    format!("/autoobserve/finding/{org_id}/{subject_id}")
}

/// A muted firing never sends, and an acknowledged incident already has a person on it.
fn reopen_can_send(
    incident: &infra::table::entity::alert_incidents::Model,
    muted_by: Option<&str>,
) -> bool {
    muted_by.is_none()
        && incident.muted_by_downtime_id.is_none()
        && incident.status != "acknowledged"
}

/// Find an existing open incident or create a new one
#[allow(clippy::too_many_arguments)]
async fn find_or_create_incident(
    org_id: &str,
    group_values: &HashMap<String, String>,
    key_type: config::meta::alerts::incidents::KeyType,
    subject: &CorrelationSubject<'_>,
    triggered_at: i64,
    correlation_reason: &str,
    service_name: &str,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    muted_by: Option<&str>,
) -> Result<Correlation, anyhow::Error> {
    use config::meta::alerts::incidents::KeyType;

    // STEP 1: AlertId exact match, or a security case for the same entity within its window
    if key_type == KeyType::AlertId {
        subject.fence_at(FenceStep::Lookup).await?;
    }
    let span = subject
        .case_activity
        .map_or((triggered_at, triggered_at), |a| {
            (a.first_event_at, a.last_event_at)
        });
    // STEP 2 (Primary/Secondary, no case window) is the Venn match against open ops incidents:
    // Equal, NewIsSubset or NewIsSuperset join; PartialOverlap or Incompatible create.
    let lane = first_open::Lane::of(key_type, subject, span);
    let client = match lane {
        // The primary: a replica behind a just-opened incident would let the next firing open
        // another.
        first_open::Lane::Alert => infra::db::get_orm_client_rw().await,
        _ => infra::db::get_orm_client_ro().await,
    };
    let pairs = first_open::PairRead::Remembered;
    let found = first_open::look(
        client,
        org_id,
        group_values,
        subject,
        triggered_at,
        lane,
        pairs,
    );
    let found = match (found.await?, subject.entity_case.as_deref()) {
        (None, Some(id)) => infra::table::alert_incidents::get(org_id, id)
            .await?
            .filter(|case| case.status != "resolved")
            .map(|case| first_open::Found::Exact(Box::new(case))),
        (found, _) => found,
    };
    let mut rejected = Vec::new();
    if let Some(found) = found {
        let id = found.id().to_string();
        let join = join_found(
            found,
            org_id,
            group_values,
            key_type,
            subject,
            triggered_at,
            correlation_reason,
            service_name,
            eval_level,
            muted_by,
        );
        match join.await? {
            Some(joined) => return Ok(joined),
            None => rejected.push(id),
        }
    }

    let new = prepare_opening(
        org_id,
        group_values,
        key_type,
        subject,
        triggered_at,
        correlation_reason,
        eval_level,
        muted_by,
    )
    .await?;
    // Ends: every pass that does not return adds an incident no later pass can find again.
    loop {
        let recheck = first_open::Recheck {
            lane,
            rejected: &rejected,
        };
        let found = match first_open::open_rechecked(&new, recheck, service_name).await? {
            first_open::Opened::Correlated(correlation) => return Ok(correlation),
            first_open::Opened::Found(found) => found,
        };
        let id = found.id().to_string();
        let join = join_found(
            found,
            org_id,
            group_values,
            key_type,
            subject,
            triggered_at,
            correlation_reason,
            service_name,
            eval_level,
            muted_by,
        );
        match join.await? {
            Some(joined) => return Ok(joined),
            None => rejected.push(id),
        }
    }
}

/// Joins a found incident as its lane joins; `None` when it refuses the firing.
#[allow(clippy::too_many_arguments)]
async fn join_found(
    found: first_open::Found,
    org_id: &str,
    group_values: &HashMap<String, String>,
    key_type: config::meta::alerts::incidents::KeyType,
    subject: &CorrelationSubject<'_>,
    triggered_at: i64,
    correlation_reason: &str,
    service_name: &str,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    muted_by: Option<&str>,
) -> Result<Option<Correlation>, anyhow::Error> {
    let joined = match found {
        first_open::Found::Exact(incident) => {
            join_exact_incident(
                org_id,
                *incident,
                subject,
                triggered_at,
                correlation_reason,
                service_name,
                eval_level,
                muted_by,
            )
            .await
        }
        first_open::Found::Ops(existing) => {
            join_ops_incident(
                org_id,
                *existing,
                group_values,
                key_type,
                subject,
                triggered_at,
                correlation_reason,
                service_name,
                eval_level,
                muted_by,
            )
            .await
        }
    };
    match joined {
        Err(error) if archived_join(&error) => Ok(None),
        result => result,
    }
}

fn archived_join(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref::<infra::errors::Error>(),
        Some(infra::errors::Error::OtherError(inner))
            if inner.is::<infra::table::alert_incidents::ArchivedIncident>()
    )
}

/// STEP 1's join of the incident its alert id or security case matched; `None` when separated.
#[allow(clippy::too_many_arguments)]
async fn join_exact_incident(
    org_id: &str,
    incident: infra::table::entity::alert_incidents::Model,
    subject: &CorrelationSubject<'_>,
    triggered_at: i64,
    correlation_reason: &str,
    service_name: &str,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    muted_by: Option<&str>,
) -> Result<Option<Correlation>, anyhow::Error> {
    let (is_new_alert_type, reopened) = match join_alert_id_incident(
        org_id,
        &incident,
        subject,
        triggered_at,
        correlation_reason,
        muted_by,
    )
    .await?
    {
        AlertIdJoin::Joined {
            new_alert_type,
            reopened,
        } => (new_alert_type, reopened),
        AlertIdJoin::HeldBy(incident_id) => {
            return Ok(Some(Correlation::existing(
                IncidentCorrelationOutcome::ExistingAlertRepeated {
                    incident_id,
                    service_name: service_name.to_string(),
                },
            )));
        }
        AlertIdJoin::Separated => return Ok(None),
    };
    let alert_id = subject.id.clone();
    if is_new_alert_type && let Some(entity) = subject.case_entity.as_ref() {
        retitle_growing_case(org_id, &incident, entity).await;
    }
    let another_detection = is_new_alert_type
        && subject.detection.as_ref().is_some_and(|d| {
            o2_enterprise::enterprise::security::cases::joins_another_detection(
                &incident.group_values,
                &d.key,
            )
        });

    // The write decides under its row lock, so two firings cannot both take the reopen.
    let after_reopen = match infra::table::incident_events::record_alert(
        org_id,
        &incident.id,
        &alert_id,
        &subject.name,
        triggered_at,
    )
    .await
    {
        Ok(waited) => waited == Some(true) && reopen_can_send(&incident, muted_by),
        Err(e) => {
            log::error!(
                "[Incidents] Failed to record alert event for incident {org_id}/{}: {e}",
                incident.id
            );
            false
        }
    };

    if muted_by.is_none()
        && !reopened
        && let Err(e) = crate::incidents::send_incident_event_trigger(
            org_id,
            &incident.id,
            IncidentEvent::alert(&alert_id, &subject.name, triggered_at),
        )
        .await
    {
        log::error!(
            "error triggering workflow for alert added for {org_id} incident id {} : {e}",
            incident.id
        );
    }

    spawn_topology_enrichment(
        org_id,
        &incident.id,
        service_name,
        &alert_id,
        &subject.name,
        triggered_at,
    );
    if reopened {
        // Recomputed from the un-muting firing, so "opened" carries the right level.
        return Ok(Some(Correlation::existing(
            escalate_then_reopen(
                org_id,
                &incident.id,
                escalate_severity(org_id, &incident, subject, eval_level),
                reopened_after_mute(org_id, incident.id.clone(), service_name, &alert_id),
            )
            .await,
        )));
    }

    let raise = escalated_severity(&incident.severity, subject.severity, eval_level);
    // A muted firing must not raise the severity silently; the un-muting firing does it.
    let escalated = !firing_is_muted(muted_by, &incident, reopened)
        && escalate_severity(org_id, &incident, subject, eval_level).await?;
    if another_detection && let Some(detection) = subject.detection.as_ref() {
        record_detection_joined(
            org_id,
            &incident,
            &subject.id,
            &subject.name,
            detection,
            raise.filter(|_| escalated),
        )
        .await;
    }
    if escalated {
        return Ok(Some(Correlation::existing(
            IncidentCorrelationOutcome::SeverityEscalated {
                incident_id: incident.id,
                service_name: service_name.to_string(),
            },
        )));
    }

    if is_new_alert_type {
        return Ok(Some(Correlation::existing(
            IncidentCorrelationOutcome::NewAlertTypeJoined {
                incident_id: incident.id,
                service_name: service_name.to_string(),
            },
        )));
    }
    Ok(Some(Correlation::existing(
        IncidentCorrelationOutcome::repeated(incident.id, service_name.to_string(), after_reopen),
    )))
}

/// STEP 2's join of the open ops incident the firing's dimensions matched; `None` when separated.
#[allow(clippy::too_many_arguments)]
async fn join_ops_incident(
    org_id: &str,
    existing: infra::table::entity::alert_incidents::Model,
    group_values: &HashMap<String, String>,
    key_type: config::meta::alerts::incidents::KeyType,
    subject: &CorrelationSubject<'_>,
    triggered_at: i64,
    correlation_reason: &str,
    service_name: &str,
    eval_level: Option<config::meta::alerts::level::AlertLevel>,
    muted_by: Option<&str>,
) -> Result<Option<Correlation>, anyhow::Error> {
    use config::meta::alerts::incidents::{DimensionRelationship, KeyType};
    use infra::table::alert_incidents::Linked;

    let existing_key_type = KeyType::from_stored(&existing.key_type);

    let existing_dims: HashMap<String, String> =
        serde_json::from_value(existing.group_values.clone()).unwrap_or_default();

    let relationship = DimensionRelationship::check(&existing_dims, group_values);

    let mut merged_dims = existing_dims.clone();
    let dimensions_changed = merge_dimensions(&mut merged_dims, group_values, &existing.id);

    let (linked, (reopened, remembered)) = join_then_unmute(
        infra::table::alert_incidents::add_labelled_alert_to_incident(
            &existing.id,
            &subject.first_alert(correlation_reason),
            triggered_at,
        ),
        async |linked: &Linked| {
            unmute_after_join(org_id, &existing, subject, muted_by, linked).await
        },
    )
    .await?;
    let Linked::Joined {
        new_alert_type: is_new_alert_type,
    } = linked
    else {
        return Ok(None);
    };

    // The write decides under its row lock, so two firings cannot both take the reopen.
    let recorded = match infra::table::incident_events::record_alert(
        org_id,
        &existing.id,
        &subject.id,
        &subject.name,
        triggered_at,
    )
    .await
    {
        Ok(recorded) => recorded,
        Err(e) => {
            log::error!(
                "[Incidents] Failed to record alert event for incident {org_id}/{}: {e}",
                existing.id
            );
            Some(false)
        }
    };
    let after_reopen = recorded == Some(true) && reopen_can_send(&existing, muted_by);

    // A firing a move out already took starts no workflow in the incident it left.
    if recorded.is_some()
        && !is_new_alert_type
        && muted_by.is_none()
        && !reopened
        && let Err(e) = crate::incidents::send_incident_event_trigger(
            org_id,
            &existing.id,
            IncidentEvent::alert(&subject.id, &subject.name, triggered_at),
        )
        .await
    {
        log::error!(
            "error triggering workflow for incident created for {org_id} incident id {} : {e}",
            existing.id
        );
    }

    // The primary: an incident found under the create lock may not be on a replica yet.
    let updated = infra::table::alert_incidents::get_rw(org_id, &existing.id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Incident not found"))?;

    if matches!(relationship, DimensionRelationship::NewIsSuperset)
        && existing_key_type.can_upgrade_to(key_type)
    {
        // Upgrade group_values AND key_type
        let old_key_type_str = existing.key_type.clone();
        let new_key_type_str = key_type.to_string();
        infra::table::alert_incidents::upgrade_incident_group_values(
            org_id,
            &existing.id,
            serde_json::to_value(&merged_dims)?,
            &new_key_type_str,
            updated.alert_count,
            updated.last_alert_at,
        )
        .await?;

        if let Err(e) = append_event_unless_muted(
            org_id,
            &existing.id,
            config::meta::alerts::incidents::IncidentEvent::dimensions_upgraded(
                old_key_type_str,
                new_key_type_str,
            ),
            firing_is_muted(muted_by, &existing, reopened),
        )
        .await
        {
            log::error!(
                "[Incidents] Failed to record dimensions upgrade event: org_id: {org_id}, error: {e}"
            );
        }
    } else if dimensions_changed {
        infra::table::alert_incidents::update_incident_metadata(
            org_id,
            &existing.id,
            updated.alert_count,
            updated.last_alert_at,
            Some(serde_json::to_value(&merged_dims)?),
            None,
        )
        .await?;
    }

    #[cfg(feature = "enterprise")]
    if o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        && !config::get_config().common.local_mode
        && let Err(e) = o2_enterprise::enterprise::super_cluster::queue::incidents_add_alert(
            org_id,
            &existing.id,
            &subject.first_alert(correlation_reason),
            triggered_at,
        )
        .await
    {
        log::error!(
            "[SUPER_CLUSTER] Failed to publish incident add_alert: org_id: {org_id}, error: {e}"
        );
    }

    spawn_topology_enrichment(
        org_id,
        &existing.id,
        service_name,
        &subject.id,
        &subject.name,
        triggered_at,
    );
    if reopened {
        let reopen = escalate_then_reopen(
            org_id,
            &existing.id,
            escalate_severity(org_id, &existing, subject, eval_level),
            reopened_after_mute(org_id, existing.id.clone(), service_name, &subject.id),
        )
        .await;
        // After the raise, so a move out's put-back sees it; the caller starts the analysis.
        if is_new_alert_type && !remembered && subject.membership_checked() {
            spawn_membership_check(org_id, &existing.id, &subject.id, false, muted_by);
        }
        return Ok(Some(Correlation::existing(reopen)));
    }

    if is_new_alert_type {
        // A new alert type changes the picture: a fresh run, unless the check moves it out.
        if subject.membership_checked() {
            membership_on_join(org_id, &existing.id, &subject.id, muted_by, remembered).await;
        } else if muted_by.is_none() {
            start_automatic_rca(
                org_id,
                &existing.id,
                config::meta::alerts::rca_runs::RunTrigger::AutoNewAlertType,
                config::meta::alerts::rca_runs::AutoRunOpts::for_trigger(
                    config::meta::alerts::rca_runs::RunTrigger::AutoNewAlertType,
                )
                .paged_by(&subject.id),
            )
            .await;
        }
        Ok(Some(Correlation::existing(
            IncidentCorrelationOutcome::NewAlertTypeJoined {
                incident_id: existing.id,
                service_name: service_name.to_string(),
            },
        )))
    } else {
        Ok(Some(Correlation::existing(
            IncidentCorrelationOutcome::repeated(
                existing.id,
                service_name.to_string(),
                after_reopen,
            ),
        )))
    }
}

/// Sets up a moved-out alert's own incident: a still-firing one notifies, routes and starts its
/// analysis like any new incident; a recovered one opens resolved and sends nothing.
pub async fn after_member_removed(
    org_id: &str,
    incident_id: &str,
    removal: &infra::table::alert_incidents::MemberRemoval,
    muted_by: Option<&str>,
) {
    settle_after_change(org_id, incident_id, &removal.latest.alert_id).await;
    let (firing, moved_to) = (&removal.latest, &removal.moved_to);
    let definition = crate::db::alerts::alert::get_alert_from_cache(org_id, &firing.alert_id).await;
    let kind = AlertKind::from_stored(&firing.alert_kind);
    let external = if kind == AlertKind::External {
        match infra::table::external_alerts::get_by_id(org_id, &firing.alert_id).await {
            Ok(external) => external,
            Err(e) => {
                log::error!(
                    "[incidents] Could not read removed external alert {}: {e}",
                    firing.alert_id
                );
                None
            }
        }
    } else {
        None
    };
    let mut base_destinations = definition
        .as_ref()
        .map_or_else(Vec::new, |(_, alert)| alert.destinations.clone());
    if let Some(external) = &external {
        match infra::table::incident_integrations::list_by_org(org_id).await {
            Ok(integrations) => {
                if let Some(integration) = integrations
                    .into_iter()
                    .find(|i| i.id == external.integration_id)
                {
                    base_destinations = integration.destinations;
                }
            }
            Err(e) => log::error!(
                "[incidents] Could not read removed alert's integration destinations: {e}"
            ),
        }
    }
    let severity = external
        .as_ref()
        .and_then(|e| e.severity.parse().ok())
        .or_else(|| {
            definition
                .as_ref()
                .and_then(|(_, alert)| alert.priority)
                .map(|priority| {
                    o2_enterprise::enterprise::alerts::incidents::determine_severity(Some(
                        priority.as_str(),
                    ))
                    .parse()
                    .unwrap_or(config::meta::alerts::incidents::IncidentSeverity::P3)
                })
        });
    let labels: HashMap<String, String> = firing
        .labels
        .as_deref()
        .and_then(|labels| serde_json::from_str(labels).ok())
        .unwrap_or_default();
    let row: Map<String, Value> = labels
        .iter()
        .map(|(key, value)| (key.clone(), Value::String(value.clone())))
        .collect();
    let subject = CorrelationSubject {
        id: firing.alert_id.clone(),
        name: firing.alert_name.clone(),
        org_id: org_id.to_string(),
        kind,
        base_destinations,
        severity,
        evaluated_severity: None,
        title_inputs: definition
            .as_ref()
            .map(|(_, alert)| super::incident_title::TitleInputs {
                alert,
                result_row: &row,
                notify_rows: &[],
                labels: &labels,
            }),
        labels: firing.labels.clone(),
        case_title: None,
        siem_case_window: None,
        security_case: false,
        historical: false,
        case_activity: None,
        case_entity: None,
        incident_id: None,
        fence: None,
        entity_case: None,
        detection: None,
    };
    let identity = crate::db::system_settings::get_service_identity_config(org_id).await;
    let groups = crate::db::system_settings::get_semantic_field_groups(org_id).await;
    let found = query_service_discovery_key(org_id, &labels, &identity, &groups).await;
    let service_name = extract_service_name_parallel(&labels, &groups, &found);
    let no_dimensions = HashMap::new();
    // Each moved firing keeps the level it was evaluated at; the alert's level is the fallback.
    let stored = infra::table::alert_incidents::get_incident_alerts_rw(moved_to).await;
    let severity = match stored
        .as_deref()
        .map(infra::table::alert_incidents::stored_severity)
    {
        Ok(Some(level)) => level.to_string(),
        _ => opening_severity(&subject, None),
    };
    let earlier_firings: Vec<i64> = stored.as_deref().map_or_else(
        |_| Vec::new(),
        |rows| {
            let earlier = rows.iter().rev().filter(|f| {
                f.alert_id == firing.alert_id && f.alert_fired_at < firing.alert_fired_at
            });
            earlier.map(|f| f.alert_fired_at).collect()
        },
    );
    let title = opening_title(org_id, &subject, &no_dimensions, firing.alert_fired_at).await;
    use config::meta::alerts::incidents::IncidentEventType;
    // Under the lock and only before any recorded change, so a person's level made meanwhile stays.
    let opening = |inputs: infra::table::alert_incidents::SeverityPlan<'_>| {
        let changed = inputs.events.iter().any(|e| {
            matches!(
                e.event_type,
                IncidentEventType::SeverityUpgrade { .. }
                    | IncidentEventType::SeverityOverride { .. }
            )
        });
        let (from, to) = (inputs.current.parse().ok()?, severity.parse().ok()?);
        let reason = format!("opening level of alert '{}'", firing.alert_name);
        (!changed).then(|| {
            (
                severity.clone(),
                IncidentEvent::severity_upgrade(from, to, reason),
            )
        })
    };
    let named = async {
        infra::table::alert_incidents::replan_severity(org_id, moved_to, opening).await?;
        infra::table::alert_incidents::update_title(org_id, moved_to, &title).await
    };
    if let Err(e) = named.await {
        log::error!("[incidents] Removed alert's incident {moved_to} keeps its first title: {e}");
    }
    let firing_now = moved_still_firing(removal).await;
    let opened = Opened {
        incident_id: moved_to,
        key_type: config::meta::alerts::incidents::KeyType::AlertId,
        severity: &severity,
        group_values: &no_dimensions,
        title,
        triggered_at: firing.alert_fired_at,
        earlier_firings: &earlier_firings,
        service_name: &service_name,
        muted_by,
        replicate: false,
        notify: firing_now,
    };
    if let Err(e) = announce_opened(org_id, &subject, opened).await {
        log::error!("[incidents] Moved alert's incident {moved_to} not fully announced: {e:#}");
    }
    if firing_now && muted_by.is_none() {
        start_removed_member_incident(org_id, moved_to, firing, &subject).await;
    }
    // A recovery that resolved the firings while they moved leaves this incident with none open.
    settle_after_change(org_id, moved_to, &firing.alert_id).await;
}

/// The resolve check under the incident's turn, after its members changed outside a firing.
pub async fn settle_after_change(org_id: &str, incident_id: &str, alert_id: &str) {
    settle_after_change_with(org_id, incident_id, alert_id, &ClusterIncidentTurns).await;
}

/// [settle_after_change] behind its turns seam; a failed attempt or follow-up step is retried.
async fn settle_after_change_with(
    org_id: &str,
    incident_id: &str,
    alert_id: &str,
    turns: &dyn IncidentTurns,
) {
    // No recovery event follows a member change, so only this retry can finish its steps.
    let attempts = infra::scheduler::get_scheduler_max_retries().max(1);
    let mut repair = false;
    for attempt in 1..=attempts {
        let settled = match turns.take(org_id, incident_id).await {
            // An attempt that held the turn may have resolved without finishing its steps.
            Ok(turn) => {
                let settled = settle_in_turn(org_id, incident_id, repair, turn).await;
                repair = true;
                settled
            }
            Err(e) => Err(e.context("no turn")),
        };
        let Err(e) = settled else {
            return;
        };
        if attempt == attempts {
            log::error!(
                "[incidents] Resolve check of {org_id}/{incident_id} after moving alert {alert_id} failed, attempt {attempt}/{attempts}: {e:#}"
            );
            return;
        }
        log::warn!(
            "[incidents] Resolve check of {org_id}/{incident_id} after moving alert {alert_id} failed, attempt {attempt}/{attempts}: {e:#}"
        );
        tokio::time::sleep(RECOVERY_RETRY_DELAY).await;
    }
}

/// One attempt of [settle_after_change_with]; Err while a follow-up step is left unfinished.
async fn settle_in_turn(
    org_id: &str,
    incident_id: &str,
    repair: bool,
    turn: IncidentTurn,
) -> Result<(), anyhow::Error> {
    let settled = settle_resolution(org_id, incident_id, false, repair, turn.fence.as_ref()).await;
    turn.end().await;
    let incident = settled?;
    let (_, repairs) = FiringResolve {
        unpublished: false,
        incident,
    }
    .outcome();
    finished(false, repairs.as_ref())?;
    Ok(())
}

async fn start_removed_member_incident(
    org_id: &str,
    incident_id: &str,
    firing: &infra::table::entity::alert_incident_alerts::Model,
    subject: &CorrelationSubject<'_>,
) {
    let definition = subject.title_inputs.as_ref().map(|inputs| inputs.alert);
    let mut routed = None;
    if let Some(inputs) = &subject.title_inputs
        && o2_enterprise::enterprise::oncall::is_enabled()
    {
        let alert = inputs.alert;
        let semantic_groups = crate::db::system_settings::get_semantic_field_groups(org_id).await;
        let dimensions = o2_enterprise::enterprise::oncall::routing::dimensions_for_alert(
            &semantic_groups,
            &alert.query_condition,
            inputs.result_row,
        );
        let title = match infra::table::alert_incidents::get(org_id, incident_id).await {
            Ok(Some(incident)) => incident.title.unwrap_or_else(|| firing.alert_name.clone()),
            _ => firing.alert_name.clone(),
        };
        let result = route_new_incident(
            org_id,
            incident_id,
            &title,
            alert
                .priority
                .unwrap_or(config::meta::oncall::DEFAULT_PAGING_PRIORITY),
            alert.oncall_team.as_deref(),
            &dimensions,
        )
        .await;
        if let Some(error) = result.error {
            log::error!("[incidents] Removed member's incident routing failed: {error:#}");
        }
        routed = result.record;
    }
    if let Err(error) = start_new_incident_rca(org_id, incident_id, routed.as_ref()).await {
        log::error!("[INCIDENTS::RCA] {error:#}");
    }
    crate::autoresolve::triggers::on_incident_created(org_id, incident_id, &firing.alert_id);
    let destinations =
        collect_incident_destinations(org_id, incident_id, &subject.base_destinations).await;
    if let Some(alert) = definition {
        send_incident_notifications(
            alert,
            &[],
            None,
            None,
            incident_id,
            "new_incident_created",
            firing.alert_fired_at,
            &destinations,
        )
        .await;
    } else {
        let send = IncidentSend {
            ctx: subject_notification_context(org_id, &firing.alert_name, firing.alert_fired_at)
                .await,
            dest_names: destinations,
            alert_template: None,
        };
        send_incident_notifications_inner(org_id, incident_id, "new_incident_created", vec![send])
            .await;
    }
}

/// Read on the primary right before the moved incident's effects, so a recovery that resolved its
/// firings during setup leaves it silent; a failed read keeps the move's snapshot.
async fn moved_still_firing(removal: &infra::table::alert_incidents::MemberRemoval) -> bool {
    if !removal.still_firing() {
        return false;
    }
    let moved = &removal.moved_to;
    match infra::table::alert_incidents::get_incident_alerts_rw(moved).await {
        Ok(firings) => firings.iter().any(|f| f.resolved_at.is_none()),
        Err(e) => {
            log::warn!("[incidents] firings of moved incident {moved} not read: {e}");
            true
        }
    }
}

/// A remembered related pair starts the new-alert run now; else the check decides off the path.
async fn membership_on_join(
    org_id: &str,
    incident_id: &str,
    alert_id: &str,
    muted_by: Option<&str>,
    remembered: bool,
) {
    use config::meta::alerts::rca_runs::{AutoRunOpts, RunTrigger};

    let unmuted = muted_by.is_none();
    if !remembered {
        spawn_membership_check(org_id, incident_id, alert_id, unmuted, muted_by);
    } else if unmuted {
        start_automatic_rca(
            org_id,
            incident_id,
            RunTrigger::AutoNewAlertType,
            AutoRunOpts::for_trigger(RunTrigger::AutoNewAlertType).paged_by(alert_id),
        )
        .await;
    }
}

/// Runs the check off the join path; an unrelated alert moves out, else `then_rca` starts the run.
fn spawn_membership_check(
    org_id: &str,
    incident_id: &str,
    alert_id: &str,
    then_rca: bool,
    muted_by: Option<&str>,
) {
    use config::meta::alerts::rca_runs::{AutoRunOpts, RunTrigger};
    use o2_enterprise::enterprise::alerts::incident_membership as membership;

    let (org, incident, alert) = (
        org_id.to_string(),
        incident_id.to_string(),
        alert_id.to_string(),
    );
    let muted_by = muted_by.map(str::to_string);
    tokio::spawn(async move {
        match membership::check(&org, &incident, &alert, muted_by.as_deref()).await {
            Some(removal) => {
                after_member_removed(&org, &incident, &removal, muted_by.as_deref()).await;
            }
            _ if then_rca => {
                start_automatic_rca(
                    &org,
                    &incident,
                    RunTrigger::AutoNewAlertType,
                    AutoRunOpts::for_trigger(RunTrigger::AutoNewAlertType).paged_by(&alert),
                )
                .await;
            }
            _ => {}
        }
    });
}

/// After a dimension join: a remembered related pair for a new alert, then the un-mute.
async fn unmute_after_join(
    org_id: &str,
    incident: &infra::table::entity::alert_incidents::Model,
    subject: &CorrelationSubject<'_>,
    muted_by: Option<&str>,
    linked: &infra::table::alert_incidents::Linked,
) -> (bool, bool) {
    use o2_enterprise::enterprise::alerts::incident_membership as membership;

    let infra::table::alert_incidents::Linked::Joined { new_alert_type } = *linked else {
        return (false, false);
    };
    let remembered = new_alert_type
        && subject.membership_checked()
        && membership::apply_memory(org_id, &incident.id, &subject.id, &subject.name).await;
    (
        unmute_for_firing(org_id, incident, muted_by, &subject.id).await,
        remembered,
    )
}

pub async fn model_to_incident(
    db_model: infra::table::entity::alert_incidents::Model,
) -> Result<Incident, anyhow::Error> {
    model_to_incident_with(infra::db::get_orm_client_ro().await, db_model).await
}

/// The detail view: the incident, its RCA runs and the alert definitions `user_id` may read.
pub async fn get_incident_with_alerts(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
) -> Result<Option<IncidentWithAlerts>, anyhow::Error> {
    let custom_fields = common::meta::incidents_v2::incidents_v2_enabled();
    let db = if custom_fields {
        infra::db::get_orm_client_rw().await
    } else {
        infra::db::get_orm_client_ro().await
    };
    let mut found = incident_with_alerts(
        db,
        org_id,
        incident_id,
        true,
        |alert_id: String, folder_id: String| async move {
            can_read_alert(org_id, user_id, &alert_id, &folder_id).await
        },
    )
    .await?;
    if let Some(found) = found.as_mut() {
        add_declared_sources(db, org_id, std::slice::from_mut(&mut found.incident)).await?;
        if custom_fields {
            custom_fields::populate(&mut found.incident).await?;
        }
        crate::service_identity::display_feed::ensure(org_id).await;
        let identities = crate::service_identity::display_feed::identities(org_id).await;
        crate::service_identity::display_feed::decorate_incident(
            org_id,
            &mut found.incident,
            &identities,
        );
    }
    Ok(found)
}

/// [get_incident_with_alerts] without the RCA runs, for callers that never read them.
pub async fn get_incident_with_triggers(
    org_id: &str,
    incident_id: &str,
) -> Result<Option<IncidentWithAlerts>, anyhow::Error> {
    incident_with_alerts(
        infra::db::get_orm_client_ro().await,
        org_id,
        incident_id,
        false,
        |_, _| std::future::ready(true),
    )
    .await
}

/// Whether `user_id` may GET the alert, checked as the `GET /v2/{org}/alerts/{id}` route checks it.
#[cfg(feature = "enterprise")]
async fn can_read_alert(org_id: &str, user_id: &str, alert_id: &str, folder_id: &str) -> bool {
    !o2_openfga::config::get_config().enabled
        || crate::auth::check_permissions(
            alert_id,
            org_id,
            user_id,
            "alerts",
            "GET",
            Some(folder_id),
            false,
            true,
            false,
        )
        .await
}

#[cfg(not(feature = "enterprise"))]
async fn can_read_alert(_org_id: &str, _user_id: &str, _alert_id: &str, _folder_id: &str) -> bool {
    true
}

/// The alerts, given as `(alert_id, folder_id, alert)`, and composites that `can_read` allows.
async fn readable_definitions<F>(
    alerts: Vec<(String, String, Alert)>,
    composites: Vec<CompositeAlertSummary>,
    can_read: impl Fn(String, String) -> F,
) -> (Vec<Alert>, Vec<CompositeAlertSummary>)
where
    F: Future<Output = bool>,
{
    let mut readable_alerts = Vec::with_capacity(alerts.len());
    for (alert_id, folder_id, alert) in alerts {
        if can_read(alert_id, folder_id).await {
            readable_alerts.push(alert);
        }
    }
    let mut readable_composites = Vec::with_capacity(composites.len());
    for composite in composites {
        if can_read(composite.id.clone(), composite.folder_id.clone()).await {
            readable_composites.push(composite);
        }
    }
    (readable_alerts, readable_composites)
}

async fn incident_with_alerts<F>(
    db: &sea_orm::DatabaseConnection,
    org_id: &str,
    incident_id: &str,
    with_rca_runs: bool,
    can_read: impl Fn(String, String) -> F,
) -> Result<Option<IncidentWithAlerts>, anyhow::Error>
where
    F: Future<Output = bool>,
{
    let incident = match infra::table::alert_incidents::get_with(db, org_id, incident_id).await? {
        Some(i) => i,
        None => return Ok(None),
    };

    let incident_alerts =
        infra::table::alert_incidents::get_incident_alerts_with(db, incident_id).await?;

    // Store org_id before moving incident
    let incident_org_id = incident.org_id.clone();

    // Without the runs the detail still carries the run summary.
    let rca = if with_rca_runs {
        match super::rca_runs::rca_detail(org_id, &incident).await {
            Ok(rca) => Some(rca),
            Err(e) => {
                log::warn!("[incidents] Failed to read RCA runs for {org_id}/{incident_id}: {e}");
                None
            }
        }
    } else {
        None
    };

    // Convert to config types
    let security_case = incident.security_case;
    let mut incident_data = model_to_incident_with(db, incident).await?;
    if let Some(rca) = rca {
        incident_data.rca = rca;
    }

    // Fix alert_count from actual triggers (source of truth)
    // This heals any inconsistencies from race conditions or historical bugs
    let actual_count = incident_alerts.len() as i32;
    if !keeps_stored_count(security_case, incident_data.alert_count, actual_count)
        && incident_data.alert_count != actual_count
    {
        log::warn!(
            "[incidents] Incident {}/{} alert_count mismatch: stored={}, actual={}. Using actual count.",
            org_id,
            incident_id,
            incident_data.alert_count,
            actual_count
        );
        incident_data.alert_count = actual_count;
    }

    // Convert incident_alerts to triggers
    let v2_enabled = common::meta::incidents_v2::incidents_v2_enabled();
    let mut triggers: Vec<IncidentAlert> = incident_alerts
        .iter()
        .map(|a| IncidentAlert {
            incident_id: a.incident_id.clone(),
            alert_id: a.alert_id.clone(),
            alert_name: a.alert_name.clone(),
            alert_kind: AlertKind::from_stored(&a.alert_kind),
            alert_fired_at: a.alert_fired_at,
            severity: if v2_enabled { a.severity.clone() } else { None },
            correlation_reason: a
                .correlation_reason
                .as_ref()
                .and_then(|r| r.parse::<CorrelationReason>().ok())
                .unwrap_or(CorrelationReason::AlertId),
            created_at: a.created_at,
            source_url: None,
            labels: a
                .labels
                .as_deref()
                .and_then(|l| serde_json::from_str(l).ok()),
            annotations: None,
            detected_source: None,
        })
        .collect();

    // Enrich external-kind triggers with data from the external_alerts table.
    // Internal alerts are left untouched (their details are hydrated below via
    // the live-fetch path).
    let external_ids: Vec<String> = triggers
        .iter()
        .filter(|t| t.alert_kind == AlertKind::External)
        .map(|t| t.alert_id.clone())
        .collect();

    if !external_ids.is_empty() {
        match infra::table::external_alerts::get_by_ids(&incident_org_id, &external_ids).await {
            Ok(records) => {
                let records_by_id: std::collections::HashMap<_, _> =
                    records.into_iter().map(|r| (r.id.clone(), r)).collect();

                for trigger in triggers
                    .iter_mut()
                    .filter(|t| t.alert_kind == AlertKind::External)
                {
                    if let Some(record) = records_by_id.get(&trigger.alert_id) {
                        trigger.source_url = record.source_url.clone();
                        // The firing's own labels win; the record's latest payload is the fallback.
                        if trigger.labels.is_none() {
                            trigger.labels = serde_json::from_value(record.labels.clone()).ok();
                        }
                        trigger.annotations = record
                            .last_payload
                            .get("annotations")
                            .and_then(|a| serde_json::from_value(a.clone()).ok());
                        trigger.detected_source = Some(record.detected_source.clone());
                    }
                }
            }
            Err(e) => {
                log::warn!(
                    "[incidents] Failed to fetch external alert details for incident {}/{}: {}",
                    incident_org_id,
                    incident_id,
                    e
                );
            }
        }
    }

    let mut seen_alert_ids = std::collections::HashSet::new();
    let mut alerts = Vec::new();
    let mut composite_alerts = Vec::new();
    for trigger in &incident_alerts {
        if !seen_alert_ids.insert(trigger.alert_id.as_str()) {
            continue;
        }
        let Ok(alert_ksuid) = trigger.alert_id.parse() else {
            continue;
        };
        match super::alert::get_by_id(db, &incident_org_id, alert_ksuid).await {
            Ok((folder, alert)) => alerts.push((trigger.alert_id.clone(), folder.folder_id, alert)),
            Err(e) => {
                // A composite has no `alerts` row, so fall back to the composite graph (§9.6).
                match super::composite::get_composite(&incident_org_id, &trigger.alert_id).await {
                    Ok(Some(composite)) => {
                        composite_alerts.push(CompositeAlertSummary {
                            id: composite.definition.id,
                            name: composite.definition.name,
                            alert_type: "composite".to_string(),
                            enabled: composite.definition.enabled,
                            folder_id: composite.definition.folder_id,
                        });
                    }
                    Ok(None) => {
                        log::warn!(
                            "Failed to fetch alert details for {}/{}: {}",
                            incident_org_id,
                            trigger.alert_id,
                            e
                        );
                    }
                    Err(composite_error) => {
                        log::warn!(
                            "Failed to fetch composite details for {}/{}: {}",
                            incident_org_id,
                            trigger.alert_id,
                            composite_error
                        );
                    }
                }
            }
        }
    }
    let (alerts, composite_alerts) = readable_definitions(alerts, composite_alerts, can_read).await;

    Ok(Some(IncidentWithAlerts {
        incident: incident_data,
        triggers,
        alerts,
        composite_alerts,
        no_impact_resolutions: Vec::new(),
        chat: Vec::new(),
    }))
}

/// List incidents for an organization
pub async fn list_incidents(
    org_id: &str,
    status: Option<&str>,
    limit: u64,
    offset: u64,
) -> Result<(Vec<Incident>, u64), anyhow::Error> {
    list_incidents_filtered(
        org_id,
        status,
        infra::table::alert_incidents::CaseFilter::All,
        limit,
        offset,
    )
    .await
}

/// List incidents, keeping only the security cases `cases` allows.
pub async fn list_incidents_filtered(
    org_id: &str,
    status: Option<&str>,
    cases: infra::table::alert_incidents::CaseFilter,
    limit: u64,
    offset: u64,
) -> Result<(Vec<Incident>, u64), anyhow::Error> {
    // Get total count before pagination
    let total = infra::table::alert_incidents::count_filtered(org_id, status, cases).await?;

    let incidents =
        infra::table::alert_incidents::list_filtered(org_id, status, cases, limit, offset).await?;
    let mut incidents_list = incidents_with_counts(incidents).await?;

    crate::service_identity::display_feed::ensure(org_id).await;
    let identities = crate::service_identity::display_feed::identities(org_id).await;
    for incident in &mut incidents_list {
        crate::service_identity::display_feed::decorate_incident(org_id, incident, &identities);
    }
    Ok((incidents_list, total))
}

/// One page of the list; `service` and `q` read `group_values`, so they match in Rust.
pub async fn list_incidents_page(
    org_id: &str,
    query: &infra::table::alert_incidents::ListPageQuery,
    service: Option<&str>,
    q: Option<&str>,
) -> Result<(Vec<Incident>, infra::table::alert_incidents::ListPage), anyhow::Error> {
    let (service, needle) = list_search_terms(service, q);
    let keep = |row: &infra::table::alert_incidents::ListCandidate| {
        service.is_none_or(|service| {
            row.group_values.get("service").and_then(|v| v.as_str()) == Some(service)
        }) && needle
            .as_deref()
            .is_none_or(|needle| matches_list_search(row, needle))
    };
    let keep = (service.is_some() || needle.is_some())
        .then_some(&keep as &infra::table::alert_incidents::ListKeep<'_>);
    let custom_fields = common::meta::incidents_v2::incidents_v2_enabled();
    let mut page = if custom_fields {
        let primary = infra::db::get_orm_client_rw().await;
        infra::table::alert_incidents::list_page_on(primary, primary, org_id, query, keep).await?
    } else {
        infra::table::alert_incidents::list_page(org_id, query, keep).await?
    };
    let mut incidents = incidents_with_counts(std::mem::take(&mut page.rows)).await?;
    add_declared_sources(infra::db::get_orm_client_ro().await, org_id, &mut incidents).await?;
    if custom_fields && !incidents.is_empty() {
        add_list_field_values(org_id, &mut incidents).await?;
    }

    crate::service_identity::display_feed::ensure(org_id).await;
    let identities = crate::service_identity::display_feed::identities(org_id).await;
    for incident in &mut incidents {
        crate::service_identity::display_feed::decorate_incident(org_id, incident, &identities);
    }
    Ok((incidents, page))
}

async fn add_list_field_values(
    org_id: &str,
    incidents: &mut [Incident],
) -> Result<(), sea_orm::DbErr> {
    let ids: Vec<_> = incidents
        .iter()
        .map(|incident| incident.id.clone())
        .collect();
    let mut values = infra::table::incident_field_values::values_for(
        infra::db::get_orm_client_rw().await,
        org_id,
        &ids,
    )
    .await?;
    for incident in incidents {
        let mut fields = values.remove(&incident.id).unwrap_or_default();
        fields.retain(|field| !field.archived);
        incident.fields = Some(fields);
    }
    Ok(())
}

pub async fn list_merged_sources(
    db: &sea_orm::DatabaseConnection,
    org: &str,
    page_ids: &[&str],
    cases: infra::table::alert_incidents::CaseFilter,
    limit: u64,
) -> Result<Vec<Incident>, sea_orm::DbErr> {
    let rows =
        infra::table::alert_incidents::list_merged_sources(db, org, page_ids, cases, limit).await?;
    Ok(rows
        .into_iter()
        .map(|row| model_to_incident_with_topology(row, None))
        .collect())
}

async fn add_declared_sources(
    db: &sea_orm::DatabaseConnection,
    org_id: &str,
    incidents: &mut [Incident],
) -> Result<(), sea_orm::DbErr> {
    let ids: Vec<_> = incidents.iter().map(|row| row.id.as_str()).collect();
    let mut kinds = infra::table::incident_contexts::declared_kinds(db, org_id, &ids).await?;
    for incident in incidents {
        incident.declared_from = kinds.remove(&incident.id);
    }
    Ok(())
}

/// The trimmed `service` and lower-cased `q`; a blank one filters nothing.
fn list_search_terms<'a>(
    service: Option<&'a str>,
    q: Option<&str>,
) -> (Option<&'a str>, Option<String>) {
    (
        service.map(str::trim).filter(|service| !service.is_empty()),
        q.map(|q| q.trim().to_lowercase()).filter(|q| !q.is_empty()),
    )
}

/// The incident number matches by value so a longer number cannot match a partial query.
fn matches_list_search(row: &infra::table::alert_incidents::ListCandidate, needle: &str) -> bool {
    let number = needle.strip_prefix("inc-").unwrap_or(needle);
    if number.bytes().all(|byte| byte.is_ascii_digit())
        && number
            .parse::<i64>()
            .is_ok_and(|number| row.number == Some(number))
    {
        return true;
    }
    // Whole labels avoid treating partial words from another locale as a status match.
    let status_labels: &[&str] = match row.status.as_str() {
        "open" => &[
            "مفتوح",
            "offen",
            "abierto",
            "ouvert",
            "aperto",
            "未解決",
            "미해결",
            "otwarty",
            "aberto",
            "открыт",
            "açık",
            "đang mở",
            "未解决",
        ],
        "acknowledged" => &[
            "تم الإقرار",
            "bestätigt",
            "reconocido",
            "reconnu",
            "preso in carico",
            "確認済み",
            "확인됨",
            "erkend",
            "potwierdzone",
            "reconhecido",
            "подтверждено",
            "onaylandı",
            "đã xác nhận",
            "已确认",
            "已確認",
        ],
        "resolved" => &[
            "تم الحل",
            "behoben",
            "resuelto",
            "résolu",
            "risolto",
            "解決済み",
            "해결됨",
            "opgelost",
            "rozwiązane",
            "resolvido",
            "решено",
            "çözüldü",
            "đã giải quyết",
            "已解决",
            "已解決",
        ],
        _ => &[],
    };
    if status_labels.contains(&needle) {
        return true;
    }
    let pairs: Vec<String> = row
        .group_values
        .as_object()
        .into_iter()
        .flatten()
        .map(|(key, value)| match value.as_str() {
            Some(text) => format!("{key}={text}"),
            None => format!("{key}={value}"),
        })
        .collect();
    let title = match &row.title {
        Some(title) if !title.is_empty() => title.clone(),
        _ if pairs.is_empty() => "Unknown".to_string(),
        _ => pairs.join(", "),
    };
    [
        title,
        row.status.clone(),
        row.severity.clone(),
        pairs.join(" "),
    ]
    .iter()
    .any(|field| field.to_lowercase().contains(needle))
}

/// A merged security case counts each case one firing was split into, above its link count.
fn keeps_stored_count(security_case: bool, stored: i32, links: i32) -> bool {
    security_case && stored > links && links > 0
}

/// Incident rows as the list shows them, with their firing counts from the junction table.
pub async fn incidents_with_counts(
    incidents: Vec<infra::table::entity::alert_incidents::Model>,
) -> Result<Vec<Incident>, anyhow::Error> {
    // Get actual alert counts from junction table (source of truth)
    let incident_ids: Vec<String> = incidents.iter().map(|i| i.id.clone()).collect();
    let mut actual_counts = infra::table::alert_incidents::get_alert_counts(&incident_ids).await?;

    let incidents_list: Vec<Incident> = incidents
        .into_iter()
        .map(|i| {
            let counts = actual_counts.remove(&i.id);
            let security_case = i.security_case;
            let mut incident = model_to_incident_with_topology(i, None);
            let Some(counts) = counts else {
                incident.alert_groups = Some(Vec::new());
                return incident;
            };

            // Fix alert_count from actual triggers (self-healing for corrupted data)
            if !keeps_stored_count(security_case, incident.alert_count, counts.total)
                && incident.alert_count != counts.total
            {
                log::debug!(
                    "[incidents] List: Incident {} alert_count mismatch: stored={}, actual={}",
                    incident.id,
                    incident.alert_count,
                    counts.total
                );
                incident.alert_count = counts.total;
            }
            incident.alert_groups = Some(counts.groups);

            incident
        })
        .collect();

    Ok(incidents_list)
}

/// Enrich incident with alert flow graph
///
/// Called asynchronously when an alert is added to an incident.
/// Builds a graph showing how alerts cascade across services over time.
pub async fn enrich_with_topology(
    org_id: &str,
    incident_id: &str,
    service_name: &str,
    alert_id: &str,
    alert_name: &str,
    alert_fired_at: i64,
) -> Result<(), anyhow::Error> {
    use AlertEdge;
    use AlertNode;
    use EdgeType;

    // Get current topology or create new
    let mut topology = infra::table::alert_incidents::get_topology(org_id, incident_id)
        .await?
        .unwrap_or_default();

    // Find or create node for this (service, alert) pair
    let node_index = topology
        .nodes
        .iter()
        .position(|n| n.service_name == service_name && n.alert_id == alert_id);

    let (current_node_index, is_new_node) = if let Some(idx) = node_index {
        // Update existing node
        let node = &mut topology.nodes[idx];
        node.alert_count += 1;
        node.last_fired_at = node.last_fired_at.max(alert_fired_at);
        log::debug!(
            "[incidents] Updated node for alert {} in incident {}: count={}, last_fired={}",
            alert_id,
            incident_id,
            node.alert_count,
            node.last_fired_at
        );
        (idx, false)
    } else {
        // Create new node
        let new_node = AlertNode {
            alert_id: alert_id.to_string(),
            alert_name: alert_name.to_string(),
            service_name: service_name.to_string(),
            alert_count: 1,
            first_fired_at: alert_fired_at,
            last_fired_at: alert_fired_at,
            display_name: None,
        };
        topology.nodes.push(new_node);
        let idx = topology.nodes.len() - 1;
        log::debug!(
            "[incidents] Created new node for alert {} in incident {}: service={}, fired_at={}",
            alert_id,
            incident_id,
            service_name,
            alert_fired_at
        );
        (idx, true)
    };

    // Build exactly one edge for each NEW node: connect to its immediate predecessor in the
    // global timeline. This guarantees the graph is a minimal DAG (no transitive edges).
    if is_new_node {
        let current_node_first_fired = topology.nodes[current_node_index].first_fired_at;

        // Find the single immediate predecessor across ALL nodes (any service)
        // Use node index as tiebreaker when timestamps are equal (handles simultaneous alerts)
        let predecessor_idx = topology
            .nodes
            .iter()
            .enumerate()
            .filter(|(idx, node)| {
                *idx != current_node_index
                    && (node.first_fired_at < current_node_first_fired
                        || (node.first_fired_at == current_node_first_fired
                            && *idx < current_node_index))
            })
            .max_by_key(|(idx, node)| (node.first_fired_at, *idx))
            .map(|(idx, _)| idx);

        if let Some(prev_idx) = predecessor_idx {
            let is_same_service = topology.nodes[prev_idx].service_name
                == topology.nodes[current_node_index].service_name;

            // Determine edge type: ServiceDependency if service graph confirms the
            // relationship, otherwise Temporal
            let edge_type = if is_same_service {
                EdgeType::Temporal
            } else {
                dependency_edge_type(
                    org_id,
                    &topology.nodes[prev_idx].service_name,
                    &topology.nodes[current_node_index].service_name,
                    alert_fired_at,
                )
                .await
            };

            topology.edges.push(AlertEdge {
                from_node_index: prev_idx,
                to_node_index: current_node_index,
                edge_type,
            });
            log::debug!(
                "[incidents] Added {edge_type:?} edge: {prev_idx} ({}) -> {current_node_index} ({})",
                topology.nodes[prev_idx].service_name,
                topology.nodes[current_node_index].service_name
            );
        }
    }

    // Update incident with enriched topology
    infra::table::alert_incidents::update_topology(org_id, incident_id, &topology).await?;

    log::info!(
        "[incidents] Enriched incident {} with {} nodes, {} edges",
        incident_id,
        topology.nodes.len(),
        topology.edges.len()
    );

    Ok(())
}

/// Whether the service graph saw `from -> to` near `at`; an unquotable name is no dependency.
async fn dependency_edge_type(org_id: &str, from: &str, to: &str, at: i64) -> EdgeType {
    use crate::traces::service_graph::v4::read::{
        edge_type_from, instant, q_edge_exists, scalar_sum,
    };

    let Ok(forward) = q_edge_exists(from, to, INCIDENT_EDGE_RANGE_SECS) else {
        return EdgeType::Temporal;
    };
    match instant(org_id, &forward, at).await {
        Ok(rows) => edge_type_from(scalar_sum(&rows)),
        Err(e) => {
            log::debug!("[incidents] Service graph query failed: {e}, defaulting to temporal edge");
            EdgeType::Temporal
        }
    }
}

/// Whether the deployment can run an analysis at all.
#[cfg(feature = "enterprise")]
pub async fn rca_will_run(org_id: &str, incident_id: &str) -> bool {
    let off = rca_not_run_reason();
    if off.is_some() {
        o2_enterprise::enterprise::alerts::rca_service::skip_analysis_for_incident(
            org_id,
            incident_id,
        )
        .await;
    }
    off.is_none()
}

/// Why the deployment cannot run an analysis, or `None` when it can.
#[cfg(feature = "enterprise")]
pub fn rca_not_run_reason() -> Option<&'static str> {
    let cfg = o2_enterprise::enterprise::common::config::get_config();
    rca_off_reason_for(
        incidents_enabled() && cfg.incidents.rca_enabled,
        rca_agent_available(),
    )
}

/// The pure half of [rca_not_run_reason].
pub fn rca_off_reason_for(analysis_on: bool, agent_available: bool) -> Option<&'static str> {
    if !analysis_on {
        Some(RCA_OFF_DISABLED)
    } else if !agent_available {
        Some(RCA_OFF_AI_UNAVAILABLE)
    } else {
        None
    }
}

/// The incident's linked on-call records, else its latest open one: the records a run tells.
#[cfg(feature = "enterprise")]
pub(crate) async fn incident_records(
    org_id: &str,
    incident_id: &str,
) -> Vec<config::meta::oncall::Response> {
    match infra::table::oncall_responses::list_for_incident(org_id, incident_id).await {
        Ok(linked) if !linked.is_empty() => linked,
        _ => infra::table::oncall_responses::latest_open_for_source(
            org_id,
            config::meta::oncall::SubjectType::Incident,
            incident_id,
        )
        .await
        .ok()
        .flatten()
        .into_iter()
        .collect(),
    }
}

/// The incident's on-call records still waiting on an analysis, at their current ladder run.
#[cfg(feature = "enterprise")]
async fn incident_recipients(
    org_id: &str,
    incident_id: &str,
) -> Vec<infra::table::rca_delivery_obligations::Recipient> {
    use o2_enterprise::enterprise::oncall::escalation::analysis_may_run;

    let mut recipients = Vec::new();
    for record in incident_records(org_id, incident_id).await {
        if analysis_may_run(org_id, &record.subject).await {
            recipients.push(infra::table::rca_delivery_obligations::Recipient {
                ladder_run: record.current_run(),
                response_id: record.id,
                subject: record.subject,
            });
        }
    }
    recipients
}

/// The one start path of automatic runs.
#[cfg(feature = "enterprise")]
pub(crate) async fn start_automatic_rca(
    org_id: &str,
    incident_id: &str,
    trigger: config::meta::alerts::rca_runs::RunTrigger,
    opts: config::meta::alerts::rca_runs::AutoRunOpts,
) -> AutoStart {
    let run_id = match admit_automatic_rca(org_id, incident_id, trigger, &opts, None).await {
        Ok(run_id) => run_id,
        Err(skipped) => return skipped,
    };
    // The turn's finalizer ends the run; this task only starts it.
    let org_id_rca = org_id.to_string();
    let incident_id_rca = incident_id.to_string();
    tokio::spawn(async move {
        // Every failure has already ended the run and released the hold.
        if let Err(e) = trigger_rca_for_incident(
            org_id_rca,
            incident_id_rca.clone(),
            run_id.clone(),
            RcaLaunch {
                trigger,
                user_email: SYSTEM_USER_EMAIL.to_string(),
                build_on_previous: opts.builds_on_previous(),
                // Metered inside, right before the turn starts.
                usage_permit: None,
                guidance: None,
                // Automatic runs start fresh.
                resume: None,
            },
        )
        .await
        {
            log::debug!(
                "[INCIDENTS::RCA] {} run {run_id} for {incident_id_rca} did not start: {}",
                trigger.as_str(),
                e.error_code()
            );
        }
    });
    AutoStart::Started
}

#[cfg(feature = "enterprise")]
async fn admit_automatic_rca(
    org_id: &str,
    incident_id: &str,
    trigger: config::meta::alerts::rca_runs::RunTrigger,
    opts: &config::meta::alerts::rca_runs::AutoRunOpts,
    guidance: Option<String>,
) -> Result<String, AutoStart> {
    use o2_enterprise::enterprise::alerts::rca_service;

    use super::rca_runs::{RunSubject, StartOutcome, StartRun};

    if !rca_will_run(org_id, incident_id).await {
        return Err(AutoStart::NotStarted(rca_not_run_reason()));
    }
    match infra::table::alert_incidents::get(org_id, incident_id).await {
        Ok(Some(incident)) if incident.rca_off_reason.is_some() => {
            log::debug!(
                "[INCIDENTS::RCA] Automatic analysis is off for {incident_id}, skipping {}",
                trigger.as_str()
            );
            rca_service::skip_analysis_for_incident(org_id, incident_id).await;
            // Already recorded, so there is nothing new to say.
            return Err(AutoStart::NotStarted(None));
        }
        Ok(_) => {}
        Err(e) => {
            log::error!("[INCIDENTS::RCA] Could not read incident {org_id}/{incident_id}: {e}");
            rca_service::skip_analysis_for_incident(org_id, incident_id).await;
            return Err(AutoStart::NotStarted(Some(RCA_OFF_START_FAILED)));
        }
    }

    // Before the meter: a re-check runs no agent, the earlier runs already paid for the cause.
    if trigger == config::meta::alerts::rca_runs::RunTrigger::AutoNewIncident
        && let Some(started) = super::rca_recheck::try_recheck(org_id, incident_id).await
    {
        return Err(started);
    }

    // A refusal starts nothing and charges nothing; the meter runs after the start.
    #[cfg(feature = "cloud")]
    let usage_feature = if trigger == config::meta::alerts::rca_runs::RunTrigger::AutoNewIncident {
        crate::trial_quota::TrialQuotaFeature::NewIncident
    } else {
        crate::trial_quota::TrialQuotaFeature::IncidentReAnalysis
    };
    #[cfg(feature = "cloud")]
    if let Err(error) =
        crate::trial_quota::precheck_ai_usage(org_id, usage_feature, SYSTEM_USER_EMAIL).await
    {
        log::info!(
            "[INCIDENTS::RCA] Incident {incident_id} retained without {} analysis: {error}",
            trigger.as_str()
        );
        // No verdict is coming, so nothing may go on holding a page for one.
        rca_service::skip_analysis_for_incident(org_id, incident_id).await;
        return Err(AutoStart::NotStarted(Some(RCA_OFF_QUOTA)));
    }

    let outcome = super::rca_runs::start_run(StartRun {
        org_id: org_id.to_string(),
        subject: RunSubject::Incident(incident_id.to_string()),
        trigger,
        mode: opts.mode,
        started_by: "system".to_string(),
        guidance,
        skip_cooldown: opts.skip_cooldown,
        oncall_subjects: None,
        context_used: None,
        recipients: incident_recipients(org_id, incident_id).await,
        page_key: opts.page_key.clone(),
    })
    .await;
    match outcome {
        Ok(StartOutcome::Started { run_id }) => Ok(run_id),
        Ok(StartOutcome::InFlight) => {
            log::debug!(
                "[INCIDENTS::RCA] Analysis already in-flight for {incident_id}, skipping {} trigger",
                trigger.as_str()
            );
            Err(AutoStart::NotStarted(None))
        }
        Ok(StartOutcome::CoolingDown) => {
            log::debug!(
                "[INCIDENTS::RCA] Cooldown not elapsed for {incident_id}, skipping {} trigger",
                trigger.as_str()
            );
            rca_service::skip_analysis_for_incident(org_id, incident_id).await;
            Err(AutoStart::NotStarted(Some(RCA_OFF_COOLING_DOWN)))
        }
        Err(e) => {
            log::error!("[INCIDENTS::RCA] Could not start a run for {org_id}/{incident_id}: {e}");
            rca_service::skip_analysis_for_incident(org_id, incident_id).await;
            Err(AutoStart::NotStarted(Some(RCA_OFF_START_FAILED)))
        }
    }
}

/// The team the org saved for AutoObserve pages; None when unset or deleted, so routing runs as
/// usual. A failed read errs, so a blip never pages the default team instead.
#[cfg(feature = "enterprise")]
pub(crate) async fn autoobserve_page_team(org_id: &str) -> anyhow::Result<Option<String>> {
    use o2_enterprise::enterprise::autoobserve::{
        marks::TableKvReader, paging_settings::try_paging_settings,
    };

    let Some(team_id) = try_paging_settings(&TableKvReader, org_id).await?.team_id else {
        return Ok(None);
    };
    // The row, not the team cache: routing pages an explicit team unchecked, and a cached entry can
    // outlive a delete on another node.
    if infra::table::oncall_teams::get(org_id, &team_id)
        .await?
        .is_some()
    {
        return Ok(Some(team_id));
    }
    let first = DELETED_PAGE_TEAMS
        .lock()
        .map(|mut seen| seen.insert(format!("{org_id}/{team_id}")))
        .unwrap_or(true);
    if first {
        log::warn!(
            "[incidents] {org_id}: the AutoObserve paging team {team_id} no longer exists; \
             AutoObserve pages route as if none were set"
        );
    }
    Ok(None)
}

/// Pages a new incident's on-call record and blast radius; the record decides L0.
#[cfg(feature = "enterprise")]
async fn route_new_incident(
    org_id: &str,
    incident_id: &str,
    title: &str,
    priority: config::meta::alerts::priority::AlertPriority,
    team: Option<&str>,
    dimensions: &HashMap<String, String>,
) -> RoutedIncident {
    let started = o2_enterprise::enterprise::oncall::escalation::start_for_incident(
        org_id,
        incident_id,
        title,
        priority,
        team,
        dimensions,
    )
    .await;
    let routed = routed_from(org_id, incident_id, dimensions, started).await;
    let record = routed.record.as_ref();
    v2_fields::record_owner_team(org_id, incident_id, record, team, dimensions).await;
    routed
}

/// The owner of an incident opened without paging: the team routing names for its group (I-22).
#[cfg(feature = "enterprise")]
async fn record_routed_owner(org_id: &str, incident_id: &str, groups: &HashMap<String, String>) {
    if o2_enterprise::enterprise::oncall::is_enabled() {
        v2_fields::record_owner_team(org_id, incident_id, None, None, groups).await;
    }
}

/// An external alert's routing dimensions: its labels, else the service discovery named. [pure]
#[cfg(feature = "enterprise")]
fn external_paging_dimensions(
    semantic_groups: &[FieldAlias],
    labels: &HashMap<String, String>,
    discovered_service: Option<&str>,
) -> HashMap<String, String> {
    let row: Map<String, Value> = labels
        .iter()
        .map(|(k, v)| (k.clone(), Value::String(v.clone())))
        .collect();
    let mut dimensions =
        o2_enterprise::enterprise::oncall::routing::dimensions_of_row(semantic_groups, &row);
    // The not-found value is a plain `String` that could otherwise reach routing.
    if dimensions.is_empty()
        && let Some(service) = discovered_service
        && !service.trim().is_empty()
        && service != UNKNOWN_SERVICE
    {
        dimensions.insert(
            config::meta::oncall::SERVICE_DIMENSION.to_string(),
            service.to_string(),
        );
    }
    dimensions
}

/// Links the record a start opened and pages its blast radius; a failed start is the error.
#[cfg(feature = "enterprise")]
async fn routed_from(
    org_id: &str,
    incident_id: &str,
    dimensions: &HashMap<String, String>,
    started: anyhow::Result<Option<config::meta::oncall::Response>>,
) -> RoutedIncident {
    let origin = match started {
        Ok(Some(origin)) => origin,
        Ok(None) => {
            return RoutedIncident {
                record: None,
                impacted_error: None,
                error: None,
            };
        }
        Err(e) => {
            return RoutedIncident {
                record: None,
                impacted_error: None,
                error: Some(e.context(format!("on-call paging failed for {org_id}/{incident_id}"))),
            };
        }
    };
    // Without this, nothing can get from an incident to the record that paged.
    let error = if origin.incident_id.as_deref() == Some(incident_id) {
        None
    } else {
        infra::table::oncall_responses::attach_incident(org_id, &origin.id, incident_id)
            .await
            .err()
            .map(|e| {
                anyhow::anyhow!("could not link on-call record for {org_id}/{incident_id}: {e}")
            })
    };
    // The blast radius hangs off whichever record actually paged, which here is this one.
    let impacted_error =
        crate::alerts::scheduler::handlers::page_blast_radius(org_id, &origin, dimensions)
            .await
            .err();
    if let Some(error) = &impacted_error {
        log::error!("[incidents] impacted paging failed for {org_id}/{incident_id}: {error}");
    }
    RoutedIncident {
        record: Some(origin),
        error,
        impacted_error,
    }
}

/// A new incident's first analysis, decided after on-call routing; returns why none started.
#[cfg(feature = "enterprise")]
async fn start_new_incident_rca(
    org_id: &str,
    incident_id: &str,
    routed: Option<&config::meta::oncall::Response>,
) -> Result<Option<&'static str>, anyhow::Error> {
    if record_new_incident_l0_off(org_id, incident_id, routed, None).await? {
        return Ok(None);
    }
    use config::meta::alerts::rca_runs::{AutoRunOpts, RunTrigger};
    let trigger = RunTrigger::AutoNewIncident;
    Ok(start_automatic_rca(
        org_id,
        incident_id,
        trigger,
        AutoRunOpts::for_trigger(trigger),
    )
    .await
    .off_reason())
}

#[cfg(feature = "enterprise")]
async fn record_new_incident_l0_off(
    org_id: &str,
    incident_id: &str,
    routed: Option<&config::meta::oncall::Response>,
    declared_route: Option<(&str, config::meta::alerts::priority::AlertPriority)>,
) -> anyhow::Result<bool> {
    let l0_off = match (routed, declared_route) {
        (Some(record), _) => {
            o2_enterprise::enterprise::alerts::rca_service::l0_off_for_record(org_id, record).await
        }
        (None, Some((team, priority))) => {
            match infra::table::oncall_policies::get_or_create_cached(org_id, team).await {
                Ok(policy) => policy.l0.mode_for(priority) == config::meta::oncall::L0Mode::Off,
                Err(error) => {
                    log::warn!(
                        "[INCIDENTS::RCA] Could not read the L0 policy of team {org_id}/{team}: {error}"
                    );
                    false
                }
            }
        }
        (None, None) => false,
    };
    if l0_off {
        let stored =
            infra::table::alert_incidents::set_rca_off_reason(org_id, incident_id, Some("l0_off"))
                .await;
        // No verdict is coming, so nothing may go on holding a page for one.
        o2_enterprise::enterprise::alerts::rca_service::skip_analysis_for_incident(
            org_id,
            incident_id,
        )
        .await;
        stored.map_err(|e| {
            anyhow::anyhow!("Could not record that L0 is off for {org_id}/{incident_id}: {e}")
        })?;
    }
    Ok(l0_off)
}

/// An un-muted incident's analysis.
#[cfg(feature = "enterprise")]
async fn start_unmuted_incident_rca(
    org_id: &str,
    incident_id: &str,
    routed: Option<&config::meta::oncall::Response>,
) {
    // The primary: the un-mute just committed, and a replica may not show it yet.
    let undecided = match infra::table::alert_incidents::get_rw(org_id, incident_id).await {
        Ok(Some(incident)) => l0_undecided(&incident),
        Ok(None) => false,
        Err(e) => {
            log::error!("[INCIDENTS::RCA] Could not read incident {org_id}/{incident_id}: {e}");
            false
        }
    };
    if undecided {
        if let Err(e) = start_new_incident_rca(org_id, incident_id, routed).await {
            log::error!("[INCIDENTS::RCA] {e:#}");
        }
    } else {
        start_automatic_rca(
            org_id,
            incident_id,
            config::meta::alerts::rca_runs::RunTrigger::AutoNewIncident,
            config::meta::alerts::rca_runs::AutoRunOpts::for_trigger(
                config::meta::alerts::rca_runs::RunTrigger::AutoNewIncident,
            ),
        )
        .await;
    }
}

/// Tells each of the incident's pages that a new alert joined, re-running a ladder that ran out.
#[cfg(feature = "enterprise")]
async fn page_again_after_new_alert(org_id: &str, incident_id: &str) {
    let result = match infra::table::oncall_responses::list_for_incident(org_id, incident_id).await
    {
        Ok(pages) => page_again_after_new_alert_in_records(org_id, &pages, None).await,
        Err(error) => Err(error.into()),
    };
    if let Err(error) = result {
        log::error!("[incidents] on-call pages of {org_id}/{incident_id}: {error}");
    }
}

#[cfg(feature = "enterprise")]
async fn page_again_after_new_alert_in_records(
    org_id: &str,
    pages: &[config::meta::oncall::Response],
    transition_at: Option<i64>,
) -> anyhow::Result<()> {
    use config::meta::oncall::NewAlertEffect;
    use o2_enterprise::enterprise::oncall::{escalation::ENGINE_ACTOR, replicate};

    let now = config::utils::time::now_micros();
    let mut first_error = None;
    for page in pages {
        if transition_at.is_some_and(|at| page.ladder_start() >= at) {
            continue;
        }
        let repaged = match page.on_new_alert(now) {
            NewAlertEffect::Nothing => continue,
            NewAlertEffect::NoteOnly => false,
            NewAlertEffect::PageAgain => match restart_exhausted_ladder(org_id, page, now).await {
                Ok(repaged) => repaged,
                Err(error) => {
                    log::error!(
                        "[incidents] could not page {org_id}/{} again: {error}",
                        page.id
                    );
                    first_error.get_or_insert(error);
                    continue;
                }
            },
        };
        let event = page.new_alert_note(repaged, ENGINE_ACTOR, now);
        if let Err(error) = replicate::add_event(org_id, &page.id, &event).await {
            log::error!("[incidents] timeline of {org_id}/{}: {error}", page.id);
            first_error.get_or_insert(error.into());
        }
    }
    first_error.map_or(Ok(()), Err)
}

/// Re-runs an exhausted page's ladder if nobody touched it since `seen`, then re-arms its timer.
#[cfg(feature = "enterprise")]
async fn restart_exhausted_ladder(
    org_id: &str,
    seen: &config::meta::oncall::Response,
    now: i64,
) -> Result<bool, anyhow::Error> {
    use config::meta::triggers::{Trigger, TriggerModule};
    use o2_enterprise::enterprise::oncall::replicate;

    let Some(updated) =
        infra::table::oncall_responses::restart_exhausted(org_id, seen, now).await?
    else {
        return Ok(false);
    };
    // Upsert keeps the row's data; a racing tick may delete it, and the reconcile sweep re-arms it.
    infra::scheduler::arm_with(
        infra::db::get_orm_client_rw().await,
        &Trigger {
            org: org_id.to_string(),
            module: TriggerModule::OncallEscalation,
            module_key: updated.id.clone(),
            next_run_at: now,
            ..Default::default()
        },
    )
    .await?;
    replicate::response(&updated).await;
    Ok(true)
}

/// A manual run does not decide L0, so only a stored off reason skips the un-mute decision.
#[cfg(feature = "enterprise")]
fn l0_undecided(incident: &infra::table::entity::alert_incidents::Model) -> bool {
    incident.rca_off_reason.is_none()
}

#[cfg(feature = "enterprise")]
pub(crate) fn rca_turn_failure(
    error: &super::rca_turn::RcaTurnError,
) -> config::meta::alerts::rca_runs::RunError {
    use config::meta::alerts::rca_runs::{RunError, TurnLimitInfo};

    use super::{rca_runs, rca_turn::RcaTurnError};

    let code = error.error_code();
    match error {
        RcaTurnError::TurnLimit {
            scope,
            limit,
            active,
        } => RunError {
            // Admission lock contention can refuse a turn without reaching a cap.
            turn_limit: (matches!(*scope, "user" | "org" | "node")
                && common::meta::incidents_v2::incidents_v2_enabled())
            .then(|| TurnLimitInfo {
                scope: scope.to_string(),
                limit: u32::try_from(*limit).unwrap_or(u32::MAX),
                active: u32::try_from(*active).unwrap_or(u32::MAX),
            }),
            ..RunError::new(code, TURN_LIMIT_REASON, None)
        },
        RcaTurnError::Credentials(details) => {
            RunError::new(code, rca_runs::CREDENTIALS_REASON, Some(details.clone()))
        }
        RcaTurnError::AgentUnavailable(details) => RunError::new(
            code,
            rca_runs::AGENT_UNAVAILABLE_REASON,
            Some(details.clone()),
        ),
        RcaTurnError::Busy => RunError::new(code, TURN_BUSY_REASON, None),
        RcaTurnError::Other(details) => {
            RunError::new(code, rca_runs::AGENT_ERROR_REASON, Some(details.clone()))
        }
    }
}

/// `error.reason` of a run refused by the active-turn cap.
#[cfg(feature = "enterprise")]
const TURN_LIMIT_REASON: &str = "Too many analyses running";
/// `error.reason` of a run whose session already had a turn running.
#[cfg(feature = "enterprise")]
const TURN_BUSY_REASON: &str = "The analysis session is busy";

/// How a started run's first turn is launched.
#[cfg(feature = "enterprise")]
pub struct RcaLaunch {
    pub trigger: config::meta::alerts::rca_runs::RunTrigger,
    /// Email of the user who triggered the analysis, used for AI usage tracking.
    pub user_email: String,
    /// When true, the newest completed report is sent so the agent extends it.
    pub build_on_previous: bool,
    /// None authorizes immediately before first-turn launch.
    pub usage_permit: Option<crate::AiUsagePermit>,
    pub guidance: Option<String>,
    /// A resume uses its copied steps instead of a previous report.
    pub resume: Option<super::rca_resume::ResumeSeed>,
}

/// Return after spawning; every launch error must terminate the admitted run.
#[cfg(feature = "enterprise")]
pub async fn trigger_rca_for_incident(
    org_id: String,
    incident_id: String,
    run_id: String,
    launch: RcaLaunch,
) -> Result<(), super::rca_turn::RcaTurnError> {
    launch_incident_rca(org_id, incident_id, run_id, launch, None)
        .await
        .map(|_| ())
}

#[cfg(feature = "enterprise")]
async fn launch_incident_rca(
    org_id: String,
    incident_id: String,
    run_id: String,
    launch: RcaLaunch,
    saved_session: Option<String>,
) -> Result<Option<super::rca_turn::TurnStarted>, super::rca_turn::RcaTurnError> {
    let RcaLaunch {
        trigger,
        user_email,
        build_on_previous,
        usage_permit,
        guidance,
        resume,
    } = launch;
    use config::meta::alerts::rca_runs::{RunError, RunMode};
    use o2_enterprise::enterprise::{
        alerts::rca_service, common::config::get_config as get_o2_config,
    };

    use super::{
        rca_runs::{
            AGENT_NOT_CONFIGURED_REASON, ERROR_AGENT_NOT_CONFIGURED, ERROR_L0_OFF,
            ERROR_RCA_DISABLED, ERROR_RESUME_FAILED, L0_OFF_REASON, RCA_DISABLED_REASON,
            RESUME_FAILED_REASON, RunSubject, fail_run_with_error, newest_completed_report,
        },
        rca_turn::{
            RcaPrompt, RcaPromptSubject, RcaTurnError, RcaTurnRun, start_forked_rca_turn,
            start_rca_turn,
        },
    };

    // Ends the run as failed and releases any triage hold: no verdict is coming.
    let has_guidance = guidance.is_some();
    let end_failed = async |error: RunError| {
        if let Err(e) =
            fail_run_with_error(&org_id, &run_id, trigger, error, Default::default()).await
        {
            log::error!("[INCIDENTS::RCA] Could not end run {run_id} as failed: {e}");
        }
        // The guidance no turn read ends `not_read`.
        if has_guidance {
            super::rca_steering::close_unread(
                &org_id,
                &run_id,
                config::meta::alerts::rca_runs::RunState::Failed,
            )
            .await;
        }
        rca_service::skip_analysis_for_incident(&org_id, &incident_id).await;
    };
    let end_turn_failed = async |e: RcaTurnError| {
        log::warn!(
            "[INCIDENTS::RCA] Run {run_id} for {org_id}/{incident_id} could not start its turn: {}",
            e.error_code()
        );
        end_failed(rca_turn_failure(&e)).await;
        Err(e)
    };

    let config = get_o2_config();

    if !incidents_enabled() || !config.incidents.rca_enabled {
        log::debug!("[INCIDENTS::RCA] RCA not enabled, ending run {run_id}");
        end_failed(RunError::new(ERROR_RCA_DISABLED, RCA_DISABLED_REASON, None)).await;
        return Ok(None);
    }

    if !config.ai.has_agent_target() {
        log::debug!("[INCIDENTS::RCA] RCA agent URL not set, ending run {run_id}");
        end_failed(RunError::new(
            ERROR_AGENT_NOT_CONFIGURED,
            AGENT_NOT_CONFIGURED_REASON,
            None,
        ))
        .await;
        return Ok(None);
    }

    // The run must be refused before the billable turn.
    if !trigger.is_user_started() && rca_service::l0_off_for_incident(&org_id, &incident_id).await {
        log::debug!("[INCIDENTS::RCA] L0 is off for {incident_id}'s priority, ending run {run_id}");
        end_failed(RunError::new(ERROR_L0_OFF, L0_OFF_REASON, None)).await;
        return Ok(None);
    }

    // The primary, since the run just started.
    let incident = match infra::table::alert_incidents::get_rw(&org_id, &incident_id).await {
        Ok(Some(incident)) => incident,
        Ok(None) => {
            return end_turn_failed(RcaTurnError::Other(format!(
                "incident {incident_id} not found"
            )))
            .await;
        }
        Err(e) => return end_turn_failed(RcaTurnError::Other(format!("{e:#}"))).await,
    };

    log::info!(
        "[INCIDENTS::RCA] Running RCA {run_id} for incident {incident_id} (trigger={})",
        trigger.as_str()
    );

    let history_allowed =
        infra::table::rca_fence::incident_history_allowed(&org_id, &incident_id).await;
    let previous_analysis = if build_on_previous && resume.is_none() && history_allowed {
        newest_completed_report(&org_id, &incident_id)
            .await
            .unwrap_or_else(|e| {
                log::warn!(
                    "[INCIDENTS::RCA] Could not read the previous report of {incident_id}: {e}"
                );
                None
            })
    } else {
        None
    };
    // A resume continues a session that already read the bundle.
    let evidence = if resume.is_none() {
        crate::autoobserve::next_step::evidence_for_incident(&org_id, &incident_id, &run_id).await
    } else {
        None
    };
    let context = super::rca_context::incident_context(
        &org_id,
        &incident_id,
        previous_analysis,
        evidence,
        super::rca_context::IncidentContextPrincipal::Run {
            user: trigger.is_user_started().then_some(user_email.as_str()),
            run_id: &run_id,
        },
    )
    .await;
    let context = rca_service::rca_context_json(&context);

    #[cfg(feature = "cloud")]
    {
        use config::meta::alerts::rca_runs::RunTrigger;

        let feature = match trigger {
            RunTrigger::AutoNewIncident | RunTrigger::Manual => {
                crate::trial_quota::TrialQuotaFeature::NewIncident
            }
            _ => crate::trial_quota::TrialQuotaFeature::IncidentReAnalysis,
        };
        let usage_permit = match usage_permit {
            Some(permit) => permit,
            None => {
                let usage_context = crate::trial_quota::AiUsageContext {
                    user_email: user_email.clone(),
                    incident_id: Some(incident_id.clone()),
                    ..Default::default()
                };
                match crate::trial_quota::authorize_ai_usage(&org_id, feature, &usage_context).await
                {
                    Ok(permit) => permit,
                    Err(error) => {
                        log::info!(
                            "[INCIDENTS::RCA] Run {run_id} for {incident_id} ended without analysis: {error}"
                        );
                        end_failed(RunError::new(
                            super::rca_runs::ERROR_USAGE_DENIED,
                            super::rca_runs::USAGE_DENIED_REASON,
                            Some(error.to_string()),
                        ))
                        .await;
                        return Ok(None);
                    }
                }
            }
        };
        debug_assert_eq!(usage_permit.feature(), feature);
    }

    let (mode, fork) = match resume {
        Some(seed) => {
            let source_run_id = seed.source_run_id.clone();
            match fork_for_resume(
                &org_id,
                &run_id,
                seed,
                crate::ai_chat::fork::fork_run_session,
            )
            .await
            {
                Ok((mode, fork)) => (mode, Some(fork)),
                Err(e) => {
                    log::warn!(
                        "[INCIDENTS::RCA] Run {run_id} could not copy the session of run \
                         {source_run_id}: {e:#}"
                    );
                    end_failed(RunError::new(
                        ERROR_RESUME_FAILED,
                        RESUME_FAILED_REASON,
                        Some(format!("{e:#}")),
                    ))
                    .await;
                    return Ok(None);
                }
            }
        }
        None if build_on_previous => (RunMode::BuildOnPrevious, None),
        None => (RunMode::Fresh, None),
    };

    // The guidance goes after the initial prompt, with its header.
    let guidance_row = if has_guidance {
        let row = super::rca_steering::queued_guidance(&org_id, &run_id).await;
        if row.is_none() {
            log::error!(
                "[INCIDENTS::RCA] Run {run_id} was started with guidance but has no guidance row"
            );
        }
        row
    } else {
        None
    };
    let run = RcaTurnRun {
        org_id: org_id.clone(),
        run_id: run_id.clone(),
        subject: RunSubject::Incident(incident_id.clone()),
        trigger,
        mode,
        context,
        session_id: saved_session,
    };
    let started = match fork {
        Some(fork) => start_forked_rca_turn(run, fork).await,
        None => {
            let prompt = RcaPrompt::Initial {
                trigger,
                subject: RcaPromptSubject::Incident {
                    id: incident_id.clone(),
                    title: incident
                        .title
                        .clone()
                        .unwrap_or_else(|| incident_id.clone()),
                    alerts: u32::try_from(incident.alert_count).unwrap_or(0),
                    severity: incident.severity.clone(),
                },
                guidance: guidance_row.as_ref().map(super::rca_steering::render_row),
            };
            start_rca_turn(run, prompt).await
        }
    };
    match started {
        Ok(started) => {
            log::info!(
                "[INCIDENTS::RCA] Run {run_id} for {incident_id} started turn {} in session {}",
                started.turn_id,
                started.session_id
            );
            // The guidance row is delivered once the turn is admitted.
            if let Some(row) = guidance_row {
                super::rca_steering::guidance_admitted(row).await;
            }
            Ok(Some(started))
        }
        Err(e) => end_turn_failed(e).await,
    }
}

#[cfg(feature = "enterprise")]
async fn fork_for_resume<F>(
    org_id: &str,
    run_id: &str,
    seed: super::rca_resume::ResumeSeed,
    fork: F,
) -> anyhow::Result<(
    config::meta::alerts::rca_runs::RunMode,
    super::rca_turn::ForkedSession,
)>
where
    F: AsyncFnOnce(
        &str,
        &infra::table::ai_chat_sessions::Model,
        Vec<o2_enterprise::enterprise::ai::chat::batcher::DurableEvent>,
        &str,
    ) -> anyhow::Result<crate::ai_chat::fork::RunFork>,
{
    // The same lineage the route wrote on the run before the launch.
    let resumed_from = seed.resumed_from();
    let reused = crate::ai_chat::rca_thread::project_rca_thread(&seed.prefix, &[], false, false);
    let stage = reused.steps.last().and_then(|step| step.stage.clone());
    let fork = fork(
        org_id,
        &seed.source_session,
        seed.prefix,
        &seed.source_run_id,
    )
    .await?;
    log::info!(
        "[INCIDENTS::RCA] Run {run_id} resumes run {} after {} steps, on session {} (seq 0..={} \
         copied)",
        seed.source_run_id,
        seed.reused_steps,
        fork.session_id,
        fork.last_seq
    );
    let fork = super::rca_turn::ForkedSession {
        session_id: fork.session_id,
        resumed_from,
        reused: reused.stats,
        stage,
    };
    Ok((seed.mode, fork))
}

async fn model_to_incident_with(
    db: &sea_orm::DatabaseConnection,
    db_model: infra::table::entity::alert_incidents::Model,
) -> Result<Incident, anyhow::Error> {
    // Load topology context (including RCA analysis) from database
    let topology =
        infra::table::alert_incidents::get_topology_with(db, &db_model.org_id, &db_model.id)
            .await
            .ok()
            .flatten();

    Ok(model_to_incident_with_topology(db_model, topology))
}

/// The resolved incidents whose on-call record a muted resolve left open, in scan order.
fn left_open<'a>(
    resolved: &'a [(String, infra::table::alert_incidents::Episode)],
    records: &HashMap<String, Vec<config::meta::oncall::Response>>,
) -> Vec<(&'a str, &'a infra::table::alert_incidents::Episode)> {
    resolved
        .iter()
        .filter(|(id, _)| records.get(id).is_some_and(|held| holds_open_record(held)))
        .map(|(id, episode)| (id.as_str(), episode))
        .collect()
}

/// A record still open on a resolved incident is the page a muted resolve left escalating.
fn holds_open_record(records: &[config::meta::oncall::Response]) -> bool {
    records.iter().any(|record| !record.state.is_terminal())
}

/// Only a resolve can clear a mute, and only an org with downtimes can have one.
fn reads_mute_before(status: &str, downtimes_enabled: bool) -> bool {
    downtimes_enabled && status == "resolved"
}

/// A quiet change or a muted incident pages nobody and starts no workflow.
fn status_change_is_muted(quiet: bool, muted_by_downtime_id: Option<&str>) -> bool {
    quiet || muted_by_downtime_id.is_some()
}

/// Convert database model to domain model with pre-fetched topology
/// A muted incident keeps its timeline but starts no workflow (D3).
async fn append_event_unless_muted(
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
    muted: bool,
) -> Result<(), anyhow::Error> {
    if muted {
        infra::table::incident_events::append(org_id, incident_id, event).await?;
        return Ok(());
    }
    crate::incidents::append_event(org_id, incident_id, event).await
}

fn model_to_incident_with_topology(
    db_model: infra::table::entity::alert_incidents::Model,
    topology_context: Option<IncidentTopology>,
) -> Incident {
    // The run summary columns only; the detail view adds the runs.
    let rca = infra::table::rca_runs::summary_from_incident(
        &db_model,
        config::utils::time::now_micros(),
        o2_enterprise::enterprise::common::config::get_config()
            .incidents
            .rca_timeout_secs,
    );
    let phase = infra::table::incident_recovery_checks::phase(&db_model);
    Incident {
        id: db_model.id,
        org_id: db_model.org_id,
        number: db_model.number,
        incident_type_id: db_model
            .incident_type_id
            .filter(|_| common::meta::incidents_v2::incidents_v2_enabled()),
        incident_type: None,
        fields: None,
        status: db_model.status.parse().unwrap_or_default(),
        severity: db_model.severity.parse().unwrap_or_default(),
        first_alert_at: db_model.first_alert_at,
        last_alert_at: db_model.last_alert_at,
        resolved_at: db_model.resolved_at,
        archived_at: db_model.archived_at,
        archived_by: db_model.archived_by,
        alert_count: db_model.alert_count,
        title: db_model.title,
        assigned_to: db_model.assigned_to,
        acknowledged_by: db_model.acknowledged_by,
        acknowledged_at: db_model.acknowledged_at,
        created_at: db_model.created_at,
        updated_at: db_model.updated_at,
        group_values: db_model.group_values,
        key_type: config::meta::alerts::incidents::KeyType::from_stored(&db_model.key_type),
        topology_context,
        muted_by_downtime_id: db_model.muted_by_downtime_id,
        rca,
        rca_off_reason: db_model.rca_off_reason,
        alert_groups: None,
        historical: db_model.historical,
        group_values_display: None,
        last_detection_at: db_model.last_detection_at,
        owner_team_id: db_model.owner_team_id,
        comms_owner: db_model.comms_owner,
        impact_start_at: db_model.impact_start_at,
        impact_end_at: db_model.impact_end_at,
        customer_impact: db_model.customer_impact,
        resolution_cause: db_model
            .resolution_cause
            .as_deref()
            .and_then(config::meta::oncall::ResolutionCause::from_str_opt),
        cause_reviewed_by: db_model.cause_reviewed_by,
        cause_reviewed_at: db_model.cause_reviewed_at,
        phase,
        fix_applied_at: db_model.fix_applied_at,
        fix_applied_by: db_model.fix_applied_by,
        fix_attempt_id: db_model.fix_attempt_id,
        not_recovering_at: db_model.not_recovering_at,
        recovery_due_at: db_model.recovery_due_at,
        mitigated_at: db_model.mitigated_at,
        impact_headline: db_model.impact_headline,
        impact_source: db_model.impact_source,
        declared_from: None,
        cause_line: db_model.cause_line,
        security_case: db_model.security_case,
    }
}

/// Clears the mute before the events, so a failed append cannot leave it muted.
async fn record_muted_auto_resolve(
    conn: &sea_orm::DatabaseConnection,
    org_id: &str,
    incident_id: &str,
    downtime_id: &str,
) -> Result<(), anyhow::Error> {
    infra::table::alert_incidents::clear_muted_by_downtime_id_with(
        conn,
        org_id,
        incident_id,
        downtime_id,
    )
    .await?;
    let resolved = IncidentEvent::resolved(None);
    infra::table::incident_events::append_with(conn, org_id, incident_id, resolved).await?;
    let name = infra::table::downtimes::get_with(conn, org_id, downtime_id)
        .await
        .ok()
        .flatten()
        .map_or_else(|| downtime_id.to_string(), |d| d.name);
    let comment = IncidentEvent::comment("system", format!("Resolved while muted by {name}"));
    infra::table::incident_events::append_with(conn, org_id, incident_id, comment).await?;
    Ok(())
}

pub(super) fn can_claim_lead(acker: &crate::alerts::ack::Caller) -> bool {
    !acker.ai && !acker.email.is_empty() && !acker.email.eq_ignore_ascii_case(SYSTEM_USER_EMAIL)
}

pub async fn ensure_lead(
    org_id: &str,
    incident_id: &str,
    acker: &crate::alerts::ack::Caller,
    source: infra::table::alert_incidents::LeadAck<'_>,
) -> Result<bool, anyhow::Error> {
    if !can_claim_lead(acker) {
        return Ok(false);
    }
    let Some(edited) = infra::table::alert_incidents::ensure_lead_for_human(
        org_id,
        incident_id,
        &acker.email,
        source,
    )
    .await?
    else {
        return Ok(false);
    };
    if let Some(event) = edited.event
        && let Err(e) =
            crate::incidents::send_incident_event_trigger(org_id, incident_id, event).await
    {
        log::error!(
            "[incidents] could not dispatch the lead change of {org_id}/{incident_id}: {e}"
        );
    }
    Ok(true)
}

/// The event and the super-cluster status of an ack change the one ack wrote.
/// [weak: a lost event or publish is logged; the row change stands]
pub async fn record_ack_change(
    org_id: &str,
    incident_id: &str,
    status: config::meta::alerts::incidents::IncidentStatus,
    mut event: IncidentEvent,
    caller: &crate::alerts::ack::Caller,
    acknowledged_at: Option<i64>,
) {
    if let config::meta::alerts::incidents::IncidentEventType::Acknowledged { source, .. } =
        &mut event.event_type
        && !common::meta::incidents_v2::incidents_v2_enabled()
    {
        *source = None;
    }
    if status == config::meta::alerts::incidents::IncidentStatus::Acknowledged
        && let Some(acknowledged_at) = acknowledged_at
        && let Err(e) = ensure_lead(
            org_id,
            incident_id,
            caller,
            infra::table::alert_incidents::LeadAck::Incident { acknowledged_at },
        )
        .await
    {
        log::error!("[incidents] could not set the lead of {org_id}/{incident_id}: {e}");
    }
    let row = match infra::table::alert_incidents::get(org_id, incident_id).await {
        Ok(m) => m,
        Err(e) => {
            log::error!("[incidents] could not read {org_id}/{incident_id} after an ack: {e}");
            None
        }
    };
    let muted = row
        .as_ref()
        .is_some_and(|m| m.muted_by_downtime_id.is_some());
    if let Err(e) = append_event_unless_muted(org_id, incident_id, event, muted).await {
        log::error!("[incidents] could not record the ack of {org_id}/{incident_id}: {e}");
    }
    publish_status(
        org_id,
        incident_id,
        &status.to_string(),
        row.as_ref().and_then(|m| m.resolved_by.as_deref()),
    )
    .await;
    #[cfg(feature = "enterprise")]
    if let Some(by) = row.and_then(|m| m.acknowledged_by.zip(m.acknowledged_at))
        && status == config::meta::alerts::incidents::IncidentStatus::Acknowledged
    {
        use crate::autoobserve::incidents::{RespondedAs, respond_to_incident};
        let (org, id) = (org_id.to_string(), incident_id.to_string());
        respond_to_incident(org, id, RespondedAs::Acknowledged { by: by.0, at: by.1 });
    }
}

/// Update incident status
pub async fn update_status(
    org_id: &str,
    incident_id: &str,
    status: &str,
    user_id: &str,
) -> Result<Incident, anyhow::Error> {
    update_status_as(org_id, incident_id, status, user_id, false).await
}

/// [update_status]; `quiet` treats the incident as muted for this change only.
pub async fn update_status_as(
    org_id: &str,
    incident_id: &str,
    status: &str,
    user_id: &str,
    quiet: bool,
) -> Result<Incident, anyhow::Error> {
    Ok(change_status_as(
        org_id,
        incident_id,
        status,
        user_id,
        quiet,
        Default::default(),
    )
    .await?
    .0)
}

pub async fn resolve_with_details(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
    details: &config::meta::alerts::incident_fields::ResolutionDetails,
    from_suggestion: bool,
) -> Result<Incident, anyhow::Error> {
    let fields = common::meta::incidents_v2::incidents_v2_enabled().then_some(&[][..]);
    resolve_with_edit(
        org_id,
        incident_id,
        user_id,
        infra::table::alert_incidents::ResolutionEdit {
            details: Some(details),
            fields,
            from_suggestion,
        },
    )
    .await
}

pub async fn resolve_with_edit(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
    edit: infra::table::alert_incidents::ResolutionEdit<'_>,
) -> Result<Incident, anyhow::Error> {
    let (mut incident, _) =
        change_status_as(org_id, incident_id, "resolved", user_id, false, edit).await?;
    if let Some(fields) = edit.fields {
        if !fields.is_empty() {
            fanout::nudge(org_id, incident_id);
        }
        custom_fields::populate(&mut incident).await?;
    }
    Ok(incident)
}

/// Runs the one rule when the status change is the one ack's (AK-2, D20). [strong] (reads)
pub async fn authorize_status(
    org_id: &str,
    incident_id: &str,
    status: &str,
    caller: &crate::alerts::ack::Caller,
) -> Result<(), crate::alerts::ack::AckError> {
    use crate::alerts::ack::{self, AckError, Act, Problem};

    if !is_the_one_ack(org_id, incident_id, status)
        .await
        .map_err(|e| AckError::Internal(e.to_string()))?
    {
        return Ok(());
    }
    let problem = Problem::Incident {
        org_id: org_id.to_string(),
        incident_id: incident_id.to_string(),
    };
    ack::authorize_problem(&problem, caller, Act::Ack)
        .await
        .map(|_| ())
}

/// Acknowledging, and reopening an acknowledged incident, are the one ack's (AK-2).
async fn is_the_one_ack(
    org_id: &str,
    incident_id: &str,
    status: &str,
) -> Result<bool, anyhow::Error> {
    Ok(match status {
        "acknowledged" => true,
        "open" => infra::table::alert_incidents::get(org_id, incident_id)
            .await?
            .is_some_and(|m| m.status == "acknowledged" && m.merged_into_id.is_none()),
        _ => false,
    })
}

async fn through_the_one_ack(
    org_id: &str,
    incident_id: &str,
    status: &str,
    user_id: &str,
) -> Result<Incident, anyhow::Error> {
    use crate::alerts::ack::{self, AckError, Problem};

    let problem = Problem::Incident {
        org_id: org_id.to_string(),
        incident_id: incident_id.to_string(),
    };
    let source = config::meta::alerts::ack::AckSource::Incident;
    let done =
        infra::table::alert_incidents::CaseFence::run_ack_effects(org_id, incident_id, async {
            if status == "acknowledged" {
                ack::acknowledge(&problem, user_id, source)
                    .await
                    .map(|_| ())
            } else {
                ack::unack(&problem, user_id, source).await.map(|_| ())
            }
        })
        .await;
    match done {
        // A resolved incident has nothing to acknowledge; the answer is the incident as it stands.
        Ok(()) => {}
        Err(AckError::Conflict(_)) => {
            infra::table::alert_incidents::CaseFence::check_current(org_id, incident_id).await?;
        }
        Err(AckError::CaseChanged(changed)) => {
            return Err(infra::errors::Error::OtherError(changed.into()).into());
        }
        Err(AckError::Archived(archived)) => {
            return Err(infra::errors::Error::OtherError(archived.into()).into());
        }
        Err(AckError::NotFound) => anyhow::bail!("Incident not found"),
        Err(e) => anyhow::bail!("could not change the ack of {incident_id}: {e:?}"),
    }
    let model = infra::table::alert_incidents::get(org_id, incident_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Incident not found"))?;
    model_to_incident(model).await
}

/// [update_status_as] with what its follow-up steps did.
async fn change_status_as(
    org_id: &str,
    incident_id: &str,
    status: &str,
    user_id: &str,
    quiet: bool,
    resolution: infra::table::alert_incidents::ResolutionEdit<'_>,
) -> Result<(Incident, Repairs), anyhow::Error> {
    if is_the_one_ack(org_id, incident_id, status).await? {
        let incident = through_the_one_ack(org_id, incident_id, status, user_id).await?;
        return Ok((incident, Repairs::default()));
    }
    // A reopen waits out a resolve's follow-up steps, so none of them acts on the reopened one.
    let turn = ClusterIncidentTurns.take(org_id, incident_id).await?;
    let changed = change_status_in(
        org_id,
        incident_id,
        status,
        user_id,
        quiet,
        &turn,
        resolution,
    )
    .await;
    turn.end().await;
    changed
}

/// [change_status_as]'s write and follow-up steps, inside the incident's status turn.
async fn change_status_in(
    org_id: &str,
    incident_id: &str,
    status: &str,
    user_id: &str,
    quiet: bool,
    turn: &IncidentTurn,
    resolution: infra::table::alert_incidents::ResolutionEdit<'_>,
) -> Result<(Incident, Repairs), anyhow::Error> {
    // Read before the resolve clears it, so resolving a muted incident still notifies nobody.
    let before = infra::table::alert_incidents::get_rw(org_id, incident_id).await?;
    let muted_before = reads_mute_before(
        status,
        o2_enterprise::enterprise::common::config::get_config()
            .downtimes
            .enabled,
    ) && before
        .as_ref()
        .is_some_and(|m| m.muted_by_downtime_id.is_some());
    // A retry must preserve the resolution timestamp used to deduplicate its event.
    let again = status == "resolved" && before.as_ref().is_some_and(|m| m.status == "resolved");
    let by = resolver_of(user_id);
    let (updated, reopened) = if resolution.details.is_some() || resolution.fields.is_some() {
        let edited = infra::table::alert_incidents::resolve_with_edit(
            infra::db::get_orm_client_rw().await,
            org_id,
            incident_id,
            by,
            resolution,
        )
        .await?;
        v2_fields::dispatch_edit_event(org_id, incident_id, edited.event).await;
        (edited.row, None)
    } else {
        match before {
            Some(m) if again => {
                infra::table::alert_incidents::CaseFence::check_current(org_id, incident_id)
                    .await?;
                (m, None)
            }
            _ if status == "open" => {
                infra::table::alert_incidents::reopen_by(org_id, incident_id, user_id).await?
            }
            _ => (
                infra::table::alert_incidents::update_status_by(org_id, incident_id, status, by)
                    .await?,
                None,
            ),
        }
    };

    let quiet = quiet || muted_before;
    let fence = turn.fence.as_ref();
    finish_status_change(
        org_id,
        incident_id,
        user_id,
        quiet,
        updated,
        fence,
        reopened,
    )
    .await
}

/// `resolved_by` of a status write: the person, or `system` for the system user.
fn resolver_of(user_id: &str) -> &str {
    if user_id == SYSTEM_USER_EMAIL {
        infra::table::alert_incidents::SYSTEM_RESOLVER
    } else {
        user_id
    }
}

async fn finish_status_change(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
    quiet: bool,
    updated: infra::table::entity::alert_incidents::Model,
    fence: &dyn TurnFence,
    reopened: Option<IncidentEvent>,
) -> Result<(Incident, Repairs), anyhow::Error> {
    let status = updated.status.as_str();
    let muted = status_change_is_muted(quiet, updated.muted_by_downtime_id.as_deref());
    // A step in flight when the turn's lease is lost still writes only inside this episode.
    let episode = infra::table::alert_incidents::Episode::of(&updated);
    let mut repairs = Repairs::default();
    // A merged source's page must stay live until the move notice is delivered.
    if status == "resolved" && updated.merged_into_id.is_none() {
        repairs = resolve_follow_ups(
            org_id,
            incident_id,
            user_id,
            muted,
            &episode,
            updated.resolved_by.as_deref(),
            fence,
        )
        .await?;
    } else if let Some(event) = reopened {
        reopen_follow_ups(org_id, incident_id, event, muted, fence).await;
    }
    if !(turn_held(fence, FenceStep::StatusPublish).await
        && publish_episode(
            org_id,
            incident_id,
            &episode,
            updated.resolved_by.as_deref(),
        )
        .await)
    {
        repairs.failed.push("status publish");
    }
    Ok((model_to_incident(updated).await?, repairs))
}

/// A resolve's follow-up steps, each only while `fence` still holds the incident's turn.
async fn resolve_follow_ups(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
    muted: bool,
    episode: &infra::table::alert_incidents::Episode,
    resolved_by: Option<&str>,
    fence: &dyn TurnFence,
) -> Result<Repairs, anyhow::Error> {
    // Every resolution path lands here, so closing the record once covers all of them.
    let oncall = if turn_held(fence, FenceStep::OncallRecovery).await {
        recover_oncall(org_id, incident_id, muted, episode).await
    } else {
        OncallRecovery::Failed
    };
    let mut repairs = Repairs {
        oncall,
        ..Repairs::default()
    };

    if !muted {
        let resolved_at = episode
            .resolved_at
            .ok_or_else(|| anyhow::anyhow!("resolved incident has no resolution timestamp"))?;
        let recorded = turn_held(fence, FenceStep::StatusEvent).await
            && infra::table::incident_events::ensure_resolved(
                org_id,
                incident_id,
                resolved_at,
                user_id,
            )
            .await
            .inspect_err(|e| log::error!("[Incidents] Failed to record resolution event: {e}"))
            .is_ok();
        if !recorded {
            repairs.failed.push("resolution event");
        }
    }

    // A resolve cancels a run that waits for an answer; a working run finishes.
    #[cfg(feature = "enterprise")]
    if !turn_held(fence, FenceStep::Analysis).await {
        repairs.failed.push("analysis stop");
    } else if let Err(e) =
        super::rca_steering::cancel_waiting_on_resolve(org_id, incident_id, user_id, episode).await
    {
        log::error!(
            "[INCIDENTS::RCA] Could not stop the paused run of {org_id}/{incident_id}: {e}"
        );
        repairs.failed.push("analysis stop");
    }
    if common::meta::incidents_v2::incidents_v2_enabled() {
        let principal = resolved_by.filter(|by| {
            !by.is_empty()
                && !by.eq_ignore_ascii_case(SYSTEM_USER_EMAIL)
                && *by != infra::table::alert_incidents::SYSTEM_RESOLVER
                && !crate::organization::is_system_service_account(by)
        });
        let reviewed = turn_held(fence, FenceStep::ReviewDraft).await
            && reviews::on_resolve(org_id, incident_id, principal, episode)
                .await
                .inspect_err(|e| log::error!("[Incidents] Failed to create review draft: {e}"))
                .is_ok();
        if !reviewed {
            repairs.failed.push("review draft");
        }
        housekeeping::enqueue_similarity(org_id, incident_id).await;
    }
    Ok(repairs)
}

/// A reopen's follow-up steps, each only while `fence` still holds the incident's turn.
async fn reopen_follow_ups(
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
    muted: bool,
    fence: &dyn TurnFence,
) {
    if muted {
        return;
    }
    let transition_id = match &event.event_type {
        config::meta::alerts::incidents::IncidentEventType::Reopened { transition_id, .. } => {
            transition_id.clone()
        }
        _ => None,
    };
    if turn_held(fence, FenceStep::StatusEvent).await
        && let Err(e) =
            crate::incidents::send_incident_event_trigger(org_id, incident_id, event).await
    {
        log::error!("[Incidents] Failed to dispatch reopen event: {e}");
    }

    if turn_held(fence, FenceStep::Analysis).await
        && let Err(e) = reopen_analysis(org_id, incident_id, transition_id.as_deref()).await
    {
        log::error!("[Incidents] Failed to track reopen analysis: {e}");
    }
}

async fn reopen_analysis(
    org: &str,
    incident: &str,
    transition_id: Option<&str>,
) -> Result<(), sea_orm::DbErr> {
    use config::meta::alerts::rca_runs::{AutoRunOpts, RunTrigger};
    use infra::table::incident_events::{self, ReopenEffect};

    if let Some(id) = transition_id
        && incident_events::completed_reopen_effects(org, incident, id)
            .await?
            .contains(&ReopenEffect::AutoReopen)
    {
        return Ok(());
    }
    let trigger = RunTrigger::AutoReopen;
    let start =
        start_automatic_rca(org, incident, trigger, AutoRunOpts::for_trigger(trigger)).await;
    if let Some(id) = transition_id
        && start.off_reason() != Some(RCA_OFF_START_FAILED)
    {
        incident_events::complete_reopen_effect(org, incident, id, ReopenEffect::AutoReopen)
            .await?;
    }
    Ok(())
}

/// False, logged, once the incident's turn is lost before `step`; a retry runs it.
async fn turn_held(fence: &dyn TurnFence, step: FenceStep) -> bool {
    match fence.before(step).await {
        Ok(()) => true,
        Err(e) => {
            log::error!("[incidents] {e}");
            false
        }
    }
}

/// The on-call recovery a resolve runs; a muted one notifies nobody.
async fn recover_oncall(
    org_id: &str,
    incident_id: &str,
    muted: bool,
    episode: &infra::table::alert_incidents::Episode,
) -> OncallRecovery {
    use o2_enterprise::enterprise::oncall::escalation::recover_for_resolution;

    if muted {
        return OncallRecovery::Muted;
    }
    if !o2_enterprise::enterprise::oncall::is_enabled() {
        return OncallRecovery::Off;
    }
    match recover_for_resolution(org_id, incident_id, episode).await {
        Ok(_) => OncallRecovery::Ran,
        Err(e) => {
            log::error!("[incidents] on-call recovery failed for {org_id}/{incident_id}: {e}");
            OncallRecovery::Failed
        }
    }
}

/// [publish_status] of `episode`, sent only while the incident is still in it.
async fn publish_episode(
    org_id: &str,
    incident_id: &str,
    episode: &infra::table::alert_incidents::Episode,
    resolved_by: Option<&str>,
) -> bool {
    if !o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        || config::get_config().common.local_mode
    {
        return true;
    }
    let publish = publish_status(org_id, incident_id, &episode.status, resolved_by);
    publish_in_episode(org_id, incident_id, episode, publish).await
}

/// False when `publish` failed or the incident could not be held; a stale one is dropped unsent.
async fn publish_in_episode(
    org_id: &str,
    incident_id: &str,
    episode: &infra::table::alert_incidents::Episode,
    publish: impl std::future::Future<Output = bool>,
) -> bool {
    use infra::table::alert_incidents::while_in_episode;

    match while_in_episode(org_id, incident_id, episode, publish).await {
        Ok(Some(sent)) => sent,
        // The status write that ended the episode publishes its own status.
        Ok(None) => true,
        Err(e) => {
            log::error!("[incidents] could not hold {org_id}/{incident_id} to publish it: {e}");
            false
        }
    }
}

/// False when the cross-region publish failed.
async fn publish_status(
    org_id: &str,
    incident_id: &str,
    status: &str,
    resolved_by: Option<&str>,
) -> bool {
    if o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        && !config::get_config().common.local_mode
        && let Err(e) = o2_enterprise::enterprise::super_cluster::queue::incidents_update_status(
            org_id,
            incident_id,
            status,
            resolved_by,
        )
        .await
    {
        log::error!(
            "[SUPER_CLUSTER] Failed to publish incident update_status: org_id: {org_id}, error: {e}"
        );
        return false;
    }
    true
}

/// Records the resolved event of the auto-resolve job; a muted incident notifies nobody (D3).
pub async fn record_auto_resolved(
    org_id: &str,
    incident_id: &str,
    muted_by_downtime_id: Option<&str>,
) -> Result<(), anyhow::Error> {
    let recorded = if let Some(downtime_id) = muted_by_downtime_id {
        let conn = infra::db::get_orm_client_rw().await;
        record_muted_auto_resolve(conn, org_id, incident_id, downtime_id).await
    } else {
        crate::incidents::append_event(org_id, incident_id, IncidentEvent::resolved(None)).await
    };
    housekeeping::enqueue_similarity(org_id, incident_id).await;
    recorded
}

/// Update incident title
pub async fn update_title(
    org_id: &str,
    incident_id: &str,
    title: &str,
    user_id: &str,
) -> Result<Incident, anyhow::Error> {
    let current = infra::table::alert_incidents::get(org_id, incident_id).await?;
    let from_title = current
        .as_ref()
        .and_then(|i| i.title.clone())
        .unwrap_or_default();

    let updated = infra::table::alert_incidents::update_title(org_id, incident_id, title).await?;

    if from_title != title
        && let Err(e) = crate::incidents::append_event(
            org_id,
            incident_id,
            config::meta::alerts::incidents::IncidentEvent::title_changed(
                from_title, title, user_id,
            ),
        )
        .await
    {
        log::error!(
            "[Incidents] Failed to record title change event: org_id: {org_id}, error: {e}"
        );
    }

    model_to_incident(updated).await
}

/// Sets or clears the incident's assignee and records who changed it.
pub async fn update_assignee(
    org_id: &str,
    incident_id: &str,
    assigned_to: Option<&str>,
    user_id: &str,
) -> Result<Incident, anyhow::Error> {
    use infra::table::alert_incidents::{assign_lead, assign_lead_for_notify};

    let queue_notice = common::meta::incidents_v2::incidents_v2_enabled();
    let edited = if queue_notice {
        assign_lead_for_notify(org_id, incident_id, assigned_to, user_id).await?
    } else {
        assign_lead(org_id, incident_id, assigned_to, user_id).await?
    }
    .ok_or_else(|| anyhow::anyhow!("Incident not found"))?;
    let Some(event) = edited.event else {
        return model_to_incident(edited.row).await;
    };
    let before = if let config::meta::alerts::incidents::IncidentEventType::AssignmentChanged {
        from,
        ..
    } = &event.event_type
    {
        from.as_deref()
    } else {
        None
    };
    if let Err(e) =
        crate::incidents::send_incident_event_trigger(org_id, incident_id, event.clone()).await
    {
        log::error!(
            "[Incidents] Failed to dispatch assignment event: org_id: {org_id}, error: {e}"
        );
    }
    if queue_notice {
        if let Some(key) = housekeeping::notify::transition_key(&event) {
            housekeeping::notify::arm_transitions(org_id, incident_id, &[key]).await;
        }
    } else {
        v2_fields::notify_assignment(before, &edited.row, user_id).await;
    }
    model_to_incident(edited.row).await
}

/// A more severe attached firing raises the case's priority; the timeline records who attached.
pub async fn attach_firings_to_case(
    org_id: &str,
    case_id: Option<&str>,
    title: &str,
    severity: config::meta::alerts::incidents::IncidentSeverity,
    firings: &[o2_enterprise::enterprise::security::cases::AttachedFiring],
    user_id: &str,
) -> Result<Incident, anyhow::Error> {
    let key_type = config::meta::alerts::incidents::KeyType::AlertId.to_string();
    let (case, opened_at) = match case_id {
        Some(id) => (
            infra::table::alert_incidents::prepare_case_attachment(org_id, id, user_id).await?,
            None,
        ),
        None => {
            let first = firings
                .iter()
                .map(|f| f.fired_at)
                .min()
                .unwrap_or_else(config::utils::time::now_micros);
            let case = infra::table::alert_incidents::create_security_case(
                org_id,
                &severity.to_string(),
                serde_json::json!({}),
                &key_type,
                infra::table::alert_incidents::CaseActivity {
                    first_event_at: first,
                    last_event_at: first,
                    historical: false,
                },
                Some(title.to_string()),
                None,
            )
            .await?;
            if let Err(e) = infra::table::incident_events::init(org_id, &case.id).await {
                log::error!(
                    "[Incidents] Failed to init events for case {org_id}/{}: {e}",
                    case.id
                );
            }
            (case, Some(first))
        }
    };
    if let Some(first) = opened_at
        && let Err(e) = publish_case_create(org_id, &key_type, severity, first, title).await
    {
        log::error!("[SUPER_CLUSTER] Failed to publish case create: org_id: {org_id}, error: {e}");
    }

    let linked: std::collections::HashSet<(String, i64)> =
        infra::table::alert_incidents::get_incident_alerts(&case.id)
            .await?
            .into_iter()
            .map(|l| (l.alert_id, l.alert_fired_at))
            .collect();
    let mut alert_ids = Vec::new();
    let mut alert_names = Vec::new();
    for firing in firings {
        if linked.contains(&(firing.alert_id.clone(), firing.fired_at)) {
            continue;
        }
        infra::table::alert_incidents::add_alert_to_incident(
            &case.id,
            &firing.alert_id,
            &firing.alert_name,
            AlertKind::Internal.as_str(),
            firing.fired_at,
            "manual",
        )
        .await?;
        if let Err(e) = publish_case_add_alert(org_id, &case.id, firing).await {
            log::error!(
                "[SUPER_CLUSTER] Failed to publish case add_alert: org_id: {org_id}, error: {e}"
            );
        }
        if let Err(e) = infra::table::incident_events::record_alert(
            org_id,
            &case.id,
            &firing.alert_id,
            &firing.alert_name,
            firing.fired_at,
        )
        .await
        {
            log::error!(
                "[Incidents] Failed to record alert event for case {org_id}/{}: {e}",
                case.id
            );
        }
        alert_ids.push(firing.alert_id.clone());
        alert_names.push(firing.alert_name.clone());
    }
    if !alert_ids.is_empty()
        && let Err(e) = crate::incidents::append_event(
            org_id,
            &case.id,
            IncidentEvent::alerts_attached(user_id, alert_ids, alert_names),
        )
        .await
    {
        log::error!("[Incidents] Failed to record attach event: org_id: {org_id}, error: {e}");
    }
    if let Some((from, to)) = escalated_severity(&case.severity, Some(severity), None) {
        infra::table::alert_incidents::update_severity(org_id, &case.id, &to.to_string()).await?;
        if let Err(e) = crate::incidents::append_event(
            org_id,
            &case.id,
            IncidentEvent::severity_upgrade(from, to, format!("{user_id} attached a {to} firing")),
        )
        .await
        {
            log::error!(
                "[Incidents] Failed to record severity event: org_id: {org_id}, error: {e}"
            );
        }
    }

    let case = infra::table::alert_incidents::get_rw(org_id, &case.id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Incident not found"))?;
    model_to_incident(case).await
}

/// Opens a case from one event, or adds it to `case_id`; the case spans the event's time.
pub async fn attach_event_to_case(
    org_id: &str,
    case_id: Option<&str>,
    title: Option<&str>,
    event: &CaseEvent,
    user_id: &str,
) -> Result<Incident, anyhow::Error> {
    use o2_enterprise::enterprise::security::cases;

    let attached = IncidentEvent::event_attached(user_id, &event.stream, event.at);
    let case = match case_id {
        Some(id) => {
            infra::table::alert_incidents::attach_case_event(
                org_id,
                id,
                event.at,
                attached.clone(),
            )
            .await?;
            id.to_string()
        }
        None => {
            let named = &event.opening.entities;
            let entity = named
                .first()
                .cloned()
                .or_else(|| cases::entity_of(&event.fields));
            let title = title
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| cases::event_case_title(&event.stream, entity.as_ref()));
            let key_type = match entity {
                Some(_) => config::meta::alerts::incidents::KeyType::Primary,
                None => config::meta::alerts::incidents::KeyType::AlertId,
            }
            .to_string();
            let mut group = entity
                .as_ref()
                .map(cases::Entity::group_values)
                .unwrap_or_default();
            // One value per kind: the case key holds the analyst's other entities beside the first.
            for extra in named.iter().skip(1) {
                group
                    .entry(extra.key.to_string())
                    .or_insert_with(|| extra.value.clone());
            }
            let dims = serde_json::to_value(group)?;
            let severity = event.opening.severity.unwrap_or_default();
            let case = infra::table::alert_incidents::create_security_case(
                org_id,
                &severity.to_string(),
                dims,
                &key_type,
                infra::table::alert_incidents::CaseActivity {
                    first_event_at: event.at,
                    last_event_at: event.at,
                    historical: false,
                },
                Some(title.clone()),
                None,
            )
            .await?;
            if let Err(e) = infra::table::incident_events::init(org_id, &case.id).await {
                log::error!(
                    "[Incidents] Failed to init events for case {org_id}/{}: {e}",
                    case.id
                );
            }
            if let Err(e) = publish_case_create(org_id, &key_type, severity, event.at, &title).await
            {
                log::error!(
                    "[SUPER_CLUSTER] Failed to publish case create: org_id: {org_id}, error: {e}"
                );
            }
            case.id
        }
    };
    let result = if case_id.is_some() {
        crate::incidents::send_incident_event_trigger(org_id, &case, attached).await
    } else {
        crate::incidents::append_event(org_id, &case, attached).await
    };
    if let Err(e) = result {
        log::error!("[Incidents] Failed to record event attach: org_id: {org_id}, error: {e}");
    }
    if let Some(note) = event
        .opening
        .note
        .as_deref()
        .filter(|n| !n.trim().is_empty())
        && let Err(e) =
            crate::incidents::append_event(org_id, &case, IncidentEvent::comment(user_id, note))
                .await
    {
        log::error!("[Incidents] Failed to record the case note: org_id: {org_id}, error: {e}");
    }
    let case = infra::table::alert_incidents::get_rw(org_id, &case)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Incident not found"))?;
    model_to_incident(case).await
}

/// Whether incident writes are published to the other regions of a super-cluster.
fn replicates_incidents() -> bool {
    o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled
        && !config::get_config().common.local_mode
}

/// Replicates a manually opened case, as correlation does for one a firing opens.
async fn publish_case_create(
    org_id: &str,
    key_type: &str,
    severity: config::meta::alerts::incidents::IncidentSeverity,
    first: i64,
    title: &str,
) -> Result<(), anyhow::Error> {
    if !replicates_incidents() {
        return Ok(());
    }
    o2_enterprise::enterprise::super_cluster::queue::incidents_create_with_mute(
        org_id,
        key_type,
        &severity.to_string(),
        serde_json::json!({}),
        first,
        Some(title.to_string()),
        None,
    )
    .await
}

/// Replicates one firing attached to a case by hand.
async fn publish_case_add_alert(
    org_id: &str,
    case_id: &str,
    firing: &o2_enterprise::enterprise::security::cases::AttachedFiring,
) -> Result<(), anyhow::Error> {
    if !replicates_incidents() {
        return Ok(());
    }
    let alert = infra::table::alert_incidents::FirstAlert {
        alert_id: &firing.alert_id,
        alert_name: &firing.alert_name,
        alert_kind: "internal",
        correlation_reason: "manual",
        labels: None,
        severity: None,
    };
    o2_enterprise::enterprise::super_cluster::queue::incidents_add_alert(
        org_id,
        case_id,
        &alert,
        firing.fired_at,
    )
    .await
}

/// Update incident severity
pub async fn update_severity(
    org_id: &str,
    incident_id: &str,
    severity: &str,
    user_id: &str,
) -> Result<Incident, anyhow::Error> {
    let to: config::meta::alerts::incidents::IncidentSeverity =
        severity.parse().unwrap_or_default();
    let mut recorded = None;
    // The change and its override event commit under the incident lock, so a put-back sees both.
    let plan = |inputs: infra::table::alert_incidents::SeverityPlan<'_>| {
        let from = inputs.current.parse().unwrap_or_default();
        let event = IncidentEvent::severity_override(from, to, user_id);
        recorded = Some(event.clone());
        Some((to.to_string(), event))
    };
    let changed = infra::table::alert_incidents::replan_severity(org_id, incident_id, plan).await?;
    let updated = infra::table::alert_incidents::get_rw(org_id, incident_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Incident not found"))?;
    if let (Some(_), Some(event)) = (changed, recorded) {
        let muted = updated.muted_by_downtime_id.is_some();
        notify_severity_change(org_id, incident_id, event, muted).await;
    }
    model_to_incident(updated).await
}

/// Records and notifies a severity change already stored; nothing when it did not change.
pub async fn announce_severity_change(
    org_id: &str,
    incident_id: &str,
    from_severity: config::meta::alerts::incidents::IncidentSeverity,
    to_severity: config::meta::alerts::incidents::IncidentSeverity,
    user_id: &str,
    muted: bool,
) {
    if from_severity == to_severity {
        return;
    }
    if let Err(e) = append_event_unless_muted(
        org_id,
        incident_id,
        config::meta::alerts::incidents::IncidentEvent::severity_override(
            from_severity,
            to_severity,
            user_id,
        ),
        muted,
    )
    .await
    {
        log::error!("[Incidents] Failed to record severity event: org_id: {org_id}, error: {e}");
    }
    if !muted {
        send_incident_severity_notification(org_id, incident_id).await;
    }
}

/// Tells workflows and destinations of a severity change already recorded; a muted one, nobody.
pub async fn notify_severity_change(
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
    muted: bool,
) {
    if muted {
        return;
    }
    if let Err(e) = crate::incidents::send_incident_event_trigger(org_id, incident_id, event).await
    {
        log::error!("[Incidents] Failed to send severity event: org_id: {org_id}, error: {e}");
    }
    send_incident_severity_notification(org_id, incident_id).await;
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "enterprise")]
    pub(super) mod findings {
        use std::{
            collections::HashMap,
            sync::{
                Arc, Mutex,
                atomic::{AtomicU64, AtomicUsize, Ordering},
            },
        };

        use infra::table::entity::alert_incidents as incident_rows;
        use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, sea_query::Expr};

        use super::super::*;

        thread_local! {
            pub(in crate::alerts::incidents) static QUIET_ON: std::cell::Cell<Option<bool>> =
                const { std::cell::Cell::new(None) };
        }

        const TITLE: &str = "checkout (logs) stopped sending data";
        const ONSET: i64 = 1_793_784_600_000_000;
        const QUARTER_HOUR: i64 = 900_000_000;
        /// A re-onset inside the cohort gap, so the finding's open incident still takes it.
        const NEXT_ONSET: i64 = ONSET + 300_000_000;
        const BACK: i64 = ONSET + 4 * QUARTER_HOUR;
        /// Ample for an unblocked write to land on SQLite or a local Postgres.
        const WAIT: std::time::Duration = std::time::Duration::from_millis(500);
        const PERSON: &str = "someone@example.com";

        /// Stands in for on-call: counts pages and links, and refuses either on demand.
        #[derive(Default)]
        struct Pager {
            state: Mutex<Paged>,
            /// Record lookups wait briefly for a second one, so racing attempts both pass it.
            meet: bool,
            lookups: AtomicUsize,
            /// The first route waits inside, as a holder whose lease lapses mid-route does.
            stall: bool,
            routing: tokio::sync::Notify,
            resume: tokio::sync::Notify,
            stalls: AtomicUsize,
        }

        impl Pager {
            fn meeting() -> Self {
                Self {
                    meet: true,
                    ..Self::default()
                }
            }

            fn stalling() -> Self {
                Self {
                    stall: true,
                    ..Self::default()
                }
            }

            fn pages(&self) -> usize {
                self.state.lock().unwrap().pages
            }

            fn age_pages(&self, by: i64) {
                for record in self.state.lock().unwrap().records.values_mut() {
                    record.opened_at -= by;
                }
            }

            fn for_team(team_id: &str) -> Self {
                let pager = Self::default();
                pager.state.lock().unwrap().team_id = Some(team_id.to_string());
                pager
            }

            fn refusing(route: bool, attach: bool) -> Self {
                let pager = Self::default();
                {
                    let mut s = pager.state.lock().unwrap();
                    s.refuse_route = route;
                    s.refuse_attach = attach;
                }
                pager
            }

            /// None makes the budget read fail; an org never set reads the deployment default.
            fn set_budget(&self, org_id: &str, pages: Option<u32>) {
                let mut s = self.state.lock().unwrap();
                s.budgets.insert(org_id.to_string(), pages);
            }

            fn heal(&self) {
                let mut s = self.state.lock().unwrap();
                s.refuse_route = false;
                s.refuse_attach = false;
            }

            fn counts(&self) -> (usize, usize) {
                let s = self.state.lock().unwrap();
                (s.routes, s.attaches)
            }

            /// The incident the only on-call record is linked to.
            fn linked_to(&self) -> Option<String> {
                let s = self.state.lock().unwrap();
                match s.records.len() {
                    1 => s
                        .records
                        .values()
                        .next()
                        .and_then(|r| r.incident_id.clone()),
                    _ => None,
                }
            }
        }

        #[async_trait::async_trait]
        impl FindingPager for Pager {
            async fn record(
                &self,
                _org_id: &str,
                incident_id: &str,
            ) -> anyhow::Result<Option<config::meta::oncall::Response>> {
                let record = self.state.lock().unwrap().records.get(incident_id).cloned();
                if self.meet {
                    self.lookups.fetch_add(1, Ordering::SeqCst);
                    for _ in 0..50 {
                        if self.lookups.load(Ordering::SeqCst) >= 2 {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    }
                }
                Ok(record)
            }

            async fn route(
                &self,
                org_id: &str,
                incident_id: &str,
                title: &str,
                streams: &[(String, String)],
            ) -> RoutedIncident {
                self.state
                    .lock()
                    .unwrap()
                    .routed
                    .push((title.to_string(), streams.to_vec()));
                if self.stall && self.stalls.fetch_add(1, Ordering::SeqCst) == 0 {
                    self.routing.notify_one();
                    self.resume.notified().await;
                }
                let mut s = self.state.lock().unwrap();
                s.routes += 1;
                // Opens firing 1 once, like the unique index under start_once_for_incident.
                if let Some(record) = s.records.get(incident_id).cloned() {
                    return RoutedIncident {
                        record: Some(record),
                        impacted_error: None,
                        error: None,
                    };
                }
                if s.refuse_route {
                    return RoutedIncident {
                        record: None,
                        impacted_error: None,
                        error: Some(anyhow::anyhow!("paging refused")),
                    };
                }
                let mut record = page_record(org_id, incident_id, title);
                record.team_id = s.team_id.clone();
                s.pages += 1;
                if s.refuse_attach {
                    s.records.insert(incident_id.to_string(), record.clone());
                    return RoutedIncident {
                        record: Some(record),
                        impacted_error: None,
                        error: Some(anyhow::anyhow!("link refused")),
                    };
                }
                record.incident_id = Some(incident_id.to_string());
                s.records.insert(incident_id.to_string(), record.clone());
                RoutedIncident {
                    record: Some(record),
                    impacted_error: None,
                    error: None,
                }
            }

            async fn attach(
                &self,
                _org_id: &str,
                record_id: &str,
                incident_id: &str,
            ) -> anyhow::Result<()> {
                let mut s = self.state.lock().unwrap();
                s.attaches += 1;
                if s.refuse_attach {
                    anyhow::bail!("link refused");
                }
                if let Some(record) = s.records.values_mut().find(|r| r.id == record_id) {
                    record.incident_id = Some(incident_id.to_string());
                }
                Ok(())
            }

            async fn pages_per_day(&self, org_id: &str) -> anyhow::Result<u32> {
                use o2_enterprise::enterprise::autoobserve::paging_settings::PagingSettings;

                let s = self.state.lock().unwrap();
                match s.budgets.get(org_id) {
                    Some(None) => anyhow::bail!("the budget read failed"),
                    Some(Some(pages)) => Ok(*pages),
                    None => Ok(PagingSettings::default().pages_per_day()),
                }
            }

            async fn pages_since(
                &self,
                org_id: &str,
                since: i64,
                limit: u32,
            ) -> anyhow::Result<Vec<infra::table::oncall_responses::TeamPage>> {
                let s = self.state.lock().unwrap();
                let mut pages: Vec<_> = s
                    .records
                    .values()
                    .filter(|r| r.org_id == org_id && r.team_id.is_some() && r.opened_at > since)
                    .map(team_page)
                    .collect();
                pages.sort_by_key(|r| std::cmp::Reverse(r.opened_at));
                pages.truncate(limit as usize);
                Ok(pages)
            }
        }

        #[derive(Default)]
        struct Paged {
            /// On-call records by incident, one each, as the subject's unique index allows.
            records: HashMap<String, config::meta::oncall::Response>,
            routes: usize,
            pages: usize,
            attaches: usize,
            refuse_route: bool,
            refuse_attach: bool,
            team_id: Option<String>,
            routed: Vec<(String, Vec<(String, String)>)>,
            budgets: HashMap<String, Option<u32>>,
        }

        fn page_record(
            org_id: &str,
            incident_id: &str,
            title: &str,
        ) -> config::meta::oncall::Response {
            serde_json::from_value(serde_json::json!({
                "id": format!("page-{incident_id}"),
                "org_id": org_id,
                "subject": {"subject_type": "incident", "source_id": incident_id, "firing": 1},
                "team_id": null,
                "title": title,
                "priority": 2,
                "responder_role": "owner",
                "state": "triggered",
                "opened_at": config::utils::time::now_micros(),
                "incident_id": null,
                "updated_at": 1
            }))
            .unwrap()
        }

        fn team_page(
            record: &config::meta::oncall::Response,
        ) -> infra::table::oncall_responses::TeamPage {
            infra::table::oncall_responses::TeamPage {
                id: record.id.clone(),
                team_id: record.team_id.clone(),
                opened_at: record.opened_at,
                subject_id: record.subject.subject_id(),
            }
        }

        fn finding(org_id: &str, at: i64) -> FindingIncident {
            FindingIncident {
                org_id: org_id.to_string(),
                subject_id: "autoobserve:finding-a".to_string(),
                title: TITLE.to_string(),
                dimensions: finding_dimensions("stream_silence", "logs", "checkout"),
                triggered_at: at,
                streams: vec![("logs".to_string(), "checkout".to_string())],
                page_title: TITLE.to_string(),
                cohort: true,
                dims: HashMap::new(),
            }
        }

        fn member(org_id: &str, kind: &str, i: usize, at: i64) -> FindingIncident {
            let name = format!("s{i}");
            let title = o2_enterprise::enterprise::autoobserve::plugins::stream::page_title(
                kind, "logs", &name,
            );
            FindingIncident {
                org_id: org_id.to_string(),
                subject_id: format!("autoobserve:{kind}-{name}"),
                title: title.clone(),
                dimensions: finding_dimensions(kind, "logs", &name),
                triggered_at: at,
                streams: vec![("logs".to_string(), name)],
                page_title: title,
                cohort: true,
                dims: HashMap::new(),
            }
        }

        fn stop(org_id: &str, i: usize) -> FindingIncident {
            member(org_id, "stream_silence", i, ONSET)
        }

        async fn age(id: &str, links_by: i64, incident_by: i64) {
            use infra::table::entity::alert_incident_alerts as links;

            let conn = infra::db::get_orm_client_rw().await;
            links::Entity::update_many()
                .col_expr(
                    links::Column::CreatedAt,
                    Expr::col(links::Column::CreatedAt).sub(links_by),
                )
                .filter(links::Column::IncidentId.eq(id))
                .exec(conn)
                .await
                .unwrap();
            incident_rows::Entity::update_many()
                .col_expr(
                    incident_rows::Column::CreatedAt,
                    Expr::col(incident_rows::Column::CreatedAt).sub(incident_by),
                )
                .filter(incident_rows::Column::Id.eq(id))
                .exec(conn)
                .await
                .unwrap();
        }

        async fn title_of(org_id: &str, id: &str) -> String {
            infra::table::alert_incidents::get_rw(org_id, id)
                .await
                .unwrap()
                .unwrap()
                .title
                .unwrap_or_default()
        }

        #[tokio::test]
        async fn one_three_and_forty_streams_stopping_together_open_one_incident_and_page_once() {
            use o2_enterprise::enterprise::autoobserve::context::COHORT_NAMES_SHOWN;

            let _db = store().await;
            for n in [1, 3, 40] {
                let (org, pager) = (new_org(), Pager::default());
                let names: Vec<String> = (0..n).map(|i| format!("s{i}")).collect();
                {
                    let mut schemas = infra::schema::STREAM_SCHEMAS_LATEST.write().await;
                    for name in &names {
                        let empty = arrow_schema::Schema::empty();
                        let cached = infra::schema::SchemaCache::new(empty);
                        schemas.insert(format!("{org}/logs/{name}"), cached);
                    }
                }
                // Under its real finding id, so the incident list names the member's stream.
                let named = |i: usize| FindingIncident {
                    subject_id: format!(
                        "{}{}",
                        crate::autoobserve::incidents::SUBJECT_PREFIX,
                        o2_enterprise::enterprise::autoobserve::plugins::stream::finding_id(
                            &org,
                            "stream_silence",
                            &format!("logs/s{i}"),
                        )
                    ),
                    ..stop(&org, i)
                };
                let mut ids = Vec::new();
                for i in 0..n {
                    ids.push(open(&named(i), &pager).await.unwrap());
                }
                assert!(ids.iter().all(|id| *id == ids[0]), "{n}: {ids:?}");
                assert_eq!(incidents_of(&org).await.len(), 1, "{n}");
                assert_eq!(pager.pages(), 1, "{n} streams, one page");
                let links = infra::table::alert_incidents::get_incident_alerts(&ids[0])
                    .await
                    .unwrap();
                assert_eq!(links.len(), n, "every member is linked");
                let want = match n {
                    1 => "s0 (logs) stopped sending data".to_string(),
                    _ => format!("{n} streams stopped sending data, including s0 (logs)"),
                };
                assert_eq!(title_of(&org, &ids[0]).await, want);
                let row = infra::table::alert_incidents::get_rw(&org, &ids[0])
                    .await
                    .unwrap();
                let row = row.unwrap();
                assert!(
                    row.rca_run_id.is_some() || row.rca_off_reason.is_some(),
                    "{n} streams, one analysis decided on the one incident"
                );
                let (thread, _) = issue_incidents_of(&org).await.remove(&ids[0]).unwrap();
                match thread.cohort {
                    None => assert_eq!(n, 1, "only a lone member has no cohort"),
                    Some(c) => {
                        assert_eq!(c.streams as usize, n);
                        assert_eq!(c.names.len(), COHORT_NAMES_SHOWN, "{n}: the shown cap");
                        assert!(c.names.iter().all(|m| names.contains(m)), "{c:?}");
                    }
                }
                let mut schemas = infra::schema::STREAM_SCHEMAS_LATEST.write().await;
                for name in &names {
                    schemas.remove(&format!("{org}/logs/{name}"));
                }
            }
        }

        #[tokio::test]
        async fn a_stop_joins_by_its_onset_and_never_a_day_old_incident() {
            use o2_enterprise::enterprise::autoobserve::plugins::stream::page_cohort_max_age_us;

            const MINUTE: i64 = 60_000_000;
            let _db = store().await;
            let day_old = page_cohort_max_age_us() + MINUTE;
            for (case, onset, links_by, incident_by, joins) in [
                ("same onset, links 15m44s old", ONSET, 944_000_000, 0, true),
                (
                    "same tick, onsets an hour apart",
                    ONSET + 4 * QUARTER_HOUR,
                    0,
                    0,
                    false,
                ),
                ("onsets 9 min apart", ONSET + 9 * MINUTE, 0, 0, true),
                ("same onset, a day-old incident", ONSET, 0, day_old, false),
            ] {
                let (org, pager) = (new_org(), Pager::default());
                let first = open(&stop(&org, 0), &pager).await.unwrap();
                age(&first, links_by, incident_by).await;
                let next = open(&member(&org, "stream_silence", 1, onset), &pager)
                    .await
                    .unwrap();
                assert_eq!(next == first, joins, "{case}");
                assert_eq!(pager.pages(), if joins { 1 } else { 2 }, "{case}");
            }
        }

        #[tokio::test]
        async fn a_member_that_stops_again_past_the_gap_or_the_day_opens_and_pages_its_own() {
            use o2_enterprise::enterprise::autoobserve::plugins::stream::page_cohort_max_age_us;

            let _db = store().await;
            let minute = 60_000_000;
            let day_old = page_cohort_max_age_us() + minute;
            for (again_at, incident_by) in [(BACK + QUARTER_HOUR, 0), (NEXT_ONSET, day_old)] {
                let (org, pager) = (new_org(), Pager::default());
                let (a, b) = (stop(&org, 0), stop(&org, 1));
                let first = open(&a, &pager).await.unwrap();
                assert_eq!(open(&b, &pager).await.unwrap(), first);
                let back = again_at - minute;
                let resolved = resolve_finding_firing(&org, &a.subject_id, a.triggered_at, back)
                    .await
                    .unwrap();
                assert!(!resolved, "the other member is still stopped");
                infra::table::alert_incidents::acknowledge(&org, &first, PERSON)
                    .await
                    .unwrap();
                age(&first, 0, incident_by).await;
                let again = member(&org, "stream_silence", 0, again_at);
                let second = open(&again, &pager).await.unwrap();
                assert_ne!(second, first, "{again_at}/{incident_by}: a new outage");
                assert_eq!(pager.pages(), 2, "and its own page");
                assert_eq!(status(&org, &first).await, "acknowledged");
                let replay = open(&again, &pager).await.unwrap();
                assert_eq!(replay, second, "a replay of the firing keeps its incident");
                assert_eq!(pager.pages(), 2);
            }
        }

        #[tokio::test]
        async fn each_incident_says_who_it_paged_or_why_nobody_was() {
            use config::meta::oncall::{ResponderRole, SubjectRef, SubjectType};

            use crate::autoobserve::incidents::{PAGE_PENDING_US, PageOutcome, PageView};

            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let team = infra::table::oncall_teams::create(&org, "shop", "UTC", None)
                .await
                .unwrap();
            infra::table::oncall_routing_config::set_default_team(&org, Some(&team.id))
                .await
                .unwrap();
            age_teams(&org, 2 * PAGE_PENDING_US).await;
            let mut ids = Vec::new();
            for i in 0..5 {
                let mut own = stop(&org, i);
                own.cohort = false;
                ids.push(open(&own, &pager).await.unwrap());
            }
            let paged = SubjectRef::new(SubjectType::Incident, ids[0].clone(), 1);
            let record = infra::table::oncall_responses::open(
                &org,
                &paged,
                Some(&team.id),
                2,
                Some(TITLE),
                ResponderRole::Owner,
                None,
            )
            .await
            .unwrap();
            note_budgeted(&org, &ids[4], &record.id, 1).await.unwrap();
            let sample = Some((SubjectType::Incident, ids[1].as_str(), Some(TITLE), 2));
            let now = config::utils::time::now_micros();
            infra::table::oncall_ownership::record_unrouted(
                &org,
                &HashMap::new(),
                sample,
                None,
                now,
            )
            .await
            .unwrap();
            age(&ids[3], 0, PAGE_PENDING_US + 60_000_000).await;
            let pages = pages_of(&org, true).await;
            assert_eq!(
                serde_json::to_value(&pages[&ids[0]]).unwrap(),
                serde_json::json!({"outcome": "paged", "team_id": team.id, "team_name": "shop"})
            );
            let nobody = |outcome| PageView {
                outcome,
                team_id: None,
                team_name: None,
            };
            assert_eq!(
                pages[&ids[1]],
                nobody(PageOutcome::Unrouted),
                "its queue sample"
            );
            assert_eq!(pages[&ids[2]], nobody(PageOutcome::Pending), "just opened");
            assert_eq!(
                pages[&ids[3]],
                nobody(PageOutcome::Failed),
                "the default team would take it"
            );
            assert_eq!(
                serde_json::to_value(&pages[&ids[3]]).unwrap(),
                serde_json::json!({"outcome": "failed", "team_id": null, "team_name": null})
            );
            assert_eq!(
                serde_json::to_value(&pages[&ids[4]]).unwrap(),
                serde_json::json!({"outcome": "budgeted", "team_id": null, "team_name": null})
            );
            let threads = issue_incidents_of(&org).await;
            let (thread, firings) = &threads[&ids[0]];
            let own = ("stream_silence-s0".to_string(), ONSET);
            assert_eq!(
                *firings,
                std::collections::BTreeSet::from([own]),
                "its link's onset"
            );
            assert_eq!(
                (thread.paged, thread.page_failed, thread.acked_by.as_deref()),
                (true, false, None)
            );
            assert_eq!(thread.response_id.as_deref(), Some(record.id.as_str()));
            assert_eq!(thread.team_name.as_deref(), Some("shop"));
            let url = format!("/web/oncall/responses/{}?org_identifier={org}", record.id);
            assert!(thread.page_url.as_deref().unwrap().ends_with(&url));
            let (failed, _) = &threads[&ids[3]];
            assert_eq!((failed.paged, failed.page_failed), (false, true));
            assert_eq!((&failed.response_id, &failed.page_url), (&None, &None));
            let (held, _) = &threads[&ids[4]];
            assert_eq!(
                (held.paged, held.page_failed, &held.response_id),
                (false, false, &None)
            );
            let spent = held
                .budget_spent_by
                .as_ref()
                .expect("the page that used it");
            assert_eq!(spent.team_name.as_deref(), Some("shop"));
            assert_eq!(spent.page_url, thread.page_url);
            assert_eq!(
                (spent.paged_at, spent.pages_per_day, spent.streams),
                (record.opened_at, 1, 1)
            );
            assert_eq!(spent.stream_name, "s0");
        }

        #[test]
        fn the_page_budget_counts_team_pages_inside_the_window() {
            use o2_enterprise::enterprise::autoobserve::paging_settings::page_budget_window_us;

            let hour = 3_600_000_000;
            let page =
                |id: &str, team: Option<&str>, ago: i64| infra::table::oncall_responses::TeamPage {
                    id: format!("page-{id}"),
                    team_id: team.map(str::to_string),
                    opened_at: ONSET - ago,
                    subject_id: format!("{id}#1"),
                };
            let recent = page("a", Some("shop"), hour);
            let older = page("b", Some("shop"), 2 * hour);
            let window_old = page("c", Some("shop"), page_budget_window_us());
            let teamless = page("d", None, hour);
            let cases: [(u32, Vec<_>, Option<&str>); 6] = [
                (1, vec![], None),
                (1, vec![recent.clone()], Some("page-a")),
                (1, vec![window_old], None),
                (1, vec![teamless], None),
                (2, vec![recent.clone()], None),
                (2, vec![older, recent], Some("page-a")),
            ];
            for (n, (limit, pages, want)) in cases.into_iter().enumerate() {
                let spent = page_budget_spent(limit, &pages, ONSET).map(|p| p.id.as_str());
                assert_eq!(spent, want, "case {n}");
            }
        }

        #[tokio::test]
        async fn a_spent_page_budget_opens_and_analyses_the_incident_but_pages_nobody() {
            use o2_enterprise::enterprise::autoobserve::{
                INTERVAL_SECS, paging_settings::page_budget_window_us,
            };

            let _db = store().await;
            let (a, b, pager) = (new_org(), new_org(), Pager::for_team("shop"));
            let gap = 3 * INTERVAL_SECS * 1_000_000;
            // Onsets an hour apart, past the cohort gap, so each stop opens its own incident.
            let later = |org: &str, i: usize| {
                member(
                    org,
                    "stream_silence",
                    i,
                    ONSET + 4 * QUARTER_HOUR * i as i64,
                )
            };
            let first = open(&stop(&a, 0), &pager).await.unwrap();
            assert_eq!(pager.pages(), 1, "the first stop pages");
            age(&first, gap, 0).await;
            let held = later(&a, 1);
            let second = open(&held, &pager).await.unwrap();
            assert_ne!(second, first, "its own incident");
            assert_eq!(pager.pages(), 1, "the budget is spent");
            assert_eq!(
                budgeted_page(&a, &second).await.unwrap(),
                Some(BudgetedPage {
                    record_id: format!("page-{first}"),
                    pages_per_day: 1
                })
            );
            let row = infra::table::alert_incidents::get_rw(&a, &second)
                .await
                .unwrap()
                .unwrap();
            assert!(
                row.rca_run_id.is_some() || row.rca_off_reason.is_some(),
                "its analysis was still decided"
            );
            pager.set_budget(&b, Some(2));
            let b_first = open(&stop(&b, 0), &pager).await.unwrap();
            assert_eq!(pager.pages(), 2, "another org has its own budget");
            age(&b_first, gap, 0).await;
            pager.set_budget(&b, None);
            let unread = later(&b, 1);
            assert!(
                open(&unread, &pager).await.is_err(),
                "an unread budget fails the act"
            );
            pager.set_budget(&b, Some(2));
            let b_second = open(&unread, &pager).await.unwrap();
            assert_eq!(budgeted_page(&b, &b_second).await.unwrap(), None);
            assert_eq!(pager.pages(), 3, "its retry pages inside B's budget of two");
            pager.age_pages(page_budget_window_us());
            assert_eq!(open(&held, &pager).await.unwrap(), second);
            assert_eq!(pager.pages(), 3, "a held incident never pages later");
            age(&second, gap, 0).await;
            assert_ne!(open(&later(&a, 2), &pager).await.unwrap(), second);
            assert_eq!(
                pager.pages(),
                4,
                "a window after the page, the next stop pages"
            );
        }

        #[tokio::test]
        async fn a_page_nobody_could_take_reads_unrouted_without_its_queue_sample() {
            use crate::autoobserve::incidents::{PAGE_PENDING_US, PageOutcome};

            let _db = store().await;
            let pager = Pager::default();
            let (ruleless, teamless, chosen) = (new_org(), new_org(), new_org());
            let mut olds = Vec::new();
            for org in [&ruleless, &chosen] {
                let team = infra::table::oncall_teams::create(org, "core", "UTC", None)
                    .await
                    .unwrap();
                if org == &chosen {
                    set_paging_team(org, &team.id).await;
                }
                age_teams(org, 2 * PAGE_PENDING_US).await;
                let old = open(&stop(org, 0), &pager).await.unwrap();
                age(&old, 0, PAGE_PENDING_US + 60_000_000).await;
                olds.push(old);
            }
            let (old, chosen_old) = (olds[0].clone(), olds[1].clone());
            let fresh = open(&stop(&teamless, 0), &pager).await.unwrap();
            assert_eq!(
                pages_of(&ruleless, true).await[&old].outcome,
                PageOutcome::Unrouted,
                "no rule and no default team"
            );
            assert_eq!(
                pages_of(&teamless, true).await[&fresh].outcome,
                PageOutcome::Unrouted,
                "an org with no on-call team, not pending"
            );
            assert_eq!(
                pages_of(&ruleless, false).await[&old].outcome,
                PageOutcome::Unrouted,
                "on-call off"
            );
            assert_eq!(
                pages_of(&chosen, true).await[&chosen_old].outcome,
                PageOutcome::Failed,
                "the AutoObserve paging team should have taken it"
            );
        }

        #[tokio::test]
        async fn autoobserve_pages_reach_the_paging_team_while_alerts_keep_the_default_team() {
            let _db = store().await;
            // (paging team saved, then deleted, the page lands on it)
            let cases = [
                (false, false, false),
                (true, false, true),
                (true, true, false),
            ];
            for (n, (saved, deleted, to_paging_team)) in cases.into_iter().enumerate() {
                let org = new_org();
                let create = |name| infra::table::oncall_teams::create(&org, name, "UTC", None);
                let (sre, ao) = (create("sre").await.unwrap(), create("ao").await.unwrap());
                infra::table::oncall_routing_config::set_default_team(&org, Some(&sre.id))
                    .await
                    .unwrap();
                if saved {
                    set_paging_team(&org, &ao.id).await;
                }
                if deleted {
                    // A cache entry the delete never invalidated, as on a node that missed it.
                    let cached = infra::table::oncall_teams::get_cached(&org, &ao.id).await;
                    assert!(cached.unwrap().is_some());
                    infra::table::entity::oncall_teams::Entity::delete_by_id(ao.id.clone())
                        .exec(infra::db::get_orm_client_rw().await)
                        .await
                        .unwrap();
                }
                let f = stop(&org, 0);
                let id = open(&f, &Pager::default()).await.unwrap();
                let routed = OncallPager
                    .route(&org, &id, &f.page_title, &f.streams)
                    .await;
                assert!(routed.error.is_none(), "case {n}: {:?}", routed.error);
                let want = if to_paging_team { &ao.id } else { &sre.id };
                assert_eq!(
                    routed.record.and_then(|r| r.team_id).as_ref(),
                    Some(want),
                    "case {n}: the AutoObserve page"
                );
                assert_eq!(
                    infra::table::oncall_routing_config::default_team(&org)
                        .await
                        .unwrap(),
                    Some(sre.id.clone()),
                    "case {n}: the default team stays"
                );
                let alert = route_new_incident(
                    &org,
                    &format!("alert-{id}"),
                    "checkout errors",
                    config::meta::oncall::DEFAULT_PAGING_PRIORITY,
                    None,
                    &HashMap::new(),
                )
                .await;
                assert!(alert.error.is_none(), "case {n}: {:?}", alert.error);
                assert_eq!(
                    alert.record.and_then(|r| r.team_id),
                    Some(sre.id.clone()),
                    "case {n}: a regular alert"
                );
            }
        }

        #[tokio::test]
        async fn a_teamless_record_from_on_calls_unrouted_path_reads_unrouted() {
            use crate::autoobserve::incidents::PageOutcome;

            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let _team = infra::table::oncall_teams::create(&org, "core", "UTC", None)
                .await
                .unwrap();
            let f = stop(&org, 0);
            let id = open(&f, &pager).await.unwrap();
            let routed = OncallPager
                .route(&org, &id, &f.page_title, &f.streams)
                .await;
            assert!(routed.error.is_none(), "{:?}", routed.error);
            let record = routed.record.expect("on-call keeps a teamless record");
            assert_eq!(record.team_id, None, "no rule and no default team");
            let spent = OncallPager.pages_since(&org, 0, 1).await.unwrap();
            assert!(
                spent.is_empty(),
                "a page that woke no one leaves the budget"
            );
            let pages = pages_of(&org, true).await;
            assert_eq!(pages[&id].outcome, PageOutcome::Unrouted);
            assert_eq!(pages[&id].team_id, None);
            assert_eq!(pages[&id].team_name, None);
        }

        #[tokio::test]
        async fn a_stop_that_opened_with_no_team_stays_unrouted_after_a_default_team_is_added() {
            use crate::autoobserve::incidents::{PAGE_PENDING_US, PageOutcome};

            let _db = store().await;
            let org = new_org();
            let id = open_finding_incident_with(&stop(&org, 0), &OncallPager, &ClusterTurns)
                .await
                .unwrap()
                .incident_id()
                .to_string();
            let record = OncallPager.record(&org, &id).await.unwrap();
            assert!(record.is_none(), "an org with no team pages nobody");
            assert_eq!(
                pages_of(&org, true).await[&id].outcome,
                PageOutcome::Unrouted
            );
            let team = infra::table::oncall_teams::create(&org, "shop", "UTC", None)
                .await
                .unwrap();
            infra::table::oncall_routing_config::set_default_team(&org, Some(&team.id))
                .await
                .unwrap();
            assert_eq!(
                pages_of(&org, true).await[&id].outcome,
                PageOutcome::Unrouted,
                "no page is queued, so not pending"
            );
            age(&id, 0, PAGE_PENDING_US + 60_000_000).await;
            assert_eq!(
                pages_of(&org, true).await[&id].outcome,
                PageOutcome::Unrouted,
                "no page was attempted, so not failed"
            );
        }

        #[tokio::test]
        async fn a_page_the_on_call_service_refused_reads_pending_then_failed() {
            use crate::autoobserve::incidents::{PAGE_PENDING_US, PageOutcome};

            let _db = store().await;
            let org = new_org();
            let team = infra::table::oncall_teams::create(&org, "shop", "UTC", None)
                .await
                .unwrap();
            infra::table::oncall_routing_config::set_default_team(&org, Some(&team.id))
                .await
                .unwrap();
            age_teams(&org, 2 * PAGE_PENDING_US).await;
            let refused = open(&stop(&org, 0), &Pager::refusing(true, false)).await;
            assert!(refused.is_err(), "the route errored");
            let id = incidents_of(&org).await.remove(0).id;
            assert_eq!(
                pages_of(&org, true).await[&id].outcome,
                PageOutcome::Pending
            );
            age(&id, 0, PAGE_PENDING_US + 60_000_000).await;
            assert_eq!(pages_of(&org, true).await[&id].outcome, PageOutcome::Failed);
        }

        #[tokio::test]
        async fn a_fresh_stop_routed_to_the_default_team_reads_paged() {
            use config::meta::oncall::{ResponderRole, SubjectRef, SubjectType};

            use crate::autoobserve::incidents::PageOutcome;

            let _db = store().await;
            let org = new_org();
            let team = infra::table::oncall_teams::create(&org, "shop", "UTC", None)
                .await
                .unwrap();
            infra::table::oncall_routing_config::set_default_team(&org, Some(&team.id))
                .await
                .unwrap();
            let id = open(&stop(&org, 0), &Pager::for_team(&team.id))
                .await
                .unwrap();
            let mut own = stop(&org, 1);
            own.cohort = false;
            let newer = open(&own, &Pager::default()).await.unwrap();
            let mut records = Vec::new();
            for incident in [&newer, &id, &"not-autoobserve".to_string()] {
                let paged = SubjectRef::new(SubjectType::Incident, incident.clone(), 1);
                let opened = infra::table::oncall_responses::open(
                    &org,
                    &paged,
                    Some(&team.id),
                    2,
                    Some(TITLE),
                    ResponderRole::Owner,
                    None,
                )
                .await
                .unwrap();
                records.push(opened);
                tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            }
            let (first_page, record) = (&records[0], &records[1]);
            assert!(
                records[2].opened_at > record.opened_at,
                "the newest page is not ours"
            );
            let page = &pages_of(&org, true).await[&id];
            assert_eq!(page.outcome, PageOutcome::Paged);
            assert_eq!(page.team_id.as_deref(), Some(team.id.as_str()));
            assert_eq!(page.team_name.as_deref(), Some("shop"));
            let ids = |pages: Vec<infra::table::oncall_responses::TeamPage>| -> Vec<String> {
                pages.into_iter().map(|r| r.id).collect()
            };
            unreadable_state(&record.id).await;
            let unread = OncallPager.record(&org, &id).await.unwrap();
            assert_eq!(unread, None, "this build cannot decode the newest page");
            let mut held = stop(&org, 2);
            held.cohort = false;
            let held = open(&held, &Pager::default()).await.unwrap();
            note_budgeted(&org, &held, &record.id, 1).await.unwrap();
            let threads = issue_incidents_of(&org).await;
            let spent = threads[&held].0.budget_spent_by.clone();
            let spent = spent.expect("an unreadable page is still named");
            assert_eq!(
                (spent.team_name.as_deref(), spent.paged_at, spent.streams),
                (Some("shop"), record.opened_at, 1)
            );
            assert_eq!(spent.stream_name, "s0");
            let url = format!("/web/oncall/responses/{}?org_identifier={org}", record.id);
            assert!(spent.page_url.unwrap().ends_with(&url));
            let newest = OncallPager.pages_since(&org, 0, 1).await.unwrap();
            assert_eq!(
                ids(newest),
                [record.id.as_str()],
                "the older incident paged last"
            );
            let inside = OncallPager.pages_since(&org, first_page.opened_at, 2);
            assert_eq!(
                ids(inside.await.unwrap()),
                [record.id.as_str()],
                "a page at the edge is out"
            );
        }

        /// Each incident's thread view and the firings an issue finds it by.
        async fn issue_incidents_of(
            org: &str,
        ) -> HashMap<
            String,
            (
                o2_enterprise::enterprise::autoobserve::context::IssueIncident,
                std::collections::BTreeSet<(String, i64)>,
            ),
        > {
            let page = o2_enterprise::enterprise::autoobserve::api::Page {
                limit: 50,
                offset: 0,
            };
            let now = config::utils::time::now_micros();
            crate::autoobserve::incidents::list_with(org, page, None, true, now)
                .await
                .unwrap()
                .items
                .into_iter()
                .map(|i| {
                    let thread = i.issue_incident.expect("every item reads its page");
                    (i.incident.id, (thread, i.firings))
                })
                .collect()
        }

        async fn pages_of(
            org: &str,
            oncall_on: bool,
        ) -> HashMap<String, crate::autoobserve::incidents::PageView> {
            let page = o2_enterprise::enterprise::autoobserve::api::Page {
                limit: 50,
                offset: 0,
            };
            let now = config::utils::time::now_micros();
            crate::autoobserve::incidents::list_with(org, page, None, oncall_on, now)
                .await
                .unwrap()
                .items
                .into_iter()
                .map(|i| (i.incident.id, i.page.expect("every item says its page")))
                .collect()
        }

        /// Gives the record a state a newer build might write, which this build cannot decode.
        async fn unreadable_state(record_id: &str) {
            use infra::table::entity::oncall_responses as responses;

            responses::Entity::update_many()
                .col_expr(responses::Column::State, Expr::value(99))
                .filter(responses::Column::Id.eq(record_id))
                .exec(infra::db::get_orm_client_rw().await)
                .await
                .unwrap();
        }

        /// Moves the org's teams back, so an incident aged into the past still opened after them.
        async fn age_teams(org: &str, by: i64) {
            use infra::table::entity::oncall_teams as teams;

            teams::Entity::update_many()
                .col_expr(
                    teams::Column::CreatedAt,
                    Expr::col(teams::Column::CreatedAt).sub(by),
                )
                .filter(teams::Column::OrgId.eq(org))
                .exec(infra::db::get_orm_client_rw().await)
                .await
                .unwrap();
        }

        async fn set_paging_team(org: &str, team_id: &str) {
            use o2_enterprise::enterprise::autoobserve::names::kv::PAGING_SETTINGS;

            let row = serde_json::json!({"page_on_stop": true, "team_id": team_id});
            infra::table::kv_store::set(org, PAGING_SETTINGS, row.to_string().as_bytes())
                .await
                .unwrap();
        }

        #[tokio::test]
        async fn a_stop_whose_last_cohort_left_the_scan_still_opens_and_pages_its_own() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let first = open(&stop(&org, 0), &pager).await.unwrap();
            for i in 0..COHORT_IDS_SCANNED as usize {
                let mut other = member(&org, "stream_drop", i, ONSET);
                other.cohort = false;
                let _opened = open(&other, &pager).await.unwrap();
            }
            let far = member(&org, "stream_silence", 1, ONSET + 4 * QUARTER_HOUR);
            let next = open(&far, &pager).await.unwrap();
            assert_ne!(next, first, "never the first cohort's id, out of the scan");
            assert_eq!(
                pager.pages(),
                COHORT_IDS_SCANNED as usize + 2,
                "the stop paged"
            );
            let links = infra::table::alert_incidents::get_incident_alerts(&next)
                .await
                .unwrap();
            assert_eq!(links.len(), 1, "a fresh incident");
        }

        #[tokio::test]
        async fn another_kind_or_another_service_opens_its_own_incident() {
            use o2_enterprise::enterprise::autoobserve::page_routing::stream_dimensions;

            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let record = |stream: &str, service: &str, ids: serde_json::Value| {
                infra::table::service_streams::ServiceRecord {
                    id: config::ider::generate(),
                    org_id: org.clone(),
                    service_name: service.to_string(),
                    set_id: "default".to_string(),
                    disambiguation: ids,
                    all_dimensions: serde_json::json!({}),
                    logs_streams: serde_json::json!([stream]),
                    traces_streams: serde_json::json!([]),
                    metrics_streams: serde_json::json!([]),
                    profiles_streams: serde_json::json!([]),
                    field_name_mapping: None,
                    last_seen: 1,
                    streams_cut: 0,
                }
            };
            let records = [
                record("s0", "checkout", serde_json::json!({})),
                record("s1", "payments", serde_json::json!({})),
                record("s2", "checkout", serde_json::json!({})),
                record("s5", "checkout", serde_json::json!({"k8s-cluster": "prod"})),
            ];
            for r in &records {
                let _stored = infra::table::service_streams::put(&org, r.clone(), 100)
                    .await
                    .unwrap();
            }
            let catalogued = |i: usize| {
                let f = stop(&org, i);
                FindingIncident {
                    dims: stream_dimensions(&records, "logs", &f.streams[0].1),
                    ..f
                }
            };
            let checkout = open(&catalogued(0), &pager).await.unwrap();
            let payments = open(&catalogued(1), &pager).await.unwrap();
            assert_ne!(payments, checkout, "a conflicting service");
            let joined = open(&catalogued(2), &pager).await.unwrap();
            assert_eq!(joined, checkout, "the same service");
            let wider = open(&catalogued(5), &pager).await.unwrap();
            assert_eq!(wider, checkout, "the same service with one more dimension");
            let unscoped = open(&stop(&org, 3), &pager).await.unwrap();
            assert!(![checkout.as_str(), payments.as_str()].contains(&unscoped.as_str()));
            let uncatalogued = open(&stop(&org, 4), &pager).await.unwrap();
            assert_eq!(uncatalogued, unscoped, "both uncatalogued");
            let drop = open(&member(&org, "stream_drop", 6, ONSET), &pager)
                .await
                .unwrap();
            assert_ne!(drop, unscoped, "another kind");
            assert_eq!(incidents_of(&org).await.len(), 4);
            assert_eq!(pager.pages(), 4);
        }

        #[tokio::test]
        async fn a_cohort_resolves_only_when_its_last_member_recovers() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let members: Vec<FindingIncident> = (0..3).map(|i| stop(&org, i)).collect();
            let mut id = String::new();
            for m in &members {
                id = open(m, &pager).await.unwrap();
            }
            for (i, m) in members.iter().enumerate() {
                let resolved =
                    resolve_finding_firing(&org, &m.subject_id, m.triggered_at, BACK + 10)
                        .await
                        .unwrap();
                let last = i == members.len() - 1;
                assert_eq!(resolved, last, "member {i}");
                let want = if last { "resolved" } else { "open" };
                assert_eq!(status(&org, &id).await, want, "after member {i}");
            }
        }

        #[tokio::test]
        async fn an_acknowledged_cohort_takes_new_members_unpaged_and_is_never_auto_resolved() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let id = open(&stop(&org, 0), &pager).await.unwrap();
            infra::table::alert_incidents::acknowledge(&org, &id, PERSON)
                .await
                .unwrap();
            assert_eq!(open(&stop(&org, 1), &pager).await.unwrap(), id);
            assert_eq!(pager.pages(), 1);
            for i in 0..2 {
                let m = stop(&org, i);
                let resolved = resolve_finding_firing(&org, &m.subject_id, m.triggered_at, BACK)
                    .await
                    .unwrap();
                assert!(!resolved, "a human's to close");
            }
            assert_eq!(status(&org, &id).await, "acknowledged");
        }

        #[tokio::test]
        async fn the_page_routes_on_every_member_dispatched_with_the_first() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let streams: Vec<(String, String)> = (0..3)
                .map(|i| ("logs".to_string(), format!("s{i}")))
                .collect();
            let first = FindingIncident {
                streams: streams.clone(),
                page_title: "3 streams stopped sending data, including s0 (logs)".to_string(),
                ..stop(&org, 0)
            };
            let id = open(&first, &pager).await.unwrap();
            for i in 1..3 {
                assert_eq!(open(&stop(&org, i), &pager).await.unwrap(), id);
            }
            let routed = pager.state.lock().unwrap().routed.clone();
            assert_eq!(
                routed,
                [(first.page_title.clone(), streams)],
                "one route, on all three streams"
            );
        }

        #[tokio::test]
        async fn two_nodes_acting_on_two_members_at_once_open_one_incident_and_page_once() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::meeting());
            let cluster = Arc::default();
            let (a, b) = (Node::of(&cluster), Node::of(&cluster));
            let (m0, m1) = (stop(&org, 0), stop(&org, 1));
            let (x, y) = tokio::join!(
                open_finding_incident_with(&m0, &pager, &a),
                open_finding_incident_with(&m1, &pager, &b)
            );
            assert_eq!(x.unwrap().incident_id(), y.unwrap().incident_id());
            assert_eq!(incidents_of(&org).await.len(), 1);
            assert_eq!(pager.pages(), 1);
        }

        #[tokio::test]
        async fn a_member_stalled_past_its_lease_joins_the_cohort_the_next_holder_opened() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let cluster = Arc::default();
            let gate = Gate::at(FenceStep::Open, true);
            let (a, b) = (Node::gated(&cluster, &gate), Node::of(&cluster));
            let (m0, m1) = (stop(&org, 0), stop(&org, 1));
            let (old, new) = tokio::join!(
                open_finding_incident_with(&m0, &pager, &a),
                take_over(&cluster, &gate, &m1, &pager, &b)
            );
            let id = new.unwrap().incident_id().to_string();
            assert_eq!(
                old.unwrap().incident_id(),
                id,
                "the stalled member joined it"
            );
            assert_eq!(incidents_of(&org).await.len(), 1);
            assert_eq!(pager.pages(), 1, "paged once");
            let links = infra::table::alert_incidents::get_incident_alerts(&id)
                .await
                .unwrap();
            assert_eq!(links.len(), 2, "both members");
        }

        fn new_org() -> String {
            format!("ao_{}", config::ider::generate().to_lowercase())
        }

        async fn open(f: &FindingIncident, pager: &Pager) -> anyhow::Result<String> {
            open_finding_incident_with(f, pager, &ClusterTurns)
                .await
                .map(|o| o.incident_id().to_string())
        }

        /// One node of a test cluster: its own stripe, then the lease its cluster shares.
        struct Node {
            stripe: Arc<tokio::sync::Mutex<()>>,
            cluster: Arc<Lease>,
            gate: Option<Arc<Gate>>,
        }

        impl Node {
            fn of(cluster: &Arc<Lease>) -> Self {
                Self {
                    stripe: Arc::default(),
                    cluster: cluster.clone(),
                    gate: None,
                }
            }

            fn gated(cluster: &Arc<Lease>, gate: &Arc<Gate>) -> Self {
                Self {
                    gate: Some(gate.clone()),
                    ..Self::of(cluster)
                }
            }
        }

        #[async_trait::async_trait]
        impl FindingTurns for Node {
            async fn take(&self, org_id: &str, subject_id: &str) -> anyhow::Result<FindingTurn> {
                let stripe = self.stripe.clone().lock_owned().await;
                let (held, lost) = self.cluster.take().await;
                let lease = LeaseWatch {
                    key: finding_lock_key(org_id, subject_id),
                    lost: Some(lost),
                };
                let fence: Arc<dyn TurnFence> = match &self.gate {
                    Some(gate) => Arc::new(Gated {
                        lease: lease.clone(),
                        gate: gate.clone(),
                    }),
                    None => Arc::new(lease.clone()),
                };
                Ok(FindingTurn {
                    held: vec![Box::new(stripe) as Box<dyn Send + Sync>, Box::new(held)],
                    cluster: None,
                    lease,
                    fence,
                })
            }
        }

        /// Holds a node once, right before one step, on either side of its lease check.
        #[derive(Debug)]
        struct Gate {
            step: FenceStep,
            checked_first: bool,
            reached: tokio::sync::Notify,
            resume: tokio::sync::Notify,
            passes: AtomicUsize,
        }

        impl Gate {
            fn at(step: FenceStep, checked_first: bool) -> Arc<Self> {
                Arc::new(Self {
                    step,
                    checked_first,
                    reached: tokio::sync::Notify::new(),
                    resume: tokio::sync::Notify::new(),
                    passes: AtomicUsize::new(0),
                })
            }

            /// Fails instead of hanging when the gated node never gets there.
            async fn arrived(&self) {
                tokio::time::timeout(std::time::Duration::from_secs(10), self.reached.notified())
                    .await
                    .expect("the gated node reaches its step");
            }
        }

        /// A node's fence with its [Gate] around one step.
        #[derive(Debug)]
        struct Gated {
            lease: LeaseWatch,
            gate: Arc<Gate>,
        }

        #[async_trait::async_trait]
        impl TurnFence for Gated {
            async fn before(&self, step: FenceStep) -> anyhow::Result<()> {
                if step != self.gate.step {
                    return self.lease.before(step).await;
                }
                if self.gate.checked_first {
                    self.lease.before(step).await?;
                }
                if self.gate.passes.fetch_add(1, Ordering::SeqCst) == 0 {
                    self.gate.reached.notify_one();
                    self.gate.resume.notified().await;
                }
                if self.gate.checked_first {
                    return Ok(());
                }
                self.lease.before(step).await
            }
        }

        /// A cluster lock with a lease: one holder at a time, and the test can let it lapse.
        #[derive(Default)]
        struct Lease {
            holder: Mutex<Option<(u64, tokio::sync::watch::Sender<bool>)>>,
            takes: AtomicU64,
            freed: tokio::sync::Notify,
        }

        impl Lease {
            async fn take(self: &Arc<Self>) -> (LeaseHeld, tokio::sync::watch::Receiver<bool>) {
                loop {
                    {
                        let mut holder = self.holder.lock().unwrap();
                        if holder.is_none() {
                            let id = self.takes.fetch_add(1, Ordering::SeqCst);
                            let (lost, lease) = tokio::sync::watch::channel(false);
                            *holder = Some((id, lost));
                            let held = LeaseHeld {
                                lease: self.clone(),
                                id,
                            };
                            return (held, lease);
                        }
                    }
                    self.freed.notified().await;
                }
            }

            /// As an unrenewed NATS lock: its holder learns it is lost; the next taker gets it.
            fn lapse(&self) {
                if let Some((_, lost)) = self.holder.lock().unwrap().take() {
                    lost.send_replace(true);
                }
                self.freed.notify_one();
            }
        }

        /// One take of a [Lease]; dropping it frees the lease only if it still holds it.
        struct LeaseHeld {
            lease: Arc<Lease>,
            id: u64,
        }

        impl Drop for LeaseHeld {
            fn drop(&mut self) {
                let mut holder = self.lease.holder.lock().unwrap();
                if holder.as_ref().is_some_and(|(id, _)| *id == self.id) {
                    *holder = None;
                    drop(holder);
                    self.lease.freed.notify_one();
                }
            }
        }

        /// A team whose L0 policy is off at P2, the priority a finding pages at.
        async fn l0_off_team(org_id: &str) -> String {
            use infra::table::entity::oncall_policies;
            use sea_orm::{ActiveModelTrait, ConnectionTrait, Schema, Set};

            let conn = infra::db::get_orm_client_rw().await;
            let backend = conn.get_database_backend();
            let mut table = Schema::new(backend).create_table_from_entity(oncall_policies::Entity);
            conn.execute(backend.build(table.if_not_exists()))
                .await
                .unwrap();
            let mut l0 = config::meta::oncall::L0Policy::defaults();
            l0.mode.p2 = config::meta::oncall::L0Mode::Off;
            let team_id = format!("team-{org_id}");
            oncall_policies::ActiveModel {
                id: Set(config::ider::uuid()),
                org_id: Set(org_id.to_string()),
                team_id: Set(team_id.clone()),
                rungs: Set("[]".to_string()),
                destinations: Set("[]".to_string()),
                l0_json: Set(serde_json::to_string(&l0).unwrap()),
                template: Set(None),
                saved_by_person: Set(false),
                created_at: Set(1),
                updated_at: Set(1),
            }
            .insert(conn)
            .await
            .unwrap();
            team_id
        }

        async fn incidents_of(org_id: &str) -> Vec<incident_rows::Model> {
            incident_rows::Entity::find()
                .filter(incident_rows::Column::OrgId.eq(org_id))
                .all(infra::db::get_orm_client_rw().await)
                .await
                .unwrap()
        }

        async fn off_reason(org_id: &str, incident_id: &str) -> Option<String> {
            infra::table::alert_incidents::get_rw(org_id, incident_id)
                .await
                .unwrap()
                .unwrap()
                .rca_off_reason
        }

        /// Lapses the gated node's lease at its gate, runs `f` on `node`, then lets it resume.
        async fn take_over(
            cluster: &Lease,
            gate: &Gate,
            f: &FindingIncident,
            pager: &Pager,
            node: &Node,
        ) -> anyhow::Result<IncidentCorrelationOutcome> {
            gate.arrived().await;
            cluster.lapse();
            let taken = open_finding_incident_with(f, pager, node).await;
            gate.resume.notify_one();
            taken
        }

        /// One incident for the finding, paged once and linked, holding both onsets.
        async fn assert_one_paged_incident(org_id: &str, id: &str, pager: &Pager) {
            let opened: Vec<String> = incidents_of(org_id)
                .await
                .into_iter()
                .map(|i| i.id)
                .collect();
            assert_eq!(opened, [id], "one incident");
            assert_eq!(pager.pages(), 1, "paged once");
            assert_eq!(pager.linked_to().as_deref(), Some(id));
            let links = infra::table::alert_incidents::get_incident_alerts(id)
                .await
                .unwrap();
            let onsets: Vec<i64> = links.iter().map(|l| l.alert_fired_at).collect();
            assert_eq!(onsets, [NEXT_ONSET, ONSET], "both onsets");
        }

        #[tokio::test]
        async fn a_replay_of_a_resolved_or_rekeyed_firing_opens_nothing_new() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            let (org, pager) = (new_org(), Pager::default());
            let f = finding(&org, ONSET);
            let id = open(&f, &pager).await.unwrap();
            infra::table::alert_incidents::update_status(&org, &id, "resolved")
                .await
                .unwrap();
            assert_eq!(open(&f, &pager).await.unwrap(), id, "a resolved incident");
            incident_rows::Entity::update_many()
                .col_expr(incident_rows::Column::KeyType, Expr::value("Primary"))
                .filter(incident_rows::Column::Id.eq(&id))
                .exec(infra::db::get_orm_client_rw().await)
                .await
                .unwrap();
            assert_eq!(open(&f, &pager).await.unwrap(), id, "a re-keyed incident");
            assert_eq!(incidents_of(&org).await.len(), 1);
            assert_eq!(pager.counts(), (1, 0), "paged once");
        }

        #[tokio::test]
        async fn overlapping_attempts_open_one_incident_and_page_once() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            let (org, pager) = (new_org(), Pager::default());
            let f = finding(&org, ONSET);
            let ids = futures::future::join_all((0..4).map(|_| open(&f, &pager))).await;
            let ids: Vec<String> = ids.into_iter().map(Result::unwrap).collect();
            assert!(ids.iter().all(|id| *id == ids[0]), "{ids:?}");
            assert_eq!(incidents_of(&org).await.len(), 1);
            let links = infra::table::alert_incidents::get_incident_alerts(&ids[0])
                .await
                .unwrap();
            assert_eq!(links.len(), 1, "{links:?}");
            assert_eq!(pager.counts(), (1, 0));
        }

        #[tokio::test]
        async fn a_new_onset_joins_the_open_incident_and_pages_nothing_more() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            let (org, pager) = (new_org(), Pager::default());
            let id = open(&finding(&org, ONSET), &pager).await.unwrap();
            let later = open(&finding(&org, NEXT_ONSET), &pager).await.unwrap();
            assert_eq!(later, id);
            assert_eq!(incidents_of(&org).await.len(), 1);
            let links = infra::table::alert_incidents::get_incident_alerts(&id)
                .await
                .unwrap();
            assert_eq!(links.len(), 2);
            assert_eq!(pager.counts(), (1, 0));
        }

        #[tokio::test]
        async fn a_routing_failure_fails_the_act_and_the_replay_pages_once() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            crate::alerts::rca_runs::tests::rca_off();
            let org = new_org();
            let pager = Pager::refusing(true, false);
            let f = finding(&org, ONSET);
            assert!(open(&f, &pager).await.is_err(), "the act sees the failure");
            let opened = incidents_of(&org).await;
            assert_eq!(opened.len(), 1);
            assert_eq!(
                opened[0].rca_off_reason, None,
                "nothing is decided before the page"
            );
            pager.heal();
            let id = open(&f, &pager).await.unwrap();
            assert_eq!(id, opened[0].id);
            assert_eq!(pager.counts(), (2, 0), "one refused page, one page");
            assert_eq!(pager.linked_to(), Some(id.clone()));
            assert_eq!(
                off_reason(&org, &id).await.as_deref(),
                Some(RCA_OFF_DISABLED)
            );
        }

        #[tokio::test]
        async fn a_link_failure_after_the_page_fails_the_act_and_the_replay_only_links() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            let org = new_org();
            let pager = Pager::refusing(false, true);
            let f = finding(&org, ONSET);
            assert!(open(&f, &pager).await.is_err(), "the act sees the failure");
            pager.heal();
            let id = open(&f, &pager).await.unwrap();
            assert_eq!(pager.counts(), (1, 1), "paged once, linked on the replay");
            assert_eq!(pager.linked_to(), Some(id));
        }

        #[tokio::test]
        async fn a_replay_after_the_link_finishes_the_page_and_the_analysis() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            crate::alerts::rca_runs::tests::rca_off();
            let (org, pager) = (new_org(), Pager::default());
            let f = finding(&org, ONSET);
            // The state a process exit right after the link commit leaves behind.
            let incident = infra::table::alert_incidents::create(
                &org,
                "P2",
                serde_json::to_value(&f.dimensions).unwrap(),
                "AlertId",
                ONSET,
                Some(TITLE.to_string()),
            )
            .await
            .unwrap();
            infra::table::alert_incidents::add_alert_to_incident(
                &incident.id,
                &f.subject_id,
                TITLE,
                AlertKind::AutoObserve.as_str(),
                ONSET,
                "alert_id",
            )
            .await
            .unwrap();
            assert_eq!(open(&f, &pager).await.unwrap(), incident.id);
            assert_eq!(pager.counts(), (1, 0), "the replay pages");
            assert_eq!(
                off_reason(&org, &incident.id).await.as_deref(),
                Some(RCA_OFF_DISABLED),
                "and decides the analysis"
            );
        }

        #[tokio::test]
        async fn two_nodes_racing_past_the_record_lookup_page_once() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            let (org, pager) = (new_org(), Pager::meeting());
            let f = finding(&org, ONSET);
            let cluster = Arc::default();
            let (a, b) = (Node::of(&cluster), Node::of(&cluster));
            let (x, y) = tokio::join!(
                open_finding_incident_with(&f, &pager, &a),
                open_finding_incident_with(&f, &pager, &b)
            );
            assert_eq!(x.unwrap().incident_id(), y.unwrap().incident_id());
            assert_eq!(incidents_of(&org).await.len(), 1);
            assert_eq!(pager.counts(), (1, 0), "one on-call record, paged once");
        }

        #[tokio::test]
        async fn a_node_that_loses_its_lease_mid_route_stops_and_the_next_holder_pages_once() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            crate::alerts::rca_runs::tests::rca_off();
            let (org, pager) = (new_org(), Pager::stalling());
            let f = finding(&org, ONSET);
            let cluster = Arc::default();
            let (a, b) = (Node::of(&cluster), Node::of(&cluster));
            let takeover = async {
                pager.routing.notified().await;
                cluster.lapse();
                let taken = open_finding_incident_with(&f, &pager, &b).await;
                pager.resume.notify_one();
                taken
            };
            let (old, new) = tokio::join!(open_finding_incident_with(&f, &pager, &a), takeover);
            let lost = old.expect_err("the old holder's act fails");
            assert!(lost.to_string().contains("lost the lock"), "{lost}");
            let id = new.unwrap().incident_id().to_string();
            assert_eq!(incidents_of(&org).await.len(), 1);
            assert_eq!(pager.pages(), 1, "one on-call record, paged once");
            assert_eq!(
                pager.counts(),
                (2, 0),
                "both routed; the second met the first's record"
            );
            assert_eq!(pager.linked_to(), Some(id.clone()));
            assert_eq!(
                off_reason(&org, &id).await.as_deref(),
                Some(RCA_OFF_DISABLED)
            );
        }

        #[tokio::test]
        async fn a_node_stalled_past_its_lease_check_joins_the_incident_the_next_holder_opened() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            let (org, pager) = (new_org(), Pager::default());
            let (old_onset, new_onset) = (finding(&org, ONSET), finding(&org, NEXT_ONSET));
            let cluster = Arc::default();
            let gate = Gate::at(FenceStep::Open, true);
            let (a, b) = (Node::gated(&cluster, &gate), Node::of(&cluster));
            let (old, new) = tokio::join!(
                open_finding_incident_with(&old_onset, &pager, &a),
                take_over(&cluster, &gate, &new_onset, &pager, &b)
            );
            let id = new.unwrap().incident_id().to_string();
            let replay = open_finding_incident_with(&old_onset, &pager, &a).await;
            assert_one_paged_incident(&org, &id, &pager).await;
            assert_eq!(old.unwrap().incident_id(), id, "the old holder joined it");
            assert_eq!(replay.unwrap().incident_id(), id, "and so does its replay");
            assert_eq!(pager.counts(), (1, 0));
        }

        #[tokio::test]
        async fn a_node_whose_lease_lapses_before_its_insert_opens_nothing() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            let (org, pager) = (new_org(), Pager::default());
            let (old_onset, new_onset) = (finding(&org, ONSET), finding(&org, NEXT_ONSET));
            let cluster = Arc::default();
            let gate = Gate::at(FenceStep::Open, false);
            let (a, b) = (Node::gated(&cluster, &gate), Node::of(&cluster));
            let (old, new) = tokio::join!(
                open_finding_incident_with(&old_onset, &pager, &a),
                take_over(&cluster, &gate, &new_onset, &pager, &b)
            );
            let lost = old.expect_err("the old holder stops at its insert");
            assert!(
                lost.to_string().contains("before opening the incident"),
                "{lost}"
            );
            let id = new.unwrap().incident_id().to_string();
            let replay = open_finding_incident_with(&old_onset, &pager, &a).await;
            assert_eq!(replay.unwrap().incident_id(), id, "the replay joins it");
            assert_one_paged_incident(&org, &id, &pager).await;
            assert_eq!(pager.counts(), (1, 0));
        }

        #[tokio::test]
        async fn a_stale_join_that_lands_after_a_takeover_keeps_its_onset_in_one_incident() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            let (org, pager) = (new_org(), Pager::default());
            let x = open(&finding(&org, ONSET), &pager).await.unwrap();
            let f = finding(&org, NEXT_ONSET);
            let cluster = Arc::default();
            let (a_gate, b_gate) = (
                Gate::at(FenceStep::Join, true),
                Gate::at(FenceStep::Lookup, true),
            );
            let (a, b) = (
                Node::gated(&cluster, &a_gate),
                Node::gated(&cluster, &b_gate),
            );
            let a_done = tokio::sync::Notify::new();
            let stale = async {
                let joined = open_finding_incident_with(&f, &pager, &a).await;
                a_done.notify_one();
                joined
            };
            let takeover = async {
                a_gate.arrived().await;
                cluster.lapse();
                open_finding_incident_with(&f, &pager, &b).await
            };
            let script = async {
                b_gate.arrived().await;
                a_gate.resume.notify_one();
                tokio::time::timeout(std::time::Duration::from_secs(10), a_done.notified())
                    .await
                    .expect("the stale join lands");
                infra::table::alert_incidents::update_status(&org, &x, "resolved")
                    .await
                    .unwrap();
                b_gate.resume.notify_one();
            };
            let (old, new, ()) = tokio::join!(stale, takeover, script);
            let opened: Vec<String> = incidents_of(&org).await.into_iter().map(|i| i.id).collect();
            assert_eq!(opened, std::slice::from_ref(&x), "one incident");
            let holder = infra::table::alert_incidents::find_incident_with_firing(
                &org,
                &f.subject_id,
                f.triggered_at,
            )
            .await
            .unwrap();
            assert_eq!(holder.map(|i| i.id), Some(x.clone()), "it holds the onset");
            assert_eq!(pager.pages(), 1, "paged once");
            assert_eq!(old.unwrap().incident_id(), x, "the stale join landed in X");
            assert_eq!(
                new.unwrap().incident_id(),
                x,
                "the takeover found the onset in X"
            );
            let replay = open_finding_incident_with(&f, &pager, &b).await.unwrap();
            assert_eq!(replay.incident_id(), x);
            assert_eq!(pager.pages(), 1, "and its replay pages nothing");
        }

        #[tokio::test]
        async fn a_refused_l0_off_write_fails_the_act_and_the_replay_stores_it() {
            use sea_orm::ConnectionTrait;

            let _db = crate::alerts::rca_runs::tests::db().await;
            let org = new_org();
            let pager = Pager::for_team(&l0_off_team(&org).await);
            let f = finding(&org, ONSET);
            let conn = infra::db::get_orm_client_rw().await;
            conn.execute_unprepared(&format!(
                "CREATE TRIGGER refuse_off_reason BEFORE UPDATE OF rca_off_reason ON alert_incidents \
                 WHEN NEW.org_id = '{org}' BEGIN SELECT RAISE(ABORT, 'the test refused this write'); END"
            ))
            .await
            .unwrap();
            let refused = open(&f, &pager).await;
            conn.execute_unprepared("DROP TRIGGER refuse_off_reason")
                .await
                .unwrap();
            assert!(refused.is_err(), "the act sees the failed write");
            let id = open(&f, &pager).await.unwrap();
            assert_eq!(off_reason(&org, &id).await.as_deref(), Some("l0_off"));
            assert_eq!(pager.counts(), (1, 0), "paged once");
        }

        #[tokio::test]
        async fn a_finding_incident_with_analysis_off_says_why() {
            let _db = crate::alerts::rca_runs::tests::db().await;
            crate::alerts::rca_runs::tests::rca_off();
            let (org, pager) = (new_org(), Pager::default());
            let id = open(&finding(&org, ONSET), &pager).await.unwrap();
            let row = infra::table::alert_incidents::get_rw(&org, &id)
                .await
                .unwrap()
                .unwrap();
            let links = infra::table::alert_incidents::get_incident_alerts(&id)
                .await
                .unwrap();
            let item = crate::autoobserve::incidents::item_of(&row, &links[0]);
            assert_eq!(
                item.investigation.not_run_reason.as_deref(),
                Some(RCA_OFF_DISABLED)
            );
            assert_eq!(item.investigation.run_id, None);
        }

        /// The configured meta store: SQLite through the run tests' helper, or an o2-svc Postgres.
        async fn store() -> tokio::sync::MutexGuard<'static, ()> {
            if config::get_config().common.meta_store != "postgres" {
                let guard = crate::alerts::rca_runs::tests::db().await;
                static CATALOGUE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
                CATALOGUE
                    .get_or_init(|| async {
                        use infra::table::entity::{
                            oncall_ownership_rules, oncall_response_events, oncall_routing_config,
                            oncall_teams, oncall_unrouted_signals,
                        };
                        use sea_orm::{ConnectionTrait, Schema};

                        let conn = infra::db::get_orm_client_rw().await;
                        let backend = conn.get_database_backend();
                        let schema = Schema::new(backend);
                        for mut table in [
                            schema.create_table_from_entity(infra::table::service_streams::Entity),
                            schema.create_table_from_entity(oncall_teams::Entity),
                            schema.create_table_from_entity(oncall_unrouted_signals::Entity),
                            schema.create_table_from_entity(oncall_routing_config::Entity),
                            schema.create_table_from_entity(oncall_ownership_rules::Entity),
                            schema.create_table_from_entity(oncall_response_events::Entity),
                            schema.create_table_from_entity(
                                infra::table::entity::oncall_policies::Entity,
                            ),
                            schema.create_table_from_entity(
                                infra::table::entity::oncall_team_members::Entity,
                            ),
                            schema.create_table_from_entity(
                                infra::table::entity::oncall_schedules::Entity,
                            ),
                            schema.create_table_from_entity(
                                infra::table::entity::oncall_overrides::Entity,
                            ),
                        ] {
                            conn.execute(backend.build(table.if_not_exists()))
                                .await
                                .unwrap();
                        }
                    })
                    .await;
                return guard;
            }
            static TABLES: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
            static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
            TABLES
                .get_or_init(|| async {
                    use infra::table::entity::{
                        alert_incident_alerts, alert_incident_numbers, incident_events,
                        oncall_ownership_rules, oncall_response_events, oncall_responses,
                        oncall_routing_config, oncall_teams, oncall_unrouted_signals, rca_runs,
                        rca_steering,
                    };
                    use sea_orm::{ConnectionTrait, Schema};

                    let conn = infra::db::get_orm_client_rw().await;
                    let backend = conn.get_database_backend();
                    let schema = Schema::new(backend);
                    for mut table in [
                        schema.create_table_from_entity(incident_rows::Entity),
                        schema.create_table_from_entity(alert_incident_alerts::Entity),
                        schema.create_table_from_entity(alert_incident_numbers::Entity),
                        schema.create_table_from_entity(incident_events::Entity),
                        schema.create_table_from_entity(rca_runs::Entity),
                        schema.create_table_from_entity(rca_steering::Entity),
                        schema.create_table_from_entity(
                            infra::table::entity::rca_delivery_obligations::Entity,
                        ),
                        schema.create_table_from_entity(
                            infra::table::entity::rca_skipped_pages::Entity,
                        ),
                        schema.create_table_from_entity(oncall_responses::Entity),
                        schema.create_table_from_entity(infra::table::service_streams::Entity),
                        schema.create_table_from_entity(oncall_teams::Entity),
                        schema.create_table_from_entity(oncall_unrouted_signals::Entity),
                        schema.create_table_from_entity(oncall_routing_config::Entity),
                        schema.create_table_from_entity(oncall_ownership_rules::Entity),
                        schema.create_table_from_entity(oncall_response_events::Entity),
                        schema.create_table_from_entity(infra::table::entity::oncall_policies::Entity),
                        schema.create_table_from_entity(infra::table::entity::oncall_team_members::Entity),
                        schema.create_table_from_entity(infra::table::entity::oncall_schedules::Entity),
                        schema.create_table_from_entity(infra::table::entity::oncall_overrides::Entity),
                        schema.create_table_from_entity(infra::table::entity::kv_store::Entity),
                    ] {
                        conn.execute(backend.build(table.if_not_exists()))
                            .await
                            .unwrap();
                    }
                    // The migration makes these jsonb; as json, `service_streams::put`'s lookup fails.
                    for column in [
                        "disambiguation",
                        "all_dimensions",
                        "logs_streams",
                        "traces_streams",
                        "metrics_streams",
                        "profiles_streams",
                        "field_name_mapping",
                    ] {
                        conn.execute_unprepared(&format!(
                            "ALTER TABLE service_streams ALTER COLUMN {column} TYPE jsonb USING {column}::jsonb"
                        ))
                        .await
                        .unwrap();
                    }
                    infra::scheduler::init().await.unwrap();
                })
                .await;
            eprintln!("meta store: postgres");
            LOCK.lock().await
        }

        async fn status(org_id: &str, id: &str) -> String {
            infra::table::alert_incidents::get_rw(org_id, id)
                .await
                .unwrap()
                .unwrap()
                .status
        }

        async fn links_resolved_at(id: &str) -> Vec<Option<i64>> {
            infra::table::alert_incidents::get_incident_alerts(id)
                .await
                .unwrap()
                .iter()
                .map(|l| l.resolved_at)
                .collect()
        }

        /// The follow-up steps of an unmuted resolve where on-call is unlicensed, as in unit tests.
        fn off() -> Repairs {
            Repairs {
                oncall: OncallRecovery::Off,
                failed: Vec::new(),
            }
        }

        /// An unmuted resolve's follow-up steps; on-call recovery runs wherever on-call is on.
        fn unmuted() -> Repairs {
            Repairs {
                oncall: if o2_enterprise::enterprise::oncall::is_enabled() {
                    OncallRecovery::Ran
                } else {
                    OncallRecovery::Off
                },
                failed: Vec::new(),
            }
        }

        async fn resolved_by_system(org_id: &str, id: &str) -> bool {
            use config::meta::alerts::incidents::IncidentEventType;

            infra::table::incident_events::get(org_id, id)
                .await
                .unwrap()
                .iter()
                .any(|e| {
                    matches!(&e.event_type, IncidentEventType::Resolved { user_id: Some(u) }
                        if u == "system@openobserve.ai")
                })
        }

        async fn kept_open_notes(org_id: &str, id: &str) -> usize {
            use config::meta::alerts::incidents::IncidentEventType;

            let line = crate::autoobserve::incidents::kept_open_line(BACK);
            infra::table::incident_events::get(org_id, id)
                .await
                .unwrap()
                .iter()
                .filter(|e| {
                    matches!(&e.event_type, IncidentEventType::Comment { user_id, comment }
                        if user_id == "system" && *comment == line)
                })
                .count()
        }

        #[tokio::test]
        async fn a_recovered_finding_resolves_its_unacknowledged_incident_unmuted() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let f = finding(&org, ONSET);
            let id = open(&f, &pager).await.unwrap();
            assert_ne!(status(&org, &id).await, "resolved");
            let resolved =
                recover_finding_firing(&org, &f.subject_id, ONSET, BACK, &ClusterIncidentTurns)
                    .await;
            assert_eq!(
                resolved.unwrap(),
                (true, Some(unmuted())),
                "resolved here, unmuted"
            );
            assert_eq!(status(&org, &id).await, "resolved");
            assert_eq!(links_resolved_at(&id).await, [Some(BACK)]);
            assert!(resolved_by_system(&org, &id).await);
            let again = resolve_finding_firing(&org, &f.subject_id, ONSET, BACK + QUARTER_HOUR);
            assert!(!again.await.unwrap(), "already resolved");
            assert_eq!(
                links_resolved_at(&id).await,
                [Some(BACK)],
                "first value kept"
            );
        }

        #[tokio::test]
        async fn an_external_source_clearing_closes_its_incident_once_every_source_cleared() {
            use infra::table::{alert_incidents as rows, entity::external_alerts};
            use sea_orm::{ActiveModelTrait, ConnectionTrait, Schema, Set};

            let _db = store().await;
            let conn = infra::db::get_orm_client_rw().await;
            let backend = conn.get_database_backend();
            let mut table = Schema::new(backend).create_table_from_entity(external_alerts::Entity);
            conn.execute(backend.build(table.if_not_exists()))
                .await
                .unwrap();
            let org = new_org();
            let id = rows::create(&org, "P2", serde_json::json!({}), "service", ONSET, None)
                .await
                .unwrap()
                .id;
            let sources = [format!("{org}-e1"), format!("{org}-e2")];
            for (source, state) in sources.iter().zip(["resolved", "firing"]) {
                rows::add_alert_to_incident(&id, source, source, "external", ONSET, "service")
                    .await
                    .unwrap();
                external_alerts::ActiveModel {
                    id: Set(source.clone()),
                    org_id: Set(org.clone()),
                    integration_id: Set("int".to_string()),
                    detected_source: Set("generic".to_string()),
                    dedup_key: Set(source.clone()),
                    title: Set(source.clone()),
                    severity: Set("P2".to_string()),
                    state: Set(state.to_string()),
                    labels: Set("{}".to_string()),
                    source_url: Set(None),
                    last_payload: Set("{}".to_string()),
                    first_seen_at: Set(ONSET),
                    last_seen_at: Set(ONSET),
                    resolved_at: Set(None),
                }
                .insert(conn)
                .await
                .unwrap();
            }

            try_auto_resolve_incident_for_external_alert(&org, &sources[0])
                .await
                .unwrap();
            assert_eq!(status(&org, &id).await, "open", "e2 still fires");
            external_alerts::Entity::update_many()
                .col_expr(external_alerts::Column::State, Expr::value("resolved"))
                .filter(external_alerts::Column::Id.eq(&sources[1]))
                .exec(conn)
                .await
                .unwrap();
            try_auto_resolve_incident_for_external_alert(&org, &sources[1])
                .await
                .unwrap();
            assert_eq!(status(&org, &id).await, "resolved");
            assert!(resolved_by_system(&org, &id).await);
        }

        #[tokio::test]
        async fn a_retry_after_a_cut_short_resolve_runs_its_follow_up_steps_again() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let f = finding(&org, ONSET);
            let id = open(&f, &pager).await.unwrap();
            infra::table::alert_incidents::update_status(&org, &id, "resolved")
                .await
                .unwrap();
            assert!(!resolved_by_system(&org, &id).await);
            let again =
                recover_finding_firing(&org, &f.subject_id, ONSET, BACK, &ClusterIncidentTurns)
                    .await;
            assert_eq!(again.unwrap(), (false, Some(unmuted())));
            assert_eq!(links_resolved_at(&id).await, [Some(BACK)]);
            let told = resolve_finding_firing(&org, &f.subject_id, ONSET, BACK).await;
            assert!(!told.unwrap(), "resolved before this call");
            let events = infra::table::incident_events::get(&org, &id).await.unwrap();
            assert_eq!(
                events
                    .iter()
                    .filter(|event| matches!(
                        event.event_type,
                        config::meta::alerts::incidents::IncidentEventType::Resolved { .. }
                    ))
                    .count(),
                1,
                "interrupted resolution is repaired exactly once"
            );
        }

        /// The production incident turn, held once before one follow-up step.
        struct Paused(Arc<Gate>);

        #[async_trait::async_trait]
        impl IncidentTurns for Paused {
            async fn take(&self, org_id: &str, incident_id: &str) -> anyhow::Result<IncidentTurn> {
                let mut turn = ClusterIncidentTurns.take(org_id, incident_id).await?;
                let lease = LeaseWatch {
                    key: incident_id.to_string(),
                    lost: None,
                };
                let gate = self.0.clone();
                turn.fence = Arc::new(Gated { lease, gate });
                Ok(turn)
            }
        }

        /// The incident's resolves and reopens, oldest first.
        async fn status_events(org_id: &str, id: &str) -> Vec<&'static str> {
            use config::meta::alerts::incidents::IncidentEventType;

            let events = infra::table::incident_events::get(org_id, id)
                .await
                .unwrap();
            let named = events.iter().filter_map(|e| match &e.event_type {
                IncidentEventType::Resolved { .. } => Some("resolved"),
                IncidentEventType::Reopened { .. } => Some("reopened"),
                _ => None,
            });
            named.collect()
        }

        #[tokio::test]
        async fn a_reopen_waits_for_every_follow_up_step_of_a_resolve_and_of_its_repair() {
            let _db = store().await;
            let steps = [
                FenceStep::OncallRecovery,
                FenceStep::StatusEvent,
                FenceStep::Analysis,
                FenceStep::StatusPublish,
            ];
            for (repair, step) in [false, true]
                .into_iter()
                .flat_map(|r| steps.map(|s| (r, s)))
            {
                let case = format!("repair {repair}, paused before {step:?}");
                let (org, pager) = (new_org(), Pager::default());
                let f = finding(&org, ONSET);
                let id = open(&f, &pager).await.unwrap();
                if repair {
                    infra::table::alert_incidents::update_status(&org, &id, "resolved")
                        .await
                        .unwrap();
                }
                let gate = Gate::at(step, true);
                let paused = Paused(gate.clone());
                let recovery = recover_finding_firing(&org, &f.subject_id, ONSET, BACK, &paused);
                let person = async {
                    gate.arrived().await;
                    let reopen = update_status(&org, &id, "open", PERSON);
                    tokio::pin!(reopen);
                    let early = tokio::time::timeout(WAIT, &mut reopen).await;
                    assert!(early.is_err(), "{case}: the reopen waits for the turn");
                    assert_eq!(status(&org, &id).await, "resolved", "{case}");
                    gate.resume.notify_one();
                    reopen.await
                };
                let (recovered, reopened) = tokio::join!(recovery, person);
                assert_eq!(recovered.unwrap(), (!repair, Some(unmuted())), "{case}");
                assert_eq!(reopened.unwrap().status.to_string(), "open", "{case}");
                assert_eq!(status(&org, &id).await, "open", "{case}");
                assert_eq!(
                    status_events(&org, &id).await,
                    ["resolved", "reopened"],
                    "{case}: every resolve step landed before the reopen"
                );
            }
        }

        #[tokio::test]
        async fn a_findings_first_onset_after_a_manual_reopen_takes_the_reopen_once() {
            use config::meta::alerts::incidents::IncidentCorrelationOutcome as Outcome;

            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let own = |at| FindingIncident {
                cohort: false,
                ..finding(&org, at)
            };
            let id = open(&own(ONSET), &pager).await.unwrap();
            infra::table::alert_incidents::update_status(&org, &id, "resolved")
                .await
                .unwrap();
            update_status(&org, &id, "open", PERSON).await.unwrap();
            let mut taken = Vec::new();
            for at in [ONSET + QUARTER_HOUR, ONSET + 2 * QUARTER_HOUR] {
                let outcome = open_finding_incident_with(&own(at), &pager, &ClusterTurns).await;
                taken.push(outcome.unwrap());
            }
            let service_name = UNKNOWN_SERVICE.to_string();
            assert_eq!(
                taken,
                [
                    Outcome::FiredAfterReopen {
                        incident_id: id.clone(),
                        service_name: service_name.clone(),
                    },
                    Outcome::ExistingAlertRepeated {
                        incident_id: id,
                        service_name,
                    },
                ],
                "the fenced manual reopen waits for one firing, as an alert's does"
            );
        }

        #[tokio::test]
        async fn a_recovery_waits_for_a_status_change_in_progress_but_on_calls_close_does_not() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let f = finding(&org, ONSET);
            let id = open(&f, &pager).await.unwrap();
            let turn = ClusterIncidentTurns.take(&org, &id).await.unwrap();
            let recovery = resolve_finding_firing(&org, &f.subject_id, ONSET, BACK);
            tokio::pin!(recovery);
            let early = tokio::time::timeout(WAIT, &mut recovery).await;
            assert!(early.is_err(), "the recovery waits for the turn");
            assert_eq!(status(&org, &id).await, "open");
            // The write on-call's promoted-incident close makes from inside an on-call step.
            let close = infra::table::alert_incidents::update_status(&org, &id, "resolved");
            let closed = tokio::time::timeout(WAIT, close).await;
            let closed = closed.expect("on-call's close takes no turn, so it cannot deadlock");
            assert_eq!(closed.unwrap().status, "resolved");
            turn.end().await;
            assert!(!recovery.await.unwrap(), "on-call resolved it first");
            assert_eq!(
                status_events(&org, &id).await,
                ["resolved"],
                "repaired once"
            );
        }

        #[tokio::test]
        async fn a_recovery_retried_after_a_reopen_keeps_what_people_and_new_firings_did() {
            let _db = store().await;
            for case in ["acknowledged", "assigned", "new firing"] {
                let (org, pager) = (new_org(), Pager::default());
                let f = finding(&org, ONSET);
                let id = open(&f, &pager).await.unwrap();
                infra::table::alert_incidents::update_status(&org, &id, "resolved")
                    .await
                    .unwrap();
                update_status(&org, &id, "open", PERSON).await.unwrap();
                match case {
                    "acknowledged" => {
                        let acked = infra::table::alert_incidents::acknowledge(&org, &id, PERSON);
                        assert!(acked.await.unwrap().is_some(), "{case}");
                    }
                    "assigned" => {
                        incident_rows::Entity::update_many()
                            .col_expr(incident_rows::Column::AssignedTo, Expr::value(PERSON))
                            .filter(incident_rows::Column::Id.eq(&id))
                            .exec(infra::db::get_orm_client_rw().await)
                            .await
                            .unwrap();
                    }
                    _ => {
                        let later = finding(&org, NEXT_ONSET);
                        assert_eq!(open(&later, &pager).await.unwrap(), id, "{case}");
                    }
                }
                let turns = &ClusterIncidentTurns;
                let again = recover_finding_firing(&org, &f.subject_id, ONSET, BACK, turns).await;
                assert_eq!(
                    again.unwrap(),
                    (false, None),
                    "{case}: no follow-up step ran"
                );
                let row = infra::table::alert_incidents::get_rw(&org, &id)
                    .await
                    .unwrap();
                let row = row.unwrap();
                assert_ne!(row.status, "resolved", "{case}");
                assert_eq!(row.resolved_at, None, "{case}");
                assert_eq!(status_events(&org, &id).await, ["reopened"], "{case}");
            }
        }

        #[tokio::test]
        async fn a_status_publish_in_flight_holds_off_a_reopen_and_a_late_one_sends_nothing() {
            use infra::table::alert_incidents::{Episode, update_status};

            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let id = open(&finding(&org, ONSET), &pager).await.unwrap();
            let resolved = Episode::of(&update_status(&org, &id, "resolved").await.unwrap());
            let sent = Arc::new(Mutex::new(Vec::new()));
            let (started, sending) = tokio::sync::oneshot::channel::<()>();
            let (release, released) = tokio::sync::oneshot::channel::<()>();
            let log = sent.clone();
            let publish = async move {
                started.send(()).unwrap();
                released.await.unwrap();
                log.lock().unwrap().push("resolved");
                true
            };
            let (o, i, e) = (org.clone(), id.clone(), resolved.clone());
            let in_flight =
                tokio::spawn(async move { publish_in_episode(&o, &i, &e, publish).await });
            sending.await.unwrap();

            // A reopen on the node that took the turn after this one lost its lease.
            let reopen = update_status(&org, &id, "open");
            tokio::pin!(reopen);
            let early = tokio::time::timeout(WAIT, &mut reopen).await;
            assert!(early.is_err(), "the reopen waits for the publish in flight");
            release.send(()).unwrap();
            assert!(in_flight.await.unwrap(), "the publish in flight completes");
            assert_eq!(reopen.await.unwrap().status, "open");

            let log = sent.clone();
            let late = async move {
                log.lock().unwrap().push("stale resolved");
                true
            };
            assert!(
                publish_in_episode(&org, &id, &resolved, late).await,
                "a dropped stale publish leaves nothing to retry"
            );
            assert_eq!(
                *sent.lock().unwrap(),
                ["resolved"],
                "no stale status after the reopen"
            );
        }

        /// [resolved_by_system] read on the primary, for a test whose replica is another database.
        async fn primary_resolved_by_system(org_id: &str, id: &str) -> bool {
            use infra::table::entity::incident_events;

            let row = incident_events::Entity::find()
                .filter(incident_events::Column::OrgId.eq(org_id))
                .filter(incident_events::Column::IncidentId.eq(id))
                .one(infra::db::get_orm_client_rw().await)
                .await
                .unwrap();
            let events = row.map(|r| r.events).unwrap_or_default();
            let events = events.as_array().cloned().unwrap_or_default();
            events.iter().any(|e| {
                let e = e.to_string();
                e.contains("esolved") && e.contains(SYSTEM_USER_EMAIL)
            })
        }

        #[tokio::test]
        #[ignore = "needs ZO_META_STORE=postgres and ZO_META_POSTGRES_RO_DSN on another database"]
        async fn a_stale_replica_never_decides_a_resolve_or_its_mute() {
            use sea_orm::{ActiveModelTrait, ConnectionTrait, IntoActiveModel, Schema, Set};

            let _db = store().await;
            let cfg = config::get_config();
            let (rw, ro) = (
                &cfg.common.meta_postgres_dsn,
                &cfg.common.meta_postgres_ro_dsn,
            );
            assert_eq!(cfg.common.meta_store, "postgres");
            assert!(
                !ro.is_empty() && ro != rw,
                "the replica must be its own database"
            );
            let replica = infra::db::get_orm_client_ro().await;
            let backend = replica.get_database_backend();
            for mut table in [
                Schema::new(backend).create_table_from_entity(incident_rows::Entity),
                Schema::new(backend)
                    .create_table_from_entity(infra::table::entity::alert_incident_alerts::Entity),
            ] {
                replica
                    .execute(backend.build(table.if_not_exists()))
                    .await
                    .unwrap();
            }
            for primary_resolved in [true, false] {
                let (org, pager) = (new_org(), Pager::default());
                let f = finding(&org, ONSET);
                let id = open(&f, &pager).await.unwrap();
                if primary_resolved {
                    infra::table::alert_incidents::update_status(&org, &id, "resolved")
                        .await
                        .unwrap();
                } else {
                    incident_rows::Entity::update_many()
                        .col_expr(
                            incident_rows::Column::MutedByDowntimeId,
                            Expr::value("dt-1"),
                        )
                        .filter(incident_rows::Column::Id.eq(&id))
                        .exec(infra::db::get_orm_client_rw().await)
                        .await
                        .unwrap();
                }
                let primary = infra::table::alert_incidents::get_rw(&org, &id)
                    .await
                    .unwrap();
                let mut stale = primary.unwrap().into_active_model();
                stale.status = Set(if primary_resolved { "open" } else { "resolved" }.into());
                stale.muted_by_downtime_id = Set(primary_resolved.then(|| "dt-stale".to_string()));
                stale.reset_all().insert(replica).await.unwrap();
                let turns = &ClusterIncidentTurns;
                let told = recover_finding_firing(&org, &f.subject_id, ONSET, BACK, turns).await;
                let case = format!("primary resolved {primary_resolved}");
                if primary_resolved {
                    assert_eq!(
                        told.unwrap(),
                        (false, Some(off())),
                        "{case}: repaired unmuted"
                    );
                    assert!(primary_resolved_by_system(&org, &id).await, "{case}");
                } else {
                    let muted = Repairs {
                        oncall: OncallRecovery::Muted,
                        failed: Vec::new(),
                    };
                    assert_eq!(told.unwrap(), (true, Some(muted)), "{case}: resolved muted");
                    assert!(!primary_resolved_by_system(&org, &id).await, "{case}");
                }
                assert_eq!(status(&org, &id).await, "resolved", "{case}");
            }
            eprintln!("stale replica arm ran");
        }

        #[test]
        fn an_unfinished_follow_up_step_fails_the_recovery_so_the_engine_retries() {
            let repairs = |oncall, failed: &[&'static str]| Repairs {
                oncall,
                failed: failed.to_vec(),
            };
            let err = finished(true, Some(&repairs(OncallRecovery::Failed, &[]))).unwrap_err();
            assert!(err.to_string().contains("on-call recovery"), "{err}");
            for step in [
                "link publish",
                "analysis stop",
                "status publish",
                "resolution event",
            ] {
                let err = finished(true, Some(&repairs(OncallRecovery::Ran, &[step]))).unwrap_err();
                assert!(err.to_string().contains(step), "{err}");
            }
            assert!(finished(true, Some(&off())).unwrap());
            assert!(!finished(false, Some(&repairs(OncallRecovery::Muted, &[]))).unwrap());
            assert!(!finished(false, None).unwrap());
        }

        #[tokio::test]
        async fn an_acknowledged_or_assigned_incident_gets_its_link_resolved_and_stays_open() {
            let _db = store().await;
            for (column, quiet) in [
                (incident_rows::Column::AcknowledgedBy, true),
                (incident_rows::Column::AssignedTo, true),
                (incident_rows::Column::AcknowledgedBy, false),
            ] {
                QUIET_ON.with(|on| on.set(Some(quiet)));
                let (org, pager) = (new_org(), Pager::default());
                let f = finding(&org, ONSET);
                let id = open(&f, &pager).await.unwrap();
                incident_rows::Entity::update_many()
                    .col_expr(column, Expr::value("someone@example.com"))
                    .filter(incident_rows::Column::Id.eq(&id))
                    .exec(infra::db::get_orm_client_rw().await)
                    .await
                    .unwrap();
                let resolved = resolve_finding_firing(&org, &f.subject_id, ONSET, BACK).await;
                assert!(!resolved.unwrap(), "{column:?}");
                assert_ne!(status(&org, &id).await, "resolved", "{column:?}");
                assert_eq!(links_resolved_at(&id).await, [Some(BACK)], "{column:?}");
                assert!(!resolved_by_system(&org, &id).await, "{column:?}");
                let again = resolve_finding_firing(&org, &f.subject_id, ONSET, BACK).await;
                assert!(!again.unwrap(), "{column:?}");
                let notes = kept_open_notes(&org, &id).await;
                assert_eq!(notes, usize::from(quiet), "{column:?} quiet {quiet}: once");
            }
            QUIET_ON.with(|on| on.set(None));
        }

        #[tokio::test]
        async fn a_security_case_gets_its_link_resolved_and_stays_open() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let f = finding(&org, ONSET);
            let id = open(&f, &pager).await.unwrap();
            infra::table::alert_incidents::mark_security_case(&org, &id)
                .await
                .unwrap();
            let resolved = resolve_finding_firing(&org, &f.subject_id, ONSET, BACK).await;
            assert!(!resolved.unwrap(), "a case is an analyst's to close");
            assert_eq!(links_resolved_at(&id).await, [Some(BACK)]);
            assert_ne!(status(&org, &id).await, "resolved");
            assert!(!resolved_by_system(&org, &id).await);
        }

        #[tokio::test]
        async fn no_incident_holding_the_firing_resolves_nothing_and_writes_nothing() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let f = finding(&org, ONSET);
            let id = open(&f, &pager).await.unwrap();
            let other = new_org();
            for (org_id, subject, at) in [
                (org.as_str(), f.subject_id.as_str(), ONSET + QUARTER_HOUR),
                (org.as_str(), "autoobserve:finding-b", ONSET),
                (other.as_str(), f.subject_id.as_str(), ONSET),
            ] {
                let resolved = resolve_finding_firing(org_id, subject, at, BACK).await;
                assert!(!resolved.unwrap(), "{org_id} {subject} {at}");
            }
            assert_eq!(links_resolved_at(&id).await, [None]);
            assert_ne!(status(&org, &id).await, "resolved");
            assert!(!resolved_by_system(&org, &id).await);
        }

        #[tokio::test]
        async fn two_firings_of_one_finding_in_one_incident_both_resolve_then_the_incident() {
            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let id = open(&finding(&org, ONSET), &pager).await.unwrap();
            let later = finding(&org, NEXT_ONSET);
            assert_eq!(open(&later, &pager).await.unwrap(), id);
            let resolved =
                resolve_finding_firing(&org, &later.subject_id, later.triggered_at, BACK).await;
            assert!(resolved.unwrap());
            assert_eq!(links_resolved_at(&id).await, [Some(BACK), Some(BACK)]);
            assert_eq!(status(&org, &id).await, "resolved");
        }

        #[tokio::test]
        async fn a_recovery_resolves_the_incident_its_page_opened() {
            use o2_enterprise::enterprise::autoobserve::{
                contract::{ActionKind, ActionRequest},
                names::{decision_kinds, kinds},
                plugins::stream::page_subject,
                ports::Recovery,
            };

            use crate::autoobserve::incidents::{finding_incident, recovery_subject};

            let _db = store().await;
            let (org, pager) = (new_org(), Pager::default());
            let request = ActionRequest {
                org: org.clone(),
                entity_type: kinds::STREAM.into(),
                entity_id: "logs/checkout".into(),
                decision_kind: decision_kinds::STREAM_SILENCE.into(),
                group_key: String::new(),
                action: ActionKind::Investigate,
                signal_at: ONSET,
                peers: Vec::new(),
            };
            let f = finding_incident(&page_subject(&request).unwrap(), &org, &[]);
            let id = open(&f, &pager).await.unwrap();
            let recovery = Recovery {
                org: org.clone(),
                decision_kind: request.decision_kind.clone(),
                entity_id: request.entity_id.clone(),
                signal_at: ONSET,
                recovered_at: BACK,
            };
            let subject = recovery_subject(&recovery);
            let resolved = resolve_finding_firing(&org, &subject, ONSET, BACK).await;
            assert!(resolved.unwrap());
            assert_eq!(status(&org, &id).await, "resolved");
        }
    }

    #[cfg(feature = "enterprise")]
    mod external {
        use std::{collections::HashMap, sync::Mutex};

        use config::meta::{alerts::priority::AlertPriority, correlation::FieldAlias};

        use super::super::*;
        use crate::alerts::rca_runs::tests::db;

        type Routed = (
            String,
            AlertPriority,
            Option<String>,
            HashMap<String, String>,
        );

        /// Stands in for on-call: records each route, and refuses or is off on demand.
        struct Pager {
            enabled: bool,
            refuse: bool,
            routed: Mutex<Vec<Routed>>,
        }

        impl Pager {
            fn new(enabled: bool, refuse: bool) -> Self {
                Self {
                    enabled,
                    refuse,
                    routed: Mutex::new(Vec::new()),
                }
            }

            fn routed(&self) -> Vec<Routed> {
                self.routed.lock().unwrap().clone()
            }
        }

        #[async_trait::async_trait]
        impl ExternalPager for Pager {
            fn enabled(&self) -> bool {
                self.enabled
            }

            async fn route(
                &self,
                _org_id: &str,
                _incident_id: &str,
                title: &str,
                priority: AlertPriority,
                team: Option<&str>,
                dimensions: &HashMap<String, String>,
            ) -> RoutedIncident {
                self.routed.lock().unwrap().push((
                    title.to_string(),
                    priority,
                    team.map(str::to_string),
                    dimensions.clone(),
                ));
                RoutedIncident {
                    record: None,
                    error: self.refuse.then(|| anyhow::anyhow!("paging refused")),
                    impacted_error: None,
                }
            }
        }

        fn event(
            org: &str,
            id: &str,
            severity: &str,
        ) -> infra::table::external_alerts::ExternalAlertRecord {
            infra::table::external_alerts::ExternalAlertRecord {
                id: id.to_string(),
                org_id: org.to_string(),
                integration_id: "grafana".to_string(),
                detected_source: "grafana".to_string(),
                dedup_key: id.to_string(),
                title: format!("{id} is failing"),
                severity: severity.to_string(),
                state: "firing".to_string(),
                labels: serde_json::json!({"service_name": "checkout"}),
                source_url: None,
                last_payload: serde_json::json!({}),
                first_seen_at: 1,
                last_seen_at: config::utils::time::now_micros(),
                resolved_at: None,
            }
        }

        async fn correlate(
            org: &str,
            id: &str,
            severity: &str,
            team: Option<&str>,
            pager: &Pager,
        ) -> anyhow::Result<IncidentCorrelationOutcome> {
            let e = event(org, id, severity);
            let outcome = correlate_external_event_with(org, &e, vec![], team, pager).await?;
            Ok(outcome.expect("an external event always correlates"))
        }

        fn new_org() -> String {
            format!("ext_{}", config::ider::generate().to_lowercase())
        }

        #[test]
        fn an_external_alert_routes_on_its_labels_else_on_a_named_service() {
            let groups = [FieldAlias::new("service", "Service", &["service_name"])];
            let checkout = HashMap::from([("service_name".to_string(), "checkout".to_string())]);
            let unrelated = HashMap::from([("team".to_string(), "web".to_string())]);
            let service = |s: &str| HashMap::from([("service".to_string(), s.to_string())]);
            for (case, labels, discovered, want) in [
                (
                    "labels win",
                    &checkout,
                    Some("billing"),
                    service("checkout"),
                ),
                (
                    "named service",
                    &unrelated,
                    Some("billing"),
                    service("billing"),
                ),
                (
                    "not found",
                    &unrelated,
                    Some(UNKNOWN_SERVICE),
                    HashMap::new(),
                ),
                ("blank", &unrelated, Some("  "), HashMap::new()),
                ("from the stream", &unrelated, None, HashMap::new()),
            ] {
                let got = external_paging_dimensions(&groups, labels, discovered);
                assert_eq!(got, want, "{case}");
            }
        }

        #[tokio::test]
        async fn a_new_external_incident_pages_once_and_a_join_pages_no_one() {
            let _db = db().await;
            for (team, severity, priority) in [
                (Some("sre"), "P1", AlertPriority::P1),
                (None, "critical", AlertPriority::P3),
            ] {
                let (org, pager) = (new_org(), Pager::new(true, false));
                let opened = correlate(&org, "a1", severity, team, &pager).await.unwrap();
                assert!(
                    matches!(
                        opened,
                        IncidentCorrelationOutcome::NewIncidentCreated { .. }
                    ),
                    "{opened:?}"
                );
                let stored = infra::table::alert_incidents::get(&org, opened.incident_id())
                    .await
                    .unwrap()
                    .unwrap();
                let routed = pager.routed();
                assert_eq!(routed.len(), 1, "{team:?}");
                let (title, got_priority, got_team, _) = &routed[0];
                assert_eq!(Some(title), stored.title.as_ref(), "the stored title");
                assert_eq!(*got_priority, priority, "{severity}");
                assert_eq!(
                    got_team.as_deref(),
                    team,
                    "the integration's team, else routing"
                );

                let joined = correlate(&org, "a2", severity, team, &pager).await.unwrap();
                assert_eq!(joined.incident_id(), opened.incident_id(), "{joined:?}");
                let again = correlate(&org, "a1", severity, team, &pager).await.unwrap();
                assert_eq!(again.incident_id(), opened.incident_id(), "{again:?}");
                assert_eq!(pager.routed().len(), 1, "joining opens no second page");
            }
        }

        #[tokio::test]
        async fn a_paging_failure_or_paging_off_still_correlates() {
            let _db = db().await;
            for (case, pager, routes) in [
                ("refused", Pager::new(true, true), 1),
                ("off", Pager::new(false, false), 0),
            ] {
                let org = new_org();
                let outcome = correlate(&org, "a1", "P2", Some("sre"), &pager).await;
                let outcome = outcome.unwrap_or_else(|e| panic!("{case}: {e:#}"));
                assert!(
                    matches!(
                        outcome,
                        IncidentCorrelationOutcome::NewIncidentCreated { .. }
                    ),
                    "{case}: {outcome:?}"
                );
                assert_eq!(pager.routed().len(), routes, "{case}");
            }
        }
    }

    use infra::table::alert_incidents::{CaseFilter, find_correlation_candidates_with};

    use super::*;

    #[test]
    fn test_related_detections_read_the_scanned_open_cases() {
        use o2_enterprise::enterprise::security::cases;

        let entity = cases::entity_from("host", "WS-042").unwrap();
        let case = |host: &str, detection: &str| {
            HashMap::from([
                (cases::HOST_KEY.to_string(), host.to_string()),
                (cases::DETECTION_KEY.to_string(), detection.to_string()),
            ])
        };
        let mut open = vec![
            case("ws-042", "sigma:a"),
            case("ws-042", "sigma:own"),
            case("ws-042", "sigma:a"),
            case("ws-099", "sigma:b"),
        ];
        assert_eq!(
            related_detections(&open, &entity, "sigma:own"),
            ["sigma:a".to_string()]
        );
        open.extend((0..40).map(|i| case("ws-042", &format!("sigma:{i}"))));
        assert_eq!(
            related_detections(&open, &entity, "sigma:own").len() + 1,
            MAX_RISK_RELATED_DETECTIONS
        );
    }

    #[test]
    fn test_a_firing_scans_open_cases_once_not_per_partition() {
        let text = include_str!("incidents.rs");
        let body = |signature: &str| {
            let start = text.find(signature).expect("function");
            let body = &text[start..];
            body[..body.find("\n}\n").expect("function end")].to_string()
        };
        assert!(body("async fn load_risk_scan(").contains("find_correlation_candidates("));
        for per_partition in ["async fn siem_case_risk(", "async fn correlate_rows("] {
            let body = body(per_partition);
            assert!(
                !body.contains("find_correlation_candidates("),
                "{per_partition}"
            );
            assert!(!body.contains("security_tuning"), "{per_partition}");
        }
        assert_eq!(
            body("pub async fn correlate_alert_to_incident(")
                .matches("load_risk_scan(")
                .count(),
            1
        );
    }

    async fn correlation_db() -> sea_orm::DatabaseConnection {
        use infra::table::entity::{alert_incident_alerts, alert_incidents};
        use sea_orm::{ConnectionTrait, Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        let table = schema.create_table_from_entity(alert_incidents::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        let links = schema.create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&links)).await.unwrap();
        db
    }

    async fn store_correlation_incident(
        db: &sea_orm::DatabaseConnection,
        id: &str,
        created_at: i64,
        group_values: serde_json::Value,
    ) -> infra::table::entity::alert_incidents::Model {
        use infra::table::entity::alert_incidents;
        use sea_orm::ActiveModelTrait;

        let mut row = incident(None);
        row.id = id.to_string();
        row.created_at = created_at;
        row.group_values = group_values;
        let active: alert_incidents::ActiveModel = row.into();
        active.reset_all().insert(db).await.unwrap()
    }

    #[tokio::test]
    async fn correlation_selection_preserves_matching_and_legacy_fallbacks() {
        use infra::table::entity::alert_incident_alerts;
        use sea_orm::{ActiveModelTrait, ConnectionTrait};

        let incoming = HashMap::from([
            ("ns".to_string(), "prod".to_string()),
            ("cluster".to_string(), "a".to_string()),
        ]);
        // (stored dimensions, joinable by a non-member): empty or unparseable ones take members
        // only.
        let cases = [
            (
                Some(serde_json::json!({"ns": "prod", "cluster": "a"})),
                true,
            ),
            (Some(serde_json::json!({"ns": "prod"})), true),
            (
                Some(serde_json::json!({"ns": "prod", "cluster": "a", "pod": "p1"})),
                true,
            ),
            (Some(serde_json::json!({})), false),
            (Some(serde_json::json!({"ns": 1})), false),
            (Some(serde_json::Value::Null), false),
            (Some(serde_json::json!(["legacy"])), false),
            (None, false),
        ];
        let rows = cases
            .into_iter()
            .flat_map(|case| [(case.clone(), false), (case, true)]);
        for ((dimensions, open), member) in rows {
            let db = correlation_db().await;
            if let Some(dimensions) = &dimensions {
                store_correlation_incident(&db, "older", 1, dimensions.clone()).await;
                store_correlation_incident(&db, "selected", 2, dimensions.clone()).await;
            }
            if member && dimensions.is_some() {
                let link = alert_incident_alerts::Model {
                    incident_id: "selected".to_string(),
                    alert_id: "a1".to_string(),
                    alert_fired_at: 1,
                    alert_name: "a1".to_string(),
                    alert_kind: "internal".to_string(),
                    correlation_reason: None,
                    created_at: 1,
                    resolved_at: None,
                    labels: None,
                    severity: None,
                };
                let link: alert_incident_alerts::ActiveModel = link.into();
                link.reset_all().insert(&db).await.unwrap();
            }
            store_correlation_incident(&db, "conflicting", 3, serde_json::json!({"ns": "dev"}))
                .await;
            store_correlation_incident(
                &db,
                "partial",
                4,
                serde_json::json!({"ns": "prod", "db": "redis"}),
            )
            .await;
            db.execute_unprepared(
                "UPDATE alert_incidents SET topology_context = 'invalid JSON' WHERE id IN ('conflicting', 'partial')",
            )
            .await
            .unwrap();
            let candidates = find_correlation_candidates_with(&db, "default", CaseFilter::All)
                .await
                .unwrap();
            let firing = ("a1", 1);
            let found = select_correlation_candidate(
                &db,
                "default",
                &incoming,
                firing,
                candidates,
                crate::alerts::incidents::first_open::PairRead::Remembered,
            )
            .await
            .unwrap();
            assert_eq!(
                found.as_ref().map(|row| row.id.as_str()),
                dimensions
                    .as_ref()
                    .filter(|_| open || member)
                    .map(|_| "selected"),
                "stored dimensions: {dimensions:?}, member: {member}"
            );
        }
    }

    #[tokio::test]
    async fn a_firing_joins_acks_and_resolves_only_incidents_of_its_own_kind() {
        use config::meta::alerts::{
            alert::{Alert, SIEM_ATTRIBUTE},
            incidents::KeyType,
            recovery::{EpisodeInput, apply_episode, recovery_event},
            state::{AlertState, ROLLUP_GROUP_KEY, StateUpdate},
        };
        use infra::table::alert_incidents::{
            CaseActivity, add_alert_to_incident, create, get_incident_alerts_rw, get_rw,
            resolve_alert_firings, update_status,
        };
        use svix_ksuid::{Ksuid, KsuidLike};

        struct Only(String);
        #[async_trait::async_trait]
        impl IncidentTurns for Only {
            async fn take(&self, org_id: &str, incident_id: &str) -> anyhow::Result<IncidentTurn> {
                anyhow::ensure!(incident_id == self.0, "turn lost");
                ClusterIncidentTurns.take(org_id, incident_id).await
            }
        }

        const HOUR: i64 = 3_600_000_000;
        let _db = crate::alerts::rca_runs::tests::db().await;
        let service = HashMap::from([("service".to_string(), "node-exporter".to_string())]);
        let host = HashMap::from([("security_host".to_string(), "web-1".to_string())]);
        let none = HashMap::new();
        // (existing is a case, firing is a detection, its case window, key type, dimensions);
        // no key type sends the firing through the alert's own mapping to a subject.
        for (case, detection, window, key_type, dims) in [
            (true, false, None, Some(KeyType::Primary), &service),
            (true, false, None, Some(KeyType::AlertId), &none),
            (false, true, Some(HOUR), Some(KeyType::Primary), &host),
            (false, true, Some(HOUR), Some(KeyType::AlertId), &none),
            (false, true, None, Some(KeyType::AlertId), &none),
            (false, true, None, None, &none),
        ] {
            let org = format!("kinds_{}", config::ider::uuid());
            let mut alert = Alert::default();
            alert.id = Some(Ksuid::new(None, None));
            alert.org_id.clone_from(&org);
            alert.name = "a1".to_string();
            let id = alert.get_unique_key();
            let stored = serde_json::to_value(if case { &none } else { dims }).unwrap();
            let kind = if case {
                KeyType::AlertId
            } else {
                key_type.unwrap_or(KeyType::AlertId)
            };
            let hold = async |as_case: bool, at: i64, kind: KeyType| {
                let held = create(&org, "P2", stored.clone(), &kind.to_string(), at, None).await;
                let held = held.unwrap();
                if as_case {
                    infra::table::alert_incidents::mark_security_case(&org, &held.id)
                        .await
                        .unwrap();
                }
                add_alert_to_incident(&held.id, &id, "a1", "internal", at, "alert_id")
                    .await
                    .unwrap();
                held
            };
            let existing = hold(case, 1, kind).await;
            let key = db::alerts::alert::cache_alert_key(&org, &id);
            let plant = |detection: bool| {
                let mut alert = alert.clone();
                alert.context_attributes =
                    detection.then(|| [(SIEM_ATTRIBUTE.into(), "true".into())].into());
                let entry = (key.clone(), (Default::default(), alert.clone()));
                async move {
                    let mut alerts = common::infra::config::ALERTS.write().await;
                    alerts.extend([entry]);
                    alert
                }
            };
            let alert = plant(detection).await;
            let row = (case, detection, window, key_type);
            // A repeat firing that converted the alert leaves its episode on the old-kind incident.
            let mut episode = AlertState::empty(&id, ROLLUP_GROUP_KEY);
            episode.episode_incident_id = Some(existing.id.clone());
            let episode = StateUpdate {
                state: Some(episode),
                transition: None,
            };
            infra::table::alert_states::persist(&episode, None)
                .await
                .unwrap();
            // Until a firing opens an incident of the new kind, the old one is still paging.
            let acked = crate::alerts::ack::firing_incident(&org, &id).await;
            assert_eq!(acked.as_deref(), Some(existing.id.as_str()), "{row:?}");

            let joined = if let Some(key_type) = key_type {
                let subject = CorrelationSubject {
                    id: id.clone(),
                    name: "a1".to_string(),
                    org_id: org.clone(),
                    kind: config::meta::alerts::incidents::AlertKind::Internal,
                    base_destinations: vec![],
                    severity: None,
                    evaluated_severity: None,
                    title_inputs: None,
                    labels: None,
                    case_title: None,
                    siem_case_window: window,
                    security_case: detection,
                    historical: false,
                    case_activity: detection.then_some(CaseActivity {
                        first_event_at: 2,
                        last_event_at: 2,
                        historical: false,
                    }),
                    case_entity: None,
                    incident_id: None,
                    fence: None,
                    entity_case: None,
                    detection: None,
                };
                find_or_create_incident(&org, dims, key_type, &subject, 2, "t", "s", None, None)
                    .await
                    .unwrap()
                    .outcome
                    .incident_id()
                    .to_string()
            } else {
                let fired = serde_json::Map::from_iter([("_timestamp".to_string(), 2.into())]);
                let rows = std::slice::from_ref(&fired);
                correlate_alert_to_incident(&alert, &fired, rows, 2, None, None, None, None)
                    .await
                    .unwrap()
                    .unwrap()
                    .outcome
                    .incident_id()
                    .to_string()
            };

            assert_ne!(joined, existing.id, "{row:?}");
            let joined_row = get_rw(&org, &joined).await.unwrap().unwrap();
            assert_eq!(joined_row.security_case, detection, "{row:?}");
            let acked = crate::alerts::ack::firing_incident(&org, &id).await;
            assert_eq!(acked.as_deref(), Some(joined.as_str()), "{row:?}");
            plant(!detection).await;
            let acked = crate::alerts::ack::firing_incident(&org, &id).await;
            assert_eq!(acked.as_deref(), Some(existing.id.as_str()), "{row:?}");
            plant(detection).await;
            // An earlier incident of the joined kind, and two of the other kind that fire later.
            let first = hold(detection, 1, KeyType::AlertId).await.id;
            let late = hold(case, 4, KeyType::AlertId).await.id;
            let peer = hold(case, 4, KeyType::AlertId).await.id;
            // The episode follows the last delivered firing, so its recovery names only `joined`.
            let mut state = AlertState::empty(&id, "");
            for (at, incident_id) in [(1, &existing.id), (2, &joined)] {
                let input = EpisodeInput {
                    delivered: true,
                    incident_id: Some(incident_id.clone()),
                    ..Default::default()
                };
                apply_episode(&mut state, true, &input, at, || "ep".into());
            }
            let clear = EpisodeInput::undelivered(0);
            let closed = apply_episode(&mut state, false, &clear, 3, || "ep".into());
            let event = recovery_event(&org, &state, closed.unwrap(), 3);
            // The retry finishes an attempt cut short after a link write or once `existing`
            // settled.
            if case {
                let cut = recover_alert_firing(&event, false, &Only(joined.clone())).await;
                assert!(cut.is_err(), "{row:?}");
            } else {
                resolve_alert_firings(&existing.id, &id, 3).await.unwrap();
                update_status(&org, &existing.id, "resolved").await.unwrap();
            }
            resolve_alert_firing(&event, false).await.unwrap();
            common::infra::config::ALERTS.write().await.remove(&key);
            let recovered = async |incident: &str| {
                let links = get_incident_alerts_rw(incident).await.unwrap();
                links.iter().map(|l| l.resolved_at).collect::<Vec<_>>()
            };
            assert_eq!(recovered(&existing.id).await, [Some(3)], "{row:?}");
            let swept = [&first, &late, &peer].map(|held| recovered(held));
            let swept = futures::future::join_all(swept).await;
            assert_eq!(swept, [[Some(3)], [None], [None]], "{row:?}");
            // A muted recovery retried after the companion resolved still pages nobody on repair.
            let turns = &ClusterIncidentTurns;
            let again = resolve_firing(&org, &existing.id, &id, 3, true, Some(3), turns).await;
            let oncall = match again.unwrap().incident {
                IncidentAfter::AlreadyResolved(Some(repairs)) => Some(repairs.oncall),
                _ => None,
            };
            assert_eq!(oncall, (!case).then_some(OncallRecovery::Muted), "{row:?}");
            // With no firing left in the other kind, a recovery keeps to the incident it names.
            let mut next = event.clone();
            (next.incident_id, next.recovered_at) = (Some(late.clone()), 5);
            resolve_alert_firing(&next, false).await.unwrap();
            let kept = (recovered(&late).await, recovered(&peer).await);
            assert_eq!(kept, (vec![Some(5)], vec![None]), "{row:?}");
            let after = get_rw(&org, &existing.id).await.unwrap().unwrap();
            let first = get_rw(&org, &first).await.unwrap().unwrap();
            assert_eq!(
                (
                    after.group_values,
                    after.security_case,
                    after.status == "resolved",
                    first.status == "resolved"
                ),
                (stored, case, !case, !detection),
                "{row:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_member_rejoins_its_own_incident_and_others_need_dimensions_and_the_window() {
        use config::meta::alerts::incidents::{AlertKind, KeyType};
        use infra::table::alert_incidents::{add_alert_to_incident, create};

        const HOUR: i64 = 3_600_000_000;
        let _db = crate::alerts::rca_runs::tests::db().await;
        let api = HashMap::from([("service".to_string(), "api".to_string())]);
        // (stored dimensions and key type, firing time, firing alert, a newer same-dimension
        // incident without the alert exists, joins the incident holding the member)
        let keyed = (serde_json::json!({"service": "api"}), KeyType::Primary);
        let bare = (serde_json::json!({}), KeyType::AlertId);
        for ((stored, kind), at, alert, newer, joins) in [
            (keyed.clone(), 6 * HOUR, "member", false, true),
            (keyed.clone(), 6 * HOUR, "other", false, false),
            (bare.clone(), 2 * HOUR, "member", false, true),
            (bare, 2 * HOUR, "other", false, false),
            (keyed, 2 * HOUR, "member", true, true),
        ] {
            let org = format!("join_guard_{}", config::ider::uuid());
            let existing = create(&org, "P2", stored.clone(), &kind.to_string(), HOUR, None)
                .await
                .unwrap();
            add_alert_to_incident(&existing.id, "member", "member", "internal", HOUR, "t")
                .await
                .unwrap();
            if newer {
                let at = HOUR + HOUR / 2;
                let key = kind.to_string();
                let other = create(&org, "P2", stored.clone(), &key, at, None);
                let other = other.await.unwrap();
                add_alert_to_incident(&other.id, "other", "other", "internal", at, "t")
                    .await
                    .unwrap();
            }
            let subject = CorrelationSubject {
                id: alert.to_string(),
                name: alert.to_string(),
                org_id: org.clone(),
                kind: AlertKind::Internal,
                base_destinations: vec![],
                severity: None,
                evaluated_severity: None,
                title_inputs: None,
                labels: None,
                case_title: None,
                siem_case_window: None,
                security_case: false,
                historical: false,
                case_activity: None,
                case_entity: None,
                incident_id: None,
                fence: None,
                entity_case: None,
                detection: None,
            };
            let primary = KeyType::Primary;
            let found =
                find_or_create_incident(&org, &api, primary, &subject, at, "t", "s", None, None)
                    .await
                    .unwrap();
            let joined = found.outcome.incident_id() == existing.id;
            assert_eq!(joined, joins, "{stored} {alert} newer: {newer}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn opening_alerts_suggest_duplicates_only_within_the_window_and_outside_cases() {
        use config::meta::alerts::incidents::{KeyType, LinkState};
        use infra::table::{alert_incidents, incident_links};

        if !declare::tests::initialize_meta_store().await {
            return;
        }
        let at = config::utils::time::now_micros();
        let minute = 60_000_000;
        for distance in [10, 40] {
            let org = config::ider::generate();
            let groups = HashMap::from([("service".to_string(), "checkout".to_string())]);
            let open = |name: &'static str, at| {
                let org = &org;
                let groups = &groups;
                async move {
                    let subject = CorrelationSubject {
                        id: name.to_string(),
                        name: name.to_string(),
                        org_id: org.clone(),
                        kind: AlertKind::Internal,
                        base_destinations: vec![],
                        severity: None,
                        evaluated_severity: None,
                        title_inputs: None,
                        labels: None,
                        case_title: None,
                        siem_case_window: None,
                        security_case: false,
                        historical: false,
                        case_activity: None,
                        case_entity: None,
                        incident_id: None,
                        fence: None,
                        entity_case: None,
                        detection: None,
                    };
                    let found = find_or_create_incident(
                        org,
                        groups,
                        KeyType::AlertId,
                        &subject,
                        at,
                        "alert_id",
                        "checkout",
                        None,
                        None,
                    )
                    .await
                    .unwrap();
                    assert!(found.created);
                    found.outcome.incident_id().to_owned()
                }
            };
            let first = open("first", at).await;
            let case = alert_incidents::create_security_case(
                &org,
                "P3",
                serde_json::json!({"service": "checkout"}),
                "Primary",
                alert_incidents::CaseActivity {
                    first_event_at: at + minute,
                    last_event_at: at + minute,
                    historical: false,
                },
                None,
                None,
            )
            .await
            .unwrap();
            let second = open("second", at + distance * minute).await;
            let conn = infra::db::get_orm_client_rw().await;
            let links = incident_links::list_for(conn, &org, &second).await.unwrap();
            assert!(
                incident_links::list_for(conn, &org, &case.id)
                    .await
                    .unwrap()
                    .is_empty()
            );
            if distance == 40 {
                assert!(links.is_empty());
                continue;
            }
            let [link] = links.as_slice() else {
                panic!("expected one duplicate: {links:?}");
            };
            assert_eq!(link.incident_id, second);
            assert_eq!(link.related_incident_id, first);
            assert_eq!(link.state, LinkState::Suggested);
            incident_links::set_state(conn, &org, &link.id, LinkState::Dismissed)
                .await
                .unwrap()
                .unwrap();
            open("third", at + 20 * minute).await;
            let second_row = alert_incidents::get_rw(&org, &second)
                .await
                .unwrap()
                .unwrap();
            duplicates::suggest(&second_row, None).await;
            let links = incident_links::list_for(conn, &org, &first).await.unwrap();
            assert_eq!(
                links.iter().find(|row| row.id == link.id).unwrap().state,
                LinkState::Dismissed
            );
        }
    }

    #[tokio::test]
    async fn a_moved_alert_opens_at_its_firings_levels_and_a_recovery_during_setup_silences_it() {
        use config::meta::alerts::incidents::{IncidentEventType, InferredBy, SplitNote};
        use infra::table::{
            alert_incidents::{
                FirstAlert, add_alert_to_incident, add_labelled_alert_to_incident, create, get_rw,
                remove_member, resolve_alert_firings,
            },
            incident_events,
        };

        const MINUTE: i64 = 60_000_000;
        let _db = crate::alerts::rca_runs::tests::db().await;
        crate::alerts::rca_runs::tests::rca_off();
        let split = SplitNote {
            alert_id: "moved".to_string(),
            alert_name: "moved".to_string(),
            inferred_by: InferredBy::Ai,
            actor: None,
            reason: "Different service.".to_string(),
        };
        // (stored levels, oldest first; recovered before the move; recovered during its setup)
        let rows = [
            (["P2", "P3"], true, false),
            (["P4", "P4"], false, true),
            (["P4", "P4"], false, false),
        ];
        let mut opened = Vec::new();
        for (levels, before, during) in rows {
            let org = format!("moved_level_{}", config::ider::uuid());
            let dims = serde_json::json!({"service": "api"});
            let incident = create(&org, "P1", dims, "Primary", MINUTE, None);
            let id = incident.await.unwrap().id;
            add_alert_to_incident(&id, "opener", "opener", "internal", MINUTE, "t")
                .await
                .unwrap();
            for (minute, level) in (2..).zip(levels) {
                let alert = FirstAlert {
                    alert_id: "moved",
                    alert_name: "moved",
                    alert_kind: "internal",
                    correlation_reason: "t",
                    labels: None,
                    severity: Some(level),
                };
                add_labelled_alert_to_incident(&id, &alert, minute * MINUTE)
                    .await
                    .unwrap();
            }
            if before {
                resolve_alert_firings(&id, "moved", 9 * MINUTE)
                    .await
                    .unwrap();
            }
            let removal = remove_member(&org, &id, &split, None, None, None).await;
            let removal = removal.unwrap().unwrap();
            if during {
                let moved = &removal.moved_to;
                resolve_alert_firings(moved, "moved", 9 * MINUTE)
                    .await
                    .unwrap();
            }
            let firing = moved_still_firing(&removal).await;
            // Muted, so the setup runs without paging anyone.
            after_member_removed(&org, &id, &removal, Some("dt-1")).await;
            let own = get_rw(&org, &removal.moved_to).await.unwrap().unwrap();
            let events = incident_events::get_rw(&org, &removal.moved_to).await;
            let activity: Vec<_> = (events.unwrap().into_iter())
                .filter_map(|event| match event.event_type {
                    IncidentEventType::Alert {
                        count,
                        first_at,
                        last_at,
                        ..
                    } => Some((count, first_at, last_at)),
                    _ => None,
                })
                .collect();
            opened.push((own.severity, firing, activity));
        }
        // Both moved firings show in the Activity, as when they join an incident directly.
        let history = vec![(2, 2 * MINUTE, 3 * MINUTE)];
        let want = [("P2", false), ("P4", false), ("P4", true)];
        let want = want.map(|(level, firing)| (level.to_string(), firing, history.clone()));
        assert_eq!(opened, want);
    }

    #[derive(Debug)]
    struct RefusesOncall;
    #[async_trait::async_trait]
    impl TurnFence for RefusesOncall {
        async fn before(&self, step: FenceStep) -> anyhow::Result<()> {
            anyhow::ensure!(step != FenceStep::OncallRecovery, "turn lost");
            Ok(())
        }
    }
    /// Counts the turns on one incident; the first refuses its on-call recovery step.
    struct LostOnce(String, std::sync::atomic::AtomicUsize);
    #[async_trait::async_trait]
    impl IncidentTurns for LostOnce {
        async fn take(&self, org_id: &str, incident_id: &str) -> anyhow::Result<IncidentTurn> {
            let mut turn = ClusterIncidentTurns.take(org_id, incident_id).await?;
            if incident_id == self.0
                && self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0
            {
                turn.fence = std::sync::Arc::new(RefusesOncall);
            }
            Ok(turn)
        }
    }
    #[tokio::test]
    async fn a_resolve_check_after_a_member_change_retries_its_failed_follow_up_steps() {
        const MINUTE: i64 = 60_000_000;
        let _db = crate::alerts::rca_runs::tests::db().await;
        crate::alerts::rca_runs::tests::rca_off();
        let org = format!("membership_{}", config::ider::uuid());
        let dims = serde_json::json!({"service": "api"});
        let incident =
            infra::table::alert_incidents::create(&org, "P3", dims, "Primary", MINUTE, None);
        let id = incident.await.unwrap().id;
        infra::table::alert_incidents::add_alert_to_incident(
            &id, "a", "a", "internal", MINUTE, "t",
        )
        .await
        .unwrap();
        infra::table::alert_incidents::resolve_firings_fired_by(&id, "a", None, 2 * MINUTE)
            .await
            .unwrap();
        // The first turn loses its on-call step; no recovery event follows to repair it.
        let lost = LostOnce(id.clone(), std::sync::atomic::AtomicUsize::new(0));
        settle_after_change_with(&org, &id, "a", &lost).await;
        assert_eq!(lost.1.load(std::sync::atomic::Ordering::SeqCst), 2);
        let after = infra::table::alert_incidents::get_rw(&org, &id).await;
        assert_eq!(after.unwrap().unwrap().status, "resolved");
    }

    #[tokio::test]
    async fn an_unrelated_member_moves_to_an_incident_of_its_own() {
        use config::meta::alerts::incidents::{
            AlertKind, IncidentEventType, IncidentSeverity, KeyType,
        };
        use infra::table::{
            alert_incidents::{add_alert_to_incident, create, get},
            entity::alert_pair_verdicts,
            incident_membership as verdicts,
        };
        use o2_enterprise::enterprise::alerts::incident_membership as membership;

        const MINUTE: i64 = 60_000_000;
        let _db = crate::alerts::rca_runs::tests::db().await;
        crate::alerts::rca_runs::tests::rca_off();
        let org = format!("membership_{}", config::ider::uuid());
        let dims = serde_json::json!({"service": "api"});
        let incident = create(&org, "P3", dims, "Primary", MINUTE, None)
            .await
            .unwrap();
        let id = incident.id.clone();
        let firings = [
            ("opener", MINUTE),
            ("unrelated", 2 * MINUTE),
            ("unrelated", 3 * MINUTE),
        ];
        for (alert, at) in firings {
            add_alert_to_incident(&id, alert, alert, "internal", at, "t")
                .await
                .unwrap();
            let mut definition = Alert::default();
            definition.destinations = vec![format!("{alert}-dest")];
            let key = db::alerts::alert::cache_alert_key(&org, alert);
            let entry = (key, (Default::default(), definition));
            common::infra::config::ALERTS.write().await.extend([entry]);
        }
        // Until the verdict the joined alert is an ordinary member.
        let mut merged = collect_incident_destinations(&org, &id, &["base".to_string()]).await;
        merged.sort();
        assert_eq!(merged, ["base", "opener-dest", "unrelated-dest"]);

        // A remembered separation decides the check: the alert moves out with all its firings.
        let pair = alert_pair_verdicts::Model {
            org_id: org.clone(),
            alert_a: "opener".to_string(),
            alert_b: "unrelated".to_string(),
            verdict: verdicts::SEPARATE.to_string(),
            reason: "Different service.".to_string(),
            decided_by: "ai".to_string(),
            signal: None,
            expires_at: i64::MAX,
        };
        verdicts::put_pair(pair).await.unwrap();
        let Some(removal) = membership::check(&org, &id, "unrelated", Some("dt-1")).await else {
            panic!("a separated member moves out");
        };
        let new_id = removal.moved_to.clone();
        assert_ne!(new_id, id);
        // The join was muted by a downtime, so the move opens the alert's own incident muted.
        let opened = infra::table::alert_incidents::get_rw(&org, &new_id).await;
        let opened = opened.unwrap().unwrap();
        assert_eq!(opened.muted_by_downtime_id.as_deref(), Some("dt-1"));
        // A firing of an alert that is not a member un-mutes nothing.
        assert!(!unmute_for_firing(&org, &opened, None, "opener").await);
        let original = get(&org, &id).await.unwrap().unwrap();
        assert_eq!(original.alert_count, 1);
        let original_events = infra::table::incident_events::get(&org, &id).await.unwrap();
        assert!(original_events.is_empty(), "{original_events:?}");
        // A person sets the new incident's level before its setup runs; the setup keeps it.
        update_severity(&org, &new_id, "P1", "user").await.unwrap();
        after_member_removed(&org, &id, &removal, Some("dt-1")).await;
        let new_incident = infra::table::alert_incidents::get_rw(&org, &new_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (new_incident.status.as_str(), new_incident.severity.as_str()),
            ("open", "P1")
        );
        assert_eq!(new_incident.muted_by_downtime_id.as_deref(), Some("dt-1"));
        assert_eq!(new_incident.key_type, KeyType::AlertId.to_string());
        let events = infra::table::incident_events::get(&org, &new_id)
            .await
            .unwrap();
        let kinds: Vec<_> = events.iter().take(2).map(|e| &e.event_type).collect();
        assert!(
            matches!(
                kinds[..],
                [
                    IncidentEventType::SplitFrom { from_incident_id, .. },
                    IncidentEventType::Created
                ] if *from_incident_id == id
            ),
            "{kinds:?}"
        );
        let firings = infra::table::alert_incidents::get_incident_alerts_rw(&new_id)
            .await
            .unwrap();
        assert_eq!(
            firings
                .iter()
                .map(|f| f.alert_id.as_str())
                .collect::<Vec<_>>(),
            ["unrelated", "unrelated"],
            "every firing moved"
        );
        let subject = CorrelationSubject {
            id: "unrelated".to_string(),
            name: "unrelated".to_string(),
            org_id: org.clone(),
            kind: AlertKind::Internal,
            base_destinations: vec![],
            severity: Some(IncidentSeverity::P1),
            evaluated_severity: None,
            title_inputs: None,
            labels: None,
            case_title: None,
            siem_case_window: None,
            security_case: false,
            historical: false,
            case_activity: None,
            case_entity: None,
            incident_id: None,
            fence: None,
            entity_case: None,
            detection: None,
        };
        // A join's firing recorded or raised after the move names nothing in the original.
        let recorded = infra::table::incident_events::record_alert(
            &org,
            &id,
            "unrelated",
            "unrelated",
            4 * MINUTE,
        );
        assert_eq!(recorded.await.unwrap(), None);
        assert!(
            !escalate_severity(&org, &original, &subject, None)
                .await
                .unwrap()
        );
        let original = get(&org, &id).await.unwrap().unwrap();
        assert_eq!(original.severity, "P3");
        let original_events = infra::table::incident_events::get(&org, &id).await.unwrap();
        assert!(original_events.is_empty(), "{original_events:?}");
        // A page or workflow decided before the move but started after it does nothing here.
        let joined = IncidentCorrelationOutcome::NewAlertTypeJoined {
            incident_id: id.clone(),
            service_name: "api".to_string(),
        };
        assert!(moved_out_since_join(&org, &joined, false, "unrelated").await);
        assert!(!moved_out_since_join(&org, &joined, false, "opener").await);
        let run = |alert: &str| crate::workflows::WorkflowTrigger {
            trace_id: String::new(),
            source_id: id.clone(),
            trigger_type: db::workflows::WorkflowTriggerType::IncidentEvent,
            org_id: org.clone(),
            workflow_id: String::new(),
            metadata: HashMap::new(),
            run_id: String::new(),
            origin_cluster: config::get_cluster_name(),
            member_alert_id: Some(alert.to_string()),
        };
        assert!(!crate::workflows::trigger_still_applies(&run("unrelated")).await);
        assert!(crate::workflows::trigger_still_applies(&run("opener")).await);
        let next = find_or_create_incident(
            &org,
            &HashMap::new(),
            KeyType::AlertId,
            &subject,
            6 * MINUTE,
            "alert_id",
            "api",
            None,
            None,
        )
        .await
        .unwrap();
        // Its next firing outside the downtime rejoins it and un-mutes it, which opens it.
        assert!(
            matches!(
                &next.outcome,
                IncidentCorrelationOutcome::NewIncidentCreated { incident_id, .. }
                    if *incident_id == new_id
            ),
            "{:?}",
            next.outcome
        );
        let unmuted = infra::table::alert_incidents::get_rw(&org, &new_id).await;
        assert_eq!(unmuted.unwrap().unwrap().muted_by_downtime_id, None);

        // A recovery taken before the move left no episode pointer; it names the old incident.
        let recovery = serde_json::from_value(serde_json::json!({
            "org_id": org, "alert_id": "unrelated", "group_key": "", "episode_id": "e",
            "incident_id": id, "opened_at": MINUTE, "recovered_at": 7 * MINUTE,
            "emitted_at": 7 * MINUTE, "last_notified_level": null, "group_labels": null,
        }))
        .unwrap();
        // The follow's first turn loses its on-call step; the retry runs the steps again.
        let lost = LostOnce(new_id.clone(), std::sync::atomic::AtomicUsize::new(0));
        recover_alert_firing(&recovery, false, &lost).await.unwrap();
        assert_eq!(lost.1.load(std::sync::atomic::Ordering::SeqCst), 2);
        let after = infra::table::alert_incidents::get_rw(&org, &new_id).await;
        assert_eq!(after.unwrap().unwrap().status, "resolved");
    }

    #[tokio::test]
    async fn correlation_selection_continues_after_stale_projected_matches() {
        use infra::table::entity::alert_incidents;
        use sea_orm::{ActiveModelTrait, EntityTrait, Set};

        let same = serde_json::json!({"ns": "prod", "cluster": "a"});
        let incoming = serde_json::from_value(same.clone()).unwrap();
        let changes = [
            None,
            Some(("default", "resolved", false, same.clone())),
            Some(("other", "open", false, same.clone())),
            Some(("default", "open", true, same.clone())),
            Some(("default", "open", false, serde_json::json!({"ns": "dev"}))),
            Some((
                "default",
                "open",
                false,
                serde_json::json!({"ns": "prod", "db": "redis"}),
            )),
        ];
        for change in changes {
            let db = correlation_db().await;
            store_correlation_incident(&db, "older", 1, same.clone()).await;
            let newest = store_correlation_incident(&db, "newest", 2, same.clone()).await;
            let candidates = find_correlation_candidates_with(&db, "default", CaseFilter::All)
                .await
                .unwrap();
            if let Some((org, status, case, dimensions)) = change {
                let mut active: alert_incidents::ActiveModel = newest.into();
                active.org_id = Set(org.to_string());
                active.status = Set(status.to_string());
                active.security_case = Set(case);
                active.group_values = Set(dimensions);
                active.update(&db).await.unwrap();
            } else {
                alert_incidents::Entity::delete_by_id("newest")
                    .exec(&db)
                    .await
                    .unwrap();
            }
            let found = select_correlation_candidate(
                &db,
                "default",
                &incoming,
                ("a1", 1),
                candidates,
                crate::alerts::incidents::first_open::PairRead::Remembered,
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(found.id, "older");
        }
    }

    #[tokio::test]
    async fn correlation_selection_returns_current_compatible_dimensions() {
        use infra::table::entity::alert_incidents;
        use sea_orm::{ActiveModelTrait, Set};

        let db = correlation_db().await;
        let original = serde_json::json!({"ns": "prod", "cluster": "a", "pod": "p1"});
        let current = serde_json::json!({"ns": "prod"});
        let row = store_correlation_incident(&db, "newest", 1, original).await;
        let candidates = find_correlation_candidates_with(&db, "default", CaseFilter::All)
            .await
            .unwrap();
        let mut active: alert_incidents::ActiveModel = row.into();
        active.group_values = Set(current.clone());
        active.update(&db).await.unwrap();
        let incoming = HashMap::from([
            ("ns".to_string(), "prod".to_string()),
            ("cluster".to_string(), "a".to_string()),
        ]);
        let found = select_correlation_candidate(
            &db,
            "default",
            &incoming,
            ("a1", 1),
            candidates,
            crate::alerts::incidents::first_open::PairRead::Remembered,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(found.group_values, current);
    }

    #[tokio::test]
    async fn correlation_selection_propagates_selected_lookup_errors() {
        let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        let incoming = HashMap::from([("ns".to_string(), "prod".to_string())]);
        let candidates = vec![infra::table::alert_incidents::CorrelationCandidate {
            id: "selected".to_string(),
            group_values: serde_json::json!({"ns": "prod"}),
            first_alert_at: 1,
        }];
        assert!(matches!(
            select_correlation_candidate(
                &db,
                "default",
                &incoming,
                ("a1", 1),
                candidates,
                crate::alerts::incidents::first_open::PairRead::Remembered
            )
            .await,
            Err(infra::errors::Error::DbError(
                infra::errors::DbError::SeaORMError(_)
            ))
        ));
        assert!(
            select_correlation_candidate(
                &db,
                "default",
                &incoming,
                ("a1", 1),
                Vec::new(),
                crate::alerts::incidents::first_open::PairRead::Remembered
            )
            .await
            .unwrap()
            .is_none()
        );
    }

    #[test]
    fn a_firing_joins_as_a_member_or_by_dimensions_within_the_window() {
        const W: i64 = 60 * 60_000_000;
        // (member, stored dimensions empty, time since the incident's first alert, window, joins)
        for row in [
            (false, true, 0, W, false),
            (true, true, 0, W, true),
            (false, false, W, W, true),
            (false, false, W + 1, W, false),
            (true, false, W + 1, W, true),
            (false, false, 10 * W, 0, true),
            (false, true, 0, 0, false),
        ] {
            let (member, empty, late, window, joins) = row;
            assert_eq!(
                join_allowed(member, empty, 5 + late, 5, window),
                joins,
                "{row:?}"
            );
        }
    }

    #[test]
    fn firings_on_one_entity_share_a_case_lock() {
        let dims = |pairs: &[(&str, &str)]| -> HashMap<String, String> {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        let a = siem_case_lock("org", &dims(&[("security_host", "win-1")]));
        let b = siem_case_lock("org", &dims(&[("security_host", "win-1")]));
        assert!(std::ptr::eq(a, b));
        let both = siem_case_lock("org", &dims(&[("a", "1"), ("b", "2")]));
        let swapped = siem_case_lock("org", &dims(&[("b", "2"), ("a", "1")]));
        assert!(std::ptr::eq(both, swapped));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn an_incident_send_is_keyed_by_the_incident_id() {
        use config::meta::alerts::notification_kind::{NotificationEvent, NotificationKind};
        let mut ctx = crate::alerts::notifications::NotificationContext {
            episode_id: Some("alert-episode".into()),
            ..Default::default()
        };
        let notice = IncidentNotice {
            org_id: "default",
            incident_id: "inc_1",
            event: "severity_escalated",
            title: "High error rate",
            severity: "P1",
            service_name: "checkout",
            incident_url: "https://o2/web/incidents/inc_1",
        };
        apply_incident_to_context(&mut ctx, &notice);
        assert_eq!(ctx.kind, NotificationKind::Incident);
        assert_eq!(ctx.event, NotificationEvent::Firing);
        assert_eq!(ctx.episode_id.as_deref(), Some("inc_1"));
        assert_eq!(ctx.alert_url, "https://o2/web/incidents/inc_1");
        assert_eq!(ctx.alert_url_label, "Open incident");
        assert!(
            ctx.alert_detail_url.is_empty(),
            "no source alert, no object link"
        );
        let mut sourced = crate::alerts::notifications::NotificationContext {
            alert_id: "7Kx2".into(),
            alert_url: "https://o2/web/short/ab".into(),
            ..Default::default()
        };
        let notice = IncidentNotice {
            org_id: "acme",
            incident_id: "inc_1",
            event: "e",
            title: "t",
            severity: "P1",
            service_name: "s",
            incident_url: "u",
        };
        apply_incident_to_context(&mut sourced, &notice);
        let cfg = config::get_config();
        assert_eq!(
            sourced.alert_detail_url,
            crate::alerts::notifications::context::alert_detail_url(
                &cfg.common.web_url,
                &cfg.common.base_uri,
                "acme",
                "7Kx2"
            )
        );
        assert_eq!(
            incident_page_url("https://o2.acme.com", "/o2", "acme", "inc_1"),
            "https://o2.acme.com/o2/web/incidents/inc_1?org_identifier=acme"
        );
        let route =
            crate::alerts::notifications::notify::route(&pagerduty_resolved(), &ctx).unwrap();
        assert_eq!(route, crate::alerts::notifications::notify::Route::Render);
        // Strict D8: an incident sends no recovery today, so a platform hears nothing on resolve.
        ctx.event = NotificationEvent::Resolved;
        assert!(matches!(
            crate::alerts::notifications::notify::route(&pagerduty_resolved(), &ctx),
            Err(crate::alerts::notifications::notify::NotifyError::Skipped(
                _
            ))
        ));
    }

    #[cfg(feature = "enterprise")]
    fn pagerduty_resolved() -> crate::alerts::notifications::notify::Resolved {
        use crate::alerts::notifications::org_default::{
            EffectiveTemplate, TemplateSource, compiled_fallback,
        };
        let dest_type = config::meta::destinations::DestinationType::Http(
            config::meta::destinations::Endpoint {
                destination_type: Some("pagerduty".into()),
                url: "https://events.pagerduty.com/v2/enqueue".into(),
                ..Default::default()
            },
        );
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

    /// The incident path and the alert path page the same person about the same
    /// alert, so an unset priority has to mean the same thing on both. They used
    /// to differ — P2 here, P3 in `scheduler::handlers` — which made
    /// `creates_incident` a hidden severity switch.
    #[test]
    fn a_resolve_caused_by_a_muted_recovery_is_quiet() {
        assert!(
            status_change_is_muted(true, None),
            "an incident opened before the window"
        );
        assert!(status_change_is_muted(false, Some("dt-1")));
        assert!(!status_change_is_muted(false, None));
    }

    #[test]
    fn finding_dims_never_absorb_or_are_absorbed_by_an_alert() {
        use config::meta::alerts::incidents::DimensionRelationship;

        let ours = finding_dimensions("stream_silence", "logs", "checkout");
        assert_eq!(ours.len(), 3);
        assert_eq!(ours[FINDING_KIND_DIMENSION], "stream_silence");
        assert_eq!(ours[FINDING_STREAM_TYPE_DIMENSION], "logs");
        assert_eq!(ours[FINDING_STREAM_NAME_DIMENSION], "checkout");
        let alert = HashMap::from([("service".to_string(), "api".to_string())]);
        assert_eq!(
            DimensionRelationship::check(&ours, &alert),
            DimensionRelationship::PartialOverlap
        );
        assert_eq!(
            DimensionRelationship::check(&ours, &HashMap::new()),
            DimensionRelationship::PartialOverlap
        );
    }

    #[test]
    fn the_not_run_reason_names_what_is_off() {
        assert_eq!(rca_off_reason_for(false, true), Some(RCA_OFF_DISABLED));
        assert_eq!(rca_off_reason_for(false, false), Some(RCA_OFF_DISABLED));
        assert_eq!(
            rca_off_reason_for(true, false),
            Some(RCA_OFF_AI_UNAVAILABLE)
        );
        assert_eq!(rca_off_reason_for(true, true), None);
        let codes = [
            RCA_OFF_DISABLED,
            RCA_OFF_AI_UNAVAILABLE,
            RCA_OFF_QUOTA,
            RCA_OFF_COOLING_DOWN,
            RCA_OFF_START_FAILED,
        ];
        let distinct: std::collections::HashSet<_> = codes.iter().collect();
        assert_eq!(distinct.len(), codes.len());
        assert!(
            !codes.contains(&"l0_off"),
            "the team's L0 reason keeps its meaning"
        );
    }

    #[test]
    fn test_the_incident_path_uses_the_shared_default_priority() {
        assert_eq!(
            config::meta::oncall::DEFAULT_PAGING_PRIORITY,
            config::meta::alerts::priority::AlertPriority::P2,
            "the shared default must stay the louder of the two"
        );
    }

    /// B-29: a P1 alert must map to a P1 incident severity, not the eval_level
    /// default. This is the exact mapping `correlate_alert_to_incident` uses to
    /// pre-populate `CorrelationSubject.severity` for the internal alert path.
    #[test]
    fn test_alert_priority_maps_to_incident_severity() {
        use config::meta::alerts::{incidents::IncidentSeverity, priority::AlertPriority};

        let map = |p: AlertPriority| -> Option<IncidentSeverity> {
            o2_enterprise::enterprise::alerts::incidents::determine_severity(Some(p.as_str()))
                .parse()
                .ok()
        };

        assert_eq!(map(AlertPriority::P1), Some(IncidentSeverity::P1));
        assert_eq!(map(AlertPriority::P2), Some(IncidentSeverity::P2));
        assert_eq!(map(AlertPriority::P4), Some(IncidentSeverity::P4));

        // The two that reach the mapping's default arm, and so were the two it
        // could get wrong unnoticed. P5 mapped to P3 until 2026-08-24 — the
        // least urgent priority opening a more severe incident than P4 does.
        assert_eq!(map(AlertPriority::P3), Some(IncidentSeverity::P3));
        assert_eq!(map(AlertPriority::P5), Some(IncidentSeverity::P4));

        // Five priorities into four severities, and the ordering has to survive
        // the join: a less urgent alert must never open a more severe incident.
        let rank = |s: IncidentSeverity| match s {
            IncidentSeverity::P1 => 4,
            IncidentSeverity::P2 => 3,
            IncidentSeverity::P3 => 2,
            IncidentSeverity::P4 => 1,
        };
        let ranks: Vec<i32> = [
            AlertPriority::P1,
            AlertPriority::P2,
            AlertPriority::P3,
            AlertPriority::P4,
            AlertPriority::P5,
        ]
        .into_iter()
        .map(|p| rank(map(p).expect("every priority maps")))
        .collect();
        assert!(
            ranks.windows(2).all(|w| w[0] >= w[1]),
            "severity must not increase as priority falls: {ranks:?}"
        );
    }

    #[test]
    fn test_merge_dimensions_adds_new_keys() {
        let mut existing = HashMap::from([("ns".to_string(), "prod".to_string())]);
        let new = HashMap::from([("cluster".to_string(), "us-east".to_string())]);
        let changed = merge_dimensions(&mut existing, &new, "inc-1");
        assert!(changed);
        assert_eq!(existing["cluster"], "us-east");
    }

    #[test]
    fn test_merge_dimensions_no_change_same_values() {
        let mut existing = HashMap::from([("ns".to_string(), "prod".to_string())]);
        let new = HashMap::from([("ns".to_string(), "prod".to_string())]);
        let changed = merge_dimensions(&mut existing, &new, "inc-2");
        assert!(!changed);
        assert_eq!(existing.len(), 1);
    }

    #[test]
    fn test_merge_dimensions_conflict_keeps_existing() {
        let mut existing = HashMap::from([("region".to_string(), "us-east".to_string())]);
        let new = HashMap::from([("region".to_string(), "us-west".to_string())]);
        let changed = merge_dimensions(&mut existing, &new, "inc-3");
        assert!(!changed);
        assert_eq!(existing["region"], "us-east");
    }

    #[test]
    fn test_merge_dimensions_empty_new() {
        let mut existing = HashMap::from([("ns".to_string(), "prod".to_string())]);
        let changed = merge_dimensions(&mut existing, &HashMap::new(), "inc-4");
        assert!(!changed);
        assert_eq!(existing.len(), 1);
    }

    #[test]
    fn test_merge_correlation_results_sd_wins_over_semantic() {
        use config::meta::alerts::incidents::KeyType;
        let sd = ServiceDiscoveryResult {
            group_values: [("ns".to_string(), "prod".to_string())].into(),
            key_type: KeyType::Primary,
            service_name: "svc-a".to_string(),
            service_name_from_stream: false,
        };
        let sem = FilteredSemanticResult {
            group_values: [("region".to_string(), "us-east".to_string())].into(),
            key_type: KeyType::Secondary,
        };
        let (dims, key_type, reason) = merge_correlation_results(&Some(sd), &Some(sem));
        assert_eq!(dims.get("ns").map(|s| s.as_str()), Some("prod"));
        assert!(matches!(key_type, KeyType::Primary));
        assert_eq!(reason, "service_discovery");
    }

    #[test]
    fn test_merge_correlation_results_semantic_when_no_sd() {
        use config::meta::alerts::incidents::KeyType;
        let sem = FilteredSemanticResult {
            group_values: [("cluster".to_string(), "us-west".to_string())].into(),
            key_type: KeyType::Secondary,
        };
        let (dims, key_type, reason) = merge_correlation_results(&None, &Some(sem));
        assert_eq!(dims.get("cluster").map(|s| s.as_str()), Some("us-west"));
        assert!(matches!(key_type, KeyType::Secondary));
        assert_eq!(reason, "semantic_extraction");
    }

    #[test]
    fn test_merge_correlation_results_fallback_when_both_none() {
        use config::meta::alerts::incidents::KeyType;
        let (dims, key_type, reason) = merge_correlation_results(&None, &None);
        assert!(dims.is_empty());
        assert!(matches!(key_type, KeyType::AlertId));
        assert_eq!(reason, "alert_id_fallback");
    }

    #[tokio::test]
    async fn semantic_extraction_uses_the_settings_it_is_given() {
        use config::meta::correlation::IdentitySet;
        let identity = ServiceIdentityConfig {
            sets: vec![IdentitySet {
                id: "k8s".to_string(),
                label: "Kubernetes".to_string(),
                distinguish_by: vec!["k8s-namespace".to_string()],
            }],
            ..Default::default()
        };
        let groups = vec![
            FieldAlias::new("k8s-namespace", "Namespace", &["k8s_namespace_name"]),
            FieldAlias::new("service", "Service", &["service_name"]),
        ];
        let labels: HashMap<String, String> = [
            ("k8s_namespace_name".to_string(), "prod".to_string()),
            ("service_name".to_string(), "checkout".to_string()),
            ("host".to_string(), "node-1".to_string()),
        ]
        .into();

        let found = extract_filtered_semantic_dimensions("org-16560", &labels, &identity, &groups)
            .await
            .expect("the configured groups resolve");
        assert_eq!(
            found.group_values,
            HashMap::from([
                ("k8s-namespace".to_string(), "prod".to_string()),
                ("service".to_string(), "checkout".to_string()),
            ])
        );

        let opted_out = ServiceIdentityConfig {
            service_optional: true,
            ..Default::default()
        };
        assert!(
            extract_filtered_semantic_dimensions("org-16560", &labels, &opted_out, &groups)
                .await
                .is_none()
        );
    }

    /// Incidents, on-call routing and realtime mute all name a firing's service through this.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn service_discovery_names_the_firing_s_own_service() {
        use arrow_schema::{DataType, Field, Schema};
        use config::meta::{
            correlation::IdentitySet, service_streams::StreamInfo, stream::StreamType,
        };
        use o2_enterprise::enterprise::service_streams::{ServiceMetadata, cache};
        let org = "corr_backend_firing_service";
        let row = |namespace: &str, service: &str, pod: &str| {
            let mut row: ServiceMetadata = serde_json::from_value(serde_json::json!({
                "service_name": service,
                "streams": {},
                "last_seen": 0,
                "set_id": "k8s",
                "disambiguation": {"k8s-namespace": namespace},
                "all_dimensions": {"k8s-namespace": namespace, "service": service, "k8s-pod-name": pod},
                "field_name_mapping": {"service": "service_name"},
            }))
            .unwrap();
            row.add_stream(
                StreamType::Logs,
                StreamInfo::with_type("app_logs".to_string(), StreamType::Logs),
            );
            (format!("{namespace}/{service}"), row)
        };
        let rows = HashMap::from([
            row("prod", "alertmanager", "am-0"),
            row("prod", "checkout", "checkout-1"),
            row("monitoring", "kube-state-metrics", "ksm-0"),
            row("staging", "alertmanager", "am-1"),
            row("staging", "kube-state-metrics", "ksm-1"),
        ]);
        cache::update_services_cache(org, &rows).await;
        let fields = ["k8s_namespace_name", "k8s_pod_name", "service_name"]
            .map(|f| Field::new(f, DataType::Utf8, true));
        infra::schema::STREAM_SCHEMAS_LATEST.write().await.insert(
            format!("{org}/logs/app_logs"),
            infra::schema::SchemaCache::new(Schema::new(fields.to_vec())),
        );
        let identity = ServiceIdentityConfig {
            sets: vec![IdentitySet {
                id: "k8s".to_string(),
                label: "Kubernetes".to_string(),
                distinguish_by: vec!["k8s-namespace".to_string()],
            }],
            service_optional: true,
            ..Default::default()
        };
        let groups = vec![
            FieldAlias::new("service", "Service", &["service", "service_name"]),
            FieldAlias::new("k8s-namespace", "Namespace", &["k8s_namespace_name"]),
            FieldAlias::new("k8s-pod-name", "Pod", &["k8s_pod_name"]),
        ];
        let prod = ("k8s-namespace", "prod");
        let monitoring = ("k8s-namespace", "monitoring");
        let metric = "http_requests_total";
        for (case, labels, service, key) in [
            (
                "the firing's service, not the first at its location",
                vec![("k8s_namespace_name", "prod"), ("service_name", "checkout")],
                Some("checkout"),
                vec![prod, ("service", "checkout")],
            ),
            (
                "the pod names its service and stays out of the incident key",
                vec![
                    ("k8s_namespace_name", "prod"),
                    ("k8s_pod_name", "checkout-1"),
                ],
                Some("checkout"),
                vec![prod],
            ),
            (
                "a metric name is no service",
                vec![
                    ("k8s_namespace_name", "prod"),
                    (config::meta::promql::NAME_LABEL, metric),
                ],
                None,
                vec![prod],
            ),
            (
                "two services at the location and none named is no service",
                vec![("k8s_namespace_name", "prod")],
                None,
                vec![prod],
            ),
            (
                "a named service the location has no row for stays the service",
                vec![
                    ("k8s_namespace_name", "monitoring"),
                    ("service_name", "openobserve"),
                ],
                Some("openobserve"),
                vec![monitoring, ("service", "openobserve")],
            ),
            (
                "a named service beats a tie of two others",
                vec![
                    ("k8s_namespace_name", "staging"),
                    ("service_name", "checkout"),
                ],
                Some("checkout"),
                vec![("k8s-namespace", "staging"), ("service", "checkout")],
            ),
            (
                "none named and one row at the location is that row",
                vec![("k8s_namespace_name", "monitoring")],
                Some("kube-state-metrics"),
                vec![monitoring],
            ),
        ] {
            let labels: HashMap<String, String> = labels
                .into_iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            let found = query_service_discovery_key(org, &labels, &identity, &groups)
                .await
                .unwrap_or_else(|| panic!("{case}: no answer"));
            match service {
                Some(service) => assert_eq!(found.service_name, service, "{case}"),
                None => assert_eq!(found.service_name, "", "{case}"),
            }
            let key: HashMap<String, String> = key
                .into_iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            assert_eq!(found.group_values, key, "{case}");
        }
    }

    #[test]
    fn test_extract_service_name_from_sd_result() {
        use config::meta::alerts::incidents::KeyType;
        for (found, name) in [
            ("payment-service", "payment-service"),
            ("", UNKNOWN_SERVICE),
        ] {
            let sd = ServiceDiscoveryResult {
                group_values: HashMap::new(),
                key_type: KeyType::Primary,
                service_name: found.to_string(),
                service_name_from_stream: false,
            };
            let name_found = extract_service_name_parallel(&HashMap::new(), &[], &Some(sd));
            assert_eq!(name_found, name, "{found:?}");
        }
    }

    #[test]
    fn test_extract_service_name_from_labels_fallback() {
        use config::meta::promql::NAME_LABEL;
        let groups = [FieldAlias::new("service", "Service", &["svc_label"])];
        for (label, name) in [("svc_label", "billing"), (NAME_LABEL, UNKNOWN_SERVICE)] {
            let labels = HashMap::from([(label.to_string(), "billing".to_string())]);
            assert_eq!(
                extract_service_name_parallel(&labels, &groups, &None),
                name,
                "{label}"
            );
            // The service a firing names wins, so its correlation reads no span.
            #[cfg(feature = "enterprise")]
            assert_eq!(
                matches!(
                    firing_spans(&named_service(&labels, &groups)),
                    crate::service_identity::signals::record_services::Spans::Skip
                ),
                name != UNKNOWN_SERVICE,
                "{label}"
            );
        }
    }

    #[test]
    fn test_extract_service_name_defaults_to_unknown() {
        let name = extract_service_name_parallel(&HashMap::new(), &[], &None);
        assert_eq!(name, UNKNOWN_SERVICE);
    }

    /// The not-found value is a sentinel, and routing must never treat it as a
    /// service. It used to: an org whose registry answered nothing routed every
    /// unidentifiable alert on this literal, so all of them landed on whichever
    /// team owned the phantom name `unknown`.
    ///
    /// Two halves to the guard: `names_a_service` asks `is_some_and`, so no
    /// discovery answer means no service, and the comparison against
    /// `UNKNOWN_SERVICE` catches discovery answering and still finding nothing.
    #[test]
    fn test_the_not_found_service_never_becomes_a_routing_dimension() {
        let absent: Option<ServiceDiscoveryResult> = None;
        assert!(
            !absent
                .as_ref()
                .is_some_and(|sd| !sd.service_name_from_stream),
            "no discovery answer must not read as naming a service"
        );

        let from_stream = Some(ServiceDiscoveryResult {
            group_values: HashMap::new(),
            key_type: config::meta::alerts::incidents::KeyType::Primary,
            service_name: "app_logs".to_string(),
            service_name_from_stream: true,
        });
        assert!(
            !from_stream
                .as_ref()
                .is_some_and(|sd| !sd.service_name_from_stream),
            "a stream name is a table name, not a service"
        );

        assert_eq!(
            extract_service_name_parallel(&HashMap::new(), &[], &None),
            UNKNOWN_SERVICE,
            "the guard compares against this exact value, so the two must agree"
        );
    }

    fn incident(muted_by: Option<&str>) -> infra::table::entity::alert_incidents::Model {
        infra::table::entity::alert_incidents::Model {
            id: "inc-1".to_string(),
            org_id: "default".to_string(),
            number: None,
            status: "open".to_string(),
            severity: "P2".to_string(),
            group_values: serde_json::json!({}),
            key_type: "alert_id".to_string(),
            topology_context: None,
            first_alert_at: 1,
            last_alert_at: 1,
            resolved_at: None,
            alert_count: 1,
            title: None,
            assigned_to: None,
            acknowledged_by: None,
            acknowledged_at: None,
            created_at: 1,
            updated_at: 1,
            muted_by_downtime_id: muted_by.map(str::to_string),
            rca_run_id: None,
            rca_state: None,
            rca_started_at: None,
            rca_updated_at: None,
            rca_outcome: None,
            rca_confidence: None,
            rca_summary: None,
            rca_off_reason: None,
            security_case: false,
            historical: false,
            last_detection_at: None,
            incident_type_id: None,
            ..Default::default()
        }
    }

    #[test]
    fn incident_wire_fields_copy_stored_values_and_derive_phase() {
        use config::meta::alerts::recovery::transitions::Phase;
        use infra::table::entity::alert_incidents;

        for (status, mitigated_at, merged_into_id, phase) in [
            ("open", None, None, Phase::Open),
            ("acknowledged", Some(5), None, Phase::Mitigated),
            ("resolved", Some(5), None, Phase::Resolved),
            ("resolved", Some(5), Some("inc-2"), Phase::MergedAway),
        ] {
            let row = alert_incidents::Model {
                number: Some(7),
                status: status.to_string(),
                fix_applied_at: Some(2),
                fix_applied_by: Some("lead@example.com".to_string()),
                fix_attempt_id: Some("attempt-1".to_string()),
                not_recovering_at: Some(3),
                recovery_due_at: Some(4),
                mitigated_at,
                impact_headline: Some("Checkout down".to_string()),
                cause_line: Some("Payment overload".to_string()),
                security_case: true,
                merged_into_id: merged_into_id.map(str::to_string),
                ..incident(None)
            };

            let wire = model_to_incident_with_topology(row, None);
            assert_eq!(wire.number, Some(7));
            assert_eq!(wire.phase, phase);
            assert_eq!(wire.fix_applied_at, Some(2));
            assert_eq!(wire.fix_applied_by.as_deref(), Some("lead@example.com"));
            assert_eq!(wire.fix_attempt_id.as_deref(), Some("attempt-1"));
            assert_eq!(wire.not_recovering_at, Some(3));
            assert_eq!(wire.recovery_due_at, Some(4));
            assert_eq!(wire.mitigated_at, mitigated_at);
            assert_eq!(wire.impact_headline.as_deref(), Some("Checkout down"));
            assert_eq!(wire.cause_line.as_deref(), Some("Payment overload"));
            assert!(wire.security_case);
        }
    }

    #[tokio::test]
    async fn gaps_b1_service_and_text_search_page_through_each_new_sort() {
        use std::collections::HashSet;

        use infra::{
            db::get_orm_client_rw,
            table::{
                alert_incidents::{self, ListCursor, ListPageQuery, ListSort},
                entity::alert_incidents::ActiveModel,
            },
        };
        use sea_orm::{ActiveModelTrait, Set};
        use serde_json::json;

        if config::get_config().common.meta_store != "postgres"
            || !declare::tests::initialize_meta_store().await
        {
            return;
        }
        let org = config::ider::generate();
        let db = get_orm_client_rw().await;
        let mut expected = HashSet::new();
        for index in 0..9 {
            let service = if index == 7 { "edge" } else { "checkout" };
            let title = if index == 8 { "Latency" } else { "Pool errors" };
            let row = alert_incidents::create(
                &org,
                if index < 5 { "P1" } else { "P2" },
                json!({"service": service}),
                "AlertId",
                10 * (index / 2 + 1),
                Some(title.to_owned()),
            )
            .await
            .unwrap();
            if index < 7 {
                expected.insert(row.id.clone());
            }
            let mut edit: ActiveModel = row.into();
            edit.updated_at = Set(index / 2 + 1);
            edit.impact_start_at = Set((index % 2 == 0).then_some(10 * (index / 2 + 1)));
            if index == 3 || index == 4 {
                edit.assigned_to = Set(Some("ops@example.com".to_owned()));
            }
            if index == 5 || index == 6 {
                edit.status = Set("resolved".to_owned());
            }
            edit.update(db).await.unwrap();
        }

        for sort in ["updated_at", "impact_start_at", "needs_response"] {
            let mut query = ListPageQuery {
                sort: ListSort::parse(sort).unwrap(),
                limit: 2,
                ..Default::default()
            };
            let mut seen = HashSet::new();
            for page_index in 0..4 {
                let (rows, page) =
                    list_incidents_page(&org, &query, Some("checkout"), Some("pool"))
                        .await
                        .unwrap();
                assert_eq!(page.total, 7, "{sort}");
                assert_eq!(rows.len(), if page_index < 3 { 2 } else { 1 }, "{sort}");
                for row in rows {
                    assert!(seen.insert(row.id), "{sort} repeated an incident");
                }
                query.after = page
                    .next
                    .map(|cursor| ListCursor::decode(&cursor.encode()).unwrap());
                assert_eq!(query.after.is_some(), page_index < 3, "{sort}");
            }
            assert_eq!(seen, expected, "{sort}");
        }
    }

    #[tokio::test]
    async fn gaps_b1_list_and_detail_expose_only_the_live_declared_kind_and_impact_source() {
        use config::meta::alerts::incidents::ContextKind;
        use infra::{
            db::get_orm_client_rw,
            table::{
                alert_incidents::{self, ImpactSource},
                entity::incident_contexts::Model as ContextRow,
                incident_contexts,
            },
        };
        use sea_orm::TransactionTrait;
        use serde_json::json;

        if config::get_config().common.meta_store != "postgres"
            || !declare::tests::initialize_meta_store().await
        {
            return;
        }
        let org = config::ider::generate();
        let caller = "ops@example.com";
        let declared = alert_incidents::create(&org, "P2", json!({}), "AlertId", 1, None)
            .await
            .unwrap();
        let other = alert_incidents::create(&org, "P2", json!({}), "AlertId", 2, None)
            .await
            .unwrap();
        let txn = get_orm_client_rw().await.begin().await.unwrap();
        for (incident, role, kind, deleted_at) in [
            (&declared.id, "declared", "traces", Some(2)),
            (&declared.id, "declared", "panel", None),
            (&other.id, "declared", "metrics", Some(2)),
            (&other.id, "added", "logs", None),
        ] {
            assert!(
                incident_contexts::insert_in(
                    &txn,
                    ContextRow {
                        id: config::ider::generate(),
                        org_id: org.clone(),
                        incident_id: incident.clone(),
                        role: role.to_owned(),
                        kind: kind.to_owned(),
                        title: "Private context title".to_owned(),
                        note: None,
                        target: json!({"sql": "SELECT private_column"}).to_string(),
                        origin: "{}".to_owned(),
                        start_at: 1,
                        end_at: 2,
                        result_summary: None,
                        bytes: 0,
                        client_key: None,
                        created_by: caller.to_owned(),
                        deleted_at,
                        created_at: 1,
                        updated_at: 1,
                    },
                )
                .await
                .unwrap()
            );
        }
        txn.commit().await.unwrap();
        assert!(
            alert_incidents::set_impact_snapshot(
                &org,
                &declared.id,
                "Checkout unavailable",
                ImpactSource::Slo,
            )
            .await
            .unwrap()
        );

        let query = infra::table::alert_incidents::ListPageQuery {
            limit: 20,
            ..Default::default()
        };
        let (rows, _) = list_incidents_page(&org, &query, None, None).await.unwrap();
        let row = rows.iter().find(|row| row.id == declared.id).unwrap();
        assert_eq!(row.declared_from, Some(ContextKind::Panel));
        let wire = serde_json::to_value(row).unwrap();
        assert_eq!(wire["declared_from"], "panel");
        assert_eq!(wire["impact_source"], "slo");
        assert_eq!(wire["impact_headline"], "Checkout unavailable");
        let serialized = wire.to_string();
        assert!(!serialized.contains("Private context title"));
        assert!(!serialized.contains("private_column"));
        let row = rows.iter().find(|row| row.id == other.id).unwrap();
        let wire = serde_json::to_value(row).unwrap();
        assert!(wire.get("declared_from").is_none());
        assert!(wire.get("impact_source").is_none());

        let detail = get_incident_with_alerts(&org, &declared.id, caller)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(detail.incident.declared_from, Some(ContextKind::Panel));
        assert_eq!(detail.incident.impact_source.as_deref(), Some("slo"));
    }

    #[test]
    fn a_muted_firing_escalates_nothing_and_the_unmuting_firing_does() {
        use config::meta::alerts::{incidents::IncidentSeverity, level::AlertLevel};
        let mut opened_at_p3 = incident(Some("dt-1"));
        opened_at_p3.severity = "P3".to_string();
        assert!(firing_is_muted(Some("dt-1"), &opened_at_p3, false));
        assert!(firing_is_muted(None, &opened_at_p3, false));
        assert!(!firing_is_muted(None, &opened_at_p3, true));
        assert!(firing_is_muted(Some("dt-1"), &incident(None), false));
        assert!(!firing_is_muted(None, &incident(None), false));
        assert_eq!(
            escalated_severity(&opened_at_p3.severity, None, Some(AlertLevel::Critical)),
            Some((IncidentSeverity::P3, IncidentSeverity::P2)),
            "the opened message after the window carries P2"
        );
        assert_eq!(
            escalated_severity("P3", None, Some(AlertLevel::Warning)),
            None
        );
        assert_eq!(
            escalated_severity("P2", Some(IncidentSeverity::P1), Some(AlertLevel::Warning)),
            Some((IncidentSeverity::P2, IncidentSeverity::P1))
        );
        assert_eq!(escalated_severity("P2", None, None), None);
    }

    #[test]
    fn a_suppressed_firing_never_unmutes_and_names_the_downtime_that_mutes_it_now() {
        assert_eq!(
            mute_change(Some("dt-2"), Some("dt-1")),
            MuteChange::Retarget {
                from: "dt-1",
                to: "dt-2"
            }
        );
        assert_eq!(mute_change(Some("dt-1"), Some("dt-1")), MuteChange::Keep);
        assert_eq!(mute_change(Some("dt-1"), None), MuteChange::Keep);
        assert_eq!(mute_change(None, Some("dt-1")), MuteChange::Unmute("dt-1"));
        assert_eq!(mute_change(None, None), MuteChange::Keep);
    }

    fn oncall_record(
        incident_id: &str,
        state: config::meta::oncall::ResponseState,
    ) -> config::meta::oncall::Response {
        use config::meta::oncall::{ResponderRole, Response, SubjectRef, SubjectType};
        Response {
            id: format!("resp_{incident_id}"),
            org_id: "acme".into(),
            subject: SubjectRef::new(SubjectType::Alert, "al_1", 1),
            team_id: Some("team_1".into()),
            title: None,
            cause: None,
            cause_note: None,
            snoozed_until: None,
            ladder_anchor: None,
            ladder_run: None,
            priority: 2,
            responder_role: ResponderRole::Owner,
            exhausted_at: None,
            origin_response_id: None,
            state,
            opened_at: 0,
            acked_by: None,
            acked_at: None,
            closed_at: None,
            incident_id: Some(incident_id.into()),
            updated_at: 0,
        }
    }

    #[test]
    fn only_a_resolved_incident_with_an_open_record_is_recovered_after_the_window() {
        use config::meta::oncall::ResponseState;
        let record = |state| oncall_record("inc_1", state);
        assert!(holds_open_record(&[record(ResponseState::Triggered)]));
        assert!(holds_open_record(&[
            record(ResponseState::Resolved),
            record(ResponseState::Acknowledged)
        ]));
        assert!(!holds_open_record(&[record(ResponseState::Resolved)]));
        assert!(!holds_open_record(&[]));
    }

    #[test]
    fn a_resolve_reads_the_mute_only_with_downtimes_on() {
        assert!(reads_mute_before("resolved", true));
        assert!(
            !reads_mute_before("resolved", false),
            "no extra get with the flag off"
        );
        assert!(!reads_mute_before("acknowledged", true));
        assert!(!reads_mute_before("open", true));
    }

    #[tokio::test]
    async fn a_failed_join_leaves_the_mute_so_the_next_firing_still_reopens() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let muted = AtomicBool::new(true);
        let failed = join_then_unmute(
            async { Err::<bool, _>(infra::errors::Error::Message("db down".to_string())) },
            async |_: &bool| muted.swap(false, Ordering::SeqCst),
        )
        .await;
        assert!(failed.is_err());
        assert!(
            muted.load(Ordering::SeqCst),
            "the mute stays for the next firing"
        );
        let (_, reopened) = join_then_unmute(async { Ok(false) }, async |_: &bool| {
            muted.swap(false, Ordering::SeqCst)
        })
        .await
        .unwrap();
        assert!(
            reopened,
            "the next firing reopens, so it yields NewIncidentCreated"
        );
        assert!(!muted.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn an_incident_that_is_not_muted_has_nothing_to_unmute() {
        assert!(!unmute_for_firing("default", &incident(None), None, "a").await);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn an_unmuted_incident_with_a_manual_run_still_decides_l0() {
        let mut manual = incident(None);
        manual.rca_run_id = Some("run_manual".to_string());
        assert!(l0_undecided(&manual));
        manual.rca_off_reason = Some("l0_off".to_string());
        assert!(!l0_undecided(&manual));
    }

    #[tokio::test]
    async fn a_muted_auto_resolve_whose_event_append_fails_still_clears_the_mute() {
        use infra::table::entity::alert_incidents;
        use sea_orm::{ActiveModelTrait, ConnectionTrait, Database, EntityTrait, Schema};

        // Only the incidents table exists, so both event appends fail.
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(alert_incidents::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        let row: alert_incidents::ActiveModel = incident(Some("dt-1")).into();
        alert_incidents::Entity::insert(row.reset_all())
            .exec(&db)
            .await
            .unwrap();

        let recorded = record_muted_auto_resolve(&db, "default", "inc-1", "dt-1").await;
        assert!(recorded.is_err());
        let stored = alert_incidents::Entity::find_by_id("inc-1".to_string())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.muted_by_downtime_id, None);
    }

    #[tokio::test]
    async fn a_newer_open_incident_does_not_hide_the_page_a_muted_resolve_left_open() {
        use config::meta::oncall::ResponseState;
        use infra::table::entity::{alert_incident_alerts, alert_incidents};
        use sea_orm::{ActiveModelTrait, ConnectionTrait, Database, EntityTrait, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for table in [
            schema.create_table_from_entity(alert_incidents::Entity),
            schema.create_table_from_entity(alert_incident_alerts::Entity),
        ] {
            db.execute(backend.build(&table)).await.unwrap();
        }
        // I1 resolved quietly under the ended window; the Firing run after it opened I2.
        for (id, status, fired_at) in [("i1", "resolved", 1), ("i2", "open", 2)] {
            let mut model = incident(None);
            model.id = id.to_string();
            model.status = status.to_string();
            model.resolved_at = (status == "resolved").then_some(10);
            let row: alert_incidents::ActiveModel = model.into();
            alert_incidents::Entity::insert(row.reset_all())
                .exec(&db)
                .await
                .unwrap();
            let link = alert_incident_alerts::Model {
                incident_id: id.to_string(),
                alert_id: "a1".to_string(),
                alert_fired_at: fired_at,
                alert_name: "a1".to_string(),
                alert_kind: "alert".to_string(),
                correlation_reason: None,
                created_at: fired_at,
                resolved_at: None,
                labels: None,
                severity: None,
            };
            let link: alert_incident_alerts::ActiveModel = link.into();
            alert_incident_alerts::Entity::insert(link.reset_all())
                .exec(&db)
                .await
                .unwrap();
        }
        let resolved = infra::table::alert_incidents::resolved_incidents_for_alert_with(
            &db,
            "default",
            "a1",
            MUTED_RESOLVES_SCANNED,
        )
        .await
        .unwrap();
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].0, "i1");
        assert_eq!(resolved[0].1.resolved_at, Some(10));

        let records = HashMap::from([
            (
                "i1".to_string(),
                vec![oncall_record("i1", ResponseState::Triggered)],
            ),
            (
                "i2".to_string(),
                vec![oncall_record("i2", ResponseState::Triggered)],
            ),
        ]);
        assert_eq!(
            left_open(&resolved, &records),
            [("i1", &resolved[0].1)],
            "I1's page is closed; the live I2 keeps its own"
        );
        let closed = HashMap::from([(
            "i1".to_string(),
            vec![oncall_record("i1", ResponseState::Resolved)],
        )]);
        assert!(left_open(&resolved, &closed).is_empty());
    }

    #[tokio::test]
    async fn a_failed_severity_raise_after_the_unmute_still_sends_the_opened_page() {
        let mut paged = 0;
        let outcome = escalate_then_reopen(
            "default",
            "inc-1",
            async { Err(anyhow::anyhow!("db down")) },
            async {
                paged += 1;
                IncidentCorrelationOutcome::NewIncidentCreated {
                    incident_id: "inc-1".to_string(),
                    service_name: "payments".to_string(),
                }
            },
        )
        .await;
        assert!(matches!(
            outcome,
            IncidentCorrelationOutcome::NewIncidentCreated { ref incident_id, .. }
                if incident_id == "inc-1"
        ));
        assert_eq!(paged, 1, "the delayed opened message goes out once");
    }

    /// A run whose RCA setting went off after the start ends `failed`, not `running`.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_run_started_while_rca_is_off_ends_rca_disabled() {
        use config::meta::alerts::rca_runs::{RunState, RunTrigger};

        use crate::alerts::rca_runs::tests::{
            db, failures, new_incident, rca_off, start, stored, timeline,
        };

        let _db = db().await;
        rca_off();
        let cfg = o2_enterprise::enterprise::common::config::get_config();
        assert!(
            !(cfg.incidents.enabled && cfg.incidents.rca_enabled),
            "rca_off() turned RCA off"
        );
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;

        trigger_rca_for_incident(
            org.clone(),
            inc.clone(),
            run_id.clone(),
            RcaLaunch {
                trigger: RunTrigger::Manual,
                user_email: "a.rao@acme.io".to_string(),
                build_on_previous: false,
                usage_permit: None,
                guidance: None,
                resume: None,
            },
        )
        .await
        .unwrap();

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.unwrap().code, "rca_disabled");
        assert_eq!(failures(&timeline(&org, &inc).await).len(), 1);
    }

    /// A seed of `source_run` over `three_steps`, as `prepare_resume` makes it.
    #[cfg(feature = "enterprise")]
    fn resume_seed(org_id: &str, source_run: &str) -> super::super::rca_resume::ResumeSeed {
        use config::meta::alerts::rca_runs::RunMode;
        use infra::table::ai_chat_sessions::STATUS_ACTIVE;

        use crate::{
            ai_chat::fork::{plan_resume, tests::three_steps},
            alerts::rca_resume::{ResumeSeed, ResumeStep, tests::session_row},
        };

        let events = three_steps();
        let plan = plan_resume(&events).unwrap();
        ResumeSeed {
            source_run_id: source_run.to_string(),
            source_session: session_row(org_id, &format!("ses-{source_run}"), 17, STATUS_ACTIVE),
            prefix: events[..=plan.cut_seq as usize].to_vec(),
            cut_seq: plan.cut_seq,
            reused_steps: plan.reused_steps,
            from_step: ResumeStep {
                index: plan.from_step.index,
                stage: plan.from_step.stage.unwrap_or_default().to_string(),
                title: plan.from_step.title,
            },
            mode: RunMode::BuildOnPrevious,
            latest_run_id: source_run.to_string(),
        }
    }

    /// A resumed run copies the source's session, and the run and its continuation stay on the
    /// fork.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_resumed_run_goes_on_from_the_fork_with_the_copied_counts() {
        use std::time::Duration;

        use config::meta::alerts::rca_runs::{RunMode, RunState, RunTrigger};
        use o2_enterprise::enterprise::ai::chat::batcher::DurableEvent;
        use serde_json::json;

        use crate::{
            ai_chat::{fork::RunFork, rca_thread::project_rca_thread},
            alerts::{
                rca_runs::{
                    RunSubject, StartOutcome, StartRun, start_run,
                    tests::{db, incident_start, new_incident, start, stored},
                },
                rca_turn::{RcaTurnRun, start_forked_rca_turn, turn_run_of},
            },
        };

        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let source_run = start(&org, &inc, RunTrigger::Manual).await;
        crate::alerts::rca_runs::fail_run(
            &org,
            &source_run,
            RunTrigger::Manual,
            "timeout",
            "stopped",
            None,
        )
        .await
        .unwrap();
        let seed = resume_seed(&org, &source_run);
        let start_resume = StartRun {
            mode: seed.mode,
            context_used: Some(json!({ "resumed_from": seed.resumed_from() })),
            ..incident_start(&org, &inc, RunTrigger::Resume)
        };
        let StartOutcome::Started { run_id } = start_run(start_resume).await.unwrap() else {
            panic!("the resume did not start");
        };

        // A copy that fails is the launch's error and changes nothing on the run.
        let failed = fork_for_resume(
            &org,
            &run_id,
            seed.clone(),
            async |_: &str,
                   _: &infra::table::ai_chat_sessions::Model,
                   _: Vec<DurableEvent>,
                   _: &str| {
                Err::<RunFork, _>(anyhow::anyhow!("the stream refused the batch"))
            },
        )
        .await;
        assert!(failed.is_err());
        let raw = infra::table::rca_runs::get_rw(&org, &run_id)
            .await
            .unwrap()
            .unwrap();
        assert!(!infra::table::rca_fence::read_history(&raw));
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Running);
        assert_eq!(run.session_id, None);
        assert_eq!(
            run.context_used,
            Some(json!({"resumed_from": seed.resumed_from()}))
        );

        let fork_session = "0195a1b2-c3d4-7e5f-8a9b-f0e4ed000001".to_string();
        let copied = seed.prefix.clone();
        let (mode, fork) = fork_for_resume(
            &org,
            &run_id,
            seed.clone(),
            async |org_id: &str,
                   source: &infra::table::ai_chat_sessions::Model,
                   prefix: Vec<DurableEvent>,
                   from_run: &str| {
                assert_eq!(org_id, org);
                assert_eq!(source.session_id, format!("ses-{source_run}"));
                assert_eq!(prefix, copied);
                assert_eq!(from_run, source_run);
                Ok(RunFork {
                    session_id: fork_session.clone(),
                    last_seq: seed.cut_seq,
                })
            },
        )
        .await
        .unwrap();
        assert_eq!(mode, RunMode::BuildOnPrevious);
        assert_eq!(fork.session_id, fork_session);

        // No agent here: the turn stops at its credentials; its earlier run writes are under test.
        let turn = RcaTurnRun {
            org_id: org.clone(),
            run_id: run_id.clone(),
            subject: RunSubject::Incident(inc.clone()),
            trigger: RunTrigger::Resume,
            mode,
            context: json!({}),
            session_id: None,
        };
        let started =
            tokio::time::timeout(Duration::from_secs(60), start_forked_rca_turn(turn, fork))
                .await
                .expect("the start ends");
        assert!(started.is_err());

        let run = stored(&org, &run_id).await;
        assert_eq!(run.session_id.as_deref(), Some(fork_session.as_str()));
        assert_eq!(run.mode, RunMode::BuildOnPrevious);
        let used = run.context_used.unwrap();
        assert!(used.get("history_read").is_none() && used.get("history_injected").is_none());
        assert_eq!(used["resumed_from"], seed.resumed_from());
        assert!(
            used.get("toolsets").is_some(),
            "the first turn's context_used, the lineage kept in it: {used}"
        );
        let reused = project_rca_thread(&seed.prefix, &[], false, false).stats;
        assert_eq!(reused.steps, 2);
        let stats = run.stats.unwrap();
        assert_eq!(
            (stats.steps, stats.tool_calls),
            (Some(reused.steps), Some(reused.tool_calls)),
            "the live counts start from the copied steps"
        );
        assert_eq!(
            stats.tokens,
            Some(json!({"input": 3_000, "output": 600, "reasoning": 50, "cache_read": 400}))
        );
        assert_eq!(run.stage.as_deref(), Some("metrics"));
        assert_eq!(run.stage_index, Some(6));

        let row = infra::table::rca_runs::get_rw(&org, &run_id)
            .await
            .unwrap()
            .unwrap();
        assert!(infra::table::rca_fence::read_history(&row));
        let next = turn_run_of(&row).await.unwrap();
        assert_eq!(next.session_id.as_deref(), Some(fork_session.as_str()));
        assert_eq!(
            (next.trigger, next.mode),
            (RunTrigger::Resume, RunMode::BuildOnPrevious)
        );
    }

    /// A resume launch ends on the same guards as any run, before anything is copied.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_resume_refused_by_a_guard_copies_nothing() {
        use std::time::Duration;

        use config::meta::alerts::rca_runs::{RunState, RunTrigger};
        use infra::table::entity::ai_chat_sessions as session_rows;
        use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

        use crate::alerts::rca_runs::{
            StartOutcome, StartRun, start_run,
            tests::{db, incident_start, new_incident, rca_off, start, stored},
        };

        let _db = db().await;
        rca_off();
        let (org, inc) = new_incident(None).await;
        let source_run = start(&org, &inc, RunTrigger::Manual).await;
        crate::alerts::rca_runs::fail_run(
            &org,
            &source_run,
            RunTrigger::Manual,
            "timeout",
            "stopped",
            None,
        )
        .await
        .unwrap();
        let seed = resume_seed(&org, &source_run);
        let start_resume = StartRun {
            context_used: Some(serde_json::json!({ "resumed_from": seed.resumed_from() })),
            ..incident_start(&org, &inc, RunTrigger::Resume)
        };
        let StartOutcome::Started { run_id } = start_run(start_resume).await.unwrap() else {
            panic!("the resume did not start");
        };

        tokio::time::timeout(
            Duration::from_secs(60),
            trigger_rca_for_incident(
                org.clone(),
                inc.clone(),
                run_id.clone(),
                RcaLaunch {
                    trigger: RunTrigger::Resume,
                    user_email: "a.rao@acme.io".to_string(),
                    build_on_previous: false,
                    usage_permit: None,
                    guidance: None,
                    resume: Some(seed.clone()),
                },
            ),
        )
        .await
        .expect("the launch ends")
        .unwrap();

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.unwrap().code, "rca_disabled");
        assert_eq!(run.session_id, None);
        assert_eq!(
            run.context_used.unwrap()["resumed_from"],
            seed.resumed_from()
        );
        let sessions = session_rows::Entity::find()
            .filter(session_rows::Column::OrgId.eq(&org))
            .all(infra::db::get_orm_client_rw().await)
            .await
            .unwrap();
        assert!(sessions.is_empty(), "no copy was made");
    }

    /// A stale live run can be cancelled; the user is recorded.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_stale_run_on_another_node_is_cancelled_by_the_user() {
        use config::meta::alerts::{
            incidents::IncidentEventType,
            rca_runs::{RunState, RunTrigger},
        };

        use crate::alerts::rca_runs::tests::{
            age, db, incident_row, new_incident, start, stored, timeline,
        };

        let _db = db().await;
        let timeout = o2_enterprise::enterprise::common::config::get_config()
            .incidents
            .rca_timeout_secs;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        age(&org, &inc, &run_id, timeout as i64 + 121).await;

        let cancelled = crate::alerts::rca_turn::cancel_rca_run(&org, &inc, "a.rao@acme.io")
            .await
            .unwrap()
            .expect("a stale running run is cancellable");

        assert_eq!(cancelled, run_id);
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Cancelled);
        assert_eq!(run.cancelled_by.as_deref(), Some("a.rao@acme.io"));
        let row = incident_row(&org, &inc).await;
        assert_eq!(row.rca_state.as_deref(), Some("cancelled"));
        assert_eq!(
            infra::table::rca_runs::decode::<serde_json::Value>(row.rca_summary.as_deref())
                .unwrap()["cancelled_by"]
                .as_str(),
            Some("a.rao@acme.io")
        );
        let cancels: Vec<_> = timeline(&org, &inc)
            .await
            .into_iter()
            .filter_map(|e| match e {
                IncidentEventType::AIAnalysisCancelled { user_id } => Some(user_id),
                _ => None,
            })
            .collect();
        assert_eq!(cancels, [Some("a.rao@acme.io".to_string())]);
    }

    /// With no live run there is nothing to cancel.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_cancel_of_an_ended_or_absent_run_returns_none() {
        use config::meta::alerts::rca_runs::{RunState, RunTrigger};
        use infra::table::rca_runs::RunUpdate;

        use crate::alerts::{
            rca_runs::{
                complete_run,
                tests::{db, new_incident, start, stored},
            },
            rca_turn::cancel_rca_run,
        };

        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        assert_eq!(
            cancel_rca_run(&org, &inc, "a.rao@acme.io").await.unwrap(),
            None
        );
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        assert!(
            complete_run(&org, &run_id, "report", RunUpdate::default())
                .await
                .unwrap()
        );

        assert_eq!(
            cancel_rca_run(&org, &inc, "a.rao@acme.io").await.unwrap(),
            None
        );
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(run.cancelled_by, None);
    }

    /// Each listed incident carries its run summary, or `rca: null` when never analyzed.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_list_carries_each_incidents_run_summary() {
        use config::meta::alerts::rca_runs::{ReportFormat, RunState, RunTrigger};

        use crate::alerts::rca_runs::{
            rca_detail,
            tests::{
                add_incident, completed_at, db, incident_row, new_incident, pre_run_topology, start,
            },
        };

        let _db = db().await;
        let (org, analyzed) = new_incident(None).await;
        let run_id = start(&org, &analyzed, RunTrigger::AutoNewIncident).await;
        let never = add_incident(&org, None).await;
        // Reports from before runs existed: dated by the archive, else by the Complete event.
        let archived = add_incident(&org, Some(pre_run_topology())).await;
        let single = add_incident(
            &org,
            Some(serde_json::json!({"nodes": [], "edges": [], "suggested_root_cause": "r"})),
        )
        .await;
        completed_at(&org, &single, 150).await;
        let rerun = add_incident(&org, Some(pre_run_topology())).await;
        let rerun_id = start(&org, &rerun, RunTrigger::Manual).await;
        infra::table::rca_runs::backfill_v1_pointers_for_tests()
            .await
            .unwrap();

        let (incidents, total) = list_incidents(&org, None, 50, 0).await.unwrap();

        assert_eq!(total, 5);
        let by_id = |id: &str| incidents.iter().find(|i| i.id == id).unwrap();
        let rca = by_id(&analyzed).rca.as_ref().unwrap();
        assert_eq!(rca.run_id, run_id);
        assert_eq!(rca.state, RunState::Running);
        assert!(!rca.stale);
        assert!(rca.detail.is_none(), "the list adds no join");
        assert!(by_id(&never).rca.is_none());
        let v1 = |id: &str| {
            let rca = by_id(id).rca.as_ref().expect("a pre-run report shows");
            (
                rca.run_id.as_str(),
                rca.report_format,
                rca.state,
                rca.outcome.as_deref(),
                rca.updated_at,
            )
        };
        let (format, state) = (ReportFormat::V1, RunState::Completed);
        assert_eq!(v1(&archived), ("v1-0", format, state, None, 200));
        assert_eq!(v1(&single), ("v1-0", format, state, None, 150));
        let rca = by_id(&rerun).rca.as_ref().unwrap();
        assert_eq!(
            (rca.run_id.as_str(), rca.report_format),
            (rerun_id.as_str(), ReportFormat::V2),
            "a run replaces the pre-run report"
        );
        for id in [&archived, &single] {
            let listed = by_id(id).rca.as_ref().unwrap();
            let mut detail = rca_detail(&org, &incident_row(&org, id).await)
                .await
                .unwrap()
                .unwrap();
            let fields = detail.detail.take().unwrap();
            assert_eq!(&detail, listed, "the detail summary is the list summary");
            assert_eq!(fields.history[0].started_at, listed.updated_at);
        }

        let json = serde_json::to_value(&incidents).unwrap();
        let json_of = |id: &str| {
            json.as_array()
                .unwrap()
                .iter()
                .find(|i| i["id"] == id)
                .unwrap()
                .clone()
        };
        assert_eq!(json_of(&analyzed)["rca"]["state"], "running");
        assert!(json_of(&analyzed)["rca"].get("current_run").is_none());
        assert!(json_of(&never)["rca"].is_null());
        assert!(json_of(&never).as_object().unwrap().contains_key("rca"));
        assert_eq!(json_of(&archived)["rca"]["report_format"], "v1");
    }

    #[cfg(feature = "enterprise")]
    fn joining_subject(
        id: &str,
        severity: config::meta::alerts::incidents::IncidentSeverity,
        detection: &str,
        entity_case: Option<String>,
        at: i64,
    ) -> CorrelationSubject<'static> {
        use o2_enterprise::enterprise::security::cases;
        CorrelationSubject {
            id: id.to_string(),
            name: format!("{id}_rule"),
            org_id: String::new(),
            kind: AlertKind::Internal,
            base_destinations: Vec::new(),
            severity: Some(severity),
            evaluated_severity: None,
            title_inputs: None,
            labels: None,
            case_title: None,
            siem_case_window: Some(7_200_000_000),
            security_case: true,
            historical: false,
            case_activity: Some(infra::table::alert_incidents::CaseActivity {
                first_event_at: at,
                last_event_at: at,
                historical: false,
            }),
            case_entity: cases::entity_from("ip", "185.220.101.47"),
            incident_id: None,
            fence: None,
            entity_case,
            detection: Some(CaseDetection {
                key: detection.to_string(),
                rule: "Entra ID Password Spray".to_string(),
                level: "high".to_string(),
            }),
        }
    }

    /// A new detection on a worked case is flagged unread, raises it and is named on the timeline.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn another_detection_joining_a_worked_case_flags_it_and_raises_it() {
        use config::meta::alerts::incidents::{IncidentEventType, IncidentSeverity, KeyType};
        use infra::table::alert_incidents::{
            CaseActivity, acknowledge, create_security_case, get_rw,
        };

        use crate::alerts::rca_runs::tests::db;

        const HOUR: i64 = 3_600_000_000;
        let _db = db().await;
        let org = format!("case_join_{}", config::ider::uuid());
        let dims = serde_json::json!({"security_ip": "185.220.101.47", "security_detection": "sigma:sqli"});
        let case = create_security_case(
            &org,
            "P2",
            dims.clone(),
            "primary",
            CaseActivity {
                first_event_at: 10 * HOUR,
                last_event_at: 10 * HOUR,
                historical: false,
            },
            Some("SQL injection on 185.220.101.47".to_string()),
            None,
        )
        .await
        .unwrap();
        acknowledge(&org, &case.id, "analyst@acme.io")
            .await
            .unwrap();
        let group: HashMap<String, String> = serde_json::from_value(serde_json::json!({
            "security_ip": "185.220.101.47", "security_detection": "sigma:spray"
        }))
        .unwrap();

        let spray = joining_subject(
            "spray",
            IncidentSeverity::P1,
            "sigma:spray",
            Some(case.id.clone()),
            10 * HOUR,
        );
        let joined = find_or_create_incident(
            &org,
            &group,
            KeyType::Primary,
            &spray,
            10 * HOUR,
            "entity",
            "",
            None,
            None,
        )
        .await
        .unwrap();
        assert!(
            matches!(
                joined.outcome,
                IncidentCorrelationOutcome::SeverityEscalated { .. }
            ),
            "the escalation outcome sends the case's update notification"
        );
        let stored = get_rw(&org, &case.id).await.unwrap().unwrap();
        assert_eq!(stored.severity, "P1");
        let flagged = stored
            .last_detection_at
            .expect("a worked case is flagged unread");
        let events = infra::table::incident_events::get(&org, &case.id)
            .await
            .unwrap();
        let joined_events: Vec<_> = events
            .iter()
            .filter_map(|e| match &e.event_type {
                IncidentEventType::DetectionJoined {
                    rule,
                    level,
                    from_severity,
                    to_severity,
                    ..
                } => Some((rule.clone(), level.clone(), *from_severity, *to_severity)),
                _ => None,
            })
            .collect();
        assert_eq!(
            joined_events,
            vec![(
                "Entra ID Password Spray".to_string(),
                "high".to_string(),
                Some(IncidentSeverity::P2),
                Some(IncidentSeverity::P1)
            )]
        );

        let again = find_or_create_incident(
            &org,
            &group,
            KeyType::Primary,
            &spray,
            11 * HOUR,
            "entity",
            "",
            None,
            None,
        )
        .await
        .unwrap();
        assert!(matches!(
            again.outcome,
            IncidentCorrelationOutcome::ExistingAlertRepeated { .. }
        ));
        let stored = get_rw(&org, &case.id).await.unwrap().unwrap();
        assert_eq!(
            stored.last_detection_at,
            Some(flagged),
            "a repeat is not news"
        );

        let own = joining_subject(
            "sqli-waf",
            IncidentSeverity::P2,
            "sigma:sqli",
            Some(case.id.clone()),
            10 * HOUR,
        );
        let outcome = find_or_create_incident(
            &org,
            &group,
            KeyType::Primary,
            &own,
            12 * HOUR,
            "entity",
            "",
            None,
            None,
        )
        .await
        .unwrap();
        assert!(matches!(
            outcome.outcome,
            IncidentCorrelationOutcome::NewAlertTypeJoined { .. }
        ));
        let events = infra::table::incident_events::get(&org, &case.id)
            .await
            .unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e.event_type, IncidentEventType::DetectionJoined { .. }))
                .count(),
            1,
            "the case's own rule on another stream is not a new detection"
        );
        let _ = dims;
    }

    /// An untouched case records the new detection but is not flagged unread.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn another_detection_joining_a_new_case_is_recorded_but_not_flagged() {
        use config::meta::alerts::incidents::{IncidentEventType, IncidentSeverity, KeyType};
        use infra::table::alert_incidents::{CaseActivity, create_security_case, get_rw};

        use crate::alerts::rca_runs::tests::db;

        const HOUR: i64 = 3_600_000_000;
        let _db = db().await;
        let org = format!("case_join_new_{}", config::ider::uuid());
        let case = create_security_case(
            &org,
            "P2",
            serde_json::json!({"security_ip": "185.220.101.47", "security_detection": "sigma:sqli"}),
            "primary",
            CaseActivity {
                first_event_at: HOUR,
                last_event_at: HOUR,
                historical: false,
            },
            None,
            None,
        )
        .await
        .unwrap();
        let group: HashMap<String, String> =
            serde_json::from_value(serde_json::json!({"security_ip": "185.220.101.47", "security_detection": "sigma:spray"}))
                .unwrap();
        let spray = joining_subject(
            "spray",
            IncidentSeverity::P3,
            "sigma:spray",
            Some(case.id.clone()),
            HOUR,
        );
        let joined = find_or_create_incident(
            &org,
            &group,
            KeyType::Primary,
            &spray,
            HOUR,
            "entity",
            "",
            None,
            None,
        )
        .await
        .unwrap();
        assert!(matches!(
            joined.outcome,
            IncidentCorrelationOutcome::NewAlertTypeJoined { .. }
        ));
        let stored = get_rw(&org, &case.id).await.unwrap().unwrap();
        assert_eq!(
            (stored.severity.as_str(), stored.last_detection_at),
            ("P2", None)
        );
        let events = infra::table::incident_events::get(&org, &case.id)
            .await
            .unwrap();
        assert!(events.iter().any(|e| matches!(
            &e.event_type,
            IncidentEventType::DetectionJoined {
                from_severity: None,
                to_severity: None,
                ..
            }
        )));
    }

    /// A P1/P2 case on an entity takes it out of the roll-ups that list it.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_high_priority_case_absorbs_the_roll_ups_listing_its_entity() {
        use infra::table::alert_incidents::{
            CaseActivity, FirstAlert, add_firing_to_case, create_security_case, get_rw,
            update_group_values,
        };
        use o2_enterprise::enterprise::security::cases;

        use crate::alerts::rca_runs::tests::db;

        const HOUR: i64 = 3_600_000_000;
        let _db = db().await;
        let org = format!("case_absorb_{}", config::ider::uuid());
        let at = CaseActivity {
            first_event_at: HOUR,
            last_event_at: HOUR,
            historical: false,
        };
        let entity = cases::entity_from("host", "win-fin-006").unwrap();
        let other = cases::entity_from("host", "win-eng-017").unwrap();
        let case = create_security_case(
            &org,
            "P1",
            serde_json::json!({"security_host": "win-fin-006", "security_detection": "sigma:ransom"}),
            "primary",
            at,
            Some("Ransomware on WIN-FIN-006".to_string()),
            None,
        )
        .await
        .unwrap();
        let roll_up = |listed: Vec<cases::Entity>, alert: &'static str| {
            let org = org.clone();
            async move {
                let rolled = create_security_case(
                    &org,
                    "P3",
                    serde_json::json!({}),
                    "alert_id",
                    at,
                    None,
                    None,
                )
                .await
                .unwrap();
                let firing = FirstAlert {
                    alert_id: alert,
                    alert_name: alert,
                    alert_kind: "internal",
                    correlation_reason: "alert_id",
                    labels: None,
                    severity: None,
                };
                add_firing_to_case(&rolled.id, &firing, HOUR, at)
                    .await
                    .unwrap();
                for e in listed {
                    update_group_values(&org, &rolled.id, |dims| cases::list_entity(dims, &e))
                        .await
                        .unwrap();
                }
                rolled.id
            }
        };
        let only = roll_up(vec![entity.clone()], "powershell").await;
        let shared = roll_up(vec![entity.clone(), other.clone()], "office-macro").await;
        let elsewhere = roll_up(vec![other.clone()], "rare-dns").await;

        absorb_roll_ups(&org, &case.id, &entity, (HOUR, HOUR), 2 * HOUR).await;

        let only = get_rw(&org, &only).await.unwrap().unwrap();
        assert_eq!(
            only.status, "resolved",
            "a roll-up of just this entity merges in"
        );
        let shared = get_rw(&org, &shared).await.unwrap().unwrap();
        assert_eq!(shared.status, "open");
        assert_eq!(
            cases::case_entities(&shared.group_values),
            vec![("host", "win-eng-017".to_string())]
        );
        let elsewhere = get_rw(&org, &elsewhere).await.unwrap().unwrap();
        assert_eq!(cases::case_entities(&elsewhere.group_values).len(), 1);
        let linked: Vec<String> = infra::table::alert_incidents::get_incident_alerts(&case.id)
            .await
            .unwrap()
            .into_iter()
            .map(|l| l.alert_id)
            .collect();
        assert!(
            linked.contains(&"powershell".to_string())
                && linked.contains(&"office-macro".to_string())
        );
        assert!(!linked.contains(&"rare-dns".to_string()));
    }

    /// A case spans its evidence, stays historical while every firing is, and an event widens it.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_security_case_spans_event_time_and_tracks_backfill_only_firings() {
        use infra::table::alert_incidents::{
            CaseActivity, FirstAlert, add_firing_to_case, create_security_case, get_rw,
        };

        use crate::alerts::rca_runs::tests::db;

        const HOUR: i64 = 3_600_000_000;
        let _db = db().await;
        let org = format!("case_span_{}", config::ider::uuid());
        let span = |first, last, historical| CaseActivity {
            first_event_at: first,
            last_event_at: last,
            historical,
        };
        let case = create_security_case(
            &org,
            "P2",
            serde_json::json!({}),
            "AlertId",
            span(10 * HOUR, 11 * HOUR, true),
            Some("Kerberoasting on DC-02".to_string()),
            None,
        )
        .await
        .unwrap();
        let firing = |alert_id, alert_name| FirstAlert {
            alert_id,
            alert_name,
            alert_kind: "internal",
            correlation_reason: "entity",
            labels: None,
            severity: None,
        };
        add_firing_to_case(
            &case.id,
            &firing("det-1", "d"),
            30 * HOUR,
            span(10 * HOUR, 11 * HOUR, true),
        )
        .await
        .unwrap();
        let stored = get_rw(&org, &case.id).await.unwrap().unwrap();
        assert_eq!(
            (stored.first_alert_at, stored.last_alert_at),
            (10 * HOUR, 11 * HOUR)
        );
        assert!(stored.historical, "the run time never becomes last seen");

        let open = infra::table::alert_incidents::find_open_incidents_by_alert_id(
            &org,
            "det-1",
            infra::table::alert_incidents::CaseFilter::OnlyCases,
        )
        .await
        .unwrap();
        assert_eq!(open.len(), 1);
        assert!(
            find_open_detection_case_with(
                infra::db::get_orm_client_ro().await,
                &org,
                "det-1",
                (40 * HOUR, 40 * HOUR),
                2 * HOUR
            )
            .await
            .unwrap()
            .is_none(),
            "a firing a day later opens its own case"
        );
        assert!(
            find_open_detection_case_with(
                infra::db::get_orm_client_ro().await,
                &org,
                "det-1",
                (12 * HOUR, 12 * HOUR),
                2 * HOUR
            )
            .await
            .unwrap()
            .is_some()
        );

        add_firing_to_case(
            &case.id,
            &firing("det-2", "d2"),
            31 * HOUR,
            span(9 * HOUR, 12 * HOUR, false),
        )
        .await
        .unwrap();
        let stored = get_rw(&org, &case.id).await.unwrap().unwrap();
        assert_eq!(
            (stored.first_alert_at, stored.last_alert_at),
            (9 * HOUR, 12 * HOUR)
        );
        assert!(
            !stored.historical,
            "a current firing makes the case current"
        );

        let event = CaseEvent {
            stream: "okta_auth".to_string(),
            at: 13 * HOUR,
            fields: serde_json::json!({"actor_alternateid": "bob@acme.io"})
                .as_object()
                .unwrap()
                .clone(),
            opening: Default::default(),
        };
        let widened = attach_event_to_case(&org, Some(&case.id), None, &event, "a@acme.io")
            .await
            .unwrap();
        assert_eq!(widened.last_alert_at, 13 * HOUR);
        let opened = attach_event_to_case(&org, None, None, &event, "a@acme.io")
            .await
            .unwrap();
        assert_eq!(
            opened.title.as_deref(),
            Some("Event from okta_auth on bob@acme.io")
        );
        assert_eq!(
            opened.group_values,
            serde_json::json!({"security_user": "bob@acme.io"})
        );
        assert_eq!(
            (opened.first_alert_at, opened.last_alert_at),
            (13 * HOUR, 13 * HOUR)
        );
    }

    /// AutoObserve's alerts may lack a destination and a service, yet a firing still opens one.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn an_incident_alert_with_no_destination_and_no_service_still_opens_an_incident() {
        use config::meta::alerts::{QueryCondition, QueryType};
        use svix_ksuid::{Ksuid, KsuidLike};

        use crate::alerts::rca_runs::tests::db;

        const HOUR: i64 = 3_600_000_000;
        let _db = db().await;
        let org = format!("ao_dest_{}", config::ider::uuid());
        let mut alert = Alert::default();
        alert.id = Some(Ksuid::new(None, None));
        alert.org_id = org.clone();
        alert.name = "autoobserve_errors".to_string();
        alert.creates_incident = true;
        alert.destinations.clear();
        alert.query_condition = QueryCondition {
            query_type: QueryType::SQL,
            sql: Some(
                "SELECT count(*) AS errors FROM \"app_traces\" HAVING count(*) > 3".to_string(),
            ),
            ..Default::default()
        };
        let rows: Vec<Map<String, Value>> = vec![
            serde_json::json!({"errors": 5})
                .as_object()
                .unwrap()
                .clone(),
        ];

        let correlated =
            correlate_alert_to_incident(&alert, &rows[0], &rows, 2 * HOUR, None, None, None, None)
                .await
                .unwrap();

        assert!(correlated.is_some(), "no service still opens an incident");
        let (incidents, total) = list_incidents_filtered(&org, None, CaseFilter::All, 10, 0)
            .await
            .unwrap();
        assert_eq!(total, 1);
        assert_eq!(incidents[0].alert_count, 1);
    }

    /// Hosts past the partition cap join the detection's entity-less case, not the first of them.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn rows_past_the_entity_cap_never_file_under_an_overflow_host() {
        use o2_enterprise::enterprise::security::cases::MAX_ENTITY_PARTITIONS;
        use svix_ksuid::{Ksuid, KsuidLike};

        use crate::alerts::rca_runs::tests::db;

        const HOUR: i64 = 3_600_000_000;
        let _db = db().await;
        let org = format!("case_cap_{}", config::ider::uuid());
        let mut alert = Alert::default();
        alert.id = Some(Ksuid::new(None, None));
        alert.org_id = org.clone();
        alert.name = "brute_force".to_string();
        alert.context_attributes = Some(
            [
                ("siem".to_string(), "true".to_string()),
                ("sigma_title".to_string(), "Brute force".to_string()),
                // P2, so each host gets its own case instead of rolling up.
                ("sigma_level".to_string(), "high".to_string()),
            ]
            .into_iter()
            .collect(),
        );
        let rows: Vec<Map<String, Value>> = (0..60)
            .map(|i| {
                serde_json::json!({"hostname": format!("host-{i:02}"), "_timestamp": HOUR})
                    .as_object()
                    .unwrap()
                    .clone()
            })
            .collect();

        correlate_alert_to_incident(&alert, &rows[0], &rows, 2 * HOUR, None, None, None, None)
            .await
            .unwrap();

        let (cases, total) = list_incidents_filtered(&org, None, CaseFilter::OnlyCases, 100, 0)
            .await
            .unwrap();
        assert_eq!(total as usize, MAX_ENTITY_PARTITIONS + 1);
        let mut titles: Vec<String> = cases.iter().filter_map(|c| c.title.clone()).collect();
        titles.sort();
        assert_eq!(titles.first().map(String::as_str), Some("Brute force"));
        assert!(
            !titles.iter().any(|t| t == "Brute force on host-50"),
            "the first overflow host gets no case of its own"
        );
        let overflow = cases
            .iter()
            .find(|c| c.title.as_deref() == Some("Brute force"))
            .unwrap();
        assert_eq!(overflow.group_values, serde_json::json!({}));
        assert_eq!(overflow.alert_count, 1);
    }

    /// A low-priority firing on several hosts rolls up into one case and is linked to it once.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_rolled_up_firing_on_several_hosts_opens_one_case() {
        use infra::table::alert_incidents::CaseFilter;
        use svix_ksuid::{Ksuid, KsuidLike};

        use crate::alerts::rca_runs::tests::db;

        const HOUR: i64 = 3_600_000_000;
        let _db = db().await;
        let org = format!("case_rollup_{}", config::ider::uuid());
        let mut alert = Alert::default();
        alert.id = Some(Ksuid::new(None, None));
        alert.org_id = org.clone();
        alert.name = "noisy_scan".to_string();
        alert.context_attributes = Some(
            [
                ("siem".to_string(), "true".to_string()),
                ("sigma_title".to_string(), "Noisy scan".to_string()),
                ("sigma_level".to_string(), "low".to_string()),
            ]
            .into_iter()
            .collect(),
        );
        let rows: Vec<Map<String, Value>> = (0..3)
            .map(|i| {
                serde_json::json!({"hostname": format!("host-{i}"), "_timestamp": HOUR})
                    .as_object()
                    .unwrap()
                    .clone()
            })
            .collect();

        correlate_alert_to_incident(&alert, &rows[0], &rows, 2 * HOUR, None, None, None, None)
            .await
            .unwrap();

        let (cases, total) = list_incidents_filtered(&org, None, CaseFilter::OnlyCases, 100, 0)
            .await
            .unwrap();
        assert_eq!(total, 1, "{cases:?}");
        assert_eq!(cases[0].alert_count, 1);
    }

    /// A backfill firing with old and current rows on one host files each into its own case.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_backfill_keeps_old_evidence_out_of_the_current_case() {
        use svix_ksuid::{Ksuid, KsuidLike};

        use crate::alerts::rca_runs::tests::db;

        const HOUR: i64 = 3_600_000_000;
        let _db = db().await;
        let org = format!("case_backfill_{}", config::ider::uuid());
        let mut alert = Alert::default();
        alert.id = Some(Ksuid::new(None, None));
        alert.org_id = org.clone();
        alert.name = "uid0".to_string();
        alert.context_attributes = Some(
            [
                ("siem".to_string(), "true".to_string()),
                (
                    "sigma_title".to_string(),
                    "Linux Account Created With UID 0".to_string(),
                ),
            ]
            .into_iter()
            .collect(),
        );
        let now = 48 * HOUR;
        let rows: Vec<Map<String, Value>> = [now - 6 * HOUR, now - 60_000_000]
            .iter()
            .map(|at| {
                serde_json::json!({"host": "web-01", "_timestamp": at})
                    .as_object()
                    .unwrap()
                    .clone()
            })
            .collect();

        correlate_alert_to_incident(
            &alert,
            &rows[0],
            &rows,
            now,
            None,
            None,
            None,
            Some(now - HOUR),
        )
        .await
        .unwrap();

        let (cases, total) = list_incidents_filtered(&org, None, CaseFilter::OnlyCases, 10, 0)
            .await
            .unwrap();
        assert_eq!(total, 2, "one case per window of evidence");
        let mut shape: Vec<(i64, i64, bool)> = cases
            .iter()
            .map(|c| (c.first_alert_at, c.last_alert_at, c.historical))
            .collect();
        shape.sort();
        assert_eq!(
            shape,
            [
                (now - 6 * HOUR, now - 6 * HOUR, true),
                (now - 60_000_000, now - 60_000_000, false),
            ]
        );
    }

    /// Each listed incident names the alerts that fired into it and how often; an incident
    /// with no links lists none, and `alert_count` heals to the junction's firing total.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_list_carries_each_incidents_alert_groups() {
        use config::meta::alerts::incidents::IncidentAlertGroup;
        use infra::table::alert_incidents::add_alert_to_incident;

        use crate::alerts::rca_runs::tests::{add_incident, db, new_incident};

        let _db = db().await;
        let (org, repeat) = new_incident(None).await;
        let unlinked = add_incident(&org, None).await;
        for (alert, fired_at, new_type) in [
            ("a", 1, true),
            ("b", 2, true),
            ("a", 3, false),
            ("a", 4, false),
        ] {
            let joined = add_alert_to_incident(
                &repeat,
                alert,
                &format!("{alert}-name"),
                "alert",
                fired_at,
                "manual",
            )
            .await
            .unwrap();
            assert_eq!(joined, new_type, "{alert} at {fired_at}");
        }

        let (incidents, _) = list_incidents(&org, None, 50, 0).await.unwrap();

        let by_id = |id: &str| incidents.iter().find(|i| i.id == id).unwrap();
        let group = |id: &str, count| IncidentAlertGroup {
            alert_id: id.to_string(),
            alert_name: format!("{id}-name"),
            count,
        };
        let listed = by_id(&repeat);
        assert_eq!(
            listed.alert_groups.as_deref(),
            Some(&[group("a", 3), group("b", 1)][..])
        );
        // Seeded at 1 and incremented per link, so stored is 5: the list heals it to 4.
        assert_eq!(listed.alert_count, 4);
        let none = by_id(&unlinked);
        assert_eq!(none.alert_groups.as_deref(), Some(&[][..]));

        let json = serde_json::to_value(listed).unwrap();
        assert_eq!(json["alert_groups"][0]["count"], 3);
    }

    /// A turn that could not start fails its run with the turn's code and an actionable reason.
    #[cfg(feature = "enterprise")]
    #[test]
    fn a_turn_that_could_not_start_names_its_code_and_reason() {
        use crate::alerts::{rca_runs, rca_turn::RcaTurnError};

        for (error, code, reason, details) in [
            (
                RcaTurnError::TurnLimit {
                    scope: "org",
                    limit: 10,
                    active: 10,
                },
                "turn_limit",
                TURN_LIMIT_REASON,
                None,
            ),
            (
                RcaTurnError::Credentials("no SA".to_string()),
                "credentials",
                rca_runs::CREDENTIALS_REASON,
                Some("no SA"),
            ),
            (
                RcaTurnError::AgentUnavailable("down".to_string()),
                "agent_unavailable",
                rca_runs::AGENT_UNAVAILABLE_REASON,
                Some("down"),
            ),
            (RcaTurnError::Busy, "busy", TURN_BUSY_REASON, None),
            (
                RcaTurnError::Other("boom".to_string()),
                "agent_error",
                rca_runs::AGENT_ERROR_REASON,
                Some("boom"),
            ),
        ] {
            let failure = rca_turn_failure(&error);
            assert_eq!(failure.code, code);
            assert_eq!(failure.reason, reason, "{error:?}");
            assert_eq!(failure.details.as_deref(), details, "{error:?}");
        }
    }

    /// The cap, a busy session and a missing SysRcaAgent user get their own codes; the rest are
    /// agent errors.
    #[cfg(feature = "enterprise")]
    #[test]
    fn an_admission_refusal_maps_to_a_turn_error() {
        use crate::{ai_chat::admission::AdmitError, alerts::rca_turn::RcaTurnError};

        assert_eq!(
            RcaTurnError::from(AdmitError::TurnLimit(
                o2_enterprise::enterprise::ai::chat::TurnRefusal {
                    scope: "user",
                    limit: 1,
                    active: 1,
                    retry_after_ms: None,
                }
            )),
            RcaTurnError::TurnLimit {
                scope: "user",
                limit: 1,
                active: 1,
            }
        );
        assert_eq!(RcaTurnError::from(AdmitError::Busy), RcaTurnError::Busy);
        assert!(matches!(
            RcaTurnError::from(AdmitError::NotRegistered),
            RcaTurnError::Credentials(_)
        ));
        for other in [
            AdmitError::InvalidSession("bad"),
            AdmitError::NotFound("gone"),
            AdmitError::AlreadySubmitted,
            AdmitError::Unavailable("down"),
        ] {
            assert_eq!(RcaTurnError::from(other).error_code(), "agent_error");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b2_turn_limit_records_admission_counts_only_with_v2_on() {
        use config::meta::alerts::rca_runs::{RunState, RunTrigger};
        use o2_enterprise::enterprise::{ai::chat::TurnRefusal, common::config::with_incidents_v2};
        use serde_json::json;

        use crate::{
            ai_chat::admission::AdmitError,
            alerts::{
                rca_runs::{
                    fail_run_with_error,
                    tests::{new_incident, s19_meta, start},
                },
                rca_turn::RcaTurnError,
            },
        };

        if !s19_meta().await {
            return;
        }
        let error = RcaTurnError::from(AdmitError::TurnLimit(TurnRefusal {
            scope: "org",
            limit: 10,
            active: 12,
            retry_after_ms: None,
        }));
        for enabled in [true, false] {
            let (org, incident) = new_incident(None).await;
            let run_id = start(&org, &incident, RunTrigger::Manual).await;
            with_incidents_v2(enabled, async {
                let failure = rca_turn_failure(&error);
                let ended = fail_run_with_error(
                    &org,
                    &run_id,
                    RunTrigger::Manual,
                    failure,
                    Default::default(),
                )
                .await
                .unwrap();
                assert!(ended.is_some());
            })
            .await;

            let run = infra::table::rca_runs::get_rw(&org, &run_id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(run.state, RunState::Failed.as_str());
            let wire: serde_json::Value = serde_json::from_str(&run.error.unwrap()).unwrap();
            assert_eq!(wire["code"], "turn_limit");
            assert_eq!(wire["reason"], TURN_LIMIT_REASON);
            assert_eq!(wire["trigger_type"], "manual");
            if enabled {
                assert_eq!(
                    wire["turn_limit"],
                    json!({"scope": "org", "limit": 10, "active": 12})
                );
            } else {
                assert!(wire.get("turn_limit").is_none());
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn gaps_b2_turn_limit_info_requires_an_active_turn_cap() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        use crate::alerts::rca_turn::RcaTurnError;

        with_incidents_v2(true, async {
            for error in [
                RcaTurnError::TurnLimit {
                    scope: "admission",
                    limit: 10,
                    active: 2,
                },
                RcaTurnError::Busy,
            ] {
                assert!(rca_turn_failure(&error).turn_limit.is_none());
            }
        })
        .await;
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn incident_notification_renders_through_slack_and_custom_templates() {
        use crate::alerts::notifications::{
            ChannelFormat, NotificationContext, RenderedMessage, apply_custom_template,
            default_template::compiled_default_content, render, resolve_content,
        };

        let incident_url = "https://o2.example/web/incidents/inc-1?org_identifier=default";
        let mut ctx = NotificationContext {
            alert_name: "go_gc_rate_high".into(),
            stream_name: "go_gc_duration_seconds".into(),
            alert_status: "firing".into(),
            alert_url: "https://o2.example/short/alert".into(),
            alert_level: "critical".into(),
            ..Default::default()
        };
        let notice = super::IncidentNotice {
            org_id: "default",
            incident_id: "inc-1",
            event: "new_incident_created",
            title: "go_gc_rate_high on coredns",
            severity: "P2",
            service_name: "coredns",
            incident_url,
        };
        super::apply_incident_to_context(&mut ctx, &notice);
        assert_eq!(ctx.alert_url, incident_url);
        assert_eq!(ctx.incident_id, "inc-1");
        assert_eq!(ctx.alert_level, "P2");
        assert_eq!(
            ctx.level,
            Some(config::meta::alerts::level::AlertLevel::Critical)
        );
        for (severity, level) in [
            (
                "P1",
                Some(config::meta::alerts::level::AlertLevel::Critical),
            ),
            ("P3", Some(config::meta::alerts::level::AlertLevel::Warning)),
            ("P4", None),
            ("", None),
        ] {
            let mut other = NotificationContext::default();
            let notice = super::IncidentNotice {
                org_id: "default",
                incident_id: "inc-2",
                event: "e",
                title: "t",
                severity,
                service_name: "s",
                incident_url: "u",
            };
            super::apply_incident_to_context(&mut other, &notice);
            assert_eq!(other.level, level, "{severity}");
        }

        let content = resolve_content(
            &compiled_default_content(),
            &ctx,
            ChannelFormat::Slack.channel_family(),
        );
        let Ok(RenderedMessage::Http { body }) = render(ChannelFormat::Slack, &content, &ctx)
        else {
            panic!("slack renders an http body");
        };
        let slack: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert!(slack.get("incident").is_none(), "{body}");
        assert!(slack["attachments"][0]["blocks"].is_array(), "{body}");
        assert!(body.contains("incidents/inc-1"), "{body}");

        let custom = apply_custom_template(
            r#"{"text":"{incident_title} [{incident_severity}] {incident_event} {incident_url}"}"#,
            &ctx,
            false,
        );
        assert_eq!(
            custom,
            format!(
                r#"{{"text":"go_gc_rate_high on coredns [P2] new_incident_created {incident_url}"}}"#
            )
        );
    }

    #[tokio::test]
    async fn incident_details_keep_only_the_alert_definitions_the_caller_may_read() {
        let alert = |name: &str| {
            let mut alert = Alert::default();
            alert.name = name.to_string();
            alert
        };
        let composite = |id: &str, folder_id: &str| CompositeAlertSummary {
            id: id.to_string(),
            name: id.to_string(),
            alert_type: "composite".to_string(),
            enabled: true,
            folder_id: folder_id.to_string(),
        };
        let alerts = vec![
            ("allowed".to_string(), "open".to_string(), alert("allowed")),
            ("denied".to_string(), "open".to_string(), alert("denied")),
            (
                "in_closed".to_string(),
                "closed".to_string(),
                alert("in_closed"),
            ),
        ];
        let composites = vec![
            composite("c_allowed", "open"),
            composite("c_closed", "closed"),
        ];

        let (alerts, composites) = readable_definitions(alerts, composites, |id, folder| {
            std::future::ready(id != "denied" && folder != "closed")
        })
        .await;

        let names: Vec<_> = alerts.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, ["allowed"]);
        let ids: Vec<_> = composites.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["c_allowed"]);
    }

    #[tokio::test]
    async fn gaps_a_g3_incident_details_keep_both_alerts_with_the_same_name() {
        use config::meta::folder::FolderType;
        use infra::table::entity::{alert_incident_alerts, alerts as alert_rows, folders};
        use sea_orm::{ActiveModelTrait, ConnectionTrait, Schema, Set};

        let name = "checkout_errors";
        let runbooks = [
            "https://example.com/runbooks/checkout-east",
            "https://example.com/runbooks/checkout-west",
        ];
        let alert_ids = ["000000000000000000000000001", "000000000000000000000000002"];
        for db in mitigations::tests::backends("incident_alert_ids").await {
            let backend = db.get_database_backend();
            let schema = Schema::new(backend);
            for table in [
                schema.create_table_from_entity(folders::Entity),
                schema.create_table_from_entity(alert_rows::Entity),
            ] {
                db.execute(backend.build(&table)).await.unwrap();
            }
            let row = store_correlation_incident(&db, "same-name", 1, serde_json::json!({})).await;
            for ((folder_id, id), runbook_url) in
                ["east", "west"].into_iter().zip(alert_ids).zip(runbooks)
            {
                let folder_pk = config::ider::uuid();
                folders::ActiveModel {
                    id: Set(folder_pk.clone()),
                    org: Set(row.org_id.clone()),
                    folder_id: Set(folder_id.to_owned()),
                    name: Set(folder_id.to_owned()),
                    r#type: Set(FolderType::Alerts as i16),
                    ..Default::default()
                }
                .insert(&db)
                .await
                .unwrap();
                alert_rows::ActiveModel {
                    id: Set(id.to_owned()),
                    org: Set(row.org_id.clone()),
                    folder_id: Set(folder_pk),
                    name: Set(name.to_owned()),
                    stream_type: Set("logs".to_owned()),
                    stream_name: Set("checkout".to_owned()),
                    runbook_url: Set(Some(runbook_url.to_owned())),
                    is_real_time: Set(false),
                    destinations: Set(serde_json::json!([])),
                    row_template_type: Set(0),
                    enabled: Set(true),
                    tz_offset: Set(0),
                    query_type: Set(0),
                    trigger_threshold_operator: Set(">".to_owned()),
                    trigger_period_seconds: Set(60),
                    trigger_threshold_count: Set(1),
                    trigger_frequency_type: Set(1),
                    trigger_frequency_seconds: Set(300),
                    trigger_silence_seconds: Set(600),
                    align_time: Set(false),
                    dedup_enabled: Set(false),
                    creates_incident: Set(true),
                    workflows: Set(serde_json::json!([])),
                    pending_period_sec: Set(0),
                    ..Default::default()
                }
                .insert(&db)
                .await
                .unwrap();
            }
            for (alert_id, fired_at) in [(alert_ids[1], 20), (alert_ids[0], 20), (alert_ids[0], 10)]
            {
                let link = alert_incident_alerts::Model {
                    incident_id: row.id.clone(),
                    alert_id: alert_id.to_string(),
                    alert_fired_at: fired_at,
                    alert_name: name.to_string(),
                    alert_kind: "internal".to_string(),
                    correlation_reason: None,
                    created_at: fired_at,
                    resolved_at: None,
                    labels: None,
                    severity: None,
                };
                let link: alert_incident_alerts::ActiveModel = link.into();
                link.reset_all().insert(&db).await.unwrap();
            }

            let details = incident_with_alerts(&db, &row.org_id, &row.id, false, |_, _| {
                std::future::ready(true)
            })
            .await
            .unwrap()
            .unwrap();
            let returned: Vec<_> = details
                .alerts
                .iter()
                .map(|alert| {
                    (
                        alert.id.unwrap().to_string(),
                        alert.runbook_url.as_deref().unwrap(),
                    )
                })
                .collect();
            assert_eq!(
                returned,
                [
                    (alert_ids[0].to_owned(), runbooks[0]),
                    (alert_ids[1].to_owned(), runbooks[1])
                ]
            );
        }
    }

    #[test]
    fn a_merged_security_case_keeps_the_count_of_every_case_it_absorbed() {
        assert!(keeps_stored_count(true, 8, 1), "eight cases of one firing");
        assert!(
            !keeps_stored_count(true, 1, 3),
            "links above the count heal it"
        );
        assert!(
            !keeps_stored_count(false, 8, 1),
            "ops incidents heal to their links"
        );
        assert!(
            !keeps_stored_count(true, 8, 0),
            "a case with no firing left heals to zero"
        );
    }

    #[test]
    fn a_higher_sigma_firing_raises_the_case_priority() {
        use config::meta::alerts::incidents::IncidentSeverity;
        use o2_enterprise::enterprise::security::cases;
        assert_eq!(
            escalated_severity("P3", cases::sigma_severity("critical"), None),
            Some((IncidentSeverity::P3, IncidentSeverity::P1))
        );
        assert_eq!(
            escalated_severity("P1", cases::sigma_severity("low"), None),
            None
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_an_incident_notification_retries_only_a_temporary_failure() {
        use crate::alerts::notifications::notify::NotifyError;
        let rejected = |status| NotifyError::Rejected {
            status,
            body: String::new(),
        };
        assert!(retries_incident_notify(&rejected(500), 1, 3));
        assert!(retries_incident_notify(&rejected(429), 2, 3));
        assert!(!retries_incident_notify(&rejected(500), 3, 3));
        assert!(!retries_incident_notify(&rejected(400), 1, 3));
        assert!(!retries_incident_notify(
            &NotifyError::DestinationNotFound("slack".to_string()),
            1,
            3
        ));
        assert!(!retries_incident_notify(&rejected(500), 1, 0));
    }

    #[test]
    fn a_blank_list_service_or_search_filters_nothing() {
        assert_eq!(list_search_terms(Some(" "), Some("")), (None, None));
        assert_eq!(list_search_terms(None, Some("  \t")), (None, None));
        assert_eq!(
            list_search_terms(Some(" payments "), Some(" DB ")),
            (Some("payments"), Some("db".to_string()))
        );
    }

    #[test]
    fn list_search_matches_exact_incident_numbers_and_existing_text() {
        let incident = infra::table::alert_incidents::ListCandidate {
            id: "test-incident".to_string(),
            number: Some(7),
            title: Some("Checkout timeout".to_string()),
            status: "resolved".to_string(),
            severity: "P2".to_string(),
            group_values: serde_json::json!({"service": "checkout"}),
        };
        for (q, expected) in [
            ("INC-7", true),
            ("inc-7", true),
            ("7", true),
            ("inc-0007", true),
            ("INC-70", false),
            ("inc-", false),
            ("timeOut", true),
            ("resuelto", true),
        ] {
            let (_, needle) = list_search_terms(None, Some(q));
            assert_eq!(
                matches_list_search(&incident, &needle.unwrap()),
                expected,
                "query {q}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_notice_subject_comes_from_its_caller_never_from_alert_attributes() {
        assert_eq!(
            notice_subject(None, "severity_changed", "Checkout errors"),
            "[severity_changed] Checkout errors"
        );
        assert_eq!(
            notice_subject(
                Some("ana assigned X to raj".into()),
                "assignee_changed",
                "X"
            ),
            "ana assigned X to raj"
        );
    }

    #[tokio::test]
    async fn ensure_lead_never_assigns_an_ai_or_system_actor() {
        use crate::alerts::ack::Caller;

        for email in ["assistant@acme.io", "mcp@acme.io", "sre-agent@acme.io"] {
            let caller = Caller {
                email: email.to_string(),
                ai: true,
            };
            assert!(
                !ensure_lead(
                    "no-db-needed",
                    "missing",
                    &caller,
                    infra::table::alert_incidents::LeadAck::Incident { acknowledged_at: 1 }
                )
                .await
                .unwrap()
            );
        }
        for email in ["", SYSTEM_USER_EMAIL] {
            assert!(
                !ensure_lead(
                    "no-db-needed",
                    "missing",
                    &Caller::person(email),
                    infra::table::alert_incidents::LeadAck::Incident { acknowledged_at: 1 }
                )
                .await
                .unwrap()
            );
        }
    }
}
