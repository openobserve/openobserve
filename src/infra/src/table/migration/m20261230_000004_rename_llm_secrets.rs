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

//! Kept as a registered no-op: an earlier build renamed `llm_secrets`, which the teardown repairs.

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, _manager: &SchemaManager) -> Result<(), DbErr> {
        Ok(())
    }

    async fn down(&self, _manager: &SchemaManager) -> Result<(), DbErr> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Statement};

    use super::*;
    use crate::table::migration::sqlite_and_postgres_for_test;

    #[tokio::test]
    async fn up_and_down_leave_llm_secrets_untouched() {
        for db in sqlite_and_postgres_for_test("noop_llm_secrets").await {
            let manager = SchemaManager::new(&db);
            super::super::m20260820_000003_create_llm_secrets::Migration
                .up(&manager)
                .await
                .unwrap();
            db.execute_unprepared(
                "INSERT INTO llm_secrets (id, secret_ref, org_id, owner_kind, owner_id, purpose, \
                 state, ciphertext, created_at, updated_at) \
                 VALUES ('r1', 'ref1', 'acme', 'task', 'r1', 'auth', 'current', 'c', 1, 1)",
            )
            .await
            .unwrap();

            Migration.up(&manager).await.unwrap();
            Migration.down(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();

            assert!(manager.has_table("llm_secrets").await.unwrap());
            assert!(!manager.has_table("org_credential").await.unwrap());
            assert!(
                manager
                    .has_index("llm_secrets", "uq_llm_secrets_ref_state")
                    .await
                    .unwrap()
            );
            let backend = db.get_database_backend();
            let rows = db
                .query_one(Statement::from_string(
                    backend,
                    "SELECT COUNT(*) AS n FROM llm_secrets",
                ))
                .await
                .unwrap()
                .unwrap()
                .try_get_by_index::<i64>(0)
                .unwrap();
            assert_eq!(rows, 1, "{backend:?}");
        }
    }
}
