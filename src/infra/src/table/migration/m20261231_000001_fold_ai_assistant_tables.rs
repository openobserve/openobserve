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

//! Folds `paid_overage_attribution`, `ai_access_requests` and `ai_chat_imports` into existing
//! tables, moves seen marks onto `ai_chat_sessions`, and drops the three tables.

use sea_orm::{ConnectionTrait, Statement};
use sea_orm_migration::prelude::*;

use super::{
    m20261225_000006_create_ai_access_requests as access_requests,
    m20261225_000012_create_ai_chat_imports as chat_imports,
    m20261225_000013_create_paid_overage_attribution as overage_attribution,
};

const ORGS: &str = "organizations";
const QUOTA: &str = "trial_quota_usage";
const SESSIONS: &str = "ai_chat_sessions";
const MARKS: &str = "ai_turn_marks";
const ATTRIBUTION: &str = "paid_overage_attribution";
const ACCESS_REQUESTS: &str = "ai_access_requests";
const IMPORTS: &str = "ai_chat_imports";
const ACCESS_REQUEST_INDEX: &str = "uq_ai_turn_marks_access_request";
const IMPORT_INDEX: &str = "uq_ai_chat_sessions_import_client";
const MICROS_PER_DAY: i64 = 86_400 * 1_000_000;
const SEEN_TTL_MICROS: i64 = 25 * 3600 * 1_000_000;
/// Imports restored per round trip; a seed holds up to 16 MiB.
const IMPORT_BATCH: u64 = 8;

/// Each pool's seed row is its first feature key; only the AI pool's key differs from its name.
const POOL_TO_SEED: &str = "CASE a.pool WHEN 'ai_credits' THEN 'ai_chat' ELSE a.pool END";
const SEED_TO_POOL: &str = "CASE feature WHEN 'ai_chat' THEN 'ai_credits' ELSE feature END";
const SEED_FEATURES: &str = "('ai_chat', 'synthetics_browser_steps', \
                             'synthetics_protocol_steps', 'synthetics_status_protocol')";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        add_columns(manager).await?;
        fold_attribution(manager).await?;
        fold_marks(manager).await?;
        fold_imports(manager).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        overage_attribution::Migration.up(manager).await?;
        access_requests::Migration.up(manager).await?;
        chat_imports::Migration.up(manager).await?;
        unfold_attribution(manager).await?;
        unfold_marks(manager).await?;
        unfold_imports(manager).await?;
        drop_columns(manager).await
    }
}

#[derive(DeriveIden)]
enum TrialQuotaUsage {
    Table,
    PaidOverageEnabledBy,
    PaidOverageEnabledAt,
    PaidOverageDisabledBy,
    PaidOverageDisabledAt,
}

#[derive(DeriveIden)]
enum AiChatSessions {
    Table,
    ImportClientId,
    SeenTurnId,
}

fn quota_columns() -> [(TrialQuotaUsage, ColumnDef); 4] {
    let email = |c: TrialQuotaUsage| ColumnDef::new(c).string_len(256).null().to_owned();
    let at = |c: TrialQuotaUsage| ColumnDef::new(c).big_integer().null().to_owned();
    [
        (
            TrialQuotaUsage::PaidOverageEnabledBy,
            email(TrialQuotaUsage::PaidOverageEnabledBy),
        ),
        (
            TrialQuotaUsage::PaidOverageEnabledAt,
            at(TrialQuotaUsage::PaidOverageEnabledAt),
        ),
        (
            TrialQuotaUsage::PaidOverageDisabledBy,
            email(TrialQuotaUsage::PaidOverageDisabledBy),
        ),
        (
            TrialQuotaUsage::PaidOverageDisabledAt,
            at(TrialQuotaUsage::PaidOverageDisabledAt),
        ),
    ]
}

fn session_columns() -> [(AiChatSessions, ColumnDef); 2] {
    [
        (
            AiChatSessions::ImportClientId,
            ColumnDef::new(AiChatSessions::ImportClientId)
                .string_len(128)
                .null()
                .to_owned(),
        ),
        (
            AiChatSessions::SeenTurnId,
            ColumnDef::new(AiChatSessions::SeenTurnId)
                .string_len(64)
                .null()
                .to_owned(),
        ),
    ]
}

async fn add_columns(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    for (name, mut def) in quota_columns() {
        if !manager.has_column(QUOTA, &name.to_string()).await? {
            let alter = Table::alter()
                .table(TrialQuotaUsage::Table)
                .add_column(&mut def)
                .to_owned();
            manager.alter_table(alter).await?;
        }
    }
    for (name, mut def) in session_columns() {
        if !manager.has_column(SESSIONS, &name.to_string()).await? {
            let alter = Table::alter()
                .table(AiChatSessions::Table)
                .add_column(&mut def)
                .to_owned();
            manager.alter_table(alter).await?;
        }
    }
    Ok(())
}

async fn drop_columns(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    let db = manager.get_connection();
    db.execute_unprepared(&format!("DROP INDEX IF EXISTS {ACCESS_REQUEST_INDEX}"))
        .await?;
    db.execute_unprepared(&format!("DROP INDEX IF EXISTS {IMPORT_INDEX}"))
        .await?;
    for (name, _) in quota_columns() {
        if manager.has_column(QUOTA, &name.to_string()).await? {
            let alter = Table::alter()
                .table(TrialQuotaUsage::Table)
                .drop_column(name)
                .to_owned();
            manager.alter_table(alter).await?;
        }
    }
    for (name, _) in session_columns() {
        if manager.has_column(SESSIONS, &name.to_string()).await? {
            let alter = Table::alter()
                .table(AiChatSessions::Table)
                .drop_column(name)
                .to_owned();
            manager.alter_table(alter).await?;
        }
    }
    Ok(())
}

/// Moves each `(org, pool)` attribution onto the pool's seed row, inserting a missing one.
/// A deleted org's rows are dropped with the table, so they never seed a quota row.
async fn fold_attribution(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    let db = manager.get_connection();
    if !manager.has_table(ATTRIBUTION).await? {
        return Ok(());
    }
    let org_exists = format!("EXISTS (SELECT 1 FROM {ORGS} o WHERE o.identifier = a.org_id)");
    let seed_row = format!("t.org_id = a.org_id AND t.feature = {POOL_TO_SEED}");
    db.execute_unprepared(&format!(
        "INSERT INTO {QUOTA} (org_id, feature) SELECT a.org_id, {POOL_TO_SEED} \
         FROM {ATTRIBUTION} a WHERE {org_exists} AND NOT EXISTS (SELECT 1 FROM {QUOTA} t \
         WHERE {seed_row})"
    ))
    .await?;
    for (to, from) in [
        ("paid_overage_enabled_by", "enabled_by_email"),
        ("paid_overage_enabled_at", "enabled_at"),
        ("paid_overage_disabled_by", "disabled_by_email"),
        ("paid_overage_disabled_at", "disabled_at"),
    ] {
        let seed_row = format!(
            "a.org_id = {QUOTA}.org_id AND {QUOTA}.feature = {POOL_TO_SEED} AND {org_exists}"
        );
        db.execute_unprepared(&format!(
            "UPDATE {QUOTA} SET {to} = (SELECT a.{from} FROM {ATTRIBUTION} a WHERE {seed_row}) \
             WHERE EXISTS (SELECT 1 FROM {ATTRIBUTION} a WHERE {seed_row})"
        ))
        .await?;
    }
    db.execute_unprepared(&format!("DROP TABLE {ATTRIBUTION}"))
        .await?;
    Ok(())
}

/// Access requests become marks keyed by UTC day; seen marks move to their chat's row.
async fn fold_marks(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    let db = manager.get_connection();
    if manager.has_table(ACCESS_REQUESTS).await? {
        db.execute_unprepared(&format!(
            "INSERT INTO {MARKS} (id, org_id, session_id, user_email, kind, value, expires_at, \
             created_at) SELECT id, org_id, '', user_email, 'access_request', \
             CAST(day AS VARCHAR(32)), (day + 2) * {MICROS_PER_DAY}, created_at \
             FROM {ACCESS_REQUESTS}"
        ))
        .await?;
        db.execute_unprepared(&format!("DROP TABLE {ACCESS_REQUESTS}"))
            .await?;
    }
    db.execute_unprepared(&format!(
        "UPDATE {SESSIONS} SET seen_turn_id = last_turn_id WHERE EXISTS (SELECT 1 FROM {MARKS} m \
         WHERE m.org_id = {SESSIONS}.org_id AND m.session_id = {SESSIONS}.session_id \
         AND m.kind = 'seen' AND m.value = {SESSIONS}.last_turn_id)"
    ))
    .await?;
    db.execute_unprepared(&format!(
        "DELETE FROM {MARKS} WHERE kind IN ('seen', 'answered', 'confirmation')"
    ))
    .await?;
    db.execute_unprepared(&format!(
        "CREATE UNIQUE INDEX IF NOT EXISTS {ACCESS_REQUEST_INDEX} ON {MARKS} \
         (org_id, user_email, value) WHERE kind = 'access_request'"
    ))
    .await?;
    Ok(())
}

/// An import's turns become its chat's seed, read like a door's; its `client_id` stays unique.
async fn fold_imports(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    let db = manager.get_connection();
    if manager.has_table(IMPORTS).await? {
        let of_row = format!(
            "FROM {IMPORTS} i WHERE i.org_id = {SESSIONS}.org_id AND i.session_id = \
             {SESSIONS}.session_id"
        );
        let newest = "ORDER BY i.created_at DESC, i.client_id DESC LIMIT 1";
        db.execute_unprepared(&format!(
            "UPDATE {SESSIONS} SET seed = (SELECT '{{\"turns\":' || i.turns || '}}' {of_row} \
             {newest}), import_client_id = (SELECT i.client_id {of_row} {newest}) \
             WHERE seed IS NULL AND EXISTS (SELECT 1 {of_row})"
        ))
        .await?;
        db.execute_unprepared(&format!("DROP TABLE {IMPORTS}"))
            .await?;
    }
    db.execute_unprepared(&format!(
        "CREATE UNIQUE INDEX IF NOT EXISTS {IMPORT_INDEX} ON {SESSIONS} \
         (org_id, user_id, import_client_id) WHERE import_client_id IS NOT NULL"
    ))
    .await?;
    Ok(())
}

async fn unfold_attribution(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    let db = manager.get_connection();
    if !manager.has_column(QUOTA, "paid_overage_enabled_by").await? {
        return Ok(());
    }
    db.execute_unprepared(&format!(
        "INSERT INTO {ATTRIBUTION} (org_id, pool, enabled_by_email, enabled_at, \
         disabled_by_email, disabled_at) SELECT org_id, {SEED_TO_POOL}, paid_overage_enabled_by, \
         paid_overage_enabled_at, paid_overage_disabled_by, paid_overage_disabled_at FROM {QUOTA} \
         WHERE feature IN {SEED_FEATURES} AND (paid_overage_enabled_by IS NOT NULL \
         OR paid_overage_disabled_by IS NOT NULL)"
    ))
    .await?;
    Ok(())
}

/// Answered marks are not restored: the old code reads them only to skip a re-read.
async fn unfold_marks(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    let db = manager.get_connection();
    db.execute_unprepared(&format!(
        "INSERT INTO {ACCESS_REQUESTS} (id, org_id, user_email, day, created_at) \
         SELECT id, org_id, user_email, CAST(value AS BIGINT), created_at FROM {MARKS} \
         WHERE kind = 'access_request'"
    ))
    .await?;
    db.execute_unprepared(&format!(
        "DELETE FROM {MARKS} WHERE kind = 'access_request'"
    ))
    .await?;
    if !manager.has_column(SESSIONS, "seen_turn_id").await? {
        return Ok(());
    }
    let expires_at = config::utils::time::now_micros() + SEEN_TTL_MICROS;
    let backend = db.get_database_backend();
    let rows = db
        .query_all(Statement::from_string(
            backend,
            format!(
                "SELECT org_id, session_id, user_email, seen_turn_id, updated_at FROM {SESSIONS} \
                 WHERE seen_turn_id IS NOT NULL"
            ),
        ))
        .await?;
    let sql = match backend {
        sea_orm::DatabaseBackend::Postgres => {
            "INSERT INTO ai_turn_marks (id, org_id, session_id, user_email, kind, value, \
             expires_at, created_at) VALUES ($1, $2, $3, $4, 'seen', $5, $6, $7)"
        }
        _ => {
            "INSERT INTO ai_turn_marks (id, org_id, session_id, user_email, kind, value, \
             expires_at, created_at) VALUES (?, ?, ?, ?, 'seen', ?, ?, ?)"
        }
    };
    for row in rows {
        let values: Vec<sea_orm::Value> = vec![
            config::ider::uuid().into(),
            row.try_get::<String>("", "org_id")?.into(),
            row.try_get::<String>("", "session_id")?.into(),
            row.try_get::<String>("", "user_email")?.into(),
            row.try_get::<String>("", "seen_turn_id")?.into(),
            expires_at.into(),
            row.try_get::<i64>("", "updated_at")?.into(),
        ];
        db.execute(Statement::from_sql_and_values(backend, sql, values))
            .await?;
    }
    Ok(())
}

/// Parses each seed in Rust, so no JSON operator runs in SQL; reads a few seeds at a time.
async fn unfold_imports(manager: &SchemaManager<'_>) -> Result<(), DbErr> {
    let db = manager.get_connection();
    if !manager.has_column(SESSIONS, "import_client_id").await? {
        return Ok(());
    }
    let mut after = (String::new(), String::new());
    while let Some(last) = unfold_import_batch(db, &after).await? {
        after = last;
    }
    Ok(())
}

/// Restores the imports keyed past `after` and returns the last key, or `None` when none are left.
async fn unfold_import_batch<C: ConnectionTrait>(
    db: &C,
    (after_org, after_session): &(String, String),
) -> Result<Option<(String, String)>, DbErr> {
    let backend = db.get_database_backend();
    let rows = db
        .query_all(Statement::from_sql_and_values(
            backend,
            format!(
                "SELECT org_id, user_id, import_client_id, session_id, seed, created_at \
                 FROM {SESSIONS} WHERE import_client_id IS NOT NULL AND (org_id > $1 \
                 OR (org_id = $1 AND session_id > $2)) ORDER BY org_id, session_id \
                 LIMIT {IMPORT_BATCH}"
            ),
            [after_org.clone().into(), after_session.clone().into()],
        ))
        .await?;
    let mut last = None;
    for row in rows {
        let org_id: String = row.try_get("", "org_id")?;
        let session_id: String = row.try_get("", "session_id")?;
        let seed: Option<String> = row.try_get("", "seed")?;
        let turns = seed
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .and_then(|mut s| s.get_mut("turns").map(serde_json::Value::take))
            .unwrap_or_else(|| serde_json::json!([]));
        let values: Vec<sea_orm::Value> = vec![
            org_id.clone().into(),
            row.try_get::<String>("", "user_id")?.into(),
            row.try_get::<String>("", "import_client_id")?.into(),
            session_id.clone().into(),
            turns.to_string().into(),
            row.try_get::<i64>("", "created_at")?.into(),
        ];
        db.execute(Statement::from_sql_and_values(
            backend,
            "INSERT INTO ai_chat_imports (org_id, user_id, client_id, session_id, origin, \
             turns, created_at) VALUES ($1, $2, $3, $4, 'none', $5, $6)",
            values,
        ))
        .await?;
        // Only the rows copied: an import committed meanwhile keeps its seed.
        db.execute(Statement::from_sql_and_values(
            backend,
            format!("UPDATE {SESSIONS} SET seed = NULL WHERE org_id = $1 AND session_id = $2"),
            [org_id.clone().into(), session_id.clone().into()],
        ))
        .await?;
        last = Some((org_id, session_id));
    }
    Ok(last)
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectOptions, Database, DatabaseConnection, TransactionTrait};

    use super::*;

    const LONG_SID: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    /// Startup creates these, and `short_urls`, outside the migrator; migrations alter them.
    const RUNTIME_TABLES: &[&str] = &[
        "CREATE TABLE meta (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, module \
         VARCHAR(100) NOT NULL, key1 VARCHAR(256) NOT NULL, key2 VARCHAR(256) NOT NULL, \
         start_dt BIGINT NOT NULL, value TEXT NOT NULL)",
        crate::scheduler::postgres::CREATE_TABLE_QUERY,
        "CREATE TABLE file_list (id BIGINT, min_ts BIGINT NOT NULL, updated_at BIGINT NOT NULL)",
        "CREATE TABLE stream_stats (id BIGINT)",
        "CREATE TABLE pipeline (id VARCHAR(256) PRIMARY KEY)",
    ];

    /// Reads the process-wide meta store, not this schema, so the chain here skips it.
    const GLOBAL_STORE_MIGRATION: &str = "m20260107_000001_sync_distinct_stream_retention";

    const OLD_ROWS: &[&str] = &[
        "INSERT INTO organizations (identifier, org_name, org_type, created_at, updated_at) \
         VALUES ('acme', 'Acme', 1, 1, 1), ('beta', 'Beta', 1, 1, 1)",
        "INSERT INTO trial_quota_usage (org_id, feature, usage_count, paid_overage_enabled) \
         VALUES ('acme', 'ai_chat', 340, true), ('acme', 'new_incident', 5, true)",
        "INSERT INTO paid_overage_attribution (org_id, pool, enabled_by_email, enabled_at) \
         VALUES ('acme', 'ai_credits', 'admin@acme.io', 10), ('gone', 'ai_credits', \
         'admin@gone.io', 11)",
        "INSERT INTO paid_overage_attribution (org_id, pool, disabled_by_email, disabled_at) \
         VALUES ('beta', 'synthetics_browser_steps', 'owner@beta.io', 20)",
        "INSERT INTO ai_access_requests (id, org_id, user_email, message, day, created_at) \
         VALUES ('r1', 'acme', 'm@acme.io', 'please', 20000, 5)",
        "INSERT INTO ai_chat_sessions (org_id, session_id, user_id, user_email, agent_type, \
         title, status, created_at, updated_at, last_committed_seq, session_epoch, \
         last_turn_id) VALUES ('acme', 's1', 'u1', 'a@acme.io', 'o2-ai', 'one', 'active', 1, \
         2, -1, 1, 't2'), ('acme', 's2', 'u1', 'a@acme.io', 'o2-ai', 'two', 'active', 1, 2, \
         -1, 1, 't9'), ('acme', 's3', 'u1', 'a@acme.io', 'o2-ai', 'three', 'active', 1, 2, \
         -1, 1, NULL)",
        "INSERT INTO ai_turn_marks (id, org_id, session_id, user_email, kind, value, \
         expires_at, created_at) VALUES ('m1', 'acme', 's1', 'a@acme.io', 'seen', 't2', 9, 1), \
         ('m2', 'acme', 's2', 'a@acme.io', 'seen', 't1', 9, 1), ('m3', 'acme', 's1', \
         'a@acme.io', 'answered', NULL, 9, 1), ('m4', 'acme', 's1', 'a@acme.io', 'turn', NULL, \
         9, 1)",
        "INSERT INTO ai_chat_imports (org_id, user_id, client_id, session_id, origin, turns, \
         created_at) VALUES ('acme', 'u1', 'c1', 's3', 'home', '[{\"turn_id\":\"x\"}]', 3)",
    ];

    /// A schema of its own: running `down` on the shared meta store would break parallel tests.
    async fn scratch_db() -> Option<(DatabaseConnection, String)> {
        let dsn = std::env::var("ZO_META_POSTGRES_DSN").ok()?;
        if std::env::var("ZO_META_STORE").ok().as_deref() != Some("postgres") {
            return None;
        }
        let schema = format!("fold_ai_{}", config::utils::time::now_micros());
        let admin = Database::connect(&dsn).await.unwrap();
        admin
            .execute_unprepared(&format!("CREATE SCHEMA {schema}"))
            .await
            .unwrap();
        let mut opts = ConnectOptions::new(dsn);
        opts.max_connections(1).set_schema_search_path(&schema);
        Some((Database::connect(opts).await.unwrap(), schema))
    }

    async fn migrate_to_previous(db: &DatabaseConnection) {
        use sea_orm_migration::MigratorTrait;

        for sql in RUNTIME_TABLES {
            db.execute_unprepared(sql).await.unwrap();
        }
        let backend = db.get_database_backend();
        let short_urls = sea_orm::Schema::new(backend)
            .create_table_from_entity(crate::table::short_urls::Entity)
            .to_owned();
        db.execute(backend.build(&short_urls)).await.unwrap();
        let this = Migration.name().to_string();
        for migration in super::super::Migrator::migrations() {
            let name = migration.name().to_string();
            if name == this {
                return;
            }
            if name == GLOBAL_STORE_MIGRATION {
                continue;
            }
            let txn = db.begin().await.unwrap();
            migration
                .up(&SchemaManager::new(&txn))
                .await
                .unwrap_or_else(|e| panic!("{name}: {e}"));
            txn.commit().await.unwrap();
        }
        panic!("{this} is not registered");
    }

    async fn seed_old_tables(db: &DatabaseConnection) {
        migrate_to_previous(db).await;
        for sql in OLD_ROWS {
            db.execute_unprepared(sql).await.unwrap();
        }
        for org in ["acme", "beta"] {
            db.execute_unprepared(&format!(
                "INSERT INTO ai_chat_sessions (org_id, session_id, user_id, user_email, \
                 agent_type, title, status, created_at, updated_at, last_committed_seq, \
                 session_epoch, last_turn_id) VALUES ('{org}', '{LONG_SID}', 'u1', 'a@x', \
                 'o2-ai', 'long', 'active', 1, 2, -1, 1, 't5')"
            ))
            .await
            .unwrap();
            db.execute_unprepared(&format!(
                "INSERT INTO ai_turn_marks (id, org_id, session_id, user_email, kind, value, \
                 expires_at, created_at) VALUES ('seen-{org}', '{org}', '{LONG_SID}', 'a@x', \
                 'seen', 't5', 9, 1)"
            ))
            .await
            .unwrap();
        }
    }

    async fn strings(db: &DatabaseConnection, sql: &str) -> Vec<String> {
        db.query_all(Statement::from_string(db.get_database_backend(), sql))
            .await
            .unwrap()
            .iter()
            .map(|row| {
                row.try_get_by_index::<Option<String>>(0)
                    .unwrap()
                    .unwrap_or_default()
            })
            .collect()
    }

    /// As the migrator runs a migration on PostgreSQL.
    async fn in_transaction(db: &DatabaseConnection, up: bool) {
        let txn = db.begin().await.unwrap();
        let manager = SchemaManager::new(&txn);
        if up {
            Migration.up(&manager).await.unwrap();
        } else {
            Migration.down(&manager).await.unwrap();
        }
        txn.commit().await.unwrap();
    }

    #[tokio::test]
    async fn up_copies_every_row_and_drops_the_tables_and_down_restores_them() {
        let Some((db, schema)) = scratch_db().await else {
            eprintln!("skipped: needs ZO_META_STORE=postgres and ZO_META_POSTGRES_DSN");
            return;
        };
        seed_old_tables(&db).await;
        let manager = SchemaManager::new(&db);
        in_transaction(&db, true).await;

        for table in [ATTRIBUTION, ACCESS_REQUESTS, IMPORTS] {
            assert!(!manager.has_table(table).await.unwrap(), "{table}");
        }
        let attribution = strings(
            &db,
            "SELECT org_id || ':' || feature || ':' || COALESCE(paid_overage_enabled_by, '-') \
             || ':' || COALESCE(paid_overage_disabled_by, '-') || ':' || usage_count FROM \
             trial_quota_usage WHERE paid_overage_enabled_by IS NOT NULL OR \
             paid_overage_disabled_by IS NOT NULL ORDER BY org_id",
        )
        .await;
        assert_eq!(
            attribution,
            [
                "acme:ai_chat:admin@acme.io:-:340",
                "beta:synthetics_browser_steps:-:owner@beta.io:0"
            ]
        );
        let marks = strings(
            &db,
            "SELECT kind || ':' || COALESCE(value, '-') || ':' || expires_at FROM ai_turn_marks \
             ORDER BY kind",
        )
        .await;
        assert_eq!(
            marks,
            [
                format!("access_request:20000:{}", 20002 * MICROS_PER_DAY),
                "turn:-:9".to_string()
            ]
        );
        let duplicate = "INSERT INTO ai_turn_marks (id, org_id, session_id, user_email, kind, \
                         value, expires_at, created_at) VALUES ('r2', 'acme', '', 'm@acme.io', \
                         'access_request', '20000', 1, 1)";
        assert!(db.execute_unprepared(duplicate).await.is_err());
        let sessions = strings(
            &db,
            "SELECT session_id || ':' || COALESCE(seen_turn_id, '-') || ':' || \
             COALESCE(import_client_id, '-') || ':' || COALESCE(seed, '-') FROM \
             ai_chat_sessions ORDER BY session_id",
        )
        .await;
        assert_eq!(
            sessions,
            [
                format!("{LONG_SID}:t5:-:-"),
                format!("{LONG_SID}:t5:-:-"),
                "s1:t2:-:-".to_string(),
                "s2:-:-:-".to_string(),
                "s3:-:c1:{\"turns\":[{\"turn_id\":\"x\"}]}".to_string()
            ]
        );

        // More imports than one batch, so `down` pages past its first read.
        for n in 0..=IMPORT_BATCH {
            db.execute_unprepared(&format!(
                "INSERT INTO ai_chat_sessions (org_id, session_id, user_id, user_email, \
                 agent_type, title, status, created_at, updated_at, last_committed_seq, \
                 session_epoch, import_client_id, seed) VALUES ('beta', 'i{n}', 'u2', 'b@x', \
                 'o2-ai', 'imp', 'active', 1, 2, -1, 1, 'k{n}', '{{\"turns\":[{n}]}}')"
            ))
            .await
            .unwrap();
        }
        in_transaction(&db, false).await;
        assert_eq!(
            strings(
                &db,
                "SELECT CAST(COUNT(*) AS VARCHAR) FROM ai_chat_imports WHERE user_id = 'u2'"
            )
            .await,
            [(IMPORT_BATCH + 1).to_string()]
        );
        assert_eq!(
            strings(
                &db,
                "SELECT turns FROM ai_chat_imports WHERE client_id = 'k8'"
            )
            .await,
            ["[8]"]
        );
        assert_eq!(
            strings(
                &db,
                "SELECT session_id FROM ai_chat_sessions WHERE seed IS NOT NULL"
            )
            .await,
            Vec::<String>::new()
        );
        for table in [ATTRIBUTION, ACCESS_REQUESTS, IMPORTS] {
            assert!(manager.has_table(table).await.unwrap(), "{table}");
        }
        assert!(!manager.has_column(SESSIONS, "seen_turn_id").await.unwrap());
        assert_eq!(
            strings(
                &db,
                "SELECT client_id || ':' || turns FROM ai_chat_imports WHERE user_id = 'u1'"
            )
            .await,
            ["c1:[{\"turn_id\":\"x\"}]"]
        );
        assert_eq!(
            strings(&db, "SELECT pool || ':' || COALESCE(enabled_by_email, '-') FROM paid_overage_attribution ORDER BY org_id").await,
            ["ai_credits:admin@acme.io", "synthetics_browser_steps:-"]
        );
        assert_eq!(
            strings(&db, "SELECT CAST(day AS VARCHAR) FROM ai_access_requests").await,
            ["20000"]
        );
        assert_eq!(
            strings(
                &db,
                "SELECT org_id || ':' || session_id || ':' || value FROM ai_turn_marks WHERE \
                 kind = 'seen' ORDER BY org_id, session_id"
            )
            .await,
            [
                format!("acme:{LONG_SID}:t5"),
                "acme:s1:t2".to_string(),
                format!("beta:{LONG_SID}:t5")
            ]
        );
        db.execute_unprepared(&format!("DROP SCHEMA {schema} CASCADE"))
            .await
            .unwrap();
    }
}
