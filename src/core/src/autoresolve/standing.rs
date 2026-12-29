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

//! Standing approvals: "Approve and keep blocking" lets a saved AutoResolve approve a later plan
//! itself when it repeats the approved change for new entities, until someone stops it.

use std::{collections::HashMap, sync::Arc};

use config::{
    meta::{
        alerts::incidents::IncidentEvent,
        autoresolve::{PlanInput, PlanRevision, RunState, StepKind},
        oncall::agent::Confidence,
    },
    utils::time::now_micros,
};
use infra::table::{
    ai_grants::{self, NewGrant, SCOPE_AUTORESOLVE},
    alert_incidents, autoresolve as saved_table, autoresolve_runs, autoresolve_steps,
    entity::{
        ai_grants::Model as GrantRow, alert_incidents::Model as CaseRow,
        autoresolve_runs::Model as RunRow, autoresolve_steps::Model as StepRow,
    },
    incident_events,
};
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    security::{cases, tuning::TuningSettings},
};
use sea_orm::{ConnectionTrait, DatabaseConnection, DatabaseTransaction, TransactionTrait};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

use super::{
    AutoResolveError,
    approve::{self, ApproveError, Seams},
    incident, json_or_text,
    live::AutoResolveConnectionRef,
    triggers::SYSTEM_REQUESTER,
};

/// Argument keys that say where a change lands, in the order a target is shown.
const TARGET_KEYS: [&str; 7] = [
    "owner",
    "repo",
    "repository",
    "project",
    "path",
    "file_path",
    "file",
];
/// Text arguments that change every run without moving the change elsewhere: file content,
/// the branch and blob it replaces, commit and PR text, and the AI's stated reason.
const VARYING_KEYS: [&str; 10] = [
    "body",
    "branch",
    "commit_message",
    "content",
    "description",
    "head",
    "message",
    "reason",
    "sha",
    "title",
];
/// What an entity value reads as in a compared target, so a repeat for another entity is equal.
const ENTITY: &str = "{entity}";
/// Characters that continue a value, so "10.0.0.1" is not found inside "10.0.0.12".
const VALUE_CHARS: [char; 4] = [':', '_', '-', '@'];
/// How many times a region sync is sent before it gives up.
const SYNC_TRIES: u32 = 3;
/// The trigger-context flag on a run whose case closed while it planned.
const CLOSED_WHILE_PLANNING: &str = "case_closed_while_planning";
/// The timeline reason of a Stop, on each live run of the saved AutoResolve.
pub const STOPPED: &str = "standing_stopped";
/// The timeline reason of a plan a standing approval approved.
pub const STANDING_APPROVAL: &str = "standing_approval";
/// The org allowlist a person's Unblock puts a value on.
pub const UNBLOCK_LIST: &str = "Unblocked by AutoResolve";
/// The trigger-context key holding what the run's newest plan acts on.
pub(crate) const PLAN_TARGETS: &str = "plan_targets";
/// The trigger-context flag on a run whose plan targets could not be read.
pub(crate) const TARGETS_UNCHECKED: &str = "plan_targets_unchecked";
/// A plan target that is one of the run's own entities.
pub const OWN: &str = "own";
/// A plan target a worked run already changed.
pub const BLOCKED: &str = "blocked";
/// Other runs from this long before a run started still say how a value stands.
const TARGET_WINDOW_US: i64 = cases::PROMOTION_WINDOW_DAYS * 86_400_000_000;
/// The most org runs one plan check reads.
const TARGET_RUNS: u64 = 1000;
/// The run states that hold a value or settled it; the plan check reads only these.
const DECIDING_STATES: [RunState; 7] = [
    RunState::WaitingAnalysis,
    RunState::Investigating,
    RunState::WaitingApproval,
    RunState::Proceeding,
    RunState::Checking,
    RunState::Worked,
    RunState::Declined,
];

/// One standing approval, as the saved AutoResolve page and the case's response show it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct StandingGrant {
    pub id: String,
    pub autoresolve_id: String,
    /// The member whose approval it repeats.
    pub approved_by: String,
    pub connection: AutoResolveConnectionRef,
    pub tool: String,
    /// The repository and file the change edits, else the MCP's name.
    pub target: String,
    /// The kind of entity the approved change acted on, such as `ip`.
    pub entity_kind: Option<String>,
    pub granted_at_us: i64,
    /// Entities its runs confirmed changed.
    pub blocked: u64,
}

/// An entity a plan acts on, and whether a person's decision or another case speaks against it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PlanTarget {
    pub kind: String,
    pub value: String,
    /// `own`; a person's or another case's say: `declined`, `unblocked`, `allowlisted`,
    /// `elsewhere` (a live run of another case holds it); else `blocked` (a run changed it) or
    /// `other`.
    pub state: String,
    /// `unblocked` and `allowlisted`: the allowlist holding the value.
    pub allowlist: Option<String>,
    /// `declined`, `elsewhere` and `blocked`: the case of the run that decided, holds or changed
    /// it.
    pub incident_id: Option<String>,
    pub incident_title: Option<String>,
}

/// What the planning commit does with a new plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Decision {
    /// Asks as usual; the reason says why a standing approval did not approve it.
    Ask(Option<String>),
    Approve {
        grant_id: String,
        approver: String,
    },
}

/// What "Approve and keep blocking" did with the approver's standing approval.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum KeepBlocking {
    Stored,
    /// They already held one for the same change.
    Held,
    /// A Stop committed after the approval's time, so none was stored.
    Stopped,
}

impl KeepBlocking {
    /// Whether later runs repeat the change without asking.
    pub(crate) fn keeps(&self) -> bool {
        !matches!(self, Self::Stopped)
    }
}

/// The change a grant repeats, read from the step its approval named.
pub(crate) struct Granted {
    pub grant: GrantRow,
    pub connection_id: String,
    pub connection_name: String,
    pub tool: String,
    target: Value,
    entity_kind: Option<String>,
    confidence: u8,
}

/// One change step of a plan, as the match reads it.
pub(crate) struct PlannedChange<'a> {
    pub connection_id: &'a str,
    pub connection_name: &'a str,
    pub tool: &'a str,
    pub arguments: Value,
}

/// What the overrides read: approve rights and the org's allowlists; tests pass fixtures.
#[async_trait::async_trait]
pub(crate) trait StandingFacts: Send + Sync {
    async fn may_approve(
        &self,
        org: &str,
        email: &str,
        connection_id: &str,
    ) -> anyhow::Result<bool>;
    /// The name of the org allowlist holding `value`.
    async fn allowlisted(&self, org: &str, value: &str) -> anyhow::Result<Option<String>>;
}

/// The production [StandingFacts].
pub(crate) struct LiveStanding;

#[async_trait::async_trait]
impl StandingFacts for LiveStanding {
    async fn may_approve(
        &self,
        org: &str,
        email: &str,
        connection_id: &str,
    ) -> anyhow::Result<bool> {
        let seams = Seams::live().await;
        approve::may_approve_with(&seams, org, email, connection_id)
            .await
            .map_err(|e| anyhow::anyhow!(e.to_string()))
    }

    async fn allowlisted(&self, org: &str, value: &str) -> anyhow::Result<Option<String>> {
        let tuning =
            db::organization::read_org_setting(org, |s| s.security_tuning.shared()).await?;
        Ok(tuning.allowlisted(value).map(str::to_string))
    }
}

/// [LiveStanding] with one org's allowlists read once from the primary past the node cache, so an
/// Unblock committed on another node counts at once.
pub(crate) struct FreshAllowlists(Arc<TuningSettings>);

impl FreshAllowlists {
    pub(crate) async fn read(org: &str) -> Result<Self, AutoResolveError> {
        let settings = db::organization::read_org_setting_primary(org).await?;
        Ok(Self(settings.security_tuning.shared()))
    }
}

#[async_trait::async_trait]
impl StandingFacts for FreshAllowlists {
    async fn may_approve(
        &self,
        org: &str,
        email: &str,
        connection_id: &str,
    ) -> anyhow::Result<bool> {
        LiveStanding.may_approve(org, email, connection_id).await
    }

    async fn allowlisted(&self, _org: &str, value: &str) -> anyhow::Result<Option<String>> {
        Ok(self.0.allowlisted(value).map(str::to_string))
    }
}

/// The saved AutoResolve's standing approvals, newest first, with what each blocked.
pub async fn list(org: &str, autoresolve_id: &str) -> Result<Vec<StandingGrant>, AutoResolveError> {
    list_with(infra::db::get_orm_client_ro().await, org, autoresolve_id).await
}

pub(crate) async fn list_with<C: ConnectionTrait>(
    db: &C,
    org: &str,
    autoresolve_id: &str,
) -> Result<Vec<StandingGrant>, AutoResolveError> {
    let grants =
        ai_grants::list_scoped_with(db, org, SCOPE_AUTORESOLVE, &prefix(autoresolve_id)).await?;
    if grants.is_empty() {
        return Ok(Vec::new());
    }
    let blocked = blocked_by_grant(db, org, autoresolve_id, &grants).await?;
    let mut shown = Vec::with_capacity(grants.len());
    for grant in grants {
        let Some(granted) = load_granted(db, &grant).await? else {
            continue;
        };
        shown.push(StandingGrant {
            blocked: blocked.get(&grant.id).copied().unwrap_or_default(),
            id: grant.id,
            autoresolve_id: autoresolve_id.to_string(),
            approved_by: grant.user_email,
            target: shown_target(&granted.target, &granted.connection_name),
            connection: AutoResolveConnectionRef {
                id: granted.connection_id,
                name: granted.connection_name,
                removed: false,
            },
            tool: granted.tool,
            entity_kind: granted.entity_kind,
            granted_at_us: grant.granted_at,
        });
    }
    Ok(shown)
}

/// Stops every standing approval of the saved AutoResolve, for every case; the approver or anyone
/// who may approve through its MCP may. Returns how many stopped.
pub async fn stop(org: &str, autoresolve_id: &str, email: &str) -> Result<u64, ApproveError> {
    let seams = Seams::live().await;
    stop_with(&seams, org, autoresolve_id, email).await
}

pub(crate) async fn stop_with(
    seams: &Seams<'_>,
    org: &str,
    autoresolve_id: &str,
    email: &str,
) -> Result<u64, ApproveError> {
    let scope = prefix(autoresolve_id);
    let grants = ai_grants::list_scoped_with(seams.db, org, SCOPE_AUTORESOLVE, &scope).await?;
    let mut refused = Vec::new();
    for grant in &grants {
        let connection = grant_connection(grant);
        if !same_email(&grant.user_email, email)
            && !approve::may_approve_with(seams, org, email, connection).await?
        {
            refused.push(connection.to_string());
        }
    }
    if !refused.is_empty() {
        let approvers = approve::approvers_for_with(seams, org, &refused).await?;
        return Err(ApproveError::NoPermission { approvers });
    }
    let txn = seams.db.begin().await?;
    saved_table::locked(&txn, org, autoresolve_id).await?;
    let by = email.trim();
    let stopped =
        ai_grants::stop_scoped_with(&txn, org, SCOPE_AUTORESOLVE, &scope, by, now_micros()).await?;
    txn.commit().await?;
    if stopped > 0 {
        note_stop(seams.db, org, autoresolve_id, email).await;
    }
    // Sent even when nothing stopped here, so pressing Stop again repairs a region a send missed.
    if let Err(e) = sync_regions(seams.db, org, autoresolve_id).await {
        log::error!("[autoresolve] {org}/{autoresolve_id}: Stop not sent to the regions: {e}");
        return Err(ApproveError::NotReplicated);
    }
    Ok(stopped)
}

/// Stores the approver's standing approval of `option`'s change in the approval's transaction.
pub(crate) async fn grant_in(
    conn: &DatabaseTransaction,
    run: &RunRow,
    option: &[StepRow],
    email: &str,
    now: i64,
) -> Result<KeepBlocking, ApproveError> {
    let flow_id = run
        .autoresolve_id
        .as_deref()
        .ok_or(ApproveError::CannotKeepBlocking)?;
    let changes = planned(option);
    if !keeps_blocking(run, &changes) {
        return Err(ApproveError::CannotKeepBlocking);
    }
    let Some(step) = option.iter().find(|s| is_change(&s.kind)) else {
        return Err(ApproveError::CannotKeepBlocking);
    };
    let tool = grant_tool(&step.connection_id, &step.tool);
    let target = target_of(&changes[0].arguments, &candidate_values(run));
    let flow_prefix = prefix(flow_id);
    // Taken before the read and insert, as Stop does, so a Stop either deletes this grant or ends
    // before it and its mark outdates it.
    saved_table::locked(conn, &run.org, flow_id).await?;
    let mark = ai_grants::stop_mark_with(conn, &run.org, SCOPE_AUTORESOLVE, &flow_prefix).await?;
    if mark.is_some_and(|at| now <= at) {
        return Ok(KeepBlocking::Stopped);
    }
    let held = ai_grants::list_scoped_with(conn, &run.org, SCOPE_AUTORESOLVE, &flow_prefix);
    for grant in held.await? {
        if same_email(&grant.user_email, email)
            && grant.tool == tool
            && load_granted(conn, &grant)
                .await?
                .is_some_and(|g| g.target == target)
        {
            return Ok(KeepBlocking::Held);
        }
    }
    let operation = format!("{}{}", prefix(flow_id), step.id);
    let email = email.trim();
    let new = NewGrant {
        org_id: &run.org,
        user_email: email,
        tool: &tool,
        operation: &operation,
        scope: SCOPE_AUTORESOLVE,
        chat_id: None,
        granted_by: email,
    };
    ai_grants::insert_with(conn, &new, now).await?;
    Ok(KeepBlocking::Stored)
}

/// The run's trigger context marked as approved with "Approve and keep blocking"; `kept` is false
/// when a Stop at the same time stored no standing approval.
pub(crate) fn kept_blocking(run: &RunRow, kept: bool) -> String {
    let mut context = run
        .trigger_context
        .as_deref()
        .map(json_or_text)
        .unwrap_or_default();
    if !context.is_object() {
        context = Value::Object(Default::default());
    }
    context["kept_blocking"] = kept.into();
    context.to_string()
}

/// The run's trigger context marked as planning when its case closed.
pub(crate) fn marked_closed_while_planning(run: &RunRow) -> String {
    let mut context = run
        .trigger_context
        .as_deref()
        .map(json_or_text)
        .unwrap_or_default();
    if !context.is_object() {
        context = Value::Object(Default::default());
    }
    context[CLOSED_WHILE_PLANNING] = true.into();
    context.to_string()
}

/// Whether the run's approval also stored a standing approval.
pub(crate) fn was_kept_blocking(run: &RunRow) -> bool {
    let context = run.trigger_context.as_deref().map(json_or_text);
    context.is_some_and(|c| c["kept_blocking"].as_bool() == Some(true))
}

/// Whether the run's approval asked to keep blocking but a Stop at the same time prevented it.
pub(crate) fn keep_blocking_stopped(run: &RunRow) -> bool {
    let context = run.trigger_context.as_deref().map(json_or_text);
    context.is_some_and(|c| c["kept_blocking"].as_bool() == Some(false))
}

/// Sends the saved AutoResolve's standing approvals and its stop mark to the other regions, which
/// merge them; the row lock orders this region's sends.
pub(crate) async fn sync_regions(
    db: &DatabaseConnection,
    org: &str,
    autoresolve_id: &str,
) -> anyhow::Result<()> {
    if !get_o2_config().super_cluster.enabled {
        return Ok(());
    }
    use o2_enterprise::enterprise::super_cluster::queue;
    let txn = db.begin().await?;
    saved_table::locked(&txn, org, autoresolve_id).await?;
    let scope = prefix(autoresolve_id);
    let grants = ai_grants::replicated_with(&txn, org, SCOPE_AUTORESOLVE, &scope).await?;
    let set = Value::Array(grants.iter().map(ai_grants::to_json).collect());
    let value = bytes::Bytes::from(set.to_string());
    let key = format!(
        "{}/{org}/{autoresolve_id}",
        ai_grants::REPLICATED_STANDING_KEY
    );
    let mut tries = 1;
    while let Err(e) = queue::org_user_update(&key, value.clone(), false, None).await {
        if tries >= SYNC_TRIES {
            return Err(e);
        }
        log::warn!("[autoresolve] {key}: region sync failed, trying again: {e}");
        tries += 1;
    }
    txn.commit().await?;
    Ok(())
}

/// Whether one standing approval can repeat the option: every change names one of the run's
/// entities and all use one MCP, tool and target.
pub(crate) fn keeps_blocking(run: &RunRow, changes: &[PlannedChange<'_>]) -> bool {
    let values = candidate_values(run);
    let Some(first) = changes.first() else {
        return false;
    };
    let target = target_of(&first.arguments, &values);
    changes.iter().all(|change| {
        change.connection_id == first.connection_id
            && change.tool == first.tool
            && values.iter().any(|v| carries(&change.arguments, v))
            && target_of(&change.arguments, &values) == target
    })
}

/// The entity kind an option's changes act on, when "Approve and keep blocking" can be offered.
pub(crate) fn keep_blocking_kind(run: &RunRow, changes: &[PlannedChange<'_>]) -> Option<String> {
    run.autoresolve_id.as_ref()?;
    if !keeps_blocking(run, changes) {
        return None;
    }
    let arguments: Vec<Value> = changes.iter().map(|c| c.arguments.clone()).collect();
    acted_on(run, &arguments)
        .into_iter()
        .next()
        .map(|(kind, _)| kind)
}

/// The run detail's line for a plan a standing approval approved.
pub(crate) fn approved_under(run: &RunRow) -> Option<String> {
    standing_grant_id(run)?;
    let approver = run.approved_by.as_deref()?;
    Some(format!(
        "Auto-approved under {approver}'s standing approval"
    ))
}

/// The run's entities, as (kind, value), that the change arguments name.
pub(crate) fn acted_on(run: &RunRow, changes: &[Value]) -> Vec<(String, String)> {
    let entities = candidates(run);
    entities
        .into_iter()
        .filter(|(_, value)| changes.iter().any(|args| carries(args, value)))
        .collect()
}

/// The entity values a system run was given.
pub(crate) fn candidate_values(run: &RunRow) -> Vec<String> {
    candidates(run)
        .into_iter()
        .map(|(_, value)| value)
        .collect()
}

/// What the run's newest plan acts on, as its planning commit stored it.
pub(crate) fn stored_targets(run: &RunRow) -> Vec<PlanTarget> {
    let context = run.trigger_context.as_deref().map(json_or_text);
    context
        .and_then(|c| serde_json::from_value(c[PLAN_TARGETS].clone()).ok())
        .unwrap_or_default()
}

/// Whether the planning commit could not read what the run's newest plan acts on.
pub(crate) fn targets_unchecked(run: &RunRow) -> bool {
    let context = run.trigger_context.as_deref().map(json_or_text);
    context.is_some_and(|c| c[TARGETS_UNCHECKED].as_bool() == Some(true))
}

/// The arguments of every option's change steps in the run's newest plan; empty when unreadable.
pub(crate) fn planned_changes(run: &RunRow) -> Vec<Value> {
    let plan = run
        .plan
        .as_deref()
        .and_then(|p| serde_json::from_str::<PlanInput>(p).ok());
    let steps = plan
        .into_iter()
        .flat_map(|p| p.options)
        .flat_map(|o| o.steps);
    steps
        .filter(|s| s.kind == StepKind::Change)
        .map(|s| s.arguments)
        .collect()
}

/// The entities of the run's case and of other runs that the changes name, the run's own first,
/// each with how it stands; empty for a run that was given no entities.
pub(crate) async fn plan_targets<C: ConnectionTrait>(
    conn: &C,
    facts: &dyn StandingFacts,
    run: &RunRow,
    changes: &[Value],
) -> anyhow::Result<Vec<PlanTarget>> {
    let mut known = candidates(run);
    if known.is_empty() || changes.is_empty() {
        return Ok(Vec::new());
    }
    let others = other_runs(conn, run).await?;
    let more = case_entities(conn, run).await?;
    for entity in more.into_iter().chain(others.iter().flat_map(candidates)) {
        if !known.iter().any(|(_, value)| *value == entity.1) {
            known.push(entity);
        }
    }
    known.retain(|(_, value)| names(changes, value));
    classified(conn, facts, run, known, &others).await
}

/// The case's entities the run was not given, each with how it stands, for its planning turn.
pub(crate) async fn left_alone<C: ConnectionTrait>(
    conn: &C,
    facts: &dyn StandingFacts,
    run: &RunRow,
) -> anyhow::Result<Vec<PlanTarget>> {
    let own = candidate_values(run);
    if own.is_empty() {
        return Ok(Vec::new());
    }
    let mut rest = case_entities(conn, run).await?;
    rest.retain(|(_, value)| !own.contains(value));
    if rest.is_empty() {
        return Ok(Vec::new());
    }
    let others = other_runs(conn, run).await?;
    let mut shown = classified(conn, facts, run, rest, &others).await?;
    // A blocked value stays in a block list a plan rewrites, so it is not one to leave out.
    shown.retain(|t| t.state != BLOCKED);
    Ok(shown)
}

/// How a value stands for the run: one of its own (whose allowlisting the standing match checks
/// itself), else an allowlist, else a live run on another case, else the newest other system run
/// given it that a person's decline or a worked change naming it (`changed`) settled.
pub(crate) fn target_state<'a>(
    run: &RunRow,
    value: &str,
    listed: Option<&str>,
    (others, changed): (&'a [RunRow], &HashMap<String, Vec<String>>),
) -> (&'static str, Option<&'a RunRow>) {
    if candidate_values(run).iter().any(|v| v == value) {
        return (OWN, None);
    }
    if let Some(list) = listed {
        return match list == UNBLOCK_LIST {
            true => ("unblocked", None),
            false => ("allowlisted", None),
        };
    }
    let given: Vec<&RunRow> = others
        .iter()
        .filter(|o| o.id != run.id && candidate_values(o).iter().any(|v| v == value))
        .collect();
    let live = |o: &RunRow| RunState::parse(&o.state).is_some_and(|s| !s.is_terminal());
    // Another case's live run holds the value whatever newer runs say.
    if let Some(other) = given
        .iter()
        .find(|o| o.incident_id != run.incident_id && live(o))
    {
        return ("elsewhere", Some(other));
    }
    // A failed, unchanged or system-declined run settles nothing, as `Handled::of` reads a decline,
    // and neither does a worked run whose change left the value alone.
    let named = |o: &RunRow| {
        changed
            .get(&o.id)
            .is_some_and(|c| c.iter().any(|v| v == value))
    };
    for other in given {
        let by_person = other.declined_by.as_deref() != Some(SYSTEM_REQUESTER);
        match RunState::parse(&other.state) {
            Some(RunState::Declined) if by_person => return ("declined", Some(other)),
            Some(RunState::Worked) if named(other) => return (BLOCKED, Some(other)),
            _ => continue,
        }
    }
    ("other", None)
}

/// Whether a person's decision or another case's live run speaks against acting on the target.
pub(crate) fn overridden_state(state: &str) -> bool {
    matches!(
        state,
        "declined" | "unblocked" | "allowlisted" | "elsewhere"
    )
}

/// Why a standing approval leaves a plan for a person: the first target a person's decision or
/// another case's live run holds. Other values fall to [matches], as before.
pub(crate) fn beyond_own(targets: &[PlanTarget]) -> Option<String> {
    let target = targets.iter().find(|t| overridden_state(&t.state))?;
    Some(format!(
        "this plan also acts on {}, which {}",
        target.value,
        why_not_own(target)
    ))
}

/// The clause after "which" that says why a plan should leave the target alone.
pub(crate) fn why_not_own(target: &PlanTarget) -> String {
    match target.state.as_str() {
        "declined" => "a person declined".to_string(),
        "unblocked" => "a person unblocked".to_string(),
        "allowlisted" => format!(
            "is on the allowlist {}",
            target.allowlist.as_deref().unwrap_or_default()
        ),
        "elsewhere" => format!("case {} is handling", case_of(target)),
        BLOCKED => format!("was already blocked in case {}", case_of(target)),
        _ => "is not one of this run's entities".to_string(),
    }
}

/// Whether any of the change arguments names `value` as a whole token.
pub(crate) fn names(changes: &[Value], value: &str) -> bool {
    changes.iter().any(|c| carries(c, value))
}

/// The run's entity values the chosen option's change steps name, for a run with a chosen option.
pub(crate) fn changed_in(run: &RunRow, steps: &[StepRow]) -> Vec<String> {
    let named = acted_on(run, &chosen_changes(run, steps));
    named.into_iter().map(|(_, v)| v).collect()
}

/// The arguments of the chosen option's change steps.
pub(crate) fn chosen_changes(run: &RunRow, steps: &[StepRow]) -> Vec<Value> {
    super::chosen_steps(run, steps)
        .into_iter()
        .filter(|s| is_change(&s.kind))
        .map(|s| json_or_text(&s.arguments))
        .collect()
}

/// The change steps of an option, as the match and the keep-blocking offer read them.
pub(crate) fn planned(steps: &[StepRow]) -> Vec<PlannedChange<'_>> {
    steps
        .iter()
        .filter(|s| is_change(&s.kind))
        .map(|s| PlannedChange {
            connection_id: &s.connection_id,
            connection_name: &s.connection_name,
            tool: &s.tool,
            arguments: json_or_text(&s.arguments),
        })
        .collect()
}

/// The planning commit's choice for the plan of a system run, read before its transaction, as a
/// person's approval checks rights first; the commit re-reads the grant and the case under locks.
pub(crate) async fn decide(
    db: &DatabaseConnection,
    facts: &dyn StandingFacts,
    run: &RunRow,
    (plan, ai_recommended): (&PlanInput, bool),
    (changes, targets): (&[PlannedChange<'_>], Option<&[PlanTarget]>),
) -> Decision {
    if run.requester != SYSTEM_REQUESTER {
        return Decision::Ask(None);
    }
    let case = match &run.incident_id {
        Some(id) => alert_incidents::get_with(db, &run.org, id).await,
        None => return Decision::Ask(None),
    };
    let case = match case {
        // The planning commit declines it, so no reason to wait is kept.
        Ok(Some(case)) if closed_on(&case, run) => return Decision::Ask(None),
        Ok(case) => case,
        Err(e) => {
            log::warn!("[autoresolve] run {}: its case not read: {e}", run.id);
            return Decision::Ask(None);
        }
    };
    let (Some(flow_id), values) = (&run.autoresolve_id, candidate_values(run)) else {
        return Decision::Ask(None);
    };
    if values.is_empty() {
        return Decision::Ask(None);
    }
    let flow_prefix = prefix(flow_id);
    let grants = ai_grants::list_scoped_with(db, &run.org, SCOPE_AUTORESOLVE, &flow_prefix);
    let grants = match grants.await {
        Ok(grants) => grants,
        Err(e) => {
            log::warn!(
                "[autoresolve] run {}: standing approvals not read: {e}",
                run.id
            );
            return Decision::Ask(Some("the standing approvals could not be read".into()));
        }
    };
    // A person's decision on a value outside the run's own outranks any grant.
    if !grants.is_empty() {
        let beyond = targets.map_or_else(
            || Some("what this plan acts on could not be checked".to_string()),
            beyond_own,
        );
        if beyond.is_some() {
            return Decision::Ask(beyond);
        }
    }
    let open = case.as_ref().is_some_and(|c| c.status != "resolved");
    let mut first_reason = None;
    for grant in grants {
        let reason = match load_granted(db, &grant).await {
            Ok(Some(granted)) => {
                match matches(&granted, (plan, ai_recommended), changes, &values) {
                    Ok(()) => match overridden(facts, &run.org, &granted, open, &values).await {
                        None => {
                            return Decision::Approve {
                                grant_id: grant.id,
                                approver: grant.user_email,
                            };
                        }
                        Some(reason) => reason,
                    },
                    Err(reason) => reason,
                }
            }
            Ok(None) => "the approved change is gone".to_string(),
            Err(e) => format!("the standing approval could not be read: {e}"),
        };
        first_reason.get_or_insert(reason);
    }
    Decision::Ask(first_reason)
}

/// Whether the plan repeats the granted change for these entities: the AI itself recommends it
/// (`ai_recommended`), is as sure as when it was approved, and uses the same MCP, tool and target.
pub(crate) fn matches(
    granted: &Granted,
    (plan, ai_recommended): (&PlanInput, bool),
    changes: &[PlannedChange<'_>],
    values: &[String],
) -> Result<(), String> {
    let first = plan.options.first();
    let Some(option) = first.filter(|o| o.recommended && ai_recommended) else {
        return Err("the AI recommends no option".into());
    };
    if rank(option.confidence) < granted.confidence {
        return Err("the AI is less sure of this plan than of the approved one".into());
    }
    if changes.is_empty() {
        return Err("this plan changes nothing".into());
    }
    for change in changes {
        if change.connection_id != granted.connection_id {
            return Err(format!(
                "this plan uses another MCP, {}",
                change.connection_name
            ));
        }
        if change.tool != granted.tool {
            return Err(format!("this plan uses another tool, {}", change.tool));
        }
        let target = target_of(&change.arguments, values);
        if target != granted.target {
            return Err(another_target(
                &target,
                &granted.target,
                change.connection_name,
            ));
        }
        if !values.iter().any(|v| carries(&change.arguments, v)) {
            return Err("a change in this plan names none of the new entities".into());
        }
    }
    match values
        .iter()
        .find(|v| !changes.iter().any(|c| carries(&c.arguments, v)))
    {
        Some(left) => Err(format!("this plan leaves out {left}")),
        None => Ok(()),
    }
}

/// The grant a run was approved under, if a standing approval approved it.
pub(crate) fn standing_grant_id(run: &RunRow) -> Option<String> {
    let context = json_or_text(run.trigger_context.as_deref()?);
    context["standing_grant_id"].as_str().map(str::to_string)
}

/// Whether the run's security case closed after the run started, so its plan is declined; a
/// close while it planned is kept on the run, so a reopen does not undo it.
pub(crate) fn closed_on(case: &CaseRow, run: &RunRow) -> bool {
    let context = run.trigger_context.as_deref().map(json_or_text);
    let marked = context.is_some_and(|c| c[CLOSED_WHILE_PLANNING].as_bool() == Some(true));
    marked
        || (case.security_case
            && case.status == "resolved"
            && case.resolved_at.is_none_or(|at| at >= run.created_at_us))
}

pub(crate) fn is_change(kind: &str) -> bool {
    kind == StepKind::Change.as_str()
}

/// A person's override that keeps a matching plan waiting; read errors count as overrides.
async fn overridden(
    facts: &dyn StandingFacts,
    org: &str,
    granted: &Granted,
    case_open: bool,
    values: &[String],
) -> Option<String> {
    if !case_open {
        return Some("the case is closed".into());
    }
    let approver = &granted.grant.user_email;
    match facts
        .may_approve(org, approver, &granted.connection_id)
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            let mcp = &granted.connection_name;
            return Some(format!(
                "{approver} can no longer approve changes through {mcp}"
            ));
        }
        Err(e) => {
            log::warn!("[autoresolve] {org}: approve right of {approver} unknown: {e}");
            return Some(format!("{approver}'s approve right could not be checked"));
        }
    }
    for value in values {
        match facts.allowlisted(org, value).await {
            Ok(None) => {}
            Ok(Some(list)) => return Some(format!("{value} is on the allowlist {list}")),
            Err(e) => {
                log::warn!("[autoresolve] {org}: allowlists not read: {e}");
                return Some("the allowlists could not be read".into());
            }
        }
    }
    None
}

/// The grant's step, the run that approved it and how sure the AI was of it then.
async fn load_granted<C: ConnectionTrait>(
    conn: &C,
    grant: &GrantRow,
) -> Result<Option<Granted>, AutoResolveError> {
    let Some((_, step_id)) = grant.operation.split_once(':') else {
        return Ok(None);
    };
    let Some(step) = autoresolve_steps::get_with(conn, &grant.org_id, step_id).await? else {
        return Ok(None);
    };
    let run = autoresolve_runs::get_with(conn, &grant.org_id, &step.run_id).await?;
    let arguments = json_or_text(&step.arguments);
    let (values, confidence, entity_kind) = match &run {
        Some(run) => (
            candidate_values(run),
            rank(approved_confidence(run, &step)),
            acted_on(run, std::slice::from_ref(&arguments))
                .into_iter()
                .next()
                .map(|(kind, _)| kind),
        ),
        None => (Vec::new(), 0, None),
    };
    Ok(Some(Granted {
        grant: grant.clone(),
        target: target_of(&arguments, &values),
        entity_kind,
        connection_id: step.connection_id,
        connection_name: step.connection_name,
        tool: step.tool,
        confidence,
    }))
}

/// The confidence of the option the step belonged to, from the plan of the step's revision.
fn approved_confidence(run: &RunRow, step: &StepRow) -> Option<Confidence> {
    let at = super::plan::OPTION_IDS
        .iter()
        .position(|id| Some(*id) == step.option_id.as_deref())?;
    let history: Vec<PlanRevision> = run
        .plan_history
        .as_deref()
        .and_then(|h| serde_json::from_str(h).ok())
        .unwrap_or_default();
    if let Some(revision) = history.iter().find(|r| r.revision == step.revision) {
        return revision.options.get(at)?.confidence;
    }
    let plan: PlanInput = serde_json::from_str(run.plan.as_deref()?).ok()?;
    (run.revision == step.revision)
        .then(|| plan.options.get(at)?.confidence)
        .flatten()
}

/// Per grant, the entities its worked runs' changes named, the approval that made it included:
/// a block counts once its check confirmed it.
async fn blocked_by_grant<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
    grants: &[GrantRow],
) -> Result<HashMap<String, u64>, AutoResolveError> {
    let worked =
        autoresolve_runs::ended_for_autoresolve_with(conn, org, autoresolve_id, RunState::Worked)
            .await?;
    let by_step: HashMap<&str, &str> = grants
        .iter()
        .filter_map(|g| Some((g.operation.split_once(':')?.1, g.id.as_str())))
        .collect();
    let mut blocked: HashMap<String, u64> = HashMap::new();
    for run in worked {
        let under = standing_grant_id(&run);
        if under.is_none() && !was_kept_blocking(&run) {
            continue;
        }
        let steps = autoresolve_steps::list_for_run_with(conn, org, &run.id).await?;
        let granted = || {
            let step = steps.iter().find(|s| by_step.contains_key(s.id.as_str()))?;
            by_step.get(step.id.as_str()).map(|id| id.to_string())
        };
        let Some(id) = under.or_else(granted) else {
            continue;
        };
        let changed = changed_in(&run, &steps);
        *blocked.entry(id).or_default() += u64::try_from(changed.len()).unwrap_or_default();
    }
    Ok(blocked)
}

/// Puts the Stop on the timeline of each case a run of the saved AutoResolve still works on.
async fn note_stop(db: &DatabaseConnection, org: &str, autoresolve_id: &str, email: &str) {
    let live = match autoresolve_runs::live_for_autoresolve_with(db, org, autoresolve_id).await {
        Ok(live) => live,
        Err(e) => {
            log::warn!("[autoresolve] {org}/{autoresolve_id}: Stop not noted: {e}");
            return;
        }
    };
    for run in live {
        let Some(case_id) = &run.incident_id else {
            continue;
        };
        let by = email.trim();
        let event = IncidentEvent::autoresolve_decided(&run.id, false, by, Some(STOPPED));
        if let Err(e) = crate::incidents::append_event(org, case_id, event).await {
            log::warn!("[autoresolve] {org}/{case_id}: Stop not noted: {e}");
        }
    }
}

/// Where a change lands: its arguments without the text [VARYING_KEYS], each entity value read
/// as [ENTITY] and each list as a set; an object or list under such a key can name the target.
fn target_of(arguments: &Value, values: &[String]) -> Value {
    match arguments {
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .filter_map(|(key, value)| {
                    let compared = match VARYING_KEYS.contains(&key.as_str()) {
                        true => structured(value)?,
                        false => value.clone(),
                    };
                    Some((key.clone(), target_of(&compared, values)))
                })
                .collect(),
        ),
        Value::Array(items) => {
            let mut set: Vec<Value> = items.iter().map(|v| target_of(v, values)).collect();
            set.sort_by_key(Value::to_string);
            set.dedup();
            Value::Array(set)
        }
        Value::String(text) => Value::String(masked(text, values)),
        other => other.clone(),
    }
}

/// A varying argument's object or list, also one sent as JSON text; `None` for plain text.
fn structured(value: &Value) -> Option<Value> {
    let parsed = match value {
        Value::String(text) => serde_json::from_str(text).ok()?,
        other => other.clone(),
    };
    (parsed.is_object() || parsed.is_array()).then_some(parsed)
}

/// Why a change's target is not the granted one: the target as shown, else the argument that
/// differs.
fn another_target(target: &Value, granted: &Value, connection_name: &str) -> String {
    let shown = shown_target(target, connection_name);
    if shown != shown_target(granted, connection_name) {
        return format!("this plan changes another target, {shown}");
    }
    let empty = Map::new();
    let (now, then) = (
        target.as_object().unwrap_or(&empty),
        granted.as_object().unwrap_or(&empty),
    );
    let differs = now
        .keys()
        .chain(then.keys())
        .find(|key| now.get(*key) != then.get(*key));
    match differs {
        Some(key) => format!("this plan changes another target: its {key} differs"),
        None => "this plan changes another target".into(),
    }
}

/// The target's plain text values, [TARGET_KEYS] first, else the MCP's name.
fn shown_target(target: &Value, connection_name: &str) -> String {
    let Some(fields) = target.as_object() else {
        return connection_name.to_string();
    };
    let order = |key: &str| TARGET_KEYS.iter().position(|k| *k == key);
    let mut keys: Vec<&String> = fields.keys().collect();
    keys.sort_by(|a, b| {
        let (a_at, b_at) = (
            order(a).unwrap_or(usize::MAX),
            order(b).unwrap_or(usize::MAX),
        );
        a_at.cmp(&b_at).then_with(|| a.cmp(b))
    });
    let parts: Vec<&str> = keys
        .into_iter()
        .filter_map(|key| fields[key].as_str())
        .filter(|v| !v.is_empty() && !v.contains(ENTITY))
        .collect();
    if parts.is_empty() {
        return connection_name.to_string();
    }
    parts.join("/")
}

/// The text with each whole-token entity value read as [ENTITY].
fn masked(text: &str, values: &[String]) -> String {
    let mut out = text.to_string();
    for value in values {
        let value = value.trim();
        for at in token_starts(&out, value).into_iter().rev() {
            out.replace_range(at..at + value.len(), ENTITY);
        }
    }
    out
}

/// Whether a string anywhere in the arguments holds `value` as a whole token.
fn carries(arguments: &Value, value: &str) -> bool {
    match arguments {
        Value::String(text) => !token_starts(text, value.trim()).is_empty(),
        Value::Array(items) => items.iter().any(|v| carries(v, value)),
        Value::Object(map) => map.values().any(|v| carries(v, value)),
        _ => false,
    }
}

/// Where `value` starts in `text` as a whole token.
fn token_starts(text: &str, value: &str) -> Vec<usize> {
    if value.is_empty() {
        return Vec::new();
    }
    let continues = |c: char| c.is_alphanumeric() || VALUE_CHARS.contains(&c);
    text.match_indices(value)
        .filter(|(at, _)| {
            let before = text[..*at].chars().next_back();
            let mut after = text[at + value.len()..].chars();
            let next = after.next();
            let before_ok = before.is_none_or(|c| !continues(c) && c != '.');
            let after_ok = match next {
                None => true,
                Some('.') => after.next().is_none_or(|c| !c.is_alphanumeric()),
                Some(c) => !continues(c),
            };
            before_ok && after_ok
        })
        .map(|(at, _)| at)
        .collect()
}

fn rank(confidence: Option<Confidence>) -> u8 {
    match confidence {
        Some(Confidence::High) => 3,
        Some(Confidence::Medium) => 2,
        Some(Confidence::Low) => 1,
        None => 0,
    }
}

/// The (kind, value) pairs of the entities a system run was given.
fn candidates(run: &RunRow) -> Vec<(String, String)> {
    let context = run.trigger_context.as_deref().map(json_or_text);
    let entities = context
        .as_ref()
        .and_then(|c| c["candidate_entities"].as_array());
    entities
        .map(|list| {
            list.iter()
                .filter_map(|e| Some((e["kind"].as_str()?.into(), e["value"].as_str()?.into())))
                .collect()
        })
        .unwrap_or_default()
}

/// The run's case entities: those it lists, then those its timeline says joined.
async fn case_entities<C: ConnectionTrait>(
    conn: &C,
    run: &RunRow,
) -> anyhow::Result<Vec<(String, String)>> {
    let Some(id) = &run.incident_id else {
        return Ok(Vec::new());
    };
    let Some(case) = alert_incidents::get_with(conn, &run.org, id).await? else {
        return Ok(Vec::new());
    };
    let events = incident_events::get_with(conn, &run.org, id).await?;
    let items = incident::case_items(&case, &events);
    Ok(items.into_iter().map(|e| (e.kind, e.value)).collect())
}

/// The org's other system runs, newest first, that say how a value of this run stands.
async fn other_runs<C: ConnectionTrait>(conn: &C, run: &RunRow) -> anyhow::Result<Vec<RunRow>> {
    let since = run.created_at_us.saturating_sub(TARGET_WINDOW_US);
    let runs = autoresolve_runs::requested_since_with(
        conn,
        &run.org,
        (SYSTEM_REQUESTER, &DECIDING_STATES),
        since,
        TARGET_RUNS,
    )
    .await?;
    Ok(runs.into_iter().filter(|o| o.id != run.id).collect())
}

/// The values each worked run of `others` given one of `values` named in its chosen change.
async fn worked_changes<C: ConnectionTrait>(
    conn: &C,
    others: &[RunRow],
    values: &[&str],
) -> anyhow::Result<HashMap<String, Vec<String>>> {
    let mut changed = HashMap::new();
    for other in others {
        let worked = RunState::parse(&other.state) == Some(RunState::Worked);
        let given = candidate_values(other);
        if !worked || !given.iter().any(|v| values.contains(&v.as_str())) {
            continue;
        }
        let steps = autoresolve_steps::list_for_run_with(conn, &other.org, &other.id).await?;
        changed.insert(other.id.clone(), changed_in(other, &steps));
    }
    Ok(changed)
}

/// Each entity with [target_state], its allowlist and the case that decided or holds it.
async fn classified<C: ConnectionTrait>(
    conn: &C,
    facts: &dyn StandingFacts,
    run: &RunRow,
    entities: Vec<(String, String)>,
    others: &[RunRow],
) -> anyhow::Result<Vec<PlanTarget>> {
    let values: Vec<&str> = entities.iter().map(|(_, v)| v.as_str()).collect();
    let changed = worked_changes(conn, others, &values).await?;
    let mut titles: HashMap<String, Option<String>> = HashMap::new();
    let mut shown = Vec::with_capacity(entities.len());
    for (kind, value) in entities {
        let listed = facts.allowlisted(&run.org, &value).await?;
        let (state, by) = target_state(run, &value, listed.as_deref(), (others, &changed));
        let incident_id = by.and_then(|o| o.incident_id.clone());
        let incident_title = match &incident_id {
            Some(id) => title_of(conn, &run.org, id, &mut titles).await?,
            None => None,
        };
        shown.push(PlanTarget {
            kind,
            value,
            state: state.to_string(),
            allowlist: listed,
            incident_id,
            incident_title,
        });
    }
    Ok(shown)
}

async fn title_of<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    case_id: &str,
    titles: &mut HashMap<String, Option<String>>,
) -> anyhow::Result<Option<String>> {
    if let Some(title) = titles.get(case_id) {
        return Ok(title.clone());
    }
    let title = alert_incidents::get_with(conn, org, case_id)
        .await?
        .and_then(|c| c.title);
    titles.insert(case_id.to_string(), title.clone());
    Ok(title)
}

fn case_of(target: &PlanTarget) -> &str {
    let case = target
        .incident_title
        .as_ref()
        .or(target.incident_id.as_ref());
    case.map_or("", String::as_str)
}

fn prefix(autoresolve_id: &str) -> String {
    format!("{autoresolve_id}:")
}

fn grant_tool(connection_id: &str, tool: &str) -> String {
    format!("{connection_id}:{tool}")
}

fn grant_connection(grant: &GrantRow) -> &str {
    grant
        .tool
        .split_once(':')
        .map_or(grant.tool.as_str(), |(id, _)| id)
}

fn same_email(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}

#[cfg(test)]
mod tests {
    use config::meta::autoresolve::OptionInput;
    use infra::table::{
        autoresolve_runs::{NewRun, RunPatch},
        autoresolve_steps::NewStep,
    };
    use serde_json::json;

    use super::*;
    use crate::autoresolve::test_support::{Facts, ORG, memory_db, new_run, new_step};

    const DANA: &str = "dana@acme.com";

    /// (name, grant, plan, the AI's own pick, its changes, the run's entity values, the answer)
    type MatchCase<'a> = (
        &'a str,
        Granted,
        PlanInput,
        bool,
        Vec<PlannedChange<'a>>,
        &'a [&'a str],
        Result<(), &'a str>,
    );

    fn granted_as(tool: &str, arguments: Value) -> Granted {
        let values = ["10.0.0.1".to_string()];
        Granted {
            grant: GrantRow {
                id: "g1".into(),
                org_id: "acme".into(),
                user_email: DANA.into(),
                tool: format!("c1:{tool}"),
                operation: "f1:s0".into(),
                scope: SCOPE_AUTORESOLVE.into(),
                chat_id: None,
                granted_by: DANA.into(),
                granted_at: 1,
            },
            connection_id: "c1".into(),
            connection_name: "github".into(),
            tool: tool.into(),
            target: target_of(&arguments, &values),
            entity_kind: Some("ip".into()),
            confidence: rank(Some(Confidence::Medium)),
        }
    }

    fn granted() -> Granted {
        let approved = json!({"repo": "acme/fw", "path": "deny.txt", "content": "10.0.0.1"});
        granted_as("edit_file", approved)
    }

    fn plan(recommended: bool, confidence: Confidence) -> PlanInput {
        PlanInput {
            options: vec![OptionInput {
                title: "Deny the IPs".into(),
                recommended,
                changes_production_directly: false,
                tradeoffs: String::new(),
                reason: String::new(),
                steps: Vec::new(),
                partial_fix: None,
                confidence: Some(confidence),
                makes_worse: None,
            }],
            omitted_count: 0,
            omitted_reason: None,
            missing_capability: None,
            cause: None,
            evidence: Vec::new(),
        }
    }

    fn change<'a>(connection_id: &'a str, tool: &'a str, arguments: Value) -> PlannedChange<'a> {
        PlannedChange {
            connection_id,
            connection_name: if connection_id == "c1" {
                "github"
            } else {
                "jira"
            },
            tool,
            arguments,
        }
    }

    fn edit<'a>(
        connection_id: &'a str,
        tool: &'a str,
        path: &str,
        content: &str,
    ) -> PlannedChange<'a> {
        let arguments =
            json!({"repo": "acme/fw", "path": path, "content": content, "branch": "b9"});
        change(connection_id, tool, arguments)
    }

    #[test]
    fn a_plan_matches_only_the_granted_change_for_every_new_entity() {
        use Confidence::{High, Low};
        let same = || edit("c1", "edit_file", "deny.txt", "10.0.0.1\n10.0.0.2\n");
        let firewall = || {
            granted_as(
                "block_ip",
                json!({"firewall_id": "fw1", "ip": "10.0.0.1", "ttl": 60}),
            )
        };
        let block = |fw: &str, reason: &str| {
            change(
                "c1",
                "block_ip",
                json!({"firewall_id": fw, "ip": "10.0.0.2", "ttl": 60, "reason": reason}),
            )
        };
        let in_body = |fw: &str| {
            change(
                "c1",
                "block_ip",
                json!({"body": {"firewall_id": fw, "ip": "10.0.0.2"}}),
            )
        };
        let in_text = |fw: &str| {
            let body = json!({"firewall_id": fw, "ip": "10.0.0.2", "reason": "scan"});
            change("c1", "block_ip", json!({"body": body.to_string()}))
        };
        let body_grant = || {
            granted_as(
                "block_ip",
                json!({"body": {"firewall_id": "fw1", "ip": "10.0.0.1"}}),
            )
        };
        #[rustfmt::skip]
        let cases: [MatchCase; 16] = [
            ("same change, other content and branch", granted(), plan(true, High), true, vec![same()], &["10.0.0.2"], Ok(())),
            ("not recommended", granted(), plan(false, High), true, vec![same()], &["10.0.0.2"], Err("the AI recommends no option")),
            ("the server's pick, not the AI's", granted(), plan(true, High), false, vec![same()], &["10.0.0.2"], Err("the AI recommends no option")),
            ("less sure", granted(), plan(true, Low), true, vec![same()], &["10.0.0.2"], Err("the AI is less sure of this plan than of the approved one")),
            ("no change", granted(), plan(true, High), true, vec![], &["10.0.0.2"], Err("this plan changes nothing")),
            ("other MCP", granted(), plan(true, High), true, vec![edit("c2", "edit_file", "deny.txt", "10.0.0.2")], &["10.0.0.2"], Err("this plan uses another MCP, jira")),
            ("other tool", granted(), plan(true, High), true, vec![edit("c1", "delete_file", "deny.txt", "10.0.0.2")], &["10.0.0.2"], Err("this plan uses another tool, delete_file")),
            ("other target", granted(), plan(true, High), true, vec![edit("c1", "edit_file", "allow.txt", "10.0.0.2")], &["10.0.0.2"], Err("this plan changes another target, acme/fw/allow.txt")),
            ("a longer address is not the entity", granted(), plan(true, High), true, vec![edit("c1", "edit_file", "deny.txt", "10.0.0.20")], &["10.0.0.2"], Err("a change in this plan names none of the new entities")),
            ("an entity left out", granted(), plan(true, High), true, vec![same()], &["10.0.0.2", "10.0.0.3"], Err("this plan leaves out 10.0.0.3")),
            ("direct tool, same firewall, other reason", firewall(), plan(true, High), true, vec![block("fw1", "scan")], &["10.0.0.2"], Ok(())),
            ("direct tool, other firewall", firewall(), plan(true, High), true, vec![block("fw2", "scan")], &["10.0.0.2"], Err("this plan changes another target, fw2")),
            ("request body, same firewall", body_grant(), plan(true, High), true, vec![in_body("fw1")], &["10.0.0.2"], Ok(())),
            ("request body, other firewall", body_grant(), plan(true, High), true, vec![in_body("fw2")], &["10.0.0.2"], Err("this plan changes another target: its body differs")),
            ("body as JSON text, same firewall", body_grant(), plan(true, High), true, vec![in_text("fw1")], &["10.0.0.2"], Ok(())),
            ("body as JSON text, other firewall", body_grant(), plan(true, High), true, vec![in_text("fw2")], &["10.0.0.2"], Err("this plan changes another target: its body differs")),
        ];
        for (name, granted, plan, ai_pick, changes, values, want) in cases {
            let values: Vec<String> = values.iter().map(|v| v.to_string()).collect();
            let got = matches(&granted, (&plan, ai_pick), &changes, &values);
            assert_eq!(
                got.as_ref().map_err(String::as_str),
                want.as_ref().map_err(|e| *e),
                "{name}"
            );
        }
    }

    #[tokio::test]
    async fn a_matching_plan_still_waits_on_a_manual_override() {
        let facts = |denied, listed, broken| Facts {
            denied,
            listed,
            broken,
        };
        #[rustfmt::skip]
        let cases: [(&str, Facts, bool, Option<&str>); 5] = [
            ("nothing overrides", Facts::default(), true, None),
            ("case closed", Facts::default(), false, Some("the case is closed")),
            ("approver lost the right", facts(vec![DANA], vec![], false), true, Some("dana@acme.com can no longer approve changes through github")),
            ("right unreadable counts as lost", facts(vec![], vec![], true), true, Some("dana@acme.com's approve right could not be checked")),
            ("allowlisted", facts(vec![], vec![("10.0.0.2", "Partner egress")], false), true, Some("10.0.0.2 is on the allowlist Partner egress")),
        ];
        let values = vec!["10.0.0.2".to_string()];
        for (name, facts, open, want) in cases {
            let got = overridden(&facts, "acme", &granted(), open, &values).await;
            assert_eq!(got.as_deref(), want, "{name}");
        }
    }

    #[tokio::test]
    async fn a_plan_target_stands_by_the_decisions_and_runs_on_its_value() {
        let db = memory_db().await;
        // (run, case, the value it was given, state, declined by); r1 is the planning run.
        #[rustfmt::skip]
        let made = [
            ("r1", "case1", "10.0.0.1", "investigating", None),
            ("declined", "case0", "10.0.0.3", "declined", Some("ada@acme.com")),
            ("closed", "case4", "10.0.0.6", "declined", Some(SYSTEM_REQUESTER)),
            ("held", "case2", "10.0.0.4", "waiting_approval", None),
            ("live here", "case1", "10.0.0.8", "proceeding", None),
            ("worked", "case3", "10.0.0.5", "worked", None),
            ("failed", "case5", "10.0.0.7", "failed", None),
            ("failed later", "case6", "10.0.0.10", "failed", None),
            ("declined earlier", "case7", "10.0.0.10", "declined", Some("ada@acme.com")),
            ("worked later", "case8", "10.0.0.11", "worked", None),
            ("held earlier", "case9", "10.0.0.11", "waiting_approval", None),
            ("worked elsewhere", "case10", "10.0.0.12", "worked", None),
            ("declined first", "case11", "10.0.0.12", "declined", Some("ada@acme.com")),
        ];
        // The IP each worked run's chosen change named; "worked elsewhere" changed another one.
        let changes = [
            ("worked", "10.0.0.5"),
            ("worked later", "10.0.0.11"),
            ("worked elsewhere", "10.0.0.13"),
        ];
        let mut rows = Vec::new();
        for (id, case, value, state, declined_by) in made {
            let context = json!({"candidate_entities": [{"kind": "ip", "value": value}]});
            let new = NewRun {
                trigger_context: Some(context.to_string()),
                ..new_run(id)
            };
            let mut row = autoresolve_runs::insert_with(&db, new).await.unwrap();
            row.incident_id = Some(case.into());
            row.state = state.into();
            row.declined_by = declined_by.map(str::to_string);
            if let Some((_, ip)) = changes.iter().find(|(run, _)| *run == id) {
                row.chosen_option_id = Some("A".into());
                let step = NewStep {
                    revision: row.revision,
                    arguments: json!({"ip": ip}).to_string(),
                    ..new_step(id, &format!("s-{id}"), "A", 1, "c1", "fw")
                };
                autoresolve_steps::insert_many(&db, vec![step])
                    .await
                    .unwrap();
                let context = json!({"candidate_entities": [
                    {"kind": "ip", "value": value}, {"kind": "ip", "value": ip}
                ]});
                row.trigger_context = Some(context.to_string());
            }
            rows.push(row);
        }
        let (run, others) = rows.split_first().unwrap();
        let values: Vec<&str> = made.iter().map(|m| m.2).collect();
        let changed = worked_changes(&db, others, &values).await.unwrap();
        // (value, the allowlist holding it, its state, the run that says so)
        #[rustfmt::skip]
        let cases = [
            ("10.0.0.1", None, OWN, None),
            ("10.0.0.1", Some("Partner egress"), OWN, None),
            ("10.0.0.2", Some(UNBLOCK_LIST), "unblocked", None),
            ("10.0.0.9", Some("Partner egress"), "allowlisted", None),
            ("10.0.0.3", None, "declined", Some("declined")),
            ("10.0.0.6", None, "other", None),
            ("10.0.0.4", None, "elsewhere", Some("held")),
            ("10.0.0.8", None, "other", None),
            ("10.0.0.5", None, BLOCKED, Some("worked")),
            ("10.0.0.7", None, "other", None),
            ("10.0.0.2", None, "other", None),
            ("10.0.0.10", None, "declined", Some("declined earlier")),
            ("10.0.0.11", None, "elsewhere", Some("held earlier")),
            ("10.0.0.12", None, "declined", Some("declined first")),
        ];
        for (value, listed, want, by) in cases {
            let (state, said) = target_state(run, value, listed, (others, &changed));
            let said = said.map(|r| r.id.as_str());
            assert_eq!((state, said), (want, by), "{value} {listed:?}");
        }
        let target = |value: &str, state: &str| PlanTarget {
            kind: "ip".into(),
            value: value.into(),
            state: state.into(),
            allowlist: None,
            incident_id: Some("case2".into()),
            incident_title: Some("Web attack".into()),
        };
        // Only a person's decision or another case's live run keeps a standing approval off.
        let benign = [target("10.0.0.1", OWN), target("10.0.0.5", BLOCKED)];
        assert_eq!(beyond_own(&benign), None);
        let held = [target("10.0.0.5", BLOCKED), target("10.0.0.4", "elsewhere")];
        assert_eq!(
            beyond_own(&held).as_deref(),
            Some("this plan also acts on 10.0.0.4, which case Web attack is handling")
        );
    }

    #[tokio::test]
    async fn keep_blocking_is_offered_when_one_grant_repeats_every_change() {
        let db = memory_db().await;
        let context = json!({"candidate_entities": [
            {"kind": "ip", "value": "10.0.0.2"}, {"kind": "ip", "value": "10.0.0.3"}
        ]});
        let mut runs = Vec::new();
        for (id, autoresolve_id) in [("r1", Some("f1".to_string())), ("r2", None)] {
            let new = NewRun {
                autoresolve_id,
                trigger_context: Some(context.to_string()),
                ..new_run(id)
            };
            runs.push(autoresolve_runs::insert_with(&db, new).await.unwrap());
        }
        let run = |flow: Option<&str>| &runs[usize::from(flow.is_none())];
        let deny =
            |fw: &str, ip: &str| change("c1", "block_ip", json!({"firewall_id": fw, "ip": ip}));
        #[rustfmt::skip]
        let cases = [
            ("every change names one", Some("f1"), vec![deny("fw1", "10.0.0.2"), deny("fw1", "10.0.0.3")], Some("ip")),
            ("a change names none", Some("f1"), vec![deny("fw1", "10.0.0.2"), deny("fw1", "x")], None),
            ("two firewalls", Some("f1"), vec![deny("fw1", "10.0.0.2"), deny("fw2", "10.0.0.2")], None),
            ("two tools", Some("f1"), vec![deny("fw1", "10.0.0.2"), change("c1", "edit_file", json!({"ip": "10.0.0.3"}))], None),
            ("no change", Some("f1"), vec![], None),
            ("a person's run", None, vec![deny("fw1", "10.0.0.2")], None),
        ];
        for (name, flow, changes, want) in cases {
            assert_eq!(
                keep_blocking_kind(run(flow), &changes).as_deref(),
                want,
                "{name}"
            );
        }
        let steps = ["10.0.0.2", "10.0.0.3"]
            .into_iter()
            .zip(1..)
            .map(|(ip, seq)| NewStep {
                tool: "block_ip".into(),
                arguments: json!({"firewall_id": "fw1", "ip": ip}).to_string(),
                ..new_step("r1", &format!("s{seq}"), "A", seq, "c1", "fw")
            });
        autoresolve_steps::insert_many(&db, steps.collect())
            .await
            .unwrap();
        let option = autoresolve_steps::list_for_run_with(&db, ORG, "r1")
            .await
            .unwrap();
        // (approval time, what keep blocking does); a Stop marked at 20 comes before the last.
        let rows = [
            (10, KeepBlocking::Stored),
            (11, KeepBlocking::Held),
            (20, KeepBlocking::Stopped),
        ];
        for (now, want) in rows {
            if now == 20 {
                // The grant counts the blocks of the approval that made it.
                let patch = RunPatch {
                    chosen_option_id: Some(Some("A".into())),
                    trigger_context: Some(kept_blocking(&runs[0], true)),
                    ..Default::default()
                };
                let (from, to) = ([RunState::Investigating], RunState::Worked);
                autoresolve_runs::set_state_with(&db, ORG, "r1", &from, to, patch)
                    .await
                    .unwrap();
                let grants = list_with(&db, ORG, "f1").await.unwrap();
                assert_eq!(grants.iter().map(|g| g.blocked).collect::<Vec<_>>(), [2]);
                ai_grants::stop_scoped_with(&db, ORG, SCOPE_AUTORESOLVE, "f1:", DANA, 20)
                    .await
                    .unwrap();
            }
            let txn = db.begin().await.unwrap();
            let got = grant_in(&txn, &runs[0], &option, DANA, now).await.unwrap();
            txn.commit().await.unwrap();
            assert_eq!(got, want, "at {now}");
        }
    }
}
