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
use sea_orm_migration::prelude::*;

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

#[cfg(test)]
mod tests {
    use collapse::*;

    use super::*;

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
