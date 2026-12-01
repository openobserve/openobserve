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

#[cfg(feature = "enterprise")]
mod notify;
mod similarity;

use common::meta::incidents_v2::incidents_v2_enabled;
use config::meta::{alerts::housekeeping::HousekeepingKind, triggers::Trigger};
use infra::{db::get_orm_client_rw, scheduler};

#[cfg(feature = "enterprise")]
pub(crate) use self::similarity::seed_backfills;
pub(crate) use self::similarity::{enqueue_for_cause_review_in, enqueue_similarity};

pub(crate) async fn handle(trigger: &Trigger) -> anyhow::Result<()> {
    if !incidents_v2_enabled() {
        scheduler::delete_claim_in_transaction(
            get_orm_client_rw().await,
            trigger.id,
            trigger.claim_epoch,
        )
        .await?;
        return Ok(());
    }
    let (kind, args) = HousekeepingKind::parse(&trigger.module_key).ok_or_else(|| {
        anyhow::anyhow!("Invalid incident housekeeping key: {}", trigger.module_key)
    })?;
    match kind {
        HousekeepingKind::Similarity => similarity::handle_similarity(trigger, args).await,
        HousekeepingKind::FingerprintBackfill => similarity::handle_backfill(trigger, args).await,
        #[cfg(feature = "enterprise")]
        HousekeepingKind::Notify => notify::handle(trigger, args).await,
        #[cfg(not(feature = "enterprise"))]
        HousekeepingKind::Notify => unreachable!("Incidents v2 requires enterprise"),
    }
}
