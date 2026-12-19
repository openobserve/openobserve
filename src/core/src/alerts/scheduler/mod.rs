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

use std::sync::atomic::{AtomicBool, Ordering};

use config::get_config;

mod calibration;
pub mod handlers;
pub mod paused_notice;
#[cfg(feature = "enterprise")]
mod siem;
pub mod site_guard;
mod telemetry_advisor;
pub mod worker;

pub use calibration::{LastRun, last_run};

static GLOBAL_LANES_ACTIVE: AtomicBool = AtomicBool::new(false);

// The main function that creates and runs the scheduler
pub async fn run() -> Result<(), anyhow::Error> {
    worker::Scheduler::new(scheduler_config()).run().await
}

/// The global lanes of a site taking over; its region-local lane already runs its AutoObserve row.
pub async fn run_takeover() -> Result<(), anyhow::Error> {
    worker::Scheduler::takeover(scheduler_config()).run().await
}

/// A region the job election passed over claims only its own AutoObserve row.
pub async fn run_region_local() -> Result<(), anyhow::Error> {
    match worker::Scheduler::region_local(scheduler_config()) {
        Some(scheduler) => scheduler.run().await,
        None => Ok(()),
    }
}

/// Whether this site runs the global lanes now; while false they skip their pulls.
pub fn global_lanes_active() -> bool {
    GLOBAL_LANES_ACTIVE.load(Ordering::Acquire)
}

pub fn set_global_lanes_active(active: bool) {
    GLOBAL_LANES_ACTIVE.store(active, Ordering::Release);
}

fn scheduler_config() -> worker::SchedulerConfig {
    let cfg = get_config();
    worker::SchedulerConfig {
        alert_schedule_concurrency: cfg.limit.alert_schedule_concurrency,
        alert_schedule_timeout: cfg.limit.alert_schedule_timeout,
        report_schedule_timeout: cfg.limit.report_schedule_timeout,
        poll_interval_secs: cfg.limit.alert_schedule_interval as u64, // Can be configurable
        keep_alive_interval_secs: worker::SchedulerConfig::renewal_interval_secs(
            cfg.limit.alert_schedule_timeout,
            cfg.limit.report_schedule_timeout,
        ),
    }
}
