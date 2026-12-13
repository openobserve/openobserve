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

use std::sync::atomic::{AtomicI64, Ordering};

use config::{cluster::LOCAL_NODE, spawn_pausable_job};

const ROLLUP_INTERVAL_SECS: u64 = 300;
const EMPTY_CLAIM_WARN_SECS: i64 = 3600;

static LAST_EMPTY_CLAIM_WARN: AtomicI64 = AtomicI64::new(0);

// The per-org dist_lock is regional, so in a super cluster only the claimant of the scheduler
// election rolls; within the region the lock serialises each org's rollup.
pub async fn run() -> Result<(), anyhow::Error> {
    if !LOCAL_NODE.is_scheduler() {
        log::info!(
            "[AI_FACTORY::JOB] rollup disabled on non-scheduler node (role: {:?})",
            LOCAL_NODE.role
        );
        return Ok(());
    }
    spawn_pausable_job!("ai_factory_rollup", ROLLUP_INTERVAL_SECS, {
        if let Err(e) =
            openobserve_core::ai_factory::run_rollups(|| is_job_cluster("AI_FACTORY::JOB")).await
        {
            log::error!("[AI_FACTORY::JOB] rollup failed: {e}");
        }
    });
    Ok(())
}

/// In a super cluster only the cluster holding the scheduler claim runs; an empty or stale claim
/// skips the pass until the election runs again. A failed KV read skips it too.
pub(super) async fn is_job_cluster(tag: &str) -> bool {
    use o2_enterprise::enterprise::{
        common::config::get_config as get_o2_config, super_cluster::kv,
    };

    let enabled = get_o2_config().super_cluster.enabled;
    let job_cluster = if enabled {
        match kv::scheduler::get_job_cluster().await {
            Ok(name) => name,
            Err(e) => {
                log::error!("[{tag}] could not read the job cluster, skipping pass: {e}");
                return false;
            }
        }
    } else {
        String::new()
    };
    let run = may_roll(enabled, &job_cluster, &config::get_cluster_name());
    if !run && job_cluster.is_empty() {
        let now = config::utils::time::now_micros() / 1_000_000;
        if warn_due(&LAST_EMPTY_CLAIM_WARN, now) {
            log::warn!("[{tag}] no cluster holds the job claim, so no region runs");
        }
    } else if !run {
        log::debug!("[{tag}] job cluster is {job_cluster:?}, skipping");
    }
    run
}

/// Whether a warning is due at `now` seconds; at most one per [`EMPTY_CLAIM_WARN_SECS`].
fn warn_due(last: &AtomicI64, now: i64) -> bool {
    let prev = last.load(Ordering::Relaxed);
    now - prev >= EMPTY_CLAIM_WARN_SECS
        && last
            .compare_exchange(prev, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
}

pub(super) fn may_roll(super_cluster: bool, job_cluster: &str, local_cluster: &str) -> bool {
    !super_cluster || job_cluster == local_cluster
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_claim_warns_at_most_once_an_hour() {
        let last = AtomicI64::new(0);
        assert!(warn_due(&last, 10_000));
        assert!(!warn_due(&last, 10_001));
        assert!(!warn_due(&last, 10_000 + EMPTY_CLAIM_WARN_SECS - 1));
        assert!(warn_due(&last, 10_000 + EMPTY_CLAIM_WARN_SECS));
    }

    #[test]
    fn a_single_cluster_always_rolls() {
        assert!(may_roll(false, "", "c1"));
        assert!(may_roll(false, "other", "c1"));
    }

    #[test]
    fn a_super_cluster_rolls_only_in_the_claimant() {
        assert!(may_roll(true, "c1", "c1"));
        assert!(
            !may_roll(true, "", "c1"),
            "an empty claim lets every region roll"
        );
        assert!(
            !may_roll(true, "gone", "c1"),
            "a stale claim lets every region roll"
        );
    }
}
