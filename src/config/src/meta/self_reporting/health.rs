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

use serde::{Deserialize, Serialize};

/// One row per node per publish interval in `_meta`, written locally and never billed.
pub const HEALTH_STREAM: &str = "_o2_self_reporting_health";

/// Usage and trigger rows by outcome over one publish interval.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct IntervalCounts {
    pub written: u64,
    pub dropped: u64,
    pub ambiguous: u64,
    pub refused: u64,
}

/// What waited to be written when the row was taken.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BufferSnapshot {
    pub pending_rows: u64,
    pub retry_rows: u64,
    pub oldest_pending_secs: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HealthState {
    Running,
    /// The last row a node writes while it shuts down.
    Stopping,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HealthRow {
    pub _timestamp: i64,
    pub node_name: String,
    pub node_role: String,
    pub interval_secs: u64,
    pub rows_written: u64,
    pub rows_dropped: u64,
    pub rows_ambiguous: u64,
    pub rows_refused: u64,
    pub pending_rows: u64,
    pub retry_rows: u64,
    pub oldest_pending_secs: u64,
    pub healthy: bool,
    pub state: HealthState,
}

impl HealthRow {
    pub fn new(
        (node_name, node_role): (String, String),
        interval_secs: u64,
        counts: IntervalCounts,
        snapshot: BufferSnapshot,
        state: HealthState,
    ) -> Self {
        let healthy = counts.dropped == 0
            && counts.ambiguous == 0
            && counts.refused == 0
            && snapshot.oldest_pending_secs <= 2 * interval_secs;
        Self {
            _timestamp: crate::utils::time::now_micros(),
            node_name,
            node_role,
            interval_secs,
            rows_written: counts.written,
            rows_dropped: counts.dropped,
            rows_ambiguous: counts.ambiguous,
            rows_refused: counts.refused,
            pending_rows: snapshot.pending_rows,
            retry_rows: snapshot.retry_rows,
            oldest_pending_secs: snapshot.oldest_pending_secs,
            healthy,
            state,
        }
    }
}
