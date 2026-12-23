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

//! Telemetry Advisor I/O: the writer token, its rows, its streams' retention and their reads.

#[cfg(feature = "enterprise")]
pub mod aggregation;
#[cfg(feature = "enterprise")]
pub mod label_merge;
#[cfg(feature = "enterprise")]
mod merge_drops;
#[cfg(feature = "enterprise")]
pub mod port;
pub mod read;
#[cfg(feature = "enterprise")]
pub mod rule_apply;
#[cfg(feature = "enterprise")]
pub mod rule_service;
#[cfg(feature = "enterprise")]
mod rule_undo;
pub mod rules;
pub mod sample_io;
pub mod sensitive_patterns;
#[cfg(feature = "enterprise")]
pub mod service;

use config::{
    QUERY_WITH_NO_LIMIT,
    cluster::LOCAL_NODE,
    ider,
    meta::{
        search::{Request, SearchEventType},
        stream::StreamType,
        telemetry_advisor::{FACTS_STREAM, RETENTION_DAYS, RunSummary, STREAMS},
    },
};
use search_service::{grpc_search::grpc_search, input::SearchInput};
use serde_json::Value;

use crate::ingestion::feature_writer::{self, FeatureWriter, WriterToken, WriterTransport};

/// Made when an org turns the Advisor on, so the first run finds it in every ingester's cache.
pub async fn prepare_writer_token(org_id: &str) {
    // Each run looks the token up again and reports why it could not write, so this only logs.
    if let Err(e) = feature_writer::token(FeatureWriter::TelemetryAdvisor, org_id).await {
        log::warn!("[telemetry_advisor] could not prepare the ingestion token for {org_id}: {e}");
    }
}

/// The summary is a run's last row, so a failed write fails the run.
pub async fn write_run_summary(
    transport: &dyn WriterTransport,
    token: &WriterToken,
    summary: &RunSummary,
) -> Result<(), anyhow::Error> {
    let data = serde_json::to_vec(&[summary])?;
    feature_writer::write(transport, token, FACTS_STREAM, data).await?;
    Ok(())
}

/// Searches one of the Advisor's streams as the Advisor; empty while it lacks any of `columns`.
pub async fn read_rows(
    org_id: &str,
    stream: &str,
    sql: String,
    columns: &[&str],
    start_time: i64,
    end_time: i64,
) -> Result<Vec<Value>, anyhow::Error> {
    let schema = infra::schema::get_cache(org_id, stream, StreamType::Logs).await?;
    if schema.schema().fields().is_empty() || columns.iter().any(|c| !schema.contains_field(c)) {
        return Ok(Vec::new());
    }
    search(org_id, StreamType::Logs, sql, start_time, end_time).await
}

/// Searches a metric stream as the Advisor; the caller checks the user may read it.
#[cfg(feature = "enterprise")]
pub async fn read_metric_rows(
    org_id: &str,
    stream: &str,
    sql: String,
    start_time: i64,
    end_time: i64,
) -> Result<Vec<Value>, anyhow::Error> {
    let schema = infra::schema::get_cache(org_id, stream, StreamType::Metrics).await?;
    if schema.schema().fields().is_empty() {
        return Ok(Vec::new());
    }
    search(org_id, StreamType::Metrics, sql, start_time, end_time).await
}

/// Best effort: a stream is created by its first write, so one not written yet is seeded later.
pub async fn seed_retention(org_id: &str) {
    for stream in STREAMS {
        if let Err(e) = seed_stream_retention(org_id, stream).await {
            log::warn!(
                "[telemetry_advisor] could not seed retention of {stream} for {org_id}: {e}"
            );
        }
    }
}

/// Only an unset retention is seeded, so an admin's own setting is never overwritten.
async fn seed_stream_retention(org_id: &str, stream: &str) -> Result<(), anyhow::Error> {
    let schema = infra::schema::get(org_id, stream, StreamType::Logs).await?;
    if schema.fields().is_empty() {
        return Ok(());
    }
    let mut settings = infra::schema::get_settings(org_id, stream, StreamType::Logs)
        .await
        .map(|settings| (*settings).clone())
        .unwrap_or_default();
    if settings.data_retention != 0 {
        return Ok(());
    }
    settings.data_retention = RETENTION_DAYS;
    schema::save_stream_settings(org_id, stream, StreamType::Logs, settings).await?;
    Ok(())
}

/// A querier leads the search itself; any other node hands it to a Background querier.
async fn search(
    org_id: &str,
    stream_type: StreamType,
    sql: String,
    start_time: i64,
    end_time: i64,
) -> Result<Vec<Value>, anyhow::Error> {
    let request = read_request(sql, start_time, end_time);
    let trace_id = ider::generate_trace_id();
    let input = SearchInput::internal(&trace_id, org_id, stream_type, request);
    let response = if LOCAL_NODE.is_querier() {
        search_service::search(input).await?
    } else {
        grpc_search(input).await?.into_response()?
    };
    if response.is_partial {
        anyhow::bail!("partial result: {}", response.function_error.join(", "));
    }
    Ok(response.hits)
}

/// Tagged `telemetry_advisor`, so the history read's `SELF_SEARCH_FILTER` skips the Advisor's
/// reads.
fn read_request(sql: String, start_time: i64, end_time: i64) -> Request {
    Request::new(sql, start_time, end_time)
        // Every read is bounded by its SQL; the default cap would cut a large org's read-back.
        .with_size(QUERY_WITH_NO_LIMIT)
        .with_search_type(SearchEventType::TelemetryAdvisor)
}

#[cfg(test)]
mod tests {
    use config::meta::telemetry_advisor::FactKind;
    use proto::cluster_rpc::IngestionType;

    use super::*;
    use crate::ingestion::feature_writer::tests::RecordingTransport;

    fn summary(error: Option<&str>) -> RunSummary {
        RunSummary {
            _timestamp: 1_800_000_000_000_000,
            run_id: "run1".to_string(),
            region: "us-east".to_string(),
            kind: FactKind::RunSummary,
            streams_total: 0,
            streams_failed: 0,
            duration_ms: 12,
            error: error.map(str::to_string),
            draw_sampled: None,
            draw_failed: None,
            draw_left: None,
            pattern_days: Some(1),
        }
    }

    #[tokio::test]
    async fn a_run_summary_lands_in_the_facts_stream_as_the_advisor_writer() {
        let transport = RecordingTransport::answering(200);
        let token = WriterToken::for_tests(FeatureWriter::TelemetryAdvisor, "acme", "o2oi_t");
        write_run_summary(&transport, &token, &summary(Some("stage failed")))
            .await
            .unwrap();
        let sent = transport.credentials();
        assert_eq!(sent.len(), 1);
        let (credentials, org, body) = &sent[0];
        assert_eq!(credentials, "telemetry_advisor@system.local:o2oi_t");
        assert_eq!(org, "acme");
        assert_eq!(body.stream_name, FACTS_STREAM);
        assert_eq!(body.ingestion_type, Some(IngestionType::Json as i32));
        let rows: Vec<serde_json::Value> =
            serde_json::from_slice(&body.data.as_ref().unwrap().data).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["kind"], "run_summary");
        assert_eq!(rows[0]["pattern_days"], 1);
        assert_eq!(rows[0]["run_id"], "run1");
        assert_eq!(rows[0]["region"], "us-east");
        assert_eq!(rows[0]["error"], "stage failed");
    }

    #[test]
    fn the_advisor_reads_are_tagged_so_its_history_read_skips_them() {
        let request = read_request("SELECT 1".to_string(), 1, 2);
        assert_eq!(request.search_type, Some(SearchEventType::TelemetryAdvisor));
        assert_eq!(request.query.size, QUERY_WITH_NO_LIMIT);
    }

    #[tokio::test]
    async fn a_refused_write_fails_the_run() {
        let transport = RecordingTransport::answering(500);
        let token = WriterToken::for_tests(FeatureWriter::TelemetryAdvisor, "acme", "o2oi_t");
        assert!(
            write_run_summary(&transport, &token, &summary(None))
                .await
                .is_err()
        );
    }
}
