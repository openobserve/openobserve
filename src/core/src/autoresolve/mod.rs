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

//! AutoResolve: the deployment and licence gate, starting a run, and the one function every run
//! state change goes through.

pub(crate) mod alert_edit;
pub mod alert_reader;
pub(crate) mod analysis;
pub(crate) mod analysis_wait;
pub mod approve;
pub mod consume;
pub mod corrections;
pub(crate) mod evidence;
mod grading;
pub mod incident;
pub mod live;
pub mod plan;
pub mod saved;
pub mod siem_followup;
mod slack;
pub mod standing;
pub mod sweep;
#[cfg(test)]
mod test_support;
pub mod triggers;
pub(crate) mod turn;

use std::collections::{BTreeMap, HashMap, HashSet};

use config::{
    meta::{
        alerts::alert::Alert,
        autoresolve::{
            ApprovalChannel, RunState, StepState, TriggerKind, capitalized, mcp_count, named_mcp,
            named_mcps,
        },
        feature::Feature,
    },
    utils::time::now_micros,
};
use infra::{
    errors::{DbError, Error as InfraError},
    table::{
        alert_incidents,
        autoresolve_runs::{self, NewRun, RunPatch},
        autoresolve_steps,
        entity::{
            autoresolve::Model as AutoResolveRow, autoresolve_runs::Model as RunRow,
            autoresolve_steps::Model as StepRow,
        },
        org_ai_toolsets,
    },
};
use o2_enterprise::enterprise::{
    ai::toolsets::{AutoResolveConnection, McpEntry, ToolsetKind, autoresolve_connection},
    common::config::get_config as get_o2_config,
};
use sea_orm::{ConnectionTrait, TransactionTrait};
use serde_json::Value;
pub(crate) use turn::{LiveTurns, TurnLauncher, spawn_planning_turn};

use self::live::AutoResolveConnectionRef;

/// The longest goal a run or a saved AutoResolve takes.
pub const MAX_GOAL_CHARS: usize = 4000;
/// The longest reason an Unblock takes; it goes into the unblock run's goal.
pub const MAX_UNBLOCK_REASON_CHARS: usize = 500;
/// A decline's optional reason, shown on the case timeline, is at most this long.
pub const MAX_DECLINE_REASON_CHARS: usize = 500;
// `autoresolve::token::mint` refuses lifetimes over an hour, so a longer turn outlives its token.
const MAX_TOKEN_TTL_SECS: u64 = 3600;
/// Other runs' changes a waiting run or its turns are told about, newest first.
const CHANGES_SHOWN: usize = 20;

/// Why a run did not start or a turn did not launch; each message is one sentence a person reads.
#[derive(Debug, thiserror::Error)]
pub enum AutoResolveError {
    #[error("AutoResolve is not enabled.")]
    NotEnabled,
    #[error("No MCP is registered for this run.")]
    NoConnections,
    #[error("This AutoResolve's MCPs were deleted or turned off; edit it to choose others.")]
    ConnectionsGone,
    /// Every MCP of the run names a secret that could not be used; the field is the store's code.
    #[error("A secret the run's MCPs name could not be used ({0}).")]
    SecretRefused(&'static str),
    #[error(transparent)]
    Connections(ConnectionRefusal),
    #[error("{0}")]
    Admission(String),
    #[error("{0}")]
    Turn(String),
    #[error("This step is not running.")]
    StepNotRunning,
    #[error("Another run of this AutoResolve is in progress; finish it first.")]
    RunInProgress,
    /// One live run per incident; the field is that run's id.
    #[error("AutoResolve run {0} is already live on this incident; finish it first.")]
    IncidentHasRun(String),
    #[error("Incident not found.")]
    IncidentNotFound,
    #[error("Run not found.")]
    RunNotFound,
    #[error("{0}")]
    Refused(String),
    #[error(transparent)]
    Db(#[from] anyhow::Error),
}

impl From<InfraError> for AutoResolveError {
    fn from(e: InfraError) -> Self {
        Self::Db(e.into())
    }
}

impl From<sea_orm::DbErr> for AutoResolveError {
    fn from(e: sea_orm::DbErr) -> Self {
        Self::Db(e.into())
    }
}

impl From<ConnectionRefusal> for AutoResolveError {
    fn from(e: ConnectionRefusal) -> Self {
        match e {
            ConnectionRefusal::Db(e) => Self::Db(e),
            e => Self::Connections(e),
        }
    }
}

/// Why a chosen connection list was refused; runs and saved AutoResolves share these sentences.
#[derive(Debug, thiserror::Error)]
pub enum ConnectionRefusal {
    #[error("Choose at least one MCP.")]
    NoneChosen,
    #[error("Choose at most {}.", mcp_count(*.0))]
    TooMany(usize),
    #[error("A chosen MCP no longer exists. Choose your MCPs again.")]
    Unknown,
    #[error("{} is not an MCP. Choose an MCP.", connection.name)]
    NotMcp {
        connection: AutoResolveConnectionRef,
    },
    #[error("{} signs in with OAuth, which AutoResolve can't use. Choose another MCP.", connection.name)]
    NeedsSignIn {
        connection: AutoResolveConnectionRef,
    },
    #[error("{} is turned off. Turn it on or choose another MCP.", capitalized(&named_mcp(&connection.name)))]
    TurnedOff {
        connection: AutoResolveConnectionRef,
    },
    #[error("{}", removed_text(connections))]
    Removed {
        connections: Vec<AutoResolveConnectionRef>,
    },
    #[error(transparent)]
    Db(anyhow::Error),
}

/// What a toolset is to AutoResolve, which only runs MCPs it can reach without a sign-in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ToolsetFit {
    Mcp,
    NotMcp,
    /// An MCP authorized through a browser sign-in; AutoResolve's turns get no such token.
    NeedsSignIn,
    TurnedOff,
}

impl ToolsetFit {
    fn of(toolset: &org_ai_toolsets::OrgToolset) -> Self {
        if toolset.kind.parse::<ToolsetKind>() != Ok(ToolsetKind::Mcp) {
            return Self::NotMcp;
        }
        let data = toolset
            .data
            .as_deref()
            .and_then(|d| serde_json::from_str::<Value>(d).ok());
        let auth = data.as_ref().and_then(|d| d.pointer("/auth/type"));
        match auth.and_then(Value::as_str) {
            Some("oauth_authorization_code") => Self::NeedsSignIn,
            _ if !toolset.enabled => Self::TurnedOff,
            _ => Self::Mcp,
        }
    }
}

impl ConnectionRefusal {
    /// A name for the refusal that outlives a reworded sentence; `None` for a failed read.
    pub fn reason(&self) -> Option<&'static str> {
        (!matches!(self, Self::Db(_))).then_some("invalid_mcps")
    }

    /// Why a run cannot use this chosen toolset; `None` for a turned-on MCP.
    pub(crate) fn unusable(connection: AutoResolveConnectionRef, fit: ToolsetFit) -> Option<Self> {
        match fit {
            ToolsetFit::Mcp => None,
            ToolsetFit::NotMcp => Some(Self::NotMcp { connection }),
            ToolsetFit::NeedsSignIn => Some(Self::NeedsSignIn { connection }),
            ToolsetFit::TurnedOff => Some(Self::TurnedOff { connection }),
        }
    }
}

/// Looks up a connection by id or connection key; tests pass a fixture that needs no
/// encryption keys.
#[async_trait::async_trait]
pub(crate) trait ConnectionSource: Send + Sync {
    async fn get(
        &self,
        org: &str,
        name_or_id: &str,
    ) -> anyhow::Result<Option<AutoResolveConnection>>;

    /// The toolset with this id of any kind, as its name and what AutoResolve can do with it.
    async fn toolset(&self, org: &str, id: &str) -> anyhow::Result<Option<(String, ToolsetFit)>> {
        let found = self.get(org, id).await?.filter(|c| c.id == id);
        Ok(found.map(|c| (c.name, ToolsetFit::Mcp)))
    }
}

/// The production [ConnectionSource]: the org's registered MCP toolsets.
pub(crate) struct LiveConnections;

#[async_trait::async_trait]
impl ConnectionSource for LiveConnections {
    async fn get(
        &self,
        org: &str,
        name_or_id: &str,
    ) -> anyhow::Result<Option<AutoResolveConnection>> {
        autoresolve_connection(org, name_or_id).await
    }

    async fn toolset(&self, org: &str, id: &str) -> anyhow::Result<Option<(String, ToolsetFit)>> {
        let found = org_ai_toolsets::get(org, id).await?.filter(|t| t.id == id);
        Ok(found.map(|t| {
            let fit = ToolsetFit::of(&t);
            (t.name, fit)
        }))
    }
}

/// A [ConnectionSource] that hides the toolsets outside `permitted`, so choosing one is refused
/// as an unknown one is; `None` permits every toolset.
struct Listable<'a> {
    source: &'a dyn ConnectionSource,
    permitted: Option<Vec<String>>,
}

impl Listable<'_> {
    fn permits(&self, org: &str, id: &str) -> bool {
        crate::ai_chat::grants::is_toolset_permitted(org, id, self.permitted.as_deref())
    }
}

#[async_trait::async_trait]
impl ConnectionSource for Listable<'_> {
    async fn get(
        &self,
        org: &str,
        name_or_id: &str,
    ) -> anyhow::Result<Option<AutoResolveConnection>> {
        let found = self.source.get(org, name_or_id).await?;
        Ok(found.filter(|c| self.permits(org, &c.id)))
    }

    async fn toolset(&self, org: &str, id: &str) -> anyhow::Result<Option<(String, ToolsetFit)>> {
        let found = self.source.toolset(org, id).await?;
        Ok(found.filter(|_| self.permits(org, id)))
    }
}

/// Whether AutoResolve runs here and, when it does not, whether an operator chose that.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Gate {
    Open,
    /// The config flag is off.
    TurnedOff,
    /// The flag is on, but the licence, the signing keys or the internal secret is missing.
    NotReady,
}

/// What a run that a person starts works on. The run is still that person's run; the subject
/// is what its planning turn is told about and what the run is listed under.
pub enum RunSubject {
    Nothing,
    /// The incident takes one live run; the run starts from its newest completed analysis.
    Incident(String),
    /// The caller has checked that the person may read this alert.
    Alert(Box<Alert>),
}

impl RunSubject {
    /// The subject a run is filed on: an incident a case's escalation opened is filed on that
    /// case, so it takes that case's one live run and its analysis.
    pub(crate) async fn at_home(self, org: &str) -> Result<Self, AutoResolveError> {
        match self {
            Self::Incident(id) => Ok(Self::Incident(incident::home_of(org, &id).await?)),
            other => Ok(other),
        }
    }

    /// What the planning turn is told about the subject; the incident must be the org's.
    pub(crate) async fn context(&self, org: &str) -> Result<Option<Value>, AutoResolveError> {
        match self {
            Self::Nothing => Ok(None),
            Self::Incident(id) => triggers::incident_context(org, id).await.map(Some),
            Self::Alert(alert) => Ok(Some(triggers::alert_context(alert, None))),
        }
    }

    /// A person's run on a security case acts on the case's entities and its newest firing.
    pub(crate) async fn scope(
        &self,
        org: &str,
        context: &mut Option<Value>,
    ) -> Result<(), AutoResolveError> {
        match (self, context.as_mut()) {
            (Self::Incident(id), Some(context)) => {
                triggers::scope_to_security_case(org, id, context).await
            }
            _ => Ok(()),
        }
    }

    /// The run's `(incident_id, alert_id)`.
    pub(crate) fn into_ids(self) -> (Option<String>, Option<String>) {
        match self {
            Self::Nothing => (None, None),
            Self::Incident(id) => (Some(id), None),
            Self::Alert(alert) => (None, alert.id.map(|id| id.to_string())),
        }
    }
}

/// The one definition of the gate: `/config`, the router and every handler call this.
pub fn autoresolve_on() -> bool {
    autoresolve_gate() == Gate::Open
}

pub(crate) fn autoresolve_gate() -> Gate {
    let cfg = o2_enterprise::enterprise::common::config::get_config();
    if !cfg.autoresolve.enabled {
        return Gate::TurnedOff;
    }
    gate(
        cfg.autoresolve.enabled,
        o2_enterprise::enterprise::license::check_features(&[Feature::Autoresolve]),
        // These sign every run's token; they sit under `slack::token` but need no Slack.
        o2_enterprise::enterprise::slack::token::configured_keys().is_ok(),
        !cfg.ai.internal_secret.is_empty(),
    )
}

/// A run a person starts on screen, as that person, over the connections they chose; a run on an
/// incident a case's escalation opened is filed on that case.
pub async fn start_person_run(
    org: &str,
    user_email: &str,
    goal: &str,
    connection_ids: &[String],
    subject: RunSubject,
) -> Result<String, AutoResolveError> {
    let subject = subject.at_home(org).await?;
    start_person_run_with(org, user_email, goal, connection_ids, subject, None).await
}

/// Unblock: a person's run on the block run's case that asks the AI to remove `value` from the
/// block list, with the block's change as context; it waits for approval like any run.
pub async fn start_unblock_run(
    org: &str,
    user_email: &str,
    block_run_id: &str,
    value: &str,
    reason: &str,
) -> Result<String, AutoResolveError> {
    let block = unblockable(org, block_run_id, value).await?;
    let steps = autoresolve_steps::list_for_run(org, block_run_id).await?;
    let changed: Vec<Value> = chosen_steps(&block, &steps)
        .into_iter()
        .filter(|s| s.kind == config::meta::autoresolve::StepKind::Change.as_str())
        .map(|s| {
            serde_json::json!({
                "connection": s.connection_name,
                "tool": s.tool,
                "arguments": json_or_text(&s.arguments),
            })
        })
        .collect();
    let unblock = serde_json::json!({
        "value": value,
        "block_run_id": block_run_id,
        "block_changes": changed,
    });
    let goal = format!("Remove {value} from the block list: {}", reason.trim());
    let ids = run_connection_ids(&block)?;
    let case = (block.incident_id.clone()).map_or(RunSubject::Nothing, RunSubject::Incident);
    start_person_run_with(org, user_email, &goal, &ids, case, Some(unblock)).await
}

/// The block run Unblock reverses: a worked run on a case whose chosen change acted on `value`.
pub async fn unblockable(
    org: &str,
    block_run_id: &str,
    value: &str,
) -> Result<RunRow, AutoResolveError> {
    unblockable_with(
        infra::db::get_orm_client_rw().await,
        org,
        block_run_id,
        value,
    )
    .await
}

pub(crate) async fn unblockable_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    block_run_id: &str,
    value: &str,
) -> Result<RunRow, AutoResolveError> {
    let run = autoresolve_runs::get_with(conn, org, block_run_id)
        .await?
        .ok_or(AutoResolveError::RunNotFound)?;
    if run.incident_id.is_none() || !standing::candidate_values(&run).iter().any(|v| v == value) {
        return Err(AutoResolveError::Refused(format!(
            "{value} is not one of this run's entities."
        )));
    }
    let steps = autoresolve_steps::list_for_run_with(conn, org, block_run_id).await?;
    let done: Vec<Value> = chosen_steps(&run, &steps)
        .into_iter()
        .filter(|s| standing::is_change(&s.kind) && s.state == StepState::Done.as_str())
        .map(|s| json_or_text(&s.arguments))
        .collect();
    let blocked = run.state == RunState::Worked.as_str()
        && standing::acted_on(&run, &done)
            .iter()
            .any(|(_, v)| v == value);
    if !blocked {
        return Err(AutoResolveError::Refused(format!(
            "This run did not confirm a change to {value}, so there is nothing to unblock."
        )));
    }
    Ok(run)
}

/// Records the run with its connections and launches its planning turn; `None` when
/// `idempotency_key` already started one or the AutoResolve has a live run.
#[allow(clippy::too_many_arguments)]
pub async fn start_run_for(
    org: &str,
    goal: &str,
    connections: &[AutoResolveConnectionRef],
    requester: &str,
    turn_identity: &str,
    trigger: TriggerKind,
    trigger_context: Option<Value>,
    approval_channel: ApprovalChannel,
    idempotency_key: String,
    autoresolve_id: Option<String>,
    incident_id: Option<String>,
    alert_id: Option<String>,
) -> Result<Option<String>, AutoResolveError> {
    if !autoresolve_on() {
        return Err(AutoResolveError::NotEnabled);
    }
    let loaded = require_connections(org, connections, autoresolve_id.is_some()).await?;
    let new = launch_row(
        org,
        goal,
        connections,
        requester,
        turn_identity,
        trigger,
        trigger_context,
        approval_channel,
        idempotency_key,
        autoresolve_id,
        incident_id.clone(),
        alert_id,
    )?;
    let db = infra::db::get_orm_client_rw().await;
    let Some(run) = record_run_with(db, new).await? else {
        return match incident_id {
            Some(id) => incident_refusal(db, org, &id).await,
            None => Ok(None),
        };
    };
    if let Err(e) = spawn_planning_turn(&run, None, true, Some(loaded)).await {
        fail_unstarted(&run, &e).await;
        return Err(e);
    }
    Ok(Some(run.id))
}

/// The row [start_run_for] records; the run keeps the connections it launched with.
#[allow(clippy::too_many_arguments)]
pub(crate) fn launch_row(
    org: &str,
    goal: &str,
    connections: &[AutoResolveConnectionRef],
    requester: &str,
    turn_identity: &str,
    trigger: TriggerKind,
    trigger_context: Option<Value>,
    approval_channel: ApprovalChannel,
    idempotency_key: String,
    autoresolve_id: Option<String>,
    incident_id: Option<String>,
    alert_id: Option<String>,
) -> Result<NewRun, AutoResolveError> {
    let ids: Vec<&str> = connections.iter().map(|c| c.id.as_str()).collect();
    let now = now_micros();
    Ok(NewRun {
        id: autoresolve_runs::new_run_id(),
        org: org.to_string(),
        region: crate::downtimes::notify::this_region(),
        autoresolve_id,
        goal: goal.to_string(),
        connection_ids: serde_json::to_string(&ids).map_err(|e| AutoResolveError::Db(e.into()))?,
        connection_names: names_json(connections).map_err(|e| AutoResolveError::Db(e.into()))?,
        trigger_kind: trigger,
        trigger_context: trigger_context.map(|c| c.to_string()),
        requester: requester.to_string(),
        turn_identity: turn_identity.to_string(),
        session_id: sea_orm::prelude::Uuid::new_v4().to_string(),
        approval_channel: approval_channel.as_str().to_string(),
        turn_deadline_us: Some(turn_deadline_us(now)),
        idempotency_key,
        incident_id,
        analysis_run_id: None,
        alert_id,
        now_us: now,
    })
}

/// A refused insert of a run on an incident: the incident's live run names the refusal, else
/// the other unique keys refused it.
pub(crate) async fn incident_refusal(
    db: &sea_orm::DatabaseConnection,
    org: &str,
    incident_id: &str,
) -> Result<Option<String>, AutoResolveError> {
    match autoresolve_runs::live_for_incident_with(db, org, incident_id).await? {
        Some(live) => Err(AutoResolveError::IncidentHasRun(live.id)),
        None => Ok(None),
    }
}

/// [transition_with] on the global client, then [after_transition] when the run moved.
pub(crate) async fn transition(
    org: &str,
    run_id: &str,
    from: &[RunState],
    to: RunState,
    patch: RunPatch,
) -> Result<bool, AutoResolveError> {
    let conn = infra::db::get_orm_client_rw().await;
    let moved = transition_with(conn, org, run_id, from, to, patch).await?;
    if moved {
        after_transition(org, run_id, to).await;
    }
    Ok(moved)
}

/// Moves the run while in one of `from`; on `true` the caller runs [after_transition] post-commit.
/// [AutoResolveError::RunInProgress] when it would make a second live run of its AutoResolve on
/// the same alert, or a second one on no alert.
pub(crate) async fn transition_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    run_id: &str,
    from: &[RunState],
    to: RunState,
    mut patch: RunPatch,
) -> Result<bool, AutoResolveError> {
    let from: Vec<RunState> = from.iter().copied().filter(|f| f.can_move_to(to)).collect();
    if from.is_empty() {
        return Ok(false);
    }
    if patch.updated_at_us == 0 {
        patch.updated_at_us = now_micros();
    }
    patch.ended_at_us = Some(to.is_terminal().then_some(patch.updated_at_us));
    match autoresolve_runs::set_state_with(conn, org, run_id, &from, to, patch).await {
        Err(InfraError::DbError(DbError::UniqueViolation)) => Err(AutoResolveError::RunInProgress),
        moved => Ok(moved?),
    }
}

/// The side effects of a committed move. They await the network and the global client, so they
/// never run inside a transaction or while a test holds the single SQLite connection.
pub(crate) async fn after_transition(org: &str, run_id: &str, to: RunState) {
    if to.is_terminal() {
        evidence::finish_run(org, run_id).await;
        siem_followup::on_run_ended(org, run_id, to);
    }
    incident::note_transition(org, run_id, to).await;
    notify_run_changed(org, run_id, to).await;
}

/// Redraws the run wherever it is shown outside the run page: its Slack card, if it has one.
pub(crate) async fn notify_run_changed(org: &str, run_id: &str, to: RunState) {
    slack::run_changed(org, run_id, to).await;
}

/// Inserts the run; `None` when its idempotency key started one, a run of its AutoResolve on the
/// same alert has not ended, on any node, or a system run's security case is closed.
pub(crate) async fn record_run_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    new: NewRun,
) -> Result<Option<RunRow>, AutoResolveError> {
    let txn = conn.begin().await?;
    let run = match autoresolve_runs::insert_in(&txn, new).await {
        Ok(run) => run,
        Err(InfraError::DbError(DbError::UniqueViolation)) => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    // The case row lock, taken after the new run's row, waits out a close in flight, which then
    // finds this run (approve::close_case).
    if let Some(case_id) = &run.incident_id {
        let case = alert_incidents::locked(&txn, &run.org, case_id).await?;
        let closed = case.is_some_and(|c| c.security_case && c.status == "resolved");
        if closed && run.requester == triggers::SYSTEM_REQUESTER {
            return Ok(None);
        }
    }
    txn.commit().await?;
    Ok(Some(run))
}

/// The connection ids a run may use: those it was started with.
pub(crate) fn run_connection_ids(run: &RunRow) -> Result<Vec<String>, AutoResolveError> {
    serde_json::from_str(&run.connection_ids).map_err(|e| AutoResolveError::Db(e.into()))
}

/// A saved AutoResolve's connections as it stored them; a run copies them at launch.
pub(crate) fn saved_connections(
    flow: &AutoResolveRow,
) -> Result<Vec<AutoResolveConnectionRef>, AutoResolveError> {
    let ids: Vec<String> =
        serde_json::from_str(&flow.connection_ids).map_err(|e| AutoResolveError::Db(e.into()))?;
    let names: HashMap<String, String> =
        serde_json::from_str(&flow.connection_names).map_err(|e| AutoResolveError::Db(e.into()))?;
    Ok(ids
        .into_iter()
        .map(|id| AutoResolveConnectionRef {
            name: names.get(&id).cloned().unwrap_or_default(),
            id,
            removed: false,
        })
        .collect())
}

/// The chosen ids once each, in order, checked in [ConnectionRefusal]'s order; `known` holds
/// the names a saved AutoResolve stored, so a connection removed since is named.
pub(crate) async fn validate_connections(
    source: &dyn ConnectionSource,
    org: &str,
    ids: &[String],
    known: &HashMap<String, String>,
) -> Result<Vec<AutoResolveConnectionRef>, ConnectionRefusal> {
    let cap = get_o2_config().autoresolve.max_connections;
    let ids = ids.iter().map(|id| id.trim()).filter(|id| !id.is_empty());
    let ids = distinct_within(ids, cap).ok_or(ConnectionRefusal::TooMany(cap))?;
    if ids.is_empty() {
        return Err(ConnectionRefusal::NoneChosen);
    }
    let mut found = Vec::with_capacity(ids.len());
    for id in ids {
        let toolset = source
            .toolset(org, &id)
            .await
            .map_err(ConnectionRefusal::Db)?;
        found.push((id, toolset));
    }
    let missing: Vec<&String> = found
        .iter()
        .filter(|(_, toolset)| toolset.is_none())
        .map(|(id, _)| id)
        .collect();
    if !missing.is_empty() {
        let removed: Vec<AutoResolveConnectionRef> = missing
            .into_iter()
            .filter_map(|id| {
                known.get(id).map(|name| AutoResolveConnectionRef {
                    id: id.clone(),
                    name: name.clone(),
                    removed: true,
                })
            })
            .collect();
        return Err(if removed.is_empty() {
            ConnectionRefusal::Unknown
        } else {
            ConnectionRefusal::Removed {
                connections: removed,
            }
        });
    }
    let chosen: Vec<(AutoResolveConnectionRef, ToolsetFit)> = found
        .into_iter()
        .filter_map(|(id, toolset)| toolset.map(|t| (id, t)))
        .map(|(id, (name, fit))| {
            let connection = AutoResolveConnectionRef {
                id,
                name,
                removed: false,
            };
            (connection, fit)
        })
        .collect();
    let mut unusable = chosen
        .iter()
        .filter_map(|(c, fit)| ConnectionRefusal::unusable(c.clone(), *fit));
    if let Some(refusal) = unusable.next() {
        return Err(refusal);
    }
    Ok(chosen.into_iter().map(|(c, _)| c).collect())
}

/// Connection names by id, as the `connection_names` columns store them.
pub(crate) fn names_json(connections: &[AutoResolveConnectionRef]) -> serde_json::Result<String> {
    let names: BTreeMap<&str, &str> = connections
        .iter()
        .map(|c| (c.id.as_str(), c.name.as_str()))
        .collect();
    serde_json::to_string(&names)
}

/// When a plan shown at `now_us` lapses unless someone decides on it.
pub(crate) fn approval_deadline_us(now_us: i64) -> i64 {
    let wait_us = get_o2_config()
        .autoresolve
        .approval_wait_minutes
        .saturating_mul(60_000_000);
    now_us.saturating_add(i64::try_from(wait_us).unwrap_or(i64::MAX))
}

/// When a turn started at `now_us` is presumed dead.
pub(crate) fn turn_deadline_us(now_us: i64) -> i64 {
    let secs = get_o2_config().autoresolve.turn_timeout_secs;
    now_us.saturating_add(
        i64::try_from(secs)
            .unwrap_or(i64::MAX)
            .saturating_mul(1_000_000),
    )
}

/// The run token's lifetime: the turn timeout, capped where `mint` refuses.
pub(crate) fn token_ttl_secs() -> i64 {
    let secs = get_o2_config().autoresolve.turn_timeout_secs;
    i64::try_from(secs.clamp(1, MAX_TOKEN_TTL_SECS)).unwrap_or(1)
}

/// The steps of the chosen option in the run's current revision, by seq.
pub(crate) fn chosen_steps<'a>(run: &RunRow, steps: &'a [StepRow]) -> Vec<&'a StepRow> {
    let Some(option) = run.chosen_option_id.as_deref() else {
        return Vec::new();
    };
    let mut chosen: Vec<&StepRow> = steps
        .iter()
        .filter(|s| s.revision == run.revision && s.option_id.as_deref() == Some(option))
        .collect();
    chosen.sort_by_key(|s| s.seq);
    chosen
}

/// Other runs' changes to this run's MCPs sent at or after `since_us`, newest first.
pub(crate) async fn changed_since(
    run: &RunRow,
    since_us: i64,
) -> Result<Vec<StepRow>, AutoResolveError> {
    let ids = run_connection_ids(run)?;
    let conn = infra::db::get_orm_client_ro().await;
    let rows = autoresolve_steps::changed_since_with(
        conn,
        &run.org,
        &run.id,
        &ids,
        since_us,
        CHANGES_SHOWN,
    )
    .await?;
    Ok(rows)
}

/// Marks the approved steps among `chosen` as never run, once the run ended before them.
pub(crate) async fn mark_not_run<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    chosen: &[&StepRow],
) -> Result<u64, AutoResolveError> {
    let ids: Vec<String> = chosen
        .iter()
        .filter(|s| s.state == StepState::Approved.as_str())
        .map(|s| s.id.clone())
        .collect();
    let (from, to) = ([StepState::Approved], StepState::NotRun);
    Ok(autoresolve_steps::set_many(conn, org, &ids, &from, to).await?)
}

/// Refuses a run none of whose connections is left; a saved AutoResolve says its MCPs are gone.
pub(crate) async fn require_connections(
    org: &str,
    connections: &[AutoResolveConnectionRef],
    saved: bool,
) -> Result<Vec<McpEntry>, AutoResolveError> {
    let ids: Vec<String> = connections.iter().map(|c| c.id.clone()).collect();
    match turn::load_tools(org, &ids).await {
        Err(AutoResolveError::NoConnections) if saved => Err(AutoResolveError::ConnectionsGone),
        loaded => loaded,
    }
}

/// Each id once, in first-seen order.
pub(crate) fn distinct_ids<'a>(ids: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    distinct_within(ids, usize::MAX).unwrap_or_default()
}

/// Stored text as JSON, or as a JSON string when it does not parse.
pub(crate) fn json_or_text(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_string()))
}

/// The sentence the run page, its Slack card and the model use for who started a run.
pub(crate) fn trigger_label(run: &RunRow) -> String {
    format!("Started by {}", trigger_by(run))
}

/// Who started a run, for a slot already labelled "Started by"; the alert or incident by the
/// name its context carries.
pub(crate) fn trigger_by(run: &RunRow) -> String {
    let context: Option<Value> = run
        .trigger_context
        .as_deref()
        .and_then(|c| serde_json::from_str(c).ok());
    let named = |key: &str| {
        context
            .as_ref()
            .and_then(|c| c.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(str::to_string)
    };
    match run.trigger_kind.as_str() {
        k if k == TriggerKind::Person.as_str() => run.requester.clone(),
        k if k == TriggerKind::Alert.as_str() => match named("alert_name") {
            Some(name) => format!("the alert {name}"),
            None => "an alert".to_string(),
        },
        k if k == TriggerKind::Incident.as_str() => match named("title") {
            Some(title) => format!("the incident {title}"),
            None => "an incident".to_string(),
        },
        _ => "OpenObserve".to_string(),
    }
}

pub(crate) async fn fail_unstarted(run: &RunRow, e: &AutoResolveError) {
    log::error!("[autoresolve] run {} could not start: {e}", run.id);
    let shown = match e {
        AutoResolveError::Db(_) => "The run could not start.".to_string(),
        e => e.to_string(),
    };
    let patch = RunPatch {
        error: Some(Some(shown)),
        ..Default::default()
    };
    let moved = transition(
        &run.org,
        &run.id,
        &[RunState::Investigating],
        RunState::Failed,
        patch,
    )
    .await;
    if let Err(e) = moved {
        log::error!("[autoresolve] run {} could not be failed: {e}", run.id);
    }
}

/// [start_person_run] on the subject given, scoped by [RunSubject::scope], or with `unblock` in
/// the run's context when set.
async fn start_person_run_with(
    org: &str,
    user_email: &str,
    goal: &str,
    connection_ids: &[String],
    subject: RunSubject,
    unblock: Option<Value>,
) -> Result<String, AutoResolveError> {
    let source = Listable {
        source: &LiveConnections,
        permitted: crate::ai_chat::grants::permitted_toolsets(org, user_email, "LIST").await?,
    };
    let connections = validate_connections(&source, org, connection_ids, &HashMap::new()).await?;
    let mut context = subject.context(org).await?;
    match unblock {
        Some(unblock) => {
            if let Some(context) = context.as_mut() {
                context["unblock"] = unblock;
            }
        }
        None => subject.scope(org, &mut context).await?,
    }
    let (incident_id, alert_id) = subject.into_ids();
    let started = start_run_for(
        org,
        goal,
        &connections,
        user_email,
        user_email,
        TriggerKind::Person,
        context,
        ApprovalChannel::Screen,
        autoresolve_runs::new_run_id(),
        None,
        incident_id,
        alert_id,
    )
    .await?;
    started.ok_or_else(|| AutoResolveError::Db(anyhow::anyhow!("a new run id was already taken")))
}

fn gate(flag: bool, licensed: bool, keys_ok: bool, secret_set: bool) -> Gate {
    match (flag, licensed && keys_ok && secret_set) {
        (false, _) => Gate::TurnedOff,
        (true, true) => Gate::Open,
        (true, false) => Gate::NotReady,
    }
}

/// Each id once, in first-seen order; `None` as soon as more than `cap` distinct ids appear,
/// because a request body may carry any number of ids.
fn distinct_within<'a>(ids: impl IntoIterator<Item = &'a str>, cap: usize) -> Option<Vec<String>> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in ids {
        if seen.insert(id) {
            if out.len() == cap {
                return None;
            }
            out.push(id.to_string());
        }
    }
    Some(out)
}

fn removed_text(connections: &[AutoResolveConnectionRef]) -> String {
    let names: Vec<String> = connections.iter().map(|c| c.name.clone()).collect();
    let (verb, them) = if names.len() == 1 {
        ("was", "it")
    } else {
        ("were", "them")
    };
    format!(
        "{} {verb} removed. Take {them} out of this AutoResolve or add {them} again.",
        capitalized(&named_mcps(&names))
    )
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use infra::table::autoresolve_runs;
    use serde_json::json;

    use super::*;
    use crate::autoresolve::test_support::{ORG, memory_db, new_run, new_step};

    #[tokio::test]
    async fn unblock_reverses_only_a_confirmed_change_to_the_value() {
        let context = json!({"candidate_entities": [
            {"kind": "ip", "value": "10.0.0.2"}, {"kind": "ip", "value": "10.0.0.3"}
        ]});
        // (run state, change step state, value, unblockable)
        let cases = [
            (RunState::Worked, StepState::Done, "10.0.0.2", true),
            (RunState::Worked, StepState::Done, "10.0.0.3", false),
            (RunState::Worked, StepState::Done, "10.0.0.9", false),
            (
                RunState::WaitingApproval,
                StepState::Proposed,
                "10.0.0.2",
                false,
            ),
            (RunState::StepFailed, StepState::Failed, "10.0.0.2", false),
        ];
        for (state, step_state, value, want) in cases {
            let db = memory_db().await;
            let run = NewRun {
                incident_id: Some("case1".into()),
                trigger_context: Some(context.to_string()),
                ..new_run("r1")
            };
            autoresolve_runs::insert_with(&db, run).await.unwrap();
            let step = autoresolve_steps::NewStep {
                arguments: json!({"ip": "10.0.0.2"}).to_string(),
                ..new_step("r1", "s1", "A", 1, "c1", "fw")
            };
            autoresolve_steps::insert_many(&db, vec![step])
                .await
                .unwrap();
            let ids = ["s1".to_string()];
            let from = [StepState::Proposed];
            autoresolve_steps::set_many(&db, ORG, &ids, &from, step_state)
                .await
                .unwrap();
            let patch = RunPatch {
                chosen_option_id: Some(Some("A".into())),
                ..Default::default()
            };
            let investigating = [RunState::Investigating];
            autoresolve_runs::set_state_with(&db, ORG, "r1", &investigating, state, patch)
                .await
                .unwrap();
            let got = unblockable_with(&db, ORG, "r1", value).await;
            assert_eq!(got.is_ok(), want, "{state:?} {value}: {got:?}");
        }
    }

    #[tokio::test]
    async fn trigger_by_names_what_started_the_run() {
        let db = memory_db().await;
        autoresolve_runs::insert_with(&db, new_run("r1"))
            .await
            .unwrap();
        let base = autoresolve_runs::get_with(&db, ORG, "r1")
            .await
            .unwrap()
            .unwrap();
        let alert = json!({"alert_name": " CPU high "}).to_string();
        let blank = json!({"alert_name": "  "}).to_string();
        let incident = json!({"title": "EU1 down"}).to_string();
        let cases = [
            ("person", "person", None, "rita@example.com"),
            ("named alert", "alert", Some(&alert), "the alert CPU high"),
            ("blank alert name", "alert", Some(&blank), "an alert"),
            (
                "named incident",
                "incident",
                Some(&incident),
                "the incident EU1 down",
            ),
            ("incident without context", "incident", None, "an incident"),
            ("unknown kind", "webhook", None, "OpenObserve"),
        ];
        for (case, kind, context, want) in cases {
            let run = RunRow {
                trigger_kind: kind.into(),
                trigger_context: context.cloned(),
                ..base.clone()
            };
            assert_eq!(trigger_by(&run), want, "{case}");
        }
    }

    /// `c1` "code-host" and `c2` "k8s" are MCP connections, `c3` "runner" a skill toolset and `c4`
    /// "pager" a turned-off MCP; counts the lookups made.
    #[derive(Default)]
    struct Toolsets(AtomicUsize);

    #[async_trait::async_trait]
    impl ConnectionSource for Toolsets {
        async fn get(
            &self,
            _org: &str,
            _key: &str,
        ) -> anyhow::Result<Option<AutoResolveConnection>> {
            unreachable!("the check reads toolsets of any kind")
        }

        async fn toolset(
            &self,
            _org: &str,
            id: &str,
        ) -> anyhow::Result<Option<(String, ToolsetFit)>> {
            self.0.fetch_add(1, Ordering::Relaxed);
            Ok(match id {
                "c1" => Some(("code-host".into(), ToolsetFit::Mcp)),
                "c2" => Some(("k8s".into(), ToolsetFit::Mcp)),
                "c3" => Some(("runner".into(), ToolsetFit::NotMcp)),
                "c4" => Some(("pager".into(), ToolsetFit::TurnedOff)),
                _ => None,
            })
        }
    }

    #[tokio::test]
    async fn a_run_takes_one_to_the_cap_of_known_mcp_connections() {
        let over_cap: Vec<String> = (0..21).map(|i| format!("x{i}")).collect();
        let huge: Vec<String> = (0..100_000).map(|i| format!("x{i}")).collect();
        let ids = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<Vec<_>>();
        let known = HashMap::from([
            ("gone1".to_string(), "postgres".to_string()),
            ("gone2".to_string(), "redis".to_string()),
        ]);
        type Case = (
            &'static str,
            Vec<String>,
            Option<&'static [&'static str]>,
            Result<&'static [&'static str], &'static str>,
        );
        let unknown = Err("A chosen MCP no longer exists. Choose your MCPs again.");
        #[rustfmt::skip]
        let cases: [Case; 13] = [
            ("none", ids(&[" "]), None, Err("Choose at least one MCP.")),
            ("over the cap", over_cap, None, Err("Choose at most 20 MCPs.")),
            ("100k distinct ids", huge, None, Err("Choose at most 20 MCPs.")),
            ("an unknown id, before a skill one", ids(&["c3", "gone", "c1"]), None, unknown),
            ("a skill toolset", ids(&["c1", "c3"]), None, Err("runner is not an MCP. Choose an MCP.")),
            ("a turned-off MCP", ids(&["c1", "c4"]), None, Err("The pager MCP is turned off. Turn it on or choose another MCP.")),
            ("the first unusable one is named", ids(&["c4", "c3"]), None, Err("The pager MCP is turned off. Turn it on or choose another MCP.")),
            ("one removed since the save", ids(&["c1", "gone1"]), None, Err("The postgres MCP was removed. Take it out of this AutoResolve or add it again.")),
            ("two removed since the save", ids(&["gone1", "c1", "gone2"]), None, Err("The postgres and redis MCPs were removed. Take them out of this AutoResolve or add them again.")),
            ("duplicates collapse in order", ids(&["c2", " c1 ", "c2"]), None, Ok(&["k8s", "code-host"])),
            ("an MCP the caller cannot list", ids(&["c1", "c2"]), Some(&["ai_toolsets:c1"]), unknown),
            ("a skill toolset the caller cannot list", ids(&["c1", "c3"]), Some(&["ai_toolsets:c1"]), unknown),
            ("every toolset of the org listable", ids(&["c2", "c1"]), Some(&["ai_toolsets:_all_acme"]), Ok(&["k8s", "code-host"])),
        ];
        for (case, chosen, listable, want) in cases {
            let toolsets = Toolsets::default();
            let source = Listable {
                source: &toolsets,
                permitted: listable.map(|l| l.iter().map(|o| o.to_string()).collect()),
            };
            let got = validate_connections(&source, "acme", &chosen, &known).await;
            if matches!(got, Err(ConnectionRefusal::TooMany(_))) {
                assert_eq!(toolsets.0.load(Ordering::Relaxed), 0, "{case}: no lookup");
            }
            let got = got
                .as_ref()
                .map(|c| c.iter().map(|c| c.name.as_str()).collect::<Vec<_>>())
                .map_err(ToString::to_string);
            assert_eq!(
                got,
                want.map(<[&str]>::to_vec).map_err(str::to_string),
                "{case}"
            );
        }
    }

    /// The meta store CI configures through `ZO_META_STORE`, with the cipher toolset rows need.
    async fn meta_store_with_cipher() -> bool {
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return false;
        }
        ONCE.get_or_init(|| async {
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
            infra::table::cipher::boot(None).await.expect("cipher");
        })
        .await;
        true
    }

    #[tokio::test]
    async fn a_run_refuses_a_stored_mcp_that_signs_in_with_oauth() {
        if !meta_store_with_cipher().await {
            return;
        }
        let org = format!("ar_signin_{}", config::ider::uuid());
        let mut ids = HashMap::new();
        for (name, auth) in [
            ("k8s", json!({"type": "oauth_client_credentials"})),
            (
                "slack",
                json!({"type": "oauth_authorization_code", "app": "shared"}),
            ),
        ] {
            let id = config::ider::ksuid();
            let data = json!({"url": "https://mcp.example.com/mcp", "auth": auth});
            org_ai_toolsets::add(org_ai_toolsets::OrgToolset {
                id: id.clone(),
                org: org.clone(),
                name: name.into(),
                kind: "mcp".into(),
                description: None,
                data: Some(data.to_string()),
                created_by: "rita@example.com".into(),
                created_at: 1,
                updated_at: 1,
                region_only: false,
                origin_region: None,
                enabled: true,
                status_state: None,
                status_since: None,
                last_error: None,
                last_used_at: None,
            })
            .await
            .unwrap();
            ids.insert(name, id);
        }
        let none = HashMap::new();
        let check = |chosen: &[&str]| {
            let chosen: Vec<String> = chosen.iter().map(|name| ids[name].clone()).collect();
            let org = org.clone();
            let none = &none;
            async move { validate_connections(&LiveConnections, &org, &chosen, none).await }
        };
        let k8s = check(&["k8s"]).await.unwrap();
        assert_eq!(k8s[0].name, "k8s");
        for chosen in [&["slack"][..], &["k8s", "slack"]] {
            let refused = check(chosen).await.unwrap_err();
            assert_eq!(
                refused.to_string(),
                "slack signs in with OAuth, which AutoResolve can't use. Choose another MCP.",
                "{chosen:?}"
            );
        }
    }

    #[test]
    fn only_the_flag_turns_autoresolve_off_and_a_missing_part_leaves_it_not_ready() {
        let cases = [
            (true, true, true, true, Gate::Open),
            (false, true, true, true, Gate::TurnedOff),
            (false, false, false, false, Gate::TurnedOff),
            (true, false, true, true, Gate::NotReady),
            (true, true, false, true, Gate::NotReady),
            (true, true, true, false, Gate::NotReady),
        ];
        for (flag, licensed, keys_ok, secret_set, expected) in cases {
            assert_eq!(
                gate(flag, licensed, keys_ok, secret_set),
                expected,
                "flag={flag} licensed={licensed} keys_ok={keys_ok} secret_set={secret_set}"
            );
        }
    }
}
