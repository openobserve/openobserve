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

//! Removes the first secret store: its tables, columns, credential rows and kv rows, and
//! restores `UNIQUE(token)` on probe tokens. Renames `credential_values` back to `llm_secrets`.

use sea_orm::{ConnectionTrait, DatabaseBackend, DatabaseTransaction, Statement, TransactionTrait};
use sea_orm_migration::prelude::*;

const LLM_SECRETS: &str = "llm_secrets";
const OLD_TABLE: &str = "credential_values";
const PROBE_TOKENS: &str = "synthetics_probe_tokens";
const PG_TOKEN_UNIQUE: &str = "synthetics_probe_tokens_token_key";
const TABLE: &str = "table";
const VIEW: &str = "view";

const STORE_OWNER_KINDS: [&str; 4] = [
    "org_secret",
    "org_secret_pointer",
    "probe_token",
    "secret_backend",
];
const STORE_TABLES: [&str; 11] = [
    "org_secrets",
    "org_secret_values",
    "org_secret_consumers",
    "secret_refs",
    "secret_dependencies",
    "secret_consumer_auth",
    "secret_aliases",
    "secret_backends",
    "secret_backend_identities",
    "secret_identity_jobs",
    "synthetics_env_retired",
];
const STORE_COLUMNS: [(&str, &str); 5] = [
    ("synthetics_environments", "incarnation"),
    ("synthetics_jobs", "env_incarnation"),
    ("synthetics_agents", "last_tokenless_credential_resolve_at"),
    ("autoresolve_steps", "sent_values"),
    ("organizations", "org_incarnation"),
];
const PROBE_TOKEN_INDEXES: [&str; 3] = [
    "synthetics_probe_tokens_token_sha256_idx",
    "synthetics_probe_tokens_token_sha256_nonempty_uq",
    "synthetics_probe_tokens_token_nonempty_uq",
];
const PROBE_TOKEN_COLUMNS: &str =
    "id, org_id, token, enabled, created_by, created_at, updated_at, name, is_default";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let txn = manager.get_connection().begin().await?;
        let backend = txn.get_database_backend();
        if !matches!(backend, DatabaseBackend::Postgres | DatabaseBackend::Sqlite) {
            return Err(DbErr::Migration("unsupported meta store".into()));
        }
        restore_llm_secrets(&txn).await?;
        if is_table(&txn, LLM_SECRETS).await? {
            let kinds = STORE_OWNER_KINDS.map(|kind| format!("'{kind}'")).join(", ");
            txn.execute_unprepared(&format!(
                "DELETE FROM {LLM_SECRETS} WHERE owner_kind IN ({kinds})"
            ))
            .await?;
        }
        for table in STORE_TABLES {
            txn.execute_unprepared(&format!("DROP TABLE IF EXISTS {table}"))
                .await?;
        }
        for (table, column) in STORE_COLUMNS {
            if has_column(&txn, table, column).await? {
                txn.execute_unprepared(&format!("ALTER TABLE {table} DROP COLUMN {column}"))
                    .await?;
            }
        }
        restore_probe_token_uniqueness(&txn).await?;
        if is_table(&txn, "kv_store").await? {
            txn.execute_unprepared("DELETE FROM kv_store WHERE key LIKE 'secret-store/%'")
                .await?;
        }
        txn.commit().await
    }

    async fn down(&self, _manager: &SchemaManager) -> Result<(), DbErr> {
        Ok(())
    }
}

/// Repairs a database that ran the first `000004`, which renamed the table to
/// `credential_values` and, on PostgreSQL, left an `llm_secrets` view over it.
async fn restore_llm_secrets(txn: &DatabaseTransaction) -> Result<(), DbErr> {
    if relkind(txn, LLM_SECRETS).await?.as_deref() == Some(VIEW) {
        txn.execute_unprepared(&format!("DROP VIEW {LLM_SECRETS}"))
            .await?;
    }
    if !is_table(txn, OLD_TABLE).await? {
        return Ok(());
    }
    // Checked after the view drop: the view shares the name and must not trigger the abort.
    if relkind(txn, LLM_SECRETS).await?.is_some() {
        return Err(DbErr::Migration(format!(
            "both {OLD_TABLE} and {LLM_SECRETS} exist; keep the one holding the credentials, \
             drop the other, and restart"
        )));
    }
    txn.execute_unprepared(&format!("ALTER TABLE {OLD_TABLE} RENAME TO {LLM_SECRETS}"))
        .await?;
    Ok(())
}

async fn restore_probe_token_uniqueness(txn: &DatabaseTransaction) -> Result<(), DbErr> {
    if !is_table(txn, PROBE_TOKENS).await? {
        return Ok(());
    }
    let has_store_columns = has_column(txn, PROBE_TOKENS, "token_sha256").await?
        || has_column(txn, PROBE_TOKENS, "token_ref").await?;
    if txn.get_database_backend() == DatabaseBackend::Sqlite {
        reject_blank_tokens(txn).await?;
        if has_store_columns || !has_sqlite_token_unique(txn).await? {
            rebuild_sqlite_probe_tokens(txn).await?;
        }
        return Ok(());
    }
    txn.execute_unprepared(&format!(
        "LOCK TABLE {PROBE_TOKENS} IN ACCESS EXCLUSIVE MODE"
    ))
    .await?;
    reject_blank_tokens(txn).await?;
    for index in PROBE_TOKEN_INDEXES {
        txn.execute_unprepared(&format!("DROP INDEX IF EXISTS {index}"))
            .await?;
    }
    txn.execute_unprepared(&format!(
        "ALTER TABLE {PROBE_TOKENS} DROP COLUMN IF EXISTS token_ref, \
         DROP COLUMN IF EXISTS token_sha256"
    ))
    .await?;
    if !has_pg_constraint(txn, PG_TOKEN_UNIQUE).await? {
        txn.execute_unprepared(&format!(
            "ALTER TABLE {PROBE_TOKENS} ADD CONSTRAINT {PG_TOKEN_UNIQUE} UNIQUE (token)"
        ))
        .await?;
    }
    Ok(())
}

/// A blanked token cannot take part in `UNIQUE(token)` and no probe can present it.
async fn reject_blank_tokens(txn: &DatabaseTransaction) -> Result<(), DbErr> {
    let row = txn
        .query_one(Statement::from_string(
            txn.get_database_backend(),
            format!("SELECT COUNT(*) FROM {PROBE_TOKENS} WHERE token = ''"),
        ))
        .await?;
    let blank = row.map_or(Ok(0), |r| r.try_get_by_index::<i64>(0))?;
    if blank > 0 {
        return Err(DbErr::Migration(format!(
            "cannot restore UNIQUE(token) on {PROBE_TOKENS}: {blank} row(s) have an empty \
             value in column `token`, and no probe can authenticate with them. Delete them \
             with `DELETE FROM {PROBE_TOKENS} WHERE token = ''`, create new agent tokens for \
             the affected orgs, update those probes, and restart"
        )));
    }
    Ok(())
}

/// SQLite cannot drop a column a partial index uses or add a constraint, so the table is
/// rebuilt in its pre-store shape.
async fn rebuild_sqlite_probe_tokens(txn: &DatabaseTransaction) -> Result<(), DbErr> {
    for sql in [
        "CREATE TABLE synthetics_probe_tokens_rebuild (
            id varchar NOT NULL PRIMARY KEY,
            org_id varchar NOT NULL,
            token varchar NOT NULL UNIQUE,
            enabled boolean NOT NULL DEFAULT TRUE,
            created_by varchar NOT NULL,
            created_at bigint NOT NULL,
            updated_at bigint NOT NULL,
            name varchar NOT NULL DEFAULT 'default',
            is_default boolean NOT NULL DEFAULT FALSE
        )",
        &format!(
            "INSERT INTO synthetics_probe_tokens_rebuild ({PROBE_TOKEN_COLUMNS}) \
             SELECT {PROBE_TOKEN_COLUMNS} FROM {PROBE_TOKENS}"
        ),
        "DROP TABLE synthetics_probe_tokens",
        "ALTER TABLE synthetics_probe_tokens_rebuild RENAME TO synthetics_probe_tokens",
        "CREATE INDEX idx_synthetics_probe_tokens_org_id ON synthetics_probe_tokens (org_id)",
        "CREATE UNIQUE INDEX idx_synthetics_probe_tokens_org_name_uq \
         ON synthetics_probe_tokens (org_id, name)",
    ] {
        txn.execute_unprepared(sql).await?;
    }
    Ok(())
}

async fn is_table(txn: &DatabaseTransaction, name: &str) -> Result<bool, DbErr> {
    Ok(relkind(txn, name).await?.as_deref() == Some(TABLE))
}

/// `table`, `view` or another kind of relation of that name in the current schema.
async fn relkind(txn: &DatabaseTransaction, name: &str) -> Result<Option<String>, DbErr> {
    let sql = match txn.get_database_backend() {
        DatabaseBackend::Postgres => {
            "SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' \
             ELSE c.relkind::text END AS kind \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = current_schema() AND c.relname = $1"
        }
        _ => "SELECT type AS kind FROM sqlite_master WHERE name = ?",
    };
    let row = txn
        .query_one(Statement::from_sql_and_values(
            txn.get_database_backend(),
            sql,
            [name.into()],
        ))
        .await?;
    row.map(|r| r.try_get::<String>("", "kind")).transpose()
}

async fn has_column(txn: &DatabaseTransaction, table: &str, column: &str) -> Result<bool, DbErr> {
    let sql = match txn.get_database_backend() {
        DatabaseBackend::Postgres => {
            "SELECT 1 FROM information_schema.columns \
             WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2"
        }
        _ => "SELECT 1 FROM pragma_table_info(?) WHERE name = ?",
    };
    exists(txn, sql, &[table, column]).await
}

async fn has_pg_constraint(txn: &DatabaseTransaction, name: &str) -> Result<bool, DbErr> {
    let sql = "SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace \
               WHERE n.nspname = current_schema() AND c.conname = $1";
    exists(txn, sql, &[name]).await
}

/// Whether some unique index covers `token` alone, as the pre-store column constraint did.
async fn has_sqlite_token_unique(txn: &DatabaseTransaction) -> Result<bool, DbErr> {
    let sql = "SELECT 1 FROM pragma_index_list(?) AS l \
               WHERE l.\"unique\" = 1 AND l.partial = 0 \
               AND (SELECT group_concat(i.name) FROM pragma_index_info(l.name) AS i) = 'token'";
    exists(txn, sql, &[PROBE_TOKENS]).await
}

async fn exists(txn: &DatabaseTransaction, sql: &str, values: &[&str]) -> Result<bool, DbErr> {
    let values = values.iter().map(|v| (*v).into());
    let row = txn
        .query_one(Statement::from_sql_and_values(
            txn.get_database_backend(),
            sql,
            values,
        ))
        .await?;
    Ok(row.is_some())
}

#[cfg(test)]
mod tests {
    use config::utils::encryption::Algorithm;
    use sea_orm::{ConnectOptions, Database, DatabaseConnection};

    use super::*;
    use crate::table::migration::{
        m20241227_000001_create_organizations_table as organizations,
        m20260707_000004_create_synthetics_probe_tokens as probe_tokens,
        m20260724_000001_add_name_is_default_to_synthetics_probe_tokens as named_tokens,
        m20260820_000003_create_llm_secrets as llm_secrets,
        m20261230_000001_create_org_secret_store as store_tables,
        m20261230_000003_add_secret_store_columns as store_columns,
        m20261230_000004_rename_llm_secrets as rename_llm_secrets,
        m20261230_000005_create_secret_backends as backends,
        m20261230_000006_probe_token_partial_unique as partial_unique,
        m20261230_000008_add_autoresolve_step_sent_values as sent_values,
        m20261230_000009_drop_pre_upgrade_secret_store_kv as reserved_kv,
        m20261231_000002_drop_secret_backend_cache_ages as cache_ages,
        sqlite_and_postgres_for_test,
    };

    const PRE_STORE_KINDS: [&str; 4] = ["task", "scorer", "prompt_webhook", "workflow_trigger"];
    const DEK: [u8; 64] = [3; 64];

    #[derive(Clone, Copy, PartialEq)]
    enum Before {
        /// `000004` is a no-op: `llm_secrets` stays a table.
        Fresh,
        /// The first `000004` ran: `credential_values`, plus the view on PostgreSQL.
        OldRename,
    }

    async fn run(db: &DatabaseConnection, sql: &str) {
        db.execute_unprepared(sql)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
    }

    async fn count(db: &DatabaseConnection, sql: &str) -> i64 {
        let row = db
            .query_one(Statement::from_string(db.get_database_backend(), sql))
            .await
            .unwrap()
            .unwrap();
        row.try_get_by_index::<i64>(0).unwrap()
    }

    async fn relation(db: &DatabaseConnection, name: &str) -> Option<String> {
        let txn = db.begin().await.unwrap();
        let kind = relkind(&txn, name).await.unwrap();
        txn.commit().await.unwrap();
        kind
    }

    async fn column(db: &DatabaseConnection, table: &str, column: &str) -> bool {
        let txn = db.begin().await.unwrap();
        let found = has_column(&txn, table, column).await.unwrap();
        txn.commit().await.unwrap();
        found
    }

    /// The tables the teardown touches, as they stood before the store.
    async fn pre_store(db: &DatabaseConnection) {
        let manager = SchemaManager::new(db);
        organizations::Migration.up(&manager).await.unwrap();
        probe_tokens::Migration.up(&manager).await.unwrap();
        named_tokens::Migration.up(&manager).await.unwrap();
        llm_secrets::Migration.up(&manager).await.unwrap();
        for sql in [
            "CREATE TABLE synthetics_environments (id varchar PRIMARY KEY, org_id varchar)",
            "CREATE TABLE synthetics_jobs (id varchar PRIMARY KEY)",
            "CREATE TABLE synthetics_agents (id varchar PRIMARY KEY)",
            "CREATE TABLE autoresolve_steps (id varchar PRIMARY KEY)",
            "CREATE TABLE kv_store (org_id varchar(256) NOT NULL, key varchar(256) NOT NULL, \
             value text, created_at bigint, updated_at bigint, PRIMARY KEY (org_id, key))",
        ] {
            run(db, sql).await;
        }
    }

    /// The schema the merged store left behind, with rows of every kind it touched.
    async fn merged_store(db: &DatabaseConnection, before: Before) -> &'static str {
        let manager = SchemaManager::new(db);
        pre_store(db).await;
        store_tables::Migration.up(&manager).await.unwrap();
        store_columns::Migration.up(&manager).await.unwrap();
        let credentials = match before {
            Before::Fresh => {
                rename_llm_secrets::Migration.up(&manager).await.unwrap();
                LLM_SECRETS
            }
            Before::OldRename => {
                run(db, "ALTER TABLE llm_secrets RENAME TO credential_values").await;
                if db.get_database_backend() == DatabaseBackend::Postgres {
                    run(
                        db,
                        "CREATE VIEW llm_secrets AS SELECT * FROM credential_values",
                    )
                    .await;
                }
                OLD_TABLE
            }
        };
        backends::Migration.up(&manager).await.unwrap();
        partial_unique::Migration.up(&manager).await.unwrap();
        sent_values::Migration.up(&manager).await.unwrap();
        reserved_kv::Migration.up(&manager).await.unwrap();
        cache_ages::Migration.up(&manager).await.unwrap();

        let kinds = PRE_STORE_KINDS.iter().chain(STORE_OWNER_KINDS.iter());
        for (i, kind) in kinds.enumerate() {
            let sealed = Algorithm::Aes256Siv
                .encrypt(&DEK, &format!("value-{kind}"))
                .unwrap();
            run(
                db,
                &format!(
                    "INSERT INTO {credentials} (id, secret_ref, org_id, owner_kind, owner_id, \
                     purpose, state, ciphertext, created_at, updated_at) VALUES \
                     ('c{i}', 'ref{i}', 'acme', '{kind}', 'o{i}', 'auth', 'current', '{sealed}', \
                     1, 1)"
                ),
            )
            .await;
        }
        run(
            db,
            "INSERT INTO synthetics_probe_tokens (id, org_id, token, enabled, created_by, \
             created_at, updated_at, name, is_default, token_sha256) VALUES \
             ('t1', 'acme', 'o2syn_a', TRUE, 'u', 1, 1, 'default', TRUE, 'h1'), \
             ('t2', 'beta', 'o2syn_b', TRUE, 'u', 1, 1, 'default', TRUE, 'h2')",
        )
        .await;
        run(
            db,
            "INSERT INTO kv_store (org_id, key, value, created_at, updated_at) VALUES \
             ('acme', 'secret-store/job/prescan', 'v', 1, 1), ('acme', 'theme', 'v', 1, 1), \
             ('acme', 'my-secret-store/x', 'v', 1, 1)",
        )
        .await;
        credentials
    }

    async fn assert_torn_down(db: &DatabaseConnection) {
        assert_eq!(relation(db, LLM_SECRETS).await.as_deref(), Some(TABLE));
        assert_eq!(relation(db, OLD_TABLE).await, None);
        assert_eq!(relation(db, "org_credential").await, None);
        for table in STORE_TABLES {
            assert_eq!(relation(db, table).await, None, "{table} survived");
        }
        for (table, name) in STORE_COLUMNS {
            assert!(!column(db, table, name).await, "{table}.{name} survived");
        }
        for name in ["token_sha256", "token_ref"] {
            assert!(!column(db, PROBE_TOKENS, name).await, "{name} survived");
        }
        assert!(column(db, "organizations", "org_name").await);
        assert!(
            SchemaManager::new(db)
                .has_index(LLM_SECRETS, "uq_llm_secrets_ref_state")
                .await
                .unwrap()
        );

        let kinds = PRE_STORE_KINDS.map(|k| format!("'{k}'")).join(", ");
        assert_eq!(
            count(db, "SELECT COUNT(*) FROM llm_secrets").await,
            PRE_STORE_KINDS.len() as i64
        );
        assert_eq!(
            count(
                db,
                &format!("SELECT COUNT(*) FROM llm_secrets WHERE owner_kind IN ({kinds})")
            )
            .await,
            PRE_STORE_KINDS.len() as i64
        );
        assert_eq!(
            count(
                db,
                "SELECT COUNT(*) FROM kv_store WHERE key LIKE 'secret-store/%'"
            )
            .await,
            0
        );
        assert_eq!(
            count(
                db,
                "SELECT COUNT(*) FROM kv_store WHERE key IN ('theme', 'my-secret-store/x')"
            )
            .await,
            2
        );

        assert_eq!(
            count(db, "SELECT COUNT(*) FROM synthetics_probe_tokens").await,
            2
        );
        let duplicate = db
            .execute_unprepared(
                "INSERT INTO synthetics_probe_tokens (id, org_id, token, enabled, created_by, \
                 created_at, updated_at, name, is_default) VALUES \
                 ('t3', 'gamma', 'o2syn_a', TRUE, 'u', 1, 1, 'default', TRUE)",
            )
            .await
            .unwrap_err();
        assert!(
            duplicate.to_string().to_lowercase().contains("unique"),
            "{duplicate}"
        );
        let duplicate_name = db
            .execute_unprepared(
                "INSERT INTO synthetics_probe_tokens (id, org_id, token, enabled, created_by, \
                 created_at, updated_at, name, is_default) VALUES \
                 ('t4', 'acme', 'o2syn_c', TRUE, 'u', 1, 1, 'default', TRUE)",
            )
            .await
            .unwrap_err();
        assert!(
            duplicate_name.to_string().to_lowercase().contains("unique"),
            "{duplicate_name}"
        );
    }

    /// The runtime entities and queries, not raw SQL, must read the schema the teardown leaves.
    async fn production_queries_work(db: &DatabaseConnection) {
        use crate::table::llm_secrets as llm_secrets_table;

        for (i, kind) in PRE_STORE_KINDS.iter().enumerate() {
            let rows = llm_secrets_table::find_all_by_owner(db, "acme", kind, &format!("o{i}"))
                .await
                .unwrap();
            assert_eq!(rows.len(), 1, "{kind}");
            let opened = Algorithm::Aes256Siv
                .decrypt(&DEK, &rows[0].ciphertext)
                .unwrap();
            assert_eq!(opened, format!("value-{kind}"));
        }
    }

    async fn every_state(db: &DatabaseConnection) {
        let manager = SchemaManager::new(db);
        for (table, name) in STORE_COLUMNS {
            assert!(
                column(db, table, name).await,
                "{table}.{name} was never added"
            );
        }
        Migration.up(&manager).await.unwrap();
        assert_torn_down(db).await;
        production_queries_work(db).await;
        Migration
            .up(&manager)
            .await
            .expect("a re-run skips every step");
        assert_torn_down(db).await;
        Migration.down(&manager).await.unwrap();
        assert_torn_down(db).await;
    }

    async fn sqlite() -> DatabaseConnection {
        let mut options = ConnectOptions::new("sqlite::memory:".to_string());
        options.max_connections(1).min_connections(1);
        Database::connect(options).await.unwrap()
    }

    #[tokio::test]
    async fn sqlite_fresh_install_drops_the_store_and_keeps_llm_secrets() {
        let db = sqlite().await;
        assert_eq!(merged_store(&db, Before::Fresh).await, LLM_SECRETS);
        every_state(&db).await;
    }

    #[tokio::test]
    async fn sqlite_that_ran_the_first_rename_gets_llm_secrets_back() {
        let db = sqlite().await;
        assert_eq!(merged_store(&db, Before::OldRename).await, OLD_TABLE);
        assert_eq!(relation(&db, LLM_SECRETS).await, None);
        every_state(&db).await;
    }

    #[tokio::test]
    async fn fresh_install_without_store_schema_leaves_llm_secrets_untouched() {
        for db in sqlite_and_postgres_for_test("teardown_fresh").await {
            let manager = SchemaManager::new(&db);
            llm_secrets::Migration.up(&manager).await.unwrap();
            rename_llm_secrets::Migration.up(&manager).await.unwrap();
            run(
                &db,
                "INSERT INTO llm_secrets (id, secret_ref, org_id, owner_kind, owner_id, purpose, \
                 state, ciphertext, created_at, updated_at) \
                 VALUES ('r1', 'ref1', 'acme', 'task', 'r1', 'auth', 'current', 'c', 1, 1)",
            )
            .await;
            Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();
            assert_eq!(relation(&db, LLM_SECRETS).await.as_deref(), Some(TABLE));
            assert_eq!(count(&db, "SELECT COUNT(*) FROM llm_secrets").await, 1);
            assert!(
                manager
                    .has_index(LLM_SECRETS, "uq_llm_secrets_ref_state")
                    .await
                    .unwrap()
            );
        }
    }

    #[tokio::test]
    async fn both_credential_tables_abort_and_change_nothing() {
        for db in sqlite_and_postgres_for_test("teardown_both").await {
            merged_store(&db, Before::OldRename).await;
            run(&db, "DROP VIEW IF EXISTS llm_secrets").await;
            run(&db, "CREATE TABLE llm_secrets (id varchar PRIMARY KEY)").await;
            let error = Migration.up(&SchemaManager::new(&db)).await.unwrap_err();
            assert!(
                error.to_string().contains("both credential_values"),
                "{error}"
            );
            assert_eq!(relation(&db, OLD_TABLE).await.as_deref(), Some(TABLE));
            assert_eq!(relation(&db, LLM_SECRETS).await.as_deref(), Some(TABLE));
            assert_eq!(relation(&db, "org_secrets").await.as_deref(), Some(TABLE));
        }
    }

    #[tokio::test]
    async fn an_empty_probe_token_aborts_before_anything_is_dropped() {
        for db in sqlite_and_postgres_for_test("teardown_blank").await {
            merged_store(&db, Before::Fresh).await;
            run(
                &db,
                "UPDATE synthetics_probe_tokens SET token = '' WHERE id = 't2'",
            )
            .await;
            let error = Migration.up(&SchemaManager::new(&db)).await.unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("DELETE FROM synthetics_probe_tokens WHERE token = ''"),
                "{error}"
            );
            assert_eq!(relation(&db, "org_secrets").await.as_deref(), Some(TABLE));
            assert!(column(&db, PROBE_TOKENS, "token_sha256").await);
        }
    }

    #[tokio::test]
    async fn an_empty_probe_token_aborts_a_rerun_on_the_restored_shape() {
        for db in sqlite_and_postgres_for_test("teardown_blank_rerun").await {
            merged_store(&db, Before::Fresh).await;
            let manager = SchemaManager::new(&db);
            Migration.up(&manager).await.unwrap();
            run(
                &db,
                "UPDATE synthetics_probe_tokens SET token = '' WHERE id = 't2'",
            )
            .await;
            let error = Migration.up(&manager).await.unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("DELETE FROM synthetics_probe_tokens WHERE token = ''"),
                "{error}"
            );
        }
    }

    #[tokio::test]
    async fn postgres_every_state_drops_the_view_and_keeps_table_grants() {
        for before in [Before::Fresh, Before::OldRename] {
            for db in sqlite_and_postgres_for_test("teardown_pg").await {
                if db.get_database_backend() != DatabaseBackend::Postgres {
                    continue;
                }
                let credentials = merged_store(&db, before).await;
                if before == Before::OldRename {
                    assert_eq!(relation(&db, LLM_SECRETS).await.as_deref(), Some(VIEW));
                }
                let role = format!("o2_teardown_{}", config::utils::time::now_micros());
                run(
                    &db,
                    &format!("CREATE ROLE {role}; GRANT SELECT, INSERT ON {credentials} TO {role}"),
                )
                .await;
                every_state(&db).await;
                let privileges = count(
                    &db,
                    &format!(
                        "SELECT COUNT(*) FROM (VALUES ('SELECT'), ('INSERT')) AS p(name) \
                         WHERE has_table_privilege('{role}', 'llm_secrets', p.name)"
                    ),
                )
                .await;
                run(&db, &format!("REVOKE ALL ON llm_secrets FROM {role}")).await;
                run(&db, &format!("DROP ROLE {role}")).await;
                assert_eq!(privileges, 2, "table grants follow the rename");
            }
        }
    }
}
