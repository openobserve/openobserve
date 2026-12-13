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

//! Links incidents opened in the last hour to the incidents on services one call away.

use config::{cluster::LOCAL_NODE, spawn_pausable_job};
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;

const LINK_INTERVAL_SECS: u64 = 300;

pub async fn run() -> Result<(), anyhow::Error> {
    if !LOCAL_NODE.is_scheduler() {
        log::info!(
            "[INCIDENT_LINKS::JOB] disabled on non-scheduler node (role: {:?})",
            LOCAL_NODE.role
        );
        return Ok(());
    }
    let config = get_o2_config();
    if !config.incidents.enabled || !config.service_graph.enabled {
        log::info!("[INCIDENT_LINKS::JOB] disabled: incidents or the service graph are off");
        return Ok(());
    }
    spawn_pausable_job!("incident_links", LINK_INTERVAL_SECS, {
        if let Err(e) = openobserve_core::alerts::incident_links::run_links(is_job_cluster).await {
            log::error!("[INCIDENT_LINKS::JOB] pass failed: {e}");
        }
    });
    Ok(())
}

/// The org locks are regional, so only the region holding the scheduler claim links; a failed
/// claim read skips the pass.
async fn is_job_cluster() -> bool {
    use o2_enterprise::enterprise::super_cluster::kv;

    let enabled = get_o2_config().super_cluster.enabled;
    let job_cluster = if enabled {
        match kv::scheduler::get_job_cluster().await {
            Ok(name) => name,
            Err(e) => {
                log::error!("[INCIDENT_LINKS::JOB] could not read the job cluster, skipping: {e}");
                return false;
            }
        }
    } else {
        String::new()
    };
    super::ai_factory::may_roll(enabled, &job_cluster, &config::get_cluster_name())
}
