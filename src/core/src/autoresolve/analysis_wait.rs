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

//! A run whose firing opened an incident waits for that incident's analysis: it starts with the
//! result of one that completes, and without one when it fails, is cancelled or never ends.

use config::meta::{alerts::rca_runs::RunState as AnalysisRunState, autoresolve::RunState};
use infra::table::{
    alert_incidents,
    autoresolve_runs::{self, RunPatch},
    entity::autoresolve_runs::Model as RunRow,
    rca_runs,
};
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
use sea_orm::DatabaseConnection;
use serde_json::{Value, json};

use super::{
    LiveTurns, TurnLauncher, autoresolve_on, fail_unstarted, incident::probable_cause,
    transition_with, turn_deadline_us,
};

/// How long a waiting run gives an analysis to start before it starts without one.
const START_GRACE_US: i64 = 120_000_000;
// Waiting runs read per tick; the longest-waiting come first, so none starves.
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

/// Where an incident's newest analysis stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AnalysisState {
    NotStarted,
    /// Running, or waiting for a person's answer.
    Live,
    /// `Some` only for an analysis that completed.
    Ended(Option<Analysis>),
}

/// Reads an incident's analysis; tests pass a fake.
#[async_trait::async_trait]
pub(crate) trait AnalysisSource: Send + Sync {
    async fn state(&self, org: &str, incident_id: &str) -> anyhow::Result<AnalysisState>;
}

/// The production [AnalysisSource].
pub(crate) struct LiveAnalysis;

#[async_trait::async_trait]
impl AnalysisSource for LiveAnalysis {
    // The primary: the hook reads right after the write that ended the analysis.
    async fn state(&self, org: &str, incident_id: &str) -> anyhow::Result<AnalysisState> {
        let newest = match alert_incidents::get_rw(org, incident_id).await? {
            Some(incident) => incident.rca_run_id,
            None => None,
        };
        let run = match newest {
            Some(run_id) => rca_runs::get_rw(org, &run_id).await?,
            None => None,
        };
        let Some(run) = run else {
            return Ok(AnalysisState::NotStarted);
        };
        let state = rca_runs::to_item(&run).state;
        let analysis = Analysis {
            probable_cause: run.result.as_deref().and_then(probable_cause),
            report: run.report,
            run_id: run.run_id,
        };
        Ok(state_of(state, analysis))
    }
}

/// How long a waiting run waits; the production values come from the analysis's own limits.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Waits {
    /// An analysis that has not started by then is not coming.
    pub start_grace_us: i64,
    /// The longest an analysis runs, the wait for a person's answer included.
    pub longest_us: i64,
}

impl Waits {
    pub(crate) fn live() -> Self {
        let incidents = &get_o2_config().incidents;
        let answer_secs = incidents.rca_answer_wait_minutes.saturating_mul(60);
        let secs = incidents.rca_timeout_secs.saturating_add(answer_secs);
        Self {
            start_grace_us: START_GRACE_US,
            longest_us: i64::try_from(secs.saturating_mul(1_000_000)).unwrap_or(i64::MAX),
        }
    }

    fn over(&self, analysis: &AnalysisState, waited_us: i64) -> bool {
        match analysis {
            AnalysisState::Ended(_) => true,
            AnalysisState::NotStarted => waited_us > self.start_grace_us,
            AnalysisState::Live => waited_us > self.longest_us,
        }
    }
}

/// Starts, in the background, the run that waits for this incident's analysis, now that one
/// ended; never fails or waits on the analysis path.
pub fn on_incident_analysed(org: &str, incident_id: &str) {
    if !autoresolve_on() {
        return;
    }
    let (org, incident_id) = (org.to_string(), incident_id.to_string());
    tokio::spawn(async move {
        let db = infra::db::get_orm_client_rw().await;
        let region = crate::downtimes::notify::this_region();
        start_for_incident_with(db, &LiveTurns, &LiveAnalysis, &org, &region, &incident_id).await;
    });
}

/// Whether the incident a firing opened gets an analysis: the deployment runs them, and the
/// incident recorded no reason against one.
pub(crate) async fn expected(org: &str, incident_id: Option<&str>) -> bool {
    let Some(incident_id) = incident_id else {
        return false;
    };
    let deployment_off = crate::alerts::incidents::rca_not_run_reason();
    if deployment_off.is_some() {
        return false;
    }
    let incident = match alert_incidents::get_rw(org, incident_id).await {
        Ok(incident) => incident,
        Err(e) => {
            log::warn!("[autoresolve] {org}: incident {incident_id} not read, so no wait: {e}");
            return false;
        }
    };
    analysis_comes(deployment_off, incident.map(|i| i.rca_off_reason))
}

/// Starts `region`'s run that waits for this incident once its analysis has ended; whether one
/// started.
pub(crate) async fn start_for_incident_with(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    analyses: &dyn AnalysisSource,
    org: &str,
    region: &str,
    incident_id: &str,
) -> bool {
    let waiting =
        autoresolve_runs::waiting_analysis_for_incident_with(db, org, region, incident_id).await;
    let run = match waiting {
        Ok(Some(run)) => run,
        Ok(None) => return false,
        Err(e) => {
            log::warn!("[autoresolve] {org}: runs waiting on incident {incident_id} not read: {e}");
            return false;
        }
    };
    match analyses.state(org, incident_id).await {
        Ok(AnalysisState::Ended(analysis)) => start_with(db, turns, &run, analysis).await,
        // A newer analysis runs, or none is recorded yet; the sweep keeps watching the run.
        Ok(_) => false,
        Err(e) => {
            log::warn!("[autoresolve] {org}: analysis of incident {incident_id} not read: {e}");
            false
        }
    }
}

pub(crate) async fn sweep(now_us: i64) -> u64 {
    let db = infra::db::get_orm_client_rw().await;
    let region = crate::downtimes::notify::this_region();
    sweep_with(
        db,
        &LiveTurns,
        &LiveAnalysis,
        &region,
        Waits::live(),
        now_us,
    )
    .await
}

/// Starts `region`'s waiting runs whose analysis ended unseen, never started, or outlived its
/// limit; returns how many started.
pub(crate) async fn sweep_with(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    analyses: &dyn AnalysisSource,
    region: &str,
    waits: Waits,
    now_us: i64,
) -> u64 {
    let waiting = match autoresolve_runs::list_waiting_analysis_with(db, region, SWEEP_BATCH).await
    {
        Ok(waiting) => waiting,
        Err(e) => {
            log::error!("[autoresolve] sweep could not list the runs waiting for an analysis: {e}");
            return 0;
        }
    };
    let mut started = 0;
    for run in waiting {
        let analysis = match &run.incident_id {
            Some(incident_id) => analyses.state(&run.org, incident_id).await,
            None => Ok(AnalysisState::Ended(None)),
        };
        // An analysis that cannot be read still releases the run at the longest wait.
        let analysis = analysis.unwrap_or_else(|e| {
            log::warn!("[autoresolve] analysis behind run {} not read: {e}", run.id);
            AnalysisState::Live
        });
        if !waits.over(&analysis, now_us.saturating_sub(run.created_at_us)) {
            continue;
        }
        let result = match analysis {
            AnalysisState::Ended(result) => result,
            _ => None,
        };
        if start_with(db, turns, &run, result).await {
            started += 1;
        }
    }
    started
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

/// The pure half of [expected]; `incident` is the row's off reason, `None` when the row is gone.
fn analysis_comes(deployment_off: Option<&str>, incident: Option<Option<String>>) -> bool {
    deployment_off.is_none() && incident.is_some_and(|off_reason| off_reason.is_none())
}

/// Where an analysis in `state` stands; only a completed one hands its result on.
fn state_of(state: AnalysisRunState, analysis: Analysis) -> AnalysisState {
    if state.is_live() {
        return AnalysisState::Live;
    }
    AnalysisState::Ended((state == AnalysisRunState::Completed).then_some(analysis))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use config::meta::autoresolve::TriggerKind;
    use infra::table::autoresolve_runs::NewRun;

    use super::*;
    use crate::autoresolve::test_support::{ORG, RecordingTurns, memory_db, new_run};

    const INCIDENT: &str = "incident-1";
    const REGION: &str = "r1";
    const FIRED: i64 = 1_000;
    const WAITS: Waits = Waits {
        start_grace_us: 100,
        longest_us: 10_000,
    };

    /// An incident whose analysis is in the state the test sets.
    struct Incident(Mutex<AnalysisState>);

    impl Incident {
        fn in_state(state: AnalysisState) -> Self {
            Self(Mutex::new(state))
        }

        fn becomes(&self, state: AnalysisState) {
            *self.0.lock().unwrap() = state;
        }
    }

    #[async_trait::async_trait]
    impl AnalysisSource for Incident {
        async fn state(&self, _org: &str, _incident_id: &str) -> anyhow::Result<AnalysisState> {
            Ok(self.0.lock().unwrap().clone())
        }
    }

    fn completed() -> AnalysisState {
        AnalysisState::Ended(Some(Analysis {
            run_id: "rca-1".into(),
            probable_cause: Some("The payments pods ran out of memory".into()),
            report: Some("# Report".into()),
        }))
    }

    /// `id`, started by an alert firing at [FIRED] that opened [INCIDENT], waiting for its
    /// analysis.
    async fn parked(db: &DatabaseConnection, id: &str) -> RunRow {
        let fired = json!({"subject_type": "alert", "alert_name": "Checkout errors"});
        let run = NewRun {
            autoresolve_id: Some("f1".into()),
            trigger_kind: TriggerKind::Alert,
            trigger_context: Some(fired.to_string()),
            incident_id: Some(INCIDENT.into()),
            waits_for_analysis: true,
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
    async fn every_end_of_the_analysis_starts_the_waiting_run_once() {
        let failed = || AnalysisState::Ended(None);
        let cases = [
            ("completed", completed(), true),
            ("failed, timed out or cancelled", failed(), false),
        ];
        for (case, ended, with_result) in cases {
            let db = memory_db().await;
            let (turns, incident) = (
                RecordingTurns::default(),
                Incident::in_state(AnalysisState::Live),
            );
            parked(&db, "r1").await;
            let hook = || start_for_incident_with(&db, &turns, &incident, ORG, REGION, INCIDENT);

            assert!(!hook().await, "{case}: the analysis still runs");
            assert_eq!(read(&db, "r1").await.0, "waiting_analysis", "{case}");
            incident.becomes(ended);
            assert!(hook().await, "{case}");
            let (state, context) = read(&db, "r1").await;
            assert_eq!(state, "investigating", "{case}");
            assert_eq!(context["alert_name"], "Checkout errors", "{case}");
            let cause = context.pointer("/analysis/probable_cause");
            let found = json!("The payments pods ran out of memory");
            assert_eq!(cause, with_result.then_some(&found), "{case}");
            assert_eq!(context.get("analysis").is_some(), with_result, "{case}");

            incident.becomes(completed());
            assert!(!hook().await, "{case}: a re-analysis starts no second run");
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
    async fn the_sweep_starts_a_run_whose_analysis_never_ends() {
        use AnalysisState::{Live, NotStarted};
        let cases = [
            ("ended with no hook", completed(), FIRED + 1, true),
            ("not started yet", NotStarted, FIRED + 100, false),
            ("never started", NotStarted, FIRED + 101, true),
            ("still running", Live, FIRED + 10_000, false),
            ("ran past its limit", Live, FIRED + 10_001, true),
        ];
        for (case, state, now, starts) in cases {
            let db = memory_db().await;
            let (turns, incident) = (RecordingTurns::default(), Incident::in_state(state));
            parked(&db, "r1").await;

            let elsewhere = sweep_with(&db, &turns, &incident, "r2", WAITS, now).await;
            assert_eq!(elsewhere, 0, "{case}: another region's run");
            let started = sweep_with(&db, &turns, &incident, REGION, WAITS, now).await;
            assert_eq!(started, u64::from(starts), "{case}");
            let again = sweep_with(&db, &turns, &incident, REGION, WAITS, now).await;
            assert_eq!(again, 0, "{case}: a second scheduler node");
            assert_eq!(
                *turns.planned.lock().unwrap(),
                usize::from(starts),
                "{case}"
            );
            let want = if starts {
                "investigating"
            } else {
                "waiting_analysis"
            };
            assert_eq!(read(&db, "r1").await.0, want, "{case}");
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
    fn a_run_waits_only_for_an_analysis_that_will_run() {
        use crate::alerts::incidents::rca_off_reason_for;
        let (open, gone) = (Some(None), None);
        let switched_off = Some(Some("l0_off".to_string()));
        let cases = [
            ("analysis on, agent up", true, true, open.clone(), true),
            ("analysis off", false, true, open.clone(), false),
            ("agent unavailable", true, false, open, false),
            ("off for this incident", true, true, switched_off, false),
            ("incident gone", true, true, gone, false),
        ];
        for (case, analysis_on, agent_up, incident, waits) in cases {
            let deployment_off = rca_off_reason_for(analysis_on, agent_up);
            assert_eq!(analysis_comes(deployment_off, incident), waits, "{case}");
        }
    }

    #[test]
    fn only_a_completed_analysis_hands_its_result_to_the_run() {
        use AnalysisRunState::{Cancelled, Completed, Failed, Running, WaitingInput};
        let found = || match completed() {
            AnalysisState::Ended(Some(analysis)) => analysis,
            other => panic!("{other:?}"),
        };
        for live in [Running, WaitingInput] {
            assert_eq!(state_of(live, found()), AnalysisState::Live, "{live:?}");
        }
        assert_eq!(state_of(Completed, found()), completed());
        for ended in [Failed, Cancelled] {
            let state = state_of(ended, found());
            assert_eq!(state, AnalysisState::Ended(None), "{ended:?}");
        }
    }
}
