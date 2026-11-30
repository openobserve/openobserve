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

// A per-org dist_lock serialises each org's rollup, so every scheduler node of a region can run
// this; the offset compare-and-set only guards the offset write. It does not read the election.
pub async fn run() -> Result<(), anyhow::Error> {
    if !LOCAL_NODE.is_scheduler() {
        log::info!(
            "[AI_FACTORY::JOB] rollup disabled on non-scheduler node (role: {:?})",
            LOCAL_NODE.role
        );
        return Ok(());
    }
    spawn_pausable_job!("ai_factory_rollup", ROLLUP_INTERVAL_SECS, {
        if let Err(e) = openobserve_core::ai_factory::run_rollups().await {
            log::error!("[AI_FACTORY::JOB] rollup failed: {e}");
        }
    });
    Ok(())
}
