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

use config::meta::sql::OrderBy;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;

/// Calculate the progress percentage based on the search type and current partition
pub(crate) fn calculate_progress_percentage(
    partition_start_time: i64,
    partition_end_time: i64,
    req_start_time: i64,
    req_end_time: i64,
    partition_order_by: &OrderBy,
) -> usize {
    if req_end_time <= req_start_time {
        return 0;
    }

    let percentage = if *partition_order_by == OrderBy::Desc {
        // For dashboards/histograms partitions processed newest to oldest
        (req_end_time - partition_start_time) as f32 / (req_end_time - req_start_time) as f32
    } else {
        // For regular searches partitions processed oldest to newest
        (partition_end_time - req_start_time) as f32 / (req_end_time - req_start_time) as f32
    };
    if percentage < 0.5 {
        ((percentage * 100.0).ceil() as usize).min(100)
    } else {
        ((percentage * 100.0).floor() as usize).min(100)
    }
}

/// The role a stream summary log names: "super" when super cluster is on, else "leader".
pub(crate) fn search_role() -> String {
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        return "super".to_string();
    }
    "leader".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_calculate_progress_percentage_invalid_range_returns_zero() {
        assert_eq!(
            calculate_progress_percentage(0, 100, 200, 100, &OrderBy::Asc),
            0
        );
        assert_eq!(
            calculate_progress_percentage(0, 100, 100, 100, &OrderBy::Asc),
            0
        );
    }

    #[test]
    fn test_calculate_progress_percentage_asc_start() {
        // partition_end == req_start → 0% progress
        let result = calculate_progress_percentage(0, 0, 0, 1000, &OrderBy::Asc);
        assert_eq!(result, 0);
    }

    #[test]
    fn test_calculate_progress_percentage_desc_full() {
        // partition_start == req_start → percentage == 1.0 → 100%
        let result = calculate_progress_percentage(0, 500, 0, 1000, &OrderBy::Desc);
        assert_eq!(result, 100);
    }

    #[test]
    fn test_calculate_progress_percentage_capped_at_100() {
        // percentage > 1.0 (partition exceeds req range) should be capped at 100
        let result = calculate_progress_percentage(0, 2000, 0, 1000, &OrderBy::Asc);
        assert_eq!(result, 100);
    }
}
