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

//! AI Factory rollup job: job records, minute rows and hourly rows for every org with a GPU fleet.

use config::{cluster::LOCAL_NODE, spawn_pausable_job};

const ROLLUP_INTERVAL_SECS: u64 = 300;

// A per-org dist_lock serialises each org's rollup within a region, but that lock is regional, so
// in a super cluster only the elected job cluster rolls; the offset compare-and-set guards the
// rest.
pub async fn run() -> Result<(), anyhow::Error> {
    if !LOCAL_NODE.is_scheduler() {
        log::info!(
            "[AI_FACTORY::JOB] rollup disabled on non-scheduler node (role: {:?})",
            LOCAL_NODE.role
        );
        return Ok(());
    }
    spawn_pausable_job!("ai_factory_rollup", ROLLUP_INTERVAL_SECS, {
        #[cfg(feature = "enterprise")]
        if !is_job_cluster().await {
            continue;
        }
        if let Err(e) = openobserve_core::ai_factory::run_rollups().await {
            log::error!("[AI_FACTORY::JOB] rollup failed: {e}");
        }
    });
    Ok(())
}

/// Whether this cluster may roll up: super cluster off, or it holds the scheduler claim, or the
/// claim is empty or held by a departed cluster. A failed KV read skips the pass.
#[cfg(feature = "enterprise")]
async fn is_job_cluster() -> bool {
    use o2_enterprise::enterprise::{
        common::config::get_config as get_o2_config, super_cluster::kv,
    };

    if !get_o2_config().super_cluster.enabled {
        return true;
    }
    let job_cluster = match kv::scheduler::get_job_cluster().await {
        Ok(name) => name,
        Err(e) => {
            log::error!("[AI_FACTORY::JOB] could not read the job cluster, skipping pass: {e}");
            return false;
        }
    };
    let local = config::get_cluster_name();
    if job_cluster.is_empty() || job_cluster == local {
        return true;
    }
    let live = match kv::cluster::list_by_role_group(None).await {
        Ok(clusters) => clusters.into_iter().map(|c| c.name).collect::<Vec<_>>(),
        Err(e) => {
            log::error!("[AI_FACTORY::JOB] could not list clusters, skipping pass: {e}");
            return false;
        }
    };
    let run = !kv::scheduler::claim_is_held_elsewhere(&job_cluster, &local, &live);
    if !run {
        log::debug!("[AI_FACTORY::JOB] job cluster is {job_cluster}, skipping this pass");
    }
    run
}
