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

//! Names shared by the AI Factory enterprise crate and the OSS job, handlers and ingest guard.

/// The org-scoped `system_settings` key holding the AI Factory document.
pub const SETTINGS_KEY: &str = "ai_factory";

/// One row per (minute, rack, workload, GPU state), plus facility rows.
pub const RACK_STREAM: &str = "_o2_ai_factory_rack";
/// One row per (minute, workload).
pub const WORKLOAD_STREAM: &str = "_o2_ai_factory_workload";
/// Hourly tier of [`RACK_STREAM`], serving the 7- and 30-day views.
pub const RACK_STREAM_HOURLY: &str = "_o2_ai_factory_rack_1h";
/// Hourly tier of [`WORKLOAD_STREAM`].
pub const WORKLOAD_STREAM_HOURLY: &str = "_o2_ai_factory_workload_1h";

/// Every stream only the AI Factory rollup writes.
pub const STREAMS: [&str; 4] = [
    RACK_STREAM,
    WORKLOAD_STREAM,
    RACK_STREAM_HOURLY,
    WORKLOAD_STREAM_HOURLY,
];

pub fn is_ai_factory_stream(stream_name: &str) -> bool {
    STREAMS.contains(&stream_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_stream_carries_the_reserved_prefix() {
        for s in STREAMS {
            assert!(s.starts_with("_o2_ai_factory_"), "{s}");
            assert!(is_ai_factory_stream(s));
        }
        assert!(!is_ai_factory_stream("_o2_db_stats"));
    }
}
