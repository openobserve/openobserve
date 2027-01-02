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

//! Keeps the vulnerability detection of every org, from one node of the claiming region.

use std::time::Duration;

use config::meta::audit::{AuditCtx, audit_ctx};
use openobserve_core::security::vulnerabilities;

/// How soon a newly attached stream, its first rows and a detach are acted on.
const INTERVAL: Duration = Duration::from_secs(5 * 60);
/// Lets the job-cluster election resolve before the first claim check.
const FIRST_RUN_DELAY: Duration = Duration::from_secs(60);

pub async fn run() {
    audit_ctx::scope(AuditCtx::job("security_vulnerabilities", ""), run_passes()).await
}

async fn run_passes() {
    let start = tokio::time::Instant::now() + FIRST_RUN_DELAY;
    let mut ticker = tokio::time::interval_at(start, INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        audit_ctx::new_trace();
        // Alerts reach the other regions from the one that writes them.
        if !super::anomaly_holds_job_cluster_claim().await
            || !super::leader::is_alert_manager_leader().await
        {
            continue;
        }
        if let Err(e) = vulnerabilities::ensure().await {
            log::error!("[SECURITY] vulnerability detection setup: {e}");
        }
    }
}
