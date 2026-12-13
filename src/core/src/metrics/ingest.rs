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
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Instant,
};

#[cfg(feature = "enterprise")]
use config::TIMESTAMP_COL_NAME;
use config::{
    get_config,
    meta::{
        alerts::alert,
        promql::VALUE_LABEL,
        self_reporting::{
            error::{ErrorData, ErrorSource, PipelineError},
            usage::{RequestStats, UsageType},
        },
        stream::{StreamParams, StreamPartition, StreamType},
    },
    metrics,
    utils::{
        json::{self, estimate_json_bytes},
        schema_ext::SchemaExt,
        time::now_micros,
    },
};
use datafusion::arrow::datatypes::{DataType, Schema};
use infra::{errors::Result, schema::SchemaCache};
use ingestion_common::IngestUser;
use schema::check_for_schema;

use super::columnar::ColumnarStream;
use crate::{
    common::meta::stream::SchemaRecords,
    ingestion::{
        PartitionMemo, TriggerAlertData, check_record_columns_limit, entries_request_stats,
        get_stream_partition_keys, get_thread_id, inferred_column_type, newly_enabled_uds_fields,
        refactor_map, repack_records, report_unredactable_alerts, schema_records_to_entries,
        sdr_outputs::{OutputRedaction, RedactionUnavailable, alert_rows, output_redaction},
        spawn_realtime_triggers, write_entries,
    },
    pipeline::batch_execution::ExecutablePipeline,
};

// One write per stream convoys on the writer locks, while one write per writer holds them long
// enough to stall other requests at the default worker count; 8 streams avoided both in benchmarks.
const MAX_STREAMS_PER_WRITE: usize = 8;

/// Stands in for the partition keys of a stream that has none.
static NO_PARTITION_KEYS: Vec<StreamPartition> = Vec::new();

/// A stream's records waiting for its pipelines, each with the data its handler carries along.
pub(super) type PipelineInputs<T> = HashMap<String, Vec<(json::Value, T)>>;

/// Records grouped by the stream they are written to, each with its handler's side data.
pub(super) type RecordsByStream<T> = HashMap<String, Vec<(json::Map<String, json::Value>, T)>>;

/// Why a stream's buffered records did not come out of its pipelines.
pub(super) enum PipelineFailure {
    MissingInputs {
        message: String,
    },
    Batch {
        stream_name: String,
        records: usize,
        message: String,
        /// The source's search-time redaction failed, so a retry may succeed.
        redaction_unavailable: bool,
    },
    /// Outputs bound for `stream_name` that `side_of` refused; `error` is the pipeline's report.
    DroppedOutputs {
        stream_name: String,
        records: usize,
        message: String,
        error: Box<ErrorData>,
    },
}

/// Time spent in each part of the WAL write stage, for a handler that logs the breakdown.
#[derive(Default)]
pub(super) struct WriteTimings {
    pub streams: usize,
    pub deletion_check_micros: u128,
    pub get_writer_micros: u128,
    pub write_micros: u128,
    pub report_stats_micros: u128,
}

/// A stream's entries and the usage they bill once written.
struct StreamWrite {
    stream_name: String,
    stats: RequestStats,
    entries: Vec<ingester::Entry>,
}

/// Per-request memo of the streams whose file_list key is too long to store.
#[derive(Default)]
pub(super) struct StreamKeyChecks(HashMap<String, Option<String>>);

impl StreamKeyChecks {
    /// Why `stream_name` cannot be stored; counted as an ingest error the first time it is seen.
    pub(super) fn violation(&mut self, org_id: &str, stream_name: &str) -> Option<&str> {
        if !self.0.contains_key(stream_name) {
            let violation =
                schema::check_stream_key_len(org_id, StreamType::Metrics, stream_name).err();
            if let Some(e) = &violation {
                log::warn!("[METRICS] rejecting stream {org_id}/{stream_name}: {e}");
            }
            self.0
                .insert(stream_name.to_string(), violation.map(|e| e.to_string()));
        }
        self.0[stream_name].as_deref()
    }

    /// Removes the records bound for streams that cannot be stored, as (stream, reason, records).
    pub(super) fn drop_unstorable<R>(
        &mut self,
        org_id: &str,
        records_by_stream: &mut HashMap<String, Vec<R>>,
    ) -> Vec<(String, String, usize)> {
        let mut dropped = Vec::new();
        records_by_stream.retain(|stream_name, records| {
            let Some(violation) = self.violation(org_id, stream_name) else {
                return true;
            };
            dropped.push((stream_name.clone(), violation.to_string(), records.len()));
            false
        });
        dropped
    }
}

/// The `ZO_INGEST_ALLOWED_UPTO` / `ZO_INGEST_ALLOWED_IN_FUTURE` bounds, fixed once per request.
#[derive(Clone, Copy, Debug)]
pub(super) struct IngestWindow {
    pub(super) min_ts: i64,
    pub(super) max_ts: i64,
}

impl IngestWindow {
    pub(super) fn now() -> Self {
        let limit = &get_config().limit;
        let now = now_micros();
        Self {
            min_ts: now - limit.ingest_allowed_upto_micro,
            max_ts: now + limit.ingest_allowed_in_future_micro,
        }
    }

    /// Why a sample at `timestamp` (microseconds) must be dropped, `None` when it is in window.
    pub(super) fn discard(self, timestamp: i64) -> Option<WindowDiscard> {
        if timestamp < self.min_ts {
            Some(WindowDiscard::TooOld)
        } else if timestamp > self.max_ts {
            Some(WindowDiscard::TooNew)
        } else {
            None
        }
    }
}

/// Which bound of the ingest window a dropped sample fell outside.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WindowDiscard {
    TooOld,
    TooNew,
}

impl WindowDiscard {
    pub(super) fn message(self) -> String {
        match self {
            Self::TooOld => schema::get_upto_discard_error(),
            Self::TooNew => schema::get_future_discard_error(),
        }
        .to_string()
    }
}

/// One stream's realtime alert work, sent only after its records are written.
pub(super) struct StreamTriggers {
    triggers: TriggerAlertData,
    mute_split: Option<crate::ingestion::realtime_mute::RealtimeMuteSplit>,
}

/// Runs each stream's pipelines over its buffered records, grouping the output by destination.
/// `side_of` derives the side data of an output no input index names (a result-array one).
pub(super) async fn run_pipelines<T: Clone>(
    org_id: &str,
    stream_pipelines: &HashMap<String, Vec<ExecutablePipeline>>,
    mut inputs: PipelineInputs<T>,
    side_of: fn(&json::Map<String, json::Value>) -> anyhow::Result<T>,
    user_defined_schema_map: &HashMap<String, Option<HashSet<String>>>,
    stream_partitioning_map: &mut HashMap<String, Vec<StreamPartition>>,
) -> (RecordsByStream<T>, Vec<PipelineFailure>) {
    let mut outputs: RecordsByStream<T> = HashMap::new();
    let mut failures = Vec::new();
    for (stream_name, pipelines) in stream_pipelines {
        if pipelines.is_empty() {
            continue;
        }
        let Some(stream_inputs) = inputs.remove(stream_name) else {
            let message = format!(
                "[Ingestion]: Stream {stream_name} has pipeline, but inputs failed to be buffered. BUG"
            );
            log::error!("{message}, org_id: {org_id}");
            failures.push(PipelineFailure::MissingInputs { message });
            continue;
        };
        let (records, sides): (Vec<json::Value>, Vec<T>) = stream_inputs.into_iter().unzip();
        let has_user_pipeline = crate::ingestion::has_user_pipeline(pipelines);

        for exec_pl in pipelines {
            let results = match exec_pl
                .process_batch(org_id, records.clone(), Some(stream_name.clone()))
                .await
            {
                Ok(results) => results,
                Err(e) => {
                    let message = format!(
                        "[Ingestion]: Stream {stream_name} pipeline batch processing failed: {e}"
                    );
                    log::error!("{message}, org_id: {org_id}");
                    failures.push(PipelineFailure::Batch {
                        stream_name: stream_name.clone(),
                        records: records.len(),
                        message,
                        redaction_unavailable: e.is::<RedactionUnavailable>(),
                    });
                    continue;
                }
            };
            for (stream_params, stream_results) in results {
                if stream_params.stream_type != StreamType::Metrics {
                    continue;
                }
                let destination = stream_params.stream_name.to_string();
                if !stream_partitioning_map.contains_key(&destination) {
                    let keys =
                        get_stream_partition_keys(org_id, &StreamType::Metrics, &destination).await;
                    stream_partitioning_map.insert(destination.clone(), keys);
                }
                let defined_fields = defined_schema(user_defined_schema_map, &destination);
                let mut refusals = Vec::new();
                for (idx, value) in stream_results {
                    let record = into_record(value);
                    let side = match sides.get(idx) {
                        Some(side) => Ok(side.clone()),
                        None => side_of(&record),
                    };
                    match side {
                        Ok(side) => outputs
                            .entry(destination.clone())
                            .or_default()
                            .push((trim_to_defined_schema(record, defined_fields), side)),
                        Err(e) => refusals.push(e),
                    }
                }
                if let Some(reason) = refusals.first() {
                    let message = format!(
                        "[Ingestion]: Stream {stream_name} pipeline {} dropped {} records bound for {destination}: {reason}",
                        exec_pl.get_pipeline_name(),
                        refusals.len()
                    );
                    log::error!("{message}, org_id: {org_id}");
                    let mut report =
                        PipelineError::new(exec_pl.get_pipeline_id(), exec_pl.get_pipeline_name());
                    report.error = Some(message.clone());
                    failures.push(PipelineFailure::DroppedOutputs {
                        stream_name: destination.clone(),
                        records: refusals.len(),
                        message,
                        error: Box::new(ErrorData {
                            _timestamp: now_micros(),
                            stream_params: StreamParams::new(
                                org_id,
                                stream_name,
                                StreamType::Metrics,
                            ),
                            error_source: ErrorSource::Pipeline(report),
                        }),
                    });
                }
            }
        }

        if !has_user_pipeline && !outputs.contains_key(stream_name) {
            let defined_fields = defined_schema(user_defined_schema_map, stream_name);
            let trimmed = records.into_iter().zip(sides).map(|(value, side)| {
                (
                    trim_to_defined_schema(into_record(value), defined_fields),
                    side,
                )
            });
            outputs
                .entry(stream_name.clone())
                .or_default()
                .extend(trimmed);
        }
    }
    (outputs, failures)
}

/// The stream's schema once `rows` are in it, as the write path keys and partitions by it.
pub(super) async fn resolve_batch_schema<T>(
    org_id: &str,
    stream_name: &str,
    stream_schema_map: &mut HashMap<String, SchemaCache>,
    rows: &mut [T],
    record: fn(&mut T) -> &mut json::Map<String, json::Value>,
    min_timestamp: i64,
    has_uds: bool,
) -> Result<(Arc<Schema>, String)> {
    let records: Vec<_> = rows.iter_mut().map(|row| &*record(row)).collect();
    check_metrics_schema(
        org_id,
        stream_name,
        stream_schema_map,
        &records,
        min_timestamp,
        has_uds,
    )
    .await?;
    drop(records);
    // the check that turned the UDS on projected the schema, which would drop unpacked columns
    if let Some(fields) = newly_enabled_uds_fields(
        StreamType::Metrics,
        has_uds,
        stream_schema_map.get(stream_name),
    ) {
        repack_records(rows.iter_mut().map(record), &fields);
        let records: Vec<_> = rows.iter_mut().map(|row| &*record(row)).collect();
        check_metrics_schema(
            org_id,
            stream_name,
            stream_schema_map,
            &records,
            min_timestamp,
            true,
        )
        .await?;
    }

    let schema = stream_schema_map
        .get(stream_name)
        .unwrap()
        .schema()
        .as_ref()
        .clone()
        .with_metadata(HashMap::new());
    let schema_key = schema.hash_key();
    Ok((Arc::new(schema), schema_key))
}

/// Redacts one stream's records; callers must run this before the series hash is computed.
#[cfg(feature = "enterprise")]
pub(super) async fn apply_redaction<T>(
    org_id: &str,
    stream_name: &str,
    records: &mut [(json::Map<String, json::Value>, T)],
) {
    if records.is_empty()
        || config::meta::self_reporting::redaction::is_self_reporting_stream(
            org_id,
            stream_name,
            config::meta::stream::StreamType::Metrics,
        )
    {
        return;
    }
    let mut rows: Vec<(i64, json::Map<String, json::Value>)> = records
        .iter_mut()
        .map(|(record, _)| {
            let ts = record
                .get(TIMESTAMP_COL_NAME)
                .and_then(json::Value::as_i64)
                .unwrap_or_default();
            (ts, std::mem::take(record))
        })
        .collect();
    match o2_enterprise::enterprise::re_patterns::get_pattern_manager().await {
        Ok(pattern_manager) => {
            if let Err(e) = pattern_manager.process_at_ingestion(
                org_id,
                StreamType::Metrics,
                stream_name,
                &mut rows,
            ) {
                log::error!(
                    "[METRICS] error applying SDR patterns for stream {org_id}/{stream_name}: {e}"
                );
            }
        }
        Err(e) => {
            log::error!(
                "[METRICS] failed to get pattern manager for SDR redaction: org_id: {org_id}, error: {e}"
            );
            crate::self_reporting::redaction_evidence::publish_scan_unavailable_for_streams(
                org_id,
                StreamType::Metrics,
                std::iter::once((stream_name, rows.as_slice())),
                config::meta::self_reporting::redaction::FailPosture::Open,
            )
            .await;
        }
    }
    for ((record, _), (_, redacted)) in records.iter_mut().zip(rows) {
        *record = redacted;
    }
}

/// Buffers one stream's records into write partitions, running its realtime alerts on each first.
pub(super) async fn buffer_stream_records(
    org_id: &str,
    records: impl IntoIterator<Item = (json::Map<String, json::Value>, i64)>,
    schema: &Arc<Schema>,
    schema_key: &str,
    partition_keys: Option<&Vec<StreamPartition>>,
    alerts: Option<&Vec<std::sync::Arc<alert::Alert>>>,
    partitions: &mut HashMap<String, SchemaRecords>,
) -> Option<StreamTriggers> {
    let partition_keys = partition_keys.unwrap_or(&NO_PARTITION_KEYS);
    let partition_time_level = infra::schema::get_partition_time_level(StreamType::Metrics);
    let mut partition_memo = PartitionMemo::new(partition_keys, partition_time_level);
    let alert_keys: Vec<String> = alerts
        .map(|alerts| {
            alerts
                .iter()
                .map(|alert| {
                    format!(
                        "{org_id}/{}/{}/{}",
                        StreamType::Metrics,
                        alert.stream_name,
                        alert.get_unique_key()
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    let mut triggers: TriggerAlertData = Vec::with_capacity(alert_keys.len());
    let mut trigger_slots: HashMap<String, super::TriggerSlot> = HashMap::new();
    // An org with an alert downtime classifies each series before the label cap.
    let mut mute_split = alerts.and_then(|_| {
        crate::ingestion::realtime_mute::RealtimeMuteSplit::for_org(
            org_id,
            super::TRIGGER_LABEL_LIMIT,
        )
    });
    // Every alert passed in is on this one stream: the caller looks them up by its key.
    let alert_stream = alerts
        .and_then(|alerts| alerts.first())
        .map(|alert| alert.stream_name.as_str());
    let redaction = match alert_stream {
        Some(stream) => output_redaction(org_id, StreamType::Metrics, stream).await,
        None => OutputRedaction::Unprotected,
    };
    let mut deferred = Vec::new();

    for (record, timestamp) in records {
        if let Some(alerts) = alerts {
            // The signature keys the stored series, so it is taken from the raw labels.
            let signature = super::series_signature(&record);
            match &redaction {
                OutputRedaction::Unprotected => {
                    evaluate_record_alerts(
                        &record,
                        signature,
                        alerts,
                        &alert_keys,
                        &mut triggers,
                        &mut trigger_slots,
                        mute_split.as_mut(),
                    )
                    .await
                }
                OutputRedaction::Protected(_) => deferred.push((record.clone(), signature)),
                OutputRedaction::Unavailable(_) => {}
            }
        }

        let partition = partition_memo.buffer(timestamp, &record, schema_key, partitions, || {
            SchemaRecords {
                schema_key: schema_key.to_string(),
                schema: schema.clone(),
                records: vec![],
                records_size: 0,
            }
        });
        let record = json::Value::Object(record);
        partition.records_size += estimate_json_bytes(&record);
        partition.records.push(Arc::new(record));
    }

    if let (Some(alerts), Some(stream)) = (alerts, alert_stream)
        && redaction != OutputRedaction::Unprotected
    {
        let (rows, signatures): (Vec<_>, Vec<_>) = deferred.into_iter().unzip();
        match alert_rows(&redaction, org_id, StreamType::Metrics, stream, rows) {
            Ok(rows) => {
                for (row, signature) in rows.iter().zip(signatures) {
                    evaluate_record_alerts(
                        row,
                        signature,
                        alerts,
                        &alert_keys,
                        &mut triggers,
                        &mut trigger_slots,
                        mute_split.as_mut(),
                    )
                    .await;
                }
            }
            Err(reason) => {
                report_unredactable_alerts(org_id, StreamType::Metrics, stream, alerts, &reason)
            }
        }
    }

    (!triggers.is_empty() || mute_split.is_some()).then_some(StreamTriggers {
        triggers,
        mute_split,
    })
}

/// Each stream's WAL entries, from its JSON partitions and from what went straight to arrow.
pub(super) fn entries_by_stream(
    org_id: &str,
    json_partitions: HashMap<String, HashMap<String, SchemaRecords>>,
    columnar_streams: impl IntoIterator<Item = (String, ColumnarStream)>,
) -> Result<HashMap<String, Vec<ingester::Entry>>> {
    let mut entries: HashMap<String, Vec<ingester::Entry>> = json_partitions
        .into_iter()
        .map(|(stream_name, partitions)| {
            let stream_entries = schema_records_to_entries(org_id, &stream_name, partitions);
            (stream_name, stream_entries)
        })
        .collect();
    // both paths can have written to the same stream in one request
    for (stream_name, columnar) in columnar_streams {
        let stream_entries = columnar.into_entries(org_id, &stream_name)?;
        entries
            .entry(stream_name)
            .or_default()
            .extend(stream_entries);
    }
    Ok(entries)
}

/// Writes the streams' entries to the WAL, sharing one write among the streams of a writer, and
/// reports usage per stream once its write succeeded.
pub(super) async fn write_streams(
    org_id: &str,
    entries_by_stream: HashMap<String, Vec<ingester::Entry>>,
    stream_pipelines: &HashMap<String, Vec<ExecutablePipeline>>,
    user: &IngestUser,
    usage_type: UsageType,
    start: &Instant,
    started_at: i64,
) -> Result<WriteTimings> {
    let mut timings = WriteTimings::default();
    let mut writers = HashMap::new();
    let mut streams = Vec::with_capacity(entries_by_stream.len());
    for (stream_name, entries) in entries_by_stream {
        // a stream buffers nothing when every sample of it was NaN
        if entries.is_empty() {
            continue;
        }

        let t = Instant::now();
        if db::compact::retention::is_deleting_stream(
            org_id,
            StreamType::Metrics,
            &stream_name,
            None,
        ) {
            log::warn!("stream [{org_id}/{stream_name}] is being deleted");
            continue;
        }
        timings.deletion_check_micros += t.elapsed().as_micros();
        timings.streams += 1;

        let t = Instant::now();
        let writer = ingester::get_writer(
            get_thread_id(),
            org_id,
            StreamType::Metrics.as_str(),
            &stream_name,
        )
        .await;
        timings.get_writer_micros += t.elapsed().as_micros();

        let stats = entries_request_stats(&entries);
        streams.push((
            writer.idx(),
            StreamWrite {
                stream_name,
                stats,
                entries,
            },
        ));
        writers.insert(writer.idx(), writer);
    }

    let email = user.to_email();
    let user_email = (!email.is_empty()).then_some(email);
    for (writer_idx, chunk) in chunk_by_writer(streams, MAX_STREAMS_PER_WRITE) {
        let mut entries = Vec::new();
        let mut written = Vec::with_capacity(chunk.len());
        for stream in chunk {
            entries.extend(stream.entries);
            written.push((stream.stream_name, stream.stats));
        }
        let stream_names: Vec<&str> = written.iter().map(|(name, _)| name.as_str()).collect();

        // for performance issue, we will flush all when the app shutdown
        let fsync = false;
        let t = Instant::now();
        // every writer index in `streams` was inserted into `writers` alongside it
        write_entries(&writers[&writer_idx], &stream_names, entries, fsync).await?;
        timings.write_micros += t.elapsed().as_micros();

        for (stream_name, mut req_stats) in written {
            let fns_length: usize = stream_pipelines.get(&stream_name).map_or(0, |pipelines| {
                pipelines.iter().map(|exec_pl| exec_pl.num_of_func()).sum()
            });
            req_stats.response_time = start.elapsed().as_secs_f64() * 1000.0;
            req_stats.user_email = user_email.clone();
            let t = Instant::now();
            usage_reporting::report_request_usage_stats(
                req_stats,
                org_id,
                &stream_name,
                StreamType::Metrics,
                usage_type,
                fns_length as u16,
                started_at,
            )
            .await;
            timings.report_stats_micros += t.elapsed().as_micros();
        }
    }
    Ok(timings)
}

/// Records a successful request against `endpoint` in the HTTP metrics.
pub(super) fn observe_request(
    endpoint: &str,
    org_id: &str,
    start: &Instant,
    status: http::StatusCode,
) {
    let labels = [
        endpoint,
        status.as_str(),
        org_id,
        StreamType::Metrics.as_str(),
        "",
        "",
    ];
    metrics::HTTP_RESPONSE_TIME
        .with_label_values(&labels)
        .observe(start.elapsed().as_secs_f64());
    metrics::HTTP_INCOMING_REQUESTS
        .with_label_values(&labels)
        .inc();
}

/// Sends each stream's alert notification off the request path.
pub(super) fn spawn_triggers(stream_trigger_map: HashMap<String, Option<StreamTriggers>>) {
    // only one trigger per request; notification/db work must not block ingestion
    for entry in stream_trigger_map.into_values().flatten() {
        if !entry.triggers.is_empty() {
            spawn_realtime_triggers(entry.triggers);
        }
        if let Some(split) = entry.mute_split {
            split.spawn();
        }
    }
}

/// Groups streams by writer index, in first-seen order, into chunks of at most `max_streams`.
fn chunk_by_writer(
    streams: Vec<(usize, StreamWrite)>,
    max_streams: usize,
) -> Vec<(usize, Vec<StreamWrite>)> {
    let mut chunks: Vec<(usize, Vec<StreamWrite>)> = Vec::new();
    let mut open_chunk: HashMap<usize, usize> = HashMap::new();
    for (writer_idx, stream) in streams {
        match open_chunk.get(&writer_idx) {
            // open_chunk only holds indices of chunks already pushed
            Some(&i) if chunks[i].1.len() < max_streams => chunks[i].1.push(stream),
            _ => {
                open_chunk.insert(writer_idx, chunks.len());
                chunks.push((writer_idx, vec![stream]));
            }
        }
    }
    chunks
}

/// Runs the schema check for the records that can still change the stream schema.
async fn check_metrics_schema(
    org_id: &str,
    stream_name: &str,
    stream_schema_map: &mut HashMap<String, SchemaCache>,
    records: &[&json::Map<String, json::Value>],
    min_timestamp: i64,
    has_uds: bool,
) -> Result<()> {
    check_columns_per_record(org_id, stream_name, records)?;
    // probed once per field of every record, so it takes foldhash rather than SipHash
    let schema_fields: hashbrown::HashMap<&str, &DataType> =
        match stream_schema_map.get(stream_name) {
            Some(schema) => schema
                .schema()
                .fields()
                .iter()
                .map(|f| (f.name().as_str(), f.data_type()))
                .collect(),
            None => hashbrown::HashMap::default(),
        };
    let evolving: Vec<&json::Map<String, json::Value>> = records
        .iter()
        .copied()
        .filter(|record| record_evolves_schema(record, &schema_fields))
        .collect();
    drop(schema_fields);
    // a user-defined schema is applied by check_for_schema itself, so it cannot be skipped
    if !evolving.is_empty() || has_uds {
        let checked = if evolving.is_empty() {
            records.to_vec()
        } else {
            evolving
        };
        check_for_schema(
            org_id,
            stream_name,
            StreamType::Metrics,
            stream_schema_map,
            checked,
            min_timestamp,
            false, // is_derived is false for metrics
        )
        .await?;
    }
    Ok(())
}

/// `check_for_schema` applies the column limit to the batch's merged schema, not to one record.
fn check_columns_per_record(
    org_id: &str,
    stream_name: &str,
    records: &[&json::Map<String, json::Value>],
) -> Result<()> {
    let limit = get_config().limit.req_cols_per_record_limit;
    for record in records {
        check_record_columns_limit(org_id, StreamType::Metrics, stream_name, record, limit, &[])?;
    }
    Ok(())
}

/// Whether this record can still change the schema, as `infer_json_schema_from_map` sees it.
fn record_evolves_schema(
    record: &json::Map<String, json::Value>,
    fields: &hashbrown::HashMap<&str, &DataType>,
) -> bool {
    record.iter().any(|(key, value)| {
        let Some(inferred) = inferred_column_type(key, value) else {
            return false;
        };
        fields
            .get(key.as_str())
            .is_none_or(|existing| **existing != inferred)
    })
}

/// Whether the stream already stores `value` as `Float64`, the column a stale marker's NULL needs.
pub(super) fn has_value_column(schema: Option<&SchemaCache>) -> bool {
    schema.is_some_and(|schema| {
        schema
            .schema()
            .field_with_name(VALUE_LABEL)
            .is_ok_and(|field| field.data_type() == &DataType::Float64)
    })
}

/// The fields of a stream's user-defined schema, if it has one.
pub(super) fn defined_schema<'a>(
    user_defined_schema_map: &'a HashMap<String, Option<HashSet<String>>>,
    stream_name: &str,
) -> Option<&'a HashSet<String>> {
    user_defined_schema_map
        .get(stream_name)
        .and_then(Option::as_ref)
}

/// Keeps only a user-defined schema's fields, when the stream has one.
pub(super) fn trim_to_defined_schema(
    record: json::Map<String, json::Value>,
    defined_fields: Option<&HashSet<String>>,
) -> json::Map<String, json::Value> {
    match defined_fields {
        Some(fields) => refactor_map(record, fields),
        None => record,
    }
}

fn into_record(value: json::Value) -> json::Map<String, json::Value> {
    let json::Value::Object(record) = value else {
        unreachable!("a metric record is always an object")
    };
    record
}

async fn evaluate_record_alerts(
    record: &json::Map<String, json::Value>,
    dedup: u64,
    alerts: &[std::sync::Arc<alert::Alert>],
    alert_keys: &[String],
    triggers: &mut TriggerAlertData,
    trigger_slots: &mut HashMap<String, super::TriggerSlot>,
    mut mute_split: Option<&mut crate::ingestion::realtime_mute::RealtimeMuteSplit>,
) {
    for (alert, key) in alerts.iter().zip(alert_keys) {
        // one row per label set: a series repeats its labels on every sample
        let wanted = match mute_split.as_deref() {
            Some(split) => !split.is_full(key) && !split.seen(key, dedup),
            None => super::trigger_wants_labels(trigger_slots, key, dedup),
        };
        if !wanted {
            continue;
        }
        if !crate::alerts::realtime_matches(&alert.query_condition, record) {
            continue;
        }
        let rows = vec![record.clone()];
        match mute_split.as_deref_mut() {
            Some(split) => split.push(key, alert, rows, Some(dedup)).await,
            None => super::merge_trigger_rows(triggers, trigger_slots, key, dedup, alert, rows),
        }
    }
}

#[cfg(test)]
mod tests {
    use config::{
        TIMESTAMP_COL_NAME,
        meta::{
            pipeline::{
                Pipeline, PipelineKind,
                components::{Edge, FunctionParams, Node, NodeData, PipelineSource},
            },
            promql::{HASH_LABEL, NAME_LABEL, VALUE_LABEL},
            stream::StreamParams,
        },
    };
    use datafusion::arrow::datatypes::Field;

    use super::*;
    use crate::ingestion::get_write_partition_key;

    /// Each destination's rows as (value, side) pairs.
    type ValueSides<T> = HashMap<String, Vec<(i64, T)>>;

    fn record_with(columns: usize) -> json::Map<String, json::Value> {
        let mut record = json::Map::new();
        for i in 0..columns {
            record.insert(format!("label_{i}"), json::json!("v"));
        }
        record
    }

    fn value_schema(value_type: Option<DataType>) -> SchemaCache {
        let mut fields = vec![Field::new(NAME_LABEL, DataType::Utf8, true)];
        if let Some(value_type) = value_type {
            fields.push(Field::new(VALUE_LABEL, value_type, true));
        }
        SchemaCache::new(Schema::new(fields))
    }

    /// Runs `pipelines` over `records`, each carrying `side`; returns each destination's
    /// (value, side) rows, sorted, and each failure's (stream, records).
    async fn run_result_array<T: Clone + Ord>(
        pipelines: &HashMap<String, Vec<ExecutablePipeline>>,
        records: &[json::Value],
        side: T,
        side_of: fn(&json::Map<String, json::Value>) -> anyhow::Result<T>,
    ) -> (ValueSides<T>, Vec<(String, usize)>) {
        let inputs = HashMap::from([(
            "ra_src".to_string(),
            records
                .iter()
                .map(|record| (record.clone(), side.clone()))
                .collect(),
        )]);
        let mut partitions = HashMap::from([
            ("ra_dst".to_string(), Vec::new()),
            ("ra_copy".to_string(), Vec::new()),
        ]);
        let (outputs, failures) = run_pipelines(
            "ra_side_org",
            pipelines,
            inputs,
            side_of,
            &HashMap::new(),
            &mut partitions,
        )
        .await;
        let rows = outputs
            .into_iter()
            .map(|(stream, rows)| {
                let mut rows: Vec<(i64, T)> = rows
                    .into_iter()
                    .map(|(record, side)| (record[VALUE_LABEL].as_i64().unwrap(), side))
                    .collect();
                rows.sort();
                (stream, rows)
            })
            .collect();
        let failures = failures
            .into_iter()
            .map(|failure| match failure {
                PipelineFailure::Batch {
                    stream_name,
                    records,
                    ..
                }
                | PipelineFailure::DroppedOutputs {
                    stream_name,
                    records,
                    ..
                } => (stream_name, records),
                PipelineFailure::MissingInputs { message } => panic!("{message}"),
            })
            .collect();
        (rows, failures)
    }

    /// Compiles two pipelines on `ra_src`: the identity `#ResultArray#` VRL `function` into
    /// `ra_dst`, and a plain copy into `ra_copy`.
    async fn result_array_pipelines(function: &str) -> HashMap<String, Vec<ExecutablePipeline>> {
        crate::ingestion::sdr_outputs::init_test_pattern_manager().await;
        let org = "ra_side_org";
        transform::QUERY_FUNCTIONS.insert(
            format!("{org}/{function}"),
            config::meta::function::Transform {
                function: "#ResultArray#\n.".to_string(),
                name: function.to_string(),
                params: "row".to_string(),
                num_args: 1,
                trans_type: Some(0),
                streams: None,
            },
        );
        let node = |id: &str, data: NodeData| {
            Node::new(id.to_string(), data, 0.0, 0.0, "default".to_string())
        };
        let stream =
            |name: &str| NodeData::Stream(StreamParams::new(org, name, StreamType::Metrics));
        let chain = |id: &str, nodes: Vec<Node>| Pipeline {
            id: id.to_string(),
            version: 1,
            enabled: true,
            org: org.to_string(),
            name: id.to_string(),
            description: String::new(),
            source: PipelineSource::Realtime(StreamParams::new(org, "ra_src", StreamType::Metrics)),
            kind: PipelineKind::User,
            edges: nodes
                .windows(2)
                .map(|pair| Edge::new(pair[0].get_node_id(), pair[1].get_node_id()))
                .collect(),
            nodes,
        };
        let function_node = NodeData::Function(FunctionParams {
            name: function.to_string(),
            after_flatten: false,
            num_args: 0,
            raw_fn: None,
        });
        let result_array = chain(
            "ra_pl",
            vec![
                node("src", stream("ra_src")),
                node("fn", function_node),
                node("dst", stream("ra_dst")),
            ],
        );
        let copy = chain(
            "copy_pl",
            vec![
                node("src", stream("ra_src")),
                node("dst", stream("ra_copy")),
            ],
        );
        let mut compiled = Vec::new();
        for pipeline in [&result_array, &copy] {
            compiled.push(ExecutablePipeline::new_unreported(pipeline).await.unwrap());
        }
        transform::QUERY_FUNCTIONS.remove(&format!("{org}/{function}"));
        HashMap::from([("ra_src".to_string(), compiled)])
    }

    /// One record per side-extraction outcome: a valid, a missing and an invalid `__type__`,
    /// and a missing and a non-integer `_timestamp`.
    fn result_array_records() -> [json::Value; 5] {
        [
            json::json!({"value": 1, "__type__": "COUNTER", "_timestamp": 1000}),
            json::json!({"value": 2, "_timestamp": 2000}),
            json::json!({"value": 3, "__type__": "bogus", "_timestamp": 3000}),
            json::json!({"value": 4, "__type__": "gauge"}),
            json::json!({"value": 5, "__type__": "summary", "_timestamp": 1.5}),
        ]
    }

    #[test]
    fn test_chunk_by_writer_groups_and_caps_streams_keeping_their_stats() {
        let stream = |name: &str, rows: usize| {
            let entries = vec![ingester::Entry {
                stream: Arc::from(name),
                data: (0..rows).map(|_| Arc::new(json::json!({}))).collect(),
                data_size: rows * 10,
                ..ingester::Entry::new()
            }];
            StreamWrite {
                stream_name: name.to_string(),
                stats: entries_request_stats(&entries),
                entries,
            }
        };
        type Chunks = &'static [(usize, &'static [&'static str])];
        let input = [(0, "a"), (1, "b"), (0, "c"), (0, "d"), (1, "e")];
        let cases: [(usize, Chunks); 4] = [
            (
                1,
                &[
                    (0, &["a"]),
                    (1, &["b"]),
                    (0, &["c"]),
                    (0, &["d"]),
                    (1, &["e"]),
                ],
            ),
            (2, &[(0, &["a", "c"]), (1, &["b", "e"]), (0, &["d"])]),
            (3, &[(0, &["a", "c", "d"]), (1, &["b", "e"])]),
            (8, &[(0, &["a", "c", "d"]), (1, &["b", "e"])]),
        ];
        for (max_streams, expected) in cases {
            let streams = input
                .iter()
                .enumerate()
                .map(|(i, (writer, name))| (*writer, stream(name, i + 1)))
                .collect();
            let chunks = chunk_by_writer(streams, max_streams);

            let got: Vec<(usize, Vec<&str>)> = chunks
                .iter()
                .map(|(writer, chunk)| {
                    (
                        *writer,
                        chunk.iter().map(|s| s.stream_name.as_str()).collect(),
                    )
                })
                .collect();
            let want: Vec<(usize, Vec<&str>)> = expected
                .iter()
                .map(|(writer, names)| (*writer, names.to_vec()))
                .collect();
            assert_eq!(got, want, "max_streams {max_streams}");
            for chunk in chunks.iter().flat_map(|(_, chunk)| chunk) {
                let rows = input
                    .iter()
                    .position(|(_, n)| *n == chunk.stream_name)
                    .unwrap()
                    + 1;
                assert_eq!(chunk.stats.records, rows as i64, "{}", chunk.stream_name);
                assert_eq!(chunk.entries[0].stream.as_ref(), chunk.stream_name);
            }
        }
        assert!(chunk_by_writer(Vec::new(), 8).is_empty());
    }

    #[test]
    fn test_stream_key_checks_drop_only_unstorable_streams() {
        let long_name = "m".repeat(infra::file_list::STREAM_KEY_MAX_LEN);
        let bounded =
            infra::file_list::stream_key_violation("org", StreamType::Metrics, &long_name)
                .is_some();
        let mut checks = StreamKeyChecks::default();
        assert!(checks.violation("org", "short").is_none());
        assert_eq!(checks.violation("org", &long_name).is_some(), bounded);

        let mut records: RecordsByStream<()> = HashMap::new();
        records.insert("short".to_string(), vec![(record_with(1), ())]);
        records.insert(
            long_name.clone(),
            vec![(record_with(1), ()), (record_with(1), ())],
        );
        let dropped = checks.drop_unstorable("org", &mut records);
        assert!(records.contains_key("short"));
        assert_eq!(records.contains_key(&long_name), !bounded);
        if bounded {
            assert_eq!(dropped.len(), 1);
            assert_eq!(dropped[0].0, long_name);
            assert!(dropped[0].1.starts_with("Stream name too long"));
            assert_eq!(dropped[0].2, 2);
        } else {
            assert!(dropped.is_empty());
        }
    }

    #[test]
    fn test_has_value_column_only_for_a_float64_value() {
        assert!(has_value_column(Some(&value_schema(Some(
            DataType::Float64
        )))));
        assert!(!has_value_column(Some(&value_schema(Some(DataType::Utf8)))));
        // a stream created from metadata alone has no `value` field
        assert!(!has_value_column(Some(&value_schema(None))));
        assert!(!has_value_column(None));
    }

    #[test]
    fn test_columns_per_record_rejects_only_a_record_over_the_limit() {
        let limit = get_config().limit.req_cols_per_record_limit;

        let (first, second) = (record_with(limit), record_with(limit));
        assert!(check_columns_per_record("org", "m", &[&first, &second]).is_ok());

        let wide = record_with(limit + 1);
        assert!(check_columns_per_record("org", "m", &[&wide]).is_err());

        // a null claims no column, so it cannot push a record over the limit
        let mut padded = record_with(limit);
        padded.insert("spare".to_string(), json::Value::Null);
        assert!(check_columns_per_record("org", "m", &[&padded]).is_ok());
    }

    #[test]
    fn test_record_evolves_schema_sees_a_type_change_on_a_known_field() {
        let (utf8, int64, uint64) = (DataType::Utf8, DataType::Int64, DataType::UInt64);
        let fields: hashbrown::HashMap<&str, &DataType> = [
            (NAME_LABEL, &utf8),
            (VALUE_LABEL, &int64),
            (TIMESTAMP_COL_NAME, &int64),
            (HASH_LABEL, &uint64),
        ]
        .into_iter()
        .collect();
        let mut record = json::Map::new();
        record.insert(NAME_LABEL.to_string(), json::json!("http_requests"));
        record.insert(TIMESTAMP_COL_NAME.to_string(), json::json!(5_i64));
        record.insert(HASH_LABEL.to_string(), json::json!(7_u64));
        record.insert(VALUE_LABEL.to_string(), json::json!(1_i64));

        assert!(!record_evolves_schema(&record, &fields));
        record.insert(VALUE_LABEL.to_string(), json::json!(1.5));
        assert!(record_evolves_schema(&record, &fields));
    }

    #[test]
    fn test_record_evolves_schema_on_an_unseen_field_but_not_on_a_null() {
        let (utf8, float64, int64, uint64) = (
            DataType::Utf8,
            DataType::Float64,
            DataType::Int64,
            DataType::UInt64,
        );
        let fields: hashbrown::HashMap<&str, &DataType> = [
            (NAME_LABEL, &utf8),
            (VALUE_LABEL, &float64),
            (TIMESTAMP_COL_NAME, &int64),
            (HASH_LABEL, &uint64),
        ]
        .into_iter()
        .collect();
        let mut record = json::Map::new();
        record.insert(NAME_LABEL.to_string(), json::json!("http_requests"));
        record.insert(TIMESTAMP_COL_NAME.to_string(), json::json!(5_i64));
        record.insert(HASH_LABEL.to_string(), json::json!(7_u64));
        record.insert(VALUE_LABEL.to_string(), json::json!(1.5));

        assert!(!record_evolves_schema(&record, &fields));
        record.insert("unset".to_string(), json::Value::Null);
        assert!(!record_evolves_schema(&record, &fields));
        record.insert("instance".to_string(), json::json!("host-1"));
        assert!(record_evolves_schema(&record, &fields));
    }

    #[test]
    fn test_trim_to_defined_schema_keeps_only_defined_fields() {
        let record = into_record(json::json!({"a": "1", "b": "2", "_timestamp": 5}));
        let defined = HashSet::from(["a".to_string(), TIMESTAMP_COL_NAME.to_string()]);

        let trimmed = trim_to_defined_schema(record.clone(), Some(&defined));
        assert!(trimmed.contains_key("a") && !trimmed.contains_key("b"));

        let untouched = trim_to_defined_schema(record, None);
        assert_eq!(untouched.len(), 3);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn protected_metric_alert_rows_are_redacted_and_keyed_by_raw_labels() {
        use config::meta::alerts::Operator;

        use crate::ingestion::sdr_outputs::{protect_test_stream, test_realtime_alert};

        protect_test_stream("sdr_metrics", StreamType::Metrics, "cpu").await;
        let alerts = vec![test_realtime_alert(
            StreamType::Metrics,
            "cpu",
            "level",
            Operator::EqualTo,
            "error",
        )];
        // Both emails redact to the same text, so only raw signatures keep two series apart.
        let records = ["alice@corp.com", "bob@corp.com"].map(|email| {
            let mut record = json::Map::new();
            record.insert(NAME_LABEL.to_string(), json::json!("cpu"));
            record.insert("level".to_string(), json::json!("error"));
            record.insert("email".to_string(), json::json!(email));
            (record, 1_000_000)
        });
        let mut partitions = HashMap::new();

        let triggers = buffer_stream_records(
            "sdr_metrics",
            records.clone(),
            &Arc::new(Schema::empty()),
            "key",
            None,
            Some(&alerts),
            &mut partitions,
        )
        .await
        .unwrap();

        let rows = &triggers.triggers[0].1;
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| row["email"] == "[REDACTED]"));
        let stored: Vec<&json::Value> = partitions
            .values()
            .flat_map(|partition| partition.records.iter().map(|record| &record["email"]))
            .collect();
        assert_eq!(
            stored,
            [&json::json!("alice@corp.com"), &json::json!("bob@corp.com")]
        );
    }

    #[tokio::test]
    async fn test_buffer_stream_records_keys_each_record_as_the_write_path_does() {
        let schema = Arc::new(Schema::empty());
        let timestamps = [
            -3_601_000_000_i64,
            -1_000_000,
            1_000_000,
            2_000_000,
            3_600_000_000,
            1_000_000,
        ];
        let records = timestamps.iter().map(|ts| {
            let mut record = json::Map::new();
            record.insert("host".to_string(), json::json!("a"));
            (record, *ts)
        });
        let mut partitions = HashMap::new();
        buffer_stream_records("org", records, &schema, "key", None, None, &mut partitions).await;

        let level = infra::schema::get_partition_time_level(StreamType::Metrics);
        for ts in timestamps {
            let expected =
                get_write_partition_key(ts, &Vec::new(), level, &json::Map::new(), Some("key"));
            assert!(partitions.contains_key(&expected), "{ts}");
        }
        let written: usize = partitions.values().map(|p| p.records.len()).sum();
        assert_eq!(partitions.len(), 4);
        assert_eq!(written, timestamps.len());
    }

    #[test]
    fn the_ingest_window_keeps_its_bounds_and_drops_what_lies_outside() {
        let window = IngestWindow {
            min_ts: 100,
            max_ts: 200,
        };
        assert_eq!(window.discard(100), None);
        assert_eq!(window.discard(150), None);
        assert_eq!(window.discard(200), None);
        assert_eq!(window.discard(99), Some(WindowDiscard::TooOld));
        assert_eq!(window.discard(i64::MIN), Some(WindowDiscard::TooOld));
        assert_eq!(window.discard(201), Some(WindowDiscard::TooNew));
    }

    #[test]
    fn the_ingest_window_follows_the_configured_limits() {
        let limit = &get_config().limit;
        let before = now_micros();
        let window = IngestWindow::now();
        let after = now_micros();
        assert!(window.min_ts >= before - limit.ingest_allowed_upto_micro);
        assert!(window.min_ts <= after - limit.ingest_allowed_upto_micro);
        assert!(window.max_ts >= before + limit.ingest_allowed_in_future_micro);
        assert!(window.max_ts <= after + limit.ingest_allowed_in_future_micro);
        assert_eq!(window.discard(before), None);
    }

    #[test]
    fn a_window_discard_reuses_the_shared_policy_messages() {
        let too_old = WindowDiscard::TooOld.message();
        let too_new = WindowDiscard::TooNew.message();
        assert_eq!(too_old, schema::get_upto_discard_error().to_string());
        assert_eq!(too_new, schema::get_future_discard_error().to_string());
        assert!(schema::is_window_discard_error(&anyhow::anyhow!(too_old)));
        assert!(schema::is_window_discard_error(&anyhow::anyhow!(too_new)));
    }

    #[tokio::test]
    async fn test_result_array_outputs_take_their_side_from_the_record() {
        let pipelines = result_array_pipelines("ra_side_fn").await;
        let records = result_array_records();

        // json: the copy keeps the input's type; the result-array output reads `__type__`
        let (rows, failures) = run_result_array(
            &pipelines,
            &records,
            "histogram",
            crate::metrics::json::metric_type_of,
        )
        .await;
        assert_eq!(
            rows["ra_dst"],
            vec![(1, "counter"), (2, "gauge"), (4, "gauge"), (5, "summary")]
        );
        assert_eq!(
            rows["ra_copy"],
            (1..=5_i64).map(|v| (v, "histogram")).collect::<Vec<_>>()
        );
        assert_eq!(failures, vec![("ra_dst".to_string(), 1)]);

        // otlp carries no side data
        let (rows, failures) = run_result_array(&pipelines, &records, (), |_| Ok(())).await;
        assert_eq!(
            rows["ra_dst"],
            (1..=5_i64).map(|v| (v, ())).collect::<Vec<_>>()
        );
        assert_eq!(rows["ra_copy"], rows["ra_dst"]);
        assert!(failures.is_empty(), "{failures:?}");

        // prom: the result-array output's own integer `_timestamp`, else dropped and reported
        let (rows, failures) = run_result_array(
            &pipelines,
            &records,
            7,
            crate::metrics::prom::sample_timestamp,
        )
        .await;
        assert_eq!(rows["ra_dst"], vec![(1, 1000), (2, 2000), (3, 3000)]);
        assert_eq!(
            rows["ra_copy"],
            (1..=5_i64).map(|v| (v, 7)).collect::<Vec<_>>()
        );
        assert_eq!(failures, vec![("ra_dst".to_string(), 2)]);
    }

    #[tokio::test]
    async fn test_a_prom_result_array_drop_is_reported_on_the_pipelines_error_list() {
        let pipelines = result_array_pipelines("ra_report_fn").await;
        let inputs = HashMap::from([(
            "ra_src".to_string(),
            result_array_records()
                .into_iter()
                .map(|record| (record, 7))
                .collect(),
        )]);
        let mut partitions = HashMap::from([
            ("ra_dst".to_string(), Vec::new()),
            ("ra_copy".to_string(), Vec::new()),
        ]);

        let (_, failures) = run_pipelines(
            "ra_side_org",
            &pipelines,
            inputs,
            crate::metrics::prom::sample_timestamp,
            &HashMap::new(),
            &mut partitions,
        )
        .await;

        let reports: Vec<ErrorData> = failures
            .into_iter()
            .map(|failure| match failure {
                PipelineFailure::DroppedOutputs { error, .. } => *error,
                PipelineFailure::Batch { message, .. }
                | PipelineFailure::MissingInputs { message } => {
                    panic!("not reported to the pipeline: {message}")
                }
            })
            .collect();
        let [mut report] = reports
            .try_into()
            .expect("one report, from the result-array pipeline");
        assert!(report._timestamp > 0);
        report._timestamp = 0;
        let mut expected = PipelineError::new("ra_pl", "ra_pl");
        expected.error = Some(
            "[Ingestion]: Stream ra_src pipeline ra_pl dropped 2 records bound for ra_dst: _timestamp is missing or not an integer"
                .to_string(),
        );
        assert_eq!(
            report,
            ErrorData {
                _timestamp: 0,
                stream_params: StreamParams::new("ra_side_org", "ra_src", StreamType::Metrics),
                error_source: ErrorSource::Pipeline(expected),
            }
        );
    }
}
