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

#[cfg(feature = "enterprise")]
use std::time::Duration;

use config::{cluster::LOCAL_NODE, get_config, spawn_pausable_job};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;

use crate::service::{self, alerts::scheduler::global_lanes_active};

#[cfg(feature = "enterprise")]
const TAKEOVER_POLL: Duration = Duration::from_secs(5);

pub async fn run() -> Result<(), anyhow::Error> {
    if !LOCAL_NODE.is_scheduler() {
        return Ok(());
    }

    let cfg = get_config();
    if cfg.report_server.enable_report_server {
        log::info!(
            "Spawning embedded report server {}",
            cfg.report_server.enable_report_server
        );
        tokio::task::spawn(async move {
            if let Err(e) = report_server::spawn_server().await {
                log::error!("report server failed to spawn {e}");
            }
        });
    }

    // check super cluster
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        // The claim lives on the shared bus; nothing below may start before it is read.
        let mut retry = infra::db::nats::JetStreamRetry::new("[SCHEDULER] super cluster election");
        let holder = loop {
            if config::cluster::is_offline() {
                return Ok(());
            }
            match elect_job_cluster().await {
                Ok(holder) => {
                    retry.succeeded();
                    break holder;
                }
                Err(e) => retry.failed(&e).await,
            }
        };
        if let Some(holder) = holder {
            o2_enterprise::enterprise::super_cluster::scheduler_owner::remember_claim(&holder);
            run_region_local();
            tokio::task::spawn(supervise_takeover());
            return Ok(());
        }
        tokio::task::spawn(async {
            wait_for_takeover_hand_back().await;
            service::alerts::scheduler::set_global_lanes_active(true);
            spawn_global_lanes(false);
        });
        return Ok(());
    }

    service::alerts::scheduler::set_global_lanes_active(true);
    spawn_global_lanes(false);
    Ok(())
}

/// Spawns the lanes only one site runs; each skips its tick while `global_lanes_active` is false.
fn spawn_global_lanes(takeover: bool) {
    if takeover {
        tokio::task::spawn(service::alerts::scheduler::run_takeover());
    } else {
        tokio::task::spawn(run_schedule_jobs());
    }
    spawn_pausable_job!(
        "scheduler_watch_timeout",
        get_config().limit.scheduler_watch_interval,
        {
            // pause_if is read before the sleep, so a hand-back during it must still skip this run.
            if global_lanes_active()
                && let Err(e) = infra::scheduler::watch_timeout().await
            {
                log::error!("[SCHEDULER] watch timeout jobs error: {e}");
            }
        },
        pause_if: get_config().limit.scheduler_watch_interval <= 0 || !global_lanes_active()
    );
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        use o2_enterprise::enterprise::super_cluster::health::state::NOT_REPORTING_AFTER;
        spawn_pausable_job!(
            "alerts_paused_heal",
            NOT_REPORTING_AFTER.as_secs() as i64,
            {
                // Ungated: a site that handed a takeover back still heals its own row.
                service::alerts::scheduler::paused_notice::mark_healed().await;
            }
        );
    }
    #[cfg(feature = "enterprise")]
    for i in 0..get_config().limit.search_job_workers {
        spawn_pausable_job!(
            format!("search_job_worker_{}", i),
            get_config().limit.search_job_scheduler_interval,
            {
                if global_lanes_active()
                    && let Err(e) = search_service::search_jobs::run(i).await
                {
                    log::error!("[SEARCH JOB {i}] run search jobs error: {e}");
                }
            },
            pause_if: get_config().limit.search_job_scheduler_interval <= 0
                || !global_lanes_active()
        );
    }
    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "search_job_check_running",
        get_config().limit.search_job_run_timeout,
        {
            if global_lanes_active() {
                log::debug!("[SEARCH JOB] Running check on running jobs");
                let now = config::utils::time::now_micros();
                let updated_at = now - (get_config().limit.search_job_run_timeout as i64 * 1_000_000);
                if let Err(e) = db::search_job::search_jobs::check_running_jobs(updated_at).await {
                    log::error!("[SEARCH JOB] Error checking running jobs: {e}");
                }
            }
        },
        pause_if: get_config().limit.search_job_run_timeout <= 0 || !global_lanes_active()
    );

    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "search_job_delete_by_retention",
        get_config().limit.search_job_retention * 24 * 60 * 60,
        {
            if global_lanes_active() {
                log::debug!("[SEARCH JOB] Running delete jobs by retention");
                let retention_seconds = get_config().limit.search_job_retention * 24 * 60 * 60;
                let now = config::utils::time::now_micros();
                let updated_at = now - (retention_seconds as i64 * 1_000_000);
                if let Err(e) = db::search_job::search_jobs::delete_jobs(updated_at).await {
                    log::error!("[SEARCH JOB] Error deleting jobs: {e}");
                }
            }
        },
        pause_if: get_config().limit.search_job_retention <= 0 || !global_lanes_active()
    );
    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "search_job_delete",
        get_config().limit.search_job_delete_interval,
        {
            if global_lanes_active() {
                log::debug!("[SEARCH JOB] Running delete jobs");
                if let Err(e) = search_service::search_jobs::delete_jobs().await {
                    log::error!("[SEARCH JOB] run delete jobs error: {e}");
                }
            }
        },
        pause_if: get_config().limit.search_job_delete_interval <= 0 || !global_lanes_active()
    );
}

/// Runs the schedule jobs
async fn run_schedule_jobs() -> Result<(), anyhow::Error> {
    if let Err(error) = infra::scheduler::delete(
        config::META_ORG_ID,
        config::meta::triggers::TriggerModule::QueryRecommendations,
        "QueryRecommendations",
    )
    .await
    {
        log::warn!("[SCHEDULER] Could not remove the retired query recommendations job: {error}");
    }
    service::alerts::scheduler::run().await
}

/// The live cluster holding the claim elsewhere, or None once this site holds it; Err = unreadable.
#[cfg(feature = "enterprise")]
async fn elect_job_cluster() -> Result<Option<String>, anyhow::Error> {
    use o2_enterprise::enterprise::super_cluster::kv;

    let local_cluster_name = config::get_cluster_name();
    let exist_cluster_name = kv::scheduler::get_job_cluster().await?;
    if !exist_cluster_name.is_empty() && exist_cluster_name != local_cluster_name {
        let clusters = kv::cluster::list_by_role_group(None).await?;
        if clusters.iter().any(|c| c.name == exist_cluster_name) {
            log::info!("[SCHEDULER] is running in cluster: {exist_cluster_name}");
            return Ok(Some(exist_cluster_name));
        }
    }
    kv::scheduler::register_job_cluster(&local_cluster_name).await?;
    log::info!("[SCHEDULER] registered to run in cluster: {local_cluster_name}");
    Ok(None)
}

/// The elected region runs every global lane; this one still claims its own AutoObserve row.
#[cfg(feature = "enterprise")]
fn run_region_local() {
    if !o2_enterprise::enterprise::autoobserve::is_enabled() {
        return;
    }
    tokio::task::spawn(service::alerts::scheduler::run_region_local());
    spawn_pausable_job!(
        "scheduler_watch_timeout_autoobserve",
        get_config().limit.scheduler_watch_interval,
        {
            let module = config::meta::triggers::TriggerModule::AutoObserve;
            if let Err(e) = infra::scheduler::watch_timeout_module(module).await {
                log::error!("[SCHEDULER] watch AutoObserve timeout jobs error: {e}");
            }
        }
    );
}

/// Starts nothing while another site's beats say it runs a takeover, so the two never overlap.
#[cfg(feature = "enterprise")]
async fn wait_for_takeover_hand_back() {
    use o2_enterprise::enterprise::super_cluster::{health::guard::ViewSnapshot, scheduler_owner};

    let mut logged = false;
    loop {
        if !ViewSnapshot::read().starting() {
            if !scheduler_owner::takeover_heard() {
                return;
            }
            if !logged {
                logged = true;
                log::info!(
                    "[SCHEDULER] waiting for the takeover site to hand back before starting scheduling"
                );
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// Runs the global lanes here while the claimed site is not reporting; the claim is never written.
#[cfg(feature = "enterprise")]
async fn supervise_takeover() {
    use o2_enterprise::enterprise::super_cluster::scheduler_owner;

    let mut running = false;
    let mut spawned = false;
    let mut tick = tokio::time::interval(TAKEOVER_POLL);
    loop {
        tick.tick().await;
        if config::cluster::is_offline() {
            return;
        }
        let runs = scheduler_owner::runs_global_lanes(running).await;
        if runs == running {
            continue;
        }
        running = runs;
        service::alerts::scheduler::set_global_lanes_active(runs);
        // Carried in this site's beats; a returning holder waits until it reads false.
        scheduler_owner::set_takeover_running(runs);
        let holder = site_name(&scheduler_owner::last_claim().unwrap_or_default());
        if !runs {
            log::info!("[SCHEDULER] scheduling handed back to {holder}");
            continue;
        }
        let local = site_name(&config::get_cluster_name());
        log::info!("[SCHEDULER] site {local} takes over scheduling: {holder} is not reporting");
        if !spawned {
            spawned = true;
            spawn_global_lanes(true);
        }
    }
}

/// `region/cluster` for a cluster name, from the health view; the local site is not listed there.
#[cfg(feature = "enterprise")]
fn site_name(cluster: &str) -> String {
    use o2_enterprise::enterprise::super_cluster::health;

    let region = if cluster == config::get_cluster_name() {
        Some(get_o2_config().super_cluster.region.clone())
    } else {
        health::site_states()
            .into_iter()
            .find(|(site, ..)| site.cluster == cluster)
            .map(|(site, ..)| site.region)
    };
    format!("{}/{cluster}", region.unwrap_or_default())
}
