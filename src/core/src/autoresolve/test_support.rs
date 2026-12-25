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

//! Fakes and an in-memory meta store shared by the AutoResolve engine tests.

use std::{collections::HashMap, sync::Mutex};

use config::meta::autoresolve::{StepState, TriggerKind};
use infra::table::{
    autoresolve_runs::{self, NewRun},
    autoresolve_steps::NewStep,
    entity::{autoresolve_runs::Model as RunRow, autoresolve_steps::Model as StepRow},
};
use sea_orm::{
    ActiveModelTrait, ConnectOptions, ConnectionTrait, Database, DatabaseConnection,
    IntoActiveModel, Schema,
};

use super::{
    AutoResolveError, TurnLauncher,
    analysis_wait::{Analysis, AnalysisSource, AnalysisState},
    approve::{ApproverFacts, Holders},
    standing::StandingFacts,
};

pub(crate) const ORG: &str = "acme";

/// Records the turns a test asked for instead of starting them.
#[derive(Default)]
pub(crate) struct RecordingTurns {
    pub planned: Mutex<usize>,
    pub notes: Mutex<Vec<Option<String>>>,
    pub executed: Mutex<Vec<Vec<String>>>,
    pub checked: Mutex<Vec<String>>,
    pub cancelled: Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl TurnLauncher for RecordingTurns {
    async fn planning(&self, _run: &RunRow, note: Option<&str>) -> Result<(), AutoResolveError> {
        *self.planned.lock().unwrap() += 1;
        self.notes.lock().unwrap().push(note.map(str::to_string));
        Ok(())
    }

    async fn execute(&self, run: &RunRow, steps: &[StepRow]) -> Result<(), AutoResolveError> {
        assert_eq!(run.state, "proceeding", "launched with the row as written");
        let ids = steps.iter().map(|s| s.id.clone()).collect();
        self.executed.lock().unwrap().push(ids);
        Ok(())
    }

    async fn check(&self, run: &RunRow, _steps: &[StepRow]) -> Result<(), AutoResolveError> {
        assert_eq!(run.state, "checking", "launched with the row as written");
        self.checked.lock().unwrap().push(run.id.clone());
        Ok(())
    }

    async fn cancel(&self, run: &RunRow) {
        self.cancelled.lock().unwrap().push(run.id.clone());
    }
}

/// Incident analyses by run id, each in the state the test set; one never set is gone. Every
/// waiting run is still wanted until the test calls [Analyses::overtake].
#[derive(Default)]
pub(crate) struct Analyses {
    states: Mutex<HashMap<String, AnalysisState>>,
    overtaken: Mutex<Option<&'static str>>,
}

impl Analyses {
    pub(crate) fn set(&self, run_id: &str, state: AnalysisState) {
        self.states
            .lock()
            .unwrap()
            .insert(run_id.to_string(), state);
    }

    pub(crate) fn overtake(&self, reason: &'static str) {
        *self.overtaken.lock().unwrap() = Some(reason);
    }
}

#[async_trait::async_trait]
impl AnalysisSource for Analyses {
    async fn state(&self, _org: &str, run_id: &str) -> anyhow::Result<AnalysisState> {
        let state = self.states.lock().unwrap().get(run_id).cloned();
        Ok(state.unwrap_or(AnalysisState::Ended(None)))
    }

    async fn overtaken(&self, _run: &RunRow) -> anyhow::Result<Option<&'static str>> {
        Ok(*self.overtaken.lock().unwrap())
    }
}

/// The standing approvals' outside facts as a test sets them.
#[derive(Default)]
pub(crate) struct Facts {
    /// Members who may no longer approve.
    pub denied: Vec<&'static str>,
    /// (value, allowlist name) pairs on the org's allowlists.
    pub listed: Vec<(&'static str, &'static str)>,
    /// Every read fails.
    pub broken: bool,
}

#[async_trait::async_trait]
impl StandingFacts for Facts {
    async fn may_approve(
        &self,
        _org: &str,
        email: &str,
        _connection: &str,
    ) -> anyhow::Result<bool> {
        anyhow::ensure!(!self.broken, "permissions unreachable");
        Ok(!self.denied.contains(&email))
    }

    async fn allowlisted(&self, _org: &str, value: &str) -> anyhow::Result<Option<String>> {
        anyhow::ensure!(!self.broken, "settings unreachable");
        let list = self.listed.iter().find(|(v, _)| *v == value);
        Ok(list.map(|(_, name)| name.to_string()))
    }
}

/// Everyone is an org admin.
pub(crate) struct Admins;

#[async_trait::async_trait]
impl ApproverFacts for Admins {
    async fn is_root(&self, _email: &str) -> bool {
        false
    }

    async fn is_org_admin(&self, _org: &str, _email: &str) -> bool {
        true
    }

    fn openfga_on(&self) -> bool {
        true
    }

    fn checks_bypassed(&self) -> bool {
        false
    }

    async fn holds(&self, _org: &str, _email: &str, _conn: &str) -> anyhow::Result<bool> {
        Ok(false)
    }

    async fn has_module_access(&self, _org: &str, _email: &str) -> anyhow::Result<bool> {
        Ok(true)
    }

    async fn may_edit_module(&self, _org: &str, _email: &str) -> anyhow::Result<bool> {
        Ok(true)
    }

    async fn holders(&self, _org: &str, _ids: &[String]) -> anyhow::Result<Holders> {
        Ok(Holders::default())
    }
}

/// One connection, because each in-memory SQLite connection is a database of its own.
pub(crate) async fn memory_db() -> DatabaseConnection {
    let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
    opts.max_connections(1);
    let db = Database::connect(opts).await.unwrap();
    autoresolve_runs::create_tables_for_tests(&db)
        .await
        .unwrap();
    add_case_tables(&db).await;
    db
}

/// Adds the case, case-alert, timeline and grant tables the SIEM response reads.
pub(crate) async fn add_case_tables(db: &DatabaseConnection) {
    use infra::table::entity::{
        ai_grants, alert_incident_alerts, alert_incidents, incident_events,
    };
    let backend = db.get_database_backend();
    let schema = Schema::new(backend);
    for mut table in [
        schema.create_table_from_entity(alert_incidents::Entity),
        schema.create_table_from_entity(alert_incident_alerts::Entity),
        schema.create_table_from_entity(incident_events::Entity),
        schema.create_table_from_entity(ai_grants::Entity),
    ] {
        db.execute(backend.build(table.if_not_exists()))
            .await
            .unwrap();
    }
}

/// Stores an open security case in [ORG] keyed on the IP `key`, opened at `opened_at`.
pub(crate) async fn open_case<C: ConnectionTrait>(db: &C, id: &str, opened_at: i64, key: &str) {
    infra::table::entity::alert_incidents::Model {
        id: id.into(),
        org_id: ORG.into(),
        status: "open".into(),
        severity: "P2".into(),
        group_values: serde_json::json!({ o2_enterprise::enterprise::security::cases::IP_KEY: key }),
        key_type: "security".into(),
        topology_context: None,
        first_alert_at: opened_at,
        last_alert_at: opened_at,
        resolved_at: None,
        alert_count: 1,
        title: None,
        assigned_to: None,
        acknowledged_by: None,
        acknowledged_at: None,
        created_at: opened_at,
        updated_at: opened_at,
        muted_by_downtime_id: None,
        rca_run_id: None,
        rca_state: None,
        rca_started_at: None,
        rca_updated_at: None,
        rca_outcome: None,
        rca_confidence: None,
        rca_summary: None,
        rca_off_reason: None,
        security_case: true,
        historical: false,
        last_detection_at: None,
        verdict: None,
        resolved_by: None,
        triaged_at: None,
        sla_ack_due_at: None,
        sla_resolve_due_at: None,
        sla_started_at: None,
        team: None,
        handed_off_at: None,
    }
    .into_active_model()
    .insert(db)
    .await
    .unwrap();
}

/// Resolves the case at `at`, as closing it does.
pub(crate) async fn close_case(db: &DatabaseConnection, id: &str, at: i64) {
    use sea_orm::{ActiveModelTrait, EntityTrait, IntoActiveModel, Set};
    let case = infra::table::entity::alert_incidents::Entity::find_by_id(id)
        .one(db)
        .await;
    let mut case = case.unwrap().unwrap().into_active_model();
    case.status = Set("resolved".into());
    case.resolved_at = Set(Some(at));
    case.update(db).await.unwrap();
}

/// A person-started run in [ORG], region `r1`, investigating at revision 1, over `c1`
/// "code-host" and `c2` "k8s".
pub(crate) fn new_run(id: &str) -> NewRun {
    NewRun {
        id: id.into(),
        org: ORG.into(),
        region: "r1".into(),
        autoresolve_id: None,
        goal: "restart the stuck deploy".into(),
        connection_ids: r#"["c1","c2"]"#.into(),
        connection_names: r#"{"c1":"code-host","c2":"k8s"}"#.into(),
        trigger_kind: TriggerKind::Person,
        trigger_context: None,
        requester: "rita@example.com".into(),
        turn_identity: "rita@example.com".into(),
        session_id: format!("session-{id}"),
        approval_channel: "screen".into(),
        turn_deadline_us: None,
        idempotency_key: id.into(),
        incident_id: None,
        analysis_run_id: None,
        alert_id: None,
        now_us: 1,
    }
}

/// The analysis `run_id`, completed: it found the payments pods out of memory.
pub(crate) fn completed(run_id: &str) -> AnalysisState {
    AnalysisState::Ended(Some(Box::new(Analysis {
        run_id: run_id.into(),
        probable_cause: Some("The payments pods ran out of memory".into()),
        report: Some("# Report".into()),
        ..Default::default()
    })))
}

/// A proposed change step of revision 1 of `run_id`, using `connection_id` under its `key`.
pub(crate) fn new_step(
    run_id: &str,
    id: &str,
    option: &str,
    seq: i32,
    connection_id: &str,
    key: &str,
) -> NewStep {
    NewStep {
        id: id.into(),
        org: ORG.into(),
        run_id: run_id.into(),
        revision: 1,
        option_id: Some(option.into()),
        seq,
        kind: "change".into(),
        connection_id: connection_id.into(),
        connection_name: key.into(),
        tool: "restart".into(),
        arguments: "{}".into(),
        refs: "[]".into(),
        args_hash: format!("h-{id}"),
        reason: "stuck".into(),
        preview: None,
        tool_def_hash: "d1".into(),
        connection_fingerprint: None,
        state: StepState::Proposed,
        result: None,
        result_raw: None,
        consumed_at_us: None,
        finished_at_us: None,
        created_at_us: 1,
    }
}
