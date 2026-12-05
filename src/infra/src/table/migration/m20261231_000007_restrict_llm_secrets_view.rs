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

//! Narrows the PostgreSQL `llm_secrets` view to the owner kinds an older node knows, so its
//! grantees never see or write secret store credentials. Grants on the view are kept.

use sea_orm::{ConnectionTrait, DatabaseBackend, Statement};
use sea_orm_migration::prelude::*;

use super::m20261230_000004_rename_llm_secrets::{NEW_NAME, OLD_NAME};

/// An allow list, so an owner kind added later stays hidden from the old name.
const LEGACY_KINDS: &str = "'task', 'scorer', 'prompt_webhook', 'workflow_trigger'";

const VIEW_SQL: &str = "SELECT c.relkind::text AS relkind FROM pg_class c \
     JOIN pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = current_schema() AND c.relname = $1";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // The barrier stops a grantee's own function from reading rows the filter removes.
        replace_view(
            manager.get_connection(),
            &format!(
                "CREATE OR REPLACE VIEW {OLD_NAME} WITH (security_barrier = true) AS \
                 SELECT * FROM {NEW_NAME} WHERE owner_kind IN ({LEGACY_KINDS}) WITH CHECK OPTION"
            ),
        )
        .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        replace_view(
            manager.get_connection(),
            &format!("CREATE OR REPLACE VIEW {OLD_NAME} AS SELECT * FROM {NEW_NAME}"),
        )
        .await
    }
}

/// Only PostgreSQL has the view; a database without it is left alone.
async fn replace_view<C: ConnectionTrait>(conn: &C, sql: &str) -> Result<(), DbErr> {
    if conn.get_database_backend() != DatabaseBackend::Postgres {
        return Ok(());
    }
    let relkind = conn
        .query_one(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            VIEW_SQL,
            [OLD_NAME.into()],
        ))
        .await?
        .map(|row| row.try_get::<String>("", "relkind"))
        .transpose()?;
    if relkind.as_deref() == Some("v") {
        conn.execute_unprepared(sql).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use sea_orm::{DatabaseTransaction, TransactionTrait};

    use super::*;
    use crate::table::testing::{meta_store, unique};

    /// A refused statement aborts a PostgreSQL transaction, so each one gets a savepoint.
    async fn run(txn: &DatabaseTransaction, sql: &str) -> Result<u64, DbErr> {
        let savepoint = txn.begin().await?;
        match savepoint.execute_unprepared(sql).await {
            Ok(done) => {
                savepoint.commit().await?;
                Ok(done.rows_affected())
            }
            Err(error) => {
                savepoint.rollback().await?;
                Err(error)
            }
        }
    }

    fn insert(table: &str, id: &str, kind: &str) -> String {
        format!(
            "INSERT INTO {table} (id, secret_ref, org_id, owner_kind, owner_id, purpose, state, \
             ciphertext, created_at, updated_at) VALUES \
             ('{id}', '{id}', 'acme', '{kind}', 'o', 'auth', 'current', 'c', 1, 1)"
        )
    }

    #[tokio::test]
    async fn the_postgres_view_shows_and_accepts_only_legacy_owner_kinds() {
        if !meta_store().await {
            return;
        }
        let conn = crate::db::get_orm_client_rw().await;
        if conn.get_database_backend() != DatabaseBackend::Postgres {
            return;
        }
        // A private schema inside a rolled-back transaction, so no other test sees the view.
        let txn = conn.begin().await.unwrap();
        let schema = unique("view");
        txn.execute_unprepared(&format!(
            "CREATE SCHEMA {schema}; SET LOCAL search_path TO {schema}"
        ))
        .await
        .unwrap();
        let manager = SchemaManager::new(&txn);
        super::super::m20260820_000003_create_llm_secrets::Migration
            .up(&manager)
            .await
            .unwrap();
        super::super::m20261230_000004_rename_llm_secrets::Migration
            .up(&manager)
            .await
            .unwrap();
        Migration.up(&manager).await.unwrap();

        let hidden = [
            "org_secret",
            "org_secret_pointer",
            "probe_token",
            "secret_backend",
        ];
        for kind in hidden {
            run(&txn, &insert(NEW_NAME, kind, kind)).await.unwrap();
            let through_view = insert(OLD_NAME, &format!("v_{kind}"), kind);
            assert!(run(&txn, &through_view).await.is_err(), "{kind}");
        }
        for kind in ["task", "scorer", "prompt_webhook", "workflow_trigger"] {
            run(&txn, &insert(OLD_NAME, kind, kind)).await.unwrap();
        }
        let promote = format!("UPDATE {OLD_NAME} SET owner_kind = 'org_secret'");
        assert!(run(&txn, &promote).await.is_err());
        let retire = format!("UPDATE {OLD_NAME} SET state = 'retired'");
        assert_eq!(run(&txn, &retire).await.unwrap(), 4);
        let delete = format!("DELETE FROM {OLD_NAME}");
        assert_eq!(run(&txn, &delete).await.unwrap(), 4);
        let rest = format!("DELETE FROM {NEW_NAME}");
        assert_eq!(run(&txn, &rest).await.unwrap(), 4);
        txn.rollback().await.unwrap();
    }
}
