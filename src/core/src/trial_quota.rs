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

//! Trial Quota Service — in-memory quota counters with DB persistence.
//!
//! Free tier: every org gets a lifetime free grant **per pool**.
//! Pay-as-you-go: when free credits are exhausted, AI usage continues only
//! when billing supports metered overage and every required billing
//! organization has explicitly enabled the cumulative AI Credits setting.
//!
//! ## Pools
//!
//! [`TrialQuotaPool::AiCredits`] and the three synthetics step pools are
//! independent: every counter, limit, DB read and HA message is keyed
//! `(org, pool)`, so spending one grant cannot drain the other, and
//! [`TrialQuotaFeature::pool`] is the only feature-to-pool mapping. No
//! migration — a pool is just a fixed set of `trial_quota_usage.feature` keys.
//!
//! ## Architecture
//!
//! - **AI hot path** (`try_deduct`): one DB transaction checks and spends, so nodes agree.
//! - **In-memory path** (`try_deduct_units`): atomic CAS plus NATS deltas; no production caller.
//! - **DB flush** (`flush_to_db`): background job drains the channel periodically, coalesces
//!   per-org/feature records, and batch-upserts to DB.
//! - **Cluster sync** (`subscribe_ha_queue`): applies other nodes' limit, consent and deltas.

use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock as Lazy, OnceLock,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
    time::Duration,
};

use bytes::Bytes;
use chrono::{Datelike, Timelike, Utc};
use config::{
    cluster::LOCAL_NODE,
    meta::{
        cluster::Node,
        self_reporting::usage::{UsageData, UsageEvent},
        stream::StreamType,
        user::UserRole,
    },
    utils::json,
};
use openobserve_synthetics::pool::StepRemaining;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use utoipa::ToSchema;

/// Per-`(org, pool)` total usage counter, keyed by [`scope`] — one AtomicU64
/// per scope, no cross-key locks. Keyed by scope and not by org: one counter
/// per org made the two pools drain each other.
static ORG_USAGE: Lazy<RwLock<HashMap<String, AtomicU64>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

/// Explicit per-`(org, pool)` limits, keyed by [`scope`]. Missing scopes use the
/// pool's deployment-wide default ([`TrialQuotaPool::default_limit`]).
static ORG_LIMITS: Lazy<RwLock<HashMap<String, u64>>> = Lazy::new(|| RwLock::new(HashMap::new()));

/// Exact per-`(org, feature)` paid-overage authorization. Missing rows are false.
static ORG_PAID_OVERAGE: Lazy<RwLock<HashMap<String, bool>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

/// Bumped by every consent write. Reconciliation compares it across its DB
/// snapshot so a write landing mid-read is kept, not reverted to the older row.
static ORG_PAID_OVERAGE_EPOCH: AtomicU64 = AtomicU64::new(0);

/// Stripe subscription id to its last period-end lookup, failed or not; see [`cached_period_end`].
static SUBSCRIPTION_PERIOD_END: Lazy<RwLock<HashMap<String, PeriodEndLookup>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

/// Bounded channel for deduction records pending DB flush.
/// Capacity is generous to avoid backpressure on the hot path.
static FLUSH_TX: Lazy<mpsc::Sender<FlushRecord>> = Lazy::new(|| {
    let (tx, rx) = mpsc::channel(10_000);
    // Leak the receiver into a static so the flush job can drain it.
    // Safety: this is initialized once and lives for the process lifetime.
    let rx = Box::leak(Box::new(tokio::sync::Mutex::new(rx)));
    // Store the receiver reference
    FLUSH_RX.set(rx).ok();
    tx
});

/// The receiver end, set once during FLUSH_TX initialization.
static FLUSH_RX: OnceLock<&'static tokio::sync::Mutex<mpsc::Receiver<FlushRecord>>> =
    OnceLock::new();

/// Chat turn charges not yet settled or refunded, keyed by `(org_id, turn_id, charge_id)`.
static PENDING_TURN_CHARGES: Lazy<RwLock<HashMap<TurnChargeKey, PendingTurnCharge>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

/// Two requests may carry one turn id, so each charge is told apart by its own id.
static NEXT_TURN_CHARGE: AtomicU64 = AtomicU64::new(1);

/// Dedicated NATS queue for HA sync of quota deductions across nodes.
pub const TRIAL_QUOTA_HA_QUEUE: &str = "trial_quota_ha_queue";

// nodes flush deltas to the DB every few seconds, so the replay only needs the last hour
const TRIAL_QUOTA_HA_QUEUE_MAX_AGE: Duration = Duration::from_secs(3600);

/// Max `updated_at` (micros) from DB rows loaded during init_from_db.
/// NATS messages with timestamp <= this are already reflected in the DB
/// snapshot and must be skipped to avoid double-counting.
static INIT_WATERMARK: AtomicI64 = AtomicI64::new(0);

/// The checkpoints at which quota notification emails are sent.
const QUOTA_CHECKPOINTS: &[u8] = &[80, 90, 95, 100];

// A plan change can re-anchor the period on a node the webhook missed, so even a good end expires.
const PERIOD_END_TTL_SECS: i64 = 3600;

// a failed or already-passed lookup is retried this soon, not on every usage poll
const PERIOD_END_RETRY_SECS: i64 = 300;

const STRIPE_READ_TIMEOUT: Duration = Duration::from_secs(3);

/// A usage record buffered for periodic DB flush. `cost` is signed to match the
/// counters it feeds; only a refund the DB refused passes a negative value.
struct FlushRecord {
    org_id: String,
    feature_key: String,
    cost: i64,
}

/// One Stripe period-end lookup; `end` is `None` when it failed. Times are unix seconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PeriodEndLookup {
    end: Option<i64>,
    fetched_at: i64,
}

/// A free grant per org, and the unit of isolation between features. Every pool is lifetime except
/// [`TrialQuotaPool::SyntheticsStatusProtocol`], which resets each month. Every counter, limit and
/// DB read is keyed per `(org, pool)` via [`scope`]: an org that spends its AI credits must not
/// thereby lose its synthetics budget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TrialQuotaPool {
    /// AI chat, incident analysis and incident re-analysis. The original pool.
    AiCredits,
    /// Browser-check steps — SPEC §6.1. One-time, never resets (E23).
    SyntheticsBrowserSteps,
    /// Protocol-check steps — SPEC §6.1. One-time, never resets (E23). Separate
    /// from the browser grant because a browser step costs ~52x a protocol one,
    /// so a shared pool let the org's mix decide our free-tier cost.
    SyntheticsProtocolSteps,
    /// Protocol steps of checks attached to a status page. The only pool that
    /// resets: its row carries the `YYYYMM` its count belongs to.
    SyntheticsStatusProtocol,
}

impl TrialQuotaPool {
    /// Every variant. A new pool missing here is invisible to every scan built on it.
    pub const ALL_POOLS: &'static [TrialQuotaPool] = &[
        TrialQuotaPool::AiCredits,
        TrialQuotaPool::SyntheticsBrowserSteps,
        TrialQuotaPool::SyntheticsProtocolSteps,
        TrialQuotaPool::SyntheticsStatusProtocol,
    ];

    /// Stable identifier used in the [`scope`] key and on the HA wire.
    pub fn key(&self) -> &'static str {
        match self {
            TrialQuotaPool::AiCredits => "ai_credits",
            TrialQuotaPool::SyntheticsBrowserSteps => "synthetics_browser_steps",
            TrialQuotaPool::SyntheticsProtocolSteps => "synthetics_protocol_steps",
            TrialQuotaPool::SyntheticsStatusProtocol => "synthetics_status_protocol",
        }
    }

    pub fn from_key(key: &str) -> Option<Self> {
        match key {
            "ai_credits" => Some(TrialQuotaPool::AiCredits),
            "synthetics_browser_steps" => Some(TrialQuotaPool::SyntheticsBrowserSteps),
            // Pre-split key. Resolved to PROTOCOL so an existing balance keeps
            // draining the cheap grant rather than handing out free browser steps.
            "synthetics_steps" | "synthetics_protocol_steps" => {
                Some(TrialQuotaPool::SyntheticsProtocolSteps)
            }
            "synthetics_status_protocol" => Some(TrialQuotaPool::SyntheticsStatusProtocol),
            _ => None,
        }
    }

    /// Which pool a `trial_quota_usage.feature` value belongs to. `None` for a
    /// key a NEWER node wrote: guessing would spend one grant on another's usage.
    pub fn from_key_of_feature(feature: &str) -> Option<Self> {
        Self::ALL_POOLS
            .iter()
            .copied()
            .find(|pool| pool.feature_keys().contains(&feature))
    }

    pub fn is_synthetics(self) -> bool {
        matches!(
            self,
            TrialQuotaPool::SyntheticsBrowserSteps
                | TrialQuotaPool::SyntheticsProtocolSteps
                | TrialQuotaPool::SyntheticsStatusProtocol
        )
    }

    /// The one pool whose count belongs to a month rather than to the lifetime of the org.
    pub fn is_monthly(self) -> bool {
        matches!(self, TrialQuotaPool::SyntheticsStatusProtocol)
    }

    /// Every `trial_quota_usage.feature` value that spends from this pool; each
    /// per-pool query uses this set as an `IN` filter. MUST stay in sync with
    /// [`TrialQuotaFeature::pool`] (`every_feature_is_listed_by_its_own_pool`).
    pub fn feature_keys(&self) -> &'static [&'static str] {
        match self {
            TrialQuotaPool::AiCredits => &[
                "ai_chat",
                "new_incident",
                "incident_reanalysis",
                "handoff_summary",
            ],
            TrialQuotaPool::SyntheticsBrowserSteps => &["synthetics_browser_steps"],
            // `synthetics_steps` is the pre-split feature key: existing rows keep
            // counting here, so no migration is needed and no balance is reset.
            TrialQuotaPool::SyntheticsProtocolSteps => {
                &["synthetics_protocol_steps", "synthetics_steps"]
            }
            TrialQuotaPool::SyntheticsStatusProtocol => &["synthetics_status_protocol"],
        }
    }

    /// The row [`set_limit_for_pool`] upserts so that an org with no prior usage
    /// in this pool can still be given an explicit limit.
    fn seed_feature(&self) -> &'static str {
        // `feature_keys` is never empty; the fallback only avoids a panic.
        self.feature_keys().first().copied().unwrap_or("ai_chat")
    }

    /// The deployment-wide default grant for this pool.
    ///
    /// ⚠️ §8.3 / §11 **F4**, UNRESOLVED: this pool is REGION-LOCAL — no
    /// super-cluster handler for `trial_quota_usage`, and the HA queue is local
    /// NATS — so in an N-region super cluster one org holds N independent
    /// grants of this size. Item 2.6 owns the fix; nothing here may assume it.
    pub fn default_limit(&self) -> u64 {
        let cfg = o2_enterprise::enterprise::common::config::get_config();
        match self {
            TrialQuotaPool::AiCredits => cfg.cloud.ai_free_credit_pool,
            TrialQuotaPool::SyntheticsBrowserSteps => cfg.cloud.synthetics_free_browser_step_pool,
            TrialQuotaPool::SyntheticsProtocolSteps => cfg.cloud.synthetics_free_protocol_step_pool,
            TrialQuotaPool::SyntheticsStatusProtocol => cfg.cloud.synthetics_free_status_step_pool,
        }
    }
}

fn scope(org_id: &str, pool: TrialQuotaPool) -> String {
    format!("{}:{org_id}:{}", org_id.len(), pool.key())
}

/// One cumulative consent value per `(org, pool)` — the runtime source of truth.
///
/// The backing `trial_quota_usage` rows exist so the value survives a restart
/// before reconciliation reloads this cache; they are never read individually
/// and never aggregated. Adding a feature key to a pool therefore cannot
/// revoke consent an org has already given.
fn set_cached_paid_overage(org_id: &str, pool: TrialQuotaPool, enabled: bool) {
    // Bumped while the write lock is held: reconciliation re-checks the epoch
    // under the same lock, so releasing it first would let a stale snapshot
    // pass the guard and clobber this write.
    let mut cache = ORG_PAID_OVERAGE.write();
    ORG_PAID_OVERAGE_EPOCH.fetch_add(1, Ordering::Release);
    cache.insert(scope(org_id, pool), enabled);
}

/// The org's cumulative consent for one pool. A missing entry is `false`.
pub fn get_paid_overage_enabled_for_pool(org_id: &str, pool: TrialQuotaPool) -> bool {
    ORG_PAID_OVERAGE
        .read()
        .get(&scope(org_id, pool))
        .copied()
        .unwrap_or(false)
}

/// Fold persisted rows into one cached value per `(org, pool)`.
///
/// Only a pool's PRIMARY feature key seeds the value. Every write fans out
/// transactionally, so the rows agree by construction and a secondary key —
/// `synthetics_steps` being the existing example — never gets a vote.
fn fold_paid_overage<'a>(
    rows: impl IntoIterator<Item = (&'a str, &'a str, bool)>,
) -> HashMap<String, bool> {
    let mut values = HashMap::new();
    for (org_id, feature, enabled) in rows {
        let Some(pool) = TrialQuotaPool::from_key_of_feature(feature) else {
            continue;
        };
        if pool.feature_keys().first() != Some(&feature) {
            continue;
        }
        values.insert(scope(org_id, pool), enabled);
    }
    values
}

/// Trial quota feature variants — extensible for future metered features
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrialQuotaFeature {
    AiChat,
    /// One coding-agent handoff summary of a chat, charged as one chat turn.
    HandoffSummary,
    NewIncident,
    IncidentReAnalysis,
    /// One unit is one EXECUTED browser step, so a 14-step journey over 2 combos costs 28.
    SyntheticsBrowserSteps,
    /// One unit is one EXECUTED protocol step.
    SyntheticsProtocolSteps,
}

impl TrialQuotaFeature {
    /// DB key for this feature (stored in `feature` column)
    pub fn feature_key(&self) -> &'static str {
        match self {
            TrialQuotaFeature::AiChat => "ai_chat",
            TrialQuotaFeature::HandoffSummary => "handoff_summary",
            TrialQuotaFeature::NewIncident => "new_incident",
            TrialQuotaFeature::IncidentReAnalysis => "incident_reanalysis",
            TrialQuotaFeature::SyntheticsBrowserSteps => "synthetics_browser_steps",
            TrialQuotaFeature::SyntheticsProtocolSteps => "synthetics_protocol_steps",
        }
    }

    /// Which one-time grant this feature spends from — SPEC §9 item 2.1.
    pub fn pool(&self) -> TrialQuotaPool {
        match self {
            TrialQuotaFeature::AiChat
            | TrialQuotaFeature::HandoffSummary
            | TrialQuotaFeature::NewIncident
            | TrialQuotaFeature::IncidentReAnalysis => TrialQuotaPool::AiCredits,
            TrialQuotaFeature::SyntheticsBrowserSteps => TrialQuotaPool::SyntheticsBrowserSteps,
            TrialQuotaFeature::SyntheticsProtocolSteps => TrialQuotaPool::SyntheticsProtocolSteps,
        }
    }

    /// Credit cost of ONE unit. Synthetics is fixed at 1 and the caller
    /// multiplies ([`try_deduct_units`]): the §6.1 grant is denominated in
    /// STEPS, so a configurable per-step cost would silently rescale it.
    pub fn cost(&self) -> u64 {
        let cfg = o2_enterprise::enterprise::common::config::get_config();
        match self {
            TrialQuotaFeature::AiChat | TrialQuotaFeature::HandoffSummary => {
                cfg.cloud.ai_credit_cost_chat
            }
            TrialQuotaFeature::NewIncident => cfg.cloud.ai_credit_cost_incident,
            TrialQuotaFeature::IncidentReAnalysis => cfg.cloud.ai_credit_cost_incident_reanalysis,
            TrialQuotaFeature::SyntheticsBrowserSteps
            | TrialQuotaFeature::SyntheticsProtocolSteps => 1,
        }
    }

    /// The feature-breakdown `UsageEvent`, or `None` where this path does not emit one.
    pub fn usage_event(&self) -> Option<UsageEvent> {
        match self {
            TrialQuotaFeature::AiChat => Some(UsageEvent::AiChat),
            TrialQuotaFeature::NewIncident => Some(UsageEvent::NewIncident),
            TrialQuotaFeature::IncidentReAnalysis => Some(UsageEvent::IncidentReAnalysis),
            // Its credit event names `handoff_summary`; a chat count would misattribute it.
            TrialQuotaFeature::HandoffSummary => None,
            // Synthetics emits from `job_api::events_for_ack`, never here.
            TrialQuotaFeature::SyntheticsBrowserSteps
            | TrialQuotaFeature::SyntheticsProtocolSteps => None,
        }
    }
}

impl std::fmt::Display for TrialQuotaFeature {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.feature_key())
    }
}

/// Error returned when free quota is exhausted
#[derive(Debug, Serialize, Deserialize)]
pub struct QuotaExhaustedError {
    pub usage_count: u64,
    pub usage_limit: u64,
}

impl std::fmt::Display for QuotaExhaustedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Free trial quota exhausted ({}/{} used). Subscribe to continue using this feature.",
            self.usage_count, self.usage_limit
        )
    }
}

impl std::error::Error for QuotaExhaustedError {}

/// Get one pool's limit for an organization, falling back to the pool's
/// deployment-wide default. ⚠️ The value is REGION-LOCAL — see
/// [`TrialQuotaPool::default_limit`].
fn get_pool_limit(org_id: &str, pool: TrialQuotaPool) -> u64 {
    let org_limit = ORG_LIMITS.read().get(&scope(org_id, pool)).copied();
    org_limit.unwrap_or_else(|| pool.default_limit())
}

/// Get total usage in one pool for an org (single atomic read).
fn get_pool_used(org_id: &str, pool: TrialQuotaPool) -> u64 {
    let map = ORG_USAGE.read();
    map.get(&scope(org_id, pool))
        .map(|v| v.load(Ordering::Relaxed))
        .unwrap_or(0)
}

/// Ensure the per-`(org, pool)` atomic counter exists.
fn ensure_scope_counter(key: &str) {
    {
        let map = ORG_USAGE.read();
        if map.contains_key(key) {
            return;
        }
    }
    // Use entry() instead of direct insert because another thread may have
    // inserted between us dropping the read lock above and acquiring this write lock.
    let mut map = ORG_USAGE.write();
    map.entry(key.to_string())
        .or_insert_with(|| AtomicU64::new(0));
}

/// Atomically apply a SIGNED delta to one pool's counter, saturating at zero: the
/// only negative delta left is one an older node broadcasts over HA, and wrapping
/// `u64` would leave an org at 18 quintillion units that can never run again.
fn apply_to_pool_counter(org_id: &str, pool: TrialQuotaPool, delta: i64) -> u64 {
    let key = scope(org_id, pool);
    ensure_scope_counter(&key);
    let map = ORG_USAGE.read();
    let Some(counter) = map.get(&key) else {
        return 0;
    };
    loop {
        let current = counter.load(Ordering::Relaxed);
        let next = if delta >= 0 {
            current.saturating_add(delta.unsigned_abs())
        } else {
            current.saturating_sub(delta.unsigned_abs())
        };
        if counter
            .compare_exchange(current, next, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok()
        {
            return next;
        }
    }
}

fn set_cached_limit(org_id: &str, pool: TrialQuotaPool, usage_limit: u64) {
    ORG_LIMITS.write().insert(scope(org_id, pool), usage_limit);
}

/// HA message broadcast to other nodes after a deduction, an adjustment or a
/// limit update.
///
/// Wire-compatible with nodes predating pool scoping: `pool` and `delta` are
/// `#[serde(default)]`, so an OLD `{cost: 50}` reads as `+50` on AI credits —
/// the only senders then — and a NEW message puts the POSITIVE part of `delta`
/// in `cost` so an un-upgraded node still applies deductions. A refund it
/// ignores, staying high until it reloads from the DB: safe direction.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrialQuotaHaMsg {
    pub org_id: String,
    /// The POSITIVE part of `delta`, for nodes that predate `delta`.
    pub cost: u64,
    #[serde(default)]
    pub usage_limit: Option<u64>,
    /// [`TrialQuotaPool::key`]. Absent ⇒ `ai_credits` (see the type doc).
    #[serde(default)]
    pub pool: Option<String>,
    /// The SIGNED movement. Absent or zero ⇒ fall back to `cost`.
    #[serde(default)]
    pub delta: i64,
    /// One cumulative consent value for `pool`. Absent ⇒ consent is unchanged.
    /// An older node without this field simply ignores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paid_overage_enabled: Option<bool>,
    pub source_node: Node,
    /// Microsecond timestamp of when the deduction happened.
    /// Used to skip messages older than the DB snapshot loaded at init.
    pub timestamp: i64,
}

impl TrialQuotaHaMsg {
    /// Which pool this moves: absent means AI credits, unknown means a NEWER node's.
    pub fn resolved_pool(&self) -> Option<TrialQuotaPool> {
        match self.pool.as_deref() {
            None => Some(TrialQuotaPool::AiCredits),
            Some(key) => TrialQuotaPool::from_key(key),
        }
    }

    /// The signed movement, reading `cost` when `delta` is absent.
    pub fn resolved_delta(&self) -> i64 {
        if self.delta != 0 {
            self.delta
        } else {
            i64::try_from(self.cost).unwrap_or(i64::MAX)
        }
    }
}

/// Build the HA message for one signed movement of one pool.
fn ha_msg(
    org_id: &str,
    pool: TrialQuotaPool,
    delta: i64,
    usage_limit: Option<u64>,
) -> TrialQuotaHaMsg {
    TrialQuotaHaMsg {
        org_id: org_id.to_string(),
        cost: u64::try_from(delta.max(0)).unwrap_or(0),
        usage_limit,
        pool: Some(pool.key().to_string()),
        delta,
        paid_overage_enabled: None,
        source_node: LOCAL_NODE.clone(),
        timestamp: config::utils::time::now_micros(),
    }
}

/// Apply one remote HA message to the counters; `None` for a pool this build lacks.
fn apply_ha_msg(msg: &TrialQuotaHaMsg) -> Option<(TrialQuotaPool, u64, u64)> {
    let pool = msg.resolved_pool()?;
    if let Some(usage_limit) = msg.usage_limit {
        set_cached_limit(&msg.org_id, pool, usage_limit);
    }
    if let Some(enabled) = msg.paid_overage_enabled {
        set_cached_paid_overage(&msg.org_id, pool, enabled);
    }
    let old = get_pool_used(&msg.org_id, pool);
    let delta = msg.resolved_delta();
    let new_total = if delta != 0 {
        apply_to_pool_counter(&msg.org_id, pool, delta)
    } else {
        old
    };
    Some((pool, old, new_total))
}

/// Ack even a message this node discards: an un-acked HA delta is redelivered forever.
async fn ack_ha_msg(msg: &infra::queue::Message) {
    if let Err(e) = msg.ack().await {
        log::error!("[TRIAL_QUOTA] Failed to ack HA message: {e}");
    }
}

/// Persist and publish an explicit limit for one of an organization's pools (§6.2). Re-opens an
/// exhausted org immediately and everywhere — DB write, local cache, HA broadcast — with **no
/// restart** (T32/E17).
pub async fn set_limit_for_pool(
    org_id: &str,
    pool: TrialQuotaPool,
    usage_limit: u64,
) -> Result<(), anyhow::Error> {
    let previous_limit = get_pool_limit(org_id, pool);
    let db_limit = i64::try_from(usage_limit)
        .map_err(|_| anyhow::anyhow!("credit limit exceeds the supported maximum"))?;
    infra::table::trial_quota_usage::set_usage_limit_for_org(
        org_id,
        pool.seed_feature(),
        pool.feature_keys(),
        db_limit,
    )
    .await?;
    if usage_limit > previous_limit {
        reset_checkpoint(org_id, pool.feature_keys()).await;
    }
    set_cached_limit(org_id, pool, usage_limit);

    if !LOCAL_NODE.is_single_node()
        && let Err(err) = publish_ha_msg(&ha_msg(org_id, pool, 0, Some(usage_limit))).await
    {
        log::warn!(
            "[TRIAL_QUOTA] Failed to broadcast limit update for org={org_id} pool={}; periodic reconciliation will apply it: {err}",
            pool.key(),
        );
    }
    Ok(())
}

/// Persist and distribute ONE cumulative consent value for a pool.
///
/// The DB write fans out transactionally across `pool.feature_keys()` purely
/// for durability and per-feature analytics; the cache — and therefore every
/// caller, response and prompt — holds a single value for the pool.
pub async fn set_paid_overage_enabled_for_pool(
    org_id: &str,
    pool: TrialQuotaPool,
    enabled: bool,
    actor: &str,
) -> Result<(), anyhow::Error> {
    infra::table::trial_quota_usage::set_paid_overage_enabled_for_features(
        org_id,
        infra::table::trial_quota_usage::PaidOverageConsent { enabled, actor },
        pool.feature_keys(),
    )
    .await?;

    set_cached_paid_overage(org_id, pool, enabled);

    if !LOCAL_NODE.is_single_node() {
        let mut msg = ha_msg(org_id, pool, 0, None);
        msg.paid_overage_enabled = Some(enabled);
        if let Err(err) = publish_ha_msg(&msg).await {
            log::warn!(
                "[TRIAL_QUOTA] Failed to broadcast paid-overage update for org={org_id}: {err}"
            );
        }
    }
    Ok(())
}

/// Persist and publish an explicit lifetime AI credit limit for an org — the
/// AI-pool spelling of [`set_limit_for_pool`], which is what the `_meta` admin
/// endpoint means by "credits".
pub async fn set_limit(org_id: &str, usage_limit: u64) -> Result<(), anyhow::Error> {
    set_limit_for_pool(org_id, TrialQuotaPool::AiCredits, usage_limit).await
}

/// Drops every pool's counter, limit and consent of a deleted org from this node.
pub fn evict_org(org_id: &str) {
    let prefix = format!("{}:{org_id}:", org_id.len());
    let owned = |key: &String| key.starts_with(&prefix);
    ORG_USAGE.write().retain(|key, _| !owned(key));
    ORG_LIMITS.write().retain(|key, _| !owned(key));
    let mut consent = ORG_PAID_OVERAGE.write();
    // Bumped under the lock, so a reconciliation snapshot read before the eviction is discarded.
    ORG_PAID_OVERAGE_EPOCH.fetch_add(1, Ordering::Release);
    consent.retain(|key, _| !owned(key));
}

/// Reconcile explicit limits from the database. This runs on the existing
/// flush interval so missed or out-of-order HA messages remain short-lived.
///
/// Folded per POOL, not per org: taking the max across ALL of an org's rows
/// would let a raised AI limit silently raise the synthetics grant.
pub async fn refresh_limits_from_db() {
    match infra::table::trial_quota_usage::load_all_usage_limits().await {
        Ok(rows) => {
            let mut limits: HashMap<String, u64> = HashMap::new();
            for (org_id, feature, limit) in rows {
                let Some(pool) = TrialQuotaPool::from_key_of_feature(&feature) else {
                    continue;
                };
                let Ok(limit) = u64::try_from(limit) else {
                    continue;
                };
                limits
                    .entry(scope(&org_id, pool))
                    .and_modify(|current| *current = (*current).max(limit))
                    .or_insert(limit);
            }
            *ORG_LIMITS.write() = limits;
        }
        Err(err) => {
            log::warn!("[TRIAL_QUOTA] Failed to refresh organization limits: {err}");
        }
    }
}

/// Reconcile cumulative consent from the database. Replacing the map clears
/// deleted rows instead of leaving stale authorization resident in memory.
pub async fn refresh_paid_overage_from_db() {
    let epoch = ORG_PAID_OVERAGE_EPOCH.load(Ordering::Acquire);
    match infra::table::trial_quota_usage::load_all_paid_overage().await {
        Ok(rows) => {
            let values =
                fold_paid_overage(rows.iter().map(|(org_id, feature, enabled)| {
                    (org_id.as_str(), feature.as_str(), *enabled)
                }));
            let mut cache = ORG_PAID_OVERAGE.write();
            // Checked under the write lock: a consent change since `epoch` is newer
            // than these rows, and the next tick reconciles from a fresh snapshot.
            if ORG_PAID_OVERAGE_EPOCH.load(Ordering::Acquire) != epoch {
                log::debug!("[TRIAL_QUOTA] Consent changed during reconciliation, keeping cache");
                return;
            }
            *cache = values;
        }
        Err(err) => {
            log::warn!("[TRIAL_QUOTA] Failed to refresh paid-overage state: {err}");
        }
    }
}

/// Reload the AI usage cache from the DB; it feeds precheck, display and emails, not deduction.
pub async fn refresh_usage_from_db() {
    let pool = TrialQuotaPool::AiCredits;
    match infra::table::trial_quota_usage::load_for_features(pool.feature_keys()).await {
        Ok(records) => {
            let (totals, _) = fold_db_records(&records);
            let mut map = ORG_USAGE.write();
            for (key, total) in totals {
                map.insert(key, AtomicU64::new(total));
            }
        }
        Err(err) => {
            log::warn!("[TRIAL_QUOTA] Failed to refresh usage: {err}");
        }
    }
}

/// Deduct one unit against the shared DB pool; outer `Err` = DB unavailable, inner = pool depleted.
pub async fn try_deduct(
    org_id: &str,
    feature: TrialQuotaFeature,
) -> Result<Result<u64, QuotaExhaustedError>, anyhow::Error> {
    let pool = feature.pool();
    let to_i64 = |v: u64| i64::try_from(v).unwrap_or(i64::MAX);
    let spend = infra::table::trial_quota_usage::try_spend(
        org_id,
        pool.seed_feature(),
        feature.feature_key(),
        pool.feature_keys(),
        to_i64(feature.cost()),
        to_i64(pool.default_limit()),
    )
    .await?;
    let to_u64 = |v: i64| u64::try_from(v).unwrap_or(0);
    match spend {
        infra::table::trial_quota_usage::Spend::Spent { used, limit } => {
            // Display/precheck cache only; `refresh_usage_from_db` keeps the rest in step.
            let key = scope(org_id, pool);
            ensure_scope_counter(&key);
            if let Some(counter) = ORG_USAGE.read().get(&key) {
                counter.fetch_max(to_u64(used), Ordering::AcqRel);
            }
            log::debug!(
                "[TRIAL_QUOTA] deducted: org={org_id} feature={feature} total_used={used}/{limit}"
            );
            Ok(Ok(to_u64(limit.saturating_sub(used))))
        }
        infra::table::trial_quota_usage::Spend::Exhausted { used, limit } => {
            log::info!(
                "[TRIAL_QUOTA] quota exhausted: org={org_id} feature={feature} used={used} limit={limit}"
            );
            Ok(Err(QuotaExhaustedError {
                usage_count: to_u64(used),
                usage_limit: to_u64(limit),
            }))
        }
    }
}

/// Deduct `units x feature.cost()` from the feature's pool, all or nothing.
/// Returns the REMAINING units in the pool on success.
pub fn try_deduct_units(
    org_id: &str,
    feature: TrialQuotaFeature,
    units: u64,
) -> Result<u64, QuotaExhaustedError> {
    let pool = feature.pool();
    let cost = feature.cost().saturating_mul(units);
    let pool_limit = get_pool_limit(org_id, pool);
    let key = scope(org_id, pool);

    ensure_scope_counter(&key);

    let map = ORG_USAGE.read();
    let Some(counter) = map.get(&key) else {
        // Unreachable (`ensure_scope_counter` just ran). Treated as "no room"
        // rather than unwrapped: a panic here kills the scheduler tick.
        return Err(QuotaExhaustedError {
            usage_count: 0,
            usage_limit: pool_limit,
        });
    };

    loop {
        let current = counter.load(Ordering::Relaxed);
        let new_total = current.saturating_add(cost);
        if new_total > pool_limit {
            log::info!(
                "[TRIAL_QUOTA] quota exhausted: org={org_id} pool={} feature={feature} current_used={current} cost={cost} pool_limit={pool_limit}",
                pool.key(),
            );
            return Err(QuotaExhaustedError {
                usage_count: current,
                usage_limit: pool_limit,
            });
        }
        if counter
            .compare_exchange(current, new_total, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok()
        {
            drop(map);
            log::debug!(
                "[TRIAL_QUOTA] deducted: org={org_id} pool={} feature={feature} cost={cost} total_used={new_total}/{pool_limit}",
                pool.key(),
            );
            let signed = i64::try_from(cost).unwrap_or(i64::MAX);
            buffer_flush(org_id, feature, signed);
            broadcast_delta_detached(org_id, pool, signed);
            return Ok(pool_limit - new_total);
        }
    }
}

/// Buffer one SIGNED usage movement for the periodic DB flush.
///
/// ⚠️ §11 **F8**: the channel is bounded at 10,000 and `try_send` DROPS on
/// overflow. Only the DB half is lost — this node keeps enforcing the right
/// number until it restarts, when `init_from_db` reloads a total short by the
/// dropped amount and the org silently gets those units back. Under a one-time
/// grant that is permanent. Nothing replays it (fire-and-forget, no ack) and
/// nothing reconciles it; **A5** pages on the drop.
fn buffer_flush(org_id: &str, feature: TrialQuotaFeature, cost: i64) {
    if let Err(e) = FLUSH_TX.try_send(FlushRecord {
        org_id: org_id.to_string(),
        feature_key: feature.feature_key().to_string(),
        cost,
    }) {
        record_flush_drop(org_id, feature, cost, &e);
    }
}

/// SPEC §9B.1 row 9 / §9B.2 alert **A5** — one pool movement lost on its way
/// to the database.
///
/// The `log::error!` alone cannot be alerted on: A5 is a threshold on a number
/// that is normally zero, which needs a series. Labelled by
/// `trial_quota_usage.feature` so §6.1's one-time synthetics grant alerts
/// separately from AI credits — an AI credit lost to a full channel comes back,
/// a synthetics step does not — and NOT by org, since org ids are
/// customer-chosen. This only COUNTS the loss; §11 **F8** is still open.
fn record_flush_drop(
    org_id: &str,
    feature: TrialQuotaFeature,
    cost: i64,
    error: &dyn std::fmt::Display,
) {
    config::metrics::TRIAL_QUOTA_FLUSH_DROPS_TOTAL
        .with_label_values(&[feature.feature_key()])
        .inc();
    // A5: ERROR because under a one-time grant the loss is permanent.
    log::error!(
        "[TRIAL_QUOTA] Flush channel full, DROPPING pool record for org={org_id} feature={feature} cost={cost}: {error}"
    );
}

/// Broadcast a signed pool movement to the other nodes. Skipped in single-node
/// mode — there is nobody to tell.
async fn broadcast_delta(org_id: &str, pool: TrialQuotaPool, delta: i64) {
    if LOCAL_NODE.is_single_node() || delta == 0 {
        return;
    }
    if let Err(e) = publish_ha_msg(&ha_msg(org_id, pool, delta, None)).await {
        log::warn!(
            "[TRIAL_QUOTA] Failed to broadcast delta for org={org_id} pool={}: {e}",
            pool.key(),
        );
    }
}

/// Broadcast a signed pool movement from a synchronous caller. `try_current`
/// rather than `Handle::current`: a unit test moving the counter has no
/// reactor, and a panic there would fail the test for the wrong reason.
fn broadcast_delta_detached(org_id: &str, pool: TrialQuotaPool, delta: i64) {
    if LOCAL_NODE.is_single_node() || delta == 0 {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let org_id = org_id.to_string();
    handle.spawn(async move { broadcast_delta(&org_id, pool, delta).await });
}

// ---------------------------------------------------------------------------
// Periodic DB flush
// ---------------------------------------------------------------------------

/// Drain the flush channel and batch-upsert to DB.
/// Called periodically by the background job in `cloud.rs`.
pub async fn flush_to_db() {
    let rx_ref = match FLUSH_RX.get() {
        Some(rx) => rx,
        None => {
            // Channel not initialized yet (FLUSH_TX not accessed).
            // Force initialization by touching the sender.
            let _ = &*FLUSH_TX;
            match FLUSH_RX.get() {
                Some(rx) => rx,
                None => return,
            }
        }
    };

    // Drain all pending records under a brief lock
    let mut records: Vec<FlushRecord> = Vec::new();
    {
        let mut rx = rx_ref.lock().await;
        while let Ok(record) = rx.try_recv() {
            records.push(record);
        }
    }

    if records.is_empty() {
        return;
    }

    // Coalesce: sum costs per (org_id, feature_key)
    let mut coalesced: HashMap<(String, String), i64> = HashMap::new();
    for r in &records {
        *coalesced
            .entry((r.org_id.clone(), r.feature_key.clone()))
            .or_default() += r.cost;
    }

    let batch: Vec<(String, String, i64)> = coalesced
        .into_iter()
        .map(|((org_id, feature_key), cost)| (org_id, feature_key, cost))
        .collect();

    let batch_len = batch.len();
    log::info!(
        "[TRIAL_QUOTA] flushing {} coalesced records to DB (from {} raw)",
        batch_len,
        records.len(),
    );

    if let Err(e) = infra::table::trial_quota_usage::batch_increment(batch).await {
        log::error!("[TRIAL_QUOTA] Failed to flush quota to DB: {e}");
    }
}

// ---------------------------------------------------------------------------
// Cluster sync via dedicated NATS queue (delta-based)
// ---------------------------------------------------------------------------

/// Publish a delta message to the HA queue.
async fn publish_ha_msg(msg: &TrialQuotaHaMsg) -> Result<(), anyhow::Error> {
    let payload = Bytes::from(json::to_vec(msg).map_err(|e| anyhow::anyhow!("{e}"))?);
    let q = infra::queue::get_queue().await;
    q.publish(TRIAL_QUOTA_HA_QUEUE, payload)
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))
}

/// Subscribe to the HA queue and apply remote deltas to local counters.
/// Each message carries a usage delta or an explicit limit. Messages from self
/// are skipped. Usage deltas are atomically added to the local counter.
///
/// Must run on ALL cloud nodes. Skipped in single-node mode.
pub async fn subscribe_ha_queue() {
    if LOCAL_NODE.is_single_node() {
        log::info!("[TRIAL_QUOTA] Single node mode, skipping HA queue subscriber");
        return;
    }

    let q = infra::queue::get_queue().await;
    let queue_config = infra::queue::QueueConfigBuilder::new()
        .max_age(TRIAL_QUOTA_HA_QUEUE_MAX_AGE)
        .build();
    if let Err(e) = q
        .create_with_config(TRIAL_QUOTA_HA_QUEUE, queue_config)
        .await
    {
        log::error!("[TRIAL_QUOTA] Failed to create HA queue: {e}");
        return;
    }

    // DeliverPolicy::All — replay all messages, but skip any with timestamp
    // <= INIT_WATERMARK (those are already reflected in the DB snapshot).
    // This ensures we don't miss deltas published between init_from_db and
    // subscribe, while avoiding double-counting old messages.
    let mut receiver = match q
        .consume(TRIAL_QUOTA_HA_QUEUE, Some(infra::queue::DeliverPolicy::All))
        .await
    {
        Ok(rx) => rx,
        Err(e) => {
            log::error!("[TRIAL_QUOTA] Failed to consume from HA queue: {e}");
            return;
        }
    };

    let rx = match Arc::get_mut(&mut receiver) {
        Some(rx) => rx,
        None => {
            log::error!("[TRIAL_QUOTA] Failed to get mutable receiver for HA queue");
            return;
        }
    };

    log::info!("[TRIAL_QUOTA] HA queue subscriber started");

    while let Some(msg) = rx.recv().await {
        let payload = msg.message();
        let ha_msg: TrialQuotaHaMsg = match json::from_slice(payload) {
            Ok(m) => m,
            Err(e) => {
                log::error!("[TRIAL_QUOTA] Failed to deserialize HA message: {e}");
                ack_ha_msg(&msg).await;
                continue;
            }
        };

        // Skip messages from self — we already applied the deduction locally
        if ha_msg.source_node.eq(&LOCAL_NODE) {
            ack_ha_msg(&msg).await;
            continue;
        }

        // Skip messages older than the DB snapshot — already counted in init_from_db
        let watermark = INIT_WATERMARK.load(Ordering::Relaxed);
        if ha_msg.timestamp <= watermark {
            log::debug!(
                "[TRIAL_QUOTA] Skipping stale HA message: org={} ts={} watermark={}",
                ha_msg.org_id,
                ha_msg.timestamp,
                watermark,
            );
            ack_ha_msg(&msg).await;
            continue;
        }

        let Some((pool, old, new_total)) = apply_ha_msg(&ha_msg) else {
            log::warn!(
                "[TRIAL_QUOTA] Ignoring HA message for pool {:?}, which this build does not \
                 have: org={}",
                ha_msg.pool,
                ha_msg.org_id,
            );
            ack_ha_msg(&msg).await;
            continue;
        };

        log::info!(
            "[TRIAL_QUOTA] HA sync: org={} pool={} delta={} limit={:?} total {}->{}",
            ha_msg.org_id,
            pool.key(),
            ha_msg.resolved_delta(),
            ha_msg.usage_limit,
            old,
            new_total,
        );

        ack_ha_msg(&msg).await;
    }

    log::warn!("[TRIAL_QUOTA] HA queue subscriber ended");
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

pub fn get_remaining_for_pool(org_id: &str, pool: TrialQuotaPool) -> u64 {
    get_pool_limit(org_id, pool).saturating_sub(get_pool_used(org_id, pool))
}

pub fn get_used_for_pool(org_id: &str, pool: TrialQuotaPool) -> u64 {
    get_pool_used(org_id, pool)
}

/// Get one pool's limit for an org, falling back to the deployment-wide default.
pub fn get_limit_for_pool(org_id: &str, pool: TrialQuotaPool) -> u64 {
    get_pool_limit(org_id, pool)
}

/// Get remaining credits in the org's AI pool.
pub fn get_remaining(org_id: &str) -> u64 {
    get_remaining_for_pool(org_id, TrialQuotaPool::AiCredits)
}

/// Get total AI credits used across the AI features for an org.
pub fn get_used(org_id: &str) -> u64 {
    get_used_for_pool(org_id, TrialQuotaPool::AiCredits)
}

/// Get the AI pool limit for an org, falling back to the deployment default.
pub fn get_limit(org_id: &str) -> u64 {
    get_limit_for_pool(org_id, TrialQuotaPool::AiCredits)
}

/// Serializable request body for AI usage events.
/// Fields that are None are omitted from the JSON output.
#[derive(Serialize)]
struct AiUsageRequestBody<'a> {
    feature: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    incident_id: Option<&'a str>,
}

/// Context for AI usage events — carries traceability info.
#[derive(Default, Clone)]
pub struct AiUsageContext {
    pub user_email: String,
    pub trace_id: Option<String>,
    pub session_id: Option<String>,
    pub incident_id: Option<String>,
}

/// Record AI usage to the _usage stream.
///
/// Writes TWO events:
/// 1. Credit event (`AiFreeCredits` or `AiCredits`) with `size = credit_cost`
/// 2. Feature event (AiChat/NewIncident/IncidentReAnalysis) with `size = 1` — for FE breakdown
///
/// `AiFreeCredits` is informational (not billed). `AiCredits` is picked up by the
/// metering pipeline and reported to Stripe/AWS/Azure.
fn record_usage_internal(
    org_id: &str,
    ctx: &AiUsageContext,
    feature: TrialQuotaFeature,
    billable: bool,
) {
    let now = Utc::now();
    let timestamp = now.timestamp_micros();
    let event_time_hour = format!(
        "{:04}{:02}{:02}{:02}",
        now.year(),
        now.month(),
        now.day(),
        now.hour()
    );

    let credit_event = UsageData {
        _timestamp: timestamp,
        event: if billable {
            UsageEvent::AiCredits
        } else {
            UsageEvent::AiFreeCredits
        },
        year: now.year(),
        month: now.month(),
        day: now.day(),
        hour: now.hour(),
        event_time_hour: event_time_hour.clone(),
        org_id: org_id.to_string(),
        org_name: None,
        request_body: serde_json::to_string(&AiUsageRequestBody {
            feature: feature.feature_key(),
            session_id: ctx.session_id.as_deref(),
            incident_id: ctx.incident_id.as_deref(),
        })
        .unwrap_or_default(),
        size: feature.cost() as f64,
        unit: "count".to_string(),
        user_email: ctx.user_email.clone(),
        response_time: 0.0,
        stream_type: StreamType::Logs,
        num_records: 1,
        dropped_records: 0,
        stream_name: String::new(),
        trace_id: ctx.trace_id.clone(),
        cached_ratio: None,
        scan_files: None,
        compressed_size: None,
        min_ts: None,
        max_ts: None,
        search_type: None,
        search_event_context: None,
        took_wait_in_queue: None,
        result_cache_ratio: None,
        function: None,
        is_partial: false,
        work_group: None,
        node_name: None,
        dashboard_info: None,
        peak_memory_usage: None,
        region: None,
    };

    // Feature breakdown event (informational, not billed)
    let mut events = vec![credit_event.clone()];
    if let Some(event) = feature.usage_event() {
        events.push(UsageData {
            event,
            size: 1.0,
            unit: "count".to_string(),
            ..credit_event
        });
    }

    usage_reporting::report_usage(events);
}

/// Record free credit usage (all orgs). Writes `AiFreeCredits` — not billed.
pub fn record_free_ai_usage(org_id: &str, ctx: &AiUsageContext, feature: TrialQuotaFeature) {
    record_usage_internal(org_id, ctx, feature, false);
}

/// Record billable PAYG usage (paid orgs only). Writes `AiCredits` — billed to Stripe.
pub fn record_billable_ai_usage(org_id: &str, ctx: &AiUsageContext, feature: TrialQuotaFeature) {
    record_usage_internal(org_id, ctx, feature, true);
}

/// One organization's cumulative authorization state for a quota feature.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PaidOverageOrganizationStatus {
    pub org_id: String,
    pub enabled: bool,
    pub can_manage: bool,
    /// Who turned paid usage on; only for a caller who can manage this org, and only while on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled_by: Option<PaidOverageActor>,
    /// Who turned paid usage off; only for a caller who can manage this org, and only while off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_by: Option<PaidOverageActor>,
}

impl PaidOverageOrganizationStatus {
    /// Attaches the side of `row` that matches the flag, and nothing unless the caller can manage.
    fn with_attribution(
        mut self,
        row: Option<&infra::table::trial_quota_usage::PaidOverageAttribution>,
    ) -> Self {
        // Only managers see the actor: it names a member by email.
        let Some(row) = row.filter(|_| self.can_manage) else {
            return self;
        };
        let actor = |email: &Option<String>, at: Option<i64>| {
            Some(PaidOverageActor {
                email: email.clone()?,
                at: rfc3339_from_micros(at?)?,
            })
        };
        if self.enabled {
            self.enabled_by = actor(&row.enabled_by_email, row.enabled_at);
        } else {
            self.disabled_by = actor(&row.disabled_by_email, row.disabled_at);
        }
        self
    }
}

/// The authenticated user who made a consent change, and when (RFC 3339).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PaidOverageActor {
    pub email: String,
    pub at: String,
}

/// Billing eligibility attached to cumulative paid-overage state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PaidOverageBillingStatus {
    Eligible,
    SubscriptionRequired,
    AdditionalCreditsRequired,
}

/// Public cumulative state. Internal feature-row keys are intentionally absent.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PaidOverageStatus {
    pub feature: String,
    pub organization: PaidOverageOrganizationStatus,
    pub payer: Option<PaidOverageOrganizationStatus>,
    pub effective: bool,
    pub billing_status: PaidOverageBillingStatus,
}

async fn can_manage_paid_overage(org_id: &str, user_email: &str) -> bool {
    if user_email.is_empty() {
        return false;
    }
    if matches!(
        crate::users::get_user(Some(org_id), user_email).await,
        Some(user) if matches!(user.role, UserRole::Admin | UserRole::Root)
    ) {
        return true;
    }
    matches!(
        crate::users::get_user(None, user_email).await,
        Some(user) if user.role == UserRole::Root
    )
}

/// Org and payer status, each gated on the caller's own manage right in that org.
async fn assemble_paid_overage_status<M, MF, A, AF>(
    org_id: &str,
    pool: TrialQuotaPool,
    resolution: PaidOverageResolution,
    can_manage: M,
    attribution: A,
) -> PaidOverageStatus
where
    M: Fn(String) -> MF,
    MF: std::future::Future<Output = bool>,
    A: Fn(String) -> AF,
    AF: std::future::Future<
            Output = Result<
                Option<infra::table::trial_quota_usage::PaidOverageAttribution>,
                sea_orm::DbErr,
            >,
        >,
{
    let manages = can_manage(org_id.to_string()).await;
    let organization = organization_status(
        org_id,
        resolution.organization_enabled,
        manages,
        &attribution,
    )
    .await;
    let payer = match (resolution.payer_org_id, resolution.payer_enabled) {
        (Some(payer_org_id), Some(enabled)) => {
            let manages = can_manage(payer_org_id.clone()).await;
            Some(organization_status(&payer_org_id, enabled, manages, &attribution).await)
        }
        _ => None,
    };
    PaidOverageStatus {
        feature: pool.key().to_string(),
        organization,
        payer,
        effective: resolution.effective,
        billing_status: resolution.billing_status,
    }
}

/// One org's consent state; the attribution is read only for a manager, and best effort.
async fn organization_status<A, AF>(
    org_id: &str,
    enabled: bool,
    can_manage: bool,
    attribution: &A,
) -> PaidOverageOrganizationStatus
where
    A: Fn(String) -> AF,
    AF: std::future::Future<
            Output = Result<
                Option<infra::table::trial_quota_usage::PaidOverageAttribution>,
                sea_orm::DbErr,
            >,
        >,
{
    let status = PaidOverageOrganizationStatus {
        org_id: org_id.to_string(),
        enabled,
        can_manage,
        enabled_by: None,
        disabled_by: None,
    };
    if !can_manage {
        return status;
    }
    match attribution(org_id.to_string()).await {
        Ok(row) => status.with_attribution(row.as_ref()),
        Err(e) => {
            log::warn!("[TRIAL_QUOTA] paid-overage attribution read failed for org={org_id}: {e}");
            status
        }
    }
}

fn paid_overage_is_effective(
    billing_status: PaidOverageBillingStatus,
    organization_enabled: bool,
    payer_enabled: Option<bool>,
) -> bool {
    billing_status == PaidOverageBillingStatus::Eligible
        && organization_enabled
        && payer_enabled.unwrap_or(true)
}

/// The authorization decision: billing eligibility plus cumulative consent.
///
/// Deliberately carries no actor-specific permission, so the allow path never
/// pays for the `can_manage` user lookups that only a denial body needs.
pub struct PaidOverageResolution {
    billing_status: PaidOverageBillingStatus,
    organization_enabled: bool,
    payer_org_id: Option<String>,
    payer_enabled: Option<bool>,
    effective: bool,
}

impl PaidOverageResolution {
    pub fn effective(&self) -> bool {
        self.effective
    }
}

/// Resolve billing and cumulative consent. This is the hot path: one billing
/// lookup and cached consent reads, no user lookups.
pub async fn resolve_paid_overage(
    org_id: &str,
    pool: TrialQuotaPool,
) -> Result<PaidOverageResolution, anyhow::Error> {
    let resolution =
        o2_enterprise::enterprise::cloud::ai_credits::resolve_ai_credit_billing(org_id).await?;
    let billing_status = if resolution.policy.allows_metered_overage() {
        PaidOverageBillingStatus::Eligible
    } else if resolution.policy.requires_additional_credits() {
        PaidOverageBillingStatus::AdditionalCreditsRequired
    } else {
        PaidOverageBillingStatus::SubscriptionRequired
    };
    let organization_enabled = get_paid_overage_enabled_for_pool(org_id, pool);
    let payer_enabled = resolution
        .payer_org_id
        .as_ref()
        .map(|payer_org_id| get_paid_overage_enabled_for_pool(payer_org_id, pool));
    Ok(PaidOverageResolution {
        effective: paid_overage_is_effective(billing_status, organization_enabled, payer_enabled),
        billing_status,
        organization_enabled,
        payer_org_id: resolution.payer_org_id,
        payer_enabled,
    })
}

/// Attach the acting user's manage rights to a resolution — the extra lookups
/// are paid only when a client actually renders the state.
pub async fn paid_overage_status_for_user(
    org_id: &str,
    pool: TrialQuotaPool,
    resolution: PaidOverageResolution,
    user_email: &str,
) -> PaidOverageStatus {
    assemble_paid_overage_status(
        org_id,
        pool,
        resolution,
        |org: String| async move { can_manage_paid_overage(&org, user_email).await },
        |org: String| async move {
            infra::table::trial_quota_usage::get_paid_overage_attribution(&org, pool.seed_feature())
                .await
        },
    )
    .await
}

/// Resolve billing eligibility and cumulative consent into one public state.
pub async fn get_paid_overage_status(
    org_id: &str,
    pool: TrialQuotaPool,
    user_email: &str,
) -> Result<PaidOverageStatus, anyhow::Error> {
    let resolution = resolve_paid_overage(org_id, pool).await?;
    Ok(paid_overage_status_for_user(org_id, pool, resolution, user_email).await)
}

/// Proof that one AI operation was authorized and metered exactly once.
#[derive(Debug)]
pub struct AiUsagePermit {
    feature: TrialQuotaFeature,
    charge_id: Option<u64>,
}

impl AiUsagePermit {
    pub fn feature(&self) -> TrialQuotaFeature {
        self.feature
    }

    /// The held charge of [`authorize_ai_turn`], which settles or refunds only that charge.
    pub fn charge_id(&self) -> Option<u64> {
        self.charge_id
    }
}

/// What unblocks a 402, sent with it so the UI needs no second billing lookup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PaymentRemedy {
    Subscribe,
    ContactAccountManager,
    /// Credits ran out mid-request; resending reaches the consent prompt.
    Retry,
}

#[derive(Debug, thiserror::Error)]
pub enum AiUsageAuthorizationError {
    #[error("Paid usage requires organization consent.")]
    PaidOverageConsentRequired(Box<PaidOverageStatus>),
    #[error("{message}")]
    PaymentRequired {
        message: String,
        remedy: PaymentRemedy,
        /// Set for a billing-group member, whose payer org holds the subscription.
        payer_org_id: Option<String>,
    },
    #[error("AI usage authorization is temporarily unavailable: {0}")]
    Unavailable(String),
}

type TurnChargeKey = (String, String, u64);

/// One chat turn's charge, held until the turn shows content or fails before any.
struct PendingTurnCharge {
    user_email: String,
    feature: TrialQuotaFeature,
    billable: bool,
    usage_context: AiUsageContext,
}

/// Reject a chat request that cannot be billed without consuming a free credit.
/// The final authorization must still run after the upstream accepts the request:
/// another request can exhaust the balance between this check and deduction.
pub async fn precheck_ai_usage(
    org_id: &str,
    feature: TrialQuotaFeature,
    user_email: &str,
) -> Result<(), AiUsageAuthorizationError> {
    let pool = feature.pool();
    if get_remaining_for_pool(org_id, pool) >= feature.cost() {
        return Ok(());
    }
    let exhausted = QuotaExhaustedError {
        usage_count: get_used_for_pool(org_id, pool),
        usage_limit: get_limit_for_pool(org_id, pool),
    };
    authorize_paid_overage(org_id, pool, user_email, &exhausted.to_string()).await
}

async fn authorize_paid_overage(
    org_id: &str,
    pool: TrialQuotaPool,
    user_email: &str,
    exhausted_message: &str,
) -> Result<(), AiUsageAuthorizationError> {
    let resolution = resolve_paid_overage(org_id, pool)
        .await
        .map_err(|error| AiUsageAuthorizationError::Unavailable(error.to_string()))?;
    match resolution.billing_status {
        PaidOverageBillingStatus::Eligible if resolution.effective => Ok(()),
        PaidOverageBillingStatus::Eligible => {
            let status = paid_overage_status_for_user(org_id, pool, resolution, user_email).await;
            Err(AiUsageAuthorizationError::PaidOverageConsentRequired(
                Box::new(status),
            ))
        }
        PaidOverageBillingStatus::AdditionalCreditsRequired => {
            Err(AiUsageAuthorizationError::PaymentRequired {
                message:
                    "AI credit limit exhausted. Contact your account manager to add more credits."
                        .to_string(),
                remedy: PaymentRemedy::ContactAccountManager,
                payer_org_id: resolution.payer_org_id,
            })
        }
        PaidOverageBillingStatus::SubscriptionRequired => {
            Err(AiUsageAuthorizationError::PaymentRequired {
                message: exhausted_message.to_string(),
                remedy: PaymentRemedy::Subscribe,
                payer_org_id: resolution.payer_org_id,
            })
        }
    }
}

/// Authorize and meter exactly one AI operation.
///
/// Free quota is always attempted first. Exhaustion never records billable
/// usage until billing eligibility and every required cumulative consent are true.
pub async fn authorize_ai_usage(
    org_id: &str,
    feature: TrialQuotaFeature,
    usage_context: &AiUsageContext,
) -> Result<AiUsagePermit, AiUsageAuthorizationError> {
    // A DB error must not reach the paid path: that would bill an org with free credits left.
    let deducted = try_deduct(org_id, feature)
        .await
        .map_err(|error| AiUsageAuthorizationError::Unavailable(error.to_string()))?;
    match deducted {
        Ok(_) => {
            record_free_ai_usage(org_id, usage_context, feature);
            Ok(AiUsagePermit {
                feature,
                charge_id: None,
            })
        }
        Err(exhausted) => {
            authorize_paid_overage(
                org_id,
                feature.pool(),
                &usage_context.user_email,
                &exhausted.to_string(),
            )
            .await?;
            record_billable_ai_usage(org_id, usage_context, feature);
            Ok(AiUsagePermit {
                feature,
                charge_id: None,
            })
        }
    }
}

/// [`authorize_ai_usage`] for a chat turn, held until [`settle_ai_turn`] or [`refund_ai_usage`].
pub async fn authorize_ai_turn(
    org_id: &str,
    feature: TrialQuotaFeature,
    usage_context: &AiUsageContext,
    turn_id: &str,
) -> Result<AiUsagePermit, AiUsageAuthorizationError> {
    let deducted = try_deduct(org_id, feature)
        .await
        .map_err(|error| AiUsageAuthorizationError::Unavailable(error.to_string()))?;
    let billable = match deducted {
        Ok(_) => false,
        Err(exhausted) => {
            authorize_paid_overage(
                org_id,
                feature.pool(),
                &usage_context.user_email,
                &exhausted.to_string(),
            )
            .await?;
            true
        }
    };
    let charge_id = hold_turn_charge(
        org_id,
        turn_id,
        PendingTurnCharge {
            user_email: usage_context.user_email.clone(),
            feature,
            billable,
            usage_context: usage_context.clone(),
        },
    );
    Ok(AiUsagePermit {
        feature,
        charge_id: Some(charge_id),
    })
}

/// Records a charged turn's usage once it showed content; `false` when nothing was held.
pub fn settle_ai_turn(org_id: &str, turn_id: &str, charge_id: u64) -> bool {
    let key = (org_id.to_string(), turn_id.to_string(), charge_id);
    let Some(charge) = PENDING_TURN_CHARGES.write().remove(&key) else {
        return false;
    };
    record_usage_internal(
        org_id,
        &charge.usage_context,
        charge.feature,
        charge.billable,
    );
    true
}

/// Returns the credit of a turn that failed before any content, once per charge of `turn_id`.
pub async fn refund_ai_usage(
    org_id: &str,
    user_email: &str,
    turn_id: &str,
    charge_id: u64,
) -> bool {
    let Some(charge) = take_turn_charge(org_id, user_email, turn_id, charge_id) else {
        return false;
    };
    // A paid charge only ever became a usage record at settle time, so dropping it is the refund.
    if !charge.billable {
        let cost = i64::try_from(charge.feature.cost()).unwrap_or(i64::MAX);
        apply_to_pool_counter(org_id, charge.feature.pool(), -cost);
        let record = (
            org_id.to_string(),
            charge.feature.feature_key().to_string(),
            -cost,
        );
        if let Err(e) = infra::table::trial_quota_usage::batch_increment(vec![record]).await {
            log::warn!("[TRIAL_QUOTA] refund of turn {turn_id} deferred to the flush: {e}");
            buffer_flush(org_id, charge.feature, -cost);
        }
    }
    log::info!(
        "[TRIAL_QUOTA] refunded turn {turn_id}: org={org_id} feature={} billable={}",
        charge.feature,
        charge.billable
    );
    true
}

fn hold_turn_charge(org_id: &str, turn_id: &str, charge: PendingTurnCharge) -> u64 {
    let charge_id = NEXT_TURN_CHARGE.fetch_add(1, Ordering::Relaxed);
    let key = (org_id.to_string(), turn_id.to_string(), charge_id);
    PENDING_TURN_CHARGES.write().insert(key, charge);
    charge_id
}

fn take_turn_charge(
    org_id: &str,
    user_email: &str,
    turn_id: &str,
    charge_id: u64,
) -> Option<PendingTurnCharge> {
    let key = (org_id.to_string(), turn_id.to_string(), charge_id);
    let mut pending = PENDING_TURN_CHARGES.write();
    if pending.get(&key)?.user_email != user_email {
        return None;
    }
    pending.remove(&key)
}

/// AI usage response for the API
#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct AiUsageResponse {
    pub mode: String,
    pub credits_used: u64,
    pub credits_limit: u64,
    pub credits_remaining: u64,
    pub requires_additional_credits: bool,
    /// Set for a billing-group member, whose payer org holds the subscription.
    pub payer_org_id: Option<String>,
    pub costs: AiCreditCosts,
    /// Free credits each feature used; `None` when the breakdown could not be read.
    pub used_by_feature: Option<AiCreditCosts>,
    /// RFC 3339 instant the included credits renew; `None` for a lifetime pool.
    pub resets_at: Option<String>,
    /// RFC 3339 end of the subscription's current billing period; set only in `pay_as_you_go`.
    pub billing_period_end: Option<String>,
}

/// Credits per AI feature: the configured cost of one operation, or the credits it used.
#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct AiCreditCosts {
    pub chat: u64,
    pub incident: u64,
    pub incident_reanalysis: u64,
}

/// One pool's usage for an org. Field names are unit-neutral because AI counts
/// credits and synthetics counts steps.
#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct PoolUsageResponse {
    /// Stable pool identifier — one of [`TrialQuotaPool::ALL_POOLS`]' keys.
    pub pool: String,
    /// `"free"` | `"consent_required"` | `"pay_as_you_go"` | `"exhausted"`.
    pub mode: String,
    pub used: u64,
    pub limit: u64,
    pub remaining: u64,
    pub requires_additional_credits: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payer_org_id: Option<String>,
    /// RFC 3339 instant the free grant renews; `None` for a lifetime pool.
    #[serde(default)]
    pub resets_at: Option<String>,
    /// RFC 3339 end of the subscription's current billing period; set only in `pay_as_you_go`.
    #[serde(default)]
    pub billing_period_end: Option<String>,
}

fn pool_usage_mode(
    exhaustion_policy: Option<
        o2_enterprise::enterprise::cloud::ai_credits::AiCreditExhaustionPolicy,
    >,
    pool: TrialQuotaPool,
    consent_effective: Option<bool>,
) -> &'static str {
    use o2_enterprise::enterprise::cloud::ai_credits::AiCreditExhaustionPolicy;

    match exhaustion_policy {
        None => "free",
        Some(AiCreditExhaustionPolicy::MeteredOverage) if pool == TrialQuotaPool::AiCredits => {
            match consent_effective {
                Some(true) => "pay_as_you_go",
                Some(false) => "consent_required",
                None => "exhausted",
            }
        }
        Some(AiCreditExhaustionPolicy::MeteredOverage) => "pay_as_you_go",
        Some(_) => "exhausted",
    }
}

/// When a pool's free grant renews: the next UTC month for the monthly pool, never otherwise.
fn pool_resets_at(pool: TrialQuotaPool, now: chrono::DateTime<Utc>) -> Option<String> {
    use chrono::TimeZone;

    if !pool.is_monthly() {
        return None;
    }
    let (year, month) = if now.month() == 12 {
        (now.year() + 1, 1)
    } else {
        (now.year(), now.month() + 1)
    };
    Utc.with_ymd_and_hms(year, month, 1, 0, 0, 0)
        .single()
        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// The org whose subscription period `GET /ai/usage` shows: only in `pay_as_you_go`, the payer's.
fn billing_period_org<'a>(
    mode: &str,
    payer_org_id: Option<&'a str>,
    org_id: &'a str,
) -> Option<&'a str> {
    (mode == "pay_as_you_go").then_some(payer_org_id.unwrap_or(org_id))
}

/// Current period end of the Stripe subscription billing `billing_org`, if one can be read.
async fn billing_period_end(billing_org: &str) -> Option<String> {
    use o2_enterprise::enterprise::cloud::billings::{self, MeteringProvider};

    let billing = billings::get_billing_by_org_id(billing_org)
        .await
        .inspect_err(|e| log::warn!("[TRIAL_QUOTA] billing read failed for org={billing_org}: {e}"))
        .ok()??;
    if billing.provider != MeteringProvider::Stripe {
        return None;
    }
    let sub_id = billing.subscription_id.filter(|id| !id.is_empty())?;
    let now = Utc::now().timestamp();
    // Bound first so the read guard is released before the write below.
    let cached = cached_period_end(SUBSCRIPTION_PERIOD_END.read().get(&sub_id).copied(), now);
    let end = match cached {
        Some(end) => end,
        None => {
            let end = fetch_period_end(&sub_id, billing_org).await;
            let lookup = PeriodEndLookup {
                end,
                fetched_at: now,
            };
            SUBSCRIPTION_PERIOD_END.write().insert(sub_id, lookup);
            end.filter(|end| *end > now)
        }
    }?;
    chrono::DateTime::from_timestamp(end, 0)
        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// The Stripe period end, or `None` on an error, a timeout or a zero end.
async fn fetch_period_end(sub_id: &str, billing_org: &str) -> Option<i64> {
    let read = o2_enterprise::enterprise::cloud::billings::get_stripe_subscription(sub_id);
    match tokio::time::timeout(STRIPE_READ_TIMEOUT, read).await {
        Ok(Ok(sub)) => Some(sub.current_period_end).filter(|end| *end > 0),
        Ok(Err(e)) => {
            log::warn!("[TRIAL_QUOTA] subscription read failed for org={billing_org}: {e}");
            None
        }
        Err(_) => {
            log::warn!("[TRIAL_QUOTA] subscription read timed out for org={billing_org}");
            None
        }
    }
}

/// `None` when `lookup` must be refetched; otherwise the end to show, never one already past.
fn cached_period_end(lookup: Option<PeriodEndLookup>, now: i64) -> Option<Option<i64>> {
    let lookup = lookup?;
    let ahead = lookup.end.filter(|end| *end > now);
    let ttl = if ahead.is_some() {
        PERIOD_END_TTL_SECS
    } else {
        PERIOD_END_RETRY_SECS
    };
    (now - lookup.fetched_at < ttl).then_some(ahead)
}

fn rfc3339_from_micros(micros: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_micros(micros)
        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// The exhaustion policy is a property of the org's billing, not of the pool, so the AI-named
/// resolver below is correct for every pool.
pub async fn get_pool_usage(org_id: &str, pool: TrialQuotaPool) -> PoolUsageResponse {
    let limit = get_pool_limit(org_id, pool);
    let in_memory_used = get_pool_used(org_id, pool);
    // Scoped to THIS pool's feature rows: summing every row of the org would
    // report synthetics step consumption as AI credits used.
    let db_used = match infra::table::trial_quota_usage::get_total_usage_for_org(
        org_id,
        pool.feature_keys(),
    )
    .await
    {
        Ok(total) => {
            log::info!(
                "[TRIAL_QUOTA] get_pool_usage: org={} pool={} db_total={} in_memory_total={} pool_limit={}",
                org_id,
                pool.key(),
                total,
                in_memory_used,
                limit,
            );
            // Clamped: a refund flushes as a NEGATIVE delta with no portable
            // SQL floor, and `as u64` on it reads as 18 quintillion used.
            total.max(0) as u64
        }
        Err(e) => {
            log::warn!(
                "[TRIAL_QUOTA] get_pool_usage: org={} pool={} DB read failed (falling back to cache={}): {e}",
                org_id,
                pool.key(),
                in_memory_used,
            );
            in_memory_used
        }
    };

    let used = db_used.max(in_memory_used);
    let remaining = limit.saturating_sub(used);
    use o2_enterprise::enterprise::cloud::ai_credits::{
        AiCreditBillingResolution, AiCreditExhaustionPolicy, resolve_ai_credit_billing,
    };

    // A billing lookup failure stays fail-closed as subscription-required.
    let billing = if remaining == 0 {
        Some(
            resolve_ai_credit_billing(org_id)
                .await
                .unwrap_or(AiCreditBillingResolution {
                    policy: AiCreditExhaustionPolicy::SubscriptionRequired,
                    payer_org_id: None,
                }),
        )
    } else {
        None
    };
    let exhaustion_policy = billing.as_ref().map(|billing| billing.policy);
    let requires_additional_credits =
        exhaustion_policy.is_some_and(|policy| policy.requires_additional_credits());
    let consent_effective = if exhaustion_policy
        .is_some_and(|policy| policy.allows_metered_overage() && pool == TrialQuotaPool::AiCredits)
    {
        resolve_paid_overage(org_id, pool)
            .await
            .ok()
            .map(|resolution| resolution.effective())
    } else {
        None
    };
    let mode = pool_usage_mode(exhaustion_policy, pool, consent_effective);
    let payer_org_id = billing.and_then(|billing| billing.payer_org_id);
    let billing_period_end = match billing_period_org(mode, payer_org_id.as_deref(), org_id) {
        Some(billing_org) => billing_period_end(billing_org).await,
        None => None,
    };

    PoolUsageResponse {
        pool: pool.key().to_string(),
        mode: mode.to_string(),
        used,
        limit,
        remaining,
        requires_additional_credits,
        payer_org_id,
        resets_at: pool_resets_at(pool, Utc::now()),
        billing_period_end,
    }
}

impl From<PoolUsageResponse> for AiUsageResponse {
    fn from(usage: PoolUsageResponse) -> Self {
        Self {
            mode: usage.mode,
            credits_used: usage.used,
            credits_limit: usage.limit,
            credits_remaining: usage.remaining,
            requires_additional_credits: usage.requires_additional_credits,
            payer_org_id: usage.payer_org_id,
            used_by_feature: None,
            resets_at: usage.resets_at,
            billing_period_end: usage.billing_period_end,
            costs: AiCreditCosts {
                chat: TrialQuotaFeature::AiChat.cost(),
                incident: TrialQuotaFeature::NewIncident.cost(),
                incident_reanalysis: TrialQuotaFeature::IncidentReAnalysis.cost(),
            },
        }
    }
}

/// AI usage in the `credits_*` field names the AI route and UI consume.
pub async fn get_usage(org_id: &str) -> AiUsageResponse {
    let pool = TrialQuotaPool::AiCredits;
    let mut usage: AiUsageResponse = get_pool_usage(org_id, pool).await.into();
    usage.used_by_feature =
        infra::table::trial_quota_usage::get_usage_by_feature(org_id, pool.feature_keys())
            .await
            .inspect_err(|e| log::warn!("[TRIAL_QUOTA] get_usage: org={org_id} breakdown: {e}"))
            .ok()
            .map(|rows| {
                let used = |feature: TrialQuotaFeature| {
                    let total: i64 = rows
                        .iter()
                        .filter(|(key, _)| key == feature.feature_key())
                        .map(|(_, count)| count)
                        .sum();
                    // Clamped like the pool total: a refund can flush a negative delta.
                    total.max(0) as u64
                };
                AiCreditCosts {
                    // A handoff summary is priced as a chat turn, so it shows as chat usage.
                    chat: used(TrialQuotaFeature::AiChat) + used(TrialQuotaFeature::HandoffSummary),
                    incident: used(TrialQuotaFeature::NewIncident),
                    incident_reanalysis: used(TrialQuotaFeature::IncidentReAnalysis),
                }
            });
    usage
}

/// Drops this node's cached period ends, for when a Stripe webhook says a subscription changed.
pub fn forget_billing_periods() {
    SUBSCRIPTION_PERIOD_END.write().clear();
}

/// The `used` that [`get_pool_usage`] reports, but an error instead of the cache when the DB fails.
pub async fn get_pool_used_from_db(
    org_id: &str,
    pool: TrialQuotaPool,
) -> Result<u64, anyhow::Error> {
    let total =
        infra::table::trial_quota_usage::get_total_usage_for_org(org_id, pool.feature_keys())
            .await?;
    Ok((total.max(0) as u64).max(get_pool_used(org_id, pool)))
}

/// A lowered allowance below the pool's usage needs `force`; raising one is never refused.
pub fn limit_is_below_usage(used: u64, current_limit: u64, new_limit: u64, force: bool) -> bool {
    !force && new_limit < used && new_limit < current_limit
}

/// Get the current usage percentage for an org (0–100, clamped).
pub fn get_quota_percentage(org_id: &str) -> u8 {
    let pool = TrialQuotaPool::AiCredits;
    let limit = get_pool_limit(org_id, pool);
    if limit == 0 {
        return 100;
    }
    let used = get_pool_used(org_id, pool);
    let pct = (used * 100 / limit).min(100);
    pct as u8
}

/// Returns the next checkpoint to notify for the org, or None if already notified.
///
/// Walks the QUOTA_CHECKPOINTS list and returns the highest checkpoint that
/// the org's usage has reached but hasn't been notified about yet.
pub async fn get_pending_checkpoint(org_id: &str) -> Option<u8> {
    let pct = get_quota_percentage(org_id);
    let already_notified = infra::table::trial_quota_usage::get_notified_checkpoint(org_id)
        .await
        .unwrap_or(0) as u8;
    pending_checkpoint_from(pct, already_notified)
}

/// Compute the pending checkpoint given a pre-fetched usage percentage and
/// already-notified level. This is the DB-free, sync part of
/// `get_pending_checkpoint` — used by `check_all_orgs_ai_quota` which
/// pre-fetches all checkpoints in a single query to avoid N+1 DB round-trips.
pub fn pending_checkpoint_from(pct: u8, already_notified: u8) -> Option<u8> {
    // Find the highest checkpoint that the org has reached
    let mut highest_reached: Option<u8> = None;
    for &cp in QUOTA_CHECKPOINTS {
        if pct >= cp && cp > already_notified {
            highest_reached = Some(cp);
        }
    }
    highest_reached
}

/// Atomically mark ONE pool's checkpoint as notified for an org in the DB.
/// Returns true if this pod won the update (no other pod set it first).
pub async fn mark_checkpoint_notified(org_id: &str, checkpoint: u8, features: &[&str]) -> bool {
    match infra::table::trial_quota_usage::update_notified_checkpoint(
        org_id,
        checkpoint as i16,
        features,
    )
    .await
    {
        Ok(updated) => updated,
        Err(e) => {
            log::error!("[AI_QUOTA] Failed to persist checkpoint for org={org_id}: {e}");
            false
        }
    }
}

/// Reset checkpoint tracking for ONE pool of an org (e.g., when its grant is raised).
pub async fn reset_checkpoint(org_id: &str, features: &[&str]) {
    if let Err(e) =
        infra::table::trial_quota_usage::reset_notified_checkpoint(org_id, features).await
    {
        log::error!("[TRIAL_QUOTA] Failed to reset checkpoint for org={org_id}: {e}");
    }
}

/// Fold `trial_quota_usage` rows into per-`(org, pool)` totals and limits, both
/// keyed by [`scope`]. Split out of [`init_from_db`] so the row-to-pool
/// decision is testable without a database.
fn fold_db_records(
    records: &[infra::table::entity::trial_quota_usage::Model],
) -> (HashMap<String, u64>, HashMap<String, u64>) {
    // Sum per-feature counts into per-POOL totals; folding per ORG is what made
    // the two grants one.
    let mut totals: HashMap<String, u64> = HashMap::new();
    let mut limits: HashMap<String, u64> = HashMap::new();
    for record in records {
        // A row this build does not recognise belongs to a pool it does not
        // have; counting it against another pool spends the wrong grant.
        let Some(pool) = TrialQuotaPool::from_key_of_feature(&record.feature) else {
            continue;
        };
        let key = scope(&record.org_id, pool);
        // A refund flushes as a NEGATIVE delta added verbatim, so a row can sit
        // below zero. Read as zero rather than wrapped into an astronomical
        // `u64` that would exhaust the org forever.
        *totals.entry(key.clone()).or_default() += record.usage_count.max(0) as u64;
        if let Some(limit) = record.usage_limit
            && let Ok(limit) = u64::try_from(limit)
        {
            limits
                .entry(key)
                .and_modify(|current| *current = (*current).max(limit))
                .or_insert(limit);
        }
    }
    (totals, limits)
}

/// Initialize quota from DB on node startup.
/// Loads all quota records into the in-memory counters.
pub async fn init_from_db() {
    match infra::table::trial_quota_usage::load_all().await {
        Ok(records) => {
            // Find the max updated_at across all rows — this is our watermark.
            // NATS messages with timestamp <= this are already in the DB snapshot.
            let max_updated_at = records.iter().map(|r| r.updated_at).max().unwrap_or(0);
            INIT_WATERMARK.store(max_updated_at, Ordering::Relaxed);

            let (scope_totals, scope_limits) = fold_db_records(&records);

            {
                let mut map = ORG_USAGE.write();
                for (key, total) in scope_totals {
                    map.insert(key, AtomicU64::new(total));
                }
            }
            *ORG_LIMITS.write() = scope_limits;
            *ORG_PAID_OVERAGE.write() = fold_paid_overage(records.iter().map(|record| {
                (
                    record.org_id.as_str(),
                    record.feature.as_str(),
                    record.paid_overage_enabled,
                )
            }));

            log::info!(
                "[TRIAL_QUOTA] Loaded {} quota records from DB, watermark={}",
                records.len(),
                max_updated_at,
            );
        }
        Err(e) => {
            log::error!("[TRIAL_QUOTA] Failed to load quota from DB: {e}");
        }
    }
}

/// One org's synthetics spend and the grant it was spent against, per pool.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SyntheticsQuota {
    pub browser_used: u64,
    pub browser_limit: u64,
    pub protocol_used: u64,
    pub protocol_limit: u64,
    pub status_used: u64,
    pub status_limit: u64,
}

/// Every `trial_quota_usage.feature` value that spends from a synthetics pool.
///
/// Composed from the pools' own `feature_keys`, never hand-written: it has to
/// carry the pre-split `synthetics_steps`, or an org whose protocol usage
/// predates the split reads `used = 0` and is handed the grant a second time.
pub fn all_synthetics_features() -> Vec<&'static str> {
    TrialQuotaPool::ALL_POOLS
        .iter()
        .filter(|pool| pool.is_synthetics())
        .flat_map(|pool| pool.feature_keys().iter().copied())
        .collect()
}

/// Steps left in each requested org's synthetics grants — SPEC §6.6, ONE read.
///
/// An org missing from the answer is UNGATED at the scheduler, so a failed read
/// returns nothing at all rather than a map of zeroes.
pub async fn synthetics_remaining_for_orgs(org_ids: Vec<String>) -> HashMap<String, StepRemaining> {
    let Some(rows) = read_synthetics_rows(&org_ids).await else {
        return HashMap::new();
    };
    fold_synthetics_remaining(&org_ids, &rows, current_month())
}

/// The month the monthly pool is spending right now, UTC.
fn current_month() -> i32 {
    config::utils::time::month_of(config::utils::time::now_micros())
}

/// Each requested org's synthetics spend and grant, for the `_meta` org listing — SPEC §11 #5.
///
/// A failed read answers with nothing: this node's own counters are not the source of truth.
pub async fn synthetics_quota_for_orgs(org_ids: Vec<String>) -> HashMap<String, SyntheticsQuota> {
    let Some(rows) = read_synthetics_rows(&org_ids).await else {
        return HashMap::new();
    };
    fold_synthetics_quota(&org_ids, &rows, current_month())
}

/// The rows both batched readers fold — `None` when the table cannot be reached.
async fn read_synthetics_rows(
    org_ids: &[String],
) -> Option<Vec<infra::table::entity::trial_quota_usage::Model>> {
    let conn = infra::db::get_orm_client_ro().await;
    let rows = match infra::table::trial_quota_usage::get_for_orgs(
        conn,
        org_ids,
        &all_synthetics_features(),
    )
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            log::error!("[TRIAL_QUOTA] synthetics counter read failed: {e}");
            return None;
        }
    };
    Some(rows)
}

pub(crate) fn fold_synthetics_remaining(
    org_ids: &[String],
    rows: &[infra::table::entity::trial_quota_usage::Model],
    month: i32,
) -> HashMap<String, StepRemaining> {
    fold_synthetics_quota(org_ids, rows, month)
        .into_iter()
        .map(|(org_id, quota)| {
            (
                org_id,
                // A lowered limit leaves usage above it, so a plain subtraction is a panic.
                StepRemaining {
                    browser: quota.browser_limit.saturating_sub(quota.browser_used),
                    protocol: quota.protocol_limit.saturating_sub(quota.protocol_used),
                    status: quota.status_limit.saturating_sub(quota.status_used),
                },
            )
        })
        .collect()
}

/// The spend and the grant every requested org's rows resolve to, per pool — the one place
/// either reader decides what an org's effective limit is.
pub(crate) fn fold_synthetics_quota(
    org_ids: &[String],
    rows: &[infra::table::entity::trial_quota_usage::Model],
    month: i32,
) -> HashMap<String, SyntheticsQuota> {
    let mut used: HashMap<(&str, TrialQuotaPool), u64> = HashMap::new();
    let mut limits: HashMap<(&str, TrialQuotaPool), u64> = HashMap::new();
    for row in rows {
        let Some(pool) = TrialQuotaPool::from_key_of_feature(&row.feature) else {
            continue;
        };
        // The limit is an admin override that outlives every reset, so it is read either way.
        if let Some(limit) = row.usage_limit.and_then(|l| u64::try_from(l).ok()) {
            limits
                .entry((row.org_id.as_str(), pool))
                .and_modify(|current| *current = (*current).max(limit))
                .or_insert(limit);
        }
        // A monthly row from a closed month has already been forgiven, so its spend reads as 0.
        let spent = if pool.is_monthly() && row.period != month {
            0
        } else {
            u64::try_from(row.usage_count).unwrap_or(0)
        };
        let entry = used.entry((row.org_id.as_str(), pool)).or_default();
        *entry = entry.saturating_add(spent);
    }

    org_ids
        .iter()
        .map(|org_id| {
            let spent = |pool| {
                // The row's override beats `ORG_LIMITS`, which is empty until the first refresh.
                let limit = limits
                    .get(&(org_id.as_str(), pool))
                    .copied()
                    .unwrap_or_else(|| get_pool_limit(org_id, pool));
                (
                    used.get(&(org_id.as_str(), pool)).copied().unwrap_or(0),
                    limit,
                )
            };
            let (browser_used, browser_limit) = spent(TrialQuotaPool::SyntheticsBrowserSteps);
            let (protocol_used, protocol_limit) = spent(TrialQuotaPool::SyntheticsProtocolSteps);
            let (status_used, status_limit) = spent(TrialQuotaPool::SyntheticsStatusProtocol);
            (
                org_id.clone(),
                SyntheticsQuota {
                    browser_used,
                    browser_limit,
                    protocol_used,
                    protocol_limit,
                    status_used,
                    status_limit,
                },
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // These exercise process-global counters, so every test owns a UNIQUE org
    // id — sharing one makes them order-dependent under `cargo test`'s
    // parallelism.

    /// A per-test org with an explicit pool size, not the deployment default.
    fn steps_org(name: &str, limit: u64) -> String {
        let org_id = format!("pool-test-{name}");
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsBrowserSteps, limit);
        org_id
    }

    /// Position of a pool in `ALL_POOLS`, exhaustive so a new variant must claim an index here.
    fn ordinal(pool: TrialQuotaPool) -> usize {
        match pool {
            TrialQuotaPool::AiCredits => 0,
            TrialQuotaPool::SyntheticsBrowserSteps => 1,
            TrialQuotaPool::SyntheticsProtocolSteps => 2,
            TrialQuotaPool::SyntheticsStatusProtocol => 3,
        }
    }

    const STEPS: TrialQuotaFeature = TrialQuotaFeature::SyntheticsBrowserSteps;

    /// The argument text of the first `needle` call in `body`, matched by paren balance.
    fn call_args<'a>(body: &'a str, needle: &str) -> &'a str {
        let at = body
            .find(needle)
            .unwrap_or_else(|| panic!("`{needle}` must be called here"))
            + needle.len();
        let mut depth = 1usize;
        for (offset, ch) in body[at..].char_indices() {
            match ch {
                '(' => depth += 1,
                ')' if depth == 1 => return &body[at..at + offset],
                ')' => depth -= 1,
                _ => {}
            }
        }
        panic!("`{needle}` call is never closed");
    }

    /// rustfmt is free to break an argument list across lines, so every scan of one compares
    /// against this.
    fn without_whitespace(text: &str) -> String {
        text.chars().filter(|c| !c.is_whitespace()).collect()
    }

    /// Every `.rs` file under the workspace `src/` that mentions one of `needles`, comments
    /// stripped.
    fn workspace_code_mentioning(needles: &[String]) -> Vec<(String, String)> {
        let mut found = Vec::new();
        let mut stack = vec![std::path::PathBuf::from(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/.."
        ))];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                if path.extension().and_then(|ext| ext.to_str()) != Some("rs") {
                    continue;
                }
                let Ok(text) = std::fs::read_to_string(&path) else {
                    continue;
                };
                if !needles.iter().any(|needle| text.contains(needle.as_str())) {
                    continue;
                }
                let code = text
                    .lines()
                    .filter(|line| !line.trim_start().starts_with("//"))
                    .collect::<Vec<_>>()
                    .join("\n");
                found.push((path.display().to_string(), code));
            }
        }
        found
    }

    /// Every workspace call of `needles` as `(path, argument text)`; a definition proves nothing
    /// about what a caller passes, so the `fn` that declares one is skipped.
    fn workspace_call_sites(needles: &[String]) -> Vec<(String, String)> {
        let mut sites = Vec::new();
        for (path, code) in &workspace_code_mentioning(needles) {
            for needle in needles {
                let mut rest = code.as_str();
                while let Some(at) = rest.find(needle.as_str()) {
                    let start = code.len() - rest.len() + at;
                    rest = &rest[at..];
                    if !code[..start].trim_end().ends_with("fn") {
                        sites.push((path.clone(), call_args(rest, needle).to_string()));
                    }
                    rest = &rest[needle.len()..];
                }
            }
        }
        sites
    }

    /// `TrialQuotaFeature::pool` and `TrialQuotaPool::feature_keys` MUST agree,
    /// or a feature deducts from one pool and reports into another in the table.
    #[test]
    fn every_feature_is_listed_by_its_own_pool() {
        for feature in [
            TrialQuotaFeature::AiChat,
            TrialQuotaFeature::HandoffSummary,
            TrialQuotaFeature::NewIncident,
            TrialQuotaFeature::IncidentReAnalysis,
            TrialQuotaFeature::SyntheticsBrowserSteps,
            TrialQuotaFeature::SyntheticsProtocolSteps,
        ] {
            let pool = feature.pool();
            assert!(
                pool.feature_keys().contains(&feature.feature_key()),
                "{feature} deducts from {} but is not one of its feature_keys",
                pool.key(),
            );
            assert_eq!(
                TrialQuotaPool::from_key_of_feature(feature.feature_key()),
                Some(pool),
                "{feature} must resolve back to its own pool from the DB key",
            );
        }

        // A key listed by two pools resolves to the first, and the other's counter is never read.
        for pool in TrialQuotaPool::ALL_POOLS {
            for key in pool.feature_keys() {
                assert_eq!(
                    TrialQuotaPool::from_key_of_feature(key),
                    Some(*pool),
                    "`{key}` is listed by {} but resolves elsewhere",
                    pool.key(),
                );
            }
        }
    }

    #[test]
    fn ai_and_synthetics_pools_do_not_drain_each_other() {
        let org_id = format!("pool-test-{}", "isolation");
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsBrowserSteps, 100);
        set_cached_limit(&org_id, TrialQuotaPool::AiCredits, 100);

        assert!(try_deduct_units(&org_id, STEPS, 100).is_ok());
        assert_eq!(
            get_remaining_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            0
        );

        assert_eq!(
            get_remaining_for_pool(&org_id, TrialQuotaPool::AiCredits),
            100
        );
        assert!(try_deduct_units(&org_id, TrialQuotaFeature::AiChat, 1).is_ok());

        assert_eq!(
            get_used_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            100
        );
    }

    #[test]
    fn scope_keys_cannot_collide_across_orgs_or_pools() {
        assert_ne!(
            scope("acme", TrialQuotaPool::AiCredits),
            scope("acme", TrialQuotaPool::SyntheticsBrowserSteps),
        );
        assert_ne!(
            scope("acme", TrialQuotaPool::AiCredits),
            scope("acme_ai_credits", TrialQuotaPool::AiCredits),
        );
    }

    #[test]
    fn scope_keys_are_readable_and_unambiguous() {
        assert_eq!(
            scope("acme", TrialQuotaPool::AiCredits),
            "4:acme:ai_credits"
        );
        let org = "acme:ai_credits";
        let prefix = format!("{}:acme:", "acme".len());
        assert!(!scope(org, TrialQuotaPool::AiCredits).starts_with(&prefix));
    }

    #[test]
    fn evict_org_drops_only_that_orgs_scopes() {
        let gone = "evict-gone";
        let kept = "evict-gone2";
        for org in [gone, kept] {
            set_cached_limit(org, TrialQuotaPool::AiCredits, 7);
            apply_to_pool_counter(org, TrialQuotaPool::SyntheticsBrowserSteps, 3);
            set_cached_paid_overage(org, TrialQuotaPool::AiCredits, true);
        }
        let epoch = ORG_PAID_OVERAGE_EPOCH.load(Ordering::Acquire);
        evict_org(gone);
        assert!(ORG_PAID_OVERAGE_EPOCH.load(Ordering::Acquire) > epoch);
        assert_eq!(
            get_pool_limit(gone, TrialQuotaPool::AiCredits),
            TrialQuotaPool::AiCredits.default_limit()
        );
        assert_eq!(
            get_pool_used(gone, TrialQuotaPool::SyntheticsBrowserSteps),
            0
        );
        assert!(!get_paid_overage_enabled_for_pool(
            gone,
            TrialQuotaPool::AiCredits
        ));
        assert_eq!(get_pool_limit(kept, TrialQuotaPool::AiCredits), 7);
        assert_eq!(
            get_pool_used(kept, TrialQuotaPool::SyntheticsBrowserSteps),
            3
        );
        assert!(get_paid_overage_enabled_for_pool(
            kept,
            TrialQuotaPool::AiCredits
        ));
    }

    /// §4.2: this path must emit NO step event. It cannot know browser from
    /// protocol, and guessing would invoice at the wrong rate — the real events
    /// come from `job_api::events_for_ack`.
    #[test]
    fn synthetics_feature_emits_no_step_event_of_its_own() {
        assert_eq!(STEPS.usage_event(), None);
        assert_eq!(STEPS.feature_key(), "synthetics_browser_steps");
        assert_eq!(STEPS.pool(), TrialQuotaPool::SyntheticsBrowserSteps);
        // One unit is one step; any per-step cost but 1 rescales the §6.1 grant.
        assert_eq!(STEPS.cost(), 1);
    }

    /// All or nothing: a partial deduct would start a run the grant cannot pay for.
    #[test]
    fn a_deduct_that_does_not_fit_takes_nothing() {
        let org_id = steps_org("partial", 10);
        assert!(try_deduct_units(&org_id, STEPS, 14).is_err());
        assert_eq!(
            get_used_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            0
        );
        assert!(try_deduct_units(&org_id, STEPS, 10).is_ok());
        assert_eq!(
            get_remaining_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            0
        );
    }

    /// T32 / E17 — raising the limit re-opens the org immediately, with no
    /// restart and no re-init.
    #[test]
    fn t32_raising_the_limit_reopens_an_exhausted_org_without_a_restart() {
        let org_id = steps_org("t32", 10);
        assert!(try_deduct_units(&org_id, STEPS, 10).is_ok());
        assert!(try_deduct_units(&org_id, STEPS, 1).is_err());

        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsBrowserSteps, 50);
        assert!(try_deduct_units(&org_id, STEPS, 1).is_ok());
        assert_eq!(
            get_remaining_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            39
        );
    }

    #[test]
    fn t32_the_ha_queue_carries_the_new_limit_to_every_other_node() {
        let org_id = steps_org("t32-ha", 10);
        assert!(try_deduct_units(&org_id, STEPS, 10).is_ok());
        assert!(try_deduct_units(&org_id, STEPS, 1).is_err());

        apply_ha_msg(&TrialQuotaHaMsg {
            org_id: org_id.clone(),
            cost: 0,
            usage_limit: Some(50),
            pool: Some(TrialQuotaPool::SyntheticsBrowserSteps.key().to_string()),
            paid_overage_enabled: None,
            delta: 0,
            source_node: LOCAL_NODE.clone(),
            timestamp: 1,
        })
        .expect("a pool this build has must be applied");

        assert_eq!(
            get_limit_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            50
        );
        assert!(try_deduct_units(&org_id, STEPS, 1).is_ok());
        assert_eq!(
            get_limit_for_pool(&org_id, TrialQuotaPool::AiCredits),
            TrialQuotaPool::AiCredits.default_limit(),
        );
    }

    /// T33 / E23 — the pool is one-time, so a month boundary does nothing.
    ///
    /// The pool API takes no time input at all, so the only way a boundary could
    /// reset it is code that reads one; the next test pins that absence.
    #[test]
    fn t33_a_month_boundary_leaves_the_one_time_pool_unchanged() {
        let org_id = steps_org("t33", 100);
        assert!(try_deduct_units(&org_id, STEPS, 60).is_ok());
        let before = get_used_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps);

        // None of these reads takes a timestamp, so none of them can reset.
        assert_eq!(
            get_used_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            before
        );
        assert_eq!(
            get_remaining_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            40
        );
        assert_eq!(
            get_limit_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            100
        );
        // A grant that reset would let 60 more through on top of 60.
        assert!(try_deduct_units(&org_id, STEPS, 41).is_err());
        assert!(try_deduct_units(&org_id, STEPS, 40).is_ok());
        assert_eq!(
            get_remaining_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            0
        );
    }

    fn ha(cost: u64, pool: Option<&str>, delta: i64) -> TrialQuotaHaMsg {
        TrialQuotaHaMsg {
            org_id: "acme".to_string(),
            cost,
            usage_limit: None,
            paid_overage_enabled: None,
            pool: pool.map(str::to_string),
            delta,
            source_node: LOCAL_NODE.clone(),
            timestamp: 1,
        }
    }

    /// Consent is ONE value per pool. A missing entry reads `false`, and the
    /// value is never assembled from the backing rows.
    #[test]
    fn cumulative_paid_overage_is_one_value_per_pool() {
        let org_id = "paid-overage-cumulative";
        assert!(!get_paid_overage_enabled_for_pool(
            org_id,
            TrialQuotaPool::AiCredits
        ));

        set_cached_paid_overage(org_id, TrialQuotaPool::AiCredits, true);
        assert!(get_paid_overage_enabled_for_pool(
            org_id,
            TrialQuotaPool::AiCredits
        ));
        // A sibling pool is untouched by an AI Credits write.
        assert!(!get_paid_overage_enabled_for_pool(
            org_id,
            TrialQuotaPool::SyntheticsBrowserSteps
        ));

        set_cached_paid_overage(org_id, TrialQuotaPool::AiCredits, false);
        assert!(!get_paid_overage_enabled_for_pool(
            org_id,
            TrialQuotaPool::AiCredits
        ));
    }

    /// Reconciliation seeds the pool from its PRIMARY feature row only. A
    /// secondary key — the pre-split `synthetics_steps` is the live example —
    /// must not get a vote, or extending a pool would revoke granted consent.
    #[test]
    fn reconciliation_reads_only_the_primary_feature_row() {
        let protocol = TrialQuotaPool::SyntheticsProtocolSteps;
        let [primary, secondary] = [protocol.feature_keys()[0], protocol.feature_keys()[1]];

        let values = fold_paid_overage([
            ("acme", primary, true),
            ("acme", secondary, false),
            ("acme", "a_feature_this_build_lacks", true),
        ]);

        assert_eq!(values.get(&scope("acme", protocol)), Some(&true));
        assert_eq!(values.len(), 1, "only the primary row seeds a pool");
    }

    /// The design's forward-compatibility guarantee: a pool that GAINS a
    /// feature key keeps the consent its orgs already gave.
    #[test]
    fn extending_a_pool_never_revokes_existing_consent() {
        let org_id = "paid-overage-extended-pool";
        let ai = TrialQuotaPool::AiCredits;
        let values = fold_paid_overage([(org_id, ai.feature_keys()[0], true)]);
        ORG_PAID_OVERAGE.write().extend(values);

        // Every other backing row is absent, as when a fourth AI feature ships.
        assert!(get_paid_overage_enabled_for_pool(org_id, ai));
    }

    #[test]
    fn paid_overage_effective_requires_eligibility_and_every_billing_org() {
        use PaidOverageBillingStatus::{AdditionalCreditsRequired, Eligible, SubscriptionRequired};

        let cases = [
            (Eligible, true, None, true),
            (Eligible, false, None, false),
            (Eligible, true, Some(true), true),
            (Eligible, true, Some(false), false),
            (Eligible, false, Some(true), false),
            (SubscriptionRequired, true, None, false),
            (SubscriptionRequired, true, Some(true), false),
            (AdditionalCreditsRequired, true, None, false),
            (AdditionalCreditsRequired, true, Some(true), false),
        ];

        for (billing_status, organization_enabled, payer_enabled, expected) in cases {
            assert_eq!(
                paid_overage_is_effective(billing_status, organization_enabled, payer_enabled),
                expected,
                "{billing_status:?}, org={organization_enabled}, payer={payer_enabled:?}",
            );
        }
    }

    #[test]
    fn exhausted_ai_usage_mode_fails_closed_until_consent_is_effective() {
        use o2_enterprise::enterprise::cloud::ai_credits::AiCreditExhaustionPolicy::{
            AdditionalCreditsRequired, MeteredOverage, SubscriptionRequired,
        };

        assert_eq!(
            pool_usage_mode(None, TrialQuotaPool::AiCredits, None),
            "free"
        );
        assert_eq!(
            pool_usage_mode(Some(MeteredOverage), TrialQuotaPool::AiCredits, Some(false)),
            "consent_required"
        );
        assert_eq!(
            pool_usage_mode(Some(MeteredOverage), TrialQuotaPool::AiCredits, Some(true)),
            "pay_as_you_go"
        );
        assert_eq!(
            pool_usage_mode(Some(MeteredOverage), TrialQuotaPool::AiCredits, None),
            "exhausted"
        );
        assert_eq!(
            pool_usage_mode(
                Some(MeteredOverage),
                TrialQuotaPool::SyntheticsBrowserSteps,
                None,
            ),
            "pay_as_you_go"
        );
        assert_eq!(
            pool_usage_mode(
                Some(SubscriptionRequired),
                TrialQuotaPool::AiCredits,
                Some(true),
            ),
            "exhausted"
        );
        assert_eq!(
            pool_usage_mode(
                Some(AdditionalCreditsRequired),
                TrialQuotaPool::AiCredits,
                Some(true),
            ),
            "exhausted"
        );
    }

    /// Reconciliation must not revert a consent write that landed while its
    /// snapshot was in flight — the rows it read are already stale.
    #[test]
    fn reconciliation_keeps_a_write_that_raced_its_snapshot() {
        let org_id = "paid-overage-raced";
        let ai = TrialQuotaPool::AiCredits;

        let epoch = ORG_PAID_OVERAGE_EPOCH.load(Ordering::Acquire);
        // The admin enables consent after the snapshot was taken.
        set_cached_paid_overage(org_id, ai, true);
        assert_ne!(
            ORG_PAID_OVERAGE_EPOCH.load(Ordering::Acquire),
            epoch,
            "a consent write must bump the epoch"
        );

        // The stale snapshot still says disabled; applying it would revoke consent.
        let stale = fold_paid_overage([(org_id, ai.feature_keys()[0], false)]);
        if ORG_PAID_OVERAGE_EPOCH.load(Ordering::Acquire) == epoch {
            ORG_PAID_OVERAGE.write().extend(stale);
        }
        assert!(get_paid_overage_enabled_for_pool(org_id, ai));
    }

    /// Consent rides the existing quota wire as one optional bool, resolved
    /// against the message's pool exactly like `usage_limit`.
    #[test]
    fn paid_overage_ha_sets_one_value_for_the_messages_pool() {
        let org_id = "paid-overage-ha";
        let mut msg = ha(0, Some(TrialQuotaPool::AiCredits.key()), 0);
        msg.org_id = org_id.to_string();
        msg.paid_overage_enabled = Some(true);

        apply_ha_msg(&msg).expect("AI credits is a known pool");
        assert!(get_paid_overage_enabled_for_pool(
            org_id,
            TrialQuotaPool::AiCredits
        ));

        msg.paid_overage_enabled = Some(false);
        apply_ha_msg(&msg).expect("AI credits is a known pool");
        assert!(!get_paid_overage_enabled_for_pool(
            org_id,
            TrialQuotaPool::AiCredits
        ));
    }

    /// An absent field means "unchanged", not "revoke".
    #[test]
    fn an_ha_message_without_consent_leaves_it_alone() {
        let org_id = "paid-overage-ha-silent";
        set_cached_paid_overage(org_id, TrialQuotaPool::AiCredits, true);

        let mut msg = ha(7, Some(TrialQuotaPool::AiCredits.key()), 7);
        msg.org_id = org_id.to_string();
        assert!(msg.paid_overage_enabled.is_none());
        apply_ha_msg(&msg).expect("AI credits is a known pool");

        assert!(get_paid_overage_enabled_for_pool(
            org_id,
            TrialQuotaPool::AiCredits
        ));
    }

    /// A node predating item 2.1 sends neither field; it meant an AI deduction.
    #[test]
    fn an_ha_message_without_a_pool_reads_as_ai_credits() {
        let msg = ha(50, None, 0);
        assert_eq!(msg.resolved_pool(), Some(TrialQuotaPool::AiCredits));
        assert_eq!(msg.resolved_delta(), 50);
    }

    /// A rolling deploy puts a newer node's pool key on this node's queue, and a limit
    /// defaulted to AI credits hands the org that pool's whole allowance in AI spend.
    #[test]
    fn an_ha_message_for_an_unknown_pool_is_ignored_not_defaulted() {
        let msg = ha(1, Some("something_new"), 1);
        assert_eq!(msg.resolved_pool(), None);

        let org_id = "pool-test-ha-unknown-pool";
        let before = get_limit_for_pool(org_id, TrialQuotaPool::AiCredits);
        assert!(
            apply_ha_msg(&TrialQuotaHaMsg {
                org_id: org_id.to_string(),
                cost: 0,
                usage_limit: Some(150_000),
                paid_overage_enabled: None,
                pool: Some("a_pool_a_newer_node_has".to_string()),
                delta: 1,
                source_node: LOCAL_NODE.clone(),
                timestamp: 1,
            })
            .is_none(),
            "an unknown pool key must not be applied to any pool this build does have",
        );
        assert_eq!(
            get_limit_for_pool(org_id, TrialQuotaPool::AiCredits),
            before,
            "the AI grant was resized by a message that was never about it",
        );
        assert_eq!(get_used_for_pool(org_id, TrialQuotaPool::AiCredits), 0);
    }

    #[test]
    fn an_ha_refund_travels_as_a_negative_delta() {
        let msg = ha_msg("acme", TrialQuotaPool::SyntheticsBrowserSteps, -10, None);
        assert_eq!(msg.delta, -10);
        // `cost` is the positive part, so an old node applies nothing, not a charge.
        assert_eq!(msg.cost, 0);
        assert_eq!(msg.resolved_delta(), -10);
        assert_eq!(
            msg.resolved_pool(),
            Some(TrialQuotaPool::SyntheticsBrowserSteps)
        );
    }

    #[test]
    fn an_ha_deduction_is_readable_by_a_node_that_predates_pool_scoping() {
        let msg = ha_msg("acme", TrialQuotaPool::SyntheticsBrowserSteps, 14, None);
        assert_eq!(
            msg.cost, 14,
            "an old node reads `cost` and must see the deduction"
        );
        assert_eq!(msg.delta, 14);
    }

    #[test]
    fn applying_a_remote_delta_moves_only_that_pool() {
        let org_id = steps_org("ha-delta", 1_000);
        apply_ha_msg(&TrialQuotaHaMsg {
            org_id: org_id.clone(),
            cost: 14,
            usage_limit: None,
            paid_overage_enabled: None,
            pool: Some(TrialQuotaPool::SyntheticsBrowserSteps.key().to_string()),
            delta: 14,
            source_node: LOCAL_NODE.clone(),
            timestamp: 1,
        })
        .expect("a pool this build has must be applied");
        assert_eq!(
            get_used_for_pool(&org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            14
        );
        assert_eq!(get_used_for_pool(&org_id, TrialQuotaPool::AiCredits), 0);
    }

    /// The two pools have their OWN deployment-wide defaults (item 2.5), and
    /// every other pool test installs an explicit limit, so nothing else covers
    /// this path — a synthetics grant sized from the AI knob would be a tenth.
    #[test]
    fn each_pool_has_its_own_deployment_default() {
        // A never-configured org, so nothing in ORG_LIMITS answers for it.
        let org_id = "pool-test-defaults-never-configured";
        let cfg = o2_enterprise::enterprise::common::config::get_config();

        assert_eq!(
            get_limit_for_pool(org_id, TrialQuotaPool::SyntheticsBrowserSteps),
            cfg.cloud.synthetics_free_browser_step_pool,
        );
        assert_eq!(
            get_limit_for_pool(org_id, TrialQuotaPool::SyntheticsProtocolSteps),
            cfg.cloud.synthetics_free_protocol_step_pool,
        );
        assert_eq!(
            get_limit_for_pool(org_id, TrialQuotaPool::SyntheticsStatusProtocol),
            cfg.cloud.synthetics_free_status_step_pool,
        );
        assert_eq!(
            get_limit_for_pool(org_id, TrialQuotaPool::AiCredits),
            cfg.cloud.ai_free_credit_pool,
        );
        // §6.1: 10,000 browser steps and 20,000 protocol; the AI pool is 1,000 credits.
        assert_eq!(cfg.cloud.synthetics_free_browser_step_pool, 10_000);
        assert_eq!(cfg.cloud.synthetics_free_protocol_step_pool, 20_000);
        // 43,200 protocol steps a month for status-page checks, and nothing for browser ones.
        assert_eq!(cfg.cloud.synthetics_free_status_step_pool, 43_200);
        // The three grants must not collapse onto one knob.
        assert_ne!(
            cfg.cloud.synthetics_free_browser_step_pool,
            cfg.cloud.synthetics_free_protocol_step_pool,
        );
        assert_ne!(
            cfg.cloud.synthetics_free_browser_step_pool,
            cfg.cloud.ai_free_credit_pool,
        );
        assert_ne!(
            cfg.cloud.synthetics_free_protocol_step_pool,
            cfg.cloud.ai_free_credit_pool,
        );
    }

    fn db_row(
        org_id: &str,
        feature: &str,
        usage_count: i64,
    ) -> infra::table::entity::trial_quota_usage::Model {
        infra::table::entity::trial_quota_usage::Model {
            period: 0,
            org_id: org_id.to_string(),
            feature: feature.to_string(),
            usage_count,
            usage_limit: None,
            paid_overage_enabled: false,
            updated_at: 0,
            notified_checkpoint: 0,
            paid_overage_enabled_by: None,
            paid_overage_enabled_at: None,
            paid_overage_disabled_by: None,
            paid_overage_disabled_at: None,
        }
    }

    /// A node that reloads its counters folded per ORG has one pool again the
    /// moment it restarts, and nothing at runtime would say so.
    #[test]
    fn the_startup_fold_keeps_the_pools_apart() {
        let rows = vec![
            db_row("acme", "ai_chat", 40),
            db_row("acme", "new_incident", 50),
            db_row("acme", "synthetics_browser_steps", 900),
            db_row("acme", "synthetics_protocol_steps", 700),
        ];
        let (totals, _) = fold_db_records(&rows);

        assert_eq!(
            totals.get(&scope("acme", TrialQuotaPool::AiCredits)),
            Some(&90),
            "the AI pool sums its own features and nothing else",
        );
        assert_eq!(
            totals.get(&scope("acme", TrialQuotaPool::SyntheticsBrowserSteps)),
            Some(&900),
        );
        assert_eq!(
            totals.get(&scope("acme", TrialQuotaPool::SyntheticsProtocolSteps)),
            Some(&700),
            "the two step grants are independent — one must not fold into the other",
        );
    }

    /// The pre-split `synthetics_steps` feature key. Existing rows must keep
    /// counting rather than resetting every org to a fresh grant, and they land
    /// on PROTOCOL so nobody is handed free browser capacity they never earned.
    #[test]
    fn the_startup_fold_reads_the_pre_split_key_as_protocol() {
        let rows = vec![db_row("acme", "synthetics_steps", 900)];
        let (totals, _) = fold_db_records(&rows);

        assert_eq!(
            totals.get(&scope("acme", TrialQuotaPool::SyntheticsProtocolSteps)),
            Some(&900),
        );
        assert_eq!(
            totals.get(&scope("acme", TrialQuotaPool::SyntheticsBrowserSteps)),
            None,
            "a legacy balance must not become free browser steps",
        );
    }

    /// Folding a NEWER node's unknown `feature` into a pool at random spends
    /// that pool's grant on usage that was never its own.
    #[test]
    fn the_startup_fold_skips_a_feature_it_does_not_recognise() {
        let rows = vec![
            db_row("acme", "ai_chat", 40),
            db_row("acme", "some_future_feature", 5_000),
        ];
        let (totals, _) = fold_db_records(&rows);

        assert_eq!(
            totals.get(&scope("acme", TrialQuotaPool::AiCredits)),
            Some(&40),
        );
        assert_eq!(
            totals.len(),
            1,
            "the unknown feature belongs to no pool here"
        );
    }

    /// A refund flushes as a negative delta added verbatim, so a row can sit
    /// below zero; `as u64` on that is an org exhausted forever, by a refund.
    #[test]
    fn the_startup_fold_reads_a_negative_row_as_zero() {
        let rows = vec![db_row("acme", "synthetics_browser_steps", -12)];
        let (totals, _) = fold_db_records(&rows);
        assert_eq!(
            totals.get(&scope("acme", TrialQuotaPool::SyntheticsBrowserSteps)),
            Some(&0),
        );
    }

    /// An explicit limit belongs to the pool whose feature row carries it, or
    /// raising the AI credit limit also raises the one-time step grant.
    #[test]
    fn the_startup_fold_keeps_explicit_limits_in_their_own_pool() {
        let mut ai = db_row("acme", "ai_chat", 0);
        ai.usage_limit = Some(50_000);
        let steps = db_row("acme", "synthetics_steps", 0);
        let (_, limits) = fold_db_records(&[ai, steps]);

        assert_eq!(
            limits.get(&scope("acme", TrialQuotaPool::AiCredits)),
            Some(&50_000),
        );
        assert_eq!(
            limits.get(&scope("acme", TrialQuotaPool::SyntheticsBrowserSteps)),
            None,
            "the step grant keeps its deployment default",
        );
    }

    /// A pool missing from `ALL_POOLS` is unreachable from `from_key_of_feature`, so its rows
    /// are never read and every org reads `used = 0` for it forever.
    #[test]
    fn all_pools_lists_every_variant_exactly_once() {
        let listed = TrialQuotaPool::ALL_POOLS.len();
        let mut seen = vec![None; listed];
        for pool in TrialQuotaPool::ALL_POOLS {
            let at = ordinal(*pool);
            assert!(
                seen[at].is_none(),
                "{} shares index {at} with {:?} — ALL_POOLS lists a pool twice",
                pool.key(),
                seen[at],
            );
            seen[at] = Some(*pool);
        }
        assert!(
            seen.iter().all(Option::is_some),
            "the {listed} pools in ALL_POOLS do not cover the indices 0..{listed}",
        );
    }

    /// A pool absent from `ALL_POOLS` or unresolvable by its own key is invisible to every scan.
    #[test]
    fn every_pool_round_trips_and_unknown_keys_are_rejected() {
        for pool in TrialQuotaPool::ALL_POOLS {
            assert_eq!(
                TrialQuotaPool::from_key(pool.key()),
                Some(*pool),
                "{} must resolve back to its own variant",
                pool.key(),
            );
            assert_eq!(
                pool.is_synthetics(),
                pool.key().starts_with("synthetics"),
                "{} is classified against its own key, so a new pool cannot slip through \
                 unclassified and read as 0 usage forever",
                pool.key(),
            );
        }
        assert_eq!(TrialQuotaPool::from_key("ingest"), None);
        // A key a NEWER node writes must not be folded into a pool this build has.
        assert_eq!(TrialQuotaPool::from_key_of_feature("future_feature"), None);

        // Diverge from a key the upsert writes and the row is folded by no pool at all, so
        // every org reads `used = 0` against that grant forever — and the write still succeeds.
        for feature in [
            infra::table::trial_quota_usage::SYNTHETICS_BROWSER_FEATURE,
            infra::table::trial_quota_usage::SYNTHETICS_PROTOCOL_FEATURE,
        ] {
            let pool = TrialQuotaPool::from_key_of_feature(feature)
                .unwrap_or_else(|| panic!("`{feature}` is written but owned by no pool"));
            assert!(
                pool.feature_keys().contains(&feature),
                "`{feature}` resolves to {} but is not one of its keys",
                pool.key(),
            );
            assert!(pool.is_synthetics(), "`{feature}` must be a synthetics key");
        }
    }

    /// Omit the pre-split key and every org whose protocol usage predates the split is re-granted.
    #[test]
    fn all_synthetics_features_includes_the_pre_split_key() {
        let mut features = all_synthetics_features();
        let mut expected: Vec<&str> = TrialQuotaPool::SyntheticsBrowserSteps
            .feature_keys()
            .iter()
            .chain(TrialQuotaPool::SyntheticsProtocolSteps.feature_keys())
            .chain(TrialQuotaPool::SyntheticsStatusProtocol.feature_keys())
            .copied()
            .collect();
        features.sort_unstable();
        expected.sort_unstable();
        assert_eq!(
            features, expected,
            "the read's IN filter must be composed from the pools' own feature_keys, so a key \
             added to a pool cannot be forgotten here",
        );
        assert!(
            features.contains(&"synthetics_steps"),
            "without the pre-split key an org whose protocol usage predates the split reads \
             used = 0 and is handed the whole grant a second time",
        );
    }

    /// Absent from the map means UNGATED at the gate, so "has not used it yet" must not land there.
    #[test]
    fn fold_synthetics_remaining_gives_every_requested_org_an_entry() {
        let org_id = steps_org("fold-empty", 700);
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsProtocolSteps, 900);

        let remaining = fold_synthetics_remaining(std::slice::from_ref(&org_id), &[], 0);
        let r = remaining
            .get(&org_id)
            .expect("an org with no rows has not used the feature — it is not absent");
        assert_eq!(r.browser, 700);
        assert_eq!(r.protocol, 900);
    }

    /// E14's force-deduct lets `usage_count` pass `usage_limit`, so the subtraction must saturate.
    #[test]
    fn fold_synthetics_remaining_saturates_when_used_exceeds_the_limit() {
        let org_id = steps_org("fold-saturate", 10);
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsProtocolSteps, 10);
        let rows = vec![
            db_row(&org_id, "synthetics_browser_steps", 4_000),
            db_row(&org_id, "synthetics_protocol_steps", 11),
        ];

        let remaining = fold_synthetics_remaining(std::slice::from_ref(&org_id), &rows, 0);
        let r = remaining.get(&org_id).expect("the org was requested");
        assert_eq!(
            r.browser, 0,
            "a wrapping subtraction hands an over-spent org 18 quintillion free steps",
        );
        assert_eq!(r.protocol, 0);
    }

    /// Both protocol feature keys spend one grant, and a browser row spends neither of them.
    #[test]
    fn fold_synthetics_remaining_sums_a_pools_feature_rows() {
        let org_id = steps_org("fold-sum", 500);
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsProtocolSteps, 1_000);
        let rows = vec![
            db_row(&org_id, "synthetics_steps", 300),
            db_row(&org_id, "synthetics_protocol_steps", 200),
            db_row(&org_id, "synthetics_browser_steps", 100),
        ];

        let remaining = fold_synthetics_remaining(std::slice::from_ref(&org_id), &rows, 0);
        let r = remaining.get(&org_id).expect("the org was requested");
        assert_eq!(
            r.protocol, 500,
            "both protocol feature keys draw down one grant, or the split hands out two",
        );
        assert_eq!(
            r.browser, 400,
            "a browser row must not spend the protocol grant"
        );
    }

    /// `ORG_LIMITS` is empty for ~10s after a restart, so the row's own override is the truth.
    #[test]
    fn fold_synthetics_remaining_prefers_the_rows_own_limit() {
        let org_id = steps_org("fold-override", 100);
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsProtocolSteps, 100);
        let mut browser = db_row(&org_id, "synthetics_browser_steps", 50);
        browser.usage_limit = Some(5_000);
        // The protocol pool's two feature rows, with the raise recorded on only one of them.
        let mut protocol = db_row(&org_id, "synthetics_protocol_steps", 50);
        protocol.usage_limit = Some(9_000);
        let mut pre_split = db_row(&org_id, "synthetics_steps", 0);
        pre_split.usage_limit = Some(5_000);

        let remaining = fold_synthetics_remaining(
            std::slice::from_ref(&org_id),
            &[browser, protocol, pre_split],
            0,
        );
        let r = remaining.get(&org_id).expect("the org was requested");
        assert_eq!(
            r.browser, 4_950,
            "a just-raised limit must not be judged against a stale process-global cache",
        );
        assert_eq!(
            r.protocol, 8_950,
            "the read has no ORDER BY, so a last-row-wins limit hands the gate whichever of a \
             pool's rows arrived last while the org API reports the larger",
        );
    }

    /// Defect #5: the listing reports USED and LIMIT, so the grant it names must be the one the
    /// same rows' spend was measured against — the row's own override, not a stale cache.
    #[test]
    fn fold_synthetics_quota_reports_each_pools_spend_against_its_own_grant() {
        let org_id = steps_org("quota-pools", 4_000);
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsProtocolSteps, 1_000);
        // The pool's two rows carry different grants, so first-, last- and min-wins each differ.
        let mut pre_split = db_row(&org_id, "synthetics_steps", 300);
        pre_split.usage_limit = Some(5_000);
        let mut protocol = db_row(&org_id, "synthetics_protocol_steps", 200);
        protocol.usage_limit = Some(9_000);
        let rows = vec![
            db_row(&org_id, "synthetics_browser_steps", 900),
            pre_split,
            protocol,
        ];

        let quota = fold_synthetics_quota(std::slice::from_ref(&org_id), &rows, 0);
        let q = quota.get(&org_id).expect("the org was requested");
        assert_eq!(
            (q.browser_used, q.browser_limit),
            (900, 4_000),
            "a pool's spend is its own rows against its own grant; the two must come from the \
             same pool",
        );
        assert_eq!(
            (q.protocol_used, q.protocol_limit),
            (500, 9_000),
            "both protocol feature keys draw down one grant, and an admin's row-level raise is \
             the grant they were spent against — the cache still says 1,000; the read has no \
             ORDER BY, so anything but the largest of a pool's rows reports a grant the gate is \
             not enforcing",
        );
    }

    /// E14's force-deduct lets `usage_count` pass `usage_limit`, and the admin sizing the next
    /// grant needs the org's real spend, not the grant it already spent past.
    #[test]
    fn fold_synthetics_quota_reports_the_spend_past_an_exhausted_grant() {
        let org_id = steps_org("quota-saturate", 10);
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsProtocolSteps, 10);
        let rows = vec![
            db_row(&org_id, "synthetics_browser_steps", 4_000),
            db_row(&org_id, "synthetics_protocol_steps", 11),
        ];

        let quota = fold_synthetics_quota(std::slice::from_ref(&org_id), &rows, 0);
        let q = quota.get(&org_id).expect("the org was requested");
        assert_eq!(
            (q.browser_used, q.browser_limit),
            (4_000, 10),
            "`used` written as `limit - remaining` saturates to the limit here, so the listing \
             reports a spend of 10 for an org that spent 4,000",
        );
        assert_eq!((q.protocol_used, q.protocol_limit), (11, 10));
    }

    /// An org with no rows has not used the feature; a listing that leaves it out shows a blank
    /// where the grant is.
    #[test]
    fn fold_synthetics_quota_gives_every_requested_org_an_entry() {
        let org_id = steps_org("quota-empty", 700);
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsProtocolSteps, 900);
        let other = steps_org("quota-other", 5);

        let quota = fold_synthetics_quota(
            std::slice::from_ref(&org_id),
            &[db_row(&other, "synthetics_browser_steps", 4)],
            0,
        );

        assert_eq!(
            quota.len(),
            1,
            "the fold answers about the orgs it was handed; an extra entry is a row for an org \
             this page never asked about",
        );
        let q = quota
            .get(&org_id)
            .expect("an org with no rows has not used the feature — it is not absent");
        assert_eq!((q.browser_used, q.browser_limit), (0, 700));
        assert_eq!((q.protocol_used, q.protocol_limit), (0, 900));
    }

    /// Defect #5: the listing's numbers are the table's, and the node's own counter cannot move
    /// them.
    #[test]
    fn the_quota_a_listing_reports_follows_the_row_not_the_node() {
        let org_id = steps_org("quota-follows-db", 4_000);
        set_cached_limit(&org_id, TrialQuotaPool::SyntheticsProtocolSteps, 1_000);
        apply_to_pool_counter(&org_id, TrialQuotaPool::SyntheticsBrowserSteps, 7);
        let mut browser = db_row(&org_id, "synthetics_browser_steps", 900);
        browser.usage_limit = Some(6_000);
        // The larger of the pool's two grants comes FIRST here and last in the fold's own test.
        let mut protocol = db_row(&org_id, "synthetics_protocol_steps", 200);
        protocol.usage_limit = Some(9_000);
        let mut pre_split = db_row(&org_id, "synthetics_steps", 300);
        pre_split.usage_limit = Some(5_000);
        let rows = vec![browser, protocol, pre_split];

        let quota = fold_synthetics_quota(std::slice::from_ref(&org_id), &rows, 0);
        let q = quota.get(&org_id).expect("the org was requested");
        assert_eq!(
            q.browser_used, 900,
            "this node's counter says 7 and the next node's says 0; the row is the only number \
             they agree on",
        );

        let remaining = fold_synthetics_remaining(std::slice::from_ref(&org_id), &rows, 0);
        let r = remaining.get(&org_id).expect("the org was requested");
        // Every pool here is under its grant, so the two halves must add back up to it.
        assert_eq!(
            (q.browser_used + r.browser, q.browser_limit),
            (6_000, 6_000),
            "an org under its grant spends the row's own override, not the 4,000 the cache \
             still holds; a pair that does not add up means the two folds resolved different \
             limits from one row",
        );
        assert_eq!(
            (q.protocol_used + r.protocol, q.protocol_limit),
            (9_000, 9_000),
            "the raise is recorded on one of the pool's two rows, and the gate and the listing \
             must find the same one",
        );
    }

    /// **A5.** A dropped flush record is counted under its own pool's label.
    /// Reached through a function pointer so the call does not count towards
    /// `every_dropped_pool_record_is_counted` below.
    #[test]
    fn a_dropped_pool_record_is_counted_against_its_own_pool() {
        let record: fn(&str, TrialQuotaFeature, i64, &dyn std::fmt::Display) = record_flush_drop;
        let dropped = |feature: TrialQuotaFeature| {
            config::metrics::TRIAL_QUOTA_FLUSH_DROPS_TOTAL
                .with_label_values(&[feature.feature_key()])
                .get()
        };

        let before = (
            dropped(TrialQuotaFeature::SyntheticsBrowserSteps),
            dropped(TrialQuotaFeature::AiChat),
        );
        record(
            "acme",
            TrialQuotaFeature::SyntheticsBrowserSteps,
            14,
            &"channel full",
        );

        assert_eq!(
            dropped(TrialQuotaFeature::SyntheticsBrowserSteps) - before.0,
            1,
            "A5's counter did not move for the pool that lost the record",
        );
        assert_eq!(
            dropped(TrialQuotaFeature::AiChat) - before.1,
            0,
            "the drop was attributed to the wrong pool — a synthetics step lost under a \
             ONE-TIME grant is permanent, an AI credit is not",
        );
    }

    /// Every caller resets ONE pool; an argument that spans them all is the org-wide wipe again,
    /// wearing a feature filter.
    #[test]
    fn no_call_site_resets_a_checkpoint_across_pools() {
        // Assembled at runtime so this test's own source is not itself a call site.
        let needle = ["reset", "_checkpoint("].concat();
        let cross_pool = ["all_synthetics_features", "ALL_POOLS", "flat_map", "&[]"];
        let sites = workspace_call_sites(std::slice::from_ref(&needle));
        for (path, args) in &sites {
            let features = without_whitespace(args.split_once(',').map_or("", |(_, rest)| rest));
            assert!(
                !features.is_empty() && !cross_pool.iter().any(|shape| features.contains(shape)),
                "{path}: `{args}` clears the watermark of every pool the org has, not the one \
                 whose limit moved",
            );
        }
        assert!(
            !sites.is_empty(),
            "the scan inspected no call site at all, so the ban above cannot fail",
        );
    }

    // --- pending_checkpoint_from ---
    // QUOTA_CHECKPOINTS = [80, 90, 95, 100]

    #[test]
    fn test_pending_checkpoint_below_all() {
        assert_eq!(pending_checkpoint_from(0, 0), None);
        assert_eq!(pending_checkpoint_from(79, 0), None);
    }

    #[test]
    fn test_pending_checkpoint_exactly_80() {
        assert_eq!(pending_checkpoint_from(80, 0), Some(80));
    }

    #[test]
    fn test_pending_checkpoint_90_returns_highest_reached() {
        assert_eq!(pending_checkpoint_from(90, 0), Some(90));
    }

    #[test]
    fn test_pending_checkpoint_100_returns_100() {
        assert_eq!(pending_checkpoint_from(100, 0), Some(100));
    }

    #[test]
    fn test_pending_checkpoint_already_notified_at_80() {
        // pct=90 reached, 80 already notified → highest unrenotified is 90
        assert_eq!(pending_checkpoint_from(90, 80), Some(90));
    }

    #[test]
    fn test_pending_checkpoint_all_notified() {
        assert_eq!(pending_checkpoint_from(100, 100), None);
    }

    #[test]
    fn test_pending_checkpoint_between_checkpoints() {
        // pct=85 → reached 80 but not 90; 80 already notified → None
        assert_eq!(pending_checkpoint_from(85, 80), None);
        // pct=85 → reached 80, not yet notified → Some(80)
        assert_eq!(pending_checkpoint_from(85, 0), Some(80));
    }

    #[test]
    fn test_pending_checkpoint_95_skip_lower_notified() {
        assert_eq!(pending_checkpoint_from(95, 90), Some(95));
    }

    #[test]
    fn test_pending_checkpoint_100_skip_notified_95() {
        assert_eq!(pending_checkpoint_from(100, 95), Some(100));
    }

    #[test]
    fn test_ai_usage_request_body_optional_fields_absent_when_none() {
        let body = AiUsageRequestBody {
            feature: "chat",
            session_id: None,
            incident_id: None,
        };
        let json = serde_json::to_string(&body).unwrap();
        assert!(!json.contains("session_id"));
        assert!(!json.contains("incident_id"));
    }

    #[test]
    fn test_ai_usage_request_body_optional_fields_present_when_some() {
        let body = AiUsageRequestBody {
            feature: "chat",
            session_id: Some("sess-123"),
            incident_id: Some("inc-456"),
        };
        let json = serde_json::to_string(&body).unwrap();
        assert!(json.contains("session_id"));
        assert!(json.contains("incident_id"));
    }

    fn held(user: &str, billable: bool) -> PendingTurnCharge {
        PendingTurnCharge {
            user_email: user.to_string(),
            feature: TrialQuotaFeature::AiChat,
            billable,
            usage_context: AiUsageContext {
                user_email: user.to_string(),
                ..Default::default()
            },
        }
    }

    #[tokio::test]
    async fn a_refund_returns_one_charge_of_a_turn_once() {
        let charge = hold_turn_charge("refund-org", "t1", held("u@x", true));
        assert!(refund_ai_usage("refund-org", "u@x", "t1", charge).await);
        assert!(
            !refund_ai_usage("refund-org", "u@x", "t1", charge).await,
            "no double refund"
        );
        assert!(
            !settle_ai_turn("refund-org", "t1", charge),
            "a refunded turn records no usage"
        );
    }

    #[tokio::test]
    async fn a_turn_that_showed_content_is_never_refunded() {
        let charge = hold_turn_charge("settle-org", "t1", held("u@x", true));
        assert!(settle_ai_turn("settle-org", "t1", charge));
        assert!(!settle_ai_turn("settle-org", "t1", charge));
        assert!(!refund_ai_usage("settle-org", "u@x", "t1", charge).await);
    }

    #[tokio::test]
    async fn only_the_charged_user_is_refunded() {
        let charge = hold_turn_charge("owner-org", "t1", held("a@x", true));
        assert!(!refund_ai_usage("owner-org", "b@x", "t1", charge).await);
        assert!(!refund_ai_usage("other-org", "a@x", "t1", charge).await);
        assert!(refund_ai_usage("owner-org", "a@x", "t1", charge).await);
    }

    #[tokio::test]
    async fn two_charges_of_one_turn_id_settle_and_refund_apart() {
        let first = hold_turn_charge("shared-org", "t1", held("a@x", true));
        let second = hold_turn_charge("shared-org", "t1", held("a@x", true));
        assert_ne!(first, second);
        assert!(refund_ai_usage("shared-org", "a@x", "t1", first).await);
        assert!(
            settle_ai_turn("shared-org", "t1", second),
            "the other request's charge is untouched"
        );
        assert!(!settle_ai_turn("shared-org", "t1", first));
    }

    #[test]
    fn chat_turns_are_charged_only_by_the_turn_meter() {
        let chat = workspace_code_mentioning(&["authorize_ai_turn".to_string()])
            .into_iter()
            .filter(|(path, _)| path.ends_with("request/ai/chat.rs"))
            .map(|(_, code)| code)
            .next()
            .expect("chat.rs charges chat turns");
        let without_tests = chat.split("mod tests {").next().unwrap();
        assert_eq!(without_tests.matches("authorize_ai_turn(").count(), 1);
        // The non-streaming route charges once, after o2-ai answered with a 2xx.
        assert_eq!(without_tests.matches("authorize_ai_usage(").count(), 1);
        let charge = without_tests
            .find("async fn charge(&mut self)")
            .expect("TurnCharge::charge");
        let call = without_tests.find("authorize_ai_turn(").unwrap();
        assert!(
            call > charge,
            "authorize_ai_turn is called inside TurnCharge::charge"
        );
    }

    fn at(rfc3339: &str) -> chrono::DateTime<Utc> {
        chrono::DateTime::parse_from_rfc3339(rfc3339)
            .unwrap()
            .with_timezone(&Utc)
    }

    #[test]
    fn the_monthly_pool_renews_at_the_next_utc_month() {
        let pool = TrialQuotaPool::SyntheticsStatusProtocol;
        assert_eq!(
            pool_resets_at(pool, at("2026-10-21T13:05:00Z")).as_deref(),
            Some("2026-11-01T00:00:00Z")
        );
        assert_eq!(
            pool_resets_at(pool, at("2026-12-31T23:59:59Z")).as_deref(),
            Some("2027-01-01T00:00:00Z")
        );
        assert_eq!(
            pool_resets_at(pool, at("2026-11-01T00:00:00Z")).as_deref(),
            Some("2026-12-01T00:00:00Z")
        );
    }

    #[test]
    fn lifetime_pools_never_renew() {
        for pool in TrialQuotaPool::ALL_POOLS {
            if !pool.is_monthly() {
                assert_eq!(pool_resets_at(*pool, at("2026-10-21T13:05:00Z")), None);
            }
        }
    }

    #[test]
    fn ai_usage_carries_both_dates_and_nulls_them_when_unknown() {
        let pool_usage =
            |resets_at: Option<&str>, billing_period_end: Option<&str>| PoolUsageResponse {
                pool: "ai_credits".to_string(),
                mode: "pay_as_you_go".to_string(),
                used: 1200,
                limit: 1000,
                remaining: 0,
                requires_additional_credits: false,
                payer_org_id: None,
                resets_at: resets_at.map(str::to_string),
                billing_period_end: billing_period_end.map(str::to_string),
            };
        let payg: AiUsageResponse = pool_usage(None, Some("2026-11-03T00:00:00Z")).into();
        let wire = json::to_value(&payg).unwrap();
        assert_eq!(wire["resets_at"], json::Value::Null);
        assert_eq!(wire["billing_period_end"], "2026-11-03T00:00:00Z");

        let free: AiUsageResponse = pool_usage(None, None).into();
        let wire = json::to_value(&free).unwrap();
        assert!(wire.get("resets_at").is_some_and(json::Value::is_null));
        assert!(
            wire.get("billing_period_end")
                .is_some_and(json::Value::is_null)
        );

        let monthly = json::to_value(pool_usage(Some("2026-11-01T00:00:00Z"), None)).unwrap();
        assert_eq!(monthly["resets_at"], "2026-11-01T00:00:00Z");
    }

    #[test]
    fn a_good_period_end_is_cached_until_it_passes_or_the_ttl_ends() {
        let lookup = |end, fetched_at| Some(PeriodEndLookup { end, fetched_at });
        let end = 100_000;
        assert_eq!(cached_period_end(None, 0), None);
        assert_eq!(cached_period_end(lookup(Some(end), 0), 10), Some(Some(end)));
        assert_eq!(
            cached_period_end(lookup(Some(end), 0), PERIOD_END_TTL_SECS),
            None
        );
        // Passed but fetched recently: served as unknown, never as a past date.
        assert_eq!(
            cached_period_end(lookup(Some(end), end - 10), end + 1),
            Some(None)
        );
    }

    #[test]
    fn a_failed_or_past_lookup_is_retried_only_after_a_short_wait() {
        let failed = Some(PeriodEndLookup {
            end: None,
            fetched_at: 1_000,
        });
        assert_eq!(cached_period_end(failed, 1_001), Some(None));
        assert_eq!(
            cached_period_end(failed, 1_000 + PERIOD_END_RETRY_SECS - 1),
            Some(None)
        );
        assert_eq!(
            cached_period_end(failed, 1_000 + PERIOD_END_RETRY_SECS),
            None
        );
        let past = Some(PeriodEndLookup {
            end: Some(500),
            fetched_at: 1_000,
        });
        assert_eq!(cached_period_end(past, 1_001), Some(None));
        assert_eq!(cached_period_end(past, 1_000 + PERIOD_END_RETRY_SECS), None);
    }

    #[test]
    fn only_pay_as_you_go_reads_a_billing_period_and_from_the_payer() {
        assert_eq!(
            billing_period_org("pay_as_you_go", None, "acme"),
            Some("acme")
        );
        assert_eq!(
            billing_period_org("pay_as_you_go", Some("payer"), "acme"),
            Some("payer")
        );
        for mode in ["free", "consent_required", "exhausted"] {
            assert_eq!(billing_period_org(mode, Some("payer"), "acme"), None);
        }
    }

    #[test]
    fn the_allowance_floor_needs_force_only_to_go_below_usage() {
        assert!(limit_is_below_usage(500, 1000, 400, false));
        assert!(!limit_is_below_usage(500, 1000, 400, true));
        assert!(!limit_is_below_usage(500, 1000, 500, false));
        assert!(!limit_is_below_usage(500, 1000, 800, false));
        // Raising a limit that is still below usage is never refused.
        assert!(!limit_is_below_usage(500, 100, 300, false));
    }

    fn attribution(enabled: bool) -> infra::table::trial_quota_usage::PaidOverageAttribution {
        let at = 1_792_591_200_000_000;
        let (enabled_by, disabled_by) = if enabled {
            (Some("admin@acme.io".to_string()), None)
        } else {
            (None, Some("owner@acme.io".to_string()))
        };
        infra::table::trial_quota_usage::PaidOverageAttribution {
            enabled_at: enabled_by.as_ref().map(|_| at),
            enabled_by_email: enabled_by,
            disabled_at: disabled_by.as_ref().map(|_| at),
            disabled_by_email: disabled_by,
        }
    }

    fn org_status(enabled: bool) -> PaidOverageOrganizationStatus {
        PaidOverageOrganizationStatus {
            org_id: "acme".to_string(),
            enabled,
            can_manage: true,
            enabled_by: None,
            disabled_by: None,
        }
    }

    #[test]
    fn an_enabled_org_shows_its_enabler_and_hides_the_revoker() {
        let status = org_status(true).with_attribution(Some(&attribution(true)));
        assert_eq!(
            status.enabled_by,
            Some(PaidOverageActor {
                email: "admin@acme.io".to_string(),
                at: "2026-10-21T14:00:00Z".to_string(),
            })
        );
        assert_eq!(status.disabled_by, None);
        let wire = json::to_value(&status).unwrap();
        assert_eq!(wire["enabled_by"]["email"], "admin@acme.io");
        assert!(wire.get("disabled_by").is_none());
    }

    #[test]
    fn a_revoked_org_shows_the_revoker_and_no_enabler() {
        let status = org_status(false).with_attribution(Some(&attribution(false)));
        assert_eq!(status.enabled_by, None);
        assert_eq!(
            status.disabled_by.map(|actor| actor.email).as_deref(),
            Some("owner@acme.io")
        );
    }

    #[test]
    fn a_caller_who_cannot_manage_sees_no_actor_on_or_off() {
        for enabled in [true, false] {
            let status = PaidOverageOrganizationStatus {
                can_manage: false,
                ..org_status(enabled)
            }
            .with_attribution(Some(&attribution(enabled)));
            let wire = json::to_value(&status).unwrap();
            assert!(wire.get("enabled_by").is_none(), "{wire}");
            assert!(wire.get("disabled_by").is_none(), "{wire}");
        }
    }

    fn resolution_with_payer() -> PaidOverageResolution {
        PaidOverageResolution {
            billing_status: PaidOverageBillingStatus::Eligible,
            organization_enabled: true,
            payer_org_id: Some("payer".to_string()),
            payer_enabled: Some(true),
            effective: true,
        }
    }

    #[tokio::test]
    async fn a_payer_the_caller_cannot_manage_shows_no_actor_and_is_not_read() {
        let reads = std::sync::Mutex::new(Vec::new());
        let status = assemble_paid_overage_status(
            "acme",
            TrialQuotaPool::AiCredits,
            resolution_with_payer(),
            |org: String| async move { org == "acme" },
            |org: String| {
                reads.lock().unwrap().push(org);
                async { Ok(Some(attribution(true))) }
            },
        )
        .await;

        assert_eq!(
            status
                .organization
                .enabled_by
                .map(|actor| actor.email)
                .as_deref(),
            Some("admin@acme.io")
        );
        let payer = status.payer.unwrap();
        assert!(!payer.can_manage);
        assert_eq!(payer.enabled_by, None);
        assert_eq!(*reads.lock().unwrap(), vec!["acme".to_string()]);
    }

    #[tokio::test]
    async fn a_member_sees_no_actor_and_no_attribution_is_read() {
        let status = assemble_paid_overage_status(
            "acme",
            TrialQuotaPool::AiCredits,
            resolution_with_payer(),
            |_: String| async { false },
            |_: String| async { panic!("a member's view must not read attribution") },
        )
        .await;

        let wire = json::to_value(&status).unwrap();
        assert!(wire["organization"].get("enabled_by").is_none(), "{wire}");
        assert!(wire["payer"].get("enabled_by").is_none(), "{wire}");
    }

    #[tokio::test]
    async fn an_unreadable_attribution_still_returns_the_status() {
        let status = assemble_paid_overage_status(
            "acme",
            TrialQuotaPool::AiCredits,
            resolution_with_payer(),
            |_: String| async { true },
            |_: String| async { Err(sea_orm::DbErr::Custom("down".to_string())) },
        )
        .await;

        assert!(status.organization.enabled);
        assert_eq!(status.organization.enabled_by, None);
    }

    #[test]
    fn a_flag_without_a_recorded_actor_reports_none() {
        let status = org_status(true).with_attribution(None);
        assert_eq!(status.enabled_by, None);
        // A flag that disagrees with the row is never attributed to the row's actor.
        let status = org_status(true).with_attribution(Some(&attribution(false)));
        assert_eq!(status.enabled_by, None);
        assert_eq!(status.disabled_by, None);
        let wire = json::to_value(&status).unwrap();
        assert!(wire.get("enabled_by").is_none());
    }
}
