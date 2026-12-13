// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use config::{cluster::LOCAL_NODE, spawn_pausable_job};
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;

pub async fn run() -> Result<(), anyhow::Error> {
    #[cfg(feature = "enterprise")]
    {
        // Only scheduler nodes run the service graph job.
        // (Ingester/querier/compactor/router nodes exit here.)
        if !LOCAL_NODE.is_scheduler() {
            log::info!(
                "[SERVICE_GRAPH::JOB] Service graph rollup disabled on non-scheduler node (role: {:?})",
                LOCAL_NODE.role
            );
            return Ok(());
        }

        if !get_o2_config().service_graph.enabled {
            log::info!(
                "[SERVICE_GRAPH::JOB] Service graph rollup disabled by O2_SERVICE_GRAPH_ENABLED"
            );
            return Ok(());
        }

        log::info!("[SERVICE_GRAPH::JOB] Service graph rollup is enabled");

        spawn_pausable_job!(
            "service_graph_v4",
            get_o2_config().service_graph.interval_secs,
            {
                use openobserve_core::traces::service_graph::v4;
                if is_job_cluster().await {
                    v4::run_tick(v4::Settings::from_config()).await;
                }
            }
        );
    }

    #[cfg(not(feature = "enterprise"))]
    {
        log::debug!("[SERVICE_GRAPH::JOB] Service graph is an enterprise feature");
    }

    Ok(())
}

/// Every region's rollup searches all regions, so only the one holding the scheduler claim rolls;
/// a failed claim read skips the tick.
#[cfg(feature = "enterprise")]
async fn is_job_cluster() -> bool {
    use o2_enterprise::enterprise::super_cluster::kv;

    let enabled = get_o2_config().super_cluster.enabled;
    let job_cluster = if enabled {
        match kv::scheduler::get_job_cluster().await {
            Ok(name) => name,
            Err(e) => {
                log::error!(
                    "[SERVICE_GRAPH::JOB] could not read the job cluster, skipping tick: {e}"
                );
                return false;
            }
        }
    } else {
        String::new()
    };
    super::ai_factory::may_roll(enabled, &job_cluster, &config::get_cluster_name())
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use super::{super::ai_factory::may_roll, *};

    #[tokio::test]
    async fn a_cluster_outside_a_super_cluster_always_rolls() {
        assert!(!get_o2_config().super_cluster.enabled);
        assert!(is_job_cluster().await);
    }

    #[test]
    fn only_the_region_holding_the_scheduler_claim_rolls() {
        assert!(may_roll(true, "region-a", "region-a"));
        assert!(!may_roll(true, "region-a", "region-b"));
        assert!(!may_roll(true, "", "region-b"));
    }
}
