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

//! Every schema change of the secret store integration, in one migration.
//! Each step skips what is already there, so a retry is safe.

use sea_orm_migration::prelude::*;

pub const REF_VALIDATIONS_TABLE: &str = "secret_ref_validations";

/// `(table, column)`: nullable text columns added to tables that exist.
const ADDED_COLUMNS: &[(&str, &str)] = &[("synthetics_probe_tokens", "location_id")];

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(ref_validations()).await?;
        for &(table, column) in ADDED_COLUMNS {
            if !manager.has_table(table).await? || manager.has_column(table, column).await? {
                continue;
            }
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new(table))
                        .add_column(ColumnDef::new(Alias::new(column)).text().null())
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for &(table, column) in ADDED_COLUMNS.iter().rev() {
            if !manager.has_table(table).await? || !manager.has_column(table, column).await? {
                continue;
            }
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new(table))
                        .drop_column(Alias::new(column))
                        .to_owned(),
                )
                .await?;
        }
        manager
            .drop_table(
                Table::drop()
                    .table(Alias::new(REF_VALIDATIONS_TABLE))
                    .if_exists()
                    .to_owned(),
            )
            .await?;
        Ok(())
    }
}

#[derive(DeriveIden)]
enum SecretRefValidations {
    Table,
    OrgId,
    Consumer,
    ObjectId,
    Slot,
    TextDigest,
    ValidatedBy,
    ValidatedAt,
}

fn ref_validations() -> TableCreateStatement {
    Table::create()
        .table(SecretRefValidations::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(SecretRefValidations::OrgId)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecretRefValidations::Consumer)
                .string_len(64)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecretRefValidations::ObjectId)
                .text()
                .not_null(),
        )
        .col(ColumnDef::new(SecretRefValidations::Slot).text().not_null())
        .col(
            ColumnDef::new(SecretRefValidations::TextDigest)
                .string_len(64)
                .not_null(),
        )
        .col(
            ColumnDef::new(SecretRefValidations::ValidatedBy)
                .text()
                .not_null(),
        )
        .col(
            ColumnDef::new(SecretRefValidations::ValidatedAt)
                .big_integer()
                .not_null(),
        )
        .primary_key(
            Index::create()
                .col(SecretRefValidations::OrgId)
                .col(SecretRefValidations::Consumer)
                .col(SecretRefValidations::ObjectId)
                .col(SecretRefValidations::Slot)
                .col(SecretRefValidations::TextDigest),
        )
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::ConnectionTrait;

    use super::*;
    use crate::table::migration::sqlite_and_postgres_for_test;

    #[tokio::test]
    async fn up_is_repeatable_and_down_reverts_everything() {
        for db in sqlite_and_postgres_for_test("secret_store_integration").await {
            let manager = SchemaManager::new(&db);
            db.execute_unprepared(
                "CREATE TABLE synthetics_probe_tokens (id BIGINT PRIMARY KEY, token TEXT NOT NULL)",
            )
            .await
            .unwrap();
            Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();
            assert!(manager.has_table(REF_VALIDATIONS_TABLE).await.unwrap());
            assert!(
                manager
                    .has_column("synthetics_probe_tokens", "location_id")
                    .await
                    .unwrap()
            );

            Migration.down(&manager).await.unwrap();
            assert!(!manager.has_table(REF_VALIDATIONS_TABLE).await.unwrap());
            assert!(
                !manager
                    .has_column("synthetics_probe_tokens", "location_id")
                    .await
                    .unwrap()
            );
            assert!(
                manager
                    .has_column("synthetics_probe_tokens", "token")
                    .await
                    .unwrap()
            );
        }
    }
}
