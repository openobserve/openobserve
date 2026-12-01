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

use std::sync::LazyLock as Lazy;

use async_trait::async_trait;
use config::{
    meta::{
        meta_store::MetaStore,
        triggers::{
            OncallSlackSyncData, SlackSyncFinish, Trigger, TriggerModule, TriggerRunStamp,
            TriggerStatus,
        },
    },
    utils::json,
};
use sea_orm::{ConnectionTrait, DatabaseBackend, Statement};

use crate::errors::Result;

#[cfg(test)]
mod escalation_tests;
pub(crate) mod incident_snapshots;
pub mod postgres;
#[cfg(test)]
mod slack_sync_tests;
pub mod sqlite;

#[cfg(any(test, feature = "test-utils"))]
tokio::task_local! {
    static TEST_SCHEDULER_DB: TestPool;
}

static CLIENT: Lazy<Box<dyn Scheduler>> = Lazy::new(connect);
pub const TRIGGERS_KEY: &str = "/triggers/";
/// The escalation `data` key a tick owns (its transport-retry budget); an arm never writes it
/// over a stored row, since every arm carries a copy read before the tick's last write.
pub const ESCALATION_TICK_FIELD: &str = "transport";
/// Reads an arm retries when the row's `data` changed between its read and its write.
const ESCALATION_ARM_ATTEMPTS: usize = 8;
const WRITE_ESCALATION_TICK_DATA_QUERY: &str = "UPDATE scheduled_jobs SET data = $1, \
    end_time = COALESCE($2, end_time) WHERE id = $3 AND claim_epoch = $4 AND status = $5 \
    AND data = $6";

/// Holds the pool, not the connection: `DatabaseConnection` is not `Clone` under sea-orm `mock`.
#[cfg(any(test, feature = "test-utils"))]
pub(crate) enum TestPool {
    Postgres(sqlx::PgPool),
    Sqlite(sqlx::SqlitePool),
}

pub fn connect() -> Box<dyn Scheduler> {
    match config::get_config().common.meta_store.as_str().into() {
        MetaStore::PostgreSQL => Box::<postgres::PostgresScheduler>::default(),
        _ => Box::<sqlite::SqliteScheduler>::default(),
    }
}

/// How a fenced escalation finish left its row (OF-10).
#[derive(Debug, Clone)]
pub enum EscalationFinish {
    /// Waiting again, at the tick's time or an arm's; the row as written.
    Requeued(Trigger),
    /// The ladder ended and nothing armed it during the tick.
    Deleted,
    /// Another claim owns the row, or it is gone; nothing was written.
    Lost,
}

#[async_trait]
pub trait Scheduler: Sync + Send + 'static {
    async fn create_table(&self) -> Result<()>;
    async fn create_table_index(&self) -> Result<()>;
    async fn push(&self, trigger: Trigger) -> Result<()>;
    async fn delete(&self, org: &str, module: TriggerModule, key: &str) -> Result<()>;
    async fn update_status(
        &self,
        org: &str,
        module: TriggerModule,
        key: &str,
        status: TriggerStatus,
        retries: i32,
        data: Option<&str>,
    ) -> Result<()>;
    async fn update_trigger(&self, trigger: Trigger, clone: bool) -> Result<()>;
    async fn bulk_update_triggers(&self, triggers: Vec<Trigger>) -> Result<()>;
    async fn bulk_update_status(
        &self,
        updates: Vec<(
            String,
            TriggerModule,
            String,
            TriggerStatus,
            i32,
            Option<String>,
        )>,
    ) -> Result<()>;
    async fn keep_alive(&self, ids: &[i64], alert_timeout: i64, report_timeout: i64) -> Result<()>;
    /// Renew one physical claim only while its epoch still owns the row.
    async fn keep_alive_claim(
        &self,
        claim: &Trigger,
        alert_timeout: i64,
        report_timeout: i64,
    ) -> Result<bool>;
    /// Persist completion/reschedule fields only for the captured claim epoch.
    async fn complete_claim(&self, trigger: Trigger) -> Result<bool>;
    /// SY-2.2: one upsert of the page's `OncallSlackSync` row at `t`; a row a pass holds only
    /// notes the earliest asked-for time in `armed_for`.
    async fn arm_slack_sync(&self, org: &str, response_id: &str, t: i64) -> Result<()>;
    /// SY-2.3: ends a claimed sync pass, or re-queues it for an arm made during it; false when
    /// the claim was lost.
    async fn finish_slack_sync(&self, claim: &Trigger, finish: &SlackSyncFinish) -> Result<bool>;
    /// M138 (a): one upsert of the escalation row at `at` with `data`; a row a tick holds keeps
    /// its status and time and only notes the earliest asked-for time in `armed_for`.
    async fn arm_escalation(&self, org: &str, response_id: &str, at: i64, data: &str)
    -> Result<()>;
    async fn write_escalation_tick_data(
        &self,
        current: &Trigger,
        data: &str,
        renew_until: Option<i64>,
    ) -> Result<bool>;
    /// OF-10: ends a claimed tick at `next_run_at`, or earlier for an arm made during it; `None`
    /// re-queues at the arm, else deletes the row.
    async fn finish_escalation(
        &self,
        claim: &Trigger,
        next_run_at: Option<i64>,
    ) -> Result<EscalationFinish>;
    async fn pull(
        &self,
        concurrency: i64,
        alert_timeout: i64,
        report_timeout: i64,
        module: Option<TriggerModule>,
    ) -> Result<Vec<Trigger>>;
    async fn get(&self, org: &str, module: TriggerModule, key: &str) -> Result<Trigger>;
    /// Moves a Waiting job to `new_key` in one statement, keeping its data; the moved row, if any.
    async fn rename_key(
        &self,
        org: &str,
        module: TriggerModule,
        key: &str,
        new_key: &str,
    ) -> Result<Option<Trigger>>;
    async fn list(&self, module: Option<TriggerModule>) -> Result<Vec<Trigger>>;
    async fn list_by_org(&self, org: &str, module: Option<TriggerModule>) -> Result<Vec<Trigger>>;
    /// Deletes every job of the org, sending the events `delete` sends; returns `(module, key)`s.
    async fn delete_by_org(&self, org: &str) -> Result<Vec<(TriggerModule, String)>>;
    /// Makes due at `now` each future run of the org on the `park` grid laid from `deleted_at`.
    async fn release_parked(&self, org: &str, deleted_at: i64, park: i64, now: i64) -> Result<u64>;
    /// Makes one parked run due at `now` only while its org row is active, in one statement.
    async fn release_if_org_active(&self, parked: &Trigger, now: i64) -> Result<bool>;
    async fn watch_timeout(&self) -> Result<()>;
    async fn watch_timeout_module(&self, module: TriggerModule) -> Result<()>;
    async fn len_module(&self, module: TriggerModule) -> usize;
    async fn len(&self) -> usize;
    async fn is_empty(&self) -> bool;
    async fn clear(&self) -> Result<()>;
}

/// What a run stamp needs from the job row it lands on.
struct StampedJob {
    start_time: Option<i64>,
    data: String,
}

/// Initializes the scheduler - creates table and index
pub async fn init() -> Result<()> {
    CLIENT.create_table().await?;
    CLIENT.create_table_index().await?;
    Ok(())
}

#[cfg(any(test, feature = "test-utils"))]
pub async fn create_scheduled_jobs_for_test(
    conn: &impl ConnectionTrait,
) -> std::result::Result<(), sea_orm::DbErr> {
    let schema = match conn.get_database_backend() {
        DatabaseBackend::Sqlite => sqlite::CREATE_TABLE_QUERY,
        DatabaseBackend::Postgres => postgres::CREATE_TABLE_QUERY,
        _ => {
            return Err(sea_orm::DbErr::Custom(
                "Unsupported scheduler test backend".into(),
            ));
        }
    };
    conn.execute_unprepared(schema).await?;
    conn.execute_unprepared(
        "CREATE UNIQUE INDEX IF NOT EXISTS scheduled_jobs_org_module_key_idx
         ON scheduled_jobs (org, module, module_key)",
    )
    .await?;
    Ok(())
}

#[cfg(any(test, feature = "test-utils"))]
pub async fn with_scheduler_test_db<T>(
    db: &sea_orm::DatabaseConnection,
    future: impl std::future::Future<Output = T>,
) -> T {
    let pool = match db.get_database_backend() {
        DatabaseBackend::Postgres => TestPool::Postgres(db.get_postgres_connection_pool().clone()),
        DatabaseBackend::Sqlite => TestPool::Sqlite(db.get_sqlite_connection_pool().clone()),
        _ => unreachable!("unsupported scheduler test backend"),
    };
    TEST_SCHEDULER_DB.scope(pool, future).await
}

/// Pushes a Trigger job into the queue
#[inline]
pub async fn push(trigger: Trigger) -> Result<()> {
    client().push(shaped(trigger)).await
}

/// Deletes the Trigger job matching the given parameters
#[inline]
pub async fn delete(org: &str, module: TriggerModule, key: &str) -> Result<()> {
    log::info!("deleting scheduled job: {key}, {module}");
    client().delete(org, module, key).await
}

/// Updates the status of the Trigger job. This method is supposed
/// to be used only by the node that is currently processing the trigger.
#[inline]
pub async fn update_status(
    org: &str,
    module: TriggerModule,
    key: &str,
    status: TriggerStatus,
    retries: i32,
    data: Option<&str>,
) -> Result<()> {
    CLIENT
        .update_status(org, module, key, status, retries, data)
        .await
}

/// Updates the triggers with given identifiers.
/// Does not update start_time, end_time, org, module and key. Must
/// only be used by the node that is currently processing the trigger.
/// Use `pull()` method to set the status of the job from `Waiting` to `Processing`.
#[inline]
pub async fn update_trigger(trigger: Trigger, clone: bool) -> Result<()> {
    client().update_trigger(shaped(trigger), clone).await
}

/// Bulk updates multiple triggers at once for better performance
#[inline]
pub async fn bulk_update_triggers(triggers: Vec<Trigger>) -> Result<()> {
    CLIENT.bulk_update_triggers(triggers).await
}

/// Bulk updates status of multiple triggers at once for better performance
#[inline]
pub async fn bulk_update_status(
    updates: Vec<(
        String,
        TriggerModule,
        String,
        TriggerStatus,
        i32,
        Option<String>,
    )>,
) -> Result<()> {
    CLIENT.bulk_update_status(updates).await
}

/// Keeps the trigger alive
#[inline]
pub async fn keep_alive(ids: &[i64], alert_timeout: i64, report_timeout: i64) -> Result<()> {
    CLIENT.keep_alive(ids, alert_timeout, report_timeout).await
}

#[inline]
pub async fn keep_alive_claim(
    claim: &Trigger,
    alert_timeout: i64,
    report_timeout: i64,
) -> Result<bool> {
    CLIENT
        .keep_alive_claim(claim, alert_timeout, report_timeout)
        .await
}

#[inline]
pub async fn complete_claim(trigger: Trigger) -> Result<bool> {
    client().complete_claim(shaped(trigger)).await
}

/// SY-2, C10: asks for a sync pass of the page at `at`, never before the row's backoff.
/// [weak: a failed arm is logged by the caller and nothing is written; the next change re-arms.
/// The read and the upsert are two statements, so an arm racing a pass's finish that sets a new
/// backoff may run one pass before that backoff; Slack's 429 then backs it off again]
pub async fn arm_slack_sync(org: &str, response_id: &str, at: i64) -> Result<()> {
    let read = CLIENT
        .get(org, TriggerModule::OncallSlackSync, response_id)
        .await;
    let t = slack_sync_arm_time(at, read)?;
    CLIENT.arm_slack_sync(org, response_id, t).await
}

/// SY-2: ends a claimed sync pass with `finish`, or at an arm made during it; false when the
/// claim was lost. [strong: one fenced update]
pub async fn finish_slack_sync(claim: &Trigger, finish: &SlackSyncFinish) -> Result<bool> {
    CLIENT.finish_slack_sync(claim, finish).await
}

/// M138 (a), M145: arms the page's ladder at `at` without taking the row from a running tick;
/// `data` is merged over the row's ([escalation_arm_data]). [strong: compare-and-set upsert]
pub async fn arm_escalation(org: &str, response_id: &str, at: i64, data: &str) -> Result<()> {
    CLIENT.arm_escalation(org, response_id, at, data).await
}

/// Checkpoints a claimed job without changing its lease or retry state.
pub async fn write_claim_data(current: &Trigger, data: &str) -> Result<bool> {
    write_escalation_tick_data(current, data, None).await
}

/// A tick can merge data only over the row version it read.
pub async fn write_escalation_tick_data(
    current: &Trigger,
    data: &str,
    renew_until: Option<i64>,
) -> Result<bool> {
    client()
        .write_escalation_tick_data(current, data, renew_until)
        .await
}

/// OF-10: ends a claimed escalation tick, fenced on its claim epoch; the tick's `data` stays.
pub async fn finish_escalation(
    claim: &Trigger,
    next_run_at: Option<i64>,
) -> Result<EscalationFinish> {
    CLIENT.finish_escalation(claim, next_run_at).await
}

/// The later of `at` and the `not_before` in the read sync row's `data` (no row or empty data:
/// `at`); a failed read or unreadable data is an error. [pure]
fn slack_sync_arm_time(at: i64, read: Result<Trigger>) -> Result<i64> {
    let data = match read {
        Ok(row) => row.data,
        Err(crate::errors::Error::DbError(crate::errors::DbError::KeyNotExists(_))) => {
            return Ok(at);
        }
        Err(e) => return Err(e),
    };
    if data.is_empty() {
        return Ok(at);
    }
    let data: OncallSlackSyncData = json::from_str(&data)?;
    Ok(at.max(data.not_before))
}

/// `data`'s top-level keys over `stored`'s, keeping the stored [ESCALATION_TICK_FIELD]; a value
/// that is not a JSON object is replaced whole. [pure]
fn escalation_arm_data(stored: Option<&str>, data: &str) -> String {
    let Some(stored) = stored else {
        return data.to_string();
    };
    let (Ok(json::Value::Object(mut merged)), Ok(json::Value::Object(ours))) = (
        json::from_str::<json::Value>(stored),
        json::from_str::<json::Value>(data),
    ) else {
        return data.to_string();
    };
    for (key, value) in ours {
        if key != ESCALATION_TICK_FIELD && key != "claim_retries" {
            merged.insert(key, value);
        }
    }
    json::Value::Object(merged).to_string()
}

/// Acquire the scheduler row's write lock, verify the physical claim, and
/// renew its lease through a caller-owned SeaORM transaction. The evaluator
/// calls this before state/transition writes so claim validation and durable
/// alert state commit atomically. `UPDATE` is used instead of a portable
/// `SELECT FOR UPDATE`: it locks on PostgreSQL and acquires SQLite's writer
/// lock while remaining valid on both supported metadata stores.
pub async fn renew_claim_in_transaction<C: ConnectionTrait>(
    conn: &C,
    job_id: i64,
    claim_epoch: i64,
    end_time: i64,
) -> std::result::Result<bool, sea_orm::DbErr> {
    let backend = conn.get_database_backend();
    let sql = match backend {
        DatabaseBackend::Postgres => {
            "UPDATE scheduled_jobs SET end_time = $1 WHERE id = $2 AND claim_epoch = $3 AND status = $4"
        }
        DatabaseBackend::Sqlite => {
            "UPDATE scheduled_jobs SET end_time = ? WHERE id = ? AND claim_epoch = ? AND status = ?"
        }
        _ => {
            return Err(sea_orm::DbErr::Custom(
                "unsupported metadata store for scheduler claim fencing".to_string(),
            ));
        }
    };
    let result = conn
        .execute(Statement::from_sql_and_values(
            backend,
            sql,
            [
                end_time.into(),
                job_id.into(),
                claim_epoch.into(),
                (TriggerStatus::Processing as i32).into(),
            ],
        ))
        .await?;
    Ok(result.rows_affected() == 1)
}

/// Re-arms a claimed job as `Waiting` in the caller's transaction while `claim_epoch` owns it.
pub async fn rearm_claim_in_transaction<C: ConnectionTrait>(
    conn: &C,
    job_id: i64,
    claim_epoch: i64,
    next_run_at: i64,
) -> std::result::Result<bool, sea_orm::DbErr> {
    let sql = "UPDATE scheduled_jobs SET status = ?, next_run_at = ?, retries = 0 \
               WHERE id = ? AND claim_epoch = ? AND status = ?";
    let values = [
        (TriggerStatus::Waiting as i32).into(),
        next_run_at.into(),
        job_id.into(),
        claim_epoch.into(),
        (TriggerStatus::Processing as i32).into(),
    ];
    claim_statement(conn, sql, values).await
}

/// Deletes a claimed job inside the caller's transaction, only while `claim_epoch` still owns it.
pub async fn delete_claim_in_transaction<C: ConnectionTrait>(
    conn: &C,
    job_id: i64,
    claim_epoch: i64,
) -> std::result::Result<bool, sea_orm::DbErr> {
    let sql = "DELETE FROM scheduled_jobs WHERE id = ? AND claim_epoch = ? AND status = ?";
    let values = [
        job_id.into(),
        claim_epoch.into(),
        (TriggerStatus::Processing as i32).into(),
    ];
    claim_statement(conn, sql, values).await
}

/// Locks a job in the caller's transaction while it claimed no run since `claim_epoch`, none runs,
/// and none is due within `margin_us` of the granted lock; false otherwise.
pub async fn hold_idle_in_transaction<C: ConnectionTrait>(
    conn: &C,
    (org, module, module_key): (&str, TriggerModule, &str),
    claim_epoch: i64,
    margin_us: i64,
) -> std::result::Result<bool, sea_orm::DbErr> {
    let module = module as i32;
    let lock = "UPDATE scheduled_jobs SET claim_epoch = claim_epoch WHERE org = ? AND module = ? \
                AND module_key = ? AND claim_epoch = ? AND status <> ?";
    let values = [
        org.into(),
        module.into(),
        module_key.into(),
        claim_epoch.into(),
        (TriggerStatus::Processing as i32).into(),
    ];
    if !claim_statement(conn, lock, values).await? {
        return Ok(false);
    }
    // Read once the lock is granted, so a wait for it never eats into the margin.
    let run_after = config::utils::time::now_micros() + margin_us;
    let due = "UPDATE scheduled_jobs SET claim_epoch = claim_epoch WHERE org = ? AND module = ? \
               AND module_key = ? AND next_run_at > ?";
    let values = [
        org.into(),
        module.into(),
        module_key.into(),
        run_after.into(),
    ];
    claim_statement(conn, due, values).await
}

/// One upsert: `push` alone keeps an existing job's time, and update-then-insert loses races.
pub async fn arm_with<C: ConnectionTrait>(
    conn: &C,
    trigger: &Trigger,
) -> std::result::Result<(), sea_orm::DbErr> {
    arm_with_delay(conn, trigger, None).await
}

/// Use the stored claim's start time because a separate read can miss a concurrent claim.
pub async fn arm_debounced_with<C: ConnectionTrait>(
    conn: &C,
    trigger: &Trigger,
    debounce_us: i64,
) -> std::result::Result<(), sea_orm::DbErr> {
    arm_with_delay(conn, trigger, Some(debounce_us)).await
}

/// Keeps existing state and cursor when the same job is already queued.
pub async fn push_if_missing_with(
    conn: &impl ConnectionTrait,
    trigger: &Trigger,
) -> std::result::Result<(), sea_orm::DbErr> {
    let trigger = shaped(trigger.clone());
    let sql = "INSERT INTO scheduled_jobs (org, module, module_key, is_realtime, is_silenced, \
               status, retries, next_run_at, start_time, end_time, data) \
               VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0, 0, ?) \
               ON CONFLICT (org, module, module_key) DO NOTHING";
    let values = [
        trigger.org.into(),
        (trigger.module as i32).into(),
        trigger.module_key.into(),
        trigger.is_realtime.into(),
        trigger.is_silenced.into(),
        (trigger.status as i32).into(),
        trigger.next_run_at.into(),
        trigger.data.into(),
    ];
    claim_statement(conn, sql, values).await?;
    Ok(())
}

pub async fn is_pending_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    module: TriggerModule,
    key: &str,
) -> std::result::Result<bool, sea_orm::DbErr> {
    let backend = conn.get_database_backend();
    let sql = numbered(
        backend,
        "SELECT id FROM scheduled_jobs WHERE org = ? AND module = ? AND module_key = ? AND status <> ?",
    )?;
    let values = [
        org.into(),
        (module as i32).into(),
        key.into(),
        (TriggerStatus::Completed as i32).into(),
    ];
    Ok(conn
        .query_one(Statement::from_sql_and_values(backend, sql, values))
        .await?
        .is_some())
}

pub async fn delete_with<C: ConnectionTrait>(
    conn: &C,
    trigger: &Trigger,
) -> std::result::Result<(), sea_orm::DbErr> {
    let sql = "DELETE FROM scheduled_jobs WHERE org = ? AND module = ? AND module_key = ?";
    let values = [
        trigger.org.clone().into(),
        (trigger.module.clone() as i32).into(),
        trigger.module_key.clone().into(),
    ];
    claim_statement(conn, sql, values).await?;
    Ok(())
}

pub async fn rearm_completed_housekeeping(
    org: &str,
    key: &str,
    at: i64,
) -> std::result::Result<(), sea_orm::DbErr> {
    let sql = "UPDATE scheduled_jobs SET status = ?, next_run_at = ?, retries = 0 \
               WHERE org = ? AND module = ? AND module_key = ? AND status = ?";
    let values = [
        (TriggerStatus::Waiting as i32).into(),
        at.into(),
        org.into(),
        (TriggerModule::IncidentHousekeeping as i32).into(),
        key.into(),
        (TriggerStatus::Completed as i32).into(),
    ];
    claim_statement(crate::db::get_orm_client_rw().await, sql, values).await?;
    Ok(())
}

pub async fn rearm_housekeeping_reminder(
    org: &str,
    key: &str,
    at: i64,
) -> std::result::Result<(), sea_orm::DbErr> {
    let sql = "UPDATE scheduled_jobs SET status = ?, next_run_at = ?, retries = 0 \
               WHERE org = ? AND module = ? AND module_key = ? AND status IN (?, ?) \
               AND (status <> ? OR next_run_at <> ?)";
    let waiting = TriggerStatus::Waiting as i32;
    let values = [
        waiting.into(),
        at.into(),
        org.into(),
        (TriggerModule::IncidentHousekeeping as i32).into(),
        key.into(),
        waiting.into(),
        (TriggerStatus::Completed as i32).into(),
        waiting.into(),
        at.into(),
    ];
    claim_statement(crate::db::get_orm_client_rw().await, sql, values).await?;
    Ok(())
}

pub async fn delete_finished_housekeeping(
    org: &str,
    cutoff: i64,
) -> std::result::Result<(), sea_orm::DbErr> {
    let sql = "DELETE FROM scheduled_jobs WHERE org = ? AND module = ? AND status = ? \
               AND end_time <= ?";
    let values = [
        org.into(),
        (TriggerModule::IncidentHousekeeping as i32).into(),
        (TriggerStatus::Completed as i32).into(),
        cutoff.into(),
    ];
    claim_statement(crate::db::get_orm_client_rw().await, sql, values).await?;
    Ok(())
}

pub async fn delete_housekeeping_while_disabled() -> std::result::Result<(), sea_orm::DbErr> {
    let sql = "DELETE FROM scheduled_jobs WHERE module = ?";
    let values = [(TriggerModule::IncidentHousekeeping as i32).into()];
    claim_statement(crate::db::get_orm_client_rw().await, sql, values).await?;
    Ok(())
}

/// Applies a replicated run stamp to its alert's job row; false when the row is missing or
/// already holds this run's claim or a later one.
pub async fn apply_run_stamp(stamp: &TriggerRunStamp) -> Result<bool> {
    let client = crate::db::get_orm_client_rw().await;
    Ok(apply_run_stamp_with(client, stamp).await?)
}

/// [`apply_run_stamp`] against a caller-supplied connection; a row written between its read and
/// its write is an error, so the queue redelivers the stamp. [strong]
pub async fn apply_run_stamp_with<C: ConnectionTrait>(
    conn: &C,
    stamp: &TriggerRunStamp,
) -> std::result::Result<bool, sea_orm::DbErr> {
    match read_stamped_job(conn, stamp).await? {
        Some(job) => write_run_stamp(conn, stamp, &job).await,
        None => Ok(false),
    }
}

/// Scheduler pulls only those triggers that match the conditions-
/// - trigger.next_run_at <= now
/// - !(trigger.is_realtime && !trigger.is_silenced)
/// - trigger.status == "Waiting"
///
/// `concurrency` - Defines the maximum number of jobs to pull at a time.
/// `timeout` - Used to set the maximum time duration the job execution can take.
///     This is used to calculate the `end_time` of the trigger.
/// `module` - When `Some(m)`, pull only jobs for that module (per-module pullers, A3); the
///     postgres backend also takes a per-module advisory lock so modules don't serialize
///     against each other. When `None`, pull across all modules under a single global lock
///     (legacy behavior).
#[inline]
pub async fn pull(
    concurrency: i64,
    alert_timeout: i64,
    report_timeout: i64,
    module: Option<TriggerModule>,
) -> Result<Vec<Trigger>> {
    client()
        .pull(concurrency, alert_timeout, report_timeout, module)
        .await
}

/// Returns the scheduled job associated with the given id in read-only fashion
#[inline]
pub async fn get(org: &str, module: TriggerModule, key: &str) -> Result<Trigger> {
    client().get(org, module, key).await
}

/// Moves a Waiting job to `new_key`; the moved row, if any.
#[inline]
pub async fn rename_key(
    org: &str,
    module: TriggerModule,
    key: &str,
    new_key: &str,
) -> Result<Option<Trigger>> {
    CLIENT.rename_key(org, module, key, new_key).await
}

/// Background job that watches for timeout of a job
/// Steps:
/// - Select all the records with status = "Processing"
/// - calculate the current timestamp and difference from `start_time` of each record
/// - Get the record ids with difference more than the given timeout
/// - Update their status back to "Waiting" and increase their "retries" by 1
#[inline]
pub async fn watch_timeout() -> Result<()> {
    CLIENT.watch_timeout().await
}

/// `watch_timeout` for one module's rows, for a region that runs no other lane.
#[inline]
pub async fn watch_timeout_module(module: TriggerModule) -> Result<()> {
    CLIENT.watch_timeout_module(module).await
}

/// The count of jobs for the given module (Report/Alert etc.)
#[inline]
pub async fn len_module(module: TriggerModule) -> usize {
    CLIENT.len_module(module).await
}

#[inline]
pub async fn len() -> usize {
    CLIENT.len().await
}

/// List the jobs for the given module
#[inline]
pub async fn list(module: Option<TriggerModule>) -> Result<Vec<Trigger>> {
    CLIENT.list(module).await
}

/// List the jobs for the given module
#[inline]
pub async fn list_by_org(org: &str, module: Option<TriggerModule>) -> Result<Vec<Trigger>> {
    CLIENT.list_by_org(org, module).await
}

/// Deletes every job of the org, in one statement
#[inline]
pub async fn delete_by_org(org: &str) -> Result<Vec<(TriggerModule, String)>> {
    CLIENT.delete_by_org(org).await
}

/// Makes the org's parked runs due, deciding which are parked in the same statement
#[inline]
pub async fn release_parked(org: &str, deleted_at: i64, park: i64, now: i64) -> Result<u64> {
    CLIENT.release_parked(org, deleted_at, park, now).await
}

/// Makes a parked run due again if its org is active, deciding on the org row in the same statement
#[inline]
pub async fn release_if_org_active(parked: &Trigger, now: i64) -> Result<bool> {
    CLIENT.release_if_org_active(parked, now).await
}

#[inline]
pub async fn is_empty() -> bool {
    CLIENT.is_empty().await
}

#[inline]
pub async fn clear() -> Result<()> {
    CLIENT.clear().await
}

/// `i32::MIN` has no positive magnitude, so `abs` would wrap it back to a negative cap.
pub fn get_scheduler_max_retries() -> i32 {
    config::get_config()
        .limit
        .scheduler_max_retries
        .saturating_abs()
}

/// The `(is_realtime, is_silenced)` a pull skips; a hidden module's own lane flips them.
pub(crate) fn pull_skip_binds(module: Option<&TriggerModule>) -> (bool, bool) {
    if module.is_some_and(TriggerModule::hidden_from_older_pullers) {
        (false, true)
    } else {
        (true, false)
    }
}

#[cfg(any(test, feature = "test-utils"))]
fn with_test_db<T>(f: impl FnOnce(&TestPool) -> T) -> Option<T> {
    TEST_SCHEDULER_DB.try_with(f).ok()
}

fn client() -> &'static dyn Scheduler {
    #[cfg(any(test, feature = "test-utils"))]
    if let Some(is_pg) = with_test_db(|pool| matches!(pool, TestPool::Postgres(_))) {
        return if is_pg {
            &postgres::PostgresScheduler {}
        } else {
            &sqlite::SqliteScheduler {}
        };
    }
    CLIENT.as_ref()
}

fn shaped(mut trigger: Trigger) -> Trigger {
    if trigger.module.hidden_from_older_pullers() {
        trigger.is_realtime = true;
        trigger.is_silenced = false;
    }
    trigger
}

/// Realtime alert triggers are cached on every node; the trigger rides in the
/// event body so watchers can update their cache without a db read.
async fn emit_realtime_trigger_event(trigger: &Trigger) -> Result<()> {
    if trigger.module != TriggerModule::Alert || !trigger.is_realtime {
        return Ok(());
    }
    let key = format!(
        "{TRIGGERS_KEY}{}/{}/{}",
        trigger.module, trigger.org, trigger.module_key
    );
    let cluster_coordinator = crate::db::get_coordinator().await;
    cluster_coordinator
        .put(&key, json::to_vec(trigger).unwrap().into(), true, None)
        .await
}

async fn arm_with_delay<C: ConnectionTrait>(
    conn: &C,
    trigger: &Trigger,
    debounce_us: Option<i64>,
) -> std::result::Result<(), sea_orm::DbErr> {
    let sql = "INSERT INTO scheduled_jobs (org, module, module_key, is_realtime, is_silenced, \
               status, retries, next_run_at, data) VALUES (?, ?, ?, ?, false, ?, 0, ?, '') \
               ON CONFLICT (org, module, module_key) DO UPDATE SET status = excluded.status, \
               next_run_at = CASE WHEN scheduled_jobs.start_time + ? > excluded.next_run_at \
               THEN scheduled_jobs.start_time + ? ELSE excluded.next_run_at END, retries = 0";
    let values = [
        trigger.org.clone().into(),
        (trigger.module.clone() as i32).into(),
        trigger.module_key.clone().into(),
        trigger.module.hidden_from_older_pullers().into(),
        (TriggerStatus::Waiting as i32).into(),
        trigger.next_run_at.into(),
        debounce_us.into(),
        debounce_us.into(),
    ];
    claim_statement(conn, sql, values).await?;
    Ok(())
}

/// Runs a claim-fenced statement written with `?`, numbered for PostgreSQL.
async fn claim_statement<C: ConnectionTrait, const N: usize>(
    conn: &C,
    sql: &str,
    values: [sea_orm::Value; N],
) -> std::result::Result<bool, sea_orm::DbErr> {
    let backend = conn.get_database_backend();
    let sql = numbered(backend, sql)?;
    let result = conn
        .execute(Statement::from_sql_and_values(backend, sql, values))
        .await?;
    Ok(result.rows_affected() == 1)
}

/// A statement written with `?`, numbered for PostgreSQL.
fn numbered(backend: DatabaseBackend, sql: &str) -> std::result::Result<String, sea_orm::DbErr> {
    match backend {
        DatabaseBackend::Postgres => {
            let mut n = 0;
            Ok(sql
                .chars()
                .map(|c| {
                    if c == '?' {
                        n += 1;
                        format!("${n}")
                    } else {
                        c.to_string()
                    }
                })
                .collect())
        }
        DatabaseBackend::Sqlite => Ok(sql.to_string()),
        _ => Err(sea_orm::DbErr::Custom(
            "unsupported metadata store for scheduler claim fencing".to_string(),
        )),
    }
}

async fn read_stamped_job<C: ConnectionTrait>(
    conn: &C,
    stamp: &TriggerRunStamp,
) -> std::result::Result<Option<StampedJob>, sea_orm::DbErr> {
    let backend = conn.get_database_backend();
    let sql = numbered(
        backend,
        "SELECT start_time, data FROM scheduled_jobs WHERE org = ? AND module = ? AND module_key = ?",
    )?;
    let values = [
        stamp.org.clone().into(),
        (TriggerModule::Alert as i32).into(),
        stamp.module_key.clone().into(),
    ];
    let Some(row) = conn
        .query_one(Statement::from_sql_and_values(backend, sql, values))
        .await?
    else {
        return Ok(None);
    };
    Ok(Some(StampedJob {
        start_time: row.try_get("", "start_time")?,
        data: row.try_get("", "data")?,
    }))
}

/// Stamps the job as it was read; false unless it was claimed earlier, an error if it changed
/// since.
async fn write_run_stamp<C: ConnectionTrait>(
    conn: &C,
    stamp: &TriggerRunStamp,
    job: &StampedJob,
) -> std::result::Result<bool, sea_orm::DbErr> {
    // Equal is refused too: a save keeps the claim time, and its row must outlive a late stamp.
    if job
        .start_time
        .is_some_and(|claimed| claimed >= stamp.start_time)
    {
        return Ok(false);
    }
    // `data = ?` is the compare-and-swap: a full-row apply on another topic may run between.
    let sql = "UPDATE scheduled_jobs SET status = ?, retries = ?, start_time = ?, end_time = ?, \
               next_run_at = ?, data = ? WHERE org = ? AND module = ? AND module_key = ? \
               AND data = ? AND (start_time IS NULL OR start_time < ?)";
    let values = [
        (stamp.status.clone() as i32).into(),
        stamp.retries.into(),
        stamp.start_time.into(),
        stamp.end_time.into(),
        stamp.next_run_at.into(),
        stamp.patch_data(&job.data).into(),
        stamp.org.clone().into(),
        (TriggerModule::Alert as i32).into(),
        stamp.module_key.clone().into(),
        job.data.clone().into(),
        stamp.start_time.into(),
    ];
    if claim_statement(conn, sql, values).await? {
        return Ok(true);
    }
    Err(sea_orm::DbErr::Custom(format!(
        "alert job {}/{} changed while a run stamp was applied",
        stamp.org, stamp.module_key
    )))
}

/// A failed event cannot undo the committed release, so it is logged and the release reported.
async fn finish_release<F>(
    parked: &Trigger,
    now: i64,
    released_rows: u64,
    emit: impl FnOnce(Trigger) -> F,
) -> bool
where
    F: std::future::Future<Output = Result<()>>,
{
    if released_rows == 0 {
        return false;
    }
    let mut due = parked.clone();
    due.next_run_at = now;
    if let Err(e) = emit(due).await {
        log::error!(
            "[SCHEDULER] released {}/{}/{} but its realtime event failed: {e}",
            parked.module,
            parked.org,
            parked.module_key
        );
    }
    true
}

#[cfg(test)]
mod tests {
    use std::future::Future;

    use sea_orm::{ConnectionTrait, Database, TransactionTrait};

    use super::*;

    const JOB_DATA: &str = r#"{"tolerance":3,"last_satisfied_at":1000,"last_notified_level":2}"#;

    #[test]
    fn test_an_escalation_arm_merges_over_the_row_and_keeps_the_ticks_budget() {
        let stored =
            r#"{"analysis":{"status":"pending"},"transport":{"run":1,"attempts":2},"x":1}"#;
        let arm = r#"{"analysis":{"status":"complete"},"transport":null,"decision":"kept"}"#;
        let merged: serde_json::Value =
            serde_json::from_str(&escalation_arm_data(Some(stored), arm)).unwrap();
        assert_eq!(
            merged,
            serde_json::json!({
                "analysis": {"status": "complete"},
                "transport": {"run": 1, "attempts": 2},
                "decision": "kept",
                "x": 1,
            })
        );
        assert_eq!(
            escalation_arm_data(None, arm),
            arm,
            "an insert takes data whole"
        );
        assert_eq!(escalation_arm_data(Some("tick"), "verdict"), "verdict");
    }

    /// The job table a stamp test runs against; a PostgreSQL one drops its schema when done.
    struct JobsDb {
        conn: sea_orm::DatabaseConnection,
        pg: Option<(sea_orm::DatabaseConnection, String)>,
    }

    impl JobsDb {
        async fn done(self) {
            let Some((admin, schema)) = self.pg else {
                return;
            };
            self.conn.close().await.unwrap();
            admin
                .execute_unprepared(&format!(r#"DROP SCHEMA "{schema}" CASCADE"#))
                .await
                .unwrap();
        }
    }

    fn assert_bool_result_future<F>(_: F)
    where
        F: Future<Output = Result<bool>>,
    {
    }

    #[test]
    fn test_triggers_key_value() {
        assert_eq!(TRIGGERS_KEY, "/triggers/");
    }

    #[test]
    fn test_triggers_key_starts_with_slash() {
        assert!(TRIGGERS_KEY.starts_with('/'));
    }

    #[test]
    fn scheduler_trait_exposes_claim_scoped_keep_alive_and_completion() {
        let scheduler = sqlite::SqliteScheduler::new();
        let claim = Trigger {
            id: 17,
            claim_epoch: 3,
            module: TriggerModule::CompositeAlert,
            status: TriggerStatus::Processing,
            ..Default::default()
        };

        assert_bool_result_future(scheduler.keep_alive_claim(&claim, 60, 300));
        assert_bool_result_future(scheduler.complete_claim(claim));
    }

    #[tokio::test]
    async fn transactional_claim_renewal_rejects_a_reclaimed_epoch() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE scheduled_jobs (\
             id BIGINT PRIMARY KEY, claim_epoch BIGINT NOT NULL, \
             status INT NOT NULL, end_time BIGINT)",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            "INSERT INTO scheduled_jobs (id, claim_epoch, status, end_time) VALUES (17, 4, 1, 10)",
        )
        .await
        .unwrap();

        let txn = db.begin().await.unwrap();
        assert!(renew_claim_in_transaction(&txn, 17, 4, 20).await.unwrap());
        txn.commit().await.unwrap();

        let stale_txn = db.begin().await.unwrap();
        assert!(
            !renew_claim_in_transaction(&stale_txn, 17, 3, 30)
                .await
                .unwrap()
        );
        stale_txn.commit().await.unwrap();
        let row = db
            .query_one(sea_orm::Statement::from_string(
                sea_orm::DatabaseBackend::Sqlite,
                "SELECT end_time FROM scheduled_jobs WHERE id = 17".to_string(),
            ))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.try_get::<i64>("", "end_time").unwrap(), 20);
    }

    #[tokio::test]
    async fn claim_fenced_rearm_and_delete_apply_only_to_the_owning_epoch() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE scheduled_jobs (id BIGINT PRIMARY KEY, claim_epoch BIGINT NOT NULL, \
             status INT NOT NULL, next_run_at BIGINT, retries INT NOT NULL DEFAULT 0)",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            "INSERT INTO scheduled_jobs (id, claim_epoch, status, next_run_at, retries) VALUES \
             (1, 4, 1, 0, 2), (2, 4, 1, 0, 0)",
        )
        .await
        .unwrap();
        assert!(!rearm_claim_in_transaction(&db, 1, 3, 50).await.unwrap());
        assert!(rearm_claim_in_transaction(&db, 1, 4, 50).await.unwrap());
        let row = db
            .query_one(sea_orm::Statement::from_string(
                sea_orm::DatabaseBackend::Sqlite,
                "SELECT status, next_run_at, retries FROM scheduled_jobs WHERE id = 1".to_string(),
            ))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (
                row.try_get::<i32>("", "status").unwrap(),
                row.try_get::<i64>("", "next_run_at").unwrap(),
                row.try_get::<i32>("", "retries").unwrap()
            ),
            (TriggerStatus::Waiting as i32, 50, 0)
        );
        assert!(
            !rearm_claim_in_transaction(&db, 1, 4, 60).await.unwrap(),
            "no longer claimed"
        );

        assert!(!delete_claim_in_transaction(&db, 2, 3).await.unwrap());
        assert!(delete_claim_in_transaction(&db, 2, 4).await.unwrap());
        assert!(!delete_claim_in_transaction(&db, 2, 4).await.unwrap());
    }

    #[tokio::test]
    async fn arm_moves_an_existing_job_or_adds_one() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE scheduled_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, org TEXT NOT NULL, \
             module INT NOT NULL, module_key TEXT NOT NULL, is_realtime BOOLEAN DEFAULT false \
             NOT NULL, is_silenced BOOLEAN DEFAULT false NOT NULL, status INT NOT NULL, \
             start_time BIGINT, end_time BIGINT, retries INT NOT NULL, next_run_at BIGINT NOT \
             NULL, data TEXT NOT NULL, claim_epoch BIGINT DEFAULT 0 NOT NULL, \
             UNIQUE (org, module, module_key))",
        )
        .await
        .unwrap();
        db.execute_unprepared(&format!(
            "INSERT INTO scheduled_jobs (org, module, module_key, status, retries, next_run_at, \
             data) VALUES ('o', {}, 'k', 0, 3, 900, '')",
            TriggerModule::FleetRollout as i32
        ))
        .await
        .unwrap();
        let job = |key: &str, at: i64| Trigger {
            org: "o".to_string(),
            module: TriggerModule::FleetRollout,
            module_key: key.to_string(),
            next_run_at: at,
            ..Default::default()
        };
        arm_with(&db, &job("k", 50)).await.unwrap();
        arm_with(&db, &job("new", 60)).await.unwrap();
        let rows = db
            .query_all(sea_orm::Statement::from_string(
                sea_orm::DatabaseBackend::Sqlite,
                "SELECT module_key, status, retries, next_run_at FROM scheduled_jobs \
                 ORDER BY module_key"
                    .to_string(),
            ))
            .await
            .unwrap();
        let got: Vec<(String, i32, i32, i64)> = rows
            .iter()
            .map(|r| {
                (
                    r.try_get("", "module_key").unwrap(),
                    r.try_get("", "status").unwrap(),
                    r.try_get("", "retries").unwrap(),
                    r.try_get("", "next_run_at").unwrap(),
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![("k".to_string(), 0, 0, 50), ("new".to_string(), 0, 0, 60)],
            "moved, not duplicated, and the missing one added"
        );
        delete_with(&db, &job("k", 0)).await.unwrap();
        let left = db
            .query_one(sea_orm::Statement::from_string(
                sea_orm::DatabaseBackend::Sqlite,
                "SELECT COUNT(*) AS n FROM scheduled_jobs".to_string(),
            ))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(left.try_get::<i64>("", "n").unwrap(), 1);
    }

    #[tokio::test]
    async fn arm_racing_an_uncommitted_arm_still_sets_its_time_on_postgres_when_ci_provides_it() {
        let Ok(dsn) = std::env::var("ZO_META_POSTGRES_DSN") else {
            return;
        };
        // The SQLite lane sets the variable empty rather than unsetting it.
        if dsn.trim().is_empty() {
            return;
        }
        let schema = format!("scheduler_arm_test_{}", config::ider::generate());
        let admin = Database::connect(&dsn).await.unwrap();
        admin
            .execute_unprepared(&format!(r#"CREATE SCHEMA "{schema}""#))
            .await
            .unwrap();
        let mut pools = Vec::new();
        for _ in 0..2 {
            let mut options = sea_orm::ConnectOptions::new(dsn.clone());
            options
                .max_connections(1)
                .min_connections(1)
                .set_schema_search_path(schema.clone());
            pools.push(std::sync::Arc::new(
                Database::connect(options).await.unwrap(),
            ));
        }
        pools[0]
            .execute_unprepared(
                "CREATE TABLE scheduled_jobs (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, \
                 org VARCHAR(100) NOT NULL, module INT NOT NULL, module_key VARCHAR(256) NOT \
                 NULL, is_realtime BOOLEAN DEFAULT false NOT NULL, is_silenced BOOLEAN DEFAULT \
                 false NOT NULL, status INT NOT NULL, start_time BIGINT, end_time BIGINT, \
                 retries INT NOT NULL, next_run_at BIGINT NOT NULL, data TEXT NOT NULL, \
                 claim_epoch BIGINT DEFAULT 0 NOT NULL); CREATE UNIQUE INDEX \
                 scheduled_jobs_org_module_key_idx ON scheduled_jobs (org, module, module_key)",
            )
            .await
            .unwrap();
        let job = |at: i64| Trigger {
            org: "o".to_string(),
            module: TriggerModule::FleetRollout,
            module_key: "k".to_string(),
            next_run_at: at,
            ..Default::default()
        };
        let first = pools[0].begin().await.unwrap();
        arm_with(&first, &job(900)).await.unwrap();
        let second = pools[1].clone();
        let racing = tokio::spawn(async move { arm_with(second.as_ref(), &job(50)).await });
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(!racing.is_finished(), "it waits on the uncommitted row");
        first.commit().await.unwrap();
        racing.await.unwrap().unwrap();
        let row = pools[0]
            .query_one(sea_orm::Statement::from_string(
                sea_orm::DatabaseBackend::Postgres,
                "SELECT COUNT(*) AS n, MAX(next_run_at) AS at FROM scheduled_jobs".to_string(),
            ))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (
                row.try_get::<i64>("", "n").unwrap(),
                row.try_get::<i64>("", "at").unwrap()
            ),
            (1, 50),
            "the later arm's time wins"
        );
        admin
            .execute_unprepared(&format!(r#"DROP SCHEMA "{schema}" CASCADE"#))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn an_idle_hold_counts_its_margin_from_the_granted_job_lock_on_postgres_when_ci_provides_it()
     {
        const SEC: i64 = 1_000_000;
        let dsn = std::env::var("ZO_META_POSTGRES_DSN").unwrap_or_default();
        if dsn.trim().is_empty() {
            return;
        }
        let schema = format!(
            "idle_hold_test_{}",
            config::ider::generate().to_ascii_lowercase()
        );
        let admin = Database::connect(&dsn).await.unwrap();
        admin
            .execute_unprepared(&format!(r#"CREATE SCHEMA "{schema}""#))
            .await
            .unwrap();
        let mut pools = Vec::new();
        for _ in 0..2 {
            let mut options = sea_orm::ConnectOptions::new(dsn.clone());
            options
                .max_connections(1)
                .min_connections(1)
                .set_schema_search_path(schema.clone());
            pools.push(std::sync::Arc::new(
                Database::connect(options).await.unwrap(),
            ));
        }
        create_jobs_table(&pools[0], "BIGSERIAL PRIMARY KEY").await;
        let due = config::utils::time::now_micros() + 4 * SEC;
        pools[0]
            .execute_unprepared(&format!(
                "INSERT INTO scheduled_jobs (org, module, module_key, status, retries, \
                 next_run_at, data, claim_epoch) VALUES ('o', {}, 'a1', {}, 0, {due}, '', 4)",
                TriggerModule::Alert as i32,
                TriggerStatus::Waiting as i32
            ))
            .await
            .unwrap();
        let locker = pools[0].begin().await.unwrap();
        locker
            .execute_unprepared("SELECT id FROM scheduled_jobs FOR UPDATE")
            .await
            .unwrap();
        let waiter = pools[1].clone();
        let hold = tokio::spawn(async move {
            let txn = waiter.begin().await.unwrap();
            let held =
                hold_idle_in_transaction(&txn, ("o", TriggerModule::Alert, "a1"), 4, 2 * SEC)
                    .await
                    .unwrap();
            txn.rollback().await.unwrap();
            held
        });
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        locker.commit().await.unwrap();
        assert!(
            !hold.await.unwrap(),
            "after a 3 s lock wait the run due at +4 s is inside the 2 s margin"
        );
        admin
            .execute_unprepared(&format!(r#"DROP SCHEMA "{schema}" CASCADE"#))
            .await
            .unwrap();
    }

    #[test]
    fn test_get_scheduler_max_retries_is_never_negative() {
        assert!(get_scheduler_max_retries() >= 0);
    }

    #[tokio::test]
    async fn test_a_failed_event_after_the_release_still_reports_the_release() {
        let parked = Trigger {
            next_run_at: 5,
            ..Default::default()
        };
        let emitted = std::sync::Mutex::new(Vec::new());
        let emit = |due: Trigger| {
            emitted.lock().unwrap().push(due.next_run_at);
            async {
                Err(crate::errors::Error::Message(
                    "coordinator down".to_string(),
                ))
            }
        };
        assert!(finish_release(&parked, 9, 1, emit).await);
        assert!(!finish_release(&parked, 9, 0, emit).await);
        assert_eq!(
            *emitted.lock().unwrap(),
            vec![9],
            "no event for a run left parked"
        );
    }

    /// SY-2.2, C10: the arm time is the later of the asked time and the row's backoff; a
    /// failed read is an error, so no upsert runs.
    #[test]
    fn an_arm_never_beats_the_rows_backoff_and_a_failed_read_arms_nothing() {
        use crate::errors::{DbError, Error};
        let row = |data: &str| -> Result<Trigger> {
            Ok(Trigger {
                data: data.to_string(),
                ..Default::default()
            })
        };
        let backoff = r#"{"attempt":2,"not_before":30}"#;
        // (case, asked at, the read, expected)
        let cases = [
            (
                "no row",
                10,
                Err(Error::DbError(DbError::KeyNotExists("p1".into()))),
                Some(10),
            ),
            ("a fresh row", 10, row(""), Some(10)),
            ("backoff later", 10, row(backoff), Some(30)),
            ("backoff over", 40, row(backoff), Some(40)),
            ("unreadable data is an error", 10, row("{nope"), None),
            (
                "a failed read is an error",
                10,
                Err(Error::DbError(DbError::SeaORMError("down".into()))),
                None,
            ),
        ];
        for (case, at, read, want) in cases {
            assert_eq!(slack_sync_arm_time(at, read).ok(), want, "{case}");
        }
    }

    /// PostgreSQL first (when `ZO_META_POSTGRES_DSN` is set) so a failure names it, then SQLite.
    async fn job_dbs() -> Vec<JobsDb> {
        let mut out = Vec::new();
        let dsn = std::env::var("ZO_META_POSTGRES_DSN").unwrap_or_default();
        if !dsn.trim().is_empty() {
            let schema = format!(
                "job_stamp_test_{}",
                config::ider::generate().to_ascii_lowercase()
            );
            let admin = Database::connect(&dsn).await.unwrap();
            admin
                .execute_unprepared(&format!(r#"CREATE SCHEMA "{schema}""#))
                .await
                .unwrap();
            let mut options = sea_orm::ConnectOptions::new(dsn);
            options
                .max_connections(1)
                .set_schema_search_path(schema.clone());
            let conn = Database::connect(options).await.unwrap();
            create_jobs_table(&conn, "BIGSERIAL PRIMARY KEY").await;
            out.push(JobsDb {
                conn,
                pg: Some((admin, schema)),
            });
        }
        let conn = Database::connect("sqlite::memory:").await.unwrap();
        create_jobs_table(&conn, "INTEGER PRIMARY KEY AUTOINCREMENT").await;
        out.push(JobsDb { conn, pg: None });
        out
    }

    async fn create_jobs_table(conn: &sea_orm::DatabaseConnection, id_column: &str) {
        conn.execute_unprepared(&format!(
            "CREATE TABLE scheduled_jobs (id {id_column}, org TEXT NOT NULL, \
             module INT NOT NULL, module_key TEXT NOT NULL, is_realtime BOOLEAN DEFAULT false \
             NOT NULL, is_silenced BOOLEAN DEFAULT false NOT NULL, status INT NOT NULL, \
             start_time BIGINT, end_time BIGINT, retries INT NOT NULL, next_run_at BIGINT NOT \
             NULL, data TEXT NOT NULL, claim_epoch BIGINT DEFAULT 0 NOT NULL, \
             UNIQUE (org, module, module_key))"
        ))
        .await
        .unwrap();
    }

    /// An alert job the replica holds: silenced, mid-retry, claimed at `start_time`.
    async fn insert_alert_job(db: &sea_orm::DatabaseConnection, start_time: &str, data: &str) {
        db.execute_unprepared(&format!(
            "INSERT INTO scheduled_jobs (org, module, module_key, is_realtime, is_silenced, \
             status, start_time, end_time, retries, next_run_at, data) VALUES ('o', {}, \
             'alert-1', true, true, 1, {start_time}, 1100, 2, 900, '{data}')",
            TriggerModule::Alert as i32
        ))
        .await
        .unwrap();
    }

    /// `(status, retries, start_time, end_time, next_run_at, is_silenced, data, is_realtime)` of
    /// the alert job.
    async fn alert_job(
        db: &sea_orm::DatabaseConnection,
    ) -> (i32, i32, Option<i64>, Option<i64>, i64, bool, String, bool) {
        let row = db
            .query_one(Statement::from_string(
                db.get_database_backend(),
                "SELECT status, retries, start_time, end_time, next_run_at, is_silenced, data, \
                 is_realtime FROM scheduled_jobs WHERE module_key = 'alert-1'"
                    .to_string(),
            ))
            .await
            .unwrap()
            .unwrap();
        (
            row.try_get("", "status").unwrap(),
            row.try_get("", "retries").unwrap(),
            row.try_get("", "start_time").unwrap(),
            row.try_get("", "end_time").unwrap(),
            row.try_get("", "next_run_at").unwrap(),
            row.try_get("", "is_silenced").unwrap(),
            row.try_get("", "data").unwrap(),
            row.try_get("", "is_realtime").unwrap(),
        )
    }

    fn run_stamp(start_time: i64) -> TriggerRunStamp {
        TriggerRunStamp {
            org: "o".to_string(),
            module_key: "alert-1".to_string(),
            status: TriggerStatus::Waiting,
            retries: 0,
            start_time,
            end_time: Some(2_500),
            next_run_at: 3_000,
            period_end_time: Some(1_900),
            tolerance: 7,
            last_satisfied_at: Some(2_000),
        }
    }

    #[tokio::test]
    async fn a_run_stamp_moves_the_per_run_fields_and_keeps_the_rest_of_the_job_row() {
        for db in job_dbs().await {
            insert_alert_job(&db.conn, "1000", JOB_DATA).await;
            let stamp = run_stamp(2_000);

            assert!(apply_run_stamp_with(&db.conn, &stamp).await.unwrap());

            assert_eq!(
                alert_job(&db.conn).await,
                (
                    TriggerStatus::Waiting as i32,
                    0,
                    Some(2_000),
                    Some(2_500),
                    3_000,
                    true,
                    stamp.patch_data(JOB_DATA),
                    true,
                )
            );
            db.done().await;
        }
    }

    #[tokio::test]
    async fn a_run_stamp_for_a_job_this_region_does_not_have_writes_nothing() {
        for db in job_dbs().await {
            assert!(
                !apply_run_stamp_with(&db.conn, &run_stamp(2_000))
                    .await
                    .unwrap()
            );

            let jobs = db
                .conn
                .query_all(Statement::from_string(
                    db.conn.get_database_backend(),
                    "SELECT id FROM scheduled_jobs".to_string(),
                ))
                .await
                .unwrap();
            assert!(jobs.is_empty());
            db.done().await;
        }
    }

    #[tokio::test]
    async fn a_run_stamp_older_than_the_jobs_claim_is_refused() {
        for db in job_dbs().await {
            insert_alert_job(&db.conn, "5000", JOB_DATA).await;
            let before = alert_job(&db.conn).await;

            assert!(
                !apply_run_stamp_with(&db.conn, &run_stamp(2_000))
                    .await
                    .unwrap()
            );

            assert_eq!(alert_job(&db.conn).await, before);
            db.done().await;
        }
    }

    /// A save keeps the job's claim time, so a stamp of that same claim arriving after the save
    /// (or redelivered) must not put the run's values back.
    #[tokio::test]
    async fn a_run_stamp_for_the_claim_the_job_already_holds_is_refused() {
        for db in job_dbs().await {
            insert_alert_job(&db.conn, "2000", JOB_DATA).await;
            let before = alert_job(&db.conn).await;

            assert!(
                !apply_run_stamp_with(&db.conn, &run_stamp(2_000))
                    .await
                    .unwrap()
            );

            assert_eq!(alert_job(&db.conn).await, before);
            db.done().await;
        }
    }

    /// A job that has never been claimed has nothing newer to protect.
    #[tokio::test]
    async fn a_run_stamp_lands_on_a_job_that_was_never_claimed() {
        for db in job_dbs().await {
            insert_alert_job(&db.conn, "NULL", JOB_DATA).await;

            assert!(
                apply_run_stamp_with(&db.conn, &run_stamp(2_000))
                    .await
                    .unwrap()
            );

            assert_eq!(alert_job(&db.conn).await.2, Some(2_000));
            db.done().await;
        }
    }

    /// The row is rewritten after the read, as a concurrent full-row apply would.
    #[tokio::test]
    async fn a_run_stamp_never_overwrites_job_data_written_after_it_was_read() {
        for db in job_dbs().await {
            insert_alert_job(&db.conn, "1000", JOB_DATA).await;
            let stamp = run_stamp(2_000);
            let read = read_stamped_job(&db.conn, &stamp).await.unwrap().unwrap();
            db.conn
                .execute_unprepared("UPDATE scheduled_jobs SET data = '{\"tolerance\":99}'")
                .await
                .unwrap();

            write_run_stamp(&db.conn, &stamp, &read).await.unwrap_err();

            let after = alert_job(&db.conn).await;
            assert_eq!(after.6, r#"{"tolerance":99}"#);
            assert_eq!(after.2, Some(1_000));
            db.done().await;
        }
    }
}
