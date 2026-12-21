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

//! An incident's AutoResolve: its one run, the saved AutoResolves of its alerts, the RCA's
//! probable cause as a goal for a new run, and the response of the case it belongs to.

use std::collections::{HashMap, HashSet};

use config::meta::{
    alerts::incidents::{IncidentEvent, IncidentEventType, JoinedEntity},
    autoresolve::{RunState, StepKind, StepState},
};
use infra::table::{
    alert_incidents, autoresolve as table, autoresolve_runs, autoresolve_steps,
    entity::{
        alert_incidents::Model as CaseRow, autoresolve_runs::Model as RunRow,
        autoresolve_steps::Model as StepRow,
    },
    incident_events,
};
use o2_enterprise::enterprise::security::cases;
use sea_orm::ConnectionTrait;
use serde::Serialize;
use serde_json::Value;
use utoipa::ToSchema;

use super::{
    AutoResolveError,
    alert_reader::AlertReader,
    analysis,
    approve::{self, CASE_CLOSED, Seams},
    autoresolve_on, json_or_text,
    live::{self, AutoResolveConnectionRef, AutoResolveTrigger},
    saved,
    standing::{self, PlanTarget, STANDING_APPROVAL, StandingFacts, StandingGrant},
    triggers::SYSTEM_REQUESTER,
};

/// Runs a response lists, newest first.
const RUNS_SHOWN: u64 = 20;
/// The verdict of a timeline note that left allowlisted entities out of a run.
pub const SKIPPED: &str = "skipped";

/// A case list row's response while a live run waits for a decision.
pub const RESPONSE_NEEDS_APPROVAL: &str = "needs_approval";

const RESPONSE_RUNNING: &str = "running";
/// A case list row's response when the case's newest run failed.
pub const RESPONSE_FAILED: &str = "failed";
/// Runs from this long before a case opened still count for its entities elsewhere.
const ELSEWHERE_WINDOW_US: i64 = cases::PROMOTION_WINDOW_DAYS * 86_400_000_000;
/// The most org runs one response reads to find entities handled on other cases.
const ELSEWHERE_RUNS: u64 = 1000;
/// The entity statuses of a run that has not ended.
const LIVE_STATUSES: [&str; 3] = ["proposed", "approved", "submitted"];
/// The run states that hold an entity or changed it, the only ones [elsewhere] reads.
const HOLDING_STATES: [RunState; 6] = [
    RunState::WaitingAnalysis,
    RunState::Investigating,
    RunState::WaitingApproval,
    RunState::Proceeding,
    RunState::Checking,
    RunState::Worked,
];

/// `GET …/autoresolve/incidents/{incident_id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct IncidentAutoResolve {
    pub incident_id: String,
    /// The incident's live run, else its newest run.
    pub run: Option<IncidentRun>,
    /// The saved AutoResolves with a link to an alert of the incident, incident-linked first.
    pub related: Vec<IncidentRelated>,
    /// The RCA's probable cause, once an RCA of the incident completed.
    pub suggested_goal: Option<String>,
    /// An RCA of the case a run started here is filed on completed, so the run is handed its
    /// result.
    pub prior_analysis: bool,
    /// The case whose response this incident shows, when a case's escalation opened it.
    pub home_incident_id: Option<String>,
    /// The response's runs, newest first, at most 20.
    pub runs: Vec<ResponseRun>,
    /// Where each entity a run of the response acted on stands.
    pub entities: Vec<ResponseEntity>,
    /// On an incident cases were escalated into: each case's response.
    pub linked_cases: Vec<LinkedCaseResponse>,
    /// The standing approvals of the saved AutoResolves these runs belong to.
    pub standing: Vec<StandingGrant>,
}

/// One run of a case's response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct ResponseRun {
    pub run_id: String,
    pub state: String,
    pub live: bool,
    pub name: Option<String>,
    pub goal: String,
    pub trigger: AutoResolveTrigger,
    pub created_at_us: i64,
    pub ended_at_us: Option<i64>,
    pub approval_deadline_us: Option<i64>,
    /// The caller may approve every MCP of one option of the plan waiting for approval.
    pub can_approve: bool,
    /// The entities the run acts on.
    pub entities: Vec<JoinedEntity>,
    /// The case's entities queued behind this run.
    pub pending_entities: Vec<JoinedEntity>,
    /// How often new entities were folded into the run's plan.
    pub folds: i64,
    /// What its newest plan acts on, beyond its own entities included.
    pub targets: Vec<PlanTarget>,
    /// What its newest plan acts on could not be read, so the card cannot list it.
    pub targets_unchecked: bool,
}

/// An entity's latest response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct ResponseEntity {
    pub kind: String,
    pub value: String,
    /// `proposed`, `approved`, `submitted`, `blocked`, `declined`, `failed`, `elsewhere` or
    /// `skipped`; `submitted` lasts until the run's check confirms the change.
    pub status: String,
    pub run_id: Option<String>,
    /// The case the run that holds the entity works on; another case for `elsewhere`.
    pub home_incident_id: Option<String>,
    pub home_title: Option<String>,
    pub at_us: i64,
    /// `skipped`: the allowlist that holds the value.
    pub allowlist: Option<String>,
    /// `elsewhere`: the status the holding run's case shows for the value, if it shows one.
    pub held_status: Option<String>,
}

/// What a run holding entities of other cases shows on its own case, read once per response.
struct Holder {
    status: Option<&'static str>,
    /// The values its chosen option's changes name; `None` before one is chosen.
    named: Option<Vec<String>>,
    home_title: Option<String>,
}

/// The response of a case escalated into this incident.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct LinkedCaseResponse {
    pub incident_id: String,
    pub title: Option<String>,
    pub runs: Vec<ResponseRun>,
    pub entities: Vec<ResponseEntity>,
}

/// A case's response as [response_with] reads it.
#[derive(Debug, Default)]
pub(crate) struct Response {
    pub home_incident_id: Option<String>,
    pub runs: Vec<ResponseRun>,
    pub entities: Vec<ResponseEntity>,
    pub linked_cases: Vec<LinkedCaseResponse>,
    pub standing: Vec<StandingGrant>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct IncidentRun {
    pub run_id: String,
    pub state: String,
    /// The run has not ended, so the incident takes no other.
    pub live: bool,
    pub autoresolve_id: Option<String>,
    /// The saved AutoResolve's name; `None` for a run without one, or once it was deleted.
    pub name: Option<String>,
    pub goal: String,
    pub trigger: AutoResolveTrigger,
    pub created_at_us: i64,
    pub ended_at_us: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct IncidentRelated {
    pub id: String,
    pub name: String,
    pub goal: String,
    /// `incident` or `alert`: the kind of its link to the incident's alert.
    pub trigger_kind: String,
    pub alert_id: Option<String>,
    pub alert_name: Option<String>,
    /// The caller may not read that alert, so its name is withheld.
    pub alert_hidden: bool,
    pub connections: Vec<AutoResolveConnectionRef>,
}

pub async fn view(
    org: &str,
    incident_id: &str,
    email: &str,
    reader: &dyn AlertReader,
) -> Result<IncidentAutoResolve, AutoResolveError> {
    alert_incidents::get_rw(org, incident_id)
        .await?
        .ok_or(AutoResolveError::IncidentNotFound)?;
    let seams = Seams::live().await;
    let allowlists = standing::FreshAllowlists::read(org).await?;
    let response = response_with(&seams, &allowlists, org, incident_id, email).await?;
    let home = response.home_incident_id.as_deref().unwrap_or(incident_id);
    let run = match autoresolve_runs::current_for_incident(org, home).await? {
        Some(run) => Some(incident_run(org, run).await?),
        None => None,
    };
    let mut alert_ids: Vec<String> = alert_incidents::get_incident_alerts(incident_id)
        .await?
        .into_iter()
        .map(|a| a.alert_id)
        .collect();
    alert_ids.sort();
    alert_ids.dedup();
    let rows = table::list_for_alerts(org, &alert_ids).await?;
    let mut related: Vec<IncidentRelated> = saved::views(org, rows, reader)
        .await
        .map_err(saved_failure)?
        .into_iter()
        .filter_map(|v| related_by(v, &alert_ids))
        .collect();
    related.sort_by_key(|r| kind_rank(&r.trigger_kind));
    // An RCA that is still running, failed or stored no verdict suggests no goal.
    let analysis = analysis::newest_for_incident(org, incident_id).await;
    let result = analysis.as_ref().and_then(|run| run.result.as_deref());
    // A run started here is filed on the home case, so it is handed that case's analysis.
    let prior_analysis = match home == incident_id {
        true => analysis.is_some(),
        false => analysis::newest_for_incident(org, home).await.is_some(),
    };
    Ok(IncidentAutoResolve {
        incident_id: incident_id.to_string(),
        run,
        related,
        suggested_goal: result.and_then(probable_cause),
        prior_analysis,
        home_incident_id: response.home_incident_id,
        runs: response.runs,
        entities: response.entities,
        linked_cases: response.linked_cases,
        standing: response.standing,
    })
}

/// Each case's response for the case list: `needs_approval` while one of its live runs waits for a
/// decision, else `running`; cases with no live run are absent.
pub async fn case_responses(org: &str) -> Result<HashMap<String, &'static str>, AutoResolveError> {
    if !autoresolve_on() {
        return Ok(HashMap::new());
    }
    let db = infra::db::get_orm_client_ro().await;
    let mut shown = HashMap::new();
    for run in autoresolve_runs::live_on_incidents_with(db, org).await? {
        let Some(case_id) = run.incident_id else {
            continue;
        };
        let response = shown.entry(case_id).or_insert(RESPONSE_RUNNING);
        if run.state == RunState::WaitingApproval.as_str() {
            *response = RESPONSE_NEEDS_APPROVAL;
        }
    }
    Ok(shown)
}

/// The listed cases, as (id, opened at), whose newest run failed, so the list reads
/// "Response failed" like the case's header.
pub async fn failed_responses(
    org: &str,
    cases: &[(String, i64)],
) -> Result<HashSet<String>, AutoResolveError> {
    if !autoresolve_on() || cases.is_empty() {
        return Ok(HashSet::new());
    }
    failed_responses_with(infra::db::get_orm_client_ro().await, org, cases).await
}

pub(crate) async fn failed_responses_with<C: ConnectionTrait>(
    db: &C,
    org: &str,
    cases: &[(String, i64)],
) -> Result<HashSet<String>, AutoResolveError> {
    let since = cases.iter().map(|(_, at)| *at).min().unwrap_or_default();
    let ids: Vec<String> = cases.iter().map(|(id, _)| id.clone()).collect();
    let newest = autoresolve_runs::newest_states_with(db, org, &ids, since).await?;
    Ok(newest
        .into_iter()
        .filter(|(_, state)| {
            let state = RunState::parse(state);
            matches!(
                state,
                Some(RunState::StepFailed | RunState::Failed | RunState::Worse)
            )
        })
        .map(|(id, _)| id)
        .collect())
}

/// The case an incident's response lives on: the case whose escalation opened it, else itself.
pub async fn home_of(org: &str, incident_id: &str) -> Result<String, AutoResolveError> {
    home_of_with(infra::db::get_orm_client_rw().await, org, incident_id).await
}

pub(crate) async fn home_of_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident_id: &str,
) -> Result<String, AutoResolveError> {
    let events = incident_events::get_with(conn, org, incident_id).await?;
    Ok(escalations(&events)
        .into_iter()
        .find_map(|(case_id, opened)| opened.then_some(case_id))
        .unwrap_or_else(|| incident_id.to_string()))
}

/// The incident's response: its home case's runs and entities, and the response of each case
/// escalated into it that did not open it.
pub(crate) async fn response_with(
    seams: &Seams<'_>,
    allowlists: &dyn StandingFacts,
    org: &str,
    incident_id: &str,
    email: &str,
) -> Result<Response, AutoResolveError> {
    let events = incident_events::get_with(seams.db, org, incident_id).await?;
    let escalated = escalations(&events);
    let home_id = escalated
        .iter()
        .find_map(|(case_id, opened)| opened.then(|| case_id.clone()));
    let mut response = Response {
        home_incident_id: home_id.clone(),
        ..Default::default()
    };
    let home = home_id.as_deref().unwrap_or(incident_id);
    let mut flows = HashSet::new();
    if let Some(case) = alert_incidents::get_with(seams.db, org, home).await? {
        let (runs, entities) = case_response(seams, allowlists, &case, email, &mut flows).await?;
        (response.runs, response.entities) = (runs, entities);
    }
    for (case_id, _) in escalated.iter().filter(|(_, opened)| !opened) {
        let Some(case) = alert_incidents::get_with(seams.db, org, case_id).await? else {
            continue;
        };
        let (runs, entities) = case_response(seams, allowlists, &case, email, &mut flows).await?;
        response.linked_cases.push(LinkedCaseResponse {
            incident_id: case.id,
            title: case.title,
            runs,
            entities,
        });
    }
    let mut flows: Vec<String> = flows.into_iter().collect();
    flows.sort();
    for flow_id in flows {
        response
            .standing
            .extend(standing::list_with(seams.db, org, &flow_id).await?);
    }
    Ok(response)
}

/// Puts a committed move of a run on an incident on that incident's timeline.
pub(crate) async fn note_transition(org: &str, run_id: &str, to: RunState) {
    if !autoresolve_on() {
        return;
    }
    let run = match autoresolve_runs::get(org, run_id).await {
        Ok(Some(run)) => run,
        Ok(None) => return,
        Err(e) => {
            log::warn!("[autoresolve] {org}: run {run_id} not put on its timeline: {e}");
            return;
        }
    };
    let Some(case_id) = run.incident_id.clone() else {
        return;
    };
    let change_started = match to.is_terminal() && run.chosen_option_id.is_some() {
        true => match autoresolve_steps::list_for_run(org, run_id).await {
            Ok(steps) => Some(change_started(&run, &steps)),
            Err(e) => {
                log::warn!("[autoresolve] {org}: steps of run {run_id} not read: {e}");
                None
            }
        },
        false => None,
    };
    for event in transition_events(&run, to, change_started) {
        if let Err(e) = crate::incidents::append_event(org, &case_id, event).await {
            log::warn!("[autoresolve] {org}/{case_id}: run {run_id} not put on its timeline: {e}");
        }
    }
}

pub(crate) fn probable_cause(result: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(result).ok()?;
    let cause = value.pointer("/verdict/probable_cause")?.as_str()?.trim();
    (!cause.is_empty() && cause != "cause unknown").then(|| cause.to_string())
}

/// A store error keeps its own source, so an authorization outage inside it still answers 503.
fn saved_failure(e: saved::SavedError) -> AutoResolveError {
    match e {
        saved::SavedError::Db(e) => AutoResolveError::Db(e),
        e => AutoResolveError::Db(anyhow::anyhow!(e)),
    }
}

/// The AutoResolve under its link to one of the incident's `alert_ids`, which are sorted; an
/// incident link is shown before an alert link to the same incident.
fn related_by(view: saved::SavedView, alert_ids: &[String]) -> Option<IncidentRelated> {
    let link = view
        .triggers
        .into_iter()
        .filter(|t| alert_ids.binary_search(&t.alert_id).is_ok())
        .min_by_key(|t| kind_rank(&t.kind))?;
    Some(IncidentRelated {
        id: view.id,
        name: view.name,
        goal: view.goal,
        trigger_kind: link.kind,
        alert_id: Some(link.alert_id),
        alert_name: link.alert_name,
        alert_hidden: link.alert_hidden,
        connections: view.connections,
    })
}

/// Incident-triggered AutoResolves were saved for this, so they come first; the sort is stable,
/// so names stay in order within a kind.
fn kind_rank(kind: &str) -> u8 {
    match kind {
        "incident" => 0,
        "alert" => 1,
        _ => 2,
    }
}

async fn incident_run(
    org: &str,
    run: infra::table::entity::autoresolve_runs::Model,
) -> Result<IncidentRun, AutoResolveError> {
    let name = match &run.autoresolve_id {
        Some(id) => table::get(org, id).await?.map(|row| row.name),
        None => None,
    };
    Ok(IncidentRun {
        trigger: live::trigger_of(&run),
        live: !RunState::parse(&run.state).is_some_and(|s| s.is_terminal()),
        run_id: run.id,
        state: run.state,
        autoresolve_id: run.autoresolve_id,
        name,
        goal: run.goal,
        created_at_us: run.created_at_us,
        ended_at_us: run.ended_at_us,
    })
}

/// The case's runs and the status of each entity they acted on; `flows` collects their saved
/// AutoResolves and those of runs holding its entities on other cases.
async fn case_response(
    seams: &Seams<'_>,
    allowlists: &dyn StandingFacts,
    case: &CaseRow,
    email: &str,
    flows: &mut HashSet<String>,
) -> Result<(Vec<ResponseRun>, Vec<ResponseEntity>), AutoResolveError> {
    let (db, org) = (seams.db, case.org_id.as_str());
    let rows =
        autoresolve_runs::for_incident_since_with(db, org, &case.id, case.created_at, RUNS_SHOWN)
            .await?;
    let events = incident_events::get_with(db, org, &case.id).await?;
    let items = case_items(case, &events);
    let mut names: HashMap<String, Option<String>> = HashMap::new();
    let mut submitted = HashSet::new();
    let mut acted = HashMap::new();
    let mut runs = Vec::with_capacity(rows.len());
    for run in &rows {
        let state = RunState::parse(&run.state);
        if run.chosen_option_id.is_some() {
            let steps = autoresolve_steps::list_for_run_with(db, org, &run.id).await?;
            if state == Some(RunState::Proceeding) && returned_in(run, &steps) {
                submitted.insert(run.id.clone());
            }
            acted.insert(run.id.clone(), chosen_entities(run, &steps, &items));
        } else if let Some(planned) = planned_entities(run) {
            acted.insert(run.id.clone(), planned);
        }
        if let Some(flow_id) = &run.autoresolve_id {
            flows.insert(flow_id.clone());
            if !names.contains_key(flow_id) {
                let name = table::get_with(db, org, flow_id).await?.map(|f| f.name);
                names.insert(flow_id.clone(), name);
            }
        }
        let can_approve = match state {
            Some(RunState::WaitingApproval) => may_approve_plan(seams, run, email).await?,
            _ => false,
        };
        let name = run
            .autoresolve_id
            .as_ref()
            .and_then(|id| names.get(id).cloned().flatten());
        runs.push(response_run(run, name, can_approve));
    }
    let mut entities = own_entities(&rows, (&submitted, &acted), &events, case);
    let lookup: Vec<(JoinedEntity, bool)> = items
        .into_iter()
        .filter_map(|e| {
            let here = entities
                .iter()
                .find(|s| s.kind == e.kind && s.value == e.value);
            let settled_here = here.is_some();
            looked_up_elsewhere(here).then_some((e, settled_here))
        })
        .collect();
    if lookup.is_empty() {
        return Ok((runs, entities));
    }
    for (found, flow) in held_elsewhere(db, allowlists, case, &lookup).await? {
        let at = entities
            .iter()
            .position(|s| s.kind == found.kind && s.value == found.value);
        match at {
            None => entities.push(found),
            Some(at) if blocked_later(&found, &entities[at]) => entities[at] = found,
            Some(_) => continue,
        }
        flows.extend(flow);
    }
    Ok((runs, entities))
}

/// The case's entities that runs on other cases hold, each as that case shows it, with the holding
/// run's saved AutoResolve. A value on an org allowlist reads skipped instead, since Unblock adds
/// the value to one. An entity with an entry here (`true`) looks only for a confirmed block.
async fn held_elsewhere<C: ConnectionTrait>(
    db: &C,
    allowlists: &dyn StandingFacts,
    case: &CaseRow,
    lookup: &[(JoinedEntity, bool)],
) -> Result<Vec<(ResponseEntity, Option<String>)>, AutoResolveError> {
    let org = case.org_id.as_str();
    let since = case.created_at.saturating_sub(ELSEWHERE_WINDOW_US);
    let requested = (SYSTEM_REQUESTER, HOLDING_STATES.as_slice());
    let others =
        autoresolve_runs::requested_since_with(db, org, requested, since, ELSEWHERE_RUNS).await?;
    let mut holders: HashMap<String, Holder> = HashMap::new();
    let mut shown = Vec::new();
    for (entity, settled_here) in lookup {
        let holding = elsewhere(&entity.value, &others, &case.id);
        let Some(newest) = holding.first() else {
            continue;
        };
        let entity = entity.clone();
        let at_us = newest.ended_at_us.unwrap_or(newest.updated_at_us);
        if let Some(list) = allowlists.allowlisted(org, &entity.value).await? {
            let skipped = ResponseEntity {
                kind: entity.kind,
                value: entity.value,
                status: SKIPPED.into(),
                run_id: None,
                home_incident_id: Some(case.id.clone()),
                home_title: case.title.clone(),
                at_us,
                allowlist: Some(list),
                held_status: None,
            };
            shown.push((skipped, None));
            continue;
        }
        // A newer live run there must not hide a block another case confirmed.
        let run = match *settled_here {
            true => match confirmed_block(db, &holding, &entity.value, &mut holders).await? {
                Some(run) => run,
                None => continue,
            },
            false => *newest,
        };
        let holder = held_by(db, run, &mut holders).await?;
        let at_us = run.ended_at_us.unwrap_or(run.updated_at_us);
        let untouched = (holder.named.as_ref()).is_some_and(|named| !named.contains(&entity.value));
        let held = ResponseEntity {
            kind: entity.kind,
            value: entity.value,
            status: "elsewhere".into(),
            run_id: Some(run.id.clone()),
            home_incident_id: run.incident_id.clone(),
            home_title: holder.home_title.clone(),
            at_us,
            allowlist: None,
            held_status: holder.status.filter(|_| !untouched).map(str::to_string),
        };
        shown.push((held, run.autoresolve_id.clone()));
    }
    Ok(shown)
}

fn response_run(run: &RunRow, name: Option<String>, can_approve: bool) -> ResponseRun {
    let context = run
        .trigger_context
        .as_deref()
        .map(json_or_text)
        .unwrap_or(Value::Null);
    ResponseRun {
        run_id: run.id.clone(),
        state: run.state.clone(),
        live: !RunState::parse(&run.state).is_some_and(|s| s.is_terminal()),
        name,
        goal: run.goal.clone(),
        trigger: live::trigger_of(run),
        created_at_us: run.created_at_us,
        ended_at_us: run.ended_at_us,
        approval_deadline_us: run.approval_deadline_us,
        can_approve,
        entities: joined(&context["candidate_entities"]),
        pending_entities: joined(&context["candidate_entities_queued"]),
        folds: context["candidate_folds"].as_i64().unwrap_or_default(),
        targets: standing::stored_targets(run),
        targets_unchecked: standing::targets_unchecked(run),
    }
}

/// Each entity's status on the case: every run's entities by its state and the timeline's skips,
/// settled by [settled]. `acted` has the entities a run's plan or chosen option acts on; a run
/// without an entry counts the entities it was given.
fn own_entities(
    rows: &[RunRow],
    (submitted, acted): (&HashSet<String>, &HashMap<String, Vec<JoinedEntity>>),
    events: &[IncidentEvent],
    case: &CaseRow,
) -> Vec<ResponseEntity> {
    let mut all: Vec<ResponseEntity> = Vec::new();
    for run in rows {
        let Some(status) = run_status(run, submitted.contains(&run.id)) else {
            continue;
        };
        let entities = match acted.get(&run.id) {
            Some(entities) => entities.clone(),
            None => {
                let context = run.trigger_context.as_deref().map(json_or_text);
                joined(&context.unwrap_or_default()["candidate_entities"])
            }
        };
        for entity in entities {
            all.push(ResponseEntity {
                kind: entity.kind,
                value: entity.value,
                status: status.to_string(),
                run_id: Some(run.id.clone()),
                home_incident_id: Some(case.id.clone()),
                home_title: case.title.clone(),
                at_us: run.ended_at_us.unwrap_or(run.updated_at_us),
                allowlist: None,
                held_status: None,
            });
        }
    }
    for event in events {
        let IncidentEventType::AutoResolveEnded {
            verdict,
            entities,
            allowlist,
            ..
        } = &event.event_type
        else {
            continue;
        };
        if verdict != SKIPPED {
            continue;
        }
        all.extend(entities.iter().map(|entity| ResponseEntity {
            kind: entity.kind.clone(),
            value: entity.value.clone(),
            status: SKIPPED.into(),
            run_id: None,
            home_incident_id: Some(case.id.clone()),
            home_title: case.title.clone(),
            at_us: event.timestamp,
            allowlist: allowlist.clone(),
            held_status: None,
        }));
    }
    // Newest first; a tie keeps the run order, which is newest first too.
    all.sort_by_key(|e| std::cmp::Reverse(e.at_us));
    let mut shown: Vec<ResponseEntity> = Vec::new();
    for entity in &all {
        if shown
            .iter()
            .any(|s| s.kind == entity.kind && s.value == entity.value)
        {
            continue;
        }
        let same: Vec<&ResponseEntity> = all
            .iter()
            .filter(|e| e.kind == entity.kind && e.value == entity.value)
            .collect();
        shown.push(same[settled(&same)].clone());
    }
    shown
}

/// Which of an entity's responses, newest first, it shows: the newest, unless that is a failure
/// or decline and an older block or skip still stands, since only those change the entity.
fn settled(newest_first: &[&ResponseEntity]) -> usize {
    let confirmed = |e: &&ResponseEntity| e.status == "blocked" || e.status == SKIPPED;
    match newest_first.first() {
        Some(e) if e.status == "failed" || e.status == "declined" => {
            newest_first.iter().position(confirmed).unwrap_or(0)
        }
        _ => 0,
    }
}

/// Whether other cases may hold or have blocked the entity since: any ended response here gives
/// way to a later block there; a live one stays.
fn looked_up_elsewhere(here: Option<&ResponseEntity>) -> bool {
    here.is_none_or(|s| !LIVE_STATUSES.contains(&s.status.as_str()))
}

/// Whether a holding run on another case blocked the entity after this case's entry for it.
fn blocked_later(found: &ResponseEntity, here: &ResponseEntity) -> bool {
    found.held_status.as_deref() == Some("blocked") && found.at_us > here.at_us
}

/// The entities the run's chosen option's changes name: its own and its plan's targets, or the
/// case's when its plan stored none; none for an Unblock run, whose change removes a block.
fn chosen_entities(run: &RunRow, steps: &[StepRow], items: &[JoinedEntity]) -> Vec<JoinedEntity> {
    let context = run.trigger_context.as_deref().map(json_or_text);
    let context = context.unwrap_or_default();
    if !context["unblock"].is_null() {
        return Vec::new();
    }
    let changes = standing::chosen_changes(run, steps);
    let mut known = joined(&context["candidate_entities"]);
    let more = planned_entities(run).unwrap_or_else(|| items.to_vec());
    for entity in more {
        if !known.iter().any(|k| k.value == entity.value) {
            known.push(entity);
        }
    }
    known.retain(|e| standing::names(&changes, &e.value));
    known
}

/// What a plan acts on, as its planning commit stored it, without the values a run already
/// blocked, which a rewritten block list repeats; `None` before a plan with targets.
fn planned_entities(run: &RunRow) -> Option<Vec<JoinedEntity>> {
    let targets = standing::stored_targets(run);
    (!targets.is_empty()).then(|| {
        targets
            .into_iter()
            .filter(|t| t.state != standing::BLOCKED)
            .map(|t| JoinedEntity {
                kind: t.kind,
                value: t.value,
            })
            .collect()
    })
}

/// A response status by the run's state; `returned` is set once a change step came back. A run
/// that found nothing to change gives its entities none.
fn run_status(run: &RunRow, returned: bool) -> Option<&'static str> {
    Some(match RunState::parse(&run.state) {
        Some(RunState::Proceeding) if returned => "submitted",
        Some(RunState::Proceeding) => "approved",
        Some(RunState::Checking | RunState::OutcomeUnknown) => "submitted",
        Some(RunState::Worked) => "blocked",
        Some(RunState::Declined | RunState::Lapsed) => "declined",
        Some(RunState::NoChange) => return None,
        Some(RunState::StepFailed | RunState::Failed | RunState::Worse) => "failed",
        _ => "proposed",
    })
}

/// The system runs on other cases that hold the value or changed it, newest first.
fn elsewhere<'a>(value: &str, others: &'a [RunRow], case_id: &str) -> Vec<&'a RunRow> {
    others
        .iter()
        .filter(|run| {
            run.incident_id.as_deref().is_some_and(|id| id != case_id)
                && RunState::parse(&run.state)
                    .is_some_and(|s| !s.is_terminal() || s == RunState::Worked)
                && standing::candidate_values(run).iter().any(|v| v == value)
        })
        .collect()
}

/// The newest of `holding` that confirmed a block of the value: a worked run whose chosen change
/// named it, as the plan check reads one.
async fn confirmed_block<'a, C: ConnectionTrait>(
    db: &C,
    holding: &[&'a RunRow],
    value: &str,
    holders: &mut HashMap<String, Holder>,
) -> Result<Option<&'a RunRow>, AutoResolveError> {
    for run in holding.iter().copied() {
        if RunState::parse(&run.state) != Some(RunState::Worked) {
            continue;
        }
        let named = &held_by(db, run, holders).await?.named;
        if named.as_ref().is_some_and(|n| n.iter().any(|v| v == value)) {
            return Ok(Some(run));
        }
    }
    Ok(None)
}

/// The run's [Holder], read once per response.
async fn held_by<'h, C: ConnectionTrait>(
    db: &C,
    run: &RunRow,
    holders: &'h mut HashMap<String, Holder>,
) -> Result<&'h Holder, AutoResolveError> {
    if !holders.contains_key(&run.id) {
        holders.insert(run.id.clone(), holder(db, run).await?);
    }
    Ok(&holders[&run.id])
}

/// What [own_entities] reads for the holding run on its own case, with one steps read at most.
async fn holder<C: ConnectionTrait>(conn: &C, run: &RunRow) -> Result<Holder, AutoResolveError> {
    let home_title = match &run.incident_id {
        Some(id) => alert_incidents::get_with(conn, &run.org, id)
            .await?
            .and_then(|c| c.title),
        None => None,
    };
    if run.chosen_option_id.is_none() {
        return Ok(Holder {
            status: run_status(run, false),
            named: None,
            home_title,
        });
    }
    let steps = autoresolve_steps::list_for_run_with(conn, &run.org, &run.id).await?;
    let proceeding = RunState::parse(&run.state) == Some(RunState::Proceeding);
    Ok(Holder {
        status: run_status(run, proceeding && returned_in(run, &steps)),
        named: Some(standing::changed_in(run, &steps)),
        home_title,
    })
}

/// Whether a change step of the run's approved option started, so it may have changed something.
fn change_started(run: &RunRow, steps: &[StepRow]) -> bool {
    steps.iter().any(|s| {
        s.revision == run.revision
            && s.option_id == run.chosen_option_id
            && s.kind == StepKind::Change.as_str()
            && !matches!(
                StepState::parse(&s.state),
                Some(
                    StepState::Proposed
                        | StepState::Approved
                        | StepState::Held
                        | StepState::NotRun
                        | StepState::Superseded
                )
            )
    })
}

/// Whether a change step of the run's approved option came back.
fn returned_in(run: &RunRow, steps: &[StepRow]) -> bool {
    steps.iter().any(|s| {
        s.revision == run.revision
            && s.option_id == run.chosen_option_id
            && s.kind == StepKind::Change.as_str()
            && s.state == StepState::Done.as_str()
    })
}

/// Whether the caller may approve every MCP of one option of the run's waiting plan.
async fn may_approve_plan(
    seams: &Seams<'_>,
    run: &RunRow,
    email: &str,
) -> Result<bool, AutoResolveError> {
    let steps = autoresolve_steps::list_for_run_with(seams.db, &run.org, &run.id).await?;
    let mut options: HashMap<&str, Vec<&str>> = HashMap::new();
    for step in steps.iter().filter(|s| s.revision == run.revision) {
        if let Some(option) = step.option_id.as_deref() {
            options
                .entry(option)
                .or_default()
                .push(step.connection_id.as_str());
        }
    }
    for connections in options.values() {
        let mut all = true;
        for id in connections {
            if !approve::may_approve_with(seams, &run.org, email, id)
                .await
                .map_err(|e| AutoResolveError::Db(anyhow::anyhow!(e.to_string())))?
            {
                all = false;
                break;
            }
        }
        if all {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The cases escalated into this incident, each with whether its escalation opened it.
fn escalations(events: &[IncidentEvent]) -> Vec<(String, bool)> {
    let mut found: Vec<(String, bool)> = Vec::new();
    for event in events {
        if let IncidentEventType::EscalatedFrom { case_id, announced } = &event.event_type
            && !found.iter().any(|(id, _)| id == case_id)
        {
            found.push((case_id.clone(), announced.is_some()));
        }
    }
    found
}

/// The case's entities: those it lists, then those its timeline says joined.
pub(crate) fn case_items(case: &CaseRow, events: &[IncidentEvent]) -> Vec<JoinedEntity> {
    let mut items: Vec<JoinedEntity> = cases::case_entities(&case.group_values)
        .into_iter()
        .map(|(kind, value)| JoinedEntity {
            kind: kind.to_string(),
            value,
        })
        .collect();
    for event in events {
        if let IncidentEventType::EntitiesJoined { entities } = &event.event_type {
            for entity in entities {
                if !items.contains(entity) {
                    items.push(entity.clone());
                }
            }
        }
    }
    items
}

pub(crate) fn joined(entities: &Value) -> Vec<JoinedEntity> {
    entities
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|e| {
                    Some(JoinedEntity {
                        kind: e["kind"].as_str()?.to_string(),
                        value: e["value"].as_str()?.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The timeline events a committed move of the run adds; `change_started` is said on its end.
fn transition_events(
    run: &RunRow,
    to: RunState,
    change_started: Option<bool>,
) -> Vec<IncidentEvent> {
    let context = run
        .trigger_context
        .as_deref()
        .map(json_or_text)
        .unwrap_or(Value::Null);
    let entities = joined(&context["candidate_entities"]);
    let id = run.id.as_str();
    match to {
        RunState::WaitingApproval => vec![IncidentEvent::autoresolve_proposed(id, entities)],
        RunState::Proceeding => {
            let by = run.approved_by.clone().unwrap_or_default();
            match standing::standing_grant_id(run) {
                Some(_) => vec![
                    IncidentEvent::autoresolve_proposed(id, entities),
                    IncidentEvent::autoresolve_decided(id, true, by, Some(STANDING_APPROVAL)),
                ],
                None => vec![IncidentEvent::autoresolve_decided(id, true, by, None)],
            }
        }
        RunState::Declined => {
            let by = run.declined_by.clone().unwrap_or_default();
            let note = run.error.as_deref();
            let closed = by == SYSTEM_REQUESTER && note == Some(CASE_CLOSED);
            // A person's decline keeps their reason; the text a cancelled wait leaves is no reason.
            let reason = match closed {
                true => Some("case_closed"),
                false => note.filter(|n| *n != approve::cancelled_text(&by)),
            };
            vec![IncidentEvent::autoresolve_decided(id, false, by, reason)]
        }
        RunState::Lapsed => vec![IncidentEvent::autoresolve_decided(
            id,
            false,
            "",
            Some("lapsed"),
        )],
        to if to.is_terminal() => {
            vec![IncidentEvent::autoresolve_ended(
                id,
                to.as_str(),
                entities,
                (None, change_started),
            )]
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use infra::table::{
        autoresolve::NewAutoResolve,
        autoresolve_runs::{NewRun, RunPatch},
        autoresolve_steps::NewStep,
    };
    use o2_enterprise::enterprise::ai::toolsets::AutoResolveConnection;
    use sea_orm::{DatabaseConnection, TransactionTrait};
    use serde_json::json;

    use super::*;
    use crate::autoresolve::{
        ConnectionSource,
        approve::{ApproverFacts, Holders},
        test_support::{
            Facts, ORG, RecordingTurns, add_case_tables, memory_db, new_run, new_step, open_case,
        },
    };

    const ADA: &str = "ada@example.com";

    /// Approve rights in an org without OpenFGA: Ada is an org admin.
    struct Admins;

    #[async_trait::async_trait]
    impl ApproverFacts for Admins {
        async fn is_root(&self, _email: &str) -> bool {
            false
        }

        async fn is_org_admin(&self, _org: &str, email: &str) -> bool {
            email == ADA
        }

        fn openfga_on(&self) -> bool {
            false
        }

        fn checks_bypassed(&self) -> bool {
            false
        }

        async fn holds(&self, _org: &str, _email: &str, _id: &str) -> anyhow::Result<bool> {
            Ok(false)
        }

        async fn has_module_access(&self, _org: &str, _email: &str) -> anyhow::Result<bool> {
            Ok(false)
        }

        async fn may_edit_module(&self, _org: &str, _email: &str) -> anyhow::Result<bool> {
            Ok(false)
        }

        async fn holders(&self, _org: &str, _ids: &[String]) -> anyhow::Result<Holders> {
            Ok(Holders {
                roles: Vec::new(),
                groups: Vec::new(),
            })
        }
    }

    struct NoConnections;

    #[async_trait::async_trait]
    impl ConnectionSource for NoConnections {
        async fn get(
            &self,
            _org: &str,
            _id: &str,
        ) -> anyhow::Result<Option<AutoResolveConnection>> {
            Ok(None)
        }
    }

    /// Stores a system run of `f1` on `case1` for `ip`, moved to `to`.
    async fn system_run(db: &DatabaseConnection, id: &str, at: i64, context: Value, to: RunState) {
        let run = NewRun {
            autoresolve_id: Some("f1".into()),
            incident_id: Some("case1".into()),
            requester: SYSTEM_REQUESTER.into(),
            trigger_context: Some(context.to_string()),
            now_us: at,
            ..new_run(id)
        };
        autoresolve_runs::insert_with(db, run).await.unwrap();
        let patch = RunPatch {
            plan: Some("{}".into()),
            ended_at_us: Some(to.is_terminal().then_some(at + 1)),
            updated_at_us: at + 1,
            ..Default::default()
        };
        let from = [RunState::Investigating];
        assert!(
            autoresolve_runs::set_state_with(db, ORG, id, &from, to, patch)
                .await
                .unwrap()
        );
    }

    async fn escalate(db: &DatabaseConnection, incident_id: &str, opened: bool) {
        open_case(db, incident_id, 50, "").await;
        let txn = db.begin().await.unwrap();
        incident_events::edit_in(&txn, ORG, incident_id, |events| {
            events.push(IncidentEvent::escalated_from("case1", opened));
            Some(())
        })
        .await
        .unwrap();
        txn.commit().await.unwrap();
    }

    #[tokio::test]
    async fn a_case_response_lists_its_runs_and_entities_on_every_incident_it_reached() {
        let db = memory_db().await;
        add_case_tables(&db).await;
        open_case(&db, "case1", 5, "10.0.0.1").await;
        let flow = NewAutoResolve {
            id: "f1".into(),
            org: ORG.into(),
            region: "r1".into(),
            name: "Block attackers".into(),
            goal: "Block the case's attacker IPs.".into(),
            connection_ids: r#"["c1"]"#.into(),
            connection_names: r#"{"c1":"github"}"#.into(),
            created_by: ADA.into(),
            from_run_id: None,
            now_us: 1,
        };
        table::insert_with(&db, flow).await.unwrap();
        let ip = |v: &str| json!({"kind": "ip", "value": v});
        // r0 found nothing to change; r1's change named 10.0.0.2 but not 10.0.0.5.
        let none = json!({"candidate_entities": [ip("10.0.0.6")]});
        system_run(&db, "r0", 8, none, RunState::NoChange).await;
        let blocked = json!({"candidate_entities": [ip("10.0.0.2"), ip("10.0.0.5")]});
        system_run(&db, "r1", 10, blocked, RunState::Worked).await;
        let chose = RunPatch {
            chosen_option_id: Some(Some("A".into())),
            ..Default::default()
        };
        let worked = [RunState::Worked];
        autoresolve_runs::set_state_with(&db, ORG, "r1", &worked, RunState::Worked, chose)
            .await
            .unwrap();
        let named = NewStep {
            arguments: json!({"ip": "10.0.0.2"}).to_string(),
            ..new_step("r1", "s0", "A", 1, "c1", "github")
        };
        autoresolve_steps::insert_many(&db, vec![named])
            .await
            .unwrap();
        // r2's plan also acts on 10.0.0.7, a value another case's run holds.
        let target =
            |value: &str, state: &str| json!({"kind": "ip", "value": value, "state": state});
        let waiting = json!({
            "candidate_entities": [ip("10.0.0.3")],
            "candidate_entities_queued": [ip("10.0.0.4")],
            "candidate_folds": 1,
            "plan_targets": [target("10.0.0.3", "own"), target("10.0.0.7", "elsewhere")],
        });
        system_run(&db, "r2", 20, waiting, RunState::WaitingApproval).await;
        autoresolve_steps::insert_many(&db, vec![new_step("r2", "s1", "A", 1, "c1", "github")])
            .await
            .unwrap();
        escalate(&db, "opened", true).await;
        escalate(&db, "linked", false).await;
        let turns = RecordingTurns::default();
        let seams = Seams {
            db: &db,
            turns: &turns,
            connections: &NoConnections,
            facts: &Admins,
        };

        let case = response_with(&seams, &Facts::default(), ORG, "case1", ADA)
            .await
            .unwrap();
        let runs: Vec<_> = case
            .runs
            .iter()
            .map(|r| (r.run_id.as_str(), r.live, r.can_approve, r.name.as_deref()))
            .collect();
        let named = Some("Block attackers");
        assert_eq!(
            runs,
            [
                ("r2", true, true, named),
                ("r1", false, false, named),
                ("r0", false, false, named)
            ]
        );
        let waiting = &case.runs[0];
        let values =
            |list: &[JoinedEntity]| list.iter().map(|e| e.value.clone()).collect::<Vec<_>>();
        assert_eq!(
            (
                values(&waiting.entities),
                values(&waiting.pending_entities),
                waiting.folds
            ),
            (
                vec!["10.0.0.3".to_string()],
                vec!["10.0.0.4".to_string()],
                1
            )
        );
        let entities: Vec<_> = case
            .entities
            .iter()
            .map(|e| {
                (
                    e.value.as_str(),
                    e.status.as_str(),
                    e.home_incident_id.as_deref(),
                )
            })
            .collect();
        // A value the case's own plan acts on is that run's, never another case's.
        assert_eq!(
            entities,
            [
                ("10.0.0.3", "proposed", Some("case1")),
                ("10.0.0.7", "proposed", Some("case1")),
                ("10.0.0.2", "blocked", Some("case1"))
            ]
        );
        let targets: Vec<_> = waiting.targets.iter().map(|t| t.state.as_str()).collect();
        assert_eq!(targets, ["own", "elsewhere"]);
        let shown = serde_json::to_value(waiting).unwrap();
        for field in [
            "run_id",
            "state",
            "live",
            "name",
            "goal",
            "trigger",
            "created_at_us",
            "ended_at_us",
            "approval_deadline_us",
            "can_approve",
            "entities",
            "pending_entities",
            "folds",
            "targets",
            "targets_unchecked",
        ] {
            assert!(shown.get(field).is_some(), "runs[] carries {field}");
        }

        // An incident the case's escalation opened shows the case's response as its own.
        let opened = response_with(&seams, &Facts::default(), ORG, "opened", ADA)
            .await
            .unwrap();
        assert_eq!(opened.home_incident_id.as_deref(), Some("case1"));
        assert_eq!((opened.runs.len(), opened.linked_cases.len()), (3, 0));
        // One the case was linked into keeps its own and lists the case's as a group.
        let linked = response_with(&seams, &Facts::default(), ORG, "linked", ADA)
            .await
            .unwrap();
        assert_eq!((linked.home_incident_id, linked.runs.len()), (None, 0));
        let groups: Vec<_> = linked
            .linked_cases
            .iter()
            .map(|g| (g.incident_id.as_str(), g.runs.len(), g.entities.len()))
            .collect();
        assert_eq!(groups, [("case1", 3, 3)]);

        // A case whose entity a run of case1 holds shows that saved AutoResolve's standing grant.
        let grant = infra::table::ai_grants::NewGrant {
            org_id: ORG,
            user_email: ADA,
            tool: "c1:restart",
            operation: "f1:s0",
            scope: infra::table::ai_grants::SCOPE_AUTORESOLVE,
            chat_id: None,
            granted_by: ADA,
        };
        infra::table::ai_grants::insert_with(&db, &grant, 30)
            .await
            .unwrap();
        // Each holder's status as case1 shows it: waiting, blocked, left out of r1's change, and
        // a held value since put on an allowlist, as Unblock does.
        let unblocked = Some("Unblocked by AutoResolve");
        for (case_id, value, listed, want) in [
            (
                "case2",
                "10.0.0.3",
                None,
                ("elsewhere", Some("proposed"), None),
            ),
            (
                "case3",
                "10.0.0.2",
                None,
                ("elsewhere", Some("blocked"), None),
            ),
            ("case4", "10.0.0.5", None, ("elsewhere", None, None)),
            ("case5", "10.0.0.2", unblocked, ("skipped", None, unblocked)),
        ] {
            open_case(&db, case_id, 30, value).await;
            let allowlists = Facts {
                listed: listed.map(|list| vec![(value, list)]).unwrap_or_default(),
                ..Default::default()
            };
            let other = response_with(&seams, &allowlists, ORG, case_id, ADA)
                .await
                .unwrap();
            let shown: Vec<_> = other
                .entities
                .iter()
                .map(|e| {
                    (
                        e.status.as_str(),
                        e.held_status.as_deref(),
                        e.allowlist.as_deref(),
                    )
                })
                .collect();
            assert_eq!(shown, [want], "{case_id}");
        }
        let other = response_with(&seams, &Facts::default(), ORG, "case2", ADA)
            .await
            .unwrap();
        let standing: Vec<_> = other
            .standing
            .iter()
            .map(|g| g.autoresolve_id.as_str())
            .collect();
        assert_eq!(standing, ["f1"]);

        // A later block confirmed in case B replaces case1's older skip of 10.0.0.1, even though
        // a live run in case C is newer still.
        let mut skip = IncidentEvent::autoresolve_ended(
            "",
            SKIPPED,
            vec![serde_json::from_value(ip("10.0.0.1")).unwrap()],
            (Some("Scanners".into()), None),
        );
        skip.timestamp = 30;
        incident_events::append_with(&db, ORG, "case1", skip)
            .await
            .unwrap();
        for (id, case_id, at, to) in [
            ("rb", "caseB", 40, RunState::Worked),
            ("rc", "caseC", 50, RunState::WaitingApproval),
        ] {
            // No saved AutoResolve, since r2 is f1's live run.
            let run = NewRun {
                incident_id: Some(case_id.into()),
                requester: SYSTEM_REQUESTER.into(),
                trigger_context: Some(json!({"candidate_entities": [ip("10.0.0.1")]}).to_string()),
                now_us: at,
                ..new_run(id)
            };
            let revision = autoresolve_runs::insert_with(&db, run)
                .await
                .unwrap()
                .revision;
            let patch = RunPatch {
                chosen_option_id: Some(Some("A".into())),
                ended_at_us: Some(to.is_terminal().then_some(at + 1)),
                updated_at_us: at + 1,
                ..Default::default()
            };
            let from = [RunState::Investigating];
            autoresolve_runs::set_state_with(&db, ORG, id, &from, to, patch)
                .await
                .unwrap();
            let named = NewStep {
                revision,
                arguments: json!({"ip": "10.0.0.1"}).to_string(),
                ..new_step(id, &format!("s-{id}"), "A", 1, "c1", "github")
            };
            autoresolve_steps::insert_many(&db, vec![named])
                .await
                .unwrap();
        }
        let case = response_with(&seams, &Facts::default(), ORG, "case1", ADA)
            .await
            .unwrap();
        let shown = case
            .entities
            .iter()
            .find(|e| e.value == "10.0.0.1")
            .unwrap();
        assert_eq!(
            (
                shown.status.as_str(),
                shown.held_status.as_deref(),
                shown.run_id.as_deref()
            ),
            ("elsewhere", Some("blocked"), Some("rb"))
        );
    }

    #[test]
    fn an_entity_shows_its_newest_response_unless_a_failure_follows_a_block() {
        let entry = |status: &str, at_us: i64| ResponseEntity {
            kind: "ip".into(),
            value: "10.0.0.1".into(),
            status: status.into(),
            run_id: None,
            home_incident_id: None,
            home_title: None,
            at_us,
            allowlist: None,
            held_status: None,
        };
        // (statuses newest first, the one shown)
        let cases = [
            (vec!["failed", "blocked"], 1),
            (vec!["declined", "failed", "skipped", "blocked"], 2),
            (vec!["blocked", "failed"], 0),
            (vec!["skipped", "blocked"], 0),
            (vec!["proposed", "blocked"], 0),
            (vec!["failed", "declined"], 0),
        ];
        for (statuses, want) in cases {
            let entries: Vec<ResponseEntity> = statuses.iter().map(|s| entry(s, 0)).collect();
            let refs: Vec<&ResponseEntity> = entries.iter().collect();
            assert_eq!(settled(&refs), want, "{statuses:?}");
        }
        // A block in another case wins only over an older failure or decline here.
        let there = |held: &str| ResponseEntity {
            held_status: Some(held.into()),
            ..entry("elsewhere", 5)
        };
        assert!(blocked_later(&there("blocked"), &entry("failed", 4)));
        assert!(!blocked_later(&there("blocked"), &entry("failed", 6)));
        assert!(!blocked_later(&there("submitted"), &entry("failed", 4)));
        // Every ended response here is compared with other cases; a live one is not.
        for (here, want) in [
            (None, true),
            (Some("blocked"), true),
            (Some("skipped"), true),
            (Some("failed"), true),
            (Some("proposed"), false),
            (Some("submitted"), false),
        ] {
            let here = here.map(|s| entry(s, 4));
            assert_eq!(looked_up_elsewhere(here.as_ref()), want, "{here:?}");
        }
    }

    #[test]
    fn the_goal_is_the_rca_cause_when_it_found_one() {
        let cases = [
            (
                r#"{"verdict":{"probable_cause":"v42 lacks PAYMENT_GATEWAY_URL"}}"#,
                Some("v42 lacks PAYMENT_GATEWAY_URL"),
            ),
            (r#"{"verdict":{"probable_cause":"cause unknown"}}"#, None),
            (r#"{"verdict":{"probable_cause":"  "}}"#, None),
            (r#"{"verdict":{}}"#, None),
            ("not json", None),
        ];
        for (result, want) in cases {
            assert_eq!(probable_cause(result).as_deref(), want, "{result}");
        }
    }

    #[test]
    fn an_alert_visibility_outage_stays_an_outage() {
        use crate::authz::unavailable::{AuthzUnavailable, UnavailableReason, list_unavailable};
        let outage = AuthzUnavailable::from(UnavailableReason::Timeout);
        let failure = saved_failure(saved::SavedError::Db(outage.into()));
        let AutoResolveError::Db(e) = failure else {
            panic!("{failure:?}");
        };
        assert_eq!(list_unavailable(&e), Some(outage));
    }

    #[test]
    fn incident_triggered_autoresolves_come_first() {
        let mut kinds = vec!["person", "alert", "incident", "alert"];
        kinds.sort_by_key(|k| kind_rank(k));
        assert_eq!(kinds, ["incident", "alert", "alert", "person"]);
    }

    #[test]
    fn an_autoresolve_is_shown_under_its_link_to_one_of_the_incidents_alerts() {
        let link = |id: &str, kind: &str, alert_id: &str| saved::SavedTrigger {
            id: id.into(),
            kind: kind.into(),
            alert_id: alert_id.into(),
            alert_name: (alert_id != "a4").then(|| format!("alert {alert_id}")),
            alert_enabled: Some(true),
            enabled: true,
            approved_by: None,
            approved_at_us: None,
            paused_by: None,
            paused_at_us: None,
            last_run: None,
            alert_hidden: alert_id == "a4",
        };
        let saved_with = |triggers| saved::SavedView {
            id: "f1".into(),
            name: "Restart stuck deploys".into(),
            goal: "restart the stuck deploy".into(),
            connections: Vec::new(),
            triggers,
            created_by: "ada@example.com".into(),
            created_at_us: 1,
            updated_at_us: 1,
            from_run_id: None,
            triggers_fire_here: true,
        };
        let of_incident = ["a2".to_string(), "a3".to_string()];
        let shown = |triggers| {
            let related = related_by(saved_with(triggers), &of_incident);
            related.map(|r| (r.trigger_kind, r.alert_id))
        };
        let under = |kind: &str, alert: &str| Some((kind.to_string(), Some(alert.to_string())));

        let elsewhere = vec![link("l1", "alert", "a1"), link("l2", "incident", "a9")];
        assert_eq!(
            shown(elsewhere),
            None,
            "no link to an alert of the incident"
        );
        let one = vec![link("l1", "alert", "a1"), link("l2", "alert", "a3")];
        assert_eq!(shown(one), under("alert", "a3"));
        let both = vec![link("l1", "alert", "a2"), link("l2", "incident", "a3")];
        assert_eq!(shown(both), under("incident", "a3"), "the incident link");

        let of_incident = ["a4".to_string()];
        let hidden = vec![link("l1", "alert", "a4")];
        let hidden = related_by(saved_with(hidden), &of_incident).unwrap();
        let shown = (hidden.alert_hidden, hidden.alert_name, hidden.alert_id);
        assert_eq!(shown, (true, None, Some("a4".to_string())), "kept, unnamed");
    }

    #[tokio::test]
    async fn the_case_list_reads_failed_only_while_the_newest_run_failed() {
        let db = memory_db().await;
        #[rustfmt::skip]
        let runs = [
            ("r1", "c1", 10, RunState::Worked), ("r2", "c1", 20, RunState::Failed),
            ("r3", "c2", 10, RunState::StepFailed), ("r4", "c2", 20, RunState::Worked),
            ("r5", "c3", 10, RunState::Worse),
        ];
        for (id, case, at, to) in runs {
            let run = NewRun {
                incident_id: Some(case.into()),
                now_us: at,
                ..new_run(id)
            };
            autoresolve_runs::insert_with(&db, run).await.unwrap();
            let from = [RunState::Investigating];
            autoresolve_runs::set_state_with(&db, ORG, id, &from, to, RunPatch::default())
                .await
                .unwrap();
        }
        let cases = ["c1", "c2", "c3", "c4"].map(|c| (c.to_string(), 0));
        let failed = failed_responses_with(&db, ORG, &cases).await.unwrap();
        let mut failed: Vec<String> = failed.into_iter().collect();
        failed.sort();
        assert_eq!(failed, ["c1", "c3"]);
    }

    #[tokio::test]
    async fn a_decline_puts_its_reason_on_the_timeline() {
        let db = memory_db().await;
        let mut run = autoresolve_runs::insert_with(&db, new_run("r1"))
            .await
            .unwrap();
        let cancelled = approve::cancelled_text(ADA);
        #[rustfmt::skip]
        let cases = [
            (SYSTEM_REQUESTER, Some(CASE_CLOSED), Some("case_closed")),
            (ADA, Some("known scanner"), Some("known scanner")),
            (ADA, Some(cancelled.as_str()), None),
            (ADA, None, None),
        ];
        for (by, note, want) in cases {
            run.declined_by = Some(by.into());
            run.error = note.map(str::to_string);
            let events = transition_events(&run, RunState::Declined, None);
            let reason = match &events[0].event_type {
                IncidentEventType::AutoResolveDecided { reason, .. } => reason.clone(),
                _ => None,
            };
            assert_eq!(reason.as_deref(), want, "{by} {note:?}");
        }
    }

    #[tokio::test]
    async fn a_run_end_says_whether_its_approved_change_started() {
        let db = memory_db().await;
        // (the approved change step's state, whether the run's end says it started)
        let cases = [
            (StepState::Approved, false),
            (StepState::NotRun, false),
            (StepState::Running, true),
            (StepState::Failed, true),
            (StepState::Done, true),
        ];
        for (i, (state, want)) in cases.into_iter().enumerate() {
            let id = format!("r{i}");
            let mut run = autoresolve_runs::insert_with(&db, new_run(&id))
                .await
                .unwrap();
            run.chosen_option_id = Some("A".into());
            let step = NewStep {
                state,
                ..new_step(&id, &format!("s{i}"), "A", 1, "c1", "github")
            };
            autoresolve_steps::insert_many(&db, vec![step])
                .await
                .unwrap();
            let steps = autoresolve_steps::list_for_run_with(&db, ORG, &id)
                .await
                .unwrap();
            let started = Some(change_started(&run, &steps));
            let events = transition_events(&run, RunState::Failed, started);
            let said = match &events[0].event_type {
                IncidentEventType::AutoResolveEnded { change_started, .. } => *change_started,
                _ => None,
            };
            assert_eq!(said, Some(want), "{state:?}");
        }
    }
}
