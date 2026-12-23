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

//! Keeps AutoObserve's self-health alerts in `_meta`, from one node of the claiming region.
//! Where the listener does not run, it removes any a listener left and then stops.

use std::time::Duration;

use config::meta::audit::{AuditCtx, audit_ctx};
use openobserve_core::autoobserve::self_alerts::{self, Ensured};

/// A stream's first data gets its alert within this; a finished pass reads one kv row.
const INTERVAL: Duration = Duration::from_secs(5 * 60);
/// Lets the job-cluster election resolve before the first claim check.
const FIRST_RUN_DELAY: Duration = Duration::from_secs(60);

pub async fn run() {
    audit_ctx::scope(AuditCtx::job("autoobserve_self_alerts", ""), run_passes()).await
}

async fn run_passes() {
    let start = tokio::time::Instant::now() + FIRST_RUN_DELAY;
    let mut ticker = tokio::time::interval_at(start, INTERVAL);
    loop {
        ticker.tick().await;
        audit_ctx::new_trace();
        match self_alerts::wanted().await {
            Ok(true) => {}
            Ok(false) => return,
            Err(e) => {
                log::error!("[autoobserve] self-health alerts: {e}");
                continue;
            }
        }
        // Alerts reach the other regions from the one that writes them, as RED insights' do.
        if !super::anomaly_holds_job_cluster_claim().await {
            continue;
        }
        if !super::leader::is_alert_manager_leader().await {
            continue;
        }
        match self_alerts::ensure().await {
            Ok(Ensured::Waiting(names)) => log::debug!(
                "[autoobserve] self-health alerts not created yet: {}",
                names.join(", ")
            ),
            Ok(Ensured::Off) => return,
            Ok(Ensured::Done) => {}
            Err(e) => log::error!("[autoobserve] self-health alerts: {e}"),
        }
    }
}
