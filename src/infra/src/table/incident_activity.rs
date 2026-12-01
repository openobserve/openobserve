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

use std::sync::OnceLock;

use config::{
    ider,
    meta::{
        alerts::{
            housekeeping::HousekeepingKind,
            incidents::{
                ActivityKind, ActivityOrigin, ActivitySnapshot, ActorKind, AutoResolveActivity,
                Consumer, affected_services,
            },
            recovery::transitions::CheckState,
        },
        autoresolve::{PlatformVerdict, Verdict},
        triggers::{Trigger, TriggerModule},
    },
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseBackend, DatabaseTransaction, DbErr,
    EntityTrait, FromQueryResult, QueryFilter, QueryOrder, QuerySelect, Set, Statement,
    TransactionTrait, Value,
};

use super::{alert_incidents, entity, incident_field_values, incident_recovery_checks, users};
use crate::{db::clock_micros, scheduler};

tokio::task_local! {
    static ORIGIN: ScopedOrigin;
}

#[cfg(test)]
tokio::task_local! {
    static ENABLED: bool;
}

const SECOND_US: i64 = 1_000_000;
const LEASE_US: i64 = 60 * SECOND_US;
const DUE_LIMIT: i64 = 200;
static GATE: OnceLock<fn() -> bool> = OnceLock::new();
static NUDGE: OnceLock<fn(&str, &str)> = OnceLock::new();

struct ScopedOrigin {
    org: String,
    incident: String,
    origin: ActivityOrigin,
}

pub struct Lease<'a> {
    pub org: &'a str,
    pub incident: &'a str,
    pub consumer: Consumer,
    pub owner: &'a str,
}

impl Lease<'_> {
    fn statement<const N: usize>(&self, sql: &str, extra: [Value; N]) -> Statement {
        let key = [
            self.org.into(),
            self.incident.into(),
            self.consumer.as_str().into(),
            self.owner.into(),
        ];
        Statement::from_sql_and_values(DatabaseBackend::Postgres, sql, key.into_iter().chain(extra))
    }
}

pub fn install_gate(enabled: fn() -> bool) {
    GATE.get_or_init(|| enabled);
}

pub fn install_nudge(nudge: fn(&str, &str)) {
    NUDGE.get_or_init(|| nudge);
}

pub fn nudge_if_recorded(org: &str, incident: &str, recorded: bool) {
    if recorded && let Some(nudge) = NUDGE.get() {
        nudge(org, incident);
    }
}

#[cfg(test)]
pub(super) async fn with_enabled<T>(
    enabled: bool,
    future: impl std::future::Future<Output = T>,
) -> T {
    ENABLED.scope(enabled, future).await
}

pub(super) async fn lock_incident(
    txn: &DatabaseTransaction,
    org: &str,
    incident: &str,
) -> Result<Option<entity::alert_incidents::Model>, DbErr> {
    if !enabled() {
        return Ok(None);
    }
    alert_incidents::get_locked(txn, org, incident).await
}

pub async fn with_origin<T>(
    org: &str,
    incident: &str,
    origin: &ActivityOrigin,
    future: impl std::future::Future<Output = T>,
) -> T {
    ORIGIN
        .scope(
            ScopedOrigin {
                org: org.to_owned(),
                incident: incident.to_owned(),
                origin: origin.clone(),
            },
            future,
        )
        .await
}

pub async fn record_in(
    txn: &DatabaseTransaction,
    org: &str,
    incident: &str,
    kind: ActivityKind,
    actor: (ActorKind, Option<String>),
    detail: Option<String>,
    occurred_at: i64,
) -> Result<bool, DbErr> {
    let Some(row) = lock_incident(txn, org, incident).await? else {
        return Ok(false);
    };
    record_locked_in(txn, row, kind, actor, detail, occurred_at, None).await
}

pub(super) async fn record_resolved_in(
    txn: &DatabaseTransaction,
    row: &entity::alert_incidents::Model,
    actor: Option<&str>,
    at: i64,
) -> Result<(), DbErr> {
    // Muted and on-call closes can omit the normal timeline event.
    record_locked_in(
        txn,
        row.clone(),
        ActivityKind::Resolved,
        ActorKind::of_user(actor),
        None,
        at,
        None,
    )
    .await?;
    Ok(())
}

pub(super) async fn has_resolved_at(
    txn: &DatabaseTransaction,
    row: &entity::alert_incidents::Model,
) -> Result<bool, DbErr> {
    use entity::incident_activity::{Column, Entity};
    let Some(at) = row.resolved_at else {
        return Ok(false);
    };
    Ok(Entity::find()
        .filter(Column::OrgId.eq(&row.org_id))
        .filter(Column::IncidentId.eq(&row.id))
        .filter(Column::Kind.eq(ActivityKind::Resolved.as_str()))
        .filter(Column::OccurredAt.eq(at))
        .select_only()
        .column(Column::Id)
        .into_tuple::<String>()
        .one(txn)
        .await?
        .is_some())
}

pub(super) async fn record_locked_in(
    txn: &DatabaseTransaction,
    incident: entity::alert_incidents::Model,
    kind: ActivityKind,
    (actor_kind, actor_id): (ActorKind, Option<String>),
    detail: Option<String>,
    occurred_at: i64,
    verdict: Option<PlatformVerdict>,
) -> Result<bool, DbErr> {
    use entity::incident_activity::{self, Column};

    let org = incident.org_id.clone();
    let incident_id = incident.id.clone();
    let origin = ORIGIN
        .try_with(|scope| {
            (scope.org == org && scope.incident == incident_id).then(|| scope.origin.clone())
        })
        .ok()
        .flatten();
    if kind == ActivityKind::Opened
        && incident_activity::Entity::find()
            .filter(Column::OrgId.eq(&org))
            .filter(Column::IncidentId.eq(&incident_id))
            .filter(Column::Kind.eq(kind.as_str()))
            .select_only()
            .column(Column::Id)
            .into_tuple::<String>()
            .one(txn)
            .await?
            .is_some()
    {
        return Ok(false);
    }

    let actor_id = match actor_id {
        Some(email) if origin.is_none() && email.contains('@') => {
            users::get_id_by_email_with(txn, &email)
                .await
                .map_err(|error| DbErr::Custom(error.to_string()))?
        }
        id => id,
    };
    // Recovery may change again before fanout consumes the activity.
    let measured_end = match kind {
        ActivityKind::Resolved | ActivityKind::RecoveryHeld if !incident.security_case => {
            measured_recovery_end(txn, &incident).await?
        }
        _ => None,
    };
    let mut snapshot = snapshot(txn, &incident, measured_end).await?;
    if ActivityKind::is_autoresolve(kind.as_str())
        && let Some(run_id) = &detail
    {
        snapshot.autoresolve = Some(autoresolve_snapshot(txn, &org, run_id, verdict).await?);
    }
    let snapshot =
        serde_json::to_string(&snapshot).map_err(|error| DbErr::Custom(error.to_string()))?;
    let now = clock_micros(txn).await?;
    let n = incident.activity_n + 1;
    let mut active: entity::alert_incidents::ActiveModel = incident.into();
    active.activity_n = Set(n);
    active.update(txn).await?;

    let id = ider::uuid();
    let (actor_kind, actor_id, root_id, depth) = match origin {
        Some(origin) => (
            origin.actor_kind,
            Some(origin.actor_id),
            origin.root_id,
            origin.depth,
        ),
        None => (actor_kind, actor_id, id.clone(), 0),
    };
    incident_activity::ActiveModel {
        id: Set(id),
        org_id: Set(org.clone()),
        incident_id: Set(incident_id.clone()),
        n: Set(n),
        kind: Set(kind.as_str().to_owned()),
        occurred_at: Set(occurred_at),
        actor_kind: Set(actor_kind.as_str().to_owned()),
        actor_id: Set(actor_id),
        snapshot: Set(snapshot),
        detail: Set(detail),
        root_id: Set(root_id),
        depth: Set(depth),
        created_at: Set(now),
    }
    .insert(txn)
    .await?;

    if insert_cursors(txn, &org, &incident_id, n - 1, now).await? {
        arm_sweep(txn, &org, now).await?;
        arm_grading_reconcile(txn, &org, now).await?;
    }
    Ok(true)
}

pub async fn arm_sweep(conn: &impl ConnectionTrait, org: &str, now: i64) -> Result<(), DbErr> {
    scheduler::push_if_missing_with(
        conn,
        &Trigger {
            org: org.to_owned(),
            module: TriggerModule::IncidentHousekeeping,
            module_key: HousekeepingKind::Fanout(org.to_owned()).key(),
            next_run_at: now,
            ..Default::default()
        },
    )
    .await
}

pub async fn arm_grading_reconcile(
    conn: &impl ConnectionTrait,
    org: &str,
    now: i64,
) -> Result<(), DbErr> {
    scheduler::push_if_missing_with(
        conn,
        &Trigger {
            org: org.to_owned(),
            module: TriggerModule::IncidentHousekeeping,
            module_key: HousekeepingKind::GradeReconcile(org.to_owned()).key(),
            next_run_at: now,
            ..Default::default()
        },
    )
    .await
}

pub async fn claim(
    conn: &impl ConnectionTrait,
    lease: &Lease<'_>,
    now: i64,
) -> Result<Option<i64>, DbErr> {
    let sql =
        "UPDATE incident_activity_cursors SET lease_owner = $4, lease_until = $5, updated_at = $6
               WHERE org_id = $1 AND incident_id = $2 AND consumer = $3
               AND (lease_until IS NULL OR lease_until < $6) AND next_at <= $6 RETURNING n";
    conn.query_one(lease.statement(sql, [(now + LEASE_US).into(), now.into()]))
        .await?
        .map(|row| row.try_get("", "n"))
        .transpose()
}

pub async fn ensure_grading_cursor(
    db: &impl TransactionTrait,
    org: &str,
    incident: &str,
    now: i64,
) -> Result<(), DbErr> {
    let txn = db.begin().await?;
    if let Some(row) = alert_incidents::get_locked(&txn, org, incident).await? {
        txn.execute(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            "INSERT INTO incident_activity_cursors
             (org_id, incident_id, consumer, n, attempts, next_at, updated_at)
             VALUES ($1, $2, $3, $4, 0, $5, $5) ON CONFLICT DO NOTHING",
            [
                org.into(),
                incident.into(),
                Consumer::Grading.as_str().into(),
                row.activity_n.into(),
                now.into(),
            ],
        ))
        .await?;
    }
    txn.commit().await
}

pub async fn renew(
    conn: &impl ConnectionTrait,
    lease: &Lease<'_>,
    now: i64,
) -> Result<bool, DbErr> {
    let sql = "UPDATE incident_activity_cursors SET lease_until = $5, updated_at = $6
               WHERE org_id = $1 AND incident_id = $2 AND consumer = $3 AND lease_owner = $4
               AND lease_until >= $6";
    update_lease(
        conn,
        lease.statement(sql, [(now + LEASE_US).into(), now.into()]),
    )
    .await
}

pub async fn advance(
    conn: &impl ConnectionTrait,
    lease: &Lease<'_>,
    to_n: i64,
    now: i64,
) -> Result<bool, DbErr> {
    let sql = "UPDATE incident_activity_cursors SET n = $5, lease_owner = NULL, lease_until = NULL,
               attempts = 0, next_at = $6, last_error = NULL, updated_at = $6
               WHERE org_id = $1 AND incident_id = $2 AND consumer = $3 AND lease_owner = $4
               AND n < $5";
    update_lease(conn, lease.statement(sql, [to_n.into(), now.into()])).await
}

pub async fn release(
    conn: &impl ConnectionTrait,
    lease: &Lease<'_>,
    now: i64,
) -> Result<bool, DbErr> {
    let sql = "UPDATE incident_activity_cursors SET lease_owner = NULL, lease_until = NULL, updated_at = $5
               WHERE org_id = $1 AND incident_id = $2 AND consumer = $3 AND lease_owner = $4";
    update_lease(conn, lease.statement(sql, [now.into()])).await
}

pub async fn fail(
    conn: &impl ConnectionTrait,
    lease: &Lease<'_>,
    now: i64,
    retry_after: Option<i64>,
    error: &str,
) -> Result<bool, DbErr> {
    let sql = "UPDATE incident_activity_cursors SET attempts = attempts + 1,
               next_at = $5 + COALESCE($6, LEAST(30000000 * (1::bigint << LEAST(attempts, 6)), 1800000000)),
               lease_owner = NULL, lease_until = NULL, last_error = $7, updated_at = $5
               WHERE org_id = $1 AND incident_id = $2 AND consumer = $3 AND lease_owner = $4";
    update_lease(
        conn,
        lease.statement(sql, [now.into(), retry_after.into(), error.into()]),
    )
    .await
}

pub async fn due(
    db: &impl TransactionTrait,
    org: &str,
    now: i64,
) -> Result<Vec<entity::incident_activity_cursors::Model>, DbErr> {
    let txn = db.begin().await?;
    let sql = "SELECT c.* FROM incident_activity_cursors c JOIN alert_incidents i
               ON i.org_id = c.org_id AND i.id = c.incident_id
               WHERE c.org_id = $1 AND i.activity_n > c.n AND c.next_at <= $2
               AND (c.lease_until IS NULL OR c.lease_until < $2)
               ORDER BY c.next_at LIMIT $3 FOR UPDATE OF c SKIP LOCKED";
    let statement = Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        sql,
        [org.into(), now.into(), DUE_LIMIT.into()],
    );
    let rows = entity::incident_activity_cursors::Model::find_by_statement(statement)
        .all(&txn)
        .await?;
    txn.commit().await?;
    Ok(rows)
}

pub async fn at(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
    n: i64,
) -> Result<Option<entity::incident_activity::Model>, DbErr> {
    use entity::incident_activity::{Column, Entity};

    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
        .filter(Column::N.eq(n))
        .one(conn)
        .await
}

pub async fn after(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
    from_n: i64,
    limit: u64,
) -> Result<Vec<entity::incident_activity::Model>, DbErr> {
    use entity::incident_activity::{Column, Entity};

    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
        .filter(Column::N.gt(from_n))
        .order_by_asc(Column::N)
        .limit(limit)
        .all(conn)
        .await
}

pub async fn person_acted_since(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
    since: i64,
) -> Result<bool, DbErr> {
    use entity::incident_activity::{Column, Entity};

    Ok(Entity::find()
        .select_only()
        .column(Column::N)
        .filter(Column::OrgId.eq(org))
        .filter(Column::IncidentId.eq(incident))
        .filter(Column::ActorKind.eq(ActorKind::Person.as_str()))
        .filter(Column::OccurredAt.gte(since))
        .into_tuple::<i64>()
        .one(conn)
        .await?
        .is_some())
}

pub async fn delete_by_org(conn: &impl ConnectionTrait, org: &str) -> Result<(), DbErr> {
    use entity::{incident_activity, incident_activity_cursors};

    incident_activity_cursors::Entity::delete_many()
        .filter(incident_activity_cursors::Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    incident_activity::Entity::delete_many()
        .filter(incident_activity::Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

pub(super) fn enabled() -> bool {
    #[cfg(test)]
    if let Ok(enabled) = ENABLED.try_with(|enabled| *enabled) {
        return enabled;
    }
    GATE.get().is_some_and(|gate| gate())
}

async fn measured_recovery_end(
    conn: &impl ConnectionTrait,
    incident: &entity::alert_incidents::Model,
) -> Result<Option<i64>, DbErr> {
    let Some(attempt) = &incident.fix_attempt_id else {
        return Ok(None);
    };
    let checks = incident_recovery_checks::list(conn, &incident.org_id, &incident.id).await?;
    Ok(verified_impact_end(
        checks
            .iter()
            .filter(|check| &check.attempt_id == attempt)
            .map(|check| (CheckState::parse(&check.state), check.pass_started_at)),
    ))
}

fn verified_impact_end(
    checks: impl IntoIterator<Item = (Option<CheckState>, Option<i64>)>,
) -> Option<i64> {
    let mut end = None;
    for (state, pass_started_at) in checks {
        if !matches!(state, Some(CheckState::Soaking | CheckState::Held)) {
            return None;
        }
        end = end.max(Some(pass_started_at?));
    }
    end
}

async fn snapshot(
    txn: &DatabaseTransaction,
    incident: &entity::alert_incidents::Model,
    measured_end: Option<i64>,
) -> Result<ActivitySnapshot, DbErr> {
    let topology = incident
        .topology_context
        .clone()
        .and_then(|value| serde_json::from_value(value).ok());
    Ok(ActivitySnapshot {
        severity: incident.severity.clone(),
        phase: incident.status.clone(),
        owner_team_id: incident.owner_team_id.clone(),
        type_id: incident.incident_type_id.clone(),
        services: affected_services(&incident.group_values, topology.as_ref()),
        fields: incident_field_values::snapshot_fields(txn, incident).await?,
        security_case: incident.security_case,
        impact_start_us: incident.impact_start_at,
        impact_end_us: incident.impact_end_at,
        measured_recovery_end_us: measured_end,
        customer_impact: incident.customer_impact.clone(),
        cause_class: incident.resolution_cause.clone(),
        autoresolve: None,
    })
}

async fn autoresolve_snapshot(
    txn: &DatabaseTransaction,
    org: &str,
    run_id: &str,
    verdict: Option<PlatformVerdict>,
) -> Result<AutoResolveActivity, DbErr> {
    use entity::autoresolve_runs::{Column, Entity};

    let run = Entity::find_by_id(run_id)
        .filter(Column::Org.eq(org))
        .select_only()
        .columns([
            Column::Revision,
            Column::PlatformVerdict,
            Column::OutcomeVerdict,
        ])
        .into_tuple::<(i32, Option<String>, Option<String>)>()
        .one(txn)
        .await?;
    let Some((revision, platform, agent)) = run else {
        return Ok(AutoResolveActivity {
            run_revision: None,
            platform_verdict: verdict,
            agent_verdict: None,
        });
    };
    let platform_verdict = match verdict {
        Some(verdict) => Some(verdict),
        None => platform
            .map(serde_json::Value::String)
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| DbErr::Custom(error.to_string()))?,
    };
    let agent_verdict = agent
        .map(serde_json::Value::String)
        .map(serde_json::from_value::<Verdict>)
        .transpose()
        .map_err(|error| DbErr::Custom(error.to_string()))?;
    Ok(AutoResolveActivity {
        run_revision: Some(revision),
        platform_verdict,
        agent_verdict,
    })
}

async fn insert_cursors(
    txn: &DatabaseTransaction,
    org: &str,
    incident: &str,
    n: i64,
    now: i64,
) -> Result<bool, DbErr> {
    let mut inserted = false;
    for consumer in Consumer::ALL {
        let sql = "INSERT INTO incident_activity_cursors
                   (org_id, incident_id, consumer, n, attempts, next_at, updated_at)
                   VALUES ($1, $2, $3, $4, 0, $5, $5) ON CONFLICT DO NOTHING";
        let statement = Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            sql,
            [
                org.into(),
                incident.into(),
                consumer.as_str().into(),
                n.into(),
                now.into(),
            ],
        );
        inserted |= txn.execute(statement).await?.rows_affected() > 0;
    }
    Ok(inserted)
}

async fn update_lease(conn: &impl ConnectionTrait, statement: Statement) -> Result<bool, DbErr> {
    Ok(conn.execute(statement).await?.rows_affected() == 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_current_check_must_have_measured_recovery() {
        use CheckState::{Checking, Held, Soaking};

        assert_eq!(verified_impact_end([]), None);
        assert_eq!(verified_impact_end([(Some(Checking), Some(3))]), None);
        assert_eq!(verified_impact_end([(Some(Soaking), None)]), None);
        assert_eq!(
            verified_impact_end([(Some(Soaking), Some(3)), (Some(Held), Some(5))]),
            Some(5)
        );
        assert_eq!(
            verified_impact_end([(Some(Soaking), Some(3)), (Some(Checking), Some(5))]),
            None
        );
    }
}
