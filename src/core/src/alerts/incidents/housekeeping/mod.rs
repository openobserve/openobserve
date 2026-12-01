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

pub(crate) mod ai_retry;
mod brief_snapshot;
pub(super) mod delivery;
pub(super) mod notify;
#[cfg(feature = "enterprise")]
mod notify_move;
pub(super) mod recovery_resync;
mod similarity;
mod tombstone_purge;

use common::meta::incidents_v2::{incidents_v2_enabled, recovery_is_unlicensed};
use config::{
    meta::{
        alerts::housekeeping::HousekeepingKind,
        triggers::{Trigger, TriggerModule, TriggerStatus},
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    scheduler,
    table::{
        entity::alert_incidents, incident_activity, incident_chat_rooms, incident_workflow_runs,
    },
};
#[cfg(feature = "enterprise")]
pub(crate) use notify::queue_transition_in;
use sea_orm::{EntityTrait, QuerySelect};

pub(crate) use self::similarity::{
    enqueue_for_cause_review_in, enqueue_similarity, seed_backfills,
};
use super::{fanout, workflows};

#[cfg(test)]
tokio::task_local! {
    static OVERRIDE_LICENSE: ();
}

const MODULE: TriggerModule = TriggerModule::IncidentHousekeeping;
const MINUTE: i64 = 60_000_000;
const DAY: i64 = 24 * 60 * MINUTE;
const REMIND: &str = "remind";
const FANOUT_INTERVAL_US: i64 = 15_000_000;
const GRADE_RECONCILE_INTERVAL_US: i64 = 10 * MINUTE;

pub(crate) async fn handle(trigger: &Trigger) -> anyhow::Result<()> {
    if !v2_enabled() {
        scheduler::delete(&trigger.org, MODULE, &trigger.module_key).await?;
        return Ok(());
    }
    let Some(kind) = HousekeepingKind::parse(&trigger.module_key) else {
        log::warn!("[INCIDENT HOUSEKEEPING] Invalid key {}", trigger.module_key);
        return finish(trigger, None).await;
    };
    // These lanes can run without recovery licensing.
    match &kind {
        HousekeepingKind::Fanout(org) if *org == trigger.org => {
            if let Err(error) = fanout::sweep(org).await {
                log::warn!("[INCIDENT FANOUT] sweep for {org}: {error:#}");
            }
            return finish(trigger, Some(now_micros() + FANOUT_INTERVAL_US)).await;
        }
        HousekeepingKind::GradeReconcile(org) if *org == trigger.org => {
            if let Err(error) = fanout::reconcile_grades(org).await {
                log::warn!("[INCIDENT GRADING] reconciliation for {org}: {error:#}");
            }
            return finish(trigger, Some(now_micros() + GRADE_RECONCILE_INTERVAL_US)).await;
        }
        HousekeepingKind::ChatArchive(org) if *org == trigger.org => {
            return match fanout::sweep_archive(org).await {
                Ok(delay) => {
                    finish(
                        trigger,
                        Some(now_micros().saturating_add(delay.unwrap_or(MINUTE))),
                    )
                    .await
                }
                Err(error) => retry(trigger, &error).await,
            };
        }
        HousekeepingKind::WorkflowRuns(org) if *org == trigger.org => {
            return match workflows::executor::reclaim(org).await {
                Ok(()) => finish(trigger, Some(now_micros() + FANOUT_INTERVAL_US)).await,
                Err(error) => retry(trigger, &error).await,
            };
        }
        HousekeepingKind::Similarity(id) => {
            return similarity::handle_similarity(trigger, id).await;
        }
        HousekeepingKind::FingerprintBackfill(org) => {
            return similarity::handle_backfill(trigger, org).await;
        }
        #[cfg(feature = "enterprise")]
        HousekeepingKind::Notify(target, transition) if notify_move::is_move(&trigger.data) => {
            return notify_move::handle(trigger, &format!("{target}:{transition}")).await;
        }
        _ => {}
    }
    if !enabled() {
        return finish(trigger, Some(now_micros() + 5 * MINUTE)).await;
    }
    let mut row = trigger.clone();
    if let HousekeepingKind::BriefSnapshot(id) = &kind {
        return match brief_snapshot::run(trigger, id).await {
            Ok(()) => Ok(()),
            Err(error) => brief_snapshot::retry(trigger, &error).await,
        };
    }
    match dispatch(&mut row, kind, now_micros()).await {
        Ok(next) => finish(&row, next).await,
        Err(error) => retry(&row, &error).await,
    }
}

pub(crate) async fn seed_existing_orgs() -> anyhow::Result<()> {
    use alert_incidents::{Column, Entity};

    if !v2_enabled() {
        return Ok(());
    }
    let orgs = Entity::find()
        .select_only()
        .column(Column::OrgId)
        .distinct()
        .into_tuple::<String>()
        .all(get_orm_client_rw().await)
        .await?;
    for org in orgs {
        seed_org(&org).await?;
    }
    Ok(())
}

pub(super) async fn seed_org(org: &str) -> anyhow::Result<()> {
    let now = now_micros();
    if v2_enabled() {
        let db = get_orm_client_rw().await;
        incident_activity::arm_sweep(db, org, now).await?;
        incident_activity::arm_grading_reconcile(db, org, now).await?;
        incident_chat_rooms::arm_archive(db, org, now).await?;
        incident_workflow_runs::arm_reclaim(db, org, now).await?;
    }
    arm(org, HousekeepingKind::RecoveryResync(org.to_owned()), now).await?;
    arm(
        org,
        HousekeepingKind::TombstonePurge(org.to_owned()),
        now + DAY,
    )
    .await
}

pub(super) async fn arm(org: &str, kind: HousekeepingKind, at: i64) -> anyhow::Result<()> {
    if enabled() {
        scheduler::push(Trigger {
            org: org.to_owned(),
            module: MODULE,
            module_key: kind.key(),
            next_run_at: at,
            ..Default::default()
        })
        .await?;
    }
    Ok(())
}

pub(super) async fn rearm_reminder(org: &str, id: &str, at: i64) -> anyhow::Result<()> {
    if enabled() {
        let kind = HousekeepingKind::Notify(id.to_owned(), REMIND.to_owned());
        let key = kind.key();
        arm(org, kind, at).await?;
        scheduler::rearm_housekeeping_reminder(org, &key, at).await?;
    }
    Ok(())
}

pub(super) fn enabled() -> bool {
    test_license_override() || (incidents_v2_enabled() && !recovery_is_unlicensed())
}

pub(super) fn v2_enabled() -> bool {
    incidents_v2_enabled() || test_license_override()
}

#[cfg(test)]
pub(in crate::alerts::incidents) async fn with_enabled<T>(
    future: impl std::future::Future<Output = T>,
) -> T {
    OVERRIDE_LICENSE.scope((), future).await
}

async fn dispatch(
    trigger: &mut Trigger,
    kind: HousekeepingKind,
    now: i64,
) -> anyhow::Result<Option<i64>> {
    let org = &trigger.org;
    match kind {
        HousekeepingKind::Delivery(id, version) => delivery::run(trigger, &id, version).await,
        HousekeepingKind::Notify(id, transition) => {
            notify::run(trigger, &id, &transition, now).await
        }
        HousekeepingKind::AiRetry(id) => ai_retry::run(org, &id, now).await,
        HousekeepingKind::BriefSnapshot(_) => Ok(None),
        HousekeepingKind::TombstonePurge(key) if key == *org => {
            tombstone_purge::run(org).await?;
            Ok(Some(now + DAY))
        }
        HousekeepingKind::RecoveryResync(key) if key == *org => {
            recovery_resync::run(org, now).await?;
            Ok(Some(now + 5 * MINUTE))
        }
        HousekeepingKind::TombstonePurge(_)
        | HousekeepingKind::RecoveryResync(_)
        | HousekeepingKind::Similarity(_)
        | HousekeepingKind::FingerprintBackfill(_)
        | HousekeepingKind::Fanout(_)
        | HousekeepingKind::GradeReconcile(_)
        | HousekeepingKind::ChatArchive(_)
        | HousekeepingKind::WorkflowRuns(_) => Ok(None),
    }
}

async fn retry(trigger: &Trigger, error: &anyhow::Error) -> anyhow::Result<()> {
    log::warn!(
        "[INCIDENT HOUSEKEEPING] {}/{}: {error:#}",
        trigger.org,
        trigger.module_key
    );
    finish(trigger, Some(now_micros() + MINUTE)).await
}

async fn finish(trigger: &Trigger, next: Option<i64>) -> anyhow::Result<()> {
    let mut completed = trigger.clone();
    completed.status = if next.is_some() {
        TriggerStatus::Waiting
    } else {
        TriggerStatus::Completed
    };
    completed.next_run_at = next.unwrap_or(trigger.next_run_at);
    completed.end_time = next.is_none().then(now_micros);
    completed.retries = 0;
    scheduler::complete_claim(completed).await?;
    Ok(())
}

fn test_license_override() -> bool {
    #[cfg(test)]
    if OVERRIDE_LICENSE.try_with(|_| ()).is_ok() {
        return true;
    }
    false
}

#[cfg(test)]
mod tests;
