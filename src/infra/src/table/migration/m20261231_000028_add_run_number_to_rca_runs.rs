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

//! A run's number on its incident, stored because pruning old runs would shift a counted one.

use sea_orm::ConnectionTrait;
use sea_orm_migration::prelude::*;

const TABLE: &str = "rca_runs";
const COLUMN: &str = "run_number";
/// Numbers the runs that survived pruning; alert runs have no incident lock to number under.
const BACKFILL: &str = "UPDATE rca_runs SET run_number = (SELECT COUNT(*) FROM rca_runs AS earlier WHERE earlier.org_id = rca_runs.org_id AND earlier.subject_type = 'incident' AND earlier.subject_id = rca_runs.subject_id AND (earlier.started_at < rca_runs.started_at OR (earlier.started_at = rca_runs.started_at AND earlier.run_id <= rca_runs.run_id))) WHERE subject_type = 'incident' AND run_number IS NULL";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_column(TABLE, COLUMN).await? {
            manager.alter_table(add_column_stmt()).await?;
        }
        // Also after an attempt cut short between the two steps; it skips numbered runs.
        manager
            .get_connection()
            .execute_unprepared(BACKFILL)
            .await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_column(TABLE, COLUMN).await? {
            return Ok(());
        }
        manager.alter_table(drop_column_stmt()).await
    }
}

fn add_column_stmt() -> TableAlterStatement {
    Table::alter()
        .table(Alias::new(TABLE))
        .add_column(ColumnDef::new(Alias::new(COLUMN)).integer().null())
        .to_owned()
}

fn drop_column_stmt() -> TableAlterStatement {
    Table::alter()
        .table(Alias::new(TABLE))
        .drop_column(Alias::new(COLUMN))
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, Statement};

    use super::*;
    use crate::table::testing::meta_store;

    #[test]
    fn the_column_is_a_nullable_integer_on_both_backends() {
        let expected = r#"ALTER TABLE "rca_runs" ADD COLUMN "run_number" integer NULL"#;
        assert_eq!(add_column_stmt().to_string(PostgresQueryBuilder), expected);
        assert_eq!(add_column_stmt().to_string(SqliteQueryBuilder), expected);
    }

    #[tokio::test]
    async fn incident_runs_are_numbered_in_time_order_and_alert_runs_stay_null() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE rca_runs (run_id TEXT PRIMARY KEY, org_id TEXT, subject_type TEXT, \
             subject_id TEXT, started_at BIGINT)",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            "INSERT INTO rca_runs VALUES ('r3', 'acme', 'incident', 'i1', 30), \
             ('r2', 'acme', 'incident', 'i1', 20), ('r1', 'acme', 'incident', 'i1', 20), \
             ('o1', 'other', 'incident', 'i1', 10), ('p1', 'acme', 'incident', 'i2', 10), \
             ('a1', 'acme', 'alert', 'i1', 5)",
        )
        .await
        .unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        let sql = "SELECT run_id, run_number FROM rca_runs ORDER BY run_id";
        let rows = db
            .query_all(Statement::from_string(db.get_database_backend(), sql))
            .await
            .unwrap();
        let numbers: Vec<(String, Option<i32>)> = rows
            .iter()
            .map(|r| {
                let id = r.try_get("", "run_id").unwrap();
                (id, r.try_get("", COLUMN).unwrap())
            })
            .collect();
        let expected = [
            ("a1", None),
            ("o1", Some(1)),
            ("p1", Some(1)),
            ("r1", Some(1)),
            ("r2", Some(2)),
            ("r3", Some(3)),
        ];
        assert_eq!(numbers, expected.map(|(id, n)| (id.to_string(), n)));
        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column(TABLE, COLUMN).await.unwrap());
    }

    #[tokio::test]
    async fn a_restart_after_the_column_was_added_still_numbers_the_runs() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE rca_runs (run_id TEXT PRIMARY KEY, org_id TEXT, subject_type TEXT, \
             subject_id TEXT, started_at BIGINT, run_number INTEGER)",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            "INSERT INTO rca_runs VALUES ('r1', 'acme', 'incident', 'i1', 10, NULL), \
             ('r2', 'acme', 'incident', 'i1', 20, NULL)",
        )
        .await
        .unwrap();
        Migration.up(&SchemaManager::new(&db)).await.unwrap();
        let sql = "SELECT run_number FROM rca_runs ORDER BY run_id";
        let rows = db
            .query_all(Statement::from_string(db.get_database_backend(), sql))
            .await
            .unwrap();
        let numbers: Vec<Option<i32>> = rows
            .iter()
            .map(|r| r.try_get("", COLUMN).unwrap())
            .collect();
        assert_eq!(numbers, [Some(1), Some(2)]);
    }

    #[tokio::test]
    async fn up_down_up_on_the_meta_store() {
        if !meta_store().await {
            return;
        }
        let manager = SchemaManager::new(crate::db::get_orm_client_ddl().await);
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column(TABLE, COLUMN).await.unwrap());
        Migration.up(&manager).await.unwrap();
        assert!(manager.has_column(TABLE, COLUMN).await.unwrap());
    }
}
