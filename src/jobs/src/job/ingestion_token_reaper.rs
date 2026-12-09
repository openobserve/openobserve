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

//! Removes for good the ingestion tokens deleted longer ago than they can be restored.

use config::{cluster::LOCAL_NODE, spawn_pausable_job, utils::time::now_micros};

const SWEEP_INTERVAL_SECS: i64 = 3600;

/// Every scheduler node of the job cluster sweeps: the purge skips a token another node removed.
pub fn run() {
    if !LOCAL_NODE.is_scheduler() {
        return;
    }

    spawn_pausable_job!("ingestion_token_reaper", SWEEP_INTERVAL_SECS, {
        #[cfg(feature = "enterprise")]
        if !is_job_cluster().await {
            continue;
        }
        match openobserve_core::ingestion_tokens::purge_deleted(now_micros()).await {
            Ok(0) => {}
            Ok(n) => log::info!("[INGESTION_TOKEN_REAPER] removed {n} deleted tokens"),
            Err(e) => log::error!("[INGESTION_TOKEN_REAPER] sweep failed: {e}"),
        }
    });
}

/// The purge's deletes replicate, so in a super cluster only the cluster holding the scheduler
/// claim sweeps; an empty or stale claim, or a failed KV read, skips the pass.
#[cfg(feature = "enterprise")]
async fn is_job_cluster() -> bool {
    use o2_enterprise::enterprise::{
        common::config::get_config as get_o2_config, super_cluster::kv,
    };

    if !get_o2_config().super_cluster.enabled {
        return true;
    }
    match kv::scheduler::get_job_cluster().await {
        Ok(job_cluster) => job_cluster == config::get_cluster_name(),
        Err(e) => {
            log::error!("[INGESTION_TOKEN_REAPER] could not read the job cluster, skipping: {e}");
            false
        }
    }
}
