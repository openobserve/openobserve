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
/// `(table, column)`: unused text columns that shipped `NOT NULL`, so inserts need them gone.
const DROPPED_COLUMNS: &[(&str, &str)] = &[("org_secrets", "allowed_hosts")];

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
        for &(table, column) in DROPPED_COLUMNS {
            if manager.has_table(table).await? && manager.has_column(table, column).await? {
                manager
                    .alter_table(
                        Table::alter()
                            .table(Alias::new(table))
                            .drop_column(Alias::new(column))
                            .to_owned(),
                    )
                    .await?;
            }
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for &(table, column) in DROPPED_COLUMNS {
            if !manager.has_table(table).await? || manager.has_column(table, column).await? {
                continue;
            }
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new(table))
                        .add_column(
                            ColumnDef::new(Alias::new(column))
                                .text()
                                .not_null()
                                .default("[]"),
                        )
                        .to_owned(),
                )
                .await?;
        }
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
    use crate::table::migration::{
        m20261231_000009_create_org_secrets, sqlite_and_postgres_for_test,
    };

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

    #[tokio::test]
    async fn up_drops_the_shipped_hosts_column_so_rows_insert_without_it() {
        const INSERT: &str = "INSERT INTO org_secrets (id, org_id, name, description, source, \
                              ciphertext, backend_id, locator, version, json_key, created_by, \
                              updated_by, created_at, updated_at) VALUES ('s1', 'o1', 'TOKEN', '', \
                              'local', 'c', '', '', '', '', 'u', 'u', 1, 1)";
        for db in sqlite_and_postgres_for_test("secret_store_drop_hosts").await {
            let manager = SchemaManager::new(&db);
            m20261231_000009_create_org_secrets::Migration
                .up(&manager)
                .await
                .unwrap();
            assert!(
                manager
                    .has_column("org_secrets", "allowed_hosts")
                    .await
                    .unwrap()
            );
            assert!(db.execute_unprepared(INSERT).await.is_err());

            Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();
            assert!(
                !manager
                    .has_column("org_secrets", "allowed_hosts")
                    .await
                    .unwrap()
            );
            db.execute_unprepared(INSERT).await.unwrap();

            Migration.down(&manager).await.unwrap();
            assert!(
                manager
                    .has_column("org_secrets", "allowed_hosts")
                    .await
                    .unwrap()
            );
        }
    }
}
