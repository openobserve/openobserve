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
const STALLED_CLAIM_WARN_SECS: i64 = 3600;

static LAST_STALLED_CLAIM_WARN: AtomicI64 = AtomicI64::new(0);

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
    if !run {
        log_skipped_pass(tag, &job_cluster);
    }
    run
}

/// The claim expires once its holder stops renewing it, so an empty one means no region runs it.
fn log_skipped_pass(tag: &str, job_cluster: &str) {
    let now = config::utils::time::now_micros() / 1_000_000;
    if stall_warning_due(job_cluster, &LAST_STALLED_CLAIM_WARN, now) {
        log::warn!(
            "[{tag}] no cluster holds the job claim, so no region runs the claimed jobs; the holder \
             renews it once it reaches the shared store again, so restart a scheduler node in \
             another region only if the holder is permanently lost"
        );
    } else {
        log::debug!("[{tag}] job cluster is {job_cluster:?}, skipping");
    }
}

/// Whether to warn at `now` seconds that nobody holds the claim. The jobs of a node share `last`.
fn stall_warning_due(job_cluster: &str, last: &AtomicI64, now: i64) -> bool {
    job_cluster.is_empty() && warn_due(last, now)
}

/// Whether a warning is due at `now` seconds; at most one per [`STALLED_CLAIM_WARN_SECS`].
fn warn_due(last: &AtomicI64, now: i64) -> bool {
    let prev = last.load(Ordering::Relaxed);
    now - prev >= STALLED_CLAIM_WARN_SECS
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
    fn a_stalled_claim_warns_at_most_once_an_hour() {
        let last = AtomicI64::new(0);
        assert!(warn_due(&last, 10_000));
        assert!(!warn_due(&last, 10_001));
        assert!(!warn_due(&last, 10_000 + STALLED_CLAIM_WARN_SECS - 1));
        assert!(warn_due(&last, 10_000 + STALLED_CLAIM_WARN_SECS));
    }

    #[test]
    fn a_claim_that_expired_after_a_live_holder_is_reported() {
        let last = AtomicI64::new(0);
        assert!(!stall_warning_due("c2", &last, 10_000));
        assert!(stall_warning_due("", &last, 10_030));
        assert!(!stall_warning_due("", &last, 10_330));
        assert!(!stall_warning_due("c2", &last, 20_000));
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
