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

//! `down` cannot bring the Workflows data back, so the per-org log lines are the only record of
//! what was removed.

use sea_orm::{ConnectionTrait, DatabaseBackend, DatabaseTransaction, Statement, TransactionTrait};
use sea_orm_migration::prelude::*;

const TABLES: [&str; 8] = [
    "workflow_http_trigger_requests",
    "workflow_http_trigger_credentials",
    "workflow_http_triggers",
    "workflow_run_data",
    "workflow_errors",
    "workflow_associations",
    "workflow_drafts",
    "workflows",
];
/// `(table, org column, rows to delete)`; folders go after the tables whose foreign keys name them.
const ROWS: [(&str, &str, &str); 2] = [
    ("llm_secrets", "org_id", "owner_kind = 'workflow_trigger'"),
    ("folders", "org", "type = 4"),
];
/// First segment of every coordinator key Workflows wrote; the meta table stores it as `module`.
const META_MODULES: &str = "'workflows', 'workflow_trigger', 'workflow_http_trigger', \
     'workflow_hook_wake', 'workflow_hook_worker'";
const ALERT_TABLES: [&str; 2] = ["alerts", "alert_composites"];
/// Enabled alerts that reach nobody now that workflows no longer run; an AutoResolve the alert
/// starts is a target. `autoresolve_triggers` is made by an earlier migration.
const WORKFLOW_ONLY_ALERTS: &str = "SELECT org, COUNT(*) AS n FROM alerts \
     WHERE enabled = TRUE AND creates_incident = FALSE \
     AND CAST(workflows AS TEXT) NOT IN ('[]', 'null') \
     AND CAST(destinations AS TEXT) IN ('[]', 'null') \
     AND (warning_destinations IS NULL OR warning_destinations IN ('', '[]', 'null')) \
     AND (oncall_team IS NULL OR TRIM(oncall_team) = '') \
     AND NOT EXISTS (SELECT 1 FROM autoresolve_triggers t WHERE t.org = alerts.org \
     AND t.alert_id = alerts.id AND t.kind = 'alert' AND t.enabled = TRUE) \
     GROUP BY org";
const WORKFLOW_ONLY_COMPOSITES: &str = "SELECT org, COUNT(*) AS n FROM alert_composites \
     WHERE enabled = TRUE AND creates_incident = FALSE \
     AND CAST(workflows AS TEXT) NOT IN ('[]', 'null') \
     AND CAST(destinations AS TEXT) IN ('[]', 'null') \
     GROUP BY org";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let txn = manager.get_connection().begin().await?;
        if !matches!(
            txn.get_database_backend(),
            DatabaseBackend::Postgres | DatabaseBackend::Sqlite
        ) {
            return Err(DbErr::Migration("unsupported meta store".into()));
        }
        log_alerts_left_without_target(&txn).await?;
        for table in TABLES {
            if is_table(&txn, table).await? {
                log_rows(&txn, table, "org_id", "1 = 1").await?;
                txn.execute_unprepared(&format!("DROP TABLE {table}"))
                    .await?;
            }
        }
        for (table, org_column, filter) in ROWS {
            if is_table(&txn, table).await? {
                log_rows(&txn, table, org_column, filter).await?;
                txn.execute_unprepared(&format!("DELETE FROM {table} WHERE {filter}"))
                    .await?;
            }
        }
        if is_table(&txn, "meta").await? {
            let deleted = txn
                .execute_unprepared(&format!(
                    "DELETE FROM meta WHERE module IN ({META_MODULES})"
                ))
                .await?
                .rows_affected();
            log::info!("[MIGRATION] removed {deleted} Workflows coordinator keys");
        }
        for table in ALERT_TABLES {
            if has_column(&txn, table, "workflows").await? {
                txn.execute_unprepared(&format!("ALTER TABLE {table} DROP COLUMN workflows"))
                    .await?;
            }
        }
        txn.commit().await
    }

    async fn down(&self, _manager: &SchemaManager) -> Result<(), DbErr> {
        Ok(())
    }
}

async fn log_alerts_left_without_target(txn: &DatabaseTransaction) -> Result<(), DbErr> {
    for (table, sql) in ALERT_TABLES
        .into_iter()
        .zip([WORKFLOW_ONLY_ALERTS, WORKFLOW_ONLY_COMPOSITES])
    {
        if !has_column(txn, table, "workflows").await? {
            continue;
        }
        for (org, n) in org_counts(txn, sql).await? {
            log::warn!(
                "[MIGRATION] org {org}: {n} enabled {table} notified only through workflows and now notify nobody"
            );
        }
    }
    Ok(())
}

async fn log_rows(
    txn: &DatabaseTransaction,
    table: &str,
    org_column: &str,
    filter: &str,
) -> Result<(), DbErr> {
    let sql = format!(
        "SELECT {org_column} AS org, COUNT(*) AS n FROM {table} WHERE {filter} GROUP BY {org_column}"
    );
    for (org, n) in org_counts(txn, &sql).await? {
        log::info!("[MIGRATION] org {org}: removing {n} Workflows rows of {table}");
    }
    Ok(())
}

async fn org_counts(txn: &DatabaseTransaction, sql: &str) -> Result<Vec<(String, i64)>, DbErr> {
    txn.query_all(Statement::from_string(txn.get_database_backend(), sql))
        .await?
        .iter()
        .map(|row| Ok((row.try_get("", "org")?, row.try_get("", "n")?)))
        .collect()
}

async fn is_table(txn: &DatabaseTransaction, name: &str) -> Result<bool, DbErr> {
    let sql = match txn.get_database_backend() {
        DatabaseBackend::Postgres => {
            "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = current_schema() AND c.relname = $1 AND c.relkind = 'r'"
        }
        _ => "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
    };
    exists(txn, sql, &[name]).await
}

async fn has_column(txn: &DatabaseTransaction, table: &str, column: &str) -> Result<bool, DbErr> {
    let sql = match txn.get_database_backend() {
        DatabaseBackend::Postgres => {
            "SELECT 1 FROM information_schema.columns \
             WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2"
        }
        _ => "SELECT 1 FROM pragma_table_info(?) WHERE name = ?",
    };
    exists(txn, sql, &[table, column]).await
}

async fn exists(txn: &DatabaseTransaction, sql: &str, values: &[&str]) -> Result<bool, DbErr> {
    let values = values.iter().map(|v| (*v).into());
    let row = txn
        .query_one(Statement::from_sql_and_values(
            txn.get_database_backend(),
            sql,
            values,
        ))
        .await?;
    Ok(row.is_some())
}

#[cfg(test)]
mod tests {
    use sea_orm::{ActiveModelTrait, DatabaseConnection, EntityTrait, Schema, TransactionTrait};

    use super::*;
    use crate::table::{
        alerts::tests::make_model,
        entity::{alert_composites, alerts, autoresolve_triggers, folders},
        migration::{
            m20260720_000001_add_alert_workflows_col as alert_workflows,
            m20260720_000001_create_workflow_errors_table as errors,
            m20260720_000001_create_workflow_run_data_table as run_data,
            m20260720_000001_create_workflows_table as workflows,
            m20260728_000001_create_workflows_associations_table as associations,
            m20260804_000001_create_workflow_drafts_table as drafts,
            m20260820_000003_create_llm_secrets as llm_secrets,
            m20260910_000001_add_folder_id_to_workflows as workflow_folders,
            m20261026_000001_create_workflow_http_triggers as triggers,
            m20261026_000002_create_workflow_http_trigger_credentials as credentials,
            m20261026_000003_create_workflow_http_trigger_requests as requests,
            sqlite_and_postgres_for_test,
        },
    };

    /// The schema an upgrading node meets: every workflow table, a workflow in a workflow folder, a
    /// trigger secret, coordinator keys, and alerts that still carry `workflows`.
    async fn seeded(db: &DatabaseConnection) {
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(folders::Entity),
            schema.create_table_from_entity(alerts::Entity),
            schema.create_table_from_entity(alert_composites::Entity),
            schema.create_table_from_entity(autoresolve_triggers::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        let manager = SchemaManager::new(db);
        alert_workflows::Migration.up(&manager).await.unwrap();
        llm_secrets::Migration.up(&manager).await.unwrap();
        workflows::Migration.up(&manager).await.unwrap();
        workflow_folders::Migration.up(&manager).await.unwrap();
        errors::Migration.up(&manager).await.unwrap();
        run_data::Migration.up(&manager).await.unwrap();
        associations::Migration.up(&manager).await.unwrap();
        drafts::Migration.up(&manager).await.unwrap();
        triggers::Migration.up(&manager).await.unwrap();
        credentials::Migration.up(&manager).await.unwrap();
        requests::Migration.up(&manager).await.unwrap();
        for sql in [
            "ALTER TABLE alert_composites ADD COLUMN workflows TEXT NOT NULL DEFAULT '[]'",
            "CREATE TABLE meta (id BIGINT PRIMARY KEY, module VARCHAR(100) NOT NULL, \
             key1 VARCHAR(256) NOT NULL, key2 VARCHAR(256) NOT NULL, start_dt BIGINT NOT NULL, \
             value TEXT NOT NULL)",
            "INSERT INTO meta VALUES (1, 'workflows', 'acme', 'w1', 0, ''), \
             (2, 'workflow_http_trigger', 't1', '', 0, ''), (3, 'workflow_trigger', '', '', 0, ''), \
             (4, 'workflow_hook_wake', 'n1', '', 0, ''), \
             (5, 'workflow_hook_worker', 'heartbeat', '', 0, ''), (6, 'pipeline', 'p1', '', 0, '')",
            "INSERT INTO folders (id, org, folder_id, name, type) VALUES \
             ('wf', 'acme', 'default', 'default', 4), ('af', 'acme', 'default', 'default', 1)",
            "INSERT INTO workflows (id, org_id, created_at, updated_at, created_by, enabled, name, \
             description, nodes, edges, folder_id) \
             VALUES ('w1', 'acme', 1, 1, 'a@x.io', TRUE, 'w', '', '[]', '[]', 'wf')",
            "INSERT INTO llm_secrets (id, secret_ref, org_id, owner_kind, owner_id, purpose, state, \
             ciphertext, created_at, updated_at) VALUES \
             ('s1', 'r1', 'acme', 'workflow_trigger', 'c1', 'signing', 'current', 'c', 1, 1), \
             ('s2', 'r2', 'acme', 'task', 't1', 'auth', 'current', 'c', 1, 1)",
            "INSERT INTO alert_composites (id, org, folder_id, name, expression, \
             warning_counts_as_firing, stale_child_policy, destinations, enabled, silence_seconds, \
             creates_incident, evaluation_generation, pending_period_sec, workflows) VALUES \
             ('c1', 'acme', 'af', 'c', 'true', TRUE, 1, '[\"d\"]', TRUE, 60, FALSE, 3, 5, '[\"w1\"]')",
        ] {
            db.execute_unprepared(sql).await.unwrap();
        }
        let alert = alerts::Model {
            folder_id: "af".to_string(),
            ..make_model("a1")
        };
        alerts::ActiveModel::from(alert).insert(db).await.unwrap();
    }

    async fn count(db: &DatabaseConnection, sql: &str) -> i64 {
        db.query_one(Statement::from_string(db.get_database_backend(), sql))
            .await
            .unwrap()
            .unwrap()
            .try_get_by_index::<i64>(0)
            .unwrap()
    }

    #[tokio::test]
    async fn up_removes_workflows_and_keeps_every_other_alert_value() {
        for db in sqlite_and_postgres_for_test("retire_workflows").await {
            seeded(&db).await;
            let alert = alerts::Entity::find_by_id("a1").one(&db).await.unwrap();
            let composite = alert_composites::Entity::find_by_id("c1")
                .one(&db)
                .await
                .unwrap();
            assert!(alert.is_some() && composite.is_some());
            let manager = SchemaManager::new(&db);
            Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();
            let backend = db.get_database_backend();

            for table in TABLES {
                assert!(
                    !manager.has_table(table).await.unwrap(),
                    "{table} {backend:?}"
                );
            }
            for table in ALERT_TABLES {
                assert!(
                    !manager.has_column(table, "workflows").await.unwrap(),
                    "{table} {backend:?}"
                );
            }
            let left = |sql| count(&db, sql);
            assert_eq!(left("SELECT COUNT(*) FROM folders WHERE type = 4").await, 0);
            assert_eq!(left("SELECT COUNT(*) FROM folders").await, 1);
            assert_eq!(left("SELECT COUNT(*) FROM llm_secrets").await, 1);
            assert_eq!(
                left("SELECT COUNT(*) FROM llm_secrets WHERE id = 's2'").await,
                1
            );
            assert_eq!(left("SELECT COUNT(*) FROM meta").await, 1);
            assert_eq!(left("SELECT COUNT(*) FROM meta WHERE id = 6").await, 1);
            assert_eq!(
                alerts::Entity::find_by_id("a1").one(&db).await.unwrap(),
                alert,
                "{backend:?}"
            );
            assert_eq!(
                alert_composites::Entity::find_by_id("c1")
                    .one(&db)
                    .await
                    .unwrap(),
                composite,
                "{backend:?}"
            );
        }
    }

    #[tokio::test]
    async fn the_no_target_warning_counts_no_alert_an_autoresolve_starts() {
        for db in sqlite_and_postgres_for_test("retire_workflows_warning").await {
            seeded(&db).await;
            for id in ["a2", "a3", "a4"] {
                let alert = alerts::Model {
                    folder_id: "af".to_string(),
                    destinations: serde_json::json!([]),
                    ..make_model(id)
                };
                alerts::ActiveModel::from(alert).insert(&db).await.unwrap();
            }
            for sql in [
                "UPDATE alerts SET workflows = '[\"w1\"]' WHERE id IN ('a2', 'a3', 'a4')",
                // a3 starts one; a4's is paused and a2's only suggests, so neither is a target.
                "INSERT INTO autoresolve_triggers (id, org, region, autoresolve_id, kind, alert_id, \
                 enabled, created_by, created_at_us, updated_at_us) VALUES \
                 ('t1', 'myorg', 'r', 's1', 'alert', 'a3', TRUE, 'a@x.io', 1, 1), \
                 ('t2', 'myorg', 'r', 's2', 'alert', 'a4', FALSE, 'a@x.io', 1, 1), \
                 ('t3', 'myorg', 'r', 's3', 'incident', 'a2', TRUE, 'a@x.io', 1, 1)",
            ] {
                db.execute_unprepared(sql).await.unwrap();
            }
            let txn = db.begin().await.unwrap();
            let counts = org_counts(&txn, WORKFLOW_ONLY_ALERTS).await.unwrap();
            assert_eq!(
                counts,
                vec![("myorg".to_string(), 2)],
                "{:?}",
                db.get_database_backend()
            );
            txn.rollback().await.unwrap();
        }
    }
}
