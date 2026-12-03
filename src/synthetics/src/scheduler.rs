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

//! Synthetics scheduler — queries `synthetics_checks` directly for due synthetics
//! and fans each one out into `synthetics_jobs`.
//!
//! Runs every 5 seconds on scheduler nodes. For each synthetic whose
//! `next_run_at <= now AND enabled = true` the scheduler:
//!   1. Generates a KSUID `run_id` and inserts a `synthetics_runs` row.
//!   2. Inserts one `synthetics_jobs` row per location (not per device). For browser synthetics,
//!      all engine+device combos are packed as JSON in `browser_devices`, each with a pre-generated
//!      KSUID `execution_id`.
//!   3. Advances `next_run_at` on the synthetic.

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use config::{
    META_ORG_ID,
    meta::{
        self_reporting::usage::{RunOutcome, TriggerData, TriggerDataType},
        synthetics::{SyntheticFrequency, SyntheticFrequencyType, SyntheticType},
    },
    utils::hash::{Sum64, fnv},
};
use infra::{
    db::get_orm_client_rw,
    table::{
        org_ingestion_tokens, synthetics_checks, synthetics_jobs, synthetics_locations,
        synthetics_runs,
    },
};
use serde::Serialize;
use svix_ksuid::KsuidLike as _;

const TICK: Duration = Duration::from_secs(5);
/// Max synthetics to pull per tick.
const FETCH_LIMIT: u64 = 500;

/// Minimum gap between two identical trial-gate log lines for one check.
///
/// The verdict is stable — a lapsed trial does not un-lapse — so one line per
/// denied check per tick floods forever. Same value as
/// `reaper::orphan::RENOTIFY_AFTER_US`. `test` is in the cfg below so the
/// throttle stays testable in a build with no `cloud` feature.
#[cfg(any(test, feature = "cloud"))]
const TRIAL_GATE_LOG_COOLDOWN_US: i64 = 3_600 * 1_000_000; // 1h

/// `error_source` for a trial-denied slot: in `crate::alerting`'s vocabulary,
/// the only value meaning the customer's account state stopped the check.
pub const ERROR_SOURCE_TRIAL: &str = "trial";

/// `error_source` for a slot the free step pools denied — SPEC §6.6.
/// Separable from `trial` because the response differs: a lapsed trial does not
/// un-lapse, an exhausted grant re-opens on subscribe or a raised limit (E17).
pub const ERROR_SOURCE_QUOTA: &str = "quota";

/// The pool gate's log throttle: a contract org would otherwise be notified once
/// per check, every tick, for the life of the contract.
#[cfg(feature = "cloud")]
static POOL_GATE_LOG: std::sync::LazyLock<LogCooldown> =
    std::sync::LazyLock::new(|| LogCooldown::new(TRIAL_GATE_LOG_COOLDOWN_US));

/// The trial gate's own log throttle. Process-wide, like the flood it bounds.
#[cfg(feature = "cloud")]
static TRIAL_GATE_LOG: std::sync::LazyLock<LogCooldown> =
    std::sync::LazyLock::new(|| LogCooldown::new(TRIAL_GATE_LOG_COOLDOWN_US));

/// Wire format for one engine+device combo inside `browser_devices` JSON.
#[derive(Serialize)]
struct BrowserDeviceEntry<'a> {
    execution_id: String,
    engine: &'a str,
    device: &'a str,
}

/// Whether the org holds a `customer_billings` row, and what kind.
///
/// Three states, not two: core's `is_org_in_free_trial_period` short-circuits
/// the dates only for a *paid* row — "no row" and "a free row" both fall
/// through to them. Re-derived locally; the DB reads stay in the caller so the
/// decision below is pure and testable without a database.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BillingSubscription {
    /// No `customer_billings` row for the org at all.
    Absent,
    /// A row whose `subscription_type.is_free_sub()` is true.
    Free,
    /// A row on a paid plan — Rate, Enterprise or ExternalContract.
    Paid,
}

/// The trial gate's verdict for one due check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrialGate {
    /// Fan the check out over its locations.
    Run,
    /// Skip the WHOLE check: no `synthetics_runs` row, no jobs, no Lambda. One
    /// throttled `warn!`, and the same dead letter a quota skip writes, so the
    /// denied slot leaves a row a user, a saved query or an alert rule can see.
    Skip { error_source: &'static str },
}

/// Throttles a repeating log line to one per `(key, reason)` per window.
/// [`LogCooldown::allow`] expires entries itself; that, not the insert, is what
/// bounds the map when a throttled check is deleted.
#[cfg(any(test, feature = "cloud"))]
struct LogCooldown {
    last: dashmap::DashMap<(String, &'static str), i64>,
    window_us: i64,
}

/// SPEC §6.6's exhaustion policy, re-derived locally.
///
/// The authority is `ai_credits::resolve_ai_credit_exhaustion_policy`, whose
/// `(subscription_type, provider)` table is §6.6's arm for arm; reusing it is
/// what keeps the two pools from drifting apart. Mirrored into a local enum so
/// the decision below stays pure and testable in every build shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoolExhaustionPolicy {
    /// Rate or Enterprise on Stripe or Azure — run it and bill the overage.
    MeteredOverage,
    /// Free — and, today, Rate/Enterprise on AWS Marketplace. Skip the slot.
    /// ⚠️ SPEC §6.6 marks the AWS half **MUST fix**: `metering/aws.rs` has no
    /// synthetics dimension arm, so an AWS Marketplace org that could be charged
    /// is blocked instead (SPEC item **1.8**, in o2-enterprise).
    SubscriptionRequired,
    /// ExternalContract — *"notify, never block, never pool-gate"* (E18/T36).
    AdditionalCreditsRequired,
}

/// Gate 3 of §7.1 — what happens to ONE location slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoolGate {
    /// Enqueue it — the grant covers it, or no grant was consulted (a private
    /// venue, or a node that does not meter).
    Run,
    /// The grant is spent and the org can be charged for the overage: enqueue,
    /// and the ack meters it as a billable step event (E16/T31).
    RunAsOverage,
    /// An ExternalContract org: notify, **never** block (E18/T36).
    RunAndNotify,
    /// Skip THIS SLOT: dead-letter it and write a result row carrying
    /// [`ERROR_SOURCE_QUOTA`]. **The check stays ENABLED** — §6.6, because
    /// skipping is reversible the moment they subscribe and disabling is not.
    /// `the_quota_gate_never_disables_a_check` pins it.
    Skip,
}

/// One tick's batched gate reads, keyed as the per-slot decision consumes them.
///
/// Not cfg'd — the caller is — so the decision stays testable in every build shape.
pub(crate) struct GateContext {
    pub remaining: HashMap<String, crate::pool::StepRemaining>,
    pub policies: HashMap<String, PoolExhaustionPolicy>,
    /// The claimed checks that feed a status page, read once per tick.
    pub status_attached: std::collections::HashSet<String>,
}

/// The per-run values every slot of one fan-out shares.
struct EnqueueRun<'a> {
    run_id: &'a str,
    scheduled_ts: i64,
    valid_until: i64,
    metadata: &'a str,
}

/// One location slot that survived gates 2 and 3 and is about to be enqueued.
struct PlannedSlot {
    location: String,
    /// `None` for a check with no environments — the pre-environments shape.
    env: Option<String>,
    pool: String,
    /// Frozen `browser_devices` JSON, `None` for a protocol check.
    browser_devices: Option<String>,
}

/// The long `synthetics_results` text and the short `triggers` one for a denied slot.
struct SkipMessages {
    result: &'static str,
    trigger: &'static str,
}

#[cfg(any(test, feature = "cloud"))]
impl LogCooldown {
    fn new(window_us: i64) -> Self {
        Self {
            last: dashmap::DashMap::new(),
            window_us,
        }
    }

    /// May this line be emitted now? Takes `now_us`, not a clock, to stay testable.
    fn allow(&self, key: &str, reason: &'static str, now_us: i64) -> bool {
        let entry = (key.to_string(), reason);
        // Copied out rather than held: DashMap would deadlock on the insert
        // below if the read guard were still alive on the same shard.
        let last = self.last.get(&entry).map(|v| *v);
        if last.is_some_and(|t| now_us.saturating_sub(t) < self.window_us) {
            return false;
        }
        self.last.insert(entry, now_us);
        // A check deleted while it is being throttled never comes back to
        // refresh its entry, so expiry is the only thing bounding this map.
        self.last
            .retain(|_, t| now_us.saturating_sub(*t) < self.window_us);
        true
    }
}

/// Whether the trial gate needs its two database reads for this check.
///
/// Asked BEFORE either read. `O2_CLOUD_TRIAL_PERIOD_ENABLED` defaults to
/// **false**, so without this every due check cost a `customer_billings` plus an
/// `organizations` read per 5s tick before answering `Run` anyway: the kill
/// switch has to switch off the WORK, not merely the verdict. `_meta` is exempt.
/// Core skips the `organizations` read for a paid org; deciding `Paid => Run`
/// here instead would move that out of the pure function and leave its arm 3
/// unreachable from production.
pub fn trial_gate_reads_needed(trial_period_enabled: bool, org_id: &str) -> bool {
    trial_period_enabled && org_id != META_ORG_ID
}

/// Gate 1 of §7.1 — may this check run at all?
///
/// **Evaluated ONCE PER DUE CHECK, hoisted ABOVE the location loop.** Per
/// location it would issue N identical billing reads per tick.
///
/// Mirrors `is_org_in_free_trial_period` arm for arm:
///   1. `trial_period_enabled` off      => `Run` (checking disabled fleet-wide)
///   2. `org_id == META_ORG_ID` => `Run` (the meta org is never gated)
///   3. [`BillingSubscription::Paid`]   => `Run` (the dates are irrelevant)
///   4. `Absent` or `Free`              => `Run` iff `now_us <= trial_ends_at`
///
/// Pure, which is E20: a trial expiring between enqueue and ack cannot
/// un-enqueue a job. Not cfg'd — the caller is (§8.1) — so it stays testable.
pub fn trial_gate_decision(
    trial_period_enabled: bool,
    org_id: &str,
    subscription: BillingSubscription,
    trial_ends_at: i64,
    now_us: i64,
) -> TrialGate {
    if !trial_period_enabled {
        return TrialGate::Run;
    }

    if org_id == META_ORG_ID {
        return TrialGate::Run;
    }

    match subscription {
        BillingSubscription::Paid => TrialGate::Run,
        BillingSubscription::Absent | BillingSubscription::Free => {
            // Core denies on `now > trial_ends_at`, so the boundary instant is
            // still INSIDE the trial. A `>=` moves it by one microsecond.
            if now_us <= trial_ends_at {
                TrialGate::Run
            } else {
                TrialGate::Skip {
                    error_source: ERROR_SOURCE_TRIAL,
                }
            }
        }
    }
}

pub async fn run(stop: crate::StopToken) {
    tracing::info!("[synthetics scheduler] started");

    loop {
        if stop.sleep(TICK).await {
            tracing::info!("[synthetics scheduler] stopped");
            return;
        }

        let db = get_orm_client_rw().await;

        let now_us = config::utils::time::now_micros();

        // Read per tick, so the kill switch takes effect on a config reload
        // rather than at the next restart.
        let jitter_enabled = config::get_config().synthetics.scheduler_jitter_enabled;

        // Claim and advance in ONE locked pass, then fan out below.
        //
        // `claim_due` locks each due row with FOR UPDATE SKIP LOCKED and
        // advances its schedule inside the same transaction, so a second
        // scheduler node skips the rows this one holds and picks up *different*
        // due checks instead — the replicas self-shard, which is what
        // `designs/synthetics/01-server-architecture.md` §4.2 specifies. Every
        // check returned here is already ours; nothing below needs to re-check.
        let mut synthetics = match synthetics_checks::claim_due(db, now_us, FETCH_LIMIT, |c| {
            compute_next_run_at(
                &c.frequency,
                c.next_run_at,
                now_us,
                c.tz_offset,
                &c.id,
                jitter_enabled,
            )
        })
        .await
        {
            Ok(m) => m,
            Err(e) => {
                tracing::error!("[synthetics scheduler] claim_due: {e}");
                continue;
            }
        };

        // A pending or deleting org's checks must not create runs, jobs or artifacts.
        let unresolved;
        (synthetics, unresolved) = retain_active_orgs(synthetics, |org_id| async move {
            db::org_status::read_active(&org_id).await
        })
        .await;
        // An unreadable org status is not a verdict: the claimed slot goes back to be run later.
        for check in &unresolved {
            let before = (check.next_run_at, check.last_triggered_at);
            if let Err(e) = synthetics_checks::release_claim(db, &check.id, now_us, before).await {
                tracing::error!(synthetics_id = %check.id, "[synthetics scheduler] release: {e}");
            }
        }
        if synthetics.is_empty() {
            continue;
        }

        expand_step_counts(db, &mut synthetics).await;

        // Inside the fan-out these reads would run once per claimed check.
        #[cfg(feature = "cloud")]
        let gate_ctx = resolve_gate_context(&synthetics).await;
        #[cfg(not(feature = "cloud"))]
        let gate_ctx: Option<GateContext> = None;

        for synthetic in synthetics {
            // The SLOT that made this check due — not the tick that noticed it.
            //
            // `synthetics_jobs_dedup_uq (synthetics_id, location, scheduled_ts)`
            // plus `ON CONFLICT DO NOTHING` exist to make enqueue idempotent, as
            // the design specifies. Stamping `now_us` defeated them completely:
            // every scheduler has its own wall clock at its own tick, so two
            // nodes wrote two different `scheduled_ts` values, never collided,
            // and the constraint never fired. The slot is byte-identical on
            // every node, which is what makes the index a real backstop behind
            // the claim in `claim_due`.
            //
            // It is also the more honest number: queue delay is
            // `started_ts - scheduled_ts`, and against `now_us` that silently
            // excluded up to a full TICK of scheduler lag.
            //
            // `claim_due` maps its rows BEFORE advancing the schedule, so this
            // is the pre-advance value — the slot, not the next one.
            //
            // Falls back to `now_us` when there is no slot: `run_synthetic_now`
            // and re-enable both set `next_run_at = 0` to make a check due
            // immediately (`service.rs:519`, `:389`), and stamping 0 would date
            // the run to the epoch and report a ~56-year queue delay. Dedup does
            // not suffer — `claim_due` has already granted this slot to exactly
            // one node, so the unique index is only a backstop here.
            let scheduled_ts = dedup_slot(synthetic.next_run_at, now_us);

            // ---- Gate 1 of §7.1 — the TRIAL gate ----------------------------
            //
            // ONCE per check, hoisted ABOVE the location fan-out and before the
            // run row: a denied check creates no run row, no job, no Lambda.
            // §7.2's live bug is that we pay for the Lambda, the journey and the
            // S3 write for a trial-expired org whose result ingest rejects with
            // a 429 — and under step billing the steps arrive on the ack, not an
            // ingest route, so the org would be BILLED for data it never gets.
            //
            // `cfg(cloud)`, NOT `cfg(enterprise)` (§8.1): a self-hosted
            // Enterprise cluster has no trials and no `customer_billings` rows.
            #[cfg(feature = "cloud")]
            {
                use o2_enterprise::enterprise::{
                    cloud::billings, common::config::get_config as get_o2_config,
                };

                // Read per tick, so a config reload flips the kill switch.
                let trial_period_enabled = get_o2_config().cloud.trial_period_enabled;

                // With the flag off — the DEFAULT — this block reads nothing.
                if trial_gate_reads_needed(trial_period_enabled, &synthetic.org_id) {
                    // Every `warn!` below is throttled: the verdict is stable.
                    let gate_inputs = match billings::get_billing_by_org_id(&synthetic.org_id).await
                    {
                        Ok(billing) => {
                            let subscription = match billing {
                                None => BillingSubscription::Absent,
                                Some(b) if b.subscription_type.is_free_sub() => {
                                    BillingSubscription::Free
                                }
                                Some(_) => BillingSubscription::Paid,
                            };
                            match infra::table::organizations::get(&synthetic.org_id).await {
                                Ok(org) => Some((subscription, org.trial_ends_at)),
                                Err(e) => {
                                    if TRIAL_GATE_LOG.allow(&synthetic.id, "org_read", now_us) {
                                        tracing::warn!(
                                            synthetics_id = %synthetic.id,
                                            org_id = %synthetic.org_id,
                                            "[synthetics scheduler] trial gate: \
                                             organizations::get failed, running the check \
                                             anyway (logged at most hourly per check): {e}"
                                        );
                                    }
                                    None
                                }
                            }
                        }
                        Err(e) => {
                            if TRIAL_GATE_LOG.allow(&synthetic.id, "billing_read", now_us) {
                                tracing::warn!(
                                    synthetics_id = %synthetic.id,
                                    org_id = %synthetic.org_id,
                                    "[synthetics scheduler] trial gate: get_billing_by_org_id \
                                     failed, running the check anyway (logged at most hourly \
                                     per check): {e}"
                                );
                            }
                            None
                        }
                    };

                    if let Some((subscription, trial_ends_at)) = gate_inputs {
                        let verdict = trial_gate_decision(
                            trial_period_enabled,
                            &synthetic.org_id,
                            subscription,
                            trial_ends_at,
                            now_us,
                        );
                        if let TrialGate::Skip { error_source } = verdict {
                            if TRIAL_GATE_LOG.allow(&synthetic.id, ERROR_SOURCE_TRIAL, now_us) {
                                tracing::warn!(
                                    synthetics_id = %synthetic.id,
                                    org_id = %synthetic.org_id,
                                    error_source = %error_source,
                                    "[synthetics scheduler] trial period over — skipping check, \
                                     no run row, no jobs, no Lambda (logged at most hourly per \
                                     check; a lapsed trial does not un-lapse)"
                                );
                            }
                            report_gate_skips(
                                &synthetic,
                                &synthetic.locations,
                                scheduled_ts,
                                now_us,
                                ERROR_SOURCE_TRIAL,
                            )
                            .await;
                            continue;
                        }
                    }
                }
            }

            // `valid_until` stays anchored to NOW, deliberately. Anchoring it to
            // the slot would make a catch-up run after scheduler downtime expire
            // the instant it was created — the TTL is "how long this job stays
            // worth running from the moment it was queued", not "how late it is".
            let valid_until = now_us + synthetic.frequency.interval_secs() * 1_000_000;

            // One job per location; browser_devices JSON carries per-device execution_ids.
            if synthetic.locations.is_empty() {
                tracing::warn!(
                    synthetics_id = %synthetic.id,
                    "[synthetics scheduler] synthetic has no locations — skipping"
                );
                continue;
            }

            // ---- Script gate (design section 7, rules 2 and 16) ------------------
            //
            // Flag, Cloud build, every location gate and the last editor's permission.
            // A refusal is a run error with an alerting `error_source`, and no job.
            if let Some(due) = &synthetic.script
                && let Some(reason) = crate::scripts::enqueue_refusal(
                    &synthetic.org_id,
                    &synthetic.locations,
                    &due.updated_by,
                )
                .await
            {
                tracing::warn!(
                    synthetics_id = %synthetic.id,
                    org_id = %synthetic.org_id,
                    "[synthetics scheduler] script check not queued: {reason}"
                );
                settle_script_refusal(db, &synthetic, scheduled_ts, now_us, &reason).await;
                continue;
            }

            // ---- Pass 1: venue, then gate, then plan -------------------------
            //
            // Two passes because `insert_run` stamps `job_count` and a run is
            // complete when that many jobs have acked. A denied slot never acks,
            // so counting it would leave the run permanently short — never
            // complete, never alerted on. `job_count` is knowable only after the
            // gate has run.
            let environments: Vec<Option<&str>> = if synthetic.environments.is_empty() {
                vec![None]
            } else {
                synthetic
                    .environments
                    .iter()
                    .map(|e| Some(e.as_str()))
                    .collect()
            };

            let mut fanout: Vec<(Option<&str>, &String)> = Vec::new();
            for env in &environments {
                for location in &synthetic.locations {
                    fanout.push((*env, location));
                }
            }

            let mut planned: Vec<PlannedSlot> = Vec::with_capacity(fanout.len());
            let mut denied: Vec<String> = Vec::new();

            for (env, location) in fanout {
                // ---- Gate 2 of §7.1 — the VENUE -----------------------------
                //
                // One registry read per location, already needed to pick the
                // agent pool. A `KIND_PRIVATE` row is the customer's own
                // hardware, which §7.1 gives "no gate, no bill". The match fails
                // CLOSED: an unreadable row counts as public and stays gated, so
                // a registry blip cannot hand out free runs.
                let venue = synthetics_locations::get(location).await;
                let is_private = matches!(
                    &venue,
                    Ok(Some(l)) if l.kind == synthetics_locations::KIND_PRIVATE
                );

                let Some((pool, browser_devices_json)) = slot_routing(&synthetic, venue, location)
                else {
                    continue;
                };

                let verdict = slot_verdict(gate_ctx.as_ref(), &synthetic, is_private);
                #[cfg(feature = "cloud")]
                log_contract_notice(&synthetic.id, &synthetic.org_id, verdict, now_us);
                if verdict == PoolGate::Skip {
                    denied.push(location.clone());
                    continue;
                }

                planned.push(PlannedSlot {
                    location: location.clone(),
                    env: env.map(str::to_owned),
                    pool,
                    browser_devices: browser_devices_json,
                });
            }

            denied.sort();
            denied.dedup();

            // Every slot denied: no run row, no jobs, no Lambda.
            if planned.is_empty() {
                report_gate_skips(
                    &synthetic,
                    &denied,
                    scheduled_ts,
                    now_us,
                    ERROR_SOURCE_QUOTA,
                )
                .await;
                continue;
            }

            let job_count = planned.len() as i32;
            let run_id = svix_ksuid::Ksuid::new(None, None).to_string();
            tracing::info!(
                synthetics_id = %synthetic.id,
                run_id = %run_id,
                job_count = job_count,
                "[synthetics scheduler] firing synthetic"
            );

            if let Err(e) = synthetics_runs::insert_run(
                db,
                synthetics_runs::InsertRunParams {
                    id: &run_id,
                    synthetics_id: &synthetic.id,
                    org_id: &synthetic.org_id,
                    scheduled_ts,
                    trigger_type: "schedule",
                    job_count,
                    created_at: now_us,
                },
            )
            .await
            {
                tracing::error!(
                    synthetics_id = %synthetic.id,
                    run_id = %run_id,
                    "[synthetics scheduler] insert_run: {e}"
                );
                continue;
            }

            let metadata_json = serde_json::to_string(&synthetics_jobs::JobMetadata {
                tags: synthetic.tags.clone(),
                synthetic_type: serde_json::to_value(&synthetic.check_type)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_default(),
                confirm_of: None,
                script_lease_secs: synthetic.script.as_ref().map(|d| d.lease_secs),
            })
            .unwrap_or_else(|_| "{}".to_string());

            // ---- Pass 2: gate 4 of §7.1 — ENQUEUE ---------------------------
            enqueue_planned(
                db,
                &synthetic,
                &planned,
                EnqueueRun {
                    run_id: &run_id,
                    scheduled_ts,
                    valid_until,
                    metadata: &metadata_json,
                },
            )
            .await;

            // The denied slots of a check that partly ran still get their record.
            report_gate_skips(
                &synthetic,
                &denied,
                scheduled_ts,
                now_us,
                ERROR_SOURCE_QUOTA,
            )
            .await;
        }
    }
}

/// Every distinct org whose checks were claimed this tick, in first-seen order.
#[cfg_attr(not(feature = "cloud"), allow(dead_code))]
pub(crate) fn distinct_org_ids(checks: &[synthetics_checks::DueCheck]) -> Vec<String> {
    let mut seen: HashSet<&str> = HashSet::with_capacity(checks.len());
    checks
        .iter()
        .filter(|c| seen.insert(c.org_id.as_str()))
        .map(|c| c.org_id.clone())
        .collect()
}

/// The frozen ceiling must be the expanded count, or composed runs under-bill and clamp (§5.11).
pub(crate) fn apply_expanded_counts(
    due: &mut [synthetics_checks::DueCheck],
    counts: &HashMap<String, usize>,
) {
    for check in due.iter_mut().filter(|c| !c.subtest_refs.is_empty()) {
        let own = usize::try_from(check.steps_configured).unwrap_or(0);
        let expanded = config::meta::synthetics_composition::expanded_step_count(
            own,
            &check.subtest_refs,
            counts,
        );
        check.steps_configured = i32::try_from(expanded.max(1)).unwrap_or(i32::MAX);
    }
}

/// One indexed read per tick, skipped entirely when no claimed check holds a reference.
async fn expand_step_counts(
    db: &sea_orm::DatabaseConnection,
    due: &mut [synthetics_checks::DueCheck],
) {
    let child_ids: Vec<String> = due
        .iter()
        .flat_map(|c| c.subtest_refs.iter().cloned())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    if child_ids.is_empty() {
        return;
    }
    let org_ids: HashSet<&str> = due
        .iter()
        .filter(|c| !c.subtest_refs.is_empty())
        .map(|c| c.org_id.as_str())
        .collect();
    let mut counts = HashMap::new();
    for org_id in org_ids {
        match infra::table::synthetics_refs::child_step_counts(db, org_id, &child_ids).await {
            Ok(c) => counts.extend(c),
            Err(e) => {
                config::metrics::SYNTHETICS_COMPOSITION_GUARD_FAILURES_TOTAL.inc();
                tracing::error!("[synthetics scheduler] child_step_counts for {org_id}: {e}");
            }
        }
    }
    apply_expanded_counts(due, &counts);
}

/// SPEC §6.6's table, pure and total over every input.
///
/// `None` means DO NOT GATE — no pool installed, or an org absent from the batch
/// read. FAIL OPEN: dark monitoring is not recoverable and unmetered free usage
/// is.
pub(crate) fn gate_decision(
    gate: Option<(PoolExhaustionPolicy, crate::pool::StepRemaining)>,
    is_browser: bool,
    is_status_attached: bool,
) -> PoolGate {
    let Some((policy, remaining)) = gate else {
        return PoolGate::Run;
    };

    // A status check reaches the monthly allowance only after the shared one-time pool is spent,
    // so either pool having room is enough to run it. Browser has no monthly allowance at all.
    let has_room = if is_browser {
        remaining.browser > 0
    } else {
        remaining.protocol > 0 || (is_status_attached && remaining.status > 0)
    };

    match policy {
        PoolExhaustionPolicy::AdditionalCreditsRequired => PoolGate::RunAndNotify,
        PoolExhaustionPolicy::MeteredOverage if has_room => PoolGate::Run,
        PoolExhaustionPolicy::MeteredOverage => PoolGate::RunAsOverage,
        PoolExhaustionPolicy::SubscriptionRequired if has_room => PoolGate::Run,
        PoolExhaustionPolicy::SubscriptionRequired => PoolGate::Skip,
    }
}

/// The whole per-slot decision, pure. Reads the org id, the check id and the
/// check type off the row itself, so none of the three can be transposed at the
/// call site.
pub(crate) fn slot_verdict(
    ctx: Option<&GateContext>,
    check: &synthetics_checks::DueCheck,
    is_private: bool,
) -> PoolGate {
    // The customer's own hardware ran it, so we never paid and never gate it.
    if is_private {
        return PoolGate::Run;
    }
    let is_status_attached = ctx.is_some_and(|c| c.status_attached.contains(&check.id));
    gate_decision(
        ctx.and_then(|c| {
            Some((
                *c.policies.get(&check.org_id)?,
                *c.remaining.get(&check.org_id)?,
            ))
        }),
        check.check_type == SyntheticType::Browser,
        is_status_attached,
    )
}

/// The `AiCreditExhaustionPolicy` map, split out so it is testable: transposing
/// two arms runs every Free org unmetered, or skips every Rate org's slots.
#[cfg(feature = "cloud")]
pub(crate) fn pool_policy_from(
    policy: o2_enterprise::enterprise::cloud::ai_credits::AiCreditExhaustionPolicy,
) -> PoolExhaustionPolicy {
    use o2_enterprise::enterprise::cloud::ai_credits::AiCreditExhaustionPolicy as Ai;

    match policy {
        Ai::MeteredOverage => PoolExhaustionPolicy::MeteredOverage,
        Ai::AdditionalCreditsRequired => PoolExhaustionPolicy::AdditionalCreditsRequired,
        Ai::SubscriptionRequired => PoolExhaustionPolicy::SubscriptionRequired,
    }
}

/// The agent pool one slot routes to, and its frozen `browser_devices` JSON.
///
/// `None` means the slot cannot be enqueued at all. The venue match fails
/// CLOSED: an unreadable registry row routes to the public venue.
fn slot_routing(
    synthetic: &synthetics_checks::DueCheck,
    venue: Result<Option<synthetics_locations::SyntheticsLocationRecord>, infra::errors::Error>,
    location: &str,
) -> Option<(String, Option<String>)> {
    if synthetic.check_type != SyntheticType::Browser {
        // Protocol types route to the location's pool from the registry
        // (net-<region> for public rows, private-* for private locations); "aws"
        // is the legacy fallback for locations not yet in the table.
        let pool = match venue {
            Ok(Some(l)) => l.pool,
            _ => "aws".to_string(),
        };
        return Some((pool, None));
    }

    let entries: Vec<BrowserDeviceEntry> = synthetic
        .browser_devices
        .iter()
        .map(|bd| BrowserDeviceEntry {
            execution_id: svix_ksuid::Ksuid::new(None, None).to_string(),
            engine: &bd.browser,
            device: &bd.device,
        })
        .collect();
    let json = match serde_json::to_string(&entries) {
        Ok(j) => j,
        Err(e) => {
            tracing::error!(
                synthetics_id = %synthetic.id,
                location = %location,
                "[synthetics scheduler] browser_devices serialize: {e}"
            );
            return None;
        }
    };
    // Private browser locations are served by a self-hosted browser agent
    // leasing their own private-* pool; public ones use the aws-browser venue.
    let pool = match venue {
        Ok(Some(l)) if l.kind == synthetics_locations::KIND_PRIVATE => l.pool,
        _ => "aws-browser".to_string(),
    };
    Some((pool, Some(json)))
}

/// Gate 4 of §7.1 — one job row per planned slot.
async fn enqueue_planned(
    db: &sea_orm::DatabaseConnection,
    synthetic: &synthetics_checks::DueCheck,
    planned: &[PlannedSlot],
    run: EnqueueRun<'_>,
) {
    for slot in planned {
        let p = synthetics_jobs::EnqueueParams {
            synthetics_id: &synthetic.id,
            synthetics_name: &synthetic.name,
            org_id: &synthetic.org_id,
            location: &slot.location,
            env: slot.env.as_deref(),
            pool: &slot.pool,
            scheduled_ts: run.scheduled_ts,
            valid_until: run.valid_until,
            run_id: run.run_id,
            browser_devices: slot.browser_devices.as_deref(),
            // Frozen here, not read at ack time: the ack's clamp ceiling is
            // `steps_configured x (retries + 1)`, and a journey edited mid-flight
            // must not reprice dispatched work (§4.4.1, E5).
            steps_configured: synthetic.steps_configured,
            metadata: run.metadata,
            runtime: synthetic
                .script
                .as_ref()
                .map(|_| config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST),
        };
        match synthetics_jobs::enqueue(db, p).await {
            Ok(job_id) if !job_id.is_empty() => {
                tracing::info!(
                    synthetics_id = %synthetic.id,
                    run_id = %run.run_id,
                    job_id = %job_id,
                    location = %slot.location,
                    env = slot.env.as_deref().unwrap_or("-"),
                    "[synthetics scheduler] job enqueued"
                );
            }
            // `ON CONFLICT DO NOTHING` — another node holds this slot.
            Ok(_) => {}
            Err(e) => {
                tracing::error!(
                    synthetics_id = %synthetic.id,
                    run_id = %run.run_id,
                    location = %slot.location,
                    "[synthetics scheduler] enqueue: {e}"
                );
            }
        }
    }
}

/// Splits claimed checks into those of active orgs and those whose org status could not be read.
async fn retain_active_orgs<F, Fut, E>(
    checks: Vec<synthetics_checks::DueCheck>,
    read_active: F,
) -> (
    Vec<synthetics_checks::DueCheck>,
    Vec<synthetics_checks::DueCheck>,
)
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<bool, E>>,
    E: std::fmt::Display,
{
    let mut verdicts: HashMap<String, Option<bool>> = HashMap::new();
    let (mut kept, mut unresolved) = (Vec::with_capacity(checks.len()), Vec::new());
    for check in checks {
        let verdict = match verdicts.get(&check.org_id) {
            Some(verdict) => *verdict,
            None => {
                let verdict = match read_active(check.org_id.clone()).await {
                    Ok(active) => Some(active),
                    Err(e) => {
                        tracing::warn!(
                            org_id = %check.org_id,
                            "[synthetics scheduler] cannot read org status, retrying later: {e}"
                        );
                        None
                    }
                };
                verdicts.insert(check.org_id.clone(), verdict);
                verdict
            }
        };
        match verdict {
            Some(true) => kept.push(check),
            Some(false) => tracing::debug!(
                synthetics_id = %check.id,
                org_id = %check.org_id,
                "[synthetics scheduler] org is not active, skipping check"
            ),
            None => unresolved.push(check),
        }
    }
    (kept, unresolved)
}

/// Every read gate 3 needs for one whole tick, batched.
///
/// `None` means DO NOT GATE, and every route to it is a deliberate fail-open: no
/// pool installed by `init`, or a read that failed.
#[cfg(feature = "cloud")]
async fn resolve_gate_context(checks: &[synthetics_checks::DueCheck]) -> Option<GateContext> {
    let hooks = crate::pool::hooks()?;

    let org_ids = distinct_org_ids(checks);

    let mut policies = HashMap::with_capacity(org_ids.len());
    for org_id in &org_ids {
        policies.insert(org_id.clone(), resolve_pool_policy(org_id).await);
    }

    let remaining = (hooks.remaining_for_orgs)(org_ids).await;

    // One read for the whole tick: inside the fan-out it would run once per claimed check.
    let claimed: Vec<String> = checks.iter().map(|check| check.id.clone()).collect();
    let status_attached = infra::table::status_pages::mapped_check_ids(
        infra::db::get_orm_client_ro().await,
        Some(&claimed),
    )
    .await
    .unwrap_or_else(|e| {
        // A check billed as regular is the safe answer: it draws no allowance it did not earn.
        tracing::error!("[synthetics scheduler] status page mapping unreadable: {e}");
        std::collections::HashSet::new()
    });

    tracing::debug!(
        claimed = claimed.len(),
        status_attached = status_attached.len(),
        "[synthetics scheduler] status page membership for this tick"
    );

    Some(GateContext {
        remaining,
        policies,
        status_attached,
    })
}

/// One org's SPEC §6.6 exhaustion policy.
#[cfg(feature = "cloud")]
async fn resolve_pool_policy(org_id: &str) -> PoolExhaustionPolicy {
    pool_policy_from(
        o2_enterprise::enterprise::cloud::ai_credits::resolve_ai_credit_exhaustion_policy(org_id)
            .await,
    )
}

/// E18/T36's *notify* half. Nothing else reads [`PoolGate::RunAndNotify`], so
/// without this the variant would carry no behaviour at all.
#[cfg(feature = "cloud")]
fn log_contract_notice(synthetics_id: &str, org_id: &str, verdict: PoolGate, now_us: i64) {
    if verdict != PoolGate::RunAndNotify {
        return;
    }
    if POOL_GATE_LOG.allow(synthetics_id, "contract", now_us) {
        tracing::warn!(
            synthetics_id = %synthetics_id,
            org_id = %org_id,
            "[synthetics scheduler] contract org: synthetics steps are never pool-gated — \
             running, and this is the notification §6.6 asks for (logged at most hourly per check)"
        );
    }
}

/// The dead letter both gates leave behind: a `synthetics_results` row and a
/// `triggers` row, so a denied slot is visible to a query and to an alert rule.
///
/// The `triggers` half goes first because it needs no token, and the lookup
/// below returns early for an org that has none — exactly the orgs most likely
/// to be misconfigured.
async fn report_gate_skips(
    synthetic: &synthetics_checks::DueCheck,
    denied: &[String],
    scheduled_ts: i64,
    now_us: i64,
    error_source: &str,
) {
    if denied.is_empty() {
        return;
    }

    for location in denied {
        usage_reporting::publish_triggers_usage(quota_trigger_record(
            synthetic,
            location,
            now_us,
            error_source,
        ));
    }

    // One token lookup per denied CHECK, not per denied slot.
    let ingest_token = match org_ingestion_tokens::find_default_enabled(&synthetic.org_id).await {
        Ok(Some(t)) => t.token,
        Ok(None) => {
            tracing::warn!(
                org_id = %synthetic.org_id,
                "[synthetics scheduler] no enabled ingest token — the skipped slot's result row \
                 was not recorded"
            );
            return;
        }
        Err(e) => {
            tracing::error!(
                org_id = %synthetic.org_id,
                "[synthetics scheduler] ingest token lookup failed, the skipped slot's result \
                 row was not recorded: {e}"
            );
            return;
        }
    };

    let api_endpoint = config::meta::synthetics::api_endpoint();
    let client = reqwest::Client::new();
    for location in denied {
        let result = quota_result_record(synthetic, location, scheduled_ts, now_us, error_source);
        post_json(
            &client,
            &format!(
                "{api_endpoint}/api/{}/synthetics_results/_json",
                synthetic.org_id
            ),
            &ingest_token,
            &result,
            &synthetic.id,
        )
        .await;
    }
}

/// Settles a script check that may not run now as a config-error run: its jobs are inserted
/// settled, so nothing leases them, and the run reaches the check row and the alert.
async fn settle_script_refusal(
    db: &sea_orm::DatabaseConnection,
    synthetic: &synthetics_checks::DueCheck,
    scheduled_ts: i64,
    now_us: i64,
    reason: &str,
) {
    let run_id = svix_ksuid::Ksuid::new(None, None).to_string();
    if let Err(e) = synthetics_runs::insert_run(
        db,
        synthetics_runs::InsertRunParams {
            id: &run_id,
            synthetics_id: &synthetic.id,
            org_id: &synthetic.org_id,
            scheduled_ts,
            trigger_type: synthetics_runs::TRIGGER_SCHEDULE,
            job_count: i32::try_from(synthetic.locations.len()).unwrap_or(i32::MAX),
            created_at: now_us,
        },
    )
    .await
    {
        tracing::error!(
            synthetics_id = %synthetic.id,
            "[synthetics scheduler] script refusal insert_run: {e}"
        );
        return;
    }
    let settled = settle_refused_jobs(db, synthetic, &run_id, scheduled_ts, now_us, reason).await;
    match synthetics_runs::finalize_settled_run(db, &run_id, now_us).await {
        Ok(Some(done)) => {
            crate::job_api::after_run_finalized(&done).await;
            crate::job_api::alert_for_swept_run(&done).await;
        }
        Ok(None) => {}
        Err(e) => tracing::error!(
            synthetics_id = %synthetic.id,
            run_id = %run_id,
            "[synthetics scheduler] script refusal finalize: {e}"
        ),
    }
    report_script_refusal(synthetic, &run_id, &settled, scheduled_ts, now_us, reason).await;
}

/// One settled Error job per location; returns `(location, job_id)` of each inserted job.
async fn settle_refused_jobs(
    db: &sea_orm::DatabaseConnection,
    synthetic: &synthetics_checks::DueCheck,
    run_id: &str,
    scheduled_ts: i64,
    now_us: i64,
    reason: &str,
) -> Vec<(String, String)> {
    let result = script_refusal_ack_result(reason);
    let metadata = serde_json::to_string(&synthetics_jobs::JobMetadata {
        tags: synthetic.tags.clone(),
        synthetic_type: serde_json::to_value(&synthetic.check_type)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default(),
        confirm_of: None,
        script_lease_secs: synthetic.script.as_ref().map(|d| d.lease_secs),
    })
    .unwrap_or_else(|_| "{}".to_string());
    let mut settled = Vec::with_capacity(synthetic.locations.len());
    for location in &synthetic.locations {
        let venue = synthetics_locations::get(location).await;
        let (pool, devices) =
            slot_routing(synthetic, venue, location).unwrap_or_else(|| (String::new(), None));
        let p = synthetics_jobs::EnqueueParams {
            synthetics_id: &synthetic.id,
            synthetics_name: &synthetic.name,
            org_id: &synthetic.org_id,
            location,
            env: None,
            pool: &pool,
            scheduled_ts,
            valid_until: now_us,
            run_id,
            browser_devices: devices.as_deref(),
            steps_configured: synthetic.steps_configured,
            metadata: &metadata,
            runtime: Some(config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST),
        };
        match synthetics_jobs::enqueue_settled(db, p, &result, now_us).await {
            Ok(Some(job_id)) => settled.push((location.clone(), job_id)),
            Ok(None) => {}
            Err(e) => tracing::error!(
                synthetics_id = %synthetic.id,
                location = %location,
                "[synthetics scheduler] script refusal job: {e}"
            ),
        }
    }
    settled
}

/// The job `result` an ack of the same refusal at resolve would write.
fn script_refusal_ack_result(reason: &str) -> String {
    serde_json::json!({
        "error_source": crate::alerting::ERROR_SOURCE_CONFIG,
        "status_reason": crate::job_api::REASON_CONFIG_SCRIPT_REFUSED,
        "error": reason,
    })
    .to_string()
}

/// Records the result row of each settled job of a refused script check.
async fn report_script_refusal(
    synthetic: &synthetics_checks::DueCheck,
    run_id: &str,
    settled: &[(String, String)],
    scheduled_ts: i64,
    now_us: i64,
    reason: &str,
) {
    if settled.is_empty() {
        return;
    }
    let ingest_token = match org_ingestion_tokens::find_default_enabled(&synthetic.org_id).await {
        Ok(Some(t)) => t.token,
        _ => {
            tracing::warn!(
                org_id = %synthetic.org_id,
                "[synthetics scheduler] no ingest token, the script refusal was not recorded"
            );
            return;
        }
    };
    let api_endpoint = config::meta::synthetics::api_endpoint();
    let client = reqwest::Client::new();
    for (location, job_id) in settled {
        let result = script_refusal_record(
            synthetic,
            location,
            (run_id, job_id),
            scheduled_ts,
            now_us,
            reason,
        );
        post_json(
            &client,
            &format!(
                "{api_endpoint}/api/{}/synthetics_results/_json",
                synthetic.org_id
            ),
            &ingest_token,
            &result,
            &synthetic.id,
        )
        .await;
    }
}

fn script_refusal_record(
    synthetic: &synthetics_checks::DueCheck,
    location: &str,
    (run_id, job_id): (&str, &str),
    scheduled_ts: i64,
    now_us: i64,
    reason: &str,
) -> serde_json::Value {
    let mut rec = quota_result_record(
        synthetic,
        location,
        scheduled_ts,
        now_us,
        crate::alerting::ERROR_SOURCE_CONFIG,
    );
    if let Some(row) = rec.get_mut(0) {
        row["run_id"] = run_id.into();
        row["job_id"] = job_id.into();
        row["execution_id"] = job_id.into();
        row["error"] = reason.into();
        row["status_reason"] = crate::job_api::REASON_CONFIG_SCRIPT_REFUSED.into();
        row["check_runtime"] = config::meta::synthetics_script::RUNTIME_PLAYWRIGHT_TEST.into();
    }
    rec
}

/// A lapsed trial does not un-lapse; an exhausted grant re-opens on subscribe or a raised limit.
fn skip_reason(error_source: &str) -> SkipMessages {
    match error_source {
        ERROR_SOURCE_TRIAL => SkipMessages {
            result: "the organization's free trial has ended, so this run was skipped. The \
                     check is still enabled and resumes automatically once the organization \
                     subscribes.",
            trigger: "the organization's free trial has ended — runs skipped until it subscribes",
        },
        _ => SkipMessages {
            result: "the organization's included synthetics steps are exhausted, so this run \
                     was skipped. The check is still enabled and resumes automatically once the \
                     organization subscribes or its step limit is raised.",
            trigger: "synthetics step quota exhausted — runs skipped until the organization \
                      subscribes or its step limit is raised",
        },
    }
}

/// The `synthetics_results` row a denied slot leaves behind.
///
/// Pure, so §6.6's hard requirements are assertable without an ingest endpoint:
/// it carries the `error_source` and says nothing about the check's `enabled`
/// state. `execution_id == job_id == ""` because there IS no job.
fn quota_result_record(
    synthetic: &synthetics_checks::DueCheck,
    location: &str,
    scheduled_ts: i64,
    now_us: i64,
    error_source: &str,
) -> serde_json::Value {
    let error = skip_reason(error_source).result;
    serde_json::json!([{
        "_timestamp": now_us,
        "job_id": "",
        "run_id": "",
        "execution_id": "",
        "synthetics_id": synthetic.id,
        "synthetics_name": synthetic.name,
        "tags": synthetic.tags,
        "org_id": synthetic.org_id,
        "location": location,
        "scheduled_ts": scheduled_ts,
        "status": "error",
        "error_source": error_source,
        "error": error,
        "response_time_ms": 0,
        "dispatch_attempt": 0
    }])
}

/// The `triggers` row a denied slot leaves — the half an alert rule reads.
fn quota_trigger_record(
    synthetic: &synthetics_checks::DueCheck,
    location: &str,
    now_us: i64,
    error_source: &str,
) -> TriggerData {
    let error = skip_reason(error_source).trigger;
    TriggerData {
        _timestamp: now_us,
        org: synthetic.org_id.clone(),
        module: TriggerDataType::Synthetics,
        key: format!("{}/{}", synthetic.name, synthetic.id),
        next_run_at: synthetic.next_run_at,
        status: RunOutcome::Error,
        start_time: now_us,
        end_time: now_us,
        error: Some(error.to_string()),
        // `orphan`, `dispatch`, `quota` and `trial` share this stream and this `status`.
        synthetics_error_source: Some(error_source.to_string()),
        synthetics_location: Some(location.to_string()),
        ..TriggerData::default()
    }
}

/// Posts one record and logs what ingest said.
/// A non-2xx is checked explicitly: `send()` resolves to `Ok` for a 401 as
/// readily as for a 200, so treating the transport error as the only failure
/// drops every record from a mis-scoped token and logs nothing.
pub(crate) async fn post_json(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    body: &serde_json::Value,
    synthetics_id: &str,
) {
    match client
        .post(url)
        .basic_auth("ingest", Some(token))
        .json(body)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {}
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            tracing::error!(
                synthetics_id = %synthetics_id,
                url = %url,
                %status,
                "[synthetics scheduler] dead-letter write rejected: {}",
                body.chars().take(512).collect::<String>()
            );
        }
        Err(e) => {
            tracing::error!(
                synthetics_id = %synthetics_id,
                url = %url,
                "[synthetics scheduler] dead-letter write failed: {e}"
            );
        }
    }
}

/// Compute a check's next run time, anchored to its SCHEDULED time (`anchor`,
/// i.e. the `next_run_at` that made it due) rather than the tick time (`now_us`).
///
/// Anchoring to `now_us` would re-add the scheduler's tick + fetch lag on every
/// cycle, so the effective interval became `configured + lag` and run times
/// drifted ever later with irregular gaps (fixed-delay). Anchoring to the
/// scheduled time keeps the cadence fixed-rate (12:00, 12:01, 12:02, …) ± the
/// tick granularity, with no accumulating drift.
///
/// If the anchored slot is already in the past — the scheduler fell behind
/// (paused / backlog), or a cron slot after the anchor already passed — skip the
/// missed slots forward to the next slot strictly after `now_us`, so the check
/// fires once and re-anchors instead of firing a catch-up burst. Falls back to a
/// `now`-anchored slot if the frequency can't compute (e.g. invalid cron, which
/// is prevented by create/update validation).
/// The `scheduled_ts` stamped on a run and its jobs: the slot that made the
/// check due, falling back to `now_us` when there is no slot.
///
/// Every node must derive the SAME value for a given slot — that is what makes
/// `synthetics_jobs_dedup_uq (synthetics_id, location, scheduled_ts)` a real
/// backstop rather than a constraint that never fires.
fn dedup_slot(next_run_at: i64, now_us: i64) -> i64 {
    if next_run_at > 0 { next_run_at } else { now_us }
}

/// Deterministic sub-interval offset for a check, in microseconds.
///
/// Keyed off the check id alone, so every node and restart computes the same
/// value. Load-bearing: the result lands in `next_run_at`, which becomes the
/// `scheduled_ts` feeding `synthetics_jobs_dedup_uq`. A random or per-node
/// offset would make two nodes write different slots for one check, so they
/// would never collide and the duplicate-enqueue backstop would be gone.
///
/// FNV-1a, not `DefaultHasher` (unstable across Rust versions), not `ahash`
/// (randomly seeded per process), not `config::utils::hash::sum64` (gxhash,
/// which falls back to `DefaultHasher` when the feature is off). Changing the
/// hash re-spreads every existing check once; the golden test pins it.
fn jitter_offset_us(synthetics_id: &str, interval_secs: i64) -> i64 {
    if interval_secs <= 0 {
        return 0;
    }
    // A malformed frequency could overflow the microsecond conversion, which
    // panics in debug. This runs inside the claim transaction, so one bad row
    // must not take the scheduler down: treat it as "no jitter".
    let Some(window_us) = interval_secs.checked_mul(1_000_000) else {
        return 0;
    };
    let h = fnv::new().sum64(synthetics_id);
    (h % (window_us as u64)) as i64
}

fn compute_next_run_at(
    freq: &SyntheticFrequency,
    anchor: i64,
    now_us: i64,
    tz_offset: i32,
    synthetics_id: &str,
    jitter_enabled: bool,
) -> i64 {
    let raw = match freq.next_run_at(anchor, tz_offset) {
        // Anchored slot is still in the future — use it as-is (no drift).
        Ok(t) if t > now_us => t,
        // Behind, or cron slot after the anchor already passed — skip forward to
        // the next slot strictly after now (fire once, re-anchor).
        Ok(_) => freq
            .next_run_at(now_us, tz_offset)
            .unwrap_or_else(|_| now_us + freq.interval_secs().max(5) * 1_000_000),
        Err(_) => now_us + freq.interval_secs().max(5) * 1_000_000,
    };

    if !jitter_enabled {
        return raw;
    }
    // A cron slot is a user-stated wall-clock instant: `0 * * * * *` means "on
    // the minute", and shifting it by a hash would break that promise. It is
    // also the divide-by-zero trap — `interval_secs()` is 0 for cron.
    if freq.frequency_type == SyntheticFrequencyType::Cron {
        return raw;
    }
    let interval_secs = freq.interval_secs();
    if interval_secs <= 0 {
        return raw;
    }
    let Some(interval_us) = interval_secs.checked_mul(1_000_000) else {
        return raw;
    };
    let offset = jitter_offset_us(synthetics_id, interval_secs);

    // Snap onto the check's absolute grid (`k * interval + offset`) rather than
    // returning `raw + offset` — that is the difference between jitter and
    // drift. `raw` is `anchor + interval` where `anchor` is the stored
    // `next_run_at`, so adding the offset would bake it into the next cycle's
    // anchor and re-add it every cycle.
    //
    // Snapping is idempotent (on-grid maps to itself, so the steady state is a
    // pure `+ interval`) and self-healing for the writers that bypass this
    // function and store an un-jittered value: `update_synthetic` and `create`
    // with an explicit `start`.
    let mut next = (raw - offset).div_euclid(interval_us) * interval_us + offset;
    // Snapping rounds down, so it can land at or before now; bounded by
    // `offset < interval`, so one interval is always enough.
    if next <= now_us {
        next += interval_us;
    }
    next
}
#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use config::meta::synthetics::{SyntheticFrequency, SyntheticFrequencyType};

    use super::{compute_next_run_at, dedup_slot, jitter_offset_us};

    fn freq(t: SyntheticFrequencyType, interval: i64, cron: &str) -> SyntheticFrequency {
        SyntheticFrequency {
            frequency_type: t,
            interval,
            cron: cron.to_string(),
            timezone: None,
        }
    }

    /// A KSUID-shaped check id, used wherever a test needs *an* id but does not
    /// care which one. Real `synthetics_checks.id` values are 27-char base62
    /// KSUIDs, so tests exercise the hash over the shape it sees in production.
    const ID: &str = "2iRXmH4pQ7bLtVzKcN9sYdFgWjE";

    /// Deterministic KSUID-shaped id generator — an LCG, not an RNG, so the
    /// whole suite is reproducible byte-for-byte on every run and every machine.
    /// Jitter tests must never depend on randomness: the property under test IS
    /// determinism.
    fn ksuid_like(i: u64) -> String {
        const A: u64 = 6364136223846793005;
        const C: u64 = 1442695040888963407;
        const ALPHABET: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
        let mut x = i.wrapping_mul(A).wrapping_add(C);
        let mut s = String::with_capacity(27);
        for _ in 0..27 {
            x = x.wrapping_mul(A).wrapping_add(C);
            s.push(ALPHABET[((x >> 33) % 62) as usize] as char);
        }
        s
    }

    #[test]
    fn compute_interval_seconds() {
        let now = 1_000_000_000_000i64;
        let f = freq(SyntheticFrequencyType::Seconds, 30, "");
        assert_eq!(f.next_run_at(now, 0).unwrap(), now + 30_000_000);
    }

    #[test]
    fn compute_interval_minutes() {
        let now = 1_000_000_000_000i64;
        let f = freq(SyntheticFrequencyType::Minutes, 5, "");
        assert_eq!(f.next_run_at(now, 0).unwrap(), now + 300_000_000);
    }

    #[test]
    fn compute_interval_hours() {
        let now = 1_000_000_000_000i64;
        let f = freq(SyntheticFrequencyType::Hours, 1, "");
        assert_eq!(f.next_run_at(now, 0).unwrap(), now + 3_600_000_000);
    }

    #[test]
    fn compute_cron_empty_errors() {
        let now = 1_000_000_000_000i64;
        let f = freq(SyntheticFrequencyType::Cron, 0, "");
        assert!(f.next_run_at(now, 0).is_err());
    }

    #[test]
    fn compute_cron_valid() {
        let now_us = 1_000_000_000_000_000i64; // 2001-09-08T21:46:40Z
        let f = freq(SyntheticFrequencyType::Cron, 0, "0 * * * * *"); // every minute
        let next = f.next_run_at(now_us, 0).unwrap();
        assert!(next > now_us, "next_run_at must be in the future");
        assert!(
            next - now_us <= 120_000_000,
            "next should be within 2 minutes"
        );
    }

    // ── compute_next_run_at: anchoring + skip-missed (the trigger-drift fix) ──

    const MIN_US: i64 = 60_000_000;

    /// On-time cycle: the check fired a little late (now = anchor + 3s tick lag),
    /// but the next run must be anchored to the SCHEDULED time (anchor + 60s),
    /// NOT to now (which would be anchor + 63s → drift).
    #[test]
    fn anchors_to_scheduled_time_not_tick_time() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let anchor = 1_000_000_000_000i64; // scheduled due time
        let now = anchor + 3_000_000; // picked up 3s late
        let next = compute_next_run_at(&f, anchor, now, 0, ID, false);
        assert_eq!(next, anchor + MIN_US, "must anchor to scheduled time");
        assert_ne!(next, now + MIN_US, "must NOT anchor to tick time (drift)");
    }

    /// Repeated cycles never drift: feed each computed next back as the anchor,
    /// with a fresh (varying) tick lag each time — the schedule stays exactly on
    /// the original 1-minute grid.
    #[test]
    fn no_cumulative_drift_across_cycles() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let start = 1_000_000_000_000i64;
        let mut anchor = start;
        for i in 1..=20 {
            let lag = (i % 5) * 1_000_000; // 0..4s of jitter, varies per cycle
            let now = anchor + lag;
            anchor = compute_next_run_at(&f, anchor, now, 0, ID, false);
            assert_eq!(
                anchor,
                start + i * MIN_US,
                "cycle {i} must stay on the fixed grid, no drift"
            );
        }
    }

    /// Skip-missed: scheduler was down long enough that the anchored slot is in
    /// the past — must jump to a single future slot (fire once, re-anchor), NOT
    /// return anchor+interval (still in the past → would burst).
    #[test]
    fn skips_missed_slots_when_behind() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let anchor = 1_000_000_000_000i64;
        let now = anchor + 5 * MIN_US + 12_000_000; // ~5 missed minutes + 12s
        let next = compute_next_run_at(&f, anchor, now, 0, ID, false);
        assert!(next > now, "must be in the future (fire once, not a burst)");
        assert_ne!(
            next,
            anchor + MIN_US,
            "must skip missed slots, not anchor+1"
        );
    }

    /// Cron on-time: anchored slot is in the future → returned as-is.
    #[test]
    fn cron_anchors_forward() {
        let f = freq(SyntheticFrequencyType::Cron, 0, "0 * * * * *"); // every minute
        let anchor = 1_000_000_000_000_000i64;
        let now = anchor + 2_000_000; // 2s late
        let next = compute_next_run_at(&f, anchor, now, 0, ID, false);
        assert!(next > now);
        assert!(next - anchor <= 120_000_000);
    }

    /// Cron behind: the slot after the anchor already passed → skip to the next
    /// slot strictly after now.
    #[test]
    fn cron_skips_missed_when_behind() {
        let f = freq(SyntheticFrequencyType::Cron, 0, "0 * * * * *");
        let anchor = 1_000_000_000_000_000i64;
        let now = anchor + 10 * MIN_US; // 10 minutes behind
        let next = compute_next_run_at(&f, anchor, now, 0, ID, false);
        assert!(next > now, "must be after now");
        assert!(
            next - now <= 120_000_000,
            "next slot within ~a minute of now"
        );
    }

    /// Invalid frequency (empty cron) → defensive fallback to a future slot.
    #[test]
    fn invalid_cron_falls_back_to_future() {
        let f = freq(SyntheticFrequencyType::Cron, 0, ""); // errors in next_run_at
        let now = 1_000_000_000_000i64;
        let next = compute_next_run_at(&f, now, now, 0, ID, false);
        assert!(next > now, "fallback must still be in the future");
    }

    /// The dedup key must be the SLOT, so every node computes the same value.
    ///
    /// `synthetics_jobs_dedup_uq (synthetics_id, location, scheduled_ts)` +
    /// `ON CONFLICT DO NOTHING` are the design's idempotent enqueue. Stamping
    /// each node's own tick clock meant two schedulers never collided and the
    /// constraint never fired — present in the schema, inert in practice.
    #[test]
    fn scheduled_ts_is_the_slot_not_the_tick() {
        let slot = 1_750_000_000_000_000i64;
        // Two nodes notice the same slot 4s apart. Both must derive the SAME key.
        for tick_lag in [0i64, 1_000_000, 4_000_000] {
            let now_us = slot + tick_lag;
            let scheduled_ts = dedup_slot(slot, now_us);
            assert_eq!(
                scheduled_ts, slot,
                "tick lag {tick_lag} must not change the dedup key"
            );
        }
    }

    /// `run_synthetic_now` and re-enable set `next_run_at = 0` to fire at once.
    /// Using that verbatim would date the run to the epoch and report a ~56-year
    /// queue delay, since queue delay is `started_ts - scheduled_ts`.
    #[test]
    fn scheduled_ts_falls_back_to_now_when_there_is_no_slot() {
        let now_us = 1_750_000_000_000_000i64;
        let no_slot = 0i64;
        let scheduled_ts = dedup_slot(no_slot, now_us);
        assert_eq!(
            scheduled_ts, now_us,
            "a manual run is scheduled for now, not 1970"
        );
    }

    // ── jitter_offset_us: deterministic per-check spread (P1-2) ──────────────
    //
    // Without jitter every check of a given frequency becomes due in the same
    // tick, so a thousand 1-minute checks fan out into a thousand simultaneous
    // Lambda invocations, every minute. The offset spreads them across the
    // interval — but it MUST stay a pure function of the check id, because
    // `scheduled_ts` feeds `synthetics_jobs_dedup_uq` and a per-node or random
    // offset would make two nodes write different slots for the same check.

    /// The offset is a pure function of (id, interval): no clock, no RNG, no
    /// per-process seed. Everything else in this feature rests on this — a value
    /// that varies between calls varies between scheduler nodes, and then
    /// `synthetics_jobs_dedup_uq` never fires.
    #[test]
    fn jitter_offset_is_deterministic_across_calls() {
        let sixty = jitter_offset_us(ID, 60);
        let three_hundred = jitter_offset_us(ID, 300);
        for i in 0..1000 {
            assert_eq!(
                jitter_offset_us(ID, 60),
                sixty,
                "call {i} must return the same offset"
            );
            assert_eq!(
                jitter_offset_us(ID, 300),
                three_hundred,
                "call {i} must return the same offset"
            );
        }
    }

    /// Spec §3.3: the offset lives in `[0, interval)`. An offset that reached
    /// `interval` would push the check past its *next* slot — i.e. silently skip
    /// a run — and a negative one would schedule it in the past.
    #[test]
    fn jitter_offset_is_within_the_interval_window() {
        for interval_secs in [1i64, 30, 60, 300, 3_600, 86_400] {
            let window_us = interval_secs * 1_000_000;
            for i in 0..500u64 {
                let id = ksuid_like(i);
                let offset = jitter_offset_us(&id, interval_secs);
                assert!(
                    offset >= 0,
                    "offset must never be negative: id={id} interval={interval_secs}s offset={offset}"
                );
                assert!(
                    offset < window_us,
                    "offset must stay inside the window: id={id} interval={interval_secs}s offset={offset}"
                );
            }
        }
    }

    /// The test that proves the feature actually works: 10 000 checks on a
    /// 1-minute frequency must land roughly evenly across the 60 seconds of the
    /// minute, not pile up in a few buckets. A uniform hash gives ~1.67% per
    /// bucket; anything over ~4% means the spread is lumpy and the thundering
    /// herd is only partly broken. Every bucket must also be used — an unused
    /// second is a second of capacity the spread never reaches.
    #[test]
    fn jitter_offset_spreads_evenly_across_the_window() {
        const N: usize = 10_000;
        const BUCKETS: usize = 60;
        let mut hist = [0usize; BUCKETS];
        for i in 0..N as u64 {
            let offset = jitter_offset_us(&ksuid_like(i), 60);
            hist[(offset / 1_000_000) as usize] += 1;
        }
        let cap = N * 4 / 100; // ~4% ceiling; uniform is ~1.67%
        for (second, &count) in hist.iter().enumerate() {
            assert!(
                count > 0,
                "second {second} of the minute got no checks — spread has holes"
            );
            assert!(
                count <= cap,
                "second {second} holds {count} of {N} checks (> {cap}) — spread is lumpy"
            );
        }
    }

    /// GOLDEN TEST — do not "fix" this by updating the numbers.
    ///
    /// Pins the exact hash. Swapping it silently re-spreads every existing
    /// check, and mid-deploy two nodes on different builds would disagree about
    /// `scheduled_ts`, so the dedup index stops firing. A deliberate change here
    /// means a one-time re-spread of the whole fleet — say so in the PR.
    #[test]
    fn jitter_offset_golden_values_pin_the_hash() {
        // FNV-1a("2iRXmH4pQ7bLtVzKcN9sYdFgWjE") = 634995206104941817
        assert_eq!(
            jitter_offset_us("2iRXmH4pQ7bLtVzKcN9sYdFgWjE", 60),
            4_941_817
        );
        assert_eq!(
            jitter_offset_us("2iRXmH4pQ7bLtVzKcN9sYdFgWjE", 300),
            4_941_817
        );

        // FNV-1a("2fN1kQ8ZtYvPbXwLdM3rGh7sJcA") = 9980322736069499633
        assert_eq!(
            jitter_offset_us("2fN1kQ8ZtYvPbXwLdM3rGh7sJcA", 60),
            49_499_633
        );
        assert_eq!(
            jitter_offset_us("2fN1kQ8ZtYvPbXwLdM3rGh7sJcA", 300),
            169_499_633
        );

        // FNV-1a("1hVqB6xTnR4mKdW9zPsLcYfJgE2") = 13330849846794661402
        assert_eq!(
            jitter_offset_us("1hVqB6xTnR4mKdW9zPsLcYfJgE2", 60),
            54_661_402
        );
        assert_eq!(
            jitter_offset_us("1hVqB6xTnR4mKdW9zPsLcYfJgE2", 300),
            294_661_402
        );
    }

    /// `interval_secs()` returns 0 for cron and could be non-positive for a
    /// malformed frequency. The offset is `hash % (interval_secs * 1_000_000)`,
    /// so an unguarded 0 is a divide-by-zero panic inside the scheduler's claim
    /// transaction — one bad row would take the whole scheduler down.
    #[test]
    fn jitter_offset_is_zero_for_non_positive_interval() {
        assert_eq!(
            jitter_offset_us(ID, 0),
            0,
            "cron yields interval_secs() == 0"
        );
        assert_eq!(jitter_offset_us(ID, -1), 0);
        assert_eq!(jitter_offset_us("", 0), 0);
    }

    // ── compute_next_run_at with jitter ──────────────────────────────────────

    /// The jittered run lands on the check's OWN grid — `k * interval + offset`
    /// — and never further than one interval away from now. `next % interval ==
    /// offset` is exactly "inside `[slot, slot + interval)`" with the slot being
    /// the grid cell the run falls in.
    #[test]
    fn jittered_run_lands_on_the_checks_own_grid_slot() {
        let f = freq(SyntheticFrequencyType::Minutes, 5, "");
        let interval_us = 300 * 1_000_000i64;
        let anchor = 1_750_000_000_000_000i64;
        let now = anchor + 3_000_000; // 3s tick lag, the check is due
        let offset = jitter_offset_us(ID, 300);

        let next = compute_next_run_at(&f, anchor, now, 0, ID, true);

        assert_eq!(
            next.rem_euclid(interval_us),
            offset,
            "run must sit exactly `offset` into its grid slot"
        );
        assert!(next > now, "next run must be strictly in the future");
        assert!(
            next - now <= interval_us,
            "jitter must never delay a run by more than one interval"
        );
    }

    /// Cron is a user-stated wall-clock instant: `0 * * * * *` means "on the
    /// minute", and shifting it by a hash would break that promise (spec §3.3).
    /// It is also the divide-by-zero trap — `interval_secs()` is 0 for cron, so
    /// any `% (interval_secs * 1_000_000)` reached by a cron frequency panics.
    #[test]
    fn cron_is_never_jittered() {
        // Valid cron: interval_secs() == 0, so this also proves no divide-by-zero.
        let f = freq(SyntheticFrequencyType::Cron, 0, "0 * * * * *");
        assert_eq!(
            f.interval_secs(),
            0,
            "cron has no interval to jitter within"
        );
        let anchor = 1_000_000_000_000_000i64;
        let now = anchor + 2_000_000;
        let jittered = compute_next_run_at(&f, anchor, now, 0, ID, true);
        let plain = compute_next_run_at(&f, anchor, now, 0, ID, false);
        assert_eq!(
            jittered, plain,
            "cron must be byte-identical with jitter on and off"
        );
        assert_eq!(
            jittered % 60_000_000,
            0,
            "`0 * * * * *` must still fire exactly on the minute"
        );

        // Invalid cron: next_run_at errors, interval_secs() is still 0 — the
        // fallback path must not reach a modulo either.
        let bad = freq(SyntheticFrequencyType::Cron, 0, "");
        let now = 1_000_000_000_000i64;
        assert_eq!(
            compute_next_run_at(&bad, now, now, 0, ID, true),
            compute_next_run_at(&bad, now, now, 0, ID, false),
            "the invalid-cron fallback must not be jittered (and must not panic)"
        );
    }

    /// The kill switch (`ZO_SYNTHETICS_SCHEDULER_JITTER_ENABLED=false`) must
    /// restore today's behaviour exactly — not approximately. These literals are
    /// the values the pre-jitter tests above assert, repeated here so the switch
    /// is pinned independently of them.
    #[test]
    fn jitter_disabled_is_byte_identical_to_today() {
        // Interval, on time: anchored to the scheduled time, not the tick.
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let anchor = 1_000_000_000_000i64;
        assert_eq!(
            compute_next_run_at(&f, anchor, anchor + 3_000_000, 0, ID, false),
            1_000_060_000_000,
        );

        // Interval, behind: skip the missed slots, re-anchor on now.
        let behind = anchor + 5 * MIN_US + 12_000_000;
        assert_eq!(
            compute_next_run_at(&f, anchor, behind, 0, ID, false),
            behind + MIN_US,
        );

        // Cron, on time: the next stated wall-clock instant.
        let c = freq(SyntheticFrequencyType::Cron, 0, "0 * * * * *");
        let cron_anchor = 1_000_000_000_000_000i64;
        assert_eq!(
            compute_next_run_at(&c, cron_anchor, cron_anchor + 2_000_000, 0, ID, false),
            1_000_000_020_000_000,
        );

        // Invalid cron: defensive `now + 5s` fallback.
        let bad = freq(SyntheticFrequencyType::Cron, 0, "");
        assert_eq!(
            compute_next_run_at(&bad, anchor, anchor, 0, ID, false),
            1_000_005_000_000,
        );
    }

    /// `run_synthetic_now` and re-enable set `next_run_at = 0` so the check is
    /// due on the very next tick (`service.rs:519`, `:389`). Jitter must not
    /// turn "run it now" into "run it up to a whole interval from now" — a user
    /// pressing Run would sit watching nothing happen for a minute.
    #[test]
    fn run_now_anchor_zero_still_fires_promptly() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let now = 1_750_000_000_000_000i64;
        let next = compute_next_run_at(&f, 0, now, 0, ID, true);
        assert!(next > now, "must be strictly in the future");
        assert!(
            next - now <= MIN_US,
            "an explicitly-triggered run must not be pushed out a whole interval"
        );
        assert_eq!(
            next.rem_euclid(MIN_US),
            jitter_offset_us(ID, 60),
            "and it must still land on the check's grid"
        );
    }

    /// THE dedup guarantee. Two nodes see the same check at the same slot but on
    /// their own clocks, up to a TICK apart, and must compute a byte-identical
    /// next slot — that value becomes `scheduled_ts`, and
    /// `synthetics_jobs_dedup_uq` + `ON CONFLICT DO NOTHING` is the last
    /// backstop against duplicate dispatch. If this regresses the two nodes
    /// never collide and that backstop is silently gone.
    #[test]
    fn two_scheduler_nodes_compute_the_same_next_slot() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        // Steady state: the stored slot is already on this check's grid.
        let seed = 1_750_000_000_000_000i64;
        let slot = compute_next_run_at(&f, seed, seed, 0, ID, true);

        let node_a = compute_next_run_at(&f, slot, slot, 0, ID, true);
        let node_b = compute_next_run_at(&f, slot, slot + 1_000_000, 0, ID, true);
        let node_c = compute_next_run_at(&f, slot, slot + 4_000_000, 0, ID, true);

        assert_eq!(node_a, node_b, "1s of tick lag must not change the slot");
        assert_eq!(node_a, node_c, "4s of tick lag must not change the slot");
        assert_eq!(node_a, slot + MIN_US, "and the slot is the next grid point");
    }

    /// Jitter changes the VALUE of `next_run_at`, never the SHAPE of the dedup
    /// key: `dedup_slot` still hands back the stored slot verbatim, so the tuple
    /// `(synthetics_id, location, scheduled_ts)` is the same tuple it was, and
    /// the unique index still suppresses a second enqueue for the same slot.
    /// Modelled with a set rather than a database so the test stays pure.
    #[test]
    fn jitter_does_not_change_the_shape_of_the_dedup_key() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let seed = 1_750_000_000_000_000i64;
        let jittered_slot = compute_next_run_at(&f, seed, seed, 0, ID, true);
        assert_ne!(
            jittered_slot.rem_euclid(MIN_US),
            0,
            "precondition: this check's slot really is off the round minute"
        );

        // A jittered slot flows through `dedup_slot` unchanged, whatever the tick.
        for tick_lag in [0i64, 1_000_000, 4_000_000] {
            assert_eq!(
                dedup_slot(jittered_slot, jittered_slot + tick_lag),
                jittered_slot,
                "the jittered slot IS the dedup key"
            );
        }

        // `ON CONFLICT DO NOTHING`: the second insert of the same tuple is a no-op.
        let mut index: HashSet<(&str, &str, i64)> = HashSet::new();
        let key = (ID, "us-east-1", dedup_slot(jittered_slot, jittered_slot));
        assert!(index.insert(key), "first enqueue wins");
        assert!(
            !index.insert(key),
            "second enqueue for the same slot is dropped"
        );
        // A different location is a different job, not a duplicate.
        assert!(index.insert((ID, "eu-west-1", key.2)));
    }

    /// The acceptance criterion: 100 checks on the same 1-minute frequency must
    /// no longer fire in the same second. Before jitter the answer here was 1 —
    /// every check due at `:00`, one spike per minute into the dispatcher.
    #[test]
    fn distinct_checks_spread_across_the_minute() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let anchor = 1_750_000_000_000_000i64;
        let now = anchor + 3_000_000;

        let seconds: HashSet<i64> = (0..100u64)
            .map(|i| {
                let id = ksuid_like(i);
                let next = compute_next_run_at(&f, anchor, now, 0, &id, true);
                (next / 1_000_000) % 60
            })
            .collect();

        assert!(
            seconds.len() > 45,
            "100 same-frequency checks must span > 45 distinct seconds, got {}",
            seconds.len()
        );
    }

    // ── jitter must not become drift ─────────────────────────────────────────

    /// The failure mode this feature is one line away from: returning
    /// `anchor + interval + offset` bakes the offset into the next cycle's
    /// anchor and re-adds it every cycle, so the check slides later forever.
    /// Snapping onto the absolute grid is idempotent, so the gap stays exactly
    /// the interval.
    #[test]
    fn no_cumulative_drift_across_cycles_with_jitter() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let offset = jitter_offset_us(ID, 60);
        let mut anchor = 1_000_000_000_000i64;
        let mut grid_start = 0i64;
        let mut prev = 0i64;

        for i in 1..=20 {
            let lag = (i % 5) * 1_000_000; // 0..4s of tick lag, varies per cycle
            let now = anchor + lag;
            let next = compute_next_run_at(&f, anchor, now, 0, ID, true);

            assert_eq!(
                next.rem_euclid(MIN_US),
                offset,
                "cycle {i} must stay on the check's jittered grid"
            );
            if i == 1 {
                grid_start = next;
            } else {
                assert_eq!(
                    next - prev,
                    MIN_US,
                    "cycle {i}: gap must be exactly the interval — jitter is not re-added"
                );
                assert_eq!(
                    next,
                    grid_start + (i - 1) * MIN_US,
                    "cycle {i} must stay on the fixed grid, no accumulated drift"
                );
            }
            prev = next;
            anchor = next;
        }
    }

    /// Idempotence, stated directly: an anchor that is already on the grid
    /// advances by exactly one interval and by nothing else. This is what makes
    /// the steady state drift-free.
    #[test]
    fn jitter_is_idempotent_on_an_on_grid_anchor() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let offset = jitter_offset_us(ID, 60);
        let anchor = 29_166_666 * MIN_US + offset; // on-grid by construction
        let now = anchor + 3_000_000;
        assert_eq!(
            compute_next_run_at(&f, anchor, now, 0, ID, true),
            anchor + MIN_US,
            "an on-grid anchor must advance by exactly one interval"
        );
    }

    /// Self-healing. Two writers bypass `compute_next_run_at` entirely and store
    /// an un-jittered `next_run_at`: `update_synthetic` writes a raw
    /// `frequency.next_run_at(now)` (`service.rs:236-242`) and `create` writes
    /// `check.start` (`synthetics_checks.rs:312`). Both land off the check's
    /// grid; the next scheduler pass must pull them back onto it, so an edited
    /// check does not stay unspread forever.
    #[test]
    fn off_grid_anchor_is_pulled_onto_the_grid_in_one_pass() {
        let f = freq(SyntheticFrequencyType::Minutes, 1, "");
        let offset = jitter_offset_us(ID, 60);

        // What `update_synthetic` stores: now + interval, no jitter.
        let edited_at = 1_000_000_000_000i64;
        let anchor = f.next_run_at(edited_at, 0).unwrap();
        assert_ne!(
            anchor.rem_euclid(MIN_US),
            offset,
            "precondition: the stored anchor really is off the grid"
        );

        // The check comes due at that anchor and the scheduler picks it up 2s late.
        let now = anchor + 2_000_000;
        let next = compute_next_run_at(&f, anchor, now, 0, ID, true);
        assert_eq!(
            next.rem_euclid(MIN_US),
            offset,
            "one pass must snap the check onto its grid"
        );
        assert!(next > now, "and still be in the future");
        assert!(
            next - now <= MIN_US,
            "without skipping more than one interval"
        );

        // And it stays there.
        assert_eq!(
            compute_next_run_at(&f, next, next + 1_000_000, 0, ID, true),
            next + MIN_US,
            "subsequent passes are pure fixed-rate advances"
        );
    }
}

/// The trial gate — §7.1 gate order, §7.2's live bug, E19/E20, T34, every case a pure call.
#[cfg(test)]
mod trial_gate_tests {
    use super::{
        BillingSubscription, ERROR_SOURCE_TRIAL, LogCooldown, TRIAL_GATE_LOG_COOLDOWN_US,
        TrialGate, trial_gate_decision, trial_gate_reads_needed,
    };

    const ON: bool = true;
    const OFF: bool = false;

    /// A trial that ended at this instant, rounded so the boundary case is exact.
    const TRIAL_ENDS: i64 = 1_800_000_000_000_000;
    const AN_HOUR: i64 = 3_600_000_000;

    const ORG: &str = "cust_7f2a";

    /// A KSUID-shaped check id — the throttle is keyed by `synthetics_checks.id`.
    const A_CHECK: &str = "2iRXmH4pQ7bLtVzKcN9sYdFgWjE";

    fn run(expected: TrialGate, actual: TrialGate, why: &str) {
        assert_eq!(expected, actual, "{why}");
    }

    fn skip() -> TrialGate {
        TrialGate::Skip {
            error_source: ERROR_SOURCE_TRIAL,
        }
    }

    /// The persisted vocabulary value, pinned: U-12's alert rule filters on this spelling.
    #[test]
    fn the_error_source_is_trial() {
        assert_eq!(ERROR_SOURCE_TRIAL, "trial");
    }

    /// **T34 — the live bug of §7.2.** A trial-expired org costs us a Lambda
    /// invocation, a browser journey and an S3 write, and then has its result
    /// rejected at ingest with a 429. Under step billing the steps arrive on the
    /// *ack*, not an ingest route, so the org would be BILLED for data it never
    /// receives. The gate must deny before anything is enqueued.
    #[test]
    fn t34_trial_expired_org_is_skipped() {
        run(
            skip(),
            trial_gate_decision(
                ON,
                ORG,
                BillingSubscription::Absent,
                TRIAL_ENDS,
                TRIAL_ENDS + 1,
            ),
            "a trial-expired org with no billing row must not be scheduled at all",
        );
    }

    #[test]
    fn an_org_still_inside_its_trial_runs() {
        run(
            TrialGate::Run,
            trial_gate_decision(
                ON,
                ORG,
                BillingSubscription::Absent,
                TRIAL_ENDS,
                TRIAL_ENDS - AN_HOUR,
            ),
            "a live trial is the normal case and must not be gated",
        );
    }

    /// Arm 1. The fleet-wide kill switch, and the escape hatch if the gate ever
    /// misfires; it must win over every date, which is why it is the first arm.
    #[test]
    fn trial_checking_disabled_runs_regardless_of_dates() {
        for subscription in [
            BillingSubscription::Absent,
            BillingSubscription::Free,
            BillingSubscription::Paid,
        ] {
            run(
                TrialGate::Run,
                trial_gate_decision(
                    OFF,
                    ORG,
                    subscription,
                    TRIAL_ENDS,
                    TRIAL_ENDS + 365 * 24 * AN_HOUR,
                ),
                "with trial checking off, nothing is gated — not even a year past expiry",
            );
        }
    }

    /// Arm 2. Gating `_meta` would silently stop the platform's own checks.
    #[test]
    fn the_meta_org_always_runs() {
        run(
            TrialGate::Run,
            trial_gate_decision(
                ON,
                config::META_ORG_ID,
                BillingSubscription::Absent,
                TRIAL_ENDS,
                TRIAL_ENDS + 365 * 24 * AN_HOUR,
            ),
            "the meta org is exempt in `is_org_in_free_trial_period` and must stay exempt here",
        );
        assert_eq!(
            config::META_ORG_ID,
            "_meta",
            "the exemption is keyed on this literal in core's copy of the rule"
        );
    }

    /// Arm 3. Reading the dates for a paying customer would stop its checks the
    /// moment the original trial lapsed. `Paid` covers ExternalContract too.
    #[test]
    fn a_paid_subscription_runs_past_trial_end() {
        run(
            TrialGate::Run,
            trial_gate_decision(
                ON,
                ORG,
                BillingSubscription::Paid,
                TRIAL_ENDS,
                TRIAL_ENDS + 365 * 24 * AN_HOUR,
            ),
            "a paid subscription short-circuits the date check entirely",
        );
    }

    /// Arm 4, easy to get wrong: a `customer_billings` row EXISTS, so a naive
    /// `is_some()` would run it. `is_free_sub()` falls through to the dates.
    #[test]
    fn a_free_subscription_past_trial_end_is_skipped() {
        run(
            skip(),
            trial_gate_decision(
                ON,
                ORG,
                BillingSubscription::Free,
                TRIAL_ENDS,
                TRIAL_ENDS + 1,
            ),
            "a free-plan row is not a subscription for this purpose — the dates still decide",
        );
    }

    #[test]
    fn a_free_subscription_inside_the_window_runs() {
        run(
            TrialGate::Run,
            trial_gate_decision(
                ON,
                ORG,
                BillingSubscription::Free,
                TRIAL_ENDS,
                TRIAL_ENDS - 1,
            ),
            "free plan, trial not yet over",
        );
    }

    /// **The boundary, pinned deliberately.** Core denies on
    /// `now > org.trial_ends_at`, so `trial_ends_at` itself is still inside the
    /// trial; a refactor to `>=` moves the boundary by one microsecond,
    /// invisible in every other test here. Two adjacent instants are asserted so
    /// the direction of the comparison is unambiguous.
    #[test]
    fn the_boundary_instant_still_runs() {
        run(
            TrialGate::Run,
            trial_gate_decision(ON, ORG, BillingSubscription::Absent, TRIAL_ENDS, TRIAL_ENDS),
            "now == trial_ends_at is INSIDE the trial — core uses `now > trial_ends_at` to deny",
        );
        run(
            skip(),
            trial_gate_decision(
                ON,
                ORG,
                BillingSubscription::Absent,
                TRIAL_ENDS,
                TRIAL_ENDS + 1,
            ),
            "one microsecond later is outside it",
        );
    }

    /// **E19 — a contract that expires.** Expiry deletes the org's
    /// `customer_billings` row, turning `Paid` into `Absent` with no other state
    /// changing; the gate falls through to the long-past dates and skips the
    /// SLOT — the check stays enabled, so re-signing resumes it.
    #[test]
    fn e19_contract_expiry_flips_the_verdict_by_the_row_alone() {
        let (org, ends, now) = (ORG, TRIAL_ENDS, TRIAL_ENDS + 365 * 24 * AN_HOUR);
        run(
            TrialGate::Run,
            trial_gate_decision(ON, org, BillingSubscription::Paid, ends, now),
            "while the contract row exists the org runs",
        );
        run(
            skip(),
            trial_gate_decision(ON, org, BillingSubscription::Absent, ends, now),
            "the row is deleted at contract end — same org, same dates, opposite verdict",
        );
    }

    /// **E20 — a trial that expires between enqueue and ack.** The gate has no
    /// memory and no side effects: its verdict is a function of THIS tick's
    /// inputs, so it cannot un-enqueue a job. That is what makes "in-flight acks
    /// still bill; the next enqueue blocks" a property of the gate, not the ack.
    #[test]
    fn e20_expiry_mid_flight_only_affects_the_next_tick() {
        let before = TRIAL_ENDS - AN_HOUR;
        let after = TRIAL_ENDS + AN_HOUR;

        let at_enqueue =
            trial_gate_decision(ON, ORG, BillingSubscription::Absent, TRIAL_ENDS, before);
        run(
            TrialGate::Run,
            at_enqueue,
            "the enqueueing tick was inside the trial",
        );

        run(
            skip(),
            trial_gate_decision(ON, ORG, BillingSubscription::Absent, TRIAL_ENDS, after),
            "a later tick, past expiry, blocks the NEXT enqueue",
        );

        // Unchangeable: no memo, no interior mutability, no clock read of its own.
        for _ in 0..3 {
            run(
                at_enqueue,
                trial_gate_decision(ON, ORG, BillingSubscription::Absent, TRIAL_ENDS, before),
                "the gate is pure — the already-enqueued job is never reconsidered",
            );
        }
    }

    // ── the fleet-wide kill switch must also switch off the COST ────────────

    /// The flag defaults to **false**, the shape almost every build runs in;
    /// before the short-circuit it disabled the decision, not its two reads.
    #[test]
    fn the_kill_switch_skips_the_reads_entirely() {
        assert!(
            !trial_gate_reads_needed(OFF, ORG),
            "with trial checking off there is no date to consult, so there is nothing to read"
        );
        assert!(
            trial_gate_reads_needed(ON, ORG),
            "with it on the gate genuinely needs a subscription and a trial end date"
        );
    }

    /// Arm 2 at the caller: core returns for `_meta` before either of its reads.
    #[test]
    fn the_meta_org_needs_no_reads_either() {
        assert!(!trial_gate_reads_needed(ON, config::META_ORG_ID));
    }

    /// The short-circuit removes only reads the pure function was going to
    /// ignore: where the caller skips them, the verdict is `Run` regardless.
    #[test]
    fn skipping_the_reads_never_changes_the_verdict() {
        for (enabled, org) in [
            (OFF, ORG),
            (OFF, config::META_ORG_ID),
            (ON, config::META_ORG_ID),
        ] {
            assert!(!trial_gate_reads_needed(enabled, org));
            for subscription in [
                BillingSubscription::Absent,
                BillingSubscription::Free,
                BillingSubscription::Paid,
            ] {
                for now in [
                    TRIAL_ENDS - AN_HOUR,
                    TRIAL_ENDS,
                    TRIAL_ENDS + 365 * 24 * AN_HOUR,
                ] {
                    run(
                        TrialGate::Run,
                        trial_gate_decision(enabled, org, subscription, TRIAL_ENDS, now),
                        "the caller only skips the reads where the verdict is `Run` regardless",
                    );
                }
            }
        }
    }

    // ── the warn flood ──────────────────────────────────────────────────────

    #[test]
    fn a_repeated_line_is_emitted_once_per_window() {
        let log = LogCooldown::new(TRIAL_GATE_LOG_COOLDOWN_US);
        let t0 = TRIAL_ENDS;
        assert!(
            log.allow(A_CHECK, ERROR_SOURCE_TRIAL, t0),
            "the first line always gets through — the throttle must not hide the problem"
        );
        assert!(
            !log.allow(A_CHECK, ERROR_SOURCE_TRIAL, t0),
            "the same tick must not log the same thing twice"
        );
        assert!(
            !log.allow(
                A_CHECK,
                ERROR_SOURCE_TRIAL,
                t0 + TRIAL_GATE_LOG_COOLDOWN_US - 1
            ),
            "one microsecond short of the window is still inside it"
        );
        assert!(
            log.allow(A_CHECK, ERROR_SOURCE_TRIAL, t0 + TRIAL_GATE_LOG_COOLDOWN_US),
            "the window expiring must re-enable the line"
        );
        assert!(
            !log.allow(A_CHECK, ERROR_SOURCE_TRIAL, t0 + TRIAL_GATE_LOG_COOLDOWN_US),
            "and start a fresh window rather than staying open"
        );
    }

    /// The flood at its real cadence: one lapsed org with twenty 1-minute checks
    /// over half an hour of 5s ticks — unthrottled, 20 x 360 = 7 200 warnings.
    #[test]
    fn a_lapsed_org_does_not_re_log_every_tick() {
        let log = LogCooldown::new(TRIAL_GATE_LOG_COOLDOWN_US);
        let ids: Vec<String> = (0..20).map(|i| format!("check_{i}")).collect();
        let mut lines = 0usize;
        for tick in 0..360i64 {
            let now = TRIAL_ENDS + tick * 5_000_000; // TICK is 5s
            for id in &ids {
                if log.allow(id, ERROR_SOURCE_TRIAL, now) {
                    lines += 1;
                }
            }
        }
        assert_eq!(
            lines,
            ids.len(),
            "half an hour of ticks must cost one line per check, not one per check per tick"
        );
    }

    /// The reasons are independent: a failing billing query must not silence the
    /// trial-expiry line for the same check, nor one check silence another.
    #[test]
    fn the_cooldown_is_keyed_by_check_and_reason() {
        let log = LogCooldown::new(TRIAL_GATE_LOG_COOLDOWN_US);
        let t0 = TRIAL_ENDS;
        assert!(log.allow(A_CHECK, ERROR_SOURCE_TRIAL, t0));
        assert!(
            log.allow(A_CHECK, "billing_read", t0),
            "a different reason for the same check is a different line"
        );
        assert!(
            log.allow("another_check", ERROR_SOURCE_TRIAL, t0),
            "a different check is a different line"
        );
        assert!(!log.allow(A_CHECK, ERROR_SOURCE_TRIAL, t0));
    }

    /// Expiry is what BOUNDS the map: a check deleted while throttled never
    /// comes back to refresh its entry, so nothing else would remove it.
    #[test]
    fn expired_entries_are_dropped_so_the_map_stays_bounded() {
        let log = LogCooldown::new(TRIAL_GATE_LOG_COOLDOWN_US);
        for i in 0..100u32 {
            log.allow(&format!("deleted_{i}"), ERROR_SOURCE_TRIAL, TRIAL_ENDS);
        }
        assert_eq!(log.last.len(), 100, "precondition: all hundred are tracked");
        log.allow(
            A_CHECK,
            ERROR_SOURCE_TRIAL,
            TRIAL_ENDS + TRIAL_GATE_LOG_COOLDOWN_US,
        );
        assert_eq!(
            log.last.len(),
            1,
            "entries older than the window can no longer suppress anything and must be dropped"
        );
    }
}

/// SPEC §6 / §7.3 — the free step pool gate, items **2.3** and **2.4**.
#[cfg(test)]
mod pool_gate_tests {
    use std::collections::HashMap;

    use config::meta::{
        self_reporting::usage::{RunOutcome, TriggerDataType},
        synthetics::{SyntheticFrequency, SyntheticFrequencyType, SyntheticType},
    };
    use infra::table::synthetics_checks::DueCheck;

    use super::{
        ERROR_SOURCE_QUOTA, GateContext, PoolExhaustionPolicy, PoolGate, apply_expanded_counts,
        gate_decision, quota_result_record, quota_trigger_record, retain_active_orgs,
        script_refusal_ack_result, script_refusal_record, slot_verdict,
    };
    use crate::pool::StepRemaining;

    /// The slot that made the fixture check due, not the tick that noticed it.
    const SLOT: i64 = 1_787_665_631_000_000;
    /// The slot the fan-out stamps, distinct from `next_run_at` and from the tick that saw it.
    const DEDUPED_SLOT: i64 = SLOT + 300_000_000;
    const A_LOCATION: &str = "us-east-1";

    fn remaining(browser: u64, protocol: u64) -> StepRemaining {
        StepRemaining {
            browser,
            protocol,
            status: 0,
        }
    }

    fn due_check() -> DueCheck {
        DueCheck {
            script: None,
            id: "chk_1".to_string(),
            name: "checkout journey".to_string(),
            org_id: "acme".to_string(),
            check_type: SyntheticType::Browser,
            locations: vec![A_LOCATION.to_string()],
            environments: Vec::new(),
            frequency: SyntheticFrequency {
                frequency_type: SyntheticFrequencyType::Minutes,
                interval: 5,
                cron: String::new(),
                timezone: None,
            },
            tz_offset: 0,
            next_run_at: SLOT,
            browser_devices: Vec::new(),
            steps_configured: 14,
            subtest_refs: Vec::new(),
            tags: vec!["checkout".to_string()],
            last_triggered_at: 0,
        }
    }

    fn protocol_check() -> DueCheck {
        DueCheck {
            check_type: SyntheticType::Http,
            ..due_check()
        }
    }

    #[tokio::test]
    async fn test_scheduler_skips_checks_of_inactive_orgs() {
        let of_org = |id: &str, org_id: &str| DueCheck {
            script: None,
            id: id.to_string(),
            org_id: org_id.to_string(),
            ..due_check()
        };
        let checks = vec![
            of_org("a1", "acme"),
            of_org("g1", "gone"),
            of_org("a2", "acme"),
            of_org("g2", "gone"),
        ];
        let lookups = std::sync::Mutex::new(Vec::new());
        let (kept, unresolved) = retain_active_orgs(checks, |org_id| {
            lookups.lock().unwrap().push(org_id.clone());
            async move { Ok::<_, String>(org_id != "gone") }
        })
        .await;
        let ids: Vec<&str> = kept.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["a1", "a2"], "a check of an inactive org must not run");
        assert!(unresolved.is_empty());
        assert_eq!(
            *lookups.lock().unwrap(),
            ["acme", "gone"],
            "one lookup per org"
        );
    }

    #[tokio::test]
    async fn test_scheduler_keeps_checks_of_an_unreadable_org_for_a_retry() {
        let of_org = |id: &str, org_id: &str| DueCheck {
            script: None,
            id: id.to_string(),
            org_id: org_id.to_string(),
            ..due_check()
        };
        let checks = vec![
            of_org("a1", "acme"),
            of_org("u1", "unreadable"),
            of_org("u2", "unreadable"),
        ];
        let (kept, unresolved) = retain_active_orgs(checks, |org_id| async move {
            if org_id == "unreadable" {
                Err("db down".to_string())
            } else {
                Ok(true)
            }
        })
        .await;
        let ids = |c: &[DueCheck]| c.iter().map(|c| c.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids(&kept), ["a1"]);
        assert_eq!(
            ids(&unresolved),
            ["u1", "u2"],
            "a failed status read must hand the claimed checks back, not drop them"
        );
    }

    /// The two batch-read maps, as the fan-out resolves them once a tick.
    fn ctx(
        policies: &[(&str, PoolExhaustionPolicy)],
        rows: &[(&str, StepRemaining)],
    ) -> GateContext {
        GateContext {
            status_attached: std::collections::HashSet::new(),
            remaining: rows
                .iter()
                .map(|(org, r)| ((*org).to_string(), *r))
                .collect(),
            policies: policies
                .iter()
                .map(|(org, policy)| ((*org).to_string(), *policy))
                .collect(),
        }
    }

    // ── §6.6, evaluated at the gate ─────────────────────────────────────────

    /// T30/E15, T31/E16, T36/E18 — every §6.6 arm over both booleans and each counter's 0/1 edge.
    #[test]
    fn gate_decision_table() {
        use PoolExhaustionPolicy::{
            AdditionalCreditsRequired, MeteredOverage, SubscriptionRequired,
        };

        // (is_browser, remaining, the org has room for the step)
        let rows: &[(bool, StepRemaining, bool)] = &[
            // A browser step draws on the browser grant alone.
            (true, remaining(1, 0), true),
            (true, remaining(0, 0), false),
            (true, remaining(0, 1), false),
            (true, remaining(1, 1), true),
            // A protocol step draws on the protocol grant alone.
            (false, remaining(0, 1), true),
            (false, remaining(1, 1), true),
            (false, remaining(0, 0), false),
            (false, remaining(1, 0), false),
        ];

        for (is_browser, r, has_room) in rows {
            let case = format!("browser={is_browser} remaining={r:?}");
            assert_eq!(
                gate_decision(Some((SubscriptionRequired, *r)), *is_browser, false),
                if *has_room {
                    PoolGate::Run
                } else {
                    PoolGate::Skip
                },
                "T30/E15, a Free org's slot is skipped only when the grant is spent: {case}",
            );
            assert_eq!(
                gate_decision(Some((MeteredOverage, *r)), *is_browser, false),
                if *has_room {
                    PoolGate::Run
                } else {
                    PoolGate::RunAsOverage
                },
                "T31/E16, a Rate or Enterprise org is never skipped: {case}",
            );
            assert_eq!(
                gate_decision(Some((AdditionalCreditsRequired, *r)), *is_browser, false),
                PoolGate::RunAndNotify,
                "T36/E18, a contract org is never pool-gated: {case}",
            );
        }
    }

    /// FAIL OPEN: an OSS build, a node with no pool, or a batch read that failed.
    #[test]
    fn no_pool_means_no_gate() {
        for (kind, check) in [("browser", due_check()), ("protocol", protocol_check())] {
            for is_private in [true, false] {
                assert_eq!(
                    slot_verdict(None, &check, is_private),
                    PoolGate::Run,
                    "no context resolved must never stop monitoring — dark monitoring is not \
                     recoverable and unmetered free usage is: {kind} private={is_private}",
                );
            }
        }
    }

    /// The reason the gate learned about the status pool at all: a free org whose one-time pool is
    /// spent must keep the checks its status page is built on.
    #[test]
    fn a_status_check_runs_on_the_monthly_pool_when_the_one_time_pool_is_empty() {
        let spent = StepRemaining {
            browser: 0,
            protocol: 0,
            status: 43_200,
        };

        assert_eq!(
            gate_decision(
                Some((PoolExhaustionPolicy::SubscriptionRequired, spent)),
                false,
                true
            ),
            PoolGate::Run,
        );
    }

    #[test]
    fn a_regular_check_ignores_the_monthly_pool() {
        let spent = StepRemaining {
            browser: 0,
            protocol: 0,
            status: 43_200,
        };

        assert_eq!(
            gate_decision(
                Some((PoolExhaustionPolicy::SubscriptionRequired, spent)),
                false,
                false
            ),
            PoolGate::Skip,
        );
    }

    /// There is no monthly browser allowance, so attachment must not rescue a browser check.
    #[test]
    fn a_browser_check_on_a_status_page_reads_only_the_browser_grant() {
        let spent = StepRemaining {
            browser: 0,
            protocol: 500,
            status: 43_200,
        };

        assert_eq!(
            gate_decision(
                Some((PoolExhaustionPolicy::SubscriptionRequired, spent)),
                true,
                true
            ),
            PoolGate::Skip,
        );
    }

    #[test]
    fn an_exhausted_monthly_pool_skips_a_status_check_again() {
        let spent = StepRemaining {
            browser: 0,
            protocol: 0,
            status: 0,
        };

        assert_eq!(
            gate_decision(
                Some((PoolExhaustionPolicy::SubscriptionRequired, spent)),
                false,
                true
            ),
            PoolGate::Skip,
        );
    }

    /// A metered org is never blocked, whichever pool is empty.
    #[test]
    fn a_metered_org_runs_a_status_check_as_overage() {
        let spent = StepRemaining {
            browser: 0,
            protocol: 0,
            status: 0,
        };

        assert_eq!(
            gate_decision(
                Some((PoolExhaustionPolicy::MeteredOverage, spent)),
                false,
                true
            ),
            PoolGate::RunAsOverage,
        );
    }

    #[test]
    fn slot_verdict_reads_status_membership_off_the_check_id() {
        let check = protocol_check();
        let with_monthly_room = StepRemaining {
            browser: 0,
            protocol: 0,
            status: 10,
        };
        let mut ctx = ctx(
            &[(&check.org_id, PoolExhaustionPolicy::SubscriptionRequired)],
            &[(&check.org_id, with_monthly_room)],
        );

        assert_eq!(slot_verdict(Some(&ctx), &check, false), PoolGate::Skip);

        ctx.status_attached.insert(check.id.clone());
        assert_eq!(slot_verdict(Some(&ctx), &check, false), PoolGate::Run);
    }

    /// T17/E13 — the customer's own hardware ran it, so we never paid and must never stop it.
    #[test]
    fn a_private_venue_is_never_gated() {
        use PoolExhaustionPolicy::{
            AdditionalCreditsRequired, MeteredOverage, SubscriptionRequired,
        };

        for policy in [
            SubscriptionRequired,
            MeteredOverage,
            AdditionalCreditsRequired,
        ] {
            for r in [
                remaining(0, 0),
                remaining(1, 1),
                remaining(0, 1),
                remaining(1, 0),
            ] {
                for (kind, check) in [("browser", due_check()), ("protocol", protocol_check())] {
                    assert_eq!(
                        slot_verdict(
                            Some(&ctx(&[("acme", policy)], &[("acme", r)])),
                            &check,
                            true,
                        ),
                        PoolGate::Run,
                        "a private venue is not billed at all, so neither an exhausted grant \
                         nor any policy may stop it: policy={policy:?} remaining={r:?} {kind}",
                    );
                }
            }
        }
    }

    /// Every input comes off the check row itself, so none of the three can be transposed.
    #[test]
    fn slot_verdict_reads_the_check_row_for_every_input() {
        use PoolExhaustionPolicy::{
            AdditionalCreditsRequired, MeteredOverage, SubscriptionRequired,
        };

        let protocol = protocol_check();
        let spent = remaining(0, 0);

        assert_eq!(
            slot_verdict(
                Some(&ctx(&[("acme", SubscriptionRequired)], &[])),
                &protocol,
                false,
            ),
            PoolGate::Run,
            "an org missing from the counter read must be ungated, never read as a spent grant",
        );
        assert_eq!(
            slot_verdict(Some(&ctx(&[], &[("acme", spent)])), &protocol, false),
            PoolGate::Run,
            "an org missing from the policy read must be ungated, never read as a spent grant",
        );
        assert_eq!(
            slot_verdict(None, &protocol, false),
            PoolGate::Run,
            "no context at all is the same fail-open",
        );

        for (r, expected) in [
            (remaining(0, 9), PoolGate::Skip),
            (remaining(1, 0), PoolGate::Run),
        ] {
            assert_eq!(
                slot_verdict(
                    Some(&ctx(&[("acme", SubscriptionRequired)], &[("acme", r)])),
                    &due_check(),
                    false,
                ),
                expected,
                "a browser check spends the browser grant alone: {r:?}",
            );
        }

        for (r, expected) in [
            (remaining(9, 0), PoolGate::Skip),
            (remaining(0, 1), PoolGate::Run),
        ] {
            assert_eq!(
                slot_verdict(
                    Some(&ctx(&[("acme", SubscriptionRequired)], &[("acme", r)])),
                    &protocol,
                    false,
                ),
                expected,
                "a protocol check spends the protocol grant alone: {r:?}",
            );
        }

        for policy in [
            SubscriptionRequired,
            MeteredOverage,
            AdditionalCreditsRequired,
        ] {
            assert_eq!(
                slot_verdict(
                    Some(&ctx(&[("acme", policy)], &[("acme", spent)])),
                    &protocol,
                    true,
                ),
                PoolGate::Run,
                "a private venue is never billed, so it is never gated: policy={policy:?}",
            );
        }
    }

    // ── one batched read per tick ───────────────────────────────────────────

    // ── the dead letter, one shape for both gates ───────────────────────────

    // ── 2.4 — a denied slot is recorded, never enqueued ─────────────────────

    /// **T30 / E15 / §7.3.** Without this record a check just stops, with no row anyone can find.
    #[test]
    fn the_quota_dead_letter_carries_the_quota_error_source() {
        let record = quota_result_record(
            &due_check(),
            A_LOCATION,
            DEDUPED_SLOT,
            42,
            ERROR_SOURCE_QUOTA,
        );
        let row = &record[0];
        assert_eq!(row["error_source"], ERROR_SOURCE_QUOTA);
        assert_eq!(row["status"], "error");
        assert_eq!(row["synthetics_id"], "chk_1");
        assert_eq!(row["location"], A_LOCATION);
        assert_eq!(row["org_id"], "acme");
        assert_eq!(row["_timestamp"], 42);
        assert_eq!(
            row["scheduled_ts"], DEDUPED_SLOT,
            "the fan-out stamps `dedup_slot(next_run_at, now_us)`, so a row echoing the check's \
             own `next_run_at` cannot be joined to the run it stands in for",
        );
        // There IS no job; an invented id gives the run-detail drawer a dead row.
        assert_eq!(row["job_id"], "");
        assert_eq!(row["run_id"], "");
        assert_eq!(row["execution_id"], "");
    }

    // A script refused at enqueue is a settled run: the row names it, and the job result is what
    // finalization reads as a config error.
    #[test]
    fn a_script_refusal_names_its_settled_run() {
        let record = script_refusal_record(
            &due_check(),
            A_LOCATION,
            ("run_1", "job_1"),
            DEDUPED_SLOT,
            42,
            "no permission",
        );
        let row = &record[0];
        assert_eq!(row["run_id"], "run_1");
        assert_eq!(row["job_id"], "job_1");
        assert_eq!(row["execution_id"], "job_1");
        assert_eq!(row["error_source"], crate::alerting::ERROR_SOURCE_CONFIG);
        assert_eq!(row["check_runtime"], "playwright-test");
        assert_eq!(row["error"], "no permission");
        let result: serde_json::Value =
            serde_json::from_str(&script_refusal_ack_result("no permission")).unwrap();
        assert_eq!(result["error_source"], crate::alerting::ERROR_SOURCE_CONFIG);
        assert_eq!(
            result["status_reason"],
            crate::job_api::REASON_CONFIG_SCRIPT_REFUSED
        );
    }

    /// The alert-rule half, in the reaper's and the orphan report's own stream.
    #[test]
    fn the_quota_trigger_row_is_separable_from_the_other_error_sources() {
        let check = due_check();
        let row = quota_trigger_record(&check, A_LOCATION, 42, ERROR_SOURCE_QUOTA);
        assert_eq!(
            row.synthetics_error_source.as_deref(),
            Some(ERROR_SOURCE_QUOTA)
        );
        assert_eq!(row.synthetics_location.as_deref(), Some(A_LOCATION));
        assert_eq!(row.module, TriggerDataType::Synthetics);
        assert_eq!(row.status, RunOutcome::Error);
        assert_eq!(row.key, "checkout journey/chk_1");
        assert_eq!(row.org, "acme");
        assert_eq!(row._timestamp, 42);

        // `TriggerData::default()` zeroes all three, so the natural construction drops them.
        assert_eq!(row.next_run_at, check.next_run_at);
        assert_eq!(row.start_time, 42);
        assert_eq!(row.end_time, 42);

        let wire = serde_json::to_value(&row).expect("the dead-letter row must serialize");
        assert_eq!(
            wire["status"], "error",
            "an alert rule matches the SERIALIZED value, and `RunOutcome::Error` writes `error` \
             where this row writes `failed` today",
        );
    }

    #[test]
    fn steps_configured_becomes_the_expanded_count_for_parents_only() {
        let mut parent = due_check();
        parent.steps_configured = 4;
        parent.subtest_refs = vec!["login".to_string()];
        let mut plain = due_check();
        plain.steps_configured = 14;
        let mut due = vec![parent, plain];
        let counts = HashMap::from([("login".to_string(), 13usize)]);
        apply_expanded_counts(&mut due, &counts);
        assert_eq!(due[0].steps_configured, 16);
        assert_eq!(due[1].steps_configured, 14);
    }
}

#[cfg(test)]
mod cloud_feature_tests {
    /// `BUILT_WITH_CLOUD` must reflect the compiling crate's own feature set: if
    /// it disagrees with `cfg!`, downstream compile-time assertions go tautologous.
    #[test]
    fn built_with_cloud_reflects_this_crates_feature() {
        assert_eq!(crate::BUILT_WITH_CLOUD, cfg!(feature = "cloud"));
    }

    /// `cloud` implies `enterprise` in every sibling crate (§8.1), and the emit
    /// needs `o2_enterprise` at all. A `cloud` not pulling `enterprise` compiles
    /// happily and emits nothing — hence a compile-time check, not a `cfg!` one.
    #[cfg(feature = "cloud")]
    const _: () = assert!(
        cfg!(feature = "enterprise"),
        "`cloud` must be defined as `[\"enterprise\", \"o2_enterprise/cloud\"]` — the shape \
         every sibling crate already uses (§8.1)"
    );
}

/// The billing-policy map, split out because `gate_decision_table` takes the policy as data.
#[cfg(all(test, feature = "cloud"))]
mod policy_map_tests {
    use o2_enterprise::enterprise::cloud::ai_credits::AiCreditExhaustionPolicy;

    use super::{PoolExhaustionPolicy, pool_policy_from};

    /// Transposing two arms runs every Free org unmetered, or skips every paying org's slots.
    #[test]
    fn every_exhaustion_policy_maps_straight_through() {
        assert_eq!(
            pool_policy_from(AiCreditExhaustionPolicy::SubscriptionRequired),
            PoolExhaustionPolicy::SubscriptionRequired,
            "a Free org's slots are the only ones §6.6 ever skips",
        );
        assert_eq!(
            pool_policy_from(AiCreditExhaustionPolicy::MeteredOverage),
            PoolExhaustionPolicy::MeteredOverage,
            "T31/E16 — a Rate or Enterprise org is billed for the overage, never blacked out",
        );
        assert_eq!(
            pool_policy_from(AiCreditExhaustionPolicy::AdditionalCreditsRequired),
            PoolExhaustionPolicy::AdditionalCreditsRequired,
            "T36/E18 — a contract org is notified, never pool-gated",
        );
    }
}
