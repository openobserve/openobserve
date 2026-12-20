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

//! Deletes new SSO sign-in methods their sign-in never settled, stamps account keys on older
//! ones, and resends SSO and domain-owner writes whose super-cluster send failed.

use config::{cluster::LOCAL_NODE, spawn_pausable_job, utils::time::now_micros};

const SWEEP_SECS: i64 = 60;
const STAMP_EMAILS: usize = 100;

/// Runs on compactors; two nodes deleting one pair delete on the same revision, so one lands.
pub fn run() {
    if !LOCAL_NODE.is_compactor() {
        return;
    }
    spawn_pausable_job!("sso_sweeper", SWEEP_SECS, {
        let max_age = db::sso_binding::PROVISIONAL_MAX_AGE;
        let deleted = db::sso_binding::delete_stale_provisional(now_micros(), max_age).await;
        if deleted > 0 {
            log::info!("[SSO] deleted {deleted} sign-in methods that never settled");
        }
        let stamped = db::sso_binding::stamp_keyless(STAMP_EMAILS).await;
        if stamped > 0 {
            log::info!("[SSO] stamped the account key on {stamped} sign-in methods");
        }
        let resent = db::sso_outbox::sweep(now_micros()).await;
        if resent > 0 {
            log::info!("[SSO] the outbox resent {resent} writes to the other regions");
        }
    });
}
