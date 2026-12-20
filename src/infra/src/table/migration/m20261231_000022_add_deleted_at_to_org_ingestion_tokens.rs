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
use sea_orm::{ConnectionTrait, DatabaseConnection};
use sea_orm_migration::prelude::*;

/// This migration under its names before main took versions 195 and 199.
const RENAMED_MIGRATIONS: [&str; 2] = [
    "m20261231_000010_add_deleted_at_to_org_ingestion_tokens",
    "m20261231_000014_add_deleted_at_to_org_ingestion_tokens",
];

#[derive(DeriveMigrationName)]
pub struct Migration;

#[derive(DeriveIden)]
enum OrgIngestionTokens {
    Table,
    DeletedAt,
}

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // SQLite emits a plain ADD COLUMN for add_column_if_not_exists, so guard explicitly.
        if manager
            .has_column("org_ingestion_tokens", "deleted_at")
            .await?
        {
            return Ok(());
        }
        manager.alter_table(add_deleted_at_statement()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .alter_table(
                Table::alter()
                    .table(OrgIngestionTokens::Table)
                    .drop_column(OrgIngestionTokens::DeletedAt)
                    .to_owned(),
            )
            .await
    }
}

fn add_deleted_at_statement() -> TableAlterStatement {
    Table::alter()
        .table(OrgIngestionTokens::Table)
        .add_column_if_not_exists(
            ColumnDef::new(OrgIngestionTokens::DeletedAt)
                .big_integer()
                .null(),
        )
        .to_owned()
}

/// Drops the pre-rename history rows, which `Migrator::up` refuses to run with; the body reruns.
pub(crate) async fn forget_renamed_token_migrations(db: &DatabaseConnection) -> Result<(), DbErr> {
    if !SchemaManager::new(db).has_table("seaql_migrations").await? {
        return Ok(());
    }
    let stmt = Query::delete()
        .from_table(Alias::new("seaql_migrations"))
        .and_where(Expr::col(Alias::new("version")).is_in(RENAMED_MIGRATIONS))
        .to_owned();
    db.execute(db.get_database_backend().build(&stmt)).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use collapse::*;
    use sea_orm::Database;
    use sea_orm_migration::{MigrationName, MigratorTrait};

    use super::*;
    use crate::table::migration::Migrator;

    #[tokio::test]
    async fn a_database_that_ran_an_earlier_name_migrates_again() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        Migrator::install(&db).await.unwrap();
        // Every other migration applied, this one under its earlier names, its column added.
        let names = Migrator::migrations()
            .into_iter()
            .map(|m| m.name().to_string());
        let names = names
            .filter(|n| n != Migration.name())
            .chain(RENAMED_MIGRATIONS.map(String::from));
        for name in names {
            let row =
                format!("INSERT INTO seaql_migrations (version, applied_at) VALUES ('{name}', 1)");
            db.execute_unprepared(&row).await.unwrap();
        }
        let tables = "CREATE TABLE folders (id); CREATE TABLE org_ingestion_tokens (deleted_at)";
        db.execute_unprepared(tables).await.unwrap();

        crate::table::run_migrations(&db).await.unwrap();
        let applied = Migrator::get_applied_migrations(&db).await.unwrap();
        assert!(applied.iter().any(|m| m.name() == Migration.name()));
    }

    #[test]
    fn postgres_and_sqlite() {
        collapsed_eq!(
            &add_deleted_at_statement().to_string(PostgresQueryBuilder),
            r#"ALTER TABLE "org_ingestion_tokens" ADD COLUMN IF NOT EXISTS "deleted_at" bigint NULL"#
        );
        collapsed_eq!(
            &add_deleted_at_statement().to_string(SqliteQueryBuilder),
            r#"ALTER TABLE "org_ingestion_tokens" ADD COLUMN "deleted_at" bigint NULL"#
        );
    }
}
