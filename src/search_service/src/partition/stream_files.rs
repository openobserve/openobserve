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

use std::cmp::max;

use chrono::Utc;
use config::meta::stream::{StreamSettings, StreamType};
use infra::{cache::stats, errors::Error, file_list::FileId};

use crate::query_range::get_settings_max_query_range;

/// One stream a search reads.
pub struct ScannedStream {
    pub name: String,
    pub stream_type: StreamType,
    pub settings: StreamSettings,
}

/// Result of collecting stream file information across all streams in a query.
pub struct StreamFiles {
    pub files: Vec<FileId>,
    pub records: i64,
    pub original_size: i64,
    pub max_query_range: i64,
    pub max_query_range_in_hour: i64,
}

/// The files each stream holds in `time_range`, from the file list, or estimated from the
/// stream's stats when its settings ask for approximate partitioning.
pub async fn collect_stream_files(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    streams: &[ScannedStream],
    time_range: (i64, i64),
) -> Result<StreamFiles, Error> {
    let start = std::time::Instant::now();
    let mut files = Vec::with_capacity(streams.len() * 10);
    let mut max_query_range = 0;
    let mut max_query_range_in_hour = 0;

    for stream in streams {
        let settings_max_query_range =
            get_settings_max_query_range(stream.settings.max_query_range, org_id, user_id).await;
        max_query_range = max(
            max_query_range,
            settings_max_query_range.saturating_mul(3600 * 1_000_000),
        );
        max_query_range_in_hour = max(max_query_range_in_hour, settings_max_query_range);

        if stream.settings.approx_partition {
            files.push(approx_stream_file(trace_id, org_id, stream, time_range).await);
        } else {
            let stream_files = crate::file_list::query_ids(
                trace_id,
                org_id,
                stream.stream_type,
                &stream.name,
                time_range,
            )
            .await?;
            files.extend(stream_files);
        }
    }

    let (records, original_size) = files.iter().fold((0, 0), |(records, original_size), f| {
        (records + f.records, original_size + f.original_size)
    });

    log::info!(
        "[trace_id {trace_id}] search_partition: get file_list time_range: {:?}, files: {}, max_query_range: {}, took: {} ms",
        time_range,
        files.len(),
        max_query_range,
        start.elapsed().as_millis() as usize,
    );
    Ok(StreamFiles {
        files,
        records,
        original_size,
        max_query_range,
        max_query_range_in_hour,
    })
}

/// One file standing for what `stream` holds in `time_range`, prorated from its stats over its
/// retained data, so no file list is read.
pub async fn approx_stream_file(
    trace_id: &str,
    org_id: &str,
    stream: &ScannedStream,
    (start_time, end_time): (i64, i64),
) -> FileId {
    let stream_name = &stream.name;
    let stats = stats::get_stream_stats(org_id, stream_name, stream.stream_type);
    let data_retention = db::organization::stream_retention_days(
        org_id,
        stream.stream_type,
        stream_name,
        stream.settings.data_retention,
    )
    .await
    .unwrap_or_else(|e| {
        log::warn!(
            "[trace_id {trace_id}] can't read retention of {org_id}/{stream_name}, estimating with the global value: {e}"
        );
        db::organization::global_retention_days(stream.stream_type)
    });
    let mut data_retention = data_retention * 24 * 60 * 60;

    // if stats.doc_time_max is 0, handle the case by using current time
    let data_end_time = if stats.doc_time_max == 0 {
        Utc::now().timestamp_micros()
    } else {
        std::cmp::min(Utc::now().timestamp_micros(), stats.doc_time_max)
    };

    let data_retention_based_on_stats = (data_end_time - stats.doc_time_min) / 1000 / 1000;

    if data_retention_based_on_stats > 0 {
        data_retention = std::cmp::min(data_retention, data_retention_based_on_stats);
    };
    if data_retention == 0 {
        log::warn!("Data retention is zero, setting to 1 to prevent division by zero");
        data_retention = 1;
    }
    let data_start_time = data_end_time - data_retention * 1_000_000;
    let query_duration_secs =
        overlap_secs((start_time, end_time), (data_start_time, data_end_time));
    let records = (stats.doc_num as i64 / data_retention) * query_duration_secs;
    let original_size = (stats.storage_size as i64 / data_retention) * query_duration_secs;
    log::info!(
        "[trace_id {trace_id}] using approximation: stream: {stream_name}, records: {records}, original_size: {original_size}, data_retention in seconds: {data_retention}",
    );
    FileId {
        id: Utc::now().timestamp_micros(),
        records,
        original_size,
        deleted: false,
    }
}

/// Seconds of `window` that fall inside the data's time span; a window outside it scans nothing.
fn overlap_secs((start, end): (i64, i64), (data_start, data_end): (i64, i64)) -> i64 {
    (end.min(data_end) - start.max(data_start)).max(0) / 1_000_000
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 3_600_000_000;

    #[test]
    fn a_window_disjoint_from_the_data_scans_nothing() {
        assert_eq!(overlap_secs((0, 24 * HOUR), (48 * HOUR, 72 * HOUR)), 0);
        assert_eq!(
            overlap_secs((96 * HOUR, 120 * HOUR), (48 * HOUR, 72 * HOUR)),
            0
        );
    }

    #[test]
    fn a_window_partly_over_the_data_counts_only_the_overlap() {
        assert_eq!(
            overlap_secs((0, 60 * HOUR), (48 * HOUR, 72 * HOUR)),
            12 * 3600
        );
        assert_eq!(
            overlap_secs((60 * HOUR, 96 * HOUR), (48 * HOUR, 72 * HOUR)),
            12 * 3600
        );
    }

    #[test]
    fn a_window_inside_the_data_counts_whole() {
        assert_eq!(
            overlap_secs((50 * HOUR, 52 * HOUR), (48 * HOUR, 72 * HOUR)),
            2 * 3600
        );
    }

    #[tokio::test]
    async fn an_approximated_stream_reports_its_max_query_range_without_a_file_list() {
        infra::db_init().await.unwrap();
        let stream = ScannedStream {
            name: "approx_range".to_string(),
            stream_type: StreamType::Logs,
            settings: StreamSettings {
                max_query_range: 5,
                approx_partition: true,
                ..Default::default()
            },
        };
        let window = (1_700_000_000_000_000, 1_700_086_400_000_000);
        let files = collect_stream_files("range_test", "range_test", None, &[stream], window)
            .await
            .unwrap();
        assert_eq!(files.files.len(), 1);
        assert_eq!(files.max_query_range_in_hour, 5);
        assert_eq!(files.max_query_range, 5 * 3600 * 1_000_000);
    }
}
