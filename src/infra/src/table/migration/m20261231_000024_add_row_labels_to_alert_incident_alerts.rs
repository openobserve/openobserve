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

//! `row_labels`: the anchor keys of the evaluation's other rows, on each incident member row.

use sea_orm_migration::prelude::*;

const TABLE: &str = "alert_incident_alerts";
const COLUMN: &str = "row_labels";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if manager.has_column(TABLE, COLUMN).await? {
            return Ok(());
        }
        manager.alter_table(add_column_stmt()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_column(TABLE, COLUMN).await? {
            return Ok(());
        }
        manager.alter_table(drop_column_stmt()).await
    }
}

#[derive(DeriveIden, Clone)]
enum AlertIncidentAlerts {
    Table,
    RowLabels,
}

/// Nullable: rows written before it, and firings of one row, hold none.
fn add_column_stmt() -> TableAlterStatement {
    Table::alter()
        .table(AlertIncidentAlerts::Table)
        .add_column(ColumnDef::new(AlertIncidentAlerts::RowLabels).text().null())
        .to_owned()
}

fn drop_column_stmt() -> TableAlterStatement {
    Table::alter()
        .table(AlertIncidentAlerts::Table)
        .drop_column(AlertIncidentAlerts::RowLabels)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use collapse::*;
    use sea_orm::{ConnectionTrait, Database};

    use super::*;
    use crate::table::testing::meta_store;

    #[test]
    fn postgres() {
        collapsed_eq!(
            &add_column_stmt().to_string(PostgresQueryBuilder),
            r#"ALTER TABLE "alert_incident_alerts" ADD COLUMN "row_labels" text NULL"#
        );
    }

    #[test]
    fn sqlite() {
        collapsed_eq!(
            &add_column_stmt().to_string(SqliteQueryBuilder),
            r#"ALTER TABLE "alert_incident_alerts" ADD COLUMN "row_labels" text NULL"#
        );
    }

    #[tokio::test]
    async fn existing_rows_get_null_and_up_down_up_round_trips() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE alert_incident_alerts (incident_id TEXT, alert_id TEXT, alert_fired_at BIGINT)",
        )
        .await
        .unwrap();
        db.execute_unprepared("INSERT INTO alert_incident_alerts VALUES ('i', 'a', 1)")
            .await
            .unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        let sql = "SELECT row_labels FROM alert_incident_alerts WHERE incident_id = 'i'";
        let stmt = sea_orm::Statement::from_string(db.get_database_backend(), sql);
        let row = db.query_one(stmt).await.unwrap().unwrap();
        assert_eq!(row.try_get::<Option<String>>("", COLUMN).unwrap(), None);
        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column(TABLE, COLUMN).await.unwrap());
        Migration.up(&manager).await.unwrap();
        assert!(manager.has_column(TABLE, COLUMN).await.unwrap());
    }

    #[tokio::test]
    async fn up_down_up_on_the_meta_store() {
        if !meta_store().await {
            return;
        }
        let manager = SchemaManager::new(crate::db::get_orm_client_ddl().await);
        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column(TABLE, COLUMN).await.unwrap());
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        assert!(manager.has_column(TABLE, COLUMN).await.unwrap());
    }
}
