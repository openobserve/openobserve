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

//! What each eval job's scheduler row said when the health pass measured it: cursor, skipped
//! range and the last run's error.

use sea_orm_migration::prelude::*;

const TABLE: &str = "eval_job_states";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // SQLite adds one column per ALTER, so each is added and checked on its own.
        for column in EvalJobStates::COLUMNS {
            if !manager.has_column(TABLE, column.to_string()).await? {
                manager.alter_table(add_column_stmt(column)).await?;
            }
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for column in EvalJobStates::COLUMNS {
            if manager.has_column(TABLE, column.to_string()).await? {
                manager.alter_table(drop_column_stmt(column)).await?;
            }
        }
        Ok(())
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum EvalJobStates {
    Table,
    CursorAt,
    SkippedFrom,
    SkippedTo,
    SchedulerError,
}

impl EvalJobStates {
    const COLUMNS: [Self; 4] = [
        Self::CursorAt,
        Self::SkippedFrom,
        Self::SkippedTo,
        Self::SchedulerError,
    ];
}

/// Nullable: jobs without a scheduler row, and rows written before it, hold none.
fn add_column_stmt(column: EvalJobStates) -> TableAlterStatement {
    let mut def = ColumnDef::new(column);
    match column {
        EvalJobStates::SchedulerError => def.text(),
        _ => def.big_integer(),
    };
    Table::alter()
        .table(EvalJobStates::Table)
        .add_column(def.null())
        .to_owned()
}

fn drop_column_stmt(column: EvalJobStates) -> TableAlterStatement {
    Table::alter()
        .table(EvalJobStates::Table)
        .drop_column(column)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use collapse::*;
    use sea_orm::{ConnectionTrait, Database};

    use super::*;

    #[test]
    fn postgres() {
        let sql = EvalJobStates::COLUMNS
            .map(|column| add_column_stmt(column).to_string(PostgresQueryBuilder))
            .join("; ");
        collapsed_eq!(
            &sql,
            r#"ALTER TABLE "eval_job_states" ADD COLUMN "cursor_at" bigint NULL;
               ALTER TABLE "eval_job_states" ADD COLUMN "skipped_from" bigint NULL;
               ALTER TABLE "eval_job_states" ADD COLUMN "skipped_to" bigint NULL;
               ALTER TABLE "eval_job_states" ADD COLUMN "scheduler_error" text NULL"#
        );
    }

    #[tokio::test]
    async fn existing_rows_get_null_and_up_down_up_round_trips() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared("CREATE TABLE eval_job_states (job_id TEXT PRIMARY KEY)")
            .await
            .unwrap();
        db.execute_unprepared("INSERT INTO eval_job_states VALUES ('job-1')")
            .await
            .unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        let sql = "SELECT cursor_at, scheduler_error FROM eval_job_states WHERE job_id = 'job-1'";
        let stmt = sea_orm::Statement::from_string(db.get_database_backend(), sql);
        let row = db.query_one(stmt).await.unwrap().unwrap();
        assert_eq!(row.try_get::<Option<i64>>("", "cursor_at").unwrap(), None);
        assert_eq!(
            row.try_get::<Option<String>>("", "scheduler_error")
                .unwrap(),
            None
        );
        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        for column in EvalJobStates::COLUMNS {
            assert!(!manager.has_column(TABLE, column.to_string()).await.unwrap());
        }
        Migration.up(&manager).await.unwrap();
        for column in EvalJobStates::COLUMNS {
            assert!(manager.has_column(TABLE, column.to_string()).await.unwrap());
        }
    }
}
