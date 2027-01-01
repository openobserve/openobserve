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

use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
};

use bytes::Bytes;
use chrono::{TimeZone, Utc};
use config::{
    TIMESTAMP_COL_NAME,
    cluster::LOCAL_NODE,
    get_config,
    meta::{
        alerts::alert,
        promql::*,
        search::{Request, default_use_cache},
        self_reporting::usage::UsageType,
        stream::{StreamParams, StreamPartition, StreamType},
    },
    utils::{
        flatten::format_label_name_cow,
        json,
        schema::format_stream_name,
        sql::{quote_identifier, quote_sql_string},
        time::{now_micros, parse_i64_to_timestamp_micros},
    },
};
use datafusion::arrow::datatypes::Schema;
use db::{self, alerts::alert::cache_stream_key};
use infra::{
    cache::stats,
    errors::{Error, Result},
    schema::SchemaCache,
};
use ingestion_common::IngestUser;
use promql::utils::{absent_label_rejects_all, storage_selector};
use promql_parser::{label::MatchOp, parser};
use proto::prometheus_rpc;
use schema::stream_schema_exists;
use search_service::{
    self,
    input::{CacheMode, SearchInput},
};

use super::{
    columnar, ingest,
    native_histogram::{ExpansionLimits, expand_native_histogram, expands_to_records},
    prom_decode,
};
use crate::{
    common::{
        infra::config::{METRIC_CLUSTER_LEADER, METRIC_CLUSTER_MAP},
        meta::stream::SchemaRecords,
    },
    ingestion::check_ingestion_allowed,
    pipeline::batch_execution::ExecutablePipeline,
};

const SAMPLES_WRITTEN_HEADER: &str = "X-Prometheus-Remote-Write-Samples-Written";
const HISTOGRAMS_WRITTEN_HEADER: &str = "X-Prometheus-Remote-Write-Histograms-Written";
const EXEMPLARS_WRITTEN_HEADER: &str = "X-Prometheus-Remote-Write-Exemplars-Written";

/// The result of a remote-write request that was decoded and processed.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct RemoteWriteOutcome {
    pub written: WrittenCounts,
    /// Set when part of the request was dropped: the spec requires a 400 for a partial write.
    pub rejected: Option<String>,
}

impl RemoteWriteOutcome {
    fn new(total: WrittenCounts, written: WrittenCounts, reason: Option<String>) -> Self {
        let rejected = reason.filter(|_| written != total).map(|reason| {
            format!(
                "not written (samples: {}, histograms: {}, exemplars: {}): {reason}",
                total.samples - written.samples,
                total.histograms - written.histograms,
                total.exemplars - written.exemplars,
            )
        });
        Self { written, rejected }
    }
}

impl From<WrittenCounts> for RemoteWriteOutcome {
    fn from(written: WrittenCounts) -> Self {
        Self {
            written,
            rejected: None,
        }
    }
}

/// What a remote-write request stored, in the units Prometheus counts what it sent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WrittenCounts {
    pub samples: usize,
    pub histograms: usize,
    pub exemplars: usize,
}

impl WrittenCounts {
    /// Prometheus (>= 2.54) reads these on a 400 too, so only the shortfall counts as failed.
    pub fn response_headers(self) -> [(&'static str, String); 3] {
        [
            (SAMPLES_WRITTEN_HEADER, self.samples.to_string()),
            (HISTOGRAMS_WRITTEN_HEADER, self.histograms.to_string()),
            (EXEMPLARS_WRITTEN_HEADER, self.exemplars.to_string()),
        ]
    }
}

/// A record waiting for the write path, with the series hash when this handler computed it.
type PendingRecord = (json::Map<String, json::Value>, i64, Option<u64>);

type JsonDataByStream = HashMap<String, Vec<PendingRecord>>;

struct RecordSink<'a> {
    pipelines: &'a HashMap<String, Vec<ExecutablePipeline>>,
    user_defined_schema: &'a HashMap<String, Option<HashSet<String>>>,
    pipeline_inputs: &'a mut HashMap<String, Vec<(json::Value, i64)>>,
    json_data_by_stream: &'a mut JsonDataByStream,
}

/// HA replica election, run once per request at the first record that will actually be written.
struct HaGate<'a> {
    first_line: &'a mut bool,
    armed: bool,
    cluster_name: &'a str,
    replica_label: &'a str,
    interval: i64,
}

impl HaGate<'_> {
    /// `false` once this replica has lost leadership; the request must then write nothing.
    async fn admit(&mut self) -> bool {
        if !self.armed || !*self.first_line {
            return true;
        }
        *self.first_line = false;
        run_ha_election(self.cluster_name, self.replica_label, self.interval).await
    }
}

pub async fn remote_write(
    org_id: &str,
    body: Bytes,
    user: IngestUser,
) -> std::result::Result<RemoteWriteOutcome, anyhow::Error> {
    // check system resource
    check_ingestion_allowed(org_id, StreamType::Metrics, None).await?;

    let start = std::time::Instant::now();
    let started_at = Utc::now().timestamp_micros();

    let cfg = get_config();
    let dedup_enabled = cfg.prom.dedup_enabled;
    let election_interval = cfg.prom.leader_election_interval * 1000000;
    let mut cluster_name = String::new();
    let mut metric_data_map: HashMap<String, HashMap<String, SchemaRecords>> = HashMap::new();
    let mut metric_schema_map: HashMap<String, SchemaCache> = HashMap::new();
    let mut stream_partitioning_map: HashMap<String, Vec<StreamPartition>> = HashMap::new();

    // Start get user defined schema
    let mut user_defined_schema_map: HashMap<String, Option<HashSet<String>>> = HashMap::new();
    let mut streams_need_original_map: HashMap<String, bool> = HashMap::new();
    let mut streams_need_all_values_map: HashMap<String, bool> = HashMap::new();
    // End get user defined schema

    // associated pipeline
    let mut stream_executable_pipelines: HashMap<String, Vec<ExecutablePipeline>> = HashMap::new();
    let mut stream_pipeline_inputs: HashMap<String, Vec<(json::Value, i64)>> = HashMap::new();

    // realtime alerts
    let mut stream_alerts_map: HashMap<String, Vec<std::sync::Arc<alert::Alert>>> = HashMap::new();
    let mut stream_trigger_map: HashMap<String, Option<ingest::StreamTriggers>> = HashMap::new();

    let decoded = config::utils::snappy::decode_raw_snappy(&body, cfg.limit.req_payload_limit)
        .map_err(|e| anyhow::anyhow!("Invalid snappy compressed data: {e}"))?;
    let request =
        prom_decode::decode(&decoded).map_err(|e| anyhow::anyhow!("Invalid protobuf: {e}"))?;

    // records buffer
    let mut json_data_by_stream: HashMap<String, Vec<_>> = HashMap::new();

    // check if stream is deleting from cache
    let mut stream_delete_status: HashMap<String, bool> = HashMap::new();
    let mut skipped_records: u32 = 0;
    // an over-long stream is skipped, not failed: a partial-write 400 keeps the rest, unretried
    let mut stream_key_checks = ingest::StreamKeyChecks::default();

    // maybe empty, we can return immediately
    if request.timeseries.is_empty() {
        store_metadata(
            org_id,
            request.metadata,
            &metric_schema_map,
            &mut stream_key_checks,
        )
        .await;
        ingest::observe_request(WRITE_ENDPOINT, org_id, &start, http::StatusCode::OK);
        return Ok(RemoteWriteOutcome::default());
    }

    // parse timeseries
    let step_start = std::time::Instant::now();
    let mut first_line = true;

    // Detailed performance tracking
    let mut event_count = 0;
    let mut sample_count = 0;
    let mut exemplar_count = 0;

    // Pre-load all configurations for unique metrics to avoid repeated queries
    let preload_start = std::time::Instant::now();
    let mut unique_metrics = HashSet::new();
    // a request carries far more series than distinct metric names, so each is formatted once
    let mut formatted_names: HashMap<String, String> = HashMap::new();
    let mut total = WrittenCounts::default();
    for event in &request.timeseries {
        total.samples += event.samples.len();
        total.histograms += event.histograms.len();
        total.exemplars += event.exemplars.len();
        if let Some((_, raw_name)) = event.labels.iter().find(|(name, _)| *name == NAME_LABEL) {
            let metric_name = match formatted_names.get(*raw_name) {
                Some(name) => name.clone(),
                None => {
                    let name = format_stream_name(raw_name.to_string());
                    formatted_names.insert(raw_name.to_string(), name.clone());
                    unique_metrics.insert(name.clone());
                    name
                }
            };
            if !event.histograms.is_empty() {
                // native histograms degrade into classic streams; preload those too
                for suffix in CLASSIC_HISTOGRAM_SUFFIXES {
                    unique_metrics.insert(format!("{metric_name}{suffix}"));
                }
            }
            if !event.exemplars.is_empty() {
                let is_bucket = event.labels.iter().any(|(name, _)| *name == BUCKET_LABEL);
                unique_metrics.insert(exemplars_stream_for_series(&metric_name, is_bucket));
            }
        }
    }

    unique_metrics.retain(|name| stream_key_checks.violation(org_id, name).is_none());
    // every deduction below is of items counted once in `total`, so none can underflow
    let mut written = total;
    let mut rejection: Option<String> = None;
    let window = ingest::IngestWindow::now();

    let mut preload_pipeline_time = 0u128;
    let mut preload_uds_time = 0u128;
    let mut preload_schema_time = 0u128;
    let mut preload_alerts_time = 0u128;
    let mut created_streams: HashSet<String> = HashSet::new();

    if !unique_metrics.is_empty() {
        let streams: Vec<StreamParams> = unique_metrics
            .iter()
            .map(|name| StreamParams {
                org_id: org_id.to_owned().into(),
                stream_name: name.to_owned().into(),
                stream_type: StreamType::Metrics,
            })
            .collect();

        // Preload pipelines
        let t = std::time::Instant::now();
        for stream in &streams {
            let stream_name_str: &str = stream.stream_name.as_ref();
            if !stream_executable_pipelines.contains_key(stream_name_str) {
                let pipeline_params =
                    crate::ingestion::get_stream_executable_pipelines(stream).await;
                stream_executable_pipelines.insert(stream.stream_name.to_string(), pipeline_params);
            }
        }
        preload_pipeline_time = t.elapsed().as_micros();

        // Preload UDS
        let t = std::time::Instant::now();
        crate::ingestion::get_uds_and_original_data_streams(
            &streams,
            &mut user_defined_schema_map,
            &mut streams_need_original_map,
            &mut streams_need_all_values_map,
        )
        .await;
        preload_uds_time = t.elapsed().as_micros();

        // Preload schemas
        let t = std::time::Instant::now();
        for stream in &streams {
            let stream_name_str: &str = stream.stream_name.as_ref();
            if !metric_schema_map.contains_key(stream_name_str) {
                let schema_exists = stream_schema_exists(
                    &stream.org_id,
                    &stream.stream_name,
                    stream.stream_type,
                    &mut metric_schema_map,
                )
                .await;
                if !schema_exists.has_fields {
                    created_streams.insert(stream.stream_name.to_string());
                }
            }
        }
        preload_schema_time = t.elapsed().as_micros();

        // Preload partition keys
        for stream in &streams {
            let stream_name_str: &str = stream.stream_name.as_ref();
            if !stream_partitioning_map.contains_key(stream_name_str) {
                let partition_det = crate::ingestion::get_stream_partition_keys(
                    &stream.org_id,
                    &stream.stream_type,
                    &stream.stream_name,
                )
                .await;
                stream_partitioning_map.insert(stream.stream_name.to_string(), partition_det);
            }
        }

        // Preload alerts
        let t = std::time::Instant::now();
        crate::ingestion::get_stream_alerts(&streams, &mut stream_alerts_map).await;
        preload_alerts_time = t.elapsed().as_micros();
    }
    let total_preload_time = preload_start.elapsed().as_micros();

    let mut columnar_streams = columnar::plan_columnar_streams(
        org_id,
        &unique_metrics,
        &metric_schema_map,
        &stream_executable_pipelines,
        &user_defined_schema_map,
        &stream_alerts_map,
        &stream_partitioning_map,
    );

    let mut sink = RecordSink {
        pipelines: &stream_executable_pipelines,
        user_defined_schema: &user_defined_schema_map,
        pipeline_inputs: &mut stream_pipeline_inputs,
        json_data_by_stream: &mut json_data_by_stream,
    };
    for mut event in request.timeseries {
        event_count += 1;
        // get labels
        let mut replica_label = "";

        // a label spelled correctly on the wire is borrowed; only the JSON path copies labels
        let mut label_pairs: Vec<(Cow<'_, str>, Cow<'_, str>)> =
            Vec::with_capacity(event.labels.len());
        // allocated only for a series wide enough that `push_label`'s scan would go quadratic
        let mut label_index: HashMap<String, usize> = HashMap::new();
        for (name, value) in std::mem::take(&mut event.labels) {
            if name == cfg.prom.ha_replica_label {
                replica_label = value;
                continue;
            }
            if name == cfg.prom.ha_cluster_label {
                if cluster_name.is_empty() {
                    cluster_name = format!("{}/{}", org_id, value);
                }
                continue;
            }
            columnar::push_label(
                &mut label_pairs,
                &mut label_index,
                (
                    metric_label_storage_name(format_label_name_cow(name)),
                    Cow::Borrowed(value),
                ),
            );
        }

        let metric_name = match label_pairs
            .iter_mut()
            .find(|(name, _)| name.as_ref() == NAME_LABEL)
        {
            // `__name__` must equal the stream name or `{__name__="..."}` can never match
            Some((_, v)) => {
                let name = match formatted_names.get(v.as_ref()) {
                    Some(name) => name.clone(),
                    None => format_stream_name(v.to_string()),
                };
                if v.as_ref() != name.as_str() {
                    *v = Cow::Owned(name.clone());
                }
                name
            }
            None => continue,
        };

        // check stream if it is deleting
        let is_deleting = match stream_delete_status.get(&metric_name) {
            Some(v) => *v,
            None => {
                let flag = db::compact::retention::is_deleting_stream(
                    org_id,
                    StreamType::Metrics,
                    &metric_name,
                    None,
                );
                stream_delete_status.insert(metric_name.clone(), flag);
                flag
            }
        };

        if is_deleting {
            skipped_records += 1;
            continue;
        }

        if let Some(discard) = drop_out_of_window(&mut event, window, &mut written) {
            rejection.get_or_insert_with(|| discard.message());
        }

        if let Some(reason) = stream_key_checks.violation(org_id, &metric_name) {
            written.samples -= event.samples.len();
            written.histograms -= event.histograms.len();
            written.exemplars -= event.exemplars.len();
            rejection.get_or_insert_with(|| reason.to_string());
            continue;
        }

        // Note: All configurations (pipeline, UDS, schema, partition, alerts) are now pre-loaded
        // before the loop to avoid repeated async queries

        let mut gate = HaGate {
            first_line: &mut first_line,
            armed: dedup_enabled && !cluster_name.is_empty(),
            cluster_name: &cluster_name,
            replica_label,
            interval: election_interval,
        };

        // every sample of a series shares its labels, so the identity is loop-invariant
        let series_hash = super::signature_of_series_labels(&label_pairs);
        let schema = metric_schema_map.get(&metric_name);

        // a label the schema has not seen goes down the JSON path, which evolves the schema
        if event.histograms.is_empty()
            && let Some(columnar) = columnar_streams.get_mut(&metric_name)
            && let Some(label_bytes) = columnar.resolve_columns(&label_pairs)
        {
            sample_count += event.samples.len();
            // no iterator may live across this await, or the handler loses axum's `Handler` bound
            let has_writable = event
                .samples
                .iter()
                .any(|s| sample_cell(s.value, schema).is_some());
            if has_writable && !gate.admit().await {
                ingest::observe_request(WRITE_ENDPOINT, org_id, &start, http::StatusCode::OK);
                // deduplicated data counts as written, or every non-leader request reads as failed
                return Ok(total.into());
            }
            for sample in &event.samples {
                if let Some(value) = sample_cell(sample.value, schema) {
                    let timestamp = parse_i64_to_timestamp_micros(sample.timestamp);
                    columnar.append(&label_pairs, label_bytes, value, timestamp, series_hash);
                }
            }
            if event.exemplars.is_empty() {
                continue;
            }
            // only the exemplar rows are left for the JSON path
            event.samples.clear();
        }

        let mut labels: json::Map<String, json::Value> =
            json::Map::with_capacity(label_pairs.len() + 3);
        for (name, value) in label_pairs {
            labels.insert(name.into_owned(), json::Value::String(value.into_owned()));
        }
        // a pipeline rewrites the labels the identity derives from, UDS trimming drops some of them
        let known_hash = (!stream_executable_pipelines
            .get(&metric_name)
            .is_some_and(|v| !v.is_empty())
            && !matches!(user_defined_schema_map.get(&metric_name), Some(Some(_))))
        .then_some(series_hash);

        // parse samples
        let sample_total = event.samples.len();
        let can_move_labels = event.histograms.is_empty() && event.exemplars.is_empty();
        for (sample_idx, sample) in event.samples.into_iter().enumerate() {
            sample_count += 1;
            let Some(sample_val) = sample_cell(sample.value, schema) else {
                continue;
            };

            if !gate.admit().await {
                // do not accept any entries for this request
                ingest::observe_request(WRITE_ENDPOINT, org_id, &start, http::StatusCode::OK);
                return Ok(total.into());
            }

            let timestamp = parse_i64_to_timestamp_micros(sample.timestamp);
            // the last sample owns the label set outright; nothing reads it afterwards
            let value = if can_move_labels && sample_idx + 1 == sample_total {
                build_metric_record(std::mem::take(&mut labels), sample_val, timestamp)
            } else {
                build_metric_record(labels.clone(), sample_val, timestamp)
            };

            // ready to be buffered for downstream processing
            buffer_metric_record(
                &metric_name,
                json::Value::Object(value),
                timestamp,
                known_hash,
                &mut sink,
            );
        }

        if !event.histograms.is_empty() {
            // `_sum` may still be stored, but a histogram missing its buckets is not written
            let expandable = event
                .histograms
                .iter()
                .filter(|hp| expands_to_records(hp))
                .count();
            if expandable > 0
                && let Some(reason) = CLASSIC_HISTOGRAM_SUFFIXES.iter().find_map(|suffix| {
                    let stream = format!("{metric_name}{suffix}");
                    stream_key_checks
                        .violation(org_id, &stream)
                        .map(str::to_string)
                })
            {
                written.histograms -= expandable;
                rejection.get_or_insert(reason);
            }
            match buffer_native_histograms(
                &event.histograms,
                &labels,
                &metric_name,
                ExpansionLimits::from_config(&cfg),
                &mut gate,
                &mut sink,
            )
            .await
            {
                Some(counted) => sample_count += counted,
                None => {
                    ingest::observe_request(WRITE_ENDPOINT, org_id, &start, http::StatusCode::OK);
                    return Ok(total.into());
                }
            }
        }

        // Prometheus sends an exemplar as a series entry of its own, usually without a sample
        if event.exemplars.is_empty() {
            continue;
        }
        exemplar_count += event.exemplars.len();
        let exemplars_stream =
            exemplars_stream_for_series(&metric_name, labels.contains_key(BUCKET_LABEL));
        if let Some(reason) = stream_key_checks.violation(org_id, &exemplars_stream) {
            written.exemplars -= event.exemplars.len();
            rejection.get_or_insert_with(|| reason.to_string());
            continue;
        }
        let rows = exemplar_records(std::mem::take(&mut labels), &event.exemplars);
        if !rows.is_empty() && !gate.admit().await {
            ingest::observe_request(WRITE_ENDPOINT, org_id, &start, http::StatusCode::OK);
            return Ok(total.into());
        }
        for (record, timestamp) in rows {
            buffer_metric_record(
                &exemplars_stream,
                json::Value::Object(record),
                timestamp,
                None,
                &mut sink,
            );
        }
    }

    // warn if any records were skipped due to streams being deleted
    if skipped_records > 0 {
        log::warn!(
            "[METRICS:PROM] Skipped {skipped_records} records due to streams being deleted, org_id: {org_id}"
        );
    }

    let parse_timeseries_ms = step_start.elapsed().as_millis();

    // Detailed performance logging
    if parse_timeseries_ms > 200 {
        let parse_timeseries_us = parse_timeseries_ms * 1000;
        let other_time = parse_timeseries_us.saturating_sub(total_preload_time);

        log::info!(
            "[remote_write] org: {org_id}, parse timeseries took: {parse_timeseries_ms} ms, streams: {} (events: {event_count}, samples: {sample_count}, exemplars: {exemplar_count}) | \
            preload_total={:.1}ms (pipeline={:.1}ms, uds={:.1}ms, schema={:.1}ms, alerts={:.1}ms), other={:.1}ms",
            unique_metrics.len(),
            total_preload_time as f64 / 1000.0,
            preload_pipeline_time as f64 / 1000.0,
            preload_uds_time as f64 / 1000.0,
            preload_schema_time as f64 / 1000.0,
            preload_alerts_time as f64 / 1000.0,
            other_time as f64 / 1000.0,
        );
    }

    let (pipeline_outputs, failures) = ingest::run_pipelines(
        org_id,
        &stream_executable_pipelines,
        stream_pipeline_inputs,
        sample_timestamp,
        &user_defined_schema_map,
        &mut stream_partitioning_map,
    )
    .await;
    for failure in failures {
        match failure {
            // the response stays a full write; the drop shows on the pipeline's error list
            ingest::PipelineFailure::DroppedOutputs { error, .. } => {
                usage_reporting::publish_error(*error).await
            }
            ingest::PipelineFailure::MissingInputs { .. }
            | ingest::PipelineFailure::Batch { .. } => {}
        }
    }
    for (stream_name, records) in pipeline_outputs {
        // a pipeline rewrote the labels, so the series hash is recomputed from its output
        json_data_by_stream.entry(stream_name).or_default().extend(
            records
                .into_iter()
                .map(|(record, timestamp)| (record, timestamp, None)),
        );
    }
    // histogram bucket, exemplar and pipeline output streams can be too long when the metric fits
    stream_key_checks.drop_unstorable(org_id, &mut json_data_by_stream);

    let step_start = std::time::Instant::now();
    for (stream_name, mut json_data) in json_data_by_stream {
        finish_identity_columns(&mut json_data);
        let has_uds = matches!(user_defined_schema_map.get(&stream_name), Some(Some(_)));
        let min_timestamp = json_data.iter().map(|(_, ts, _)| *ts).min().unwrap_or(0);
        let (schema, schema_key) = ingest::resolve_batch_schema(
            org_id,
            &stream_name,
            &mut metric_schema_map,
            &mut json_data,
            |(record, ..)| record,
            min_timestamp,
            has_uds,
        )
        .await?;

        let alerts =
            stream_alerts_map.get(&cache_stream_key(org_id, StreamType::Metrics, &stream_name));
        let partition_keys = stream_partitioning_map.get(&stream_name);
        let triggers = ingest::buffer_stream_records(
            org_id,
            json_data
                .into_iter()
                .map(|(record, timestamp, _)| (record, timestamp)),
            &schema,
            &schema_key,
            partition_keys,
            alerts,
            metric_data_map.entry(stream_name.clone()).or_default(),
        )
        .await;
        if triggers.is_some() {
            stream_trigger_map.insert(stream_name, triggers);
        }
    }
    let elapsed_ms = step_start.elapsed().as_millis();
    if elapsed_ms > 200 {
        log::info!(
            "[remote_write] org: {org_id}, build records and schema check took: {elapsed_ms} ms",
        );
    }

    // write data to wal
    let step_start = std::time::Instant::now();

    let entries_by_stream = ingest::entries_by_stream(org_id, metric_data_map, columnar_streams)?;
    let first_data_streams = created_streams_with_entries(&created_streams, &entries_by_stream);

    let timings = ingest::write_streams(
        org_id,
        entries_by_stream,
        &stream_executable_pipelines,
        &user,
        UsageType::PrometheusRemoteWrite,
        &start,
        started_at,
    )
    .await?;
    let elapsed_ms = step_start.elapsed().as_micros();
    if elapsed_ms > 200_000 {
        let other_time = elapsed_ms
            - timings.get_writer_micros
            - timings.write_micros
            - timings.report_stats_micros
            - timings.deletion_check_micros;

        log::info!(
            "[remote_write] org: {org_id}, write to WAL took: {} ms (streams: {}) | \
            breakdown: deletion_check={:.1}ms, get_writer={:.1}ms, write_file={:.1}ms, report_stats={:.1}ms, other={:.1}ms",
            elapsed_ms as f64 / 1000.0,
            timings.streams,
            timings.deletion_check_micros as f64 / 1000.0,
            timings.get_writer_micros as f64 / 1000.0,
            timings.write_micros as f64 / 1000.0,
            timings.report_stats_micros as f64 / 1000.0,
            other_time as f64 / 1000.0,
        );
    }

    for stream_name in first_data_streams {
        crate::onboarding::on_user_stream_created(org_id, StreamType::Metrics, &stream_name);
    }

    // a new histogram's streams exist only once the samples of this request are stored
    store_metadata(
        org_id,
        request.metadata,
        &metric_schema_map,
        &mut stream_key_checks,
    )
    .await;

    let outcome = RemoteWriteOutcome::new(total, written, rejection);
    let status = match outcome.rejected {
        Some(_) => http::StatusCode::BAD_REQUEST,
        None => http::StatusCode::OK,
    };
    ingest::observe_request(WRITE_ENDPOINT, org_id, &start, status);
    ingest::spawn_triggers(stream_trigger_map);

    let total_ms = start.elapsed().as_millis();
    if total_ms > 1000 {
        log::info!("[remote_write] org: {org_id}, total time: {total_ms} ms");
    }

    Ok(outcome)
}

/// The sample timestamp of a pipeline output that no input sample stands behind.
pub(super) fn sample_timestamp(record: &json::Map<String, json::Value>) -> anyhow::Result<i64> {
    record
        .get(TIMESTAMP_COL_NAME)
        .and_then(json::Value::as_i64)
        .ok_or_else(|| anyhow::anyhow!("{TIMESTAMP_COL_NAME} is missing or not an integer"))
}

/// Metadata per metric name, read only from streams `readable` accepts; the limit counts metrics.
pub async fn get_metadata(
    org_id: &str,
    req: RequestMetadata,
    readable: impl Fn(&str) -> bool,
) -> Result<ResponseMetadata> {
    if req.limit == Some(0) {
        return Ok(hashbrown::HashMap::new());
    }

    let stream_type = StreamType::Metrics;

    if let Some(metric_name) = req.metric {
        let mut resp = hashbrown::HashMap::new();
        let sources = metadata_streams(org_id, &metric_name).await;
        if let Some(source) = sources.iter().find(|stream| readable(stream)) {
            let schema = infra::schema::get(org_id, source, stream_type).await?;
            if schema != Schema::empty() {
                // delegate rather than parse the blob a second time. The duplicate parse this
                // replaces had its own `panic!("BUG: failed to parse ...")`, so one corrupt schema
                // entry took the process down; and a second parser is a second thing to keep in
                // step with the shared reader, which is where a historically JSON-quoted family
                // name gets normalised.
                let metadata = super::get_prom_metadata_from_schema(&schema)
                    .filter(|metadata| !metadata.is_family_of(&metric_name));
                resp.insert(metric_name, metadata.into_iter().map(Into::into).collect());
            }
        }
        return Ok(resp);
    }

    match db::schema::list(org_id, Some(stream_type), true).await {
        Err(error) => {
            tracing::error!(%stream_type, ?error, "failed to get metrics' stream schemas");
            Err(Error::Message(format!(
                "failed to get metrics' stream schemas: {error}"
            )))
        }
        Ok(mut stream_schemas) => {
            // a metric's own stream sorts before its members, so its own metadata wins
            stream_schemas.sort_by(|a, b| a.stream_name.cmp(&b.stream_name));
            let described = stream_schemas
                .into_iter()
                .filter(|v| readable(&v.stream_name))
                .filter_map(|v| {
                    let metadata = super::get_prom_metadata_from_schema(&v.schema)?;
                    Some((v.stream_name, metadata))
                });
            // HACK: the implementation returns at most one metadata object per metric.
            // This differs from Prometheus, which [supports] multiple metadata objects per
            // metric.
            //
            // [supports]: https://prometheus.io/docs/prometheus/latest/querying/api/#querying-metric-metadata
            let mut metrics = BTreeMap::new();
            for (stream, metadata) in described {
                let metric = if metadata.is_family_of(&stream) {
                    metadata.metric_family_name.clone()
                } else {
                    stream
                };
                metrics.entry(metric).or_insert(metadata);
            }
            // a member described before its family was is listed under the family only
            let members: HashSet<String> = metrics
                .iter()
                .filter(|(_, metadata)| metadata.metric_type.is_family())
                .flat_map(|(metric, _)| family_streams(metric).into_iter().skip(1))
                .collect();
            Ok(metrics
                .into_iter()
                .filter(|(metric, _)| !members.contains(metric))
                .take(req.limit.unwrap_or(usize::MAX))
                .map(|(metric, metadata)| (metric, vec![metadata.into()]))
                .collect())
        }
    }
}

/// The streams whose stored metadata describes `metric`, its own first; `metric` when none does.
pub async fn metadata_streams(org_id: &str, metric: &str) -> Vec<String> {
    let mut streams = vec![];
    for stream in family_streams(metric) {
        let schema =
            infra::schema::get_stream_schema_from_cache(org_id, &stream, StreamType::Metrics).await;
        let metadata = schema.and_then(|schema| super::get_prom_metadata_from_schema(&schema));
        if metadata.is_some_and(|m| stream == metric || m.is_family_of(&stream)) {
            streams.push(stream);
        }
    }
    if streams.is_empty() {
        streams.push(metric.to_string());
    }
    streams
}

/// The streams a histogram or summary may have: its plain name, where a summary's quantile rows
/// live, then the suffixed ones. A source whose sum is always NaN writes no `_sum` stream.
fn family_streams(metric: &str) -> [String; 4] {
    let [bucket, count, sum] = CLASSIC_HISTOGRAM_SUFFIXES;
    ["", bucket, count, sum].map(|suffix| format!("{metric}{suffix}"))
}

/// Default lookback when `start` is omitted, for series and non-`__name__` label values.
///
/// The Prometheus spec makes `start`/`end` optional (defaulting to the full
/// TSDB range), but an unbounded range is rejected by the file_list layer and
/// would mean a full-retention scan. 24h keeps low-frequency metrics (daily
/// jobs) discoverable while bounding the query cost.
const DEFAULT_SERIES_LOOKBACK_MICROS: i64 = 24 * 3600 * 1_000_000;

const WRITE_ENDPOINT: &str = "/prometheus/api/v1/write";

// fallback hash exclusions: an exemplar row hashes as its series, whatever its `exemplars` holds
const PENDING_HASH_EXCLUDED: &[&str] = &[VALUE_LABEL, EXEMPLARS_LABEL];

fn normalize_series_time_range(start: i64, end: i64) -> (i64, i64) {
    let end = if end <= 0 { now_micros() } else { end };
    let start = if start <= 0 {
        end - DEFAULT_SERIES_LOOKBACK_MICROS
    } else {
        start
    };
    (start, end)
}

fn metadata_search_request(sql: String, start: i64, end: i64) -> Request {
    let (start, end) = normalize_series_time_range(start, end);
    Request::new(sql, start, end).with_size(1000)
}

pub async fn get_series(
    org_id: &str,
    selector: Option<parser::VectorSelector>,
    start: i64,
    end: i64,
) -> Result<Vec<serde_json::Value>> {
    let metric_name = match selector.as_ref().and_then(try_into_metric_name) {
        Some(name) => name,
        None => {
            // HACK: in the ideal world we would have queried all the metric streams
            return Ok(vec![]);
        }
    };

    let schema = infra::schema::get(org_id, &metric_name, StreamType::Metrics)
        .await
        // `db::schema::get` never fails, so it's safe to unwrap
        .unwrap();

    let selector = selector.map(storage_selector);
    if selector_matches_nothing(&schema, selector.as_ref()) {
        return Ok(vec![]);
    }
    let Some(sql) = series_sql(&metric_name, &schema, selector.as_ref()) else {
        return Ok(vec![]);
    };

    let req = metadata_search_request(sql, start, end);
    let input = SearchInput::internal("", org_id, StreamType::Metrics, req)
        .with_cache(CacheMode::from_flags(default_use_cache(), false));
    let series = match search_service::search(input).await {
        Err(err) => {
            log::error!("search series error: org_id: {org_id}, error: {err}");
            return Err(err);
        }
        Ok(resp) => resp
            .hits
            .into_iter()
            .map(|mut val| {
                if let Some(map) = val.as_object_mut() {
                    map.remove(HASH_LABEL);
                    let fields = std::mem::take(map);
                    map.extend(fields.into_iter().map(|(name, value)| {
                        let logical_name = metric_label_logical_name(&name);
                        let name = if logical_name == name {
                            name
                        } else {
                            logical_name.to_string()
                        };
                        (name, value)
                    }));
                }
                val
            })
            .collect(),
    };
    Ok(series)
}

pub async fn get_labels(
    org_id: &str,
    selector: Option<parser::VectorSelector>,
    start: i64,
    end: i64,
) -> Result<Vec<String>> {
    let opt_metric_name = selector.as_ref().and_then(try_into_metric_name);
    let stream_schemas = match db::schema::list(org_id, Some(StreamType::Metrics), true).await {
        Err(_) => return Ok(vec![]),
        Ok(schemas) => schemas,
    };
    let mut label_names = hashbrown::HashSet::new();
    for schema in stream_schemas {
        if let Some(ref metric_name) = opt_metric_name
            && *metric_name != schema.stream_name
        {
            // Client has requested a particular metric name, but this stream is
            // not it.
            continue;
        }
        let stats = stats::get_stream_stats(org_id, &schema.stream_name, StreamType::Metrics);
        if stats.time_range_intersects(start, end) {
            let field_names = schema
                .schema
                .fields()
                .iter()
                .map(|f| f.name())
                .filter(|s| !is_metrics_hash_excluded_label(s))
                .map(|name| metric_label_logical_name(name).to_string());
            label_names.extend(field_names);
        }
    }
    let mut label_names = label_names.into_iter().collect::<Vec<_>>();
    label_names.sort();
    Ok(label_names)
}

pub async fn get_label_values(
    org_id: &str,
    label_name: String,
    selector: Option<parser::VectorSelector>,
    start: i64,
    end: i64,
) -> Result<Vec<String>> {
    let stream_type = StreamType::Metrics;

    if label_name == NAME_LABEL {
        let sel = selector.as_ref();
        if let Some(sel) = sel {
            validate_name_label_values_selector(sel)?;
        }

        // Bare selectors store the metric in selector.name rather than in matchers.
        let metric_name = sel
            .and_then(|sel| sel.name.as_deref())
            .filter(|name| !name.is_empty());
        let name_matchers = sel
            .map(|sel| sel.matchers.matchers.as_slice())
            .unwrap_or_default();

        let mut stream_schemas = db::schema::list(org_id, Some(stream_type), false)
            .await
            .unwrap_or_default();
        stream::drop_metadata_only_streams(&mut stream_schemas);
        let mut label_values = Vec::with_capacity(stream_schemas.len());
        for schema in stream_schemas {
            if metric_name.is_some_and(|name| name != schema.stream_name)
                || !name_matchers
                    .iter()
                    .all(|matcher| matcher.is_match(&schema.stream_name))
            {
                continue;
            }
            let stats = stats::get_stream_stats(org_id, &schema.stream_name, stream_type);
            if stats.time_range_intersects(start, end) {
                label_values.push(schema.stream_name)
            }
        }
        label_values.sort();
        return Ok(label_values);
    }

    let metric_name = label_values_metric_name(selector.as_ref())?;

    let schema = infra::schema::get(org_id, &metric_name, stream_type)
        .await
        // `db::schema::get` never fails, so it's safe to unwrap
        .unwrap();
    let label_name = metric_label_storage_name(Cow::Owned(label_name)).into_owned();
    let selector = selector.map(storage_selector);
    if schema.field_with_name(&label_name).is_err()
        || is_metrics_hash_excluded_label(&label_name)
        || selector_matches_nothing(&schema, selector.as_ref())
    {
        return Ok(vec![]);
    }

    let sql = metadata_sql(&metric_name, &[&label_name], &schema, selector.as_ref());

    let req = metadata_search_request(sql, start, end);
    let input = SearchInput::internal("", org_id, stream_type, req)
        .with_cache(CacheMode::from_flags(default_use_cache(), false));
    let mut label_values = match search_service::search(input).await {
        Ok(resp) => resp
            .hits
            .iter()
            .filter_map(|v| v.as_object().and_then(|map| map.get(&label_name)))
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect::<Vec<_>>(),
        Err(err) => {
            log::error!("search values error: org_id: {org_id}, error: {err:?}");
            return Err(err);
        }
    };
    label_values.sort();
    label_values.dedup();
    Ok(label_values)
}

pub fn label_values_metric_name(selector: Option<&parser::VectorSelector>) -> Result<String> {
    let metric_name = selector.and_then(try_into_metric_name);
    metric_name.ok_or_else(|| {
        Error::Message(
            "match[] must specify a metric for label values, e.g. match[]=up; querying all metrics streams is not supported"
                .to_owned(),
        )
    })
}

pub fn try_into_metric_name(selector: &parser::VectorSelector) -> Option<String> {
    if let Some(name) = &selector.name {
        return (!name.is_empty()).then(|| name.clone());
    }
    selector
        .matchers
        .find_matchers(NAME_LABEL)
        .into_iter()
        .find(|matcher| matches!(matcher.op, MatchOp::Equal) && !matcher.value.is_empty())
        .map(|matcher| matcher.value)
}

pub fn validate_name_label_values_selector(selector: &parser::VectorSelector) -> Result<()> {
    if !selector.matchers.or_matchers.is_empty() {
        return Err(Error::Message(
            "match[] with OR matchers is not supported for __name__ label values".to_owned(),
        ));
    }
    if selector
        .matchers
        .matchers
        .iter()
        .any(|m| m.name != NAME_LABEL)
    {
        return Err(Error::Message(
            "match[] with non-__name__ label filters is not supported for __name__ label values"
                .to_owned(),
        ));
    }
    Ok(())
}

fn selector_matches_nothing(schema: &Schema, selector: Option<&parser::VectorSelector>) -> bool {
    selector.is_some_and(|selector| {
        selector
            .matchers
            .matchers
            .iter()
            .any(|mat| absent_label_rejects_all(schema, mat))
    })
}

fn series_sql(
    metric_name: &str,
    schema: &Schema,
    selector: Option<&parser::VectorSelector>,
) -> Option<String> {
    let mut columns = vec![HASH_LABEL];
    columns.extend(
        schema
            .fields()
            .iter()
            .map(|f| f.name().as_str())
            .filter(|name| !is_metrics_hash_excluded_label(name)),
    );
    (columns.len() > 1).then(|| metadata_sql(metric_name, &columns, schema, selector))
}

fn metadata_sql(
    metric_name: &str,
    columns: &[&str],
    schema: &Schema,
    selector: Option<&parser::VectorSelector>,
) -> String {
    let columns = columns
        .iter()
        .map(|name| quote_identifier(name))
        .collect::<Vec<_>>();
    let mut sql = format!(
        "SELECT DISTINCT {} FROM {}",
        columns.join(", "),
        quote_identifier(metric_name)
    );
    let predicates = selector
        .into_iter()
        .flat_map(|selector| &selector.matchers.matchers)
        .filter(|mat| {
            // The stored metric name can differ from the stream selected by __name__.
            mat.name != TIMESTAMP_COL_NAME
                && mat.name != VALUE_LABEL
                && mat.name != NAME_LABEL
                && schema.field_with_name(&mat.name).is_ok()
        })
        .map(|mat| {
            let name = quote_identifier(&mat.name);
            // the parser's regex is anchored as `^(?:...)$`; `re_match` searches anywhere
            let value = match &mat.op {
                MatchOp::Re(regex) | MatchOp::NotRe(regex) => quote_sql_string(regex.as_str()),
                MatchOp::Equal | MatchOp::NotEqual => quote_sql_string(&mat.value),
            };
            let predicate = match &mat.op {
                MatchOp::Equal => format!("{name} = {value}"),
                MatchOp::NotEqual => format!("{name} != {value}"),
                MatchOp::Re(_) => format!("re_match({name}, {value})"),
                MatchOp::NotRe(_) => format!("re_not_match({name}, {value})"),
            };
            // A NULL label is an absent label, which PromQL reads as "".
            if mat.is_match("") {
                format!("({name} IS NULL OR {predicate})")
            } else {
                predicate
            }
        })
        .collect::<Vec<_>>();
    if !predicates.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&predicates.join(" AND "));
    }
    sql
}

/// Stores the metadata a request carries, `schemas` being what its samples left in the streams.
async fn store_metadata(
    org_id: &str,
    metadata_items: Vec<prometheus_rpc::MetricMetadata>,
    schemas: &HashMap<String, SchemaCache>,
    stream_key_checks: &mut ingest::StreamKeyChecks,
) {
    // parse metadata
    for item in metadata_items {
        let metric_name = format_stream_name(item.metric_family_name.to_string());
        if stream_key_checks.violation(org_id, &metric_name).is_some() {
            continue;
        }
        let metric_type: MetricType = item.r#type().into();
        let is_family = metric_type.is_family();
        let metadata = Metadata {
            // a member stream is matched to its family by name, so both carry the stream spelling
            metric_family_name: if is_family {
                metric_name.clone()
            } else {
                item.metric_family_name.clone()
            },
            metric_type,
            help: item.help.clone(),
            unit: item.unit.clone(),
        };
        let streams = if is_family {
            family_streams(&metric_name).to_vec()
        } else {
            vec![metric_name]
        };
        for stream_name in streams {
            // never the DB: a family lacks some streams for good, and each miss would read it
            let schema = match schemas.get(&stream_name) {
                Some(schema) => schema.schema().as_ref().clone(),
                None => infra::schema::get_stream_schema_from_cache(
                    org_id,
                    &stream_name,
                    StreamType::Metrics,
                )
                .await
                .unwrap_or_else(Schema::empty),
            };
            let has_no_rows = schema.fields().is_empty();
            if schema.metadata().contains_key(METADATA_LABEL) || (is_family && has_no_rows) {
                // already has metadata, or would be created empty, skip
                continue;
            }
            let mut extra_metadata: HashMap<String, String> = HashMap::new();
            extra_metadata.insert(
                METADATA_LABEL.to_string(),
                json::to_string(&metadata).unwrap(),
            );
            log::info!("Metadata for stream {org_id}/metrics/{stream_name} needs to be updated");
            if let Err(e) = ::schema::update_stream_metadata(
                org_id,
                &stream_name,
                StreamType::Metrics,
                extra_metadata,
            )
            .await
            {
                log::error!("Error updating metadata for stream: {org_id}/{stream_name}, err: {e}");
            }
        }
    }
}

/// Fills in `__hash__` and `_timestamp`, so the schema below sees the fields that get written.
fn finish_identity_columns(json_data: &mut [PendingRecord]) {
    for (val_map, timestamp, known_hash) in json_data.iter_mut() {
        // a `__hash__` the handler did not compute is an input field and gets overwritten
        let hash = known_hash
            .unwrap_or_else(|| super::signature_without_labels(val_map, PENDING_HASH_EXCLUDED));
        val_map.insert(HASH_LABEL.to_string(), json::Value::Number(hash.into()));
        val_map.insert(
            TIMESTAMP_COL_NAME.to_string(),
            json::Value::Number((*timestamp).into()),
        );
    }
}

/// Streams this request created that its write gave at least one entry; a NaN-only series has none.
fn created_streams_with_entries<T>(
    created: &HashSet<String>,
    entries_by_stream: &HashMap<String, Vec<T>>,
) -> Vec<String> {
    created
        .iter()
        .filter(|name| entries_by_stream.get(*name).is_some_and(|e| !e.is_empty()))
        .cloned()
        .collect()
}

/// Removes a series' samples, histograms and exemplars outside the ingest window, uncounting
/// them from `written`; returns why the first one was dropped.
fn drop_out_of_window(
    event: &mut prom_decode::TimeSeries<'_>,
    window: ingest::IngestWindow,
    written: &mut WrittenCounts,
) -> Option<ingest::WindowDiscard> {
    let mut first = None;
    let mut keep = |timestamp: i64| match window.discard(parse_i64_to_timestamp_micros(timestamp)) {
        Some(discard) => {
            first.get_or_insert(discard);
            false
        }
        None => true,
    };
    let before = (
        event.samples.len(),
        event.histograms.len(),
        event.exemplars.len(),
    );
    event.samples.retain(|s| keep(s.timestamp));
    event.histograms.retain(|h| keep(h.timestamp));
    event.exemplars.retain(|e| keep(e.timestamp));
    written.samples -= before.0 - event.samples.len();
    written.histograms -= before.1 - event.histograms.len();
    written.exemplars -= before.2 - event.exemplars.len();
    first
}

/// A sample's `value` cell, `None` for no row; a marker needs the `value` column samples create.
fn sample_cell(value: f64, schema: Option<&SchemaCache>) -> Option<Option<f64>> {
    let cell = super::sanitize_metric_value(value).row_value()?;
    (cell.is_some() || ingest::has_value_column(schema)).then_some(cell)
}

/// `value: None` is a stale marker, written as a NULL `value`.
fn build_metric_record(
    mut record: json::Map<String, json::Value>,
    value: Option<f64>,
    timestamp: i64,
) -> json::Map<String, json::Value> {
    record.insert(
        VALUE_LABEL.to_string(),
        value
            .and_then(json::Number::from_f64)
            .map_or(json::Value::Null, json::Value::Number),
    );
    record.insert(
        TIMESTAMP_COL_NAME.to_string(),
        json::Value::Number(timestamp.into()),
    );
    record
}

/// A histogram bucket's exemplars live with its family, where OTLP writes a histogram's; the
/// `le` label is what makes a `_bucket` series a bucket rather than a metric named like one.
fn exemplars_stream_for_series(metric_name: &str, is_bucket: bool) -> String {
    match histogram_family(metric_name) {
        Some(family) if is_bucket => exemplars_stream_name(family),
        _ => exemplars_stream_name(metric_name),
    }
}

/// One row per exemplar for the metric's exemplar stream: the series labels, the exemplar's
/// own value and time, and the `exemplars` string the exemplar loader parses.
fn exemplar_records(
    mut labels: json::Map<String, json::Value>,
    exemplars: &[prom_decode::Exemplar<'_>],
) -> Vec<(json::Map<String, json::Value>, i64)> {
    let last = exemplars.len().saturating_sub(1);
    exemplars
        .iter()
        .enumerate()
        .filter_map(|(idx, exemplar)| {
            let value = super::sanitize_metric_value(exemplar.value).value()?;
            let timestamp = parse_i64_to_timestamp_micros(exemplar.timestamp);
            let mut entry = json::Map::with_capacity(exemplar.labels.len() + 2);
            for (name, val) in &exemplar.labels {
                entry.insert((*name).to_string(), json::Value::String((*val).to_string()));
            }
            let entry = json::Value::Object(build_metric_record(entry, Some(value), timestamp));
            // the last row owns the label set; nothing reads it afterwards
            let labels = if idx == last {
                std::mem::take(&mut labels)
            } else {
                labels.clone()
            };
            let mut record = build_metric_record(labels, Some(value), timestamp);
            record.insert(
                EXEMPLARS_LABEL.to_string(),
                json::Value::String(json::Value::Array(vec![entry]).to_string()),
            );
            Some((record, timestamp))
        })
        .collect()
}

fn buffer_metric_record(
    metric_name: &str,
    mut value: json::Value,
    timestamp: i64,
    known_hash: Option<u64>,
    sink: &mut RecordSink<'_>,
) {
    if sink
        .pipelines
        .get(metric_name)
        .is_some_and(|v| !v.is_empty())
    {
        // buffer to pipeline for batch processing
        sink.pipeline_inputs
            .entry(metric_name.to_owned())
            .or_default()
            .push((value, timestamp));
    } else {
        // get json object
        let mut local_val = match value.take() {
            json::Value::Object(val) => val,
            _ => unreachable!(),
        };

        if let Some(Some(fields)) = sink.user_defined_schema.get(metric_name) {
            local_val = crate::ingestion::refactor_map(local_val, fields);
        }

        // buffer to downstream processing directly
        sink.json_data_by_stream
            .entry(metric_name.to_owned())
            .or_default()
            .push((local_val, timestamp, known_hash));
    }
}

/// `None` means this replica lost the HA election, so the request must write nothing.
async fn buffer_native_histograms(
    histograms: &[prometheus_rpc::Histogram],
    labels: &json::Map<String, json::Value>,
    metric_name: &str,
    limits: ExpansionLimits,
    gate: &mut HaGate<'_>,
    sink: &mut RecordSink<'_>,
) -> Option<usize> {
    // one stream name + label template per derived stream, not one per record
    let mut derived_streams = CLASSIC_HISTOGRAM_SUFFIXES.map(|suffix| {
        let mut hist_labels = labels.clone();
        if let Some(json::Value::String(name)) = hist_labels.get_mut(NAME_LABEL) {
            name.push_str(suffix);
        }
        (format!("{metric_name}{suffix}"), hist_labels)
    });
    let mut counted = 0;
    for hp in histograms {
        counted += 1;
        let records = expand_native_histogram(hp, limits);
        if records.is_empty() {
            // unsupported schema or stale marker: nothing will be written
            continue;
        }
        if !gate.admit().await {
            return None;
        }
        let timestamp = parse_i64_to_timestamp_micros(hp.timestamp);
        for (suffix, le, value) in records {
            let Some(value) = super::sanitize_metric_value(value).value() else {
                continue;
            };
            let idx = CLASSIC_HISTOGRAM_SUFFIXES
                .iter()
                .position(|s| *s == suffix)
                .unwrap();
            let (stream_name, hist_labels) = &mut derived_streams[idx];
            if let Some(le) = le {
                hist_labels.insert(BUCKET_LABEL.to_string(), json::Value::String(le));
            }
            let record = build_metric_record(hist_labels.clone(), Some(value), timestamp);
            buffer_metric_record(
                stream_name,
                json::Value::Object(record),
                timestamp,
                None,
                sink,
            );
        }
    }
    Some(counted)
}

/// Looks up the current leader state and runs leader election for this replica.
/// Requests without a replica label are always accepted.
async fn run_ha_election(cluster_name: &str, replica_label: &str, election_interval: i64) -> bool {
    if replica_label.is_empty() {
        return true;
    }
    let (has_entry, last_received) = match METRIC_CLUSTER_LEADER.read().await.get(cluster_name) {
        Some(leader) => (true, leader.last_received),
        None => (false, 0),
    };
    prom_ha_handler(
        has_entry,
        cluster_name,
        replica_label,
        last_received,
        election_interval,
    )
    .await
}

/// Records the request metrics for a write rejected by HA election.
async fn prom_ha_handler(
    has_entry: bool,
    cluster_name: &str,
    replica_label: &str,
    last_received: i64,
    election_interval: i64,
) -> bool {
    let mut _accept_record = false;
    let curr_ts = Utc::now().timestamp_micros();
    if !has_entry {
        METRIC_CLUSTER_MAP
            .write()
            .await
            .insert(cluster_name.to_owned(), vec![]);
        log::info!("Making {replica_label} leader for {cluster_name} ");
        METRIC_CLUSTER_LEADER.write().await.insert(
            cluster_name.to_owned(),
            ClusterLeader {
                name: replica_label.to_owned(),
                last_received: curr_ts,
                updated_by: LOCAL_NODE.uuid.clone(),
            },
        );
        _accept_record = true;
    } else {
        let mut lock = METRIC_CLUSTER_LEADER.write().await;
        let leader = lock.get_mut(cluster_name).unwrap();
        if replica_label.eq(&leader.name) {
            _accept_record = true;
            leader.last_received = curr_ts;
            // log::info!(  "Updating last received data for {} to {}",
            // &leader.name, Utc.timestamp_nanos(last_received * 1000));
        } else if curr_ts - last_received > election_interval {
            // elect new leader as didnt receive data for last 30 secs
            log::info!(
                "Electing {} new leader for {} as last received data from {} at {} ",
                replica_label,
                cluster_name,
                leader.name,
                Utc.timestamp_nanos(last_received * 1000)
            );
            leader.name = replica_label.to_owned();
            leader.last_received = curr_ts;
            _accept_record = true;
        } else {
            // log::info!(
            //     "Rejecting entry from {}  as leader is {}",
            //     replica_label,
            //     &leader.name,
            // );
            _accept_record = false;
        }
    }

    let mut lock = METRIC_CLUSTER_MAP.write().await;
    let replica_list = lock.entry(cluster_name.to_owned()).or_default();
    let replica_list_db = if !replica_list.contains(&replica_label.to_owned()) {
        replica_list.push(replica_label.to_owned());
        replica_list.clone()
    } else {
        vec![]
    };
    drop(lock);

    if !replica_list_db.is_empty() {
        let _ = db::metrics::set_prom_cluster_info(cluster_name, &replica_list_db).await;
    }

    _accept_record
}

#[cfg(test)]
mod tests {
    use config::utils::flatten::format_label_name_owned;
    use datafusion::{
        arrow::{
            array::StringArray,
            datatypes::{DataType, Field},
            record_batch::RecordBatch,
        },
        common::TableReference,
        prelude::SessionContext,
        sql::sqlparser::{
            ast::{Expr, Value, visit_expressions_mut},
            dialect::{Dialect, GenericDialect, PostgreSqlDialect},
            parser::Parser,
        },
    };
    use promql_parser::{
        label::{MatchOp, Matcher, Matchers},
        parser::VectorSelector,
    };

    use super::*;

    #[test]
    fn metadata_sql_round_trips_matcher_values() {
        let schema = Schema::new(vec![Field::new("job", DataType::Utf8, true)]);
        let values = [
            "worker's",
            r"worker\\path",
            r"worker\d+'s.*",
            "x' OR '1'='1",
            "x'; SELECT 'other' --",
            "x' UNION SELECT 'other",
        ];
        for op in ["=", "!=", "=~", "!~"] {
            for value in values {
                let promql = format!("up{{job{op}{}}}", serde_json::to_string(value).unwrap());
                let parser::Expr::VectorSelector(selector) = parser::parse(&promql).unwrap() else {
                    panic!("expected a vector selector");
                };
                let matcher = &selector.matchers.matchers[0];
                assert_eq!(matcher.value, value);
                let literal_value = match &matcher.op {
                    MatchOp::Re(regex) | MatchOp::NotRe(regex) => regex.as_str(),
                    _ => value,
                };
                for (sql, projection) in [
                    (
                        metadata_sql("up", &["job"], &schema, Some(&selector)),
                        "\"job\"",
                    ),
                    (
                        series_sql("up", &schema, Some(&selector)).unwrap(),
                        "\"__hash__\", \"job\"",
                    ),
                ] {
                    for dialect in [&GenericDialect {} as &dyn Dialect, &PostgreSqlDialect {}] {
                        let mut statements = Parser::parse_sql(dialect, &sql).unwrap();
                        assert_eq!(statements.len(), 1);
                        let mut literals = 0;
                        let _ = visit_expressions_mut(&mut statements, |expr| {
                            if let Expr::Value(literal) = expr {
                                assert_eq!(
                                    literal.value,
                                    Value::SingleQuotedString(literal_value.into())
                                );
                                literal.value = Value::SingleQuotedString(String::new());
                                literals += 1;
                            }
                            std::ops::ControlFlow::<()>::Continue(())
                        });
                        assert_eq!(literals, 1);
                        let predicate = match op {
                            "=" => "\"job\" = ''",
                            "!=" => "(\"job\" IS NULL OR \"job\" <> '')",
                            "=~" => "re_match(\"job\", '')",
                            "!~" => "(\"job\" IS NULL OR re_not_match(\"job\", ''))",
                            _ => unreachable!(),
                        };
                        assert_eq!(
                            statements[0].to_string(),
                            format!("SELECT DISTINCT {projection} FROM \"up\" WHERE {predicate}")
                        );
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn metadata_sql_executes_matchers_without_changing_selected_rows() {
        use std::sync::Arc;

        use search::datafusion::udf::regex::regexp::{REGEX_MATCH_UDF, REGEX_NOT_MATCH_UDF};

        for (op, pattern, matching) in [
            ("=", "x' OR '1'='1", "x' OR '1'='1"),
            ("!=", r"worker's\path", r"worker's\path"),
            ("=~", r"worker\\path's.*", r"worker\path'suffix"),
            ("!~", r"worker\\path's.*", r"worker\path'suffix"),
        ] {
            let ctx = SessionContext::new();
            ctx.register_udf(REGEX_MATCH_UDF.clone());
            ctx.register_udf(REGEX_NOT_MATCH_UDF.clone());
            let batch = RecordBatch::try_from_iter(vec![
                (HASH_LABEL, Arc::new(StringArray::from(vec!["a", "b"])) as _),
                (
                    "job",
                    Arc::new(StringArray::from(vec![matching, "other"])) as _,
                ),
            ])
            .unwrap();
            let schema = batch.schema();
            ctx.register_batch(TableReference::bare("metric\"name"), batch)
                .unwrap();
            let promql = format!(
                "{{__name__='metric\"name',job{op}{}}}",
                serde_json::to_string(pattern).unwrap()
            );
            let parser::Expr::VectorSelector(selector) = parser::parse(&promql).unwrap() else {
                panic!("expected a vector selector");
            };
            let metric = try_into_metric_name(&selector).unwrap();
            for sql in [
                metadata_sql(&metric, &["job"], &schema, Some(&selector)),
                series_sql(&metric, &schema, Some(&selector)).unwrap(),
            ] {
                let batches = ctx.sql(&sql).await.unwrap().collect().await.unwrap();
                let values = batches
                    .iter()
                    .flat_map(|batch| {
                        batch
                            .column_by_name("job")
                            .unwrap()
                            .as_any()
                            .downcast_ref::<StringArray>()
                            .unwrap()
                            .iter()
                            .collect::<Vec<_>>()
                    })
                    .collect::<Vec<_>>();
                assert_eq!(
                    values,
                    vec![Some(if op.starts_with('!') {
                        "other"
                    } else {
                        matching
                    })],
                    "{sql}"
                );
            }
        }
    }

    #[tokio::test]
    async fn metadata_sql_reads_null_label_as_empty() {
        use std::sync::Arc;

        use search::datafusion::udf::regex::regexp::{REGEX_MATCH_UDF, REGEX_NOT_MATCH_UDF};

        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCH_UDF.clone());
        ctx.register_udf(REGEX_NOT_MATCH_UDF.clone());
        let batch = RecordBatch::try_from_iter(vec![
            (
                HASH_LABEL,
                Arc::new(StringArray::from(vec!["a", "b", "c"])) as _,
            ),
            (
                "job",
                Arc::new(StringArray::from(vec![Some("api"), Some(""), None])) as _,
            ),
        ])
        .unwrap();
        let schema = batch.schema();
        ctx.register_batch("up", batch).unwrap();
        for (query, expected) in [
            (r#"up{job="api"}"#, vec!["a"]),
            (r#"up{job=""}"#, vec!["b", "c"]),
            (r#"up{job!="api"}"#, vec!["b", "c"]),
            (r#"up{job!=""}"#, vec!["a"]),
            (r#"up{job=~".*"}"#, vec!["a", "b", "c"]),
            (r#"up{job=~"a.*"}"#, vec!["a"]),
            (r#"up{job!~"a.*"}"#, vec!["b", "c"]),
        ] {
            let parser::Expr::VectorSelector(selector) = parser::parse(query).unwrap() else {
                panic!("expected a vector selector");
            };
            let sql = series_sql("up", &schema, Some(&selector)).unwrap();
            let batches = ctx.sql(&sql).await.unwrap().collect().await.unwrap();
            let mut hashes = batches
                .iter()
                .flat_map(|batch| {
                    batch
                        .column_by_name(HASH_LABEL)
                        .unwrap()
                        .as_any()
                        .downcast_ref::<StringArray>()
                        .unwrap()
                        .iter()
                        .map(|hash| hash.unwrap().to_string())
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>();
            hashes.sort();
            assert_eq!(hashes, expected, "{query}");
        }
    }

    #[tokio::test]
    async fn metadata_sql_anchors_regex_matchers_to_the_whole_value() {
        use std::sync::Arc;

        use search::datafusion::udf::regex::regexp::{REGEX_MATCH_UDF, REGEX_NOT_MATCH_UDF};

        let values = [
            "api", "work", "apix", "xwork", "xapix", "apiwork", "apix-x", "workx",
        ];
        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCH_UDF.clone());
        ctx.register_udf(REGEX_NOT_MATCH_UDF.clone());
        let batch = RecordBatch::try_from_iter(vec![
            (
                HASH_LABEL,
                Arc::new(StringArray::from(values.to_vec())) as _,
            ),
            ("job", Arc::new(StringArray::from(values.to_vec())) as _),
        ])
        .unwrap();
        let schema = batch.schema();
        ctx.register_batch("up", batch).unwrap();
        for (query, expected) in [
            (r#"up{job=~"api|work"}"#, vec!["api", "work"]),
            (
                r#"up{job!~"api|work"}"#,
                vec!["apiwork", "apix", "apix-x", "workx", "xapix", "xwork"],
            ),
            (r#"up{job=~"^api$|work"}"#, vec!["api", "work"]),
            (r#"up{job=~"(?:api|work)x"}"#, vec!["apix", "workx"]),
            (
                r#"up{job!~"(api|work)x"}"#,
                vec!["api", "apiwork", "apix-x", "work", "xapix", "xwork"],
            ),
            (
                r#"up{job=~"api.*"}"#,
                vec!["api", "apiwork", "apix", "apix-x"],
            ),
        ] {
            let parser::Expr::VectorSelector(selector) = parser::parse(query).unwrap() else {
                panic!("expected a vector selector");
            };
            let matcher = &selector.matchers.matchers[0];
            let mut matching = values
                .into_iter()
                .filter(|value| matcher.is_match(value))
                .collect::<Vec<_>>();
            matching.sort_unstable();
            assert_eq!(matching, expected, "{query}: the parser's own matching");
            for sql in [
                metadata_sql("up", &["job"], &schema, Some(&selector)),
                series_sql("up", &schema, Some(&selector)).unwrap(),
            ] {
                let batches = ctx.sql(&sql).await.unwrap().collect().await.unwrap();
                let mut actual = batches
                    .iter()
                    .flat_map(|batch| {
                        batch
                            .column_by_name("job")
                            .unwrap()
                            .as_any()
                            .downcast_ref::<StringArray>()
                            .unwrap()
                            .iter()
                            .map(|value| value.unwrap().to_string())
                            .collect::<Vec<_>>()
                    })
                    .collect::<Vec<_>>();
                actual.sort_unstable();
                assert_eq!(actual, expected, "{query}: {sql}");
            }
        }
    }

    #[test]
    fn metadata_sql_quotes_identifiers_and_preserves_field_selection() {
        let parser::Expr::VectorSelector(selector) = parser::parse(
            r#"{__name__='metric"name',job="ok",missing="skip",_timestamp="skip",value="skip"}"#,
        )
        .unwrap() else {
            panic!("expected a vector selector");
        };
        let metric = try_into_metric_name(&selector).unwrap();
        assert_eq!(metric, "metric\"name");
        let schema = Schema::new(
            [
                HASH_LABEL,
                TIMESTAMP_COL_NAME,
                VALUE_LABEL,
                NAME_LABEL,
                "job",
                "label\"field",
                "select",
                "start_time",
                "flag",
            ]
            .into_iter()
            .map(|name| Field::new(name, DataType::Utf8, true))
            .collect::<Vec<_>>(),
        );
        for (sql, expected) in [
            (
                metadata_sql(&metric, &["label\"field"], &schema, Some(&selector)),
                r#"SELECT DISTINCT "label""field" FROM "metric""name" WHERE "job" = 'ok'"#,
            ),
            (
                series_sql(&metric, &schema, Some(&selector)).unwrap(),
                r#"SELECT DISTINCT "__hash__", "__name__", "job", "label""field", "select" FROM "metric""name" WHERE "job" = 'ok'"#,
            ),
        ] {
            let statements = Parser::parse_sql(&GenericDialect {}, &sql).unwrap();
            assert_eq!(statements.len(), 1);
            assert_eq!(statements[0].to_string(), expected);
        }
        assert!(series_sql(&metric, &Schema::empty(), Some(&selector)).is_none());
        assert_eq!(
            metadata_sql(&metric, &["select"], &schema, None),
            r#"SELECT DISTINCT "select" FROM "metric""name""#
        );
    }

    #[test]
    fn selector_on_absent_label_matches_nothing_unless_empty_passes() {
        let schema = Schema::new(vec![Field::new("job", DataType::Utf8, true)]);
        for (query, nothing) in [
            (r#"m{uuid="x"}"#, true),
            (r#"m{uuid=~"x.+"}"#, true),
            (r#"m{uuid!="x"}"#, false),
            (r#"m{job="x"}"#, false),
        ] {
            let parser::Expr::VectorSelector(selector) = parser::parse(query).unwrap() else {
                panic!("expected a vector selector");
            };
            assert_eq!(
                selector_matches_nothing(&schema, Some(&selector)),
                nothing,
                "{query}"
            );
        }
        assert!(!selector_matches_nothing(&schema, None));
    }

    fn stored_metadata(metric_type: MetricType, family: &str) -> Metadata {
        Metadata {
            metric_type,
            metric_family_name: family.to_string(),
            help: "h".to_string(),
            unit: "ms".to_string(),
        }
    }

    fn stored_schema(metadata: Option<Metadata>, has_rows: bool) -> Schema {
        let value = Field::new(VALUE_LABEL, DataType::Float64, true);
        let fields = if has_rows { vec![value] } else { vec![] };
        let blob = metadata.map(|m| (METADATA_LABEL.to_string(), json::to_string(&m).unwrap()));
        Schema::new(fields).with_metadata(HashMap::from_iter(blob))
    }

    async fn cache_streams<'a>(org: &str, streams: impl IntoIterator<Item = (&'a str, Schema)>) {
        let mut cache = infra::schema::STREAM_SCHEMAS_LATEST.write().await;
        for (name, schema) in streams {
            cache.insert(format!("{org}/metrics/{name}"), SchemaCache::new(schema));
        }
    }

    #[tokio::test]
    async fn test_get_metadata_lists_a_family_once_under_its_name() {
        let org = "metadata_once_per_family_org";
        let histogram = |family: &str| stored_metadata(MetricType::Histogram, family);
        let counter = |family: &str| stored_metadata(MetricType::Counter, family);
        let streams = [
            ("latency_bucket", histogram("latency")),
            ("latency_count", histogram("latency")),
            ("latency_sum", histogram("latency")),
            // stored before the family's metadata moved to its members
            ("legacy", histogram("legacy")),
            ("legacy_bucket", histogram("legacy")),
            ("legacy_count", counter("legacy_count")),
            (
                "native",
                stored_metadata(MetricType::ExponentialHistogram, "native"),
            ),
            ("native_sum", counter("native_sum")),
            ("requests_count", counter("requests_count")),
            ("mixedcase", counter("mixedCase")),
            // a gauge and a summary of one name: the stream of that name describes it
            ("queue", stored_metadata(MetricType::Gauge, "queue")),
            ("queue_count", stored_metadata(MetricType::Summary, "queue")),
        ];
        cache_streams(
            org,
            streams.map(|(name, m)| (name, stored_schema(Some(m), true))),
        )
        .await;
        let request = RequestMetadata {
            metric: None,
            limit: None,
        };
        let listed = get_metadata(org, request, |_| true).await.unwrap();
        let listed = json::to_value(listed).unwrap();
        let types: BTreeMap<_, _> = listed
            .as_object()
            .unwrap()
            .iter()
            .map(|(name, m)| (name.as_str(), (m.as_array().unwrap().len(), &m[0]["type"])))
            .collect();
        let expected = [
            ("latency", "histogram"),
            ("legacy", "histogram"),
            ("mixedcase", "counter"),
            ("native", "exponentialhistogram"),
            ("queue", "gauge"),
            ("requests_count", "counter"),
        ]
        .map(|(name, typ)| (name, json::json!(typ)));
        let expected = expected.iter().map(|(name, typ)| (*name, (1, typ)));
        assert_eq!(types, expected.collect());
    }

    #[tokio::test]
    async fn test_get_metadata_answers_a_family_from_any_readable_member() {
        infra::db::create_table().await.unwrap();
        let org = "metadata_by_member_org";
        let histogram = || Some(stored_metadata(MetricType::Histogram, "latency"));
        cache_streams(
            org,
            [
                ("latency_bucket", stored_schema(histogram(), true)),
                ("latency_count", stored_schema(histogram(), true)),
                (
                    "up",
                    stored_schema(Some(stored_metadata(MetricType::Gauge, "up")), true),
                ),
            ],
        )
        .await;
        let names = |resp: ResponseMetadata| {
            let mut names: Vec<_> = resp.into_iter().map(|(name, m)| (name, m.len())).collect();
            names.sort();
            names
        };
        let request = |metric: Option<&str>, limit| RequestMetadata {
            metric: metric.map(str::to_string),
            limit,
        };
        let entry = |name: &str, objects: usize| (name.to_string(), objects);
        for (metric, limit, readable, expected) in [
            (
                None,
                None,
                vec!["latency_count", "up"],
                vec![entry("latency", 1), entry("up", 1)],
            ),
            (
                None,
                Some(1),
                vec!["latency_bucket", "latency_count", "up"],
                vec![entry("latency", 1)],
            ),
            (None, Some(1), vec!["up"], vec![entry("up", 1)]),
            (None, Some(0), vec!["up"], vec![]),
            (
                Some("latency"),
                None,
                vec!["latency_count"],
                vec![entry("latency", 1)],
            ),
            (Some("latency"), None, vec!["up"], vec![]),
            (
                Some("latency_count"),
                None,
                vec!["latency_count"],
                vec![entry("latency_count", 0)],
            ),
            (Some("absent"), None, vec!["absent"], vec![]),
        ] {
            let resp = get_metadata(org, request(metric, limit), |s| readable.contains(&s))
                .await
                .unwrap();
            assert_eq!(names(resp), expected, "{metric:?} {readable:?}");
        }
    }

    #[tokio::test]
    async fn test_label_values_leave_out_a_histograms_plain_name() {
        let org = "names_without_plain_histogram_org";
        let family = |t| Some(stored_metadata(t, "latency"));
        cache_streams(
            org,
            [
                (
                    "latency",
                    stored_schema(family(MetricType::Histogram), false),
                ),
                ("latency_bucket", stored_schema(None, true)),
                (
                    "quantiles",
                    stored_schema(family(MetricType::Summary), true),
                ),
                ("quantiles_count", stored_schema(None, true)),
            ],
        )
        .await;
        let names = get_label_values(org, NAME_LABEL.to_string(), None, 0, now_micros())
            .await
            .unwrap();
        assert_eq!(names, ["latency_bucket", "quantiles", "quantiles_count"]);
    }

    #[tokio::test]
    async fn remote_write_describes_a_histograms_members_and_creates_no_plain_stream() {
        use prost::Message;
        use proto::prometheus_rpc;

        infra::db::create_table().await.unwrap();
        let org_id = &format!(
            "remote_write_family_org_{}",
            config::utils::time::now_micros()
        );
        let now = Utc::now().timestamp_millis();
        let series = |name: &str, le: Option<&str>| {
            let labels = [(NAME_LABEL, Some(name)), (BUCKET_LABEL, le)];
            prometheus_rpc::TimeSeries {
                labels: labels
                    .into_iter()
                    .filter_map(|(name, value)| {
                        Some(prometheus_rpc::Label {
                            name: name.to_string(),
                            value: value?.to_string(),
                        })
                    })
                    .collect(),
                samples: vec![prometheus_rpc::Sample {
                    value: 1.0,
                    timestamp: now,
                }],
                ..Default::default()
            }
        };
        let write = |timeseries, metadata| {
            let request = prometheus_rpc::WriteRequest {
                timeseries,
                metadata,
            };
            let body = snap::raw::Encoder::new()
                .compress_vec(&request.encode_to_vec())
                .unwrap();
            remote_write(
                org_id,
                Bytes::from(body),
                IngestUser::User("root@example.com".to_string()),
            )
        };
        let metadata = vec![prometheus_rpc::MetricMetadata {
            r#type: prometheus_rpc::metric_metadata::MetricType::Histogram as i32,
            metric_family_name: "latency".to_string(),
            help: "h".to_string(),
            unit: "ms".to_string(),
        }];
        let exists =
            async |name: &str| infra::schema::exists(org_id, StreamType::Metrics, name).await;

        write(vec![], metadata.clone()).await.unwrap();
        for name in ["latency", "latency_bucket", "latency_count", "latency_sum"] {
            assert!(!exists(name).await, "{name} was created by metadata alone");
        }

        let rows = vec![
            series("latency_bucket", Some("+Inf")),
            series("latency_count", None),
        ];
        write(rows, vec![]).await.unwrap();
        write(vec![], metadata.clone()).await.unwrap();
        // the schema watcher, which does this on a server, does not run here
        for name in ["latency_bucket", "latency_count"] {
            ::schema::refresh_local_stream_cache(org_id, name, StreamType::Metrics).await;
        }
        let mut changed = metadata.clone();
        changed[0].unit = "s".to_string();
        write(vec![], changed).await.unwrap();

        // a client may describe a histogram once only, along with its first samples
        let mut described = metadata;
        described[0].metric_family_name = "size".to_string();
        let rows = vec![
            series("size_bucket", Some("+Inf")),
            series("size_count", None),
        ];
        write(rows, described).await.unwrap();

        for name in ["latency", "latency_sum", "size", "size_sum"] {
            assert!(!exists(name).await, "{name} was created without rows");
        }
        for (family, name) in [
            ("latency", "latency_bucket"),
            ("latency", "latency_count"),
            ("size", "size_bucket"),
            ("size", "size_count"),
        ] {
            let schema = infra::schema::get_from_db(org_id, name, StreamType::Metrics)
                .await
                .unwrap();
            assert!(schema.field_with_name(VALUE_LABEL).is_ok());
            let stored = crate::metrics::get_prom_metadata_from_schema(&schema)
                .unwrap_or_else(|| panic!("{name} has no metadata"));
            assert_eq!(stored.metric_family_name, family);
            assert_eq!(stored.unit, "ms");
        }
    }

    fn selector_with_name(name: &str) -> VectorSelector {
        VectorSelector {
            name: Some(name.to_string()),
            matchers: Matchers {
                matchers: vec![],
                or_matchers: vec![],
            },
            offset: None,
            at: None,
        }
    }

    fn selector_with_name_label(name: &str) -> VectorSelector {
        VectorSelector {
            name: None,
            matchers: Matchers {
                matchers: vec![Matcher {
                    name: "__name__".to_string(),
                    op: MatchOp::Equal,
                    value: name.to_string(),
                }],
                or_matchers: vec![],
            },
            offset: None,
            at: None,
        }
    }

    #[test]
    fn test_try_into_metric_name_from_name_field() {
        let sel = selector_with_name("my_metric");
        assert_eq!(try_into_metric_name(&sel), Some("my_metric".to_string()));
    }

    #[test]
    fn test_try_into_metric_name_from_name_label_matcher() {
        let sel = selector_with_name_label("metric_via_label");
        assert_eq!(
            try_into_metric_name(&sel),
            Some("metric_via_label".to_string())
        );
    }

    #[test]
    fn test_try_into_metric_name_rejects_non_exact_names() {
        for query in [
            r#"{__name__!="up",job="x"}"#,
            r#"{__name__=~"up.*",job="x"}"#,
            r#"{__name__=~"up",job="x"}"#,
            r#"{__name__!~"up.*",job="x"}"#,
            r#"{__name__="",job="x"}"#,
        ] {
            let parser::Expr::VectorSelector(selector) = parser::parse(query).unwrap() else {
                panic!("expected vector selector: {query}");
            };
            assert_eq!(try_into_metric_name(&selector), None, "{query}");
            assert!(
                label_values_metric_name(Some(&selector)).is_err(),
                "{query}"
            );
        }
    }

    #[test]
    fn test_try_into_metric_name_none_when_no_name_or_name_label() {
        let sel = VectorSelector {
            name: None,
            matchers: Matchers {
                matchers: vec![Matcher {
                    name: "job".to_string(),
                    op: MatchOp::Equal,
                    value: "myservice".to_string(),
                }],
                or_matchers: vec![],
            },
            offset: None,
            at: None,
        };
        assert_eq!(try_into_metric_name(&sel), None);
    }

    #[test]
    fn test_try_into_metric_name_name_field_takes_precedence() {
        let sel = VectorSelector {
            name: Some("direct_name".to_string()),
            matchers: Matchers {
                matchers: vec![Matcher {
                    name: "__name__".to_string(),
                    op: MatchOp::Equal,
                    value: "label_name".to_string(),
                }],
                or_matchers: vec![],
            },
            offset: None,
            at: None,
        };
        assert_eq!(try_into_metric_name(&sel), Some("direct_name".to_string()));
    }

    #[test]
    fn test_normalize_series_time_range_defaults_to_lookback() {
        // omitted start arrives as 0 (see validate_metadata_params); it must
        // become a bounded window or file_list rejects the query (issue #13120)
        let end = now_micros();
        let (start, end_out) = normalize_series_time_range(0, end);
        assert_eq!(end_out, end);
        assert_eq!(start, end - DEFAULT_SERIES_LOOKBACK_MICROS);
    }

    #[test]
    fn test_normalize_series_time_range_defaults_end_to_now() {
        let before = now_micros();
        let (start, end) = normalize_series_time_range(0, 0);
        assert!(end >= before);
        assert_eq!(start, end - DEFAULT_SERIES_LOOKBACK_MICROS);
    }

    #[test]
    fn metadata_search_request_bounds_a_missing_start() {
        let end = now_micros();
        let req = metadata_search_request("SELECT 1".to_string(), 0, end);
        assert_eq!(req.query.start_time, end - DEFAULT_SERIES_LOOKBACK_MICROS);
        assert_eq!(req.query.end_time, end);
        let req = metadata_search_request("SELECT 1".to_string(), 0, 0);
        assert!(req.query.start_time > 0);
        assert_eq!(
            req.query.end_time - req.query.start_time,
            DEFAULT_SERIES_LOOKBACK_MICROS
        );
        let req = metadata_search_request("SELECT 1".to_string(), 1_000, 2_000);
        assert_eq!((req.query.start_time, req.query.end_time), (1_000, 2_000));
    }

    #[test]
    fn test_normalize_series_time_range_explicit_values_untouched() {
        let (start, end) = normalize_series_time_range(1_000, 2_000);
        assert_eq!((start, end), (1_000, 2_000));
    }

    #[test]
    fn test_push_label_collapses_formatted_collisions_like_the_json_map() {
        let mut label_pairs: Vec<(String, String)> = Vec::new();
        let mut label_index = HashMap::new();
        for (name, value) in [("__name__", "m"), ("foo.bar", "a"), ("foo-bar", "b")] {
            columnar::push_label(
                &mut label_pairs,
                &mut label_index,
                (format_label_name_owned(name.to_string()), value.to_string()),
            );
        }

        assert_eq!(
            label_pairs,
            vec![
                (NAME_LABEL.to_string(), "m".to_string()),
                ("foo_bar".to_string(), "b".to_string()),
            ]
        );
        let mut labels = json::Map::new();
        for (name, value) in &label_pairs {
            labels.insert(name.clone(), json::Value::String(value.clone()));
        }
        let record = build_metric_record(labels, Some(1.5), 1_700_000_000_000_000);
        assert_eq!(
            crate::metrics::signature_of_series_labels(&label_pairs),
            crate::metrics::signature_without_labels(&record, &[VALUE_LABEL])
        );
    }

    #[test]
    fn test_sample_cell_keeps_a_stale_marker_only_for_a_stream_with_a_value_column() {
        let stale = f64::from_bits(config::meta::promql::STALE_NAN_BITS);
        let with_value = SchemaCache::new(Schema::new(vec![
            Field::new(NAME_LABEL, DataType::Utf8, true),
            Field::new(VALUE_LABEL, DataType::Float64, true),
        ]));
        let without_value = SchemaCache::new(Schema::new(vec![Field::new(
            NAME_LABEL,
            DataType::Utf8,
            true,
        )]));

        assert_eq!(sample_cell(stale, Some(&with_value)), Some(None));
        // a first batch made only of markers: no stream yet, so no row and no schema
        assert_eq!(sample_cell(stale, None), None);
        assert_eq!(sample_cell(stale, Some(&without_value)), None);
        assert_eq!(sample_cell(1.5, None), Some(Some(1.5)));
        assert_eq!(sample_cell(f64::NAN, Some(&with_value)), None);
    }

    #[test]
    fn test_stale_sample_writes_a_null_value_row_in_its_own_series() {
        let mut labels = json::Map::new();
        labels.insert(NAME_LABEL.to_string(), json::json!("up"));
        labels.insert("instance".to_string(), json::json!("a"));
        let stale = f64::from_bits(config::meta::promql::STALE_NAN_BITS);
        let value = super::super::sanitize_metric_value(stale)
            .row_value()
            .expect("a stale marker writes a row");

        let marker = build_metric_record(labels.clone(), value, 6);
        let sample = build_metric_record(labels, Some(1.0), 5);

        assert_eq!(marker.get(VALUE_LABEL), Some(&json::Value::Null));
        assert_eq!(
            crate::metrics::signature_without_labels(&marker, &[VALUE_LABEL]),
            crate::metrics::signature_without_labels(&sample, &[VALUE_LABEL])
        );
    }

    #[test]
    fn test_exemplar_records_carry_the_series_labels_and_feed_the_exemplar_loader() {
        use config::meta::promql::value::{Exemplar, LabelsExt};

        let mut labels = json::Map::new();
        labels.insert(NAME_LABEL.to_string(), json::json!("http_requests_total"));
        labels.insert("job".to_string(), json::json!("api"));
        let exemplars = [
            prom_decode::Exemplar {
                labels: vec![("trace_id", "abc"), ("span_id", "def")],
                value: 2.5,
                timestamp: 1_700_000_000_005,
            },
            prom_decode::Exemplar {
                labels: vec![("trace_id", "ghi")],
                value: f64::NAN,
                timestamp: 1_700_000_000_006,
            },
            prom_decode::Exemplar {
                labels: vec![],
                value: f64::INFINITY,
                timestamp: 1_700_000_000_007,
            },
        ];

        let rows = exemplar_records(labels.clone(), &exemplars);

        assert_eq!(rows.len(), 2);
        let (first, first_ts) = &rows[0];
        assert_eq!(*first_ts, parse_i64_to_timestamp_micros(1_700_000_000_005));
        assert_eq!(first.get(VALUE_LABEL), Some(&json::json!(2.5)));
        assert_eq!(first.get(TIMESTAMP_COL_NAME), Some(&json::json!(first_ts)));
        assert_eq!(first.get("job"), Some(&json::json!("api")));
        assert_eq!(
            first.get(NAME_LABEL),
            Some(&json::json!("http_requests_total"))
        );
        let stored: Vec<json::Value> =
            json::from_str(first[EXEMPLARS_LABEL].as_str().unwrap()).unwrap();
        assert_eq!(stored.len(), 1);
        let exemplar = Exemplar::from(stored[0].as_object().unwrap());
        assert_eq!(exemplar.value, 2.5);
        assert_eq!(exemplar.timestamp, *first_ts);
        assert_eq!(exemplar.labels.get_value("trace_id"), "abc");
        assert_eq!(exemplar.labels.get_value("span_id"), "def");
        // infinities clamp like samples, NaN writes no row
        assert_eq!(rows[1].0.get(VALUE_LABEL), Some(&json::json!(f64::MAX)));

        assert!(exemplar_records(labels, &exemplars[1..2]).is_empty());
    }

    #[test]
    fn test_exemplars_stream_for_series_joins_a_family_only_through_a_bucket() {
        assert_eq!(
            exemplars_stream_for_series("rpc_latency_bucket", true),
            "rpc_latency_exemplars"
        );
        // a metric merely named like a bucket, and count/sum series, keep their own stream
        assert_eq!(
            exemplars_stream_for_series("rpc_latency_bucket", false),
            "rpc_latency_bucket_exemplars"
        );
        assert_eq!(
            exemplars_stream_for_series("queue_count", true),
            "queue_count_exemplars"
        );
    }

    #[test]
    fn test_exemplar_row_hashes_as_its_series_on_the_fallback_path() {
        let label_pairs = vec![
            (Cow::Borrowed(NAME_LABEL), Cow::Borrowed("up")),
            (Cow::Borrowed("instance"), Cow::Borrowed("a")),
        ];
        let mut labels = json::Map::new();
        for (name, value) in &label_pairs {
            labels.insert(name.to_string(), json::json!(value));
        }
        let exemplar = prom_decode::Exemplar {
            labels: vec![("trace_id", "abc")],
            value: 1.0,
            timestamp: 7,
        };
        let (row, _) = exemplar_records(labels, &[exemplar]).remove(0);

        assert_eq!(
            crate::metrics::signature_without_labels(&row, PENDING_HASH_EXCLUDED),
            crate::metrics::signature_of_series_labels(&label_pairs)
        );
    }

    #[test]
    fn test_finish_identity_columns_overwrites_a_hash_it_did_not_compute() {
        let mut labels = json::Map::new();
        labels.insert(NAME_LABEL.to_string(), json::json!("http_requests"));
        labels.insert(HASH_LABEL.to_string(), json::json!("sent by the client"));
        let record = build_metric_record(labels, Some(1.0), 5);
        let recomputed = crate::metrics::signature_without_labels(&record, &[VALUE_LABEL]);
        let mut json_data = vec![(record.clone(), 5_i64, None), (record, 5_i64, Some(7_u64))];

        finish_identity_columns(&mut json_data);

        assert_eq!(
            json_data[0].0.get(HASH_LABEL),
            Some(&json::json!(recomputed))
        );
        assert_eq!(json_data[1].0.get(HASH_LABEL), Some(&json::json!(7_u64)));
    }

    #[test]
    fn test_label_values_metric_name() {
        assert!(label_values_metric_name(None).is_err());
        let parser::Expr::VectorSelector(selector) =
            parser::parse(r#"{job="prometheus"}"#).unwrap()
        else {
            panic!("expected vector selector");
        };
        assert!(label_values_metric_name(Some(&selector)).is_err());
        for (matcher, expected) in [
            ("up", "up"),
            (r#"up{job="prometheus"}"#, "up"),
            (r#"{__name__="up"}"#, "up"),
            (r#"{__name__=~"up.*",__name__="up"}"#, "up"),
            (r#"up{job="prometheus" or job="other"}"#, "up"),
        ] {
            let parser::Expr::VectorSelector(selector) = parser::parse(matcher).unwrap() else {
                panic!("expected vector selector");
            };
            assert_eq!(
                label_values_metric_name(Some(&selector)).unwrap(),
                expected,
                "{matcher}"
            );
        }
    }

    #[tokio::test]
    async fn test_get_label_values_requires_metric() {
        let result = get_label_values("default", "job".to_owned(), None, 0, 1).await;
        assert!(result.unwrap_err().to_string().contains("match[]"));
    }

    #[tokio::test]
    async fn test_get_label_values_name_bare_selector_uses_selector_name() {
        use promql_parser::parser;
        let parser::Expr::VectorSelector(sel) = parser::parse("up").unwrap() else {
            panic!("expected vector selector");
        };
        assert_eq!(sel.name.as_deref(), Some("up"));
        assert!(sel.matchers.find_matchers(NAME_LABEL).is_empty());
        let result =
            get_label_values("default", NAME_LABEL.to_owned(), Some(sel), 0, i64::MAX).await;
        let names = result.expect("should succeed");
        assert!(
            names.iter().all(|n| n == "up"),
            "bare selector must filter to only the named metric, got: {names:?}"
        );
    }

    #[tokio::test]
    async fn test_get_label_values_name_rejects_or_matchers() {
        use promql_parser::parser;
        let parser::Expr::VectorSelector(sel) =
            parser::parse(r#"{__name__=~"up" or __name__=~"node_cpu"}"#).unwrap()
        else {
            panic!("expected vector selector");
        };
        let result =
            get_label_values("default", NAME_LABEL.to_owned(), Some(sel), 0, i64::MAX).await;
        assert!(result.is_err(), "OR matchers must be rejected");
    }

    #[tokio::test]
    async fn test_get_label_values_name_rejects_non_name_filters() {
        use promql_parser::parser;
        let parser::Expr::VectorSelector(sel) =
            parser::parse(r#"{__name__=~"node.*", job="missing"}"#).unwrap()
        else {
            panic!("expected vector selector");
        };
        let result =
            get_label_values("default", NAME_LABEL.to_owned(), Some(sel), 0, i64::MAX).await;
        assert!(result.is_err(), "non-__name__ filters must be rejected");
    }

    #[test]
    fn test_name_matchers_filter_equal() {
        let matcher = Matcher {
            name: NAME_LABEL.to_string(),
            op: MatchOp::Equal,
            value: "node_cpu".to_string(),
        };
        assert!(matcher.is_match("node_cpu"));
        assert!(!matcher.is_match("node_memory"));
    }

    #[test]
    fn test_name_matchers_filter_not_equal() {
        let matcher = Matcher {
            name: NAME_LABEL.to_string(),
            op: MatchOp::NotEqual,
            value: "node_cpu".to_string(),
        };
        assert!(!matcher.is_match("node_cpu"));
        assert!(matcher.is_match("node_memory"));
    }

    #[test]
    fn test_name_matchers_filter_regex() {
        use promql_parser::parser;
        let parser::Expr::VectorSelector(sel) = parser::parse(r#"{__name__=~"node.*"}"#).unwrap()
        else {
            panic!("expected vector selector");
        };
        let matchers = sel.matchers.find_matchers(NAME_LABEL);
        assert!(matchers.iter().all(|m| m.is_match("node_cpu")));
        assert!(matchers.iter().all(|m| m.is_match("node_memory")));
        assert!(!matchers.iter().all(|m| m.is_match("http_requests")));
    }

    #[test]
    fn test_name_matchers_filter_not_regex() {
        use promql_parser::parser;
        let parser::Expr::VectorSelector(sel) =
            parser::parse(r#"{__name__!~"node.*", job="foo"}"#).unwrap()
        else {
            panic!("expected vector selector");
        };
        let matchers = sel.matchers.find_matchers(NAME_LABEL);
        assert!(!matchers.iter().all(|m| m.is_match("node_cpu")));
        assert!(matchers.iter().all(|m| m.is_match("http_requests")));
    }

    // cloud builds reject the unknown test org at the trial check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn remote_write_drops_only_the_streams_whose_key_is_too_long() {
        use infra::file_list::STREAM_KEY_MAX_LEN;
        use prost::Message;
        use proto::prometheus_rpc;

        let org_id = "test_org_id";
        let now = Utc::now().timestamp_millis();
        let series = |name: &str| prometheus_rpc::TimeSeries {
            labels: vec![prometheus_rpc::Label {
                name: NAME_LABEL.to_string(),
                value: name.to_string(),
            }],
            samples: vec![prometheus_rpc::Sample {
                value: 1.0,
                timestamp: now,
            }],
            ..Default::default()
        };
        let long_name = "m".repeat(STREAM_KEY_MAX_LEN);
        // `_sum` fills the key exactly; `_count`, `_bucket` and `_exemplars` overflow it
        let histogram_name =
            "h".repeat(STREAM_KEY_MAX_LEN - format!("{org_id}/metrics/_sum").len());
        let histogram = prometheus_rpc::TimeSeries {
            samples: vec![],
            exemplars: vec![prometheus_rpc::Exemplar {
                labels: vec![],
                value: 1.0,
                timestamp: now,
            }],
            histograms: vec![prometheus_rpc::Histogram {
                sum: 1.0,
                count: Some(prometheus_rpc::histogram::Count::CountInt(1)),
                zero_count: Some(prometheus_rpc::histogram::ZeroCount::ZeroCountInt(1)),
                timestamp: now,
                ..Default::default()
            }],
            ..series(&histogram_name)
        };
        let with_stale_marker = prometheus_rpc::TimeSeries {
            samples: vec![
                prometheus_rpc::Sample {
                    value: 1.0,
                    timestamp: now,
                },
                prometheus_rpc::Sample {
                    value: f64::from_bits(STALE_NAN_BITS),
                    timestamp: now + 1,
                },
            ],
            ..series("test_prom_key_len_ok")
        };
        let long = prometheus_rpc::TimeSeries {
            exemplars: histogram.exemplars.clone(),
            histograms: histogram.histograms.clone(),
            ..series(&long_name)
        };
        let stale_histogram = prometheus_rpc::TimeSeries {
            samples: vec![],
            histograms: vec![prometheus_rpc::Histogram {
                sum: f64::from_bits(STALE_NAN_BITS),
                timestamp: now + 1,
                ..Default::default()
            }],
            ..series(&histogram_name)
        };
        let request = prometheus_rpc::WriteRequest {
            timeseries: vec![with_stale_marker, long, histogram, stale_histogram],
            metadata: vec![prometheus_rpc::MetricMetadata {
                r#type: prometheus_rpc::metric_metadata::MetricType::Gauge as i32,
                metric_family_name: long_name.clone(),
                ..Default::default()
            }],
        };
        let body = snap::raw::Encoder::new()
            .compress_vec(&request.encode_to_vec())
            .unwrap();
        let outcome = remote_write(
            org_id,
            Bytes::from(body),
            IngestUser::User("root@example.com".to_string()),
        )
        .await
        .unwrap();

        // stale markers, float or histogram, count as written; a histogram missing buckets does not
        let expected_written = WrittenCounts {
            samples: 2,
            histograms: 1,
            exemplars: 0,
        };
        assert_eq!(outcome.written, expected_written);
        let reason = outcome.rejected.unwrap();
        assert!(
            reason.starts_with(
                "not written (samples: 1, histograms: 2, exemplars: 2): Stream name too long"
            ),
            "{reason}"
        );
        let labels = [WRITE_ENDPOINT, "400", org_id, "metrics", "", ""];
        let rejected_requests = config::metrics::HTTP_INCOMING_REQUESTS
            .with_label_values(&labels)
            .get();
        assert!(rejected_requests > 0);
        let expected = [
            ("test_prom_key_len_ok".to_string(), true),
            (format!("{histogram_name}_sum"), true),
            (long_name, false),
            (format!("{histogram_name}_count"), false),
            (format!("{histogram_name}_bucket"), false),
            (exemplars_stream_name(&histogram_name), false),
        ];
        for (name, created) in expected {
            let exists = infra::schema::exists(org_id, StreamType::Metrics, &name).await;
            assert_eq!(exists, created, "{name}");
        }
    }

    /// Millisecond timestamps now, just past the oldest allowed and just past the newest allowed.
    fn window_edges_millis() -> (i64, i64, i64) {
        let limit = &get_config().limit;
        let now = Utc::now().timestamp_millis();
        let too_old = now - limit.ingest_allowed_upto_micro / 1000 - 60_000;
        let too_new = now + limit.ingest_allowed_in_future_micro / 1000 + 60_000;
        (now, too_old, too_new)
    }

    fn decoded_series(
        sample_ts: &[i64],
        histogram_ts: &[i64],
        exemplar_ts: &[i64],
    ) -> prom_decode::TimeSeries<'static> {
        prom_decode::TimeSeries {
            labels: vec![(NAME_LABEL, "m")],
            samples: sample_ts
                .iter()
                .map(|&timestamp| prom_decode::Sample {
                    value: 1.0,
                    timestamp,
                })
                .collect(),
            histograms: histogram_ts
                .iter()
                .map(|&timestamp| prometheus_rpc::Histogram {
                    timestamp,
                    ..Default::default()
                })
                .collect(),
            exemplars: exemplar_ts
                .iter()
                .map(|&timestamp| prom_decode::Exemplar {
                    labels: vec![],
                    value: 1.0,
                    timestamp,
                })
                .collect(),
        }
    }

    fn counts_of(event: &prom_decode::TimeSeries<'_>) -> WrittenCounts {
        WrittenCounts {
            samples: event.samples.len(),
            histograms: event.histograms.len(),
            exemplars: event.exemplars.len(),
        }
    }

    #[test]
    fn an_in_window_series_is_kept_whole() {
        let (now, ..) = window_edges_millis();
        let mut event = decoded_series(&[now, now - 1], &[now], &[now]);
        let mut written = counts_of(&event);
        let discard = drop_out_of_window(&mut event, ingest::IngestWindow::now(), &mut written);
        assert_eq!(discard, None);
        assert_eq!(written, counts_of(&event));
        assert_eq!(event.samples.len(), 2);
    }

    #[test]
    fn a_too_old_series_is_dropped_and_uncounted() {
        let (_, too_old, _) = window_edges_millis();
        let mut event = decoded_series(&[too_old], &[too_old], &[too_old]);
        let mut written = counts_of(&event);
        let discard = drop_out_of_window(&mut event, ingest::IngestWindow::now(), &mut written);
        assert_eq!(discard, Some(ingest::WindowDiscard::TooOld));
        assert_eq!(written, WrittenCounts::default());
        assert_eq!(counts_of(&event), WrittenCounts::default());
    }

    #[test]
    fn a_too_new_series_is_dropped_and_uncounted() {
        let (_, _, too_new) = window_edges_millis();
        let mut event = decoded_series(&[too_new], &[too_new], &[too_new]);
        let mut written = counts_of(&event);
        let discard = drop_out_of_window(&mut event, ingest::IngestWindow::now(), &mut written);
        assert_eq!(discard, Some(ingest::WindowDiscard::TooNew));
        assert_eq!(written, WrittenCounts::default());
    }

    #[test]
    fn a_mixed_series_keeps_only_its_in_window_items() {
        let (now, too_old, too_new) = window_edges_millis();
        let mut event = decoded_series(&[too_new, now, too_old], &[now, too_old], &[too_new]);
        let mut written = counts_of(&event);
        let discard = drop_out_of_window(&mut event, ingest::IngestWindow::now(), &mut written);
        // the first out-of-window item names the reason
        assert_eq!(discard, Some(ingest::WindowDiscard::TooNew));
        let kept = WrittenCounts {
            samples: 1,
            histograms: 1,
            exemplars: 0,
        };
        assert_eq!(counts_of(&event), kept);
        assert_eq!(written, kept);
        assert_eq!(event.samples[0].timestamp, now);
        assert_eq!(event.histograms[0].timestamp, now);
    }

    // cloud builds reject the unknown test org at the trial check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn remote_write_drops_out_of_window_samples_as_a_partial_write() {
        use prost::Message;

        let org_id = "test_org_id";
        let (now, too_old, too_new) = window_edges_millis();
        let sample = |timestamp| prometheus_rpc::Sample {
            value: 1.0,
            timestamp,
        };
        let series = |name: &str, samples| prometheus_rpc::TimeSeries {
            labels: vec![prometheus_rpc::Label {
                name: NAME_LABEL.to_string(),
                value: name.to_string(),
            }],
            samples,
            ..Default::default()
        };
        let mixed = prometheus_rpc::TimeSeries {
            exemplars: vec![prometheus_rpc::Exemplar {
                labels: vec![],
                value: 1.0,
                timestamp: too_new,
            }],
            histograms: vec![prometheus_rpc::Histogram {
                sum: 1.0,
                count: Some(prometheus_rpc::histogram::Count::CountInt(1)),
                zero_count: Some(prometheus_rpc::histogram::ZeroCount::ZeroCountInt(1)),
                timestamp: too_old,
                ..Default::default()
            }],
            ..series(
                "test_prom_window_mixed",
                vec![sample(too_old), sample(now), sample(too_new)],
            )
        };
        let request = prometheus_rpc::WriteRequest {
            timeseries: vec![
                mixed,
                series("test_prom_window_all_old", vec![sample(too_old)]),
            ],
            metadata: vec![],
        };
        let body = snap::raw::Encoder::new()
            .compress_vec(&request.encode_to_vec())
            .unwrap();
        let outcome = remote_write(
            org_id,
            Bytes::from(body),
            IngestUser::User("root@example.com".to_string()),
        )
        .await
        .unwrap();

        assert_eq!(
            outcome.written,
            WrittenCounts {
                samples: 1,
                histograms: 0,
                exemplars: 0,
            }
        );
        let reason = outcome.rejected.unwrap();
        let expected = format!(
            "not written (samples: 3, histograms: 1, exemplars: 1): {}",
            schema::get_upto_discard_error()
        );
        assert_eq!(reason, expected);
        assert!(infra::schema::exists(org_id, StreamType::Metrics, "test_prom_window_mixed").await);
        for name in [
            "test_prom_window_all_old".to_string(),
            "test_prom_window_mixed_sum".to_string(),
            exemplars_stream_name("test_prom_window_mixed"),
        ] {
            assert!(
                !infra::schema::exists(org_id, StreamType::Metrics, &name).await,
                "{name}"
            );
        }
    }

    #[test]
    fn a_rejection_that_dropped_nothing_is_not_a_partial_write() {
        let counts = WrittenCounts {
            samples: 2,
            histograms: 0,
            exemplars: 1,
        };
        let outcome = RemoteWriteOutcome::new(counts, counts, Some("too long".to_string()));
        assert_eq!(outcome, RemoteWriteOutcome::from(counts));
    }

    #[test]
    fn written_counts_become_the_prw_written_headers() {
        let written = WrittenCounts {
            samples: 3,
            histograms: 1,
            exemplars: 0,
        };
        assert_eq!(
            written.response_headers(),
            [
                ("X-Prometheus-Remote-Write-Samples-Written", "3".to_string()),
                (
                    "X-Prometheus-Remote-Write-Histograms-Written",
                    "1".to_string()
                ),
                (
                    "X-Prometheus-Remote-Write-Exemplars-Written",
                    "0".to_string()
                ),
            ]
        );
    }

    #[tokio::test]
    async fn remote_write_rejects_a_snappy_header_declaring_more_than_the_limit() {
        let mut n = get_config().limit.req_payload_limit as u64 + 1;
        let mut body = Vec::new();
        while n >= 0x80 {
            body.push((n as u8 & 0x7f) | 0x80);
            n >>= 7;
        }
        body.push(n as u8);
        body.extend_from_slice(b"garbage");
        let err = remote_write(
            "default",
            Bytes::from(body),
            IngestUser::User("root@example.com".to_string()),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(err.contains("larger than allowed"), "{err}");
    }

    #[test]
    fn test_first_data_streams_need_written_entries() {
        let created: HashSet<String> = ["real", "nan_only", "no_samples"]
            .into_iter()
            .map(String::from)
            .collect();
        let entries: HashMap<String, Vec<u8>> = [
            ("real".to_string(), vec![1]),
            ("nan_only".to_string(), vec![]),
            ("existing".to_string(), vec![1]),
        ]
        .into_iter()
        .collect();
        assert_eq!(created_streams_with_entries(&created, &entries), ["real"]);
        assert!(
            created_streams_with_entries(&created, &HashMap::<String, Vec<u8>>::new()).is_empty()
        );
    }
}
