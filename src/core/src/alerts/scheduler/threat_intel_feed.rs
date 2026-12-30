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

//! The threat-intel feed sync job (design 28): one scheduler row per feed, keyed by the feed id.

use config::{
    meta::triggers::{Trigger, TriggerStatus},
    utils::time::{now_micros, second_micros},
};

/// A sync's whole budget; each request has its own, shorter limit.
const SYNC_BUDGET_SECS: i64 = 1_800;
const WRITE_ALLOWANCE_SECS: i64 = 60;
const READ_RETRY_SECS: i64 = 300;
const DAY_SECS: i64 = 86_400;

/// What a run decided before any fetch.
#[derive(Debug, PartialEq)]
enum Pass {
    /// The feed is gone, so its row goes too.
    Deleted,
    /// Look again later without syncing: unreadable, unlicensed or disabled.
    Wait {
        secs: i64,
        reason: String,
    },
    Due,
    /// Every earlier claim outlived its lease, so this attempt counts as a failure.
    Abandoned,
}

impl Pass {
    fn decide<T>(
        read: &Result<Option<T>, String>,
        enabled: impl Fn(&T) -> bool,
        licensed: bool,
        retries: i32,
        max_retries: i32,
    ) -> Self {
        match read {
            Err(e) => Self::Wait {
                secs: READ_RETRY_SECS,
                reason: format!("the feed could not be read: {e}"),
            },
            Ok(None) => Self::Deleted,
            Ok(Some(_)) if !licensed => Self::Wait {
                secs: DAY_SECS,
                reason: "the licence does not include Security".to_string(),
            },
            Ok(Some(feed)) if !enabled(feed) => Self::Wait {
                secs: DAY_SECS,
                reason: "the feed is disabled".to_string(),
            },
            // A first claim is never abandoned, even when the scheduler allows no retry.
            Ok(Some(_)) if retries >= max_retries.max(1) => Self::Abandoned,
            Ok(Some(_)) => Self::Due,
        }
    }
}

pub(super) async fn handle_triggers(
    trace_id: &str,
    mut trigger: Trigger,
) -> Result<(), anyhow::Error> {
    let read = infra::table::security_intel_feeds::get_primary(&trigger.org, &trigger.module_key)
        .await
        .map_err(|e| e.to_string());
    let pass = Pass::decide(
        &read,
        |feed| feed.enabled,
        licensed(),
        trigger.retries,
        infra::scheduler::get_scheduler_max_retries(),
    );
    let next_run_at = match (pass, read) {
        (Pass::Deleted, _) => {
            infra::scheduler::delete(&trigger.org, trigger.module.clone(), &trigger.module_key)
                .await?;
            return Ok(());
        }
        (Pass::Wait { secs, reason }, _) => {
            log::debug!(
                "[threat_intel_feed] {trace_id} feed {} of {}: {reason}",
                trigger.module_key,
                trigger.org
            );
            now_micros().saturating_add(second_micros(secs))
        }
        (pass, Ok(Some(feed))) => run(&trigger, feed, pass == Pass::Abandoned).await,
        (..) => now_micros().saturating_add(second_micros(READ_RETRY_SECS)),
    };
    trigger.status = TriggerStatus::Waiting;
    trigger.retries = 0;
    trigger.next_run_at = next_run_at;
    if !infra::scheduler::complete_claim(trigger.clone()).await? {
        log::warn!(
            "[threat_intel_feed] lost the claim on feed {} of {}; a later claim owns this run",
            trigger.module_key,
            trigger.org
        );
    }
    Ok(())
}

/// How long the scheduler keeps a sync's claim alive: its budget plus room to write.
pub(super) fn claim_lifetime_secs() -> i64 {
    SYNC_BUDGET_SECS + WRITE_ALLOWANCE_SECS
}

/// Security ships with every enterprise build; each feed's row decides whether it runs.
pub(super) fn lane_wanted() -> bool {
    cfg!(feature = "enterprise")
}

#[cfg(feature = "enterprise")]
fn licensed() -> bool {
    crate::security::security_licensed()
}

#[cfg(not(feature = "enterprise"))]
fn licensed() -> bool {
    false
}

/// Syncs the feed, records its health and returns when it runs next.
#[cfg(feature = "enterprise")]
async fn run(
    trigger: &Trigger,
    feed: infra::table::security_intel_feeds::Model,
    abandoned: bool,
) -> i64 {
    use enrichment_data::intel_feed::{self, SyncOutcome, client::HttpFetch};
    use infra::table::security_intel_feeds::{self as feeds, SyncRecord};
    use o2_enterprise::enterprise::security::intel::feeds::{
        FeedHealth, HealthStatus, next_run_at, secrets,
    };

    let started_at = now_micros();
    let outcome = if abandoned {
        let mut health = FeedHealth::read(feed.health.as_deref());
        health.status = HealthStatus::Error;
        health.error = Some(format!(
            "{} earlier attempts outlived their lease without finishing",
            trigger.retries
        ));
        health.last_sync_at = Some(now_micros());
        SyncOutcome {
            health,
            cursor: feed.cursor.clone(),
            last_full_sync_at: feed.last_full_sync_at,
            changed: false,
            fence: None,
        }
    } else {
        let deadline = claim_deadline(trigger.start_time);
        let fetcher = match secrets::resolve(&feed.org_id, &feed).await {
            Ok(credential) => HttpFetch::new(credential),
            Err(e) => Err(format!("the feed's credential could not be resolved: {e}")),
        };
        match fetcher {
            Ok(fetcher) => intel_feed::sync(&fetcher, &feed, deadline).await,
            Err(error) => failed_before_fetch(&feed, error),
        }
    };
    let failures = if outcome.failed() {
        feed.failures.saturating_add(1)
    } else {
        0
    };
    let now = now_micros();
    let record = SyncRecord {
        cursor: outcome.cursor.clone(),
        last_full_sync_at: outcome.last_full_sync_at,
        health: config::utils::json::to_string(&outcome.health).unwrap_or_default(),
        failures,
        content_changed_at: outcome.changed.then_some(now),
    };
    match feeds::record_sync(&feed, record, outcome.fence.as_ref()).await {
        Ok(true) => {}
        Ok(false) => log::info!(
            "[threat_intel_feed] feed {} of {} was deleted, re-sourced or synced by a newer run; \
             this run's result was not recorded",
            feed.id,
            feed.org_id
        ),
        Err(e) => log::error!(
            "[threat_intel_feed] recording the sync of feed {} of {}: {e}",
            feed.id,
            feed.org_id
        ),
    }
    if outcome.changed {
        crate::threat_intel::retro::feed_synced(&feed, started_at).await;
    }
    if let Some(error) = &outcome.health.error {
        log::warn!(
            "[threat_intel_feed] feed {} of {} failed: {error}",
            feed.id,
            feed.org_id
        );
    }
    next_run_at(
        now,
        u32::try_from(feed.cadence_minutes).unwrap_or(60),
        u32::try_from(feed.jitter_minutes).unwrap_or(0),
        u32::try_from(failures).unwrap_or(u32::MAX),
        rand::random::<f64>(),
    )
}

#[cfg(not(feature = "enterprise"))]
async fn run(_trigger: &Trigger, _feed: infra::table::security_intel_feeds::Model, _: bool) -> i64 {
    now_micros().saturating_add(second_micros(DAY_SECS))
}

#[cfg(feature = "enterprise")]
fn failed_before_fetch(
    feed: &infra::table::security_intel_feeds::Model,
    error: String,
) -> enrichment_data::intel_feed::SyncOutcome {
    use o2_enterprise::enterprise::security::intel::feeds::{FeedHealth, HealthStatus};
    let previous = FeedHealth::read(feed.health.as_deref());
    enrichment_data::intel_feed::SyncOutcome {
        health: FeedHealth {
            status: HealthStatus::Error,
            error: Some(error),
            last_sync_at: Some(now_micros()),
            last_success_at: previous.last_success_at,
            active: previous.active,
            ..Default::default()
        },
        cursor: feed.cursor.clone(),
        last_full_sync_at: feed.last_full_sync_at,
        changed: false,
        fence: None,
    }
}

/// Counted from the claim, since time spent queued for a worker uses up the same keep-alive.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn claim_deadline(claimed_at: Option<i64>) -> tokio::time::Instant {
    let now = now_micros();
    let end = claimed_at
        .unwrap_or(now)
        .saturating_add(second_micros(SYNC_BUDGET_SECS));
    let left = u64::try_from(end.saturating_sub(now)).unwrap_or(0);
    tokio::time::Instant::now() + std::time::Duration::from_micros(left)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_first_sync_runs_when_the_scheduler_allows_no_retry() {
        let on = |enabled: &bool| *enabled;
        assert_eq!(Pass::decide(&Ok(Some(true)), on, true, 0, 0), Pass::Due);
        assert_eq!(
            Pass::decide(&Ok(Some(true)), on, true, 1, 0),
            Pass::Abandoned
        );
    }

    #[test]
    fn a_run_syncs_only_a_readable_licensed_enabled_feed_within_its_retries() {
        let on = |enabled: &bool| *enabled;
        assert_eq!(Pass::decide(&Ok(Some(true)), on, true, 0, 3), Pass::Due);
        assert_eq!(
            Pass::decide(&Ok(None::<bool>), on, true, 0, 3),
            Pass::Deleted
        );
        assert_eq!(
            Pass::decide(&Ok(Some(true)), on, true, 3, 3),
            Pass::Abandoned
        );
        let wait = |pass: Pass| match pass {
            Pass::Wait { secs, .. } => secs,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            wait(Pass::decide(&Ok(Some(false)), on, true, 0, 3)),
            DAY_SECS
        );
        assert_eq!(
            wait(Pass::decide(&Ok(Some(true)), on, false, 0, 3)),
            DAY_SECS
        );
        assert_eq!(
            wait(Pass::decide(
                &Err::<Option<bool>, _>("down".into()),
                on,
                true,
                0,
                3
            )),
            READ_RETRY_SECS
        );
    }

    #[test]
    fn the_budget_runs_from_the_claim_and_the_claim_outlasts_it() {
        let left = |claimed_at| {
            claim_deadline(claimed_at)
                .saturating_duration_since(tokio::time::Instant::now())
                .as_secs()
        };
        assert!(left(None) > (SYNC_BUDGET_SECS - 5) as u64);
        assert_eq!(
            left(Some(now_micros() - second_micros(SYNC_BUDGET_SECS + 10))),
            0
        );
        assert_eq!(
            claim_lifetime_secs(),
            SYNC_BUDGET_SECS + WRITE_ALLOWANCE_SECS
        );
    }
}
