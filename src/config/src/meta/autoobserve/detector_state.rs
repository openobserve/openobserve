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

//! Rows of the detector-state stream: one row per state change of a detector or check.

use serde::{Deserialize, Serialize};

use super::envelope::ids;

/// Lives in the `_meta` org, written through the AutoObserve writer token.
pub const DETECTOR_STATE_STREAM: &str = "_o2_autoobserve_detector_state";
pub const MODULE_SYNTHETICS: &str = "synthetics";
pub const STATE_FAILED: &str = "failed";
pub const STATE_RECOVERED: &str = "recovered";
pub const STATE_MISSED_RUNS: &str = "missed_runs";

/// `_timestamp` is the write time a reader's window follows; the id comes from `since_us` only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetectorStateRow {
    #[serde(rename = "_timestamp")]
    pub written_at_us: i64,
    pub event_id: String,
    pub org_id: String,
    pub module: String,
    pub object_id: String,
    pub state: String,
    pub since_us: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl DetectorStateRow {
    pub fn new(
        module: &str,
        org_id: &str,
        object_id: &str,
        state: &str,
        since_us: i64,
        written_at_us: i64,
    ) -> Self {
        Self {
            written_at_us,
            event_id: ids::state(module, org_id, object_id, state, since_us),
            org_id: org_id.to_string(),
            module: module.to_string(),
            object_id: object_id.to_string(),
            state: state.to_string(),
            since_us,
            detail: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_retried_write_keeps_its_id_and_carries_its_write_time() {
        let first = DetectorStateRow::new(MODULE_SYNTHETICS, "o", "c1", STATE_FAILED, 5, 10);
        let retry = DetectorStateRow::new(MODULE_SYNTHETICS, "o", "c1", STATE_FAILED, 5, 70);
        assert_eq!(first.event_id, retry.event_id);
        let row = serde_json::to_value(&first).unwrap();
        assert_eq!(row["_timestamp"], 10);
        assert!(row.get("detail").is_none());
        assert_eq!(
            serde_json::from_value::<DetectorStateRow>(row).unwrap(),
            first
        );
    }
}
