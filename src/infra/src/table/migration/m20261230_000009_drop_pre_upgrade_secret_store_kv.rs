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

//! Deletes `kv_store` rows under `secret-store/` that users wrote through `/kv` before the prefix
//! was reserved, so none of them can stand in for a job marker or a prescan result.

use sea_orm::ConnectionTrait;
use sea_orm_migration::prelude::*;

const KV_STORE: &str = "kv_store";
/// The reserved namespace of `secret_store_job_markers`, as a LIKE pattern.
const RESERVED_KEYS: &str = "secret-store/%";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager.has_table(KV_STORE).await? {
            return Ok(());
        }
        let db = manager.get_connection();
        let removed = db
            .execute(db.get_database_backend().build(&delete_statement()))
            .await?
            .rows_affected();
        if removed > 0 {
            log::warn!(
                "[SECRET_STORE] removed {removed} kv_store rows under the reserved secret-store/ \
                 prefix that were written before the upgrade"
            );
        }
        Ok(())
    }

    async fn down(&self, _manager: &SchemaManager) -> Result<(), DbErr> {
        Ok(())
    }
}

/// Runs before any marker writer starts, so every row it matches came from a user.
fn delete_statement() -> DeleteStatement {
    Query::delete()
        .from_table(KvStore::Table)
        .and_where(Expr::col(KvStore::Key).like(RESERVED_KEYS))
        .to_owned()
}

#[derive(DeriveIden)]
enum KvStore {
    Table,
    Key,
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, Statement};

    use super::*;

    #[test]
    fn postgres() {
        assert_eq!(
            &delete_statement().to_string(PostgresQueryBuilder),
            r#"DELETE FROM "kv_store" WHERE "key" LIKE 'secret-store/%'"#
        );
    }

    #[tokio::test]
    async fn pre_upgrade_rows_under_the_reserved_prefix_are_removed_in_every_org() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.expect("no kv_store table yet");
        db.execute_unprepared(
            "CREATE TABLE kv_store (org_id varchar(256), key varchar(256), value blob, \
             created_at bigint, updated_at bigint, PRIMARY KEY (org_id, key))",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            "INSERT INTO kv_store VALUES \
             ('acme', 'secret-store/job/prescan', x'5b5d', 1, 1), \
             ('_meta', 'secret-store/job/agent_token_cutover', x'31', 1, 1), \
             ('acme', 'my-secret-store/job/prescan', x'00', 1, 1), \
             ('acme', 'theme', x'00', 1, 1)",
        )
        .await
        .unwrap();

        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.expect("a rerun finds nothing");

        let rows = db
            .query_all(Statement::from_string(
                db.get_database_backend(),
                "SELECT org_id, key FROM kv_store ORDER BY key",
            ))
            .await
            .unwrap();
        let left: Vec<(String, String)> = rows
            .iter()
            .map(|r| {
                (
                    r.try_get("", "org_id").unwrap(),
                    r.try_get("", "key").unwrap(),
                )
            })
            .collect();
        assert_eq!(
            left,
            [
                (
                    "acme".to_string(),
                    "my-secret-store/job/prescan".to_string()
                ),
                ("acme".to_string(), "theme".to_string()),
            ]
        );
    }
}
