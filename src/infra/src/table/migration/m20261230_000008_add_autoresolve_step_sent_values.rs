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

//! Adds `sent_values` to `autoresolve_steps`: the values a running step's call was sent, sealed
//! under the org key, so any node can redact its result; cleared when the step ends.

use sea_orm_migration::prelude::*;

const STEPS: &str = "autoresolve_steps";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // SQLite drops IF NOT EXISTS, so a retry must skip the column already added.
        if manager
            .has_column(STEPS, &AutoresolveSteps::SentValues.to_string())
            .await?
        {
            return Ok(());
        }
        manager.alter_table(add_column_statement()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager
            .has_column(STEPS, &AutoresolveSteps::SentValues.to_string())
            .await?
        {
            return Ok(());
        }
        manager
            .alter_table(
                Table::alter()
                    .table(AutoresolveSteps::Table)
                    .drop_column(AutoresolveSteps::SentValues)
                    .to_owned(),
            )
            .await
    }
}

fn add_column_statement() -> TableAlterStatement {
    Table::alter()
        .table(AutoresolveSteps::Table)
        .add_column(ColumnDef::new(AutoresolveSteps::SentValues).text().null())
        .to_owned()
}

#[derive(DeriveIden, Clone, Copy)]
enum AutoresolveSteps {
    Table,
    SentValues,
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database};

    use super::*;

    #[test]
    fn postgres() {
        assert_eq!(
            &add_column_statement().to_string(PostgresQueryBuilder),
            r#"ALTER TABLE "autoresolve_steps" ADD COLUMN "sent_values" text NULL"#
        );
    }

    #[tokio::test]
    async fn up_and_down_rerun_without_failing() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared("CREATE TABLE autoresolve_steps (id varchar(64) PRIMARY KEY)")
            .await
            .unwrap();
        let manager = SchemaManager::new(&db);
        let column = AutoresolveSteps::SentValues.to_string();

        Migration.up(&manager).await.expect("first run");
        Migration.up(&manager).await.expect("second run");
        assert!(manager.has_column(STEPS, &column).await.unwrap());

        Migration.down(&manager).await.unwrap();
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_column(STEPS, &column).await.unwrap());
    }
}
