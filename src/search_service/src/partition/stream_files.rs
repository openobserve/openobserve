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
use config::meta::sql::TableReferenceExt;
use infra::{cache::stats, errors::Error, file_list::FileId, schema::unwrap_stream_settings};

use crate::{
    partition::sql_context::PartitionSqlContext, query_range::get_settings_max_query_range,
};

/// Result of collecting stream file information across all streams in a query.
pub struct StreamFiles {
    pub files: Vec<FileId>,
    pub records: i64,
    pub original_size: i64,
    pub max_query_range: i64,
    pub max_query_range_in_hour: i64,
}

/// For each stream in the query, either queries the actual file list or
/// estimates file metadata from stream statistics (when using single partition
/// or using approximate partitioning).
pub async fn collect_stream_files(
    trace_id: &str,
    user_id: Option<&str>,
    ctx: &PartitionSqlContext,
) -> Result<StreamFiles, Error> {
    let start = std::time::Instant::now();
    let sql = &ctx.sql;
    let use_single_partition = ctx.use_single_partition;
    let org_id = &sql.org_id;
    let stream_type = sql.stream_type;
    let schemas = &sql.schemas;
    let time_range = sql.time_range;
    let query_duration_secs = (time_range.1 - time_range.0) / 1000 / 1000;

    let mut files = Vec::with_capacity(schemas.len() * 10);
    let mut max_query_range = 0;
    let mut max_query_range_in_hour = 0;

    for (stream, schema) in schemas.iter() {
        let stream_type = stream.get_stream_type(stream_type);
        let stream_name = stream.stream_name();
        let stream_settings = unwrap_stream_settings(schema.schema()).unwrap_or_default();
        let stats = stats::get_stream_stats(org_id, &stream_name, stream_type);
        let use_stream_stats_for_partition = stream_settings.approx_partition;
        let settings_max_query_range =
            get_settings_max_query_range(stream_settings.max_query_range, org_id, user_id).await;
        max_query_range = max(
            max_query_range,
            settings_max_query_range.saturating_mul(3600 * 1_000_000),
        );
        max_query_range_in_hour = max(max_query_range_in_hour, settings_max_query_range);

        if !use_single_partition && !use_stream_stats_for_partition {
            let stream_files = crate::file_list::query_ids(
                trace_id,
                org_id,
                stream_type,
                &stream_name,
                time_range,
            )
            .await?;
            files.extend(stream_files);
        } else {
            let data_retention = db::organization::stream_retention_days(
                org_id,
                stream_type,
                &stream_name,
                stream_settings.data_retention,
            )
            .await
            .unwrap_or_else(|e| {
                log::warn!(
                    "[trace_id {trace_id}] can't read retention of {org_id}/{stream_name}, estimating with the global value: {e}"
                );
                db::organization::global_retention_days(stream_type)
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
            let records = (stats.doc_num as i64 / data_retention) * query_duration_secs;
            let file_original_size =
                (stats.storage_size as i64 / data_retention) * query_duration_secs;
            log::info!(
                "[trace_id {trace_id}] using approximation: stream: {stream_name}, records: {records}, original_size: {file_original_size}, data_retention in seconds: {data_retention}",
            );
            files.push(FileId {
                id: Utc::now().timestamp_micros(),
                records,
                original_size: file_original_size,
                deleted: false,
            });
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

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use arrow_schema::{DataType, Field, Schema};
    use config::meta::{search::SearchPartitionRequest, stream::StreamType};

    use super::*;

    async fn files_for(stream: &str, sql: &str, settings: &str) -> StreamFiles {
        let schema = Schema::new_with_metadata(
            vec![
                Field::new("_timestamp", DataType::Int64, false),
                Field::new("duration", DataType::Int64, true),
            ],
            HashMap::from([("settings".to_string(), settings.to_string())]),
        );
        infra::db_init().await.unwrap();
        infra::schema::merge(
            "range_test",
            stream,
            StreamType::Logs,
            &schema,
            Some(1_700_000_000_000_000),
        )
        .await
        .unwrap();
        let req = SearchPartitionRequest {
            sql: sql.to_string(),
            start_time: 1_700_000_000_000_000,
            end_time: 1_700_086_400_000_000,
            encoding: Default::default(),
            regions: vec![],
            clusters: vec![],
            query_fn: None,
            streaming_output: true,
            histogram_interval: 0,
            search_type: None,
            timezone: None,
            raw_streams: None,
        };
        let ctx = PartitionSqlContext::new("range_test", &req, "range_test", StreamType::Logs)
            .await
            .unwrap();
        collect_stream_files("range_test", None, &ctx)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn test_max_query_range_reported_without_file_list() {
        for (stream, sql, settings) in [
            (
                "single_range",
                r#"SELECT * FROM "single_range" ORDER BY duration DESC"#,
                r#"{"max_query_range":5}"#,
            ),
            (
                "approx_range",
                r#"SELECT * FROM "approx_range" ORDER BY _timestamp DESC"#,
                r#"{"max_query_range":5,"approx_partition":true}"#,
            ),
        ] {
            let files = files_for(stream, sql, settings).await;
            assert_eq!(files.max_query_range_in_hour, 5, "{stream}");
            assert_eq!(files.max_query_range, 5 * 3600 * 1_000_000, "{stream}");
        }
    }
}
