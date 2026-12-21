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

#![feature(btree_cursors)]

pub mod bloom;
pub mod cache;
pub mod client;
pub mod cloud_auth;
pub mod cluster;
pub mod coordinator;
pub mod db;
pub mod dist_lock;
pub mod errors;
pub mod file_list;
pub mod idempotency;
pub mod local_lock;
pub mod mcp_oauth;
pub mod org_lifecycle;
pub mod outbound_http;
pub mod pipeline;
pub mod queue;
pub mod redact;
pub mod runtime;
pub mod scheduler;
pub mod schema;
pub mod secrets;
pub mod storage;
pub mod table;

/// Get the db schema version. Returns `Ok(0)` only when the version is
/// genuinely absent (fresh install); connection/overload errors propagate and
/// must not be treated as a fresh install.
pub async fn get_db_schema_version() -> Result<u64, anyhow::Error> {
    let db = db::get_db().await;
    let b = match db.get(config::DB_SCHEMA_KEY).await {
        Ok(v) => v,
        Err(e) if is_db_schema_version_missing(&e) => return Ok(0),
        Err(e) => return Err(e.into()),
    };
    let s = String::from_utf8_lossy(&b);
    let k = match s.parse::<u64>() {
        Ok(v) => v,
        Err(e) => {
            return Err(anyhow::anyhow!(
                "invalid DB_SCHEMA_VERSION found in db : {e}"
            ));
        }
    };

    Ok(k)
}

/// Whether the error means the version is genuinely not stored yet (vs the
/// database being unreachable or overloaded).
fn is_db_schema_version_missing(e: &errors::Error) -> bool {
    match e {
        errors::Error::DbError(errors::DbError::KeyNotExists(_)) => true,
        // meta table not created yet: sqlite Db::get() keeps only the error text
        errors::Error::DbError(errors::DbError::DBOperError(msg, _)) => is_fresh_db_message(msg),
        errors::Error::SqlxError(sqlx::Error::Database(e)) => {
            e.code().as_deref() == Some("42P01") // postgres: undefined_table
                || is_fresh_db_message(e.message())
        }
        _ => false,
    }
}

fn is_fresh_db_message(msg: &str) -> bool {
    let db_file = format!("{}metadata.sqlite", config::get_config().common.data_db_dir);
    is_table_missing_message(msg)
        || is_sqlite_cantopen_fresh_install(msg, std::path::Path::new(&db_file).exists())
}

fn is_table_missing_message(msg: &str) -> bool {
    // sqlite: "no such table: meta"
    // postgres: "relation \"meta\" does not exist"
    msg.contains("no such table") || (msg.contains("relation") && msg.contains("does not exist"))
}

/// sqlite CANTOPEN is a fresh install only when the metadata file itself does
/// not exist yet (db_init creates it); CANTOPEN on an existing file means a
/// permission/disk/mount problem and must keep failing the startup.
fn is_sqlite_cantopen_fresh_install(msg: &str, db_file_exists: bool) -> bool {
    msg.contains("unable to open database file") && !db_file_exists
}

pub async fn set_db_schema_version() -> Result<(), anyhow::Error> {
    let db = db::get_db().await;
    let s = config::DB_SCHEMA_VERSION.to_string();
    let b = bytes::Bytes::from_owner(s);
    db.put(config::DB_SCHEMA_KEY, b, false, None).await?;
    Ok(())
}

pub async fn db_init() -> Result<(), anyhow::Error> {
    // check db dir
    std::fs::create_dir_all(&config::get_config().common.data_db_dir)?;
    db::init().await?;
    file_list::create_table().await?;
    file_list::create_table_index().await?;
    pipeline::init().await?;
    queue::init().await?;
    scheduler::init().await?;
    schema::init().await?;
    table::init().await?;
    Ok(())
}

pub async fn init() -> Result<(), anyhow::Error> {
    // runs for every node role; db_init() is skipped when migrations are
    // up-to-date, so this is the call that keeps an unreachable queue
    // backend from booting
    queue::init().await?;

    if !config::cluster::LOCAL_NODE.is_ingester()
        && !config::cluster::LOCAL_NODE.is_querier()
        && !config::cluster::LOCAL_NODE.is_compactor()
    {
        return Ok(());
    }

    let cfg = config::get_config();

    // if we have skipped db migrations (because version is up-to-date),
    // for non-stateful set components this dir will be absent, so we create it anyways
    std::fs::create_dir_all(&cfg.common.data_db_dir)?;
    cache::init().await?;

    // check for coordinator table
    let coordinator = db::get_coordinator().await;
    coordinator.create_table().await?;

    // check for file_list table
    file_list::LOCAL_CACHE.create_table().await?;
    if config::cluster::LOCAL_NODE.is_ingester() || config::cluster::LOCAL_NODE.is_querier() {
        file_list::LOCAL_CACHE.create_table_index().await?;
    }
    file_list::local_cache_gc().await?;
    if cfg.common.meta_store == "postgres" {
        file_list::postgres::spawn_maintenance_task().await?;
    }
    if !config::is_local_disk_storage() {
        storage::test_remote_config().await?;
    }

    // because of asynchronous, we need to wait for a while
    tokio::time::sleep(tokio::time::Duration::from_secs(1)).await;

    log::info!("Shutting down DDL connection pool");
    // Shutdown DDL connection pool after all migrations are complete
    if cfg.common.meta_store.as_str() == "postgres"
        && let Err(e) = crate::db::postgres::shutdown_ddl_pool().await
    {
        log::warn!("Failed to shutdown PostgreSQL DDL connection pool: {}", e);
    }

    Ok(())
}

#[cfg(test)]
mod schema_version_tests {
    use super::*;

    /// A postgres error whose message is localized while its SQLSTATE is not.
    #[derive(Debug)]
    struct PgError {
        code: &'static str,
        message: &'static str,
    }

    impl std::fmt::Display for PgError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(self.message)
        }
    }

    impl std::error::Error for PgError {}

    impl sqlx::error::DatabaseError for PgError {
        fn message(&self) -> &str {
            self.message
        }

        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(self.code.into())
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }

    fn pg_error(code: &'static str, message: &'static str) -> errors::Error {
        errors::Error::SqlxError(sqlx::Error::Database(Box::new(PgError { code, message })))
    }

    #[test]
    fn test_missing_version_key_is_fresh_install() {
        let e = errors::Error::DbError(errors::DbError::KeyNotExists("/meta/kv/version".into()));
        assert!(is_db_schema_version_missing(&e));
    }

    #[test]
    fn test_missing_meta_table_is_fresh_install() {
        // table-missing errors that reach the classifier as text only
        let e = errors::Error::DbError(errors::DbError::DBOperError(
            "error returned from database: (code: 1) no such table: meta".to_string(),
            "/meta/kv/version".to_string(),
        ));
        assert!(is_db_schema_version_missing(&e));
        let e = errors::Error::DbError(errors::DbError::DBOperError(
            "error returned from database: relation \"meta\" does not exist".to_string(),
            "/meta/kv/version".to_string(),
        ));
        assert!(is_db_schema_version_missing(&e));
        // postgres server with non-English lc_messages
        let e = pg_error("42P01", "Relation »meta« existiert nicht");
        assert!(is_db_schema_version_missing(&e));
    }

    #[test]
    fn test_sqlite_cantopen_fresh_install_depends_on_db_file() {
        let msg = "error returned from database: (code: 14) unable to open database file";
        // fresh install: the metadata file does not exist yet
        assert!(is_sqlite_cantopen_fresh_install(msg, false));
        // existing file: permission/disk problem, must keep failing startup
        assert!(!is_sqlite_cantopen_fresh_install(msg, true));
        assert!(!is_sqlite_cantopen_fresh_install(
            "connection refused",
            false
        ));
    }

    #[test]
    fn test_other_errors_are_not_fresh_install() {
        let e = errors::Error::Message("connection refused".to_string());
        assert!(!is_db_schema_version_missing(&e));
        let e = errors::Error::SqlxError(sqlx::Error::PoolTimedOut);
        assert!(!is_db_schema_version_missing(&e));
        // a db-level operation error that is not table-missing must not be
        // treated as a fresh install
        let e = errors::Error::DbError(errors::DbError::DBOperError(
            "connection reset by peer".to_string(),
            "/meta/kv/version".to_string(),
        ));
        assert!(!is_db_schema_version_missing(&e));
        let e = pg_error("42501", "keine Berechtigung für Tabelle meta");
        assert!(!is_db_schema_version_missing(&e));
    }
}
