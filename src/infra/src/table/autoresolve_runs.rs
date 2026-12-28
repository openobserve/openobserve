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

//! `autoresolve_runs`: one row per autoresolve run; state moves are conditional updates.

use config::meta::autoresolve::{RunState, TriggerKind};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, DatabaseBackend,
    DatabaseTransaction, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect, Select,
    Set, SqlErr, TransactionTrait, UpdateMany,
    sea_query::{Expr, Func, LikeExpr, LockType, Query, SimpleExpr},
};
use svix_ksuid::KsuidLike;

use super::{
    autoresolve_run_connections,
    entity::{
        autoresolve_run_connections as chosen,
        autoresolve_runs::{ActiveModel, Column, Entity, Model},
    },
};
use crate::{
    db::{escape_like_prefix, get_orm_client_ro, get_orm_client_rw},
    errors::{DbError, Error},
};

/// The row a run starts as, at revision 1: `investigating`, or `waiting_analysis` with no turn.
#[derive(Debug, Clone)]
pub struct NewRun {
    pub id: String,
    pub org: String,
    pub region: String,
    pub autoresolve_id: Option<String>,
    pub goal: String,
    /// JSON text, as the columns store it.
    pub connection_ids: String,
    pub connection_names: String,
    pub trigger_kind: TriggerKind,
    pub trigger_context: Option<String>,
    /// An email, or `system` for runs no person started.
    pub requester: String,
    pub turn_identity: String,
    pub session_id: String,
    pub approval_channel: String,
    pub turn_deadline_us: Option<i64>,
    pub idempotency_key: String,
    /// The incident the run works on; a second live run on it fails with
    /// `DbError::UniqueViolation`.
    pub incident_id: Option<String>,
    /// The incident analysis the run starts after; with one, the run is recorded as
    /// `waiting_analysis` and starts no turn now.
    pub analysis_run_id: Option<String>,
    /// The alert whose firing starts the run; `None` for a run a person starts.
    pub alert_id: Option<String>,
    pub now_us: i64,
}

/// Columns a state move sets; `None` leaves a column alone, and a nullable column takes
/// `Some(None)` to clear, as a replan or a hold must.
#[derive(Debug, Clone, Default)]
pub struct RunPatch {
    pub revision: Option<i32>,
    pub plan: Option<String>,
    pub plan_fingerprint: Option<String>,
    pub chosen_option_id: Option<Option<String>>,
    pub approved_by: Option<Option<String>>,
    pub approved_at_us: Option<Option<i64>>,
    pub approval_channel: Option<String>,
    pub approval_deadline_us: Option<Option<i64>>,
    pub turn_deadline_us: Option<Option<i64>>,
    pub turn_started_at_us: Option<Option<i64>>,
    pub check_retried_at_us: Option<Option<i64>>,
    pub slack_ref: Option<String>,
    pub outcome_verdict: Option<Option<String>>,
    pub outcome_explanation: Option<Option<String>>,
    /// Set when a run leaves `worse` and never cleared: a revert that ends neutral still shows it.
    pub prior_verdict: Option<String>,
    pub error: Option<Option<String>>,
    pub ended_at_us: Option<Option<i64>>,
    pub person_verdict: Option<Option<String>>,
    pub plan_history: Option<String>,
    pub declined_by: Option<String>,
    /// JSON text; a run that waited for an analysis takes its result here when it starts.
    pub trigger_context: Option<String>,
    pub updated_at_us: i64,
}

impl RunPatch {
    fn apply(self, update: UpdateMany<Entity>) -> UpdateMany<Entity> {
        let update = update.col_expr(Column::UpdatedAtUs, Expr::value(self.updated_at_us));
        let update = set(update, Column::Revision, self.revision);
        let update = set(update, Column::Plan, self.plan);
        let update = set(update, Column::PlanFingerprint, self.plan_fingerprint);
        let update = set(update, Column::ChosenOptionId, self.chosen_option_id);
        let update = set(update, Column::ApprovedBy, self.approved_by);
        let update = set(update, Column::ApprovedAtUs, self.approved_at_us);
        let update = set(update, Column::ApprovalChannel, self.approval_channel);
        let update = set(
            update,
            Column::ApprovalDeadlineUs,
            self.approval_deadline_us,
        );
        let update = set(update, Column::TurnDeadlineUs, self.turn_deadline_us);
        let update = set(update, Column::TurnStartedAtUs, self.turn_started_at_us);
        let update = set(update, Column::CheckRetriedAtUs, self.check_retried_at_us);
        let update = set(update, Column::SlackRef, self.slack_ref);
        let update = set(update, Column::OutcomeVerdict, self.outcome_verdict);
        let update = set(update, Column::OutcomeExplanation, self.outcome_explanation);
        let update = set(update, Column::PriorVerdict, self.prior_verdict);
        let update = set(update, Column::Error, self.error);
        let update = set(update, Column::PersonVerdict, self.person_verdict);
        let update = set(update, Column::PlanHistory, self.plan_history);
        let update = set(update, Column::DeclinedBy, self.declined_by);
        let update = set(update, Column::TriggerContext, self.trigger_context);
        set(update, Column::EndedAtUs, self.ended_at_us)
    }
}

/// What the run list narrows by; every field is optional.
#[derive(Debug, Clone, Default)]
pub struct RunFilter {
    /// Any of these states; empty means every state.
    pub states: Vec<RunState>,
    pub requester: Option<String>,
    pub connection_id: Option<String>,
    pub autoresolve_id: Option<String>,
    /// Only the runs on this alert: the ones its firings started and the ones a person started
    /// on it.
    pub alert_id: Option<String>,
    /// Only the runs on this incident.
    pub incident_id: Option<String>,
    pub from_us: Option<i64>,
    pub to_us: Option<i64>,
    /// Matches inside the goal, ignoring case; `%` and `_` match only themselves.
    pub q: Option<String>,
}

/// The run's connection lists after one was added, and that connection's own row; all JSON.
#[derive(Debug, Clone)]
pub struct AddedConnection<'a> {
    pub connection_id: &'a str,
    pub connection_ids: &'a str,
    pub connection_names: &'a str,
    pub added_connections: &'a str,
}

/// A new run id: a KSUID, so ids sort by time.
pub fn new_run_id() -> String {
    svix_ksuid::Ksuid::new(None, None).to_string()
}

/// A taken `(org, idempotency_key)`, or a second live run of one saved autoresolve, fails with
/// `DbError::UniqueViolation`.
pub async fn insert(run: NewRun) -> Result<Model, Error> {
    insert_with(get_orm_client_rw().await, run).await
}

/// Inserts the run and one `autoresolve_run_connections` row per chosen connection, together.
pub async fn insert_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    run: NewRun,
) -> Result<Model, Error> {
    let txn = conn.begin().await?;
    let row = insert_in(&txn, run).await?;
    txn.commit().await?;
    Ok(row)
}

/// [insert_with] in the caller's transaction.
pub async fn insert_in(txn: &DatabaseTransaction, run: NewRun) -> Result<Model, Error> {
    let chosen: Vec<String> = serde_json::from_str(&run.connection_ids)?;
    let state = match run.analysis_run_id {
        Some(_) => RunState::WaitingAnalysis,
        None => RunState::Investigating,
    };
    let row = ActiveModel {
        id: Set(run.id),
        org: Set(run.org),
        region: Set(run.region),
        autoresolve_id: Set(run.autoresolve_id),
        goal: Set(run.goal),
        connection_ids: Set(run.connection_ids),
        connection_names: Set(run.connection_names),
        trigger_kind: Set(run.trigger_kind.as_str().to_string()),
        trigger_context: Set(run.trigger_context),
        requester: Set(run.requester),
        turn_identity: Set(run.turn_identity),
        session_id: Set(run.session_id),
        state: Set(state.as_str().to_string()),
        revision: Set(1),
        plan: Set(None),
        plan_fingerprint: Set(None),
        chosen_option_id: Set(None),
        approved_by: Set(None),
        approved_at_us: Set(None),
        approval_channel: Set(run.approval_channel),
        approval_deadline_us: Set(None),
        turn_deadline_us: Set(run.turn_deadline_us),
        slack_ref: Set(None),
        outcome_verdict: Set(None),
        outcome_explanation: Set(None),
        prior_verdict: Set(None),
        error: Set(None),
        idempotency_key: Set(run.idempotency_key),
        created_at_us: Set(run.now_us),
        updated_at_us: Set(run.now_us),
        ended_at_us: Set(None),
        plan_corrections: Set(None),
        person_verdict: Set(None),
        added_connections: Set(None),
        turn_started_at_us: Set(run.turn_deadline_us.map(|_| run.now_us)),
        check_retried_at_us: Set(None),
        plan_history: Set(None),
        incident_id: Set(run.incident_id),
        declined_by: Set(None),
        analysis_run_id: Set(run.analysis_run_id),
        alert_id: Set(run.alert_id),
    }
    .insert(txn)
    .await
    .map_err(unique_violation)?;
    autoresolve_run_connections::insert_many_with(txn, &row.org, &row.id, &chosen).await?;
    Ok(row)
}

pub async fn get(org: &str, id: &str) -> Result<Option<Model>, Error> {
    get_with(get_orm_client_rw().await, org, id).await
}

pub async fn get_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find_by_id(id.to_string())
        .filter(Column::Org.eq(org))
        .one(conn)
        .await?)
}

/// Each run's `created_at_us` by id; unknown ids are left out.
pub async fn created_at_by_ids_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    ids: &[String],
) -> Result<std::collections::HashMap<String, i64>, Error> {
    if ids.is_empty() {
        return Ok(Default::default());
    }
    let rows: Vec<(String, i64)> = Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::CreatedAtUs)
        .filter(Column::Org.eq(org))
        .filter(Column::Id.is_in(ids.iter().cloned()))
        .into_tuple()
        .all(conn)
        .await?;
    Ok(rows.into_iter().collect())
}

/// The newest run on each alert for each of `autoresolve_ids`, whoever started it.
pub async fn last_by_alert(org: &str, autoresolve_ids: &[String]) -> Result<Vec<Model>, Error> {
    last_by_alert_with(get_orm_client_ro().await, org, autoresolve_ids).await
}

/// One query for every pair of AutoResolve and alert; two runs of a pair created in the same
/// microsecond are both returned.
pub async fn last_by_alert_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_ids: &[String],
) -> Result<Vec<Model>, Error> {
    if autoresolve_ids.is_empty() {
        return Ok(Vec::new());
    }
    let pair = [Column::AutoresolveId, Column::AlertId];
    let newest = Query::select()
        .columns(pair)
        .expr(Expr::col(Column::CreatedAtUs).max())
        .from(Entity)
        .and_where(Column::Org.eq(org))
        .and_where(Column::AutoresolveId.is_in(autoresolve_ids.iter().cloned()))
        .and_where(Column::AlertId.is_not_null())
        .group_by_columns(pair)
        .to_owned();
    let run = Expr::tuple([
        Expr::col(Column::AutoresolveId).into(),
        Expr::col(Column::AlertId).into(),
        Expr::col(Column::CreatedAtUs).into(),
    ]);
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Expr::expr(run).in_subquery(newest))
        .all(conn)
        .await?)
}

/// The org's runs, newest first, with the total behind the filter; `page` is zero-based.
pub async fn list(
    org: &str,
    filter: &RunFilter,
    page: u64,
    page_size: u64,
) -> Result<(Vec<Model>, u64), Error> {
    list_with(get_orm_client_ro().await, org, filter, page, page_size).await
}

/// `region`'s runs still waiting for approval after their deadline, most overdue first.
pub async fn list_waiting_past_deadline_with<C: ConnectionTrait>(
    conn: &C,
    region: &str,
    now_us: i64,
    limit: u64,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Region.eq(region))
        .filter(Column::State.eq(RunState::WaitingApproval.as_str()))
        .filter(Column::ApprovalDeadlineUs.lt(now_us))
        .order_by_asc(Column::ApprovalDeadlineUs)
        .limit(limit)
        .all(conn)
        .await?)
}

/// `region`'s live runs whose turn deadline has passed: their worker is presumed dead.
pub async fn list_live_past_turn_deadline_with<C: ConnectionTrait>(
    conn: &C,
    region: &str,
    now_us: i64,
    limit: u64,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Region.eq(region))
        .filter(Column::State.is_in(live_states()))
        .filter(Column::TurnDeadlineUs.lt(now_us))
        .order_by_asc(Column::TurnDeadlineUs)
        .limit(limit)
        .all(conn)
        .await?)
}

/// The incident's run that has not ended, if any; a run that waits for approval or for the
/// incident's analysis has not.
pub async fn live_for_incident_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident_id: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::IncidentId.eq(incident_id))
        .filter(Column::State.is_in(unended_states()))
        .one(conn)
        .await?)
}

/// The run of `region` that waits for this incident analysis, if any.
pub async fn waiting_for_analysis_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    region: &str,
    analysis_run_id: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Region.eq(region))
        .filter(Column::AnalysisRunId.eq(analysis_run_id))
        .filter(Column::State.eq(RunState::WaitingAnalysis.as_str()))
        .one(conn)
        .await?)
}

/// One page of `region`'s runs that wait for an incident analysis, longest-waiting first;
/// `after` is the last run of the previous page.
pub async fn list_waiting_analysis_with<C: ConnectionTrait>(
    conn: &C,
    region: &str,
    after: Option<&Model>,
    limit: u64,
) -> Result<Vec<Model>, Error> {
    let mut query = Entity::find()
        .filter(Column::Region.eq(region))
        .filter(Column::State.eq(RunState::WaitingAnalysis.as_str()));
    if let Some(last) = after {
        query = query.filter(
            Condition::any()
                .add(Column::CreatedAtUs.gt(last.created_at_us))
                .add(
                    Condition::all()
                        .add(Column::CreatedAtUs.eq(last.created_at_us))
                        .add(Column::Id.gt(last.id.as_str())),
                ),
        );
    }
    Ok(query
        .order_by_asc(Column::CreatedAtUs)
        .order_by_asc(Column::Id)
        .limit(limit)
        .all(conn)
        .await?)
}

/// The id of the run whose agent session is `session_id`.
pub async fn id_for_session(org: &str, session_id: &str) -> Result<Option<String>, Error> {
    let run = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::SessionId.eq(session_id))
        .one(get_orm_client_rw().await)
        .await?;
    Ok(run.map(|r| r.id))
}

/// The incident's live run, else its newest run.
pub async fn current_for_incident(org: &str, incident_id: &str) -> Result<Option<Model>, Error> {
    let conn = get_orm_client_rw().await;
    if let Some(live) = live_for_incident_with(conn, org, incident_id).await? {
        return Ok(Some(live));
    }
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::IncidentId.eq(incident_id))
        .order_by_desc(Column::CreatedAtUs)
        .one(conn)
        .await?)
}

/// The run that holds this AutoResolve for this alert, if any: one run that has not ended per
/// alert, and one for the runs on no alert (`alert_id` `None`).
pub async fn live_for_alert_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
    alert_id: Option<&str>,
) -> Result<Option<Model>, Error> {
    let started_by = match alert_id {
        Some(alert_id) => Column::AlertId.eq(alert_id),
        None => Column::AlertId.is_null(),
    };
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::AutoresolveId.eq(autoresolve_id))
        .filter(started_by)
        .filter(Column::State.is_in(unended_states()))
        .one(conn)
        .await?)
}

/// Every run of the AutoResolve that has not ended, newest first.
pub async fn live_for_autoresolve_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::AutoresolveId.eq(autoresolve_id))
        .filter(Column::State.is_in(unended_states()))
        .order_by_desc(Column::CreatedAtUs)
        .all(conn)
        .await?)
}

/// The org's runs `requester` started since `since_us` that are in one of `states`, of every
/// AutoResolve, newest first; filtered in SQL so runs in other states never crowd them out.
pub async fn requested_since_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    (requester, states): (&str, &[RunState]),
    since_us: i64,
    limit: u64,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Requester.eq(requester))
        .filter(Column::State.is_in(states.iter().map(RunState::as_str)))
        .filter(Column::CreatedAtUs.gte(since_us))
        .order_by_desc(Column::CreatedAtUs)
        .order_by_desc(Column::Id)
        .limit(limit)
        .all(conn)
        .await?)
}

/// Runs `trigger` started since `since_us`, across orgs.
pub async fn count_started_since(
    db: &sea_orm::DatabaseConnection,
    trigger: TriggerKind,
    since_us: i64,
) -> Result<u64, sea_orm::DbErr> {
    let started = Condition::all()
        .add(Column::CreatedAtUs.gte(since_us))
        .add(Column::TriggerKind.eq(trigger.as_str()));
    super::count_rows::<Entity>(db, started).await
}

/// Every run `requester` started since `since_us` that chose one of `connection_ids`, newest
/// first; filtered in SQL so runs on other connections never crowd them out.
pub async fn requested_on_connections_since_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    requester: &str,
    connection_ids: &[String],
    since_us: i64,
) -> Result<Vec<Model>, Error> {
    if connection_ids.is_empty() {
        return Ok(Vec::new());
    }
    let chose = Query::select()
        .column(chosen::Column::RunId)
        .from(chosen::Entity)
        .and_where(chosen::Column::Org.eq(org))
        .and_where(chosen::Column::ConnectionId.is_in(connection_ids.iter().cloned()))
        .to_owned();
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Requester.eq(requester))
        .filter(Column::CreatedAtUs.gte(since_us))
        .filter(Column::Id.in_subquery(chose))
        .order_by_desc(Column::CreatedAtUs)
        .order_by_desc(Column::Id)
        .all(conn)
        .await?)
}

/// Every run on one of `incident_ids` created since `since_us` that `requester` did not start,
/// newest first, whatever connections it chose.
pub async fn not_requested_on_incidents_since_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    requester: &str,
    incident_ids: &[String],
    since_us: i64,
) -> Result<Vec<Model>, Error> {
    if incident_ids.is_empty() {
        return Ok(Vec::new());
    }
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Requester.ne(requester))
        .filter(Column::IncidentId.is_in(incident_ids.iter().cloned()))
        .filter(Column::CreatedAtUs.gte(since_us))
        .order_by_desc(Column::CreatedAtUs)
        .order_by_desc(Column::Id)
        .all(conn)
        .await?)
}

/// The state of each incident's newest run created since `since_us`, for the incidents listed.
pub async fn newest_states_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident_ids: &[String],
    since_us: i64,
) -> Result<Vec<(String, String)>, Error> {
    if incident_ids.is_empty() {
        return Ok(Vec::new());
    }
    let newest = Query::select()
        .column(Column::IncidentId)
        .expr(Expr::col(Column::CreatedAtUs).max())
        .from(Entity)
        .and_where(Column::Org.eq(org))
        .and_where(Column::IncidentId.is_in(incident_ids.iter().cloned()))
        .and_where(Column::CreatedAtUs.gte(since_us))
        .group_by_col(Column::IncidentId)
        .to_owned();
    let run = Expr::tuple([
        Expr::col(Column::IncidentId).into(),
        Expr::col(Column::CreatedAtUs).into(),
    ]);
    let rows: Vec<(Option<String>, String)> = Entity::find()
        .select_only()
        .column(Column::IncidentId)
        .column(Column::State)
        .filter(Column::Org.eq(org))
        .filter(Expr::expr(run).in_subquery(newest))
        .order_by_desc(Column::Id)
        .into_tuple()
        .all(conn)
        .await?;
    let mut newest: Vec<(String, String)> = Vec::new();
    // Two runs of one incident made in the same microsecond both match; the larger id stays.
    for (incident_id, state) in rows {
        let Some(incident_id) = incident_id else {
            continue;
        };
        if !newest.iter().any(|(id, _)| *id == incident_id) {
            newest.push((incident_id, state));
        }
    }
    Ok(newest)
}

/// The incident's runs created since `since_us`, newest first.
pub async fn for_incident_since_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident_id: &str,
    since_us: i64,
    limit: u64,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::IncidentId.eq(incident_id))
        .filter(Column::CreatedAtUs.gte(since_us))
        .order_by_desc(Column::CreatedAtUs)
        .order_by_desc(Column::Id)
        .limit(limit)
        .all(conn)
        .await?)
}

/// Every run of the org on an incident that has not ended.
pub async fn live_on_incidents_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::IncidentId.is_not_null())
        .filter(Column::State.is_in(unended_states()))
        .all(conn)
        .await?)
}

/// The AutoResolve's runs that ended in `state`, newest first.
pub async fn ended_for_autoresolve_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
    state: RunState,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::AutoresolveId.eq(autoresolve_id))
        .filter(Column::State.eq(state.as_str()))
        .order_by_desc(Column::CreatedAtUs)
        .all(conn)
        .await?)
}

/// The runs this alert started that still wait for an incident analysis.
pub async fn waiting_for_alert_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    alert_id: &str,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::AlertId.eq(alert_id))
        .filter(Column::State.eq(RunState::WaitingAnalysis.as_str()))
        .all(conn)
        .await?)
}

pub async fn delete_by_org(org: &str) -> Result<u64, Error> {
    let res = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(res.rows_affected)
}

/// Moves the run only while it is in one of `from`; false when another caller moved it first.
/// Reviving a run while another run of its autoresolve is live: `DbError::UniqueViolation`.
pub async fn set_state_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    from: &[RunState],
    to: RunState,
    patch: RunPatch,
) -> Result<bool, Error> {
    let from: Vec<&str> = from.iter().map(RunState::as_str).collect();
    let update =
        patch.apply(Entity::update_many().col_expr(Column::State, Expr::value(to.as_str())));
    let res = update
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .filter(Column::State.is_in(from))
        .exec(conn)
        .await
        .map_err(unique_violation)?;
    Ok(res.rows_affected == 1)
}

/// Records where the run's Slack card is; a second post never replaces the first.
pub async fn set_slack_ref(org: &str, id: &str, slack_ref: &str) -> Result<bool, Error> {
    let res = Entity::update_many()
        .col_expr(Column::SlackRef, Expr::value(slack_ref))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .filter(Column::SlackRef.is_null())
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(res.rows_affected == 1)
}

/// Sets or clears `error` only while the run is in one of `states`; no other column moves.
pub async fn set_error_if_state_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    states: &[RunState],
    error: Option<String>,
) -> Result<bool, Error> {
    let states: Vec<&str> = states.iter().map(RunState::as_str).collect();
    let res = Entity::update_many()
        .col_expr(Column::Error, Expr::value(error))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .filter(Column::State.is_in(states))
        .exec(conn)
        .await?;
    Ok(res.rows_affected == 1)
}

/// Records which corrections the run's latest planning turn read, as a JSON array of ids.
pub async fn set_plan_corrections(org: &str, id: &str, ids_json: &str) -> Result<(), Error> {
    Entity::update_many()
        .col_expr(Column::PlanCorrections, Expr::value(ids_json))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(())
}

/// Sets the person's verdict only while the run is in one of `states` at `revision`; it bumps
/// `updated_at_us` so an open run page redraws.
pub async fn set_person_verdict_if_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    states: &[RunState],
    revision: i32,
    verdict_json: &str,
    now_us: i64,
) -> Result<bool, Error> {
    let states: Vec<&str> = states.iter().map(RunState::as_str).collect();
    let res = Entity::update_many()
        .col_expr(Column::PersonVerdict, Expr::value(verdict_json))
        .col_expr(Column::UpdatedAtUs, Expr::value(now_us))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .filter(Column::State.is_in(states))
        .filter(Column::Revision.eq(revision))
        .exec(conn)
        .await?;
    Ok(res.rows_affected == 1)
}

/// Writes the run's new connection lists and its `autoresolve_run_connections` row together.
pub async fn add_connection_with(
    txn: &DatabaseTransaction,
    org: &str,
    id: &str,
    added: AddedConnection<'_>,
) -> Result<bool, Error> {
    let res = Entity::update_many()
        .col_expr(Column::ConnectionIds, Expr::value(added.connection_ids))
        .col_expr(Column::ConnectionNames, Expr::value(added.connection_names))
        .col_expr(
            Column::AddedConnections,
            Expr::value(added.added_connections),
        )
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(txn)
        .await?;
    if res.rows_affected != 1 {
        return Ok(false);
    }
    let ids = [added.connection_id.to_string()];
    autoresolve_run_connections::insert_many_with(txn, org, id, &ids).await?;
    Ok(true)
}

/// Reads the run under a row lock, except on SQLite, which serializes writers.
pub async fn locked(
    conn: &DatabaseTransaction,
    org: &str,
    id: &str,
) -> Result<Option<Model>, Error> {
    let mut query = Entity::find_by_id(id.to_string()).filter(Column::Org.eq(org));
    if conn.get_database_backend() != DatabaseBackend::Sqlite {
        query = query.lock(LockType::Update);
    }
    Ok(query.one(conn).await?)
}

#[cfg(any(test, feature = "test-utils"))]
pub async fn create_tables_for_tests(
    db: &sea_orm::DatabaseConnection,
) -> Result<(), sea_orm::DbErr> {
    use sea_orm_migration::{MigrationTrait, SchemaManager};

    crate::table::migration::autoresolve_migration_for_test()
        .up(&SchemaManager::new(db))
        .await?;
    crate::table::migration::autoresolve_corrections_migration_for_test()
        .up(&SchemaManager::new(db))
        .await?;
    crate::table::migration::autoresolve_plan_history_migration_for_test()
        .up(&SchemaManager::new(db))
        .await?;
    crate::table::migration::autoresolve_run_incident_migration_for_test()
        .up(&SchemaManager::new(db))
        .await?;
    crate::table::migration::autoresolve_run_declined_by_migration_for_test()
        .up(&SchemaManager::new(db))
        .await?;
    crate::table::migration::autoresolve_alert_links_migration_for_test()
        .up(&SchemaManager::new(db))
        .await?;
    crate::table::migration::autoresolve_run_incident_index_migration_for_test()
        .up(&SchemaManager::new(db))
        .await
}

pub(crate) async fn list_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    filter: &RunFilter,
    page: u64,
    page_size: u64,
) -> Result<(Vec<Model>, u64), Error> {
    let paginator = filtered(org, filter)
        .order_by_desc(Column::CreatedAtUs)
        .order_by_desc(Column::Id)
        .paginate(conn, page_size.max(1));
    let total = paginator.num_items().await?;
    Ok((paginator.fetch_page(page).await?, total))
}

fn set<V: Into<SimpleExpr>>(
    update: UpdateMany<Entity>,
    col: Column,
    value: Option<V>,
) -> UpdateMany<Entity> {
    match value {
        Some(v) => update.col_expr(col, Expr::value(v)),
        None => update,
    }
}

fn unique_violation(e: sea_orm::DbErr) -> Error {
    match e.sql_err() {
        Some(SqlErr::UniqueConstraintViolation(_)) => Error::DbError(DbError::UniqueViolation),
        _ => e.into(),
    }
}

fn live_states() -> Vec<&'static str> {
    [
        RunState::Investigating,
        RunState::Proceeding,
        RunState::Checking,
    ]
    .iter()
    .map(RunState::as_str)
    .collect()
}

/// The states the two "one run that has not ended" unique indexes count.
fn unended_states() -> Vec<&'static str> {
    let mut states = live_states();
    states.push(RunState::WaitingApproval.as_str());
    states.push(RunState::WaitingAnalysis.as_str());
    states
}

fn filtered(org: &str, filter: &RunFilter) -> Select<Entity> {
    let mut cond = Condition::all().add(Column::Org.eq(org));
    if !filter.states.is_empty() {
        cond = cond.add(Column::State.is_in(filter.states.iter().map(RunState::as_str)));
    }
    if let Some(requester) = &filter.requester {
        cond = cond.add(Column::Requester.eq(requester.as_str()));
    }
    if let Some(autoresolve_id) = &filter.autoresolve_id {
        cond = cond.add(Column::AutoresolveId.eq(autoresolve_id.as_str()));
    }
    if let Some(alert_id) = &filter.alert_id {
        cond = cond.add(Column::AlertId.eq(alert_id.as_str()));
    }
    if let Some(incident_id) = &filter.incident_id {
        cond = cond.add(Column::IncidentId.eq(incident_id.as_str()));
    }
    if let Some(from_us) = filter.from_us {
        cond = cond.add(Column::CreatedAtUs.gte(from_us));
    }
    if let Some(to_us) = filter.to_us {
        cond = cond.add(Column::CreatedAtUs.lt(to_us));
    }
    if let Some(q) = &filter.q {
        let pattern = format!("%{}%", escape_like_prefix(&q.to_lowercase()));
        cond = cond.add(
            Expr::expr(Func::lower(Expr::col((Entity, Column::Goal))))
                .like(LikeExpr::new(pattern).escape('\\')),
        );
    }
    if let Some(connection_id) = &filter.connection_id {
        cond = cond.add(Expr::exists(chose_connection(org, connection_id)));
    }
    Entity::find().filter(cond)
}

fn chose_connection(org: &str, connection_id: &str) -> sea_orm::sea_query::SelectStatement {
    Query::select()
        .expr(Expr::val(1))
        .from(chosen::Entity)
        .and_where(Expr::col((chosen::Entity, chosen::Column::Org)).eq(org))
        .and_where(Expr::col((chosen::Entity, chosen::Column::ConnectionId)).eq(connection_id))
        .and_where(Expr::col((chosen::Entity, chosen::Column::RunId)).equals((Entity, Column::Id)))
        .to_owned()
}

#[cfg(test)]
mod tests {
    use config::meta::autoresolve::{RunState, TriggerKind};

    use super::*;
    use crate::table::{
        autoresolve_test_support::{backends, drop_schema},
        entity::autoresolve_steps,
    };

    const NOW: i64 = 1_000_000_000_000;

    fn new_run(id: &str) -> NewRun {
        NewRun {
            id: id.into(),
            org: "acme".into(),
            region: "default".into(),
            autoresolve_id: None,
            goal: "restart the stuck pod".into(),
            connection_ids: "[]".into(),
            connection_names: "{}".into(),
            trigger_kind: TriggerKind::Person,
            trigger_context: None,
            requester: "dana@acme.com".into(),
            turn_identity: "dana@acme.com".into(),
            session_id: "sess".into(),
            approval_channel: "screen".into(),
            turn_deadline_us: None,
            idempotency_key: format!("key-{id}"),
            incident_id: None,
            analysis_run_id: None,
            alert_id: None,
            now_us: 1,
        }
    }

    async fn waiting(db: &sea_orm::DatabaseConnection, id: &str, region: &str, deadline: i64) {
        let run = NewRun {
            region: region.into(),
            ..new_run(id)
        };
        insert_with(db, run).await.unwrap();
        let patch = RunPatch {
            approval_deadline_us: Some(Some(deadline)),
            updated_at_us: NOW,
            ..Default::default()
        };
        assert!(
            set_state_with(
                db,
                "acme",
                id,
                &[RunState::Investigating],
                RunState::WaitingApproval,
                patch
            )
            .await
            .unwrap()
        );
    }

    #[tokio::test]
    async fn a_case_reads_its_runs_newest_first_and_the_case_list_its_live_ones() {
        for (backend, db, schema) in backends().await {
            // An incident holds one live run at a time, so each ended run ends before the next.
            for (id, incident_id, at, ends) in [
                ("before", Some("c1"), 5, true),
                ("r1", Some("c1"), 10, true),
                ("r2", Some("c1"), 10, false),
                ("r3", Some("c2"), 30, false),
                ("free", None, 40, false),
            ] {
                let run = NewRun {
                    incident_id: incident_id.map(str::to_string),
                    now_us: at,
                    ..new_run(id)
                };
                insert_with(&db, run).await.unwrap();
                let ended = RunPatch {
                    ended_at_us: Some(Some(at + 1)),
                    updated_at_us: at + 1,
                    ..Default::default()
                };
                let from = [RunState::Investigating];
                if ends {
                    set_state_with(&db, "acme", id, &from, RunState::Worked, ended)
                        .await
                        .unwrap();
                }
            }
            let ids = |runs: Vec<Model>| runs.into_iter().map(|r| r.id).collect::<Vec<_>>();
            let since = for_incident_since_with(&db, "acme", "c1", 10, 20)
                .await
                .unwrap();
            assert_eq!(ids(since), ["r2", "r1"], "{backend}");
            let capped = for_incident_since_with(&db, "acme", "c1", 10, 1)
                .await
                .unwrap();
            assert_eq!(ids(capped), ["r2"], "{backend}");
            let mut live = ids(live_on_incidents_with(&db, "acme").await.unwrap());
            live.sort();
            assert_eq!(live, ["r2", "r3"], "{backend}");
            let cases = ["c1".to_string(), "c2".to_string(), "c9".to_string()];
            let newest = newest_states_with(&db, "acme", &cases, 10).await.unwrap();
            let want = [("c1", "investigating"), ("c2", "investigating")];
            let want: Vec<(String, String)> =
                want.map(|(c, s)| (c.to_string(), s.to_string())).into();
            assert_eq!(newest.len(), 2, "{backend}");
            assert!(want.iter().all(|w| newest.contains(w)), "{backend}");
            for (requester, want) in [
                ("system", vec!["r3", "r2", "r1"]),
                ("dana@acme.com", vec![]),
            ] {
                let rows =
                    not_requested_on_incidents_since_with(&db, "acme", requester, &cases, 10);
                assert_eq!(ids(rows.await.unwrap()), want, "{backend} {requester}");
            }
            drop_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_run_waiting_for_its_analysis_holds_its_autoresolve_and_its_incident() {
        for (backend, db, schema) in backends().await {
            let parked = NewRun {
                autoresolve_id: Some("f1".into()),
                incident_id: Some("i1".into()),
                analysis_run_id: Some("a1".into()),
                ..new_run("r1")
            };
            let row = insert_with(&db, parked).await.unwrap();
            assert_eq!(row.state, "waiting_analysis", "{backend}");
            let same_flow = NewRun {
                autoresolve_id: Some("f1".into()),
                ..new_run("r2")
            };
            let same_incident = NewRun {
                incident_id: Some("i1".into()),
                ..new_run("r3")
            };
            for second in [same_flow, same_incident] {
                let refused = insert_with(&db, second).await;
                let unique = matches!(refused, Err(Error::DbError(DbError::UniqueViolation)));
                assert!(unique, "{backend}: {refused:?}");
            }
            let id = |run: Option<Model>| run.map(|r| r.id);
            let r1 = Some("r1".to_string());
            let of_flow = live_for_alert_with(&db, "acme", "f1", None).await;
            assert_eq!(id(of_flow.unwrap()), r1, "{backend}");
            let of_incident = live_for_incident_with(&db, "acme", "i1").await;
            assert_eq!(id(of_incident.unwrap()), r1, "{backend}");
            let here = waiting_for_analysis_with(&db, "acme", "default", "a1").await;
            assert_eq!(id(here.unwrap()), r1, "{backend}");
            let elsewhere = waiting_for_analysis_with(&db, "acme", "eu", "a1").await;
            assert_eq!(
                id(elsewhere.unwrap()),
                None,
                "{backend}: another region's run"
            );
            let re_analysis = waiting_for_analysis_with(&db, "acme", "default", "a2").await;
            assert_eq!(
                id(re_analysis.unwrap()),
                None,
                "{backend}: another analysis"
            );

            let with_result = r#"{"analysis":{"run_id":"a1"}}"#;
            let patch = || RunPatch {
                trigger_context: Some(with_result.into()),
                updated_at_us: NOW,
                ..Default::default()
            };
            let (from, to) = ([RunState::WaitingAnalysis], RunState::Investigating);
            let first = set_state_with(&db, "acme", "r1", &from, to, patch()).await;
            assert!(first.unwrap(), "{backend}");
            let second = set_state_with(&db, "acme", "r1", &from, to, patch()).await;
            assert!(!second.unwrap(), "{backend}: a second node starts nothing");
            let started = get_with(&db, "acme", "r1").await.unwrap().unwrap();
            assert_eq!(started.trigger_context.as_deref(), Some(with_result));
            let waiting = list_waiting_analysis_with(&db, "default", None, 10).await;
            assert!(waiting.unwrap().is_empty(), "{backend}");
            drop_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn the_waiting_runs_page_through_runs_created_at_the_same_time() {
        for (backend, db, schema) in backends().await {
            for id in ["r3", "r1", "r2"] {
                let parked = NewRun {
                    analysis_run_id: Some(format!("a-{id}")),
                    ..new_run(id)
                };
                insert_with(&db, parked).await.unwrap();
            }
            insert_with(&db, new_run("r4")).await.unwrap();
            let mut seen = Vec::new();
            let mut last = None;
            loop {
                let page = list_waiting_analysis_with(&db, "default", last.as_ref(), 2).await;
                let page = page.unwrap();
                seen.extend(page.iter().map(|r| r.id.clone()));
                if page.len() < 2 {
                    break;
                }
                last = page.last().cloned();
            }
            assert_eq!(seen, ["r1", "r2", "r3"], "{backend}");
            drop_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn set_state_with_only_moves_from_the_given_states() {
        for (backend, db, schema) in backends().await {
            fn unique<T>(r: &Result<T, Error>) -> bool {
                matches!(r, Err(Error::DbError(DbError::UniqueViolation)))
            }

            let of_flow = |id: &str| NewRun {
                autoresolve_id: Some("f1".into()),
                ..new_run(id)
            };
            insert_with(&db, of_flow("r1")).await.unwrap();
            let same_key = NewRun {
                id: "r2".into(),
                ..new_run("r1")
            };
            let taken = insert_with(&db, same_key).await;
            assert!(unique(&taken), "{backend}: {taken:?}");
            let second_live = insert_with(&db, of_flow("r3")).await;
            assert!(unique(&second_live), "{backend}: {second_live:?}");
            let from = [RunState::Investigating];
            let patch = || RunPatch {
                updated_at_us: NOW,
                ..Default::default()
            };
            assert!(
                set_state_with(&db, "acme", "r1", &from, RunState::WaitingApproval, patch())
                    .await
                    .unwrap(),
                "{backend}"
            );
            let from = [RunState::WaitingApproval];
            assert!(
                set_state_with(&db, "acme", "r1", &from, RunState::Proceeding, patch())
                    .await
                    .unwrap(),
                "{backend}"
            );
            assert!(
                !set_state_with(&db, "acme", "r1", &from, RunState::Proceeding, patch())
                    .await
                    .unwrap(),
                "{backend}"
            );
            let ended = RunPatch {
                chosen_option_id: Some(Some("A".into())),
                approved_by: Some(Some("dana@acme.com".into())),
                approved_at_us: Some(Some(NOW)),
                outcome_verdict: Some(Some("worse".into())),
                outcome_explanation: Some(Some("latency up".into())),
                error: Some(Some("boom".into())),
                ended_at_us: Some(Some(NOW)),
                ..patch()
            };
            let from = [RunState::Proceeding];
            assert!(
                set_state_with(&db, "acme", "r1", &from, RunState::Worse, ended)
                    .await
                    .unwrap()
            );
            let cleared = RunPatch {
                chosen_option_id: Some(None),
                approved_by: Some(None),
                approved_at_us: Some(None),
                outcome_verdict: Some(None),
                outcome_explanation: Some(None),
                error: Some(None),
                ended_at_us: Some(None),
                ..patch()
            };
            let from = [RunState::Worse];
            insert_with(&db, of_flow("r3")).await.unwrap();
            let revived =
                set_state_with(&db, "acme", "r1", &from, RunState::Investigating, patch()).await;
            assert!(unique(&revived), "{backend}: {revived:?}");
            let r3_from = [RunState::Investigating];
            set_state_with(&db, "acme", "r3", &r3_from, RunState::Failed, patch())
                .await
                .unwrap();
            assert!(
                set_state_with(&db, "acme", "r1", &from, RunState::Investigating, cleared)
                    .await
                    .unwrap()
            );
            let row = Entity::find_by_id("r1").one(&db).await.unwrap().unwrap();
            let left = (
                row.chosen_option_id,
                row.approved_by,
                row.approved_at_us,
                row.outcome_verdict,
                row.outcome_explanation,
                row.error,
                row.ended_at_us,
            );
            assert_eq!(
                left,
                (None, None, None, None, None, None, None),
                "{backend}"
            );
            drop_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn list_with_narrows_by_connection_and_goal() {
        for (backend, db, schema) in backends().await {
            for (id, goal, chosen) in [
                ("r1", "Restart the stuck pod", "[]"),
                ("r2", "cut 50% of traffic", "[]"),
                ("r3", "cut 500 of traffic", "[]"),
                ("r4", "look at the queue", r#"["Z","X"]"#),
            ] {
                let run = NewRun {
                    goal: goal.into(),
                    connection_ids: chosen.into(),
                    ..new_run(id)
                };
                insert_with(&db, run).await.unwrap();
            }
            let step = autoresolve_steps::ActiveModel {
                id: Set("s1".into()),
                org: Set("acme".into()),
                run_id: Set("r1".into()),
                revision: Set(1),
                seq: Set(1),
                kind: Set("change".into()),
                connection_id: Set("X".into()),
                connection_name: Set("x".into()),
                tool: Set("restart".into()),
                arguments: Set("{}".into()),
                refs: Set("[]".into()),
                args_hash: Set("h".into()),
                reason: Set("r".into()),
                tool_def_hash: Set("d".into()),
                state: Set("proposed".into()),
                created_at_us: Set(1),
                ..Default::default()
            };
            step.insert(&db).await.unwrap();
            let by_connection = |c: &str| RunFilter {
                connection_id: Some(c.into()),
                ..Default::default()
            };
            let by_goal = |q: &str| RunFilter {
                q: Some(q.into()),
                ..Default::default()
            };
            let cases = [
                (by_connection("X"), vec!["r4"]),
                (by_connection("Y"), vec![]),
                (by_goal("RESTART"), vec!["r1"]),
                (by_goal("50%"), vec!["r2"]),
            ];
            for (filter, want) in cases {
                let (rows, total) = list_with(&db, "acme", &filter, 0, 10).await.unwrap();
                let ids: Vec<String> = rows.into_iter().map(|m| m.id).collect();
                assert_eq!(ids, want, "{backend} {filter:?}");
                assert_eq!(total, want.len() as u64, "{backend} {filter:?}");
            }
            let dana = "dana@acme.com";
            for (requester, chosen, since, want) in [
                (dana, "X", 0, vec!["r4"]),
                (dana, "Y", 0, vec![]),
                (dana, "X", 2, vec![]),
                ("system", "X", 0, vec![]),
            ] {
                let chosen = [chosen.to_string()];
                let rows =
                    requested_on_connections_since_with(&db, "acme", requester, &chosen, since);
                let ids: Vec<String> = rows.await.unwrap().into_iter().map(|m| m.id).collect();
                assert_eq!(ids, want, "{backend} {requester} {chosen:?} {since}");
            }
            for (requester, states, want) in [
                (
                    dana,
                    vec![RunState::Investigating],
                    vec!["r4", "r3", "r2", "r1"],
                ),
                (dana, vec![RunState::Worked, RunState::Declined], vec![]),
                ("system", vec![RunState::Investigating], vec![]),
            ] {
                let rows = requested_since_with(&db, "acme", (requester, &states), 0, 10);
                let ids: Vec<String> = rows.await.unwrap().into_iter().map(|m| m.id).collect();
                assert_eq!(ids, want, "{backend} {requester} {states:?}");
            }
            drop_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn list_waiting_past_deadline_returns_only_overdue_waiting_runs() {
        for (backend, db, schema) in backends().await {
            waiting(&db, "overdue", "default", NOW - 1).await;
            waiting(&db, "future", "default", NOW + 1).await;
            waiting(&db, "moved_on", "default", NOW - 1).await;
            waiting(&db, "elsewhere", "other", NOW - 1).await;
            let from = [RunState::WaitingApproval];
            let patch = RunPatch {
                updated_at_us: NOW,
                ..Default::default()
            };
            assert!(
                set_state_with(&db, "acme", "moved_on", &from, RunState::Proceeding, patch)
                    .await
                    .unwrap()
            );
            let ids: Vec<String> = list_waiting_past_deadline_with(&db, "default", NOW, 10)
                .await
                .unwrap()
                .into_iter()
                .map(|m| m.id)
                .collect();
            assert_eq!(ids, vec!["overdue".to_string()], "{backend}");
            drop_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn set_state_with_stores_who_declined() {
        for (backend, db, schema) in backends().await {
            insert_with(&db, new_run("r1")).await.unwrap();
            let decline = RunPatch {
                declined_by: Some("ada@acme.com".into()),
                ended_at_us: Some(Some(NOW)),
                updated_at_us: NOW,
                ..Default::default()
            };
            let from = [RunState::Investigating];
            assert!(
                set_state_with(&db, "acme", "r1", &from, RunState::Declined, decline)
                    .await
                    .unwrap(),
                "{backend}"
            );
            let row = Entity::find_by_id("r1").one(&db).await.unwrap().unwrap();
            assert_eq!(
                row.declined_by.as_deref(),
                Some("ada@acme.com"),
                "{backend}"
            );
            assert_eq!(row.ended_at_us, Some(NOW), "{backend}");
            drop_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn the_last_run_on_each_alert_comes_in_one_query_and_the_list_narrows_by_subject() {
        for (backend, db, schema) in backends().await {
            // (run, AutoResolve, alert, incident, created); an AutoResolve takes its next run
            // once one ended. `r7` is a goal a person typed on the alert: no AutoResolve.
            let runs = [
                ("r1", Some("f1"), Some("a1"), None, 10),
                ("r2", Some("f1"), Some("a1"), Some("i1"), 20),
                ("r3", Some("f1"), Some("a2"), None, 30),
                ("r4", Some("f1"), None, Some("i1"), 40),
                ("r5", Some("f2"), Some("a1"), Some("i2"), 50),
                ("r6", Some("f3"), Some("a1"), None, 60),
                ("r7", None, Some("a1"), None, 70),
            ];
            for (id, flow, alert, incident, at) in runs {
                let run = NewRun {
                    autoresolve_id: flow.map(str::to_string),
                    alert_id: alert.map(str::to_string),
                    incident_id: incident.map(str::to_string),
                    now_us: at,
                    ..new_run(id)
                };
                insert_with(&db, run).await.unwrap();
                let patch = RunPatch {
                    updated_at_us: at,
                    ..Default::default()
                };
                let (from, to) = ([RunState::Investigating], RunState::Failed);
                let ended = set_state_with(&db, "acme", id, &from, to, patch).await;
                assert!(ended.unwrap(), "{backend}: {id}");
            }

            let asked = ["f1".to_string(), "f2".to_string()];
            let last = last_by_alert_with(&db, "acme", &asked).await.unwrap();
            let mut last: Vec<_> = last.into_iter().map(|r| r.id).collect();
            last.sort();
            assert_eq!(last, ["r2", "r3", "r5"], "{backend}");
            let none = last_by_alert_with(&db, "acme", &[]).await.unwrap();
            assert!(none.is_empty(), "{backend}");

            let of_alert = RunFilter {
                alert_id: Some("a1".into()),
                ..Default::default()
            };
            let (listed, total) = list_with(&db, "acme", &of_alert, 0, 10).await.unwrap();
            let listed: Vec<_> = listed.into_iter().map(|r| r.id).collect();
            assert_eq!(listed, ["r7", "r6", "r5", "r2", "r1"], "{backend}");
            assert_eq!(total, 5, "{backend}");

            let of_incident = RunFilter {
                incident_id: Some("i1".into()),
                ..Default::default()
            };
            let (listed, total) = list_with(&db, "acme", &of_incident, 0, 10).await.unwrap();
            let listed: Vec<_> = listed.into_iter().map(|r| r.id).collect();
            assert_eq!(listed, ["r4", "r2"], "{backend}");
            assert_eq!(total, 2, "{backend}");
            drop_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn started_runs_count_per_trigger_from_the_cutoff() {
        for (backend, db, schema) in backends().await {
            for (id, trigger_kind, now_us) in [
                ("early", TriggerKind::Person, 9),
                ("p1", TriggerKind::Person, 10),
                ("p2", TriggerKind::Person, 11),
                ("a1", TriggerKind::Alert, 10),
            ] {
                let run = NewRun {
                    trigger_kind,
                    now_us,
                    ..new_run(id)
                };
                insert_with(&db, run).await.unwrap();
            }
            for (trigger, expected) in [
                (TriggerKind::Person, 2),
                (TriggerKind::Alert, 1),
                (TriggerKind::Incident, 0),
            ] {
                let count = count_started_since(&db, trigger, 10).await.unwrap();
                assert_eq!(count, expected, "{backend}");
            }
            drop_schema(schema).await;
        }
    }
}
