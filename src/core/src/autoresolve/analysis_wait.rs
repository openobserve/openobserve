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

//! A run whose firing opened an incident waits for that incident's analysis. It starts with the
//! result when the analysis completes, and without one when it fails, is cancelled or never ends.

use config::meta::{
    alerts::{incidents::IncidentStatus, rca_runs::RunState as AnalysisRunState},
    autoresolve::{RunState, TriggerKind},
};
use infra::table::{
    alert_incidents, alerts, autoresolve as saved_table,
    autoresolve_runs::{self, RunPatch},
    autoresolve_triggers,
    entity::{autoresolve_runs::Model as RunRow, autoresolve_triggers::Model as TriggerRow},
    rca_runs,
};
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
use sea_orm::{ConnectionTrait, DatabaseConnection};
use serde_json::{Value, json};

use super::{
    AutoResolveError, Gate, LiveTurns, TurnLauncher, after_transition, autoresolve_on,
    fail_unstarted, incident::probable_cause, transition_with, turn_deadline_us,
};

/// Why a waiting run ended once AutoResolve was turned off.
const TURNED_OFF: &str = "AutoResolve was turned off before this run started.";
/// Why a run ended whose wait ran out while AutoResolve could not start it.
const NOT_READY: &str = "AutoResolve was unavailable when this run was due to start.";
/// Why a waiting run ended once what it would have worked for was gone.
const ALERT_DELETED: &str = "Its alert was deleted before this run started.";
const ALERT_OFF: &str = "Its alert was switched off before this run started.";
const INCIDENT_RESOLVED: &str = "Its incident was resolved before this run started.";
/// Why a waiting run ended once its link, or its AutoResolve, no longer started it.
pub(crate) const LINK_PAUSED: &str = "Its alert link was paused before this run started.";
pub(crate) const LINK_REMOVED: &str = "Its alert link was removed before this run started.";
pub(crate) const AUTORESOLVE_DELETED: &str = "Its AutoResolve was deleted before this run started.";
// Waiting runs read per query; the sweep pages through every one of them.
const SWEEP_BATCH: u64 = 200;
/// The longest cause the Slack card quotes.
const QUOTED_CAUSE_CHARS: usize = 300;

/// What a completed analysis hands the run's planning turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Analysis {
    pub run_id: String,
    pub probable_cause: Option<String>,
    pub report: Option<String>,
}

/// Where the analysis a run waits for stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AnalysisState {
    /// Running, or waiting for a person's answer.
    Live,
    /// `Some` only for an analysis that completed; `None` also for one that is gone.
    Ended(Option<Analysis>),
}

/// Reads the incident analysis a run waits for, and whether the run is still wanted; tests pass
/// a fake.
#[async_trait::async_trait]
pub(crate) trait AnalysisSource: Send + Sync {
    async fn state(&self, org: &str, analysis_run_id: &str) -> anyhow::Result<AnalysisState>;

    /// Why a waiting run must not start any more: its alert is deleted or switched off, or its
    /// incident is resolved. `None` while it is still wanted.
    async fn overtaken(&self, run: &RunRow) -> anyhow::Result<Option<&'static str>>;
}

/// The production [AnalysisSource].
pub(crate) struct LiveAnalysis;

#[async_trait::async_trait]
impl AnalysisSource for LiveAnalysis {
    // The primary: the hook reads right after the write that ended the analysis.
    async fn state(&self, org: &str, analysis_run_id: &str) -> anyhow::Result<AnalysisState> {
        let Some(run) = rca_runs::get_rw(org, analysis_run_id).await? else {
            return Ok(AnalysisState::Ended(None));
        };
        let state = rca_runs::to_item(&run).state;
        let analysis = Analysis {
            probable_cause: run.result.as_deref().and_then(probable_cause),
            report: run.report,
            run_id: run.run_id,
        };
        Ok(state_of(state, analysis))
    }

    async fn overtaken(&self, run: &RunRow) -> anyhow::Result<Option<&'static str>> {
        if let Some(alert_id) = &run.alert_id {
            let db = infra::db::get_orm_client_ro().await;
            let alerts = alerts::link_rows_by_ids(db, &run.org, &[alert_id.as_str()]).await?;
            match alerts.first() {
                None => return Ok(Some(ALERT_DELETED)),
                Some(alert) if !alert.enabled => return Ok(Some(ALERT_OFF)),
                Some(_) => {}
            }
        }
        let Some(incident_id) = &run.incident_id else {
            return Ok(None);
        };
        let incident = alert_incidents::get_rw(&run.org, incident_id).await?;
        let resolved = IncidentStatus::Resolved.to_string();
        let resolved = incident.is_some_and(|i| i.status == resolved);
        Ok(resolved.then_some(INCIDENT_RESOLVED))
    }
}

/// What the sweep, or the end of an analysis, did with one waiting run.
#[derive(Debug, PartialEq, Eq)]
enum Swept {
    Started,
    Ended,
    Waits,
}

/// Starts, in the background, the run that waits for this analysis, now that it ended; never
/// fails or waits on the analysis path. With AutoResolve off, the sweep ends that run instead.
pub fn on_analysis_ended(org: &str, analysis_run_id: &str) {
    if !autoresolve_on() {
        return;
    }
    let (org, analysis_run_id) = (org.to_string(), analysis_run_id.to_string());
    tokio::spawn(async move {
        let db = infra::db::get_orm_client_rw().await;
        let region = crate::downtimes::notify::this_region();
        let analyses = &LiveAnalysis;
        start_for_analysis_with(db, &LiveTurns, analyses, &org, &region, &analysis_run_id).await;
    });
}

/// The analysis that the run of a firing that opened `incident_id` waits for: the one the
/// incident started before the firing reached AutoResolve. `None` when it has none.
pub(crate) async fn awaited(org: &str, incident_id: Option<&str>) -> Option<String> {
    let incident_id = incident_id?;
    match alert_incidents::get_rw(org, incident_id).await {
        Ok(incident) => incident.and_then(|i| awaited_of(i.security_case, i.rca_run_id)),
        Err(e) => {
            log::warn!("[autoresolve] {org}: incident {incident_id} not read, so no wait: {e}");
            None
        }
    }
}

/// Starts `region`'s run that waits for this analysis once the analysis has ended; whether one
/// started.
pub(crate) async fn start_for_analysis_with(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    analyses: &dyn AnalysisSource,
    org: &str,
    region: &str,
    analysis_run_id: &str,
) -> bool {
    let waiting = autoresolve_runs::waiting_for_analysis_with(db, org, region, analysis_run_id);
    match waiting.await {
        Ok(Some(run)) => start_if_ended(db, turns, analyses, &run).await,
        Ok(None) => false,
        Err(e) => {
            log::warn!(
                "[autoresolve] {org}: run waiting on analysis {analysis_run_id} not read: {e}"
            );
            false
        }
    }
}

/// Starts the waiting `run` if its analysis has ended. While the analysis is live the run is
/// ended if nothing wants it any more, which a pause that raced the firing could not do.
pub(crate) async fn start_if_ended(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    analyses: &dyn AnalysisSource,
    run: &RunRow,
) -> bool {
    match analysis_of(analyses, run).await {
        Ok(AnalysisState::Ended(analysis)) => {
            start_or_end(db, turns, analyses, run, analysis).await == Swept::Started
        }
        Ok(AnalysisState::Live) => {
            end_if_overtaken(db, analyses, run).await;
            false
        }
        Err(e) => {
            log::warn!("[autoresolve] analysis behind run {} not read: {e}", run.id);
            false
        }
    }
}

/// What a tick does with the waiting runs under `gate`: how many it started and how many it
/// ended.
pub(crate) async fn sweep(gate: Gate, now_us: i64) -> (u64, u64) {
    let db = infra::db::get_orm_client_rw().await;
    let region = crate::downtimes::notify::this_region();
    let longest_us = longest_wait_us(
        get_o2_config().incidents.rca_timeout_secs,
        get_o2_config().incidents.rca_answer_wait_minutes,
    );
    let (turns, analyses) = (&LiveTurns, &LiveAnalysis);
    sweep_gated_with(db, turns, analyses, &region, gate, longest_us, now_us).await
}

/// Only the flag ends every waiting run: a licence or key that is missing may come back, so
/// until then a run waits out `longest_us` and ends only after it.
pub(crate) async fn sweep_gated_with(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    analyses: &dyn AnalysisSource,
    region: &str,
    gate: Gate,
    longest_us: i64,
    now_us: i64,
) -> (u64, u64) {
    match gate {
        Gate::Open => sweep_with(db, turns, analyses, region, longest_us, now_us).await,
        Gate::TurnedOff => (0, end_all_waiting_with(db, region, now_us).await),
        Gate::NotReady => {
            let overdue = |run: &RunRow| now_us.saturating_sub(run.created_at_us) > longest_us;
            (
                0,
                end_waiting_where(db, region, NOT_READY, now_us, overdue).await,
            )
        }
    }
}

/// Starts `region`'s waiting runs whose analysis ended unseen or ran past `longest_us`, and ends
/// the ones no longer wanted; returns how many started and how many ended.
pub(crate) async fn sweep_with(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    analyses: &dyn AnalysisSource,
    region: &str,
    longest_us: i64,
    now_us: i64,
) -> (u64, u64) {
    let (mut started, mut ended) = (0, 0);
    let mut last: Option<RunRow> = None;
    while let Some(page) = waiting_page(db, region, last.as_ref()).await {
        for run in &page {
            let waited_us = now_us.saturating_sub(run.created_at_us);
            match start_if_over(db, turns, analyses, run, waited_us > longest_us).await {
                Swept::Started => started += 1,
                Swept::Ended => ended += 1,
                Swept::Waits => {}
            }
        }
        last = full_page_last(page);
        if last.is_none() {
            break;
        }
    }
    (started, ended)
}

/// Ends every waiting run of `region` as failed, because AutoResolve is off; returns how many.
pub(crate) async fn end_all_waiting_with(
    db: &DatabaseConnection,
    region: &str,
    now_us: i64,
) -> u64 {
    end_waiting_where(db, region, TURNED_OFF, now_us, |_| true).await
}

/// Ends as failed, with `reason`, the waiting runs of `region` that `ends` picks; returns how
/// many.
async fn end_waiting_where(
    db: &DatabaseConnection,
    region: &str,
    reason: &str,
    now_us: i64,
    ends: impl Fn(&RunRow) -> bool,
) -> u64 {
    let mut ended = 0;
    let mut last: Option<RunRow> = None;
    while let Some(page) = waiting_page(db, region, last.as_ref()).await {
        for run in page.iter().filter(|run| ends(run)) {
            match end_waiting_with(db, run, reason, now_us).await {
                Ok(true) => {
                    after_transition(&run.org, &run.id, RunState::Failed).await;
                    ended += 1;
                }
                Ok(false) => {}
                Err(e) => log::warn!("[autoresolve] run {} could not be ended: {e}", run.id),
            }
        }
        last = full_page_last(page);
        if last.is_none() {
            break;
        }
    }
    ended
}

/// Ends, in the background, the runs this alert started that still wait for an analysis, now
/// that the alert is switched off or deleted. The sweep ends any run this misses.
pub fn on_alert_stopped(org: &str, alert_id: &str, deleted: bool) {
    if !autoresolve_on() {
        return;
    }
    let (org, alert_id) = (org.to_string(), alert_id.to_string());
    let reason = if deleted { ALERT_DELETED } else { ALERT_OFF };
    tokio::spawn(async move {
        let db = infra::db::get_orm_client_rw().await;
        end_alert_wait_with(db, &org, &alert_id, reason).await;
    });
}

/// Ends as failed, with `reason`, every run `alert_id` started that still waits for its
/// analysis; returns how many ended.
pub(crate) async fn end_alert_wait_with(
    db: &DatabaseConnection,
    org: &str,
    alert_id: &str,
    reason: &str,
) -> u64 {
    let waiting = match autoresolve_runs::waiting_for_alert_with(db, org, alert_id).await {
        Ok(waiting) => waiting,
        Err(e) => {
            log::warn!("[autoresolve] {org}: runs waiting on alert {alert_id} not read: {e}");
            return 0;
        }
    };
    let mut ended = 0;
    for run in &waiting {
        if end_now(db, run, reason).await {
            ended += 1;
        }
    }
    ended
}

/// Ends as failed, with `reason`, the run that `link`'s alert started and that still waits for its
/// analysis; the run's id when one ended, for [after_transition] once the caller commits.
pub(crate) async fn end_link_wait_with<C: ConnectionTrait>(
    conn: &C,
    link: &TriggerRow,
    reason: &str,
    now_us: i64,
) -> Result<Option<String>, AutoResolveError> {
    if link.kind != TriggerKind::Alert.as_str() {
        return Ok(None);
    }
    let (org, flow, alert) = (&link.org, &link.autoresolve_id, link.alert_id.as_str());
    let live = autoresolve_runs::live_for_alert_with(conn, org, flow, Some(alert)).await?;
    let Some(run) = live.filter(|run| run.state == RunState::WaitingAnalysis.as_str()) else {
        return Ok(None);
    };
    let ended = end_waiting_with(conn, &run, reason, now_us).await?;
    Ok(ended.then_some(run.id))
}

/// Ends as failed, with `reason`, every run of this AutoResolve that still waits for its
/// analysis, whichever alert started it; the ids of the runs that ended, for [after_transition].
pub(crate) async fn end_autoresolve_wait_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
    reason: &str,
    now_us: i64,
) -> Result<Vec<String>, AutoResolveError> {
    let live = autoresolve_runs::live_for_autoresolve_with(conn, org, autoresolve_id).await?;
    let mut ended = Vec::new();
    for run in live {
        let waits = run.state == RunState::WaitingAnalysis.as_str();
        if waits && end_waiting_with(conn, &run, reason, now_us).await? {
            ended.push(run.id);
        }
    }
    Ok(ended)
}

/// The cause the incident analysis found, from a run's trigger context, short enough to quote
/// on the Slack card.
pub(crate) fn quoted_cause(trigger_context: Option<&str>) -> Option<String> {
    let context: Value = serde_json::from_str(trigger_context?).ok()?;
    let cause = context
        .pointer("/analysis/probable_cause")?
        .as_str()?
        .trim();
    if cause.is_empty() {
        return None;
    }
    let mut quoted: String = cause.chars().take(QUOTED_CAUSE_CHARS).collect();
    if quoted.len() < cause.len() {
        quoted.push('…');
    }
    Some(quoted)
}

/// One page of `region`'s waiting runs after `last`; `None` when it cannot be read.
async fn waiting_page(
    db: &DatabaseConnection,
    region: &str,
    last: Option<&RunRow>,
) -> Option<Vec<RunRow>> {
    match autoresolve_runs::list_waiting_analysis_with(db, region, last, SWEEP_BATCH).await {
        Ok(page) => Some(page),
        Err(e) => {
            log::error!("[autoresolve] sweep could not list the runs waiting for an analysis: {e}");
            None
        }
    }
}

/// The run the next page starts after; `None` once a short page shows nothing is left.
fn full_page_last(page: Vec<RunRow>) -> Option<RunRow> {
    match page.len() as u64 == SWEEP_BATCH {
        true => page.into_iter().last(),
        false => None,
    }
}

/// Starts the waiting `run` when its analysis ended, or without the analysis once `overdue`;
/// while it still waits, ends it when it is no longer wanted.
async fn start_if_over(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    analyses: &dyn AnalysisSource,
    run: &RunRow,
    overdue: bool,
) -> Swept {
    // An analysis that cannot be read still releases the run once it is overdue.
    let analysis = analysis_of(analyses, run).await.unwrap_or_else(|e| {
        log::warn!("[autoresolve] analysis behind run {} not read: {e}", run.id);
        AnalysisState::Live
    });
    let result = match analysis {
        AnalysisState::Ended(result) => result,
        AnalysisState::Live if overdue => None,
        AnalysisState::Live => {
            return match end_if_overtaken(db, analyses, run).await {
                true => Swept::Ended,
                false => Swept::Waits,
            };
        }
    };
    start_or_end(db, turns, analyses, run, result).await
}

/// Starts the waiting `run`, unless its alert or incident no longer wants it: then it ends.
async fn start_or_end(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    analyses: &dyn AnalysisSource,
    run: &RunRow,
    analysis: Option<Analysis>,
) -> Swept {
    if end_if_overtaken(db, analyses, run).await {
        return Swept::Ended;
    }
    match start_with(db, turns, run, analysis).await {
        true => Swept::Started,
        false => Swept::Waits,
    }
}

/// Ends the waiting `run` as failed when its alert is deleted or switched off, its incident is
/// resolved, or its link or AutoResolve is gone; whether it ended. Unreadable facts end nothing.
async fn end_if_overtaken(
    db: &DatabaseConnection,
    analyses: &dyn AnalysisSource,
    run: &RunRow,
) -> bool {
    // The alert first: deleting it takes its links with it, and the run should say the alert.
    let reason = match analyses.overtaken(run).await {
        Ok(None) => unlinked_with(db, run).await.map_err(anyhow::Error::from),
        known => known,
    };
    match reason {
        Ok(Some(reason)) => end_now(db, run, reason).await,
        Ok(None) => false,
        Err(e) => {
            log::warn!(
                "[autoresolve] what run {} waits for was not read: {e}",
                run.id
            );
            false
        }
    }
}

/// Why a run an alert's firing parked must not start: its AutoResolve was deleted, or its link
/// to that alert was removed or paused, before the row the pause would have ended existed.
async fn unlinked_with<C: ConnectionTrait>(
    conn: &C,
    run: &RunRow,
) -> Result<Option<&'static str>, infra::errors::Error> {
    let (Some(flow_id), Some(alert_id)) = (&run.autoresolve_id, &run.alert_id) else {
        return Ok(None);
    };
    if saved_table::get_with(conn, &run.org, flow_id)
        .await?
        .is_none()
    {
        return Ok(Some(AUTORESOLVE_DELETED));
    }
    let of_flow = std::slice::from_ref(flow_id);
    let links = autoresolve_triggers::list_for_autoresolves_with(conn, &run.org, of_flow).await?;
    let link = links
        .iter()
        .find(|l| l.alert_id == *alert_id && l.kind == TriggerKind::Alert.as_str());
    Ok(match link {
        None => Some(LINK_REMOVED),
        Some(link) if !link.enabled => Some(LINK_PAUSED),
        Some(_) => None,
    })
}

/// Ends the waiting `run` as failed with `reason`, outside any transaction; whether it ended.
async fn end_now(db: &DatabaseConnection, run: &RunRow, reason: &str) -> bool {
    let now_us = config::utils::time::now_micros();
    match end_waiting_with(db, run, reason, now_us).await {
        Ok(true) => {
            after_transition(&run.org, &run.id, RunState::Failed).await;
            true
        }
        Ok(false) => false,
        Err(e) => {
            log::warn!("[autoresolve] run {} could not be ended: {e}", run.id);
            false
        }
    }
}

async fn analysis_of(analyses: &dyn AnalysisSource, run: &RunRow) -> anyhow::Result<AnalysisState> {
    match &run.analysis_run_id {
        Some(id) => analyses.state(&run.org, id).await,
        // A row written before runs recorded their analysis has nothing to wait for.
        None => Ok(AnalysisState::Ended(None)),
    }
}

/// Moves `run` out of waiting and launches its planning turn. The move is conditional, so of
/// two callers, on this node or another, only one launches.
async fn start_with(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    run: &RunRow,
    analysis: Option<Analysis>,
) -> bool {
    let now_us = config::utils::time::now_micros();
    let patch = RunPatch {
        trigger_context: analysis.map(|a| with_analysis(run.trigger_context.as_deref(), a)),
        turn_deadline_us: Some(Some(turn_deadline_us(now_us))),
        turn_started_at_us: Some(Some(now_us)),
        updated_at_us: now_us,
        ..Default::default()
    };
    let (from, to) = ([RunState::WaitingAnalysis], RunState::Investigating);
    let started = match transition_with(db, &run.org, &run.id, &from, to, patch).await {
        Ok(true) => autoresolve_runs::get_with(db, &run.org, &run.id).await,
        Ok(false) => return false,
        Err(e) => {
            log::warn!("[autoresolve] run {} could not stop waiting: {e}", run.id);
            return false;
        }
    };
    let started = match started {
        Ok(Some(started)) => started,
        Ok(None) => return false,
        Err(e) => {
            log::warn!(
                "[autoresolve] run {} not read after it started: {e}",
                run.id
            );
            return false;
        }
    };
    if let Err(e) = turns.first_planning(&started).await {
        fail_unstarted(&started, &e).await;
        return false;
    }
    log::info!(
        "[autoresolve] {}: run {} stopped waiting for its incident's analysis and started",
        run.org,
        run.id
    );
    true
}

/// Moves a waiting `run` to failed with `reason`; whether it moved.
async fn end_waiting_with<C: ConnectionTrait>(
    conn: &C,
    run: &RunRow,
    reason: &str,
    now_us: i64,
) -> Result<bool, AutoResolveError> {
    let patch = RunPatch {
        error: Some(Some(reason.to_string())),
        updated_at_us: now_us,
        ..Default::default()
    };
    let (from, to) = ([RunState::WaitingAnalysis], RunState::Failed);
    transition_with(conn, &run.org, &run.id, &from, to, patch).await
}

/// The firing's context with the analysis under `analysis`, where the planning turn reads it.
fn with_analysis(context: Option<&str>, analysis: Analysis) -> String {
    let mut context = context
        .and_then(|c| serde_json::from_str::<Value>(c).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    context["analysis"] = json!({
        "run_id": analysis.run_id,
        "probable_cause": analysis.probable_cause,
        "report": analysis.report,
    });
    context.to_string()
}

/// The longest an analysis runs: a turn, the wait for a person's answer, and the final turn
/// that follows an unanswered question.
fn longest_wait_us(turn_secs: u64, answer_minutes: u64) -> i64 {
    let secs = turn_secs
        .saturating_mul(2)
        .saturating_add(answer_minutes.saturating_mul(60));
    i64::try_from(secs.saturating_mul(1_000_000)).unwrap_or(i64::MAX)
}

/// Where an analysis in `state` stands; only a completed one hands its result on.
fn state_of(state: AnalysisRunState, analysis: Analysis) -> AnalysisState {
    if state.is_live() {
        return AnalysisState::Live;
    }
    AnalysisState::Ended((state == AnalysisRunState::Completed).then_some(analysis))
}

/// A security case's run never waits: blocking the entities it names needs no root cause.
fn awaited_of(security_case: bool, rca_run_id: Option<String>) -> Option<String> {
    rca_run_id.filter(|_| !security_case)
}

#[cfg(test)]
mod tests {
    use infra::table::autoresolve_runs::NewRun;

    use super::*;
    use crate::autoresolve::test_support::{
        Analyses, ORG, RecordingTurns, completed, memory_db, new_run,
    };

    const INCIDENT: &str = "incident-1";
    const ANALYSIS: &str = "rca-1";
    const REGION: &str = "r1";
    const FIRED: i64 = 1_000;
    const LONGEST: i64 = 10_000;

    /// `id`, started by an alert firing at [FIRED] that opened [INCIDENT], waiting for
    /// [ANALYSIS].
    async fn parked(db: &DatabaseConnection, id: &str) -> RunRow {
        let fired = json!({"subject_type": "alert", "alert_name": "Checkout errors"});
        let run = NewRun {
            autoresolve_id: Some("f1".into()),
            trigger_kind: TriggerKind::Alert,
            trigger_context: Some(fired.to_string()),
            incident_id: Some(INCIDENT.into()),
            analysis_run_id: Some(ANALYSIS.into()),
            now_us: FIRED,
            ..new_run(id)
        };
        autoresolve_runs::insert_with(db, run).await.unwrap()
    }

    async fn read(db: &DatabaseConnection, id: &str) -> (String, Value) {
        let run = autoresolve_runs::get_with(db, ORG, id).await;
        let run = run.unwrap().unwrap();
        let context = serde_json::from_str(run.trigger_context.as_deref().unwrap()).unwrap();
        (run.state, context)
    }

    #[tokio::test]
    async fn every_end_of_its_own_analysis_starts_the_waiting_run_once() {
        let failed = || AnalysisState::Ended(None);
        let cases = [
            ("completed", completed(ANALYSIS), true),
            ("failed, timed out or cancelled", failed(), false),
        ];
        for (case, ended, with_result) in cases {
            let db = memory_db().await;
            let (turns, analyses) = (RecordingTurns::default(), Analyses::default());
            analyses.set(ANALYSIS, AnalysisState::Live);
            parked(&db, "r1").await;
            let hook = |id| start_for_analysis_with(&db, &turns, &analyses, ORG, REGION, id);

            assert!(!hook(ANALYSIS).await, "{case}: the analysis still runs");
            analyses.set("rca-2", completed("rca-2"));
            assert!(!hook("rca-2").await, "{case}: a re-analysis takes no place");
            assert_eq!(read(&db, "r1").await.0, "waiting_analysis", "{case}");
            analyses.set(ANALYSIS, ended);
            assert!(hook(ANALYSIS).await, "{case}");
            let (state, context) = read(&db, "r1").await;
            assert_eq!(state, "investigating", "{case}");
            assert_eq!(context["alert_name"], "Checkout errors", "{case}");
            let cause = context.pointer("/analysis/probable_cause");
            let found = json!("The payments pods ran out of memory");
            assert_eq!(cause, with_result.then_some(&found), "{case}");
            assert_eq!(context.get("analysis").is_some(), with_result, "{case}");

            assert!(
                !hook(ANALYSIS).await,
                "{case}: a second end starts no second run"
            );
            assert_eq!(*turns.planned.lock().unwrap(), 1, "{case}");
        }
    }

    #[tokio::test]
    async fn two_nodes_that_see_the_analysis_end_start_one_run() {
        let db = memory_db().await;
        let turns = RecordingTurns::default();
        let read_by_both = parked(&db, "r1").await;

        assert!(start_with(&db, &turns, &read_by_both, None).await);
        assert!(!start_with(&db, &turns, &read_by_both, None).await);
        assert_eq!(*turns.planned.lock().unwrap(), 1);
        let started = autoresolve_runs::get_with(&db, ORG, "r1").await;
        let started = started.unwrap().unwrap();
        assert!(started.turn_deadline_us.is_some() && started.turn_started_at_us.is_some());
    }

    #[tokio::test]
    async fn the_sweep_starts_a_run_whose_analysis_ended_unseen_or_never_ends() {
        use AnalysisState::Live;
        let cases = [
            (
                "ended with no hook",
                Some(completed(ANALYSIS)),
                FIRED + 1,
                true,
            ),
            ("gone", None, FIRED + 1, true),
            ("still running", Some(Live), FIRED + LONGEST, false),
            ("ran past its limit", Some(Live), FIRED + LONGEST + 1, true),
        ];
        for (case, state, now, starts) in cases {
            let db = memory_db().await;
            let (turns, analyses) = (RecordingTurns::default(), Analyses::default());
            if let Some(state) = state {
                analyses.set(ANALYSIS, state);
            }
            parked(&db, "r1").await;

            let elsewhere = sweep_with(&db, &turns, &analyses, "r2", LONGEST, now).await;
            assert_eq!(elsewhere, (0, 0), "{case}: another region's run");
            let started = sweep_with(&db, &turns, &analyses, REGION, LONGEST, now).await;
            assert_eq!(started, (u64::from(starts), 0), "{case}");
            let again = sweep_with(&db, &turns, &analyses, REGION, LONGEST, now).await;
            assert_eq!(again, (0, 0), "{case}: a second scheduler node");
            let planned = *turns.planned.lock().unwrap();
            assert_eq!(planned, usize::from(starts), "{case}");
            let want = if starts {
                "investigating"
            } else {
                "waiting_analysis"
            };
            assert_eq!(read(&db, "r1").await.0, want, "{case}");
        }
    }

    #[tokio::test]
    async fn a_waiting_run_ends_when_its_alert_or_incident_no_longer_wants_it() {
        let moments = [
            ("while the analysis runs", AnalysisState::Live, false),
            (
                "the sweep sees the analysis ended",
                completed(ANALYSIS),
                false,
            ),
            ("the analysis ends", completed(ANALYSIS), true),
        ];
        for reason in [ALERT_DELETED, ALERT_OFF, INCIDENT_RESOLVED] {
            for (moment, analysis, by_hook) in moments.clone() {
                let db = memory_db().await;
                let (turns, analyses) = (RecordingTurns::default(), Analyses::default());
                analyses.set(ANALYSIS, analysis);
                analyses.overtake(reason);
                parked(&db, "r1").await;
                let sweep = || sweep_with(&db, &turns, &analyses, REGION, LONGEST, FIRED + 1);

                if by_hook {
                    let hook =
                        start_for_analysis_with(&db, &turns, &analyses, ORG, REGION, ANALYSIS);
                    assert!(!hook.await, "{reason} {moment}");
                } else {
                    assert_eq!(sweep().await, (0, 1), "{reason} {moment}");
                }

                let run = autoresolve_runs::get_with(&db, ORG, "r1").await;
                let run = run.unwrap().unwrap();
                let ended = (run.state.as_str(), run.error.as_deref());
                assert_eq!(ended, ("failed", Some(reason)), "{moment}");
                assert_eq!(*turns.planned.lock().unwrap(), 0, "{reason} {moment}");
                assert_eq!(sweep().await, (0, 0), "{reason} {moment}: a second node");
            }
        }
    }

    #[tokio::test]
    async fn with_autoresolve_off_every_waiting_run_ends_as_failed() {
        let db = memory_db().await;
        parked(&db, "r1").await;

        assert_eq!(
            end_all_waiting_with(&db, "r2", 5).await,
            0,
            "another region's run"
        );
        assert_eq!(end_all_waiting_with(&db, REGION, 5).await, 1);
        assert_eq!(
            end_all_waiting_with(&db, REGION, 6).await,
            0,
            "a second node"
        );
        let run = autoresolve_runs::get_with(&db, ORG, "r1").await;
        let run = run.unwrap().unwrap();
        assert_eq!(
            (run.state.as_str(), run.error.as_deref(), run.ended_at_us),
            ("failed", Some(TURNED_OFF), Some(5))
        );
    }

    #[tokio::test]
    async fn only_the_flag_ends_a_run_that_still_waits_inside_its_wait() {
        let (turns, analyses) = (RecordingTurns::default(), Analyses::default());
        let state_after = |gate: Gate, now_us: i64| {
            let (turns, analyses) = (&turns, &analyses);
            async move {
                let db = memory_db().await;
                analyses.set(ANALYSIS, AnalysisState::Live);
                parked(&db, "r1").await;
                let swept =
                    sweep_gated_with(&db, turns, analyses, REGION, gate, LONGEST, now_us).await;
                let run = autoresolve_runs::get_with(&db, ORG, "r1").await;
                let run = run.unwrap().unwrap();
                (swept, run.state, run.error)
            }
        };
        let waits = ((0, 0), "waiting_analysis".to_string(), None);
        let failed = |reason: &str| ((0, 1), "failed".to_string(), Some(reason.to_string()));
        let (inside, past) = (FIRED + 1, FIRED + LONGEST + 1);

        assert_eq!(state_after(Gate::NotReady, inside).await, waits);
        assert_eq!(state_after(Gate::Open, inside).await, waits);
        assert_eq!(
            state_after(Gate::TurnedOff, inside).await,
            failed(TURNED_OFF)
        );
        assert_eq!(state_after(Gate::NotReady, past).await, failed(NOT_READY));
        assert_eq!(
            *turns.planned.lock().unwrap(),
            0,
            "a closed gate starts no run"
        );
    }

    #[tokio::test]
    async fn an_alert_switched_off_or_deleted_ends_only_the_runs_it_left_waiting() {
        for reason in [ALERT_OFF, ALERT_DELETED] {
            let db = memory_db().await;
            // One AutoResolve waits for two alerts at once; another waits for the first alert.
            let waits = [("r1", "f1", "a1"), ("r2", "f2", "a1"), ("r3", "f1", "a2")];
            for (id, flow, alert) in waits {
                let run = NewRun {
                    autoresolve_id: Some(flow.into()),
                    alert_id: Some(alert.into()),
                    analysis_run_id: Some(format!("rca-{id}")),
                    ..new_run(id)
                };
                autoresolve_runs::insert_with(&db, run).await.unwrap();
            }

            assert_eq!(end_alert_wait_with(&db, ORG, "a1", reason).await, 2);
            assert_eq!(
                end_alert_wait_with(&db, ORG, "a1", reason).await,
                0,
                "a second time"
            );

            let mut ended = Vec::new();
            for (id, ..) in waits {
                let run = autoresolve_runs::get_with(&db, ORG, id).await;
                let run = run.unwrap().unwrap();
                ended.push((run.state, run.error));
            }
            let failed = ("failed".to_string(), Some(reason.to_string()));
            let waiting = ("waiting_analysis".to_string(), None);
            assert_eq!(ended, [failed.clone(), failed, waiting]);
        }
    }

    #[test]
    fn the_slack_card_quotes_a_cause_only_when_the_analysis_found_one() {
        let quoted = |context: Value| quoted_cause(Some(&context.to_string()));
        let cause = |text: &str| json!({"analysis": {"probable_cause": text}});
        assert_eq!(quoted_cause(None), None);
        assert_eq!(quoted(json!({"alert_name": "a"})), None);
        assert_eq!(quoted(cause("  ")), None);
        let found = quoted(cause(" OOM in payments "));
        assert_eq!(found.as_deref(), Some("OOM in payments"));
        let long = quoted(cause(&"é".repeat(400))).unwrap();
        assert_eq!(long.chars().count(), QUOTED_CAUSE_CHARS + 1);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn only_a_completed_analysis_hands_its_result_to_the_run() {
        use AnalysisRunState::{Cancelled, Completed, Failed, Running, WaitingInput};
        let found = || match completed(ANALYSIS) {
            AnalysisState::Ended(Some(analysis)) => analysis,
            other => panic!("{other:?}"),
        };
        for live in [Running, WaitingInput] {
            assert_eq!(state_of(live, found()), AnalysisState::Live, "{live:?}");
        }
        assert_eq!(state_of(Completed, found()), completed(ANALYSIS));
        for ended in [Failed, Cancelled] {
            let state = state_of(ended, found());
            assert_eq!(state, AnalysisState::Ended(None), "{ended:?}");
        }
    }

    #[test]
    fn only_an_ops_incident_makes_its_run_wait_for_its_analysis() {
        let analysis = || Some(ANALYSIS.to_string());
        assert_eq!(awaited_of(false, analysis()), analysis());
        assert_eq!(awaited_of(true, analysis()), None, "a security case");
        assert_eq!(awaited_of(false, None), None);
    }
}
