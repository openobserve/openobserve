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

//! `alerts.suppression`, the rule as JSON text, and `alert_states.last_suppression`, the
//! summary of the rule-suppressed run the alert list shows.

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // SQLite has no ADD COLUMN IF NOT EXISTS, so each column is guarded.
        if !manager.has_column("alerts", "suppression").await? {
            manager.alter_table(add_suppression()).await?;
        }
        if !manager
            .has_column("alert_states", "last_suppression")
            .await?
        {
            manager.alter_table(add_last_suppression()).await?;
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if manager
            .has_column("alert_states", "last_suppression")
            .await?
        {
            manager
                .alter_table(
                    Table::alter()
                        .table(AlertStates::Table)
                        .drop_column(AlertStates::LastSuppression)
                        .to_owned(),
                )
                .await?;
        }
        if manager.has_column("alerts", "suppression").await? {
            manager
                .alter_table(
                    Table::alter()
                        .table(Alerts::Table)
                        .drop_column(Alerts::Suppression)
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum Alerts {
    Table,
    Suppression,
}

#[derive(DeriveIden)]
enum AlertStates {
    Table,
    LastSuppression,
}

fn add_suppression() -> TableAlterStatement {
    Table::alter()
        .table(Alerts::Table)
        .add_column(ColumnDef::new(Alerts::Suppression).text().null())
        .to_owned()
}

fn add_last_suppression() -> TableAlterStatement {
    Table::alter()
        .table(AlertStates::Table)
        .add_column(ColumnDef::new(AlertStates::LastSuppression).text().null())
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database};

    use super::*;

    #[test]
    fn postgres() {
        assert_eq!(
            &add_suppression().to_string(PostgresQueryBuilder),
            r#"ALTER TABLE "alerts" ADD COLUMN "suppression" text NULL"#
        );
        assert_eq!(
            &add_last_suppression().to_string(PostgresQueryBuilder),
            r#"ALTER TABLE "alert_states" ADD COLUMN "last_suppression" text NULL"#
        );
    }

    #[tokio::test]
    async fn test_up_and_down_rerun_as_no_ops() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared("CREATE TABLE alerts (id varchar(27) PRIMARY KEY)")
            .await
            .unwrap();
        db.execute_unprepared("CREATE TABLE alert_states (alert_id varchar(27) PRIMARY KEY)")
            .await
            .unwrap();
        let manager = SchemaManager::new(&db);

        Migration.up(&manager).await.expect("first run");
        Migration.up(&manager).await.expect("second run");
        assert!(manager.has_column("alerts", "suppression").await.unwrap());
        assert!(
            manager
                .has_column("alert_states", "last_suppression")
                .await
                .unwrap()
        );

        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column("alerts", "suppression").await.unwrap());
        assert!(
            !manager
                .has_column("alert_states", "last_suppression")
                .await
                .unwrap()
        );
    }
}
