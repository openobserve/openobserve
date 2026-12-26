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

//! Incident Management Background Jobs
//!
//! Handles periodic tasks for incident lifecycle management:
//! - Auto-resolution of stale incidents
//! - Recovery of silent AutoObserve members whose stream sends again
//! - Purge of expired alert pair verdicts
//! - Retention of ended and cancelled downtimes

use config::spawn_pausable_job;
#[cfg(feature = "enterprise")]
use config::{cluster::LOCAL_NODE, meta::cluster::NodeStatus};
#[cfg(feature = "enterprise")]
use infra::table::alert_incidents::{AutoResolved, StaleSweepError};
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;

#[cfg(feature = "enterprise")]
use super::{ai_factory::is_job_cluster, alert_transitions_reaper::elect};

const DOWNTIMES_SWEEP_INTERVAL_SECS: u64 = 24 * 3600;
const MICROS_PER_DAY: i64 = 86_400 * 1_000_000;

pub async fn run() -> Result<(), anyhow::Error> {
    #[cfg(feature = "enterprise")]
    {
        let config = get_o2_config();
        if config.downtimes.enabled {
            spawn_pausable_job!(
                "downtimes_retention",
                DOWNTIMES_SWEEP_INTERVAL_SECS,
                {
                    if let Err(e) = sweep_ended_downtimes().await {
                        log::error!("[DOWNTIMES::JOB] Retention sweep failed: {e}");
                    }
                },
                sleep_after
            );
        }

        if !config.incidents.enabled {
            log::info!("[INCIDENTS::JOB] Incident correlation is disabled");
            return Ok(());
        }

        if config.incidents.auto_resolve_after_minutes <= 0 {
            log::info!(
                "[INCIDENTS::JOB] Auto-resolve is disabled (auto_resolve_after_minutes=0); only security cases with an org auto-close setting close on their own"
            );
        }

        log::info!(
            "[INCIDENTS::JOB] Incident auto-resolve job enabled (interval: {}s, threshold: {}m)",
            config.incidents.cleanup_interval_secs,
            config.incidents.auto_resolve_after_minutes
        );

        spawn_pausable_job!(
            "incidents_auto_resolve",
            config.incidents.cleanup_interval_secs,
            {
                // license read per tick so a change applies; `continue` here would skip sleep_after
                if o2_enterprise::enterprise::license::check_features(&[
                    config::meta::feature::Feature::Incidents,
                ]) {
                    log::debug!("[INCIDENTS::JOB] Running incident auto-resolve");
                    if let Err(e) = auto_resolve_stale_incidents().await {
                        log::error!("[INCIDENTS::JOB] Auto-resolve failed: {e}");
                    }
                    purge_expired_alert_pairs().await;
                    purge_old_entity_evaluations().await;
                    purge_cold_entity_risk().await;
                }
            },
            sleep_after
        );

        if LOCAL_NODE.is_scheduler() {
            spawn_pausable_job!(
                "incidents_heal_members",
                get_o2_config().incidents.cleanup_interval_secs,
                {
                    if leads_heal().await {
                        heal_sending_members().await;
                    }
                },
                sleep_after
            );
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        log::debug!("[INCIDENTS::JOB] Incident correlation is an enterprise feature");
    }

    Ok(())
}

/// Each scope's resolves commit with their events, so a failing scope leaves the others to run.
#[cfg(feature = "enterprise")]
async fn auto_resolve_stale_incidents() -> Result<(), anyhow::Error> {
    use infra::table::alert_incidents::{StaleScope, auto_resolve_stale};
    use openobserve_core::alerts::incidents::flush_entity_digests;

    let config = get_o2_config();
    let threshold_minutes = config.incidents.auto_resolve_after_minutes;

    let mut resolved_count = 0;
    if threshold_minutes > 0 {
        let swept = auto_resolve_stale(
            threshold_minutes.saturating_mul(60 * 1_000_000),
            StaleScope::Ops,
        )
        .await;
        let ops = committed_resolves(
            swept,
            "Auto-resolve of stale incidents",
            &format!("no new alert for {threshold_minutes} minutes"),
        );
        resolved_count += ops.len();
    }

    // Security cases never close on the global threshold, only on their org's own setting.
    for org_id in &infra::table::alert_incidents::orgs_with_open_cases().await? {
        flush_entity_digests(org_id).await;
        let settings = match db::organization::read_org_setting(org_id, |s| s.security_cases).await
        {
            Ok(settings) => settings,
            Err(e) => {
                log::warn!(
                    "[INCIDENTS::JOB] case settings of {org_id} unreadable, none closed: {e}"
                );
                continue;
            }
        };
        let days = settings.auto_close_low_priority_days;
        if days == 0 {
            continue;
        }
        let closes = move |priority| settings.auto_closes(priority);
        let swept = auto_resolve_stale(
            i64::from(days).saturating_mul(MICROS_PER_DAY),
            StaleScope::OrgCases(org_id, &closes),
        )
        .await;
        let cases = committed_resolves(
            swept,
            &format!("Auto-close of {org_id}'s cases"),
            &format!("security case auto-closed after {days} days"),
        );
        resolved_count += cases.len();
    }

    if resolved_count > 0 {
        log::info!(
            "[INCIDENTS::JOB] Auto-resolved {} stale incidents (threshold: {} minutes)",
            resolved_count,
            threshold_minutes
        );
    } else {
        log::debug!("[INCIDENTS::JOB] No stale incidents to auto-resolve");
    }

    Ok(())
}

/// Incidents replicate, so one scheduler node of the elected region heals for every region.
#[cfg(feature = "enterprise")]
async fn leads_heal() -> bool {
    if !o2_enterprise::enterprise::license::check_features(&[
        config::meta::feature::Feature::Incidents,
    ]) {
        return false;
    }
    let schedulers = infra::cluster::get_cached_nodes(|node| {
        node.status == NodeStatus::Online && node.is_scheduler()
    });
    elect(schedulers.await, &LOCAL_NODE.uuid) && is_job_cluster("INCIDENTS::JOB").await
}

/// Resolves AutoObserve members whose stream sends again, so the stale sweep can close them.
#[cfg(feature = "enterprise")]
async fn heal_sending_members() {
    let now = config::utils::time::now_micros();
    match openobserve_core::autoobserve::incidents::heal_sending_members(now).await {
        Ok(0) => {}
        Ok(healed) => log::info!("[INCIDENTS::JOB] Healed {healed} members sending data again"),
        Err(e) => log::error!("[INCIDENTS::JOB] Healing members sending again failed: {e}"),
    }
}

/// A failed sweep still returns the resolves it committed before the error; they need rows too.
#[cfg(feature = "enterprise")]
fn committed_resolves(
    swept: Result<(u64, Vec<AutoResolved>), StaleSweepError>,
    sweep: &str,
    reason: &str,
) -> Vec<AutoResolved> {
    use config::meta::audit::{ChangeAction, ObjectType};

    let resolved = match swept {
        Ok((_, resolved)) => resolved,
        Err(e) => {
            log::error!("[INCIDENTS::JOB] {sweep} failed: {}", e.error);
            e.resolved
        }
    };
    for row in &resolved {
        audit::record_change(audit::Change {
            reason: Some(reason.to_string()),
            ..audit::Change::new(
                &row.org_id,
                ObjectType::Incident,
                &row.incident_id,
                ChangeAction::Resolve,
            )
        });
    }
    resolved
}

/// Each region sweeps its own table, so nothing is sent to other regions.
#[cfg(feature = "enterprise")]
async fn purge_expired_alert_pairs() {
    let db = infra::db::get_orm_client_rw().await;
    let now = config::utils::time::now_micros();
    match infra::table::incident_membership::purge_expired_pairs(db, now).await {
        Ok(0) => {}
        Ok(removed) => log::info!("[INCIDENTS::JOB] Removed {removed} expired alert pair verdicts"),
        Err(e) => log::error!("[INCIDENTS::JOB] Expired alert pair purge failed: {e}"),
    }
}

/// Promotion reads a week of evaluations, so older ones go; each region prunes its own table.
#[cfg(feature = "enterprise")]
async fn purge_old_entity_evaluations() {
    use o2_enterprise::enterprise::security::cases::PROMOTION_WINDOW_DAYS;

    let db = infra::db::get_orm_client_rw().await;
    let before = config::utils::time::now_micros()
        .saturating_sub(PROMOTION_WINDOW_DAYS * 24 * 3_600_000_000);
    match infra::table::security_entity_evaluations::prune(db, before).await {
        Ok(0) => {}
        Ok(removed) => log::info!("[INCIDENTS::JOB] Removed {removed} week-old entity evaluations"),
        Err(e) => log::error!("[INCIDENTS::JOB] Entity evaluation prune failed: {e}"),
    }
}

/// Risk rows that decayed under 1 with no contribution for 30 days go; each region prunes its own.
#[cfg(feature = "enterprise")]
async fn purge_cold_entity_risk() {
    match openobserve_core::alerts::entity_risk::prune().await {
        Ok(0) => {}
        Ok(removed) => log::info!("[INCIDENTS::JOB] Removed {removed} cold entity risk rows"),
        Err(e) => log::error!("[INCIDENTS::JOB] Entity risk prune failed: {e}"),
    }
}

/// Each region sweeps its own table, so nothing is sent to other regions.
#[cfg(feature = "enterprise")]
async fn sweep_ended_downtimes() -> Result<(), anyhow::Error> {
    let cutoff = retention_cutoff(
        config::utils::time::now_micros(),
        get_o2_config().downtimes.retention_days,
    );
    let removed = db::downtimes::delete_ended_before(cutoff).await?;
    if removed > 0 {
        log::info!("[DOWNTIMES::JOB] Removed {removed} ended, cancelled or deleted downtimes");
    }
    Ok(())
}

fn retention_cutoff(now: i64, retention_days: i64) -> i64 {
    now.saturating_sub(retention_days.saturating_mul(MICROS_PER_DAY))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cutoff_is_retention_days_before_now() {
        assert_eq!(
            retention_cutoff(100 * MICROS_PER_DAY, 90),
            10 * MICROS_PER_DAY
        );
        assert_eq!(retention_cutoff(0, i64::MAX), -i64::MAX);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn each_committed_resolve_is_recorded_even_when_the_sweep_failed_after_it() {
        use config::meta::audit::ChangeAction;

        let resolved = |id: &str| AutoResolved {
            org_id: "acme".to_string(),
            incident_id: id.to_string(),
        };
        let failed = StaleSweepError {
            resolved: vec![resolved("i2")],
            error: infra::errors::Error::Message("db gone".to_string()),
        };
        let reason = "no new alert for 60 minutes";
        let capture = audit::capture_changes();
        for (swept, want) in [
            (Ok((1, vec![resolved("i1")])), vec!["i1"]),
            (Err(failed), vec!["i2"]),
            (Ok((0, vec![])), vec![]),
        ] {
            assert_eq!(committed_resolves(swept, "sweep", reason).len(), want.len());
            let rows: Vec<_> = capture.take().into_iter().map(|row| row.v2).collect();
            let ids: Vec<_> = rows.iter().filter_map(|r| r.object_id.as_deref()).collect();
            assert_eq!(ids, want);
            for row in &rows {
                assert_eq!(row.object_type.as_deref(), Some("incident"));
                assert_eq!(row.action, Some(ChangeAction::Resolve));
                assert_eq!(row.reason.as_deref(), Some(reason));
            }
        }
    }
}
