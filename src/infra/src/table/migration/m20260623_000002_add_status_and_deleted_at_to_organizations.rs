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

//! Org-deletion lifecycle columns on `organizations`:
//! - `status`: active | pending_deletion | deleting (gates + hides the org)
//! - `deleted_at`: micros timestamp when the org entered pending_deletion (grace period)

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // NOTE: one column per alter_table statement — SQLite does not support
        // multiple ALTER operations in a single ALTER TABLE (sea-query panics).
        add_column(
            manager,
            ColumnDef::new(Organizations::Status)
                .string_len(16)
                .not_null()
                .default("active")
                .to_owned(),
        )
        .await?;
        add_column(
            manager,
            ColumnDef::new(Organizations::DeletedAt)
                .big_integer()
                .null()
                .to_owned(),
        )
        .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .alter_table(
                Table::alter()
                    .table(Organizations::Table)
                    .drop_column(Organizations::Status)
                    .to_owned(),
            )
            .await?;
        manager
            .alter_table(
                Table::alter()
                    .table(Organizations::Table)
                    .drop_column(Organizations::DeletedAt)
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum Organizations {
    Table,
    Status,
    DeletedAt,
}

/// SQLite emits a plain ADD COLUMN for add_column_if_not_exists, so guard explicitly.
async fn add_column(manager: &SchemaManager<'_>, column: ColumnDef) -> Result<(), DbErr> {
    if manager
        .has_column("organizations", &column.get_column_name())
        .await?
    {
        return Ok(());
    }
    manager
        .alter_table(
            Table::alter()
                .table(Organizations::Table)
                .add_column(column)
                .to_owned(),
        )
        .await
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database};
    use sea_orm_migration::MigrationName;

    use super::*;

    #[test]
    fn test_migration_name() {
        assert_eq!(
            Migration.name(),
            "m20260623_000002_add_status_and_deleted_at_to_organizations"
        );
    }

    #[tokio::test]
    async fn up_reruns_without_adding_a_column_twice() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared("CREATE TABLE organizations (id integer PRIMARY KEY)")
            .await
            .unwrap();
        let manager = SchemaManager::new(&db);

        Migration.up(&manager).await.expect("first run");
        Migration.up(&manager).await.expect("second run");
        for column in ["status", "deleted_at"] {
            assert!(manager.has_column("organizations", column).await.unwrap());
        }
    }
}
