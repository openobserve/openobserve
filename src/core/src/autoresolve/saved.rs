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

use std::{
    collections::{BTreeSet, HashMap},
    str::FromStr,
};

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
    AutoResolveError, ConnectionRefusal, MAX_GOAL_CHARS, RunSubject, after_transition,
    alert_reader::AlertReader,
    analysis_wait::{self, AUTORESOLVE_DELETED, LINK_PAUSED, LINK_REMOVED},
    approve::{self, ApproveError, Approver, Seams},
    live::{AutoResolveConnectionRef, connection_ref},
    names_json, saved_connections,
    standing::{self, StandingGrant},
    start_run_for, validate_connections,
};

/// The most alerts a new AutoResolve attaches to as it is created; each is one permission check.
pub const MAX_NEW_TRIGGERS: usize = 10;

const MAX_NAME_CHARS: usize = 100;
const MCP_KIND: &str = "mcp";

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
    /// `alert` runs it when the alert fires; `incident` proposes it on a new incident, where a
    /// person starts it.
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
    /// The newest run on this alert, started by a firing or by a person; null for an `incident`
    /// link and before one.
    pub last_run: Option<TriggerLastRun>,
    /// The caller may not read the alert, so its name, its switch and its last run are withheld.
    pub alert_hidden: bool,
}

/// A run as an alert's row shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct TriggerLastRun {
    pub id: String,
    pub state: String,
    pub created_at_us: i64,
    pub ended_at_us: Option<i64>,
}

/// The newest run of each pair of saved AutoResolve and alert.
type LastRuns = HashMap<(String, String), TriggerLastRun>;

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
    /// Its active standing approvals, newest first; Stop ends them all.
    pub standing: Vec<StandingGrant>,
}

/// `GET …/autoresolve/saved`, sorted by name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct SavedList {
    pub autoresolve: Vec<SavedView>,
}

/// A saved AutoResolve as a delete read it. The delete lands only while the row is as read, so
/// no alert or MCP added since escapes the caller's checks.
pub struct DeleteTarget {
    row: AutoResolveRow,
    /// Each linked alert once; the caller must be allowed to update every one.
    pub alert_ids: BTreeSet<String>,
}

/// Why a saved AutoResolve was not changed; every message but `Db` is one sentence a person reads.
#[derive(Debug, thiserror::Error)]
pub enum SavedError {
    #[error("{0}")]
    Invalid(String),
    #[error("The chosen alert no longer exists.")]
    AlertGone,
    #[error("A real-time alert cannot start an AutoResolve.")]
    RealTimeAlert,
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

impl SavedError {
    /// A name for the refusal that stays the same when its sentence is reworded, so a client can
    /// branch on it; `None` for errors that are not a refusal of this request.
    pub fn reason(&self) -> Option<&'static str> {
        Some(match self {
            Self::Invalid(_) => "invalid",
            Self::AlertGone => "alert_gone",
            Self::RealTimeAlert => "realtime_alert",
            Self::Connections(e) => return e.reason(),
            Self::NotFound => "not_found",
            Self::NameTaken => "name_taken",
            Self::NoPermission { .. } => "no_mcp_rights",
            Self::Changed => "changed_since_read",
            Self::AlreadyLinked => "already_linked",
            Self::AlertHasAutoResolve { .. } => "second_automatic",
            Self::CannotAttach => "cannot_attach",
            Self::RunInProgress => "run_in_progress",
            Self::NotListable(_) => "mcp_not_listable",
            Self::Run(_) | Self::Db(_) => return None,
        })
    }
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

/// The alert of one link, as the caller of the request may see it.
#[derive(Debug, Clone, Copy)]
enum LinkedAlert<'a> {
    Gone,
    Hidden,
    Readable(&'a AlertFacts),
}

/// The production [SavedFacts]: the alert store.
pub(crate) struct LiveSavedFacts;

#[async_trait::async_trait]
impl SavedFacts for LiveSavedFacts {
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
pub async fn list(org: &str, reader: &dyn AlertReader) -> Result<SavedList, SavedError> {
    let rows = table::list(org).await?;
    Ok(SavedList {
        autoresolve: views(org, rows, reader).await?,
    })
}

/// The org's saved AutoResolves with a link to this alert, by name.
pub async fn list_for_alert(
    org: &str,
    alert_id: &str,
    reader: &dyn AlertReader,
) -> Result<SavedList, SavedError> {
    let rows = table::list_for_alerts(org, &[alert_id.to_string()]).await?;
    Ok(SavedList {
        autoresolve: views(org, rows, reader).await?,
    })
}

pub async fn get(org: &str, id: &str, reader: &dyn AlertReader) -> Result<SavedDetail, SavedError> {
    let autoresolve = view_of(org, id, reader).await?;
    let ids: Vec<String> = autoresolve
        .connections
        .iter()
        .filter(|c| !c.removed)
        .map(|c| c.id.clone())
        .collect();
    let approvers = approve::approvers_for(org, &ids).await;
    let standing = standing::list(org, id)
        .await
        .map_err(|e| SavedError::Db(e.into()))?;
    Ok(SavedDetail {
        autoresolve,
        approvers,
        standing,
    })
}

/// Saves a new AutoResolve; each of its `triggers` starts on, approved by the saver.
pub async fn save(
    org: &str,
    email: &str,
    input: SavedInput,
    reader: &dyn AlertReader,
) -> Result<SavedView, SavedError> {
    let row = save_with(&SavedSeams::live().await, org, email, input).await?;
    one_view(org, row, reader).await
}

/// Edits the name, goal and connections; the links stay as they are.
pub async fn update(
    org: &str,
    email: &str,
    id: &str,
    input: SavedInput,
    reader: &dyn AlertReader,
) -> Result<SavedView, SavedError> {
    let row = update_with(&SavedSeams::live().await, org, email, id, input).await?;
    one_view(org, row, reader).await
}

/// Attaches the AutoResolve to an alert as the caller's approval; it runs from the next firing.
pub async fn add_trigger(
    org: &str,
    email: &str,
    id: &str,
    input: AttachInput,
    reader: &dyn AlertReader,
) -> Result<SavedView, SavedError> {
    add_trigger_with(&SavedSeams::live().await, org, email, id, input).await?;
    view_of(org, id, reader).await
}

/// Pauses one link, or resumes it as the caller's approval.
pub async fn set_trigger_enabled(
    org: &str,
    email: &str,
    id: &str,
    trigger_id: &str,
    enabled: bool,
    reader: &dyn AlertReader,
) -> Result<SavedView, SavedError> {
    let seams = SavedSeams::live().await;
    set_trigger_enabled_with(&seams, org, email, id, trigger_id, enabled).await?;
    view_of(org, id, reader).await
}

/// Removes one link; the AutoResolve and its other links stay.
pub async fn remove_trigger(
    org: &str,
    email: &str,
    id: &str,
    trigger_id: &str,
    reader: &dyn AlertReader,
) -> Result<SavedView, SavedError> {
    remove_trigger_with(&SavedSeams::live().await, org, email, id, trigger_id).await?;
    view_of(org, id, reader).await
}

/// The alert one link names, so the caller's right to update that alert can be checked.
pub async fn trigger_alert_id(org: &str, id: &str, trigger_id: &str) -> Result<String, SavedError> {
    let db = infra::db::get_orm_client_rw().await;
    let link = links::get_with(db, org, id, trigger_id).await?;
    link.map(|l| l.alert_id).ok_or(SavedError::NotFound)
}

/// What a delete is checked against. The row is read first: a link attached after it changes
/// the row, which the delete then refuses.
pub async fn delete_target(org: &str, id: &str) -> Result<DeleteTarget, SavedError> {
    let row = table::get(org, id).await?.ok_or(SavedError::NotFound)?;
    let links = links::list_for_autoresolves(org, &[id.to_string()]).await?;
    Ok(DeleteTarget {
        row,
        alert_ids: links.into_iter().map(|link| link.alert_id).collect(),
    })
}

/// Deletes the AutoResolve with its links and its corrections, which no other AutoResolve reads.
pub async fn delete(org: &str, email: &str, target: DeleteTarget) -> Result<(), SavedError> {
    delete_with(&SavedSeams::live().await, org, email, target.row).await
}

/// Starts a run of the AutoResolve as the caller; on an incident or an alert it is the one live
/// run that subject takes of it. `approval` is Slack when the caller clicked Run in Slack.
pub async fn run_saved(
    org: &str,
    email: &str,
    id: &str,
    subject: RunSubject,
    approval: ApprovalChannel,
) -> Result<String, SavedError> {
    let row = table::get(org, id).await?.ok_or(SavedError::NotFound)?;
    let connections = saved_connections(&row).map_err(SavedError::Run)?;
    // A person runs it as themselves, so only over the MCPs they may list, as a new run checks.
    let permitted = crate::ai_chat::grants::permitted_toolsets(org, email, "LIST")
        .await
        .map_err(SavedError::Db)?;
    if let Some(c) = first_unlisted(org, &connections, permitted.as_deref()) {
        return Err(SavedError::NotListable(c.clone()));
    }
    let subject = subject.at_home(org).await.map_err(SavedError::Run)?;
    let mut context = subject.context(org).await.map_err(SavedError::Run)?;
    subject
        .scope(org, &mut context)
        .await
        .map_err(SavedError::Run)?;
    let (incident_id, alert_id) = subject.into_ids();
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
        alert_id,
    )
    .await
    .map_err(SavedError::Run)?;
    // The key is new and the incident's refusal is an error, so only the index that allows one
    // live run per AutoResolve and alert can refuse the insert here.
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
        .find(|c| !crate::ai_chat::grants::is_toolset_permitted(org, &c.id, permitted))
}

/// Whether a run a firing starts can also ask for approval in Slack on this deployment.
pub fn slack_approval_available(org: &str) -> bool {
    ent_slack::enabled_for(org)
}

/// Whether the org chose the Slack channel such a run also asks in; false when Slack is off or
/// its settings cannot be read. Without one, the run asks on its run page only.
pub async fn has_slack_channel(org: &str) -> bool {
    if !slack_approval_available(org) {
        return false;
    }
    match slack_settings::load(&LiveKv, org).await {
        Ok((settings, _)) => settings.channel.is_some(),
        Err(e) => {
            log::error!("[autoresolve] Slack settings of org {org} could not be read: {e}");
            false
        }
    }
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
    require_approve(seams, org, email, &valid.connections).await?;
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
    require_approve(seams, org, email, &connections).await?;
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
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    id: &str,
    trigger_id: &str,
) -> Result<(), SavedError> {
    let db = seams.approve.db;
    let row = table::get_with(db, org, id)
        .await?
        .ok_or(SavedError::NotFound)?;
    let link = links::get_with(db, org, id, trigger_id)
        .await?
        .ok_or(SavedError::NotFound)?;
    let connections = remaining_connections(seams, org, &row).await?;
    require_approve(seams, org, email, &connections).await?;
    let now = now_micros();
    let txn = db.begin().await?;
    write_unchanged(&txn, org, &row, touched(now)).await?;
    if !links::remove_with(&txn, org, id, trigger_id).await? {
        return Err(SavedError::NotFound);
    }
    let ended = analysis_wait::end_link_wait_with(&txn, &link, LINK_REMOVED, now).await;
    let ended = ended.map_err(SavedError::Run)?;
    txn.commit().await?;
    if let Some(run_id) = ended {
        after_transition(org, &run_id, RunState::Failed).await;
    }
    Ok(())
}

/// Deletes `row` as it was read, with its links and its corrections, and ends its run that
/// still waits for an analysis: that run would otherwise start for an AutoResolve that is gone.
pub(crate) async fn delete_with(
    seams: &SavedSeams<'_>,
    org: &str,
    email: &str,
    row: AutoResolveRow,
) -> Result<(), SavedError> {
    let (db, id) = (seams.approve.db, row.id.as_str());
    let connections = remaining_connections(seams, org, &row).await?;
    require_approve(seams, org, email, &connections).await?;
    let now = now_micros();
    let txn = db.begin().await?;
    write_unchanged(&txn, org, &row, touched(now)).await?;
    if !table::delete_with(&txn, org, id).await? {
        return Err(SavedError::NotFound);
    }
    links::delete_for_autoresolve_with(&txn, org, id).await?;
    autoresolve_corrections::delete_for_autoresolve_with(&txn, org, id).await?;
    let ended = analysis_wait::end_autoresolve_wait_with(&txn, org, id, AUTORESOLVE_DELETED, now);
    let ended = ended.await.map_err(SavedError::Run)?;
    txn.commit().await?;
    for run_id in ended {
        after_transition(org, &run_id, RunState::Failed).await;
    }
    Ok(())
}

/// A resumed link starts runs again, so resuming is an approval: the caller must be allowed to
/// make changes through every MCP and becomes the link's approver.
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
    // An MCP removed since the save could not run, so the link stays off for anyone.
    let connections = stored_connections(seams, org, row).await?;
    require_approve(seams, org, email, &connections).await?;
    let txn = db.begin().await?;
    write_unchanged(&txn, org, row, touched(now)).await?;
    links::resume_with(&txn, org, &link.id, email.trim(), now).await?;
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

/// The alert a link names: it must exist, and a real-time alert never starts a run.
async fn require_alert(
    facts: &dyn SavedFacts,
    org: &str,
    alert_id: &str,
) -> Result<AlertFacts, SavedError> {
    let Some(alert) = facts.alert(org, alert_id).await else {
        return Err(SavedError::AlertGone);
    };
    if alert.is_real_time {
        return Err(SavedError::RealTimeAlert);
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

/// The row's connections the org still has. Delete and unlink check only these: nobody holds
/// rights on a removed MCP, and an edit that drops it needs no more.
async fn remaining_connections(
    seams: &SavedSeams<'_>,
    org: &str,
    row: &AutoResolveRow,
) -> Result<Vec<AutoResolveConnectionRef>, SavedError> {
    let mut remaining = Vec::new();
    for id in stored_ids(&row.connection_ids)? {
        let toolset = seams.approve.connections.toolset(org, &id).await;
        if let Some((name, _)) = toolset.map_err(SavedError::Db)? {
            remaining.push(AutoResolveConnectionRef {
                id,
                name,
                removed: false,
            });
        }
    }
    Ok(remaining)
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

async fn view_of(org: &str, id: &str, reader: &dyn AlertReader) -> Result<SavedView, SavedError> {
    let row = table::get(org, id).await?.ok_or(SavedError::NotFound)?;
    one_view(org, row, reader).await
}

async fn one_view(
    org: &str,
    row: AutoResolveRow,
    reader: &dyn AlertReader,
) -> Result<SavedView, SavedError> {
    let mut views = views(org, vec![row], reader).await?;
    views.pop().ok_or(SavedError::NotFound)
}

/// The rows as `reader`'s caller sees them: a linked alert that caller may not read is hidden.
pub(crate) async fn views(
    org: &str,
    rows: Vec<AutoResolveRow>,
    reader: &dyn AlertReader,
) -> Result<Vec<SavedView>, SavedError> {
    let names: HashMap<String, String> = org_ai_toolsets::list_kind_names(org, MCP_KIND)
        .await?
        .into_iter()
        .collect();
    let here = triggers_fire_here().await;
    let ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    let links = links::list_for_autoresolves(org, &ids).await?;
    let alerts = linked_alerts(org, &links).await?;
    let readable = reader.readable(org, alerts.keys().cloned().collect());
    let readable = readable.await.map_err(SavedError::Db)?;
    let last_runs = last_runs(org, &ids).await?;
    let mut linked = saved_triggers(links, &alerts, &readable, last_runs);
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

/// The newest run on each alert for each of the AutoResolves `ids`, in one read.
async fn last_runs(org: &str, ids: &[String]) -> Result<LastRuns, SavedError> {
    let mut out = LastRuns::new();
    for run in autoresolve_runs::last_by_alert(org, ids).await? {
        let (Some(flow), Some(alert)) = (run.autoresolve_id, run.alert_id) else {
            continue;
        };
        let last = TriggerLastRun {
            id: run.id,
            state: run.state,
            created_at_us: run.created_at_us,
            ended_at_us: run.ended_at_us,
        };
        out.entry((flow, alert)).or_insert(last);
    }
    Ok(out)
}

/// Each AutoResolve's links, in the order read, each with its alert from `alerts` and the
/// newest run on that alert; an alert outside `readable` is hidden, with no run.
fn saved_triggers(
    links: Vec<TriggerRow>,
    alerts: &HashMap<String, AlertFacts>,
    readable: &BTreeSet<String>,
    mut last_runs: LastRuns,
) -> HashMap<String, Vec<SavedTrigger>> {
    let mut out: HashMap<String, Vec<SavedTrigger>> = HashMap::new();
    for link in links {
        let alert = match alerts.get(&link.alert_id) {
            None => LinkedAlert::Gone,
            Some(alert) if readable.contains(&link.alert_id) => LinkedAlert::Readable(alert),
            Some(_) => LinkedAlert::Hidden,
        };
        // Only an `alert` link starts runs; an `incident` link's proposal is run by a person.
        let starts = link.kind == TriggerKind::Alert.as_str();
        let last_run = match starts && !matches!(alert, LinkedAlert::Hidden) {
            true => last_runs.remove(&(link.autoresolve_id.clone(), link.alert_id.clone())),
            false => None,
        };
        let of_row = out.entry(link.autoresolve_id.clone()).or_default();
        of_row.push(saved_trigger(link, alert, last_run));
    }
    out
}

fn saved_trigger(
    link: TriggerRow,
    alert: LinkedAlert<'_>,
    last_run: Option<TriggerLastRun>,
) -> SavedTrigger {
    let shown = match alert {
        LinkedAlert::Readable(alert) => Some(alert),
        LinkedAlert::Gone | LinkedAlert::Hidden => None,
    };
    SavedTrigger {
        id: link.id,
        kind: link.kind,
        alert_id: link.alert_id,
        alert_name: shown.map(|a| a.name.clone()),
        alert_enabled: shown.map(|a| a.enabled),
        enabled: link.enabled,
        approved_by: link.approved_by,
        approved_at_us: link.approved_at_us,
        paused_by: link.paused_by,
        paused_at_us: link.paused_at_us,
        last_run,
        alert_hidden: matches!(alert, LinkedAlert::Hidden),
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

    /// `c1` "github" and `c2` "k8s" unless `removed`; Alice holds approve on c1 alone, Ada is an
    /// org admin.
    #[derive(Default)]
    struct Org {
        removed: Option<&'static str>,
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
                key: name.to_string(),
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
        lacks_k8s(got)
    }

    /// The `no_mcp_rights` refusal, naming k8s and who may approve through it.
    fn lacks_k8s<T>(got: &Result<T, SavedError>) -> bool {
        matches!(got, Err(e @ SavedError::NoPermission { connection, approvers })
            if connection.name == "k8s" && !approvers.is_empty() && e.reason() == Some("no_mcp_rights"))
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
        let cases: [(&str, &str, bool, Then, Check); 7] = [
            ("permission on both", ADA, false, Then::Nothing, |got, links| got.is_ok() && links.is_empty()),
            ("lacks one", ALICE, false, Then::Nothing, denied_on_c2),
            ("linked", ADA, true, Then::Nothing, saved_on_by_ada),
            ("goal edited", ADA, true, Then::EditGoal, |got, links| saved_on_by_ada(got, links) && got.as_ref().is_ok_and(|f| f.goal == "restart it twice")),
            ("connections edited", ADA, true, Then::EditConnections, |got, links| saved_on_by_ada(got, links) && got.as_ref().is_ok_and(|f| f.connection_ids == r#"["c1"]"#)),
            ("connection removed since the save", ADA, false, Then::EditAfterRemoval, |got, _| matches!(got, Err(SavedError::Connections(ConnectionRefusal::Removed { connections }))
                if matches!(connections.as_slice(), [c] if c.id == "c2" && c.name == "k8s" && c.removed))),
            ("more connections than the cap", ADA, false, Then::EditOverCap, |got, _| got.as_ref().is_err_and(|e| e.to_string() == "Choose at most 20 MCPs.")),
        ];
        for (name, saver, linked, then, check) in cases {
            let db = memory_db().await;
            let (org, turns) = (Org::default(), RecordingTurns::default());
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
        // (case, who, an MCP removed since the save, the link, the refusal and its reason)
        type Case = (
            &'static str,
            &'static str,
            Option<&'static str>,
            AttachInput,
            Option<(Refused, &'static str)>,
        );
        #[rustfmt::skip]
        let cases: [Case; 7] = [
            ("allowed on every MCP", ADA, None, attach(ALERT, TriggerKind::Alert), None),
            ("suggested in Slack", ADA, None, attach(ALERT, TriggerKind::Incident), None),
            ("lacks one MCP", ALICE, None, attach(ALERT, TriggerKind::Alert), Some((|e| e.to_string() == "You need permission to make changes through the k8s MCP.", "no_mcp_rights"))),
            ("alert gone", ADA, None, attach("gone", TriggerKind::Alert), Some((|e| e.to_string() == "The chosen alert no longer exists.", "alert_gone"))),
            ("real-time alert", ADA, None, attach(REAL_TIME_ALERT, TriggerKind::Incident), Some((|e| e.to_string() == "A real-time alert cannot start an AutoResolve.", "realtime_alert"))),
            ("an MCP was removed", ADA, Some("c2"), attach(ALERT, TriggerKind::Alert), Some((|e| matches!(e, SavedError::Connections(ConnectionRefusal::Removed { .. })), "invalid_mcps"))),
            ("no link kind", ADA, None, attach(ALERT, TriggerKind::Person), Some((|e| matches!(e, SavedError::Invalid(_)), "invalid"))),
        ];
        for (name, who, removed, link, refused) in cases {
            let db = memory_db().await;
            let (saver, turns) = (Org::default(), RecordingTurns::default());
            let saving = seams(&db, &turns, &saver);
            let flow = save_with(&saving, ORG, ADA, input(false, &["c1", "c2"])).await;
            let flow = flow.unwrap();
            let org = Org { removed };
            let seams = seams(&db, &turns, &org);
            let kind = link.kind;
            let got = add_trigger_with(&seams, ORG, who, &flow.id, link).await;
            let links = links_of(&db, &flow.id).await;
            match refused {
                Some((is_expected, reason)) => {
                    assert!(got.as_ref().is_err_and(is_expected), "{name}: {got:?}");
                    let named = got.as_ref().err().and_then(SavedError::reason);
                    assert_eq!(named, Some(reason), "{name}");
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
                    let named = again.as_ref().err().and_then(SavedError::reason);
                    assert_eq!(named, Some("already_linked"), "{name}");
                }
            }
        }
    }

    #[tokio::test]
    async fn a_link_is_not_added_over_an_edit_nobody_checked() {
        let db = memory_db().await;
        let (org, turns) = (Org::default(), RecordingTurns::default());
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
    async fn a_link_pauses_for_anyone_and_resumes_only_as_the_resumers_approval() {
        // Alice may change through github alone, so she resumes only the AutoResolve over it.
        let cases: [(&str, &[&str], bool); 2] = [
            ("github alone", &["c1"], true),
            ("github and k8s", &["c1", "c2"], false),
        ];
        for (case, connections, alice_resumes) in cases {
            let db = memory_db().await;
            let (org, turns) = (Org::default(), RecordingTurns::default());
            let seams = seams(&db, &turns, &org);
            let flow = save_with(&seams, ORG, ADA, input(true, connections)).await;
            let flow = flow.unwrap();
            let link = links_of(&db, &flow.id).await.remove(0);
            let switch = |who: &'static str, on: bool| {
                let (seams, flow, link) = (&seams, &flow.id, &link.id);
                async move { set_trigger_enabled_with(seams, ORG, who, flow, link, on).await }
            };

            let paused = switch(ALICE, false).await.unwrap();
            assert!(!paused.enabled && paused.approved_by.as_deref() == Some(ADA));
            assert!(paused.paused_by.as_deref() == Some(ALICE) && paused.paused_at_us.is_some());
            let again = switch(ADA, false).await.unwrap();
            assert_eq!(again, paused, "{case}: a second pause keeps the first");

            let resumed = switch(ALICE, true).await;
            if !alice_resumes {
                assert!(lacks_k8s(&resumed), "{case}: {resumed:?}");
                let kept = links_of(&db, &flow.id).await.remove(0);
                assert_eq!(kept, paused, "{case}: still paused, under Ada's approval");
                continue;
            }
            let resumed = resumed.unwrap();
            assert!(resumed.enabled, "{case}: {resumed:?}");
            assert_eq!(resumed.approved_by.as_deref(), Some(ALICE), "{case}");
            assert!(resumed.approved_at_us > paused.approved_at_us, "{case}");
            assert_eq!((&resumed.paused_by, resumed.paused_at_us), (&None, None));
        }
    }

    #[tokio::test]
    async fn a_link_is_removed_only_by_someone_who_may_change_through_every_mcp() {
        let db = memory_db().await;
        let (org, turns) = (Org::default(), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let flow = save_with(&seams, ORG, ADA, input(true, &["c1", "c2"])).await;
        let flow = flow.unwrap();
        let link = links_of(&db, &flow.id).await.remove(0);

        let alice = remove_trigger_with(&seams, ORG, ALICE, &flow.id, &link.id).await;
        assert!(lacks_k8s(&alice), "{alice:?}");
        assert_eq!(links_of(&db, &flow.id).await.len(), 1, "the link stays");
        let unknown = remove_trigger_with(&seams, ORG, ADA, &flow.id, "nope").await;
        assert!(matches!(unknown, Err(SavedError::NotFound)), "{unknown:?}");

        // Nobody holds rights on an MCP the org removed, so it stops no one from unlinking.
        let without_k8s = Org {
            removed: Some("c2"),
        };
        let later = self::seams(&db, &turns, &without_k8s);
        remove_trigger_with(&later, ORG, ALICE, &flow.id, &link.id)
            .await
            .unwrap();
        assert!(links_of(&db, &flow.id).await.is_empty());
        let again = remove_trigger_with(&seams, ORG, ADA, &flow.id, &link.id).await;
        assert!(matches!(again, Err(SavedError::NotFound)), "{again:?}");
    }

    #[tokio::test]
    async fn an_autoresolve_is_deleted_only_by_someone_who_may_change_through_every_mcp() {
        let db = memory_db().await;
        let (org, turns) = (Org::default(), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let flow = save_with(&seams, ORG, ADA, input(true, &["c1", "c2"])).await;
        let flow = flow.unwrap();
        let kept = || async {
            let rows = AutoResolve::find().count(&db).await.unwrap();
            (rows, links_of(&db, &flow.id).await.len())
        };

        let alice = delete_with(&seams, ORG, ALICE, flow.clone()).await;
        assert!(lacks_k8s(&alice), "{alice:?}");
        assert_eq!(kept().await, (1, 1), "nothing is deleted");

        // An alert attached since the delete read the row is not among those it checked.
        let other = attach(OTHER_ALERT, TriggerKind::Alert);
        let added = add_trigger_with(&seams, ORG, ADA, &flow.id, other).await;
        added.unwrap();
        let stale = delete_with(&seams, ORG, ADA, flow.clone()).await;
        assert!(matches!(stale, Err(SavedError::Changed)), "{stale:?}");
        assert_eq!(kept().await, (1, 2), "nothing is deleted");

        // Nobody holds rights on an MCP the org removed, so it stops no one from deleting.
        let without_k8s = Org {
            removed: Some("c2"),
        };
        let later = self::seams(&db, &turns, &without_k8s);
        let read = table::get_with(&db, ORG, &flow.id).await.unwrap().unwrap();
        delete_with(&later, ORG, ALICE, read).await.unwrap();
        assert_eq!(kept().await, (0, 0));
    }

    #[tokio::test]
    async fn an_approved_link_does_not_resume_once_an_mcp_was_removed() {
        let db = memory_db().await;
        let (saver, turns) = (Org::default(), RecordingTurns::default());
        let saving = seams(&db, &turns, &saver);
        let flow = save_with(&saving, ORG, ADA, input(true, &["c1", "c2"])).await;
        let flow = flow.unwrap();
        let link = links_of(&db, &flow.id).await.remove(0);
        let paused = set_trigger_enabled_with(&saving, ORG, ADA, &flow.id, &link.id, false).await;
        assert!(!paused.unwrap().enabled);

        let org = Org {
            removed: Some("c2"),
        };
        let seams = seams(&db, &turns, &org);
        let got = set_trigger_enabled_with(&seams, ORG, ALICE, &flow.id, &link.id, true).await;

        let removed = |e: &SavedError| {
            matches!(
                e,
                SavedError::Connections(ConnectionRefusal::Removed { .. })
            )
        };
        assert!(got.as_ref().is_err_and(removed), "{got:?}");
        let reason = got.as_ref().err().and_then(SavedError::reason);
        assert_eq!(reason, Some("invalid_mcps"), "the reason attach gives");
        assert!(!links_of(&db, &flow.id).await[0].enabled, "still paused");
    }

    #[tokio::test]
    async fn a_link_nobody_approved_resumes_only_as_an_approval() {
        let db = memory_db().await;
        let (org, turns) = (Org::default(), RecordingTurns::default());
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
            let (org, turns) = (Org::default(), RecordingTurns::default());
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
        let (on, off) = (alert(true), alert(false));
        let cases = [
            (LinkedAlert::Readable(&on), Some(true), false),
            (LinkedAlert::Readable(&off), Some(false), false),
            (LinkedAlert::Gone, None, false),
            (LinkedAlert::Hidden, None, true),
        ];
        for (alert, want, hidden) in cases {
            let shown = saved_trigger(link("l1"), alert, None);
            assert_eq!(shown.alert_enabled, want);
            assert_eq!(shown.alert_name.is_some(), want.is_some());
            assert_eq!(shown.alert_hidden, hidden, "{alert:?}");
            assert!(shown.enabled && shown.id == "l1");
        }
    }

    #[tokio::test]
    async fn an_alert_that_opens_incidents_starts_one_autoresolve() {
        use TriggerKind::{Alert, Incident};
        let refused = |e: &SavedError| matches!(e, SavedError::AlertHasAutoResolve { .. });
        let db = memory_db().await;
        let (org, turns) = (Org::default(), RecordingTurns::default());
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
        let (org, turns) = (Org::default(), RecordingTurns::default());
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
        let (org, turns) = (Org::default(), RecordingTurns::default());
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
            let (org, turns) = (Org::default(), RecordingTurns::default());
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
                alert_id: Some(ALERT.into()),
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
                        _ => remove_trigger_with(seams, ORG, ADA, flow, &link).await,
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
        let (org, turns) = (Org::default(), RecordingTurns::default());
        let seams = seams(&db, &turns, &org);
        let gone = named("Restart", vec![attach(ALERT, Alert)]);
        let gone = save_with(&seams, ORG, ADA, gone).await.unwrap();
        let kept = named("Scale", vec![attach(OTHER_ALERT, Alert)]);
        let kept = save_with(&seams, ORG, ADA, kept).await.unwrap();
        // Two alerts each left a run of the deleted AutoResolve waiting.
        let waiting = [
            ("gone", &gone, ALERT),
            ("gone-2", &gone, PAUSED_ALERT),
            ("kept", &kept, OTHER_ALERT),
        ];
        for (run, flow, alert) in waiting {
            let parked = autoresolve_runs::NewRun {
                autoresolve_id: Some(flow.id.clone()),
                trigger_kind: Alert,
                alert_id: Some(alert.into()),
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

        delete_with(&seams, ORG, ADA, gone.clone()).await.unwrap();

        let ended = ("failed".to_string(), Some(AUTORESOLVE_DELETED.to_string()));
        assert_eq!(run("gone").await, ended);
        assert_eq!(run("gone-2").await, ended);
        assert_eq!(run("kept").await.0, "waiting_analysis");
        assert!(links_of(&db, &gone.id).await.is_empty());
        assert_eq!(links_of(&db, &kept.id).await.len(), 1);
        let again = delete_with(&seams, ORG, ADA, gone.clone()).await;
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
        let incident = TriggerRow {
            kind: "incident".into(),
            ..link("l5", "scale", PAUSED_ALERT)
        };
        let links = vec![
            link("l1", "restart", ALERT),
            link("l2", "restart", PAUSED_ALERT),
            link("l3", "scale", ALERT),
            link("l4", "scale", OTHER_ALERT),
            incident,
        ];
        let ran = |id: &str| TriggerLastRun {
            id: id.into(),
            state: "worked".into(),
            created_at_us: 5,
            ended_at_us: Some(9),
        };
        let pair = |flow: &str, alert: &str| (flow.to_string(), alert.to_string());
        let last_runs = LastRuns::from([
            (pair("restart", ALERT), ran("r1")),
            (pair("scale", OTHER_ALERT), ran("r2")),
            (pair("scale", PAUSED_ALERT), ran("r3")),
        ]);

        let every: BTreeSet<String> = alerts.keys().cloned().collect();
        let queue_only = BTreeSet::from([PAUSED_ALERT.to_string()]);
        let partly = saved_triggers(links.clone(), &alerts, &queue_only, last_runs.clone());
        let shown = saved_triggers(links, &alerts, &every, last_runs);

        type Shown = (String, Option<String>, Option<bool>, Option<String>);
        let of = |flow: &str| -> Vec<Shown> {
            let links = shown.get(flow).unwrap().iter();
            let last = |t: &SavedTrigger| t.last_run.as_ref().map(|run| run.id.clone());
            links
                .map(|t| (t.id.clone(), t.alert_name.clone(), t.alert_enabled, last(t)))
                .collect()
        };
        let some = |text: &str| Some(text.to_string());
        let restart = [
            (
                "l1".to_string(),
                some("Checkout errors"),
                Some(true),
                some("r1"),
            ),
            ("l2".to_string(), some("Queue depth"), Some(false), None),
        ];
        // `l5` proposes on incidents, so the run its alert started for another link is not its own.
        let scale = [
            ("l3".to_string(), some("Checkout errors"), Some(true), None),
            ("l4".to_string(), None, None, some("r2")),
            ("l5".to_string(), some("Queue depth"), Some(false), None),
        ];
        assert_eq!(of("restart"), restart);
        assert_eq!(of("scale"), scale);
        assert_eq!(shown.len(), 2);
        assert!(shown.values().flatten().all(|t| !t.alert_hidden));

        // Someone who may read only the queue alert: the checkout alert keeps its link and
        // loses its name, its switch and its run; a deleted alert is not a hidden one.
        type Seen = (String, bool, Option<String>, Option<bool>, bool);
        let seen = |flow: &str| -> Vec<Seen> {
            let links = partly.get(flow).unwrap().iter();
            let of = |t: &SavedTrigger| (t.id.clone(), t.alert_hidden, t.alert_name.clone());
            links
                .map(|t| {
                    (
                        of(t).0,
                        of(t).1,
                        of(t).2,
                        t.alert_enabled,
                        t.last_run.is_some(),
                    )
                })
                .collect()
        };
        let restart = [
            ("l1".to_string(), true, None, None, false),
            (
                "l2".to_string(),
                false,
                some("Queue depth"),
                Some(false),
                false,
            ),
        ];
        let scale = [
            ("l3".to_string(), true, None, None, false),
            ("l4".to_string(), false, None, None, true),
            (
                "l5".to_string(),
                false,
                some("Queue depth"),
                Some(false),
                false,
            ),
        ];
        assert_eq!(seen("restart"), restart);
        assert_eq!(seen("scale"), scale);
    }
}
