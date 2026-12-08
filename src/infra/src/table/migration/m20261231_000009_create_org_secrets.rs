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

//! Creates `org_secrets` and `org_secret_backends`, the secret store tables. Each row holds its
//! own value or static credential as org-DEK ciphertext.

use sea_orm_migration::prelude::*;

pub const SECRETS_NAME_UQ: &str = "org_secrets_org_name_uq";
pub const SECRETS_BACKEND_IDX: &str = "org_secrets_org_backend_idx";
pub const BACKENDS_NAME_UQ: &str = "org_secret_backends_org_name_uq";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // No IF NOT EXISTS: an old `org_secrets` the teardown missed must stop the upgrade.
        manager.create_table(secrets()).await?;
        manager
            .create_index(unique_name(SECRETS_NAME_UQ, OrgSecrets::Table))
            .await?;
        manager.create_index(secrets_backend_index()).await?;
        manager.create_table(backends()).await?;
        manager
            .create_index(unique_name(BACKENDS_NAME_UQ, OrgSecretBackends::Table))
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(OrgSecrets::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await?;
        manager
            .drop_table(
                Table::drop()
                    .table(OrgSecretBackends::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum OrgSecrets {
    Table,
    Id,
    OrgId,
    Name,
    Description,
    Source,
    Ciphertext,
    BackendId,
    Locator,
    Version,
    JsonKey,
    AllowedHosts,
    CreatedBy,
    UpdatedBy,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum OrgSecretBackends {
    Table,
    Id,
    OrgId,
    Name,
    Provider,
    AuthMode,
    Config,
    Ciphertext,
    CreatedBy,
    UpdatedBy,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum Shared {
    OrgId,
    Name,
}

fn secrets() -> TableCreateStatement {
    Table::create()
        .table(OrgSecrets::Table)
        .col(
            ColumnDef::new(OrgSecrets::Id)
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(ColumnDef::new(OrgSecrets::OrgId).string_len(256).not_null())
        .col(ColumnDef::new(OrgSecrets::Name).string_len(128).not_null())
        .col(ColumnDef::new(OrgSecrets::Description).text().not_null())
        .col(ColumnDef::new(OrgSecrets::Source).string_len(16).not_null())
        .col(
            ColumnDef::new(OrgSecrets::Ciphertext)
                .text()
                .not_null()
                .default(""),
        )
        .col(
            ColumnDef::new(OrgSecrets::BackendId)
                .string_len(27)
                .not_null(),
        )
        .col(ColumnDef::new(OrgSecrets::Locator).text().not_null())
        .col(
            ColumnDef::new(OrgSecrets::Version)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecrets::JsonKey)
                .string_len(256)
                .not_null(),
        )
        .col(ColumnDef::new(OrgSecrets::AllowedHosts).text().not_null())
        .col(
            ColumnDef::new(OrgSecrets::CreatedBy)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecrets::UpdatedBy)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecrets::CreatedAt)
                .big_integer()
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecrets::UpdatedAt)
                .big_integer()
                .not_null(),
        )
        .to_owned()
}

fn backends() -> TableCreateStatement {
    Table::create()
        .table(OrgSecretBackends::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(OrgSecretBackends::Id)
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(
            ColumnDef::new(OrgSecretBackends::OrgId)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecretBackends::Name)
                .string_len(128)
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecretBackends::Provider)
                .string_len(16)
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecretBackends::AuthMode)
                .string_len(16)
                .not_null(),
        )
        .col(ColumnDef::new(OrgSecretBackends::Config).text().not_null())
        .col(
            ColumnDef::new(OrgSecretBackends::Ciphertext)
                .text()
                .not_null()
                .default(""),
        )
        .col(
            ColumnDef::new(OrgSecretBackends::CreatedBy)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecretBackends::UpdatedBy)
                .string_len(256)
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecretBackends::CreatedAt)
                .big_integer()
                .not_null(),
        )
        .col(
            ColumnDef::new(OrgSecretBackends::UpdatedAt)
                .big_integer()
                .not_null(),
        )
        .to_owned()
}

fn unique_name<T: Iden + 'static>(name: &str, table: T) -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(name)
        .table(table)
        .col(Shared::OrgId)
        .col(Shared::Name)
        .unique()
        .to_owned()
}

/// The pointer scan of a backend delete reads by `(org_id, backend_id)`.
fn secrets_backend_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(SECRETS_BACKEND_IDX)
        .table(OrgSecrets::Table)
        .col(OrgSecrets::OrgId)
        .col(OrgSecrets::BackendId)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Statement};

    use super::*;
    use crate::table::migration::{
        m20261230_000001_create_org_secret_store as old_store,
        m20261231_000008_drop_old_secret_store as teardown, sqlite_and_postgres_for_test,
    };

    const TABLES: [&str; 2] = ["org_secrets", "org_secret_backends"];

    async fn insert_secret<C: ConnectionTrait>(db: &C, id: &str, org: &str, name: &str) -> bool {
        let sql = format!(
            "INSERT INTO org_secrets (id, org_id, name, description, source, ciphertext, \
             backend_id, locator, version, json_key, allowed_hosts, created_by, updated_by, \
             created_at, updated_at) VALUES ('{id}', '{org}', '{name}', '', 'local', 'c', '', '', \
             '', '', '[\"api.example.com\"]', 'u', 'u', 1, 1)"
        );
        db.execute(Statement::from_string(db.get_database_backend(), sql))
            .await
            .is_ok()
    }

    async fn assert_new_shape(manager: &SchemaManager<'_>) {
        for table in TABLES {
            assert!(manager.has_table(table).await.unwrap(), "{table}");
            assert!(manager.has_column(table, "ciphertext").await.unwrap());
        }
        for column in ["value_ref", "kind", "state"] {
            assert!(!manager.has_column("org_secrets", column).await.unwrap());
        }
        assert!(
            !manager
                .has_column("org_secret_backends", "credential_ref")
                .await
                .unwrap()
        );
        for (table, index) in [
            ("org_secrets", SECRETS_NAME_UQ),
            ("org_secrets", SECRETS_BACKEND_IDX),
            ("org_secret_backends", BACKENDS_NAME_UQ),
        ] {
            assert!(manager.has_index(table, index).await.unwrap(), "{index}");
        }
    }

    #[tokio::test]
    async fn up_creates_both_tables_and_down_drops_them() {
        for db in sqlite_and_postgres_for_test("org_secrets").await {
            let manager = SchemaManager::new(&db);
            Migration.up(&manager).await.unwrap();
            assert_new_shape(&manager).await;
            Migration.down(&manager).await.unwrap();
            for table in TABLES {
                assert!(!manager.has_table(table).await.unwrap(), "{table}");
            }
        }
    }

    #[tokio::test]
    async fn names_are_unique_per_org_only() {
        for db in sqlite_and_postgres_for_test("org_secrets_uq").await {
            Migration.up(&SchemaManager::new(&db)).await.unwrap();
            assert!(insert_secret(&db, "a", "o1", "TOKEN").await);
            assert!(insert_secret(&db, "b", "o2", "TOKEN").await);
            assert!(!insert_secret(&db, "c", "o1", "TOKEN").await);
        }
    }

    #[tokio::test]
    async fn old_store_then_teardown_then_this_yields_the_new_shape() {
        for db in sqlite_and_postgres_for_test("org_secrets_upgrade").await {
            let manager = SchemaManager::new(&db);
            old_store::Migration.up(&manager).await.unwrap();
            teardown::Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();
            assert_new_shape(&manager).await;
            assert!(insert_secret(&db, "a", "o1", "TOKEN").await);
        }
    }

    #[tokio::test]
    async fn a_surviving_old_org_secrets_fails_loudly() {
        for db in sqlite_and_postgres_for_test("org_secrets_survivor").await {
            let manager = SchemaManager::new(&db);
            old_store::Migration.up(&manager).await.unwrap();
            assert!(Migration.up(&manager).await.is_err());
            assert!(
                !manager
                    .has_column("org_secrets", "ciphertext")
                    .await
                    .unwrap()
            );
        }
    }
}
