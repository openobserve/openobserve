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

use config::{cluster::LOCAL_NODE, get_config, spawn_pausable_job};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;

use crate::service;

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
        let local_cluster_name = config::get_cluster_name();
        let exist_cluster_name =
            o2_enterprise::enterprise::super_cluster::kv::scheduler::get_job_cluster().await?;
        if !exist_cluster_name.is_empty() && exist_cluster_name != local_cluster_name {
            let clusters =
                o2_enterprise::enterprise::super_cluster::kv::cluster::list_by_role_group(None)
                    .await?;
            if clusters.iter().any(|c| c.name == exist_cluster_name) {
                log::info!("[SCHEDULER] is running in cluster: {exist_cluster_name}");
                run_region_local();
                return Ok(());
            }
        }
        // register to super cluster
        o2_enterprise::enterprise::super_cluster::kv::scheduler::register_job_cluster(
            &local_cluster_name,
        )
        .await?;
    }

    tokio::task::spawn(run_schedule_jobs());
    tokio::task::spawn(super::release_check::run());
    spawn_pausable_job!(
        "scheduler_watch_timeout",
        get_config().limit.scheduler_watch_interval,
        {
            if let Err(e) = infra::scheduler::watch_timeout().await {
                log::error!("[SCHEDULER] watch timeout jobs error: {e}");
            }
        }
    );
    #[cfg(feature = "enterprise")]
    for i in 0..cfg.limit.search_job_workers {
        spawn_pausable_job!(
            format!("search_job_worker_{}", i),
            get_config().limit.search_job_scheduler_interval,
            {
                if let Err(e) = search_service::search_jobs::run(i).await {
                    log::error!("[SEARCH JOB {i}] run search jobs error: {e}");
                }
            }
        );
    }
    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "search_job_check_running",
        get_config().limit.search_job_run_timeout,
        {
            log::debug!("[SEARCH JOB] Running check on running jobs");
            let now = config::utils::time::now_micros();
            let updated_at = now - (get_config().limit.search_job_run_timeout as i64 * 1_000_000);
            if let Err(e) = db::search_job::search_jobs::check_running_jobs(updated_at).await {
                log::error!("[SEARCH JOB] Error checking running jobs: {e}");
            }
        }
    );

    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "search_job_delete_by_retention",
        get_config().limit.search_job_retention * 24 * 60 * 60,
        {
            log::debug!("[SEARCH JOB] Running delete jobs by retention");
            let retention_seconds = get_config().limit.search_job_retention * 24 * 60 * 60;
            let now = config::utils::time::now_micros();
            let updated_at = now - (retention_seconds as i64 * 1_000_000);
            if let Err(e) = db::search_job::search_jobs::delete_jobs(updated_at).await {
                log::error!("[SEARCH JOB] Error deleting jobs: {e}");
            }
        }
    );
    #[cfg(feature = "enterprise")]
    spawn_pausable_job!(
        "search_job_delete",
        get_config().limit.search_job_delete_interval,
        {
            log::debug!("[SEARCH JOB] Running delete jobs");
            if let Err(e) = search_service::search_jobs::delete_jobs().await {
                log::error!("[SEARCH JOB] run delete jobs error: {e}");
            }
        }
    );

    Ok(())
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
