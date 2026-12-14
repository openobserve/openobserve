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
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Instant,
};

#[cfg(feature = "cloud")]
use ::stream::get_stream;
use arrow_schema::{DataType, Field};
use bulk::{BulkResponseOrder, SCHEMA_CONFORMANCE_FAILED};
use chrono::Utc;
use config::{
    META_ORG_ID, SIZE_IN_MB, TIMESTAMP_COL_NAME, get_config,
    meta::{
        alerts::alert::Alert,
        self_reporting::usage::{RequestStats, UsageType},
        stream::{StreamParams, StreamPartition, StreamType},
    },
    metrics,
    utils::{
        json::{Map, Value, estimate_json_bytes, get_string_value},
        schema_ext::SchemaExt,
        time::parse_timestamp_micro_from_value,
    },
};
use db;
use infra::{
    errors::{Error, Result},
    schema::{SchemaCache, get_partition_time_level},
};
use ingestion_common::IngestionStatus;
use itertools::Itertools;
use schema::{get_future_discard_error, get_upto_discard_error, stream_schema_exists};

use crate::{
    common::meta::stream::SchemaRecords,
    db_monitoring::server_vantage::O2_EVENT_NAME,
    ingestion::{
        PartitionMemo, TriggerAlertData, newly_enabled_uds_fields, repack_records,
        report_unredactable_alerts, resolve_batch_schema, schema_records_to_entries,
        sdr_outputs::{OutputRedaction, alert_rows, output_redaction},
        spawn_realtime_triggers, write_entries, write_entries_synced,
    },
};

pub mod bulk;
pub mod columnar;
pub mod hec;
pub mod ingest;
pub mod loki;
pub mod otlp;

static BULK_OPERATORS: [&str; 3] = ["create", "index", "update"];

pub type IngestJsonData = (Vec<(i64, Map<String, Value>)>, Option<usize>);

/// `(action, index, doc_id)` of a `_bulk` action line; `Err` says why its metadata is invalid.
type BulkAction<'a> =
    Result<(&'a str, &'a str, Option<&'a str>), (&'a str, Option<&'a str>, &'static str)>;

struct WriteLogsContext<'a> {
    is_derived: bool,
    response_order: Option<&'a mut BulkResponseOrder>,
}

/// What a stream's settings strip from or add to a record bound for it.
struct DestinationSettings<'a> {
    org_id: &'a str,
    stream_name: &'a str,
    dbm: bool,
    uds_fields: Option<&'a HashSet<String>>,
    need_original: bool,
}

impl DestinationSettings<'_> {
    fn apply(
        &self,
        mut record: Map<String, Value>,
        original: Option<Cow<'_, str>>,
        trusted_event_name: Option<Value>,
    ) -> Map<String, Value> {
        // before the UDS trim, so a schema that lists the canonical columns keeps them
        if self.dbm {
            crate::db_monitoring::server_vantage::canonicalize_dbm_record(&mut record);
        }
        // canonicalization strips the reserved key, so only a receiver-set name is put back
        if let Some(event_name) = trusted_event_name {
            record.insert(O2_EVENT_NAME.to_string(), event_name);
        }
        if let Some(fields) = self.uds_fields {
            record = crate::ingestion::refactor_map(record, fields);
        }
        // searches of such a stream always select `_o2_id`, even on records without an original
        if self.need_original {
            if let Some(original) = original {
                record.insert(
                    config::ORIGINAL_DATA_COL_NAME.to_string(),
                    Value::String(original.into_owned()),
                );
            }
            let record_id = crate::ingestion::generate_record_id(
                self.org_id,
                self.stream_name,
                &StreamType::Logs,
            );
            record.insert(
                config::ID_COL_NAME.to_string(),
                Value::String(record_id.to_string()),
            );
        }
        record
    }
}

/// One request's realtime alerts and what they matched, each firing once per request.
struct RequestAlerts {
    alerts: Vec<Arc<Alert>>,
    /// Per alert, its key in this request, built once rather than per record.
    keys: Vec<String>,
    matched: Vec<bool>,
    triggers: TriggerAlertData,
    mute_split: Option<crate::ingestion::realtime_mute::RealtimeMuteSplit>,
    /// Only an unprotected stream evaluates records inline; the others wait for the written ones.
    redaction: OutputRedaction,
}

impl RequestAlerts {
    /// The stream's live realtime alerts, carrying on from what the columnar path matched.
    async fn load(
        org_id: &str,
        stream_name: &str,
        columnar: Option<&mut columnar::JsonColumnar>,
    ) -> Self {
        match columnar {
            Some(columnar) => columnar
                .take_alerts()
                .map(columnar::ColumnarAlerts::into_request)
                .unwrap_or_else(|| Self::new(org_id, Vec::new())),
            None => {
                let mut request = Self::new(org_id, stream_alerts(org_id, stream_name).await);
                if !request.alerts.is_empty() {
                    request.redaction =
                        output_redaction(org_id, StreamType::Logs, stream_name).await;
                }
                request
            }
        }
    }

    fn new(org_id: &str, alerts: Vec<Arc<Alert>>) -> Self {
        let keys = alerts
            .iter()
            .map(|alert| {
                format!(
                    "{org_id}/{}/{}/{}",
                    StreamType::Logs,
                    alert.stream_name,
                    alert.get_unique_key()
                )
            })
            .collect();
        // An org with an alert downtime classifies every matching row, so a muted row hides none.
        let mute_split = (!alerts.is_empty())
            .then(|| crate::ingestion::realtime_mute::RealtimeMuteSplit::for_org(org_id, 1))
            .flatten();
        Self {
            matched: vec![false; alerts.len()],
            alerts,
            keys,
            triggers: Vec::new(),
            mute_split,
            redaction: OutputRedaction::Unprotected,
        }
    }

    /// Evaluates one row-path record of an unprotected stream as it is written.
    async fn evaluate(&mut self, record: &Map<String, Value>) {
        if self.redaction == OutputRedaction::Unprotected {
            self.evaluate_row(record).await;
        }
    }

    /// Copies of the written records a protected stream's alerts evaluate; none otherwise.
    fn written_rows<'a>(
        &self,
        records: impl Iterator<Item = &'a Value>,
    ) -> Vec<Map<String, Value>> {
        if self.alerts.is_empty() || !matches!(self.redaction, OutputRedaction::Protected(_)) {
            return Vec::new();
        }
        records
            .filter_map(|record| record.as_object().cloned())
            .collect()
    }

    /// Evaluates the written records of a protected stream as a redacted search returns them.
    async fn evaluate_written(
        &mut self,
        org_id: &str,
        stream_name: &str,
        rows: Vec<Map<String, Value>>,
    ) {
        if self.alerts.is_empty() || self.redaction == OutputRedaction::Unprotected {
            return;
        }
        match alert_rows(&self.redaction, org_id, StreamType::Logs, stream_name, rows) {
            Ok(rows) => {
                for row in &rows {
                    self.evaluate_row(row).await;
                }
            }
            Err(reason) => report_unredactable_alerts(
                org_id,
                StreamType::Logs,
                stream_name,
                &self.alerts,
                &reason,
            ),
        }
    }

    async fn evaluate_row(&mut self, record: &Map<String, Value>) {
        let evaluating = match &self.mute_split {
            Some(split) => split.full_alerts() < self.alerts.len(),
            None => self.triggers.len() < self.alerts.len(),
        };
        if !evaluating {
            return;
        }
        for idx in 0..self.alerts.len() {
            if !self.is_done(idx)
                && crate::alerts::realtime_matches(&self.alerts[idx].query_condition, record)
            {
                self.push(idx, record.clone()).await;
            }
        }
    }

    /// Fires what matched, once the request's records are written.
    fn spawn(self) {
        if let Some(split) = self.mute_split {
            split.spawn();
        }
        spawn_realtime_triggers(self.triggers);
    }

    /// Reads ahead what classifying each alert's rows needs, so [Self::push_prepared] never awaits.
    async fn prepare_all(&mut self) {
        if let Some(split) = self.mute_split.as_mut() {
            for (key, alert) in self.keys.iter().zip(&self.alerts) {
                split.prepare(key, alert).await;
            }
        }
    }

    fn is_done(&self, idx: usize) -> bool {
        match &self.mute_split {
            Some(split) => split.is_full(&self.keys[idx]),
            None => self.matched[idx],
        }
    }

    async fn push(&mut self, idx: usize, row: Map<String, Value>) {
        if let Some(split) = self.mute_split.as_mut() {
            split.prepare(&self.keys[idx], &self.alerts[idx]).await;
        }
        self.push_prepared(idx, row);
    }

    /// Files one match of an alert, which [Self::prepare_all] or [Self::push] has prepared.
    fn push_prepared(&mut self, idx: usize, row: Map<String, Value>) {
        if self.is_done(idx) {
            return;
        }
        let alert = &self.alerts[idx];
        match self.mute_split.as_mut() {
            Some(split) => split.push_prepared(&self.keys[idx], vec![row], None),
            None => {
                let mute = crate::ingestion::RealtimeMute::Unchecked;
                self.triggers.push((alert.clone(), vec![row], mute));
                self.matched[idx] = true;
            }
        }
    }
}

/// Runs after SDR and before the write, so `_all_values` holds only the values SDR left.
fn insert_all_values(
    json_data_by_stream: &mut HashMap<String, IngestJsonData>,
    streams_need_all_values: &HashMap<String, bool>,
    max_len: usize,
) {
    for (stream, (records, _)) in json_data_by_stream.iter_mut() {
        if !streams_need_all_values.get(stream).is_some_and(|v| *v) {
            continue;
        }
        for (_, record) in records.iter_mut() {
            let values = all_values_of(record, max_len);
            record.insert(
                config::ALL_VALUES_COL_NAME.to_string(),
                Value::String(values),
            );
        }
    }
}

/// The `_all_values` concatenation: every field but the derived ones, space-joined.
fn all_values_of(record: &Map<String, Value>, max_len: usize) -> String {
    const DERIVED: [&str; 4] = [
        TIMESTAMP_COL_NAME,
        config::ID_COL_NAME,
        config::ORIGINAL_DATA_COL_NAME,
        config::ALL_VALUES_COL_NAME,
    ];
    record
        .iter()
        .filter(|(k, v)| {
            !DERIVED.contains(&k.as_str())
                && (max_len == 0 || v.as_str().is_none_or(|s| s.len() <= max_len))
        })
        .map(|(_, v)| v)
        .join(" ")
}

fn parse_bulk_index(v: &Value) -> Option<BulkAction<'_>> {
    let local_val = v.as_object()?;
    let (action, val) = BULK_OPERATORS
        .iter()
        .find_map(|action| local_val.get(*action).map(|val| (*action, val)))?;
    let Some(local_val) = val.as_object() else {
        return Some(Err((action, None, "action metadata must be a JSON object")));
    };
    let doc_id = local_val.get("_id").and_then(|v| v.as_str());
    let Some(index) = local_val.get("_index").and_then(|v| v.as_str()) else {
        return Some(Err((action, doc_id, "action metadata must name an _index")));
    };
    Some(Ok((action, index, doc_id)))
}

pub fn cast_to_type(
    value: &mut Map<String, Value>,
    delta: Vec<Field>,
) -> Result<(), anyhow::Error> {
    let mut parse_error = String::new();
    for field in delta {
        let field_name = field.name().clone();
        let Some(val) = value.get(&field_name) else {
            continue;
        };
        if val.is_null() {
            value.insert(field_name, Value::Null);
            continue;
        }
        match field.data_type() {
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
                if val.is_string() {
                    continue;
                }
                value.insert(field_name, Value::String(get_string_value(val)));
            }
            DataType::Int64 | DataType::Int32 | DataType::Int16 | DataType::Int8 => {
                let ret = match val {
                    Value::Number(_) => {
                        continue;
                    }
                    Value::String(v) => v.parse::<i64>().map_err(|e| e.to_string()),
                    Value::Bool(v) => Ok(if *v { 1 } else { 0 }),
                    _ => Err("".to_string()),
                };
                match ret {
                    Ok(val) => {
                        value.insert(field_name, Value::Number(val.into()));
                    }
                    Err(_) => set_parsing_error(&mut parse_error, &field),
                };
            }
            DataType::UInt64 | DataType::UInt32 | DataType::UInt16 | DataType::UInt8 => {
                let ret = match val {
                    Value::Number(_) => {
                        continue;
                    }
                    Value::String(v) => v.parse::<u64>().map_err(|e| e.to_string()),
                    Value::Bool(v) => Ok(if *v { 1 } else { 0 }),
                    _ => Err("".to_string()),
                };
                match ret {
                    Ok(val) => {
                        value.insert(field_name, Value::Number(val.into()));
                    }
                    Err(_) => set_parsing_error(&mut parse_error, &field),
                };
            }
            DataType::Float64 | DataType::Float32 | DataType::Float16 => {
                let ret = match val {
                    Value::Number(_) => {
                        continue;
                    }
                    Value::String(v) => v.parse::<f64>().map_err(|e| e.to_string()),
                    Value::Bool(v) => Ok(if *v { 1.0 } else { 0.0 }),
                    _ => Err("".to_string()),
                };
                match ret {
                    Ok(val) => {
                        value.insert(
                            field_name,
                            Value::Number(serde_json::Number::from_f64(val).unwrap()),
                        );
                    }
                    Err(_) => set_parsing_error(&mut parse_error, &field),
                };
            }
            DataType::Boolean => {
                let ret = match val {
                    Value::Bool(_) => {
                        continue;
                    }
                    Value::Number(v) => Ok(v.as_f64().unwrap_or(0.0) > 0.0),
                    Value::String(v) => v.parse::<bool>().map_err(|e| e.to_string()),
                    _ => Err("".to_string()),
                };
                match ret {
                    Ok(val) => {
                        value.insert(field_name, Value::Bool(val));
                    }
                    Err(_) => set_parsing_error(&mut parse_error, &field),
                };
            }
            _ => set_parsing_error(&mut parse_error, &field),
        };
    }
    if !parse_error.is_empty() {
        Err(anyhow::Error::msg(parse_error))
    } else {
        Ok(())
    }
}

fn set_parsing_error(parse_error: &mut String, field: &Field) {
    parse_error.push_str(&format!(
        "Failed to cast {} to type {} ",
        field.name(),
        field.data_type()
    ));
}

/// Write each stream's prepared records, returning whether any stream was
/// skipped because it started deleting after admission.
///
/// A skip loses those records silently, so the flag is the only way a caller
/// that must not acknowledge lost data can tell it from a clean write.
#[allow(clippy::too_many_arguments)]
async fn write_logs_by_stream(
    thread_id: usize,
    org_id: &str,
    user_email: &str,
    time_stats: (i64, &Instant), // started_at
    usage_type: UsageType,
    status: &mut IngestionStatus,
    json_data_by_stream: HashMap<String, IngestJsonData>,
    byte_size_by_stream: HashMap<String, usize>,
    derived_streams: HashSet<String>,
    mut columnar: Option<columnar::JsonColumnar>,
    mut response_order: Option<&mut BulkResponseOrder>,
) -> Result<bool> {
    let mut stream_skipped = false;
    for (stream_name, (json_data, fn_num)) in json_data_by_stream {
        // check if we are allowed to ingest
        if db::compact::retention::is_deleting_stream(org_id, StreamType::Logs, &stream_name, None)
        {
            log::warn!("stream [{org_id}/{stream_name}] is being deleted");
            stream_skipped = true;
            let columnar = columnar.take_if(|c| c.stream_name() == stream_name);
            reject_stream_rows(
                &stream_name,
                &json_data,
                columnar,
                status,
                bulk::STREAM_BEING_DELETED,
                "stream is being deleted",
                response_order.as_deref_mut(),
            );
            continue;
        }
        // before the new-stream hooks, so a stream that cannot be stored is never announced
        if let Err(e) = schema::check_stream_key_len(org_id, StreamType::Logs, &stream_name) {
            let columnar = columnar.take_if(|c| c.stream_name() == stream_name);
            reject_stream_rows(
                &stream_name,
                &json_data,
                columnar,
                status,
                bulk::STREAM_NAME_TOO_LONG,
                &e.to_string(),
                response_order.as_deref_mut(),
            );
            continue;
        }

        if crate::ingestion::checks_for_new_stream(org_id)
            && !infra::schema::exists(org_id, StreamType::Logs, &stream_name).await
        {
            // for cloud, we want to sent event when user creates a new stream
            #[cfg(feature = "cloud")]
            if get_stream(org_id, &stream_name, StreamType::Logs)
                .await
                .is_none()
            {
                let org = match super::organization::get_org(org_id).await {
                    None => {
                        return Err(Error::Message(format!(
                            "org with id {org_id} not found in db"
                        )));
                    }
                    Some(org) => org,
                };

                super::self_reporting::cloud_events::enqueue_cloud_event(
                    super::self_reporting::cloud_events::CloudEvent {
                        org_id: org.identifier.clone(),
                        org_name: org.name.clone(),
                        org_type: org.org_type.clone(),
                        user: Some(user_email.to_string()),
                        event: super::self_reporting::cloud_events::EventType::StreamCreated,
                        subscription_type: None,
                        stream_name: Some(stream_name.clone()),
                    },
                )
                .await;
            }
            super::onboarding::on_user_stream_created(org_id, StreamType::Logs, &stream_name);
        }

        // write json data by stream
        let mut req_stats = write_logs(
            thread_id,
            org_id,
            &stream_name,
            status,
            json_data,
            columnar.take_if(|c| c.stream_name() == stream_name),
            WriteLogsContext {
                is_derived: derived_streams.contains(&stream_name),
                response_order: response_order.as_deref_mut(),
            },
        )
        .await?;

        let time_took = time_stats.1.elapsed().as_secs_f64();
        req_stats.response_time = time_took * 1000.0;
        req_stats.user_email = if user_email.is_empty() {
            None
        } else {
            Some(user_email.to_string())
        };

        req_stats.dropped_records = match status {
            IngestionStatus::Record(s) => s.failed.into(),
            IngestionStatus::Bulk(s) => {
                if s.errors {
                    s.items
                        .iter()
                        .map(|i| {
                            i.values()
                                .map(|res| if res.error.is_some() { 1 } else { 0 })
                                .sum::<i64>()
                        })
                        .sum()
                } else {
                    0
                }
            }
        };

        if let Some(fns_length) = fn_num {
            // the issue here is req_stats.size calculates size after flattening and
            // adding _timestamp col etc ; which inflates the size compared to the actual
            // data sent by user. So when reporting we check if the calling function has provided us
            // an "actual" size of the input, and is so use that instead of the req_stats
            if let Some(size) = byte_size_by_stream.get(&stream_name) {
                // req_stats already divides the size in mb
                req_stats.size = *size as f64 / SIZE_IN_MB;
            }
            usage_reporting::report_request_usage_stats(
                req_stats,
                org_id,
                &stream_name,
                StreamType::Logs,
                usage_type,
                fns_length as u16,
                time_stats.0,
            )
            .await;
        }
    }
    Ok(stream_skipped)
}

/// Fails every row of a stream the write refuses, in the shape the caller's response reports.
fn reject_stream_rows(
    stream_name: &str,
    json_data: &[(i64, Map<String, Value>)],
    columnar: Option<columnar::JsonColumnar>,
    status: &mut IngestionStatus,
    err_type: &str,
    reason: &str,
    response_order: Option<&mut BulkResponseOrder>,
) {
    match status {
        IngestionStatus::Record(status) => {
            let rows = json_data.len() + columnar.map_or(0, |c| c.rows());
            status.failed += rows as u32;
            status.error = reason.to_string();
        }
        IngestionStatus::Bulk(bulk_res) => {
            let positions: Vec<usize> = response_order
                .map(|order| {
                    order
                        .accepted
                        .drain(..)
                        .chain(order.columnar.drain(..))
                        .collect()
                })
                .unwrap_or_default();
            let doc_ids = json_data
                .iter()
                .map(|(_, record)| record.get("_id").and_then(Value::as_str).map(String::from))
                .chain(columnar.into_iter().flat_map(|mut c| c.take_bulk_ids()));
            for (doc_id, position) in doc_ids.zip(bulk::padded_positions(positions)) {
                bulk_res.errors = true;
                if let Some(item) = bulk::add_record_status(
                    stream_name.to_string(),
                    doc_id,
                    String::new(),
                    None,
                    bulk_res,
                    Some(err_type.to_string()),
                    Some(reason.to_string()),
                ) {
                    item.request_position = position;
                }
            }
        }
    }
}

async fn write_logs(
    thread_id: usize,
    org_id: &str,
    stream_name: &str,
    status: &mut IngestionStatus,
    mut json_data: Vec<(i64, Map<String, Value>)>,
    mut columnar: Option<columnar::JsonColumnar>,
    context: WriteLogsContext<'_>,
) -> Result<RequestStats> {
    let WriteLogsContext {
        is_derived,
        mut response_order,
    } = context;
    let cfg = get_config();
    let log_ingest_errors = ingestion_log_enabled().await;
    // get schema and stream settings
    let mut stream_schema_map: HashMap<String, SchemaCache> = HashMap::new();
    let stream_schema = stream_schema_exists(
        org_id,
        stream_name,
        StreamType::Logs,
        &mut stream_schema_map,
    )
    .await;

    let schema = match stream_schema_map.get(stream_name) {
        Some(schema) => schema.schema().clone(),
        None => {
            return Err(Error::IngestionError(format!(
                "Schema not found for stream: {stream_name}"
            )));
        }
    };
    let stream_settings = infra::schema::unwrap_stream_settings(&schema).unwrap_or_default();
    let has_uds = !stream_settings.defined_schema_fields.is_empty();

    let mut partition_keys: Vec<StreamPartition> = vec![];
    let partition_time_level = get_partition_time_level(StreamType::Logs);
    if stream_schema.has_partition_keys {
        partition_keys = stream_settings.partition_keys;
    }

    if config::get_config().db_monitoring.enabled
        && crate::db_monitoring::server_vantage::is_dbm_server_stream(stream_name)
        && crate::db_monitoring::server_vantage::batch_has_dbm_records(
            json_data.iter().map(|(_, record)| record),
        )
    {
        crate::db_monitoring::server_vantage::ensure_server_stream_index_field(org_id, stream_name)
            .await;
    }

    let mut request_alerts = RequestAlerts::load(org_id, stream_name, columnar.as_mut()).await;

    // start check for schema
    let resolved = resolve_batch_schema(
        org_id,
        stream_name,
        StreamType::Logs,
        &mut stream_schema_map,
        &json_data,
        is_derived,
        has_uds,
    )
    .await;
    let (mut schema_evolution, mut infer_schema) = match resolved {
        // the JSON routes answer from `status`, so count the refused rows before the error
        Err(e) if e.is_columns_limit_exceeded() => {
            reject_stream_rows(
                stream_name,
                &json_data,
                columnar,
                status,
                SCHEMA_CONFORMANCE_FAILED,
                &e.to_string(),
                response_order,
            );
            return Err(e);
        }
        resolved => resolved?,
    };
    // the check that turned the UDS on projected the schema, which would drop unpacked columns
    if let Some(fields) = newly_enabled_uds_fields(
        StreamType::Logs,
        has_uds,
        stream_schema_map.get(stream_name),
    ) {
        repack_records(json_data.iter_mut().map(|(_, record)| record), &fields);
        (schema_evolution, infer_schema) = resolve_batch_schema(
            org_id,
            stream_name,
            StreamType::Logs,
            &mut stream_schema_map,
            &json_data,
            is_derived,
            true,
        )
        .await?;
    }

    // get schema
    let latest_schema = stream_schema_map
        .get(stream_name)
        .unwrap()
        .schema()
        .as_ref()
        .clone()
        .with_metadata(HashMap::new());
    let schema_key = latest_schema.hash_key();
    // use latest schema as schema key
    // use inferred schema as record schema
    let rec_schema = match infer_schema {
        // use latest_schema's datetype for record schema
        Some(schema) => Arc::new(schema.cloned_from(&latest_schema)),
        None => Arc::new(latest_schema),
    };

    let mut write_buf: HashMap<String, SchemaRecords> = HashMap::new();
    let mut partition_memo = PartitionMemo::new(&partition_keys, partition_time_level);

    for (timestamp, mut record_val) in json_data {
        let response_position = response_order
            .as_mut()
            .and_then(|order| order.accepted.pop_front());
        let doc_id = record_val
            .get("_id")
            .and_then(Value::as_str)
            .map(String::from);

        // validate record
        if let Some(delta) = schema_evolution.types_delta.as_ref() {
            let ret_val = if !schema_evolution.is_schema_changed {
                cast_to_type(&mut record_val, delta.to_owned())
            } else {
                let local_delta = delta
                    .iter()
                    .filter_map(|x| {
                        if x.metadata().contains_key("zo_cast") {
                            Some(x.to_owned())
                        } else {
                            None
                        }
                    })
                    .collect::<Vec<_>>();
                if !local_delta.is_empty() {
                    cast_to_type(&mut record_val, local_delta)
                } else {
                    Ok(())
                }
            };
            if let Err(e) = ret_val {
                // update status(fail)
                match status {
                    IngestionStatus::Record(status) => {
                        status.failed += 1;
                        status.error = e.to_string();
                        metrics::INGEST_ERRORS
                            .with_label_values(&[
                                org_id,
                                StreamType::Logs.as_str(),
                                stream_name,
                                SCHEMA_CONFORMANCE_FAILED,
                            ])
                            .inc();
                        log_failed_record(log_ingest_errors, &record_val, &e.to_string());
                    }
                    IngestionStatus::Bulk(bulk_res) => {
                        bulk_res.errors = true;
                        metrics::INGEST_ERRORS
                            .with_label_values(&[
                                org_id,
                                StreamType::Logs.as_str(),
                                stream_name,
                                SCHEMA_CONFORMANCE_FAILED,
                            ])
                            .inc();
                        log_failed_record(log_ingest_errors, &record_val, &e.to_string());
                        if let Some(item) = bulk::add_record_status(
                            stream_name.to_string(),
                            doc_id,
                            "".to_string(),
                            Some(Value::Object(record_val.clone())),
                            bulk_res,
                            Some(bulk::SCHEMA_CONFORMANCE_FAILED.to_string()),
                            Some(e.to_string()),
                        ) {
                            item.request_position = response_position;
                        }
                    }
                }
                continue;
            }
        }

        request_alerts.evaluate(&record_val).await;

        let hour_buf =
            partition_memo.buffer(timestamp, &record_val, &schema_key, &mut write_buf, || {
                SchemaRecords {
                    schema_key: schema_key.clone(),
                    schema: rec_schema.clone(),
                    records: vec![],
                    records_size: 0,
                }
            });
        let record_val = Value::Object(record_val);
        hour_buf.records_size += estimate_json_bytes(&record_val);
        hour_buf.records.push(Arc::new(record_val));

        // update status(success)
        match status {
            IngestionStatus::Record(status) => {
                status.successful += 1;
            }
            IngestionStatus::Bulk(bulk_res) => {
                if !cfg.common.bulk_api_response_errors_only {
                    bulk_res.items.push(bulk::success_item(
                        "index".to_string(),
                        stream_name,
                        doc_id.unwrap_or_default(),
                        response_position,
                    ));
                }
            }
        }
    }

    // The rows are collected before the await: a borrowing iterator held across it makes the
    // future's Send bound unprovable (rust-lang/rust#100013).
    let rows = request_alerts.written_rows(
        write_buf
            .values()
            .flat_map(|buf| buf.records.iter().map(|record| &**record)),
    );
    request_alerts
        .evaluate_written(org_id, stream_name, rows)
        .await;
    let mut entries = schema_records_to_entries(org_id, stream_name, write_buf);
    if let Some(columnar) = columnar {
        entries.extend(columnar_entries(org_id, status, columnar, response_order)?);
    }
    let writer =
        ingester::get_writer(thread_id, org_id, StreamType::Logs.as_str(), stream_name).await;
    let req_stats = if acks_after_flush(stream_name) {
        write_entries_synced(&writer, &[stream_name], entries).await?
    } else {
        write_entries(
            &writer,
            &[stream_name],
            entries,
            !cfg.common.wal_fsync_disabled,
        )
        .await?
    };

    request_alerts.spawn();

    Ok(req_stats)
}

/// Writers of these streams save progress in the DB on the ack, so the WAL bytes must reach the
/// OS first and skip the write queue: a kill after the ack must not lose them.
fn acks_after_flush(stream_name: &str) -> bool {
    stream_name == config::meta::self_reporting::ai_chat::AI_CHAT_EVENTS_STREAM
        || config::meta::ai_factory::is_ai_factory_stream(stream_name)
}

fn columnar_entries(
    org_id: &str,
    status: &mut IngestionStatus,
    mut columnar: columnar::JsonColumnar,
    response_order: Option<&mut BulkResponseOrder>,
) -> Result<Vec<ingester::Entry>> {
    match status {
        IngestionStatus::Record(status) => status.successful += columnar.rows() as u32,
        IngestionStatus::Bulk(bulk_res) => {
            let positions = response_order
                .map(|order| std::mem::take(&mut order.columnar))
                .unwrap_or_default();
            let rows = columnar
                .take_bulk_ids()
                .into_iter()
                .zip(bulk::padded_positions(positions));
            bulk::add_success_items(columnar.stream_name(), rows, bulk_res);
        }
    }
    columnar.into_entries(org_id)
}

/// The stream's live realtime alerts; a protected stream has none, whatever was saved.
async fn stream_alerts(org_id: &str, stream_name: &str) -> Vec<Arc<Alert>> {
    if config::meta::self_reporting::protected_streams::is_read_protected_stream(stream_name) {
        return Vec::new();
    }
    let mut stream_alerts_map = HashMap::new();
    crate::ingestion::get_stream_alerts(
        &[StreamParams::new(org_id, stream_name, StreamType::Logs)],
        &mut stream_alerts_map,
    )
    .await;
    stream_alerts_map.into_values().next().unwrap_or_default()
}

async fn ingestion_log_enabled() -> bool {
    if !get_config().common.ingestion_log_enabled {
        return false;
    }
    // the logging will be enabled through meta only
    db::organization::read_org_setting(META_ORG_ID, |s| s.toggle_ingestion_logs)
        .await
        .unwrap_or(false)
}

pub fn handle_timestamp_for_value(
    value: &mut Value,
    min_ts: i64,
    max_ts: i64,
) -> Result<i64, anyhow::Error> {
    let local_val = value
        .as_object_mut()
        .ok_or_else(|| anyhow::Error::msg("Value is not an object"))?;
    handle_timestamp_for_map(local_val, min_ts, max_ts)
}

fn handle_timestamp_for_map(
    val: &mut Map<String, Value>,
    min_ts: i64,
    max_ts: i64,
) -> Result<i64, anyhow::Error> {
    let parsed = val
        .get(TIMESTAMP_COL_NAME)
        .filter(|v| !v.is_null())
        .map(parse_timestamp_micro_from_value);
    let (timestamp, rewrite) = resolve_timestamp(parsed, min_ts, max_ts)?;
    if rewrite {
        val.insert(
            TIMESTAMP_COL_NAME.to_string(),
            Value::Number(timestamp.into()),
        );
    }
    Ok(timestamp)
}

/// A record's timestamp from its parsed non-null `_timestamp`, and whether it must be rewritten.
fn resolve_timestamp(
    parsed: Option<Result<(i64, bool), anyhow::Error>>,
    min_ts: i64,
    max_ts: i64,
) -> Result<(i64, bool), anyhow::Error> {
    let (timestamp, has_valid_timestamp) = match parsed {
        Some(Ok(t)) => t,
        Some(Err(_)) => return Err(anyhow::Error::msg("Can't parse timestamp")),
        None => (0, false),
    };
    // check ingestion time
    if timestamp > 0 && timestamp < min_ts {
        return Err(get_upto_discard_error());
    }
    if timestamp > max_ts {
        return Err(get_future_discard_error());
    }
    if has_valid_timestamp {
        return Ok((timestamp, false));
    }
    let timestamp = if timestamp > 0 {
        timestamp
    } else {
        Utc::now().timestamp_micros()
    };
    Ok((timestamp, true))
}

fn log_failed_record<T: std::fmt::Debug>(enabled: bool, record: &T, error: &str) {
    if !enabled {
        return;
    }
    log::warn!("failed to process record with error {error} : {record:?} ");
}

#[cfg(test)]
mod tests {
    use config::utils::json::json;

    use super::*;

    #[cfg(feature = "enterprise")]
    async fn protected_request(stream: &str, alerts: Vec<Arc<Alert>>) -> RequestAlerts {
        let mut request = RequestAlerts::new("sdr_logs", alerts);
        request.redaction = output_redaction("sdr_logs", StreamType::Logs, stream).await;
        request
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn protected_stream_alert_row_is_redacted() {
        use config::meta::alerts::Operator;

        use crate::ingestion::sdr_outputs::{protect_test_stream, test_realtime_alert};

        protect_test_stream("sdr_logs", StreamType::Logs, "rows").await;
        let alert = test_realtime_alert(
            StreamType::Logs,
            "rows",
            "level",
            Operator::EqualTo,
            "error",
        );
        let mut request = protected_request("rows", vec![alert]).await;
        let record = json!({
            "level": "error",
            "email": "login alice@corp.com",
            "card": "4111-2222",
            "secret": "SECRET7",
            "_original": "{\"email\":\"alice@corp.com\"}",
            "_all_values": "alice@corp.com",
        });

        request.evaluate(record.as_object().unwrap()).await;
        assert!(request.triggers.is_empty());
        let rows = request.written_rows([record].iter());
        request.evaluate_written("sdr_logs", "rows", rows).await;

        assert_eq!(request.triggers.len(), 1);
        let row = &request.triggers[0].1[0];
        assert_eq!(row["email"], "login [REDACTED]");
        assert!(row["card"].as_str().unwrap().starts_with("[REDACTED:"));
        assert!(!row.contains_key("secret"));
        assert!(!row.contains_key(config::ORIGINAL_DATA_COL_NAME));
        assert!(!row.contains_key(config::ALL_VALUES_COL_NAME));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn condition_on_protected_field_sees_redacted_value() {
        use config::meta::alerts::Operator;

        use crate::ingestion::sdr_outputs::{protect_test_stream, test_realtime_alert};

        protect_test_stream("sdr_logs", StreamType::Logs, "oracle").await;
        let probe = test_realtime_alert(
            StreamType::Logs,
            "oracle",
            "email",
            Operator::Contains,
            "@corp",
        );
        let redacted = test_realtime_alert(
            StreamType::Logs,
            "oracle",
            "email",
            Operator::EqualTo,
            "[REDACTED]",
        );
        let mut request = protected_request("oracle", vec![probe, redacted.clone()]).await;
        let record = json!({"email": "alice@corp.com"});

        let rows = request.written_rows([record].iter());
        request.evaluate_written("sdr_logs", "oracle", rows).await;

        let fired: Vec<&str> = request
            .triggers
            .iter()
            .map(|(alert, ..)| alert.name.as_str())
            .collect();
        assert_eq!(fired, [redacted.name.as_str()]);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn unavailable_redaction_fires_nothing() {
        use config::meta::alerts::Operator;

        use crate::ingestion::sdr_outputs::{break_test_stream, test_realtime_alert};

        break_test_stream("sdr_logs", StreamType::Logs, "broken").await;
        let alert = test_realtime_alert(
            StreamType::Logs,
            "broken",
            "level",
            Operator::EqualTo,
            "error",
        );
        let mut request = protected_request("broken", vec![alert]).await;
        assert!(matches!(request.redaction, OutputRedaction::Unavailable(_)));
        let record = json!({"level": "error", "email": "alice@corp.com"});

        request.evaluate(record.as_object().unwrap()).await;
        let rows = request.written_rows([record].iter());
        request.evaluate_written("sdr_logs", "broken", rows).await;

        assert!(request.triggers.is_empty());
    }

    #[test]
    fn rollup_and_chat_event_writes_ack_only_after_the_wal_flush() {
        assert!(acks_after_flush("_o2_ai_chat_events"));
        assert!(acks_after_flush("_o2_ai_factory_rack"));
        assert!(acks_after_flush("_o2_ai_factory_workload_1h"));
        assert!(!acks_after_flush("default"));
    }

    #[test]
    fn destination_keeping_originals_gets_an_id_even_without_one() {
        let settings = DestinationSettings {
            org_id: "sdr_logs",
            stream_name: "copy",
            dbm: false,
            uds_fields: None,
            need_original: true,
        };
        let record = || json!({"level": "error"}).as_object().unwrap().clone();

        let without = settings.apply(record(), None, None);
        assert!(without.contains_key(config::ID_COL_NAME));
        assert!(!without.contains_key(config::ORIGINAL_DATA_COL_NAME));

        let with = settings.apply(record(), Some(Cow::Borrowed("{\"level\":\"error\"}")), None);
        assert!(with.contains_key(config::ID_COL_NAME));
        assert_eq!(
            with[config::ORIGINAL_DATA_COL_NAME],
            json!("{\"level\":\"error\"}")
        );

        let plain = DestinationSettings {
            need_original: false,
            ..settings
        };
        let untouched = plain.apply(record(), Some(Cow::Borrowed("raw")), None);
        assert_eq!(untouched, record());
    }

    #[test]
    fn protected_event_name_is_not_restored_from_the_raw_input() {
        let raw = || Some(json!("db.server.query_sample"));
        let unprotected = OutputRedaction::Unprotected.restored_event_name(raw());
        assert_eq!(unprotected, raw());

        let other = OutputRedaction::Protected(vec!["email".to_string()]);
        assert_eq!(other.restored_event_name(raw()), raw());
        let protected = OutputRedaction::Protected(vec![O2_EVENT_NAME.to_string()]);
        assert_eq!(protected.restored_event_name(raw()), None);
        let unknown = OutputRedaction::Unavailable("down".to_string());
        assert_eq!(unknown.restored_event_name(raw()), None);
    }

    #[test]
    fn test_reject_stream_rows_fails_every_row() {
        let rows: Vec<(i64, Map<String, Value>)> = vec![
            (0, json!({"_id": "a"}).as_object().unwrap().clone()),
            (0, json!({"message": "b"}).as_object().unwrap().clone()),
        ];

        let mut record = IngestionStatus::Record(ingestion_common::RecordStatus::default());
        reject_stream_rows(
            "s",
            &rows,
            None,
            &mut record,
            bulk::STREAM_NAME_TOO_LONG,
            "too long",
            None,
        );
        let IngestionStatus::Record(status) = record else {
            unreachable!()
        };
        assert_eq!((status.successful, status.failed), (0, 2));
        assert_eq!(status.error, "too long");

        let mut bulk = IngestionStatus::Bulk(ingestion_common::BulkResponse {
            took: 0,
            errors: false,
            items: vec![],
        });
        reject_stream_rows(
            "s",
            &rows,
            None,
            &mut bulk,
            bulk::STREAM_NAME_TOO_LONG,
            "too long",
            None,
        );
        let IngestionStatus::Bulk(bulk) = bulk else {
            unreachable!()
        };
        assert!(bulk.errors);
        let ids: Vec<&str> = bulk
            .items
            .iter()
            .map(|item| item["index"]._id.as_str())
            .collect();
        assert_eq!(ids, ["a", ""]);
        let error = bulk.items[0]["index"].error.as_ref().unwrap();
        assert_eq!(error.err_type, bulk::STREAM_NAME_TOO_LONG);
        assert_eq!(error.reason, "too long");
    }

    #[tokio::test]
    async fn test_rows_of_a_deleting_stream_count_as_failed() {
        let (org_id, stream) = ("deleting_org", "deleting_stream");
        let key = infra::cache::deleting_streams::key(org_id, StreamType::Logs, stream, None);
        infra::cache::deleting_streams::insert(key.clone(), 0);
        let rows = vec![(0, Map::new()), (0, Map::new())];
        let mut status = IngestionStatus::Record(ingestion_common::RecordStatus::default());
        let skipped = write_logs_by_stream(
            0,
            org_id,
            "",
            (0, &Instant::now()),
            UsageType::Json,
            &mut status,
            HashMap::from([(stream.to_string(), (rows, None))]),
            HashMap::new(),
            HashSet::new(),
            None,
            None,
        )
        .await
        .unwrap();
        infra::cache::deleting_streams::remove(&key);
        assert!(skipped);
        let IngestionStatus::Record(status) = status else {
            unreachable!()
        };
        assert_eq!((status.successful, status.failed), (0, 2));
        assert_eq!(status.error, "stream is being deleted");

        infra::cache::deleting_streams::insert(key.clone(), 0);
        let rows = vec![(0, Map::new())];
        let mut status = IngestionStatus::Bulk(ingestion_common::BulkResponse {
            took: 0,
            errors: false,
            items: vec![],
        });
        let skipped = write_logs_by_stream(
            0,
            org_id,
            "",
            (0, &Instant::now()),
            UsageType::Bulk,
            &mut status,
            HashMap::from([(stream.to_string(), (rows, None))]),
            HashMap::new(),
            HashSet::new(),
            None,
            None,
        )
        .await
        .unwrap();
        infra::cache::deleting_streams::remove(&key);
        assert!(skipped);
        let IngestionStatus::Bulk(bulk) = status else {
            unreachable!()
        };
        let error = bulk.items[0]["index"].error.as_ref().unwrap();
        assert_eq!(error.err_type, bulk::STREAM_BEING_DELETED);
    }

    #[test]
    fn test_bulk_columnar_positions_follow_response_mode() {
        let schema =
            arrow_schema::Schema::new(vec![Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false)]);
        let mut columnar =
            columnar::JsonColumnar::for_schema("s", &schema, 0, (0, i64::MAX), false).unwrap();
        assert!(columnar.parse_bulk_line(b"{}", None));
        let mut order = BulkResponseOrder {
            columnar: vec![2],
            ..Default::default()
        };
        let mut status = IngestionStatus::Bulk(ingestion_common::BulkResponse {
            took: 0,
            errors: false,
            items: vec![],
        });
        let entries = columnar_entries("o", &mut status, columnar, Some(&mut order)).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(entries[0].data.is_empty());
        assert_eq!(entries[0].batch.as_ref().unwrap().num_rows(), 1);
        let IngestionStatus::Bulk(response) = status else {
            unreachable!()
        };
        assert!(order.columnar.is_empty());
        if get_config().common.bulk_api_response_errors_only {
            assert!(response.items.is_empty());
        } else {
            assert_eq!(response.items.len(), 1);
            assert_eq!(response.items[0]["index"].request_position, Some(2));
        }
    }

    #[test]
    fn test_bulk_rejected_mixed_rows_keep_request_positions() {
        let schema = arrow_schema::Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("_id", DataType::Utf8, true),
            Field::new("message", DataType::Utf8, true),
        ]);
        let mut columnar =
            columnar::JsonColumnar::for_schema("s", &schema, 0, (0, i64::MAX), false).unwrap();
        let mut rows = Vec::new();
        let mut order = BulkResponseOrder::default();
        for (position, id) in ["a", "b", "c", "d", "e"].into_iter().enumerate() {
            let record = if position % 2 == 0 {
                json!({"message": "known"})
            } else {
                json!({"message": "new", "new_field": true})
            };
            if columnar.parse_bulk_line(record.to_string().as_bytes(), Some(id)) {
                order.columnar.push(position);
            } else {
                order.accepted.push_back(position);
                rows.push((0, json!({"_id": id}).as_object().unwrap().clone()));
            }
        }
        assert_eq!(columnar.rows(), 3);
        let mut status = IngestionStatus::Bulk(ingestion_common::BulkResponse {
            took: 0,
            errors: false,
            items: vec![],
        });
        reject_stream_rows(
            "s",
            &rows,
            Some(columnar),
            &mut status,
            bulk::STREAM_NAME_TOO_LONG,
            "too long",
            Some(&mut order),
        );
        let IngestionStatus::Bulk(mut response) = status else {
            unreachable!()
        };
        bulk::restore_response_order(&mut response.items);
        let ids: Vec<&str> = response
            .items
            .iter()
            .map(|item| item["index"]._id.as_str())
            .collect();
        assert_eq!(ids, ["a", "b", "c", "d", "e"]);
        assert!(
            response
                .items
                .iter()
                .all(|item| item["index"].error.is_some())
        );
    }

    #[test]
    fn test_set_parsing_error() {
        let mut parse_error = String::new();
        set_parsing_error(&mut parse_error, &Field::new("test", DataType::Utf8, true));
        assert!(!parse_error.is_empty());
    }

    #[test]
    fn test_cast_to_type() {
        let mut local_val = Map::new();
        local_val.insert("test".to_string(), Value::from("test13212"));
        let delta = vec![Field::new("test", DataType::Utf8, true)];
        let ret_val = cast_to_type(&mut local_val, delta);
        assert!(ret_val.is_ok());
    }

    #[test]
    fn test_cast_to_type_utf8view_casts_to_string() {
        let mut local_val = Map::new();
        local_val.insert("test".to_string(), Value::from(42));
        let delta = vec![Field::new("test", DataType::Utf8View, true)];
        assert!(cast_to_type(&mut local_val, delta).is_ok());
        assert_eq!(local_val.get("test"), Some(&Value::from("42")));
    }

    #[test]
    fn test_parse_bulk_index_index_action() {
        let v = json!({"index": {"_index": "my-stream", "_id": "doc1"}});
        let (action, index, doc_id) = parse_bulk_index(&v).unwrap().unwrap();
        assert_eq!(action, "index");
        assert_eq!(index, "my-stream");
        assert_eq!(doc_id, Some("doc1"));
    }

    #[test]
    fn test_parse_bulk_index_create_action_no_doc_id() {
        let v = json!({"create": {"_index": "my-stream"}});
        let (action, index, doc_id) = parse_bulk_index(&v).unwrap().unwrap();
        assert_eq!(action, "create");
        assert_eq!(index, "my-stream");
        assert!(doc_id.is_none());
    }

    #[test]
    fn test_parse_bulk_index_no_known_action_returns_none() {
        let v = json!({"delete": {"_index": "my-stream"}});
        let result = parse_bulk_index(&v);
        assert!(result.is_none());
    }

    #[test]
    fn test_parse_bulk_index_malformed_action_is_an_error() {
        for (v, expected) in [
            (
                json!({"index": {"_id": "doc1"}}),
                ("index", Some("doc1"), "action metadata must name an _index"),
            ),
            (
                json!({"create": {"_index": 5}}),
                ("create", None, "action metadata must name an _index"),
            ),
            (
                json!({"update": "my-stream"}),
                ("update", None, "action metadata must be a JSON object"),
            ),
        ] {
            assert_eq!(parse_bulk_index(&v), Some(Err(expected)), "{v}");
        }
    }

    #[test]
    fn test_handle_timestamp_for_value_valid_in_range() {
        // 2024-01-15 in microseconds
        let ts = 1_705_276_800_000_000i64;
        let mut val = json!({TIMESTAMP_COL_NAME: ts});
        let result = handle_timestamp_for_value(&mut val, 0, i64::MAX);
        assert!(result.is_ok());
        assert_eq!(result.unwrap(), ts);
    }

    #[test]
    fn test_handle_timestamp_for_value_too_old() {
        let min_ts = 1_705_276_800_000_000i64;
        let old_ts = 1_000_000_000_000_000i64;
        let mut val = json!({TIMESTAMP_COL_NAME: old_ts});
        let result = handle_timestamp_for_value(&mut val, min_ts, i64::MAX);
        assert!(result.is_err());
    }

    #[test]
    fn test_handle_timestamp_for_value_too_future() {
        let max_ts = 1_705_276_800_000_000i64;
        let future_ts = 2_000_000_000_000_000i64;
        let mut val = json!({TIMESTAMP_COL_NAME: future_ts});
        let result = handle_timestamp_for_value(&mut val, 0, max_ts);
        assert!(result.is_err());
    }

    #[test]
    fn test_handle_timestamp_for_value_not_object() {
        let mut val = json!("not an object");
        let result = handle_timestamp_for_value(&mut val, 0, i64::MAX);
        assert!(result.is_err());
    }

    #[test]
    fn test_handle_timestamp_for_value_null_timestamp_uses_now() {
        let mut val = json!({TIMESTAMP_COL_NAME: null});
        let before = chrono::Utc::now().timestamp_micros();
        let result = handle_timestamp_for_value(&mut val, 0, i64::MAX);
        let after = chrono::Utc::now().timestamp_micros();
        assert!(result.is_ok());
        let ts = result.unwrap();
        assert!(ts >= before && ts <= after);
    }

    #[test]
    fn test_handle_timestamp_for_value_missing_field_uses_now() {
        let mut val = json!({"message": "hello"});
        let before = chrono::Utc::now().timestamp_micros();
        let result = handle_timestamp_for_value(&mut val, 0, i64::MAX);
        let after = chrono::Utc::now().timestamp_micros();
        assert!(result.is_ok());
        let ts = result.unwrap();
        assert!(ts >= before && ts <= after);
        // field should be inserted
        assert!(val.get(TIMESTAMP_COL_NAME).is_some());
    }
}
