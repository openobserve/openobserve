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

use config::meta::{
    alerts::housekeeping::HousekeepingKind,
    triggers::{Trigger, TriggerModule, TriggerStatus},
};
use sea_orm::{ConnectionTrait, DbErr};

use super::claim_statement;

const MINUTE_US: i64 = 60_000_000;
const DAY_US: i64 = 24 * 60 * MINUTE_US;
const MODULE: i32 = TriggerModule::IncidentHousekeeping as i32;
const WAITING: i32 = TriggerStatus::Waiting as i32;
const COMPLETED: i32 = TriggerStatus::Completed as i32;

pub(crate) async fn arm_org_with(
    conn: &impl ConnectionTrait,
    org: &str,
    now: i64,
) -> Result<(), DbErr> {
    let sql = "INSERT INTO scheduled_jobs (org, module, module_key, is_realtime, is_silenced, \
               status, retries, next_run_at, data) VALUES (?, ?, ?, true, false, ?, 0, ?, '') \
               ON CONFLICT (org, module, module_key) DO NOTHING";
    for (kind, at) in [
        (HousekeepingKind::RecoveryResync(org.to_owned()), now),
        (
            HousekeepingKind::TombstonePurge(org.to_owned()),
            now.saturating_add(DAY_US),
        ),
    ] {
        claim_statement(
            conn,
            sql,
            [
                org.into(),
                MODULE.into(),
                kind.key().into(),
                WAITING.into(),
                at.into(),
            ],
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn arm_with(
    conn: &impl ConnectionTrait,
    org: &str,
    id: &str,
    now: i64,
) -> Result<(), DbErr> {
    let sql = "INSERT INTO scheduled_jobs (org, module, module_key, is_realtime, is_silenced, \
               status, retries, next_run_at, data) \
               SELECT ?, ?, ?, true, false, ?, 0, ?, '' WHERE EXISTS \
               (SELECT 1 FROM alert_incidents WHERE org_id = ? AND id = ? AND archived_at IS NULL) \
               ON CONFLICT (org, module, module_key) DO UPDATE SET status = excluded.status, \
               retries = 0 WHERE scheduled_jobs.status = ?";
    let key = HousekeepingKind::BriefSnapshot(id.to_owned()).key();
    claim_statement(
        conn,
        sql,
        [
            org.into(),
            MODULE.into(),
            key.into(),
            WAITING.into(),
            now.into(),
            org.into(),
            id.into(),
            COMPLETED.into(),
        ],
    )
    .await?;
    Ok(())
}

pub(crate) async fn finish_with(
    conn: &impl ConnectionTrait,
    claim: &Trigger,
    next: Option<i64>,
    now: i64,
) -> Result<(), DbErr> {
    let status = if next.is_some() { WAITING } else { COMPLETED };
    let sql = "UPDATE scheduled_jobs SET status = ?, next_run_at = ?, end_time = ?, retries = 0 \
               WHERE id = ? AND claim_epoch = ? AND status = ?";
    claim_statement(
        conn,
        sql,
        [
            status.into(),
            next.unwrap_or(now).into(),
            now.into(),
            claim.id.into(),
            claim.claim_epoch.into(),
            (TriggerStatus::Processing as i32).into(),
        ],
    )
    .await?;
    Ok(())
}
