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

//! Alert and incident triggers: an alert firing starts the region's saved AutoResolves linked to
//! it, as the org's SysRcaAgent and approved in Slack; a new incident proposes its own in Slack.

use config::meta::{
    alerts::{
        AlertConditionParams, ConditionItem, ConditionList, QueryCondition, QueryType, alert::Alert,
    },
    autoresolve::{ApprovalChannel, TriggerKind},
};
use infra::table::{
    alert_incidents, autoresolve as table,
    autoresolve_runs::{self, NewRun},
    entity::{autoresolve::Model as AutoResolveRow, autoresolve_runs::Model as RunRow},
};
use sea_orm::{ConnectionTrait, DatabaseConnection};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::OnceCell;

use super::{
    AutoResolveError, LiveTurns,
    analysis::{self, Analysis},
    analysis_wait, autoresolve_on, incident_refusal, launch_row, record_run_with,
    require_connections, saved_connections, siem_followup,
    standing::{FreshAllowlists, StandingFacts},
    start_run_for,
};

/// The requester of a run no person started.
pub(super) const SYSTEM_REQUESTER: &str = "system";

/// One firing: what fired, when, and what the planning turn is told about it.
pub(crate) struct Firing {
    pub kind: TriggerKind,
    /// The alert a saved trigger names.
    pub alert_id: String,
    /// The alert itself for an alert firing, the new incident for an incident.
    pub subject_id: String,
    pub fired_at_us: i64,
    pub context: Value,
    /// The incident the firing opened; its run is the incident's one live run.
    pub incident_id: Option<String>,
}

/// Where an alert firing went once incidents correlated it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FiredInto {
    /// No incident: the alert does not create them, incidents are off, or a downtime muted it.
    NoIncident,
    /// A new incident, which the firing's run works on.
    Opened(String),
    /// An incident that was open; it already has its run or a person chooses one.
    Joined,
}

impl Firing {
    /// Every node that handles this firing derives the same key, so the runs' unique key
    /// admits one run per AutoResolve and firing.
    fn key(&self, autoresolve_id: &str) -> String {
        let text = format!(
            "{autoresolve_id}\n{}\n{}\n{}",
            self.kind.as_str(),
            self.subject_id,
            self.fired_at_us
        );
        format!("{:x}", Sha256::digest(text.as_bytes()))
    }

    /// The alert a run of this firing records as the one it works on; an incident proposal has
    /// none.
    fn started_by(&self) -> Option<String> {
        (self.kind == TriggerKind::Alert).then(|| self.alert_id.clone())
    }
}

/// Starts one saved AutoResolve's run for a firing; tests pass a fake.
#[async_trait::async_trait]
pub(crate) trait RunStarter: Send + Sync {
    /// The analysis the firing's incident started, which its run starts after; `None` starts it
    /// now.
    async fn awaited_analysis(&self, org: &str, firing: &Firing) -> Option<String>;

    /// Where the firing's run asks for approval: in Slack too when the org chose a channel
    /// there, else on its run page only.
    async fn asks_in(&self, org: &str) -> ApprovalChannel;

    /// Who a run that waits acts as; refuses one with no MCP left, as [Self::start] does.
    async fn waiting_as(
        &self,
        org: &str,
        flow: &AutoResolveRow,
    ) -> Result<String, AutoResolveError>;

    /// Starts a run that was just recorded waiting, if its analysis already ended.
    async fn start_if_analysed(&self, db: &DatabaseConnection, run: &RunRow);

    /// Starts the run now; `None` when `key` already started a run, on this node or another.
    async fn start(
        &self,
        org: &str,
        flow: &AutoResolveRow,
        firing: &Firing,
        key: String,
    ) -> Result<Option<String>, AutoResolveError>;
}

/// The production [RunStarter]; the SysRcaAgent is ensured and the incident read once per
/// firing, and only when an AutoResolve is about to start.
#[derive(Default)]
pub(super) struct LiveStarter {
    identity: OnceCell<String>,
    awaited: OnceCell<Option<String>>,
    asks_in: OnceCell<ApprovalChannel>,
}

impl LiveStarter {
    async fn identity(&self, org: &str) -> Result<&String, AutoResolveError> {
        let identity = self.identity.get_or_try_init(|| sys_rca_identity(org));
        identity.await
    }
}

#[async_trait::async_trait]
impl RunStarter for LiveStarter {
    async fn awaited_analysis(&self, org: &str, firing: &Firing) -> Option<String> {
        let awaited = || analysis_wait::awaited(org, firing.incident_id.as_deref());
        self.awaited.get_or_init(awaited).await.clone()
    }

    async fn asks_in(&self, org: &str) -> ApprovalChannel {
        let chosen = || async {
            match super::saved::has_slack_channel(org).await {
                true => ApprovalChannel::Slack,
                false => ApprovalChannel::Screen,
            }
        };
        *self.asks_in.get_or_init(chosen).await
    }

    async fn waiting_as(
        &self,
        org: &str,
        flow: &AutoResolveRow,
    ) -> Result<String, AutoResolveError> {
        require_connections(org, &saved_connections(flow)?, true).await?;
        Ok(self.identity(org).await?.clone())
    }

    async fn start_if_analysed(&self, db: &DatabaseConnection, run: &RunRow) {
        let analyses = &analysis_wait::LiveAnalysis;
        analysis_wait::start_if_ended(db, &LiveTurns, analyses, run).await;
    }

    async fn start(
        &self,
        org: &str,
        flow: &AutoResolveRow,
        firing: &Firing,
        key: String,
    ) -> Result<Option<String>, AutoResolveError> {
        let identity = self.identity(org).await?;
        let connections = saved_connections(flow)?;
        start_run_for(
            org,
            &flow.goal,
            &connections,
            SYSTEM_REQUESTER,
            identity,
            firing.kind,
            Some(firing.context.clone()),
            self.asks_in(org).await,
            key,
            Some(flow.id.clone()),
            firing.incident_id.clone(),
            firing.started_by(),
        )
        .await
    }
}

/// Starts, in the background, the runs a delivered alert firing asks for; never fails or
/// waits on the alert path.
pub fn on_alert_fired(alert: &Alert, fired_at_us: i64, into: FiredInto) {
    let Some(alert_id) = alert.id.as_ref().map(|id| id.to_string()) else {
        return;
    };
    let Some(incident_id) = run_incident(into) else {
        log::debug!("[autoresolve] alert {alert_id} joined an open incident; it starts no run");
        return;
    };
    if !autoresolve_on() {
        return;
    }
    let mut context = alert_context(alert, Some(fired_at_us));
    if let Some(id) = &incident_id {
        context["incident_id"] = id.clone().into();
    }
    let firing = Firing {
        kind: TriggerKind::Alert,
        alert_id: alert_id.clone(),
        subject_id: alert_id,
        fired_at_us,
        context,
        incident_id,
    };
    let org = alert.org_id.clone();
    tokio::spawn(async move {
        let db = infra::db::get_orm_client_rw().await;
        let region = crate::downtimes::notify::this_region();
        fire_with(db, &LiveStarter::default(), &org, &region, &firing).await
    });
}

/// The incident an alert firing's run works on; `None` when the firing starts no run.
fn run_incident(into: FiredInto) -> Option<Option<String>> {
    match into {
        FiredInto::NoIncident => Some(None),
        FiredInto::Opened(id) => Some(Some(id)),
        FiredInto::Joined => None,
    }
}

/// Proposes, in the background, the AutoResolves a new incident asks for; `alert_id` is the
/// alert that created it. Nothing runs until a person starts one.
pub fn on_incident_created(org: &str, incident_id: &str, alert_id: &str) {
    if !autoresolve_on() {
        return;
    }
    let (org, incident_id, alert_id) = (
        org.to_string(),
        incident_id.to_string(),
        alert_id.to_string(),
    );
    tokio::spawn(async move { propose(&org, &incident_id, &alert_id).await });
}

async fn propose(org: &str, incident_id: &str, alert_id: &str) {
    let region = crate::downtimes::notify::this_region();
    let listed = |kind| table::list_triggered(org, &region, kind, alert_id);
    let (proposed, starts) = match (
        listed(TriggerKind::Incident).await,
        listed(TriggerKind::Alert).await,
    ) {
        (Ok(p), Ok(s)) => (p, s),
        (Err(e), _) | (_, Err(e)) => {
            log::warn!("[autoresolve] {org}: could not read the triggered AutoResolves: {e}");
            return;
        }
    };
    if !posts_proposals(&proposed, &starts) {
        if !proposed.is_empty() {
            log::info!(
                "[autoresolve] {org}: incident {incident_id} gets its run from alert {alert_id}'s own AutoResolve; no proposal posted"
            );
        }
        return;
    }
    let incident = match infra::table::alert_incidents::get_rw(org, incident_id).await {
        Ok(Some(incident)) => incident,
        Ok(None) => return,
        Err(e) => {
            log::warn!("[autoresolve] {org}: could not read incident {incident_id}: {e}");
            return;
        }
    };
    let alert_name = match alert_id.parse::<svix_ksuid::Ksuid>() {
        Ok(id) => crate::alerts::alert::get_by_id_db(org, id)
            .await
            .ok()
            .map(|a| a.name),
        Err(_) => None,
    };
    for proposed in &proposed {
        let flow = &proposed.autoresolve;
        super::slack::propose(org, flow, &incident, alert_name.clone()).await;
    }
}

/// A switched-on alert link on the same alert already starts the incident's run, so a proposal
/// would only offer a second one that the incident refuses.
fn posts_proposals<T>(proposed: &[T], starts: &[T]) -> bool {
    !proposed.is_empty() && starts.is_empty()
}

/// Starts a run of each AutoResolve of `region` with a switched-on link to this firing, unless
/// the run this alert started for it earlier has not ended yet.
pub(crate) async fn fire_with(
    db: &DatabaseConnection,
    starter: &dyn RunStarter,
    org: &str,
    region: &str,
    firing: &Firing,
) {
    let listed = table::list_triggered_with(db, org, region, firing.kind, &firing.alert_id).await;
    let flows = match listed {
        Ok(flows) => flows,
        Err(e) => {
            log::warn!("[autoresolve] {org}: could not read the triggered AutoResolves: {e}");
            return;
        }
    };
    for triggered in &flows {
        start_one(db, starter, org, &triggered.autoresolve, firing).await;
    }
}

async fn start_one(
    db: &DatabaseConnection,
    starter: &dyn RunStarter,
    org: &str,
    flow: &AutoResolveRow,
    firing: &Firing,
) {
    let flow_id = &flow.id;
    let started_by = firing.started_by();
    let live = autoresolve_runs::live_for_alert_with(db, org, flow_id, started_by.as_deref());
    match live.await {
        Ok(None) => {}
        Ok(Some(run)) => {
            // One run per AutoResolve and alert at a time: a repeat firing is dropped, not queued.
            log::info!(
                "[autoresolve] {org}/{flow_id}: dropped the firing of alert {} at {}: its run {} has not ended",
                firing.alert_id,
                firing.fired_at_us,
                run.id
            );
            return;
        }
        Err(e) => {
            log::warn!("[autoresolve] {org}/{flow_id}: could not read its runs: {e}");
            return;
        }
    }
    let awaited = starter.awaited_analysis(org, firing).await;
    let waits = awaited.is_some();
    let started = match awaited {
        Some(analysis_run_id) => park(db, starter, org, flow, firing, analysis_run_id).await,
        None => {
            let key = firing.key(flow_id);
            starter.start(org, flow, firing, key).await
        }
    };
    match started {
        Ok(Some(run_id)) if waits => log::info!(
            "[autoresolve] {org}/{flow_id}: run {run_id} waits for its incident's analysis"
        ),
        Ok(Some(run_id)) => log::info!("[autoresolve] {org}/{flow_id}: started run {run_id}"),
        Ok(None) => {
            log::debug!("[autoresolve] {org}/{flow_id}: already started, or its run is in progress")
        }
        Err(AutoResolveError::IncidentHasRun(run)) => {
            log::info!("[autoresolve] {org}/{flow_id}: the incident already has run {run}")
        }
        Err(e) => log::warn!("[autoresolve] {org}/{flow_id}: triggered run not started: {e}"),
    }
}

/// Records the firing's run, which starts when the analysis `analysis_run_id` ends; that may
/// have ended before the row existed, so it is checked once more.
async fn park(
    db: &DatabaseConnection,
    starter: &dyn RunStarter,
    org: &str,
    flow: &AutoResolveRow,
    firing: &Firing,
    analysis_run_id: String,
) -> Result<Option<String>, AutoResolveError> {
    let key = firing.key(&flow.id);
    let identity = starter.waiting_as(org, flow).await?;
    let asks_in = starter.asks_in(org).await;
    let row = waiting_row(org, flow, firing, key, &identity, analysis_run_id, asks_in)?;
    match (record_run_with(db, row).await?, &firing.incident_id) {
        (Some(run), _) => {
            starter.start_if_analysed(db, &run).await;
            Ok(Some(run.id))
        }
        (None, Some(incident_id)) => incident_refusal(db, org, incident_id).await,
        (None, None) => Ok(None),
    }
}

/// The row of a run that waits for an incident analysis: recorded now, with no turn and so no
/// turn deadline.
fn waiting_row(
    org: &str,
    flow: &AutoResolveRow,
    firing: &Firing,
    key: String,
    identity: &str,
    analysis_run_id: String,
    asks_in: ApprovalChannel,
) -> Result<NewRun, AutoResolveError> {
    let row = launch_row(
        org,
        &flow.goal,
        &saved_connections(flow)?,
        SYSTEM_REQUESTER,
        identity,
        firing.kind,
        Some(firing.context.clone()),
        asks_in,
        key,
        Some(flow.id.clone()),
        firing.incident_id.clone(),
        firing.started_by(),
    )?;
    Ok(NewRun {
        analysis_run_id: Some(analysis_run_id),
        turn_deadline_us: None,
        ..row
    })
}

async fn sys_rca_identity(org: &str) -> Result<String, AutoResolveError> {
    crate::organization::ensure_sys_rca_agent(org).await?;
    Ok(crate::organization::sre_agent_email(org))
}

/// The keys RCA's alert context uses, plus when it fired, the condition that matched, and the
/// query with the fields it reads. A run a person starts on the alert has no fire time.
pub(super) fn alert_context(alert: &Alert, fired_at_us: Option<i64>) -> Value {
    let condition = &alert.trigger_condition;
    let query = &alert.query_condition;
    json!({
        "subject_type": "alert",
        "subject_id": alert.id.as_ref().map(|id| id.to_string()),
        "alert_name": alert.name,
        "stream": alert.stream_name,
        "stream_type": alert.stream_type,
        "severity": alert.priority,
        "fired_at_us": fired_at_us,
        "condition": {
            "operator": condition.operator,
            "threshold": condition.threshold,
            "period_minutes": condition.period,
        },
        "query": alert_query(query),
        "fields": alert_fields(query),
    })
}

/// Only the parts the alert's query type evaluates; a type switch in the editor leaves the
/// others stored.
fn alert_query(query: &QueryCondition) -> Value {
    let (sql, promql, custom) = match query.query_type {
        QueryType::SQL => (true, false, false),
        QueryType::PromQL => (false, true, false),
        QueryType::Custom => (false, false, true),
        QueryType::Slo => (false, false, false),
    };
    json!({
        "type": query.query_type.to_string(),
        "sql": query.sql.as_ref().filter(|_| sql),
        "promql": query.promql.as_ref().filter(|_| promql),
        "promql_condition": query.promql_condition.as_ref().filter(|_| promql),
        "conditions": query.conditions.as_ref().filter(|_| custom),
        "aggregation": query.aggregation.as_ref().filter(|_| custom),
    })
}

/// The columns a custom alert filters, groups by or aggregates, each once; SQL and PromQL
/// alerts name theirs inside the query text.
fn alert_fields(query: &QueryCondition) -> Vec<String> {
    let mut fields = Vec::new();
    if query.query_type != QueryType::Custom {
        return fields;
    }
    match &query.conditions {
        Some(AlertConditionParams::V1(list)) => list_columns(list, &mut fields),
        Some(AlertConditionParams::V2(group)) => item_columns(&group.conditions, &mut fields),
        None => {}
    }
    if let Some(aggregation) = &query.aggregation {
        let group_by = aggregation.group_by.iter().flatten();
        for column in group_by.chain(std::iter::once(&aggregation.having.column)) {
            push_field(&mut fields, column);
        }
    }
    fields
}

fn list_columns(list: &ConditionList, out: &mut Vec<String>) {
    match list {
        ConditionList::OrNode { or: nodes } | ConditionList::AndNode { and: nodes } => {
            nodes.iter().for_each(|node| list_columns(node, out));
        }
        ConditionList::NotNode { not } => list_columns(not, out),
        ConditionList::LegacyConditions(conditions) => {
            conditions.iter().for_each(|c| push_field(out, &c.column));
        }
        ConditionList::EndCondition(c) => push_field(out, &c.column),
    }
}

fn item_columns(items: &[ConditionItem], out: &mut Vec<String>) {
    for item in items {
        match item {
            ConditionItem::Condition(c) => push_field(out, &c.column),
            ConditionItem::Group { conditions, .. } => item_columns(conditions, out),
        }
    }
}

fn push_field(out: &mut Vec<String>, column: &str) {
    let column = column.trim();
    if !column.is_empty() && !out.iter().any(|f| f == column) {
        out.push(column.to_string());
    }
}

/// What the planning turn of a person's run on an incident is told: the incident, which must be
/// the org's, and its newest completed analysis, so the run does not diagnose again.
pub(crate) async fn incident_context(
    org: &str,
    incident_id: &str,
) -> Result<Value, AutoResolveError> {
    let incident = alert_incidents::get_rw(org, incident_id)
        .await?
        .ok_or(AutoResolveError::IncidentNotFound)?;
    let analysis = analysis::newest_for_incident(org, incident_id).await;
    Ok(incident_context_with(
        incident_id,
        incident.title.as_deref(),
        &incident.severity,
        analysis.map(Analysis::of),
    ))
}

/// Scopes a person's run on a security case as a detection's run there is: to the case's
/// entities no allowlist holds, and to its newest firing.
pub(crate) async fn scope_to_security_case(
    org: &str,
    case_id: &str,
    context: &mut Value,
) -> Result<(), AutoResolveError> {
    let allowlists = FreshAllowlists::read(org).await?;
    let db = infra::db::get_orm_client_rw().await;
    scope_to_security_case_with(db, &allowlists, org, case_id, context).await
}

pub(crate) async fn scope_to_security_case_with<C: ConnectionTrait>(
    conn: &C,
    allowlists: &dyn StandingFacts,
    org: &str,
    case_id: &str,
    context: &mut Value,
) -> Result<(), AutoResolveError> {
    let case = alert_incidents::get_with(conn, org, case_id)
        .await?
        .ok_or(AutoResolveError::IncidentNotFound)?;
    if case.security_case {
        siem_followup::scope_to_case(conn, allowlists, &case, context).await?;
    }
    Ok(())
}

fn incident_context_with(
    incident_id: &str,
    title: Option<&str>,
    severity: &str,
    analysis: Option<Analysis>,
) -> Value {
    let mut context = json!({
        "subject_type": "incident",
        "subject_id": incident_id,
        "incident_id": incident_id,
        "title": title,
        "severity": severity,
    });
    if let Some(analysis) = analysis {
        context["analysis"] = analysis.payload();
    }
    context
}

#[cfg(test)]
mod tests {
    use config::meta::autoresolve::RunState;
    use infra::table::{
        autoresolve::{AutoResolvePatch, NewAutoResolve},
        autoresolve_runs::RunPatch,
        autoresolve_triggers::{self, NewTrigger},
        entity::autoresolve_runs::{Column, Entity as Runs},
    };
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

    use super::*;
    use crate::autoresolve::{
        analysis_wait::{self, AnalysisState},
        test_support::{Analyses, ORG, RecordingTurns, completed, memory_db},
    };

    const ALERT: &str = "alert-1";
    const FIRST: i64 = 1_000;
    const ANALYSIS: &str = "rca-1";

    /// Records the row `start_run_for` builds in the test database, without a turn.
    struct DbStarter<'a> {
        db: &'a DatabaseConnection,
        /// The analysis the firing's incident started.
        awaits: Option<&'static str>,
        asks: ApprovalChannel,
        turns: RecordingTurns,
        analyses: Analyses,
    }

    impl<'a> DbStarter<'a> {
        fn at_once(db: &'a DatabaseConnection) -> Self {
            Self::awaiting(db, None)
        }

        fn awaiting(db: &'a DatabaseConnection, awaits: Option<&'static str>) -> Self {
            Self {
                db,
                awaits,
                asks: ApprovalChannel::Screen,
                turns: RecordingTurns::default(),
                analyses: Analyses::default(),
            }
        }
    }

    #[async_trait::async_trait]
    impl RunStarter for DbStarter<'_> {
        async fn awaited_analysis(&self, _org: &str, _firing: &Firing) -> Option<String> {
            self.awaits.map(str::to_string)
        }

        async fn asks_in(&self, _org: &str) -> ApprovalChannel {
            self.asks
        }

        async fn waiting_as(
            &self,
            _org: &str,
            _flow: &AutoResolveRow,
        ) -> Result<String, AutoResolveError> {
            Ok(SYSTEM_REQUESTER.to_string())
        }

        async fn start_if_analysed(&self, db: &DatabaseConnection, run: &RunRow) {
            analysis_wait::start_if_ended(db, &self.turns, &self.analyses, run).await;
        }

        async fn start(
            &self,
            org: &str,
            flow: &AutoResolveRow,
            firing: &Firing,
            key: String,
        ) -> Result<Option<String>, AutoResolveError> {
            let new = launch_row(
                org,
                &flow.goal,
                &saved_connections(flow)?,
                SYSTEM_REQUESTER,
                SYSTEM_REQUESTER,
                firing.kind,
                Some(firing.context.clone()),
                self.asks,
                key,
                Some(flow.id.clone()),
                firing.incident_id.clone(),
                firing.started_by(),
            )?;
            Ok(record_run_with(self.db, new).await?.map(|run| run.id))
        }
    }

    struct Row {
        name: &'static str,
        saved: (&'static str, TriggerKind, bool),
        earlier: Option<RunState>,
        fired: (TriggerKind, &'static str, i64),
        /// The firing passed the live check before the earlier run was recorded.
        raced: bool,
        runs: u64,
    }

    fn firing(kind: TriggerKind, alert_id: &str, at: i64) -> Firing {
        Firing {
            kind,
            alert_id: alert_id.to_string(),
            subject_id: format!("{}-{alert_id}", kind.as_str()),
            fired_at_us: at,
            context: json!({}),
            incident_id: None,
        }
    }

    #[tokio::test]
    async fn a_trigger_starts_one_run_per_firing() {
        use TriggerKind::Alert as A;
        let rows = [
            Row {
                name: "first fire",
                saved: ("r1", A, true),
                earlier: None,
                fired: (A, ALERT, FIRST),
                raced: false,
                runs: 1,
            },
            Row {
                name: "same firing on a second node after its run ended",
                saved: ("r1", A, true),
                earlier: Some(RunState::Failed),
                fired: (A, ALERT, FIRST),
                raced: false,
                runs: 1,
            },
            Row {
                name: "later firing after the run ended",
                saved: ("r1", A, true),
                earlier: Some(RunState::Failed),
                fired: (A, ALERT, FIRST + 1),
                raced: false,
                runs: 2,
            },
            Row {
                name: "later firing while the run waits for approval",
                saved: ("r1", A, true),
                earlier: Some(RunState::WaitingApproval),
                fired: (A, ALERT, FIRST + 1),
                raced: false,
                runs: 1,
            },
            Row {
                name: "two firings on two nodes both past the live check",
                saved: ("r1", A, true),
                earlier: Some(RunState::Investigating),
                fired: (A, ALERT, FIRST + 1),
                raced: true,
                runs: 1,
            },
            Row {
                name: "saved in another region",
                saved: ("r2", A, true),
                earlier: None,
                fired: (A, ALERT, FIRST),
                raced: false,
                runs: 0,
            },
            Row {
                name: "trigger off",
                saved: ("r1", A, false),
                earlier: None,
                fired: (A, ALERT, FIRST),
                raced: false,
                runs: 0,
            },
        ];
        for row in rows {
            let db = memory_db().await;
            let starter = DbStarter::at_once(&db);
            let (region, kind, enabled) = row.saved;
            let flow = linked(&db, "flow-1", region, kind, enabled).await;
            if let Some(state) = row.earlier {
                fire_with(&db, &starter, ORG, "r1", &firing(kind, ALERT, FIRST)).await;
                let run = autoresolve_runs::live_for_alert_with(&db, ORG, &flow.id, Some(ALERT))
                    .await
                    .unwrap()
                    .expect("the earlier firing started a run");
                let (from, patch) = ([RunState::Investigating], RunPatch::default());
                autoresolve_runs::set_state_with(&db, ORG, &run.id, &from, state, patch)
                    .await
                    .unwrap();
            }
            let (kind, alert_id, at) = row.fired;
            let fired = firing(kind, alert_id, at);
            if row.raced {
                let started = starter.start(ORG, &flow, &fired, fired.key(&flow.id)).await;
                assert!(matches!(started, Ok(None)), "{}: {started:?}", row.name);
            } else {
                fire_with(&db, &starter, ORG, "r1", &fired).await;
            }
            let runs = Runs::find()
                .filter(Column::AutoresolveId.eq(flow.id.as_str()))
                .all(&db)
                .await
                .unwrap();
            assert_eq!(runs.len() as u64, row.runs, "{}", row.name);
            for run in &runs {
                let copied = (run.connection_ids.as_str(), run.connection_names.as_str());
                let saved = (flow.connection_ids.as_str(), flow.connection_names.as_str());
                assert_eq!(
                    copied, saved,
                    "{}: the run keeps the AutoResolve's list",
                    row.name
                );
            }
        }
    }

    #[test]
    fn a_firing_starts_a_run_unless_it_joined_an_open_incident() {
        let cases = [
            (FiredInto::NoIncident, Some(None)),
            (
                FiredInto::Opened("inc-1".into()),
                Some(Some("inc-1".to_string())),
            ),
            (FiredInto::Joined, None),
        ];
        for (into, want) in cases {
            assert_eq!(run_incident(into.clone()), want, "{into:?}");
        }
    }

    #[tokio::test]
    async fn the_incident_a_firing_opened_gets_one_run() {
        for awaits in [None, Some(ANALYSIS)] {
            let db = memory_db().await;
            let starter = DbStarter::awaiting(&db, awaits);
            starter.analyses.set(ANALYSIS, AnalysisState::Live);
            let waits = awaits.is_some();
            let first = linked(&db, "flow-1", "r1", TriggerKind::Alert, true).await;
            linked(&db, "flow-2", "r1", TriggerKind::Alert, true).await;
            let opened = |at: i64, incident: &str| Firing {
                incident_id: Some(incident.into()),
                ..firing(TriggerKind::Alert, ALERT, at)
            };
            let runs_on = |incident: &'static str| {
                let on = Runs::find().filter(Column::IncidentId.eq(incident));
                on.all(&db)
            };

            fire_with(&db, &starter, ORG, "r1", &opened(FIRST, "inc-1")).await;
            let runs = runs_on("inc-1").await.unwrap();
            // Links are listed oldest first, so every node gives the incident to the same one.
            let of: Vec<_> = runs.iter().map(|r| r.autoresolve_id.as_deref()).collect();
            assert_eq!(of, [Some(first.id.as_str())], "waits: {waits}");

            fire_with(&db, &starter, ORG, "r1", &opened(FIRST + 1, "inc-2")).await;
            let other = runs_on("inc-2").await.unwrap();
            assert_eq!(other.len(), 1, "waits: {waits}: the free flow takes it");
        }
    }

    #[tokio::test]
    async fn a_firing_waits_for_the_analysis_of_the_incident_it_opened() {
        let cases = [
            ("no analysis", None, None, "investigating", false),
            (
                "analysis runs",
                Some(ANALYSIS),
                Some(AnalysisState::Live),
                "waiting_analysis",
                true,
            ),
            (
                "analysis ended first",
                Some(ANALYSIS),
                Some(completed(ANALYSIS)),
                "investigating",
                false,
            ),
        ];
        let channels = [ApprovalChannel::Screen, ApprovalChannel::Slack];
        let cases = cases
            .into_iter()
            .flat_map(|case| channels.map(|asks| (case.clone(), asks)));
        for ((case, awaits, analysis, state, unturned), asks) in cases {
            let db = memory_db().await;
            let mut starter = DbStarter::awaiting(&db, awaits);
            starter.asks = asks;
            if let Some(analysis) = analysis {
                starter.analyses.set(ANALYSIS, analysis);
            }
            linked(&db, "flow-1", "r1", TriggerKind::Alert, true).await;
            let opened = |at: i64, incident: &str| Firing {
                incident_id: Some(incident.into()),
                ..firing(TriggerKind::Alert, ALERT, at)
            };
            fire_with(&db, &starter, ORG, "r1", &opened(FIRST, "inc-1")).await;
            // The run holds its AutoResolve while it waits, as a started one does.
            fire_with(&db, &starter, ORG, "r1", &opened(FIRST + 1, "inc-2")).await;

            let runs = Runs::find().all(&db).await.unwrap();
            let [run] = runs.as_slice() else {
                panic!("{case}: one run: {runs:?}");
            };
            assert_eq!(run.state, state, "{case}");
            assert_eq!(run.incident_id.as_deref(), Some("inc-1"), "{case}");
            assert_eq!(run.analysis_run_id.as_deref(), awaits, "{case}");
            // Started or waiting, the run names its alert and where its approval is asked.
            assert_eq!(run.alert_id.as_deref(), Some(ALERT), "{case}");
            assert_eq!(run.approval_channel, asks.as_str(), "{case}");
            assert_eq!(
                run.turn_deadline_us.is_none(),
                unturned,
                "{case}: no turn runs"
            );
            let planned = *starter.turns.planned.lock().unwrap();
            assert_eq!(
                planned,
                usize::from(awaits.is_some() && !unturned),
                "{case}"
            );
        }
    }

    #[tokio::test]
    async fn a_run_parked_after_its_link_or_its_autoresolve_went_never_starts() {
        use analysis_wait::{AUTORESOLVE_DELETED, LINK_PAUSED, LINK_REMOVED};
        let went = [
            ("paused", LINK_PAUSED),
            ("removed", LINK_REMOVED),
            ("deleted", AUTORESOLVE_DELETED),
        ];
        let found_by = ["the firing", "the end of the analysis", "the sweep"];
        let cases = went.into_iter().flat_map(|w| found_by.map(|by| (w, by)));
        for ((how, reason), found_by) in cases {
            let case = format!("{how}, found by {found_by}");
            let db = memory_db().await;
            let starter = DbStarter::awaiting(&db, Some(ANALYSIS));
            let (turns, analyses) = (&starter.turns, &starter.analyses);
            analyses.set(ANALYSIS, AnalysisState::Live);
            let flow = linked(&db, "flow-1", "r1", TriggerKind::Alert, true).await;
            let link_id = format!("{}-{ALERT}", flow.id);
            // The firing read the link while it was on; this lands before its run row exists.
            let links_gone = match how {
                "paused" => autoresolve_triggers::pause_with(&db, ORG, &link_id, "ada", 5).await,
                "removed" => autoresolve_triggers::remove_with(&db, ORG, &flow.id, &link_id).await,
                _ => autoresolve_triggers::delete_for_autoresolve_with(&db, ORG, &flow.id)
                    .await
                    .map(|links| links == 1),
            };
            assert!(links_gone.unwrap(), "{case}");
            if how == "deleted" {
                assert!(table::delete_with(&db, ORG, &flow.id).await.unwrap());
            }
            let fired = Firing {
                incident_id: Some("inc-1".into()),
                ..firing(TriggerKind::Alert, ALERT, FIRST)
            };
            let region = crate::downtimes::notify::this_region();
            if found_by == "the firing" {
                let parked = park(&db, &starter, ORG, &flow, &fired, ANALYSIS.into()).await;
                assert!(parked.is_ok(), "{case}: {parked:?}");
            } else {
                let (key, asks) = (fired.key(&flow.id), ApprovalChannel::Screen);
                let row = waiting_row(ORG, &flow, &fired, key, "system", ANALYSIS.into(), asks);
                record_run_with(&db, row.unwrap()).await.unwrap().unwrap();
            }
            if found_by == "the end of the analysis" {
                analyses.set(ANALYSIS, completed(ANALYSIS));
                let hook = analysis_wait::start_for_analysis_with;
                let started = hook(&db, turns, analyses, ORG, &region, ANALYSIS).await;
                assert!(!started, "{case}");
            }
            if found_by == "the sweep" {
                let sweep = analysis_wait::sweep_with;
                let swept = sweep(&db, turns, analyses, &region, i64::MAX, FIRST + 1).await;
                assert_eq!(swept, (0, 1), "{case}");
            }

            let runs = Runs::find().all(&db).await.unwrap();
            let [run] = runs.as_slice() else {
                panic!("{case}: one run: {runs:?}");
            };
            let ended = (run.state.as_str(), run.error.as_deref());
            assert_eq!(ended, ("failed", Some(reason)), "{case}");
            assert_eq!(*turns.planned.lock().unwrap(), 0, "{case}");
        }
    }

    #[tokio::test]
    async fn a_firing_after_an_edit_runs_the_edited_goal_and_mcps() {
        let db = memory_db().await;
        let starter = DbStarter::at_once(&db);
        let flow = linked(&db, "flow-1", "r1", TriggerKind::Alert, true).await;
        let edit = AutoResolvePatch {
            goal: Some("roll the deploy back".to_string()),
            connection_ids: Some(r#"["c1"]"#.to_string()),
            updated_at_us: 2,
            ..Default::default()
        };
        assert!(table::update_with(&db, ORG, &flow.id, edit).await.unwrap());

        let fired = firing(TriggerKind::Alert, ALERT, FIRST);
        fire_with(&db, &starter, ORG, "r1", &fired).await;

        let runs = Runs::find().all(&db).await.unwrap();
        let [run] = runs.as_slice() else {
            panic!("one run: {runs:?}");
        };
        assert_eq!(run.goal, "roll the deploy back");
        assert_eq!(run.connection_ids, r#"["c1"]"#);
    }

    #[tokio::test]
    async fn one_autoresolve_starts_from_each_alert_it_is_linked_to() {
        let db = memory_db().await;
        let starter = DbStarter::at_once(&db);
        let flow = linked(&db, "flow-1", "r1", TriggerKind::Alert, true).await;
        link(&db, &flow, "alert-2", TriggerKind::Alert, true).await;
        link(&db, &flow, "alert-3", TriggerKind::Alert, false).await;
        let fire = |alert: &'static str, at: i64| {
            let (db, starter) = (&db, &starter);
            async move {
                let fired = firing(TriggerKind::Alert, alert, at);
                fire_with(db, starter, ORG, "r1", &fired).await;
                let runs = Runs::find().filter(Column::AutoresolveId.eq("flow-1"));
                runs.all(db).await.unwrap().len()
            }
        };
        let end_run_of = |alert: &'static str| {
            let (db, flow) = (&db, &flow.id);
            async move {
                let run = autoresolve_runs::live_for_alert_with(db, ORG, flow, Some(alert)).await;
                let run = run.unwrap().expect("a run is live");
                let (from, to) = ([RunState::Investigating], RunState::Failed);
                autoresolve_runs::set_state_with(db, ORG, &run.id, &from, to, RunPatch::default())
                    .await
                    .unwrap();
            }
        };

        assert_eq!(fire(ALERT, FIRST).await, 1, "the first alert starts it");
        assert_eq!(
            fire("alert-2", FIRST + 1).await,
            2,
            "another alert starts its own run beside the first"
        );
        assert_eq!(
            fire(ALERT, FIRST + 2).await,
            2,
            "the same alert starts none while its run has not ended"
        );
        end_run_of(ALERT).await;
        assert_eq!(
            fire(ALERT, FIRST + 3).await,
            3,
            "once its run ended, the alert starts the next"
        );
        assert_eq!(
            fire("alert-3", FIRST + 4).await,
            3,
            "a paused link starts nothing"
        );
        let runs = Runs::find().all(&db).await.unwrap();
        let by = |alert: &str| {
            let of_alert = runs.iter().filter(|r| r.alert_id.as_deref() == Some(alert));
            of_alert.count()
        };
        assert_eq!((by(ALERT), by("alert-2"), by("alert-3")), (2, 1, 0));
    }

    #[test]
    fn an_incident_proposes_only_when_its_alert_starts_no_run() {
        let (incident, alert, none): ([&str; 1], [&str; 1], [&str; 0]) =
            (["incident flow"], ["alert flow"], []);
        assert!(posts_proposals(&incident, &none));
        assert!(
            !posts_proposals(&incident, &alert),
            "the alert's flow starts the run"
        );
        assert!(!posts_proposals(&none, &none));
    }

    #[test]
    fn alert_context_carries_the_query_its_type_evaluates() {
        let sql = json!({"type": "sql", "sql": "SELECT count(*) FROM shop", "conditions": null,
            "promql": "stale", "promql_condition": null, "aggregation": null});
        let promql = json!({"type": "promql", "sql": "stale", "promql": "rate(errors[5m])",
            "promql_condition": {"column": "value", "operator": ">=", "value": 1},
            "conditions": null, "aggregation": null});
        let having = json!({"column": "took", "operator": ">", "value": 500});
        let custom = json!({"type": "custom", "sql": null, "promql": null, "promql_condition": null,
            "conditions": {"or": [{"column": "status", "operator": ">=", "value": 500},
                {"and": [{"column": "path", "operator": "=", "value": "/pay"}]}]},
            "aggregation": {"group_by": ["path", "pod"], "function": "avg", "having": having}});
        let v2 = json!({"type": "custom", "sql": null, "promql": null, "promql_condition": null,
            "aggregation": null, "conditions": {"version": 2, "conditions": {"filterType": "group",
            "logicalOperator": "AND", "conditions": [{"filterType": "condition", "column": "level",
            "operator": "=", "value": "error", "logicalOperator": "AND"}]}}});
        let slo = json!({"type": "slo", "sql": "stale", "promql": null, "promql_condition": null,
            "conditions": null, "aggregation": null});
        #[rustfmt::skip]
        let cases = [
            ("sql", sql, json!(["sql", "SELECT count(*) FROM shop", null, false, []])),
            ("promql", promql, json!(["promql", null, "rate(errors[5m])", false, []])),
            ("custom", custom, json!(["custom", null, null, true, ["status", "path", "pod", "took"]])),
            ("v2 conditions", v2, json!(["custom", null, null, true, ["level"]])),
            ("slo", slo, json!(["slo", null, null, false, []])),
        ];
        for (name, query, want) in cases {
            let mut alert = Alert::default();
            alert.query_condition = serde_json::from_value(query).unwrap();
            let c = alert_context(&alert, Some(FIRST));
            let q = &c["query"];
            let got = json!([
                q["type"],
                q["sql"],
                q["promql"],
                !q["conditions"].is_null(),
                c["fields"]
            ]);
            assert_eq!(got, want, "{name}");
            assert_eq!(c["fired_at_us"], FIRST, "{name}");
            // A person starts a run on the alert at no firing: the same context, no fire time.
            let on_demand = alert_context(&alert, None);
            assert_eq!(on_demand["fired_at_us"], Value::Null, "{name}");
            assert_eq!(on_demand["query"], c["query"], "{name}");
        }
    }

    #[test]
    fn a_persons_incident_run_is_handed_the_incidents_analysis() {
        let analysis = Analysis {
            run_id: ANALYSIS.into(),
            probable_cause: Some("The payments pods ran out of memory".into()),
            report: Some("# Report".into()),
            ..Default::default()
        };
        let with = incident_context_with("i1", Some("EU1 down"), "P1", Some(analysis));
        let cause = with.pointer("/analysis/probable_cause");
        assert_eq!(cause, Some(&json!("The payments pods ran out of memory")));
        assert_eq!(with["analysis"]["run_id"], ANALYSIS);
        assert_eq!(
            (&with["subject_type"], &with["subject_id"], &with["title"]),
            (&json!("incident"), &json!("i1"), &json!("EU1 down"))
        );

        // No completed analysis: the run investigates on its own.
        let without = incident_context_with("i1", None, "P1", None);
        assert_eq!(without.get("analysis"), None);
        assert_eq!(without["incident_id"], "i1");
    }

    #[tokio::test]
    async fn a_person_run_on_a_case_acts_on_its_entities_and_newest_firing() {
        use config::meta::alerts::incidents::IncidentEvent;
        use infra::table::{entity::alert_incidents as cases_table, incident_events};
        use o2_enterprise::enterprise::security::cases::ENTITIES_KEY;
        use sea_orm::{ActiveModelTrait, IntoActiveModel, Set, TransactionTrait};

        use crate::autoresolve::test_support::{Facts, open_case};

        let db = memory_db().await;
        open_case(&db, "case1", 40, "203.0.113.5").await;
        let listed = json!([{"kind": "ip", "value": "203.0.113.9"},
            {"kind": "ip", "value": "203.0.113.7"}]);
        let mut case = cases_table::Entity::find_by_id("case1")
            .one(&db)
            .await
            .unwrap()
            .unwrap()
            .into_active_model();
        let mut values = case.group_values.take().unwrap();
        values[ENTITIES_KEY] = listed.to_string().into();
        case.group_values = Set(values);
        case.last_alert_at = Set(70);
        case.update(&db).await.unwrap();
        // An incident the case's escalation opened files the run on the case.
        open_case(&db, "opened", 50, "203.0.113.1").await;
        let txn = db.begin().await.unwrap();
        incident_events::edit_in(&txn, ORG, "opened", |events| {
            events.push(IncidentEvent::escalated_from("case1", true));
            Some(())
        })
        .await
        .unwrap();
        txn.commit().await.unwrap();
        open_case(&db, "plain", 60, "203.0.113.2").await;
        let mut plain = cases_table::Entity::find_by_id("plain")
            .one(&db)
            .await
            .unwrap()
            .unwrap()
            .into_active_model();
        plain.security_case = Set(false);
        plain.update(&db).await.unwrap();
        let allowlists = Facts {
            listed: vec![("203.0.113.7", "Scanners")],
            ..Default::default()
        };
        let ip = |v: &str| json!({"kind": "ip", "value": v});
        let entities = json!([ip("203.0.113.5"), ip("203.0.113.9")]);
        let rows = [
            ("case1", "case1", entities.clone(), json!(70)),
            ("opened", "case1", entities, json!(70)),
            ("plain", "plain", Value::Null, Value::Null),
        ];
        for (incident_id, home, entities, fired) in rows {
            let got = crate::autoresolve::incident::home_of_with(&db, ORG, incident_id)
                .await
                .unwrap();
            let mut context = json!({});
            scope_to_security_case_with(&db, &allowlists, ORG, &got, &mut context)
                .await
                .unwrap();
            assert_eq!(got, home);
            assert_eq!(context["candidate_entities"], entities, "{incident_id}");
            assert_eq!(context["fired_at_us"], fired, "{incident_id}");
        }
    }

    /// A saved AutoResolve of `region` with one link of `kind` to [ALERT].
    async fn linked(
        db: &DatabaseConnection,
        id: &str,
        region: &str,
        kind: TriggerKind,
        enabled: bool,
    ) -> AutoResolveRow {
        let flow = NewAutoResolve {
            id: id.to_string(),
            org: ORG.to_string(),
            region: region.to_string(),
            name: format!("Restart stuck deploys {id}"),
            goal: "restart the stuck deploy".to_string(),
            connection_ids: r#"["c1","c2"]"#.to_string(),
            connection_names: r#"{"c1":"code-host","c2":"k8s"}"#.to_string(),
            created_by: "ada@example.com".to_string(),
            from_run_id: None,
            now_us: 1,
        };
        let flow = table::insert_with(db, flow).await.unwrap();
        link(db, &flow, ALERT, kind, enabled).await;
        flow
    }

    async fn link(
        db: &DatabaseConnection,
        flow: &AutoResolveRow,
        alert_id: &str,
        kind: TriggerKind,
        enabled: bool,
    ) {
        let new = NewTrigger {
            id: format!("{}-{alert_id}", flow.id),
            org: ORG.to_string(),
            region: flow.region.clone(),
            autoresolve_id: flow.id.clone(),
            kind,
            alert_id: alert_id.to_string(),
            enabled,
            approved_by: enabled.then(|| "ada@example.com".to_string()),
            approved_at_us: enabled.then_some(1),
            created_by: "ada@example.com".to_string(),
            now_us: 1,
        };
        autoresolve_triggers::add_with(db, new).await.unwrap();
    }
}
