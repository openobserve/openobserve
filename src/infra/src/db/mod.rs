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

use std::{
    future::Future,
    hash::{DefaultHasher, Hash, Hasher},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bytes::Bytes;
use config::{get_config, meta::meta_store::MetaStore};
use hashbrown::HashMap;
use sea_orm::{
    ConnectionTrait, DatabaseConnection, DbBackend, DbErr, SqlxPostgresConnector,
    SqlxSqliteConnector, Statement, Value,
};
use tokio::sync::{OnceCell, mpsc};

use crate::errors::{DbError, Error, Result};

pub mod nats;
pub mod postgres;
pub mod sqlite;
pub mod tantivy_index;
pub mod trace_time_index;

pub static NEED_WATCH: bool = true;
pub static NO_NEED_WATCH: bool = false;

static DEFAULT: OnceCell<Box<dyn Db>> = OnceCell::const_new();
static LOCAL_CACHE: OnceCell<Box<dyn Db>> = OnceCell::const_new();
static CLUSTER_COORDINATOR: OnceCell<Box<dyn Db>> = OnceCell::const_new();
static SUPER_CLUSTER: OnceCell<Box<dyn Db>> = OnceCell::const_new();

pub const SQLITE_STORE: &str = "sqlite";

static ORM_CLIENT_RO: OnceCell<DatabaseConnection> = OnceCell::const_new();
pub(crate) static ORM_CLIENT_RW: OnceCell<DatabaseConnection> = OnceCell::const_new();
static ORM_CLIENT_DDL: OnceCell<DatabaseConnection> = OnceCell::const_new();

/// ORM client for reads.
pub async fn get_orm_client_ro() -> &'static DatabaseConnection {
    ORM_CLIENT_RO.get_or_init(connect_to_orm_ro).await
}

/// ORM client for writes. On SQLite they serialize on a single connection.
pub async fn get_orm_client_rw() -> &'static DatabaseConnection {
    ORM_CLIENT_RW.get_or_init(connect_to_orm_rw).await
}

/// ORM client for schema migrations.
pub async fn get_orm_client_ddl() -> &'static DatabaseConnection {
    ORM_CLIENT_DDL.get_or_init(connect_to_orm_ddl).await
}

async fn connect_to_orm_ro() -> DatabaseConnection {
    match get_config().common.meta_store.as_str().into() {
        MetaStore::PostgreSQL => {
            SqlxPostgresConnector::from_sqlx_postgres_pool(postgres::CLIENT_RO.clone())
        }
        _ => SqlxSqliteConnector::from_sqlx_sqlite_pool(sqlite::CLIENT_RO.clone()),
    }
}

async fn connect_to_orm_rw() -> DatabaseConnection {
    match get_config().common.meta_store.as_str().into() {
        MetaStore::PostgreSQL => {
            SqlxPostgresConnector::from_sqlx_postgres_pool(postgres::CLIENT_RW.clone())
        }
        _ => SqlxSqliteConnector::from_sqlx_sqlite_pool(sqlite::CLIENT_RW.clone()),
    }
}

async fn connect_to_orm_ddl() -> DatabaseConnection {
    match get_config().common.meta_store.as_str().into() {
        MetaStore::PostgreSQL => {
            let pool = postgres::CLIENT_DDL.clone();
            SqlxPostgresConnector::from_sqlx_postgres_pool(pool)
        }
        _ => {
            // for sqlite, there is no separate ddl client, use the common one
            SqlxSqliteConnector::from_sqlx_sqlite_pool(sqlite::CLIENT_RW.clone())
        }
    }
}

pub async fn get_db() -> &'static Box<dyn Db> {
    DEFAULT.get_or_init(default).await
}

pub async fn get_local_cache() -> &'static Box<dyn Db> {
    LOCAL_CACHE.get_or_init(init_local_cache).await
}

pub async fn get_coordinator() -> &'static Box<dyn Db> {
    CLUSTER_COORDINATOR
        .get_or_init(init_cluster_coordinator)
        .await
}

pub async fn get_super_cluster() -> &'static Box<dyn Db> {
    SUPER_CLUSTER.get_or_init(init_super_cluster).await
}

pub async fn init() -> Result<()> {
    create_table().await?;
    Ok(())
}

async fn default() -> Box<dyn Db> {
    let cfg = get_config();
    if !cfg.common.local_mode && cfg.common.meta_store == "sqlite" {
        panic!("cluster mode is not supported for ZO_META_STORE=sqlite");
    }

    match cfg.common.meta_store.as_str().into() {
        MetaStore::Sqlite => Box::<sqlite::SqliteDb>::default(),
        MetaStore::Nats => Box::<nats::NatsDb>::default(),
        MetaStore::PostgreSQL => Box::<postgres::PostgresDb>::default(),
    }
}

async fn init_local_cache() -> Box<dyn Db> {
    Box::<sqlite::SqliteDb>::default()
}

async fn init_cluster_coordinator() -> Box<dyn Db> {
    let cfg = get_config();
    if cfg.common.local_mode {
        match cfg.common.meta_store.as_str().into() {
            MetaStore::Sqlite => Box::<sqlite::SqliteDb>::default(),
            _ => Box::<sqlite::SqliteDb>::default(),
        }
    } else {
        match cfg.common.cluster_coordinator.as_str().into() {
            MetaStore::Nats => Box::<nats::NatsDb>::default(),
            _ => Box::<nats::NatsDb>::default(),
        }
    }
}

pub async fn put_into_db_coordinator(
    key: &str,
    value: Bytes,
    need_watch: bool,
    start_dt: Option<i64>,
) -> Result<()> {
    let cfg = get_config();
    let value = if cfg.common.local_mode {
        value
    } else {
        Bytes::from("")
    };
    let cluster_coordinator = get_coordinator().await;
    cluster_coordinator
        .put(key, value, need_watch, start_dt)
        .await
}

pub async fn delete_from_db_coordinator(
    key: &str,
    with_prefix: bool,
    need_watch: bool,
    start_dt: Option<i64>,
) -> Result<()> {
    let cluster_coordinator = get_coordinator().await;
    cluster_coordinator
        .delete(key, with_prefix, need_watch, start_dt)
        .await
}

/// Sends each key, then sends the failed ones again up to `resends` times, backing off between
/// rounds; the error names how many never went out.
pub async fn send_until_delivered<F, Fut>(
    mut pending: Vec<String>,
    resends: u32,
    send: F,
) -> std::result::Result<(), anyhow::Error>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = std::result::Result<(), anyhow::Error>>,
{
    let mut last_error = None;
    for round in 0..=resends {
        if round > 0 {
            tokio::time::sleep(Duration::from_millis(50 << round)).await;
        }
        let mut failed = Vec::new();
        for key in pending {
            if let Err(e) = send(key.clone()).await {
                last_error = Some(e);
                failed.push(key);
            }
        }
        pending = failed;
        if pending.is_empty() {
            return Ok(());
        }
    }
    Err(anyhow::anyhow!(
        "{} eviction event(s) failed: {}",
        pending.len(),
        last_error.map(|e| e.to_string()).unwrap_or_default()
    ))
}

/// Deletes the locks and gate state the removed secret store left in the coordinator.
pub async fn remove_old_secret_store_keys() -> Result<()> {
    get_coordinator()
        .await
        .delete_if_exists("/secret_store/", true, false)
        .await
}

async fn init_super_cluster() -> Box<dyn Db> {
    if get_config().common.local_mode {
        panic!("super cluster is not supported in local mode");
    }
    Box::new(nats::NatsDb::super_cluster())
}

pub async fn create_table() -> Result<()> {
    // check db dir
    std::fs::create_dir_all(&get_config().common.data_db_dir)?;
    // create for meta store
    let cluster_coordinator = get_coordinator().await;
    cluster_coordinator.create_table().await?;
    let db = get_db().await;
    db.create_table().await?;
    Ok(())
}

pub type UpdateFn = dyn FnOnce(Option<Bytes>) -> Result<Option<(Option<Bytes>, Option<(String, Bytes, Option<i64>)>)>>
    + Send;

#[async_trait]
pub trait Db: Sync + Send + 'static {
    async fn create_table(&self) -> Result<()>;
    async fn stats(&self) -> Result<Stats>;
    async fn get(&self, key: &str) -> Result<Bytes>;

    /// `get` from the primary, for a read that must see a write a lagging replica may not have.
    async fn get_primary(&self, key: &str) -> Result<Bytes> {
        self.get(key).await
    }

    /// Like `get`, but returns `None` when `key` is missing. Prefer it for
    /// exact-key lookups expected to miss: `get` falls back to a prefix scan,
    /// which on NATS costs a full bucket listing per miss.
    async fn get_if_exists(&self, key: &str) -> Result<Option<Bytes>> {
        match self.get(key).await {
            Ok(v) => Ok(Some(v)),
            Err(Error::DbError(DbError::KeyNotExists(_))) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// The value with a revision for `put_if_revision`, or `None` when `key` is missing.
    async fn get_with_revision(&self, key: &str) -> Result<Option<(Bytes, u64)>> {
        Ok(self.get_if_exists(key).await?.map(|value| {
            let revision = value_revision(&value);
            (value, revision)
        }))
    }

    /// `get_with_revision` from the primary, for a cache refresh that must see the write it
    /// follows.
    async fn get_with_revision_primary(&self, key: &str) -> Result<Option<(Bytes, u64)>> {
        self.get_with_revision(key).await
    }

    /// Writes `value` only while `key` still holds `revision` (`None`: only while missing).
    async fn put_if_revision(
        &self,
        key: &str,
        value: Bytes,
        revision: Option<u64>,
    ) -> Result<bool> {
        let applied = Arc::new(AtomicBool::new(false));
        let written = applied.clone();
        self.get_for_update(
            key,
            false,
            None,
            Box::new(move |current| {
                if current.as_deref().map(value_revision) != revision {
                    return Ok(None);
                }
                written.store(true, Ordering::Release);
                Ok(Some((Some(value), None)))
            }),
        )
        .await?;
        Ok(applied.load(Ordering::Acquire))
    }

    /// Deletes `key` only while it still holds `revision`; false when it changed or is gone.
    async fn delete_if_revision(&self, key: &str, revision: u64) -> Result<bool> {
        Err(Error::Message(format!(
            "conditional delete of {key} at {revision} is not supported"
        )))
    }

    async fn put(
        &self,
        key: &str,
        value: Bytes,
        need_watch: bool,
        start_dt: Option<i64>,
    ) -> Result<()>;
    async fn get_for_update(
        &self,
        key: &str,
        need_watch: bool,
        start_dt: Option<i64>,
        update_fn: Box<UpdateFn>,
    ) -> Result<()>;
    async fn delete(
        &self,
        key: &str,
        with_prefix: bool,
        need_watch: bool,
        start_dt: Option<i64>,
    ) -> Result<()>;

    /// Contrary to `delete`, this call won't fail if `key` is missing.
    async fn delete_if_exists(&self, key: &str, with_prefix: bool, need_watch: bool) -> Result<()> {
        match self.delete(key, with_prefix, need_watch, None).await {
            Ok(()) | Err(Error::DbError(DbError::KeyNotExists(_))) => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn list(&self, prefix: &str) -> Result<HashMap<String, Bytes>>;

    /// `list` from the primary, for a reload that must not cache a state a replica lags behind.
    async fn list_primary(&self, prefix: &str) -> Result<HashMap<String, Bytes>> {
        self.list(prefix).await
    }
    async fn list_keys(&self, prefix: &str) -> Result<Vec<String>>;
    async fn list_values(&self, prefix: &str) -> Result<Vec<Bytes>>;
    async fn list_values_by_start_dt(
        &self,
        prefix: &str,
        start_dt: Option<(i64, i64)>,
    ) -> Result<Vec<(i64, Bytes)>>;
    async fn count(&self, prefix: &str) -> Result<i64>;
    async fn watch(&self, prefix: &str) -> Result<Arc<mpsc::Receiver<Event>>>;
    async fn close(&self) -> Result<()>;
    async fn add_start_dt_column(&self) -> Result<()>;
}

pub fn parse_key(mut key: &str) -> (String, String, String) {
    let mut module = "".to_string();
    let mut key1 = "".to_string();
    let mut key2 = "".to_string();
    if key.starts_with('/') {
        key = &key[1..];
    }
    if key.is_empty() {
        return (module, key1, key2);
    }
    let columns = key.split('/').collect::<Vec<&str>>();
    match columns.len() {
        0 => {}
        1 => {
            module = columns[0].to_string();
        }
        2 => {
            module = columns[0].to_string();
            key1 = columns[1].to_string();
        }
        3 => {
            module = columns[0].to_string();
            key1 = columns[1].to_string();
            key2 = columns[2].to_string();
        }
        _ => {
            module = columns[0].to_string();
            key1 = columns[1].to_string();
            key2 = columns[2..].join("/").trim_end_matches('/').to_string();
        }
    }
    (module, key1, key2)
}

pub fn escape_like_prefix(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

pub fn build_key(module: &str, key1: &str, key2: &str, start_dt: i64) -> String {
    if key1.is_empty() {
        format!("/{module}/")
    } else if key2.is_empty() {
        format!("/{module}/{key1}")
    } else if start_dt == 0 {
        format!("/{module}/{key1}/{key2}")
    } else {
        format!("/{module}/{key1}/{key2}/{start_dt}")
    }
}

/// `get_for_update` on a caller's open transaction, with its lock, row choice and encoding, so the
/// write commits or rolls back with it; only for keys nothing watches.
pub async fn update_on<C: ConnectionTrait>(
    conn: &C,
    key: &str,
    decide: impl FnOnce(Option<&[u8]>) -> Bytes,
) -> std::result::Result<(), DbErr> {
    let backend = conn.get_database_backend();
    let (module, key1, key2) = parse_key(key);
    // SQLite has one write connection, which this transaction already holds
    let lock = if backend == DbBackend::Postgres {
        let lock_id = Value::from(postgres::get_for_update_lock_id(key));
        let sql = "SELECT pg_advisory_xact_lock($1)";
        conn.execute(Statement::from_sql_and_values(backend, sql, [lock_id]))
            .await?;
        " FOR UPDATE"
    } else {
        ""
    };
    let select = format!(
        "SELECT id, value FROM meta WHERE module = $1 AND key1 = $2 AND key2 = $3 ORDER BY start_dt DESC, id DESC{lock};"
    );
    let names = [&module, &key1, &key2].map(|name| Value::from(name.as_str()));
    let row = conn
        .query_one(Statement::from_sql_and_values(backend, select, names))
        .await?;
    let current = match row {
        Some(row) => Some((
            row.try_get::<i64>("", "id")?,
            row.try_get::<String>("", "value")?,
        )),
        None => None,
    };
    let value = decide(current.as_ref().map(|(_, value)| value.as_bytes()));
    let value = Value::from(String::from_utf8(value.to_vec()).unwrap_or_default());
    let write = match current {
        Some((id, _)) => Statement::from_sql_and_values(
            backend,
            "UPDATE meta SET value = $1 WHERE id = $2;",
            [value, Value::from(id)],
        ),
        None => Statement::from_sql_and_values(
            backend,
            "INSERT INTO meta (module, key1, key2, start_dt, value) VALUES ($1, $2, $3, 0, $4);",
            [
                Value::from(module),
                Value::from(key1),
                Value::from(key2),
                value,
            ],
        ),
    };
    conn.execute(write).await?;
    Ok(())
}

/// Makes `op` (INSERT, UPDATE or DELETE) on `table` fail where `column` is `value`, or undoes it.
#[cfg(any(test, feature = "test-utils"))]
pub async fn fail_writes_for_test(op: &str, table: &str, column: &str, value: &str, fail: bool) {
    use sea_orm::ConnectionTrait;

    let conn = get_orm_client_rw().await;
    let name = format!("fail_{}_{table}_{column}_{value}", op.to_ascii_lowercase())
        .replace(|c: char| !c.is_ascii_alphanumeric(), "_");
    let (row, returned) = match op {
        "INSERT" => ("NEW", "NEW"),
        "UPDATE" => ("OLD", "NEW"),
        _ => ("OLD", "OLD"),
    };
    let sql = match (conn.get_database_backend(), fail) {
        (sea_orm::DatabaseBackend::Postgres, true) => format!(
            "CREATE FUNCTION {name}() RETURNS trigger AS $$ BEGIN IF {row}.{column} = '{value}' \
             THEN RAISE EXCEPTION 'forced'; END IF; RETURN {returned}; END $$ LANGUAGE plpgsql; \
             CREATE TRIGGER {name} BEFORE {op} ON {table} FOR EACH ROW EXECUTE FUNCTION {name}();"
        ),
        (sea_orm::DatabaseBackend::Postgres, false) => {
            format!("DROP TRIGGER {name} ON {table}; DROP FUNCTION {name}();")
        }
        (_, true) => format!(
            "CREATE TRIGGER {name} BEFORE {op} ON {table} WHEN {row}.{column} = '{value}' \
             BEGIN SELECT RAISE(ABORT, 'forced'); END;"
        ),
        (_, false) => format!("DROP TRIGGER {name};"),
    };
    conn.execute_unprepared(&sql).await.expect("test trigger");
}

pub(crate) fn value_revision(value: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

#[derive(Debug, Default)]
pub struct Stats {
    pub bytes_len: i64,
    pub keys_count: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Put(EventData),
    Delete(EventData),
    Empty,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EventData {
    pub key: String,
    pub value: Option<Bytes>,
    pub start_dt: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct MetaRecord {
    pub id: i64,
    pub module: String,
    pub key1: String,
    pub key2: String,
    pub start_dt: i64,
    pub value: String,
}

#[derive(Hash, Clone, Eq, PartialEq)]
struct DBIndex {
    name: String,
    table: String,
}

pub struct IndexStatement<'a> {
    pub idx_name: &'a str,
    pub table: &'a str,
    pub unique: bool,
    pub fields: &'a [&'a str],
}

impl<'a> IndexStatement<'a> {
    pub fn new(idx_name: &'a str, table: &'a str, unique: bool, fields: &'a [&'a str]) -> Self {
        Self {
            idx_name,
            table,
            unique,
            fields,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_escape_like_prefix_escapes_wildcards() {
        assert_eq!(escape_like_prefix("a_b%c\\d"), "a\\_b\\%c\\\\d");
        assert_eq!(escape_like_prefix("acme-prod"), "acme-prod");
    }

    #[test]
    fn test_parse_key_three_parts() {
        let (module, k1, k2) = parse_key("/alerts/myorg/alert-id");
        assert_eq!(module, "alerts");
        assert_eq!(k1, "myorg");
        assert_eq!(k2, "alert-id");
    }

    #[test]
    fn test_parse_key_two_parts() {
        let (module, k1, k2) = parse_key("/alerts/myorg");
        assert_eq!(module, "alerts");
        assert_eq!(k1, "myorg");
        assert!(k2.is_empty());
    }

    #[test]
    fn test_parse_key_one_part() {
        let (module, k1, k2) = parse_key("/alerts");
        assert_eq!(module, "alerts");
        assert!(k1.is_empty());
        assert!(k2.is_empty());
    }

    #[test]
    fn test_parse_key_empty() {
        let (module, k1, k2) = parse_key("");
        assert!(module.is_empty());
        assert!(k1.is_empty());
        assert!(k2.is_empty());
    }

    #[test]
    fn test_parse_key_deep_path_joins_remainder() {
        let (module, k1, k2) = parse_key("/mod/org/type/name");
        assert_eq!(module, "mod");
        assert_eq!(k1, "org");
        assert_eq!(k2, "type/name");
    }

    #[test]
    fn test_build_key_all_parts() {
        assert_eq!(build_key("mod", "k1", "k2", 0), "/mod/k1/k2");
    }

    #[test]
    fn test_build_key_with_start_dt() {
        assert_eq!(build_key("mod", "k1", "k2", 1000), "/mod/k1/k2/1000");
    }

    #[test]
    fn test_build_key_no_key1() {
        assert_eq!(build_key("mod", "", "k2", 0), "/mod/");
    }

    #[test]
    fn test_build_key_no_key2() {
        assert_eq!(build_key("mod", "k1", "", 0), "/mod/k1");
    }

    #[tokio::test]
    async fn test_put() {
        create_table().await.unwrap();
        let db = get_db().await;
        db.put("/foo/put/bar", Bytes::from("hello"), false, None)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn test_get() {
        create_table().await.unwrap();
        let db = get_db().await;
        let hello = Bytes::from("hello");
        db.put("/foo/get/bar", hello.clone(), false, None)
            .await
            .unwrap();
        assert_eq!(db.get("/foo/get/bar").await.unwrap(), hello);
    }

    #[tokio::test]
    async fn test_delete() {
        create_table().await.unwrap();
        let db = get_db().await;
        let hello = Bytes::from("hello");

        db.put("/foo/del/bar1", hello.clone(), false, None)
            .await
            .unwrap();
        db.put("/foo/del/bar2", hello.clone(), false, None)
            .await
            .unwrap();
        db.put("/foo/del/bar3", hello.clone(), false, None)
            .await
            .unwrap();
        db.delete("/foo/del/bar1", false, false, None)
            .await
            .unwrap();
        assert!(db.delete("/foo/del/bar4", false, false, None).await.is_ok());
        db.delete("/foo/del/", true, false, None).await.unwrap();

        db.put("/foo/del/bar1", hello.clone(), false, None)
            .await
            .unwrap();
        db.put("/foo/del/bar2", hello.clone(), false, None)
            .await
            .unwrap();
        db.put("/foo/del/bar3", hello, false, None).await.unwrap();
        assert_eq!(db.list_keys("/foo/del/").await.unwrap().len(), 3);
        assert_eq!(db.list_values("/foo/del/").await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn test_put_of_a_new_key_stores_the_full_value_or_nothing() {
        create_table().await.unwrap();
        let db = get_db().await;
        for (blocked, stored) in [("UPDATE", Some(Bytes::from("hello"))), ("INSERT", None)] {
            let org = format!("put_new_key_{}", config::utils::rand::random_hex(6));
            let key = format!("/foo/{org}/bar");
            fail_writes_for_test(blocked, "meta", "key1", &org, true).await;
            let written = db.put(&key, Bytes::from("hello"), false, None).await;
            fail_writes_for_test(blocked, "meta", "key1", &org, false).await;

            let read = db.get_if_exists(&key).await.unwrap();
            assert_eq!(read, stored, "{blocked} blocked");
            assert_eq!(written.is_ok(), stored.is_some(), "{blocked} blocked");
            db.delete_if_exists(&key, false, false).await.unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_concurrent_puts_on_one_key_and_on_different_keys_all_succeed() {
        create_table().await.unwrap();
        let db = get_db().await;
        let org = format!("put_concurrent_{}", config::utils::rand::random_hex(6));
        let shared = format!("/foo/{org}/shared");
        let mut puts = tokio::task::JoinSet::new();
        for i in 0..32 {
            for key in [shared.clone(), format!("/foo/{org}/own_{i}")] {
                let value = Bytes::from(format!("v{i}"));
                puts.spawn(async move { db.put(&key, value, false, None).await });
            }
        }
        let results = tokio::time::timeout(Duration::from_secs(60), puts.join_all())
            .await
            .expect("the puts did not finish");
        for result in results {
            result.unwrap();
        }

        let stored = db.list(&format!("/foo/{org}/")).await.unwrap();
        assert_eq!(stored.len(), 33);
        for i in 0..32 {
            let own = &stored[&format!("/foo/{org}/own_{i}")];
            assert_eq!(own, &Bytes::from(format!("v{i}")));
        }
        let last = &stored[&shared];
        assert!((0..32).any(|i| last == &Bytes::from(format!("v{i}"))));
        db.delete(&format!("/foo/{org}/"), true, false, None)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn write_pool_is_single_connection_on_sqlite() {
        // a second write connection reintroduces SQLITE_BUSY_SNAPSHOT (517)
        assert_eq!(sqlite::CLIENT_RW.options().get_max_connections(), 1);
    }
}
