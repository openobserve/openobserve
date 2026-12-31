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

pub mod detector_state;
pub mod envelope;
pub mod marks;

/// Grouped by alert, so deleting an alert lists one prefix (P4-D1).
pub const DISMISSAL_PREFIX: &str = "_o2_ao/dismissal/";
pub const KV_MARK_PREFIX: &str = "_o2_ao/mark/";
pub const KV_SUGGESTION_PREFIX: &str = "_o2_ao/suggestion/";
/// Every engine stream starts with this (ENT `autoobserve::names`), so it is the writer's scope.
pub const AUTOOBSERVE_STREAM_PREFIX: &str = "_o2_autoobserve_";

pub fn suggestion_key(id: &str) -> String {
    format!("{KV_SUGGESTION_PREFIX}{id}")
}

pub fn dismissal_alert_prefix(alert_id: &str) -> String {
    format!("{DISMISSAL_PREFIX}{alert_id}/")
}

pub fn dismissal_key(alert_id: &str, finding_id: &str) -> String {
    format!("{}{finding_id}", dismissal_alert_prefix(alert_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggestion_keys_sit_under_their_prefix() {
        assert_eq!(suggestion_key("s1"), "_o2_ao/suggestion/s1");
    }

    #[test]
    fn dismissal_keys_are_grouped_by_alert() {
        let key = dismissal_key("a1", "f1");
        assert_eq!(key, "_o2_ao/dismissal/a1/f1");
        assert!(key.starts_with(&dismissal_alert_prefix("a1")));
        assert!(!dismissal_key("a10", "f1").starts_with(&dismissal_alert_prefix("a1")));
    }
}
