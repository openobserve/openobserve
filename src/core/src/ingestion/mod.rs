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
    io::Write,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
};

use arrow_schema::{DataType, FieldRef, Schema};
use chrono::{TimeZone, Utc};
use config::{
    SIZE_IN_MB, TIMESTAMP_COL_NAME,
    cluster::{LOCAL_NODE, LOCAL_NODE_ID},
    ider::SnowflakeIdGenerator,
    meta::{
        alerts::{TriggerCondition, alert::Alert},
        pipeline::PipelineKind,
        promql::HASH_LABEL,
        self_reporting::usage::{RequestStats, RunOutcome, TriggerData, TriggerDataType},
        stream::{PartitionTimeLevel, StreamParams, StreamPartition, StreamType},
        triggers::ScheduledTriggerData,
    },
    utils::{
        json::{self, *},
        schema::format_partition_key,
        time::{DAY_MICRO_SECS, HOUR_MICRO_SECS},
    },
};
use dashmap::{DashMap, mapref::entry::Entry};
use db::{
    self,
    alerts::{alert::scheduler_key, realtime_triggers::REALTIME_ALERT_TRIGGERS},
};
use infra::{
    errors::{Error, Result},
    schema::{STREAM_RECORD_ID_GENERATOR, SchemaCache},
};
use ingestion_common::IngestionRequest;
use proto::cluster_rpc::IngestionType;
use schema::{check_for_schema, check_request_columns_limit};
use usage_reporting::publish_triggers_usage;
use vrl::compiler::runtime::Runtime;

use super::{
    db::alerts::alert,
    pipeline::{batch_execution::ExecutablePipeline, db as pipeline},
};
use crate::{
    alerts::alert::{AlertError, AlertExt, NotificationOutcome, send_attempted},
    common::{
        infra::config::STREAM_ALERTS,
        meta::stream::{SchemaEvolution, SchemaRecords},
    },
};

pub mod columnar;
pub mod feature_writer;
pub mod grpc;
pub mod ingestion_service;
pub mod realtime_mute;
pub mod rejections;

/// Global atomic counter for round-robin distribution of requests across memory table buckets.
/// This ensures even distribution of ingestion load across multiple buckets in axum.
static REQUEST_COUNTER: AtomicUsize = AtomicUsize::new(0);

/// `org/alert` -> until, so one node fires each realtime alert once per floor.
static REALTIME_FLOOR_CLAIMS: LazyLock<DashMap<String, (i64, u64)>> = LazyLock::new(DashMap::new);

/// Tells claims of one key apart, so a request releases only its own.
static REALTIME_FLOOR_TOKENS: AtomicU64 = AtomicU64::new(0);

/// Each real-time alert with its matching rows and what is known of their downtime.
pub type TriggerAlertData = Vec<(Arc<Alert>, Vec<Map<String, Value>>, RealtimeMute)>;

/// A firing the node-local floor admitted, with the token that may release that floor.
type AdmittedTrigger = (Arc<Alert>, Vec<Map<String, Value>>, RealtimeMute, u64);

/// The downtime decision a real-time trigger carries from ingestion.
#[derive(Clone, Debug, PartialEq)]
pub enum RealtimeMute {
    /// Not classified at ingestion (the org has no alert downtime then); decided at send time.
    Unchecked,
    /// Every carried row is outside any downtime.
    Unmuted,
    /// Every matching row was muted; the merged downtime.
    Muted(config::meta::downtimes::ActiveDowntime),
}

/// How one admitted firing ended, which decides whether its floor outlives it.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Firing {
    /// Another firing holds the cluster claim, or the claim could not be made.
    Lost,
    /// An earlier suppression by the same downtime holds this node's per-downtime floor.
    Deduped,
    Suppressed,
    Sent,
    SendFailed,
}

/// The cluster claim, its release and the send of one realtime firing, apart from its decisions.
trait FiringEffects {
    fn claim(
        &self,
        claim: &db::scheduler::Trigger,
        now: i64,
    ) -> impl Future<Output = Result<bool>> + Send;
    fn release(
        &self,
        claim: &db::scheduler::Trigger,
        now: i64,
    ) -> impl Future<Output = Result<bool>> + Send;
    fn send(
        &self,
        alert: &Alert,
        rows: &[Map<String, Value>],
        now: i64,
    ) -> impl Future<Output = Result<NotificationOutcome, AlertError>> + Send;
}

/// The scheduler table and the alert's destinations.
struct LiveFiring;

impl FiringEffects for LiveFiring {
    fn claim(
        &self,
        claim: &db::scheduler::Trigger,
        now: i64,
    ) -> impl Future<Output = Result<bool>> + Send {
        db::scheduler::claim_realtime_trigger(claim, now)
    }

    fn release(
        &self,
        claim: &db::scheduler::Trigger,
        now: i64,
    ) -> impl Future<Output = Result<bool>> + Send {
        db::scheduler::release_realtime_trigger(claim, now)
    }

    async fn send(
        &self,
        alert: &Alert,
        rows: &[Map<String, Value>],
        now: i64,
    ) -> Result<NotificationOutcome, AlertError> {
        let trace_id = format!("eval_trigg_{}", config::ider::generate_trace_id());
        log::info!(
            "Evaluating trigger for alert: {}/{} with trace id {trace_id}",
            alert.org_id,
            alert.name
        );
        alert
            .send_notification(&trace_id, rows, now, None, now, None, None, None, &[], None)
            .await
    }
}

/// Memoizes the write partition per time bucket while no partition key is enabled.
pub struct PartitionMemo<'a> {
    partition_keys: &'a Vec<StreamPartition>,
    time_level: PartitionTimeLevel,
    keyed_by_time_only: bool,
    bucket_micros: i64,
    last: Option<(i64, String)>,
}

impl<'a> PartitionMemo<'a> {
    pub fn new(partition_keys: &'a Vec<StreamPartition>, time_level: PartitionTimeLevel) -> Self {
        Self {
            partition_keys,
            time_level,
            keyed_by_time_only: partition_keys.iter().all(|key| key.disabled),
            bucket_micros: partition_bucket_micros(time_level),
            last: None,
        }
    }

    /// The partition buffer for `timestamp`, computing the key only when the time bucket changes.
    pub fn buffer<'p>(
        &mut self,
        timestamp: i64,
        record: &Map<String, Value>,
        suffix: &str,
        partitions: &'p mut HashMap<String, SchemaRecords>,
        new_partition: impl FnOnce() -> SchemaRecords,
    ) -> &'p mut SchemaRecords {
        let bucket = timestamp.div_euclid(self.bucket_micros);
        if let Some((last_bucket, key)) = &self.last
            && *last_bucket == bucket
        {
            return partitions.get_mut(key).unwrap();
        }
        let key = get_write_partition_key(
            timestamp,
            self.partition_keys,
            self.time_level,
            record,
            Some(suffix),
        );
        if self.keyed_by_time_only {
            self.last = Some((bucket, key.clone()));
        }
        partitions.entry(key).or_insert_with(new_partition)
    }
}

/// Get the next thread_id using round-robin distribution.
/// This replaces the thread-local approach from actix-web with a request-level distribution.
///
/// The counter will wrap around safely when it reaches usize::MAX:
/// - On 64-bit systems: ~5.8 million years at 100k req/s
/// - On 32-bit systems: wraps after ~12 hours at 100k req/s, but continues working correctly
pub fn get_thread_id() -> usize {
    let cfg = config::get_config();
    // Use wrapping modulo to ensure even distribution across worker threads/buckets
    REQUEST_COUNTER.fetch_add(1, Ordering::Relaxed) % cfg.limit.http_worker_num
}

pub async fn get_stream_partition_keys(
    org_id: &str,
    stream_type: &StreamType,
    stream_name: &str,
) -> Vec<StreamPartition> {
    let stream_settings = infra::schema::get_settings(org_id, stream_name, *stream_type)
        .await
        .unwrap_or_default();
    stream_settings.partition_keys.clone()
}

#[inline(always)]
pub async fn get_stream_executable_pipelines(stream: &StreamParams) -> Vec<ExecutablePipeline> {
    pipeline::report_broken_realtime_pipelines(stream).await;
    pipeline::get_executable_pipelines(stream).await
}

/// Whether a user pipeline, which owns what reaches the source stream, is among `pipelines`.
pub fn has_user_pipeline(pipelines: &[ExecutablePipeline]) -> bool {
    pipelines.iter().any(|p| p.kind == PipelineKind::User)
}

/// Whether the source stream gets its inputs back: no user pipeline owns it and none reached it.
pub fn should_preserve_source(
    org_id: &str,
    stream_name: &str,
    pipelines: &[ExecutablePipeline],
    source_buffered: bool,
) -> bool {
    let has_user_pipeline = has_user_pipeline(pipelines);
    log::debug!(
        "[Pipeline] source preservation check stream={org_id}/{stream_name}, pipelines={}, has_user_pipeline={has_user_pipeline}, source_buffered={source_buffered}",
        pipelines.len()
    );
    !has_user_pipeline && !source_buffered
}

/// Whether the pipeline only scores records with an LLM, so its batch runs off the write path.
pub fn is_llm_evaluation(pipeline: &ExecutablePipeline) -> bool {
    pipeline.kind == PipelineKind::Evaluation && pipeline.contains_llm_evaluation_node()
}

/// Starts the stream's LLM evaluation pipelines over `records`; nothing they return is ingested.
pub fn spawn_llm_evaluations(
    org_id: &str,
    stream_name: &str,
    pipelines: &[ExecutablePipeline],
    records: &[Value],
    in_stream_name: Option<&str>,
) -> tokio::task::JoinSet<()> {
    let mut tasks = tokio::task::JoinSet::new();
    for exec_pl in pipelines.iter().filter(|p| is_llm_evaluation(p)) {
        let exec_pl = exec_pl.clone();
        let org_id = org_id.to_string();
        let stream_name = stream_name.to_string();
        let records = records.to_vec();
        let in_stream_name = in_stream_name.map(String::from);
        tasks.spawn(async move {
            if let Err(e) = exec_pl
                .process_batch(&org_id, records, in_stream_name)
                .await
            {
                log::error!(
                    "[Pipeline] evaluation pipeline for stream {org_id}/{stream_name}: Batch execution error: {e}.",
                );
            }
        });
    }
    tasks
}

/// Waits for the evaluations `spawn_llm_evaluations` started, logging any that panicked.
pub async fn join_llm_evaluations(
    mut tasks: tokio::task::JoinSet<()>,
    org_id: &str,
    stream_name: &str,
) {
    while let Some(result) = tasks.join_next().await {
        if let Err(e) = result {
            log::error!(
                "[Pipeline] evaluation pipeline task for stream {org_id}/{stream_name} failed: {e}.",
            );
        }
    }
}

pub async fn get_stream_alerts(
    streams: &[StreamParams],
    stream_alerts_map: &mut HashMap<String, Vec<Arc<Alert>>>,
) {
    let now = Utc::now().timestamp_micros();
    for stream in streams {
        let key = alert::cache_stream_key(&stream.org_id, stream.stream_type, &stream.stream_name);
        if stream_alerts_map.contains_key(&key) {
            continue;
        }

        // Alert delete takes ALERTS then STREAM_ALERTS, so this guard must drop before ALERTS.
        let Some(alert_ids) = STREAM_ALERTS.read().await.get(&key).cloned() else {
            continue;
        };
        let mut alerts_list = vec![];
        for alert_id in alert_ids.iter() {
            if let Some(alert) = alert::get_shared_alert_from_cache(&stream.org_id, alert_id).await
            {
                alerts_list.push(alert);
            }
        }

        let triggers_cache = REALTIME_ALERT_TRIGGERS.read().await;
        let alerts = alerts_list
            .into_iter()
            .filter(|alert| alert.enabled && alert.is_real_time)
            .filter(|alert| {
                let key = realtime_floor_key(alert);
                realtime_alert_is_live(triggers_cache.get(&key), now)
                    && !realtime_floor_held(&key, now)
            })
            .collect::<Vec<_>>();
        if alerts.is_empty() {
            continue;
        }
        stream_alerts_map.insert(key, alerts);
    }
}

/// Takes each alert's node-local floor in the request, then fires only the admitted ones. [no-fail]
pub fn spawn_realtime_triggers(triggers: TriggerAlertData) {
    let admitted = admit_realtime_triggers(triggers, Utc::now().timestamp_micros());
    if !admitted.is_empty() {
        tokio::spawn(evaluate_trigger(admitted));
    }
}

/// For each admitted alert: claim, then send or suppress, then report.
/// [weak: a claim may stay after a crash mid-send; it expires at its window end]
async fn evaluate_trigger(triggers: Vec<AdmittedTrigger>) {
    // Let all the alerts send notifications first
    for run in fire_admitted(&LiveFiring, triggers).await {
        publish_triggers_usage(run);
    }
}

/// Fires each admitted alert, gives back the floors the firings do not keep, and returns the runs.
async fn fire_admitted(
    effects: &impl FiringEffects,
    triggers: Vec<AdmittedTrigger>,
) -> Vec<TriggerData> {
    let mut runs = Vec::with_capacity(triggers.len());
    for (alert, rows, mute, token) in triggers {
        let (firing, run) = fire_realtime(effects, &alert, &rows, &mute).await;
        if !keeps_floor(firing) {
            release_realtime_floor(&realtime_floor_key(&alert), token);
        }
        runs.extend(run);
    }
    runs
}

/// The column type this value infers to, `None` for a null, which contributes no field at all.
pub fn inferred_column_type(key: &str, value: &Value) -> Option<DataType> {
    match value {
        Value::Null => None,
        Value::String(_) => Some(DataType::Utf8),
        Value::Bool(_) => Some(DataType::Boolean),
        Value::Number(n) => Some(match key {
            // `fix_schema` pins these two whatever the record carries
            TIMESTAMP_COL_NAME => DataType::Int64,
            HASH_LABEL => DataType::UInt64,
            _ if n.is_i64() => DataType::Int64,
            _ if n.is_u64() => DataType::UInt64,
            _ if n.is_f64() => DataType::Float64,
            _ => DataType::Utf8,
        }),
        // a nested value cannot be inferred at all, so it must reach check_for_schema
        _ => Some(DataType::Null),
    }
}

/// The `ZO_COLS_PER_RECORD_LIMIT` rule on one record; the caller reads `limit` once per batch.
/// `pending_columns` names columns written only after this check; one the record holds counts once.
pub fn check_record_columns_limit(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    record: &Map<String, Value>,
    limit: usize,
    pending_columns: &[&str],
) -> std::result::Result<(), anyhow::Error> {
    // a column count never exceeds the entry count, so the cheap bound settles most records
    if record.len() + pending_columns.len() <= limit {
        return Ok(());
    }
    let is_column = |key: &str, value: &Value| inferred_column_type(key, value).is_some();
    let columns = record.iter().filter(|(k, v)| is_column(k, v)).count();
    let added = pending_columns
        .iter()
        .filter(|name| !record.get(**name).is_some_and(|v| is_column(name, v)))
        .count();
    check_request_columns_limit(org_id, stream_type, stream_name, columns + added)
}

/// Whether a value of `inferred` type lands in an `existing` column without a cast or evolution.
pub fn column_accepts(existing: &DataType, inferred: &DataType) -> bool {
    existing == inferred
        || matches!(
            (existing, inferred),
            (DataType::Float64, DataType::Int64 | DataType::UInt64)
                | (DataType::UInt64, DataType::Int64)
                | (DataType::LargeUtf8, DataType::Utf8)
        )
}

/// The evolving-record filter behind `resolve_batch_schema`, for writers that use the whole stream
/// schema.
pub async fn check_batch_schema<'r>(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    stream_schema_map: &mut HashMap<String, SchemaCache>,
    records: &'r [(i64, Map<String, Value>)],
    is_derived: bool,
    has_uds: bool,
) -> Result<(
    SchemaEvolution,
    Option<Schema>,
    Option<hashbrown::HashSet<&'r str>>,
)> {
    let min_timestamp = records.iter().map(|(ts, _)| *ts).min().unwrap_or_default();
    // a user-defined schema is applied by check_for_schema itself, so it cannot be skipped
    if has_uds {
        let (evolution, inferred) = check_for_schema(
            org_id,
            stream_name,
            stream_type,
            stream_schema_map,
            records.iter().map(|(_, record)| record).collect(),
            min_timestamp,
            is_derived,
        )
        .await?;
        return Ok((evolution, inferred, None));
    }
    // probed once per field of every record, so it takes foldhash rather than SipHash
    let schema_fields: hashbrown::HashMap<&str, &DataType> = stream_schema_map
        .get(stream_name)
        .map(|schema| {
            schema
                .schema()
                .fields()
                .iter()
                .map(|f| (f.name().as_str(), f.data_type()))
                .collect()
        })
        .unwrap_or_default();
    let schema_columns = schema_fields.len();
    let mut seen: hashbrown::HashSet<&str> = hashbrown::HashSet::default();
    let mut evolving: Vec<&Map<String, Value>> = Vec::new();
    for (_, record) in records {
        let mut evolves = false;
        for (key, value) in record.iter() {
            let Some(inferred) = inferred_column_type(key, value) else {
                continue;
            };
            seen.insert(key.as_str());
            evolves |= !schema_fields
                .get(key.as_str())
                .is_some_and(|existing| column_accepts(existing, &inferred));
        }
        if evolves {
            evolving.push(record);
        }
    }
    // the map has drop glue, so its borrow of stream_schema_map only ends with an explicit drop
    drop(schema_fields);
    // check_for_schema skips the limit only when the batch carries exactly the stream schema
    if !(evolving.is_empty() && seen.len() == schema_columns) {
        check_request_columns_limit(org_id, stream_type, stream_name, seen.len())?;
    }
    if evolving.is_empty() {
        let evolution = SchemaEvolution {
            is_schema_changed: false,
            types_delta: None,
        };
        return Ok((evolution, None, Some(seen)));
    }
    let (evolution, inferred) = check_for_schema(
        org_id,
        stream_name,
        stream_type,
        stream_schema_map,
        evolving,
        min_timestamp,
        is_derived,
    )
    .await?;
    // the whole stream schema already covers every record in the batch
    let seen = inferred.is_some().then_some(seen);
    Ok((evolution, inferred, seen))
}

/// One schema check per batch, plus the batch schema: the seen columns typed from the stream
/// schema.
pub async fn resolve_batch_schema(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    stream_schema_map: &mut HashMap<String, SchemaCache>,
    records: &[(i64, Map<String, Value>)],
    is_derived: bool,
    has_uds: bool,
) -> Result<(SchemaEvolution, Option<Schema>)> {
    let (evolution, inferred, seen) = check_batch_schema(
        org_id,
        stream_name,
        stream_type,
        stream_schema_map,
        records,
        is_derived,
        has_uds,
    )
    .await?;
    let Some(seen) = seen else {
        return Ok((evolution, inferred));
    };
    // batch schema = the evolving records' inferred fields plus every other seen field
    let inferred_names: hashbrown::HashSet<&str> = inferred
        .iter()
        .flat_map(|s| s.fields().iter())
        .map(|f| f.name().as_str())
        .collect();
    let latest = stream_schema_map.get(stream_name).unwrap().schema();
    let mut fields: Vec<FieldRef> = inferred
        .iter()
        .flat_map(|s| s.fields().iter().cloned())
        .collect();
    fields.extend(
        latest
            .fields()
            .iter()
            .filter(|f| {
                seen.contains(f.name().as_str()) && !inferred_names.contains(f.name().as_str())
            })
            .cloned(),
    );
    fields.sort_by(|a, b| a.name().cmp(b.name()));
    Ok((evolution, Some(Schema::new(fields))))
}

pub fn get_write_partition_key(
    timestamp: i64,
    partition_keys: &Vec<StreamPartition>,
    time_level: PartitionTimeLevel,
    local_val: &Map<String, Value>,
    suffix: Option<&str>,
) -> String {
    // get time file name
    let mut time_key = match time_level {
        PartitionTimeLevel::Unset | PartitionTimeLevel::Hourly => Utc
            .timestamp_nanos(timestamp * 1000)
            .format("%Y/%m/%d/%H")
            .to_string(),
        PartitionTimeLevel::Daily => Utc
            .timestamp_nanos(timestamp * 1000)
            .format("%Y/%m/%d/00")
            .to_string(),
    };
    if let Some(s) = suffix {
        time_key.push_str(&format!("/{s}"));
    } else {
        time_key.push_str("/default");
    }
    for key in partition_keys {
        if key.disabled {
            continue;
        }
        let val = match local_val.get(&key.field) {
            Some(v) => get_string_value(v),
            None => "null".to_string(),
        };
        let val = key.get_partition_key(&val);
        time_key.push_str(&format!("/{}", format_partition_key(&val)));
    }
    time_key
}

pub fn init_functions_runtime() -> Runtime {
    transform::init_vrl_runtime()
}

pub async fn write_file(
    writer: &Arc<ingester::Writer>,
    org_id: &str,
    stream_name: &str,
    buf: HashMap<String, SchemaRecords>,
    fsync: bool,
) -> Result<RequestStats> {
    let entries = schema_records_to_entries(org_id, stream_name, buf);
    write_entries(writer, &[stream_name], entries, fsync).await
}

/// One WAL entry per non-empty partition of `buf`.
pub fn schema_records_to_entries(
    org_id: &str,
    stream_name: &str,
    buf: HashMap<String, SchemaRecords>,
) -> Vec<ingester::Entry> {
    buf.into_iter()
        .filter_map(|(hour_key, entry)| {
            if entry.records.is_empty() {
                None
            } else {
                Some(ingester::Entry {
                    org_id: Arc::from(org_id),
                    stream: Arc::from(stream_name),
                    schema: Some(entry.schema),
                    schema_key: Arc::from(entry.schema_key.as_str()),
                    partition_key: Arc::from(hour_key.as_str()),
                    data: entry.records,
                    data_size: entry.records_size,
                    batch: None,
                })
            }
        })
        .collect()
}

/// All streams while the pattern manager is down, else those whose pattern failed to build.
#[cfg(any(feature = "enterprise", test))]
fn unscannable_streams<'a>(
    streams: &[(&'a str, u64)],
    manager_up: bool,
    unbuilt: impl Fn(&str) -> bool,
) -> Vec<(&'a str, u64)> {
    streams
        .iter()
        .copied()
        .filter(|(stream, _)| !manager_up || unbuilt(stream))
        .collect()
}

/// Each stream plus its pipelines' fixed same-type destinations, with the source's record count.
#[cfg(feature = "enterprise")]
pub async fn with_pipeline_destinations(
    org_id: &str,
    stream_type: StreamType,
    streams: &[(&str, u64)],
) -> Vec<(String, u64)> {
    let mut all: Vec<(String, u64)> = streams.iter().map(|(s, n)| (s.to_string(), *n)).collect();
    // Walking pipelines clones each compiled one, so skip it when nothing would be refused.
    if !config::get_config().common.sdr_fail_closed {
        return all;
    }
    for (stream, records) in streams {
        let params = StreamParams::new(org_id, stream, stream_type);
        for pipeline in get_stream_executable_pipelines(&params).await {
            for dest in pipeline.get_all_destination_streams() {
                let same_scope = dest.org_id == org_id && dest.stream_type == stream_type;
                if same_scope && !all.iter().any(|(s, _)| *s == dest.stream_name) {
                    all.push((dest.stream_name.to_string(), *records));
                }
            }
        }
    }
    all
}

/// `ZO_SDR_FAIL_CLOSED`: why a write must be refused before any pipeline runs.
#[cfg(feature = "enterprise")]
pub async fn sdr_fail_closed_refusal(
    org_id: &str,
    stream_type: StreamType,
    streams: &[(&str, u64)],
    exempt: impl Fn(&str) -> bool,
) -> Option<String> {
    use config::meta::self_reporting::redaction::{
        DataWindow, EvidenceScope, FailPosture, fail_closed_rejection,
    };
    if !config::get_config().common.sdr_fail_closed {
        return None;
    }
    let unscannable = match o2_enterprise::enterprise::re_patterns::get_pattern_manager().await {
        Ok(mgr) => unscannable_streams(streams, true, |stream| {
            mgr.has_unbuilt_patterns(
                org_id,
                stream_type,
                stream,
                o2_enterprise::enterprise::re_patterns::ApplyTime::Ingestion,
            )
        }),
        Err(e) => {
            log::error!("[SDR] pattern manager unavailable for org {org_id}: {e}");
            unscannable_streams(streams, false, |_| true)
        }
    };
    let reason = fail_closed_rejection(
        true,
        org_id,
        stream_type,
        unscannable.iter().map(|(stream, _)| *stream),
        &exempt,
    )?;
    for (stream, records) in unscannable.iter().filter(|(stream, _)| !exempt(stream)) {
        crate::self_reporting::redaction_evidence::publish_scan_unavailable(
            &EvidenceScope::new(org_id, stream, stream_type),
            FailPosture::Closed,
            *records,
            DataWindow::default(),
        )
        .await;
    }
    log::error!("[SDR] {reason}");
    Some(reason)
}

/// The fail-closed redaction refusal, as opposed to an overload or another resource error.
#[cfg(any(feature = "enterprise", test))]
pub fn is_sdr_fail_closed_refusal(e: &Error) -> bool {
    matches!(e, Error::ResourceError(reason)
        if config::meta::self_reporting::redaction::is_fail_closed_rejection(reason))
}

/// Only a server fault is 500: a batch the client must fix is 400 and an overload is 503.
pub fn write_error_status(e: &Error) -> http::StatusCode {
    match e {
        Error::ResourceError(_) => http::StatusCode::SERVICE_UNAVAILABLE,
        e if e.is_columns_limit_exceeded() => http::StatusCode::BAD_REQUEST,
        _ => http::StatusCode::INTERNAL_SERVER_ERROR,
    }
}

/// An entry carrying a `batch` counts its rows from the batch, not from `data`.
/// `stream_names` only labels the error log.
pub async fn write_entries(
    writer: &Arc<ingester::Writer>,
    stream_names: &[&str],
    entries: Vec<ingester::Entry>,
    fsync: bool,
) -> Result<RequestStats> {
    write_entries_inner(writer, stream_names, entries, fsync, false).await
}

/// [write_entries] that returns only once the WAL bytes reached the OS, so a process kill
/// after it cannot lose them; it never waits in the write queue.
pub async fn write_entries_synced(
    writer: &Arc<ingester::Writer>,
    stream_names: &[&str],
    entries: Vec<ingester::Entry>,
) -> Result<RequestStats> {
    write_entries_inner(writer, stream_names, entries, true, true).await
}

/// The records and size, in MB, that `entries` bill as usage.
pub fn entries_request_stats(entries: &[ingester::Entry]) -> RequestStats {
    let (records, size) = entries
        .iter()
        .map(|entry| {
            let rows = entry
                .batch
                .as_ref()
                .map_or(entry.data.len(), |batch| batch.num_rows());
            (rows, entry.data_size)
        })
        .fold((0, 0), |(acc_records, acc_size), (records, size)| {
            (acc_records + records, acc_size + size)
        });
    RequestStats {
        size: size as f64 / SIZE_IN_MB,
        records: records as i64,
        ..Default::default()
    }
}

async fn write_entries_inner(
    writer: &Arc<ingester::Writer>,
    stream_names: &[&str],
    entries: Vec<ingester::Entry>,
    fsync: bool,
    synced: bool,
) -> Result<RequestStats> {
    let req_stats = entries_request_stats(&entries);
    let written = if synced {
        writer.write_batch_synced(entries).await
    } else {
        writer.write_batch(entries, fsync).await
    };
    if let Err(e) = written {
        log::error!(
            "ingestion write file for streams {}/{} error: {}",
            writer.get_key_str(),
            stream_names.join(","),
            e
        );
        return Err(if e.is_overload() {
            Error::ResourceError(e.to_string())
        } else {
            Error::IngestionError(e.to_string())
        });
    }

    Ok(req_stats)
}

/// The memory circuit breaker alone, for callers that refuse a write before reading its body.
pub fn check_memory_circuit_breaker() -> Result<()> {
    ingester::check_memory_circuit_breaker().map_err(|e| Error::ResourceError(e.to_string()))
}

pub async fn check_ingestion_allowed(
    org_id: &str,
    stream_type: StreamType,
    stream_name: Option<&str>,
) -> Result<()> {
    if db::org_status::is_blocked(org_id) {
        let kind = if db::org_status::is_blocked_status(org_id) {
            infra::errors::OrgBlockKind::Blocked
        } else {
            infra::errors::OrgBlockKind::Deleted
        };
        return Err(infra::errors::IngestionError::OrgBlocked(org_id.to_string(), kind).into());
    }

    if !LOCAL_NODE.is_ingester() {
        return Err(Error::IngestionError("not an ingester".to_string()));
    }

    // check if the org is blocked
    if !db::file_list::BLOCKED_ORGS.is_empty()
        && db::file_list::BLOCKED_ORGS.contains(&org_id.to_string())
    {
        return Err(Error::IngestionError(format!(
            "Quota exceeded for this organization [{org_id}]"
        )));
    }

    // check if we are allowed to ingest
    if let Some(stream_name) = stream_name
        && db::compact::retention::is_deleting_stream(org_id, stream_type, stream_name, None)
    {
        return Err(Error::IngestionError(format!(
            "stream [{stream_name}] is being deleted"
        )));
    }

    #[cfg(feature = "cloud")]
    {
        if !super::organization::is_org_in_free_trial_period(org_id).await? {
            return Err(Error::TrialPeriodExpired);
        }
    }

    check_memory_circuit_breaker()?;

    // check disk circuit breaker
    ingester::check_disk_circuit_breaker().map_err(|e| Error::ResourceError(e.to_string()))?;

    // check memtable
    ingester::check_memtable_size().map_err(|e| Error::ResourceError(e.to_string()))?;

    Ok(())
}

/// Whether a write must look its stream up to see if it is new; Cloud reports every new stream.
pub fn checks_for_new_stream(org_id: &str) -> bool {
    cfg!(feature = "cloud") || !infra::schema::org_has_user_stream(org_id)
}

pub fn get_val_with_type_retained(val: &Value) -> Value {
    match val {
        Value::String(val) => {
            json!(val)
        }
        Value::Bool(val) => {
            json!(val)
        }
        Value::Number(val) => {
            json!(val)
        }
        Value::Array(val) => {
            json!(val)
        }
        Value::Object(val) => {
            json!(val)
        }
        Value::Null => Value::Null,
    }
}

pub async fn get_uds_and_original_data_streams(
    streams: &[StreamParams],
    user_defined_schema_map: &mut HashMap<String, Option<HashSet<String>>>,
    streams_need_original: &mut HashMap<String, bool>,
    streams_need_all_values: &mut HashMap<String, bool>,
) {
    for stream in streams {
        if user_defined_schema_map.contains_key(stream.stream_name.as_str()) {
            continue;
        }
        let stream_settings =
            infra::schema::get_settings(&stream.org_id, &stream.stream_name, stream.stream_type)
                .await
                .unwrap_or_default();
        streams_need_original.insert(
            stream.stream_name.to_string(),
            stream_settings.store_original_data || stream_settings.index_original_data,
        );
        streams_need_all_values.insert(
            stream.stream_name.to_string(),
            stream_settings.index_all_values,
        );

        if !stream_settings.defined_schema_fields.is_empty() {
            let fields =
                uds_pack_fields(stream.stream_type, &stream_settings.defined_schema_fields);
            user_defined_schema_map.insert(stream.stream_name.to_string(), Some(fields));
        } else {
            user_defined_schema_map.insert(stream.stream_name.to_string(), None);
        }
    }
}

/// The fields to repack a batch with when its own schema check turned the UDS on, else None.
pub fn newly_enabled_uds_fields(
    stream_type: StreamType,
    had_uds: bool,
    schema: Option<&SchemaCache>,
) -> Option<HashSet<String>> {
    if had_uds {
        return None;
    }
    let settings = infra::schema::unwrap_stream_settings(schema?.schema())?;
    if settings.defined_schema_fields.is_empty() {
        return None;
    }
    let mut fields = uds_pack_fields(stream_type, &settings.defined_schema_fields);
    // ingest adds these after packing, so a repack must not move them into `_all`
    fields.extend(settings.uds_internal_columns());
    Some(fields)
}

/// Packs each record's columns outside `fields` into `_all`.
pub fn repack_records<'a>(
    records: impl IntoIterator<Item = &'a mut Map<String, Value>>,
    fields: &HashSet<String>,
) {
    for record in records {
        *record = refactor_map(std::mem::take(record), fields);
    }
}

/// Calls the SnowflakeIdGenerator instance associated with this stream to generate a new i64 ID.
pub fn generate_record_id(org_id: &str, stream_name: &str, stream_type: &StreamType) -> i64 {
    let key = format!("{org_id}/{stream_type}/{stream_name}");
    STREAM_RECORD_ID_GENERATOR
        .entry(key)
        .or_insert_with(|| SnowflakeIdGenerator::new(LOCAL_NODE_ID.load(Ordering::Relaxed)))
        .generate()
}

pub fn create_log_ingestion_req(
    ingestion_type: i32,
    data: bytes::Bytes,
) -> Result<IngestionRequest> {
    match IngestionType::try_from(ingestion_type) {
        Ok(IngestionType::Json) => Ok(IngestionRequest::JSON(data)),
        Ok(IngestionType::Multi) => Ok(IngestionRequest::Multi(data)),
        Ok(IngestionType::Usage) => Ok(IngestionRequest::Usage(data)),
        Ok(IngestionType::Rum) => Ok(IngestionRequest::RUM(data)),
        _ => Err(Error::IngestionError(
            "Ingestion type not yet supported".to_string(),
        )),
    }
}

pub fn refactor_map(
    original_map: Map<String, Value>,
    defined_schema_keys: &HashSet<String>,
) -> Map<String, Value> {
    let mut new_map = Map::with_capacity(defined_schema_keys.len() + 2);
    let mut non_schema_map = Vec::with_capacity(1024); // 1KB

    let mut has_elements = false;
    non_schema_map.write_all(b"{").unwrap();
    for (key, value) in original_map {
        if defined_schema_keys.contains(&key) {
            new_map.insert(key, value);
        } else {
            if has_elements {
                non_schema_map.write_all(b",").unwrap();
            } else {
                has_elements = true;
            }
            serde_json::to_writer(&mut non_schema_map, &key).unwrap();
            non_schema_map.write_all(b":").unwrap();
            serde_json::to_writer(&mut non_schema_map, &pickup_string_value(value)).unwrap();
        }
    }
    non_schema_map.write_all(b"}").unwrap();

    if has_elements {
        new_map.insert(
            config::get_config().common.column_all.to_string(),
            Value::String(String::from_utf8(non_schema_map).unwrap()),
        );
    }

    new_map
}

fn uds_pack_fields(stream_type: StreamType, defined_schema_fields: &[String]) -> HashSet<String> {
    let mut fields = HashSet::<_>::from_iter(schema::effective_uds_fields(
        stream_type,
        defined_schema_fields,
    ));
    fields.insert(TIMESTAMP_COL_NAME.to_string());
    fields
}

/// The downtime that silences a real-time firing, only when every ingested row is muted.
#[cfg(feature = "enterprise")]
async fn realtime_downtime(
    alert: &Alert,
    rows: &[Map<String, Value>],
    now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    if !crate::alerts::downtimes::any_for(
        &alert.org_id,
        config::meta::downtimes::TargetModule::Alerts,
    ) {
        return None;
    }
    let alert_id = alert.id.as_ref()?.to_string();
    let (folder, _) = alert::get_alert_from_cache(&alert.org_id, &alert_id).await?;
    let identity = crate::alerts::scheduler::handlers::downtime_identities(alert, rows).await;
    crate::alerts::scheduler::handlers::muted_in_every_group(&identity, |dims| {
        crate::alerts::downtimes::active_for_alert(
            &alert.org_id,
            &alert_id,
            &folder.folder_id,
            dims,
            &alert.tags,
            now,
        )
    })
}

#[cfg(not(feature = "enterprise"))]
async fn realtime_downtime(
    _alert: &Alert,
    _rows: &[Map<String, Value>],
    _now: i64,
) -> Option<config::meta::downtimes::ActiveDowntime> {
    None
}

/// The Muted chip of a real-time run, set by a suppressed run and cleared by a send.
#[cfg(feature = "enterprise")]
async fn record_realtime_mute(alert: &Alert, run: &TriggerData) {
    if let Some(alert_id) = alert.id.as_ref() {
        crate::alerts::scheduler::handlers::record_last_downtime(
            &alert.org_id,
            &alert_id.to_string(),
            realtime_last_downtime(run),
        )
        .await;
    }
}

/// A suppressed run's downtime; any other real-time run reached a send and clears the chip.
#[cfg(feature = "enterprise")]
fn realtime_last_downtime(run: &TriggerData) -> Option<&str> {
    match run.status {
        RunOutcome::Suppressed => run.downtime_id.as_deref(),
        _ => None,
    }
}

/// The token of the one caller that may fire `key` until `now + floor_micros` here. [no-fail]
fn claim_realtime_floor(key: &str, now: i64, floor_micros: i64) -> Option<u64> {
    let token = REALTIME_FLOOR_TOKENS.fetch_add(1, Ordering::Relaxed);
    match REALTIME_FLOOR_CLAIMS.entry(key.to_string()) {
        Entry::Occupied(held) if held.get().0 > now => None,
        Entry::Occupied(mut expired) => {
            expired.insert((now + floor_micros, token));
            Some(token)
        }
        Entry::Vacant(free) => {
            free.insert((now + floor_micros, token));
            Some(token)
        }
    }
}

/// Drops the claim only while `token` still holds it, never a later request's. [no-fail]
fn release_realtime_floor(key: &str, token: u64) {
    REALTIME_FLOOR_CLAIMS.remove_if(key, |_, (_, held)| *held == token);
}

/// A realtime alert is evaluated unless its trigger is inside an unexpired silence. [pure]
fn realtime_alert_is_live(trigger: Option<&db::scheduler::Trigger>, now: i64) -> bool {
    trigger.is_none_or(|t| !t.is_silenced || t.next_run_at <= now)
}

/// The key of an alert's node-local floor, its trigger cache key and its job's module key.
fn realtime_floor_key(alert: &Alert) -> String {
    format!("{}/{}", alert.org_id, scheduler_key(alert.id))
}

/// Whether this node holds an unexpired floor for `key`, without taking one. [no-fail]
fn realtime_floor_held(key: &str, now: i64) -> bool {
    REALTIME_FLOOR_CLAIMS
        .get(key)
        .is_some_and(|held| held.0 > now)
}

/// The triggers whose alert this node's floor admits, each with its floor token.
fn admit_realtime_triggers(triggers: TriggerAlertData, now: i64) -> Vec<AdmittedTrigger> {
    triggers
        .into_iter()
        .filter_map(|(alert, rows, mute)| {
            let token = claim_alert_floor(&alert, now)?;
            Some((alert, rows, mute, token))
        })
        .collect()
}

/// The token of this node's floor on `alert`, `None` while another request holds it.
fn claim_alert_floor(alert: &Alert, now: i64) -> Option<u64> {
    claim_realtime_floor(
        &realtime_floor_key(alert),
        now,
        TriggerCondition::min_silence_micros(),
    )
}

/// Sent or lost keeps the floor, so a muted service never hides an unmuted one. [pure]
fn keeps_floor(firing: Firing) -> bool {
    match firing {
        Firing::Lost | Firing::Sent => true,
        Firing::Deduped | Firing::Suppressed | Firing::SendFailed => false,
    }
}

/// Fires one admitted alert: the downtime, then the suppression, or the claim and the send.
async fn fire_realtime(
    effects: &impl FiringEffects,
    alert: &Alert,
    rows: &[Map<String, Value>],
    mute: &RealtimeMute,
) -> (Firing, Option<TriggerData>) {
    let now = Utc::now().timestamp_micros();
    let mut run = realtime_run(alert, &scheduler_key(alert.id), now);
    let downtime = match mute {
        RealtimeMute::Unchecked => realtime_downtime(alert, rows, now).await,
        RealtimeMute::Unmuted => None,
        RealtimeMute::Muted(downtime) => Some(downtime.clone()),
    };
    let firing = match downtime {
        Some(downtime) => suppress_realtime(alert, downtime, now, &mut run),
        None => claim_and_send(effects, alert, rows, now, &mut run).await,
    };
    if matches!(firing, Firing::Lost | Firing::Deduped) {
        return (firing, None);
    }
    #[cfg(feature = "enterprise")]
    record_realtime_mute(alert, &run).await;
    run.end_time = Utc::now().timestamp_micros();
    (firing, Some(run))
}

/// Records a suppression unless one by the same downtime holds this node's floor; no DB silence.
fn suppress_realtime(
    alert: &Alert,
    downtime: config::meta::downtimes::ActiveDowntime,
    now: i64,
    run: &mut TriggerData,
) -> Firing {
    // Per-downtime floors are never released, so expired ones are dropped before a new one.
    REALTIME_FLOOR_CLAIMS.retain(|_, (until, _)| *until > now);
    let key = format!("{}/{}", realtime_floor_key(alert), downtime.id);
    if claim_realtime_floor(&key, now, TriggerCondition::min_silence_micros()).is_none() {
        return Firing::Deduped;
    }
    log::info!(
        "Realtime alert {}/{} suppressed by downtime {}",
        alert.org_id,
        alert.name,
        downtime.id
    );
    crate::alerts::alert::record_suppressed_run(run, "alerts", downtime.id);
    Firing::Suppressed
}

/// Wins the cluster claim for the alert's silence, sends, and ends the claim if the send failed.
async fn claim_and_send(
    effects: &impl FiringEffects,
    alert: &Alert,
    rows: &[Map<String, Value>],
    now: i64,
    run: &mut TriggerData,
) -> Firing {
    let until = now + alert.trigger_condition.effective_silence_micros();
    let claim = silenced_realtime_trigger(&alert.org_id, scheduler_key(alert.id), until, now);
    if !won_realtime_claim(alert, &claim, effects.claim(&claim, now).await).await {
        return Firing::Lost;
    }
    run.next_run_at = until;
    let outcome = effects.send(alert, rows, now).await;
    let firing = realtime_delivery(run, &outcome);
    if firing == Firing::SendFailed {
        let released_at = Utc::now().timestamp_micros();
        if let Err(e) = effects.release(&claim, released_at).await {
            log::error!(
                "Realtime alert {}/{} kept its silence after a failed send: {e}",
                alert.org_id,
                alert.name
            );
        }
        run.next_run_at = released_at;
    }
    firing
}

/// The usage row of one realtime firing, before its outcome is known.
fn realtime_run(alert: &Alert, module_key: &str, now: i64) -> TriggerData {
    TriggerData {
        _timestamp: now,
        org: alert.org_id.to_string(),
        module: TriggerDataType::Alert,
        key: format!("{}/{module_key}", alert.name),
        next_run_at: now,
        is_realtime: true,
        is_silenced: false,
        status: RunOutcome::Firing,
        start_time: now,
        end_time: 0,
        retries: 0,
        error: None,
        success_response: None,
        is_partial: None,
        delay_in_secs: None,
        evaluation_took_in_secs: None,
        source_node: Some(LOCAL_NODE.name.clone()),
        query_took: None,
        scheduler_trace_id: None,
        time_in_queue_ms: None,
        ..Default::default()
    }
}

/// Whether this firing won the cluster claim; only the winner may send.
async fn won_realtime_claim(
    alert: &Alert,
    claim: &db::scheduler::Trigger,
    claimed: Result<bool>,
) -> bool {
    match claimed {
        Ok(true) => true,
        Ok(false) => {
            // Every realtime job row is cached on each node, so an uncached one has no row.
            let cache_key = format!("{}/{}", claim.org, claim.module_key);
            if REALTIME_ALERT_TRIGGERS
                .read()
                .await
                .contains_key(&cache_key)
            {
                log::debug!(
                    "Realtime alert {}/{} already fired inside its silence",
                    alert.org_id,
                    alert.name
                );
            } else {
                log::error!(
                    "Realtime alert {}/{} has no scheduled job row to claim; not sending",
                    alert.org_id,
                    alert.name
                );
            }
            false
        }
        Err(e) => {
            log::error!(
                "Realtime alert {}/{} could not be claimed; not sending: {e}",
                alert.org_id,
                alert.name
            );
            false
        }
    }
}

/// Records how the send went on `run` and names the firing it makes.
fn realtime_delivery(
    run: &mut TriggerData,
    outcome: &Result<NotificationOutcome, AlertError>,
) -> Firing {
    record_realtime_delivery(run, outcome);
    if let Err(e) = outcome {
        log::error!("Failed to send notification: {e}");
    }
    if send_holds_silence(outcome) {
        Firing::Sent
    } else {
        Firing::SendFailed
    }
}

/// A license denial holds the window too, or every matching request writes a history row.
fn send_holds_silence(outcome: &Result<NotificationOutcome, AlertError>) -> bool {
    matches!(outcome, Ok(_) | Err(AlertError::FeatureNotLicensed(_)))
}

fn silenced_realtime_trigger(
    org: &str,
    module_key: String,
    next_run_at: i64,
    fired_at: i64,
) -> db::scheduler::Trigger {
    db::scheduler::Trigger {
        org: org.to_string(),
        module: db::scheduler::TriggerModule::Alert,
        module_key,
        is_silenced: true,
        is_realtime: true,
        next_run_at,
        // Realtime rows carry no other data, and the wakeup clones it forward.
        data: json::to_string(&ScheduledTriggerData {
            last_satisfied_at: Some(fired_at),
            ..Default::default()
        })
        .unwrap_or_default(),
        ..Default::default()
    }
}

/// The span of one write partition, which a record's time bucket is counted in.
fn partition_bucket_micros(time_level: PartitionTimeLevel) -> i64 {
    match time_level {
        PartitionTimeLevel::Daily => DAY_MICRO_SECS,
        PartitionTimeLevel::Unset | PartitionTimeLevel::Hourly => HOUR_MICRO_SECS,
    }
}

fn record_realtime_delivery(
    trigger_data_stream: &mut TriggerData,
    outcome: &Result<NotificationOutcome, AlertError>,
) {
    trigger_data_stream.delivery_attempted = Some(send_attempted(outcome));
    match outcome {
        Err(e) => {
            trigger_data_stream.status = RunOutcome::NotifyFailed;
            trigger_data_stream.error = Some(crate::alerts::alert::send_failure_message(e));
        }
        Ok(outcome) => {
            // Any undelivered destination is a failure, even when others succeeded.
            if !outcome.failed.is_empty() {
                trigger_data_stream.status = RunOutcome::NotifyFailed;
            }
            let success_msg = outcome.success_message.trim().to_owned();
            let error_msg = outcome.error_message.trim().to_owned();
            if !error_msg.is_empty() {
                trigger_data_stream.error = Some(error_msg);
            }
            if !success_msg.is_empty() {
                trigger_data_stream.success_response = Some(success_msg);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use arrow::{array::Int64Array, record_batch::RecordBatch};
    use arrow_schema::Field;
    use config::get_config;
    use infra::schema::unwrap_stream_settings;
    use transform::compile_vrl_function;

    use super::*;

    #[test]
    fn test_entries_request_stats_counts_json_and_arrow_rows() {
        let json_entry = ingester::Entry {
            data: vec![Arc::new(json::json!({})), Arc::new(json::json!({}))],
            data_size: 10,
            ..ingester::Entry::new()
        };
        let batch = RecordBatch::try_new(
            Arc::new(arrow_schema::Schema::new(vec![Field::new(
                "value",
                arrow_schema::DataType::Int64,
                true,
            )])),
            vec![Arc::new(Int64Array::from(vec![1, 2, 3]))],
        )
        .unwrap();
        let arrow_entry = ingester::Entry {
            data: vec![Arc::new(json::json!({}))],
            data_size: 20,
            batch: Some(batch),
            ..ingester::Entry::new()
        };

        let stats = entries_request_stats(&[json_entry, arrow_entry]);

        assert_eq!(stats.records, 5);
        assert_eq!(stats.size, 30.0 / SIZE_IN_MB);
    }

    #[test]
    fn test_newly_enabled_uds_fields_only_when_the_check_turned_the_uds_on() {
        let with_settings = |settings: &config::meta::stream::StreamSettings| {
            SchemaCache::new(arrow_schema::Schema::empty().with_metadata(
                std::collections::HashMap::from([(
                    "settings".to_string(),
                    json::to_string(settings).unwrap(),
                )]),
            ))
        };
        let uds = config::meta::stream::StreamSettings {
            defined_schema_fields: vec!["foo".to_string()],
            store_original_data: true,
            ..Default::default()
        };
        let uds_schema = with_settings(&uds);
        let no_uds_schema = with_settings(&Default::default());

        let fields = newly_enabled_uds_fields(StreamType::Logs, false, Some(&uds_schema)).unwrap();
        for name in [
            "foo",
            TIMESTAMP_COL_NAME,
            config::ID_COL_NAME,
            config::ORIGINAL_DATA_COL_NAME,
        ] {
            assert!(fields.contains(name), "missing {name}");
        }
        assert!(newly_enabled_uds_fields(StreamType::Logs, true, Some(&uds_schema)).is_none());
        assert!(newly_enabled_uds_fields(StreamType::Logs, false, Some(&no_uds_schema)).is_none());
        assert!(newly_enabled_uds_fields(StreamType::Logs, false, None).is_none());
    }

    #[test]
    fn test_uds_pack_fields_keeps_required_columns_not_yet_in_schema() {
        let fields = uds_pack_fields(StreamType::Profiles, &["service_name".to_string()]);
        assert!(fields.contains("service_name"));
        assert!(fields.contains("trace_id"));
        assert!(fields.contains("span_id"));
        assert!(fields.contains(TIMESTAMP_COL_NAME));
        assert!(!fields.contains("k8s_pod_name"));
    }

    #[test]
    fn test_uds_pack_fields_empty_saved_list_does_not_enable_uds() {
        let fields = uds_pack_fields(StreamType::Profiles, &[]);
        assert_eq!(fields.len(), 1);
        assert!(fields.contains(TIMESTAMP_COL_NAME));
    }

    #[test]
    fn test_newly_enabled_uds_fields_includes_required_columns() {
        let settings = config::meta::stream::StreamSettings {
            defined_schema_fields: vec!["foo".to_string()],
            ..Default::default()
        };
        let schema = SchemaCache::new(arrow_schema::Schema::empty().with_metadata(
            std::collections::HashMap::from([(
                "settings".to_string(),
                json::to_string(&settings).unwrap(),
            )]),
        ));

        let fields = newly_enabled_uds_fields(StreamType::Metrics, false, Some(&schema)).unwrap();
        assert!(fields.contains("foo"));
        assert!(fields.contains(config::meta::promql::BUCKET_LABEL));
    }

    #[test]
    fn test_repack_records_moves_columns_outside_the_uds_into_all() {
        let mut records = [json::json!({"foo": 1, "bar": "x"})
            .as_object()
            .unwrap()
            .clone()];
        let fields = HashSet::from(["foo".to_string()]);
        repack_records(records.iter_mut(), &fields);
        assert!(records[0].contains_key("foo") && !records[0].contains_key("bar"));
        let all = records[0][&get_config().common.column_all]
            .as_str()
            .unwrap();
        assert!(all.contains("bar"));
    }

    #[test]
    fn test_only_the_fail_closed_refusal_is_recognised() {
        let reason = config::meta::self_reporting::redaction::fail_closed_rejection(
            true,
            "acme",
            StreamType::Logs,
            ["app"].into_iter(),
            |_| false,
        )
        .expect("refused");
        assert!(is_sdr_fail_closed_refusal(&Error::ResourceError(
            reason.clone()
        )));
        assert!(!is_sdr_fail_closed_refusal(&Error::ResourceError(
            "memtable is full".to_string()
        )));
        assert!(!is_sdr_fail_closed_refusal(&Error::IngestionError(reason)));
    }

    #[test]
    fn test_unscannable_streams_is_every_stream_while_the_manager_is_down() {
        let streams = [("app", 3), ("audit", 1)];
        assert_eq!(
            unscannable_streams(&streams, false, |_| false),
            vec![("app", 3), ("audit", 1)]
        );
    }

    #[test]
    fn test_unscannable_streams_is_only_unbuilt_streams_once_the_manager_is_up() {
        let streams = [("app", 3), ("audit", 1)];
        assert_eq!(
            unscannable_streams(&streams, true, |stream| stream == "audit"),
            vec![("audit", 1)]
        );
        assert!(unscannable_streams(&streams, true, |_| false).is_empty());
    }

    #[test]
    fn test_silenced_realtime_trigger_records_when_it_fired() {
        let trigger = silenced_realtime_trigger("org1", "key1".to_string(), 2_000, 1_000);
        assert!(trigger.is_silenced && trigger.is_realtime);
        assert_eq!(trigger.next_run_at, 2_000);
        let data: ScheduledTriggerData = json::from_str(&trigger.data).unwrap();
        assert_eq!(data.last_satisfied_at, Some(1_000));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_overlapping_requests_inside_the_floor_record_one_suppressed_row() {
        let key = "org1/overlapping-floor";
        let floor = TriggerCondition::min_silence_micros();
        // Clocks near now, so the real-clock prune of a parallel suppression keeps these floors.
        let now = Utc::now().timestamp_micros();
        // The coordinator never answers here, so only the claim stands between the requests.
        let runs = (0..16).map(|_| {
            tokio::spawn(async move {
                tokio::task::yield_now().await;
                claim_realtime_floor(key, now, floor).is_some()
            })
        });
        let admitted = futures::future::join_all(runs)
            .await
            .into_iter()
            .filter(|claimed| *claimed.as_ref().unwrap())
            .count();
        assert_eq!(admitted, 1, "one Suppressed row per floor period");
        assert!(claim_realtime_floor(key, now + floor - 1, floor).is_none());
        assert!(claim_realtime_floor(key, now + floor, floor).is_some());
    }

    #[test]
    fn test_a_failed_send_releases_the_floor() {
        let key = "org1/released-floor";
        let floor = TriggerCondition::min_silence_micros();
        // Clocks near now, so the real-clock prune of a parallel suppression keeps these floors.
        let now = Utc::now().timestamp_micros();
        let token = claim_realtime_floor(key, now, floor).unwrap();
        release_realtime_floor(key, token);
        assert!(claim_realtime_floor(key, now + 1, floor).is_some());
    }

    #[test]
    fn test_a_license_denial_holds_the_silence_a_failed_send_does_not() {
        let denied = Err(crate::alerts::alert::all_workflows_failed_error(
            1,
            1,
            String::new(),
        ));
        let failed = Err(AlertError::SendNotificationError {
            error_message: "http 500".to_string(),
        });
        assert!(send_holds_silence(&denied));
        assert!(!send_holds_silence(&failed));
        assert!(send_holds_silence(&Ok(NotificationOutcome::default())));

        // A zero silence still floors, so a denial cannot write one row per request.
        let alert = Alert::default();
        assert_eq!(alert.trigger_condition.silence, 0);
        let mut run = realtime_row();
        record_realtime_delivery(&mut run, &denied);
        assert_eq!(
            run.error.as_deref(),
            Some(crate::alerts::alert::WORKFLOWS_UNLICENSED_REASON)
        );
        assert!(keeps_floor(Firing::Sent));
        assert_eq!(
            alert.trigger_condition.effective_silence_micros(),
            TriggerCondition::min_silence_micros()
        );
    }

    #[test]
    fn test_a_slow_failed_request_cannot_release_a_newer_claim() {
        let key = "org1/slow-failed-floor";
        let floor = TriggerCondition::min_silence_micros();
        // Clocks near now, so the real-clock prune of a parallel suppression keeps these floors.
        let now = Utc::now().timestamp_micros();
        let a = claim_realtime_floor(key, now, floor).unwrap();
        // A outlives its floor, so B takes the expired claim before A fails.
        let b = claim_realtime_floor(key, now + floor, floor).unwrap();
        release_realtime_floor(key, a);
        assert!(claim_realtime_floor(key, now + floor + 1, floor).is_none());
        release_realtime_floor(key, b);
        assert!(claim_realtime_floor(key, now + floor + 2, floor).is_some());
    }

    fn realtime_alert() -> Arc<Alert> {
        let mut alert = Alert::default();
        alert.id = Some(<svix_ksuid::Ksuid as svix_ksuid::KsuidLike>::new(
            None, None,
        ));
        alert.org_id = "org1".to_string();
        alert.stream_type = StreamType::Logs;
        alert.stream_name = "rt".to_string();
        alert.is_real_time = true;
        alert.enabled = true;
        Arc::new(alert)
    }

    /// R4: (case, trigger, live at 1_000).
    #[test]
    fn test_a_realtime_alert_is_live_unless_silenced_into_the_future() {
        let trigger = |is_silenced, next_run_at| db::scheduler::Trigger {
            is_silenced,
            next_run_at,
            ..Default::default()
        };
        let cases = [
            ("no trigger", None, true),
            ("unsilenced", Some(trigger(false, 5_000)), true),
            ("silenced, ends later", Some(trigger(true, 1_001)), false),
            ("silenced, ended now", Some(trigger(true, 1_000)), true),
            ("silenced, ended before", Some(trigger(true, 10)), true),
        ];
        for (case, trigger, live) in cases {
            assert_eq!(
                realtime_alert_is_live(trigger.as_ref(), 1_000),
                live,
                "{case}"
            );
        }
    }

    /// Records each effect a firing performs and answers the claim and the send as told.
    struct FakeFiring {
        claim: fn() -> Result<bool>,
        send_ok: bool,
        calls: std::sync::Mutex<Vec<&'static str>>,
    }

    impl FakeFiring {
        fn new(claim: fn() -> Result<bool>, send_ok: bool) -> Self {
            Self {
                claim,
                send_ok,
                calls: Default::default(),
            }
        }

        fn calls(&self) -> Vec<&'static str> {
            std::mem::take(&mut *self.calls.lock().unwrap())
        }
    }

    impl FiringEffects for FakeFiring {
        fn claim(
            &self,
            _: &db::scheduler::Trigger,
            _: i64,
        ) -> impl Future<Output = Result<bool>> + Send {
            self.calls.lock().unwrap().push("claim");
            std::future::ready((self.claim)())
        }

        fn release(
            &self,
            _: &db::scheduler::Trigger,
            _: i64,
        ) -> impl Future<Output = Result<bool>> + Send {
            self.calls.lock().unwrap().push("release");
            std::future::ready(Ok(true))
        }

        fn send(
            &self,
            _: &Alert,
            _: &[Map<String, Value>],
            _: i64,
        ) -> impl Future<Output = Result<NotificationOutcome, AlertError>> + Send {
            self.calls.lock().unwrap().push("send");
            std::future::ready(if self.send_ok {
                Ok(NotificationOutcome::default())
            } else {
                Err(AlertError::AlertNameMissing)
            })
        }
    }

    /// Admits one firing of `alert` and fires it, returning its runs and whether the floor is held.
    async fn fire_once(
        effects: &FakeFiring,
        alert: &Arc<Alert>,
        mute: RealtimeMute,
    ) -> (Vec<TriggerData>, bool) {
        let now = Utc::now().timestamp_micros();
        let admitted = admit_realtime_triggers(vec![(alert.clone(), vec![], mute)], now);
        assert_eq!(admitted.len(), 1, "the floor was free");
        let runs = fire_admitted(effects, admitted).await;
        let held = realtime_floor_held(&realtime_floor_key(alert), Utc::now().timestamp_micros());
        (runs, held)
    }

    /// R3, R7, R9, R11: (case, claim, send ok, effects, floor kept, reported).
    #[tokio::test]
    async fn test_an_unmuted_firing_claims_sends_and_releases_only_on_a_failed_send() {
        let won: fn() -> Result<bool> = || Ok(true);
        let lost: fn() -> Result<bool> = || Ok(false);
        let db_error: fn() -> Result<bool> = || Err(Error::Message("db down".to_string()));
        let cases = [
            ("sent", won, true, vec!["claim", "send"], true, true),
            (
                "send failed",
                won,
                false,
                vec!["claim", "send", "release"],
                false,
                true,
            ),
            ("claim lost", lost, true, vec!["claim"], true, false),
            ("claim db error", db_error, true, vec!["claim"], true, false),
        ];
        for (case, claim, send_ok, calls, kept, reported) in cases {
            let effects = FakeFiring::new(claim, send_ok);
            let (runs, held) = fire_once(&effects, &realtime_alert(), RealtimeMute::Unmuted).await;
            assert_eq!(effects.calls(), calls, "{case}");
            assert_eq!(held, kept, "{case}");
            assert_eq!(runs.len(), usize::from(reported), "{case}");
        }
    }

    /// R8: a suppression claims nothing and frees the alert, and its downtime dedups the next one.
    #[tokio::test]
    async fn test_a_suppression_holds_only_its_downtime_floor() {
        let alert = realtime_alert();
        let effects = FakeFiring::new(|| Ok(true), true);
        let muted = || {
            RealtimeMute::Muted(config::meta::downtimes::ActiveDowntime {
                id: "dt1".to_string(),
                ..Default::default()
            })
        };
        let (runs, held) = fire_once(&effects, &alert, muted()).await;
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, RunOutcome::Suppressed);
        assert!(!held);
        let (runs, held) = fire_once(&effects, &alert, muted()).await;
        assert!(
            runs.is_empty(),
            "the same downtime inside its floor writes no history row"
        );
        assert!(!held);
        assert!(effects.calls().is_empty());
        let (runs, _) = fire_once(&effects, &alert, RealtimeMute::Unmuted).await;
        assert_eq!(runs.len(), 1, "an unmuted event still fires");
        assert_eq!(effects.calls(), vec!["claim", "send"]);
    }

    /// R1: a second matching request inside the floor spawns nothing, with no downtime in the org.
    #[test]
    fn test_two_requests_inside_the_floor_admit_one_firing() {
        let alert = realtime_alert();
        let request = || vec![(alert.clone(), vec![], RealtimeMute::Unchecked)];
        // Clocks near now, so the real-clock prune of a parallel suppression keeps these floors.
        let now = Utc::now().timestamp_micros();
        assert_eq!(admit_realtime_triggers(request(), now).len(), 1);
        assert!(admit_realtime_triggers(request(), now + 1_000).is_empty());
        let floor = TriggerCondition::min_silence_micros();
        assert_eq!(admit_realtime_triggers(request(), now + floor).len(), 1);
    }

    /// Caches `alert` as a realtime alert of its logs stream, returning the stream and its key.
    async fn cache_realtime_alert(alert: &Arc<Alert>) -> (StreamParams, String) {
        let alert_id = alert.id.unwrap().to_string();
        let stream = StreamParams::new(&alert.org_id, &alert.stream_name, StreamType::Logs);
        let stream_key = alert::cache_stream_key(&alert.org_id, StreamType::Logs, "rt");
        STREAM_ALERTS
            .write()
            .await
            .entry(stream_key.clone())
            .or_default()
            .push(alert_id.clone());
        common::infra::config::ALERTS.write().await.insert(
            alert::cache_alert_key(&alert.org_id, &alert_id),
            (Default::default(), alert.clone()),
        );
        (stream, stream_key)
    }

    /// R2: while this node holds an alert's floor the ingest pass does not evaluate it.
    #[tokio::test]
    async fn test_a_held_floor_drops_the_alert_from_evaluation() {
        let alert = realtime_alert();
        let (stream, stream_key) = cache_realtime_alert(&alert).await;
        let evaluated = || async {
            let mut map = HashMap::new();
            get_stream_alerts(std::slice::from_ref(&stream), &mut map).await;
            map.get(&stream_key)
                .is_some_and(|alerts| alerts.iter().any(|a| a.id == alert.id))
        };
        assert!(evaluated().await);
        let now = Utc::now().timestamp_micros();
        let request = vec![(alert.clone(), vec![], RealtimeMute::Unchecked)];
        assert_eq!(admit_realtime_triggers(request, now).len(), 1);
        assert!(!evaluated().await);
    }

    /// R16: the ingest path shares the cached alert instead of copying it.
    #[tokio::test]
    async fn test_a_streams_realtime_alerts_share_the_cached_alert() {
        let alert = realtime_alert();
        let (stream, stream_key) = cache_realtime_alert(&alert).await;
        let mut map = HashMap::new();
        get_stream_alerts(std::slice::from_ref(&stream), &mut map).await;
        let shared = map[&stream_key].iter().find(|a| a.id == alert.id).unwrap();
        assert!(Arc::ptr_eq(shared, &alert));
    }

    #[test]
    fn test_format_partition_key() {
        assert_eq!(format_partition_key("default/olympics"), "defaultolympics");
    }

    #[test]
    fn test_get_write_partition_key() {
        let mut local_val = Map::new();
        local_val.insert("country".to_string(), Value::String("USA".to_string()));
        local_val.insert("sport".to_string(), Value::String("basketball".to_string()));
        assert_eq!(
            get_write_partition_key(
                1620000000,
                &vec![
                    StreamPartition::new("country"),
                    StreamPartition::new("sport")
                ],
                PartitionTimeLevel::Hourly,
                &local_val,
                None
            ),
            "1970/01/01/00/default/country=USA/sport=basketball"
        );
    }

    #[test]
    fn test_get_write_partition_key_no_partition_keys() {
        let mut local_val = Map::new();
        local_val.insert("country".to_string(), Value::String("USA".to_string()));
        local_val.insert("sport".to_string(), Value::String("basketball".to_string()));
        assert_eq!(
            get_write_partition_key(
                1620000000,
                &vec![],
                PartitionTimeLevel::Hourly,
                &local_val,
                None
            ),
            "1970/01/01/00/default"
        );
    }

    #[test]
    fn test_get_write_partition_key_no_partition_keys_no_local_val() {
        assert_eq!(
            get_write_partition_key(
                1620000000,
                &vec![],
                PartitionTimeLevel::Hourly,
                &Map::new(),
                None
            ),
            "1970/01/01/00/default"
        );
    }

    #[tokio::test]
    async fn test_get_stream_partition_keys() {
        let mut meta = HashMap::new();
        meta.insert(
            "settings".to_string(),
            r#"{"partition_keys": {"country": "country", "sport": "sport"}}"#.to_string(),
        );
        let schema = arrow_schema::Schema::empty().with_metadata(meta);
        let settings = unwrap_stream_settings(&schema).unwrap();
        infra::schema::put_stream_settings(
            "default/logs/olympics".to_string(),
            std::sync::Arc::new(settings),
        )
        .await;
        let keys = get_stream_partition_keys("default", &StreamType::Logs, "olympics").await;
        assert_eq!(
            keys,
            vec![
                StreamPartition::new("country"),
                StreamPartition::new("sport")
            ]
        );
    }

    #[test]
    fn test_refactor_map() {
        let mut original_map = Map::new();
        original_map.insert(
            "event_log_appid".to_string(),
            Value::String("app1".to_string()),
        );
        original_map.insert(
            "event_log_service".to_string(),
            Value::String("service1".to_string()),
        );
        original_map.insert(
            "log".to_string(),
            Value::String("this is Hello".to_string()),
        );
        original_map.insert(
            "message".to_string(),
            Value::String("this is datafusion".to_string()),
        );
        original_map.insert(
            "user".to_string(),
            Value::String("user@example.com".to_string()),
        );
        original_map.insert(
            "event_zarr".to_string(),
            Value::String("[{\"field1\":\"val1\"}]".to_string()),
        );

        let defined_schema_keys: HashSet<String> = ["log", "message", "user"]
            .iter()
            .map(|s| s.to_string())
            .collect();

        let result = refactor_map(original_map, &defined_schema_keys);

        // Schema keys should be preserved as-is
        assert_eq!(
            result.get("log").unwrap(),
            &Value::String("this is Hello".to_string())
        );
        assert_eq!(
            result.get("message").unwrap(),
            &Value::String("this is datafusion".to_string())
        );
        assert_eq!(
            result.get("user").unwrap(),
            &Value::String("user@example.com".to_string())
        );

        // Non-schema keys should be packed into the _all column as valid JSON
        let column_all = config::get_config().common.column_all.to_string();
        let all_value = result.get(&column_all).unwrap().as_str().unwrap();
        let all_parsed: Map<String, Value> = serde_json::from_str(all_value).unwrap();
        assert_eq!(
            all_parsed.get("event_log_appid").unwrap(),
            &Value::String("app1".to_string())
        );
        assert_eq!(
            all_parsed.get("event_log_service").unwrap(),
            &Value::String("service1".to_string())
        );
        assert_eq!(
            all_parsed.get("event_zarr").unwrap(),
            &Value::String("[{\"field1\":\"val1\"}]".to_string())
        );

        // Should not contain schema keys in _all
        assert!(all_parsed.get("log").is_none());
        assert!(all_parsed.get("message").is_none());
        assert!(all_parsed.get("user").is_none());
    }

    #[test]
    fn test_refactor_map_empty_input() {
        let original_map = Map::new();
        let defined_schema_keys: HashSet<String> = ["log"].iter().map(|s| s.to_string()).collect();

        let result = refactor_map(original_map, &defined_schema_keys);

        assert!(result.is_empty());
        let column_all = config::get_config().common.column_all.to_string();
        assert!(result.get(&column_all).is_none());
    }

    #[test]
    fn test_refactor_map_all_keys_in_schema() {
        let mut original_map = Map::new();
        original_map.insert("log".to_string(), Value::String("hello".to_string()));
        original_map.insert("message".to_string(), Value::String("world".to_string()));

        let defined_schema_keys: HashSet<String> =
            ["log", "message"].iter().map(|s| s.to_string()).collect();

        let result = refactor_map(original_map, &defined_schema_keys);

        assert_eq!(result.len(), 2);
        assert_eq!(
            result.get("log").unwrap(),
            &Value::String("hello".to_string())
        );
        assert_eq!(
            result.get("message").unwrap(),
            &Value::String("world".to_string())
        );
        // No _all column when all keys are in schema
        let column_all = config::get_config().common.column_all.to_string();
        assert!(result.get(&column_all).is_none());
    }

    #[test]
    fn test_refactor_map_no_keys_in_schema() {
        let mut original_map = Map::new();
        original_map.insert("extra1".to_string(), Value::String("val1".to_string()));
        original_map.insert("extra2".to_string(), Value::String("val2".to_string()));

        let defined_schema_keys: HashSet<String> =
            ["log", "message"].iter().map(|s| s.to_string()).collect();

        let result = refactor_map(original_map, &defined_schema_keys);

        // No schema keys present, so only _all
        assert!(result.get("log").is_none());
        assert!(result.get("message").is_none());
        let column_all = config::get_config().common.column_all.to_string();
        let all_value = result.get(&column_all).unwrap().as_str().unwrap();
        let all_parsed: Map<String, Value> = serde_json::from_str(all_value).unwrap();
        assert_eq!(
            all_parsed.get("extra1").unwrap(),
            &Value::String("val1".to_string())
        );
        assert_eq!(
            all_parsed.get("extra2").unwrap(),
            &Value::String("val2".to_string())
        );
    }

    #[test]
    fn test_refactor_map_non_string_value_types() {
        let mut original_map = Map::new();
        original_map.insert("schema_key".to_string(), Value::String("kept".to_string()));
        original_map.insert(
            "num_val".to_string(),
            Value::Number(serde_json::Number::from(42)),
        );
        original_map.insert("bool_val".to_string(), Value::Bool(true));
        original_map.insert("null_val".to_string(), Value::Null);
        original_map.insert(
            "array_val".to_string(),
            Value::Array(vec![
                Value::String("a".to_string()),
                Value::Number(1.into()),
            ]),
        );
        original_map.insert(
            "obj_val".to_string(),
            Value::Object({
                let mut m = Map::new();
                m.insert("nested".to_string(), Value::String("inner".to_string()));
                m
            }),
        );

        let defined_schema_keys: HashSet<String> =
            ["schema_key"].iter().map(|s| s.to_string()).collect();

        let result = refactor_map(original_map, &defined_schema_keys);

        assert_eq!(
            result.get("schema_key").unwrap(),
            &Value::String("kept".to_string())
        );

        let column_all = config::get_config().common.column_all.to_string();
        let all_value = result.get(&column_all).unwrap().as_str().unwrap();
        let all_parsed: Map<String, Value> = serde_json::from_str(all_value).unwrap();

        // pickup_string_value converts all types to strings
        assert_eq!(
            all_parsed.get("num_val").unwrap(),
            &Value::String("42".to_string())
        );
        assert_eq!(
            all_parsed.get("bool_val").unwrap(),
            &Value::String("true".to_string())
        );
        assert_eq!(
            all_parsed.get("null_val").unwrap(),
            &Value::String("null".to_string())
        );
        // Array and Object go through val.to_string() -> serde_json compact format
        assert_eq!(
            all_parsed.get("array_val").unwrap(),
            &Value::String("[\"a\",1]".to_string())
        );
        assert_eq!(
            all_parsed.get("obj_val").unwrap(),
            &Value::String("{\"nested\":\"inner\"}".to_string())
        );
    }

    #[test]
    fn test_refactor_map_special_chars_in_values() {
        let mut original_map = Map::new();
        original_map.insert(
            "backslash".to_string(),
            Value::String("path\\to\\file".to_string()),
        );
        original_map.insert(
            "newline".to_string(),
            Value::String("line1\nline2".to_string()),
        );
        original_map.insert("tab".to_string(), Value::String("col1\tcol2".to_string()));
        original_map.insert(
            "quotes".to_string(),
            Value::String(r#"say "hello""#.to_string()),
        );
        original_map.insert("mixed".to_string(), Value::String("a\"b\\c\nd".to_string()));

        let defined_schema_keys: HashSet<String> = HashSet::new();

        let result = refactor_map(original_map, &defined_schema_keys);

        let column_all = config::get_config().common.column_all.to_string();
        let all_value = result.get(&column_all).unwrap().as_str().unwrap();
        // Must be valid JSON
        let all_parsed: Map<String, Value> = serde_json::from_str(all_value).unwrap();
        assert_eq!(
            all_parsed.get("backslash").unwrap(),
            &Value::String("path\\to\\file".to_string())
        );
        assert_eq!(
            all_parsed.get("newline").unwrap(),
            &Value::String("line1\nline2".to_string())
        );
        assert_eq!(
            all_parsed.get("tab").unwrap(),
            &Value::String("col1\tcol2".to_string())
        );
        assert_eq!(
            all_parsed.get("quotes").unwrap(),
            &Value::String(r#"say "hello""#.to_string())
        );
        assert_eq!(
            all_parsed.get("mixed").unwrap(),
            &Value::String("a\"b\\c\nd".to_string())
        );
    }

    #[test]
    fn test_refactor_map_special_chars_in_keys() {
        let mut original_map = Map::new();
        original_map.insert(
            "key\"with\"quotes".to_string(),
            Value::String("val1".to_string()),
        );
        original_map.insert(
            "key\\with\\backslash".to_string(),
            Value::String("val2".to_string()),
        );
        original_map.insert(
            "key\nwith\nnewline".to_string(),
            Value::String("val3".to_string()),
        );

        let defined_schema_keys: HashSet<String> = HashSet::new();

        let result = refactor_map(original_map, &defined_schema_keys);

        let column_all = config::get_config().common.column_all.to_string();
        let all_value = result.get(&column_all).unwrap().as_str().unwrap();
        // Must be valid JSON despite special chars in keys
        let all_parsed: Map<String, Value> = serde_json::from_str(all_value).unwrap();
        assert_eq!(
            all_parsed.get("key\"with\"quotes").unwrap(),
            &Value::String("val1".to_string())
        );
        assert_eq!(
            all_parsed.get("key\\with\\backslash").unwrap(),
            &Value::String("val2".to_string())
        );
        assert_eq!(
            all_parsed.get("key\nwith\nnewline").unwrap(),
            &Value::String("val3".to_string())
        );
    }

    #[tokio::test]
    async fn test_compile_vrl_function() {
        let result = compile_vrl_function(
            r#"if .country == "USA" {
                ..country = "United States"
            }"#,
            "default",
        );
        assert!(result.is_err())
    }

    #[test]
    fn test_get_val_with_type_retained_string() {
        let v = Value::String("hello".to_string());
        assert_eq!(get_val_with_type_retained(&v), json!("hello"));
    }

    #[test]
    fn test_get_val_with_type_retained_bool() {
        assert_eq!(get_val_with_type_retained(&Value::Bool(true)), json!(true));
        assert_eq!(
            get_val_with_type_retained(&Value::Bool(false)),
            json!(false)
        );
    }

    #[test]
    fn test_get_val_with_type_retained_number() {
        let n = Value::Number(serde_json::Number::from(42));
        assert_eq!(get_val_with_type_retained(&n), json!(42));
    }

    #[test]
    fn test_get_val_with_type_retained_null() {
        assert_eq!(get_val_with_type_retained(&Value::Null), Value::Null);
    }

    #[test]
    fn test_get_val_with_type_retained_array() {
        let arr = Value::Array(vec![json!(1), json!(2)]);
        assert_eq!(get_val_with_type_retained(&arr), json!([1, 2]));
    }

    #[test]
    fn test_get_val_with_type_retained_object() {
        let obj = Value::Object({
            let mut m = serde_json::Map::new();
            m.insert("k".to_string(), json!("v"));
            m
        });
        let result = get_val_with_type_retained(&obj);
        assert_eq!(result["k"].as_str().unwrap(), "v");
    }

    #[test]
    fn test_get_thread_id_is_bounded_by_worker_num() {
        let thread_id = get_thread_id();
        let worker_num = config::get_config().limit.http_worker_num;
        assert!(thread_id < worker_num);
    }

    #[test]
    fn test_generate_record_id_is_positive() {
        let id = generate_record_id("org1", "mystream", &StreamType::Logs);
        assert!(id > 0);
    }

    #[test]
    fn test_generate_record_id_increments_monotonically() {
        let id1 = generate_record_id("org1", "mystream", &StreamType::Logs);
        let id2 = generate_record_id("org1", "mystream", &StreamType::Logs);
        assert!(id2 > id1);
    }

    #[test]
    fn test_create_log_ingestion_req_json() {
        let data = bytes::Bytes::from("{}");
        let result = create_log_ingestion_req(0, data);
        assert!(result.is_ok());
        assert!(matches!(result.unwrap(), IngestionRequest::JSON(_)));
    }

    #[test]
    fn test_create_log_ingestion_req_invalid_type() {
        let data = bytes::Bytes::from("{}");
        let result = create_log_ingestion_req(99, data);
        assert!(result.is_err());
    }

    #[test]
    fn test_column_accepts_only_no_op_casts() {
        assert!(column_accepts(&DataType::Utf8, &DataType::Utf8));
        assert!(column_accepts(&DataType::Float64, &DataType::Int64));
        assert!(column_accepts(&DataType::UInt64, &DataType::Int64));
        assert!(column_accepts(&DataType::LargeUtf8, &DataType::Utf8));
        // widening or a real cast must still reach check_for_schema
        assert!(!column_accepts(&DataType::Int64, &DataType::UInt64));
        assert!(!column_accepts(&DataType::Int64, &DataType::Float64));
        assert!(!column_accepts(&DataType::Utf8, &DataType::Int64));
        assert!(!column_accepts(&DataType::Boolean, &DataType::Int64));
        assert!(!column_accepts(&DataType::Int64, &DataType::Boolean));
        assert!(!column_accepts(&DataType::Utf8, &DataType::Null));
    }

    fn log_record(value: Value) -> (i64, Map<String, Value>) {
        let Value::Object(value) = value else {
            unreachable!()
        };
        (1, value)
    }

    fn cached_schema<S: Into<String>>(fields: Vec<(S, DataType)>) -> HashMap<String, SchemaCache> {
        let fields = fields
            .into_iter()
            .map(|(name, ty)| Field::new(name, ty, true))
            .collect::<Vec<_>>();
        HashMap::from([("s".to_string(), SchemaCache::new(Schema::new(fields)))])
    }

    #[tokio::test]
    async fn test_resolve_batch_schema_known_columns_skip_the_schema_check() {
        let mut map = cached_schema(vec![
            (TIMESTAMP_COL_NAME, DataType::Int64),
            ("a", DataType::Utf8),
            ("b", DataType::Float64),
            ("c", DataType::Boolean),
        ]);
        let records = vec![
            log_record(json!({"_timestamp": 1, "a": "x", "b": 2})),
            log_record(json!({"_timestamp": 2, "a": "y", "c": null})),
        ];
        // no DB is reachable here, so a call into check_for_schema would fail
        let (evolution, batch_schema) =
            resolve_batch_schema("o", "s", StreamType::Logs, &mut map, &records, false, false)
                .await
                .unwrap();
        assert!(!evolution.is_schema_changed);
        assert!(evolution.types_delta.is_none());
        let names = batch_schema
            .unwrap()
            .fields()
            .iter()
            .map(|f| (f.name().clone(), f.data_type().clone()))
            .collect::<Vec<_>>();
        // only the present non-null columns, sorted, typed from the stream schema
        assert_eq!(
            names,
            vec![
                (TIMESTAMP_COL_NAME.to_string(), DataType::Int64),
                ("a".to_string(), DataType::Utf8),
                ("b".to_string(), DataType::Float64),
            ]
        );
    }

    #[tokio::test]
    async fn test_resolve_batch_schema_over_the_column_limit_is_rejected() {
        let limit = get_config().limit.req_cols_per_record_limit;
        // one more column than the batch carries, so this is not the exact-schema fast path
        let mut map = cached_schema(
            (0..=limit + 1)
                .map(|i| (format!("f{i}"), DataType::Int64))
                .collect(),
        );
        let mut value = Map::new();
        for i in 0..limit {
            value.insert(format!("f{i}"), Value::from(i));
        }
        let records = vec![log_record(Value::Object(value.clone())), {
            value.insert(format!("f{limit}"), Value::from(1));
            log_record(Value::Object(value))
        }];
        let err =
            resolve_batch_schema("o", "s", StreamType::Logs, &mut map, &records, false, false)
                .await
                .err()
                .expect("over the limit");
        assert!(err.to_string().contains("columns"), "{err}");
    }

    #[test]
    fn test_write_error_status() {
        let columns = schema::get_request_columns_limit_error("o/logs/s", 243);
        assert_eq!(
            write_error_status(&Error::OtherError(columns)),
            http::StatusCode::BAD_REQUEST
        );
        assert_eq!(
            write_error_status(&Error::ResourceError("write queue full".to_string())),
            http::StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            write_error_status(&Error::IngestionError("disk failure".to_string())),
            http::StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    /// The identity `realtime_downtime` decides on: one map per ingested row.
    #[cfg(feature = "enterprise")]
    #[test]
    fn a_realtime_batch_is_muted_only_when_every_row_is() {
        use crate::alerts::scheduler::handlers::{identities_by_key, muted_in_every_group};

        let groups = [config::meta::correlation::FieldAlias {
            id: "service".to_string(),
            display: "Service".to_string(),
            group: None,
            fields: vec!["service".to_string()],
            is_workload_type: false,
            is_location: false,
        }];
        let row = |service: &str| {
            serde_json::json!({ "service": service })
                .as_object()
                .cloned()
                .unwrap()
        };
        let mut alert = Alert::default();
        alert.is_real_time = true;
        let decide = |rows: &[Map<String, Value>], muted: &[&str]| {
            let identity: Vec<_> = identities_by_key(&alert, rows, &groups)
                .into_iter()
                .map(|(_, dims)| dims)
                .collect();
            muted_in_every_group(&identity, |dims| {
                let service = dims.get("service")?;
                muted
                    .contains(&service.as_str())
                    .then(|| config::meta::downtimes::ActiveDowntime {
                        id: format!("dt-{service}"),
                        name: service.clone(),
                        ends_at: 1,
                        incident_mode: Default::default(),
                        ..Default::default()
                    })
            })
            .map(|d| d.id)
        };

        let (payments, checkout) = (row("payments"), row("checkout"));
        let mixed = [payments.clone(), checkout.clone()];
        let reversed = [checkout, payments];
        assert_eq!(decide(&mixed, &["payments"]), None);
        assert_eq!(decide(&reversed, &["payments"]), None);
        assert_eq!(
            decide(&mixed, &["payments", "checkout"]).as_deref(),
            Some("dt-payments")
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_suppressed_realtime_run_sets_the_muted_chip_and_the_next_send_clears_it() {
        let mut muted = realtime_row();
        crate::alerts::alert::record_suppressed_run(&mut muted, "alerts", "dt-1".to_string());
        assert_eq!(realtime_last_downtime(&muted), Some("dt-1"));
        assert_eq!(muted.delivery_attempted, Some(false));

        let mut delivered = realtime_row();
        record_realtime_delivery(&mut delivered, &Ok(NotificationOutcome::default()));
        assert_eq!(realtime_last_downtime(&delivered), None);
        let mut failed = realtime_row();
        let error = Err(AlertError::SendNotificationError {
            error_message: "http 500".to_string(),
        });
        record_realtime_delivery(&mut failed, &error);
        assert_eq!(realtime_last_downtime(&failed), None);
    }

    fn realtime_row() -> TriggerData {
        TriggerData {
            status: RunOutcome::Firing,
            ..Default::default()
        }
    }

    #[test]
    fn test_realtime_send_that_reached_every_destination_stays_firing() {
        let mut row = realtime_row();
        let delivered = Ok(NotificationOutcome {
            succeeded: vec!["slack".to_string()],
            attempted: true,
            success_message: " sent ".to_string(),
            ..Default::default()
        });
        record_realtime_delivery(&mut row, &delivered);
        assert_eq!(row.status, RunOutcome::Firing);
        assert_eq!(row.success_response.as_deref(), Some("sent"));
        assert_eq!(row.error, None);
        assert_eq!(row.delivery_attempted, Some(true));
    }

    #[test]
    fn test_realtime_alert_wired_to_nothing_fired_without_a_delivery_attempt() {
        let mut row = realtime_row();
        record_realtime_delivery(&mut row, &Ok(NotificationOutcome::default()));
        assert_eq!(row.status, RunOutcome::Firing);
        assert_eq!(row.delivery_attempted, Some(false));
    }

    #[test]
    fn test_realtime_send_that_partially_failed_is_notify_failed() {
        let mut row = realtime_row();
        let partial = Ok(NotificationOutcome {
            succeeded: vec!["slack".to_string()],
            failed: vec!["pagerduty".to_string()],
            attempted: true,
            success_message: "sent to slack".to_string(),
            error_message: "pagerduty timed out".to_string(),
        });
        record_realtime_delivery(&mut row, &partial);
        assert_eq!(row.status, RunOutcome::NotifyFailed);
        assert_eq!(row.delivery_attempted, Some(true));
        assert_eq!(row.error.as_deref(), Some("pagerduty timed out"));
        assert_eq!(row.success_response.as_deref(), Some("sent to slack"));
    }

    #[test]
    fn test_new_stream_lookup_is_skipped_once_the_org_has_a_user_stream() {
        let org = "ingestion_new_stream_lookup_org";
        let key = format!("{org}/logs/app");
        let mut map = hashbrown::HashMap::new();
        assert!(checks_for_new_stream(org));
        infra::schema::insert_latest(&mut map, key.clone(), SchemaCache::new(Schema::empty()));
        assert_eq!(checks_for_new_stream(org), cfg!(feature = "cloud"));
        infra::schema::remove_latest(&mut map, &key);
        assert!(checks_for_new_stream(org));
    }

    #[test]
    fn test_realtime_send_that_failed_is_notify_failed() {
        let mut row = realtime_row();
        let failed = Err(AlertError::SendNotificationError {
            error_message: "http 500".to_string(),
        });
        record_realtime_delivery(&mut row, &failed);
        assert_eq!(row.status, RunOutcome::NotifyFailed);
        assert_eq!(row.delivery_attempted, Some(true));
        assert_eq!(
            row.error.as_deref(),
            Some("error sending notification for alert: http 500")
        );
    }

    #[tokio::test]
    async fn test_check_ingestion_allowed_rejects_blocked_org() {
        use common::{infra::config::ORG_STATUS_CACHE, meta::organization::OrgStatus};

        let org = "ingest-blocked-org";
        ORG_STATUS_CACHE.insert(org.to_string(), OrgStatus::Blocked);
        let res = check_ingestion_allowed(org, StreamType::Logs, Some("default")).await;
        ORG_STATUS_CACHE.remove(org);
        assert!(
            matches!(
                res,
                Err(Error::Ingestion(infra::errors::IngestionError::OrgBlocked(
                    ref o,
                    infra::errors::OrgBlockKind::Blocked
                ))) if o == org
            ),
            "Blocked: {res:?}"
        );
        for status in [
            OrgStatus::PendingDeletion,
            OrgStatus::Deleting,
            OrgStatus::Deleted,
        ] {
            ORG_STATUS_CACHE.insert(org.to_string(), status.clone());
            let res = check_ingestion_allowed(org, StreamType::Logs, Some("default")).await;
            ORG_STATUS_CACHE.remove(org);
            assert!(
                matches!(
                    res,
                    Err(Error::Ingestion(infra::errors::IngestionError::OrgBlocked(
                        ref o,
                        infra::errors::OrgBlockKind::Deleted
                    ))) if o == org
                ),
                "{status:?}: {res:?}"
            );
        }
    }
}
