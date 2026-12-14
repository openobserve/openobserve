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

//! Saved AutoResolves: a goal, its connections and the alerts it starts from, saved and attached
//! only by someone who may make changes through every one of its connections.

use std::{collections::HashMap, str::FromStr};

use config::{
    meta::autoresolve::{ApprovalChannel, RunState, TriggerKind, named_mcp},
    utils::time::now_micros,
};
use infra::{
    errors::{DbError, Error as InfraError},
    table::{
        autoresolve::{self as table, AutoResolvePatch, NewAutoResolve},
        autoresolve_corrections, autoresolve_runs, autoresolve_steps,
        autoresolve_triggers::{self as links, NewTrigger},
        entity::{autoresolve::Model as AutoResolveRow, autoresolve_triggers::Model as TriggerRow},
        org_ai_toolsets,
    },
};
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    slack::{
        self as ent_slack,
        insights::feed::settings::{self as slack_settings, LiveKv},
    },
    super_cluster::kv,
};
use sea_orm::{ConnectionTrait, DatabaseConnection, TransactionTrait};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    AutoResolveError, ConnectionRefusal, MAX_GOAL_CHARS, after_transition, analysis_wait,
    approve::{self, ApproveError, Approver, Seams},
    live::{AutoResolveConnectionRef, connection_ref},
    names_json, saved_connections, start_run_for, validate_connections,
};

/// The most alerts a new AutoResolve attaches to as it is created; each is one permission check.
pub const MAX_NEW_TRIGGERS: usize = 10;

const MAX_NAME_CHARS: usize = 100;
const MCP_KIND: &str = "mcp";
/// Why a run that waited for its analysis ended before it started.
const LINK_PAUSED: &str = "Its alert link was paused before this run started.";
const LINK_REMOVED: &str = "Its alert link was removed before this run started.";
const AUTORESOLVE_DELETED: &str = "Its AutoResolve was deleted before this run started.";

/// `POST …/autoresolve/saved` and `PUT …/saved/{id}`; `triggers` and `from_run_id` are read only
/// on create.
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct SavedInput {
    pub name: String,
    pub goal: String,
    pub connection_ids: Vec<String>,
    /// The alerts the new AutoResolve starts from, at most [MAX_NEW_TRIGGERS]; the caller is
    /// recorded as their approver and must also be allowed to edit AutoResolve.
    #[serde(default)]
    pub triggers: Vec<AttachInput>,
    /// The run this AutoResolve was saved from.
    #[serde(default)]
    pub from_run_id: Option<String>,
}

/// `POST …/saved/{id}/triggers`: one alert the AutoResolve starts from.
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct AttachInput {
    pub alert_id: String,
    /// `alert` runs it when the alert fires; `incident` proposes it in Slack on a new incident.
    pub kind: TriggerKind,
}

/// One alert a saved AutoResolve starts from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct SavedTrigger {
    pub id: String,
    /// `alert` or `incident`.
    pub kind: String,
    pub alert_id: String,
    /// Null when the alert is gone.
    pub alert_name: Option<String>,
    /// Whether the alert is switched on; null when the alert is gone.
    pub alert_enabled: Option<bool>,
    /// This link's own switch.
    pub enabled: bool,
    pub approved_by: Option<String>,
    pub approved_at_us: Option<i64>,
    /// Who switched this link off, and when; null while it is on or when nobody is recorded.
    pub paused_by: Option<String>,
    pub paused_at_us: Option<i64>,
}

/// One saved AutoResolve as its page shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct SavedView {
    pub id: String,
    pub name: String,
    pub goal: String,
    /// A removed connection is marked `removed`, under its name at the last save.
    pub connections: Vec<AutoResolveConnectionRef>,
    /// The alerts it starts from, oldest link first; empty when only a person starts it.
    pub triggers: Vec<SavedTrigger>,
    pub created_by: String,
    pub created_at_us: i64,
    pub updated_at_us: i64,
    pub from_run_id: Option<String>,
    /// This region holds the scheduler claim, so its alert and incident links fire.
    pub triggers_fire_here: bool,
}

/// `GET …/autoresolve/saved/{id}`: the AutoResolve and who may approve changes through its MCPs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct SavedDetail {
    #[serde(flatten)]
    pub autoresolve: SavedView,
    pub approvers: Vec<Approver>,
}

/// `GET …/autoresolve/saved`, sorted by name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct SavedList {
    pub autoresolve: Vec<SavedView>,
}

/// Why a saved AutoResolve was not changed; every message but `Db` is one sentence a person reads.
#[derive(Debug, thiserror::Error)]
pub enum SavedError {
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Connections(ConnectionRefusal),
    #[error("Saved AutoResolve not found.")]
    NotFound,
    #[error("An AutoResolve with this name already exists.")]
    NameTaken,
    #[error(
        "You need permission to make changes through {}.",
        named_mcp(&connection.name)
    )]
    NoPermission {
        connection: AutoResolveConnectionRef,
        approvers: Vec<Approver>,
    },
    #[error(
        "Slack approval is not available on this deployment, so an AutoResolve cannot be attached to an alert."
    )]
    SlackOff,
    #[error("Choose a Slack channel for approvals in the Slack app settings.")]
    NoSlackChannel,
    #[error("Slack settings could not be read; try again.")]
    SlackUnreadable,
    #[error("This AutoResolve changed; reload it and try again.")]
    Changed,
    #[error("This AutoResolve already starts from this alert.")]
    AlreadyLinked,
    #[error(
        "{name} already starts when this alert fires. An alert that opens incidents can start only one AutoResolve."
    )]
    AlertHasAutoResolve { name: String },
    #[error("Only someone who may edit AutoResolve can attach it to an alert.")]
    CannotAttach,
    #[error("This AutoResolve already has a run in progress.")]
    RunInProgress,
    #[error(
        "You do not have access to {}, so you cannot run this AutoResolve.",
        named_mcp(&.0.name)
    )]
    NotListable(AutoResolveConnectionRef),
    #[error(transparent)]
    Run(AutoResolveError),
    #[error(transparent)]
    Db(anyhow::Error),
}

impl From<InfraError> for SavedError {
    fn from(e: InfraError) -> Self {
        match e {
            InfraError::DbError(DbError::UniqueViolation) => Self::NameTaken,
            e => Self::Db(e.into()),
        }
    }
}

impl From<sea_orm::DbErr> for SavedError {
    fn from(e: sea_orm::DbErr) -> Self {
        Self::Db(e.into())
    }
}

impl From<ConnectionRefusal> for SavedError {
    fn from(e: ConnectionRefusal) -> Self {
        match e {
            ConnectionRefusal::Db(e) => Self::Db(e),
            e => Self::Connections(e),
        }
    }
}

impl From<ApproveError> for SavedError {
    fn from(e: ApproveError) -> Self {
        match e {
            ApproveError::Db(e) => Self::Db(e),
            e => Self::Db(anyhow::anyhow!(e.to_string())),
        }
    }
}

/// What a save checks outside the AutoResolve tables; tests pass a fixture.
#[async_trait::async_trait]
pub(crate) trait SavedFacts: Send + Sync {
    /// Slack runs on this deployment; a super cluster or the Slack flag turns it off.
    fn slack_on(&self, org: &str) -> bool;
    /// The org chose a Slack channel, where triggered runs ask for approval.
    async fn has_slack_channel(&self, org: &str) -> anyhow::Result<bool>;
    /// `None` when the org has no such alert.
    async fn alert(&self, org: &str, alert_id: &str) -> Option<AlertFacts>;
}

/// What a link and a saved AutoResolve's page read from the alert a link names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AlertFacts {
    pub name: String,
    pub is_real_time: bool,
    pub enabled: bool,
    pub creates_incident: bool,
}

/// The production [SavedFacts]: the Slack insights settings and the alert store.
pub(crate) struct LiveSavedFacts;

#[async_trait::async_trait]
impl SavedFacts for LiveSavedFacts {
    fn slack_on(&self, org: &str) -> bool {
        slack_approval_available(org)
    }

    async fn has_slack_channel(&self, org: &str) -> anyhow::Result<bool> {
        let (settings, _) = slack_settings::load(&LiveKv, org).await?;
        Ok(settings.channel.is_some())
    }

    async fn alert(&self, org: &str, alert_id: &str) -> Option<AlertFacts> {
        let id = svix_ksuid::Ksuid::from_str(alert_id).ok()?;
        let alert = crate::alerts::alert::get_by_id_db(org, id).await.ok()?;
        Some(AlertFacts {
            name: alert.name,
            is_real_time: alert.is_real_time,
            enabled: alert.enabled,
            creates_incident: alert.creates_incident,
        })
    }
}

/// The approve seams plus [SavedFacts].
pub(crate) struct SavedSeams<'a> {
    pub approve: Seams<'a>,
    pub facts: &'a dyn SavedFacts,
}

impl SavedSeams<'static> {
    pub(crate) async fn live() -> Self {
        Self {
            approve: Seams::live().await,
            facts: &LiveSavedFacts,
        }
    }
}

/// A checked input: trimmed text, each connection once with its name.
struct Valid {
    name: String,
    goal: String,
    connections: Vec<AutoResolveConnectionRef>,
}

impl Valid {
    fn ids(&self) -> Vec<String> {
        self.connections.iter().map(|c| c.id.clone()).collect()
    }
}

/// A checked link input: an alert that exists and may start this AutoResolve.
struct Attach {
    kind: TriggerKind,
    alert_id: String,
}

/// The org's saved AutoResolves, by name.
pub async fn list(org: &str) -> Result<SavedList, SavedError> {
    let rows = table::list(org).await?;
    Ok(SavedList {
        autoresolve: views(org, rows).await?,
    })
}

/// The org's saved AutoResolves with a link to this alert, by name.
pub async fn list_for_alert(org: &str, alert_id: &str) -> Result<SavedList, SavedError> {
    let rows = table::list_for_alerts(org, &[alert_id.to_string()]).await?;
    Ok(SavedList {
        autoresolve: views(org, rows).await?,
    })
}

pub async fn get(org: &str, id: &str) -> Result<SavedDetail, SavedError> {
    let autoresolve = view_of(org, id).await?;
    let ids: Vec<String> = autoresolve
        .connections
        .iter()
        .filter(|c| !c.removed)
        .map(|c| c.id.clone())
        .collect();
    let approvers = approve::approvers_for(org, &ids).await;
    Ok(SavedDetail {
        autoresolve,
        approvers,
    })
}

/// Saves a new AutoResolve; each of its `triggers` starts on, approved by the saver.
pub async fn save(org: &str, email: &str, input: SavedInput) -> Result<SavedView, SavedError> {
    let row = save_with(&SavedSeams::live().await, org, email, input).await?;
    one_view(org, row).await
}

/// Edits the name, goal and connections; the links stay as they are.
pub async fn update(
    org: &str,
    email: &str,
    id: &str,
    input: SavedInput,
) -> Result<SavedView, SavedError> {
    let row = update_with(&SavedSeams::live().await, org, email, id, input).await?;
    one_view(org, row).await
}

/// Attaches the AutoResolve to an alert as the caller's approval; it runs from the next firing.
pub async fn add_trigger(
    org: &str,
    email: &str,
    id: &str,
    input: AttachInput,
) -> Result<SavedView, SavedError> {
    add_trigger_with(&SavedSeams::live().await, org, email, id, input).await?;
    view_of(org, id).await
}

/// Pauses one link, or resumes it; a link nobody approved takes the caller's approval.
pub async fn set_trigger_enabled(
    org: &str,
    email: &str,
    id: &str,
    trigger_id: &str,
    enabled: bool,
) -> Result<SavedView, SavedError> {
    let seams = SavedSeams::live().await;
    set_trigger_enabled_with(&seams, org, email, id, trigger_id, enabled).await?;
    view_of(org, id).await
}

/// Removes one link; the AutoResolve and its other links stay.
pub async fn remove_trigger(
    org: &str,
    id: &str,
    trigger_id: &str,
) -> Result<SavedView, SavedError> {
    let db = infra::db::get_orm_client_rw().await;
    remove_trigger_with(db, org, id, trigger_id).await?;
    view_of(org, id).await
}

/// The alert one link names, so the caller's right to update that alert can be checked.
pub async fn trigger_alert_id(org: &str, id: &str, trigger_id: &str) -> Result<String, SavedError> {
    let db = infra::db::get_orm_client_rw().await;
    let link = links::get_with(db, org, id, trigger_id).await?;
    link.map(|l| l.alert_id).ok_or(SavedError::NotFound)
}

/// Deletes the AutoResolve with its links and its corrections, which no other AutoResolve reads.
pub async fn delete(org: &str, id: &str) -> Result<(), SavedError> {
    delete_with(infra::db::get_orm_client_rw().await, org, id).await
}

/// Starts a run of the AutoResolve as the caller; on an incident, it is the incident's one live
/// run. `approval` is Slack when the caller clicked Run on a Slack proposal.
pub async fn run_saved(
    org: &str,
    email: &str,
    id: &str,
    incident_id: Option<String>,
    approval: ApprovalChannel,
) -> Result<String, SavedError> {
    let row = table::get(org, id).await?.ok_or(SavedError::NotFound)?;
    let connections = saved_connections(&row).map_err(SavedError::Run)?;
    // A person runs it as themselves, so only over the MCPs they may list, as a new run checks.
    let permitted = approve::permitted_connections(org, email, "LIST")
        .await
        .map_err(SavedError::Db)?;
    if let Some(c) = first_unlisted(org, &connections, permitted.as_deref()) {
        return Err(SavedError::NotListable(c.clone()));
    }
    let context = match &incident_id {
        Some(incident) => Some(
            super::triggers::incident_context(org, incident)
                .await
                .map_err(SavedError::Run)?,
        ),
        None => None,
    };
    let started = start_run_for(
        org,
        &row.goal,
        &connections,
        email,
        email,
        TriggerKind::Person,
        context,
        approval,
        autoresolve_runs::new_run_id(),
        Some(row.id),
        incident_id,
    )
    .await
    .map_err(SavedError::Run)?;
    // The key is new and the incident's refusal is an error, so only the
    // one-live-run-per-AutoResolve index can refuse the insert here.
    started.ok_or(SavedError::RunInProgress)
}

/// The first connection the caller may not list; `None` permits every one.
fn first_unlisted<'a>(
    org: &str,
    connections: &'a [AutoResolveConnectionRef],
    permitted: Option<&[String]>,
) -> Option<&'a AutoResolveConnectionRef> {
    connections
        .iter()
        .find(|c| !approve::is_permitted(org, &c.id, permitted))
}

/// Whether triggered runs can ask for approval in Slack on this deployment.
pub fn slack_approval_available(org: &str) -> bool {
    ent_slack::enabled_for(org)
}

/// Whether the org chose the Slack channel triggered runs ask in; false when Slack is off or
/// its settings cannot be read.
pub async fn has_slack_channel(org: &str) -> bool {
    require_slack_channel(&LiveSavedFacts, org).await.is_ok()
}

/// Whether this region holds the scheduler claim, as `jobs` reads it; only for the notice,
/// never a lock.
pub async fn triggers_fire_here() -> bool {
    if !get_o2_config().super_cluster.enabled {
        return true;
    }
    let claim = match kv::scheduler::get_job_cluster().await {
        Ok(name) => name,
        Err(e) => {
            log::error!("[autoresolve] could not read the job cluster: {e}");
            return false;
        }
    };
    !claim.is_empty() && claim == config::get_cluster_name()
}

/// Checks a create body's `triggers` before any of their alerts is read: at most
/// [MAX_NEW_TRIGGERS], and the caller may edit AutoResolve, as the attach route requires.
pub async fn check_new_triggers(
    org: &str,
    email: &str,
    input: &SavedInput,
) -> Result<(), SavedError> {
    check_new_triggers_with(&SavedSeams::live().await, org, email, input).await
}

pub(crate) async fn check_new_triggers_with(
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    input: &SavedInput,
) -> Result<(), SavedError> {
    if input.triggers.is_empty() {
        return Ok(());
    }
    if input.triggers.len() > MAX_NEW_TRIGGERS {
        return Err(SavedError::Invalid(format!(
            "A new AutoResolve attaches to at most {MAX_NEW_TRIGGERS} alerts; attach the others from its page."
        )));
    }
    match approve::may_edit_module_with(&seams.approve, org, email).await? {
        true => Ok(()),
        false => Err(SavedError::CannotAttach),
    }
}

pub(crate) async fn save_with(
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    input: SavedInput,
) -> Result<AutoResolveRow, SavedError> {
    let db = seams.approve.db;
    let from_run_id = input
        .from_run_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    let known = match &from_run_id {
        Some(run_id) => run_connection_names(db, org, run_id).await?,
        None => HashMap::new(),
    };
    let valid = validate(seams, org, &input, &known).await?;
    if let Some(run_id) = &from_run_id
        && autoresolve_runs::get_with(db, org, run_id).await?.is_none()
    {
        return Err(invalid(
            "The run this AutoResolve is saved from was not found.",
        ));
    }
    let mut attach: Vec<Attach> = Vec::with_capacity(input.triggers.len());
    for link in &input.triggers {
        let link = check_attach(seams, org, link, None).await?;
        if !attach
            .iter()
            .any(|a| a.kind == link.kind && a.alert_id == link.alert_id)
        {
            attach.push(link);
        }
    }
    if !attach.is_empty() {
        require_slack(seams.facts, org)?;
    }
    require_approve(seams, org, email, &valid.connections).await?;
    if !attach.is_empty() {
        require_slack_channel(seams.facts, org).await?;
    }
    let now = now_micros();
    let email = email.trim().to_string();
    let new = NewAutoResolve {
        id: autoresolve_runs::new_run_id(),
        org: org.to_string(),
        region: crate::downtimes::notify::this_region(),
        connection_ids: ids_json(&valid.ids())?,
        connection_names: stored_names_json(&valid.connections)?,
        name: valid.name,
        goal: valid.goal,
        created_by: email.clone(),
        from_run_id,
        now_us: now,
    };
    let txn = db.begin().await?;
    let row = table::insert_with(&txn, new).await?;
    for link in attach {
        insert_link(&txn, &row, link, &email, now).await?;
    }
    txn.commit().await?;
    Ok(row)
}

pub(crate) async fn update_with(
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    id: &str,
    input: SavedInput,
) -> Result<AutoResolveRow, SavedError> {
    let db = seams.approve.db;
    let row = table::get_with(db, org, id)
        .await?
        .ok_or(SavedError::NotFound)?;
    let known = stored_names(&row.connection_names)?;
    let valid = validate(seams, org, &input, &known).await?;
    require_approve(seams, org, email, &valid.connections).await?;
    let patch = AutoResolvePatch {
        connection_ids: Some(ids_json(&valid.ids())?),
        connection_names: Some(stored_names_json(&valid.connections)?),
        name: Some(valid.name),
        goal: Some(valid.goal),
        updated_at_us: now_micros(),
        ..Default::default()
    };
    write_unchanged(db, org, &row, patch).await
}

pub(crate) async fn add_trigger_with(
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    id: &str,
    input: AttachInput,
) -> Result<TriggerRow, SavedError> {
    let row = table::get_with(seams.approve.db, org, id)
        .await?
        .ok_or(SavedError::NotFound)?;
    add_trigger_on(seams, org, email, row, input).await
}

/// [add_trigger_with] on the row as it was read; an edit since that read refuses the link, so
/// nothing is attached over connections nobody checked.
pub(crate) async fn add_trigger_on(
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    row: AutoResolveRow,
    input: AttachInput,
) -> Result<TriggerRow, SavedError> {
    let db = seams.approve.db;
    let connections = stored_connections(seams, org, &row).await?;
    let link = check_attach(seams, org, &input, Some(&row.id)).await?;
    require_slack(seams.facts, org)?;
    require_approve(seams, org, email, &connections).await?;
    require_slack_channel(seams.facts, org).await?;
    let now = now_micros();
    let txn = db.begin().await?;
    let row = write_unchanged(&txn, org, &row, touched(now)).await?;
    let link = insert_link(&txn, &row, link, email.trim(), now).await?;
    txn.commit().await?;
    Ok(link)
}

pub(crate) async fn set_trigger_enabled_with(
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    id: &str,
    trigger_id: &str,
    enabled: bool,
) -> Result<TriggerRow, SavedError> {
    let db = seams.approve.db;
    let row = table::get_with(db, org, id)
        .await?
        .ok_or(SavedError::NotFound)?;
    let link = links::get_with(db, org, id, trigger_id)
        .await?
        .ok_or(SavedError::NotFound)?;
    let now = now_micros();
    if enabled {
        resume(seams, org, email, &row, &link, now).await?;
    } else if link.enabled {
        let txn = db.begin().await?;
        links::pause_with(&txn, org, &link.id, email.trim(), now).await?;
        let ended = analysis_wait::end_link_wait_with(&txn, &link, LINK_PAUSED, now).await;
        let ended = ended.map_err(SavedError::Run)?;
        txn.commit().await?;
        if let Some(run_id) = ended {
            after_transition(org, &run_id, RunState::Failed).await;
        }
    }
    links::get_with(db, org, id, trigger_id)
        .await?
        .ok_or(SavedError::NotFound)
}

/// Removes the link, and ends the run its alert started that still waits for its analysis.
pub(crate) async fn remove_trigger_with(
    db: &DatabaseConnection,
    org: &str,
    id: &str,
    trigger_id: &str,
) -> Result<(), SavedError> {
    let link = links::get_with(db, org, id, trigger_id)
        .await?
        .ok_or(SavedError::NotFound)?;
    let txn = db.begin().await?;
    if !links::remove_with(&txn, org, id, trigger_id).await? {
        return Err(SavedError::NotFound);
    }
    let ended = analysis_wait::end_link_wait_with(&txn, &link, LINK_REMOVED, now_micros()).await;
    let ended = ended.map_err(SavedError::Run)?;
    txn.commit().await?;
    if let Some(run_id) = ended {
        after_transition(org, &run_id, RunState::Failed).await;
    }
    Ok(())
}

/// Deletes the row, its links and its corrections, and ends its run that still waits for an
/// analysis: that run would otherwise start for an AutoResolve that is gone.
pub(crate) async fn delete_with(
    db: &DatabaseConnection,
    org: &str,
    id: &str,
) -> Result<(), SavedError> {
    let txn = db.begin().await?;
    if !table::delete_with(&txn, org, id).await? {
        return Err(SavedError::NotFound);
    }
    links::delete_for_autoresolve_with(&txn, org, id).await?;
    autoresolve_corrections::delete_for_autoresolve_with(&txn, org, id).await?;
    let now = now_micros();
    let ended = analysis_wait::end_autoresolve_wait_with(&txn, org, id, AUTORESOLVE_DELETED, now);
    let ended = ended.await.map_err(SavedError::Run)?;
    txn.commit().await?;
    if let Some(run_id) = ended {
        after_transition(org, &run_id, RunState::Failed).await;
    }
    Ok(())
}

/// A link someone approved resumes for anyone who may update its alert, because the goal and
/// MCPs change only through a checked save; a link nobody approved takes the caller's approval.
async fn resume(
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    row: &AutoResolveRow,
    link: &TriggerRow,
    now: i64,
) -> Result<(), SavedError> {
    let db = seams.approve.db;
    let alert = require_alert(seams.facts, org, &link.alert_id).await?;
    if link.kind == TriggerKind::Alert.as_str() {
        single_automatic(db, org, &link.alert_id, &alert, Some(&row.id)).await?;
    }
    require_slack(seams.facts, org)?;
    if link.approved_by.is_some() {
        require_slack_channel(seams.facts, org).await?;
        links::resume_with(db, org, &link.id, None, now).await?;
        return Ok(());
    }
    let connections = stored_connections(seams, org, row).await?;
    require_approve(seams, org, email, &connections).await?;
    require_slack_channel(seams.facts, org).await?;
    let txn = db.begin().await?;
    write_unchanged(&txn, org, row, touched(now)).await?;
    let approved = Some((email.trim(), now));
    links::resume_with(&txn, org, &link.id, approved, now).await?;
    Ok(txn.commit().await?)
}

/// The link row of `attach`, on and approved by `email`; a second link to the same alert and
/// kind is [SavedError::AlreadyLinked].
async fn insert_link<C: ConnectionTrait>(
    conn: &C,
    row: &AutoResolveRow,
    attach: Attach,
    email: &str,
    now: i64,
) -> Result<TriggerRow, SavedError> {
    let new = NewTrigger {
        id: autoresolve_runs::new_run_id(),
        org: row.org.clone(),
        region: row.region.clone(),
        autoresolve_id: row.id.clone(),
        kind: attach.kind,
        alert_id: attach.alert_id,
        enabled: true,
        approved_by: Some(email.to_string()),
        approved_at_us: Some(now),
        created_by: email.to_string(),
        now_us: now,
    };
    match links::add_with(conn, new).await {
        Err(InfraError::DbError(DbError::UniqueViolation)) => Err(SavedError::AlreadyLinked),
        added => Ok(added?),
    }
}

/// The alert must exist and not be real-time, and an alert that opens incidents takes one
/// automatic AutoResolve; `autoresolve_id` is the one being attached, not counted against it.
async fn check_attach(
    seams: &SavedSeams<'_>,
    org: &str,
    input: &AttachInput,
    autoresolve_id: Option<&str>,
) -> Result<Attach, SavedError> {
    let alert_id = input.alert_id.trim();
    if alert_id.is_empty() {
        return Err(invalid("Choose the alert that starts this AutoResolve."));
    }
    if input.kind == TriggerKind::Person {
        return Err(invalid(
            "An AutoResolve is attached to an alert or to its incidents.",
        ));
    }
    let alert = require_alert(seams.facts, org, alert_id).await?;
    if input.kind == TriggerKind::Alert {
        single_automatic(seams.approve.db, org, alert_id, &alert, autoresolve_id).await?;
    }
    Ok(Attach {
        kind: input.kind,
        alert_id: alert_id.to_string(),
    })
}

/// A patch that only moves `updated_at_us`, so [write_unchanged] can refuse a stale read.
fn touched(now: i64) -> AutoResolvePatch {
    AutoResolvePatch {
        updated_at_us: now,
        ..Default::default()
    }
}

/// Writes `patch` only while the row is as `row` read it; a concurrent edit is
/// [SavedError::Changed], so a link is never added over connections nobody checked.
async fn write_unchanged<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    row: &AutoResolveRow,
    mut patch: AutoResolvePatch,
) -> Result<AutoResolveRow, SavedError> {
    patch.updated_at_us = patch.updated_at_us.max(row.updated_at_us + 1);
    patch.if_updated_at_us = Some(row.updated_at_us);
    if !table::update_with(conn, org, &row.id, patch).await? {
        let exists = table::get_with(conn, org, &row.id).await?.is_some();
        return Err(if exists {
            SavedError::Changed
        } else {
            SavedError::NotFound
        });
    }
    table::get_with(conn, org, &row.id)
        .await?
        .ok_or(SavedError::NotFound)
}

/// With Slack off no channel setting helps, and a triggered run would only lapse.
fn require_slack(facts: &dyn SavedFacts, org: &str) -> Result<(), SavedError> {
    match facts.slack_on(org) {
        true => Ok(()),
        false => Err(SavedError::SlackOff),
    }
}

async fn require_slack_channel(facts: &dyn SavedFacts, org: &str) -> Result<(), SavedError> {
    require_slack(facts, org)?;
    match facts.has_slack_channel(org).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(SavedError::NoSlackChannel),
        Err(e) => {
            log::error!("[autoresolve] Slack settings of org {org} could not be read: {e}");
            Err(SavedError::SlackUnreadable)
        }
    }
}

/// The alert a link names: it must exist, and a real-time alert never starts a run.
async fn require_alert(
    facts: &dyn SavedFacts,
    org: &str,
    alert_id: &str,
) -> Result<AlertFacts, SavedError> {
    let Some(alert) = facts.alert(org, alert_id).await else {
        return Err(invalid("The chosen alert no longer exists."));
    };
    if alert.is_real_time {
        return Err(invalid("A real-time alert cannot start an AutoResolve."));
    }
    Ok(alert)
}

/// An incident takes one run, so an alert that opens incidents starts one AutoResolve; read
/// then write with no lock, and the firing order settles two attaches that both pass.
async fn single_automatic(
    db: &DatabaseConnection,
    org: &str,
    alert_id: &str,
    alert: &AlertFacts,
    except_id: Option<&str>,
) -> Result<(), SavedError> {
    if !alert.creates_incident {
        return Ok(());
    }
    let region = crate::downtimes::notify::this_region();
    let started =
        table::list_triggered_with(db, org, &region, TriggerKind::Alert, alert_id).await?;
    let other = started
        .into_iter()
        .find(|t| Some(t.autoresolve.id.as_str()) != except_id);
    match other {
        Some(t) => Err(SavedError::AlertHasAutoResolve {
            name: t.autoresolve.name,
        }),
        None => Ok(()),
    }
}

fn invalid(message: &str) -> SavedError {
    SavedError::Invalid(message.to_string())
}

/// `known` holds the last names of connections the org may have removed since.
async fn validate(
    seams: &SavedSeams<'_>,
    org: &str,
    input: &SavedInput,
    known: &HashMap<String, String>,
) -> Result<Valid, SavedError> {
    let (name, goal) = valid_text(input)?;
    let connections =
        validate_connections(seams.approve.connections, org, &input.connection_ids, known).await?;
    Ok(Valid {
        name: name.to_string(),
        goal: goal.to_string(),
        connections,
    })
}

/// The row's connections as the org has them now; one removed since the save is refused.
async fn stored_connections(
    seams: &SavedSeams<'_>,
    org: &str,
    row: &AutoResolveRow,
) -> Result<Vec<AutoResolveConnectionRef>, SavedError> {
    let ids = stored_ids(&row.connection_ids)?;
    let known = stored_names(&row.connection_names)?;
    Ok(validate_connections(seams.approve.connections, org, &ids, &known).await?)
}

async fn require_approve(
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    connections: &[AutoResolveConnectionRef],
) -> Result<(), SavedError> {
    let ids: Vec<String> = connections.iter().map(|c| c.id.clone()).collect();
    let Some(missing) = approve::first_unapproved_with(&seams.approve, org, email, &ids).await?
    else {
        return Ok(());
    };
    let Some(connection) = connections.iter().find(|c| c.id == missing).cloned() else {
        let e = anyhow::anyhow!("approve check named connection {missing}, which was not chosen");
        return Err(SavedError::Db(e));
    };
    let approvers =
        approve::approvers_for_with(&seams.approve, org, std::slice::from_ref(&missing)).await?;
    Err(SavedError::NoPermission {
        connection,
        approvers,
    })
}

/// The trimmed name and goal, each present and within its length.
fn valid_text(input: &SavedInput) -> Result<(&str, &str), SavedError> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err(invalid("Give the AutoResolve a name."));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(SavedError::Invalid(format!(
            "The name can be at most {MAX_NAME_CHARS} characters."
        )));
    }
    let goal = input.goal.trim();
    if goal.is_empty() {
        return Err(invalid("Describe what the AutoResolve should do."));
    }
    if goal.chars().count() > MAX_GOAL_CHARS {
        return Err(SavedError::Invalid(format!(
            "The goal can be at most {MAX_GOAL_CHARS} characters."
        )));
    }
    Ok((name, goal))
}

fn stored_ids(ids_json: &str) -> Result<Vec<String>, SavedError> {
    serde_json::from_str(ids_json).map_err(|e| SavedError::Db(e.into()))
}

fn ids_json(ids: &[String]) -> Result<String, SavedError> {
    serde_json::to_string(ids).map_err(|e| SavedError::Db(e.into()))
}

fn stored_names(names_json: &str) -> Result<HashMap<String, String>, SavedError> {
    serde_json::from_str(names_json).map_err(|e| SavedError::Db(e.into()))
}

fn stored_names_json(connections: &[AutoResolveConnectionRef]) -> Result<String, SavedError> {
    names_json(connections).map_err(|e| SavedError::Db(e.into()))
}

/// The connection keys the run's steps stored, by connection id.
async fn run_connection_names(
    db: &DatabaseConnection,
    org: &str,
    run_id: &str,
) -> Result<HashMap<String, String>, SavedError> {
    let steps = autoresolve_steps::list_for_run_with(db, org, run_id).await?;
    Ok(steps
        .into_iter()
        .map(|s| (s.connection_id, s.connection_name))
        .collect())
}

async fn view_of(org: &str, id: &str) -> Result<SavedView, SavedError> {
    let row = table::get(org, id).await?.ok_or(SavedError::NotFound)?;
    one_view(org, row).await
}

async fn one_view(org: &str, row: AutoResolveRow) -> Result<SavedView, SavedError> {
    let mut views = views(org, vec![row]).await?;
    views.pop().ok_or(SavedError::NotFound)
}

pub(crate) async fn views(
    org: &str,
    rows: Vec<AutoResolveRow>,
) -> Result<Vec<SavedView>, SavedError> {
    let names: HashMap<String, String> = org_ai_toolsets::list_kind_names(org, MCP_KIND)
        .await?
        .into_iter()
        .collect();
    let here = triggers_fire_here().await;
    let ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    let links = links::list_for_autoresolves(org, &ids).await?;
    let alerts = linked_alerts(org, &links).await?;
    let mut linked = saved_triggers(links, &alerts);
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let triggers = linked.remove(&row.id).unwrap_or_default();
        out.push(view(row, &names, triggers, here)?);
    }
    Ok(out)
}

/// The alerts the links name, as they are now, in one read; a gone alert has no entry.
async fn linked_alerts(
    org: &str,
    links: &[TriggerRow],
) -> Result<HashMap<String, AlertFacts>, SavedError> {
    let mut ids: Vec<&str> = links.iter().map(|link| link.alert_id.as_str()).collect();
    ids.sort_unstable();
    ids.dedup();
    let db = infra::db::get_orm_client_ro().await;
    let rows = infra::table::alerts::link_rows_by_ids(db, org, &ids).await?;
    let facts = |alert: infra::table::alerts::AlertLinkRow| AlertFacts {
        name: alert.name,
        is_real_time: alert.is_real_time,
        enabled: alert.enabled,
        creates_incident: alert.creates_incident,
    };
    Ok(rows.into_iter().map(|a| (a.id.clone(), facts(a))).collect())
}

/// Each AutoResolve's links, in the order read, each with its alert from `alerts`.
fn saved_triggers(
    links: Vec<TriggerRow>,
    alerts: &HashMap<String, AlertFacts>,
) -> HashMap<String, Vec<SavedTrigger>> {
    let mut out: HashMap<String, Vec<SavedTrigger>> = HashMap::new();
    for link in links {
        let alert = alerts.get(&link.alert_id);
        let of_row = out.entry(link.autoresolve_id.clone()).or_default();
        of_row.push(saved_trigger(link, alert));
    }
    out
}

fn saved_trigger(link: TriggerRow, alert: Option<&AlertFacts>) -> SavedTrigger {
    SavedTrigger {
        id: link.id,
        kind: link.kind,
        alert_id: link.alert_id,
        alert_name: alert.map(|a| a.name.clone()),
        alert_enabled: alert.map(|a| a.enabled),
        enabled: link.enabled,
        approved_by: link.approved_by,
        approved_at_us: link.approved_at_us,
        paused_by: link.paused_by,
        paused_at_us: link.paused_at_us,
    }
}

fn view(
    row: AutoResolveRow,
    names: &HashMap<String, String>,
    triggers: Vec<SavedTrigger>,
    triggers_fire_here: bool,
) -> Result<SavedView, SavedError> {
    let stored = stored_names(&row.connection_names)?;
    // Every save stores a name per id; a gone id without one cannot be shown by name.
    let connections = stored_ids(&row.connection_ids)?
        .into_iter()
        .filter_map(|id| {
            let last = stored.get(&id).cloned();
            if last.is_none() && !names.contains_key(&id) {
                log::error!(
                    "[autoresolve] {} stored no name for connection {id}",
                    row.id
                );
                return None;
            }
            Some(connection_ref(id, names, || last.unwrap_or_default()))
        })
        .collect();
    Ok(SavedView {
        id: row.id,
        name: row.name,
        goal: row.goal,
        connections,
        triggers,
        created_by: row.created_by,
        created_at_us: row.created_at_us,
        updated_at_us: row.updated_at_us,
        from_run_id: row.from_run_id,
        triggers_fire_here,
    })
}

#[cfg(test)]
mod tests {
    use infra::table::entity::{
        autoresolve::Entity as AutoResolve, autoresolve_triggers::Entity as Links,
    };
    use o2_enterprise::enterprise::ai::toolsets::AutoResolveConnection;
    use sea_orm::{EntityTrait, PaginatorTrait};

    use super::*;
    use crate::autoresolve::{
        ConnectionSource,
        approve::{ApproverFacts, Holders, RoleHolder},
        test_support::{ORG, RecordingTurns, memory_db, new_run},
    };

    const ADA: &str = "ada@example.com";
    const ALICE: &str = "alice@example.com";
    /// May not edit AutoResolve.
    const CARL: &str = "carl@example.com";
    const ALERT: &str = "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWz";
    const OTHER_ALERT: &str = "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWo";
    const REAL_TIME_ALERT: &str = "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWr";
    const PAUSED_ALERT: &str = "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWp";
    const INCIDENT_ALERT: &str = "2qJ0Rk1Xh5vBqT2Jd9eM8nV4cWi";
    const ON: Slack = Slack::Channel;
    const OFF: Slack = Slack::NoChannel;
    const UNREADABLE: Slack = Slack::Unreadable;
    const SLACK_OFF: Slack = Slack::Off;

    /// `c1` "github" and `c2` "k8s" unless `removed`; Alice holds approve on c1 alone, Ada is an
    /// org admin.
    struct Org {
        slack: Slack,
        removed: Option<&'static str>,
    }

    impl Org {
        fn with(slack: Slack) -> Self {
            Self {
                slack,
                removed: None,
            }
        }
    }

    #[async_trait::async_trait]
    impl ConnectionSource for Org {
        async fn get(&self, _org: &str, id: &str) -> anyhow::Result<Option<AutoResolveConnection>> {
            let name = match id {
                _ if self.removed == Some(id) => return Ok(None),
                "c1" => "github",
                "c2" => "k8s",
                _ => return Ok(None),
            };
            Ok(Some(AutoResolveConnection {
                id: id.to_string(),
                name: name.to_string(),
                url: format!("https://{name}.example"),
                read_headers: HashMap::new(),
                write_headers: HashMap::new(),
                fingerprint: format!("fp-{id}"),
            }))
        }
    }

    #[async_trait::async_trait]
    impl ApproverFacts for Org {
        async fn is_root(&self, _email: &str) -> bool {
            false
        }

        async fn is_org_admin(&self, _org: &str, email: &str) -> bool {
            email == ADA
        }

        fn openfga_on(&self) -> bool {
            true
        }

        fn checks_bypassed(&self) -> bool {
            false
        }

        async fn holds(&self, _org: &str, email: &str, connection: &str) -> anyhow::Result<bool> {
            Ok(email == ALICE && connection == "c1")
        }

        async fn has_module_access(&self, _org: &str, _email: &str) -> anyhow::Result<bool> {
            Ok(true)
        }

        async fn may_edit_module(&self, _org: &str, email: &str) -> anyhow::Result<bool> {
            Ok(email != CARL)
        }

        async fn holders(&self, _org: &str, _ids: &[String]) -> anyhow::Result<Holders> {
            let roles = vec![RoleHolder {
                name: "sre".to_string(),
                module_access: true,
            }];
            Ok(Holders {
                roles,
                groups: Vec::new(),
            })
        }
    }

    #[async_trait::async_trait]
    impl SavedFacts for Org {
        fn slack_on(&self, _org: &str) -> bool {
            self.slack != Slack::Off
        }

        async fn has_slack_channel(&self, _org: &str) -> anyhow::Result<bool> {
            match self.slack {
                Slack::NoChannel => Ok(false),
                Slack::Unreadable => Err(anyhow::anyhow!("settings store down")),
                Slack::Channel | Slack::Off => Ok(true),
            }
        }

        async fn alert(&self, _org: &str, alert_id: &str) -> Option<AlertFacts> {
            let known = [
                ALERT,
                OTHER_ALERT,
                REAL_TIME_ALERT,
                PAUSED_ALERT,
                INCIDENT_ALERT,
            ];
            known.contains(&alert_id).then(|| AlertFacts {
                name: "Checkout errors".to_string(),
                is_real_time: alert_id == REAL_TIME_ALERT,
                enabled: alert_id != PAUSED_ALERT,
                creates_incident: alert_id == INCIDENT_ALERT,
            })
        }
    }

    enum Then {
        Nothing,
        EditGoal,
        EditConnections,
        EditAfterRemoval,
        EditOverCap,
    }

    type Check = fn(&Result<AutoResolveRow, SavedError>, &[TriggerRow]) -> bool;

    /// The org's Slack: a channel chosen, none, settings unreadable, or Slack off with a channel.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Slack {
        Channel,
        NoChannel,
        Unreadable,
        Off,
    }

    fn attach(alert_id: &str, kind: TriggerKind) -> AttachInput {
        AttachInput {
            alert_id: alert_id.to_string(),
            kind,
        }
    }

    /// An AutoResolve over `connection_ids`, started by a person, or from [ALERT] when `linked`.
    fn input(linked: bool, connection_ids: &[&str]) -> SavedInput {
        SavedInput {
            name: "Restart stuck deploys".into(),
            goal: "restart the stuck deploy".into(),
            connection_ids: connection_ids.iter().map(|c| c.to_string()).collect(),
            triggers: match linked {
                true => vec![attach(ALERT, TriggerKind::Alert)],
                false => Vec::new(),
            },
            from_run_id: None,
        }
    }

    fn named(name: &str, triggers: Vec<AttachInput>) -> SavedInput {
        SavedInput {
            name: name.into(),
            triggers,
            ..input(false, &["c1", "c2"])
        }
    }

    fn denied_on_c2(got: &Result<AutoResolveRow, SavedError>, _links: &[TriggerRow]) -> bool {
        matches!(got, Err(SavedError::NoPermission { connection, approvers })
            if connection.name == "k8s" && !approvers.is_empty())
    }

    fn on_by_ada(link: &TriggerRow) -> bool {
        link.enabled && link.approved_by.as_deref() == Some(ADA) && link.approved_at_us.is_some()
    }

    fn saved_on_by_ada(got: &Result<AutoResolveRow, SavedError>, links: &[TriggerRow]) -> bool {
        got.is_ok() && matches!(links, [link] if on_by_ada(link))
    }

    fn seams<'a>(
        db: &'a DatabaseConnection,
        turns: &'a RecordingTurns,
        org: &'a Org,
    ) -> SavedSeams<'a> {
        SavedSeams {
            approve: Seams {
                db,
                turns,
                connections: org,
                facts: org,
            },
            facts: org,
        }
    }

    async fn links_of(db: &DatabaseConnection, id: &str) -> Vec<TriggerRow> {
        links::list_for_autoresolves_with(db, ORG, &[id.to_string()])
            .await
            .unwrap()
    }

    #[test]
    fn run_now_refuses_an_mcp_the_caller_may_not_list() {
        let refs = |ids: &[&str]| -> Vec<AutoResolveConnectionRef> {
            ids.iter()
                .map(|id| AutoResolveConnectionRef {
                    id: id.to_string(),
                    name: format!("n-{id}"),
                    removed: false,
                })
                .collect()
        };
        let saved = refs(&["c1", "c2"]);
        let only_c1 = vec!["ai_toolsets:c1".to_string()];
        let unlisted = first_unlisted(ORG, &saved, Some(&only_c1)).map(|c| c.id.as_str());
        assert_eq!(unlisted, Some("c2"));
        assert_eq!(
            first_unlisted(ORG, &saved, Some(&[])).map(|c| c.id.as_str()),
            Some("c1")
        );
        let all = vec![format!("ai_toolsets:_all_{ORG}")];
        assert!(first_unlisted(ORG, &saved, Some(&all)).is_none());
        assert!(first_unlisted(ORG, &saved, None).is_none());
        let msg = SavedError::NotListable(saved[1].clone()).to_string();
        assert!(msg.contains("n-c2"), "{msg}");
    }

    #[tokio::test]
    async fn save_needs_permission_on_every_connection_and_an_edit_moves_no_link() {
        #[rustfmt::skip]
        let cases: [(&str, &str, bool, Slack, Then, Check); 10] = [
            ("permission on both", ADA, false, OFF, Then::Nothing, |got, links| got.is_ok() && links.is_empty()),
            ("lacks one", ALICE, false, OFF, Then::Nothing, denied_on_c2),
            ("linked with channel", ADA, true, ON, Then::Nothing, saved_on_by_ada),
            ("linked without channel", ADA, true, OFF, Then::Nothing, |got, _| matches!(got, Err(SavedError::NoSlackChannel))),
            ("linked with Slack off", ADA, true, SLACK_OFF, Then::Nothing, |got, _| matches!(got, Err(SavedError::SlackOff))),
            ("slack settings unreadable", ADA, true, UNREADABLE, Then::Nothing, |got, _| matches!(got, Err(SavedError::SlackUnreadable))),
            ("goal edited", ADA, true, ON, Then::EditGoal, |got, links| saved_on_by_ada(got, links) && got.as_ref().is_ok_and(|f| f.goal == "restart it twice")),
            ("connections edited", ADA, true, ON, Then::EditConnections, |got, links| saved_on_by_ada(got, links) && got.as_ref().is_ok_and(|f| f.connection_ids == r#"["c1"]"#)),
            ("connection removed since the save", ADA, false, OFF, Then::EditAfterRemoval, |got, _| matches!(got, Err(SavedError::Connections(ConnectionRefusal::Removed { connections }))
                if matches!(connections.as_slice(), [c] if c.id == "c2" && c.name == "k8s" && c.removed))),
            ("more connections than the cap", ADA, false, OFF, Then::EditOverCap, |got, _| got.as_ref().is_err_and(|e| e.to_string() == "Choose at most 20 MCPs.")),
        ];
        for (name, saver, linked, slack, then, check) in cases {
            let db = memory_db().await;
            let (org, turns) = (Org::with(slack), RecordingTurns::default());
            let seams = seams(&db, &turns, &org);
            let saved = save_with(&seams, ORG, saver, input(linked, &["c1", "c2"])).await;
            if saved.is_err() {
                let rows = AutoResolve::find().count(&db).await.unwrap();
                let links = Links::find().count(&db).await.unwrap();
                assert_eq!((rows, links), (0, 0), "{name}: nothing saved");
            }
            let id = saved.as_ref().ok().map(|flow| flow.id.clone());
            let got = match (saved, then) {
                (Ok(flow), Then::EditGoal) => {
                    let edit = SavedInput {
                        goal: "restart it twice".into(),
                        ..input(false, &["c1", "c2"])
                    };
                    update_with(&seams, ORG, ADA, &flow.id, edit).await
                }
                (Ok(flow), Then::EditConnections) => {
                    update_with(&seams, ORG, ADA, &flow.id, input(false, &["c1"])).await
                }
                (Ok(flow), Then::EditAfterRemoval) => {
                    let org = Org {
                        slack,
                        removed: Some("c2"),
                    };
                    let seams = self::seams(&db, &turns, &org);
                    let edit = SavedInput {
                        goal: "restart it twice".into(),
                        ..input(false, &["c1", "c2"])
                    };
                    update_with(&seams, ORG, ADA, &flow.id, edit).await
                }
                (Ok(flow), Then::EditOverCap) => {
                    let ids: Vec<String> = (0..21).map(|i| format!("c{i}")).collect();
                    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
                    update_with(&seams, ORG, ADA, &flow.id, input(false, &ids)).await
                }
                (saved, _) => saved,
            };
            let links = match &id {
                Some(id) => links_of(&db, id).await,
                None => Vec::new(),
            };
            assert!(check(&got, &links), "{name}: {got:?} {links:?}");
        }
    }

    #[tokio::test]
    async fn a_link_is_added_only_by_someone_who_may_change_through_every_mcp() {
        type Refused = fn(&SavedError) -> bool;
        // (case, who, the org's Slack, an MCP removed since the save, the link, the refusal)
        type Case = (
            &'static str,
            &'static str,
            Slack,
            Option<&'static str>,
            AttachInput,
            Option<Refused>,
        );
        #[rustfmt::skip]
        let cases: [Case; 9] = [
            ("allowed on every MCP", ADA, ON, None, attach(ALERT, TriggerKind::Alert), None),
            ("suggested in Slack", ADA, ON, None, attach(ALERT, TriggerKind::Incident), None),
            ("lacks one MCP", ALICE, ON, None, attach(ALERT, TriggerKind::Alert), Some(|e| e.to_string() == "You need permission to make changes through the k8s MCP.")),
            ("alert gone", ADA, ON, None, attach("gone", TriggerKind::Alert), Some(|e| e.to_string() == "The chosen alert no longer exists.")),
            ("real-time alert", ADA, ON, None, attach(REAL_TIME_ALERT, TriggerKind::Incident), Some(|e| e.to_string() == "A real-time alert cannot start an AutoResolve.")),
            ("Slack off", ADA, SLACK_OFF, None, attach(ALERT, TriggerKind::Alert), Some(|e| matches!(e, SavedError::SlackOff))),
            ("no approvals channel", ADA, OFF, None, attach(ALERT, TriggerKind::Alert), Some(|e| matches!(e, SavedError::NoSlackChannel))),
            ("an MCP was removed", ADA, ON, Some("c2"), attach(ALERT, TriggerKind::Alert), Some(|e| matches!(e, SavedError::Connections(ConnectionRefusal::Removed { .. })))),
            ("no link kind", ADA, ON, None, attach(ALERT, TriggerKind::Person), Some(|e| matches!(e, SavedError::Invalid(_)))),
        ];
        for (name, who, slack, removed, link, refused) in cases {
            let db = memory_db().await;
            let (saver, turns) = (Org::with(OFF), RecordingTurns::default());
            let saving = seams(&db, &turns, &saver);
            let flow = save_with(&saving, ORG, ADA, input(false, &["c1", "c2"])).await;
            let flow = flow.unwrap();
            let org = Org { slack, removed };
            let seams = seams(&db, &turns, &org);
            let kind = link.kind;
            let got = add_trigger_with(&seams, ORG, who, &flow.id, link).await;
            let links = links_of(&db, &flow.id).await;
            match refused {
                Some(is_expected) => {
                    assert!(got.as_ref().is_err_and(is_expected), "{name}: {got:?}");
                    assert!(links.is_empty(), "{name}: nothing attached");
                }
                None => {
                    let link = got.unwrap();
                    assert_eq!(links, std::slice::from_ref(&link), "{name}");
                    assert!(
                        on_by_ada(&link) && link.kind == kind.as_str(),
                        "{name}: {link:?}"
                    );
                    let again = add_trigger_with(&seams, ORG, ADA, &flow.id, attach(ALERT, kind));
                    let again = again.await;
                    assert!(
                        matches!(again, Err(SavedError::AlreadyLinked)),
                        "{name}: {again:?}"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn a_link_is_not_added_over_an_edit_nobody_checked() {
        let db = memory_db().await;
        let (org, turns) = (Org::with(ON), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let read = save_with(&seams, ORG, ADA, input(false, &["c1", "c2"])).await;
        let read = read.unwrap();
        let edit = SavedInput {
            goal: "restart it twice".into(),
            ..input(false, &["c1", "c2"])
        };
        update_with(&seams, ORG, ADA, &read.id, edit).await.unwrap();
        let id = read.id.clone();
        let late = add_trigger_on(&seams, ORG, ADA, read, attach(ALERT, TriggerKind::Alert)).await;
        assert!(matches!(late, Err(SavedError::Changed)), "{late:?}");
        assert!(links_of(&db, &id).await.is_empty());
    }

    #[tokio::test]
    async fn a_link_pauses_for_anyone_and_resumes_without_approval_once_someone_approved_it() {
        let db = memory_db().await;
        let (org, turns) = (Org::with(ON), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let flow = save_with(&seams, ORG, ADA, input(true, &["c1", "c2"])).await;
        let flow = flow.unwrap();
        let link = links_of(&db, &flow.id).await.remove(0);
        let switch = |who: &'static str, slack: Slack, on: bool| {
            let (db, turns, flow, link) = (&db, &turns, &flow.id, &link.id);
            async move {
                let org = Org::with(slack);
                let seams = self::seams(db, turns, &org);
                set_trigger_enabled_with(&seams, ORG, who, flow, link, on).await
            }
        };

        let paused = switch(ALICE, SLACK_OFF, false).await.unwrap();
        assert!(!paused.enabled && paused.approved_by.as_deref() == Some(ADA));
        assert!(paused.paused_by.as_deref() == Some(ALICE) && paused.paused_at_us.is_some());
        let again = switch(ADA, SLACK_OFF, false).await.unwrap();
        assert_eq!(again, paused, "a second pause keeps the first");
        let no_channel = switch(ALICE, OFF, true).await;
        assert!(matches!(no_channel, Err(SavedError::NoSlackChannel)));
        let slack_off = switch(ALICE, SLACK_OFF, true).await;
        assert!(
            matches!(slack_off, Err(SavedError::SlackOff)),
            "{slack_off:?}"
        );
        let resumed = switch(ALICE, ON, true).await.unwrap();
        assert!(on_by_ada(&resumed), "Ada's approval stands: {resumed:?}");
        assert_eq!((&resumed.paused_by, resumed.paused_at_us), (&None, None));

        let unknown = set_trigger_enabled_with(&seams, ORG, ADA, &flow.id, "nope", false).await;
        assert!(matches!(unknown, Err(SavedError::NotFound)), "{unknown:?}");
        remove_trigger_with(&db, ORG, &flow.id, &link.id)
            .await
            .unwrap();
        assert!(links_of(&db, &flow.id).await.is_empty());
        let again = remove_trigger_with(&db, ORG, &flow.id, &link.id).await;
        assert!(matches!(again, Err(SavedError::NotFound)), "{again:?}");
    }

    #[tokio::test]
    async fn a_link_nobody_approved_resumes_only_as_an_approval() {
        let db = memory_db().await;
        let (org, turns) = (Org::with(ON), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let flow = save_with(&seams, ORG, ADA, input(false, &["c1", "c2"])).await;
        let flow = flow.unwrap();
        let migrated = NewTrigger {
            id: "link-1".into(),
            org: ORG.into(),
            region: flow.region.clone(),
            autoresolve_id: flow.id.clone(),
            kind: TriggerKind::Alert,
            alert_id: ALERT.into(),
            enabled: false,
            approved_by: None,
            approved_at_us: None,
            created_by: ADA.into(),
            now_us: 1,
        };
        links::add_with(&db, migrated).await.unwrap();

        let alice = set_trigger_enabled_with(&seams, ORG, ALICE, &flow.id, "link-1", true).await;
        assert!(
            matches!(alice, Err(SavedError::NoPermission { .. })),
            "{alice:?}"
        );
        assert!(!links_of(&db, &flow.id).await[0].enabled);
        let ada = set_trigger_enabled_with(&seams, ORG, ADA, &flow.id, "link-1", true).await;
        assert!(on_by_ada(&ada.unwrap()));

        let gone = NewTrigger {
            id: "link-2".into(),
            org: ORG.into(),
            region: flow.region.clone(),
            autoresolve_id: flow.id.clone(),
            kind: TriggerKind::Alert,
            alert_id: "gone".into(),
            enabled: false,
            approved_by: Some(ADA.into()),
            approved_at_us: Some(1),
            created_by: ADA.into(),
            now_us: 2,
        };
        links::add_with(&db, gone).await.unwrap();
        let deleted = set_trigger_enabled_with(&seams, ORG, ADA, &flow.id, "link-2", true).await;
        let sentence = deleted.unwrap_err().to_string();
        assert_eq!(sentence, "The chosen alert no longer exists.");
    }

    #[tokio::test]
    async fn a_real_time_alert_starts_no_autoresolve() {
        for kind in [TriggerKind::Alert, TriggerKind::Incident] {
            let db = memory_db().await;
            let (org, turns) = (Org::with(ON), RecordingTurns::default());
            let seams = seams(&db, &turns, &org);
            let inline = named("inline", vec![attach(REAL_TIME_ALERT, kind)]);
            let saved = save_with(&seams, ORG, ADA, inline).await;
            let sentence = saved.unwrap_err().to_string();
            assert_eq!(sentence, "A real-time alert cannot start an AutoResolve.");
            assert_eq!(AutoResolve::find().count(&db).await.unwrap(), 0, "{kind:?}");
        }
    }

    #[test]
    fn a_link_says_whether_its_alert_is_on() {
        let link = |id: &str| TriggerRow {
            id: id.into(),
            org: ORG.into(),
            region: String::new(),
            autoresolve_id: "flow".into(),
            kind: "alert".into(),
            alert_id: ALERT.into(),
            enabled: true,
            approved_by: Some(ADA.into()),
            approved_at_us: Some(1),
            paused_by: None,
            paused_at_us: None,
            created_by: ADA.into(),
            created_at_us: 1,
            updated_at_us: 1,
        };
        let alert = |enabled| AlertFacts {
            name: "Checkout errors".into(),
            is_real_time: false,
            enabled,
            creates_incident: false,
        };
        let cases = [
            (Some(alert(true)), Some(true)),
            (Some(alert(false)), Some(false)),
            (None, None),
        ];
        for (alert, want) in cases {
            let shown = saved_trigger(link("l1"), alert.as_ref());
            assert_eq!(shown.alert_enabled, want);
            assert_eq!(shown.alert_name.is_some(), want.is_some());
            assert!(shown.enabled && shown.id == "l1");
        }
    }

    #[tokio::test]
    async fn an_alert_that_opens_incidents_starts_one_autoresolve() {
        use TriggerKind::{Alert, Incident};
        let refused = |e: &SavedError| matches!(e, SavedError::AlertHasAutoResolve { .. });
        let db = memory_db().await;
        let (org, turns) = (Org::with(ON), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let first = named("first", vec![attach(INCIDENT_ALERT, Alert)]);
        let first = save_with(&seams, ORG, ADA, first).await.unwrap();
        let first_link = links_of(&db, &first.id).await.remove(0);

        let second = named("second", vec![attach(INCIDENT_ALERT, Alert)]);
        let second = save_with(&seams, ORG, ADA, second).await.unwrap_err();
        assert!(refused(&second), "inline: {second:?}");
        let sentence = second.to_string();
        assert!(sentence.starts_with("first already starts"), "{sentence}");
        assert_eq!(AutoResolve::find().count(&db).await.unwrap(), 1);
        let proposed = named("proposed", vec![attach(INCIDENT_ALERT, Incident)]);
        let proposed = save_with(&seams, ORG, ADA, proposed).await;
        assert!(proposed.is_ok(), "an incident link only proposes");

        let other = named("other", vec![attach(ALERT, Alert)]);
        let other = save_with(&seams, ORG, ADA, other).await.unwrap();
        let shared = named("shared", vec![attach(ALERT, Alert)]);
        let shared = save_with(&seams, ORG, ADA, shared).await;
        assert!(shared.is_ok(), "the alert opens no incident: {shared:?}");
        let on_incident = || attach(INCIDENT_ALERT, Alert);
        let added = add_trigger_with(&seams, ORG, ADA, &other.id, on_incident()).await;
        assert!(added.as_ref().is_err_and(refused), "attach: {added:?}");

        let (flow, link) = (&first.id, &first_link.id);
        let off = set_trigger_enabled_with(&seams, ORG, ADA, flow, link, false).await;
        assert!(off.is_ok(), "{off:?}");
        let taker = add_trigger_with(&seams, ORG, ADA, &other.id, on_incident()).await;
        assert!(taker.is_ok(), "the first link is paused: {taker:?}");
        let on = set_trigger_enabled_with(&seams, ORG, ADA, flow, link, true).await;
        assert!(on.as_ref().is_err_and(refused), "resume: {on:?}");
    }

    #[tokio::test]
    async fn an_edit_reaches_every_alert_and_needs_rights_on_every_mcp() {
        use TriggerKind::Alert;
        let db = memory_db().await;
        let (org, turns) = (Org::with(ON), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let both = SavedInput {
            triggers: vec![attach(ALERT, Alert), attach(OTHER_ALERT, Alert)],
            ..input(false, &["c1"])
        };
        let id = save_with(&seams, ORG, ADA, both).await.unwrap().id;
        let edit = |name: &str, connections: &[&str]| SavedInput {
            name: name.into(),
            ..input(false, connections)
        };

        // Alice may change through github alone: the name is hers to save, k8s is not hers to add.
        let renamed = update_with(&seams, ORG, ALICE, &id, edit("renamed", &["c1"])).await;
        assert_eq!(renamed.unwrap().name, "renamed");
        let wider = update_with(&seams, ORG, ALICE, &id, edit("renamed", &["c1", "c2"])).await;
        assert!(denied_on_c2(&wider, &[]), "{wider:?}");
        let wider = update_with(&seams, ORG, ADA, &id, edit("renamed", &["c1", "c2"])).await;
        assert_eq!(wider.unwrap().connection_ids, r#"["c1","c2"]"#);

        let links = links_of(&db, &id).await;
        assert_eq!(links.len(), 2);
        assert!(links.iter().all(on_by_ada), "no link goes off: {links:?}");
    }

    #[tokio::test]
    async fn attaching_in_the_create_body_needs_the_right_to_edit_autoresolve() {
        let db = memory_db().await;
        let (org, turns) = (Org::with(ON), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let with = |count: usize| SavedInput {
            triggers: vec![attach(ALERT, TriggerKind::Alert); count],
            ..input(false, &["c1"])
        };
        let check = |who: &'static str, count: usize| {
            let seams = &seams;
            async move { check_new_triggers_with(seams, ORG, who, &with(count)).await }
        };

        let carl = check(CARL, 1).await;
        assert!(matches!(carl, Err(SavedError::CannotAttach)), "{carl:?}");
        assert!(
            check(CARL, 0).await.is_ok(),
            "creating alone needs no edit right"
        );
        assert!(check(ADA, MAX_NEW_TRIGGERS).await.is_ok());
        let many = check(ADA, MAX_NEW_TRIGGERS + 1).await;
        assert!(matches!(many, Err(SavedError::Invalid(_))), "{many:?}");
    }

    #[tokio::test]
    async fn pausing_or_removing_a_link_ends_the_run_its_alert_left_waiting() {
        use TriggerKind::Alert;
        for (case, reason) in [("pause", LINK_PAUSED), ("remove", LINK_REMOVED)] {
            let db = memory_db().await;
            let (org, turns) = (Org::with(ON), RecordingTurns::default());
            let seams = seams(&db, &turns, &org);
            let both = SavedInput {
                triggers: vec![attach(ALERT, Alert), attach(OTHER_ALERT, Alert)],
                ..input(false, &["c1"])
            };
            let flow = save_with(&seams, ORG, ADA, both).await.unwrap();
            let links = links_of(&db, &flow.id).await;
            let parked = autoresolve_runs::NewRun {
                autoresolve_id: Some(flow.id.clone()),
                trigger_kind: Alert,
                trigger_context: Some(serde_json::json!({"subject_id": ALERT}).to_string()),
                analysis_run_id: Some("rca-1".into()),
                ..new_run("waiting")
            };
            autoresolve_runs::insert_with(&db, parked).await.unwrap();
            let change = |alert: &str| {
                let link = links
                    .iter()
                    .find(|l| l.alert_id == alert)
                    .unwrap()
                    .id
                    .clone();
                let (seams, flow) = (&seams, &flow.id);
                async move {
                    match case {
                        "pause" => set_trigger_enabled_with(seams, ORG, ADA, flow, &link, false)
                            .await
                            .map(|_| ()),
                        _ => remove_trigger_with(seams.approve.db, ORG, flow, &link).await,
                    }
                }
            };
            let run = || async {
                let run = autoresolve_runs::get_with(&db, ORG, "waiting").await;
                let run = run.unwrap().unwrap();
                (run.state, run.error)
            };

            change(OTHER_ALERT).await.unwrap();
            assert_eq!(
                run().await.0,
                "waiting_analysis",
                "{case}: another alert's link"
            );
            change(ALERT).await.unwrap();
            let ended = ("failed".to_string(), Some(reason.to_string()));
            assert_eq!(run().await, ended, "{case}");
        }
    }

    #[tokio::test]
    async fn deleting_an_autoresolve_ends_the_run_it_left_waiting() {
        use TriggerKind::Alert;
        let db = memory_db().await;
        let (org, turns) = (Org::with(ON), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let gone = named("Restart", vec![attach(ALERT, Alert)]);
        let gone = save_with(&seams, ORG, ADA, gone).await.unwrap();
        let kept = named("Scale", vec![attach(OTHER_ALERT, Alert)]);
        let kept = save_with(&seams, ORG, ADA, kept).await.unwrap();
        for (run, flow, alert) in [("gone", &gone, ALERT), ("kept", &kept, OTHER_ALERT)] {
            let parked = autoresolve_runs::NewRun {
                autoresolve_id: Some(flow.id.clone()),
                trigger_kind: Alert,
                trigger_context: Some(serde_json::json!({"subject_id": alert}).to_string()),
                analysis_run_id: Some(format!("rca-{run}")),
                ..new_run(run)
            };
            autoresolve_runs::insert_with(&db, parked).await.unwrap();
        }
        let run = |id: &'static str| {
            let db = &db;
            async move {
                let run = autoresolve_runs::get_with(db, ORG, id).await;
                let run = run.unwrap().unwrap();
                (run.state, run.error)
            }
        };

        delete_with(&db, ORG, &gone.id).await.unwrap();

        let ended = (
            "failed".to_string(),
            Some(AUTORESOLVE_DELETED.to_string()),
        );
        assert_eq!(run("gone").await, ended);
        assert_eq!(run("kept").await.0, "waiting_analysis");
        assert!(links_of(&db, &gone.id).await.is_empty());
        assert_eq!(links_of(&db, &kept.id).await.len(), 1);
        let again = delete_with(&db, ORG, &gone.id).await;
        assert!(matches!(again, Err(SavedError::NotFound)), "{again:?}");
    }

    #[test]
    fn links_of_many_autoresolves_take_their_alerts_from_one_read() {
        let link = |id: &str, flow: &str, alert: &str| TriggerRow {
            id: id.into(),
            org: ORG.into(),
            region: String::new(),
            autoresolve_id: flow.into(),
            kind: "alert".into(),
            alert_id: alert.into(),
            enabled: true,
            approved_by: Some(ADA.into()),
            approved_at_us: Some(1),
            paused_by: None,
            paused_at_us: None,
            created_by: ADA.into(),
            created_at_us: 1,
            updated_at_us: 1,
        };
        let alert = |name: &str, enabled| AlertFacts {
            name: name.into(),
            is_real_time: false,
            enabled,
            creates_incident: false,
        };
        let alerts = HashMap::from([
            (ALERT.to_string(), alert("Checkout errors", true)),
            (PAUSED_ALERT.to_string(), alert("Queue depth", false)),
        ]);
        let links = vec![
            link("l1", "restart", ALERT),
            link("l2", "restart", PAUSED_ALERT),
            link("l3", "scale", ALERT),
            link("l4", "scale", OTHER_ALERT),
        ];

        let shown = saved_triggers(links, &alerts);

        let of = |flow: &str| -> Vec<(String, Option<String>, Option<bool>)> {
            let links = shown.get(flow).unwrap().iter();
            links
                .map(|t| (t.id.clone(), t.alert_name.clone(), t.alert_enabled))
                .collect()
        };
        let name = |name: &str| Some(name.to_string());
        let restart = [
            ("l1".to_string(), name("Checkout errors"), Some(true)),
            ("l2".to_string(), name("Queue depth"), Some(false)),
        ];
        let scale = [
            ("l3".to_string(), name("Checkout errors"), Some(true)),
            ("l4".to_string(), None, None),
        ];
        assert_eq!(of("restart"), restart);
        assert_eq!(of("scale"), scale);
        assert_eq!(shown.len(), 2);
    }
}
