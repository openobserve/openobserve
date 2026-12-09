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

//! Versions a group episode's incident link, so a replayed older link cannot replace a newer one.

use sea_orm_migration::prelude::*;

const TABLE: &str = "alert_states";
const COLUMN: &str = "episode_incident_at";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // SQLite drops IF NOT EXISTS, so a retry must skip the column already added.
        if manager.has_column(TABLE, COLUMN).await? {
            return Ok(());
        }
        manager.alter_table(add_column_statement()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_column(TABLE, COLUMN).await? {
            return Ok(());
        }
        manager
            .alter_table(
                Table::alter()
                    .table(AlertStates::Table)
                    .drop_column(AlertStates::EpisodeIncidentAt)
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum AlertStates {
    Table,
    EpisodeIncidentAt,
}

fn add_column_statement() -> TableAlterStatement {
    Table::alter()
        .table(AlertStates::Table)
        .add_column(
            ColumnDef::new(AlertStates::EpisodeIncidentAt)
                .big_integer()
                .null(),
        )
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database};

    use super::*;

    #[tokio::test]
    async fn existing_rows_keep_no_link_time_and_a_rerun_is_a_no_op() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared("CREATE TABLE alert_states (alert_id TEXT PRIMARY KEY)")
            .await
            .unwrap();
        db.execute_unprepared("INSERT INTO alert_states VALUES ('old')")
            .await
            .unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        let row = db
            .query_one(sea_orm::Statement::from_string(
                db.get_database_backend(),
                "SELECT episode_incident_at FROM alert_states WHERE alert_id = 'old'",
            ))
            .await
            .unwrap()
            .unwrap();
        assert!(row.try_get::<Option<i64>>("", COLUMN).unwrap().is_none());
        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column(TABLE, COLUMN).await.unwrap());
    }
}
