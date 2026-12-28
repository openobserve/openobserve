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

use std::time::Duration;

use config::{DEFAULT_ORG, cluster::LOCAL_NODE, spawn_pausable_job};
use db;
#[cfg(feature = "cloud")]
use openobserve_core::self_reporting;
use openobserve_core::{alerts, users};
use regex::Regex;
#[cfg(feature = "enterprise")]
use {
    config::meta::search::Request,
    o2_enterprise::enterprise::{common::config::get_config as get_o2_config, search::admission},
    o2_openfga::config::get_config as get_openfga_config,
    search_service::input::SearchInput,
};

use crate::common::meta::user::{UserOrgRole, UserRequest};

#[cfg(feature = "enterprise")]
mod agent_signals;
mod ai_actions_reaper;
#[cfg(feature = "enterprise")]
mod ai_chat_retention;
#[cfg(feature = "enterprise")]
mod ai_factory;
mod alert_eval_ledger_reaper;
mod alert_group_reaper;
mod alert_lease_sweep;
#[cfg(feature = "enterprise")]
mod alert_transitions_reaper;
#[cfg(feature = "enterprise")]
mod autoobserve_self_alerts;
#[cfg(feature = "enterprise")]
mod autoresolve_sweep;
#[cfg(feature = "cloud")]
mod cloud;
mod compactor;
pub mod config_watcher;
mod db_monitoring;
#[cfg(feature = "enterprise")]
mod downtimes;
mod file_list_dump;
pub(crate) mod files;
mod flatten_compactor;
#[cfg(feature = "enterprise")]
mod fleet_inventory;
#[cfg(feature = "enterprise")]
mod incident_links;
#[cfg(feature = "enterprise")]
mod incidents;
mod leader;
#[cfg(feature = "enterprise")]
mod llm_experiment_cleanup;
mod llm_idempotency_purge;
#[cfg(feature = "enterprise")]
mod llm_playground_cleanup;
#[cfg(feature = "enterprise")]
mod llm_review_reconciliation;
mod llm_secret_cleanup;
#[cfg(feature = "enterprise")]
mod mcp_oauth_cleanup;
pub mod metrics;
mod mmdb_downloader;
#[cfg(feature = "enterprise")]
mod oncall_maintenance;
#[cfg(feature = "enterprise")]
mod org_storage;
#[cfg(feature = "enterprise")]
pub(crate) mod pipeline;
mod pipeline_error_cleanup;
#[cfg(feature = "enterprise")]
mod prompt_webhook_delivery;
mod promql;
mod promql_self_consume;
mod public_dashboards_outbox;
mod query_history_reaper;
#[cfg(feature = "enterprise")]
mod rca_run_sweeper;
#[cfg(feature = "enterprise")]
mod red_insights;
mod scheduler;
#[cfg(feature = "enterprise")]
mod service_graph;
#[cfg(feature = "enterprise")]
mod service_signals;
mod session_cleanup;
#[cfg(feature = "enterprise")]
pub mod slack_hooks;
mod slo_maintenance;
#[cfg(feature = "enterprise")]
mod sso_sweeper;
mod stats;
#[cfg(feature = "enterprise")]
mod status_page_mail;

use enrichment_data::enrichment_table::geoip::wait_for_initialization;
use openobserve_core::org_cleanup::{DrainPass, StreamDataCleanup};

// Bounds one drain pass; a capped pass goes again at once without spending an attempt.
const DRAIN_MAX_BATCHES: usize = 100;
// ~1 min: an empty status cache reads deleting orgs as active.
const ORG_STATUS_LOAD_ATTEMPTS: u32 = 8;
const ORG_STATUS_LOAD_FIRST_DELAY: Duration = Duration::from_millis(500);
const ORG_STATUS_LOAD_MAX_DELAY: Duration = Duration::from_secs(30);
#[cfg(feature = "enterprise")]
const SSO_EPOCH_ATTEMPTS: u32 = 8;

/// The anomaly claim supervisor's per-tick verdict, pure so the handover rules are testable.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
enum AnomalyClaimTransition {
    Start,
    Stop,
    Hold,
}

pub struct CompactionStreamDataCleanup;

#[async_trait::async_trait]
impl StreamDataCleanup for CompactionStreamDataCleanup {
    async fn delete_stream_data(
        &self,
        org_id: &str,
        stream_type: config::meta::stream::StreamType,
        stream_name: &str,
    ) -> Result<(), anyhow::Error> {
        compaction::retention::delete_all(org_id, stream_type, stream_name).await
    }

    async fn drain_deleted_files(&self, org_id: &str) -> Result<DrainPass, anyhow::Error> {
        let delay = config::get_config().compact.delete_files_delay_minutes;
        // The delay keeps files that a running query may still read; draining at `now` breaks it.
        let cutoff = config::utils::time::now_micros() - delay * 60 * 1_000_000;
        let mut pass = DrainPass {
            capped: true,
            ..Default::default()
        };
        for _ in 0..DRAIN_MAX_BATCHES {
            let removed = usize::try_from(compaction::deleted::drain(org_id, cutoff).await?)?;
            if removed == 0 {
                pass.capped = false;
                break;
            }
            pass.removed += removed;
        }
        pass.pending = infra::file_list::has_deleted_by_org(org_id).await?;
        pass.capped &= pass.pending;
        if !pass.pending && config::is_local_disk_storage() {
            let dir = format!(
                "{}files/{org_id}",
                config::get_config().common.data_stream_dir
            );
            match tokio::fs::remove_dir_all(&dir).await {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(anyhow::anyhow!("remove {dir}: {e}")),
            }
        }
        Ok(pass)
    }
}

/// Runs one sre-readonly role patch over every org once; its own `flag_key` records it done.
#[cfg(feature = "enterprise")]
async fn patch_sre_readonly<F, Fut>(flag_key: &str, patch: F)
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    use bytes::Bytes;

    const MIGRATION_ORG: &str = "_migration";

    if openobserve_core::kv::get(MIGRATION_ORG, flag_key)
        .await
        .is_ok()
    {
        return;
    }

    let is_leader = infra::cluster::get_cached_online_nodes()
        .await
        .and_then(|mut nodes| {
            nodes.sort_by_key(|n| n.id);
            nodes.into_iter().next()
        })
        .map(|first| first.id == LOCAL_NODE.id)
        .unwrap_or(true);

    if !is_leader {
        log::debug!("sre-readonly patch {flag_key}: not the lowest-id node, skipping");
        return;
    }

    let orgs = match db::organization::list(None).await {
        Ok(orgs) => orgs,
        Err(e) => {
            log::error!("Failed to list orgs for sre-readonly patch {flag_key}: {e}");
            return;
        }
    };

    let mut failed = false;
    for org in orgs {
        if let Err(e) = patch(org.identifier.clone()).await {
            log::warn!(
                "Failed sre-readonly patch {flag_key} for org '{}': {e}",
                org.identifier
            );
            failed = true;
        }
    }

    if failed {
        log::warn!("sre-readonly patch {flag_key} had failures — will retry on next startup");
        return;
    }

    if let Err(e) =
        openobserve_core::kv::set(MIGRATION_ORG, flag_key, Bytes::from_static(b"done")).await
    {
        log::error!("Failed to set {flag_key} migration flag: {e}");
    } else {
        log::info!("sre-readonly patch {flag_key} complete");
    }
}

#[cfg(feature = "enterprise")]
async fn backfill_sys_rca_agent_openfga_tuples() {
    use bytes::Bytes;

    // Use a dedicated system org for migration flags, separate from user orgs.
    const MIGRATION_ORG: &str = "_migration";
    const FLAG_KEY: &str = "sys_rca_agent_openfga_migration_v1";

    // Check if already done via KV flag
    if openobserve_core::kv::get(MIGRATION_ORG, FLAG_KEY)
        .await
        .is_ok()
    {
        return; // Already done
    }

    // Get all orgs and ensure SA exists (idempotent — creates OpenFGA tuples for existing DB rows)
    match db::organization::list(None).await {
        Ok(orgs) => {
            for org in orgs {
                if let Err(e) =
                    openobserve_core::organization::ensure_sys_rca_agent(&org.identifier).await
                {
                    log::warn!(
                        "Failed to backfill SysRcaAgent OpenFGA tuples for org '{}': {e}",
                        org.identifier
                    );
                }
            }
            // Set flag so we don't run again
            if let Err(e) =
                openobserve_core::kv::set(MIGRATION_ORG, FLAG_KEY, Bytes::from_static(b"done"))
                    .await
            {
                log::error!("Failed to set OpenFGA backfill flag: {e}");
            } else {
                log::info!("SysRcaAgent OpenFGA tuple backfill complete");
            }
        }
        Err(e) => {
            log::error!("Failed to list orgs for OpenFGA backfill: {e}");
        }
    }
}

#[cfg(feature = "enterprise")]
async fn enforce_usage_stream_retention() {
    use config::{
        META_ORG_ID,
        meta::{self_reporting::usage::USAGE_STREAM, stream::StreamType},
    };
    if let Some(s) = infra::schema::get_settings(META_ORG_ID, USAGE_STREAM, StreamType::Logs).await
        && s.data_retention < 32
    {
        // local editable copy; persisted via save_stream_settings below
        let mut s = (*s).clone();
        s.data_retention = 32;
        stream::save_stream_settings(META_ORG_ID, USAGE_STREAM, StreamType::Logs, s)
            .await
            .unwrap(); //unwrap is intentional, we should panic if this fails
    }
}

/// Repairs a missed coordinator event within a minute.
#[cfg(feature = "enterprise")]
async fn reload_downtimes_cache() {
    let mut interval = tokio::time::interval(tokio::time::Duration::from_secs(60));
    interval.tick().await;
    loop {
        interval.tick().await;
        if let Err(e) = db::downtimes::cache().await {
            log::error!("[DOWNTIMES] cache reload failed: {e}");
        }
    }
}

/// Rows created before the RBAC fix have no folder ownership tuple, so only admins can open them.
#[cfg(feature = "enterprise")]
async fn backfill_downtime_ownership() {
    use bytes::Bytes;

    const MIGRATION_ORG: &str = "_migration";
    const FLAG_KEY: &str = "downtimes_ownership_backfill_v1";

    if openobserve_core::kv::get(MIGRATION_ORG, FLAG_KEY)
        .await
        .is_ok()
    {
        return;
    }
    // One node writes; the others find the flag on their next start. A single node is the leader.
    let is_leader = infra::cluster::get_cached_online_nodes()
        .await
        .and_then(|mut nodes| {
            nodes.sort_by_key(|n| n.id);
            nodes.into_iter().next()
        })
        .map(|first| first.id == LOCAL_NODE.id)
        .unwrap_or(true);
    if !is_leader {
        log::debug!("[DOWNTIMES] ownership backfill: not the lowest-id node, skipping");
        return;
    }
    // The flag is set only after the write succeeded; a failed write is retried on the next start.
    let rows = match db::downtimes::backfill_ownership().await {
        Ok(rows) => rows,
        Err(e) => {
            log::warn!("[DOWNTIMES] ownership backfill failed, will retry on the next start: {e}");
            return;
        }
    };
    if let Err(e) =
        openobserve_core::kv::set(MIGRATION_ORG, FLAG_KEY, Bytes::from_static(b"done")).await
    {
        log::error!("[DOWNTIMES] could not set the ownership backfill flag: {e}");
    } else {
        log::info!("[DOWNTIMES] ownership tuples written for {rows} rows");
    }
}

/// Subscribes to binding changes, records the upgrade epoch, loads the binding cache, then
/// watches it; a failed load is only logged.
#[cfg(feature = "enterprise")]
async fn load_sso_bindings() -> Result<(), anyhow::Error> {
    // Subscribed before the load, so a binding change made while it runs is not lost.
    let events = db::sso_binding::subscribe()
        .await
        .expect("sso binding watch failed");
    // Before the first load, so every sign-in this build checks comes after the epoch. Without a
    // readable epoch the node stops, since a later start would record a later one.
    let started = config::utils::time::now_micros();
    retry_with_backoff(
        "record when SSO binding checks started",
        SSO_EPOCH_ATTEMPTS,
        ORG_STATUS_LOAD_FIRST_DELAY,
        ORG_STATUS_LOAD_MAX_DELAY,
        || db::sso_binding::record_upgrade_epoch(started),
    )
    .await?;
    // A failed load leaves the cache untrusted, which refuses SSO until a reload succeeds.
    if let Err(e) = db::sso_binding::cache().await {
        log::error!("[SSO] loading the binding cache failed; SSO sign-ins wait for a reload: {e}");
    }
    warn_external_meta_members();
    if o2_dex::config::get_config().dex_enabled {
        tokio::task::spawn(config::meta::sso::probe_email_links());
    }
    tokio::task::spawn(db::sso_binding::watch(events));
    Ok(())
}

/// With a policy, SSO claims grant `_meta` only through entries that set `may_grant_meta`.
#[cfg(feature = "enterprise")]
fn warn_external_meta_members() {
    use common::infra::config::{ORG_USERS, USERS};

    if o2_dex::config::connector_policy().is_empty() {
        return;
    }
    let external = ORG_USERS
        .iter()
        .filter(|row| row.key().starts_with("_meta/"))
        .filter(|row| {
            USERS
                .get(&row.value().email.to_lowercase())
                .is_some_and(|user| user.user_type.is_external())
        })
        .count();
    if external > 0 {
        log::warn!(
            "[SSO] {external} external users are _meta members; a sign-in through a policy entry without may_grant_meta removes that membership"
        );
    }
}

#[cfg(feature = "cloud")]
async fn get_metering_lock() -> Result<Option<()>, infra::errors::Error> {
    if !LOCAL_NODE.is_scheduler() {
        return Ok(None);
    }
    use infra::{cluster::is_node_alive, dist_lock};

    let db = infra::db::get_db().await;
    let node = db
        .get("/cloud/metering/node")
        .await
        .ok()
        .unwrap_or_default();
    let node = String::from_utf8_lossy(&node);
    if !node.is_empty() && LOCAL_NODE.uuid.ne(&node) && is_node_alive(&node).await {
        log::info!("[o2::ENT] metering is locked by node {node}");
        return Ok(None); // other node is processing
    }

    if node.is_empty() || LOCAL_NODE.uuid.ne(&node) {
        let locker = infra::dist_lock::lock("/cloud/metering/node", 0).await?;
        // check the working node again, maybe other node locked it first
        let node = db
            .get("/cloud/metering/node")
            .await
            .ok()
            .unwrap_or_default();
        let node = String::from_utf8_lossy(&node);
        if !node.is_empty() && LOCAL_NODE.uuid.ne(&node) && is_node_alive(&node).await {
            dist_lock::unlock(&locker).await?;
            return Ok(None); // other node is processing
        }
        // set to current node
        let ret = db
            .put(
                "/cloud/metering/node",
                LOCAL_NODE.uuid.clone().into(),
                infra::db::NO_NEED_WATCH,
                None,
            )
            .await;
        // Check db.put result before releasing the lock to ensure consistent state
        if let Err(e) = ret {
            dist_lock::unlock(&locker).await?;
            drop(locker);
            return Err(e);
        }
        dist_lock::unlock(&locker).await?;
        log::info!("[o2::ENT] Metering lock acquired");
        drop(locker);
    }

    Ok(Some(()))
}

// TODO: in a separate PR, replace the metering lock fn with this one instead
#[cfg(feature = "enterprise")]
pub async fn get_nats_lock(key: String) -> Result<String, anyhow::Error> {
    use infra::{cluster::get_node_by_uuid, dist_lock};

    let db = infra::db::get_db().await;
    let node = db.get(&key).await.ok().unwrap_or_default();
    let node = String::from_utf8_lossy(&node);
    if !node.is_empty() && LOCAL_NODE.uuid.ne(&node) && get_node_by_uuid(&node).await.is_some() {
        return Ok(node.to_string());
    }

    if node.is_empty() || LOCAL_NODE.uuid.ne(&node) {
        let locker = infra::dist_lock::lock(&key, 0).await?;
        // check the working node again, maybe other node locked it first
        let node = db.get(&key).await.ok().unwrap_or_default();
        let node = String::from_utf8_lossy(&node);
        if !node.is_empty() && LOCAL_NODE.uuid.ne(&node) && get_node_by_uuid(&node).await.is_some()
        {
            dist_lock::unlock(&locker).await?;
            return Ok(node.to_string());
        }
        // set to current node
        let ret = db
            .put(
                &key,
                LOCAL_NODE.uuid.clone().into(),
                infra::db::NO_NEED_WATCH,
                None,
            )
            .await;
        // Check db.put result before releasing the lock to ensure consistent state
        if let Err(e) = ret {
            dist_lock::unlock(&locker).await?;
            drop(locker);
            return Err(e.into());
        }
        dist_lock::unlock(&locker).await?;
        drop(locker);
    }

    Ok(LOCAL_NODE.uuid.clone())
}

/// SPEC §6, item 2.3 — the free step pool the synthetics scheduler gates on.
///
/// Passed as an ARGUMENT to `init`, not installed into a cell, so the compiler
/// will not let anyone forget it: an unset pool is §11 **F6** — no error, no
/// log, an unmetered fleet. `None` off `cloud` (§8.1): a self-hosted Enterprise
/// build has no pool, and with no pool the scheduler does not gate (fail open).
#[cfg(feature = "cloud")]
fn synthetics_step_pool() -> Option<openobserve_synthetics::pool::StepPoolHooks> {
    Some(openobserve_synthetics::pool::StepPoolHooks {
        remaining_for_orgs: |org_ids| {
            Box::pin(openobserve_core::trial_quota::synthetics_remaining_for_orgs(org_ids))
        },
    })
}

#[cfg(not(feature = "cloud"))]
fn synthetics_step_pool() -> Option<openobserve_synthetics::pool::StepPoolHooks> {
    None
}

/// Retries `op` with doubling delays, logging every failure, and returns the last error.
async fn retry_with_backoff<T, F, Fut>(
    what: &str,
    attempts: u32,
    first_delay: Duration,
    max_delay: Duration,
    mut op: F,
) -> Result<T, anyhow::Error>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, anyhow::Error>>,
{
    let mut delay = first_delay;
    let mut attempt = 1;
    loop {
        match op().await {
            Ok(value) => return Ok(value),
            Err(e) if attempt >= attempts => {
                log::error!("failed to {what} after {attempt} attempts: {e}");
                return Err(e.context(format!("failed to {what}")));
            }
            Err(e) => {
                log::error!("failed to {what} (attempt {attempt}/{attempts}), retrying: {e}");
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(max_delay);
                attempt += 1;
            }
        }
    }
}

pub async fn init() -> Result<(), anyhow::Error> {
    let email_regex = Regex::new(
        r"^([a-z0-9_+]([a-z0-9_+.-]*[a-z0-9_+])?)@([a-z0-9]+([\-\.]{1}[a-z0-9]+)*\.[a-z]{2,6})",
    )
    .expect("Email regex is valid");

    let cfg = config::get_config();

    // init root user
    if !db::user::root_user_exists().await {
        if cfg.auth.root_user_email.is_empty()
            || !email_regex.is_match(&cfg.auth.root_user_email)
            || cfg.auth.root_user_password.is_empty()
        {
            panic!(
                "Please set root user email-id & password using ZO_ROOT_USER_EMAIL & ZO_ROOT_USER_PASSWORD environment variables. This can also indicate an invalid email ID. Email ID must comply with ([a-z0-9_+]([a-z0-9_+.-]*[a-z0-9_+])?)@([a-z0-9]+([\\-\\.]{{1}}[a-z0-9]+)*\\.[a-z]{{2,6}})"
            );
        }
        // Deliberately the static rule, not the configured policy: this branch only runs when no
        // root user exists, so no policy can exist either and the effective one would be the
        // permissive default. Using it here would weaken the bootstrap credential, not align it.
        if let Err(msg) =
            config::utils::password::validate_password_strength(&cfg.auth.root_user_password)
        {
            panic!("ZO_ROOT_USER_PASSWORD is too weak: {msg}");
        }
        if let Err(error) =
            openobserve_core::organization::check_and_create_org_without_ofga(DEFAULT_ORG).await
        {
            log::warn!("Failed to auto-create organization '{DEFAULT_ORG}': {error}");
        }
        if let Err(e) = users::create_root_user(
            DEFAULT_ORG,
            UserRequest {
                email: cfg.auth.root_user_email.clone(),
                password: cfg.auth.root_user_password.clone(),
                role: UserOrgRole {
                    base_role: config::meta::user::UserRole::Root,
                    custom_role: None,
                },
                first_name: "root".to_owned(),
                last_name: "".to_owned(),
                is_external: false,
                token: if cfg.auth.root_user_token.is_empty() {
                    None
                } else {
                    Some(cfg.auth.root_user_token.clone())
                },
            },
        )
        .await
        {
            panic!("Failed to create root user: {e}");
        }
    }

    if !cfg.common.mmdb_disable_download
        && (LOCAL_NODE.is_ingester() || LOCAL_NODE.is_querier() || LOCAL_NODE.is_scheduler())
    {
        // Try to download the mmdb files, if its not disabled.
        tokio::task::spawn(mmdb_downloader::run());
    }

    // Initialize URL job processor for enrichment tables on ingesters
    // This ensures the stale job recovery task starts even if this ingester
    // never receives a URL enrichment event. Critical for distributed deployments.
    if LOCAL_NODE.is_ingester() {
        enrichment_data::enrichment_table::init_url_processor();
    }

    db::user::cache().await.expect("user cache failed");
    db::organization::cache()
        .await
        .expect("organizations cache failed");
    db::org_users::cache().await.expect("org user cache failed");
    db::org_ingestion_tokens::cache()
        .await
        .expect("org ingestion tokens cache failed");

    db::organization::org_settings_cache()
        .await
        .expect("organization settings cache sync failed");
    // Registered whichever module's sender merges first, so `used_by` sees every platform ref.
    // Before the SSO bindings: their email probe reads MAIL_READY, which this sets.
    openobserve_core::platform_secrets::start();
    #[cfg(feature = "enterprise")]
    load_sso_bindings().await?;

    // watch org users
    tokio::task::spawn(db::user::watch());
    // Only the policy-tightening sweep publishes to this key, so without the feature the watcher
    // would hold a coordinator watch open forever for an event that cannot happen.
    #[cfg(feature = "enterprise")]
    tokio::task::spawn(db::user::watch_bulk_refresh());
    tokio::task::spawn(db::org_users::watch());
    tokio::task::spawn(db::org_ingestion_tokens::watch());
    tokio::task::spawn(db::org_ingestion_tokens::run_splunk_token_reload());
    tokio::task::spawn(db::organization::watch());
    // Before the watcher and the startup load, so neither marks an org gone without the clean-up.
    db::org_status::set_org_gone_hook(openobserve_core::org_cleanup::forget_gone_org);
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::common::org_status::set_blocked_cache(db::org_status::is_blocked);
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::alerts::incident_membership::set_provider(std::sync::Arc::new(
        openobserve_core::alerts::membership_provider::ServerProvider,
    ));
    tokio::task::spawn(db::org_status::watch());
    // KV reads are served from a per-node cache, so every node, routers included, must hear writes.
    tokio::task::spawn(db::kv::watch());
    #[cfg(feature = "enterprise")]
    tokio::spawn(o2_enterprise::enterprise::common::settings::watch());
    retry_with_backoff(
        "load the org status cache",
        ORG_STATUS_LOAD_ATTEMPTS,
        ORG_STATUS_LOAD_FIRST_DELAY,
        ORG_STATUS_LOAD_MAX_DELAY,
        db::org_status::load_from_db,
    )
    .await?;

    #[cfg(feature = "cloud")]
    {
        openobserve_core::org_domain_ownership::init().await;
        tokio::task::spawn(o2_enterprise::enterprise::cloud::billings::watch());
        tokio::task::spawn(openobserve_core::org_domain_ownership::watch());
        init_contract_entitlements().await;
    }

    // check version
    db::metas::version::set()
        .await
        .expect("db version set failed");

    // check tantivy _timestamp update time
    _ = infra::db::tantivy_index::get_ttv_timestamp_updated_at().await;
    // check tantivy secondary index update time
    _ = infra::db::tantivy_index::get_ttv_secondary_index_updated_at().await;
    if let Err(e) = infra::db::trace_time_index::initialize(
        config::get_config().common.trace_time_index_enabled,
    )
    .await
    {
        log::warn!("failed to initialize trace time index coverage marker: {e}");
    }

    // Auth auditing should be done by router also
    #[cfg(feature = "enterprise")]
    if audit::run_publish_job().is_none() {
        log::info!("Audit is disabled, skipping audit publish job");
    };
    #[cfg(feature = "cloud")]
    {
        tokio::task::spawn(self_reporting::cloud_events::flush_cloud_events());
        tokio::task::spawn(o2_enterprise::enterprise::cloud::org_invites::watch());
    }

    #[cfg(feature = "enterprise")]
    {
        openobserve_core::authz::accounting::install_call_observer();
        tokio::task::spawn(db::ofga::watch());
        db::ofga::cache().await.expect("ofga model cache failed");
        o2_openfga::authorizer::authz::init_open_fga().await;
        // RBAC model
        if get_openfga_config().enabled
            && let Err(e) = openobserve_core::ofga::init().await
        {
            log::error!("OFGA init failed: {e}");
        }
        // One-time OpenFGA migrations — dist_lock ensures only one node runs each
        // migration even in multi-node deployments. KV flag prevents re-runs.
        backfill_sys_rca_agent_openfga_tuples().await;
        use o2_openfga::authorizer::roles;
        patch_sre_readonly("sre_readonly_afolder_incidents_v2", |org| async move {
            roles::patch_sre_readonly_role_alerts_incidents(&org).await
        })
        .await;
        patch_sre_readonly("sre_readonly_autobot_reads_v1", |org| async move {
            roles::patch_sre_readonly_role_autobot(&org).await
        })
        .await;
        patch_sre_readonly("sre_readonly_ai_put_v1", |org| async move {
            roles::patch_sre_readonly_role_ai(&org).await
        })
        .await;
    }

    tokio::task::spawn(promql_self_consume::run());

    #[cfg(feature = "enterprise")]
    {
        tokio::task::spawn(async move {
            loop {
                enforce_usage_stream_retention().await;
                tokio::time::sleep(tokio::time::Duration::from_secs(10 * 60)).await;
            }
        });
    }

    // All nodes need org settings watch for consistent cache
    tokio::task::spawn(db::organization::org_settings_watch());

    // Domain management (allow-list + blocklist) is enforced in the auth path —
    // `validate_credentials`, `token_validator` and `process_token`
    // — which runs on ALL node roles, including single-role routers. Initialize and watch its
    // cache BEFORE the router early-return below so a router keeps the blocklist fresh;
    // otherwise its cache would go stale and a newly-blocked user could keep
    // authenticating/ingesting through that router.
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::domain_management::db::cache()
            .await
            .expect("domain management cache failed");
        tokio::task::spawn(o2_enterprise::enterprise::domain_management::db::watch());
    }

    // Routers serve AI usage and organization-management requests, so their
    // quota cache must be populated and kept in sync even though they skip the
    // remaining background jobs below.
    #[cfg(feature = "cloud")]
    {
        openobserve_core::trial_quota::init_from_db().await;
        cloud::start_trial_quota_jobs();
    }

    // Routers serve the inbound /api/slack/* routes, whose audit and lookups need the hooks.
    #[cfg(feature = "enterprise")]
    slack_hooks::register();

    // Every node that checks a holder can start a clock, so each one can send its notice.
    #[cfg(feature = "enterprise")]
    status_page_mail::register();

    // Routers profile themselves too; without an ingester role they need ZO_SELF_PROFILES_URL.
    #[cfg(feature = "cpu-profiling")]
    tokio::task::spawn(openobserve_core::self_profiles::run());

    // A router can run the domain listener, so the certificate store loads before the return below.
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::status_pages::cert_store::spawn_tasks();

    // Any node, routers included, may create a default policy, which rings the app if push is on.
    #[cfg(feature = "enterprise")]
    infra::table::oncall_policies::set_push_gate(o2_enterprise::enterprise::oncall::push::push_on);

    // Any node may cache a session it validated, routers included since they serve MCP, so every
    // node must hear the revocations.
    tokio::task::spawn(db::session::watch());
    // Any node may cache an MCP grant or policy it checked, so every node hears the changes.
    tokio::task::spawn(infra::mcp_oauth::cache::watch());
    // Routers buffer usage and trigger rows too, and write a health row like every node.
    tokio::task::spawn(usage_reporting::run());

    // Router doesn't need to initialize job
    if LOCAL_NODE.is_router() && LOCAL_NODE.is_single_role() {
        return Ok(());
    }

    // Every scheduler node runs the loop; `run` returns unless built-in TLS is on, and only the
    // holder of the database lease works.
    #[cfg(feature = "enterprise")]
    if LOCAL_NODE.is_scheduler() {
        tokio::spawn(o2_enterprise::enterprise::status_pages::domain_manager::run());
    }

    // telemetry run
    if cfg.common.telemetry_enabled && LOCAL_NODE.is_querier() {
        spawn_pausable_job!(
            "telemetry",
            config::get_config().common.telemetry_heartbeat,
            {
                let feature_usage = openobserve_core::feature_usage::daily_counts().await;
                common::meta::telemetry::Telemetry::new()
                    .heart_beat("OpenObserve - heartbeat", feature_usage)
                    .await;
            }
        );
    }

    // Public dashboard reads are counted on the querier that owns the slug.
    if LOCAL_NODE.is_querier() {
        spawn_pausable_job!(
            "public_dashboards_access_flush",
            openobserve_core::public_dashboards::access::FLUSH_INTERVAL_SECS,
            {
                openobserve_core::public_dashboards::access::flush().await;
            }
        );
    }

    // cache short_urls
    tokio::task::spawn(db::short_url::watch());
    db::short_url::cache()
        .await
        .expect("short url cache failed");

    // initialize metadata watcher
    let schema_watcher = schema::create_watcher()?;
    tokio::task::spawn(schema_watcher);
    tokio::task::spawn(db::functions::watch());
    tokio::task::spawn(db::compact::retention::watch());
    tokio::task::spawn(db::metrics::watch_prom_cluster_leader());
    tokio::task::spawn(db::model_pricing::watch());
    #[cfg(feature = "enterprise")]
    openobserve_core::service_identity::display_feed::init();
    #[cfg(feature = "enterprise")]
    tokio::task::spawn(db::service_identity::watch());
    tokio::task::spawn(openobserve_core::prompts::watch_invalidation());
    tokio::task::spawn(db::alerts::templates::watch());
    tokio::task::spawn(db::alerts::destinations::watch());
    tokio::task::spawn(db::alerts::realtime_triggers::watch());
    tokio::task::spawn(db::alerts::alert::watch());
    #[cfg(feature = "enterprise")]
    if get_o2_config().downtimes.enabled {
        tokio::task::spawn(db::downtimes::watch());
    }
    // Single-role routers returned above; the check cache loads after this subscription opens.
    infra::coordinator::synthetics::init().await?;
    // Every node watches: API nodes serve the screens an admin reloads after editing a rotation.
    #[cfg(feature = "enterprise")]
    if get_o2_config().oncall.enabled {
        tokio::task::spawn(infra::coordinator::oncall::watch(|tag, expires_at| {
            // An ack token is single-use, and single-use on one node only is not single-use.
            o2_enterprise::enterprise::oncall::token::mark_spent(tag, expires_at);
        }));
    }
    // On-call destination sends go through the shared notification path.
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::oncall::sender::register_oncall_sender(|n| {
            Box::pin(openobserve_core::alerts::notifications::oncall::notify_destination(n))
        });
        if LOCAL_NODE.is_scheduler() {
            tokio::spawn(
                openobserve_core::alerts::notifications::oncall::log_mail_destination_policies(),
            );
        }
    }
    // Every node: the validator, which reads the token cache, runs wherever HTTP is served.
    #[cfg(feature = "enterprise")]
    if openobserve_core::fleet::enabled() {
        use o2_enterprise::enterprise::fleet::{
            apply_event,
            enrollment::{ENROLLMENT, RECONCILE_INTERVAL_SECS},
            inventory::FLEET_CALLBACKS,
        };
        // Subscribed before the reads below, so an event committed during them still arrives.
        let events = infra::coordinator::fleet::subscribe()
            .await
            .expect("fleet watch failed");
        // A dropped subscription would silently stop revokes, deletes and assignments arriving.
        tokio::task::spawn(async move {
            let mut events = Some(events);
            loop {
                let subscribed = match events.take() {
                    Some(events) => Ok(events),
                    None => infra::coordinator::fleet::subscribe().await,
                };
                let watched = match subscribed {
                    Ok(events) => {
                        infra::coordinator::fleet::run(events, |event| {
                            tokio::spawn(apply_event(event));
                        })
                        .await
                    }
                    Err(e) => Err(e.into()),
                };
                log::error!("[FLEET] fleet watch ended ({watched:?}), re-subscribing");
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            }
        });
        o2_enterprise::enterprise::fleet::audit::set_flush(|| Box::pin(audit::flush()));
        let rw = infra::db::get_orm_client_rw().await;
        ENROLLMENT
            .hydrate_with(rw)
            .await
            .expect("fleet token cache load failed");
        FLEET_CALLBACKS
            .desired()
            .hydrate_with(rw)
            .await
            .expect("fleet desired configurations load failed");
        spawn_pausable_job!("fleet_token_reconcile", RECONCILE_INTERVAL_SECS, {
            ENROLLMENT.reconcile().await;
        });
        spawn_pausable_job!("fleet_desired_reconcile", RECONCILE_INTERVAL_SECS, {
            FLEET_CALLBACKS.reconcile_desired().await;
        });
    }
    // org_settings_watch already started above for all nodes including routers
    // Watch needed on queriers (UI APIs) and on whichever node role is the configured
    // processing node (ingester or compactor) so their local cache stays in sync with
    // coordinator events emitted by the flusher.
    #[cfg(feature = "enterprise")]
    if get_o2_config().service_streams.enabled
        && get_o2_config().service_streams.local_node_needs_cache()
    {
        tokio::task::spawn(async move {
            o2_enterprise::enterprise::service_streams::cache::watch().await
        });
    }

    cache_module_summaries().await;

    if LOCAL_NODE.is_ingester() || LOCAL_NODE.is_querier() || LOCAL_NODE.is_scheduler() {
        tokio::task::spawn(enrichment_data::enrichment_table::runtime::watch(
            openobserve_core::pipeline::db::recompile_enrichment_table_readers,
        ));
    }

    tokio::task::yield_now().await;

    // cache core metadata
    db::schema::cache().await.expect("stream cache failed");
    openobserve_core::functions_cache::cache()
        .await
        .expect("functions cache failed");
    db::compact::retention::cache()
        .await
        .expect("compact delete cache failed");
    db::metrics::cache_prom_cluster_leader()
        .await
        .expect("prom cluster leader cache failed");

    // Queue changes during hydration so the snapshot cannot overwrite newer events.
    let system_settings_watcher = db::system_settings::create_watcher().await?;
    db::system_settings::cache()
        .await
        .expect("system settings cache failed");
    tokio::task::spawn(system_settings_watcher);

    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::common::remote_defaults::spawn_refresher();

    if config::get_config().common.model_pricing_enabled {
        // Warm from committed seed rows even offline or when coordinator notification fails.
        if let Err(e) = openobserve_builtins::model_pricing::load_seed().await {
            log::error!("[model_pricing] loading seed prices failed: {e}");
        }
        db::model_pricing::cache()
            .await
            .expect("model pricing cache failed");

        // Only queriers perform the initial and periodic GitHub sync.
        if LOCAL_NODE.is_querier() {
            tokio::task::spawn(async {
                if let Err(e) =
                    openobserve_builtins::model_pricing::sync_built_in_from_github(false).await
                {
                    log::error!("[model_pricing] initial built-in sync failed: {e}");
                }
            });
            tokio::task::spawn(async {
                let interval = std::time::Duration::from_secs(
                    config::get_config().common.model_pricing_sync_interval_secs,
                );
                loop {
                    tokio::time::sleep(interval).await;
                    if let Err(e) =
                        openobserve_builtins::model_pricing::sync_built_in_from_github(false).await
                    {
                        log::error!("[model_pricing] periodic built-in sync failed: {e}");
                    }
                }
            });
        }
    }

    // ensure system templates exist in database BEFORE caching
    alerts::templates::ensure_system_templates()
        .await
        .expect("system templates initialization failed");

    #[cfg(feature = "enterprise")]
    if let Err(e) = alerts::alert_calibration::backfill_org_configs().await {
        log::error!("[alert_calibration] default config backfill failed: {e}");
    }
    #[cfg(feature = "enterprise")]
    if let Err(e) = openobserve_core::autoobserve::init().await {
        log::error!("[autoobserve] engine start-up failed: {e}");
    }

    // cache alerts (this will include the system templates we just created)
    db::alerts::templates::cache()
        .await
        .expect("alerts templates cache failed");

    db::alerts::destinations::cache()
        .await
        .expect("alerts destinations cache failed");
    db::alerts::realtime_triggers::cache()
        .await
        .expect("alerts realtime triggers cache failed");
    db::alerts::alert::cache()
        .await
        .expect("alerts cache failed");
    #[cfg(feature = "enterprise")]
    if get_o2_config().downtimes.enabled {
        db::downtimes::cache()
            .await
            .expect("downtimes cache failed");
        tokio::task::spawn(reload_downtimes_cache());
        if get_openfga_config().enabled {
            tokio::task::spawn(backfill_downtime_ownership());
        }
        openobserve_synthetics::alerting::register_mute_check(
            openobserve_core::synthetics::downtime_mute_check,
            openobserve_core::synthetics::downtime_may_mute,
        );
    }
    // A run a confirm job kept open can finalize in the reaper or the dispatcher, where no ack
    // sends its alert.
    #[cfg(feature = "enterprise")]
    openobserve_synthetics::job_api::register_run_notifier(
        openobserve_core::synthetics::notify_finalized_run,
    );
    // Warm the cache on queriers (UI APIs) and on whichever node role is the configured
    // processing node so that get_coverage_deficit returns accurate data from startup
    // rather than always returning (0, 0) until files happen to be processed.
    #[cfg(feature = "enterprise")]
    if get_o2_config().service_streams.enabled
        && get_o2_config().service_streams.local_node_needs_cache()
    {
        o2_enterprise::enterprise::service_streams::cache::init_cache()
            .await
            .expect("service discovery cache failed");
    }

    if LOCAL_NODE.is_ingester() || LOCAL_NODE.is_querier() || LOCAL_NODE.is_scheduler() {
        db::session::cache()
            .await
            .expect("user session cache failed");
    }

    // check wal directory
    if LOCAL_NODE.is_ingester() {
        // create wal dir
        if let Err(e) = std::fs::create_dir_all(&cfg.common.data_wal_dir) {
            log::error!("Failed to create wal dir: {e}");
        }
    }

    config_watcher::run();

    // Initialize slot-based admission ledger on querier nodes
    #[cfg(feature = "enterprise")]
    if LOCAL_NODE.is_querier() && get_o2_config().work_group.max_nodes_per_query > 0 {
        admission::init_slot_ledger(cfg.limit.real_cpu_num as f64, cfg.limit.mem_total as f64);
        // Run the TTL sweep at ≤ 1/4 of the reservation TTL so that expired
        // reservations are reaped promptly without spinning.
        let sweep_ms = (get_o2_config().work_group.slot_reserved_ttl_ms / 4).max(100);
        admission::ledger::spawn_ttl_cleanup_task(sweep_ms);
    }

    tokio::task::spawn(async {
        // a flush before the org storage load would write an org's files to the default account
        #[cfg(feature = "enterprise")]
        org_storage::loaded().await;
        files::run().await
    });
    tokio::task::spawn(stats::run());
    tokio::task::spawn(compactor::run());
    tokio::task::spawn(flatten_compactor::run());
    #[cfg(feature = "enterprise")]
    tokio::task::spawn(agent_signals::run());
    #[cfg(feature = "enterprise")]
    tokio::task::spawn(service_signals::run());
    #[cfg(feature = "enterprise")]
    tokio::task::spawn(service_graph::run());
    // No cfg, unlike service_graph above: parts of DBM's read API are
    // enterprise-only, but this rollup works on ordinary database spans and is
    // identical in both builds (design §5/§7).
    tokio::task::spawn(db_monitoring::run());
    #[cfg(feature = "enterprise")]
    tokio::task::spawn(ai_factory::run());
    #[cfg(feature = "enterprise")]
    tokio::task::spawn(incidents::run());
    #[cfg(feature = "enterprise")]
    tokio::task::spawn(incident_links::run());
    // Register enterprise callbacks before durable consumers and scheduler startup.
    // HTTP/background work can land on querier, ingester, or scheduler nodes,
    // so callbacks must be available everywhere before consumers start.
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::llm_evaluations::llm_scores_search::register_schema_initializer(
            |org_id| {
                Box::pin(async move {
                    openobserve_core::self_reporting::llm_scores_schema::ensure_llm_scores_stream_initialized(
                        &org_id,
                    )
                    .await
                })
            },
        );

        o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::register_score_writer(
            |org_id, records| {
                Box::pin(async move {
                    openobserve_core::self_reporting::llm_scores_schema::ensure_llm_scores_stream_initialized(&org_id)
                        .await
                        .map_err(|e| anyhow::anyhow!(e))?;
                    if records.is_empty() {
                        return Ok(());
                    }

                    let req = proto::cluster_rpc::IngestionRequest {
                        org_id: org_id.clone(),
                        stream_name: config::meta::self_reporting::llm_scores::LLM_SCORES_STREAM
                            .to_string(),
                        stream_type: config::meta::stream::StreamType::Logs.to_string(),
                        data: Some(proto::cluster_rpc::IngestionData::from(records)),
                        ingestion_type: Some(proto::cluster_rpc::IngestionType::Json.into()),
                        metadata: None,
                    };

                    match openobserve_core::ingestion::ingestion_service::ingest(req).await {
                        Ok(resp) if resp.status_code == 200 => Ok(()),
                        Ok(resp) => Err(anyhow::anyhow!(
                            "_llm_scores ingestion failed with status {}: {}",
                            resp.status_code,
                            resp.message
                        )),
                        Err(e) => Err(anyhow::anyhow!(e)),
                    }
                })
            },
        );

        o2_enterprise::enterprise::llm_evaluations::experiments::runner::register_execution_record_writer(
            |org_id, records| {
                Box::pin(async move {
                    openobserve_core::self_reporting::llm_experiment_schema::ensure_llm_experiment_stream_initialized(&org_id)
                        .await
                        .map_err(|error| anyhow::anyhow!(error))?;
                    if records.is_empty() {
                        return Ok(());
                    }
                    let req = proto::cluster_rpc::IngestionRequest {
                        org_id: org_id.clone(),
                        stream_name: config::meta::self_reporting::llm_experiments::LLM_EXPERIMENT_STREAM.to_string(),
                        stream_type: config::meta::stream::StreamType::Logs.to_string(),
                        data: Some(proto::cluster_rpc::IngestionData::from(records)),
                        ingestion_type: Some(proto::cluster_rpc::IngestionType::Json.into()),
                        metadata: None,
                    };
                    match openobserve_core::ingestion::ingestion_service::ingest(req).await {
                        Ok(response) if response.status_code == 200 => Ok(()),
                        Ok(response) => Err(anyhow::anyhow!(
                            "_llm_experiment ingestion failed with status {}: {}",
                            response.status_code,
                            response.message
                        )),
                        Err(error) => Err(anyhow::anyhow!(error)),
                    }
                })
            },
        );

        let llm_eval_config =
            &o2_enterprise::enterprise::common::config::get_config().llm_eval_config;
        infra::table::online_eval_jobs::init_completion_window_defaults(
            llm_eval_config.trace_idle_timeout_secs,
            llm_eval_config.trace_max_age_secs,
            llm_eval_config.session_idle_timeout_secs,
            llm_eval_config.session_max_age_secs,
        );

        o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::register_evaluator_trace_exporter(
            |org_id, traces, node_idx| {
                Box::pin(async move {
                    if let Err(e) = openobserve_core::self_reporting::evaluator_schema::ensure_evaluator_stream_initialized(&org_id).await {
                        log::warn!(
                            "[Pipeline]: LLM evaluation node {node_idx} failed to ensure _evaluator stream initialized for {org_id}: {e}"
                        );
                    }
                    openobserve_core::llm_evaluations::evaluator_trace_exporter::EvaluatorTraceExporter::export(
                        &org_id,
                        traces,
                        node_idx,
                    )
                    .await;
                })
            },
        );

        o2_enterprise::enterprise::llm_evaluations::eval_jobs::scheduler::register_search_executor(
            |org_id, stream_type, sql, start_time, end_time, truncate_over_limit| {
                Box::pin(async move {
                    let count_req = Request::new(sql.clone(), start_time, end_time)
                        .with_size(1)
                        .with_track_total_hits(true);
                    let stream_type = config::meta::stream::StreamType::from(stream_type.as_str());
                    let input = SearchInput::internal(
                        config::ider::generate_trace_id(),
                        &org_id,
                        stream_type,
                        count_req,
                    );
                    let count_response = search_service::search(input)
                        .await
                        .map_err(|e| anyhow::anyhow!(e))?;
                    if count_response.is_partial || !count_response.function_error.is_empty() {
                        return Ok(o2_enterprise::enterprise::llm_evaluations::eval_jobs::scheduler::SchedulerSearchResult {
                            total: count_response.total_hits(),
                            is_partial: count_response.is_partial,
                            function_error: count_response.function_error,
                            ..Default::default()
                        });
                    }

                    let total = count_response.total_hits();
                    if total == 0 {
                        return Ok(Default::default());
                    }
                    let max_rows = o2_enterprise::enterprise::llm_evaluations::eval_jobs::scheduler::EVAL_DETECTION_MAX_ROWS;
                    let over_limit = total > max_rows;
                    if over_limit && !truncate_over_limit {
                        // The scheduler splits the window in half rather than
                        // fetching an oversized result set.
                        return Ok(o2_enterprise::enterprise::llm_evaluations::eval_jobs::scheduler::SchedulerSearchResult {
                            total,
                            over_limit: true,
                            ..Default::default()
                        });
                    }
                    // total <= max_rows here; fetch one extra row so a count
                    // that grew after the count query fails closed downstream.
                    let size = (if over_limit { max_rows } else { total + 1 }) as i64;
                    let data_req = Request::new(sql, start_time, end_time).with_size(size);
                    let input = SearchInput::internal(
                        config::ider::generate_trace_id(),
                        &org_id,
                        stream_type,
                        data_req,
                    );
                    search_service::search(input)
                    .await
                    .map(|response| {
                        o2_enterprise::enterprise::llm_evaluations::eval_jobs::scheduler::SchedulerSearchResult {
                            hits: response.hits,
                            total,
                            is_partial: response.is_partial,
                            function_error: response.function_error,
                            over_limit,
                        }
                    })
                    .map_err(|e| anyhow::anyhow!(e))
                })
            },
        );

        o2_enterprise::enterprise::llm_evaluations::eval_jobs::search::register_executor(
            |request, scope| {
                Box::pin(async move {
                    let stream_type =
                        config::meta::stream::StreamType::from(request.stream_type.as_str());
                    let local = scope
                        == o2_enterprise::enterprise::llm_evaluations::eval_jobs::search::SearchScope::LocalCluster;
                    let mut req = Request::new(request.sql, request.start_time, request.end_time)
                        .with_from(request.from as i64)
                        .with_size(request.size as i64)
                        .with_track_total_hits(request.track_total_hits);
                    // `local` is what the super-cluster router reads as "this cluster only".
                    if local {
                        req =
                            req.with_regions(vec!["local".to_string()], vec!["local".to_string()]);
                    }
                    let input = SearchInput::internal(
                        config::ider::generate_trace_id(),
                        &request.org_id,
                        stream_type,
                        req,
                    );
                    let track_total_hits = request.track_total_hits;
                    search_service::search(input)
                    .await
                    .map(|response| {
                        let total = if track_total_hits {
                            response.total_hits()
                        } else {
                            response.total
                        };
                        o2_enterprise::enterprise::llm_evaluations::eval_jobs::search::EvalSearchResponse {
                            hits: response.hits,
                            total,
                            is_partial: response.is_partial,
                            function_error: response.function_error,
                        }
                    })
                    .map_err(|error| anyhow::anyhow!(error))
                })
            },
        );

        o2_enterprise::enterprise::llm_evaluations::eval_jobs::health::register_budget_transition(
            |org_id, job_id, pause_at_spend| {
                Box::pin(async move {
                    openobserve_core::llm_evaluations::eval_jobs::transition_for_budget(
                        &org_id,
                        &job_id,
                        pause_at_spend,
                    )
                    .await
                    .map(|_| ())
                    .map_err(|error| anyhow::anyhow!(error))
                })
            },
        );

        o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::register_experiment_task_runner(
            |pointer| {
                Box::pin(async move {
                    o2_enterprise::enterprise::llm_evaluations::experiments::runner::run_scorer_task(pointer).await
                })
            },
        );

        o2_enterprise::enterprise::llm_evaluations::providers::register_provider_cost_calculator(
            |org_id, model, input_tokens, output_tokens, timestamp| {
                let entries = db::model_pricing::get_org_pricing_entries(org_id);
                let resolved =
                    db::model_pricing::find_pricing_sync_at(&entries, model, Some(timestamp))?;
                let usage = std::collections::HashMap::from([
                    ("input".to_string(), input_tokens),
                    ("output".to_string(), output_tokens),
                ]);
                db::model_pricing::calculate_cost_from_definition(
                    &resolved.definition,
                    &usage,
                    Some(timestamp),
                    &config::meta::model_pricing::PricingContext::default(),
                )
                .cost
                .get("total")
                .copied()
            },
        );

        // Registered here: the enterprise crate can't depend on the transform crate's QuickJS.
        o2_enterprise::enterprise::llm_evaluations::scorers::code::register_code_runner(
            transform::js::run_score_fn,
        );

        o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::start_eval_task_consumers();
        o2_enterprise::enterprise::llm_evaluations::eval_jobs::scheduler::start_eval_scheduler();
        o2_enterprise::enterprise::llm_evaluations::experiments::runner::start();
        o2_enterprise::enterprise::slack::boot().await;

        o2_enterprise::enterprise::anomaly_detection::query_executor::register_query_executor(
            |org_id, sql, start, end, cfg_id, stream_type| {
                Box::pin(async move {
                    openobserve_core::anomaly_detection::execute_anomaly_query(
                        &org_id,
                        &sql,
                        start,
                        end,
                        &cfg_id,
                        &stream_type,
                    )
                    .await
                })
            },
        );

        o2_enterprise::enterprise::anomaly_detection::query_executor::register_anomaly_writer(
            |org_id, records| {
                Box::pin(async move {
                    openobserve_core::anomaly_detection::write_anomalies_to_stream(&org_id, records)
                        .await
                })
            },
        );

        o2_enterprise::enterprise::anomaly_detection::query_executor::register_alert_sender(
            |dest_id, context| {
                Box::pin(async move {
                    openobserve_core::anomaly_detection::send_anomaly_alert(dest_id, context).await
                })
            },
        );

        if get_o2_config().downtimes.enabled {
            o2_enterprise::enterprise::anomaly_detection::query_executor::register_is_muted(
                openobserve_core::anomaly_detection::downtime_is_muted,
            );
        }

        // When training completes, reset the scheduled_jobs trigger to now so
        // detection starts immediately rather than waiting for the next retry cycle.
        o2_enterprise::enterprise::anomaly_detection::query_executor::register_training_complete_notifier(
            |org_id, config_id| {
                Box::pin(async move {
                    use config::{meta::triggers::TriggerModule, utils::time::now_micros};
                    match db::scheduler::get(&org_id, TriggerModule::AnomalyDetection, &config_id).await {
                        Ok(mut trigger) => {
                            trigger.next_run_at = now_micros();
                            trigger.status = db::scheduler::TriggerStatus::Waiting;
                            db::scheduler::update_trigger(trigger, false, "").await
                                .map_err(|e| anyhow::anyhow!(e))
                        }
                        Err(e) => {
                            log::warn!("[anomaly_detection {config_id}] trigger not found after training: {e}");
                            Ok(())
                        }
                    }
                })
            },
        );

        o2_enterprise::enterprise::anomaly_detection::query_executor::register_training_reporter(
            |org_id, anomaly_id, anomaly_name, outcome, message, start_us, end_us| {
                Box::pin(async move {
                    use config::meta::self_reporting::usage::{
                        RunOutcome, TriggerData, TriggerDataType,
                    };
                    // A data-readiness skip carries a reason, which must not read as an error.
                    let (error, success_response) = if outcome == RunOutcome::Error {
                        (message, None)
                    } else {
                        (None, message)
                    };
                    usage_reporting::publish_triggers_usage(TriggerData {
                        _timestamp: start_us,
                        org: org_id,
                        module: TriggerDataType::AnomalyDetectionTraining,
                        key: format!("{anomaly_name}/{anomaly_id}"),
                        next_run_at: 0,
                        is_realtime: false,
                        is_silenced: false,
                        status: outcome,
                        start_time: start_us,
                        end_time: end_us,
                        retries: 0,
                        error,
                        success_response,
                        evaluation_took_in_secs: Some((end_us - start_us) as f64 / 1_000_000.0),
                        ..Default::default()
                    });
                    Ok(())
                })
            },
        );
    }

    // Supervised per tick, not started here: init runs before the job-cluster election resolves.
    #[cfg(feature = "enterprise")]
    if LOCAL_NODE.is_scheduler()
        && !o2_enterprise::enterprise::common::config::get_config()
            .anomaly_detection
            .disabled
    {
        tokio::task::spawn(anomaly_claim_supervisor());
        // Here because create_config does not check the anomaly kill switch itself.
        tokio::task::spawn(red_insights::run());
    }
    #[cfg(feature = "enterprise")]
    if LOCAL_NODE.is_scheduler() {
        tokio::task::spawn(autoobserve_self_alerts::run());
    }
    // Every node that serves writes publishes them, not only the scheduler.
    openobserve_synthetics::service::start_publish_queue();
    if LOCAL_NODE.is_scheduler() {
        // Ungated: synthetics is OSS, and without this an OSS build accepts a
        // check, stores it, and never runs it — the routes would be registered
        // and the workers would not exist.
        //
        // `init` carries its own super-cluster arbitration: in a super cluster
        // it starts the scheduler/dispatcher/reaper only in the cluster holding
        // the job-cluster claim, the same key `scheduler::run` below elects on.
        openobserve_synthetics::init(synthetics_step_pool()).await;
        // The staleness watcher stays enterprise — it reports on private
        // locations, whose agents are the enterprise half.
        #[cfg(feature = "enterprise")]
        if config::get_config().synthetics.enabled {
            // Deliberately NOT behind that gate. It reports on
            // `synthetics_agents`, which never replicates (spec §3) because an
            // agent long-polls exactly one region — so a location's agent rows
            // exist in one region and only that region can tell they went
            // stale. Gating this would leave agents registered outside the job
            // cluster with no liveness reporting at all, including the §9
            // misconfiguration where they are pointed at the wrong region and
            // that is the only signal available. The duplicate-notification
            // hazard the gate would remove does not arise: the agent sets are
            // disjoint per region, so a region without rows short-circuits on
            // `agents.is_empty()` before it can claim or notify.
            tokio::task::spawn(crate::service::synthetics::location_staleness_watcher());
        }
    }
    tokio::task::spawn(metrics::run());
    let _ = promql::run();
    tokio::task::spawn(scheduler::run());
    tokio::task::spawn(infra::cache::file_downloader::run());
    // Note: Service discovery extraction runs automatically during parquet file processing
    // See src/jobs/src/job/files/parquet.rs:queue_services_from_data_file for
    // implementation
    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "service_streams_batch_processor",
        get_o2_config().service_streams.batch_flush_interval_secs,
        {
            o2_enterprise::enterprise::service_streams::batch_processor::run_once().await;
        },
        pause_if: !get_o2_config().service_streams.enabled
    );
    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "gen_ai_agent_registry_batch_processor",
        get_o2_config()
            .gen_ai_agent_registry
            .batch_flush_interval_secs,
        {
            o2_enterprise::enterprise::llm_evaluations::agent_registry::run_once().await;
        }
    );
    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "service_versions_flush",
        o2_enterprise::enterprise::common::config::SERVICE_VERSIONS_BATCH_FLUSH_INTERVAL_SECS,
        {
            // flush_all logs each failed org; the next tick retries it
            let _ = db::service_versions::flush_all().await;
        },
        pause_if: !config::get_config().service_versions.enabled
    );
    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "service_display_rebuild",
        3600,
        {
            openobserve_core::service_identity::display_feed::rebuild_all().await;
        },
        sleep_after
    );
    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "service_streams_cleanup",
        get_o2_config().service_streams.cleanup_interval_mins * 60, // convert minutes to seconds
        {
            use config::metrics;

            let stale_age_us =  get_o2_config().service_streams.stale_threshold_hours as i64 * 3600 * 1_000_000; // convert hours to microseconds

            // Leader election: smallest UUID ingester runs cleanup
            let is_leader = match infra::cluster::get_cached_online_ingester_nodes().await {
                Some(mut nodes) if !nodes.is_empty() => {
                    nodes.sort_by(|a, b| a.uuid.cmp(&b.uuid));
                    nodes[0].uuid == LOCAL_NODE.uuid
                }
                _ => true, // single-node fallback
            };

            if !is_leader {
                continue;
            }

            let orgs = match infra::table::service_streams::list_distinct_orgs().await {
                Ok(orgs) => orgs,
                Err(e) => {
                    log::error!("[service_streams_cleanup] Failed to list orgs: {e}");
                    metrics::SERVICE_STREAMS_CLEANUP_RUNS
                        .with_label_values(&["error"])
                        .inc();
                    continue;
                }
            };

            let cutoff_us = chrono::Utc::now().timestamp_micros() - stale_age_us;

            for org_id in &orgs {
                let start = std::time::Instant::now();
                match infra::table::service_streams::delete_stale(org_id, cutoff_us).await {
                    Ok(evicted) => {
                        let duration = start.elapsed().as_secs_f64();
                        metrics::SERVICE_STREAMS_CLEANUP_DURATION_SECONDS
                            .with_label_values(&[org_id])
                            .observe(duration);
                        metrics::SERVICE_STREAMS_CLEANUP_RUNS
                            .with_label_values(&["success"])
                            .inc();
                        if evicted > 0 {
                            metrics::SERVICE_STREAMS_CLEANUP_ROWS_EVICTED
                                .with_label_values(&[org_id])
                                .inc_by(evicted);
                            log::info!(
                                "[service_streams_cleanup] org={} evicted={} duration={:.3}s",
                                org_id, evicted, duration
                            );
                            // Nothing else announces deletions: flush emits are gated on changed.
                            if let Err(e) =
                                infra::coordinator::service_streams::emit_reload_event(org_id).await
                            {
                                log::error!(
                                    "[service_streams_cleanup] org={org_id} failed to emit reload event: {e}"
                                );
                            }
                        }
                    }
                    Err(e) => {
                        metrics::SERVICE_STREAMS_CLEANUP_RUNS
                            .with_label_values(&["error"])
                            .inc();
                        log::error!("[service_streams_cleanup] org={} error={e}", org_id);
                    }
                }
            }
        },
        pause_if: !get_o2_config().service_streams.enabled
    );
    #[cfg(feature = "enterprise")]
    tokio::task::spawn(pipeline::run());
    pipeline_error_cleanup::run();
    session_cleanup::run();
    // Multi-alert group lifecycle (M-7): retires groups the evaluation path
    // can never retire on its own, because a vanished group produces no
    // observation to act on.
    alert_group_reaper::run();
    alert_lease_sweep::run();
    // Retention for the alert availability ledger (S-16). Not job-cluster
    // gated: retention deletes do not replicate, so every region reaps its own
    // copy or it grows without bound.
    alert_eval_ledger_reaper::run();
    // Not job-cluster gated for the same reason; OSS builds keep every level change.
    #[cfg(feature = "enterprise")]
    alert_transitions_reaper::run();
    query_history_reaper::run();
    public_dashboards_outbox::run();
    ai_actions_reaper::run();
    #[cfg(feature = "enterprise")]
    sso_sweeper::run();
    // Every region, flag on or off: its codes, tokens and grants are region-local.
    #[cfg(feature = "enterprise")]
    mcp_oauth_cleanup::run();
    #[cfg(feature = "enterprise")]
    openobserve_core::mcp_oauth::warn_ignored_basic_auth();
    // Reconciliation is what makes the rolling window actually roll: the
    // ingest pass only ever ADDS, so without this a 7-day SLO's covered_slices
    // climbs past what its window can hold. Also releases expired budget
    // residuals (S-14c).
    slo_maintenance::run();
    // Nothing else notices a lost escalation timer: the thing that would have is the timer.
    #[cfg(feature = "enterprise")]
    oncall_maintenance::run();
    #[cfg(feature = "enterprise")]
    downtimes::run();
    // `_llm_scores` is authoritative for Workbench reviews. Repair the narrow
    // failure window where ingestion succeeded but QueueItem status did not.
    #[cfg(feature = "enterprise")]
    llm_review_reconciliation::run();
    // Replayable SDK requests are retained for 24h; reclaim the lapsed ones.
    llm_idempotency_purge::run();
    // AI chat index rows whose events aged out of the chat-events stream.
    #[cfg(feature = "enterprise")]
    ai_chat_retention::run();
    // RCA runs that stopped writing end as stale.
    #[cfg(feature = "enterprise")]
    rca_run_sweeper::run();
    // Nothing else ends an AutoResolve run whose turn or step went silent.
    #[cfg(feature = "enterprise")]
    autoresolve_sweep::run();
    // Early Experiment deletion marks the head and leaves the removal to this
    // sweep, which retries until the Experiment's own storage is gone.
    #[cfg(feature = "enterprise")]
    llm_experiment_cleanup::run();
    #[cfg(feature = "enterprise")]
    llm_playground_cleanup::run();
    // Signing-key rotation retains the outgoing key only until its bounded
    // grace period ends.
    llm_secret_cleanup::run();
    #[cfg(feature = "enterprise")]
    prompt_webhook_delivery::run();
    #[cfg(feature = "enterprise")]
    if openobserve_core::fleet::enabled() {
        o2_enterprise::enterprise::fleet::opamp::run_sweep();
    }
    #[cfg(feature = "enterprise")]
    fleet_inventory::run();

    if LOCAL_NODE.is_compactor() {
        tokio::task::spawn(file_list_dump::run());
        // Org deletion is data-lifecycle work (object-store + file_list + DB teardown,
        // via the same compact::retention path the compactor already uses), so both
        // the cleanup worker and the grace-period promotion scheduler run on the
        // compactor. Cluster coordination is unchanged: the worker holds a dist-lock
        // to fetch tasks and a per-task CAS guards execution; the promotion sweep uses
        // an atomic status CAS — so multiple compactors remain safe, just less
        // contended. (The org_status cache watch loop stays on every node — see below.)
        tokio::task::spawn(openobserve_core::org_cleanup::run(std::sync::Arc::new(
            CompactionStreamDataCleanup,
        )));
        tokio::task::spawn(openobserve_core::org_cleanup::run_promotion_scheduler());
    }

    // load metrics disk cache
    tokio::task::spawn(promql_service::search::init());

    // start pipeline data retention
    #[cfg(feature = "enterprise")]
    {
        tokio::task::spawn(o2_enterprise::enterprise::pipeline::pipeline_job::run());
        tokio::task::spawn(db::keys::cache::cache());
        tokio::task::spawn(db::keys::watch::watch());
        tokio::task::spawn(org_storage::run());
        tokio::task::spawn(openobserve_org_storage::watch::watch());
    }

    #[cfg(feature = "enterprise")]
    {
        tokio::task::spawn(db::re_pattern::watch_patterns());
        tokio::task::spawn(db::re_pattern::watch_pattern_associations());
        // we do this call here so the pattern manager gets init-ed at the very start instead at
        // first use helpful for stream settings case, where if not already init-ed, it
        // returns empty array for associations because it is a sync fn and cannot init
        // manager itself
        tokio::task::spawn(async move {
            o2_enterprise::enterprise::re_patterns::get_pattern_manager().await
        });
        tokio::task::spawn(db::re_pattern::warn_unenforceable_associations());
    }

    // Initialize the remaining cloud tasks. AI quota state and synchronization
    // are initialized above because single-role routers also serve quota APIs.
    #[cfg(feature = "cloud")]
    {
        // OpenFGA migration
        o2_enterprise::enterprise::cloud::ofga_migrate()
            .await
            .expect("cloud ofga migrations failed");

        use openobserve_core::self_reporting::{ingest_data_retention_usages, search::get_usage};
        o2_enterprise::enterprise::metering::init(
            get_metering_lock,
            get_usage,
            ingest_data_retention_usages,
            send_contract_usage_email,
        )
        .await
        .expect("cloud usage metering job init failed");

        // Initialize AWS Marketplace SQS notification polling
        o2_enterprise::enterprise::aws_marketplace::init()
            .await
            .expect("AWS Marketplace integration init failed");

        // run these cloud jobs only on scheduler nodes
        if LOCAL_NODE.is_scheduler() {
            cloud::start();
        }
    }

    // Shouldn't serve request until initialization finishes
    log::info!("Job initialization complete");

    Ok(())
}

#[cfg(feature = "cloud")]
async fn init_contract_entitlements() {
    use o2_enterprise::enterprise::cloud::contracts::entitlements;
    // usage blocks share the watch and reloads, so they run without gating too
    if entitlements::cache_active() {
        tokio::task::spawn(entitlements::watch());
        entitlements::reload_all().await;
        tokio::task::spawn(entitlements::reload_periodically());
    }
}

/// Sends the contract usage emails o2-enterprise builds; wording and recipients come from there.
#[cfg(feature = "cloud")]
async fn send_contract_usage_email(
    subject: String,
    recipients: Vec<String>,
    text: String,
    html: String,
) -> Result<(), anyhow::Error> {
    let email = config::meta::destinations::Email { recipients };
    alerts::alert::send_email_notification(&subject, &email, Some(text), html).await?;
    Ok(())
}

/// Called after the single-role router return: a router proxies API calls and reads none of these.
async fn cache_module_summaries() {
    // Ingesters, queriers and schedulers also compile pipelines from its events.
    openobserve_core::pipeline::db::cache_refs_and_watch()
        .await
        .expect("pipeline refs cache failed");
    db::dashboards::cache()
        .await
        .expect("dashboards cache failed");
    infra::table::alert_composites::cache::init()
        .await
        .expect("composite alerts cache failed");
    infra::table::anomaly_detection::config::cache::init()
        .await
        .expect("anomaly detection config cache failed");
    infra::table::folders::cache::init()
        .await
        .expect("folders cache failed");
}

/// Follows the `scheduler::run` election, never holds one; a failed read fails CLOSED.
#[cfg(feature = "enterprise")]
async fn anomaly_holds_job_cluster_claim() -> bool {
    use o2_enterprise::enterprise::super_cluster::kv;

    if !get_o2_config().super_cluster.enabled {
        return true;
    }

    let claim = match kv::scheduler::get_job_cluster().await {
        Ok(name) => name,
        Err(e) => {
            log::error!("[ANOMALY] could not read the job cluster, not running here: {e}");
            return false;
        }
    };
    let local = config::get_cluster_name();
    if claim.is_empty() {
        log::debug!("[ANOMALY] no cluster holds the job-cluster claim yet — not running here");
        return false;
    }
    if claim == local {
        return true;
    }

    let live = match kv::cluster::list_by_role_group(None).await {
        Ok(clusters) => clusters.into_iter().map(|c| c.name).collect::<Vec<_>>(),
        Err(e) => {
            log::error!("[ANOMALY] could not list clusters, not running here: {e}");
            return false;
        }
    };
    // A departed claimant leaves a TTL-less key behind; deferring to it forever would
    // mean no region ever trains again.
    let held_elsewhere = kv::scheduler::claim_is_held_elsewhere(&claim, &local, &live);
    if held_elsewhere {
        log::debug!("[ANOMALY] job cluster is {claim} — anomaly detection not running here");
    }
    !held_elsewhere
}

/// Re-checks the claim every tick so ownership arrives or leaves without a restart.
#[cfg(feature = "enterprise")]
async fn anomaly_claim_supervisor() {
    use o2_enterprise::enterprise::anomaly_detection::scheduler;

    let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
    loop {
        ticker.tick().await;
        let holds_claim = anomaly_holds_job_cluster_claim().await;
        match anomaly_claim_transition(holds_claim, scheduler::is_running().await) {
            AnomalyClaimTransition::Start => {
                // Idempotent: re-creates missing detection triggers on every ownership gain.
                openobserve_core::anomaly_detection::recover_detection_triggers_on_startup().await;
                if let Err(e) = scheduler::start_scheduler().await {
                    log::error!("Failed to start anomaly detection scheduler: {e}");
                }
            }
            AnomalyClaimTransition::Stop => {
                if let Err(e) = scheduler::stop_scheduler().await {
                    log::error!("Failed to stop anomaly detection scheduler: {e}");
                }
            }
            AnomalyClaimTransition::Hold => {}
        }
    }
}

/// Fail-closed handover rule: run exactly while the claim is provably held here.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn anomaly_claim_transition(holds_claim: bool, running: bool) -> AnomalyClaimTransition {
    match (holds_claim, running) {
        (true, false) => AnomalyClaimTransition::Start,
        (false, true) => AnomalyClaimTransition::Stop,
        _ => AnomalyClaimTransition::Hold,
    }
}

/// Additional jobs that init processes should be deferred until the gRPC service
/// starts in the main thread
pub async fn init_deferred() -> Result<(), anyhow::Error> {
    #[cfg(feature = "enterprise")]
    {
        o2_enterprise::enterprise::license::start_license_check(
            openobserve_core::self_reporting::search::get_usage,
            get_nats_lock,
            openobserve_core::self_reporting::search::get_license_usage_data_from_node,
            LOCAL_NODE.is_router() || LOCAL_NODE.is_single_role(),
        )
        .await;
        tokio::task::spawn(db::license::watch());
        tokio::task::spawn(db::license::watch_usage());
    }

    if !LOCAL_NODE.is_ingester() && !LOCAL_NODE.is_querier() && !LOCAL_NODE.is_scheduler() {
        return Ok(());
    }

    // Clean up old JSON format enrichment tables before caching (one-time check at startup)
    config::utils::enrichment_local_cache::cleanup_old_json_format()
        .await
        .expect("Failed to clean up old JSON format enrichment tables");

    enrichment_data::enrichment_table::cache::cache_enrichment_tables()
        .await
        .expect("EnrichmentTables cache failed");
    // pipelines can potentially depend on enrichment tables, so cached afterwards
    openobserve_core::pipeline::db::cache(wait_for_initialization)
        .await
        .expect("Pipeline cache failed");

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::{AnomalyClaimTransition, Duration, anomaly_claim_transition, retry_with_backoff};

    const TICK: Duration = Duration::from_millis(1);

    #[tokio::test]
    async fn test_org_status_load_retries_until_it_succeeds() {
        let calls = AtomicU32::new(0);
        let loaded = retry_with_backoff("load", 8, TICK, TICK, || async {
            match calls.fetch_add(1, Ordering::SeqCst) {
                0 | 1 => Err(anyhow::anyhow!("db down")),
                _ => Ok(()),
            }
        })
        .await;
        assert!(loaded.is_ok());
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn test_org_status_load_fails_after_its_last_attempt() {
        let calls = AtomicU32::new(0);
        let loaded: Result<(), _> = retry_with_backoff("load", 4, TICK, TICK, || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Err(anyhow::anyhow!("db down"))
        })
        .await;
        assert!(loaded.unwrap_err().to_string().contains("failed to load"));
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }

    /// A claim resolving after init grants scheduling on the next tick, with no restart.
    #[test]
    fn a_claim_appearing_later_starts_scheduling_without_reinit() {
        assert_eq!(
            anomaly_claim_transition(true, false),
            AnomalyClaimTransition::Start
        );
    }

    /// A migrated (or unreadable) claim stands the former owner down within one tick.
    #[test]
    fn a_claim_moving_away_stops_scheduling_within_one_tick() {
        assert_eq!(
            anomaly_claim_transition(false, true),
            AnomalyClaimTransition::Stop
        );
    }

    #[test]
    fn slack_hooks_register_before_the_router_return_and_boot_after_it() {
        let source = include_str!("mod.rs");
        let init = source
            .split("pub async fn init()")
            .nth(1)
            .and_then(|rest| rest.split("mod tests {").next())
            .expect("init() body");
        let at = |needle: &str| {
            init.find(needle)
                .unwrap_or_else(|| panic!("`{needle}` not found in init()"))
        };
        let register = at("slack_hooks::register();");
        let router_return = at("if LOCAL_NODE.is_router() && LOCAL_NODE.is_single_role()");
        let boot = at("slack::boot().await;");
        assert!(
            register < router_return,
            "routers serve /api/slack/* and must have the hooks"
        );
        assert!(
            router_return < boot,
            "Slack tasks start only on the roles that ran them before"
        );
    }

    #[test]
    fn mail_ready_is_published_before_the_sso_email_probe_starts() {
        let source = include_str!("mod.rs");
        let init = source
            .split("pub async fn init()")
            .nth(1)
            .and_then(|rest| rest.split("mod tests {").next())
            .expect("init() body");
        let start = init
            .find("openobserve_core::platform_secrets::start();")
            .expect("init() must start the platform secrets");
        let probe = init
            .find("load_sso_bindings().await?;")
            .expect("init() must load the SSO bindings, which spawn the email probe");
        assert!(
            start < probe,
            "the probe reads MAIL_READY, so a ref password would log codes as unavailable"
        );
    }

    #[test]
    fn the_proof_loss_mail_is_registered_before_the_router_return() {
        let source = include_str!("mod.rs");
        let init = source
            .split("pub async fn init()")
            .nth(1)
            .and_then(|rest| rest.split("mod tests {").next())
            .expect("init() body");
        let register = init
            .find("status_page_mail::register();")
            .expect("init() must register the proof-loss mail");
        let router_return = init
            .find("if LOCAL_NODE.is_router() && LOCAL_NODE.is_single_role()")
            .expect("router return in init()");
        assert!(
            register < router_return,
            "routers serve Verify now and the epoch re-check, which check holders too"
        );
    }

    #[test]
    fn kv_watch_is_spawned_before_the_router_return() {
        let source = include_str!("mod.rs");
        let init = source
            .split("pub async fn init()")
            .nth(1)
            .and_then(|rest| rest.split("mod tests {").next())
            .expect("init() body");
        let kv_watch = init
            .find("tokio::task::spawn(db::kv::watch());")
            .expect("init() must spawn db::kv::watch() or other nodes keep stale KV values");
        let router_return = init
            .find("if LOCAL_NODE.is_router() && LOCAL_NODE.is_single_role()")
            .expect("router return in init()");
        assert!(
            kv_watch < router_return,
            "routers serve the PKCE login callback, which reads the KV cache"
        );
    }

    #[test]
    fn revocation_watches_are_spawned_before_the_router_return() {
        let source = include_str!("mod.rs");
        let init = source
            .split("pub async fn init()")
            .nth(1)
            .and_then(|rest| rest.split("mod tests {").next())
            .expect("init() body");
        let router_return = init
            .find("if LOCAL_NODE.is_router() && LOCAL_NODE.is_single_role()")
            .expect("router return in init()");
        for watch in [
            "tokio::task::spawn(db::session::watch());",
            "tokio::task::spawn(infra::mcp_oauth::cache::watch());",
        ] {
            let at = init.find(watch).expect(watch);
            assert!(
                at < router_return,
                "routers serve /api/{{org}}/mcp and cache what it authenticates: {watch}"
            );
        }
    }

    #[test]
    fn self_profiles_are_spawned_before_the_router_return() {
        let source = include_str!("mod.rs");
        let init = source
            .split("pub async fn init()")
            .nth(1)
            .and_then(|rest| rest.split("mod tests {").next())
            .expect("init() body");
        let self_profiles = init
            .find("tokio::task::spawn(openobserve_core::self_profiles::run());")
            .expect("init() must spawn self_profiles::run()");
        let router_return = init
            .find("if LOCAL_NODE.is_router() && LOCAL_NODE.is_single_role()")
            .expect("router return in init()");
        assert!(
            self_profiles < router_return,
            "single-role routers must run the self-profiles loop"
        );
    }

    #[test]
    fn the_certificate_store_is_spawned_before_the_router_return() {
        let source = include_str!("mod.rs");
        let init = source
            .split("pub async fn init()")
            .nth(1)
            .and_then(|rest| rest.split("mod tests {").next())
            .expect("init() body");
        let store = init
            .find("status_pages::cert_store::spawn_tasks();")
            .expect("init() must call cert_store::spawn_tasks()");
        let router_return = init
            .find("if LOCAL_NODE.is_router() && LOCAL_NODE.is_single_role()")
            .expect("router return in init()");
        assert!(
            store < router_return,
            "single-role routers serve custom domains and need the store"
        );
    }

    #[test]
    fn the_domain_manager_is_spawned_on_scheduler_nodes_after_the_router_return() {
        let source = include_str!("mod.rs");
        let init = source
            .split("pub async fn init()")
            .nth(1)
            .and_then(|rest| rest.split("mod tests {").next())
            .expect("init() body");
        let manager = init
            .find("status_pages::domain_manager::run()")
            .expect("init() must spawn domain_manager::run()");
        let router_return = init
            .find("if LOCAL_NODE.is_router() && LOCAL_NODE.is_single_role()")
            .expect("router return in init()");
        assert!(router_return < manager, "routers do not run the manager");
        let guard = init[..manager]
            .rfind("if LOCAL_NODE.is_scheduler()")
            .expect("a scheduler guard before the spawn");
        assert!(manager - guard < 200, "the spawn sits under the guard");
    }

    #[test]
    fn steady_states_hold() {
        assert_eq!(
            anomaly_claim_transition(true, true),
            AnomalyClaimTransition::Hold
        );
        assert_eq!(
            anomaly_claim_transition(false, false),
            AnomalyClaimTransition::Hold
        );
    }
}
