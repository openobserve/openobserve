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

use std::collections::HashMap;

use config::{
    ider,
    meta::{
        alerts::{
            housekeeping::HousekeepingKind,
            incident_workflows::{Action, MAX_ACTIONS},
        },
        triggers::{Trigger, TriggerModule},
    },
};
use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, DatabaseBackend, DatabaseConnection, DbErr,
    EntityTrait, FromQueryResult, QueryFilter, QueryOrder, QuerySelect, Select, Set, Statement,
    TransactionTrait,
};

use super::entity::{
    incident_activity, incident_workflow_actions as action,
    incident_workflow_runs::{Column, Entity, Model},
    incident_workflows,
};
pub use super::incident_workflow_actions::{
    ActionResult, actions, begin_notification, mark_action, next_pending,
};

const LEASE_US: i64 = 60_000_000;
const PAGE_SIZE: usize = 30;

#[derive(Default)]
pub struct Stats {
    pub runs_30d: u64,
    pub last_run: Option<Model>,
    pub failures_24h: u64,
    pub last_error: Option<String>,
}

#[derive(FromQueryResult)]
struct StatsRow {
    workflow_id: String,
    runs_30d: i64,
    failures_24h: i64,
    last_error: Option<String>,
}

pub async fn insert_run_once(
    db: &DatabaseConnection,
    workflow: &incident_workflows::Model,
    activity: &incident_activity::Model,
    now: i64,
) -> Result<Option<Model>, DbErr> {
    let id = ider::uuid();
    let actions = action_rows(&id, &workflow.actions, now)?;
    let txn = db.begin().await?;
    let statement = Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "WITH current_workflow AS (
             SELECT id FROM incident_workflows WHERE org_id = $2 AND id = $3
                 AND updated_at = $10 AND enabled FOR SHARE
         )
         INSERT INTO incident_workflow_runs
             (id, org_id, workflow_id, name, incident_id, activity_id, root_id, depth, state, created_at)
         SELECT $1, $2, id, $4, $5, $6, $7, $8, 'pending', $9 FROM current_workflow
         ON CONFLICT (workflow_id, activity_id) DO NOTHING RETURNING *",
        [
            id.into(),
            activity.org_id.as_str().into(),
            workflow.id.as_str().into(),
            workflow.name.as_str().into(),
            activity.incident_id.as_str().into(),
            activity.id.as_str().into(),
            activity.root_id.as_str().into(),
            activity.depth.into(),
            now.into(),
            workflow.updated_at.into(),
        ],
    );
    let run = txn
        .query_one(statement)
        .await?
        .map(|row| Model::from_query_result(&row, ""))
        .transpose()?;
    if run.is_some() {
        action::Entity::insert_many(actions).exec(&txn).await?;
        arm_reclaim(&txn, &activity.org_id, now).await?;
    }
    txn.commit().await?;
    Ok(run)
}

pub async fn claim_run(
    conn: &impl ConnectionTrait,
    run_id: &str,
    owner: &str,
    now: i64,
) -> Result<Option<Model>, DbErr> {
    conn.query_one(Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "UPDATE incident_workflow_runs SET lease_owner = $2, lease_until = $4
         WHERE id = $1 AND state = 'pending' AND (lease_until IS NULL OR lease_until < $3)
         RETURNING *",
        [
            run_id.into(),
            owner.into(),
            now.into(),
            (now + LEASE_US).into(),
        ],
    ))
    .await?
    .map(|row| Model::from_query_result(&row, ""))
    .transpose()
}

pub async fn renew(
    conn: &impl ConnectionTrait,
    run_id: &str,
    owner: &str,
    now: i64,
) -> Result<bool, DbErr> {
    let changed = conn
        .execute(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            "UPDATE incident_workflow_runs SET lease_until = $4
         WHERE id = $1 AND lease_owner = $2 AND state = 'pending' AND lease_until >= $3",
            [
                run_id.into(),
                owner.into(),
                now.into(),
                (now + LEASE_US).into(),
            ],
        ))
        .await?;
    Ok(changed.rows_affected() == 1)
}

pub async fn release(
    conn: &impl ConnectionTrait,
    run_id: &str,
    owner: &str,
) -> Result<bool, DbErr> {
    let changed = conn
        .execute(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            "UPDATE incident_workflow_runs SET lease_owner = NULL, lease_until = NULL
         WHERE id = $1 AND lease_owner = $2 AND state = 'pending'",
            [run_id.into(), owner.into()],
        ))
        .await?;
    Ok(changed.rows_affected() == 1)
}

pub async fn finish(
    conn: &impl ConnectionTrait,
    run: &Model,
    state: &str,
    now: i64,
) -> Result<bool, DbErr> {
    let changed = conn
        .execute(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            "UPDATE incident_workflow_runs SET state = $3, ended_at = $4,
             lease_owner = NULL, lease_until = NULL
         WHERE id = $1 AND lease_owner = $2 AND state = 'pending' AND lease_until >= $4",
            [
                run.id.as_str().into(),
                run.lease_owner.as_deref().into(),
                state.into(),
                now.into(),
            ],
        ))
        .await?;
    Ok(changed.rows_affected() == 1)
}

pub async fn due(
    conn: &impl ConnectionTrait,
    org: &str,
    now: i64,
    limit: u64,
) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::State.eq("pending"))
        .filter(
            Condition::any()
                .add(Column::LeaseUntil.is_null())
                .add(Column::LeaseUntil.lt(now)),
        )
        .order_by_asc(Column::CreatedAt)
        .order_by_asc(Column::Id)
        .limit(limit)
        .all(conn)
        .await
}

pub async fn arm_reclaim(conn: &impl ConnectionTrait, org: &str, now: i64) -> Result<(), DbErr> {
    crate::scheduler::push_if_missing_with(
        conn,
        &Trigger {
            org: org.to_owned(),
            module: TriggerModule::IncidentHousekeeping,
            module_key: HousekeepingKind::WorkflowRuns(org.to_owned()).key(),
            next_run_at: now,
            ..Default::default()
        },
    )
    .await
}

pub async fn runs_page(
    conn: &impl ConnectionTrait,
    org: &str,
    workflow_id: &str,
    cursor: Option<&str>,
) -> Result<(Vec<Model>, Option<String>), DbErr> {
    let mut query = for_workflow(org, workflow_id);
    if let Some(cursor) = cursor {
        let Some(boundary) = for_workflow(org, workflow_id)
            .filter(Column::Id.eq(cursor))
            .one(conn)
            .await?
        else {
            return Ok((Vec::new(), None));
        };
        query = query.filter(
            Condition::any()
                .add(Column::CreatedAt.lt(boundary.created_at))
                .add(
                    Condition::all()
                        .add(Column::CreatedAt.eq(boundary.created_at))
                        .add(Column::Id.lt(boundary.id)),
                ),
        );
    }
    let mut rows = query
        .order_by_desc(Column::CreatedAt)
        .order_by_desc(Column::Id)
        .limit(PAGE_SIZE as u64 + 1)
        .all(conn)
        .await?;
    let next_cursor = if rows.len() > PAGE_SIZE {
        rows.truncate(PAGE_SIZE);
        rows.last().map(|row| row.id.clone())
    } else {
        None
    };
    Ok((rows, next_cursor))
}

pub async fn stats(
    conn: &impl ConnectionTrait,
    org: &str,
    since_30d: i64,
    since_24h: i64,
) -> Result<HashMap<String, Stats>, DbErr> {
    let failures = failures_since(conn, org, since_30d, since_24h).await?;
    let mut stats: HashMap<_, _> = failures
        .into_iter()
        .map(|row| {
            (
                row.workflow_id,
                Stats {
                    runs_30d: row.runs_30d as u64,
                    failures_24h: row.failures_24h as u64,
                    last_error: row.last_error,
                    ..Stats::default()
                },
            )
        })
        .collect();
    let statement = Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "SELECT latest.* FROM incident_workflows w
         CROSS JOIN LATERAL (
             SELECT r.* FROM incident_workflow_runs r
             WHERE r.org_id = w.org_id AND r.workflow_id = w.id
             ORDER BY r.created_at DESC, r.id DESC LIMIT 1
         ) latest WHERE w.org_id = $1",
        [org.into()],
    );
    for row in Model::find_by_statement(statement).all(conn).await? {
        let key = row.workflow_id.clone();
        stats.entry(key).or_default().last_run = Some(row);
    }
    Ok(stats)
}

pub async fn delete_by_org(conn: &impl ConnectionTrait, org: &str) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

async fn failures_since(
    conn: &impl ConnectionTrait,
    org: &str,
    since_30d: i64,
    since_24h: i64,
) -> Result<Vec<StatsRow>, DbErr> {
    let statement = Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "SELECT w.id AS workflow_id, recent.runs_30d, failed.failures_24h, failed.last_error
         FROM incident_workflows w
         CROSS JOIN LATERAL (
             SELECT COUNT(*) AS runs_30d FROM incident_workflow_runs r
             WHERE r.org_id = w.org_id AND r.workflow_id = w.id AND r.created_at >= $2
         ) recent
         CROSS JOIN LATERAL (
             SELECT COUNT(DISTINCT r.id) AS failures_24h,
                 (ARRAY_AGG(a.error ORDER BY a.updated_at DESC, r.id DESC, a.position DESC))[1]
                     AS last_error
             FROM incident_workflow_runs r JOIN incident_workflow_actions a ON a.run_id = r.id
             WHERE r.org_id = w.org_id AND r.workflow_id = w.id
                 AND a.state = 'failed' AND a.updated_at >= $3
         ) failed
         WHERE w.org_id = $1",
        [org.into(), since_30d.into(), since_24h.into()],
    );
    StatsRow::find_by_statement(statement).all(conn).await
}

fn for_workflow(org: &str, workflow_id: &str) -> Select<Entity> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::WorkflowId.eq(workflow_id))
}

fn action_rows(run_id: &str, encoded: &str, now: i64) -> Result<Vec<action::ActiveModel>, DbErr> {
    let actions: Vec<Action> =
        serde_json::from_str(encoded).map_err(|error| DbErr::Custom(error.to_string()))?;
    if actions.is_empty() || actions.len() > MAX_ACTIONS {
        return Err(DbErr::Custom(
            "Invalid stored workflow action count".to_owned(),
        ));
    }
    actions
        .into_iter()
        .enumerate()
        .map(|(position, action)| {
            let params =
                serde_json::to_string(&action).map_err(|error| DbErr::Custom(error.to_string()))?;
            Ok(action::ActiveModel {
                run_id: Set(run_id.to_owned()),
                position: Set(
                    i16::try_from(position).map_err(|error| DbErr::Custom(error.to_string()))?
                ),
                action: Set(action.as_str().to_owned()),
                params: Set(params),
                state: Set("pending".to_owned()),
                skipped: Set(false),
                dispatching: Set(false),
                idempotency_key: Set(format!("{run_id}:{position}")),
                attempts: Set(0),
                error: Set(None),
                effect_ref: Set(None),
                updated_at: Set(now),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incident_workflows::MAX_ATTEMPTS;
    use sea_orm::{ConnectOptions, Database, Schema};
    use sea_orm_migration::{MigratorTrait, SchemaManager};

    use super::*;
    use crate::{
        scheduler,
        table::{entity::alert_incidents, incident_workflows as workflows, migration::Migrator},
    };

    const NOW: i64 = 1_000_000;
    const ORG: &str = "workflow-test";
    const WORKER_A: &str = "worker-a";
    const WORKER_B: &str = "worker-b";

    #[tokio::test]
    async fn concurrent_consumers_create_one_run_and_reclaim_resumes_at_the_next_action() {
        let Ok(dsn) = std::env::var("ZO_META_POSTGRES_DSN") else {
            return;
        };
        if dsn.trim().is_empty() {
            return;
        }
        let schema = format!("workflow_test_{}", ider::generate().to_ascii_lowercase());
        let admin = Database::connect(&dsn).await.unwrap();
        admin
            .execute_unprepared(&format!("CREATE SCHEMA \"{schema}\""))
            .await
            .unwrap();
        let db = isolated_db(dsn, &schema).await;
        let workflow = workflows::create(&db, workflow()).await.unwrap();
        let activity = activity();
        let (left, right) = tokio::join!(
            insert_run_once(&db, &workflow, &activity, NOW),
            insert_run_once(&db, &workflow, &activity, NOW),
        );
        let [run]: [Model; 1] = [left.unwrap(), right.unwrap()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .try_into()
            .unwrap();
        let (first, second) = tokio::join!(
            claim_run(&db, &run.id, WORKER_A, NOW),
            claim_run(&db, &run.id, WORKER_B, NOW),
        );
        let [owner]: [Model; 1] = [first.unwrap(), second.unwrap()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .try_into()
            .unwrap();
        resume_after_page(&db, &owner).await;
        do_not_repeat_uncertain_notification(&db, &workflow).await;
        admin
            .execute_unprepared(&format!("DROP SCHEMA \"{schema}\" CASCADE"))
            .await
            .unwrap();
    }

    async fn isolated_db(dsn: String, schema: &str) -> DatabaseConnection {
        let mut options = ConnectOptions::new(dsn);
        options
            .max_connections(2)
            .set_schema_search_path(schema.to_owned());
        let db = Database::connect(options).await.unwrap();
        let backend = db.get_database_backend();
        let ddl = Schema::new(backend).create_table_from_entity(alert_incidents::Entity);
        db.execute(backend.build(&ddl)).await.unwrap();
        for name in [
            "m20270109_000001_create_incident_activity",
            "m20270115_000001_create_incident_workflows",
        ] {
            let migration = Migrator::migrations()
                .into_iter()
                .find(|migration| migration.name() == name)
                .unwrap();
            migration.up(&SchemaManager::new(&db)).await.unwrap();
        }
        scheduler::create_scheduled_jobs_for_test(&db)
            .await
            .unwrap();
        db
    }

    async fn resume_after_page(db: &DatabaseConnection, run: &Model) {
        let page = next_pending(db, &run.id).await.unwrap().unwrap();
        assert_eq!(page.action, "page_team");
        assert_eq!(page.idempotency_key, format!("{}:0", run.id));
        assert!(
            mark_action(db, run, &page, ActionResult::Done(Some("page-id")), NOW)
                .await
                .unwrap()
        );
        let expired = NOW + LEASE_US + 1;
        let resumed = claim_run(db, &run.id, "reclaimer", expired)
            .await
            .unwrap()
            .unwrap();
        let next = next_pending(db, &run.id).await.unwrap().unwrap();
        assert_eq!(next.position, 1);
        assert_eq!(next.idempotency_key, format!("{}:1", run.id));
        assert!(
            !mark_action(db, run, &next, ActionResult::Done(None), expired)
                .await
                .unwrap()
        );

        for attempts in 0..MAX_ATTEMPTS {
            let next = next_pending(db, &run.id).await.unwrap().unwrap();
            assert_eq!(next.attempts, attempts);
            assert!(
                mark_action(
                    db,
                    &resumed,
                    &next,
                    ActionResult::Failure("deleted"),
                    expired
                )
                .await
                .unwrap()
            );
        }
        assert!(next_pending(db, &run.id).await.unwrap().is_none());
        let rows = actions(db, &run.id).await.unwrap();
        assert_eq!(rows[0].effect_ref.as_deref(), Some("page-id"));
        assert_eq!(rows[0].attempts, 1);
        assert_eq!(rows[1].state, "failed");
        assert!(finish(db, &resumed, "partial", expired).await.unwrap());
        let stats = stats(db, ORG, 0, 0).await.unwrap();
        let summary = &stats[&run.workflow_id];
        assert_eq!(summary.runs_30d, 1);
        assert_eq!(summary.failures_24h, 1);
        assert_eq!(summary.last_error.as_deref(), Some("deleted"));
    }

    async fn do_not_repeat_uncertain_notification(
        db: &DatabaseConnection,
        workflow: &incident_workflows::Model,
    ) {
        let run = insert_run_once(db, workflow, &activity(), NOW)
            .await
            .unwrap()
            .unwrap();
        let owner = claim_run(db, &run.id, WORKER_A, NOW)
            .await
            .unwrap()
            .unwrap();
        let page = next_pending(db, &run.id).await.unwrap().unwrap();
        assert!(
            mark_action(db, &owner, &page, ActionResult::Skipped, NOW)
                .await
                .unwrap()
        );

        let notify = next_pending(db, &run.id).await.unwrap().unwrap();
        assert!(begin_notification(db, &owner, &notify, NOW).await.unwrap());
        let expired = NOW + LEASE_US + 1;
        let resumed = claim_run(db, &run.id, WORKER_B, expired)
            .await
            .unwrap()
            .unwrap();
        let uncertain = next_pending(db, &run.id).await.unwrap().unwrap();
        assert_eq!(uncertain.idempotency_key, notify.idempotency_key);
        assert!(uncertain.dispatching);
        assert!(
            !begin_notification(db, &resumed, &uncertain, expired)
                .await
                .unwrap()
        );
        assert!(
            mark_action(
                db,
                &resumed,
                &uncertain,
                ActionResult::AmbiguousFailure("unknown outcome"),
                expired
            )
            .await
            .unwrap()
        );
        assert!(next_pending(db, &run.id).await.unwrap().is_none());
    }

    fn workflow() -> incident_workflows::Model {
        incident_workflows::Model {
            id: ider::uuid(),
            org_id: ORG.into(),
            name: "Page then notify".into(),
            enabled: true,
            trigger: "incident_opened".into(),
            trigger_field_key: None,
            conditions: "[]".into(),
            actions: serde_json::json!([
                {"kind": "page_team", "team_id": "team"},
                {"kind": "notify", "destination": "dest", "template": "{title}"}
            ])
            .to_string(),
            created_by: "admin".into(),
            updated_by: "admin".into(),
            created_at: 0,
            updated_at: 0,
        }
    }

    fn activity() -> incident_activity::Model {
        let id = ider::uuid();
        incident_activity::Model {
            incident_id: ider::uuid(),
            org_id: ORG.into(),
            n: 1,
            kind: "opened".into(),
            occurred_at: NOW,
            actor_kind: "system".into(),
            actor_id: None,
            snapshot: "{}".into(),
            detail: None,
            root_id: id.clone(),
            id,
            depth: 0,
            created_at: NOW,
        }
    }
}
