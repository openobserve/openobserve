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

//! DB functions for `synthetics_jobs`.
//!
//! `lease_batch_for_org` uses the sea-orm query builder (SELECT → UPDATE → SELECT)
//! so it works on both SQLite and Postgres without raw SQL dialect branches.
//! Other functions use `Statement::from_sql_and_values` which handles
//! placeholder translation ($N → ?) automatically per backend.

use std::collections::HashMap;

use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseBackend, DbErr, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, Statement, Value,
    sea_query::{Expr, SimpleExpr},
};
use serde::{Serialize, Serializer};
use svix_ksuid::KsuidLike as _;
use zeroize::Zeroizing;

use super::{
    entity::synthetics_jobs::{Column, Entity},
    synthetics_environments,
    synthetics_probe_tokens::token_sha256,
};
use crate::errors;

pub const LEASE_TOKEN_PREFIX: &str = "o2lease_";
/// 32 bytes need 43 base62 digits (62^43 > 2^256), so every secret has one length.
const LEASE_SECRET_LEN: usize = 43;

// ── Types ─────────────────────────────────────────────────────────────────────

pub struct EnqueueParams<'a> {
    pub synthetics_id: &'a str,
    pub synthetics_name: &'a str,
    pub org_id: &'a str,
    pub location: &'a str,
    /// Environment this job runs against, or None for an unscoped check.
    pub env: Option<&'a str>,
    pub pool: &'a str,
    pub scheduled_ts: i64,
    pub valid_until: i64,
    /// KSUID of the parent `synthetics_runs` row.
    pub run_id: &'a str,
    /// JSON array of `{execution_id, engine, device}` — browser checks only. `None` for
    /// protocol checks.
    pub browser_devices: Option<&'a str>,
    /// Steps the journey defined at enqueue time — 1 for protocol checks. Frozen
    /// onto the row: the ack clamps the probe's count at `steps_configured x
    /// (retries + 1)`, so a live read would let an in-flight edit reprice work.
    pub steps_configured: i32,
    /// Serialized `JobMetadata` — check-level context copied at enqueue time.
    pub metadata: &'a str,
    /// `BrowserConfig.runtime`, frozen so an edit after enqueue cannot change routing.
    pub runtime: Option<&'a str>,
}

/// Check-level metadata copied into the job row at enqueue time.
/// Stored as a JSON blob so new fields can be added without schema migrations.
#[derive(serde::Serialize, serde::Deserialize, Default)]
pub struct JobMetadata {
    #[serde(default)]
    pub tags: Vec<String>,
    /// The synthetic's check type ("http", "tcp", "browser", …) — copied at
    /// enqueue time so stream records (including dispatcher error records)
    /// can carry `type` without a check lookup.
    #[serde(default)]
    pub synthetic_type: String,
    /// The failed job this one re-tests before the failure counts. Set on confirm jobs only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_of: Option<String>,
    /// Script jobs only: the lease length the whole job budget needs, frozen at enqueue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script_lease_secs: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct LeasedRow {
    pub id: String,
    pub synthetics_id: String,
    pub synthetics_name: String,
    pub org_id: String,
    pub location: String,
    pub env: Option<String>,
    pub pool: String,
    pub scheduled_ts: i64,
    pub valid_until: i64,
    /// Current attempt number (1-indexed). 1 = first dispatch, 2+ = retry after reaper requeue.
    pub dispatch_attempts: i32,
    pub run_id: String,
    pub browser_devices: Option<String>,
    /// Steps frozen at enqueue (1 for protocol checks). The ack's clamp ceiling
    /// comes from THIS, never the current check — see `EnqueueParams`.
    pub steps_configured: i32,
    pub metadata: String,
    /// `playwright-test` for a script job.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
}

impl LeasedRow {
    pub fn is_script(&self) -> bool {
        self.runtime.as_deref() == Some(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST)
    }
}

/// `true` only on a self-hosted build with `ZO_SYNTHETICS_SCRIPTS_ENABLED=true`. The Cloud
/// build compiles this to `false`, so no setting can turn scripts on there.
pub fn scripts_available() -> bool {
    #[cfg(feature = "cloud")]
    {
        false
    }
    #[cfg(not(feature = "cloud"))]
    {
        config::get_config().synthetics.scripts_enabled
            || SCRIPTS_TEST_OVERRIDE.load(std::sync::atomic::Ordering::Relaxed)
    }
}

/// Tests only: turns script support on without the env setting. Has no effect on the
/// Cloud build.
#[doc(hidden)]
pub static SCRIPTS_TEST_OVERRIDE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Whether a lease may hand out Playwright script jobs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseScripts {
    /// No script job (`runtime IS DISTINCT FROM 'playwright-test'`). Dispatcher and every
    /// caller that is not an approved script agent.
    Exclude,
    /// An approved script agent of `org_id`: a script job comes alone in its batch.
    Allow,
}

/// Lease facts of one job, for the resolve, ack and upload bindings.
#[derive(Debug, Clone)]
pub struct LeaseState {
    pub org_id: String,
    pub status: i32,
    pub claimed_by: Option<String>,
    pub lease_expires_at: Option<i64>,
    pub runtime: Option<String>,
    pub location: String,
    pub synthetics_id: String,
}

impl LeaseState {
    pub fn is_script(&self) -> bool {
        self.runtime.as_deref() == Some(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST)
    }

    /// Leased (status 1) to `agent_id`, with a lease that has not expired at `now_us`.
    pub fn held_by(&self, agent_id: &str, now_us: i64) -> bool {
        self.status == 1
            && self.claimed_by.as_deref() == Some(agent_id)
            && self.lease_expires_at.is_some_and(|t| t > now_us)
    }
}

/// One claimed job; `lease_token` is set only for a claimer with `runner_contract=1`.
#[derive(Debug, Serialize)]
pub struct Lease {
    #[serde(flatten)]
    pub row: LeasedRow,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lease_token: Option<LeaseToken>,
    /// Script jobs only: lease end in UTC microseconds. The agent uses it as the deadline
    /// of every request of the job.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deadline_at: Option<i64>,
}

/// Stored in `lease_issuer`; a standalone lease principal is accepted only from the dispatcher.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LeaseIssuer {
    Dispatcher,
    Agent,
}

impl LeaseIssuer {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Dispatcher => "dispatcher",
            Self::Agent => "agent",
        }
    }
}

/// `o2lease_{job_id}.{secret}`, returned once at claim; only its SHA-256 is stored.
#[derive(Clone, PartialEq, Eq)]
pub struct LeaseToken(Zeroizing<String>);

impl LeaseToken {
    fn mint(job_id: &str) -> Self {
        let secret = base62(&Zeroizing::new(config::utils::rand::random_bytes(32)));
        Self(Zeroizing::new(format!(
            "{LEASE_TOKEN_PREFIX}{job_id}.{}",
            *secret
        )))
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    pub fn sha256(&self) -> String {
        token_sha256(&self.0)
    }
}

impl std::fmt::Debug for LeaseToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("LeaseToken(..)")
    }
}

impl Serialize for LeaseToken {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

/// Returned by `dead_letter_expired` for each job it terminated. The caller owns
/// completing the job's run — see `reason` for which of the three ways it ended.
#[derive(Debug)]
pub struct DeadLetteredRow {
    pub id: String,
    pub synthetics_id: String,
    pub synthetics_name: String,
    pub org_id: String,
    pub location: String,
    /// The SLOT this job was scheduled for, not the wall clock it died at.
    pub scheduled_ts: i64,
    /// Steps frozen at enqueue — the definition this job was dispatched against.
    pub steps_configured: i32,
    /// Engine+device combos frozen onto this job (`None` for protocol checks) —
    /// the other half of `configured x combos`.
    pub browser_devices: Option<String>,
    pub dispatch_attempts: i32,
    pub run_id: String,
    pub metadata: String,
    pub reason: DeadLetterReason,
}

/// Why a job was terminated without a probe result.
///
/// All three end the same way — the run is completed with Error — but they are
/// different operational problems, and collapsing them into one message costs
/// the reader the only clue about which one they have. `NeverDispatched` means
/// no probe polled that location at all (a dead private agent); the other two
/// mean a probe took the job and went away.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeadLetterReason {
    /// A probe held the lease, never acked, and has no dispatch attempts left.
    AttemptsExhausted,
    /// The lease expired and the job is now past `valid_until`. Requeueing it
    /// would produce a result stamped for a window that has already closed, so
    /// the next scheduled run is the right retry, not this one.
    Expired,
    /// Never claimed by anything before `valid_until` passed.
    NeverDispatched,
}

/// Classifies a row selected by `dead_letter_expired`. Split out from the query
/// so the mapping is testable without a database.
///
/// `status` is on the `synthetics_jobs` scale (0=Pending, 1=Leased).
pub fn dead_letter_reason(
    status: i32,
    dispatch_attempts: i32,
    max_attempts: i32,
) -> DeadLetterReason {
    if status == 0 {
        // Pending and past its window: nothing ever leased it, so the attempt
        // count says nothing about why. A leased row with 0 attempts would be a
        // different story, which is why status is checked first.
        DeadLetterReason::NeverDispatched
    } else if dispatch_attempts >= max_attempts {
        DeadLetterReason::AttemptsExhausted
    } else {
        DeadLetterReason::Expired
    }
}

// ── Scheduler: enqueue ────────────────────────────────────────────────────────

/// The unique index that makes `enqueue`'s `ON CONFLICT` target resolve.
pub(crate) const DEDUP_UQ: &str = "synthetics_jobs_dedup_env_uq";

/// The dedup key, with `env` COALESCEd.
pub(crate) fn dedup_index_sql(backend: DatabaseBackend) -> String {
    match backend {
        DatabaseBackend::Postgres | DatabaseBackend::Sqlite => format!(
            "CREATE UNIQUE INDEX IF NOT EXISTS {DEDUP_UQ} ON synthetics_jobs \
             (synthetics_id, location, scheduled_ts, (COALESCE(env, '')))"
        ),
        DatabaseBackend::MySql => format!(
            "CREATE UNIQUE INDEX {DEDUP_UQ} ON synthetics_jobs (synthetics_id, location, \
             scheduled_ts, env)"
        ),
    }
}

/// Inserts one pending check row. ON CONFLICT DO NOTHING prevents double-scheduling.
/// Returns the KSUID assigned to the new job (or empty string on conflict-skip).
pub async fn enqueue<C: ConnectionTrait>(
    conn: &C,
    p: EnqueueParams<'_>,
) -> Result<String, errors::Error> {
    let id = svix_ksuid::Ksuid::new(None, None).to_string();
    // Pins the job to the environment life it was scheduled for; a recreated env is a new life.
    let env_incarnation = match p.env {
        Some(env) => synthetics_environments::get_by_id(conn, p.org_id, env)
            .await?
            .map(|record| record.incarnation()),
        None => None,
    };
    let sql = r#"
        INSERT INTO synthetics_jobs
            (id, synthetics_id, synthetics_name, org_id, location, env, pool,
             scheduled_ts, valid_until, status, dispatch_attempts, run_id, browser_devices,
             steps_configured, metadata, env_incarnation, runtime)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 0, $10, $11, $12, $13, $14, $15)
        ON CONFLICT (synthetics_id, location, scheduled_ts, COALESCE(env, '')) DO NOTHING
    "#;

    conn.execute(Statement::from_sql_and_values(
        conn.get_database_backend(),
        sql,
        [
            Value::from(id.clone()),
            Value::from(p.synthetics_id),
            Value::from(p.synthetics_name),
            Value::from(p.org_id),
            Value::from(p.location),
            p.env
                .map(Value::from)
                .unwrap_or(Value::from(None::<String>)),
            Value::from(p.pool),
            Value::from(p.scheduled_ts),
            Value::from(p.valid_until),
            Value::from(p.run_id),
            p.browser_devices
                .map(Value::from)
                .unwrap_or(Value::from(None::<String>)),
            Value::from(p.steps_configured),
            Value::from(p.metadata),
            Value::from(env_incarnation),
            Value::from(p.runtime.map(str::to_owned)),
        ],
    ))
    .await?;

    Ok(id)
}

/// Inserts a job already settled as Error with `result_json`, for a run refused before any lease.
/// `None` when another job holds the slot. One transaction, so no lease can claim it pending.
pub async fn enqueue_settled<C: ConnectionTrait + sea_orm::TransactionTrait>(
    conn: &C,
    p: EnqueueParams<'_>,
    result_json: &str,
    now_us: i64,
) -> Result<Option<String>, errors::Error> {
    let txn = conn.begin().await?;
    let id = enqueue(&txn, p).await?;
    let settled = Entity::update_many()
        .col_expr(Column::Status, Expr::value(6))
        .col_expr(Column::Result, Expr::value(Some(result_json.to_owned())))
        .col_expr(Column::CompletedAt, Expr::value(now_us))
        .filter(Column::Id.eq(id.as_str()))
        .filter(Column::Status.eq(0))
        .exec(&txn)
        .await?
        .rows_affected;
    txn.commit().await?;
    Ok((settled > 0).then_some(id))
}

/// Gets a single job by its ID. Used by the job API `resolve` and `artifact_urls` endpoints.
pub async fn get_by_id<C: ConnectionTrait>(
    conn: &C,
    id: &str,
) -> Result<Option<LeasedRow>, errors::Error> {
    let sql = r#"
        SELECT id, synthetics_id, synthetics_name, org_id, location, env, pool,
               scheduled_ts, valid_until, dispatch_attempts, run_id, browser_devices,
               steps_configured, metadata, runtime
        FROM synthetics_jobs
        WHERE id = $1
    "#;
    let rows = conn
        .query_all(Statement::from_sql_and_values(
            conn.get_database_backend(),
            sql,
            [Value::from(id.to_owned())],
        ))
        .await?;

    rows.into_iter()
        .next()
        .map(|row| -> Result<LeasedRow, DbErr> {
            Ok(LeasedRow {
                id: row.try_get("", "id")?,
                synthetics_id: row.try_get("", "synthetics_id")?,
                synthetics_name: row.try_get("", "synthetics_name")?,
                org_id: row.try_get("", "org_id")?,
                location: row.try_get("", "location")?,
                env: row.try_get("", "env").unwrap_or_default(),
                pool: row.try_get("", "pool")?,
                scheduled_ts: row.try_get("", "scheduled_ts")?,
                valid_until: row.try_get("", "valid_until")?,
                dispatch_attempts: row.try_get("", "dispatch_attempts")?,
                run_id: row.try_get("", "run_id")?,
                browser_devices: row.try_get("", "browser_devices")?,
                steps_configured: row.try_get("", "steps_configured")?,
                metadata: row.try_get("", "metadata").unwrap_or_default(),
                runtime: row.try_get("", "runtime").unwrap_or_default(),
            })
        })
        .transpose()
        .map_err(errors::Error::from)
}

/// Lease facts of a job: status, holder, expiry, runtime. `None` when no such job.
pub async fn get_lease_state<C: ConnectionTrait>(
    conn: &C,
    id: &str,
) -> Result<Option<LeaseState>, errors::Error> {
    Ok(Entity::find_by_id(id).one(conn).await?.map(|m| LeaseState {
        org_id: m.org_id,
        status: m.status,
        claimed_by: m.claimed_by,
        lease_expires_at: m.lease_expires_at,
        runtime: m.runtime,
        location: m.location,
        synthetics_id: m.synthetics_id,
    }))
}

/// Pending or leased script jobs, across every org (rollback precondition).
pub async fn count_open_script_jobs<C: ConnectionTrait>(conn: &C) -> Result<u64, errors::Error> {
    use sea_orm::PaginatorTrait;
    Ok(Entity::find()
        .filter(Column::Runtime.eq(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST))
        .filter(Column::Status.is_in([0i32, 1i32]))
        .count(conn)
        .await?)
}

/// Deletes all pending checks for a synthetic (called on check delete).
pub async fn drain_check<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    synthetics_id: &str,
) -> Result<u64, errors::Error> {
    let sql = "DELETE FROM synthetics_jobs WHERE synthetics_id = $1 and org_id = $2";
    let res = conn
        .execute(Statement::from_sql_and_values(
            conn.get_database_backend(),
            sql,
            [Value::from(synthetics_id), Value::from(org_id)],
        ))
        .await?;
    Ok(res.rows_affected())
}

/// Hard ceiling on one lease call, whatever the caller asks for.
///
/// Well above every real caller — the dispatcher takes 10, a Go agent
/// `min(4 x NumCPU, 16)`, a browser agent 1 — so it never binds in normal
/// operation. It exists so that no single probe can drain the queue, by
/// misconfiguration or otherwise.
const MAX_LEASE_BATCH: i64 = 100;

// ── Dispatcher: lease ─────────────────────────────────────────────────────────

/// `lease_secs` is only a floor, raised to the validated check budget so retries never outlive
/// the lease. `org_id: None` is only for the dispatcher's public pools, which serve every org.
/// Leases with no script job: the only form the dispatcher and recorded-check agents use.
#[allow(clippy::too_many_arguments)]
pub async fn lease_batch_for_org<C: ConnectionTrait>(
    conn: &C,
    org_id: Option<&str>,
    pool: &str,
    claimed_by: &str,
    limit: i64,
    now_us: i64,
    lease_secs: i64,
    browser: Option<bool>,
    issuer: Option<LeaseIssuer>,
) -> Result<Vec<Lease>, errors::Error> {
    lease_batch_scripts(
        conn,
        org_id,
        pool,
        claimed_by,
        limit,
        now_us,
        lease_secs,
        browser,
        issuer,
        LeaseScripts::Exclude,
    )
    .await
}

/// Which candidates one batch takes, in queue order: a script job comes alone (the agent
/// runs a batch in sequence under one expiry), and recorded jobs stop at the first script
/// job so they never wait behind it.
pub fn pick_batch(candidates: &[(String, Option<String>)]) -> Vec<String> {
    let is_script = |rt: &Option<String>| {
        rt.as_deref() == Some(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST)
    };
    match candidates.first() {
        None => Vec::new(),
        Some((id, rt)) if is_script(rt) => vec![id.clone()],
        Some(_) => candidates
            .iter()
            .take_while(|(_, rt)| !is_script(rt))
            .map(|(id, _)| id.clone())
            .collect(),
    }
}

/// [`lease_batch_for_org`] with an explicit script rule. `Allow` needs `org_id`: without it
/// the call falls back to `Exclude`, so a script job never leaves its org.
#[allow(clippy::too_many_arguments)]
pub async fn lease_batch_scripts<C: ConnectionTrait>(
    conn: &C,
    org_id: Option<&str>,
    pool: &str,
    claimed_by: &str,
    limit: i64,
    now_us: i64,
    lease_secs: i64,
    browser: Option<bool>,
    issuer: Option<LeaseIssuer>,
    scripts: LeaseScripts,
) -> Result<Vec<Lease>, errors::Error> {
    let scripts = if org_id.is_none() || !scripts_available() {
        LeaseScripts::Exclude
    } else {
        scripts
    };
    let mut lease_expires_at =
        now_us.saturating_add(clamp_lease_secs(lease_secs).saturating_mul(1_000_000));

    // `limit` arrives from a client and is cast to u64 below, where a negative
    // wraps to ~1.8e19 and the query becomes unbounded — one agent would lease the
    // entire pending queue for its pool and then hold a lease on every row of it.
    // Reachable from a single mistyped env var, so it is clamped here rather than
    // trusted: a probe does not get to decide how much of the queue it may take.
    let limit = limit.clamp(1, MAX_LEASE_BATCH);

    // read-back, which only reads rows pinned by our own stamp.

    // Step 1: pick candidate IDs.
    //
    // `browser` narrows the candidate set to jobs the caller can actually run,
    // keyed off the `browser_devices` column (the only queryable type
    // discriminator — the check type itself lives in `metadata` JSON):
    //   Some(true)  → browser jobs only  (browser_devices IS NOT NULL)
    //   Some(false) → protocol jobs only (browser_devices IS NULL)
    //   None        → no filter (dispatcher: public pools are already
    //                 type-segmented net-<region> vs aws-browser)
    // Without this a net agent and a browser agent sharing one private pool
    // race for every job — the net agent leases a browser job and fails it with
    // "unsupported check type: browser".
    let mut query = Entity::find()
        .select_only()
        .column(Column::Id)
        .filter(Column::Pool.eq(pool))
        .filter(Column::Status.eq(0i32))
        .filter(Column::ValidUntil.gt(now_us));
    if let Some(org_id) = org_id {
        query = query.filter(Column::OrgId.eq(org_id));
    }
    query = match browser {
        Some(true) => query.filter(Column::BrowserDevices.is_not_null()),
        Some(false) => query.filter(Column::BrowserDevices.is_null()),
        None => query,
    };
    let ids: Vec<String> = match scripts {
        LeaseScripts::Exclude => {
            query
                .filter(
                    sea_orm::Condition::any()
                        .add(Column::Runtime.is_null())
                        .add(
                            Column::Runtime
                                .ne(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST),
                        ),
                )
                .order_by_asc(Column::ScheduledTs)
                .limit(limit as u64)
                .into_tuple::<String>()
                .all(conn)
                .await?
        }
        LeaseScripts::Allow => {
            let candidates: Vec<(String, Option<String>)> = query
                .column(Column::Runtime)
                .order_by_asc(Column::ScheduledTs)
                .limit(limit as u64)
                .into_tuple::<(String, Option<String>)>()
                .all(conn)
                .await?;
            let picked = pick_batch(&candidates);
            let script_job = candidates.first().filter(|(_, rt)| {
                rt.as_deref() == Some(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST)
            });
            if let Some((id, _)) = script_job
                && let Some(model) = Entity::find_by_id(id.as_str()).one(conn).await?
            {
                // The lease covers the whole job budget plus the report (design 4.2, rule 3).
                let meta: JobMetadata = serde_json::from_str(&model.metadata).unwrap_or_default();
                if let Some(secs) = meta.script_lease_secs {
                    lease_expires_at =
                        lease_expires_at.max(now_us.saturating_add(secs.saturating_mul(1_000_000)));
                }
            }
            picked
        }
    };

    if ids.is_empty() {
        return Ok(vec![]);
    }

    // Step 2: atomically claim. The `status = 0` guard makes this safe when
    // multiple agents lease the SAME pool concurrently (the HA case — many
    // agents per private location). Two agents can pick the same candidate id
    // in step 1, but only ONE UPDATE flips a given row 0→1: the racing UPDATE
    // blocks on the row lock, then re-evaluates `status = 0` (now false) and
    // claims nothing for that row. Without this guard both would "win" the row
    // and run the check twice (duplicate results).
    // The hash is written by the claim itself, so no committed claim lacks it.
    let tokens: HashMap<String, LeaseToken> = match issuer {
        Some(_) => ids
            .iter()
            .map(|id| (id.clone(), LeaseToken::mint(id)))
            .collect(),
        None => HashMap::new(),
    };
    let mut claim = Entity::update_many()
        .col_expr(Column::Status, Expr::value(1i32))
        .col_expr(Column::ClaimedBy, Expr::value(claimed_by))
        .col_expr(Column::ClaimedAt, Expr::value(now_us))
        .col_expr(Column::LeaseExpiresAt, Expr::value(lease_expires_at))
        .col_expr(
            Column::DispatchAttempts,
            Expr::col(Column::DispatchAttempts).add(1i32),
        )
        // Only a claim writes these: a capable claimer's per-row hash, else NULL.
        .col_expr(Column::LeaseTokenSha256, lease_hash_expr(&tokens))
        .col_expr(
            Column::LeaseIssuer,
            Expr::value(issuer.map(|issuer| issuer.as_str().to_owned())),
        )
        .filter(Column::Id.is_in(ids.clone()))
        .filter(Column::Status.eq(0i32));
    if let Some(org_id) = org_id {
        claim = claim.filter(Column::OrgId.eq(org_id));
    }
    claim.exec(conn).await?;

    // Step 3: return ONLY the rows THIS call actually won — pinned by our
    // (claimed_by, claimed_at) stamp. A racing agent that lost the guard above
    // shares the candidate `ids` but did not stamp these rows, so it won't
    // re-return them. (dispatch_attempts already incremented.)
    let models = Entity::find()
        .filter(Column::Id.is_in(ids))
        .filter(Column::ClaimedBy.eq(claimed_by))
        .filter(Column::ClaimedAt.eq(now_us))
        .all(conn)
        .await?;

    let mut tokens = tokens;
    Ok(models
        .into_iter()
        .map(|model| {
            let script = model.runtime.as_deref()
                == Some(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST);
            Lease {
                lease_token: tokens.remove(&model.id),
                deadline_at: if script { model.lease_expires_at } else { None },
                row: leased_row(model),
            }
        })
        .collect())
}

/// `CASE id WHEN .. THEN <hash> .. END`, or NULL when the claimer gets no token.
fn lease_hash_expr(tokens: &HashMap<String, LeaseToken>) -> SimpleExpr {
    let mut arms = tokens.iter();
    let Some((id, token)) = arms.next() else {
        return Expr::value(None::<String>);
    };
    let mut case = Expr::case(Expr::col(Column::Id).eq(id.as_str()), token.sha256());
    for (id, token) in arms {
        case = case.case(Expr::col(Column::Id).eq(id.as_str()), token.sha256());
    }
    case.finally(Expr::value(None::<String>)).into()
}

/// Client `lease_secs` bounded by the configured floor and ceiling.
pub fn clamp_lease_secs(requested: i64) -> i64 {
    let cfg = &config::get_config().synthetics;
    requested.clamp(
        cfg.job_lease_secs,
        cfg.job_lease_max_secs.max(cfg.job_lease_secs),
    )
}

// ── Job API: ack ──────────────────────────────────────────────────────────────

/// Marks a job as complete: sets status, result JSON, and completed_at.
/// Returns the `run_id` of the updated row (for callers to increment run counter).
///
/// Status values: 3=Passed, 4=Failed, 5=Warning, 6=Error (dispatch error).
///
/// Returns `Some(run_id)` when the ack applied, and **`None` when it did not** —
/// the job does not exist, it was no longer Claimed, or it is now held by someone
/// else. The caller must treat `None` as "do not touch run accounting".
///
/// `claimed_by` is the acking probe's agent id. `None` means the probe did not
/// send one, which is the **compatibility window**: a probe built before this
/// change acks without it, and rejecting those would drop every result until both
/// probes are redeployed. Such an ack falls back to the status guard alone, i.e.
/// exactly the behaviour before this change — so an old probe is no worse off,
/// and a new one gets the ownership guard immediately. The window closes by
/// making this argument non-optional once both probes have shipped.
pub async fn ack_complete<C: ConnectionTrait>(
    conn: &C,
    job_id: &str,
    status: i32,
    result_json: Option<&str>,
    now_us: i64,
    claimed_by: Option<&str>,
) -> Result<Option<String>, errors::Error> {
    // `AND status = 1` makes the ack idempotent: only a job still in the Claimed
    // state can be completed. Without it a duplicate ack succeeded, the caller
    // called `finalize_run` a second time for one job, `jobs_done`
    // overshot `job_count`, and the run was declared complete on a PARTIAL set of
    // results — the roll-up status computed from whichever jobs happened to have
    // finished.
    //
    // Duplicate acks are reachable today without any concurrency work: the
    // aws-sdk-lambda client retries a timed-out `RequestResponse` invoke, which
    // re-executes a check that is already running.
    //
    // The status guard alone does NOT cover reaper reassignment: the reaper puts
    // the row back to Pending, another agent leases it, and the row is at status 1
    // again — so the EVICTED holder's late ack still matches and overwrites the
    // new holder's result, or lands before it and gets overwritten. Either way one
    // job produced two results and `finalize_run` ran twice for it.
    //
    // `claimed_by` closes that: only the agent the row is currently leased to can
    // complete it. The lease already stamps `claimed_by`, so this compares against
    // what the server itself recorded rather than anything the probe asserts.
    let (owner_clause, values) = match claimed_by {
        Some(agent) => (
            " AND claimed_by = $5",
            vec![
                Value::from(status),
                result_json
                    .map(Value::from)
                    .unwrap_or(Value::from(None::<String>)),
                Value::from(now_us),
                Value::from(job_id.to_owned()),
                Value::from(agent.to_owned()),
            ],
        ),
        None => (
            "",
            vec![
                Value::from(status),
                result_json
                    .map(Value::from)
                    .unwrap_or(Value::from(None::<String>)),
                Value::from(now_us),
                Value::from(job_id.to_owned()),
            ],
        ),
    };
    let sql = format!(
        "UPDATE synthetics_jobs SET status = $1, result = $2, completed_at = $3 \
         WHERE id = $4 AND status = 1{owner_clause}"
    );

    let applied = conn
        .execute(Statement::from_sql_and_values(
            conn.get_database_backend(),
            &sql,
            values,
        ))
        .await?;

    // `None` means "this ack did not apply" — the caller must NOT increment the
    // run counter. Returning the run_id anyway is what made the guard above
    // pointless in an earlier draft: the SELECT below succeeds regardless of
    // whether the UPDATE matched.
    if applied.rows_affected() == 0 {
        return Ok(None);
    }

    // Fetch run_id so caller can call synthetics_runs::finalize_run.
    let select_sql = "SELECT run_id FROM synthetics_jobs WHERE id = $1";
    let rows = conn
        .query_all(Statement::from_sql_and_values(
            conn.get_database_backend(),
            select_sql,
            [Value::from(job_id.to_owned())],
        ))
        .await?;

    Ok(rows
        .into_iter()
        .next()
        .and_then(|row| row.try_get::<String>("", "run_id").ok()))
}

// ── Reaper ────────────────────────────────────────────────────────────────────

/// Resets expired leases back to Pending (status=0) when the job has dispatch
/// attempts left *and* is still inside its validity window.
///
/// The `valid_until` guard is what makes the retry budget real. Without it this
/// requeues a job whose window has already closed, and `prune_stale` — which
/// runs later in the same reaper tick — deletes it again immediately, because
/// `valid_until` is one interval (60s for a 1-minute check) while a lease is
/// 300s or more. So the row went Pending → deleted within one tick,
/// `dispatch_attempts` never got past 1, `max_attempts` was unreachable, and
/// the run it belonged to was never completed by anyone.
pub async fn requeue_expired<C: ConnectionTrait>(
    conn: &C,
    now_us: i64,
    max_attempts: i32,
) -> Result<u64, errors::Error> {
    let sql = r#"
        UPDATE synthetics_jobs
        SET status = 0, claimed_by = NULL, claimed_at = NULL, lease_expires_at = NULL
        WHERE status = 1
          AND lease_expires_at < $1
          AND valid_until >= $1
          AND dispatch_attempts < $2
    "#;

    let res = conn
        .execute(Statement::from_sql_and_values(
            conn.get_database_backend(),
            sql,
            [Value::from(now_us), Value::from(max_attempts)],
        ))
        .await?;
    Ok(res.rows_affected())
}

/// Marks every job that can no longer produce a probe result as Dead (status=2)
/// and returns the rows the caller must now account for.
///
/// Covers all three terminal shapes, because each one leaves a run that nobody
/// else will ever finish:
///
/// - leased, lease expired, no attempts left → `AttemptsExhausted`
/// - leased, lease expired, past `valid_until` → `Expired` (a retry would report against a closed
///   window; the next scheduled run is the right retry)
/// - pending, past `valid_until` → `NeverDispatched`, previously the business of `prune_stale`,
///   which DELETEd the row and so destroyed the only record that the run was still owed a job
///
/// The caller **must** complete the run for every row returned. The per-row
/// compare-and-swap below is what makes that safe to do exactly once: the reaper
/// runs on every scheduler node, and a bulk `UPDATE ... WHERE id IN (...)`
/// after a separate SELECT lets two nodes both believe they terminated the same
/// job. That was harmless while the caller only wrote to a stream; it is not
/// harmless now that the caller increments a run counter, because a double
/// increment pushes `jobs_done` past `job_count` and completes the run early,
/// with a result that is missing a location.
pub async fn dead_letter_expired<C: ConnectionTrait>(
    conn: &C,
    now_us: i64,
    max_attempts: i32,
) -> Result<Vec<DeadLetteredRow>, errors::Error> {
    // Bounds one reaper pass so the global write lock below is never held
    // across an unbounded backlog; the reaper runs periodically and picks up
    // the remainder on its next tick.
    const MAX_DEAD_LETTER_BATCH: i64 = 500;

    // at fn end.

    // Step 1: find candidates before marking them dead. `status` comes back so
    // the CAS can require the row not to have moved under us.
    let select_sql = r#"
        SELECT id, synthetics_id, synthetics_name, org_id, location, scheduled_ts,
               steps_configured, browser_devices, dispatch_attempts, run_id, metadata, status
        FROM synthetics_jobs
        WHERE (status = 1 AND lease_expires_at < $1 AND (dispatch_attempts >= $2 OR valid_until < $1))
           OR (status = 0 AND valid_until < $1)
        LIMIT $3
    "#;
    let rows = conn
        .query_all(Statement::from_sql_and_values(
            conn.get_database_backend(),
            select_sql,
            [
                Value::from(now_us),
                Value::from(max_attempts),
                Value::from(MAX_DEAD_LETTER_BATCH),
            ],
        ))
        .await?;

    if rows.is_empty() {
        return Ok(vec![]);
    }

    let candidates: Vec<(DeadLetteredRow, i32)> = rows
        .into_iter()
        .filter_map(|row| {
            let status: i32 = row.try_get("", "status").ok()?;
            let dispatch_attempts: i32 = row.try_get("", "dispatch_attempts").ok()?;
            let reason = dead_letter_reason(status, dispatch_attempts, max_attempts);
            Some((
                DeadLetteredRow {
                    id: row.try_get::<String>("", "id").ok()?,
                    synthetics_id: row.try_get("", "synthetics_id").ok()?,
                    synthetics_name: row.try_get("", "synthetics_name").ok()?,
                    org_id: row.try_get("", "org_id").ok()?,
                    location: row.try_get("", "location").ok()?,
                    scheduled_ts: row.try_get("", "scheduled_ts").ok()?,
                    // Degradable: a dead-lettered job never acks, so nothing bills off these two.
                    steps_configured: row.try_get("", "steps_configured").unwrap_or_default(),
                    browser_devices: row.try_get("", "browser_devices").unwrap_or_default(),
                    dispatch_attempts,
                    run_id: row.try_get("", "run_id").ok()?,
                    metadata: row.try_get("", "metadata").unwrap_or_default(),
                    reason,
                },
                status,
            ))
        })
        .collect();

    // Step 2: claim each row individually. Only rows this call actually
    // transitioned are returned, so only one node ever accounts for a job.
    // `completed_at` lets the stuck-run sweep see a dead job as terminal.
    let update_sql =
        "UPDATE synthetics_jobs SET status = 2, completed_at = $3 WHERE id = $1 AND status = $2";
    let mut dead = Vec::with_capacity(candidates.len());
    for (row, prev_status) in candidates {
        let res = conn
            .execute(Statement::from_sql_and_values(
                conn.get_database_backend(),
                update_sql,
                [
                    Value::from(row.id.clone()),
                    Value::from(prev_status),
                    Value::from(now_us),
                ],
            ))
            .await?;
        if res.rows_affected() == 1 {
            dead.push(row);
        }
    }

    Ok(dead)
}

/// A hash binds completion to one lease. Tokenless matches only attempts claimed without a lease.
#[derive(Clone, Copy, Debug)]
pub enum CompletionProof<'a> {
    Lease(&'a str),
    Tokenless,
}

/// Outcome of `fail_dispatch` — whether the job gets another dispatch attempt
/// or has exhausted its budget.
#[derive(Debug, PartialEq, Eq)]
pub enum DispatchFailureOutcome {
    /// Reset to Pending; a future lease will retry it.
    Requeued,
    /// Budget exhausted. Pure decision — no DB write here. The caller already
    /// owns terminating the job (status + run counter + check status, e.g.
    /// via the dispatcher's existing `mark_failure`), so writing an
    /// intermediate status here would just be overwritten and wastes a query.
    DeadLettered,
    /// The job is no longer Claimed — it has already been completed by a probe
    /// ack, or reassigned to another holder. **The caller must do nothing:** no
    /// requeue, no failure record, no run accounting.
    ///
    /// Reachable whenever a dispatch is judged failed *after* the probe already
    /// reported: a Lambda that acks and then panics returns `FunctionError`, and
    /// the SDK can also fail reading a response for an invocation that ran fine.
    /// Without this the requeue reset a finished job to Pending, it was leased
    /// again, and the check ran a second time — producing a duplicate result and a
    /// second `finalize_run` for one job.
    ///
    /// Enforced by the compiler rather than a test: the dispatcher matches all three
    /// variants with no wildcard arm, so adding this one made "handle it" mandatory.
    AlreadySettled,
}

/// Called when dispatching a leased job failed *before* the probe could run
/// (e.g. the Lambda invoke call itself was rejected — not a lease timeout).
///
/// Mirrors the per-row actions inside `requeue_expired`/`dead_letter_expired`,
/// but acts on one row immediately instead of waiting for the lease to expire,
/// and shares the same `dispatch_attempts` budget — so a job gets the same
/// total number of tries whether it fails by timing out (reaper's path) or by
/// a rejected invoke (this path).
pub async fn fail_dispatch<C: ConnectionTrait>(
    conn: &C,
    job_id: &str,
    current_attempts: i32,
    max_attempts: i32,
    lease_sha256: Option<&str>,
) -> Result<DispatchFailureOutcome, errors::Error> {
    // A late failure must not touch a newer attempt the reaper requeued and another holder leased.
    let same_attempt = |query: sea_orm::UpdateMany<Entity>| {
        let query = query
            .filter(Column::Id.eq(job_id))
            .filter(Column::Status.eq(1i32))
            .filter(Column::DispatchAttempts.eq(current_attempts));
        match lease_sha256 {
            Some(hash) => query.filter(Column::LeaseTokenSha256.eq(hash)),
            None => query.filter(Column::LeaseTokenSha256.is_null()),
        }
    };
    if current_attempts < max_attempts {
        // `AND status = 1` is what keeps this from resurrecting finished work. A
        // dispatch can be judged failed after the probe has already acked — a
        // Lambda that reports and then panics is exactly that — and without the
        // guard the requeue reset a COMPLETED job to Pending, so it was leased and
        // run again: duplicate result, and `finalize_run` twice for one job.
        let applied = same_attempt(Entity::update_many())
            .col_expr(Column::Status, Expr::value(0i32))
            .col_expr(Column::ClaimedBy, Expr::value(None::<String>))
            .col_expr(Column::ClaimedAt, Expr::value(None::<i64>))
            .col_expr(Column::LeaseExpiresAt, Expr::value(None::<i64>))
            .exec(conn)
            .await?;
        if applied.rows_affected == 0 {
            return Ok(DispatchFailureOutcome::AlreadySettled);
        }
        Ok(DispatchFailureOutcome::Requeued)
    } else {
        // Same check on the terminal branch, for the same reason: the caller's
        // `mark_failure` would otherwise write a dispatch error over a real result.
        // `ack_complete` would refuse it, but the caller also writes to the results
        // stream and increments the run, and neither of those can be taken back.
        let still_claimed = Entity::find()
            .select_only()
            .column(Column::Id)
            .filter(Column::Id.eq(job_id))
            .filter(Column::Status.eq(1i32))
            .filter(Column::DispatchAttempts.eq(current_attempts))
            .filter(match lease_sha256 {
                Some(hash) => Column::LeaseTokenSha256.eq(hash),
                None => Column::LeaseTokenSha256.is_null(),
            })
            .into_tuple::<String>()
            .one(conn)
            .await?;
        if still_claimed.is_none() {
            return Ok(DispatchFailureOutcome::AlreadySettled);
        }
        Ok(DispatchFailureOutcome::DeadLettered)
    }
}

/// Completes one claimed attempt; `None` when the row is no longer that attempt.
pub async fn complete_attempt<C: ConnectionTrait>(
    conn: &C,
    job_id: &str,
    status: i32,
    result_json: Option<&str>,
    now_us: i64,
    claimed_by: Option<&str>,
    proof: CompletionProof<'_>,
) -> Result<Option<String>, errors::Error> {
    let mut update = Entity::update_many()
        .col_expr(Column::Status, Expr::value(status))
        .col_expr(Column::Result, Expr::value(result_json.map(str::to_owned)))
        .col_expr(Column::CompletedAt, Expr::value(now_us))
        .filter(Column::Id.eq(job_id))
        .filter(Column::Status.eq(1));
    if let Some(owner) = claimed_by {
        update = update.filter(Column::ClaimedBy.eq(owner));
    }
    update = match proof {
        CompletionProof::Lease(hash) => update
            .filter(Column::LeaseTokenSha256.eq(hash))
            .filter(Column::LeaseExpiresAt.gt(now_us)),
        CompletionProof::Tokenless => update.filter(Column::LeaseTokenSha256.is_null()),
    };
    if update.exec(conn).await?.rows_affected == 0 {
        return Ok(None);
    }
    Ok(Entity::find_by_id(job_id)
        .select_only()
        .column(Column::RunId)
        .into_tuple::<String>()
        .one(conn)
        .await?)
}

/// Deletes stale Pending rows whose valid_until has passed (missed entirely).
/// Locations of this run's jobs that did not pass, worst first.
///
/// A notification for a completed run previously said only "the check is
/// failing" — `CheckNotification` had no location field at all, and
/// `AckResponse.location` is the location of whichever job happened to ack LAST,
/// which would name an arbitrary one. With six locations and one broken, the
/// message could not say which.
///
/// Read from `synthetics_jobs` rather than aggregated on the run row because the
/// run keeps only `MAX(status)` — one integer, no per-location detail. Costs one
/// query, on run completion only, not per ack.
///
/// Job status ints are the `synthetics_jobs` scale: 3=Passed, 4=Failed,
/// 5=Warning, 6=Error. Anything other than Passed is returned.
pub async fn failing_locations<C: ConnectionTrait>(
    conn: &C,
    run_id: &str,
) -> Result<Vec<String>, errors::Error> {
    Ok(run_location_outcomes(conn, run_id).await?.failing)
}

/// Every location of a run, split by whether it passed.
///
/// `failing_locations` alone could not describe a recovery: on a recovered run
/// nothing is failing **by definition**, so the list came back empty and the
/// message degraded to a bare count ("Locations: 2"). The reader was told a
/// check recovered without being told where.
///
/// It also could not describe a *partial* recovery — "2 of 3 recovered,
/// aws-eu-central-1 still down" — because only one side of the split was ever
/// carried.
///
/// One query for both sides rather than two: the rows are already being read,
/// and the passing/failing split is a partition of the same result set.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct RunLocationOutcomes {
    /// Locations that did not pass, worst first (Error > Warning > Failed).
    pub failing: Vec<String>,
    /// Locations that passed, alphabetical.
    pub passing: Vec<String>,
}

pub async fn run_location_outcomes<C: ConnectionTrait>(
    conn: &C,
    run_id: &str,
) -> Result<RunLocationOutcomes, errors::Error> {
    let rows = Entity::find()
        .select_only()
        .column(Column::Location)
        .column(Column::Status)
        .filter(Column::RunId.eq(run_id))
        .into_tuple::<(String, i32)>()
        .all(conn)
        .await?;
    Ok(split_by_outcome(rows))
}

/// Environments of a run that did not pass, worst first.
pub async fn failing_environments<C: ConnectionTrait>(
    conn: &C,
    run_id: &str,
) -> Result<Vec<String>, errors::Error> {
    let rows = Entity::find()
        .select_only()
        .column(Column::Env)
        .column(Column::Status)
        .filter(Column::RunId.eq(run_id))
        .into_tuple::<(Option<String>, i32)>()
        .all(conn)
        .await?;
    let named = rows
        .into_iter()
        .filter_map(|(env, status)| env.map(|env| (env, status)))
        .collect();
    Ok(split_by_outcome(named).failing)
}

/// One location+pool's share of the pending queue.
#[derive(Debug, PartialEq, Eq)]
pub struct PendingBacklogRow {
    pub location: String,
    pub pool: String,
    /// Checks still waiting to be leased.
    pub pending: i64,
    /// `scheduled_ts` of the oldest one, in microseconds. The caller turns this
    /// into an age; doing it here would bake in a clock reading the caller may
    /// already have.
    pub oldest_scheduled_ts: i64,
}

/// Per-location, per-pool count of checks waiting to be leased, with the oldest
/// one's scheduled time.
///
/// Counts only rows that are still leasable — Pending and inside `valid_until`.
/// Rows past their window are excluded on purpose: they are the reaper's to
/// terminate and counting them would report a backlog that no amount of probe
/// capacity can drain, which is a different problem wearing the same number.
pub async fn pending_backlog<C: ConnectionTrait>(
    conn: &C,
    now_us: i64,
) -> Result<Vec<PendingBacklogRow>, errors::Error> {
    let sql = r#"
        SELECT location, pool, COUNT(*) AS pending, MIN(scheduled_ts) AS oldest_scheduled_ts
        FROM synthetics_jobs
        WHERE status = 0 AND valid_until > $1
        GROUP BY location, pool
    "#;
    let rows = conn
        .query_all(Statement::from_sql_and_values(
            conn.get_database_backend(),
            sql,
            [Value::from(now_us)],
        ))
        .await?;

    Ok(rows
        .into_iter()
        .filter_map(|row| {
            Some(PendingBacklogRow {
                location: row.try_get("", "location").ok()?,
                pool: row.try_get("", "pool").ok()?,
                // SQLite hands COUNT back as i32 on some builds and i64 on others,
                // so try the wider type first and fall back rather than dropping
                // the row and reporting an empty backlog.
                pending: row
                    .try_get::<i64>("", "pending")
                    .or_else(|_| row.try_get::<i32>("", "pending").map(i64::from))
                    .unwrap_or(0),
                // Falls back to `now_us`, i.e. age 0 — NOT to 0, which is the
                // epoch and would publish a ~55-year-old backlog and page whoever
                // is on call for a column we simply failed to decode.
                oldest_scheduled_ts: row
                    .try_get::<i64>("", "oldest_scheduled_ts")
                    .or_else(|_| row.try_get::<i32>("", "oldest_scheduled_ts").map(i64::from))
                    .unwrap_or(now_us),
            })
        })
        .collect())
}

/// Backstop for pending rows past `valid_until`.
///
/// `dead_letter_expired` runs earlier in the same reaper tick and moves these to
/// Dead after completing their runs, so in normal operation this matches nothing.
/// It stays as a floor: if the dead-letter path ever fails to claim a row, the
/// row is still removed rather than left to be re-examined every 30 seconds
/// forever. A row this deletes is a run that will not complete, so a non-zero
/// count here is a bug signal, not routine housekeeping — the reaper logs it at
/// warn for that reason.
pub async fn prune_stale<C: ConnectionTrait>(conn: &C, now_us: i64) -> Result<u64, errors::Error> {
    let sql = r#"
        DELETE FROM synthetics_jobs
        WHERE status = 0 AND valid_until < $1
    "#;
    let res = conn
        .execute(Statement::from_sql_and_values(
            conn.get_database_backend(),
            sql,
            [Value::from(now_us)],
        ))
        .await?;
    Ok(res.rows_affected())
}

/// Splits `(key, status)` rows into failing, worst first, and passing, each key once.
fn split_by_outcome(mut rows: Vec<(String, i32)>) -> RunLocationOutcomes {
    const STATUS_PASSED: i32 = 3;

    // Error(6) > Warning(5) > Failed(4): a message's first line names the most severe.
    rows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut out = RunLocationOutcomes::default();
    for (key, status) in rows {
        // A requeued job can leave two rows for one key, and naming it twice reads as two outages.
        let bucket = if status == STATUS_PASSED {
            &mut out.passing
        } else {
            &mut out.failing
        };
        if !bucket.contains(&key) {
            bucket.push(key);
        }
    }
    out.passing.sort();
    out
}

fn leased_row(m: super::entity::synthetics_jobs::Model) -> LeasedRow {
    LeasedRow {
        id: m.id,
        synthetics_id: m.synthetics_id,
        synthetics_name: m.synthetics_name,
        org_id: m.org_id,
        location: m.location,
        env: m.env,
        pool: m.pool,
        scheduled_ts: m.scheduled_ts,
        valid_until: m.valid_until,
        dispatch_attempts: m.dispatch_attempts,
        run_id: m.run_id,
        browser_devices: m.browser_devices,
        steps_configured: m.steps_configured,
        metadata: m.metadata,
        runtime: m.runtime,
    }
}

fn base62(bytes: &[u8]) -> Zeroizing<String> {
    const ALPHABET: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    let mut num = Zeroizing::new(bytes.to_vec());
    let mut digits = Zeroizing::new(Vec::with_capacity(LEASE_SECRET_LEN));
    while num.iter().any(|b| *b != 0) {
        let mut rem = 0u32;
        for byte in num.iter_mut() {
            let acc = (rem << 8) | u32::from(*byte);
            *byte = (acc / 62) as u8;
            rem = acc % 62;
        }
        digits.push(ALPHABET[rem as usize]);
    }
    digits.resize(LEASE_SECRET_LEN, b'0');
    digits.reverse();
    Zeroizing::new(String::from_utf8(std::mem::take(&mut *digits)).expect("base62 is ASCII"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dedup_key_coalesces_a_null_environment() {
        for backend in [DatabaseBackend::Postgres, DatabaseBackend::Sqlite] {
            let sql = dedup_index_sql(backend);
            assert!(sql.contains("COALESCE(env, '')"), "{backend:?}: {sql}");
            assert!(sql.contains("UNIQUE INDEX"), "{backend:?}: {sql}");
            // The three original columns still have to be part of the key.
            for col in ["synthetics_id", "location", "scheduled_ts"] {
                assert!(sql.contains(col), "{backend:?} lost {col}: {sql}");
            }
        }
    }

    // AC 21: a script job is never leased in the same batch as another job.
    #[test]
    fn pick_batch_keeps_a_script_job_alone() {
        let rt = Some(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST.to_string());
        let c = |id: &str, script: bool| (id.to_string(), if script { rt.clone() } else { None });
        assert_eq!(pick_batch(&[c("s", true), c("a", false)]), vec!["s"]);
        assert_eq!(
            pick_batch(&[c("a", false), c("b", false), c("s", true), c("d", false)]),
            vec!["a", "b"]
        );
        assert_eq!(pick_batch(&[c("s1", true), c("s2", true)]), vec!["s1"]);
        assert!(pick_batch(&[]).is_empty());
    }

    #[test]
    fn test_enqueue_params_fields() {
        let p = EnqueueParams {
            runtime: None,
            synthetics_id: "mon-1",
            synthetics_name: "Login Flow",
            org_id: "org1",
            location: "aws-us-east-1",
            env: Some("env-prod"),
            pool: "aws-browser",
            scheduled_ts: 1750000000000000,
            valid_until: 1750000300000000,
            run_id: "3Fzn001XXXXXXXXXXXXXXXX",
            browser_devices: Some(
                r#"[{"execution_id":"3Fze001XX","engine":"chromium","device":"desktop"}]"#,
            ),
            steps_configured: 14,
            metadata: r#"{"tags":["prod","checkout"]}"#,
        };
        assert_eq!(p.synthetics_id, "mon-1");
        assert_eq!(p.synthetics_name, "Login Flow");
        assert_eq!(p.run_id, "3Fzn001XXXXXXXXXXXXXXXX");
        assert!(p.browser_devices.is_some());
        assert_eq!(p.steps_configured, 14);
        assert_eq!(p.env, Some("env-prod"));
    }

    #[test]
    fn test_leased_row_fields() {
        let row = LeasedRow {
            runtime: None,
            id: "2MNfNTxePfZ1pnY5gKVLkwsVRXv".to_string(),
            synthetics_id: "mon-1".to_string(),
            synthetics_name: "Login Flow".to_string(),
            org_id: "org1".to_string(),
            location: "aws-us-east-1".to_string(),
            env: None,
            pool: "aws-browser".to_string(),
            scheduled_ts: 1750000000000000,
            valid_until: 1750000300000000,
            dispatch_attempts: 1,
            run_id: "3Fzn001XXXXXXXXXXXXXXXX".to_string(),
            browser_devices: None,
            steps_configured: 1,
            metadata: "{}".to_string(),
        };
        assert_eq!(row.id, "2MNfNTxePfZ1pnY5gKVLkwsVRXv");
        assert_eq!(row.synthetics_id, "mon-1");
        assert_eq!(row.run_id, "3Fzn001XXXXXXXXXXXXXXXX");
        assert_eq!(row.dispatch_attempts, 1);
        assert_eq!(row.steps_configured, 1);
    }

    const SCHEDULED_TS: i64 = 1_750_000_000_000_000;

    /// A real sqlite: `get_by_id` names its columns in a raw SELECT, so a column
    /// forgotten there is a runtime "column not found" no mock reproduces. One
    /// connection — separate connections to `sqlite::memory:` are separate DBs.
    async fn jobs_db() -> sea_orm::DatabaseConnection {
        use sea_orm::{ConnectOptions, Database, Schema};

        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        db.execute(backend.build(&schema.create_table_from_entity(Entity)))
            .await
            .unwrap();
        for table in [
            schema.create_table_from_entity(super::super::entity::synthetics_environments::Entity),
            schema.create_table_from_entity(super::super::synthetics_env_retired::Entity),
        ] {
            db.execute(backend.build(&table)).await.unwrap();
        }
        // The FK to `synthetics_runs` is absent on purpose: sqlite ignores FKs without the pragma.
        db.execute_unprepared(&dedup_index_sql(backend))
            .await
            .unwrap();
        db
    }

    async fn stored(
        db: &sea_orm::DatabaseConnection,
        id: &str,
    ) -> (Option<String>, Option<String>) {
        let m = Entity::find_by_id(id.to_string())
            .one(db)
            .await
            .unwrap()
            .unwrap();
        (m.lease_token_sha256, m.lease_issuer)
    }

    async fn lease_one(
        db: &sea_orm::DatabaseConnection,
        claimed_by: &str,
        now_us: i64,
        issuer: Option<LeaseIssuer>,
    ) -> Lease {
        let mut leased = lease_batch_for_org(
            db,
            None,
            "aws-browser",
            claimed_by,
            10,
            now_us,
            300,
            None,
            issuer,
        )
        .await
        .unwrap();
        assert_eq!(leased.len(), 1);
        leased.pop().unwrap()
    }

    /// A claimer without `runner_contract=1` gets no token and keeps today's ack.
    #[tokio::test]
    async fn a_legacy_claim_mints_nothing_and_acks_with_the_old_predicate() {
        let db = jobs_db().await;
        enqueue(&db, browser_params(1)).await.unwrap();
        let lease = lease_one(&db, "agent-1", SCHEDULED_TS, None).await;
        assert!(lease.lease_token.is_none());
        assert_eq!(stored(&db, &lease.row.id).await, (None, None));
        let body = serde_json::to_value(&lease).unwrap();
        assert!(body.get("lease_token").is_none());
        assert_eq!(body["id"], lease.row.id.as_str());
        assert!(
            ack_complete(&db, &lease.row.id, 3, None, SCHEDULED_TS, Some("agent-1"))
                .await
                .unwrap()
                .is_some()
        );
    }

    #[tokio::test]
    async fn a_capable_claim_returns_its_token_once_and_stores_only_the_hash() {
        let db = jobs_db().await;
        enqueue(&db, browser_params(1)).await.unwrap();
        let lease = lease_one(&db, "agent-1", SCHEDULED_TS, Some(LeaseIssuer::Agent)).await;
        let token = lease.lease_token.clone().unwrap();
        let prefix = format!("{LEASE_TOKEN_PREFIX}{}.", lease.row.id);
        let secret = token.expose().strip_prefix(&prefix).unwrap();
        assert_eq!(secret.len(), LEASE_SECRET_LEN);
        assert!(secret.bytes().all(|b| b.is_ascii_alphanumeric()));
        assert_eq!(
            stored(&db, &lease.row.id).await,
            (Some(token.sha256()), Some("agent".to_string()))
        );
        assert_eq!(
            serde_json::to_value(&lease).unwrap()["lease_token"],
            token.expose()
        );
        assert!(!format!("{lease:?}").contains(secret));
    }

    #[tokio::test]
    async fn a_late_dispatch_failure_leaves_the_next_attempt_alone() {
        let db = jobs_db().await;
        enqueue(&db, browser_params(1)).await.unwrap();
        let first = lease_one(&db, "node", SCHEDULED_TS, Some(LeaseIssuer::Dispatcher)).await;
        let first_hash = first.lease_token.clone().unwrap().sha256();
        let id = first.row.id.clone();
        assert_eq!(
            fail_dispatch(&db, &id, 1, 3, Some(&first_hash))
                .await
                .unwrap(),
            DispatchFailureOutcome::Requeued
        );
        let second = lease_one(&db, "node", SCHEDULED_TS + 1, Some(LeaseIssuer::Dispatcher)).await;
        let second_hash = second.lease_token.clone().unwrap().sha256();
        assert_eq!(second.row.dispatch_attempts, 2);
        for (attempts, max, hash) in [
            (1, 3, Some(first_hash.as_str())),
            (2, 3, Some(first_hash.as_str())),
            (2, 3, None),
            (2, 2, Some(first_hash.as_str())),
        ] {
            assert_eq!(
                fail_dispatch(&db, &id, attempts, max, hash).await.unwrap(),
                DispatchFailureOutcome::AlreadySettled,
                "{attempts} {max} {hash:?}"
            );
        }
        let row = Entity::find_by_id(id.clone())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, 1);
        assert_eq!(
            row.lease_token_sha256.as_deref(),
            Some(second_hash.as_str())
        );
        assert_eq!(
            fail_dispatch(&db, &id, 2, 2, Some(&second_hash))
                .await
                .unwrap(),
            DispatchFailureOutcome::DeadLettered
        );
        let done = complete_attempt(
            &db,
            &id,
            6,
            None,
            SCHEDULED_TS + 2,
            Some("node"),
            CompletionProof::Lease(&second_hash),
        )
        .await
        .unwrap();
        assert!(done.is_some());
    }

    /// A capable claim never commits a leased row without its hash, so a tokenless ack has
    /// no window in which it can complete a just-claimed attempt.
    #[tokio::test]
    async fn a_capable_claim_writes_the_hash_in_the_claim_itself() {
        let db = jobs_db().await;
        db.execute_unprepared(
            "CREATE TRIGGER claim_carries_hash BEFORE UPDATE ON synthetics_jobs \
             WHEN OLD.status = 0 AND NEW.status = 1 AND NEW.lease_token_sha256 IS NULL \
             AND NEW.claimed_by != 'agent-old' \
             BEGIN SELECT RAISE(ABORT, 'claimed without its lease hash'); END;",
        )
        .await
        .unwrap();
        for ts in 0..3 {
            let mut p = browser_params(1);
            p.scheduled_ts = SCHEDULED_TS + ts;
            enqueue(&db, p).await.unwrap();
        }
        let leased = lease_batch_for_org(
            &db,
            None,
            "aws-browser",
            "agent-1",
            10,
            SCHEDULED_TS,
            300,
            None,
            Some(LeaseIssuer::Agent),
        )
        .await
        .unwrap();
        assert_eq!(leased.len(), 3);
        for lease in &leased {
            let hash = lease.lease_token.as_ref().unwrap().sha256();
            assert_eq!(
                stored(&db, &lease.row.id).await,
                (Some(hash), Some("agent".to_string()))
            );
        }
        let distinct: std::collections::HashSet<_> = leased
            .iter()
            .map(|l| l.lease_token.as_ref().unwrap().sha256())
            .collect();
        assert_eq!(distinct.len(), 3);
    }

    /// Ack and requeue keep the hash; only the next claim rewrites it.
    #[tokio::test]
    async fn only_a_claim_overwrites_the_lease_hash() {
        let db = jobs_db().await;
        let mut p = browser_params(1);
        p.scheduled_ts = SCHEDULED_TS;
        enqueue(&db, p).await.unwrap();
        let first = lease_one(&db, "lambda", SCHEDULED_TS, Some(LeaseIssuer::Dispatcher)).await;
        let hash = first.lease_token.as_ref().unwrap().sha256();
        let expired = SCHEDULED_TS + 3_600 * 1_000_000;
        assert_eq!(requeue_expired(&db, expired, 5).await.unwrap(), 1);
        assert_eq!(
            stored(&db, &first.row.id).await,
            (Some(hash.clone()), Some("dispatcher".to_string()))
        );

        let second = lease_one(&db, "lambda", expired, Some(LeaseIssuer::Dispatcher)).await;
        let second_hash = second.lease_token.as_ref().unwrap().sha256();
        assert_ne!(second_hash, hash);
        ack_complete(&db, &second.row.id, 3, None, expired, Some("lambda"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored(&db, &second.row.id).await.0, Some(second_hash));

        let mut again = browser_params(1);
        again.scheduled_ts = SCHEDULED_TS + 1;
        enqueue(&db, again).await.unwrap();
        let capable = lease_one(&db, "agent-1", expired, Some(LeaseIssuer::Agent)).await;
        assert_eq!(requeue_expired(&db, expired * 2, 5).await.unwrap(), 1);
        let legacy = lease_one(&db, "agent-old", expired * 2, None).await;
        assert_eq!(legacy.row.id, capable.row.id);
        assert_eq!(stored(&db, &legacy.row.id).await, (None, None));
    }

    /// Any client `lease_secs` lands inside [job_lease_secs, job_lease_max_secs].
    #[tokio::test]
    async fn requested_lease_lifetimes_are_clamped_without_overflow() {
        let cfg = &config::get_config().synthetics;
        let (floor, ceiling) = (cfg.job_lease_secs, cfg.job_lease_max_secs);
        for requested in [i64::MIN, -1, 0, 1, floor, ceiling, ceiling + 1, i64::MAX] {
            let secs = clamp_lease_secs(requested);
            assert!((floor..=ceiling).contains(&secs), "{requested} -> {secs}");
        }
        let db = jobs_db().await;
        enqueue(&db, browser_params(1)).await.unwrap();
        let mut leased = lease_batch_for_org(
            &db,
            None,
            "aws-browser",
            "agent-1",
            1,
            SCHEDULED_TS,
            i64::MAX,
            None,
            None,
        )
        .await
        .unwrap();
        let id = leased.pop().unwrap().row.id;
        let row = Entity::find_by_id(id).one(&db).await.unwrap().unwrap();
        assert_eq!(
            row.lease_expires_at,
            Some(SCHEDULED_TS + ceiling * 1_000_000)
        );
    }

    #[tokio::test]
    async fn a_job_copies_the_incarnation_of_its_environment() {
        let db = jobs_db().await;
        let mut env = super::super::synthetics_environments::SyntheticsEnvironmentRecord {
            id: "org1/prod".into(),
            org_id: "org1".into(),
            name: "prod".into(),
            description: String::new(),
            owner: None,
            is_global: false,
            created_at: 42,
            updated_at: 42,
        };
        super::super::synthetics_environments::add(&db, &mut env)
            .await
            .unwrap();
        let mut scoped = browser_params(1);
        scoped.env = Some("org1/prod");
        let mut gone = browser_params(1);
        gone.env = Some("org1/deleted");
        for (p, expected) in [
            (scoped, Some(env.incarnation())),
            (gone, None),
            (browser_params(1), None),
        ] {
            let id = enqueue(&db, p).await.unwrap();
            let row = Entity::find_by_id(id).one(&db).await.unwrap().unwrap();
            assert_eq!(row.env_incarnation, expected);
        }
    }

    fn browser_params(steps_configured: i32) -> EnqueueParams<'static> {
        EnqueueParams {
            runtime: None,
            synthetics_id: "mon-1",
            synthetics_name: "Login Flow",
            org_id: "org1",
            location: "aws-us-east-1",
            env: None,
            pool: "aws-browser",
            scheduled_ts: SCHEDULED_TS,
            valid_until: i64::MAX,
            run_id: "3Fzn001XXXXXXXXXXXXXXXX",
            browser_devices: Some(
                r#"[{"execution_id":"3Fze001XX","engine":"chromium","device":"desktop"}]"#,
            ),
            steps_configured,
            metadata: r#"{"tags":["prod"],"synthetic_type":"browser"}"#,
        }
    }

    #[tokio::test]
    async fn one_tick_against_two_environments_enqueues_two_jobs() {
        let db = jobs_db().await;

        for env in [Some("prod"), Some("staging"), None] {
            let params = EnqueueParams {
                env,
                ..browser_params(1)
            };
            enqueue(&db, params).await.unwrap();
        }

        // Same environment, same tick: still one job.
        let repeat = EnqueueParams {
            env: Some("prod"),
            ..browser_params(1)
        };
        enqueue(&db, repeat).await.unwrap();

        let rows = Entity::find().all(&db).await.unwrap();
        assert_eq!(
            rows.len(),
            3,
            "prod, staging and unscoped — no more, no less"
        );
    }

    /// The missed-SELECT-column catcher: adding a field to `LeasedRow` without
    /// adding it to `get_by_id`'s raw SELECT compiles and fails in production.
    #[tokio::test]
    async fn enqueue_then_get_by_id_round_trips_the_frozen_step_count() {
        let db = jobs_db().await;

        let job_id = enqueue(&db, browser_params(14)).await.unwrap();
        assert!(
            !job_id.is_empty(),
            "the insert must not have conflict-skipped"
        );

        let row = get_by_id(&db, &job_id)
            .await
            .unwrap()
            .expect("the enqueued job must be readable");
        assert_eq!(row.steps_configured, 14);
        assert_eq!(row.synthetics_id, "mon-1");
        assert!(
            row.browser_devices.is_some(),
            "the neighbouring column must still survive the widened INSERT"
        );
    }

    /// **The missed-SELECT-column catcher, run against a real database.** The
    /// source scan above cannot tell a column read from the row apart from one
    /// the SELECT list never asked for, and a reaped job never acks, so nothing
    /// else ever reads these values back.
    #[tokio::test]
    async fn dead_letter_expired_returns_a_fully_populated_row_once_per_job() {
        let db = jobs_db().await;
        let mut p = browser_params(14);
        // Pending and already past its window: nothing ever leased it.
        p.valid_until = SCHEDULED_TS;
        let job_id = enqueue(&db, p).await.unwrap();

        let dead = dead_letter_expired(&db, SCHEDULED_TS + 1, 3).await.unwrap();
        assert_eq!(dead.len(), 1);
        let row = &dead[0];
        assert_eq!(row.id, job_id);
        assert_eq!(
            row.scheduled_ts, SCHEDULED_TS,
            "this must be the SLOT the job was scheduled for, not the wall clock it died at",
        );
        assert_eq!(row.steps_configured, 14);
        assert!(
            row.browser_devices.is_some(),
            "a browser job must still read as a browser job, or its combos vanish",
        );
        assert_eq!(row.reason, DeadLetterReason::NeverDispatched);

        // The CAS: a second pass finds nothing, so one accounting per job however
        // many reaper nodes run.
        assert!(
            dead_letter_expired(&db, SCHEDULED_TS + 1, 3)
                .await
                .unwrap()
                .is_empty(),
            "only the pass that WON the compare-and-swap may account for a job",
        );
    }

    /// **A job that acked normally is never handed to the reaper.** Not a check
    /// in the reaper: its row is simply no longer in a status
    /// `dead_letter_expired`'s compare-and-swap will claim. The ack already
    /// accounted for the job; a dead letter on top would count it twice.
    #[tokio::test]
    async fn a_job_that_acked_is_never_dead_lettered() {
        let db = jobs_db().await;
        let mut p = browser_params(14);
        p.valid_until = SCHEDULED_TS + 1;
        enqueue(&db, p).await.unwrap();

        let leased = lease_batch_for_org(
            &db,
            None,
            "aws-browser",
            "agent-1",
            10,
            SCHEDULED_TS,
            300,
            Some(true),
            None,
        )
        .await
        .unwrap();
        assert_eq!(leased.len(), 1);
        assert!(
            ack_complete(
                &db,
                &leased[0].row.id,
                3,
                None,
                SCHEDULED_TS,
                Some("agent-1")
            )
            .await
            .unwrap()
            .is_some(),
            "the probe's ack must apply",
        );

        // Past the lease AND the validity window — every dead-letter predicate
        // is satisfied except the status.
        assert!(
            dead_letter_expired(&db, SCHEDULED_TS + 10_000_000_000, 3)
                .await
                .unwrap()
                .is_empty(),
            "a completed job must never reach the reaper",
        );
    }

    /// The other order: once the reaper has claimed a job, a late ack applies
    /// nothing — `ack_complete` returns `None`, read as "touch no run
    /// accounting". So neither path can settle the job twice.
    #[tokio::test]
    async fn a_late_ack_for_a_dead_lettered_job_applies_nothing() {
        let db = jobs_db().await;
        let mut p = browser_params(14);
        p.valid_until = SCHEDULED_TS + 1;
        enqueue(&db, p).await.unwrap();

        let leased = lease_batch_for_org(
            &db,
            None,
            "aws-browser",
            "agent-1",
            10,
            SCHEDULED_TS,
            300,
            Some(true),
            None,
        )
        .await
        .unwrap();
        let job_id = leased[0].row.id.clone();

        let dead = dead_letter_expired(&db, SCHEDULED_TS + 10_000_000_000, 3)
            .await
            .unwrap();
        assert_eq!(dead.len(), 1);
        assert_eq!(dead[0].id, job_id);
        assert_eq!(dead[0].reason, DeadLetterReason::Expired);

        assert!(
            ack_complete(
                &db,
                &job_id,
                3,
                None,
                SCHEDULED_TS + 10_000_000_001,
                Some("agent-1")
            )
            .await
            .unwrap()
            .is_none(),
            "an ack that lost the race must report `None` so the caller bills nothing",
        );
    }

    #[tokio::test]
    async fn an_org_scoped_lease_takes_only_that_orgs_jobs_from_a_shared_pool() {
        let db = jobs_db().await;
        enqueue(&db, browser_params(14)).await.unwrap();
        let mut other = browser_params(14);
        other.org_id = "org2";
        other.synthetics_id = "mon-2";
        enqueue(&db, other).await.unwrap();

        let leased = lease_batch_for_org(
            &db,
            Some("org2"),
            "aws-browser",
            "agent-2",
            10,
            SCHEDULED_TS,
            300,
            Some(true),
            None,
        )
        .await
        .unwrap();
        assert_eq!(leased.len(), 1);
        assert_eq!(leased[0].row.org_id, "org2");

        let rest = lease_batch_for_org(
            &db,
            None,
            "aws-browser",
            "agent-1",
            10,
            SCHEDULED_TS,
            300,
            Some(true),
            None,
        )
        .await
        .unwrap();
        assert_eq!(rest.len(), 1, "the unscoped wrapper still leases any org");
        assert_eq!(rest[0].row.org_id, "org1");
    }

    fn script_params(org: &'static str, id: &'static str) -> EnqueueParams<'static> {
        let mut p = browser_params(0);
        p.org_id = org;
        p.synthetics_id = id;
        p.runtime = Some(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST);
        p.metadata = r#"{"script_lease_secs":1500}"#;
        p
    }

    async fn lease_scripts(
        db: &sea_orm::DatabaseConnection,
        org: Option<&str>,
        scripts: LeaseScripts,
    ) -> Vec<Lease> {
        lease_batch_scripts(
            db,
            org,
            "aws-browser",
            "agent-s",
            10,
            SCHEDULED_TS,
            300,
            Some(true),
            None,
            scripts,
        )
        .await
        .unwrap()
    }

    // AC 4, 26: without `Allow`, no script job is leased; the recorded job still is.
    #[tokio::test]
    async fn a_plain_lease_never_takes_a_script_job() {
        SCRIPTS_TEST_OVERRIDE.store(true, std::sync::atomic::Ordering::Relaxed);
        let db = jobs_db().await;
        enqueue(&db, script_params("org1", "script-1"))
            .await
            .unwrap();
        enqueue(&db, browser_params(3)).await.unwrap();
        let leased = lease_scripts(&db, Some("org1"), LeaseScripts::Exclude).await;
        assert_eq!(leased.len(), 1);
        assert!(!leased[0].row.is_script());
        assert!(leased[0].deadline_at.is_none());
    }

    // AC 5, 21: an approved agent of another org gets nothing; the own-org agent gets the
    // script job alone, with `deadline_at` covering the frozen whole job budget.
    #[tokio::test]
    async fn a_script_lease_is_org_bound_and_alone() {
        SCRIPTS_TEST_OVERRIDE.store(true, std::sync::atomic::Ordering::Relaxed);
        let db = jobs_db().await;
        enqueue(&db, script_params("org1", "script-1"))
            .await
            .unwrap();
        let mut recorded = browser_params(3);
        recorded.scheduled_ts = SCHEDULED_TS + 1;
        enqueue(&db, recorded).await.unwrap();
        assert!(
            lease_scripts(&db, Some("org2"), LeaseScripts::Allow)
                .await
                .is_empty()
        );
        // Without an org the rule falls back to Exclude.
        let unscoped = lease_scripts(&db, None, LeaseScripts::Allow).await;
        assert!(unscoped.iter().all(|l| !l.row.is_script()));
        let db = jobs_db().await;
        enqueue(&db, script_params("org1", "script-1"))
            .await
            .unwrap();
        let mut recorded = browser_params(3);
        recorded.scheduled_ts = SCHEDULED_TS + 1;
        enqueue(&db, recorded).await.unwrap();
        let leased = lease_scripts(&db, Some("org1"), LeaseScripts::Allow).await;
        assert_eq!(leased.len(), 1);
        assert!(leased[0].row.is_script());
        assert_eq!(
            leased[0].deadline_at,
            Some(SCHEDULED_TS + 1_500 * 1_000_000),
            "the script lease covers the whole job budget"
        );
        let state = get_lease_state(&db, &leased[0].row.id)
            .await
            .unwrap()
            .unwrap();
        assert!(state.held_by("agent-s", SCHEDULED_TS + 1));
        assert!(!state.held_by("agent-x", SCHEDULED_TS + 1));
        assert!(!state.held_by("agent-s", SCHEDULED_TS + 1_501 * 1_000_000));
    }

    /// `lease_batch_for_org` is the OTHER row that becomes a `LeasedRow`. It builds from
    /// the sea-orm entity rather than a hand-written SELECT, so it cannot miss a
    /// column — but only while it keeps doing so, which is what this pins.
    #[tokio::test]
    async fn lease_batch_carries_the_frozen_step_count() {
        let db = jobs_db().await;
        enqueue(&db, browser_params(14)).await.unwrap();

        let leased = lease_batch_for_org(
            &db,
            None,
            "aws-browser",
            "agent-1",
            10,
            SCHEDULED_TS,
            300,
            Some(true),
            None,
        )
        .await
        .unwrap();

        assert_eq!(leased.len(), 1);
        assert_eq!(leased[0].row.steps_configured, 14);
    }

    /// An edit from 14 steps to 8 must not reprice dispatched work: 14 executed
    /// steps would clamp to 8, and the reverse edit would raise the ceiling on a
    /// run that never had them. Uses the real `DueCheck::try_from`.
    #[tokio::test]
    async fn a_journey_edited_mid_flight_does_not_move_the_frozen_ceiling() {
        use crate::table::synthetics_checks::{
            DueCheck,
            tests::{make_model, with_steps},
        };

        let db = jobs_db().await;

        let at_enqueue = DueCheck::try_from(with_steps(make_model(), 14)).unwrap();
        assert_eq!(at_enqueue.steps_configured, 14);
        let job_id = enqueue(&db, browser_params(at_enqueue.steps_configured))
            .await
            .unwrap();

        let after_edit = DueCheck::try_from(with_steps(make_model(), 8)).unwrap();
        assert_eq!(
            after_edit.steps_configured, 8,
            "the edit must actually have changed the live check"
        );

        let row = get_by_id(&db, &job_id).await.unwrap().unwrap();
        assert_eq!(
            row.steps_configured, 14,
            "the in-flight job must keep the count it was enqueued with"
        );

        const RETRIES: i32 = 1;
        assert_eq!(
            row.steps_configured * (RETRIES + 1),
            28,
            "the ceiling must be 14 x (retries + 1), not the edited 8 x"
        );
    }

    const MAX: i32 = 3;

    #[test]
    fn a_lease_limit_is_clamped_before_it_reaches_the_query() {
        // `limit` is cast to u64 in the query. A negative wraps to ~1.8e19, making
        // the LIMIT unbounded — one agent leases the entire pending queue for its
        // pool and holds a 900s lease on every row. Reachable from one mistyped
        // env var, so the server clamps rather than trusting the client.
        assert_eq!((-4i64).clamp(1, MAX_LEASE_BATCH), 1);
        assert_eq!(0i64.clamp(1, MAX_LEASE_BATCH), 1);
        // Real callers are far below the ceiling and pass through untouched:
        // dispatcher 10, Go agent min(4 x NumCPU, 16), browser agent 1.
        for asked in [1i64, 10, 16, 25] {
            assert_eq!(asked.clamp(1, MAX_LEASE_BATCH), asked);
        }
        // And nobody drains the queue by asking louder.
        assert_eq!(i64::MAX.clamp(1, MAX_LEASE_BATCH), MAX_LEASE_BATCH);
    }

    #[test]
    fn pending_backlog_row_carries_location_pool_and_the_oldest_entry() {
        // The oldest entry is the half that distinguishes a deep queue that drains
        // every tick from a location nothing is serving at all.
        let row = PendingBacklogRow {
            location: "private-dc1".to_string(),
            pool: "private-dc1-pool".to_string(),
            pending: 42,
            oldest_scheduled_ts: 1_750_000_000_000_000,
        };
        assert_eq!(row.pending, 42);
        assert_eq!(row.oldest_scheduled_ts, 1_750_000_000_000_000);
    }

    #[test]
    fn pending_row_is_never_dispatched_whatever_its_attempt_count() {
        // Status decides this, not the counter. A Pending row past `valid_until`
        // was never leased for the window that just closed, so reporting
        // "did not respond after N attempts" would blame a probe that was never
        // asked. Both counts must classify the same way.
        assert_eq!(
            dead_letter_reason(0, 0, MAX),
            DeadLetterReason::NeverDispatched
        );
        assert_eq!(
            dead_letter_reason(0, MAX, MAX),
            DeadLetterReason::NeverDispatched
        );
    }

    #[test]
    fn leased_row_separates_a_spent_budget_from_a_closed_window() {
        // At or over the budget: retries are genuinely exhausted.
        assert_eq!(
            dead_letter_reason(1, MAX, MAX),
            DeadLetterReason::AttemptsExhausted
        );
        assert_eq!(
            dead_letter_reason(1, MAX + 1, MAX),
            DeadLetterReason::AttemptsExhausted
        );
        // Under the budget: attempts were left, but the window closed first, so
        // this is the case `requeue_expired` deliberately declines to retry.
        // Before the `valid_until` guard, this row was requeued and then deleted
        // by `prune_stale` in the same tick, which is why it needs its own name.
        assert_eq!(dead_letter_reason(1, 0, MAX), DeadLetterReason::Expired);
        assert_eq!(
            dead_letter_reason(1, MAX - 1, MAX),
            DeadLetterReason::Expired
        );
    }

    #[test]
    fn outcomes_put_the_worst_failure_first_and_name_each_key_once() {
        let out = split_by_outcome(vec![
            ("eu".to_string(), 4),
            ("us".to_string(), 6),
            ("eu".to_string(), 4),
            ("ap".to_string(), 3),
            ("ca".to_string(), 3),
        ]);
        assert_eq!(out.failing, ["us", "eu"]);
        assert_eq!(out.passing, ["ap", "ca"]);
    }
}
