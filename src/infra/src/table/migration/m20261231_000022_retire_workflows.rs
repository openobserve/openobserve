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

//! Retires Workflows but keeps its data, so a node rolled back to an older build still finds it.
//! A later release drops the tables; this one logs per org what that drop will take.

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
/// Enabled alerts that reach nobody now that workflows no longer run.
const WORKFLOW_ONLY_ALERTS: &str = "SELECT org, COUNT(*) AS n FROM alerts \
     WHERE enabled = TRUE AND creates_incident = FALSE \
     AND CAST(workflows AS TEXT) NOT IN ('[]', 'null') \
     AND CAST(destinations AS TEXT) IN ('[]', 'null') \
     AND (warning_destinations IS NULL OR warning_destinations IN ('', '[]', 'null')) \
     AND (oncall_team IS NULL OR TRIM(oncall_team) = '') \
     GROUP BY org";
const WORKFLOW_ONLY_COMPOSITES: &str = "SELECT org, COUNT(*) AS n FROM alert_composites \
     WHERE enabled = TRUE AND creates_incident = FALSE \
     AND CAST(workflows AS TEXT) NOT IN ('[]', 'null') \
     AND CAST(destinations AS TEXT) IN ('[]', 'null') \
     GROUP BY org";
/// SQLite cannot add a default to a column, so the column is rebuilt with one and its values
/// copied.
const SQLITE_COMPOSITE_DEFAULT: [&str; 4] = [
    "ALTER TABLE alert_composites RENAME COLUMN workflows TO workflows_retired",
    "ALTER TABLE alert_composites ADD COLUMN workflows json_text NOT NULL DEFAULT '[]'",
    "UPDATE alert_composites SET workflows = workflows_retired",
    "ALTER TABLE alert_composites DROP COLUMN workflows_retired",
];

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let txn = manager.get_connection().begin().await?;
        let backend = txn.get_database_backend();
        log_what_a_later_drop_takes(&txn).await?;
        if has_column(&txn, "alert_composites", "workflows").await? {
            // Inserts no longer name the column, and it was created NOT NULL without a default.
            match backend {
                DatabaseBackend::Postgres => {
                    txn.execute_unprepared(
                        "ALTER TABLE alert_composites ALTER COLUMN workflows SET DEFAULT '[]'",
                    )
                    .await?;
                }
                DatabaseBackend::Sqlite => {
                    for sql in SQLITE_COMPOSITE_DEFAULT {
                        txn.execute_unprepared(sql).await?;
                    }
                }
                _ => return Err(DbErr::Migration("unsupported meta store".into())),
            }
        }
        txn.commit().await
    }

    async fn down(&self, _manager: &SchemaManager) -> Result<(), DbErr> {
        Ok(())
    }
}

/// Per org: the rows each workflow table holds, and the alerts left with nobody to notify.
async fn log_what_a_later_drop_takes(txn: &DatabaseTransaction) -> Result<(), DbErr> {
    for table in TABLES {
        if !is_table(txn, table).await? {
            continue;
        }
        let sql = format!("SELECT org_id AS org, COUNT(*) AS n FROM {table} GROUP BY org_id");
        for (org, n) in org_counts(txn, &sql).await? {
            log::warn!(
                "[MIGRATION] org {org}: {n} rows of retired {table} kept until a later release drops them"
            );
        }
    }
    for (table, sql) in [
        ("alerts", WORKFLOW_ONLY_ALERTS),
        ("alert_composites", WORKFLOW_ONLY_COMPOSITES),
    ] {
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
    use sea_orm::{DatabaseConnection, Schema};

    use super::*;
    use crate::table::{
        entity::{alerts, folders},
        migration::{
            m20260720_000001_add_alert_workflows_col as alert_workflows,
            m20260720_000001_create_workflow_errors_table as errors,
            m20260720_000001_create_workflow_run_data_table as run_data,
            m20260720_000001_create_workflows_table as workflows,
            m20260728_000001_create_workflows_associations_table as associations,
            m20260804_000001_create_workflow_drafts_table as drafts,
            m20260812_000001_create_composite_alerts as composites,
            m20260820_000003_create_llm_secrets as llm_secrets,
            m20261026_000001_create_workflow_http_triggers as triggers,
            m20261026_000002_create_workflow_http_trigger_credentials as credentials,
            m20261026_000003_create_workflow_http_trigger_requests as requests,
            sqlite_and_postgres_for_test,
        },
    };

    /// The schema an upgrading node meets: every workflow table with a row, a workflow folder and
    /// trigger secret, and a composite whose `workflows` column has no default.
    async fn seeded(db: &DatabaseConnection) {
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(folders::Entity),
            schema.create_table_from_entity(alerts::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        let manager = SchemaManager::new(db);
        alert_workflows::Migration.up(&manager).await.unwrap();
        composites::Migration.up(&manager).await.unwrap();
        llm_secrets::Migration.up(&manager).await.unwrap();
        workflows::Migration.up(&manager).await.unwrap();
        errors::Migration.up(&manager).await.unwrap();
        run_data::Migration.up(&manager).await.unwrap();
        associations::Migration.up(&manager).await.unwrap();
        drafts::Migration.up(&manager).await.unwrap();
        triggers::Migration.up(&manager).await.unwrap();
        credentials::Migration.up(&manager).await.unwrap();
        requests::Migration.up(&manager).await.unwrap();
        for sql in [
            "INSERT INTO folders (id, org, folder_id, name, type) \
             VALUES ('wf', 'acme', 'default', 'default', 4)",
            "INSERT INTO workflows (id, org_id, created_at, updated_at, created_by, enabled, name, \
             description, nodes, edges) VALUES ('w1', 'acme', 1, 1, 'a@x.io', TRUE, 'w', '', '[]', '[]')",
            "INSERT INTO llm_secrets (id, secret_ref, org_id, owner_kind, owner_id, purpose, state, \
             ciphertext, created_at, updated_at) VALUES \
             ('s1', 'r1', 'acme', 'workflow_trigger', 'c1', 'signing', 'current', 'c', 1, 1)",
            "INSERT INTO alert_composites (id, org, folder_id, name, expression, destinations, \
             workflows, enabled) VALUES ('old', 'acme', 'f', 'c', 'true', '[]', '[\"w1\"]', TRUE)",
        ] {
            db.execute_unprepared(sql).await.unwrap();
        }
    }

    async fn count(db: &DatabaseConnection, sql: &str) -> i64 {
        db.query_one(Statement::from_string(db.get_database_backend(), sql))
            .await
            .unwrap()
            .unwrap()
            .try_get_by_index::<i64>(0)
            .unwrap()
    }

    async fn composite_workflows(db: &DatabaseConnection, id: &str) -> String {
        let sql = format!("SELECT CAST(workflows AS TEXT) FROM alert_composites WHERE id = '{id}'");
        db.query_one(Statement::from_string(db.get_database_backend(), sql))
            .await
            .unwrap()
            .unwrap()
            .try_get_by_index::<String>(0)
            .unwrap()
    }

    #[tokio::test]
    async fn up_keeps_the_workflow_data_and_lets_composite_inserts_omit_the_column() {
        for db in sqlite_and_postgres_for_test("retire_workflows").await {
            seeded(&db).await;
            let manager = SchemaManager::new(&db);
            Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();
            let backend = db.get_database_backend();

            for table in TABLES {
                assert!(
                    manager.has_table(table).await.unwrap(),
                    "{table} {backend:?}"
                );
            }
            assert_eq!(count(&db, "SELECT COUNT(*) FROM workflows").await, 1);
            assert_eq!(
                count(&db, "SELECT COUNT(*) FROM folders WHERE type = 4").await,
                1
            );
            assert_eq!(count(&db, "SELECT COUNT(*) FROM llm_secrets").await, 1);
            assert!(manager.has_column("alerts", "workflows").await.unwrap());
            assert_eq!(
                composite_workflows(&db, "old").await.replace(' ', ""),
                "[\"w1\"]",
                "{backend:?}"
            );

            db.execute_unprepared(
                "INSERT INTO alert_composites (id, org, folder_id, name, expression, destinations) \
                 VALUES ('new', 'acme', 'f', 'c', 'true', '[]')",
            )
            .await
            .unwrap();
            assert_eq!(composite_workflows(&db, "new").await, "[]", "{backend:?}");
        }
    }
}
