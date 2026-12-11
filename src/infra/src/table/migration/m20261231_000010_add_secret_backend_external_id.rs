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

//! Adds `external_id` to `org_secret_backends`: the server-generated `sts:ExternalId` of a mapped
//! AWS backend, empty for every other backend.

use sea_orm_migration::prelude::*;

const BACKENDS: &str = "org_secret_backends";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // SQLite drops IF NOT EXISTS, so a retry must skip the column already added.
        if manager
            .has_column(BACKENDS, &OrgSecretBackends::ExternalId.to_string())
            .await?
        {
            return Ok(());
        }
        manager
            .alter_table(
                Table::alter()
                    .table(OrgSecretBackends::Table)
                    .add_column(
                        ColumnDef::new(OrgSecretBackends::ExternalId)
                            .text()
                            .not_null()
                            .default(""),
                    )
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager
            .has_column(BACKENDS, &OrgSecretBackends::ExternalId.to_string())
            .await?
        {
            return Ok(());
        }
        manager
            .alter_table(
                Table::alter()
                    .table(OrgSecretBackends::Table)
                    .drop_column(OrgSecretBackends::ExternalId)
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum OrgSecretBackends {
    Table,
    ExternalId,
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Statement};

    use super::*;
    use crate::table::migration::{
        m20261231_000009_create_org_secrets as create, sqlite_and_postgres_for_test,
    };

    async fn query<C: ConnectionTrait>(db: &C, sql: &str) -> Result<(), DbErr> {
        db.execute(Statement::from_string(db.get_database_backend(), sql))
            .await
            .map(|_| ())
    }

    #[tokio::test]
    async fn existing_backends_get_an_empty_external_id_and_down_removes_it() {
        for db in sqlite_and_postgres_for_test("secret_backend_external_id").await {
            let manager = SchemaManager::new(&db);
            create::Migration.up(&manager).await.unwrap();
            query(
                &db,
                "INSERT INTO org_secret_backends (id, org_id, name, provider, auth_mode, config, \
                 ciphertext, created_by, updated_by, created_at, updated_at) VALUES ('b1', 'o1', \
                 'prod', 'aws', 'static', '{}', 'c', 'u', 'u', 1, 1)",
            )
            .await
            .unwrap();
            Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();
            assert!(manager.has_column(BACKENDS, "external_id").await.unwrap());
            let row = db
                .query_one(Statement::from_string(
                    db.get_database_backend(),
                    "SELECT external_id FROM org_secret_backends WHERE id = 'b1'",
                ))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(row.try_get::<String>("", "external_id").unwrap(), "");

            Migration.down(&manager).await.unwrap();
            assert!(!manager.has_column(BACKENDS, "external_id").await.unwrap());
        }
    }
}
