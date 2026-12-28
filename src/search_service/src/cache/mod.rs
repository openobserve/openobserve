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

use config::meta::stream::StreamType;

pub mod delete;
pub mod rows;

/// How far back ingestion still takes rows: a window ending earlier gains none.
pub fn settle_micros() -> i64 {
    let limit = &config::get_config().limit;
    config::utils::time::second_micros(limit.cache_delay_secs).max(limit.ingest_allowed_upto_micro)
}

pub fn is_time_range_cacheable(stream_type: StreamType) -> bool {
    // Enrichment tables ignore the time range, so a cached result or aggregate plus its delta
    // repeats rows; neither the result cache nor the aggregation cache may read one.
    stream_type != StreamType::EnrichmentTables
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_time_range_caches_skip_enrichment_tables() {
        assert!(!is_time_range_cacheable(StreamType::EnrichmentTables));
        assert!(is_time_range_cacheable(StreamType::Logs));
    }
}
