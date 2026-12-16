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

use sea_orm::{ConnectionTrait, DatabaseBackend, Statement, TransactionTrait};
use sea_orm_migration::prelude::*;

const INDEX: &str = "pipeline_realtime_user_source_uq";

/// An enabled user realtime pipeline whose source an enabled one with a smaller id also reads.
const SHADOWED: &str = "source_type = 'realtime' AND kind = 'user' AND enabled = true \
     AND EXISTS (SELECT 1 FROM pipeline AS kept \
         WHERE kept.source_type = 'realtime' AND kept.kind = 'user' AND kept.enabled = true \
         AND kept.org = pipeline.org AND kept.stream_org = pipeline.stream_org \
         AND kept.stream_name = pipeline.stream_name AND kept.stream_type = pipeline.stream_type \
         AND kept.id < pipeline.id)";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let txn = manager.get_connection().begin().await?;
        let backend = txn.get_database_backend();
        match backend {
            // Blocks pipeline writes until the index exists, so no duplicate lands in between.
            DatabaseBackend::Postgres => {
                txn.execute_unprepared("LOCK TABLE pipeline IN SHARE ROW EXCLUSIVE MODE")
                    .await?;
            }
            DatabaseBackend::Sqlite => {}
            _ => return Err(DbErr::Migration("unsupported pipeline database".into())),
        }
        let shadowed = txn
            .query_all(Statement::from_string(
                backend,
                format!("SELECT id, org, stream_name FROM pipeline WHERE {SHADOWED}"),
            ))
            .await?;
        for row in &shadowed {
            log::warn!(
                "[pipelines] disabling pipeline org={} id={}: stream {} already has an enabled pipeline",
                row.try_get::<String>("", "org")?,
                row.try_get::<String>("", "id")?,
                row.try_get::<String>("", "stream_name")?,
            );
        }
        // Every enabled duplicate ran on each record; keeping the first by id stops the double
        // output.
        txn.execute_unprepared(&format!(
            "UPDATE pipeline SET enabled = false, version = version + 1 WHERE {SHADOWED}"
        ))
        .await?;
        txn.execute_unprepared(&format!(
            "CREATE UNIQUE INDEX IF NOT EXISTS {INDEX} \
             ON pipeline (org, stream_org, stream_name, stream_type) \
             WHERE source_type = 'realtime' AND kind = 'user' AND enabled = true"
        ))
        .await?;
        txn.commit().await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .get_connection()
            .execute_unprepared(&format!("DROP INDEX IF EXISTS {INDEX}"))
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::{DatabaseConnection, SqlErr};
    use sea_orm_migration::MigrationName;

    use super::*;
    use crate::table::migration::{
        m20260604_000001_add_kind_to_pipeline as add_kind, sqlite_and_postgres_for_test,
    };

    async fn pipeline_table(db: &DatabaseConnection) {
        db.execute_unprepared(
            "CREATE TABLE pipeline (id VARCHAR(256) PRIMARY KEY, version INT NOT NULL, \
             enabled BOOLEAN DEFAULT true NOT NULL, name VARCHAR(256) NOT NULL, \
             description TEXT, org VARCHAR(100) NOT NULL, source_type VARCHAR(50) NOT NULL, \
             stream_org VARCHAR(100), stream_name VARCHAR(256), stream_type VARCHAR(50), \
             derived_stream TEXT, nodes TEXT, edges TEXT)",
        )
        .await
        .unwrap();
        add_kind::Migration
            .up(&SchemaManager::new(db))
            .await
            .unwrap();
    }

    async fn insert(
        db: &DatabaseConnection,
        id: &str,
        source: &str,
        kind: &str,
        enabled: bool,
    ) -> Result<(), DbErr> {
        let (source_type, stream) = match source {
            "scheduled" => ("scheduled", None::<String>),
            name => ("realtime", Some(name.to_string())),
        };
        let org = stream.as_ref().map(|_| "acme");
        db.execute(Statement::from_sql_and_values(
            db.get_database_backend(),
            "INSERT INTO pipeline (id, version, enabled, name, org, source_type, stream_org, \
             stream_name, stream_type, kind, nodes, edges) \
             VALUES ($1, 3, $2, $1, 'acme', $3, $4, $5, $6, $7, '[]', '[]')",
            [
                id.into(),
                enabled.into(),
                source_type.into(),
                org.into(),
                stream.into(),
                org.map(|_| "logs").into(),
                kind.into(),
            ],
        ))
        .await?;
        Ok(())
    }

    async fn state(db: &DatabaseConnection, id: &str) -> (bool, i32) {
        let row = db
            .query_one(Statement::from_sql_and_values(
                db.get_database_backend(),
                "SELECT enabled, version FROM pipeline WHERE id = $1",
                [id.into()],
            ))
            .await
            .unwrap()
            .unwrap();
        (
            row.try_get("", "enabled").unwrap(),
            row.try_get("", "version").unwrap(),
        )
    }

    fn assert_unique_violation(result: Result<(), DbErr>) {
        let error = result.unwrap_err();
        assert!(
            matches!(error.sql_err(), Some(SqlErr::UniqueConstraintViolation(_))),
            "{error}"
        );
    }

    #[test]
    fn test_migration_name() {
        assert_eq!(
            Migration.name(),
            "m20261231_000011_unique_realtime_pipeline_source"
        );
    }

    #[tokio::test]
    async fn up_keeps_the_first_enabled_duplicate_and_leaves_the_rest_unchanged() {
        for db in sqlite_and_postgres_for_test("pipeline_source_uq").await {
            pipeline_table(&db).await;
            for (id, source, kind, enabled) in [
                ("a_first", "app", "user", true),
                ("b_second", "app", "user", true),
                ("c_third", "app", "user", true),
                ("d_paused", "app", "user", false),
                ("e_eval", "app", "evaluation", true),
                ("f_other", "web", "user", true),
                ("g_sched", "scheduled", "user", true),
                ("h_sched", "scheduled", "user", true),
            ] {
                insert(&db, id, source, kind, enabled).await.unwrap();
            }
            let manager = SchemaManager::new(&db);
            Migration.up(&manager).await.unwrap();

            for (id, expected) in [
                ("a_first", (true, 3)),
                ("b_second", (false, 4)),
                ("c_third", (false, 4)),
                ("d_paused", (false, 3)),
                ("e_eval", (true, 3)),
                ("f_other", (true, 3)),
                ("g_sched", (true, 3)),
                ("h_sched", (true, 3)),
            ] {
                assert_eq!(state(&db, id).await, expected, "{id}");
            }
            assert!(manager.has_index("pipeline", INDEX).await.unwrap());

            Migration.down(&manager).await.unwrap();
            assert!(!manager.has_index("pipeline", INDEX).await.unwrap());
            Migration.up(&manager).await.unwrap();
            assert!(manager.has_index("pipeline", INDEX).await.unwrap());
        }
    }

    #[tokio::test]
    async fn the_index_refuses_only_a_second_enabled_user_realtime_pipeline() {
        for db in sqlite_and_postgres_for_test("pipeline_source_uq").await {
            pipeline_table(&db).await;
            Migration.up(&SchemaManager::new(&db)).await.unwrap();

            insert(&db, "user_1", "app", "user", true).await.unwrap();
            assert_unique_violation(insert(&db, "user_2", "app", "user", true).await);
            insert(&db, "paused", "app", "user", false).await.unwrap();
            insert(&db, "eval_1", "app", "evaluation", true)
                .await
                .unwrap();
            insert(&db, "eval_2", "app", "evaluation", true)
                .await
                .unwrap();
            insert(&db, "sched_1", "scheduled", "user", true)
                .await
                .unwrap();
            insert(&db, "sched_2", "scheduled", "user", true)
                .await
                .unwrap();
            assert_unique_violation(
                db.execute_unprepared("UPDATE pipeline SET enabled = true WHERE id = 'paused'")
                    .await
                    .map(|_| ()),
            );
        }
    }
}
