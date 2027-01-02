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

//! Every entity a SIEM firing brings to a security case reaches one run of each AutoResolve the
//! detection triggers: a new run on its case, a replan of the waiting run, or a follow-up.

use std::collections::{HashMap, HashSet, hash_map::Entry};

use config::{
    meta::{
        alerts::{
            alert::Alert,
            incidents::{IncidentEvent, IncidentEventType, JoinedEntity},
        },
        autoresolve::{RunState, TriggerKind},
    },
    utils::time::now_micros,
};
use infra::table::{
    alert_incidents, autoresolve as table, autoresolve_runs, autoresolve_triggers,
    entity::{
        alert_incidents::Model as CaseRow, autoresolve::Model as AutoResolveRow,
        autoresolve_runs::Model as RunRow,
    },
    incident_events,
};
use o2_enterprise::enterprise::security::{cases, detection};
use sea_orm::{ConnectionTrait, DatabaseConnection, TransactionTrait};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{
    AutoResolveError, LiveConnections, LiveTurns, TurnLauncher,
    approve::{
        ApproveError, LiveApproverFacts, Seams, locked_unchanged, relaunch_planning, replan_patch,
        waiting_in_time,
    },
    autoresolve_on,
    incident::SKIPPED,
    json_or_text,
    standing::{self, LiveStanding, StandingFacts},
    triggers::{Firing, LiveStarter, RunStarter, SYSTEM_REQUESTER, alert_context},
};
use crate::alerts::incidents::CaseOutcome;

/// Entities one run takes: as many as one firing partitions.
const RUN_ENTITIES: usize = cases::MAX_ENTITY_PARTITIONS;
/// A burst must be quiet this long before it replans the waiting run, so it replans once.
const FOLD_QUIET_US: i64 = 30_000_000;
/// Replans a waiting run takes; later entities wait for its end, so approval is not reset forever.
const MAX_FOLDS: i64 = 3;
/// Runs started or replanned per sweep tick, so a backlog drains over ticks.
const BATCH: u64 = 200;
/// Open cases one sweep read loads per alert and AutoResolve, the most recently fired into first.
const SWEEP_CASES: u64 = 200;
/// Runs from this long before a case opened still count as having handled its entities.
const LEDGER_WINDOW_US: i64 = cases::PROMOTION_WINDOW_DAYS * 86_400_000_000;
/// Runs in a row that fail before planning, after which an entity is parked.
const FAILED_ATTEMPTS: u32 = 2;
/// The case's further entities a run lists as queued behind it.
const QUEUED_SHOWN: usize = 100;

/// An entity as `(kind, value)`; a case that names none is the one item `("", case id)`.
type Item = (String, String);
/// Per case, the entities one firing brought there with their newest evidence, in firing order.
type Fresh = HashMap<String, Vec<(Item, i64)>>;

/// Reads the alert behind a run end or a sweep; tests pass a fixture.
#[async_trait::async_trait]
trait AlertSource: Send + Sync {
    /// The alert while it exists and is switched on.
    async fn enabled(&self, org: &str, alert_id: &str) -> Option<Alert>;
}

/// The production [AlertSource].
struct LiveAlerts;

#[async_trait::async_trait]
impl AlertSource for LiveAlerts {
    async fn enabled(&self, org: &str, alert_id: &str) -> Option<Alert> {
        let id = alert_id.parse::<svix_ksuid::Ksuid>().ok()?;
        match crate::alerts::alert::get_by_id_db(org, id).await {
            Ok(alert) => alert.enabled.then_some(alert),
            Err(e) => {
                log::debug!("[autoresolve] {org}: alert {alert_id} not read: {e}");
                None
            }
        }
    }
}

/// The database and services follow-ups of one org work with.
struct Followup<'a> {
    db: &'a DatabaseConnection,
    turns: &'a dyn TurnLauncher,
    starter: &'a dyn RunStarter,
    alerts: &'a dyn AlertSource,
    /// The org allowlists an entity is checked against before a run starts.
    allowlists: &'a dyn StandingFacts,
    region: &'a str,
    /// Re-read before each dispatch: the run-end hook and the sweep job run whatever the gate.
    gate: fn() -> bool,
}

impl<'a> Followup<'a> {
    fn live(db: &'a DatabaseConnection, starter: &'a LiveStarter, region: &'a str) -> Self {
        Self {
            db,
            turns: &LiveTurns,
            starter,
            alerts: &LiveAlerts,
            allowlists: &LiveStanding,
            region,
            gate: enabled,
        }
    }
}

/// One AutoResolve's runs for one alert, of which at most one has not ended.
struct Slot<'a> {
    flow: &'a AutoResolveRow,
    alert: &'a Alert,
    alert_id: &'a str,
    /// The firing's time; without a firing, the case's newest join anchors the run.
    fired_at_us: Option<i64>,
}

/// A case's entities: its key entities first, then in join order.
struct Inbox {
    case_id: String,
    opened_at_us: i64,
    items: Vec<Item>,
    keys: HashSet<Item>,
    newest_join_us: i64,
}

/// How the newest of this AutoResolve's runs that named an item left it.
#[derive(Debug, Clone, PartialEq)]
enum Handled {
    /// That run has not ended.
    Held,
    Done {
        ended_at_us: i64,
        case_id: Option<String>,
        started_at_us: i64,
    },
    /// A person declined.
    Parked,
    /// It failed before planning, this many runs in a row.
    Failed(u32),
}

impl Handled {
    fn of(run: &RunRow, state: Option<RunState>) -> Self {
        // Closing the case declines as the system: only a person's decline holds back new evidence.
        let by_person = run.declined_by.as_deref() != Some(SYSTEM_REQUESTER);
        match state {
            Some(RunState::Declined) if by_person => Self::Parked,
            Some(RunState::Failed) if run.plan.is_none() => Self::Failed(1),
            Some(s) if s.is_terminal() => Self::Done {
                ended_at_us: run.ended_at_us.unwrap_or(run.updated_at_us),
                case_id: run.incident_id.clone(),
                started_at_us: run.created_at_us,
            },
            _ => Self::Held,
        }
    }
}

/// The system runs on this AutoResolve's MCPs and the person runs on the cases read, as each
/// item's state; the runs are the only record, their `candidate_entities` what each was given.
#[derive(Default)]
struct Ledger {
    /// Each item's state, whether its run of failures may still grow, and when its run started.
    items: HashMap<Item, (Handled, bool, i64)>,
    /// Per case, the newest run of this AutoResolve that ended there.
    generations: HashMap<String, String>,
    /// Per case, each item's state by the person runs there that acted on it (D-C9).
    by_person: HashMap<String, HashMap<Item, (Handled, bool, i64)>>,
}

impl Ledger {
    /// `runs` are newest first.
    fn of(runs: &[RunRow]) -> Self {
        let mut ledger = Self::default();
        for run in runs {
            let Some(items) = run_items(run) else {
                continue;
            };
            let state = RunState::parse(&run.state);
            if run.requester != SYSTEM_REQUESTER {
                ledger.hold_for_person(run, items, state);
                continue;
            }
            if let Some(case_id) = &run.incident_id
                && state.is_some_and(|s| s.is_terminal())
            {
                let generation = ledger.generations.entry(case_id.clone());
                generation.or_insert_with(|| run.id.clone());
            }
            let failed = state == Some(RunState::Failed) && run.plan.is_none();
            for item in items {
                Self::add(&mut ledger.items, item, run, state, failed);
            }
        }
        ledger
    }

    /// A person's run holds, on its own case only, what its plan acts on while it waits, once
    /// approved and when done; when its targets went unread, what it was given that the plan names.
    fn hold_for_person(&mut self, run: &RunRow, items: Vec<Item>, state: Option<RunState>) {
        let acted = matches!(
            state,
            Some(
                RunState::WaitingApproval
                    | RunState::Proceeding
                    | RunState::Checking
                    | RunState::Worked
                    | RunState::NoChange
                    | RunState::Worse
                    | RunState::StepFailed
                    | RunState::OutcomeUnknown
            )
        );
        let Some(case_id) = run.incident_id.as_ref().filter(|_| acted) else {
            return;
        };
        let acted_on: Vec<Item> = match standing::targets_unchecked(run) {
            true => {
                let changes = standing::planned_changes(run);
                let named = |(_, value): &Item| standing::names(&changes, value);
                items.into_iter().filter(named).collect()
            }
            false => standing::stored_targets(run)
                .into_iter()
                .map(|t| (t.kind, t.value))
                .collect(),
        };
        let held = self.by_person.entry(case_id.clone()).or_default();
        for item in acted_on {
            Self::add(held, item, run, state, false);
        }
    }

    fn add(
        items: &mut HashMap<Item, (Handled, bool, i64)>,
        item: Item,
        run: &RunRow,
        state: Option<RunState>,
        failed: bool,
    ) {
        match items.entry(item) {
            Entry::Vacant(slot) => {
                slot.insert((Handled::of(run, state), failed, run.created_at_us));
            }
            Entry::Occupied(mut seen) => {
                let (handled, growing, _) = seen.get_mut();
                match handled {
                    Handled::Failed(n) if *growing && failed => *n += 1,
                    _ => *growing = false,
                }
            }
        }
    }

    /// The inbox items this AutoResolve still owes a run, in inbox order.
    fn pending(&self, inbox: &Inbox, brought: &[(Item, i64)]) -> Vec<Item> {
        let evidence = |item: &Item| brought.iter().find(|(i, _)| i == item).map(|(_, at)| *at);
        inbox
            .items
            .iter()
            .filter(|item| self.owes(item, inbox, evidence(item)))
            .cloned()
            .collect()
    }

    fn owes(&self, item: &Item, inbox: &Inbox, evidence: Option<i64>) -> bool {
        let by_person = self
            .by_person
            .get(&inbox.case_id)
            .and_then(|held| held.get(item));
        // The newest run that handled the item decides, a person's or the system's.
        let newest = [self.items.get(item), by_person]
            .into_iter()
            .flatten()
            .max_by_key(|(_, _, started_at_us)| *started_at_us);
        Self::owed_after(newest, item, inbox, evidence)
    }

    /// Whether the item is owed a run after the run that left it `handled`.
    fn owed_after(
        handled: Option<&(Handled, bool, i64)>,
        item: &Item,
        inbox: &Inbox,
        evidence: Option<i64>,
    ) -> bool {
        match handled.map(|(handled, ..)| handled) {
            None => true,
            Some(Handled::Held | Handled::Parked) => false,
            Some(Handled::Failed(attempts)) => *attempts < FAILED_ATTEMPTS,
            Some(Handled::Done {
                ended_at_us,
                case_id,
                started_at_us,
            }) => {
                let newer = evidence.is_some_and(|at| at > *ended_at_us);
                // A case opened on the entity while its run was live took evidence that run missed.
                let moved = case_id.as_deref() != Some(inbox.case_id.as_str())
                    && inbox.keys.contains(item)
                    && (*started_at_us..*ended_at_us).contains(&inbox.opened_at_us);
                newer || moved
            }
        }
    }

    fn generation(&self, case_id: &str) -> &str {
        self.generations.get(case_id).map_or("", String::as_str)
    }
}

/// Dispatches a SIEM firing's cases in the background; false leaves the firing to
/// [super::triggers::on_alert_fired], as for every firing while the switch is off.
pub fn on_siem_fired(alert: &Alert, fired_at_us: i64, cases: &[CaseOutcome]) -> bool {
    if cases.is_empty()
        || alert.id.is_none()
        || !enabled()
        || !detection::is_siem(alert.context_attributes.as_ref())
    {
        return false;
    }
    let (alert, cases) = (alert.clone(), cases.to_vec());
    tokio::spawn(async move {
        let region = crate::downtimes::notify::this_region();
        let starter = LiveStarter::default();
        let f = Followup::live(infra::db::get_orm_client_rw().await, &starter, &region);
        fire_with(&f, &alert, fired_at_us, &cases, now_micros()).await;
    });
    true
}

/// Dispatches, in the background, the AutoResolve and alert an ended run ran for.
pub fn on_run_ended(org: &str, run_id: &str, to: RunState) {
    if !enabled() {
        return;
    }
    let (org, run_id) = (org.to_string(), run_id.to_string());
    tokio::spawn(async move {
        let region = crate::downtimes::notify::this_region();
        let starter = LiveStarter::default();
        let f = Followup::live(infra::db::get_orm_client_rw().await, &starter, &region);
        ended_with(&f, &org, &run_id, to, now_micros()).await;
    });
}

/// The fallback for missed hooks, debounced folds and retries after a failed run; returns how
/// many runs it started or replanned.
pub async fn sweep(now_us: i64) -> u64 {
    if !enabled() {
        return 0;
    }
    let orgs = match alert_incidents::orgs_with_open_cases().await {
        Ok(orgs) => orgs,
        Err(e) => {
            log::warn!("[autoresolve] SIEM follow-up sweep could not list open cases: {e}");
            return 0;
        }
    };
    let region = crate::downtimes::notify::this_region();
    let db = infra::db::get_orm_client_rw().await;
    let mut acted = 0;
    for org in &orgs {
        if acted >= BATCH {
            break;
        }
        let starter = LiveStarter::default();
        let f = Followup::live(db, &starter, &region);
        acted += sweep_org_with(&f, org, BATCH - acted, now_us).await;
    }
    acted
}

/// Scopes a person's run on the security case as [start] scopes a detection's: to the case's
/// first [RUN_ENTITIES] entities no allowlist holds, and to its newest firing.
pub(super) async fn scope_to_case<C: ConnectionTrait>(
    conn: &C,
    allowlists: &dyn StandingFacts,
    case: &CaseRow,
    context: &mut Value,
) -> anyhow::Result<()> {
    let inbox = inbox(conn, case, &[]).await?;
    let mut pending = Vec::with_capacity(inbox.items.len());
    for item in inbox.items {
        if !item.0.is_empty()
            && allowlists
                .allowlisted(&case.org_id, &item.1)
                .await?
                .is_none()
        {
            pending.push(item);
        }
    }
    let taken = &pending[..pending.len().min(RUN_ENTITIES)];
    context["fired_at_us"] = case.last_alert_at.into();
    context["candidate_entities"] = candidates(taken).into();
    context["candidate_entities_pending"] = (pending.len() - taken.len()).into();
    context["candidate_entities_queued"] = queued(&pending[taken.len()..]).into();
    Ok(())
}

/// The kill switch, on top of the AutoResolve gate.
fn enabled() -> bool {
    autoresolve_on() && config::get_config().limit.autoresolve_siem_followup_enabled
}

/// [on_siem_fired]'s work: each AutoResolve with a switched-on link to the detection here.
async fn fire_with(
    f: &Followup<'_>,
    alert: &Alert,
    fired_at_us: i64,
    outcomes: &[CaseOutcome],
    now_us: i64,
) {
    let org = alert.org_id.as_str();
    let Some(alert_id) = alert.id.as_ref().map(|id| id.to_string()) else {
        return;
    };
    let listed = table::list_triggered_with(f.db, org, f.region, TriggerKind::Alert, &alert_id);
    let flows = match listed.await {
        Ok(flows) if !flows.is_empty() => flows,
        Ok(_) => return,
        Err(e) => {
            log::warn!("[autoresolve] {org}: could not read the triggered AutoResolves: {e}");
            return;
        }
    };
    let fresh = fresh_of(outcomes);
    for triggered in &flows {
        let Some(cases) = open_cases(f, org, &alert_id, triggered.link.created_at_us, None).await
        else {
            continue;
        };
        let cases = with_brought(f, org, cases, &fresh).await;
        let slot = Slot {
            flow: &triggered.autoresolve,
            alert,
            alert_id: &alert_id,
            fired_at_us: Some(fired_at_us),
        };
        dispatch(f, &slot, &cases, &fresh, now_us).await;
    }
}

/// [on_run_ended]'s work. After a failure only the sweep dispatches, so an AI service that is
/// unavailable cannot chain failed runs.
async fn ended_with(f: &Followup<'_>, org: &str, run_id: &str, to: RunState, now_us: i64) {
    if to == RunState::Failed {
        return;
    }
    let run = match autoresolve_runs::get_with(f.db, org, run_id).await {
        Ok(Some(run)) => run,
        Ok(None) => return,
        Err(e) => {
            log::warn!("[autoresolve] {org}: ended run {run_id} not read: {e}");
            return;
        }
    };
    let (Some(flow_id), Some(alert_id)) = (&run.autoresolve_id, &run.alert_id) else {
        return;
    };
    let Some(alert) = siem_alert(f, org, alert_id).await else {
        return;
    };
    let listed = table::list_triggered_with(f.db, org, f.region, TriggerKind::Alert, alert_id);
    let triggered = match listed.await {
        Ok(flows) => flows.into_iter().find(|t| &t.autoresolve.id == flow_id),
        Err(e) => {
            log::warn!("[autoresolve] {org}: could not read the triggered AutoResolves: {e}");
            return;
        }
    };
    let Some(triggered) = triggered else {
        return;
    };
    let Some(cases) = open_cases(f, org, alert_id, triggered.link.created_at_us, None).await else {
        return;
    };
    let slot = Slot {
        flow: &triggered.autoresolve,
        alert: &alert,
        alert_id,
        fired_at_us: None,
    };
    dispatch(f, &slot, &cases, &Fresh::new(), now_us).await;
}

/// [sweep]'s work in one org, until `budget` runs moved.
async fn sweep_org_with(f: &Followup<'_>, org: &str, budget: u64, now_us: i64) -> u64 {
    let listed =
        autoresolve_triggers::list_enabled_in_region_with(f.db, org, f.region, TriggerKind::Alert);
    let links = match listed.await {
        Ok(links) => links,
        Err(e) => {
            log::warn!("[autoresolve] {org}: SIEM follow-up sweep could not read the links: {e}");
            return 0;
        }
    };
    let mut slots: Vec<(&str, Vec<(&str, i64)>)> = Vec::new();
    for link in &links {
        let flow = (link.autoresolve_id.as_str(), link.created_at_us);
        match slots
            .iter_mut()
            .find(|(alert_id, _)| *alert_id == link.alert_id)
        {
            Some((_, flows)) => flows.push(flow),
            None => slots.push((link.alert_id.as_str(), vec![flow])),
        }
    }
    let mut acted = 0;
    for (alert_id, flows) in slots {
        if acted >= budget {
            break;
        }
        acted += sweep_alert(f, org, alert_id, &flows, budget - acted, now_us).await;
    }
    acted
}

/// Dispatches each AutoResolve linked to this detection, with when it was linked, over its open
/// cases until `budget` runs moved.
async fn sweep_alert(
    f: &Followup<'_>,
    org: &str,
    alert_id: &str,
    flows: &[(&str, i64)],
    budget: u64,
    now_us: i64,
) -> u64 {
    let mut alert = None;
    let mut acted = 0;
    for &(flow_id, linked_at_us) in flows {
        if acted >= budget {
            break;
        }
        let cases = open_cases(f, org, alert_id, linked_at_us, Some(SWEEP_CASES)).await;
        let Some(cases) = cases.filter(|c| !c.is_empty()) else {
            continue;
        };
        if alert.is_none() {
            alert = Some(siem_alert(f, org, alert_id).await);
        }
        let Some(Some(alert)) = &alert else {
            return acted;
        };
        let flow = match table::get_with(f.db, org, flow_id).await {
            Ok(Some(flow)) => flow,
            Ok(None) => continue,
            Err(e) => {
                log::warn!("[autoresolve] {org}/{flow_id}: SIEM follow-up sweep skipped it: {e}");
                continue;
            }
        };
        let slot = Slot {
            flow: &flow,
            alert,
            alert_id,
            fired_at_us: None,
        };
        acted += u64::from(dispatch(f, &slot, &cases, &Fresh::new(), now_us).await);
    }
    acted
}

/// Starts the slot's next scoped run, folds into its waiting system run, or leaves the entities
/// for the end of whatever else holds it; true when a run moved.
async fn dispatch(
    f: &Followup<'_>,
    slot: &Slot<'_>,
    cases: &[CaseRow],
    fresh: &Fresh,
    now_us: i64,
) -> bool {
    if !(f.gate)() {
        return false;
    }
    let (org, flow_id) = (slot.flow.org.as_str(), slot.flow.id.as_str());
    let live = autoresolve_runs::live_for_alert_with(f.db, org, flow_id, Some(slot.alert_id));
    let moved = match live.await {
        Ok(None) => start_next(f, slot, cases, fresh).await,
        Ok(Some(run)) if foldable(&run, now_us) => {
            fold_when_due(f, slot, run, cases, fresh, now_us).await
        }
        Ok(Some(_)) => Ok(false),
        Err(e) => Err(e.into()),
    };
    moved.unwrap_or_else(|e| {
        log::warn!("[autoresolve] {org}/{flow_id}: SIEM follow-up not dispatched: {e:#}");
        false
    })
}

/// Starts a run on the oldest open case that owes entities and no other run holds.
async fn start_next(
    f: &Followup<'_>,
    slot: &Slot<'_>,
    cases: &[CaseRow],
    fresh: &Fresh,
) -> anyhow::Result<bool> {
    let Some(oldest) = cases.first() else {
        return Ok(false);
    };
    let case_ids: Vec<String> = cases.iter().map(|c| c.id.clone()).collect();
    let ledger = read_ledger(f.db, slot.flow, oldest.created_at, &case_ids).await?;
    for case in cases {
        let brought = fresh.get(&case.id).map_or(&[][..], Vec::as_slice);
        let inbox = inbox(f.db, case, brought).await?;
        let pending = ledger.pending(&inbox, brought);
        if pending.is_empty() {
            continue;
        }
        let pending = without_allowlisted(f, case, pending).await?;
        if pending.is_empty() {
            continue;
        }
        let held = autoresolve_runs::live_for_incident_with(f.db, &case.org_id, &case.id).await?;
        if held.is_none() {
            return start(f, slot, &inbox, ledger.generation(&case.id), &pending).await;
        }
    }
    Ok(false)
}

/// Leaves out the entities an org allowlist holds, noting each on the case's timeline once, so
/// no run waits on them and holds the detection's queue.
async fn without_allowlisted(
    f: &Followup<'_>,
    case: &CaseRow,
    pending: Vec<Item>,
) -> anyhow::Result<Vec<Item>> {
    let mut kept = Vec::with_capacity(pending.len());
    let mut skipped: Vec<(String, JoinedEntity)> = Vec::new();
    for item in pending {
        let listed = match item.0.is_empty() {
            true => None,
            false => f.allowlists.allowlisted(&case.org_id, &item.1).await?,
        };
        match listed {
            Some(list) => skipped.push((
                list,
                JoinedEntity {
                    kind: item.0,
                    value: item.1,
                },
            )),
            None => kept.push(item),
        }
    }
    if !skipped.is_empty() {
        note_skipped(f.db, case, skipped).await?;
    }
    Ok(kept)
}

/// One timeline note per allowlist, naming the entities it newly kept out.
async fn note_skipped(
    db: &DatabaseConnection,
    case: &CaseRow,
    skipped: Vec<(String, JoinedEntity)>,
) -> anyhow::Result<()> {
    let txn = db.begin().await?;
    let noted = incident_events::edit_in(&txn, &case.org_id, &case.id, |events| {
        let mut lists: Vec<(String, Vec<JoinedEntity>)> = Vec::new();
        for (list, entity) in skipped {
            if last_skip(events, &entity) == Some(list.as_str()) {
                continue;
            }
            match lists.iter_mut().find(|(name, _)| *name == list) {
                Some((_, entities)) => entities.push(entity),
                None => lists.push((list, vec![entity])),
            }
        }
        for (list, entities) in &lists {
            events.push(IncidentEvent::autoresolve_ended(
                "",
                SKIPPED,
                entities.clone(),
                (Some(list.clone()), None),
            ));
        }
        (!lists.is_empty()).then_some(())
    });
    match noted.await? {
        Some(()) => txn.commit().await?,
        None => txn.rollback().await?,
    }
    Ok(())
}

/// The allowlist of the entity's latest AutoResolve event when that event is a skip.
fn last_skip<'a>(events: &'a [IncidentEvent], entity: &JoinedEntity) -> Option<&'a str> {
    events
        .iter()
        .rev()
        .find_map(|event| match &event.event_type {
            IncidentEventType::AutoResolveEnded {
                verdict,
                entities,
                allowlist,
                ..
            } if entities.contains(entity) => Some(
                (verdict == SKIPPED)
                    .then_some(allowlist.as_deref())
                    .flatten(),
            ),
            IncidentEventType::AutoResolveProposed { entities, .. }
                if entities.contains(entity) =>
            {
                Some(None)
            }
            _ => None,
        })?
}

/// Starts the run through the trigger path, so it asks where the org's runs ask and reads the
/// alert's corrections.
async fn start(
    f: &Followup<'_>,
    slot: &Slot<'_>,
    inbox: &Inbox,
    generation: &str,
    pending: &[Item],
) -> anyhow::Result<bool> {
    let (org, flow_id) = (slot.flow.org.as_str(), slot.flow.id.as_str());
    let case_id = inbox.case_id.as_str();
    let taken = &pending[..pending.len().min(RUN_ENTITIES)];
    let fired_at_us = slot.fired_at_us.unwrap_or(inbox.newest_join_us);
    let mut context = alert_context(slot.alert, Some(fired_at_us));
    context["incident_id"] = case_id.into();
    context["candidate_entities"] = candidates(taken).into();
    context["candidate_entities_pending"] = (pending.len() - taken.len()).into();
    context["candidate_entities_queued"] = queued(&pending[taken.len()..]).into();
    let firing = Firing {
        kind: TriggerKind::Alert,
        alert_id: slot.alert_id.to_string(),
        subject_id: slot.alert_id.to_string(),
        fired_at_us,
        context,
        incident_id: Some(case_id.to_string()),
    };
    let key = run_key(flow_id, slot.alert_id, case_id, generation, taken);
    match f.starter.start(org, slot.flow, &firing, key).await {
        Ok(Some(run_id)) => {
            log::info!(
                "[autoresolve] {org}/{flow_id}: started run {run_id} on case {case_id} for {} SIEM entities",
                taken.len()
            );
            Ok(true)
        }
        // The unique indexes make the insert the claim: a node that lost the race drops its start.
        Ok(None) | Err(AutoResolveError::IncidentHasRun(_)) => {
            log::debug!("[autoresolve] {org}/{flow_id}: case {case_id} already has its run");
            Ok(false)
        }
        Err(AutoResolveError::ConnectionsGone) => {
            log::debug!("[autoresolve] {org}/{flow_id}: its MCPs are gone; case {case_id} waits");
            Ok(false)
        }
        Err(e) => Err(e.into()),
    }
}

/// A system run of an alert trigger, scoped to entities, waiting in time, with replans left.
fn foldable(run: &RunRow, now_us: i64) -> bool {
    let context = run_context(run);
    run.requester == SYSTEM_REQUESTER
        && run.trigger_kind == TriggerKind::Alert.as_str()
        && context["candidate_entities"].is_array()
        && waiting_in_time(run, now_us)
        && context["candidate_folds"].as_i64().unwrap_or(0) < MAX_FOLDS
}

/// Folds once the waiting run's case has had no new entity for [FOLD_QUIET_US].
async fn fold_when_due(
    f: &Followup<'_>,
    slot: &Slot<'_>,
    run: RunRow,
    cases: &[CaseRow],
    fresh: &Fresh,
    now_us: i64,
) -> anyhow::Result<bool> {
    let Some(case) = cases
        .iter()
        .find(|c| run.incident_id.as_ref() == Some(&c.id))
    else {
        return Ok(false);
    };
    let brought = fresh.get(&case.id).map_or(&[][..], Vec::as_slice);
    let inbox = inbox(f.db, case, brought).await?;
    if now_us - inbox.newest_join_us < FOLD_QUIET_US {
        return Ok(false);
    }
    fold(f, slot.flow, run, &inbox, brought, now_us).await
}

/// Gives the case's pending entities to the waiting run and replans it under its row lock; the
/// new plan needs its own approval. A run that moved on meanwhile folds nothing.
async fn fold(
    f: &Followup<'_>,
    flow: &AutoResolveRow,
    run: RunRow,
    inbox: &Inbox,
    brought: &[(Item, i64)],
    now_us: i64,
) -> anyhow::Result<bool> {
    let txn = f.db.begin().await?;
    let current = match locked_unchanged(&txn, &run).await {
        Ok(current) if foldable(&current, now_us) => current,
        Ok(_) | Err(ApproveError::NotWaiting) => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    // Read under the run's row lock, so entities another node gave meanwhile count as held.
    let case_ids = std::slice::from_ref(&inbox.case_id);
    let pending = read_ledger(&txn, flow, inbox.opened_at_us, case_ids)
        .await?
        .pending(inbox, brought);
    let pending = allowed(f, &current.org, pending).await?;
    let mut context = run_context(&current);
    let mut given = context["candidate_entities"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let taken = &pending[..pending.len().min(RUN_ENTITIES.saturating_sub(given.len()))];
    let added = candidates(taken);
    if added.is_empty() {
        return Ok(false);
    }
    given.extend(added);
    let folds = context["candidate_folds"].as_i64().unwrap_or(0) + 1;
    context["candidate_entities"] = given.into();
    context["candidate_entities_pending"] = (pending.len() - taken.len()).into();
    context["candidate_entities_queued"] = queued(&pending[taken.len()..]).into();
    context["candidate_folds"] = folds.into();
    let mut patch = replan_patch(RunState::WaitingApproval, now_us);
    patch.trigger_context = Some(context.to_string());
    let seams = Seams {
        db: f.db,
        turns: f.turns,
        connections: &LiveConnections,
        facts: &LiveApproverFacts,
    };
    let from = RunState::WaitingApproval;
    relaunch_planning(&seams, txn, &current, from, patch, None, None).await?;
    log::info!(
        "[autoresolve] {}/{}: run {} replans with {} more SIEM entities",
        current.org,
        flow.id,
        current.id,
        taken.len()
    );
    Ok(true)
}

/// The org's system runs on any of the AutoResolve's MCPs since the ledger window before
/// `opened_at_us`, so two AutoResolves on one firewall never ask about the same entity, and the
/// person runs on `case_ids` on any MCP.
async fn read_ledger<C: ConnectionTrait>(
    conn: &C,
    flow: &AutoResolveRow,
    opened_at_us: i64,
    case_ids: &[String],
) -> anyhow::Result<Ledger> {
    let since = opened_at_us.saturating_sub(LEDGER_WINDOW_US);
    let mine: Vec<String> = serde_json::from_str(&flow.connection_ids)?;
    let mut runs = autoresolve_runs::requested_on_connections_since_with(
        conn,
        &flow.org,
        SYSTEM_REQUESTER,
        &mine,
        since,
    )
    .await?;
    let by_people = autoresolve_runs::not_requested_on_incidents_since_with(
        conn,
        &flow.org,
        SYSTEM_REQUESTER,
        case_ids,
        since,
    );
    runs.extend(by_people.await?);
    Ok(Ledger::of(&runs))
}

/// The pending items no org allowlist holds; the skip itself is noted when a run starts.
async fn allowed(f: &Followup<'_>, org: &str, pending: Vec<Item>) -> anyhow::Result<Vec<Item>> {
    let mut kept = Vec::with_capacity(pending.len());
    for item in pending {
        if item.0.is_empty() || f.allowlists.allowlisted(org, &item.1).await?.is_none() {
            kept.push(item);
        }
    }
    Ok(kept)
}

/// The case's listed entities; a full list stops growing, so its timeline names the rest.
async fn inbox<C: ConnectionTrait>(
    conn: &C,
    case: &CaseRow,
    brought: &[(Item, i64)],
) -> anyhow::Result<Inbox> {
    let values = &case.group_values;
    let keys: HashSet<Item> = cases::match_key(values)
        .into_iter()
        .filter_map(|(key, value)| Some((cases::kind_of_key(&key)?.to_string(), value)))
        .collect();
    let listed = cases::case_entities(values);
    let full = listed.len().saturating_sub(keys.len()) >= cases::MAX_LISTED_ENTITIES;
    let (mut items, mut seen) = (Vec::new(), HashSet::new());
    push_new(
        &mut items,
        &mut seen,
        listed.into_iter().map(|(k, v)| (k.to_string(), v)),
    );
    let mut newest_join_us = case.updated_at;
    if full {
        for event in incident_events::get_with(conn, &case.org_id, &case.id).await? {
            if let IncidentEventType::EntitiesJoined { entities } = event.event_type {
                newest_join_us = newest_join_us.max(event.timestamp);
                push_new(
                    &mut items,
                    &mut seen,
                    entities.into_iter().map(|e| (e.kind, e.value)),
                );
            }
        }
    }
    push_new(
        &mut items,
        &mut seen,
        brought.iter().map(|(item, _)| item.clone()),
    );
    if items.is_empty() {
        items.push((String::new(), case.id.clone()));
    }
    Ok(Inbox {
        case_id: case.id.clone(),
        opened_at_us: case.created_at,
        items,
        keys,
        newest_join_us,
    })
}

fn push_new(items: &mut Vec<Item>, seen: &mut HashSet<Item>, more: impl Iterator<Item = Item>) {
    for item in more {
        if seen.insert(item.clone()) {
            items.push(item);
        }
    }
}

/// The detection's open cases it fired into since the link was made, or only the `newest` most
/// recently fired into, oldest first; `None` when the read failed.
async fn open_cases(
    f: &Followup<'_>,
    org: &str,
    alert_id: &str,
    linked_at_us: i64,
    newest: Option<u64>,
) -> Option<Vec<CaseRow>> {
    let held = [alert_id.to_string()];
    let since = Some(linked_at_us);
    let read = alert_incidents::open_cases_holding_with(f.db, org, &held, since, newest);
    match read.await {
        Ok(mut cases) => {
            cases.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
            Some(cases)
        }
        Err(e) => {
            log::warn!("[autoresolve] {org}: open cases of alert {alert_id} not read: {e}");
            None
        }
    }
}

/// Adds the open cases this firing brought entities to: it saw the link, so it is after it even
/// when its write time, taken before its lock wait or on another node's clock, is not.
async fn with_brought(
    f: &Followup<'_>,
    org: &str,
    mut cases: Vec<CaseRow>,
    fresh: &Fresh,
) -> Vec<CaseRow> {
    let mut added = false;
    for case_id in fresh.keys() {
        if cases.iter().any(|c| &c.id == case_id) {
            continue;
        }
        match alert_incidents::get_with(f.db, org, case_id).await {
            Ok(Some(case)) if case.security_case && case.status != "resolved" => {
                cases.push(case);
                added = true;
            }
            Ok(_) => {}
            Err(e) => log::warn!("[autoresolve] {org}: case {case_id} not read: {e}"),
        }
    }
    if added {
        cases.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
    }
    cases
}

/// The alert, while it exists, is switched on and is a SIEM detection.
async fn siem_alert(f: &Followup<'_>, org: &str, alert_id: &str) -> Option<Alert> {
    let alert = f.alerts.enabled(org, alert_id).await?;
    detection::is_siem(alert.context_attributes.as_ref()).then_some(alert)
}

/// The entities each case outcome brought, with the newest evidence of each.
fn fresh_of(outcomes: &[CaseOutcome]) -> Fresh {
    let mut fresh = Fresh::new();
    for case in outcomes {
        let Some(entity) = &case.entity else {
            continue;
        };
        let brought = fresh
            .entry(case.outcome.incident_id().to_string())
            .or_default();
        let item = (entity.kind.clone(), entity.value.clone());
        match brought.iter_mut().find(|(i, _)| *i == item) {
            Some((_, at)) => *at = (*at).max(case.evidence_at_us),
            None => brought.push((item, case.evidence_at_us)),
        }
    }
    fresh
}

/// The run's trigger context as an object, empty when it has none.
fn run_context(run: &RunRow) -> Value {
    run.trigger_context
        .as_deref()
        .map(json_or_text)
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

/// The items a run was given, `None` for a run this module did not scope; a run on a case with
/// no entity was given the case.
fn run_items(run: &RunRow) -> Option<Vec<Item>> {
    let context = run_context(run);
    let named: Vec<Item> = context["candidate_entities"]
        .as_array()?
        .iter()
        .filter_map(|e| Some((e["kind"].as_str()?.into(), e["value"].as_str()?.into())))
        .collect();
    match (named.is_empty(), &run.incident_id) {
        (false, _) => Some(named),
        (true, Some(case_id)) => Some(vec![(String::new(), case_id.clone())]),
        (true, None) => None,
    }
}

/// The first [QUEUED_SHOWN] of the items a run left for later.
fn queued(items: &[Item]) -> Vec<Value> {
    candidates(&items[..items.len().min(QUEUED_SHOWN)])
}

/// The detection's entities among the items; the case item names none.
fn candidates(items: &[Item]) -> Vec<Value> {
    items
        .iter()
        .filter(|(kind, _)| !kind.is_empty())
        .map(|(kind, value)| json!({ "kind": kind, "value": value }))
        .collect()
}

/// Racing nodes that read the same runs derive the same key, so one run starts; each run that
/// ends on the case gives the next attempt a key of its own.
fn run_key(
    flow_id: &str,
    alert_id: &str,
    case_id: &str,
    generation: &str,
    items: &[Item],
) -> String {
    let mut named: Vec<String> = items.iter().map(|(k, v)| format!("{k}:{v}")).collect();
    named.sort();
    let text = format!(
        "{flow_id}\nsiem\n{alert_id}\n{case_id}\n{generation}\n{}",
        named.join("\n")
    );
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use config::meta::{
        alerts::incidents::{IncidentCorrelationOutcome, IncidentEvent, JoinedEntity},
        autoresolve::ApprovalChannel,
    };
    use infra::table::{
        autoresolve::NewAutoResolve,
        autoresolve_runs::{NewRun, RunPatch, set_state_with},
        autoresolve_triggers::NewTrigger,
        entity::{alert_incident_alerts, alert_incidents as case_rows},
    };
    use sea_orm::{ActiveModelTrait, EntityTrait, IntoActiveModel, Set};

    use super::*;
    use crate::autoresolve::{
        launch_row, record_run_with, saved_connections,
        test_support::{
            Facts, ORG, RecordingTurns, add_case_tables, memory_db, new_run, open_case,
        },
    };

    const ALERT: &str = "2zM3y3Fj4sEK3TaS8nF8OiIvLvL";
    const T0: i64 = 1_000_000_000_000;
    const LINKED_AT: i64 = T0 - 50;

    /// Records the row `start_run_for` builds, asking on the run page as an org without Slack.
    struct DbStarter<'a>(&'a DatabaseConnection);

    #[async_trait::async_trait]
    impl RunStarter for DbStarter<'_> {
        async fn awaited_analysis(&self, _org: &str, _firing: &Firing) -> Option<String> {
            None
        }

        async fn asks_in(&self, _org: &str) -> ApprovalChannel {
            ApprovalChannel::Screen
        }

        async fn waiting_as(
            &self,
            _org: &str,
            _flow: &AutoResolveRow,
        ) -> Result<String, AutoResolveError> {
            Ok(SYSTEM_REQUESTER.into())
        }

        async fn start_if_analysed(&self, _db: &DatabaseConnection, _run: &RunRow) {}

        async fn start(
            &self,
            org: &str,
            flow: &AutoResolveRow,
            firing: &Firing,
            key: String,
        ) -> Result<Option<String>, AutoResolveError> {
            let row = launch_row(
                org,
                &flow.goal,
                &saved_connections(flow)?,
                SYSTEM_REQUESTER,
                SYSTEM_REQUESTER,
                firing.kind,
                Some(firing.context.clone()),
                self.asks_in(org).await,
                key,
                Some(flow.id.clone()),
                firing.incident_id.clone(),
                Some(firing.alert_id.clone()),
            )?;
            Ok(record_run_with(self.0, row).await?.map(|run| run.id))
        }
    }

    /// The detection, until a test switches it off.
    #[derive(Default)]
    struct Alerts(Mutex<bool>);

    #[async_trait::async_trait]
    impl AlertSource for Alerts {
        async fn enabled(&self, _org: &str, _alert_id: &str) -> Option<Alert> {
            (!*self.0.lock().unwrap()).then(detection_alert)
        }
    }

    struct World {
        db: DatabaseConnection,
        turns: RecordingTurns,
        alerts: Alerts,
        allowlists: Facts,
    }

    impl World {
        async fn new() -> Self {
            let db = memory_db().await;
            add_case_tables(&db).await;
            let flow = NewAutoResolve {
                id: "f1".into(),
                org: ORG.into(),
                region: "r1".into(),
                name: "Block attackers".into(),
                goal: "Act only on the new IPs, users or hosts this detection reported.".into(),
                connection_ids: r#"["c1"]"#.into(),
                connection_names: r#"{"c1":"code-host"}"#.into(),
                created_by: "rita@example.com".into(),
                from_run_id: None,
                now_us: 1,
            };
            table::insert_with(&db, flow).await.unwrap();
            let link = NewTrigger {
                id: "l1".into(),
                org: ORG.into(),
                region: "r1".into(),
                autoresolve_id: "f1".into(),
                kind: TriggerKind::Alert,
                alert_id: ALERT.into(),
                enabled: true,
                approved_by: None,
                approved_at_us: None,
                created_by: "rita@example.com".into(),
                now_us: LINKED_AT,
            };
            autoresolve_triggers::add_with(&db, link).await.unwrap();
            Self {
                db,
                turns: RecordingTurns::default(),
                alerts: Alerts::default(),
                allowlists: Facts::default(),
            }
        }

        fn followup<'a>(&'a self, starter: &'a DbStarter<'a>) -> Followup<'a> {
            Followup {
                db: &self.db,
                turns: &self.turns,
                starter,
                alerts: &self.alerts,
                allowlists: &self.allowlists,
                region: "r1",
                gate: || true,
            }
        }

        /// Opens a security case on `key` holding a firing of the detection.
        async fn open(&self, id: &str, opened_at: i64, key: &str) {
            open_case(&self.db, id, opened_at, key).await;
            self.fired_into(id, opened_at, opened_at).await;
        }

        /// Links the detection's firing at `fired_at` to the case, written at `written_at`; a
        /// firing already linked is linked once, as several entities of one firing are.
        async fn fired_into(&self, case_id: &str, fired_at: i64, written_at: i64) {
            let id = (case_id.to_string(), ALERT.to_string(), fired_at);
            if alert_incident_alerts::Entity::find_by_id(id)
                .one(&self.db)
                .await
                .unwrap()
                .is_some()
            {
                return;
            }
            alert_incident_alerts::Model {
                row_labels: None,
                incident_id: case_id.into(),
                alert_id: ALERT.into(),
                alert_fired_at: fired_at,
                alert_name: "Path traversal".into(),
                alert_kind: "scheduled".into(),
                correlation_reason: None,
                created_at: written_at,
                resolved_at: None,
                labels: None,
                severity: None,
                actual_value: None,
            }
            .into_active_model()
            .insert(&self.db)
            .await
            .unwrap();
        }

        /// Lists `ips` on the case at `at`, as a firing that joins them does.
        async fn list(&self, case_id: &str, ips: &[&str], at: i64) {
            let case = case_rows::Entity::find_by_id(case_id).one(&self.db).await;
            let mut row = case.unwrap().unwrap().into_active_model();
            let mut values = row.group_values.take().unwrap();
            let listed: Vec<Value> = ips
                .iter()
                .map(|ip| json!({"kind": "ip", "value": ip}))
                .collect();
            values[cases::ENTITIES_KEY] = Value::Array(listed).to_string().into();
            row.group_values = Set(values);
            row.updated_at = Set(at);
            row.update(&self.db).await.unwrap();
        }

        async fn fire(&self, f: &Followup<'_>, case_id: &str, ips: &[&str], at: i64, now: i64) {
            let mut all = self.listed(case_id).await;
            all.extend(ips.iter().map(|ip| ip.to_string()));
            let all: Vec<&str> = all.iter().map(String::as_str).collect();
            self.list(case_id, &all, at).await;
            self.fired_into(case_id, at, now).await;
            let outcomes: Vec<_> = ips.iter().map(|ip| joined(case_id, ip, at)).collect();
            fire_with(f, &detection_alert(), at, &outcomes, now).await;
        }

        async fn listed(&self, case_id: &str) -> Vec<String> {
            let case = case_rows::Entity::find_by_id(case_id).one(&self.db).await;
            let values = case.unwrap().unwrap().group_values;
            let key = values[cases::IP_KEY].as_str().unwrap().to_string();
            let mut listed: Vec<String> = cases::case_entities(&values)
                .into_iter()
                .map(|(_, v)| v)
                .collect();
            listed.retain(|v| *v != key);
            listed
        }

        async fn live(&self) -> Option<RunRow> {
            autoresolve_runs::live_for_alert_with(&self.db, ORG, "f1", Some(ALERT))
                .await
                .unwrap()
        }

        async fn move_run(&self, run: &RunRow, to: RunState, patch: RunPatch) {
            let current = autoresolve_runs::get_with(&self.db, ORG, &run.id).await;
            let from = RunState::parse(&current.unwrap().unwrap().state).unwrap();
            let patch = RunPatch {
                updated_at_us: T0,
                ended_at_us: Some(to.is_terminal().then_some(T0)),
                ..patch
            };
            let moved = set_state_with(&self.db, ORG, &run.id, &[from], to, patch).await;
            assert!(moved.unwrap());
        }
    }

    fn detection_alert() -> Alert {
        let mut alert = Alert::default();
        alert.id = ALERT.parse().ok();
        alert.org_id = ORG.into();
        alert.name = "Path traversal".into();
        alert.context_attributes = Some([("siem".to_string(), "true".to_string())].into());
        alert
    }

    fn joined(case_id: &str, ip: &str, at: i64) -> CaseOutcome {
        CaseOutcome {
            outcome: IncidentCorrelationOutcome::NewAlertTypeJoined {
                incident_id: case_id.into(),
                service_name: String::new(),
            },
            entity: Some(JoinedEntity {
                kind: "ip".into(),
                value: ip.into(),
            }),
            evidence_at_us: at,
        }
    }

    fn values(run: &RunRow) -> Vec<String> {
        run_context(run)["candidate_entities"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["value"].as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn a_joined_case_starts_one_scoped_run_then_one_follow_up() {
        let w = World::new().await;
        let starter = DbStarter(&w.db);
        let f = w.followup(&starter);
        w.open("case1", T0 - 100, "10.0.0.1").await;
        w.fire(&f, "case1", &["10.0.0.2"], T0, T0).await;
        let run = w.live().await.expect("a run on the joined case");
        let context = run_context(&run);
        assert_eq!(values(&run), ["10.0.0.1", "10.0.0.2"]);
        assert_eq!(
            (
                run.incident_id.as_deref(),
                run.alert_id.as_deref(),
                run.approval_channel.as_str(),
                context["fired_at_us"].as_i64(),
            ),
            (Some("case1"), Some(ALERT), "screen", Some(T0))
        );

        // A second node that passed the live check at the same time starts nothing.
        let case = &open_cases(&f, ORG, ALERT, LINKED_AT, None).await.unwrap()[0];
        let flow = table::get_with(&w.db, ORG, "f1").await.unwrap().unwrap();
        let alert = detection_alert();
        let slot = Slot {
            flow: &flow,
            alert: &alert,
            alert_id: ALERT,
            fired_at_us: Some(T0),
        };
        let raced = inbox(&w.db, case, &[]).await.unwrap();
        assert!(!start(&f, &slot, &raced, "", &raced.items).await.unwrap());

        w.move_run(&run, RunState::Proceeding, RunPatch::default())
            .await;
        w.fire(&f, "case1", &["10.0.0.3"], T0 + 1, T0 + 1).await;
        assert_eq!(w.live().await.unwrap().id, run.id, "waits for the live run");

        w.move_run(&run, RunState::Worked, RunPatch::default())
            .await;
        ended_with(&f, ORG, &run.id, RunState::Worked, T0 + 2).await;
        let follow_up = w.live().await.expect("one follow-up");
        assert_eq!(values(&follow_up), ["10.0.0.3"]);
        assert_eq!(
            run_context(&follow_up)["fired_at_us"],
            T0 + 1,
            "anchored at the join"
        );

        w.fire(&f, "case1", &["10.0.0.4"], T0 + 3, T0 + 3).await;
        w.move_run(&follow_up, RunState::Failed, RunPatch::default())
            .await;
        ended_with(&f, ORG, &follow_up.id, RunState::Failed, T0 + 4).await;
        assert!(
            w.live().await.is_none(),
            "a failed end leaves the retry to the sweep"
        );

        // A run that failed before planning is retried once more, then its entities are parked.
        let mut tries = Vec::new();
        for now in [T0 + 5, T0 + 6] {
            assert_eq!(sweep_org_with(&f, ORG, BATCH, now).await, 1);
            let retry = w.live().await.unwrap();
            tries.push(values(&retry));
            w.move_run(&retry, RunState::Failed, RunPatch::default())
                .await;
        }
        assert_eq!(tries, [vec!["10.0.0.3", "10.0.0.4"], vec!["10.0.0.4"]]);
        assert_eq!(sweep_org_with(&f, ORG, BATCH, T0 + 7).await, 0);

        // A person's worked run on the case acted on a new entity over another MCP.
        let mut listed = w.listed("case1").await;
        listed.push("10.0.0.5".into());
        let listed: Vec<&str> = listed.iter().map(String::as_str).collect();
        w.list("case1", &listed, T0 + 8).await;
        let mut context = json!({"candidate_entities": [{"kind": "ip", "value": "10.0.0.5"}]});
        context[standing::PLAN_TARGETS] =
            json!([{"kind": "ip", "value": "10.0.0.5", "state": "own"}]);
        let by_hand = NewRun {
            connection_ids: r#"["c9"]"#.into(),
            connection_names: r#"{"c9":"edge-firewall"}"#.into(),
            trigger_context: Some(context.to_string()),
            incident_id: Some("case1".into()),
            now_us: T0 + 8,
            ..new_run("by-hand")
        };
        let by_hand = autoresolve_runs::insert_with(&w.db, by_hand).await.unwrap();
        let planned = RunPatch {
            plan: Some("{}".into()),
            ..Default::default()
        };
        w.move_run(&by_hand, RunState::Worked, planned).await;
        assert_eq!(sweep_org_with(&f, ORG, BATCH, T0 + 9).await, 0);
    }

    #[tokio::test]
    async fn a_waiting_system_run_folds_a_quiet_burst_once() {
        let w = World::new().await;
        let starter = DbStarter(&w.db);
        let f = w.followup(&starter);
        w.open("case1", T0 - 100, "10.0.0.1").await;
        w.fire(&f, "case1", &[], T0, T0).await;
        let run = w.live().await.unwrap();
        let waiting = RunPatch {
            approval_deadline_us: Some(Some(T0 * 2)),
            ..Default::default()
        };
        w.move_run(&run, RunState::WaitingApproval, waiting.clone())
            .await;

        w.fire(&f, "case1", &["10.0.0.2"], T0 + 1, T0 + 10_000_000)
            .await;
        assert_eq!(
            w.live().await.unwrap().state,
            "waiting_approval",
            "not quiet yet"
        );
        sweep_org_with(&f, ORG, BATCH, T0 + 1 + FOLD_QUIET_US).await;
        let folded = w.live().await.unwrap();
        assert_eq!(
            (folded.state.as_str(), folded.approval_deadline_us),
            ("investigating", None)
        );
        assert_eq!(values(&folded), ["10.0.0.1", "10.0.0.2"]);
        assert_eq!(run_context(&folded)["candidate_folds"], 1);
        assert_eq!(
            *w.turns.notes.lock().unwrap(),
            [None],
            "a fold adds no note"
        );

        // (requester, trigger kind, folds so far): at the cap, then a person's run of the flow
        let refused = [
            ("system", "alert", MAX_FOLDS),
            ("rita@example.com", "person", 0),
        ];
        for (i, (requester, kind, folds)) in refused.into_iter().enumerate() {
            let run = w.live().await.unwrap();
            let mut context = run_context(&run);
            context["candidate_folds"] = folds.into();
            let mut row: infra::table::entity::autoresolve_runs::ActiveModel = run.clone().into();
            row.requester = Set(requester.into());
            row.trigger_kind = Set(kind.into());
            row.trigger_context = Set(Some(context.to_string()));
            row.update(&w.db).await.unwrap();
            let run = w.live().await.unwrap();
            if run.state != "waiting_approval" {
                w.move_run(&run, RunState::WaitingApproval, waiting.clone())
                    .await;
            }
            let ip = format!("10.0.1.{i}");
            w.fire(&f, "case1", &[&ip], T0 + 2, T0 + 2 + FOLD_QUIET_US)
                .await;
            let after = w.live().await.unwrap();
            assert_eq!(after.state, "waiting_approval", "{requester} {folds}");
        }
        assert_eq!(*w.turns.planned.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn runs_take_the_oldest_case_first_and_cap_at_fifty() {
        let w = World::new().await;
        let starter = DbStarter(&w.db);
        let f = w.followup(&starter);
        // 1 key, 25 listed, then 25 the full list only notes on the timeline
        w.open("newer", T0, "10.0.2.0").await;
        let listed: Vec<String> = (1..=25).map(|i| format!("10.0.2.{i}")).collect();
        w.list(
            "newer",
            &listed.iter().map(String::as_str).collect::<Vec<_>>(),
            T0,
        )
        .await;
        let noted = (26..=50)
            .map(|i| JoinedEntity {
                kind: "ip".into(),
                value: format!("10.0.2.{i}"),
            })
            .collect();
        let events = vec![IncidentEvent {
            timestamp: T0,
            event_type: IncidentEventType::EntitiesJoined { entities: noted },
        }];
        infra::table::entity::incident_events::Model {
            org_id: ORG.into(),
            incident_id: "newer".into(),
            events: serde_json::to_value(events).unwrap(),
        }
        .into_active_model()
        .insert(&w.db)
        .await
        .unwrap();
        w.open("older", T0 - 10, "10.0.3.1").await;
        w.open("blocked", T0 - 20, "10.0.4.1").await;
        w.open("before the link", LINKED_AT - 1, "10.0.5.1").await;
        // A rename after the link moves updated_at, yet nothing fired into the case.
        let case = case_rows::Entity::find_by_id("before the link")
            .one(&w.db)
            .await;
        let mut edited = case.unwrap().unwrap().into_active_model();
        edited.title = Set(Some("Renamed".into()));
        edited.updated_at = Set(T0);
        edited.update(&w.db).await.unwrap();
        let person = NewRun {
            incident_id: Some("blocked".into()),
            ..new_run("person-run")
        };
        autoresolve_runs::insert_with(&w.db, person).await.unwrap();
        let newest = open_cases(&f, ORG, ALERT, LINKED_AT, Some(2))
            .await
            .unwrap();
        assert_eq!(
            newest.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["older", "newer"],
            "a capped read keeps the cases fired into last"
        );

        autoresolve_triggers::pause_with(&w.db, ORG, "l1", "rita@example.com", T0)
            .await
            .unwrap();
        assert_eq!(sweep_org_with(&f, ORG, BATCH, T0 + 100).await, 0, "paused");
        autoresolve_triggers::resume_with(&w.db, ORG, "l1", "rita@example.com", T0)
            .await
            .unwrap();
        *w.alerts.0.lock().unwrap() = true;
        assert_eq!(
            sweep_org_with(&f, ORG, BATCH, T0 + 100).await,
            0,
            "alert off"
        );
        *w.alerts.0.lock().unwrap() = false;

        assert_eq!(sweep_org_with(&f, ORG, BATCH, T0 + 100).await, 1);
        let run = w.live().await.unwrap();
        assert_eq!(
            run.incident_id.as_deref(),
            Some("older"),
            "past the case fired into before the link and the held case"
        );
        w.move_run(&run, RunState::Worked, RunPatch::default())
            .await;
        ended_with(&f, ORG, &run.id, RunState::Worked, T0 + 101).await;
        let next = w.live().await.unwrap();
        let context = run_context(&next);
        assert_eq!(
            (next.incident_id.as_deref(), values(&next).len()),
            (Some("newer"), 50)
        );
        assert_eq!(context["candidate_entities_pending"], 1);

        // A firing written after the link with evidence from before it joins the old case while
        // the slot is busy; the run-end hook still takes it.
        w.fire(
            &f,
            "before the link",
            &["10.0.5.2"],
            LINKED_AT - 5,
            T0 + 101,
        )
        .await;
        assert_eq!(w.live().await.unwrap().id, next.id, "the slot is busy");
        w.move_run(&next, RunState::Worked, RunPatch::default())
            .await;
        ended_with(&f, ORG, &next.id, RunState::Worked, T0 + 102).await;
        let fired = w.live().await.unwrap();
        assert_eq!(
            fired.incident_id.as_deref(),
            Some("before the link"),
            "a firing after the link opens the old case to its runs"
        );
        assert_eq!(values(&fired), ["10.0.5.1", "10.0.5.2"]);

        // A firing whose node clock put its write time before the link still dispatches the case
        // it brought entities to.
        w.move_run(&fired, RunState::Worked, RunPatch::default())
            .await;
        w.open("as the link was made", LINKED_AT - 2, "10.0.6.1")
            .await;
        w.fire(
            &f,
            "as the link was made",
            &["10.0.6.2"],
            LINKED_AT - 1,
            LINKED_AT - 1,
        )
        .await;
        let skewed = w.live().await.unwrap();
        assert_eq!(skewed.incident_id.as_deref(), Some("as the link was made"));

        autoresolve_triggers::remove_with(&w.db, ORG, "f1", "l1")
            .await
            .unwrap();
        w.move_run(&skewed, RunState::Worked, RunPatch::default())
            .await;
        ended_with(&f, ORG, &skewed.id, RunState::Worked, T0 + 103).await;
        assert!(w.live().await.is_none(), "a removed link starts nothing");
    }

    #[tokio::test]
    async fn an_allowlisted_entity_is_left_out_and_noted_once() {
        let allowlists = Facts {
            listed: vec![
                ("10.0.0.2", "Partner egress"),
                ("10.0.0.8", "Scanners"),
                ("10.0.0.9", "Scanners"),
            ],
            ..Default::default()
        };
        let w = World {
            allowlists,
            ..World::new().await
        };
        let starter = DbStarter(&w.db);
        let f = w.followup(&starter);
        w.open("case2", T0 - 200, "10.0.0.8").await;
        w.fire(&f, "case2", &["10.0.0.9"], T0 - 150, T0 - 150).await;
        assert!(
            w.live().await.is_none(),
            "a case of allowlisted entities starts nothing"
        );

        w.open("case1", T0 - 100, "10.0.0.1").await;
        w.fire(&f, "case1", &["10.0.0.2"], T0, T0).await;
        let run = w
            .live()
            .await
            .expect("a run for the entity no allowlist holds");
        assert_eq!(values(&run), ["10.0.0.1"]);
        sweep_org_with(&f, ORG, BATCH, T0 + 1).await;

        async fn skips(db: &DatabaseConnection, case_id: &str) -> Vec<(Option<String>, usize)> {
            let events = incident_events::get_with(db, ORG, case_id).await.unwrap();
            let skips = events.into_iter().filter_map(|e| match e.event_type {
                IncidentEventType::AutoResolveEnded {
                    verdict,
                    entities,
                    allowlist,
                    ..
                } if verdict == SKIPPED => Some((allowlist, entities.len())),
                _ => None,
            });
            skips.collect()
        }
        assert_eq!(
            skips(&w.db, "case1").await,
            [(Some("Partner egress".into()), 1)]
        );
        assert_eq!(skips(&w.db, "case2").await, [(Some("Scanners".into()), 2)]);
    }

    #[tokio::test]
    async fn each_entity_owes_a_run_by_how_its_latest_run_left_it() {
        let db = memory_db().await;
        let template = autoresolve_runs::insert_with(&db, new_run("t"))
            .await
            .unwrap();
        let e: Item = ("ip".into(), "10.0.0.9".into());
        // (state, planned, case, started, ended), newest first; "closed" is the case-close decline.
        // A "person " prefix marks a person's run, whose plan acts on 10.0.0.9 unless " on <ip>";
        // " unread" marks a planning commit that could not store the plan's targets.
        let run = |(state, planned, case, started, ended): (&str, bool, &str, i64, i64)| {
            let person = state.strip_prefix("person ");
            let (state, acts_on) = match person {
                Some(s) => s.split_once(" on ").unwrap_or((s, "10.0.0.9")),
                None => (state, ""),
            };
            let (state, unread) = state
                .strip_suffix(" unread")
                .map_or((state, false), |s| (s, true));
            let mut context = json!({"candidate_entities": [{"kind": "ip", "value": "10.0.0.9"}]});
            let mut plan = planned.then(|| "{}".to_string());
            if person.is_some() {
                let given = context["candidate_entities"].as_array_mut().unwrap();
                given.push(json!({"kind": "ip", "value": "10.0.0.1"}));
                match unread {
                    true => context[standing::TARGETS_UNCHECKED] = true.into(),
                    false => {
                        context[standing::PLAN_TARGETS] =
                            json!([{"kind": "ip", "value": acts_on, "state": "own"}]);
                    }
                }
                let step = json!({"connection": "c1", "tool": "block", "kind": "change",
                    "arguments": {"ip": acts_on}, "refs": [], "reason": "", "tool_def_hash": ""});
                let option = json!({"title": "", "recommended": true, "tradeoffs": "", "reason": "",
                    "changes_production_directly": true, "steps": [step]});
                plan = Some(json!({"options": [option], "omitted_count": 0}).to_string());
            }
            RunRow {
                requester: match person {
                    Some(_) => template.requester.clone(),
                    None => SYSTEM_REQUESTER.into(),
                },
                state: if state == "closed" { "declined" } else { state }.into(),
                declined_by: (state == "closed").then(|| SYSTEM_REQUESTER.into()),
                plan,
                incident_id: Some(case.into()),
                created_at_us: started,
                ended_at_us: Some(ended),
                trigger_context: Some(context.to_string()),
                ..template.clone()
            }
        };
        let worked = ("worked", true, "C", 10, 30);
        let failed = ("failed", false, "C", 10, 30);
        // (name, runs, the case opened at, the entity is its key, evidence, owed)
        let rows = [
            ("never handled", vec![], 0, false, None, true),
            (
                "live",
                vec![("investigating", false, "C", 10, 30)],
                0,
                false,
                None,
                false,
            ),
            (
                "waits for analysis",
                vec![("waiting_analysis", false, "C", 10, 30)],
                0,
                false,
                None,
                false,
            ),
            (
                "declined stays parked",
                vec![("declined", true, "C", 10, 30)],
                0,
                false,
                Some(99),
                false,
            ),
            (
                "lapsed",
                vec![("lapsed", true, "C", 10, 30)],
                0,
                false,
                None,
                false,
            ),
            (
                "lapsed re-proposes on newer evidence",
                vec![("lapsed", true, "C", 10, 30)],
                0,
                false,
                Some(31),
                true,
            ),
            (
                "a closed case's decline re-proposes on newer evidence",
                vec![("closed", true, "C", 10, 30)],
                0,
                false,
                Some(31),
                true,
            ),
            ("look-back re-read", vec![worked], 0, false, Some(30), false),
            ("newer evidence", vec![worked], 0, false, Some(31), true),
            (
                "failed with a plan",
                vec![("failed", true, "C", 10, 30)],
                0,
                false,
                None,
                false,
            ),
            ("failed before planning", vec![failed], 0, false, None, true),
            ("failed twice", vec![failed, failed], 0, false, None, false),
            (
                "a success resets the attempts",
                vec![failed, worked, failed],
                0,
                false,
                None,
                true,
            ),
            (
                "moved while live",
                vec![("worked", true, "D", 10, 30)],
                20,
                true,
                None,
                true,
            ),
            (
                "moved after it ended",
                vec![("worked", true, "D", 10, 30)],
                40,
                true,
                None,
                false,
            ),
            (
                "listed, not key",
                vec![("worked", true, "D", 10, 30)],
                20,
                false,
                None,
                false,
            ),
            (
                "a person's run waiting on the case",
                vec![("person waiting_approval", true, "C", 10, 30), failed],
                0,
                false,
                None,
                false,
            ),
            (
                "a person's worked run on the case",
                vec![("person worked", true, "C", 10, 30)],
                0,
                false,
                None,
                false,
            ),
            (
                "a person's decline",
                vec![("person declined", true, "C", 10, 30)],
                0,
                false,
                None,
                true,
            ),
            (
                "a person's run on another case",
                vec![("person worked", true, "D", 10, 30)],
                0,
                false,
                None,
                true,
            ),
            (
                "a person's newer run outranks an older decline",
                vec![
                    ("person worked", true, "C", 40, 50),
                    ("declined", true, "C", 10, 30),
                ],
                0,
                false,
                Some(60),
                true,
            ),
            (
                "a person's plan acting on another of its entities",
                vec![("person waiting_approval on 10.0.0.1", true, "C", 10, 30)],
                0,
                false,
                None,
                true,
            ),
            (
                "a person's plan whose targets went unread holds what it names",
                vec![("person waiting_approval unread", true, "C", 10, 30)],
                0,
                false,
                None,
                false,
            ),
            (
                "a person's plan whose targets went unread naming another of its entities",
                vec![(
                    "person waiting_approval unread on 10.0.0.1",
                    true,
                    "C",
                    10,
                    30,
                )],
                0,
                false,
                None,
                true,
            ),
            (
                "a person's lapsed plan",
                vec![("person lapsed", true, "C", 10, 30)],
                0,
                false,
                None,
                true,
            ),
            (
                "a person's run that failed after planning",
                vec![("person failed", true, "C", 10, 30)],
                0,
                false,
                None,
                true,
            ),
        ];
        for (name, runs, opened_at_us, key, evidence, owed) in rows {
            let runs: Vec<RunRow> = runs.into_iter().map(run).collect();
            let inbox = Inbox {
                case_id: "C".into(),
                opened_at_us,
                items: vec![e.clone()],
                keys: if key {
                    HashSet::from([e.clone()])
                } else {
                    HashSet::new()
                },
                newest_join_us: 0,
            };
            let brought: Vec<(Item, i64)> =
                evidence.map(|at| (e.clone(), at)).into_iter().collect();
            let pending = Ledger::of(&runs).pending(&inbox, &brought);
            assert_eq!(!pending.is_empty(), owed, "{name}");
        }
    }
}
