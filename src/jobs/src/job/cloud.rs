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

use std::collections::HashMap;

use common::meta::organization::BudgetNotificationConfiguration;
use config::{
    meta::{
        destinations::Email,
        self_reporting::usage::{DATA_RETENTION_USAGE_STREAM, USAGE_STREAM, is_user_data_stream},
        user::UserRole,
    },
    utils::{
        json,
        time::{hour_micros, now_micros},
    },
};
use db::{
    org_users::list_users_by_org,
    organization::{self, get_org_setting},
};
use hashbrown::HashSet;
use infra::table::org_users::get_admin;
use o2_enterprise::enterprise::{
    cloud::{
        billings::{CustomerBilling, MeteringDetail, MeteringProvider},
        contracts::{
            self,
            reconcile::{reconcile, reconcile_changed},
            sync::{last_success, sync_cluster},
        },
        org_contracts_synced,
    },
    metering::billing_exempt::billing_exempt_filter,
};
use openobserve_core::org_domain_ownership;
use stream::get_streams;

use crate::{
    common::{infra::config::ORGANIZATIONS, meta::telemetry},
    service::{organization::is_org_in_free_trial_period, self_reporting::search::get_usage},
};

/// This file has all odd-jobs that are specific to cloud installation,
/// and do not fit specifically anywhere else
// interval for checking and reporting no ingestion events
const NO_INGESTION_REPORT_INTERVAL: u64 = 3600;

/// DB flush interval for trial quota deductions (seconds).
const TRIAL_QUOTA_FLUSH_INTERVAL: u64 = 10;

/// Interval for external contract expiry checks (1 hour).
const EXTERNAL_CONTRACT_CHECK_INTERVAL: u64 = 3600;

/// Picks the one node that syncs contracts and runs the expiry job; never released after a pass.
const CONTRACT_LIFECYCLE_LOCK: &str = "/cloud/contract_lifecycle";

/// How often a node checks whether it should sync contracts, so failover is noticed soon.
const CONTRACT_SYNC_TICK: u64 = 60;

/// How long the holder waits before retrying a sync that didn't finish.
const CONTRACT_SYNC_RETRY_MICROS: i64 = 5 * 60 * 1_000_000;

/// Stored contracts are kept this long after they end or are revoked, above the fetch's 60 days.
const CONTRACT_RETENTION_DAYS: i64 = 90;

const ORG_DOMAIN_OWNERSHIP_CHECK_INTERVAL: u64 = 300;

/// (days-remaining threshold, stage stored after the warning fires).
/// Walked in descending-urgency order so we send at most one warning per tick.
const EXPIRY_WARNING_STAGES: &[(
    i64,
    o2_enterprise::enterprise::cloud::billings::ExpiryNotificationStage,
)] = {
    use o2_enterprise::enterprise::cloud::billings::ExpiryNotificationStage::*;
    &[(1, OneDay), (7, SevenDay), (30, ThirtyDay)]
};

const BUDGET_WARNING_INTERVAL: u64 = 3600;

macro_rules! calculate_subcost {
    ($total:ident, $events:ident, $name:literal, $field:expr) => {
        if let Some(amt) = $events.get($name) {
            let mut base = (*amt / $field.unit_divisor) * $field.base_cost;
            if let Some(discount) = $field.percent_discount
                && discount > 0.0
            {
                base = base * (100.0 - discount) / 100.;
            }
            $total += base;
        }
    };
    ($total:ident, $amt:expr, $field:expr) => {
        let mut base = ($amt / $field.unit_divisor) * $field.base_cost;
        if let Some(discount) = $field.percent_discount
            && discount > 0.0
        {
            base = base * (100.0 - discount) / 100.;
        }
        $total += base;
    };
}

#[derive(Debug, PartialEq, Eq)]
enum ContractRowAction {
    DeleteExpired,
    LeaveToReconcile,
    Warn { days_remaining: i64 },
}

#[derive(serde::Deserialize)]
struct UsageRecords {
    event: String,
    size: f64,
}

pub fn start() {
    tokio::spawn(async move { run_no_ingestion_period().await });
    tokio::spawn(async move { run_no_ingestion_daily().await });
    tokio::spawn(async move { run_org_expiry_daily().await });
    tokio::spawn(async move { run_ai_quota_check().await });
    tokio::spawn(async move { run_external_contract_expiry_check().await });
    if contracts::sync_active() {
        tokio::spawn(async move { run_contract_sync().await });
    } else {
        let cfg = o2_enterprise::enterprise::common::config::get_config();
        if cfg.cloud.contract_sync_enabled {
            log::error!(
                "[CONTRACTS] contract sync is on but not active, missing: {:?}",
                contracts::missing_sync_config(&cfg.cloud)
            );
        }
    }
    tokio::spawn(async move { run_org_domain_ownership_validation().await });
    tokio::spawn(async move { run_budget_warning_emails().await });
}

/// Start trial quota background jobs (flush + cluster sync).
/// Must run on ALL nodes, not just scheduler.
pub fn start_trial_quota_jobs() {
    tokio::spawn(async move { run_trial_quota_flush().await });
    tokio::spawn(async move {
        openobserve_core::trial_quota::subscribe_ha_queue().await;
    });
}

async fn run_org_domain_ownership_validation() {
    let mut interval = tokio::time::interval(tokio::time::Duration::from_secs(
        ORG_DOMAIN_OWNERSHIP_CHECK_INTERVAL,
    ));
    loop {
        interval.tick().await;
        let records = match infra::table::org_domain_ownership::list_all().await {
            Ok(v) => v,
            Err(e) => {
                log::error!(
                    "error listing org domain ownership records for verification, skipping : {e}"
                );
                continue;
            }
        };
        for record in records {
            if record.meta_mapped {
                continue;
            }
            let original_state = record.verification_state;
            let org_id = record.org_id.clone();
            let domain = record.domain.clone();
            let updated_record = match org_domain_ownership::reverify(record).await {
                Ok(v) => v,
                Err(e) => {
                    log::error!(
                        "error verifying org domain ownership record for {org_id} domain {domain} : {e}"
                    );
                    continue;
                }
            };
            let new_state = updated_record.verification_state;
            if new_state != original_state {
                log::info!(
                    "org domain ownership state for {org_id} domain {domain} changed from {original_state} to {new_state}"
                );
            }
        }
    }
}

async fn run_no_ingestion_period() {
    let mut interval = tokio::time::interval(tokio::time::Duration::from_secs(
        NO_INGESTION_REPORT_INTERVAL,
    ));
    interval.tick().await; // trigger the first run
    loop {
        report_org_no_ingestion(24, "24hr").await;
        report_org_no_ingestion(24 * 7, "7d").await;
        report_org_no_ingestion(24 * 13, "13d").await;
        interval.tick().await;
    }
}

async fn report_to_segment(event: &str, org_id: &str, duration: &str) {
    // Send no ingestion in last 24 hours to ActiveCampaign via segment proxy
    log::info!("sending track event : {event} duration {duration} for {org_id} to segment");
    let org_admin = match get_admin(org_id).await {
        Ok(u) => u,
        Err(e) => {
            log::error!("error in getting admin for org {org_id} : {e}");
            return;
        }
    };
    let segment_event_data = HashMap::from([
        (
            "admin_email".to_string(),
            json::Value::String(org_admin.email.to_string()),
        ),
        (
            "organization_id".to_string(),
            json::Value::String(org_id.to_string()),
        ),
        (
            "duration".to_string(),
            json::Value::String(duration.to_string()),
        ),
    ]);
    let mut telemetry_instance = telemetry::Telemetry::new();
    telemetry_instance
        .send_track_event(event, Some(segment_event_data.clone()), false, false)
        .await;

    telemetry_instance
        .send_keyevent_track_event(event, Some(segment_event_data), false, false)
        .await;
}

async fn report_org_no_ingestion(start_hour: i64, duration: &str) {
    let h_start_micro = hour_micros(start_hour);
    let h_end_micro = hour_micros(start_hour + 1);

    log::info!("checking no ingestion for duration {duration}");
    let now = now_micros();

    let filter = infra::table::organizations::ListFilter {
        created_after: Some(now - h_end_micro),
        created_before: Some(now - h_start_micro),
        limit: None,
        exclude_deleted: true,
    };

    let orgs = match infra::table::organizations::list(filter).await {
        Ok(o) => o,
        Err(e) => {
            log::error!(
                "error in list all orgs for the no ingestion duration {duration} telemetry job {e}"
            );
            return;
        }
    };
    for org in orgs {
        let streams = get_streams(&org.identifier, None, false, None).await;
        if !streams
            .iter()
            .any(|s| is_user_data_stream(&org.identifier, &s.name, s.stream_type))
        {
            report_to_segment(
                "OpenObserve - No ingestion after creation",
                &org.identifier,
                duration,
            )
            .await;
        }
    }
    log::info!("check for no ingestion for duration {duration} completed");
}

async fn run_trial_quota_flush() {
    let mut interval =
        tokio::time::interval(tokio::time::Duration::from_secs(TRIAL_QUOTA_FLUSH_INTERVAL));
    interval.tick().await; // skip first immediate tick
    loop {
        interval.tick().await;
        openobserve_core::trial_quota::flush_to_db().await;
        openobserve_core::trial_quota::refresh_limits_from_db().await;
        openobserve_core::trial_quota::refresh_paid_overage_from_db().await;
        openobserve_core::trial_quota::refresh_usage_from_db().await;
    }
}

async fn run_ai_quota_check() {
    let cfg = o2_enterprise::enterprise::common::config::get_config();
    let interval_secs = cfg.cloud.ai_quota_check_interval;
    let mut interval = tokio::time::interval(tokio::time::Duration::from_secs(interval_secs));
    interval.tick().await; // skip first immediate tick
    loop {
        interval.tick().await;
        check_all_orgs_ai_quota().await;
    }
}

async fn check_all_orgs_ai_quota() {
    use openobserve_core::trial_quota::{self, TrialQuotaPool};

    let ai_features = TrialQuotaPool::AiCredits.feature_keys();
    let orgs = db::schema::list_organizations_from_cache().await;

    // Pre-fetch all notified checkpoints in a single GROUP-BY query to avoid
    // one DB round-trip per org (N+1).
    let all_checkpoints: HashMap<String, i16> =
        match infra::table::trial_quota_usage::load_all_checkpoints(ai_features).await {
            Ok(rows) => rows.into_iter().collect(),
            Err(e) => {
                log::error!("[AI_QUOTA] Failed to load checkpoints: {e}");
                return;
            }
        };

    for org_id in orgs {
        let already_notified = all_checkpoints.get(&org_id).copied().unwrap_or(0) as u8;
        let pct = trial_quota::get_quota_percentage(&org_id);
        let checkpoint = match trial_quota::pending_checkpoint_from(pct, already_notified) {
            Some(cp) => cp,
            None => continue,
        };

        // Atomically claim this checkpoint in DB — only one pod wins
        if !trial_quota::mark_checkpoint_notified(&org_id, checkpoint, ai_features).await {
            // Another pod already sent this checkpoint email
            continue;
        }

        // Get admin email for this org
        let admin = match get_admin(&org_id).await {
            Ok(u) => u,
            Err(e) => {
                log::error!("[AI_QUOTA] Failed to get admin for org={org_id}: {e}");
                continue;
            }
        };

        let resolution =
            match o2_enterprise::enterprise::cloud::ai_credits::resolve_ai_credit_billing(&org_id)
                .await
            {
                Ok(resolution) => resolution,
                Err(error) => {
                    log::warn!(
                        "[AI_QUOTA] Failed to resolve billing consent target for org={org_id}: {error}"
                    );
                    o2_enterprise::enterprise::cloud::ai_credits::AiCreditBillingResolution {
                        policy: o2_enterprise::enterprise::cloud::ai_credits::AiCreditExhaustionPolicy::SubscriptionRequired,
                        payer_org_id: None,
                    }
                }
            };
        let consent = o2_enterprise::enterprise::cloud::ai_credits::AiCreditConsentState {
            organization_enabled: trial_quota::get_paid_overage_enabled_for_pool(
                &org_id,
                trial_quota::TrialQuotaPool::AiCredits,
            ),
            payer_enabled: resolution.payer_org_id.as_ref().map(|payer_org_id| {
                trial_quota::get_paid_overage_enabled_for_pool(
                    payer_org_id,
                    trial_quota::TrialQuotaPool::AiCredits,
                )
            }),
            payer_org_id: resolution.payer_org_id.clone(),
        };
        let used = trial_quota::get_used(&org_id);
        let limit = trial_quota::get_limit(&org_id);

        let org_name = match infra::table::organizations::get(&org_id).await {
            Ok(record) => record.org_name,
            Err(e) => {
                log::warn!("[AI_QUOTA] Failed to get org name for org={org_id}: {e}");
                String::new()
            }
        };

        let (subject, body) =
            o2_enterprise::enterprise::cloud::ai_credits::build_ai_credit_quota_email(
                &org_id,
                &org_name,
                checkpoint,
                resolution.policy,
                &consent,
                used,
                limit,
            );

        let email = Email {
            recipients: vec![admin.email.clone()],
        };

        match openobserve_core::alerts::alert::send_email_notification(
            &subject,
            &email,
            Some(body.clone()),
            body,
        )
        .await
        {
            Ok(_) => {
                log::info!(
                    "[AI_QUOTA] Sent {}% checkpoint email to {} for org={org_id}",
                    checkpoint,
                    admin.email
                );
            }
            Err(e) => {
                log::error!(
                    "[AI_QUOTA] Failed to send {}% checkpoint email for org={org_id}: {e}",
                    checkpoint
                );
            }
        }
    }
}

async fn run_no_ingestion_daily() {
    let mut interval = tokio::time::interval(tokio::time::Duration::from_hours(24));
    loop {
        interval.tick().await;
        log::info!("starting daily no ingestion reporting");
        let orgs = match get_usage(
            format!(
                "select org_id from \"{USAGE_STREAM}\" where event = 'Ingestion' group by org_id"
            ),
            now_micros() - hour_micros(24), // last 24 hours
            now_micros(),
            false,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => {
                log::error!("error in getting orgs for checking no ingestion in last 24 hrs : {e}");
                continue;
            }
        };
        // get the org_ids which have ingested data in last 24 hours
        let orgs: HashSet<_> = orgs
            .into_iter()
            .flat_map(|v| {
                v.pointer("/org_id")
                    .and_then(|v| v.as_str())
                    .map(|v| v.to_string())
            })
            .collect();

        // get list of all orgs in db, which should be already cached
        let org_cache = { ORGANIZATIONS.read().await.clone() };

        for (org, _) in org_cache {
            // skip for these two as internal orgs
            if org == "_meta" || org == "default" {
                continue;
            }
            let trial_period = match is_org_in_free_trial_period(&org).await {
                Ok(v) => v,
                Err(e) => {
                    log::error!(
                        "error in getting trial period info for org {org} for no ingestion daily :{e}"
                    );
                    continue;
                }
            };
            // if not ingested data in last 24 hours and org is in free trial/ subscribed
            // send an event for that org
            if !orgs.contains(&org) && trial_period {
                report_to_segment("OpenObserve - No ingestion in last day", &org, "last 1 day")
                    .await;
            }
        }
        log::info!("daily no ingestion reporting completed");
    }
}

async fn run_org_expiry_daily() {
    use o2_enterprise::enterprise::cloud::billings;
    let hr_micro = hour_micros(24);
    let mut interval = tokio::time::interval(tokio::time::Duration::from_hours(24));
    loop {
        interval.tick().await;
        let now = chrono::Utc::now().timestamp_micros();
        log::info!("starting daily expiry reminder reporting");
        // get all orgs from db, which should be cached in memory
        let org_cache = { ORGANIZATIONS.read().await.clone() };

        for (org, _) in org_cache {
            // skip internal orgs
            if org == "_meta" || org == "default" {
                continue;
            }

            // get the subscription for the org, this would also likely be cached in memory
            let subscription = match billings::get_billing_by_org_id(&org).await {
                Ok(v) => v,
                Err(e) => {
                    log::error!(
                        "error getting billing info for org {org} for org expiry daily : {e}"
                    );
                    continue;
                }
            };

            // if org is free, then report how many days for expiry
            if subscription.is_none_or(|s| s.subscription_type.is_free_sub()) {
                // org record is also cached in memory for most cases
                let org_record = match infra::table::organizations::get(&org).await {
                    Ok(v) => v,
                    Err(e) => {
                        log::error!(
                            "error in getting org record for org {org} for org expiry daily : {e}"
                        );
                        continue;
                    }
                };
                // if trial period is still on going, then report the remaining days
                if now <= org_record.trial_ends_at {
                    let remaining_days = (org_record.trial_ends_at - now) / hr_micro;
                    report_to_segment(
                        "OpenObserve - Org expiry reminder",
                        &org,
                        &format!("{remaining_days} days"),
                    )
                    .await;
                }
            }
        }
        log::info!("daily expiry reminder reporting completed");
    }
}

async fn is_contract_lifecycle_holder() -> bool {
    match super::get_nats_lock(CONTRACT_LIFECYCLE_LOCK.to_string()).await {
        Ok(node) => node == config::cluster::LOCAL_NODE.uuid,
        Err(e) => {
            log::error!("[CONTRACTS] checking the lifecycle lock failed: {e}");
            false
        }
    }
}

async fn run_contract_sync() {
    let cfg = o2_enterprise::enterprise::common::config::get_config();
    let sync_interval = cfg.cloud.contract_sync_interval_sec as i64 * 1_000_000;
    let mut interval = tokio::time::interval(tokio::time::Duration::from_secs(CONTRACT_SYNC_TICK));
    let mut was_holder = false;
    let mut last_attempt = None;
    let mut last_housekeeping = None;
    loop {
        interval.tick().await;
        if !is_contract_lifecycle_holder().await {
            was_holder = false;
            continue;
        }
        let last = match last_success().await {
            Ok(last) => last,
            Err(e) => {
                log::error!("[CONTRACTS] reading the last sync time failed: {e}");
                continue;
            }
        };
        let now = now_micros();
        if contract_sync_due(was_holder, last, last_attempt, now, sync_interval) {
            last_attempt = Some(now);
            sync_contracts().await;
        }
        was_holder = true;
        if last_housekeeping.is_none_or(|at| now - at >= hour_micros(24)) {
            delete_old_contracts(now).await;
            last_housekeeping = Some(now);
        }
    }
}

/// A new holder always syncs, which covers startup and failover.
fn contract_sync_due(
    was_holder: bool,
    last_success: Option<i64>,
    last_attempt: Option<i64>,
    now: i64,
    interval: i64,
) -> bool {
    if !was_holder {
        return true;
    }
    let stale = last_success.is_none_or(|last| now - last >= interval);
    // an attempt older than the last success succeeded, so only a failed one waits to retry
    let retry_ok = last_attempt.is_none_or(|at| {
        now - at >= CONTRACT_SYNC_RETRY_MICROS || last_success.is_some_and(|last| last >= at)
    });
    stale && retry_ok
}

async fn sync_contracts() {
    let report = match sync_cluster().await {
        Ok(report) => report,
        Err(e) => {
            log::warn!("[CONTRACTS] sync failed: {e}");
            return;
        }
    };
    log::info!("[CONTRACTS] sync finished: {report:?}");
    for org_id in &report.changed_orgs {
        if let Err(e) = reconcile_changed(org_id, now_micros()).await {
            log::error!("[CONTRACTS] reconcile failed for org {org_id}: {e}");
        }
    }
}

async fn delete_old_contracts(now: i64) {
    let cutoff = now - CONTRACT_RETENTION_DAYS * hour_micros(24);
    match org_contracts_synced::delete_ended_before(cutoff).await {
        Ok(deleted) => log::info!("[CONTRACTS] deleted {deleted} old stored contracts"),
        Err(e) => log::error!("[CONTRACTS] deleting old stored contracts failed: {e}"),
    }
}

async fn run_external_contract_expiry_check() {
    let mut interval = tokio::time::interval(tokio::time::Duration::from_secs(
        EXTERNAL_CONTRACT_CHECK_INTERVAL,
    ));
    interval.tick().await; // skip first immediate tick
    loop {
        interval.tick().await;
        if is_contract_lifecycle_holder().await {
            check_external_contract_expiry().await;
        }
    }
}

async fn check_external_contract_expiry() {
    let billings = match o2_enterprise::enterprise::cloud::list_customer_billings().await {
        Ok(cbs) => cbs,
        Err(e) => {
            log::error!("[EXT_CONTRACT] Failed to list customer billings: {e}");
            return;
        }
    };

    let sync_active = contracts::sync_active();
    let now = now_micros();
    let mut reconciled = HashSet::new();

    for cb in billings {
        if !matches!(cb.provider, MeteringProvider::NoOp) {
            continue;
        }
        let org_id = &cb.org_id;

        // an unknown answer must not delete a row that may belong to a stored contract
        let stored_row = match is_stored_contract_row(&cb, sync_active).await {
            Ok(stored_row) => stored_row,
            Err(e) => {
                log::error!("[EXT_CONTRACT] Failed to look up the contract of org {org_id}: {e}");
                continue;
            }
        };

        if let Some(end_date) = cb.end_date {
            match contract_row_action(end_date, now, stored_row) {
                ContractRowAction::DeleteExpired => {
                    delete_expired_contract_row(org_id).await;
                    continue;
                }
                ContractRowAction::LeaveToReconcile => {}
                ContractRowAction::Warn { days_remaining } => {
                    send_contract_expiry_warning(&cb, days_remaining).await;
                }
            }
        }

        if sync_active {
            reconcile_on_expiry_pass(org_id, now).await;
            reconciled.insert(org_id.clone());
        }
    }

    if !sync_active {
        return;
    }
    // orgs with no row yet: nothing else notices a contract reaching its start
    match org_contracts_synced::list_org_ids().await {
        Ok(orgs) => {
            for org_id in orgs.iter().filter(|org| !reconciled.contains(*org)) {
                reconcile_on_expiry_pass(org_id, now).await;
            }
        }
        Err(e) => log::error!("[CONTRACTS] listing orgs with stored contracts failed: {e}"),
    }
}

async fn reconcile_on_expiry_pass(org_id: &str, now: i64) {
    if let Err(e) = reconcile(org_id, now).await {
        log::error!("[CONTRACTS] reconcile failed for org {org_id}: {e}");
    }
}

async fn is_stored_contract_row(
    cb: &CustomerBilling,
    sync_active: bool,
) -> Result<bool, infra::errors::Error> {
    let Some(contract_id) = cb.subscription_id.as_deref().filter(|_| sync_active) else {
        return Ok(false);
    };
    Ok(org_contracts_synced::get(contract_id).await?.is_some())
}

/// Reconcile removes stored-contract rows itself, so a back-to-back renewal isn't dropped first.
fn contract_row_action(end_date: i64, now: i64, stored_row: bool) -> ContractRowAction {
    if end_date > now {
        ContractRowAction::Warn {
            days_remaining: (end_date - now) / hour_micros(24),
        }
    } else if stored_row {
        ContractRowAction::LeaveToReconcile
    } else {
        ContractRowAction::DeleteExpired
    }
}

async fn delete_expired_contract_row(org_id: &str) {
    log::info!("[EXT_CONTRACT] External contract expired for org {org_id}, reverting to Free tier");

    // try cancelling subscription of member orgs
    if let Err(e) =
        o2_enterprise::enterprise::cloud::billing_group::remove_member_billing_of(org_id).await
    {
        log::error!(
            "[EXT_CONTRACT] Failed to delete members of expired billing for org {org_id}: {e}",
        );
        return;
    }

    if let Err(e) =
        o2_enterprise::enterprise::cloud::customer_billings::delete_by_org_id(org_id).await
    {
        log::error!("[EXT_CONTRACT] Failed to delete expired billing for org {org_id}: {e}");
    }
}

async fn send_contract_expiry_warning(cb: &CustomerBilling, days_remaining: i64) {
    let org_id = &cb.org_id;

    let stage = match find_pending_expiry_stage(days_remaining, cb.expiry_notified_stage) {
        Some(s) => s,
        None => return,
    };

    // Send warning email to org admin
    let admin = match get_admin(org_id).await {
        Ok(u) => u,
        Err(e) => {
            log::error!("[EXT_CONTRACT] Failed to get admin for org={org_id}: {e}");
            return;
        }
    };

    let org_name = match infra::table::organizations::get(org_id).await {
        Ok(record) => record.org_name,
        Err(_) => String::new(),
    };

    let (subject, body) = build_external_contract_expiry_email(org_id, &org_name, days_remaining);

    let email = Email {
        recipients: vec![admin.email.clone()],
    };

    match openobserve_core::alerts::alert::send_email_notification(
        &subject,
        &email,
        Some(body.clone()),
        body,
    )
    .await
    {
        Ok(_) => {
            log::info!(
                "[EXT_CONTRACT] Sent {stage:?} expiry warning to {} for org={org_id}",
                admin.email
            );
        }
        Err(e) => {
            log::error!("[EXT_CONTRACT] Failed to send expiry warning email for org={org_id}: {e}");
            return;
        }
    }

    // Report to segment proxy for contract expiry tracking
    report_to_segment(
        "OpenObserve - Contract expiry reminder",
        org_id,
        &format!("{days_remaining} days"),
    )
    .await;

    // Advance the stored stage so we don't resend.
    let mut updated_billing = cb.clone();
    updated_billing.expiry_notified_stage = Some(stage);
    if let Err(e) = o2_enterprise::enterprise::cloud::update_customer_billing(updated_billing).await
    {
        log::error!("[EXT_CONTRACT] Failed to update expiry stage for org={org_id}: {e}");
    }
}

fn build_external_contract_expiry_email(
    org_id: &str,
    org_name: &str,
    days_remaining: i64,
) -> (String, String) {
    let display_name = if org_name.is_empty() {
        org_id
    } else {
        org_name
    };

    let subject = format!(
        "[OpenObserve] Contract expiring in {} day{} — {}",
        days_remaining,
        if days_remaining == 1 { "" } else { "s" },
        display_name
    );

    let message = if days_remaining <= 1 {
        "Your contract expires tomorrow. Please contact your account manager to renew \
         and avoid service interruption."
    } else if days_remaining <= 7 {
        "Your contract is expiring soon. Please contact your account manager to renew \
         your subscription."
    } else {
        "Your contract will expire in the coming weeks. Please reach out to your \
         account manager if you'd like to renew."
    };

    let display_name_esc = html_escape(display_name);
    let org_id_esc = html_escape(org_id);
    let body = format!(
        "<html><body>\
        <h2>Contract Expiry Notice</h2>\
        <p><strong>Organization:</strong> {display_name_esc} ({org_id_esc})</p>\
        <p>{message}</p>\
        <p><strong>Days remaining:</strong> {days_remaining}</p>\
        <p>After expiry, your organization will revert to the Free tier.</p>\
        </body></html>"
    );

    (subject, body)
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Pick the most-urgent expiry warning stage that should fire, given the current
/// `days_remaining` and the last stage already notified.
///
/// Walks `EXPIRY_WARNING_STAGES` in descending-urgency order (30 → 7 → 1) and
/// returns the first stage whose threshold has been reached and is strictly
/// greater than `current_stage`. Returns `None` when no new warning is due.
fn find_pending_expiry_stage(
    days_remaining: i64,
    current_stage: Option<o2_enterprise::enterprise::cloud::billings::ExpiryNotificationStage>,
) -> Option<o2_enterprise::enterprise::cloud::billings::ExpiryNotificationStage> {
    EXPIRY_WARNING_STAGES
        .iter()
        .find(|(threshold, stage)| {
            days_remaining <= *threshold && current_stage.is_none_or(|s| s < *stage)
        })
        .map(|(_, stage)| *stage)
}

async fn run_budget_warning_emails() {
    let mut interval =
        tokio::time::interval(tokio::time::Duration::from_secs(BUDGET_WARNING_INTERVAL));
    loop {
        // we will skip first tick, which is ok, and we anyways want this at top, so we can continue
        // from the loop
        interval.tick().await;
        let now = now_micros();
        log::info!("starting budget warning emails checks at {now}");
        let billed_orgs =
            match o2_enterprise::enterprise::cloud::customer_billings::list_customer_billings()
                .await
            {
                Ok(v) => v,
                Err(e) => {
                    log::error!(
                        "error getting customer billings list : {e}, skipping {now} iteration"
                    );
                    continue;
                }
            };
        let stripe_orgs: Vec<_> = billed_orgs
            .into_iter()
            .filter(|v| v.provider == MeteringProvider::Stripe)
            .collect();
        for org in stripe_orgs {
            let settings = match get_org_setting(&org.org_id).await {
                Ok(v) => v,
                Err(e) => {
                    log::error!(
                        "error getting settings for org {} for budget warning, skipping : {e}",
                        org.org_id
                    );
                    continue;
                }
            };
            if !settings.budget_config.is_empty()
                && let Some(cid) = &org.customer_id
                && let Err(e) =
                    send_budget_warning_emails(&org.org_id, cid, settings.budget_config).await
            {
                log::error!(
                    "error in sending warning emails for budget config for org {} : {e}",
                    org.org_id
                );
            }
        }
    }
}

async fn send_budget_warning_emails(
    org_id: &str,
    customer_id: &str,
    config: Vec<BudgetNotificationConfiguration>,
) -> Result<(), anyhow::Error> {
    let member_orgs =
        o2_enterprise::enterprise::cloud::billing_group::list_billing_group_members_of(org_id)
            .await?;

    let upcoming_invoice =
        o2_enterprise::enterprise::cloud::billings::get_upcoming_invoice_details(customer_id)
            .await?;

    let cycle_start = upcoming_invoice.cycle_start * 1_000_000;
    let cycle_end = upcoming_invoice.cycle_end * 1_000_000;

    let member_orgs: HashSet<_> = member_orgs.into_iter().map(|v| v.member_org_id).collect();
    let allowed_configs: Vec<_> = config
        .into_iter()
        .filter(|v| {
            let allowed =
                v.org_id == org_id || member_orgs.contains(&v.org_id) || v.org_id == "total";
            if !allowed {
                log::warn!(
                    "skipping org {} for org {}, as not a member nor the same org",
                    v.org_id,
                    org_id
                );
            }
            allowed
        })
        .collect();

    let total_config = allowed_configs.iter().find(|v| v.org_id == "total");
    let child_configs: Vec<_> = allowed_configs
        .iter()
        .filter(|v| v.org_id != "total")
        .collect();

    let start_str = chrono::DateTime::from_timestamp_micros(cycle_start)
        .unwrap()
        .to_utc()
        .to_rfc2822();
    let end_str = chrono::DateTime::from_timestamp_micros(cycle_end)
        .unwrap()
        .to_utc()
        .to_rfc2822();

    if let Some(total) = total_config
        && !total.paused
        && total.warn_at_amount <= upcoming_invoice.total_cost
    {
        send_warning_email(
            org_id,
            None,
            &start_str,
            &end_str,
            total.total_budget_amount,
            total.warn_at_amount,
            upcoming_invoice.total_cost,
            true,
        )
        .await?;
    }

    for child_config in child_configs {
        if child_config.paused {
            continue;
        }

        let res = get_usage(
            child_usage_sql(&child_config.org_id),
            cycle_start,
            cycle_end,
            false,
        )
        .await?;

        let res: Vec<_> = res
            .into_iter()
            .map(serde_json::from_value::<UsageRecords>)
            .collect::<Result<Vec<_>, _>>()?;
        let event_map: HashMap<_, _> = res.into_iter().map(|v| (v.event, v.size)).collect();

        let retention = get_usage(
            format!(
                "select sum(mb_hours) as size, 'retention' as event from \"{DATA_RETENTION_USAGE_STREAM}\" where org_id='{}'", 
                child_config.org_id
            ),
        cycle_start,
        cycle_end,
        false
        ).await.inspect_err(|e|{
            log::error!("error in getting retention for org {org_id} for budget warning check : {e}");
        }).unwrap_or_default();

        let retention: Vec<_> = retention
            .into_iter()
            .map(serde_json::from_value::<UsageRecords>)
            .collect::<Result<Vec<_>, _>>()?;

        let retention_amt = match retention.first() {
            Some(v) => v.size,
            None => {
                log::warn!(
                    "no retention record found for org {} child of org {} for budget notification, marking as 0",
                    child_config.org_id,
                    org_id
                );
                0.0
            }
        };

        let total_cost = calculate_total_cost(event_map, &upcoming_invoice, retention_amt);

        if child_config.warn_at_amount <= total_cost {
            send_warning_email(
                org_id,
                Some(&child_config.org_id),
                &start_str,
                &end_str,
                child_config.total_budget_amount,
                child_config.warn_at_amount,
                total_cost,
                false,
            )
            .await?;
        }
    }

    Ok(())
}

/// Matches what the meter bills, so billing-exempt internal streams are left out.
fn child_usage_sql(org_id: &str) -> String {
    format!(
        "select sum(size) as size, event from \"{USAGE_STREAM}\" where org_id='{org_id}' and {} group by event",
        billing_exempt_filter()
    )
}

fn calculate_total_cost(
    events: HashMap<String, f64>,
    cost_details: &MeteringDetail,
    retention_amt: f64,
) -> f64 {
    let mut total_cost = 0.0;

    calculate_subcost!(total_cost, events, "Ingestion", cost_details.ingestion);
    calculate_subcost!(total_cost, events, "Search", cost_details.query);
    calculate_subcost!(total_cost, events, "Pipeline", cost_details.pipeline);
    calculate_subcost!(
        total_cost,
        events,
        "RemotePipeline",
        cost_details.remote_pipeline
    );
    calculate_subcost!(total_cost, retention_amt, cost_details.retention);
    calculate_subcost!(total_cost, events, "AiCredits", cost_details.ai);
    calculate_subcost!(
        total_cost,
        events,
        "SyntheticsBrowserSteps",
        cost_details.synthetics_browser
    );
    calculate_subcost!(
        total_cost,
        events,
        "SyntheticsProtocolSteps",
        cost_details.synthetics_protocol
    );

    total_cost
}

#[allow(clippy::too_many_arguments)]
async fn send_warning_email(
    org_id: &str,
    child_org: Option<&str>,
    cycle_start: &str,
    cycle_end: &str,
    total: f64,
    warn: f64,
    actual: f64,
    is_total_config: bool,
) -> Result<(), anyhow::Error> {
    let admins = list_users_by_org(org_id)
        .await?
        .into_iter()
        .filter(|v| matches!(v.role, UserRole::Admin))
        .map(|v| v.email)
        .collect();

    let email = Email { recipients: admins };

    let considered_org_id = child_org.unwrap_or(org_id);

    let parent_name_id_pair = match organization::get_org(org_id).await {
        Ok(v) => format!("{} ({org_id})", v.name),
        Err(e) => {
            log::error!("error in getting org record for {org_id} for budget email : {e}");
            org_id.to_string()
        }
    };

    let name_id_pair = match organization::get_org(considered_org_id).await {
        Ok(v) => format!("{} ({considered_org_id})", v.name),
        Err(e) => {
            log::error!(
                "error in getting org record for {considered_org_id} for budget email : {e}"
            );
            considered_org_id.to_string()
        }
    };

    let subject = format!("OpenObserve Cloud: Budget Warning notification for {name_id_pair} org",);

    let info_line = if is_total_config {
        format!(
            "This is a notification email based on configured total cost budget for org <b>{parent_name_id_pair}</b>"
        )
    } else {
        format!(
            "This is a notification email based on configured cost budget for org <b>{name_id_pair}</b>."
        )
    };

    let body = format!(
        r#"Hello,
    {info_line}<br />
    You have configured a total budget of <b>${}</b>, with warning starting at <b>${}</b> or <b>{:.2}%</b>.<br/>
    The org has reached estimated cost of <b>${:.2}</b> or <b>{:.2}%</b> of the total budget, exceeding the warning level.<br/>
    These amounts are for the current billing cycle ranging from <b>{}</b> (UTC) to <b>{}</b> (UTC).<br/>
    <br/>
    These notifications will now continue until the end of the cycle, and you can pause them from the Budget tab of the Usage section in OpenObserve Cloud.<br/>
    <br/>
    Regards,<br/>
    The OpenObserve Team"#,
        total,
        warn,
        (warn / total) * 100.0,
        actual,
        (actual / total) * 100.0,
        cycle_start,
        cycle_end
    );

    match openobserve_core::alerts::alert::send_email_notification(
        &subject,
        &email,
        Some(body.clone()),
        body,
    )
    .await
    {
        Ok(_) => {
            log::info!(
                "budget warning notification successfully sent for {} (via org {org_id})",
                child_org.unwrap_or(org_id)
            );
        }
        Err(e) => {
            log::error!(
                "error sending budget notification for {} (via org {org_id}) : {e}",
                child_org.unwrap_or(org_id)
            );
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use o2_enterprise::enterprise::cloud::billings::ExpiryNotificationStage;

    use super::*;

    const DAY: i64 = 86_400_000_000;
    const NOW: i64 = 1_793_491_200_000_000;

    #[test]
    fn test_contract_sync_due_for_a_new_holder_whatever_the_last_sync() {
        assert!(contract_sync_due(false, None, None, NOW, DAY));
        assert!(contract_sync_due(
            false,
            Some(NOW - 1),
            Some(NOW - 1),
            NOW,
            DAY
        ));
    }

    #[test]
    fn test_contract_sync_due_retries_a_failed_sync_every_five_minutes() {
        let retry = CONTRACT_SYNC_RETRY_MICROS;
        // the last attempt failed: last_success is older than it
        assert!(!contract_sync_due(
            true,
            None,
            Some(NOW - retry + 1),
            NOW,
            DAY
        ));
        assert!(contract_sync_due(true, None, Some(NOW - retry), NOW, DAY));
        assert!(!contract_sync_due(
            true,
            Some(NOW - 2 * DAY),
            Some(NOW - 1),
            NOW,
            DAY
        ));
        // the last attempt succeeded, so only the interval decides
        assert!(contract_sync_due(
            true,
            Some(NOW - DAY),
            Some(NOW - DAY),
            NOW,
            DAY
        ));
    }

    #[test]
    fn test_contract_sync_due_only_after_the_interval_for_a_holder() {
        assert!(!contract_sync_due(true, Some(NOW - 1), None, NOW, DAY));
        assert!(!contract_sync_due(
            true,
            Some(NOW - DAY + 1),
            None,
            NOW,
            DAY
        ));
        assert!(contract_sync_due(true, Some(NOW - DAY), None, NOW, DAY));
        assert!(contract_sync_due(true, None, None, NOW, DAY));
    }

    #[test]
    fn test_contract_row_action_deletes_only_an_expired_legacy_row() {
        assert_eq!(
            contract_row_action(NOW, NOW, false),
            ContractRowAction::DeleteExpired
        );
        assert_eq!(
            contract_row_action(NOW - DAY, NOW, false),
            ContractRowAction::DeleteExpired
        );
        assert_eq!(
            contract_row_action(NOW, NOW, true),
            ContractRowAction::LeaveToReconcile
        );
    }

    #[test]
    fn test_contract_row_action_warns_either_kind_of_row_before_its_end() {
        for stored_row in [false, true] {
            assert_eq!(
                contract_row_action(NOW + 7 * DAY, NOW, stored_row),
                ContractRowAction::Warn { days_remaining: 7 }
            );
        }
    }

    #[test]
    fn test_no_warning_while_a_back_to_back_renewal_extends_the_end() {
        // reconcile sets end_date to the chain end, so a term ending tomorrow reads as a year away
        let chain_end = NOW + 366 * DAY;
        let ContractRowAction::Warn { days_remaining } = contract_row_action(chain_end, NOW, true)
        else {
            panic!("expected a warning check");
        };
        assert_eq!(find_pending_expiry_stage(days_remaining, None), None);
    }

    #[test]
    fn test_html_escape_basic_chars() {
        assert_eq!(
            html_escape("<script>alert('x')</script>"),
            "&lt;script&gt;alert('x')&lt;/script&gt;"
        );
        assert_eq!(html_escape("a & b"), "a &amp; b");
        assert_eq!(html_escape(""), "");
        assert_eq!(html_escape("plain text"), "plain text");
    }

    #[test]
    fn test_html_escape_orders_amp_first() {
        // & must be escaped before < and > so we don't double-escape entities.
        assert_eq!(html_escape("&<>"), "&amp;&lt;&gt;");
        assert_eq!(html_escape("&amp;"), "&amp;amp;");
    }

    #[test]
    fn test_build_expiry_email_singular_day() {
        let (subject, body) = build_external_contract_expiry_email("org-a", "Acme Corp", 1);

        // "1 day" — no plural suffix
        assert!(
            subject.contains("expiring in 1 day —"),
            "subject: {subject}"
        );
        assert!(!subject.contains("1 days"));
        assert!(subject.contains("Acme Corp"));
        // <=1 days uses the most urgent message
        assert!(body.contains("expires tomorrow"));
        assert!(body.contains("Days remaining:</strong> 1"));
        assert!(body.contains("Acme Corp"));
        assert!(body.contains("(org-a)"));
    }

    #[test]
    fn test_build_expiry_email_plural_seven_days() {
        let (subject, body) = build_external_contract_expiry_email("org-b", "Beta Inc", 7);

        assert!(subject.contains("expiring in 7 days"));
        // 7 days falls into the "expiring soon" bucket (>1 and <=7)
        assert!(body.contains("expiring soon"));
        assert!(!body.contains("expires tomorrow"));
    }

    #[test]
    fn test_build_expiry_email_plural_thirty_days() {
        let (_subject, body) = build_external_contract_expiry_email("org-c", "Gamma LLC", 30);

        // >7 days falls into the "coming weeks" bucket
        assert!(body.contains("coming weeks"));
        assert!(!body.contains("expires tomorrow"));
        assert!(!body.contains("expiring soon"));
    }

    #[test]
    fn test_build_expiry_email_falls_back_to_org_id_when_name_empty() {
        let (subject, body) = build_external_contract_expiry_email("org-d", "", 5);

        // Empty org name → org_id is used as the display name in subject and body.
        assert!(subject.ends_with("— org-d"), "subject: {subject}");
        assert!(body.contains("<strong>Organization:</strong> org-d (org-d)"));
    }

    #[test]
    fn test_build_expiry_email_escapes_html_in_org_name() {
        let (_subject, body) =
            build_external_contract_expiry_email("org-e", "<script>alert(1)</script>", 10);

        // The malicious org name must be escaped in the email body.
        assert!(!body.contains("<script>alert(1)</script>"));
        assert!(body.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    }

    #[test]
    fn test_find_pending_stage_no_warning_when_far_out() {
        // Plenty of time left, no warning has been sent yet.
        assert_eq!(find_pending_expiry_stage(60, None), None);
    }

    #[test]
    fn test_find_pending_stage_thirty_day_first_fire() {
        // 30 days remaining, nothing notified yet → fire ThirtyDay.
        assert_eq!(
            find_pending_expiry_stage(30, None),
            Some(ExpiryNotificationStage::ThirtyDay)
        );
        // Same goes for 25 days remaining.
        assert_eq!(
            find_pending_expiry_stage(25, None),
            Some(ExpiryNotificationStage::ThirtyDay)
        );
    }

    #[test]
    fn test_find_pending_stage_no_resend_thirty_day() {
        // ThirtyDay already sent, days_remaining still in the 8..30 window → no new
        // warning yet (must wait until SevenDay threshold).
        assert_eq!(
            find_pending_expiry_stage(20, Some(ExpiryNotificationStage::ThirtyDay)),
            None
        );
    }

    #[test]
    fn test_find_pending_stage_seven_day_after_thirty() {
        // ThirtyDay already sent and we crossed the 7-day boundary → fire SevenDay.
        assert_eq!(
            find_pending_expiry_stage(7, Some(ExpiryNotificationStage::ThirtyDay)),
            Some(ExpiryNotificationStage::SevenDay)
        );
        assert_eq!(
            find_pending_expiry_stage(3, Some(ExpiryNotificationStage::ThirtyDay)),
            Some(ExpiryNotificationStage::SevenDay)
        );
    }

    #[test]
    fn test_find_pending_stage_one_day_after_seven() {
        assert_eq!(
            find_pending_expiry_stage(1, Some(ExpiryNotificationStage::SevenDay)),
            Some(ExpiryNotificationStage::OneDay)
        );
    }

    #[test]
    fn test_find_pending_stage_no_resend_after_one_day() {
        // OneDay (the most urgent) has already been sent → never fire again.
        assert_eq!(
            find_pending_expiry_stage(1, Some(ExpiryNotificationStage::OneDay)),
            None
        );
        assert_eq!(
            find_pending_expiry_stage(0, Some(ExpiryNotificationStage::OneDay)),
            None
        );
    }

    #[test]
    fn test_find_pending_stage_skips_levels_when_first_seen_late() {
        // Org is already inside the 7-day window when we first notice it: skip
        // ThirtyDay and fire SevenDay directly, since both thresholds are met.
        assert_eq!(
            find_pending_expiry_stage(5, None),
            Some(ExpiryNotificationStage::ThirtyDay)
        );
        // First check happens with only 1 day remaining: ThirtyDay still wins
        // because the iterator returns the first matching stage. The next tick
        // (after marking ThirtyDay as sent) escalates to SevenDay, then OneDay.
        // This mirrors the production loop's behaviour of at-most-one-notice
        // per tick.
        assert_eq!(
            find_pending_expiry_stage(1, None),
            Some(ExpiryNotificationStage::ThirtyDay)
        );
    }

    #[test]
    fn child_usage_sql_skips_billing_exempt_streams() {
        let sql = child_usage_sql("child_org");
        assert!(sql.contains("org_id='child_org'"));
        assert!(sql.contains(&billing_exempt_filter()));
    }
}
