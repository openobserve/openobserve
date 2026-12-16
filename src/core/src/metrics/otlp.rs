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
    borrow::{Borrow, Cow},
    collections::{HashMap, HashSet},
};

use axum::{http, response::Response as HttpResponse};
use bytes::Bytes;
use chrono::Utc;
use config::{
    TIMESTAMP_COL_NAME,
    meta::{
        alerts::alert,
        otlp::OtlpRequestType,
        promql::{METRICS_HASH_EXCLUDED_LABELS, *},
        self_reporting::usage::UsageType,
        stream::{StreamParams, StreamPartition, StreamType},
    },
    utils::{
        flatten::{self, format_label_name, format_label_name_cow},
        json,
        schema::format_stream_name,
    },
};
use db::{self, alerts::alert::cache_stream_key};
use infra::schema::SchemaCache;
use ingestion_common::IngestUser;
use opentelemetry::trace::{SpanId, TraceId};
use opentelemetry_proto::tonic::{
    collector::metrics::v1::{
        ExportMetricsPartialSuccess, ExportMetricsServiceRequest, ExportMetricsServiceResponse,
    },
    common::v1::{KeyValue, any_value::Value as AnyValueKind},
    metrics::v1::{metric::Data, *},
};
use prost::Message;
use schema::stream_schema_exists;

use super::{
    columnar::{self, ColumnarStream},
    ingest::{self, PipelineFailure, PipelineInputs, RecordsByStream},
    native_histogram,
};
use crate::{
    common::meta::{
        otlp::{otlp_error_response, otlp_export_response, otlp_rejection_response},
        stream::SchemaRecords,
    },
    ingestion::{
        check_ingestion_allowed,
        grpc::{get_exemplar_val, get_metric_val, get_val},
    },
    pipeline::batch_execution::ExecutablePipeline,
};

/// Every stored gauge or sum row's `flag`, a marker's too, so a marker keeps its series' labels.
const STORED_NUMBER_POINT_FLAG: &str = "DATA_POINT_FLAGS_DO_NOT_USE";

/// A number point's labels, rebuilt per point on top of its metric's base labels.
struct PointLabels {
    /// Slots past `len` are spare; their strings keep their capacity for the next point.
    labels: Vec<(String, String)>,
    len: usize,
    index: HashMap<String, usize>,
    /// Set when a point's label replaced a base label, which the next point must restore.
    base_overwritten: bool,
}

impl PointLabels {
    fn from_base(base_labels: &[(String, String)]) -> Self {
        Self {
            labels: base_labels.to_vec(),
            len: base_labels.len(),
            index: HashMap::new(),
            base_overwritten: false,
        }
    }

    fn reset(&mut self, base_labels: &[(String, String)]) {
        if self.base_overwritten {
            for (slot, (name, value)) in self.labels.iter_mut().zip(base_labels) {
                fill(slot, name, value);
            }
            self.base_overwritten = false;
        }
        self.len = base_labels.len();
        self.index.clear();
    }

    fn push(&mut self, base_len: usize, name: &str, value: &str) {
        match columnar::find_label(&self.labels[..self.len], &mut self.index, name) {
            Some(idx) => {
                let slot = &mut self.labels[idx];
                slot.1.clear();
                slot.1.push_str(value);
                self.base_overwritten |= idx < base_len;
            }
            None => {
                if !self.index.is_empty() || self.len >= columnar::LABEL_INDEX_THRESHOLD {
                    self.index.insert(name.to_string(), self.len);
                }
                match self.labels.get_mut(self.len) {
                    Some(slot) => fill(slot, name, value),
                    None => self.labels.push((name.to_string(), value.to_string())),
                }
                self.len += 1;
            }
        }
    }

    fn labels(&self) -> &[(String, String)] {
        &self.labels[..self.len]
    }
}

/// Metric-level labels overlaid on top of shared scope/resource labels.
#[derive(Clone, Copy)]
struct MetricExtras<'a> {
    name: &'a str,
    sum: Option<(&'static str, &'static str)>,
}

/// A metric's data, as JSON records or as number data points not yet turned into records.
enum MetricRecords<'a> {
    /// Sample rows for the metric's streams and exemplar rows for its exemplar stream.
    Json {
        records: Vec<json::Value>,
        exemplars: Vec<json::Value>,
    },
    NumberPoints {
        points: &'a [NumberDataPoint],
        sum_attrs: Option<(&'static str, &'static str)>,
    },
}

impl MetricRecords<'_> {
    /// Whether the metric has nothing to write, in which case it gets no stream at all.
    fn is_empty(&self) -> bool {
        match self {
            Self::Json { records, .. } => records.is_empty(),
            Self::NumberPoints { points, .. } => !points
                .iter()
                .any(|point| number_point_value(point).is_some()),
        }
    }

    /// Whether every row the metric writes is a stale marker.
    fn only_stale(&self) -> bool {
        match self {
            Self::Json { .. } => false,
            Self::NumberPoints { points, .. } => !points
                .iter()
                .any(|point| matches!(number_point_value(point), Some(Some(_)))),
        }
    }
}

pub async fn otlp_proto(org_id: &str, body: Bytes, user: IngestUser) -> HttpResponse {
    let request = match ExportMetricsServiceRequest::decode(body) {
        Ok(v) => v,
        Err(e) => {
            log::error!("[METRICS:OTLP] Invalid proto: org_id: {org_id}, error: {e}");
            return otlp_error_response(
                OtlpRequestType::HttpProtobuf,
                http::StatusCode::BAD_REQUEST,
                3, // INVALID_ARGUMENT
                format!("Invalid proto: {e}"),
            );
        }
    };
    match handle_otlp_request(org_id, request, OtlpRequestType::HttpProtobuf, user).await {
        Ok(v) => v,
        Err(e) => {
            log::error!(
                "[METRICS:OTLP] Error while handling grpc metrics request: org_id: {org_id}, error: {e}"
            );
            write_failure_response(OtlpRequestType::HttpProtobuf, &e)
        }
    }
}

pub async fn otlp_json(org_id: &str, body: Bytes, user: IngestUser) -> HttpResponse {
    let mut body_json = match serde_json::from_slice::<json::Value>(body.as_ref()) {
        Ok(v) => v,
        Err(e) => {
            log::error!("[METRICS:OTLP] Invalid json: org_id: {org_id}, error: {e}");
            return otlp_error_response(
                OtlpRequestType::HttpJson,
                http::StatusCode::BAD_REQUEST,
                3, // INVALID_ARGUMENT
                format!("Invalid json: {e}"),
            );
        }
    };
    super::otlp_json_compat::normalize(&mut body_json);
    let request = match serde_json::from_value::<ExportMetricsServiceRequest>(body_json) {
        Ok(req) => req,
        Err(e) => {
            log::error!("[METRICS:OTLP] Invalid json: org_id: {org_id}, error: {e}");
            return otlp_error_response(
                OtlpRequestType::HttpJson,
                http::StatusCode::BAD_REQUEST,
                3, // INVALID_ARGUMENT
                format!("Invalid json: {e}"),
            );
        }
    };
    match handle_otlp_request(org_id, request, OtlpRequestType::HttpJson, user).await {
        Ok(v) => v,
        Err(e) => {
            log::error!(
                "[METRICS:OTLP] Error while handling http trace request: org_id: {org_id}, error: {e}"
            );
            write_failure_response(OtlpRequestType::HttpJson, &e)
        }
    }
}

pub async fn handle_otlp_request(
    org_id: &str,
    mut request: ExportMetricsServiceRequest,
    req_type: OtlpRequestType,
    user: IngestUser,
) -> Result<HttpResponse, anyhow::Error> {
    // check system resource
    if let Err(e) = check_ingestion_allowed(org_id, StreamType::Metrics, None).await {
        // we do not want to log trial period expired errors
        let status = if matches!(e, infra::errors::Error::TrialPeriodExpired) {
            http::StatusCode::TOO_MANY_REQUESTS
        } else {
            log::error!("[METRICS:OTLP] ingestion error: org_id: {org_id}, error: {e}");
            http::StatusCode::SERVICE_UNAVAILABLE
        };
        return Ok(otlp_rejection_response(req_type, status, e.to_string()));
    }

    let start = std::time::Instant::now();
    let started_at = Utc::now().timestamp_micros();

    let mut metric_schema_map: HashMap<String, SchemaCache> = HashMap::new();
    let mut stream_partitioning_map: HashMap<String, Vec<StreamPartition>> = HashMap::new();

    // Start get user defined schema
    let mut user_defined_schema_map: HashMap<String, Option<HashSet<String>>> = HashMap::new();
    let mut streams_need_original_map: HashMap<String, bool> = HashMap::new();
    let mut streams_need_all_values_map: HashMap<String, bool> = HashMap::new();
    // End get user defined schema

    // associated pipeline
    let mut stream_executable_pipelines: HashMap<String, Vec<ExecutablePipeline>> = HashMap::new();
    let mut stream_pipeline_inputs: PipelineInputs<()> = HashMap::new();

    // realtime alerts
    let mut stream_alerts_map: HashMap<String, Vec<std::sync::Arc<alert::Alert>>> = HashMap::new();
    let mut stream_trigger_map: HashMap<String, Option<ingest::StreamTriggers>> = HashMap::new();

    let mut partial_success = ExportMetricsPartialSuccess::default();
    let (dropped, discard) = drop_out_of_window(&mut request, ingest::IngestWindow::now());
    if let Some(discard) = discard {
        partial_success.rejected_data_points += dropped as i64;
        partial_success.error_message = discard.message();
    }

    // records buffer
    let mut json_data_by_stream: RecordsByStream<()> = HashMap::new();
    // gauge and sum streams nothing downstream needs as JSON go straight to arrow
    let mut columnar_streams: HashMap<String, Option<ColumnarStream>> = HashMap::new();

    // check if stream is deleting from cache
    let mut stream_delete_status: HashMap<String, bool> = HashMap::new();
    let mut skipped_records: u32 = 0;
    let mut stream_key_checks = ingest::StreamKeyChecks::default();

    for resource_metric in &request.resource_metrics {
        if resource_metric.scope_metrics.is_empty() {
            continue;
        }
        let shared_resource = (resource_metric.scope_metrics.len() > 1)
            .then(|| build_resource_rec(resource_metric.resource.as_ref()));
        for scope_metric in &resource_metric.scope_metrics {
            if scope_metric.metrics.is_empty() {
                continue;
            }
            let mut scope_rec = match &shared_resource {
                Some(res) => res.clone(),
                None => build_resource_rec(resource_metric.resource.as_ref()),
            };
            if let Some(lib) = &scope_metric.scope {
                scope_rec.insert(
                    "instrumentation_library_name".to_string(),
                    serde_json::Value::String(lib.name.to_owned()),
                );
                scope_rec.insert(
                    "instrumentation_library_version".to_string(),
                    serde_json::Value::String(lib.version.to_owned()),
                );
            }
            let scope_base_labels = columnar_base_labels_from_map(&scope_rec);
            let mut point_labels = scope_base_labels.as_deref().map(PointLabels::from_base);
            for metric in &scope_metric.metrics {
                let metric_name = format_stream_name(metric.name.to_string());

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

                if let Some(violation) = stream_key_checks.violation(org_id, &metric_name) {
                    partial_success.rejected_data_points += data_point_count(metric) as i64;
                    partial_success.error_message = violation.to_string();
                    continue;
                }

                // process metadata
                let metadata = build_metadata(&metric_name, metric);
                let mut prom_meta: HashMap<String, String> = HashMap::new();

                let records = match &metric.data {
                    Some(data) => match data {
                        Data::Gauge(gauge) => {
                            prepare_gauge(metadata, &mut prom_meta);
                            MetricRecords::NumberPoints {
                                points: &gauge.data_points,
                                sum_attrs: None,
                            }
                        }
                        Data::Sum(sum) => {
                            let sum_attrs = prepare_sum_metadata(sum, metadata, &mut prom_meta);
                            MetricRecords::NumberPoints {
                                points: &sum.data_points,
                                sum_attrs: Some(sum_attrs),
                            }
                        }
                        Data::Histogram(hist) => {
                            let mut rec = build_metric_rec(&scope_rec, &metric_name, None);
                            let (records, exemplars) =
                                process_histogram(&mut rec, hist, metadata, &mut prom_meta);
                            MetricRecords::Json { records, exemplars }
                        }
                        Data::ExponentialHistogram(exp_hist) => {
                            let mut rec = build_metric_rec(&scope_rec, &metric_name, None);
                            let (records, exemplars) = process_exponential_histogram(
                                &mut rec,
                                exp_hist,
                                metadata,
                                &mut prom_meta,
                            );
                            MetricRecords::Json { records, exemplars }
                        }
                        Data::Summary(summary) => {
                            let rec = build_metric_rec(&scope_rec, &metric_name, None);
                            MetricRecords::Json {
                                records: process_summary(&rec, summary, metadata, &mut prom_meta),
                                exemplars: vec![],
                            }
                        }
                    },
                    None => {
                        // a flattened oneof that fails to deserialize turns into
                        // None instead of an error, so surface it here
                        log::warn!(
                            "[METRICS:OTLP] metric {org_id}/{metric_name} has no data points (unsupported or undecodable metric type), skipping"
                        );
                        partial_success.rejected_data_points += 1;
                        partial_success.error_message =
                            format!("metric {metric_name} has no data points");
                        MetricRecords::Json {
                            records: vec![],
                            exemplars: vec![],
                        }
                    }
                };

                // A metric that yields no records -- every data point NaN, no data points at all,
                // or an undecodable type -- gets nothing at all: no schema, no metadata entry,
                // no stream. The per-stream lookups below therefore run only once we know there
                // is something to write.
                if records.is_empty() {
                    continue;
                }

                // check for schema
                let schema_exists = stream_schema_exists(
                    org_id,
                    &metric_name,
                    StreamType::Metrics,
                    &mut metric_schema_map,
                )
                .await;
                // stale markers alone must not create a stream, not even its metadata
                if records.only_stale()
                    && !ingest::has_value_column(metric_schema_map.get(&metric_name))
                {
                    continue;
                }
                if !schema_exists.has_fields {
                    crate::onboarding::on_user_stream_created(
                        org_id,
                        StreamType::Metrics,
                        &metric_name,
                    );
                }

                // get partition keys
                if !stream_partitioning_map.contains_key(&metric_name) {
                    let partition_det = crate::ingestion::get_stream_partition_keys(
                        org_id,
                        &StreamType::Metrics,
                        &metric_name,
                    )
                    .await;
                    stream_partitioning_map
                        .insert(metric_name.clone().to_owned(), partition_det.clone());
                }

                // Start get stream alerts
                let stream_param = StreamParams::new(org_id, &metric_name, StreamType::Metrics);
                crate::ingestion::get_stream_alerts(
                    std::slice::from_ref(&stream_param),
                    &mut stream_alerts_map,
                )
                .await;
                // End get stream alert

                // get user defined schema
                crate::ingestion::get_uds_and_original_data_streams(
                    std::slice::from_ref(&stream_param),
                    &mut user_defined_schema_map,
                    &mut streams_need_original_map,
                    &mut streams_need_all_values_map,
                )
                .await;

                // update schema metadata
                if !schema_exists.has_metrics_metadata
                    || stored_as_counter(metric, metric_schema_map.get(&metric_name))
                {
                    if !prom_meta.contains_key(METADATA_LABEL) {
                        prom_meta.insert(
                            METADATA_LABEL.to_string(),
                            json::to_string(&Metadata::new(&metric_name)).unwrap(),
                        );
                    }
                    log::info!(
                        "Metadata for stream {org_id}/metrics/{metric_name} needs to be updated"
                    );
                    if let Err(e) = db::schema::update_setting(
                        org_id,
                        &metric_name,
                        StreamType::Metrics,
                        prom_meta,
                    )
                    .await
                    {
                        log::error!(
                            "Failed to set metadata for metric: {org_id}/{metric_name} with error: {e}"
                        );
                    }
                }

                let (records, exemplars) = match records {
                    MetricRecords::Json { records, exemplars } => (records, exemplars),
                    MetricRecords::NumberPoints { points, sum_attrs } => {
                        let has_exemplars = points.iter().any(|p| !p.exemplars.is_empty());
                        let mut materialized_rec: Option<json::Value> = None;
                        let exemplars = if has_exemplars {
                            let rec = materialized_rec.get_or_insert_with(|| {
                                build_metric_rec(&scope_rec, &metric_name, sum_attrs)
                            });
                            number_point_exemplar_records(rec, points)
                        } else {
                            Vec::new()
                        };
                        if !stream_executable_pipelines.contains_key(&metric_name) {
                            let stream_param =
                                StreamParams::new(org_id, &metric_name, StreamType::Metrics);
                            let pipelines =
                                crate::ingestion::get_stream_executable_pipelines(&stream_param)
                                    .await;
                            stream_executable_pipelines.insert(metric_name.clone(), pipelines);
                        }
                        let columnar =
                            columnar_streams
                                .entry(metric_name.clone())
                                .or_insert_with(|| {
                                    columnar::columnar_stream_for(
                                        org_id,
                                        &metric_name,
                                        &metric_schema_map,
                                        &stream_executable_pipelines,
                                        &user_defined_schema_map,
                                        &stream_alerts_map,
                                        &stream_partitioning_map,
                                    )
                                });
                        let records = match (
                            columnar,
                            scope_base_labels.as_deref(),
                            point_labels.as_mut(),
                        ) {
                            (Some(columnar), Some(base_labels), Some(scratch)) => {
                                let rejected = append_number_points_shared(
                                    columnar,
                                    base_labels,
                                    scratch,
                                    MetricExtras {
                                        name: &metric_name,
                                        sum: sum_attrs,
                                    },
                                    points,
                                );
                                if rejected.is_empty() {
                                    Vec::new()
                                } else {
                                    let rec = materialized_rec.get_or_insert_with(|| {
                                        build_metric_rec(&scope_rec, &metric_name, sum_attrs)
                                    });
                                    number_point_records(rec, rejected)
                                }
                            }
                            (Some(columnar), ..) => {
                                let rec = materialized_rec.get_or_insert_with(|| {
                                    build_metric_rec(&scope_rec, &metric_name, sum_attrs)
                                });
                                append_number_points(columnar, rec, points)
                            }
                            (None, ..) => {
                                let rec = materialized_rec.get_or_insert_with(|| {
                                    build_metric_rec(&scope_rec, &metric_name, sum_attrs)
                                });
                                number_point_records(rec, points)
                            }
                        };
                        (records, exemplars)
                    }
                };

                // process data points; exemplar rows land in the metric's exemplar stream
                let exemplars_stream = exemplars_stream_name(&metric_name);
                let routed = records.into_iter().map(|rec| (rec, None)).chain(
                    exemplars
                        .into_iter()
                        .map(|rec| (rec, Some(&exemplars_stream))),
                );
                for (rec, exemplars_stream) in routed {
                    let mut rec = flatten_record(rec)?;

                    let local_metric_name = match exemplars_stream {
                        Some(stream) => stream.clone(),
                        None => format_stream_name(
                            rec.get(NAME_LABEL).unwrap().as_str().unwrap().to_string(),
                        ),
                    };

                    if local_metric_name != metric_name {
                        // a histogram or exemplar stream is longer than the metric it comes from
                        if let Some(violation) =
                            stream_key_checks.violation(org_id, &local_metric_name)
                        {
                            if exemplars_stream.is_none() {
                                partial_success.rejected_data_points += 1;
                            }
                            partial_success.error_message = violation.to_string();
                            continue;
                        }

                        // check for schema
                        stream_schema_exists(
                            org_id,
                            &local_metric_name,
                            StreamType::Metrics,
                            &mut metric_schema_map,
                        )
                        .await;

                        // get partition keys
                        if !stream_partitioning_map.contains_key(&local_metric_name) {
                            let partition_det = crate::ingestion::get_stream_partition_keys(
                                org_id,
                                &StreamType::Metrics,
                                &local_metric_name,
                            )
                            .await;
                            stream_partitioning_map
                                .insert(local_metric_name.clone(), partition_det.clone());
                        }

                        // Start get stream alerts
                        let stream_param =
                            StreamParams::new(org_id, &local_metric_name, StreamType::Metrics);
                        crate::ingestion::get_stream_alerts(
                            std::slice::from_ref(&stream_param),
                            &mut stream_alerts_map,
                        )
                        .await;
                        // End get stream alert

                        crate::ingestion::get_uds_and_original_data_streams(
                            std::slice::from_ref(&stream_param),
                            &mut user_defined_schema_map,
                            &mut streams_need_original_map,
                            &mut streams_need_all_values_map,
                        )
                        .await;
                    }

                    // get stream pipeline -- for the stream this record actually lands in, which
                    // is not always the metric's own name: a histogram's rows all carry a
                    // `_count` / `_sum` / `_bucket` name and none carry the base. Registering the
                    // base here anyway would leave a stream in stream_executable_pipelines with
                    // no buffered inputs, and the loop at the end of this function reports that
                    // as a bug on every export request.
                    if !stream_executable_pipelines.contains_key(&local_metric_name) {
                        let stream_param =
                            StreamParams::new(org_id, &local_metric_name, StreamType::Metrics);
                        let pipeline_params =
                            crate::ingestion::get_stream_executable_pipelines(&stream_param).await;
                        stream_executable_pipelines
                            .insert(local_metric_name.clone(), pipeline_params);
                    }

                    // ready to be buffered for downstream processing
                    if stream_executable_pipelines
                        .get(&local_metric_name)
                        .is_some_and(|v| !v.is_empty())
                    {
                        stream_pipeline_inputs
                            .entry(local_metric_name)
                            .or_default()
                            .push((rec, ()));
                    } else {
                        let json::Value::Object(record) = rec.take() else {
                            unreachable!("a metric record is always an object")
                        };
                        let defined_fields =
                            ingest::defined_schema(&user_defined_schema_map, &local_metric_name);
                        let local_val = ingest::trim_to_defined_schema(record, defined_fields);

                        json_data_by_stream
                            .entry(local_metric_name)
                            .or_default()
                            .push((local_val, ()));
                    }
                }
            }
        }
    }

    // warn if any records were skipped due to streams being deleted
    if skipped_records > 0 {
        log::warn!(
            "[METRICS:OTLP] Skipped {skipped_records} records due to streams being deleted, org_id: {org_id}"
        );
    }

    let (mut pipeline_outputs, failures) = ingest::run_pipelines(
        org_id,
        &stream_executable_pipelines,
        stream_pipeline_inputs,
        |_| Ok(()),
        &user_defined_schema_map,
        &mut stream_partitioning_map,
    )
    .await;
    for failure in failures {
        match failure {
            PipelineFailure::MissingInputs { message } => {
                partial_success.error_message = message;
            }
            PipelineFailure::Batch {
                records, message, ..
            }
            | PipelineFailure::DroppedOutputs {
                records, message, ..
            } => {
                partial_success.rejected_data_points += records as i64;
                partial_success.error_message = message;
            }
        }
    }
    for (_, violation, records) in stream_key_checks.drop_unstorable(org_id, &mut pipeline_outputs)
    {
        partial_success.rejected_data_points += records as i64;
        partial_success.error_message = violation;
    }
    for (stream_name, records) in pipeline_outputs {
        json_data_by_stream
            .entry(stream_name)
            .or_default()
            .extend(records);
    }

    let mut metric_data_map: HashMap<String, HashMap<String, SchemaRecords>> = HashMap::new();
    for (local_metric_name, json_data) in json_data_by_stream {
        #[cfg(feature = "enterprise")]
        let json_data = {
            let mut json_data = json_data;
            ingest::apply_redaction(org_id, &local_metric_name, &mut json_data).await;
            // Every row, or one batch carries two hash formulas and splits a series in two.
            for (record, _) in json_data.iter_mut() {
                let redacted =
                    super::signature_without_labels(record, METRICS_HASH_EXCLUDED_LABELS);
                record.insert(HASH_LABEL.to_string(), json::Value::Number(redacted.into()));
            }
            json_data
        };
        let mut json_data = json_data;
        let record_refs: Vec<&json::Map<String, json::Value>> =
            json_data.iter().map(|(record, _)| record).collect();
        let min_timestamp = batch_min_timestamp(&record_refs, Utc::now().timestamp_micros());
        drop(record_refs);
        let has_uds = matches!(
            user_defined_schema_map.get(&local_metric_name),
            Some(Some(_))
        );
        let (schema, schema_key) = ingest::resolve_batch_schema(
            org_id,
            &local_metric_name,
            &mut metric_schema_map,
            &mut json_data,
            |(record, _)| record,
            min_timestamp,
            has_uds,
        )
        .await?;

        let alerts = stream_alerts_map.get(&cache_stream_key(
            org_id,
            StreamType::Metrics,
            &local_metric_name,
        ));
        let partition_keys = stream_partitioning_map.get(&local_metric_name);
        let rows = json_data.into_iter().map(|(record, _)| {
            let timestamp = record
                .get(TIMESTAMP_COL_NAME)
                .and_then(|ts| ts.as_i64())
                .unwrap_or_else(|| Utc::now().timestamp_micros());
            (record, timestamp)
        });
        let triggers = ingest::buffer_stream_records(
            org_id,
            rows,
            &schema,
            &schema_key,
            partition_keys,
            alerts,
            metric_data_map
                .entry(local_metric_name.clone())
                .or_default(),
        )
        .await;
        if triggers.is_some() {
            stream_trigger_map.insert(local_metric_name, triggers);
        }
    }

    let entries_by_stream = ingest::entries_by_stream(
        org_id,
        metric_data_map,
        columnar_streams
            .into_iter()
            .filter_map(|(stream_name, columnar)| Some((stream_name, columnar?))),
    )?;
    ingest::write_streams(
        org_id,
        entries_by_stream,
        &stream_executable_pipelines,
        &user,
        UsageType::Metrics,
        &start,
        started_at,
    )
    .await?;

    let ep = if OtlpRequestType::Grpc == req_type {
        "/grpc/otlp/metrics"
    } else {
        "/api/otlp/v1/metrics"
    };
    ingest::observe_request(ep, org_id, &start, http::StatusCode::OK);
    ingest::spawn_triggers(stream_trigger_map);

    format_response(partial_success, req_type)
}

/// Only the write path yields infra errors, so any other error means the request itself was bad.
pub fn write_failure_response(req_type: OtlpRequestType, e: &anyhow::Error) -> HttpResponse {
    let status = e.downcast_ref::<infra::errors::Error>().map_or(
        http::StatusCode::BAD_REQUEST,
        crate::ingestion::write_error_status,
    );
    otlp_rejection_response(req_type, status, e.to_string())
}

/// Removes data points and exemplars outside the ingest window; returns the data points removed
/// and why the first point or exemplar was.
fn drop_out_of_window(
    request: &mut ExportMetricsServiceRequest,
    window: ingest::IngestWindow,
) -> (usize, Option<ingest::WindowDiscard>) {
    let mut first = None;
    let mut dropped = 0;
    let metrics = request
        .resource_metrics
        .iter_mut()
        .flat_map(|rm| rm.scope_metrics.iter_mut())
        .flat_map(|sm| sm.metrics.iter_mut());
    for metric in metrics {
        let first = &mut first;
        dropped += match &mut metric.data {
            Some(Data::Gauge(gauge)) => {
                retain_in_window(&mut gauge.data_points, window, first, |p| {
                    (p.time_unix_nano, Some(&mut p.exemplars))
                })
            }
            Some(Data::Sum(sum)) => retain_in_window(&mut sum.data_points, window, first, |p| {
                (p.time_unix_nano, Some(&mut p.exemplars))
            }),
            Some(Data::Histogram(hist)) => {
                retain_in_window(&mut hist.data_points, window, first, |p| {
                    (p.time_unix_nano, Some(&mut p.exemplars))
                })
            }
            Some(Data::ExponentialHistogram(hist)) => {
                retain_in_window(&mut hist.data_points, window, first, |p| {
                    (p.time_unix_nano, Some(&mut p.exemplars))
                })
            }
            Some(Data::Summary(summary)) => {
                retain_in_window(&mut summary.data_points, window, first, |p| {
                    (p.time_unix_nano, None)
                })
            }
            None => 0,
        };
    }
    (dropped, first)
}

/// Keeps the in-window points and, of those, the in-window exemplars; returns the points removed.
fn retain_in_window<P>(
    points: &mut Vec<P>,
    window: ingest::IngestWindow,
    first: &mut Option<ingest::WindowDiscard>,
    time_and_exemplars: impl Fn(&mut P) -> (u64, Option<&mut Vec<Exemplar>>),
) -> usize {
    let mut keep = |time_unix_nano: u64| {
        // past i64 micros is far beyond any future bound
        let timestamp = i64::try_from(time_unix_nano / 1000).unwrap_or(i64::MAX);
        match window.discard(timestamp) {
            Some(discard) => {
                first.get_or_insert(discard);
                false
            }
            None => true,
        }
    };
    let before = points.len();
    points.retain_mut(|point| {
        let (time_unix_nano, exemplars) = time_and_exemplars(point);
        if !keep(time_unix_nano) {
            return false;
        }
        if let Some(exemplars) = exemplars {
            exemplars.retain(|e| keep(e.time_unix_nano));
        }
        true
    });
    before - points.len()
}

/// Flattens a data-point record exactly as a full rebuild would, without always paying for one.
fn data_point_count(metric: &opentelemetry_proto::tonic::metrics::v1::Metric) -> usize {
    match &metric.data {
        Some(Data::Gauge(gauge)) => gauge.data_points.len(),
        Some(Data::Sum(sum)) => sum.data_points.len(),
        Some(Data::Histogram(hist)) => hist.data_points.len(),
        Some(Data::ExponentialHistogram(exp_hist)) => exp_hist.data_points.len(),
        Some(Data::Summary(summary)) => summary.data_points.len(),
        // a metric without data counts as one rejected point, as the no-data path does
        None => 1,
    }
}

fn flatten_record(mut rec: json::Value) -> Result<json::Value, anyhow::Error> {
    // a record with no array or object skips flatten's rebuild, and the rebuild is what drops nulls
    if let json::Value::Object(map) = &mut rec
        && map.values().any(json::Value::is_null)
    {
        map.retain(|_, v| !v.is_null());
    }
    flatten::flatten(rec)
}

fn batch_min_timestamp<M: Borrow<json::Map<String, json::Value>>>(
    json_data: &[M],
    default: i64,
) -> i64 {
    let first = json_data
        .first()
        .and_then(|v| v.borrow().get(TIMESTAMP_COL_NAME)?.as_i64());
    let last = json_data
        .last()
        .and_then(|v| v.borrow().get(TIMESTAMP_COL_NAME)?.as_i64());

    match (first, last) {
        (Some(f), Some(l)) => f.min(l),
        (f, l) => f.or(l).unwrap_or(default),
    }
}

/// Builds the family metadata stored on the stream schema.
///
/// `metric_family_name` is the plain metric name. It is deliberately not read back out of
/// `rec[NAME_LABEL]`: that is a `json::Value::String`, and `Value::to_string()` returns the
/// serialised JSON -- `"name"`, quotes included -- rather than the string content.
fn build_metadata(
    metric_name: &str,
    metric: &opentelemetry_proto::tonic::metrics::v1::Metric,
) -> Metadata {
    Metadata {
        metric_family_name: metric_name.to_string(),
        metric_type: MetricType::Unknown,
        help: metric.description.to_owned(),
        unit: metric.unit.to_owned(),
    }
}

fn prepare_gauge(mut metadata: Metadata, prom_meta: &mut HashMap<String, String>) {
    metadata.metric_type = MetricType::Gauge;
    prom_meta.insert(
        METADATA_LABEL.to_string(),
        json::to_string(&metadata).unwrap(),
    );
}

fn build_resource_rec(
    resource: Option<&opentelemetry_proto::tonic::resource::v1::Resource>,
) -> json::Map<String, json::Value> {
    let mut map = json::Map::new();
    if let Some(res) = resource {
        for attr in &res.attributes {
            map.insert(format_label_name(&attr.key), get_val(&attr.value.as_ref()));
        }
    }
    map
}

fn build_metric_rec(
    scope_rec: &json::Map<String, json::Value>,
    metric_name: &str,
    sum_attrs: Option<(&'static str, &'static str)>,
) -> json::Value {
    let mut map = scope_rec.clone();
    map.insert(NAME_LABEL.to_string(), metric_name.into());
    if let Some((temporality, is_monotonic)) = sum_attrs {
        map.insert("aggregation_temporality".to_string(), temporality.into());
        map.insert("is_monotonic".to_string(), is_monotonic.into());
    }
    json::Value::Object(map)
}

/// Sets a sum's family metadata and returns its fixed record fields.
fn prepare_sum_metadata(
    sum: &Sum,
    mut metadata: Metadata,
    prom_meta: &mut HashMap<String, String>,
) -> (&'static str, &'static str) {
    // a sum that can go down is a Prometheus gauge, not a counter
    metadata.metric_type = if sum.is_monotonic {
        MetricType::Counter
    } else {
        MetricType::Gauge
    };
    prom_meta.insert(
        METADATA_LABEL.to_string(),
        json::to_string(&metadata).unwrap(),
    );
    (
        aggregation_temporality_str(sum.aggregation_temporality),
        if sum.is_monotonic { "true" } else { "false" },
    )
}

/// Whether a sum that can go down is still stored as a counter and needs its type corrected.
fn stored_as_counter(
    metric: &opentelemetry_proto::tonic::metrics::v1::Metric,
    schema: Option<&SchemaCache>,
) -> bool {
    let Some(Data::Sum(sum)) = &metric.data else {
        return false;
    };
    !sum.is_monotonic
        && schema
            .and_then(|schema| get_metadata_from_schema(schema.schema()))
            .is_some_and(|meta| meta.metric_type == MetricType::Counter)
}

/// One hashed record per gauge or sum data point that writes one, stale markers included.
fn number_point_records<'a>(
    rec: &json::Value,
    data_points: impl IntoIterator<Item = &'a NumberDataPoint>,
) -> Vec<serde_json::Value> {
    let mut records = vec![];
    for data_point in data_points {
        // a fresh record per data point: `process_data_point` only ever sets attribute keys,
        // so reusing one record lets a data point inherit an attribute the previous one
        // carried and it never dropped -- which then feeds the series hash.
        let mut dp_rec = rec.clone();
        if !process_data_point(&mut dp_rec, data_point) {
            continue;
        }
        let val_map = dp_rec.as_object_mut().unwrap();
        let hash = super::signature_without_labels(val_map, METRICS_HASH_EXCLUDED_LABELS);
        val_map.insert(HASH_LABEL.to_string(), json::Value::Number(hash.into()));
        records.push(dp_rec);
    }
    records
}

/// Exemplar rows of the points that carry any, built from the point's record like a JSON row.
fn number_point_exemplar_records(
    rec: &json::Value,
    data_points: &[NumberDataPoint],
) -> Vec<serde_json::Value> {
    let mut rows = vec![];
    for data_point in data_points.iter().filter(|p| !p.exemplars.is_empty()) {
        let mut dp_rec = rec.clone();
        if !process_data_point(&mut dp_rec, data_point) {
            continue;
        }
        rows.extend(exemplar_records(&dp_rec, &data_point.exemplars));
    }
    rows
}

/// Writes number data points straight to arrow using shared scope labels, returning rejected ones.
fn append_number_points_shared<'a>(
    columnar: &mut ColumnarStream,
    base_labels: &[(String, String)],
    scratch: &mut PointLabels,
    extras: MetricExtras<'_>,
    data_points: &'a [NumberDataPoint],
) -> Vec<&'a NumberDataPoint> {
    data_points
        .iter()
        .filter(|point| !append_number_point(columnar, base_labels, Some(extras), point, scratch))
        .collect()
}

/// Writes number data points straight to arrow, returning JSON records for those it cannot take.
fn append_number_points(
    columnar: &mut ColumnarStream,
    rec: &json::Value,
    data_points: &[NumberDataPoint],
) -> Vec<serde_json::Value> {
    let Some(base_labels) = columnar_base_labels(rec) else {
        return number_point_records(rec, data_points);
    };
    let mut scratch = PointLabels::from_base(&base_labels);
    let rejected: Vec<&NumberDataPoint> = data_points
        .iter()
        .filter(|point| !append_number_point(columnar, &base_labels, None, point, &mut scratch))
        .collect();
    number_point_records(rec, rejected)
}

/// The labels every record of a metric starts from, `None` if one is not a plain string label.
fn columnar_base_labels(rec: &json::Value) -> Option<Vec<(String, String)>> {
    columnar_base_labels_from_map(rec.as_object()?)
}

fn columnar_base_labels_from_map(
    map: &json::Map<String, json::Value>,
) -> Option<Vec<(String, String)>> {
    map.iter()
        .map(|(name, value)| match value {
            json::Value::String(value) if name.is_ascii() => Some((name.clone(), value.clone())),
            _ => None,
        })
        .collect()
}

/// Appends one data point exactly as its JSON record would be written; `false` if it cannot be.
fn append_number_point(
    columnar: &mut ColumnarStream,
    base_labels: &[(String, String)],
    extras: Option<MetricExtras<'_>>,
    data_point: &NumberDataPoint,
    scratch: &mut PointLabels,
) -> bool {
    // a point without a value writes no record on either path
    let Some(value) = number_point_value(data_point) else {
        return true;
    };
    let Ok(timestamp) = i64::try_from(data_point.time_unix_nano / 1000) else {
        return false;
    };

    scratch.reset(base_labels);
    if let Some(extras) = extras {
        scratch.push(base_labels.len(), NAME_LABEL, extras.name);
        if let Some((temporality, is_monotonic)) = extras.sum {
            scratch.push(base_labels.len(), "aggregation_temporality", temporality);
            scratch.push(base_labels.len(), "is_monotonic", is_monotonic);
        }
    }
    for attr in &data_point.attributes {
        let name = format_label_name_cow(&attr.key);
        // `__name__` would move the record to another stream
        if !name.is_ascii() || name == NAME_LABEL {
            return false;
        }
        let value = match attr.value.as_ref().and_then(|v| v.value.as_ref()) {
            Some(AnyValueKind::StringValue(s)) => Cow::Borrowed(s.as_str()),
            // flattening turns a nested value into other columns, an unset one hashes as empty
            _ => match get_val(&attr.value.as_ref()) {
                json::Value::String(s) => Cow::Owned(s),
                _ => return false,
            },
        };
        scratch.push(base_labels.len(), &name, &value);
    }
    let mut start_time = itoa::Buffer::new();
    scratch.push(
        base_labels.len(),
        "start_time",
        start_time.format(data_point.start_time_unix_nano),
    );
    scratch.push(base_labels.len(), "flag", STORED_NUMBER_POINT_FLAG);

    let labels = scratch.labels();
    let Some(label_bytes) = columnar.resolve_columns(labels) else {
        return false;
    };
    let hash = super::signature_of_label_pairs(labels, METRICS_HASH_EXCLUDED_LABELS);
    columnar.append(labels, label_bytes, value, timestamp, hash);
    true
}

/// A gauge or sum point's `value` cell, `None` for no record; no recorded value is a stale marker.
fn number_point_value(data_point: &NumberDataPoint) -> Option<Option<f64>> {
    let value = if no_recorded_value(data_point.flags) {
        super::SanitizedValue::Stale
    } else {
        get_metric_val(&data_point.value)
            .map_or(super::SanitizedValue::Drop, super::sanitize_metric_value)
    };
    value.row_value()
}

fn process_histogram(
    rec: &mut json::Value,
    hist: &Histogram,
    mut metadata: Metadata,
    prom_meta: &mut HashMap<String, String>,
) -> (Vec<serde_json::Value>, Vec<serde_json::Value>) {
    // set metadata
    metadata.metric_type = MetricType::Histogram;
    prom_meta.insert(
        METADATA_LABEL.to_string(),
        json::to_string(&metadata).unwrap(),
    );

    let mut records = vec![];
    let mut exemplars = vec![];
    process_aggregation_temporality(rec, hist.aggregation_temporality);
    for data_point in &hist.data_points {
        let mut dp_rec = rec.clone();
        let bucket_recs = process_hist_data_point(&mut dp_rec, data_point);
        if bucket_recs.is_empty() {
            continue;
        }
        exemplars.extend(exemplar_records(&dp_rec, &data_point.exemplars));
        for mut bucket_rec in bucket_recs {
            let val_map = bucket_rec.as_object_mut().unwrap();
            let hash = super::signature_without_labels(val_map, METRICS_HASH_EXCLUDED_LABELS);
            val_map.insert(HASH_LABEL.to_string(), json::Value::Number(hash.into()));
            records.push(bucket_rec);
        }
    }
    (records, exemplars)
}

fn process_exponential_histogram(
    rec: &mut json::Value,
    hist: &ExponentialHistogram,
    mut metadata: Metadata,
    prom_meta: &mut HashMap<String, String>,
) -> (Vec<serde_json::Value>, Vec<serde_json::Value>) {
    // set metadata
    metadata.metric_type = MetricType::ExponentialHistogram;
    prom_meta.insert(
        METADATA_LABEL.to_string(),
        json::to_string(&metadata).unwrap(),
    );
    let mut records = vec![];
    let mut exemplars = vec![];
    process_aggregation_temporality(rec, hist.aggregation_temporality);
    let limits = native_histogram::ExpansionLimits::from_config(&config::get_config());
    for data_point in &hist.data_points {
        let mut dp_rec = rec.clone();
        let bucket_recs = process_exp_hist_data_point(&mut dp_rec, data_point, limits);
        if bucket_recs.is_empty() {
            continue;
        }
        exemplars.extend(exemplar_records(&dp_rec, &data_point.exemplars));
        for mut bucket_rec in bucket_recs {
            let val_map = bucket_rec.as_object_mut().unwrap();
            let hash = super::signature_without_labels(val_map, METRICS_HASH_EXCLUDED_LABELS);
            val_map.insert(HASH_LABEL.to_string(), json::Value::Number(hash.into()));
            records.push(bucket_rec);
        }
    }
    (records, exemplars)
}

fn process_summary(
    rec: &json::Value,
    summary: &Summary,
    mut metadata: Metadata,
    prom_meta: &mut HashMap<String, String>,
) -> Vec<serde_json::Value> {
    // set metadata
    metadata.metric_type = MetricType::Summary;
    prom_meta.insert(
        METADATA_LABEL.to_string(),
        json::to_string(&metadata).unwrap(),
    );

    let mut records = vec![];
    for data_point in &summary.data_points {
        let mut dp_rec = rec.clone();
        for mut bucket_rec in process_summary_data_point(&mut dp_rec, data_point) {
            let val_map = bucket_rec.as_object_mut().unwrap();
            let hash = super::signature_without_labels(val_map, METRICS_HASH_EXCLUDED_LABELS);
            val_map.insert(HASH_LABEL.to_string(), json::Value::Number(hash.into()));
            records.push(bucket_rec);
        }
    }
    records
}

/// Returns false if this data point has no usable value and must not be recorded.
///
/// The caller owns the drop, not this function: it mutates a record in place and cannot
/// remove it from the caller's buffer. Skipping only the `VALUE_LABEL` assignment would be
/// worse than the bug -- the record would keep whatever value it already held and re-report
/// a stale reading as if it were fresh.
#[must_use]
fn process_data_point(rec: &mut json::Value, data_point: &NumberDataPoint) -> bool {
    insert_attributes(rec, &data_point.attributes);
    let Some(value) = number_point_value(data_point) else {
        return false;
    };
    rec[VALUE_LABEL] = value.map_or(json::Value::Null, Into::into);
    rec[TIMESTAMP_COL_NAME] = (data_point.time_unix_nano / 1000).into();
    rec["start_time"] = data_point.start_time_unix_nano.to_string().into();
    rec["flag"] = STORED_NUMBER_POINT_FLAG.into();
    true
}

fn process_hist_data_point(
    rec: &mut json::Value,
    data_point: &HistogramDataPoint,
) -> Vec<serde_json::Value> {
    if no_recorded_value(data_point.flags) {
        return vec![];
    }
    let mut bucket_recs = vec![];

    insert_attributes(rec, &data_point.attributes);
    rec[TIMESTAMP_COL_NAME] = (data_point.time_unix_nano / 1000).into();
    rec["start_time"] = data_point.start_time_unix_nano.to_string().into();
    rec["flag"] = data_point_flag(data_point.flags).into();
    // add count record
    let mut count_rec = rec.clone();
    count_rec[VALUE_LABEL] = (data_point.count as f64).into();
    count_rec[NAME_LABEL] = format!("{}_count", count_rec[NAME_LABEL].as_str().unwrap()).into();
    bucket_recs.push(count_rec);

    if let Some(sum) = data_point.sum.and_then(super::metric_value) {
        let mut sum_rec = rec.clone();
        sum_rec[VALUE_LABEL] = sum;
        sum_rec[NAME_LABEL] = format!("{}_sum", sum_rec[NAME_LABEL].as_str().unwrap()).into();
        bucket_recs.push(sum_rec);
    }

    if let Some(min) = data_point.min.and_then(super::metric_value) {
        let mut min_rec = rec.clone();
        min_rec[VALUE_LABEL] = min;
        min_rec[NAME_LABEL] = format!("{}_min", min_rec[NAME_LABEL].as_str().unwrap()).into();
        bucket_recs.push(min_rec);
    }

    if let Some(max) = data_point.max.and_then(super::metric_value) {
        let mut max_rec = rec.clone();
        max_rec[VALUE_LABEL] = max;
        max_rec[NAME_LABEL] = format!("{}_max", max_rec[NAME_LABEL].as_str().unwrap()).into();
        bucket_recs.push(max_rec);
    }

    // add bucket records
    let len = data_point.bucket_counts.len();
    let mut accumulated_count = 0;
    for i in 0..len {
        let mut bucket_rec = rec.clone();
        bucket_rec[NAME_LABEL] = format!("{}_bucket", rec[NAME_LABEL].as_str().unwrap()).into();
        if let Some(val) = data_point.explicit_bounds.get(i) {
            bucket_rec["le"] = (*val.to_string()).into()
        } else {
            bucket_rec["le"] = f64::INFINITY.to_string().into();
        }
        if let Some(val) = data_point.bucket_counts.get(i) {
            accumulated_count += val;
            bucket_rec[VALUE_LABEL] = (accumulated_count as f64).into()
        }
        bucket_recs.push(bucket_rec);
    }
    bucket_recs
}

fn process_exp_hist_data_point(
    rec: &mut json::Value,
    data_point: &ExponentialHistogramDataPoint,
    limits: native_histogram::ExpansionLimits,
) -> Vec<serde_json::Value> {
    if no_recorded_value(data_point.flags) {
        return vec![];
    }
    let mut bucket_recs = vec![];

    insert_attributes(rec, &data_point.attributes);
    rec[TIMESTAMP_COL_NAME] = (data_point.time_unix_nano / 1000).into();
    rec["start_time"] = data_point.start_time_unix_nano.to_string().into();
    rec["flag"] = data_point_flag(data_point.flags).into();

    // OTLP bucket `i` covers `(base^i, base^(i+1)]`, the native layout's bucket `i+1`
    let otlp_buckets = |b: &Option<exponential_histogram_data_point::Buckets>| -> Vec<(i64, f64)> {
        let Some(b) = b else { return vec![] };
        // explicitly reported empty buckets are kept so their `le` series exists before they fill
        b.bucket_counts
            .iter()
            .enumerate()
            .map(|(i, c)| (b.offset as i64 + i as i64 + 1, *c as f64))
            .collect()
    };
    let expanded = native_histogram::ExponentialHistogram {
        schema: data_point.scale,
        count: data_point.count as f64,
        // OTLP marks `sum` optional, so an absent sum emits no record
        sum: data_point.sum,
        zero_count: data_point.zero_count as f64,
        zero_threshold: data_point.zero_threshold,
        positive: otlp_buckets(&data_point.positive),
        negative: otlp_buckets(&data_point.negative),
    }
    .expand(limits);
    for (suffix, le, value) in expanded {
        let Some(value) = super::metric_value(value) else {
            continue;
        };
        let mut hist_rec = rec.clone();
        hist_rec[VALUE_LABEL] = value;
        hist_rec[NAME_LABEL] = format!("{}{suffix}", rec[NAME_LABEL].as_str().unwrap()).into();
        if let Some(le) = le {
            hist_rec["le"] = le.into();
        }
        bucket_recs.push(hist_rec);
    }

    if let Some(min) = data_point.min.and_then(super::metric_value) {
        let mut min_rec = rec.clone();
        min_rec[VALUE_LABEL] = min;
        min_rec[NAME_LABEL] = format!("{}_min", min_rec[NAME_LABEL].as_str().unwrap()).into();
        bucket_recs.push(min_rec);
    }

    if let Some(max) = data_point.max.and_then(super::metric_value) {
        let mut max_rec = rec.clone();
        max_rec[VALUE_LABEL] = max;
        max_rec[NAME_LABEL] = format!("{}_max", max_rec[NAME_LABEL].as_str().unwrap()).into();
        bucket_recs.push(max_rec);
    }

    bucket_recs
}

fn process_summary_data_point(
    rec: &mut json::Value,
    data_point: &SummaryDataPoint,
) -> Vec<serde_json::Value> {
    if no_recorded_value(data_point.flags) {
        return vec![];
    }
    let mut bucket_recs = vec![];

    insert_attributes(rec, &data_point.attributes);
    rec[TIMESTAMP_COL_NAME] = (data_point.time_unix_nano / 1000).into();
    rec["start_time"] = data_point.start_time_unix_nano.to_string().into();
    rec["flag"] = data_point_flag(data_point.flags).into();
    // add count record
    let mut count_rec = rec.clone();
    count_rec[VALUE_LABEL] = (data_point.count as f64).into();
    count_rec[NAME_LABEL] = format!("{}_count", count_rec[NAME_LABEL].as_str().unwrap()).into();
    bucket_recs.push(count_rec);

    // add sum record -- `sum` is a plain f64 here, so it can only be dropped for NaN
    if let Some(sum) = super::metric_value(data_point.sum) {
        let mut sum_rec = rec.clone();
        sum_rec[VALUE_LABEL] = sum;
        sum_rec[NAME_LABEL] = format!("{}_sum", sum_rec[NAME_LABEL].as_str().unwrap()).into();
        bucket_recs.push(sum_rec);
    }

    // add bucket records -- a summary reports NaN for a quantile with no observations, and
    // an absent series is how Prometheus itself represents "no data"
    for value in &data_point.quantile_values {
        let Some(quantile_value) = super::metric_value(value.value) else {
            continue;
        };
        let mut bucket_rec = rec.clone();
        bucket_rec[VALUE_LABEL] = quantile_value;
        bucket_rec["quantile"] = value.quantile.to_string().into();
        bucket_recs.push(bucket_rec);
    }
    bucket_recs
}

/// One row per exemplar for the metric's exemplar stream: the point's labels, the exemplar's
/// own value and time, and the `exemplars` string the exemplar loader parses.
fn exemplar_records(rec: &json::Value, exemplars: &[Exemplar]) -> Vec<json::Value> {
    let Some(labels) = rec.as_object() else {
        return vec![];
    };
    exemplars
        .iter()
        .filter_map(|exemplar| {
            let entry = exemplar_entry(exemplar)?;
            let mut row = labels.clone();
            for key in [VALUE_LABEL, "start_time", "flag"] {
                row.remove(key);
            }
            row.insert(VALUE_LABEL.to_string(), entry[VALUE_LABEL].clone());
            row.insert(
                TIMESTAMP_COL_NAME.to_string(),
                entry[TIMESTAMP_COL_NAME].clone(),
            );
            row.insert(
                EXEMPLARS_LABEL.to_string(),
                json::Value::String(json::Value::Array(vec![entry]).to_string()),
            );
            let hash = super::signature_without_labels(&row, METRICS_HASH_EXCLUDED_LABELS);
            row.insert(HASH_LABEL.to_string(), json::Value::Number(hash.into()));
            Some(json::Value::Object(row))
        })
        .collect()
}

/// An exemplar as the exemplar loader reads it; `None` without a value, which nothing can plot.
fn exemplar_entry(exemplar: &Exemplar) -> Option<json::Value> {
    let value = get_exemplar_val(&exemplar.value);
    if value.is_null() {
        return None;
    }
    let mut entry = json::json!({});
    for attr in &exemplar.filtered_attributes {
        entry[attr.key.as_str()] = get_val(&attr.value.as_ref());
    }
    entry[VALUE_LABEL] = value;
    entry[TIMESTAMP_COL_NAME] = (exemplar.time_unix_nano / 1000).into();

    match TraceId::from_bytes(exemplar.trace_id.as_slice().try_into().unwrap_or_default()) {
        TraceId::INVALID => {}
        trace_id => entry["trace_id"] = trace_id.to_string().into(),
    };
    match SpanId::from_bytes(exemplar.span_id.as_slice().try_into().unwrap_or_default()) {
        SpanId::INVALID => {}
        span_id => entry["span_id"] = span_id.to_string().into(),
    };
    Some(entry)
}

/// Writes each attribute under its formatted name, a repeated name overwriting in place.
fn insert_attributes(rec: &mut json::Value, attributes: &[KeyValue]) {
    let json::Value::Object(map) = rec else {
        unreachable!("a metric record is always an object")
    };
    for attr in attributes {
        // `rec[name]` would copy the already-owned formatted name once more
        map.insert(format_label_name(&attr.key), get_val(&attr.value.as_ref()));
    }
}

/// Rewrites a label slot in place, keeping the strings' capacity.
fn fill(slot: &mut (String, String), name: &str, value: &str) {
    slot.0.clear();
    slot.0.push_str(name);
    slot.1.clear();
    slot.1.push_str(value);
}

fn data_point_flag(flags: u32) -> &'static str {
    if no_recorded_value(flags) {
        DataPointFlags::NoRecordedValueMask.as_str_name()
    } else {
        DataPointFlags::DoNotUse.as_str_name()
    }
}

/// A point carrying `NO_RECORDED_VALUE` marks a gap: a staleness marker.
fn no_recorded_value(flags: u32) -> bool {
    flags & (DataPointFlags::NoRecordedValueMask as u32) != 0
}

fn aggregation_temporality_str(val: i32) -> &'static str {
    match val {
        0 => AggregationTemporality::Unspecified.as_str_name(),
        1 => AggregationTemporality::Delta.as_str_name(),
        2 => AggregationTemporality::Cumulative.as_str_name(),
        _ => AggregationTemporality::Unspecified.as_str_name(),
    }
}

fn process_aggregation_temporality(rec: &mut json::Value, val: i32) {
    rec["aggregation_temporality"] = aggregation_temporality_str(val).into();
}

fn format_response(
    mut partial_success: ExportMetricsPartialSuccess,
    req_type: OtlpRequestType,
) -> Result<HttpResponse, anyhow::Error> {
    let partial = partial_success.rejected_data_points > 0;

    let res = if partial {
        log::error!(
            "[METRICS:OTLP] Partial success: {}, error: {}",
            partial_success.rejected_data_points,
            partial_success.error_message
        );
        if partial_success.error_message.is_empty() {
            partial_success.error_message =
                "Some data points were rejected due to exceeding the allowed retention period"
                    .to_string();
        }
        ExportMetricsServiceResponse {
            partial_success: Some(partial_success),
        }
    } else {
        ExportMetricsServiceResponse::default()
    };

    Ok(otlp_export_response(&res, req_type))
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, sync::Arc};

    use config::meta::promql::{Metadata, MetricType};
    use datafusion::arrow::{
        array::{Array, Float64Array, Int64Array, StringArray, UInt64Array},
        datatypes::{DataType, Field, Schema},
    };
    use opentelemetry_proto::tonic::metrics::v1::{
        AggregationTemporality, Exemplar, HistogramDataPoint, Metric, NumberDataPoint,
    };
    use serde_json::json;

    use super::*;

    /// No target downscaling: the producer's scale is emitted as is, capped only by the valve.
    fn lim(max_buckets: usize) -> native_histogram::ExpansionLimits {
        native_histogram::ExpansionLimits {
            target_schema: 8,
            max_buckets,
        }
    }

    fn process_gauge(
        rec: &json::Value,
        gauge: &Gauge,
        metadata: Metadata,
        prom_meta: &mut HashMap<String, String>,
    ) -> Vec<serde_json::Value> {
        prepare_gauge(metadata, prom_meta);
        number_point_records(rec, &gauge.data_points)
    }

    fn prepare_sum(
        rec: &mut json::Value,
        sum: &Sum,
        metadata: Metadata,
        prom_meta: &mut HashMap<String, String>,
    ) {
        let (temporality, is_monotonic) = prepare_sum_metadata(sum, metadata, prom_meta);
        rec["aggregation_temporality"] = temporality.into();
        rec["is_monotonic"] = is_monotonic.into();
    }

    fn process_sum(
        rec: &mut json::Value,
        sum: &Sum,
        metadata: Metadata,
        prom_meta: &mut HashMap<String, String>,
    ) -> Vec<serde_json::Value> {
        prepare_sum(rec, sum, metadata, prom_meta);
        number_point_records(rec, &sum.data_points)
    }

    fn create_test_gauge_metric(name: &str, value: f64) -> Metric {
        Metric {
            name: name.to_string(),
            description: "Test gauge metric".to_string(),
            unit: "test_unit".to_string(),
            metadata: vec![],
            data: Some(Data::Gauge(opentelemetry_proto::tonic::metrics::v1::Gauge {
                data_points: vec![NumberDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000, // 2022-01-01 00:00:00 UTC
                    exemplars: vec![],
                    flags: 0,
                    value: Some(opentelemetry_proto::tonic::metrics::v1::number_data_point::Value::AsDouble(value)),
                }],
            })),
        }
    }

    fn create_test_sum_metric(name: &str, value: f64, is_monotonic: bool) -> Metric {
        Metric {
            name: name.to_string(),
            description: "Test sum metric".to_string(),
            unit: "test_unit".to_string(),
            metadata: vec![],
            data: Some(Data::Sum(opentelemetry_proto::tonic::metrics::v1::Sum {
                data_points: vec![NumberDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    exemplars: vec![],
                    flags: 0,
                    value: Some(
                        opentelemetry_proto::tonic::metrics::v1::number_data_point::Value::AsDouble(
                            value,
                        ),
                    ),
                }],
                aggregation_temporality: AggregationTemporality::Cumulative as i32,
                is_monotonic,
            })),
        }
    }

    fn create_test_histogram_metric(name: &str, counts: Vec<u64>, bounds: Vec<f64>) -> Metric {
        Metric {
            name: name.to_string(),
            description: "Test histogram metric".to_string(),
            unit: "test_unit".to_string(),
            metadata: vec![],
            data: Some(Data::Histogram(
                opentelemetry_proto::tonic::metrics::v1::Histogram {
                    data_points: vec![HistogramDataPoint {
                        attributes: vec![],
                        start_time_unix_nano: 0,
                        time_unix_nano: 1640995200000000000,
                        exemplars: vec![],
                        flags: 0,
                        count: counts.iter().sum(),
                        sum: Some(100.0),
                        bucket_counts: counts,
                        explicit_bounds: bounds,
                        min: Some(0.0),
                        max: Some(100.0),
                    }],
                    aggregation_temporality: AggregationTemporality::Cumulative as i32,
                },
            )),
        }
    }

    fn create_test_exponential_histogram_metric(name: &str) -> Metric {
        Metric {
            name: name.to_string(),
            description: "Test exponential histogram metric".to_string(),
            unit: "test_unit".to_string(),
            metadata: vec![],
            data: Some(Data::ExponentialHistogram(opentelemetry_proto::tonic::metrics::v1::ExponentialHistogram {
                data_points: vec![opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    exemplars: vec![],
                    flags: 0,
                    count: 100,
                    sum: Some(100.0),
                    min: Some(0.0),
                    max: Some(100.0),
                    scale: 0,
                    zero_count: 10,
                    zero_threshold: 0.0,
                    positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                        offset: 0,
                        bucket_counts: vec![50, 30, 20],
                    }),
                    negative: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                        offset: 0,
                        bucket_counts: vec![0],
                    }),
                }],
                aggregation_temporality: AggregationTemporality::Cumulative as i32,
            })),
        }
    }

    fn create_test_summary_metric(name: &str) -> Metric {
        Metric {
            name: name.to_string(),
            description: "Test summary metric".to_string(),
            unit: "test_unit".to_string(),
            metadata: vec![],
            data: Some(Data::Summary(opentelemetry_proto::tonic::metrics::v1::Summary {
                data_points: vec![opentelemetry_proto::tonic::metrics::v1::SummaryDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    flags: 0,
                    count: 100,
                    sum: 100.0,
                    quantile_values: vec![
                        opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile {
                            quantile: 0.5,
                            value: 50.0,
                        },
                        opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile {
                            quantile: 0.95,
                            value: 95.0,
                        },
                    ],
                }],
            })),
        }
    }

    #[test]
    fn test_process_gauge() {
        let metric = create_test_gauge_metric("test_gauge", 42.5);
        let rec = json!({
            "__name__": "test_gauge",
            "__type__": "gauge"
        });
        let metadata = Metadata {
            metric_type: MetricType::Unknown,
            metric_family_name: "test_gauge".to_string(),
            help: "Test gauge metric".to_string(),
            unit: "test_unit".to_string(),
        };
        let mut prom_meta: HashMap<String, String> = HashMap::new();

        if let Some(Data::Gauge(gauge)) = &metric.data {
            let result = process_gauge(&rec, gauge, metadata, &mut prom_meta);

            // Verify the processed data
            assert!(!result.is_empty());
            let metadata = prom_meta
                .get(METADATA_LABEL)
                .and_then(|meta_str| serde_json::from_str::<Metadata>(meta_str).ok())
                .unwrap();
            let processed_data = &result[0];
            assert_eq!(processed_data["__name__"], "test_gauge");
            assert_eq!(processed_data["__type__"], "gauge");
            assert_eq!(processed_data["value"], 42.5);
            assert_eq!(metadata.metric_type, MetricType::Gauge);
        } else {
            panic!("Expected gauge metric");
        }
    }

    #[test]
    fn test_process_sum() {
        let metric = create_test_sum_metric("test_counter", 100.0, true);
        let mut rec = json!({
            "__name__": "test_counter",
            "__type__": "counter"
        });
        let metadata = Metadata {
            metric_type: MetricType::Unknown,
            metric_family_name: "test_counter".to_string(),
            help: "Test counter metric".to_string(),
            unit: "test_unit".to_string(),
        };
        let mut prom_meta: HashMap<String, String> = HashMap::new();

        if let Some(Data::Sum(sum)) = &metric.data {
            let result = process_sum(&mut rec, sum, metadata, &mut prom_meta);

            // Verify the processed data
            assert!(!result.is_empty());
            let metadata = prom_meta
                .get(METADATA_LABEL)
                .and_then(|meta_str| serde_json::from_str::<Metadata>(meta_str).ok())
                .unwrap();
            let processed_data = &result[0];
            assert_eq!(processed_data["__name__"], "test_counter");
            assert_eq!(processed_data["__type__"], "counter");
            assert_eq!(processed_data["value"], 100.0);
            assert_eq!(metadata.metric_type, MetricType::Counter);
            assert_eq!(processed_data["is_monotonic"], "true");
        } else {
            panic!("Expected sum metric");
        }
    }

    #[test]
    fn test_process_histogram() {
        let metric = create_test_histogram_metric(
            "test_histogram",
            vec![10, 20, 30],
            vec![10.0, 20.0, 30.0],
        );
        let mut rec = json!({
            "__name__": "test_histogram",
            "__type__": "histogram"
        });
        let metadata = Metadata {
            metric_type: MetricType::Unknown,
            metric_family_name: "test_histogram".to_string(),
            help: "Test histogram metric".to_string(),
            unit: "test_unit".to_string(),
        };
        let mut prom_meta: HashMap<String, String> = HashMap::new();

        if let Some(Data::Histogram(hist)) = &metric.data {
            let (result, _) = process_histogram(&mut rec, hist, metadata, &mut prom_meta);

            // Verify the processed data
            assert!(!result.is_empty());
            let metadata = prom_meta
                .get(METADATA_LABEL)
                .and_then(|meta_str| serde_json::from_str::<Metadata>(meta_str).ok())
                .unwrap();
            assert_eq!(metadata.metric_type, MetricType::Histogram);

            // Should have count, sum, min, max, and bucket records
            assert!(result.len() >= 4);
        } else {
            panic!("Expected histogram metric");
        }
    }

    #[test]
    fn test_process_exponential_histogram() {
        let metric = create_test_exponential_histogram_metric("test_exp_histogram");
        let mut rec = json!({
            "__name__": "test_exp_histogram",
            "__type__": "exponential_histogram"
        });
        let metadata = Metadata {
            metric_type: MetricType::Unknown,
            metric_family_name: "test_exp_histogram".to_string(),
            help: "Test exponential histogram metric".to_string(),
            unit: "test_unit".to_string(),
        };
        let mut prom_meta: HashMap<String, String> = HashMap::new();

        if let Some(Data::ExponentialHistogram(hist)) = &metric.data {
            let (result, _) =
                process_exponential_histogram(&mut rec, hist, metadata, &mut prom_meta);

            // Verify the processed data
            assert!(!result.is_empty());
            let metadata = prom_meta
                .get(METADATA_LABEL)
                .and_then(|meta_str| serde_json::from_str::<Metadata>(meta_str).ok())
                .unwrap();
            assert_eq!(metadata.metric_type, MetricType::ExponentialHistogram);
        } else {
            panic!("Expected exponential histogram metric");
        }
    }

    #[test]
    fn test_process_summary() {
        let metric = create_test_summary_metric("test_summary");
        let rec = json!({
            "__name__": "test_summary",
            "__type__": "summary"
        });
        let metadata = Metadata {
            metric_type: MetricType::Unknown,
            metric_family_name: "test_summary".to_string(),
            help: "Test summary metric".to_string(),
            unit: "test_unit".to_string(),
        };
        let mut prom_meta: HashMap<String, String> = HashMap::new();

        if let Some(Data::Summary(summary)) = &metric.data {
            let result = process_summary(&rec, summary, metadata, &mut prom_meta);

            // Verify the processed data
            assert!(!result.is_empty());
            let metadata = prom_meta
                .get(METADATA_LABEL)
                .and_then(|meta_str| serde_json::from_str::<Metadata>(meta_str).ok())
                .unwrap();
            assert_eq!(metadata.metric_type, MetricType::Summary);
        } else {
            panic!("Expected summary metric");
        }
    }

    #[test]
    fn test_process_data_point() {
        let mut rec = json!({
            "__name__": "test_metric",
            "__type__": "gauge"
        });
        let data_point = NumberDataPoint {
            attributes: vec![],
            start_time_unix_nano: 0,
            time_unix_nano: 1640995200000000000,
            exemplars: vec![],
            flags: 0,
            value: Some(
                opentelemetry_proto::tonic::metrics::v1::number_data_point::Value::AsDouble(42.0),
            ),
        };

        assert!(process_data_point(&mut rec, &data_point));

        // Verify the processed data
        assert_eq!(rec["value"], 42.0);
        assert!(rec.get("_timestamp").is_some());
        assert!(rec.get("start_time").is_some());
        assert!(rec.get("flag").is_some());
    }

    #[test]
    fn test_process_hist_data_point() {
        let rec = json!({
            "__name__": "test_histogram",
            "__type__": "histogram"
        });
        let data_point = HistogramDataPoint {
            attributes: vec![],
            start_time_unix_nano: 0,
            time_unix_nano: 1640995200000000000,
            exemplars: vec![],
            flags: 0,
            count: 100,
            sum: Some(100.0),
            bucket_counts: vec![10, 20, 30],
            explicit_bounds: vec![10.0, 20.0, 30.0],
            min: Some(0.0),
            max: Some(100.0),
        };

        let result = process_hist_data_point(&mut rec.clone(), &data_point);

        // Verify the processed data
        assert!(!result.is_empty());
        // Should have count, sum, min, max, and bucket records
        assert!(result.len() >= 4);

        // Check count record
        let count_rec = &result[0];
        assert!(count_rec["__name__"].as_str().unwrap().ends_with("_count"));
        assert_eq!(count_rec["value"], json!(100.0));

        // Check sum record
        let sum_rec = &result[1];
        assert!(sum_rec["__name__"].as_str().unwrap().ends_with("_sum"));
        assert_eq!(sum_rec["value"], json!(100.0));
    }

    #[test]
    fn test_process_hist_data_point_skips_missing_optional_stats() {
        let mut rec = json!({
            "__name__": "test_histogram",
            "__type__": "histogram"
        });
        let data_point = HistogramDataPoint {
            attributes: vec![],
            start_time_unix_nano: 0,
            time_unix_nano: 1640995200000000000,
            exemplars: vec![],
            flags: 0,
            count: 100,
            sum: None,
            bucket_counts: vec![10, 20],
            explicit_bounds: vec![10.0],
            min: None,
            max: None,
        };

        let result = process_hist_data_point(&mut rec, &data_point);
        let metric_names: Vec<&str> = result
            .iter()
            .map(|r| r[NAME_LABEL].as_str().unwrap_or(""))
            .collect();

        assert!(metric_names.contains(&"test_histogram_count"));
        assert!(metric_names.contains(&"test_histogram_bucket"));
        assert!(!metric_names.contains(&"test_histogram_sum"));
        assert!(!metric_names.contains(&"test_histogram_min"));
        assert!(!metric_names.contains(&"test_histogram_max"));
        // `!is_null()`, not `.get(..).is_some()`: a null value is still `Some(&Value::Null)`.
        // The writers are held to this across NaN inputs in `test_no_writer_emits_a_null_value`.
        assert!(result.iter().all(|r| !r[VALUE_LABEL].is_null()));
    }

    #[test]
    fn test_process_exp_hist_data_point() {
        let mut rec = json!({
            "__name__": "test_exp_histogram",
            "__type__": "exponential_histogram"
        });
        let data_point = opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
            attributes: vec![],
            start_time_unix_nano: 0,
            time_unix_nano: 1640995200000000000,
            exemplars: vec![],
            flags: 0,
            count: 100,
            sum: Some(100.0),
            min: Some(0.0),
            max: Some(100.0),
            scale: 0,
            zero_count: 10,
            zero_threshold: 0.0,
            positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                offset: 0,
                bucket_counts: vec![50, 30, 20],
            }),
            negative: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                offset: 0,
                bucket_counts: vec![0],
            }),
        };

        let result = process_exp_hist_data_point(&mut rec, &data_point, lim(16));

        let count_rec = &result[0];
        assert!(count_rec["__name__"].as_str().unwrap().ends_with("_count"));
        assert_eq!(count_rec["value"], json!(100.0));

        // the explicitly empty negative bucket (-2, -1] keeps its `le` series
        let buckets: Vec<(&str, f64)> = result
            .iter()
            .filter(|r| r["__name__"].as_str().unwrap().ends_with("_bucket"))
            .map(|r| (r["le"].as_str().unwrap(), r["value"].as_f64().unwrap()))
            .collect();
        assert_eq!(
            buckets,
            vec![
                ("-2", 0.0),
                ("-1", 0.0),
                ("0", 10.0),
                ("1", 10.0),
                ("2", 60.0),
                ("4", 90.0),
                ("8", 110.0),
                ("inf", 110.0),
            ]
        );
    }

    #[test]
    fn test_process_summary_data_point() {
        let mut rec = json!({
            "__name__": "test_summary",
            "__type__": "summary"
        });
        let data_point = opentelemetry_proto::tonic::metrics::v1::SummaryDataPoint {
            attributes: vec![],
            start_time_unix_nano: 0,
            time_unix_nano: 1640995200000000000,
            flags: 0,
            count: 100,
            sum: 100.0,
            quantile_values: vec![
                opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile {
                    quantile: 0.5,
                    value: 50.0,
                },
                opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile {
                    quantile: 0.95,
                    value: 95.0,
                },
            ],
        };

        let result = process_summary_data_point(&mut rec, &data_point);

        // Verify the processed data
        assert!(!result.is_empty());
        // Should have count, sum, and quantile records
        assert!(result.len() >= 2);

        // Check count record
        let count_rec = &result[0];
        assert!(count_rec["__name__"].as_str().unwrap().ends_with("_count"));
        assert_eq!(count_rec["value"], json!(100.0));

        // Check sum record
        let sum_rec = &result[1];
        assert!(sum_rec["__name__"].as_str().unwrap().ends_with("_sum"));
        assert_eq!(sum_rec["value"], json!(100.0));
    }

    #[test]
    fn test_exemplar_records_are_rows_of_the_exemplar_stream() {
        let rec = json!({
            "__name__": "test_metric",
            "host": "a",
            "value": 7.0,
            "start_time": "1",
            "flag": "0",
            "_timestamp": 5
        });
        let exemplar = Exemplar {
            filtered_attributes: vec![],
            time_unix_nano: 1640995200000000000,
            value: Some(opentelemetry_proto::tonic::metrics::v1::exemplar::Value::AsDouble(42.0)),
            span_id: vec![],
            trace_id: vec![],
        };
        let no_value = Exemplar {
            value: None,
            ..exemplar.clone()
        };

        let rows = exemplar_records(&rec, &[exemplar, no_value]);

        assert_eq!(rows.len(), 1);
        let row = rows[0].as_object().unwrap();
        assert_eq!(row["__name__"], "test_metric");
        assert_eq!(row["host"], "a");
        assert_eq!(row[VALUE_LABEL], 42.0);
        assert_eq!(row[TIMESTAMP_COL_NAME], 1640995200000000i64);
        assert!(row.get("start_time").is_none() && row.get("flag").is_none());
        let stored: Vec<json::Value> =
            json::from_str(row[EXEMPLARS_LABEL].as_str().unwrap()).unwrap();
        assert_eq!(
            stored,
            vec![json!({"value": 42.0, "_timestamp": 1640995200000000i64})]
        );
        // the row hashes as the series the point belongs to
        let mut series = rec.as_object().unwrap().clone();
        series.remove(VALUE_LABEL);
        assert_eq!(
            row[HASH_LABEL],
            json!(super::super::signature_without_labels(
                &series,
                METRICS_HASH_EXCLUDED_LABELS
            ))
        );
    }

    fn string_attr(key: &str, value: &str) -> KeyValue {
        use opentelemetry_proto::tonic::common::v1::{AnyValue, any_value};
        KeyValue {
            key: key.to_string(),
            key_strindex: 0,
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue(value.to_string())),
            }),
        }
    }

    fn typed_attr(
        key: &str,
        value: Option<opentelemetry_proto::tonic::common::v1::any_value::Value>,
    ) -> KeyValue {
        KeyValue {
            key: key.to_string(),
            key_strindex: 0,
            value: Some(opentelemetry_proto::tonic::common::v1::AnyValue { value }),
        }
    }

    fn number_point(attributes: Vec<KeyValue>, value: f64, second: u64) -> NumberDataPoint {
        NumberDataPoint {
            attributes,
            start_time_unix_nano: 1_000_000_000,
            time_unix_nano: (1_788_220_800 + second) * 1_000_000_000,
            value: Some(
                opentelemetry_proto::tonic::metrics::v1::number_data_point::Value::AsDouble(value),
            ),
            exemplars: vec![],
            flags: 0,
        }
    }

    fn batch_rows(entries: Vec<ingester::Entry>) -> Vec<json::Map<String, json::Value>> {
        let mut rows = Vec::new();
        for entry in entries {
            let batch = entry.batch.unwrap();
            for row in 0..batch.num_rows() {
                let mut map = json::Map::new();
                for (field, column) in batch.schema().fields().iter().zip(batch.columns()) {
                    if column.is_null(row) {
                        continue;
                    }
                    let any = column.as_any();
                    let value = if let Some(a) = any.downcast_ref::<StringArray>() {
                        json!(a.value(row))
                    } else if let Some(a) = any.downcast_ref::<Float64Array>() {
                        json!(a.value(row))
                    } else if let Some(a) = any.downcast_ref::<Int64Array>() {
                        json!(a.value(row))
                    } else {
                        json!(any.downcast_ref::<UInt64Array>().unwrap().value(row))
                    };
                    map.insert(field.name().clone(), value);
                }
                rows.push(map);
            }
        }
        rows
    }

    #[test]
    fn test_append_number_points_writes_what_the_json_path_would() {
        use opentelemetry_proto::tonic::common::v1::{KeyValueList, any_value::Value as Any};

        let mut rec = json!({});
        insert_attributes(
            &mut rec,
            &[
                string_attr("service.name", "api"),
                string_attr("region", "eu"),
            ],
        );
        rec["instrumentation_library_name"] = json!("lib");
        rec["instrumentation_library_version"] = json!("1");
        rec[NAME_LABEL] = json!("requests");
        let sum = Sum {
            data_points: vec![],
            aggregation_temporality: 2,
            is_monotonic: true,
        };
        prepare_sum(
            &mut rec,
            &sum,
            Metadata::new("requests"),
            &mut HashMap::new(),
        );

        let nested = Any::KvlistValue(KeyValueList {
            values: vec![string_attr("inner", "x")],
        });
        let mut flagged = number_point(vec![string_attr("host", "b")], 2.0, 1);
        flagged.flags = 1;
        let mut as_int = number_point(vec![string_attr("host", "c")], 0.0, 2);
        as_int.value =
            Some(opentelemetry_proto::tonic::metrics::v1::number_data_point::Value::AsInt(7));
        let mut with_exemplar = number_point(vec![string_attr("host", "d")], 3.0, 3);
        with_exemplar.exemplars = vec![Exemplar {
            filtered_attributes: vec![],
            time_unix_nano: 1,
            value: None,
            span_id: vec![],
            trace_id: vec![],
        }];
        let points = vec![
            number_point(vec![string_attr("host", "a")], 1.5, 0),
            number_point(
                vec![
                    typed_attr("port", Some(Any::IntValue(9100))),
                    typed_attr("ok", Some(Any::BoolValue(true))),
                    typed_attr("ratio", Some(Any::DoubleValue(0.25))),
                ],
                4.0,
                4,
            ),
            // overrides a base label, and two names the record writes over
            number_point(
                vec![
                    string_attr("region", "us"),
                    string_attr("start_time", "x"),
                    string_attr("Host.Name", "e"),
                ],
                5.0,
                5,
            ),
            flagged,
            as_int,
            number_point(vec![string_attr("host", "nan")], f64::NAN, 6),
            // an exemplar rides in its own stream, so the point itself still goes to arrow
            with_exemplar,
            // each of these must be left to the JSON path
            number_point(vec![typed_attr("kv", Some(nested))], 6.0, 7),
            number_point(vec![typed_attr("unset", None)], 7.0, 8),
            number_point(vec![string_attr("__name__", "elsewhere")], 8.0, 9),
            number_point(vec![string_attr("value", "shadow")], 9.0, 10),
            number_point(vec![string_attr("not_in_schema", "x")], 10.0, 11),
        ];

        let json_records: Vec<json::Value> = number_point_records(&rec, &points)
            .into_iter()
            .map(|record| flatten_record(record).unwrap())
            .collect();
        let columns = [
            "service_name",
            "region",
            "instrumentation_library_name",
            "instrumentation_library_version",
            "__name__",
            "aggregation_temporality",
            "is_monotonic",
            "host",
            "port",
            "ok",
            "ratio",
            "host_name",
            "start_time",
            "flag",
            "kv_inner",
            "unset",
        ];
        let mut fields: Vec<Field> = columns
            .iter()
            .map(|name| Field::new(*name, DataType::Utf8, true))
            .collect();
        fields.push(Field::new(VALUE_LABEL, DataType::Float64, true));
        fields.push(Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false));
        fields.push(Field::new(HASH_LABEL, DataType::UInt64, true));
        let mut columnar = ColumnarStream::for_schema(&Arc::new(Schema::new(fields))).unwrap();

        let rejected: Vec<json::Value> = append_number_points(&mut columnar, &rec, &points)
            .into_iter()
            .map(|record| flatten_record(record).unwrap())
            .collect();
        let entries = columnar.into_entries("org", "requests").unwrap();
        let written_size: usize = entries.iter().map(|entry| entry.data_size).sum();
        let written = batch_rows(entries);

        assert_eq!(rejected, json_records[json_records.len() - 5..]);
        let accepted = &json_records[..json_records.len() - 5];
        // the flagged point is a stale marker, written on both paths
        assert_eq!(written.len(), 6);
        for (row, record) in written.iter().zip(accepted) {
            assert_eq!(row, record.as_object().unwrap());
        }
        let expected_size: usize = accepted.iter().map(json::estimate_json_bytes).sum();
        assert_eq!(written_size, expected_size);
    }

    #[test]
    fn test_number_point_exemplar_records_come_from_the_point_record() {
        let mut rec = json!({});
        insert_attributes(&mut rec, &[string_attr("region", "eu")]);
        rec[NAME_LABEL] = json!("requests");
        let mut point = number_point(vec![string_attr("host", "a")], 1.5, 0);
        point.exemplars = vec![Exemplar {
            filtered_attributes: vec![],
            time_unix_nano: point.time_unix_nano - 1_000_000_000,
            value: Some(opentelemetry_proto::tonic::metrics::v1::exemplar::Value::AsInt(3)),
            span_id: vec![2; 8],
            trace_id: vec![1; 16],
        }];
        let plain = number_point(vec![string_attr("host", "b")], 2.5, 1);

        let rows = number_point_exemplar_records(&rec, &[plain, point.clone()]);

        assert_eq!(rows.len(), 1);
        let row = rows[0].as_object().unwrap();
        assert_eq!(row["region"], "eu");
        assert_eq!(row["host"], "a");
        assert_eq!(row[VALUE_LABEL], 3.0);
        assert_eq!(
            row[TIMESTAMP_COL_NAME],
            ((point.time_unix_nano - 1_000_000_000) / 1000) as i64
        );
        let sample = &number_point_records(&rec, &[point])[0];
        assert_eq!(row[HASH_LABEL], sample[HASH_LABEL]);
    }

    #[test]
    fn test_flatten_record_matches_a_full_flatten() {
        let records = [
            json!({"__name__": "m", "host": "a", "value": 1.0, "_timestamp": 5}),
            json!({"__name__": "m", "host": null, "value": 1.0, "_timestamp": 5}),
            json!({"__name__": "m", "Host.Name": "a", "value": 1.0, "_timestamp": 5}),
            json!({"__name__": "m", "kv": {"Inner": "x", "gone": null}, "value": 1.0}),
            json!({"__name__": "m", "list": ["x", 1], "empty": null, "value": 1.0}),
        ];
        for record in records {
            // an empty list makes flatten rebuild the record, which is what drops its nulls
            let mut rebuilt = record.clone();
            rebuilt["_rebuild"] = json!([]);
            assert_eq!(
                flatten_record(record.clone()).unwrap(),
                flatten::flatten(rebuilt).unwrap(),
                "{record}"
            );
        }
    }

    #[test]
    fn test_process_aggregation_temporality() {
        let mut rec = json!({
            "__name__": "test_metric",
            "__type__": "gauge"
        });

        // Test Cumulative
        process_aggregation_temporality(&mut rec, AggregationTemporality::Cumulative as i32);
        assert_eq!(
            rec["aggregation_temporality"],
            "AGGREGATION_TEMPORALITY_CUMULATIVE"
        );

        // Test Delta
        process_aggregation_temporality(&mut rec, AggregationTemporality::Delta as i32);
        assert_eq!(
            rec["aggregation_temporality"],
            "AGGREGATION_TEMPORALITY_DELTA"
        );

        // Test unknown value
        process_aggregation_temporality(&mut rec, 999);
        assert_eq!(
            rec["aggregation_temporality"],
            "AGGREGATION_TEMPORALITY_UNSPECIFIED"
        );
    }

    #[tokio::test]
    async fn test_format_response() {
        let partial_success = ExportMetricsPartialSuccess {
            rejected_data_points: 5,
            error_message: "Some data points were rejected".to_string(),
        };

        let response = format_response(partial_success, OtlpRequestType::HttpJson).unwrap();
        assert_eq!(response.status(), http::StatusCode::OK);
        assert_eq!(
            response.headers()[http::header::CONTENT_TYPE],
            crate::common::meta::http::CONTENT_TYPE_JSON
        );
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: json::Value = json::from_slice(&body).unwrap();
        assert_eq!(
            body,
            json::json!({
                "partialSuccess": {
                    "rejectedDataPoints": "5",
                    "errorMessage": "Some data points were rejected"
                }
            })
        );
    }

    #[tokio::test]
    async fn test_format_response_json_partial_success_default_message() {
        let partial_success = ExportMetricsPartialSuccess {
            rejected_data_points: 3,
            error_message: String::new(),
        };

        let response = format_response(partial_success, OtlpRequestType::HttpJson).unwrap();
        assert_eq!(response.status(), http::StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: json::Value = json::from_slice(&body).unwrap();
        assert_eq!(body["partialSuccess"]["rejectedDataPoints"], "3");
        assert!(
            body["partialSuccess"]["errorMessage"]
                .as_str()
                .unwrap()
                .contains("retention period")
        );
    }

    #[test]
    fn test_format_response_success() {
        let partial_success = ExportMetricsPartialSuccess {
            rejected_data_points: 0,
            error_message: "".to_string(),
        };

        let response = format_response(partial_success, OtlpRequestType::HttpJson);
        assert!(response.is_ok());

        let http_response = response.unwrap();
        assert_eq!(http_response.status(), http::StatusCode::OK);
    }

    #[test]
    fn test_format_response_protobuf() {
        let partial_success = ExportMetricsPartialSuccess {
            rejected_data_points: 0,
            error_message: "".to_string(),
        };

        let response = format_response(partial_success, OtlpRequestType::HttpProtobuf);
        assert!(response.is_ok());

        let http_response = response.unwrap();
        assert_eq!(http_response.status(), http::StatusCode::OK);
        assert_eq!(
            http_response.headers().get("content-type").unwrap(),
            "application/x-protobuf"
        );
    }

    #[test]
    fn test_metric_with_attributes() {
        let metric = create_test_gauge_metric("test_metric_with_attrs", 42.0);
        let rec = json!({
            "__name__": "test_metric_with_attrs",
            "__type__": "gauge"
        });
        let metadata = Metadata {
            metric_type: MetricType::Unknown,
            metric_family_name: "test_metric_with_attrs".to_string(),
            help: "Test metric with attributes".to_string(),
            unit: "test_unit".to_string(),
        };
        let mut prom_meta: HashMap<String, String> = HashMap::new();

        if let Some(Data::Gauge(gauge)) = &metric.data {
            let result = process_gauge(&rec, gauge, metadata, &mut prom_meta);

            // Verify the processed data has required fields
            assert!(!result.is_empty());
            let processed_data = &result[0];
            assert!(processed_data.get("__name__").is_some());
            assert!(processed_data.get("__type__").is_some());
            assert!(processed_data.get("value").is_some());
            assert!(processed_data.get("_timestamp").is_some());
        } else {
            panic!("Expected gauge metric");
        }
    }

    #[test]
    fn test_empty_metrics_handling() {
        let empty_metric = Metric {
            name: "empty_metric".to_string(),
            description: "Empty metric".to_string(),
            unit: "test_unit".to_string(),
            metadata: vec![],
            data: None,
        };

        // This should handle empty data gracefully
        // The actual behavior depends on the implementation
        assert!(empty_metric.data.is_none());
    }

    #[test]
    fn test_batch_min_timestamp() {
        // min of multiple values
        let json_data = vec![
            serde_json::Map::from_iter([(TIMESTAMP_COL_NAME.to_string(), json!(1i64))]),
            serde_json::Map::from_iter([(TIMESTAMP_COL_NAME.to_string(), json!(2i64))]),
            serde_json::Map::from_iter([(TIMESTAMP_COL_NAME.to_string(), json!(3i64))]),
        ];
        assert_eq!(batch_min_timestamp(&json_data, 42), 1i64);

        // first element doesn't have a timestamp, returns the last
        let json_data_with_one_timestamp = vec![
            serde_json::Map::from_iter([("value".to_string(), json!(1))]),
            serde_json::Map::from_iter([(TIMESTAMP_COL_NAME.to_string(), json!(2i64))]),
        ];
        assert_eq!(batch_min_timestamp(&json_data_with_one_timestamp, 42), 2i64);

        // no records have a timestamp, returns default
        let json_data_with_no_timestamp = vec![
            serde_json::Map::from_iter([("value".to_string(), json!(1))]),
            serde_json::Map::from_iter([("value".to_string(), json!(2))]),
        ];
        assert_eq!(batch_min_timestamp(&json_data_with_no_timestamp, 42), 42i64);
    }

    mod protobuf_json_tests {
        use bytes::Bytes;
        use prost::Message;

        use super::*;

        #[test]
        fn test_decode_invalid_protobuf() {
            let invalid_data = Bytes::from("invalid protobuf data");
            let result = ExportMetricsServiceRequest::decode(invalid_data);
            assert!(result.is_err());
        }

        #[test]
        fn test_decode_valid_protobuf() {
            let request = ExportMetricsServiceRequest::default();
            let mut encoded = Vec::new();
            request.encode(&mut encoded).unwrap();

            let decoded = ExportMetricsServiceRequest::decode(encoded.as_slice());
            assert!(decoded.is_ok());
        }

        #[test]
        fn test_decode_invalid_json() {
            let invalid_json = r#"{"invalid": json structure"#;
            let result =
                serde_json::from_slice::<ExportMetricsServiceRequest>(invalid_json.as_bytes());
            assert!(result.is_err());
        }

        #[test]
        fn test_decode_empty_json() {
            let empty_json = "{}";
            let result =
                serde_json::from_slice::<ExportMetricsServiceRequest>(empty_json.as_bytes());
            // Empty JSON may not be valid for ExportMetricsServiceRequest if it has required fields
            // This test validates error handling for edge cases
            match result {
                Ok(_) => {
                    // If it succeeds, the struct supports empty initialization
                    // Test passes
                }
                Err(_) => {
                    // If it fails, that's expected for structs with required fields
                    // Test passes
                }
            }
        }

        #[test]
        fn test_decode_valid_json() {
            let valid_json = r#"{"resourceMetrics": []}"#;
            let result =
                serde_json::from_slice::<ExportMetricsServiceRequest>(valid_json.as_bytes());
            assert!(result.is_ok());
        }
    }

    mod metric_type_edge_cases {
        use super::*;

        #[test]
        fn test_gauge_with_zero_value() {
            let metric = create_test_gauge_metric("zero_gauge", 0.0);
            let rec = json!({"__name__": "zero_gauge", "__type__": "gauge"});
            let metadata = Metadata {
                metric_family_name: String::new(),
                metric_type: MetricType::Unknown,
                help: String::new(),
                unit: String::new(),
            };
            let mut prom_meta = HashMap::new();

            if let Some(Data::Gauge(gauge)) = &metric.data {
                let result = process_gauge(&rec, gauge, metadata, &mut prom_meta);
                assert!(!result.is_empty());
                assert_eq!(result[0]["value"], 0.0);
            }
        }

        #[test]
        fn test_gauge_with_negative_value() {
            let metric = create_test_gauge_metric("negative_gauge", -42.5);
            let rec = json!({"__name__": "negative_gauge", "__type__": "gauge"});
            let metadata = Metadata {
                metric_family_name: String::new(),
                metric_type: MetricType::Unknown,
                help: String::new(),
                unit: String::new(),
            };
            let mut prom_meta = HashMap::new();

            if let Some(Data::Gauge(gauge)) = &metric.data {
                let result = process_gauge(&rec, gauge, metadata, &mut prom_meta);
                assert!(!result.is_empty());
                assert_eq!(result[0]["value"], -42.5);
            }
        }

        #[test]
        fn test_gauge_with_infinity() {
            let metric = create_test_gauge_metric("infinity_gauge", f64::INFINITY);
            let rec = json!({"__name__": "infinity_gauge", "__type__": "gauge"});
            let metadata = Metadata {
                metric_family_name: String::new(),
                metric_type: MetricType::Unknown,
                help: String::new(),
                unit: String::new(),
            };
            let mut prom_meta = HashMap::new();

            if let Some(Data::Gauge(gauge)) = &metric.data {
                let result = process_gauge(&rec, gauge, metadata, &mut prom_meta);
                assert_eq!(result.len(), 1);
                // an infinity is clamped to the f64 bound, matching the remote-write path.
                // it is never written as JSON null: a null value suppresses the `value`
                // column and takes the whole stream down with it.
                let value = &result[0]["value"];
                assert_eq!(value.as_f64().unwrap(), f64::MAX);
            }
        }

        #[test]
        fn test_sum_non_monotonic() {
            for temporality in [
                AggregationTemporality::Cumulative,
                AggregationTemporality::Delta,
            ] {
                let mut metric = create_test_sum_metric("non_monotonic_sum", 50.0, false);
                if let Some(Data::Sum(sum)) = &mut metric.data {
                    sum.aggregation_temporality = temporality as i32;
                }
                let mut rec = json!({"__name__": "non_monotonic_sum", "__type__": "counter"});
                let metadata = Metadata {
                    metric_family_name: String::new(),
                    metric_type: MetricType::Unknown,
                    help: String::new(),
                    unit: String::new(),
                };
                let mut prom_meta = HashMap::new();

                if let Some(Data::Sum(sum)) = &metric.data {
                    let result = process_sum(&mut rec, sum, metadata, &mut prom_meta);
                    assert!(!result.is_empty());
                    assert_eq!(result[0]["is_monotonic"], "false");
                    let metadata = prom_meta
                        .get(METADATA_LABEL)
                        .and_then(|meta_str| serde_json::from_str::<Metadata>(meta_str).ok())
                        .unwrap();
                    assert_eq!(metadata.metric_type, MetricType::Gauge, "{temporality:?}");
                }
            }
        }

        fn schema_with_type(metric_type: MetricType) -> SchemaCache {
            let meta = Metadata {
                metric_family_name: "m".to_string(),
                metric_type,
                help: String::new(),
                unit: "By".to_string(),
            };
            let metadata = HashMap::from([(
                METADATA_LABEL.to_string(),
                serde_json::to_string(&meta).unwrap(),
            )]);
            SchemaCache::new(Schema::empty().with_metadata(metadata))
        }

        #[test]
        fn test_stored_as_counter() {
            let up_down = create_test_sum_metric("m", 1.0, false);
            let monotonic = create_test_sum_metric("m", 1.0, true);
            let gauge = create_test_gauge_metric("m", 1.0);
            let counter = schema_with_type(MetricType::Counter);
            let stored_gauge = schema_with_type(MetricType::Gauge);
            let no_metadata = SchemaCache::new(Schema::empty());

            assert!(stored_as_counter(&up_down, Some(&counter)));
            assert!(!stored_as_counter(&up_down, Some(&stored_gauge)));
            assert!(!stored_as_counter(&up_down, Some(&no_metadata)));
            assert!(!stored_as_counter(&up_down, None));
            assert!(!stored_as_counter(&monotonic, Some(&counter)));
            assert!(!stored_as_counter(&gauge, Some(&counter)));
        }

        #[test]
        fn test_histogram_empty_buckets() {
            let metric = create_test_histogram_metric("empty_hist", vec![], vec![]);
            let mut rec = json!({"__name__": "empty_hist", "__type__": "histogram"});
            let metadata = Metadata {
                metric_family_name: String::new(),
                metric_type: MetricType::Unknown,
                help: String::new(),
                unit: String::new(),
            };
            let mut prom_meta = HashMap::new();

            if let Some(Data::Histogram(hist)) = &metric.data {
                let (result, _) = process_histogram(&mut rec, hist, metadata, &mut prom_meta);
                // Should still have count, sum, min, max records
                assert!(result.len() >= 4);
            }
        }

        #[test]
        fn test_histogram_single_bucket() {
            let metric = create_test_histogram_metric("single_bucket", vec![100], vec![10.0]);
            let mut rec = json!({"__name__": "single_bucket", "__type__": "histogram"});
            let metadata = Metadata {
                metric_family_name: String::new(),
                metric_type: MetricType::Unknown,
                help: String::new(),
                unit: String::new(),
            };
            let mut prom_meta = HashMap::new();

            if let Some(Data::Histogram(hist)) = &metric.data {
                let (result, _) = process_histogram(&mut rec, hist, metadata, &mut prom_meta);
                // Should have count, sum, min, max, and 1 bucket
                assert_eq!(result.len(), 5);

                // Check that bucket record exists
                let bucket_exists = result
                    .iter()
                    .any(|r| r["__name__"].as_str().unwrap_or("").ends_with("_bucket"));
                assert!(bucket_exists);
            }
        }

        #[test]
        fn test_histogram_many_buckets() {
            let counts = vec![10, 20, 30, 40, 50];
            let bounds = vec![1.0, 2.0, 3.0, 4.0, 5.0];
            let metric = create_test_histogram_metric("many_buckets", counts, bounds);
            let mut rec = json!({"__name__": "many_buckets", "__type__": "histogram"});
            let metadata = Metadata {
                metric_family_name: String::new(),
                metric_type: MetricType::Unknown,
                help: String::new(),
                unit: String::new(),
            };
            let mut prom_meta = HashMap::new();

            if let Some(Data::Histogram(hist)) = &metric.data {
                let (result, _) = process_histogram(&mut rec, hist, metadata, &mut prom_meta);
                // Should have count, sum, min, max, and 5 buckets
                assert_eq!(result.len(), 9);
            }
        }
    }

    mod exemplar_tests {
        use opentelemetry_proto::tonic::{common::v1::*, metrics::v1::exemplar};

        use super::*;

        fn create_test_exemplar_with_trace() -> Exemplar {
            let trace_id = [1u8; 16];
            let span_id = [2u8; 8];

            Exemplar {
                filtered_attributes: vec![KeyValue {
                    key: "service_name".to_string(),
                    value: Some(AnyValue {
                        value: Some(any_value::Value::StringValue("test-service".to_string())),
                    }),
                    ..Default::default()
                }],
                time_unix_nano: 1640995200000000000,
                value: Some(exemplar::Value::AsDouble(42.0)),
                span_id: span_id.to_vec(),
                trace_id: trace_id.to_vec(),
            }
        }

        #[test]
        fn test_exemplar_with_trace_and_span_ids() {
            let entry = exemplar_entry(&create_test_exemplar_with_trace()).unwrap();

            assert_eq!(entry["trace_id"], "01010101010101010101010101010101");
            assert_eq!(entry["span_id"], "0202020202020202");
            assert_eq!(entry["value"], 42.0);
            assert_eq!(entry["service_name"], "test-service");
        }

        #[test]
        fn test_exemplar_with_invalid_trace_id() {
            let mut exemplar = create_test_exemplar_with_trace();
            exemplar.trace_id = vec![0u8; 16];

            let entry = exemplar_entry(&exemplar).unwrap();

            assert!(entry.get("trace_id").is_none());
            assert!(entry.get("span_id").is_some());
        }

        #[test]
        fn test_exemplar_with_invalid_span_id() {
            let mut exemplar = create_test_exemplar_with_trace();
            exemplar.span_id = vec![0u8; 8];

            let entry = exemplar_entry(&exemplar).unwrap();

            assert!(entry.get("span_id").is_none());
            assert!(entry.get("trace_id").is_some());
        }

        #[test]
        fn test_exemplar_with_multiple_attributes() {
            let exemplar = Exemplar {
                filtered_attributes: vec![
                    KeyValue {
                        key: "service".to_string(),
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue("web".to_string())),
                        }),
                        ..Default::default()
                    },
                    KeyValue {
                        key: "count".to_string(),
                        value: Some(AnyValue {
                            value: Some(any_value::Value::IntValue(100)),
                        }),
                        ..Default::default()
                    },
                ],
                time_unix_nano: 1640995200000000000,
                value: Some(exemplar::Value::AsDouble(42.0)),
                span_id: vec![],
                trace_id: vec![],
            };

            let entry = exemplar_entry(&exemplar).unwrap();

            assert_eq!(entry["service"], "web");
            assert_eq!(
                entry["count"],
                get_val(&exemplar.filtered_attributes[1].value.as_ref())
            );
        }

        #[test]
        fn test_multiple_exemplars_become_one_row_each() {
            let rec = json!({"__name__": "test_metric", "_timestamp": 1});
            let exemplars = vec![
                create_test_exemplar_with_trace(),
                Exemplar {
                    filtered_attributes: vec![],
                    time_unix_nano: 1640995300000000000,
                    value: Some(exemplar::Value::AsDouble(100.0)),
                    span_id: vec![],
                    trace_id: vec![],
                },
            ];

            let rows = exemplar_records(&rec, &exemplars);

            assert_eq!(rows.len(), 2);
            assert_eq!(rows[0]["value"], 42.0);
            assert_eq!(rows[1]["value"], 100.0);
            assert_eq!(rows[1][TIMESTAMP_COL_NAME], 1640995300000000i64);
            for row in &rows {
                assert_eq!(row["__name__"], "test_metric");
                let stored: Vec<json::Value> =
                    json::from_str(row[EXEMPLARS_LABEL].as_str().unwrap()).unwrap();
                assert_eq!(stored.len(), 1);
            }
        }
    }

    mod histogram_processing_tests {
        use super::*;

        #[test]
        fn test_histogram_bucket_accumulation() {
            let mut rec = json!({"__name__": "test_histogram"});
            let data_point = HistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                count: 60,
                sum: Some(150.0),
                bucket_counts: vec![10, 20, 30], // Should accumulate to [10, 30, 60]
                explicit_bounds: vec![10.0, 20.0, 30.0],
                min: Some(0.0),
                max: Some(35.0),
            };

            let result = process_hist_data_point(&mut rec, &data_point);

            // Find bucket records and verify accumulation
            let bucket_records: Vec<_> = result
                .iter()
                .filter(|r| r["__name__"].as_str().unwrap_or("").ends_with("_bucket"))
                .collect();

            assert_eq!(bucket_records.len(), 3);

            // Verify accumulated counts: 10, 10+20=30, 10+20+30=60
            let mut expected_values = vec![10.0, 30.0, 60.0];
            expected_values.sort_by(|a, b| a.partial_cmp(b).unwrap());

            let mut actual_values: Vec<f64> = bucket_records
                .iter()
                .map(|r| r["value"].as_f64().unwrap())
                .collect();
            actual_values.sort_by(|a, b| a.partial_cmp(b).unwrap());

            assert_eq!(actual_values, expected_values);
        }

        #[test]
        fn test_histogram_infinity_bucket() {
            let mut rec = json!({"__name__": "test_histogram"});
            let data_point = HistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                count: 100,
                sum: Some(200.0),
                bucket_counts: vec![50, 50],
                explicit_bounds: vec![10.0], // Second bucket should be +Inf
                min: Some(0.0),
                max: Some(100.0),
            };

            let result = process_hist_data_point(&mut rec, &data_point);

            // Find the infinity bucket
            let inf_bucket = result
                .iter()
                .find(|r| r["le"].as_str().map(|s| s == "inf").unwrap_or(false));

            assert!(inf_bucket.is_some());
            assert_eq!(inf_bucket.unwrap()["value"], 100.0); // 50 + 50
        }

        #[test]
        fn test_histogram_le_labels() {
            let mut rec = json!({"__name__": "test_histogram"});
            let bounds = vec![1.0, 5.0, 10.0];
            let data_point = HistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                count: 60,
                sum: Some(150.0),
                bucket_counts: vec![10, 20, 30],
                explicit_bounds: bounds.clone(),
                min: Some(0.0),
                max: Some(12.0),
            };

            let result = process_hist_data_point(&mut rec, &data_point);

            // Check that each bucket has correct "le" label
            let bucket_records: Vec<_> = result
                .iter()
                .filter(|r| r["__name__"].as_str().unwrap_or("").ends_with("_bucket"))
                .collect();

            // Should have buckets for 1.0, 5.0, 10.0
            let le_values: Vec<String> = bucket_records
                .iter()
                .map(|r| r["le"].as_str().unwrap_or("").to_string())
                .collect();

            assert!(le_values.iter().any(|i| i == "1"));
            assert!(le_values.iter().any(|i| i == "5"));
            assert!(le_values.iter().any(|i| i == "10"));
        }

        fn exp_hist_buckets(result: &[serde_json::Value]) -> Vec<(String, f64)> {
            result
                .iter()
                .filter(|r| r["__name__"].as_str().unwrap_or("").ends_with("_bucket"))
                .map(|r| {
                    (
                        r["le"].as_str().unwrap().to_string(),
                        r["value"].as_f64().unwrap(),
                    )
                })
                .collect()
        }

        #[test]
        fn test_exponential_histogram_buckets() {
            let mut rec = json!({"__name__": "test_exp_histogram"});
            let data_point = opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                count: 200,
                sum: Some(500.0),
                min: Some(0.1),
                max: Some(100.0),
                scale: 1,
                zero_count: 5,
                zero_threshold: 0.001,
                positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                    offset: 0,
                    bucket_counts: vec![10, 20, 30],
                }),
                negative: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                    offset: -2,
                    bucket_counts: vec![5, 10],
                }),
            };

            let result = process_exp_hist_data_point(&mut rec, &data_point, lim(16));

            assert_eq!(result[0]["__name__"], "test_exp_histogram_count");
            assert_eq!(result[0]["value"], 200.0);
            assert_eq!(result[1]["__name__"], "test_exp_histogram_sum");
            assert_eq!(result[1]["value"], 500.0);

            let expected = [
                ("-1", 0.0),
                ("-0.7071", 10.0),
                ("-0.5", 15.0),
                ("-0.001", 15.0),
                ("0.001", 20.0),
                ("1", 20.0),
                ("1.414", 30.0),
                ("2", 50.0),
                ("2.828", 80.0),
                // `count` wins over a short bucket total so `le="inf"` equals `_count`
                ("inf", 200.0),
            ];
            let expected: Vec<(String, f64)> = expected
                .iter()
                .map(|(le, v)| (le.to_string(), *v))
                .collect();
            assert_eq!(exp_hist_buckets(&result), expected);
        }

        #[test]
        fn test_exponential_histogram_buckets_issue_14634() {
            let mut rec = json!({"__name__": "h"});
            let data_point = opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                count: 7,
                sum: Some(21.0),
                min: None,
                max: None,
                scale: 2,
                zero_count: 1,
                zero_threshold: 0.0,
                positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                    offset: 0,
                    bucket_counts: vec![2, 3],
                }),
                negative: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                    offset: 0,
                    bucket_counts: vec![1],
                }),
            };

            let result = process_exp_hist_data_point(&mut rec, &data_point, lim(16));

            let expected = [
                ("-1.189", 0.0),
                ("-1", 1.0),
                ("0", 2.0),
                ("1", 2.0),
                ("1.189", 4.0),
                ("1.414", 7.0),
                ("inf", 7.0),
            ];
            let expected: Vec<(String, f64)> = expected
                .iter()
                .map(|(le, v)| (le.to_string(), *v))
                .collect();
            assert_eq!(exp_hist_buckets(&result), expected);
        }

        #[test]
        fn test_exponential_histogram_extreme_scales_still_expand() {
            for scale in [i32::MAX, 21, -11, i32::MIN] {
                let mut rec = json!({"__name__": "h"});
                let data_point = opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    exemplars: vec![],
                    flags: 0,
                    count: 1,
                    sum: Some(1.0),
                    min: None,
                    max: None,
                    scale,
                    zero_count: 0,
                    zero_threshold: 0.0,
                    positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                        offset: 0,
                        bucket_counts: vec![1],
                    }),
                    negative: None,
                };
                let result = process_exp_hist_data_point(&mut rec, &data_point, lim(16));
                assert_eq!(result[0]["__name__"], "h_count", "scale {scale}");
                assert_eq!(result[1]["__name__"], "h_sum", "scale {scale}");
                let buckets = exp_hist_buckets(&result);
                assert_eq!(
                    buckets.last().unwrap(),
                    &("inf".to_string(), 1.0),
                    "scale {scale}"
                );
                for w in buckets.windows(2) {
                    let (a, b) = (
                        w[0].0.parse::<f64>().unwrap(),
                        w[1].0.parse::<f64>().unwrap(),
                    );
                    assert!(a < b && w[0].1 <= w[1].1, "scale {scale}: {buckets:?}");
                }
            }
        }

        #[test]
        fn test_exponential_histogram_clips_bucket_to_zero_threshold() {
            let mut rec = json!({"__name__": "h"});
            let data_point = opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                count: 10,
                sum: Some(17.5),
                min: None,
                max: None,
                scale: 0,
                zero_count: 0,
                zero_threshold: 1.5,
                positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                    offset: 0,
                    bucket_counts: vec![10],
                }),
                negative: None,
            };

            let result = process_exp_hist_data_point(&mut rec, &data_point, lim(16));

            let expected = [("-1.5", 0.0), ("1.5", 0.0), ("2", 10.0), ("inf", 10.0)];
            let expected: Vec<(String, f64)> = expected
                .iter()
                .map(|(le, v)| (le.to_string(), *v))
                .collect();
            assert_eq!(exp_hist_buckets(&result), expected);
        }

        #[test]
        fn test_exponential_histogram_layout_stable_as_buckets_grow() {
            // scale 0, 13 then 14 buckets: the old 16-label default downscaled the second sample
            let sample = |counts: Vec<u64>| {
                let mut rec = json!({"__name__": "h"});
                let dp = opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    exemplars: vec![],
                    flags: 0,
                    count: counts.iter().sum(),
                    sum: None,
                    min: None,
                    max: None,
                    scale: 0,
                    zero_count: 0,
                    zero_threshold: 0.0,
                    positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                        offset: 0,
                        bucket_counts: counts,
                    }),
                    negative: None,
                };
                let limits = native_histogram::ExpansionLimits {
                    target_schema: 2,
                    max_buckets: 512,
                };
                exp_hist_buckets(&process_exp_hist_data_point(&mut rec, &dp, limits))
                    .into_iter()
                    .map(|(le, _)| le)
                    .collect::<Vec<_>>()
            };
            let a = sample(vec![1; 13]);
            let b = sample(vec![1; 14]);
            assert_eq!(a.len(), 13 + 1 + 1 + 1);
            assert_eq!(b.len(), 14 + 1 + 1 + 1);
            assert!(a.iter().all(|le| b.contains(le)), "{a:?} vs {b:?}");
        }

        #[test]
        fn test_exponential_histogram_downscales_fine_scale() {
            let mut rec = json!({"__name__": "h"});
            let data_point = opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                count: 3,
                sum: Some(3.0),
                min: None,
                max: None,
                scale: 10,
                zero_count: 0,
                zero_threshold: 0.0,
                positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                    offset: 0,
                    bucket_counts: vec![1, 1, 1],
                }),
                negative: None,
            };

            let result = process_exp_hist_data_point(&mut rec, &data_point, lim(16));

            // scale 10 buckets 1..=3 merge into schema-8 bucket 1: (1, 2^(1/256)]
            let expected = [("0", 0.0), ("1", 0.0), ("1.003", 3.0), ("inf", 3.0)];
            let expected: Vec<(String, f64)> = expected
                .iter()
                .map(|(le, v)| (le.to_string(), *v))
                .collect();
            assert_eq!(exp_hist_buckets(&result), expected);
        }

        /// Explicitly reported empty buckets keep their `le` series before they fill.
        #[test]
        fn test_exponential_histogram_keeps_explicit_empty_buckets() {
            let sample = |counts: Vec<u64>| {
                let mut rec = json!({"__name__": "h"});
                let data_point = opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    exemplars: vec![],
                    flags: 0,
                    count: counts.iter().sum(),
                    sum: None,
                    min: None,
                    max: None,
                    scale: 0,
                    zero_count: 0,
                    zero_threshold: 0.0,
                    positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                        offset: 0,
                        bucket_counts: counts,
                    }),
                    negative: None,
                };
                exp_hist_buckets(&process_exp_hist_data_point(&mut rec, &data_point, lim(16)))
            };
            let expect = |pairs: &[(&str, f64)]| -> Vec<(String, f64)> {
                pairs.iter().map(|(le, v)| (le.to_string(), *v)).collect()
            };

            // (2,4] and (4,8] are empty but reported: no gap marker, cumulative unchanged
            assert_eq!(
                sample(vec![10, 0, 0, 10]),
                expect(&[
                    ("0", 0.0),
                    ("1", 0.0),
                    ("2", 10.0),
                    ("4", 10.0),
                    ("8", 10.0),
                    ("16", 20.0),
                    ("inf", 20.0),
                ])
            );
            assert_eq!(
                sample(vec![10, 1, 0, 10]),
                expect(&[
                    ("0", 0.0),
                    ("1", 0.0),
                    ("2", 10.0),
                    ("4", 11.0),
                    ("8", 11.0),
                    ("16", 21.0),
                    ("inf", 21.0),
                ])
            );
            // leading and trailing zeros are kept as well
            assert_eq!(
                sample(vec![0, 5, 0]),
                expect(&[
                    ("0", 0.0),
                    ("1", 0.0),
                    ("2", 0.0),
                    ("4", 5.0),
                    ("8", 5.0),
                    ("inf", 5.0),
                ])
            );
        }

        /// The zero bucket's `le` series exists before its first observation.
        #[test]
        fn test_exponential_histogram_zero_bucket_series_stable_across_samples() {
            let sample = |zero_count: u64| {
                let mut rec = json!({"__name__": "h"});
                let data_point = opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    exemplars: vec![],
                    flags: 0,
                    count: 10 + zero_count,
                    sum: None,
                    min: None,
                    max: None,
                    scale: 0,
                    zero_count,
                    zero_threshold: 0.001,
                    positive: Some(opentelemetry_proto::tonic::metrics::v1::exponential_histogram_data_point::Buckets {
                        offset: 0,
                        bucket_counts: vec![10],
                    }),
                    negative: None,
                };
                exp_hist_buckets(&process_exp_hist_data_point(&mut rec, &data_point, lim(16)))
            };
            let expect = |pairs: &[(&str, f64)]| -> Vec<(String, f64)> {
                pairs.iter().map(|(le, v)| (le.to_string(), *v)).collect()
            };
            assert_eq!(
                sample(0),
                expect(&[
                    ("-0.001", 0.0),
                    ("0.001", 0.0),
                    ("1", 0.0),
                    ("2", 10.0),
                    ("inf", 10.0),
                ])
            );
            assert_eq!(
                sample(1),
                expect(&[
                    ("-0.001", 0.0),
                    ("0.001", 1.0),
                    ("1", 1.0),
                    ("2", 11.0),
                    ("inf", 11.0),
                ])
            );
        }
    }

    mod edge_case_tests {
        use super::*;

        #[test]
        fn test_data_point_flags() {
            let mut rec = json!({"__name__": "test_metric"});

            // Test with flag 1 (NoRecordedValueMask)
            let data_point_flag1 = NumberDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 1,
                value: Some(
                    opentelemetry_proto::tonic::metrics::v1::number_data_point::Value::AsDouble(
                        42.0,
                    ),
                ),
            };

            assert!(process_data_point(&mut rec, &data_point_flag1));
            assert_eq!(rec[VALUE_LABEL], json::Value::Null);
            assert_eq!(
                data_point_flag(1),
                "DATA_POINT_FLAGS_NO_RECORDED_VALUE_MASK"
            );
            assert_eq!(
                data_point_flag(3),
                "DATA_POINT_FLAGS_NO_RECORDED_VALUE_MASK"
            );
            assert_eq!(data_point_flag(2), "DATA_POINT_FLAGS_DO_NOT_USE");

            // Test with flag 0 (DoNotUse)
            let data_point_flag0 = NumberDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                value: Some(
                    opentelemetry_proto::tonic::metrics::v1::number_data_point::Value::AsDouble(
                        42.0,
                    ),
                ),
            };

            assert!(process_data_point(&mut rec, &data_point_flag0));
            assert_eq!(rec["flag"], "DATA_POINT_FLAGS_DO_NOT_USE");
        }

        #[test]
        fn test_timestamp_conversion() {
            let mut rec = json!({"__name__": "test_metric"});
            let nano_timestamp = 1640995200000000000u64; // 2022-01-01 00:00:00 UTC in nanoseconds
            let expected_micro_timestamp = 1640995200000000i64; // Expected microseconds

            let data_point = NumberDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: nano_timestamp,
                exemplars: vec![],
                flags: 0,
                value: Some(
                    opentelemetry_proto::tonic::metrics::v1::number_data_point::Value::AsDouble(
                        42.0,
                    ),
                ),
            };

            assert!(process_data_point(&mut rec, &data_point));
            assert_eq!(rec["_timestamp"], expected_micro_timestamp);
        }

        #[test]
        fn test_summary_quantiles() {
            let mut rec = json!({"__name__": "test_summary"});
            let data_point = opentelemetry_proto::tonic::metrics::v1::SummaryDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                flags: 0,
                count: 1000,
                sum: 50000.0,
                quantile_values: vec![
                    opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile {
                        quantile: 0.5,
                        value: 45.0,
                    },
                    opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile {
                        quantile: 0.95,
                        value: 95.0,
                    },
                    opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile {
                        quantile: 0.99,
                        value: 99.0,
                    },
                ],
            };

            let result = process_summary_data_point(&mut rec, &data_point);

            // Should have count, sum, and quantile records
            assert!(result.len() >= 5); // 2 (count, sum) + 3 quantiles

            // Find quantile records
            let quantile_records: Vec<_> = result
                .iter()
                .filter(|r| r.get("quantile").is_some())
                .collect();

            assert_eq!(quantile_records.len(), 3);

            // Verify quantile values
            let quantiles: Vec<String> = quantile_records
                .iter()
                .map(|r| r["quantile"].as_str().unwrap().to_string())
                .collect();

            assert!(quantiles.iter().any(|i| i == "0.5"));
            assert!(quantiles.iter().any(|i| i == "0.95"));
            assert!(quantiles.iter().any(|i| i == "0.99"));
        }

        #[test]
        fn test_empty_attributes() {
            let mut rec = json!({"__name__": "test_metric"});
            let data_point = NumberDataPoint {
                attributes: vec![], // Empty attributes
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                value: Some(
                    opentelemetry_proto::tonic::metrics::v1::number_data_point::Value::AsDouble(
                        42.0,
                    ),
                ),
            };

            assert!(process_data_point(&mut rec, &data_point));

            // Should still process correctly with empty attributes
            assert_eq!(rec["value"], 42.0);
            assert!(rec.get("_timestamp").is_some());
        }
    }

    mod aggregation_temporality_tests {
        use super::*;

        #[test]
        fn test_all_aggregation_temporality_values() {
            let mut rec = json!({"__name__": "test_metric"});

            // Test all defined values
            let test_cases = vec![
                (0, "AGGREGATION_TEMPORALITY_UNSPECIFIED"),
                (1, "AGGREGATION_TEMPORALITY_DELTA"),
                (2, "AGGREGATION_TEMPORALITY_CUMULATIVE"),
            ];

            for (input, expected) in test_cases {
                process_aggregation_temporality(&mut rec, input);
                assert_eq!(rec["aggregation_temporality"], expected);
            }
        }

        #[test]
        fn test_invalid_aggregation_temporality() {
            let mut rec = json!({"__name__": "test_metric"});

            // Test various invalid values
            let invalid_values = vec![-1, 3, 100, 999];

            for invalid_value in invalid_values {
                process_aggregation_temporality(&mut rec, invalid_value);
                assert_eq!(
                    rec["aggregation_temporality"],
                    "AGGREGATION_TEMPORALITY_UNSPECIFIED"
                );
            }
        }
    }

    mod response_format_tests {
        use super::*;

        #[test]
        fn test_format_response_success_json() {
            let partial_success = ExportMetricsPartialSuccess {
                rejected_data_points: 0,
                error_message: String::new(),
            };

            let response = format_response(partial_success, OtlpRequestType::HttpJson);
            assert!(response.is_ok());

            let http_response = response.unwrap();
            assert_eq!(http_response.status(), http::StatusCode::OK);
        }

        #[test]
        fn test_format_response_grpc() {
            let partial_success = ExportMetricsPartialSuccess {
                rejected_data_points: 0,
                error_message: String::new(),
            };

            let response = format_response(partial_success, OtlpRequestType::Grpc);
            assert!(response.is_ok());

            let http_response = response.unwrap();
            assert_eq!(http_response.status(), http::StatusCode::OK);
            assert_eq!(
                http_response.headers().get("content-type").unwrap(),
                "application/x-protobuf"
            );
        }

        #[test]
        fn test_format_response_http_protobuf() {
            let partial_success = ExportMetricsPartialSuccess {
                rejected_data_points: 5,
                error_message: "Test error".to_string(),
            };

            let response = format_response(partial_success, OtlpRequestType::HttpProtobuf);
            assert!(response.is_ok());

            let http_response = response.unwrap();
            assert_eq!(http_response.status(), http::StatusCode::OK);
            assert_eq!(
                http_response.headers().get("content-type").unwrap(),
                "application/x-protobuf"
            );
        }
    }

    mod metric_name_processing_tests {
        use super::*;

        #[test]
        fn test_histogram_metric_name_suffixes() {
            let mut rec = json!({"__name__": "request_duration"});
            let data_point = HistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                count: 100,
                sum: Some(200.0),
                bucket_counts: vec![10, 20],
                explicit_bounds: vec![10.0],
                min: Some(1.0),
                max: Some(50.0),
            };

            let result = process_hist_data_point(&mut rec, &data_point);

            // Check that all expected metric name suffixes are present
            let metric_names: Vec<&str> = result
                .iter()
                .map(|r| r["__name__"].as_str().unwrap_or(""))
                .collect();

            assert!(metric_names.contains(&"request_duration_count"));
            assert!(metric_names.contains(&"request_duration_sum"));
            assert!(metric_names.contains(&"request_duration_min"));
            assert!(metric_names.contains(&"request_duration_max"));
            assert!(metric_names.contains(&"request_duration_bucket"));
        }

        #[test]
        fn test_summary_metric_name_suffixes() {
            let mut rec = json!({"__name__": "response_time"});
            let data_point = opentelemetry_proto::tonic::metrics::v1::SummaryDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                flags: 0,
                count: 100,
                sum: 500.0,
                quantile_values: vec![
                    opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile {
                        quantile: 0.5,
                        value: 50.0,
                    },
                ],
            };

            let result = process_summary_data_point(&mut rec, &data_point);

            // Check that all expected metric name suffixes are present
            let metric_names: Vec<&str> = result
                .iter()
                .map(|r| r["__name__"].as_str().unwrap_or(""))
                .collect();

            assert!(metric_names.contains(&"response_time_count"));
            assert!(metric_names.contains(&"response_time_sum"));
            // Original name should be in quantile records
            assert!(metric_names.contains(&"response_time"));
        }

        #[test]
        fn test_exponential_histogram_metric_name_suffixes() {
            let mut rec = json!({"__name__": "latency"});
            let data_point =
                opentelemetry_proto::tonic::metrics::v1::ExponentialHistogramDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    exemplars: vec![],
                    flags: 0,
                    count: 50,
                    sum: Some(250.0),
                    min: Some(1.0),
                    max: Some(100.0),
                    scale: 0,
                    zero_count: 0,
                    zero_threshold: 0.0,
                    positive: None,
                    negative: None,
                };

            let result = process_exp_hist_data_point(&mut rec, &data_point, lim(16));

            // Should have at least count and sum records
            let metric_names: Vec<&str> = result
                .iter()
                .map(|r| r["__name__"].as_str().unwrap_or(""))
                .collect();

            assert!(metric_names.contains(&"latency_count"));
            assert!(metric_names.contains(&"latency_sum"));
        }
    }

    #[test]
    fn test_batch_min_timestamp_empty_uses_default() {
        let empty: &[serde_json::Map<String, serde_json::Value>] = &[];
        assert_eq!(batch_min_timestamp(empty, 42), 42);
    }

    #[test]
    fn test_batch_min_timestamp_single_entry() {
        let mut row = serde_json::Map::new();
        row.insert(TIMESTAMP_COL_NAME.to_string(), serde_json::json!(1000i64));
        assert_eq!(batch_min_timestamp(&[row], 0), 1000);
    }

    #[test]
    fn test_batch_min_timestamp_returns_min_of_first_and_last() {
        let mut first = serde_json::Map::new();
        first.insert(TIMESTAMP_COL_NAME.to_string(), serde_json::json!(500i64));
        let mut middle = serde_json::Map::new();
        middle.insert(TIMESTAMP_COL_NAME.to_string(), serde_json::json!(100i64));
        let mut last = serde_json::Map::new();
        last.insert(TIMESTAMP_COL_NAME.to_string(), serde_json::json!(200i64));
        // min(first=500, last=200) = 200
        assert_eq!(batch_min_timestamp(&[first, middle, last], 0), 200);
    }

    #[test]
    fn test_batch_min_timestamp_no_timestamp_field_uses_default() {
        let row = serde_json::Map::new(); // no _timestamp field
        assert_eq!(batch_min_timestamp(&[row], 99), 99);
    }

    /// A record written with a null value never gets a `value` column inferred into the
    /// schema, and the whole stream then fails every PromQL query while still costing full
    /// ingest and storage. NaN is the way a null gets in: `serde_json` maps a non-finite f64
    /// to `Value::Null`. So: NaN means no record, infinities clamp.
    mod value_policy {
        use arrow::{
            array::{Array, AsArray},
            datatypes::Float64Type,
        };
        use opentelemetry_proto::tonic::{
            common::v1::{AnyValue, KeyValue, any_value},
            metrics::v1::{
                ExponentialHistogramDataPoint, Summary, SummaryDataPoint,
                exponential_histogram_data_point::Buckets, summary_data_point::ValueAtQuantile,
            },
        };

        use super::*;

        fn attr(key: &str, value: &str) -> KeyValue {
            KeyValue {
                key: key.to_string(),
                value: Some(AnyValue {
                    value: Some(any_value::Value::StringValue(value.to_string())),
                }),
                ..Default::default()
            }
        }

        fn number_dp(value: f64, attributes: Vec<KeyValue>) -> NumberDataPoint {
            NumberDataPoint {
                attributes,
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                value: Some(number_data_point::Value::AsDouble(value)),
            }
        }

        fn test_metadata() -> Metadata {
            Metadata {
                metric_type: MetricType::Unknown,
                metric_family_name: "test_metric".to_string(),
                help: String::new(),
                unit: String::new(),
            }
        }

        fn gauge_records(data_points: Vec<NumberDataPoint>) -> Vec<serde_json::Value> {
            let rec = json!({"__name__": "test_metric"});
            let mut prom_meta = HashMap::new();
            process_gauge(
                &rec,
                &Gauge { data_points },
                test_metadata(),
                &mut prom_meta,
            )
        }

        fn sum_records(data_points: Vec<NumberDataPoint>) -> Vec<serde_json::Value> {
            let mut rec = json!({"__name__": "test_metric"});
            let mut prom_meta = HashMap::new();
            process_sum(
                &mut rec,
                &Sum {
                    data_points,
                    aggregation_temporality: AggregationTemporality::Cumulative as i32,
                    is_monotonic: true,
                },
                test_metadata(),
                &mut prom_meta,
            )
        }

        fn hist_dp(sum: Option<f64>, min: Option<f64>, max: Option<f64>) -> HistogramDataPoint {
            HistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: 0,
                count: 100,
                sum,
                bucket_counts: vec![10, 20],
                explicit_bounds: vec![10.0],
                min,
                max,
            }
        }

        fn hist_records(dp: HistogramDataPoint) -> Vec<serde_json::Value> {
            let mut rec = json!({"__name__": "test_metric"});
            process_hist_data_point(&mut rec, &dp)
        }

        fn exp_hist_records(sum: Option<f64>) -> Vec<serde_json::Value> {
            let mut rec = json!({"__name__": "test_metric"});
            process_exp_hist_data_point(
                &mut rec,
                &ExponentialHistogramDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    exemplars: vec![],
                    flags: 0,
                    count: 100,
                    sum,
                    min: None,
                    max: None,
                    scale: 0,
                    zero_count: 0,
                    zero_threshold: 0.0,
                    positive: Some(Buckets {
                        offset: 0,
                        bucket_counts: vec![50, 50],
                    }),
                    negative: None,
                },
                lim(16),
            )
        }

        fn summary_records(sum: f64, quantiles: Vec<(f64, f64)>) -> Vec<serde_json::Value> {
            let mut rec = json!({"__name__": "test_metric"});
            process_summary_data_point(
                &mut rec,
                &SummaryDataPoint {
                    attributes: vec![],
                    start_time_unix_nano: 0,
                    time_unix_nano: 1640995200000000000,
                    flags: 0,
                    count: 100,
                    sum,
                    quantile_values: quantiles
                        .into_iter()
                        .map(|(quantile, value)| ValueAtQuantile { quantile, value })
                        .collect(),
                },
            )
        }

        fn names(records: &[serde_json::Value]) -> Vec<&str> {
            records
                .iter()
                .map(|r| r[NAME_LABEL].as_str().unwrap_or(""))
                .collect()
        }

        // ---- gauges: the HAProxy case. An unset HAProxy limit reads NaN on every scrape,
        // which is how a deliberately-scraped gauge became permanently unqueryable.

        #[test]
        fn test_process_gauge_nan_emits_no_record() {
            assert!(gauge_records(vec![number_dp(f64::NAN, vec![])]).is_empty());
        }

        #[test]
        fn test_process_gauge_finite_value_unchanged() {
            let records = gauge_records(vec![number_dp(42.0, vec![])]);
            assert_eq!(records.len(), 1);
            assert_eq!(records[0][VALUE_LABEL], json!(42.0));
        }

        /// The dangerous near-miss fix: declining to *assign* the value without dropping the
        /// record leaves the previous data point's reading in place, and the record is then
        /// pushed carrying a stale value that looks entirely real.
        #[test]
        fn test_process_gauge_nan_does_not_re_report_previous_value() {
            let after = gauge_records(vec![number_dp(5.0, vec![]), number_dp(f64::NAN, vec![])]);
            assert_eq!(
                after.len(),
                1,
                "the NaN data point must not produce a record"
            );
            assert_eq!(after[0][VALUE_LABEL], json!(5.0));

            let before = gauge_records(vec![number_dp(f64::NAN, vec![]), number_dp(5.0, vec![])]);
            assert_eq!(before.len(), 1);
            assert_eq!(before[0][VALUE_LABEL], json!(5.0));
        }

        #[test]
        fn test_process_gauge_clamps_infinities() {
            let records = gauge_records(vec![
                number_dp(f64::INFINITY, vec![]),
                number_dp(f64::NEG_INFINITY, vec![]),
            ]);
            assert_eq!(records.len(), 2);
            assert_eq!(records[0][VALUE_LABEL].as_f64().unwrap(), f64::MAX);
            assert_eq!(records[1][VALUE_LABEL].as_f64().unwrap(), f64::MIN);
        }

        #[test]
        fn test_process_sum_nan_emits_no_record() {
            assert!(sum_records(vec![number_dp(f64::NAN, vec![])]).is_empty());
            assert_eq!(sum_records(vec![number_dp(7.0, vec![])]).len(), 1);
        }

        // ---- label bleed: `process_data_point` only ever *sets* attribute keys, so a shared
        // record lets a data point inherit a label it never carried -- into its series hash.

        #[test]
        fn test_process_gauge_does_not_leak_labels_between_data_points() {
            let records = gauge_records(vec![
                number_dp(1.0, vec![attr("pod", "a"), attr("zone", "eu")]),
                number_dp(2.0, vec![attr("pod", "b")]),
            ]);

            assert_eq!(records.len(), 2);
            assert_eq!(records[0]["zone"], json!("eu"));
            assert!(
                records[1].get("zone").is_none(),
                "second data point carried no zone, so the record must not have one"
            );

            // and the series identity follows: the hash of the leak-free record is the hash of
            // the same data point sent on its own. An `assert_ne!` against the first record
            // would not show this -- `pod` alone already makes those two differ.
            let alone = gauge_records(vec![number_dp(2.0, vec![attr("pod", "b")])]);
            assert_eq!(
                records[1][HASH_LABEL], alone[0][HASH_LABEL],
                "the series hash must be computed over the labels the data point actually carried"
            );
        }

        /// `process_sum` has always cloned per data point. Asserted here so the two paths stay
        /// locked together.
        #[test]
        fn test_process_sum_does_not_leak_labels_between_data_points() {
            let records = sum_records(vec![
                number_dp(1.0, vec![attr("pod", "a"), attr("zone", "eu")]),
                number_dp(2.0, vec![attr("pod", "b")]),
            ]);

            assert_eq!(records.len(), 2);
            assert!(records[1].get("zone").is_none());
        }

        /// A dropped NaN data point must not leave its labels behind for the next one either.
        #[test]
        fn test_process_gauge_dropped_record_does_not_leak_labels() {
            let records = gauge_records(vec![
                number_dp(f64::NAN, vec![attr("pod", "a"), attr("zone", "eu")]),
                number_dp(2.0, vec![attr("pod", "b")]),
            ]);

            assert_eq!(records.len(), 1);
            assert!(records[0].get("zone").is_none());
        }

        // ---- OTLP per-point metadata: `start_time` and `flag` are not dimensions

        /// A cumulative counter restarts and reports a new `start_time` for the same stream. That
        /// is the collector behaving correctly, so it must not cost the series its identity.
        #[test]
        fn test_process_sum_start_time_does_not_fork_the_series() {
            let restarted = NumberDataPoint {
                start_time_unix_nano: 1_700_000_000_000_000_000,
                ..number_dp(2.0, vec![attr("pod", "a")])
            };
            let records = sum_records(vec![number_dp(1.0, vec![attr("pod", "a")]), restarted]);

            assert_eq!(records.len(), 2);
            assert_ne!(
                records[0]["start_time"], records[1]["start_time"],
                "the two points must genuinely differ in start_time, or this proves nothing"
            );
            assert_eq!(
                records[0][HASH_LABEL], records[1][HASH_LABEL],
                "a restart must not fork one counter into two series"
            );
        }

        /// A `NO_RECORDED_VALUE` point ends the series with a NULL, never with its own value.
        #[test]
        fn test_process_gauge_no_recorded_value_writes_a_stale_marker() {
            let stale = NumberDataPoint {
                flags: DataPointFlags::NoRecordedValueMask as u32,
                time_unix_nano: 1640995260000000000,
                ..number_dp(2.0, vec![attr("pod", "a")])
            };
            let records = gauge_records(vec![number_dp(1.0, vec![attr("pod", "a")]), stale]);

            assert_eq!(records.len(), 2);
            assert_eq!(records[0][VALUE_LABEL], json!(1.0));
            assert_eq!(records[1][VALUE_LABEL], json::Value::Null);
            assert_eq!(records[1][TIMESTAMP_COL_NAME], json!(1640995260000000_i64));
            assert_eq!(records[0][HASH_LABEL], records[1][HASH_LABEL]);
            // a new label value would relabel the series and split `by (flag)`
            assert_eq!(records[1]["flag"], records[0]["flag"]);
            assert_eq!(
                records[1]["flag"],
                json!(DataPointFlags::DoNotUse.as_str_name())
            );
        }

        /// The flag is a bit mask, so it must be honoured when other bits are set too.
        #[test]
        fn test_process_sum_no_recorded_value_bit_is_tested_not_compared() {
            let stale = NumberDataPoint {
                flags: DataPointFlags::NoRecordedValueMask as u32 | 2,
                ..number_dp(2.0, vec![])
            };

            let records = sum_records(vec![stale]);
            assert_eq!(records.len(), 1);
            assert_eq!(records[0][VALUE_LABEL], json::Value::Null);
        }

        #[test]
        fn test_append_number_points_writes_a_stale_marker_as_a_null_value() {
            let rec = json!({"__name__": "requests"});
            let stale = NumberDataPoint {
                flags: DataPointFlags::NoRecordedValueMask as u32,
                ..number_dp(2.0, vec![])
            };
            let fields = vec![
                Field::new(NAME_LABEL, DataType::Utf8, true),
                Field::new("start_time", DataType::Utf8, true),
                Field::new("flag", DataType::Utf8, true),
                Field::new(VALUE_LABEL, DataType::Float64, true),
                Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
                Field::new(HASH_LABEL, DataType::UInt64, true),
            ];
            let mut columnar = ColumnarStream::for_schema(&Arc::new(Schema::new(fields))).unwrap();

            let rejected = append_number_points(&mut columnar, &rec, &[stale]);
            assert!(rejected.is_empty());
            let entries = columnar.into_entries("org", "requests").unwrap();
            let batch = entries[0].batch.as_ref().unwrap();
            let values = batch.column(3).as_primitive::<Float64Type>();
            assert_eq!(values.len(), 1);
            assert!(values.is_null(0));
            assert_eq!(
                batch.column(2).as_string::<i32>().value(0),
                DataPointFlags::DoNotUse.as_str_name()
            );
        }

        #[test]
        fn test_metric_records_with_only_stale_points_are_not_empty_but_only_stale() {
            let stale = NumberDataPoint {
                flags: DataPointFlags::NoRecordedValueMask as u32,
                ..number_dp(2.0, vec![])
            };
            let points = [stale.clone()];
            let records = MetricRecords::NumberPoints {
                points: &points,
                sum_attrs: None,
            };
            assert!(!records.is_empty());
            assert!(records.only_stale());

            let points = [stale, number_dp(1.0, vec![])];
            assert!(
                !MetricRecords::NumberPoints {
                    points: &points,
                    sum_attrs: None,
                }
                .only_stale()
            );
            assert!(
                !MetricRecords::Json {
                    records: vec![json!({})],
                    exemplars: vec![]
                }
                .only_stale()
            );
        }

        /// A flagged histogram would otherwise write zero `_count`/`_sum`/bucket rows, which
        /// `rate()` reads as a counter reset when the series resumes.
        #[test]
        fn test_process_hist_data_point_no_recorded_value_writes_no_records() {
            let stale = HistogramDataPoint {
                flags: DataPointFlags::NoRecordedValueMask as u32,
                ..hist_dp(Some(1.0), None, None)
            };

            assert!(hist_records(stale).is_empty());
        }

        #[test]
        fn test_process_exp_hist_data_point_no_recorded_value_writes_no_records() {
            let mut rec = json!({"__name__": "test_metric"});
            let stale = ExponentialHistogramDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                exemplars: vec![],
                flags: DataPointFlags::NoRecordedValueMask as u32,
                count: 100,
                sum: Some(1.0),
                min: None,
                max: None,
                scale: 0,
                zero_count: 0,
                zero_threshold: 0.0,
                positive: Some(Buckets {
                    offset: 0,
                    bucket_counts: vec![50, 50],
                }),
                negative: None,
            };

            assert!(process_exp_hist_data_point(&mut rec, &stale, lim(16)).is_empty());
        }

        #[test]
        fn test_process_summary_data_point_no_recorded_value_writes_no_records() {
            let mut rec = json!({"__name__": "test_metric"});
            let stale = SummaryDataPoint {
                attributes: vec![],
                start_time_unix_nano: 0,
                time_unix_nano: 1640995200000000000,
                flags: DataPointFlags::NoRecordedValueMask as u32,
                count: 100,
                sum: 1.0,
                quantile_values: vec![ValueAtQuantile {
                    quantile: 0.5,
                    value: 1.0,
                }],
            };

            assert!(process_summary_data_point(&mut rec, &stale).is_empty());
        }

        /// The columns are still written and still queryable; only their hold on series identity
        /// is dropped.
        #[test]
        fn test_per_point_metadata_is_still_recorded() {
            let records = sum_records(vec![number_dp(1.0, vec![])]);

            assert_eq!(records[0]["start_time"], json!("0"));
            assert_eq!(records[0]["flag"], json!("DATA_POINT_FLAGS_DO_NOT_USE"));
        }

        // ---- classic histogram

        #[test]
        fn test_process_hist_data_point_nan_stats_emit_no_records() {
            let records = hist_records(hist_dp(Some(f64::NAN), Some(f64::NAN), Some(f64::NAN)));
            let names = names(&records);

            assert!(names.contains(&"test_metric_count"));
            assert!(names.contains(&"test_metric_bucket"));
            assert!(!names.contains(&"test_metric_sum"));
            assert!(!names.contains(&"test_metric_min"));
            assert!(!names.contains(&"test_metric_max"));
        }

        /// Guards against over-correction: the streams whose min/max are genuinely populated
        /// must keep working.
        #[test]
        fn test_process_hist_data_point_finite_stats_still_emitted() {
            let records = hist_records(hist_dp(Some(f64::NAN), Some(0.5), Some(9.5)));

            let min_rec = records
                .iter()
                .find(|r| r[NAME_LABEL] == json!("test_metric_min"))
                .expect("a real min must still be emitted alongside a NaN sum");
            assert_eq!(min_rec[VALUE_LABEL], json!(0.5));

            let max_rec = records
                .iter()
                .find(|r| r[NAME_LABEL] == json!("test_metric_max"))
                .expect("a real max must still be emitted");
            assert_eq!(max_rec[VALUE_LABEL], json!(9.5));

            assert!(!names(&records).contains(&"test_metric_sum"));
        }

        #[test]
        fn test_process_hist_data_point_clamps_infinite_sum() {
            let records = hist_records(hist_dp(Some(f64::INFINITY), None, None));
            let sum_rec = records
                .iter()
                .find(|r| r[NAME_LABEL] == json!("test_metric_sum"))
                .expect("an infinite sum clamps, it does not drop");
            assert_eq!(sum_rec[VALUE_LABEL].as_f64().unwrap(), f64::MAX);
        }

        // ---- exponential histogram: `sum` is optional in OTLP, and today an absent one is
        // written as a null-valued `_sum` record.

        #[test]
        fn test_process_exp_hist_data_point_absent_sum_emits_no_sum_record() {
            assert!(!names(&exp_hist_records(None)).contains(&"test_metric_sum"));
        }

        #[test]
        fn test_process_exp_hist_data_point_nan_sum_emits_no_sum_record() {
            assert!(!names(&exp_hist_records(Some(f64::NAN))).contains(&"test_metric_sum"));
        }

        #[test]
        fn test_process_exp_hist_data_point_finite_sum_emitted() {
            let records = exp_hist_records(Some(100.0));
            let sum_rec = records
                .iter()
                .find(|r| r[NAME_LABEL] == json!("test_metric_sum"))
                .expect("a finite sum is still emitted");
            assert_eq!(sum_rec[VALUE_LABEL], json!(100.0));
        }

        // ---- summary: a quantile with no observations is reported as NaN. An absent series is
        // how Prometheus itself represents "no data", so the record is dropped.

        #[test]
        fn test_process_summary_data_point_drops_nan_quantiles_only() {
            let records = summary_records(50.0, vec![(0.5, 45.0), (0.95, f64::NAN), (0.99, 99.0)]);
            let quantiles: Vec<&str> = records
                .iter()
                .filter_map(|r| r.get("quantile").and_then(|q| q.as_str()))
                .collect();

            assert_eq!(quantiles, vec!["0.5", "0.99"]);
            assert!(names(&records).contains(&"test_metric_sum"));
        }

        #[test]
        fn test_process_summary_data_point_nan_sum_emits_no_sum_record() {
            let records = summary_records(f64::NAN, vec![(0.5, 45.0)]);
            assert!(!names(&records).contains(&"test_metric_sum"));
            assert!(names(&records).contains(&"test_metric_count"));
        }

        // ---- the invariant itself, across all four record writers.

        #[test]
        fn test_no_writer_emits_a_null_value() {
            let mut records = vec![];
            records.extend(gauge_records(vec![
                number_dp(f64::NAN, vec![]),
                number_dp(1.0, vec![]),
            ]));
            records.extend(sum_records(vec![
                number_dp(f64::NAN, vec![]),
                number_dp(1.0, vec![]),
            ]));
            records.extend(hist_records(hist_dp(
                Some(f64::NAN),
                Some(f64::NAN),
                Some(f64::NAN),
            )));
            records.extend(exp_hist_records(None));
            records.extend(exp_hist_records(Some(f64::NAN)));
            records.extend(summary_records(f64::NAN, vec![(0.5, f64::NAN), (0.9, 1.0)]));

            assert!(!records.is_empty(), "the writers must still emit something");
            assert!(
                records.iter().all(|r| !r[VALUE_LABEL].is_null()),
                "a record with a null value suppresses the `value` column and makes the stream unreadable"
            );
        }

        // ---- the family name the metadata is written with.

        #[test]
        fn test_build_metadata_family_name_is_not_json_quoted() {
            let metric = Metric {
                name: "test_histogram".to_string(),
                description: "help text".to_string(),
                unit: "seconds".to_string(),
                metadata: vec![],
                data: Some(Data::Summary(Summary {
                    data_points: vec![],
                })),
            };

            let metadata = build_metadata("test_histogram", &metric);

            assert_eq!(metadata.metric_family_name, "test_histogram");
            assert_eq!(metadata.help, "help text");
            assert_eq!(metadata.unit, "seconds");
        }
    }

    // cloud builds reject the unknown test org at the trial check before the columns check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_otlp_proto_columns_limit_is_rpc_status() {
        use opentelemetry_proto::tonic::common::v1::AnyValue;

        use crate::common::meta::{http::CONTENT_TYPE_PROTO, otlp::GoogleRpcStatus};

        let limit = config::get_config().limit.req_cols_per_record_limit;
        let point = NumberDataPoint {
            attributes: (0..=limit)
                .map(|i| KeyValue {
                    key: format!("attr_{i}"),
                    value: Some(AnyValue {
                        value: Some(AnyValueKind::IntValue(i as i64)),
                    }),
                    ..Default::default()
                })
                .collect(),
            time_unix_nano: Utc::now().timestamp_nanos_opt().unwrap() as u64,
            value: Some(number_data_point::Value::AsDouble(1.0)),
            ..Default::default()
        };
        let request = ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                scope_metrics: vec![ScopeMetrics {
                    metrics: vec![Metric {
                        name: "test_columns_limit".to_string(),
                        data: Some(Data::Gauge(Gauge {
                            data_points: vec![point],
                        })),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let resp = otlp_proto(
            "test_org_id",
            request.encode_to_vec().into(),
            IngestUser::from_user_email("a@a.com"),
        )
        .await;
        let status_code = resp.status();
        let headers = resp.headers().clone();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(status_code, http::StatusCode::BAD_REQUEST);
        assert_eq!(headers[http::header::CONTENT_TYPE], CONTENT_TYPE_PROTO);
        let status = GoogleRpcStatus::decode(body).unwrap();
        assert_eq!(status.code, 3);
        assert!(
            status
                .message
                .contains(&format!("only {limit} columns accept"))
        );
        assert!(status.message.contains("ZO_COLS_PER_RECORD_LIMIT"));
    }

    // cloud builds reject the unknown test org at the trial check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_otlp_rejects_only_the_metric_whose_stream_key_is_too_long() {
        let gauge = |name: &str| {
            let point = NumberDataPoint {
                time_unix_nano: Utc::now().timestamp_nanos_opt().unwrap() as u64,
                value: Some(number_data_point::Value::AsDouble(1.0)),
                ..Default::default()
            };
            Metric {
                name: name.to_string(),
                data: Some(Data::Gauge(Gauge {
                    data_points: vec![point.clone(), point],
                })),
                ..Default::default()
            }
        };
        let long_name = "m".repeat(infra::file_list::STREAM_KEY_MAX_LEN);
        let request = ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                scope_metrics: vec![ScopeMetrics {
                    metrics: vec![gauge("test_key_len_ok"), gauge(&long_name)],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let resp = otlp_proto(
            "test_org_id",
            request.encode_to_vec().into(),
            IngestUser::from_user_email("a@a.com"),
        )
        .await;
        assert_eq!(resp.status(), http::StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let partial = ExportMetricsServiceResponse::decode(body)
            .unwrap()
            .partial_success
            .unwrap_or_default();

        let bounded =
            infra::file_list::stream_key_violation("test_org_id", StreamType::Metrics, &long_name)
                .is_some();
        if bounded {
            assert_eq!(partial.rejected_data_points, 2);
            assert!(
                partial.error_message.starts_with("Stream name too long"),
                "{}",
                partial.error_message
            );
        } else {
            assert_eq!(partial.rejected_data_points, 0);
        }
        assert!(infra::schema::exists("test_org_id", StreamType::Metrics, "test_key_len_ok").await);
        assert_eq!(
            infra::schema::exists("test_org_id", StreamType::Metrics, &long_name).await,
            !bounded
        );
    }

    /// Nanosecond timestamps now, just past the oldest allowed and just past the newest allowed.
    fn window_edges_nanos() -> (u64, u64, u64) {
        let limit = &config::get_config().limit;
        let now = Utc::now().timestamp_micros();
        let too_old = now - limit.ingest_allowed_upto_micro - 60_000_000;
        let too_new = now + limit.ingest_allowed_in_future_micro + 60_000_000;
        let nanos = |micros: i64| micros as u64 * 1000;
        (nanos(now), nanos(too_old), nanos(too_new))
    }

    fn one_metric_request(name: &str, data: Data) -> ExportMetricsServiceRequest {
        ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                scope_metrics: vec![ScopeMetrics {
                    metrics: vec![Metric {
                        name: name.to_string(),
                        data: Some(data),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        }
    }

    fn timed_point(time_unix_nano: u64, exemplar_times: &[u64]) -> NumberDataPoint {
        NumberDataPoint {
            time_unix_nano,
            value: Some(number_data_point::Value::AsDouble(1.0)),
            exemplars: exemplar_times
                .iter()
                .map(|&time_unix_nano| Exemplar {
                    time_unix_nano,
                    value: Some(exemplar::Value::AsDouble(1.0)),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    fn only_metric(request: &ExportMetricsServiceRequest) -> &Data {
        request.resource_metrics[0].scope_metrics[0].metrics[0]
            .data
            .as_ref()
            .unwrap()
    }

    #[test]
    fn otlp_in_window_points_are_kept() {
        let (now, ..) = window_edges_nanos();
        let mut request = one_metric_request(
            "m",
            Data::Gauge(Gauge {
                data_points: vec![timed_point(now, &[now]), timed_point(now - 1, &[])],
            }),
        );
        let before = request.clone();
        let dropped = drop_out_of_window(&mut request, ingest::IngestWindow::now());
        assert_eq!(dropped, (0, None));
        assert_eq!(request, before);
    }

    #[test]
    fn otlp_too_old_points_are_dropped_for_every_metric_type() {
        let (_, old, _) = window_edges_nanos();
        let datas = [
            Data::Gauge(Gauge {
                data_points: vec![timed_point(old, &[]), timed_point(0, &[])],
            }),
            Data::Sum(Sum {
                data_points: vec![timed_point(old, &[]), timed_point(0, &[])],
                ..Default::default()
            }),
            Data::Histogram(Histogram {
                data_points: vec![
                    HistogramDataPoint {
                        time_unix_nano: old,
                        ..Default::default()
                    };
                    2
                ],
                ..Default::default()
            }),
            Data::ExponentialHistogram(ExponentialHistogram {
                data_points: vec![
                    ExponentialHistogramDataPoint {
                        time_unix_nano: old,
                        ..Default::default()
                    };
                    2
                ],
                ..Default::default()
            }),
            Data::Summary(Summary {
                data_points: vec![
                    SummaryDataPoint {
                        time_unix_nano: old,
                        ..Default::default()
                    };
                    2
                ],
            }),
        ];
        for data in datas {
            let mut request = one_metric_request("m", data);
            let dropped = drop_out_of_window(&mut request, ingest::IngestWindow::now());
            assert_eq!(dropped, (2, Some(ingest::WindowDiscard::TooOld)));
            assert_eq!(
                data_point_count(&request.resource_metrics[0].scope_metrics[0].metrics[0]),
                0
            );
        }
    }

    #[test]
    fn otlp_too_new_points_are_dropped() {
        let (_, _, new) = window_edges_nanos();
        let mut request = one_metric_request(
            "m",
            Data::Gauge(Gauge {
                data_points: vec![timed_point(new, &[]), timed_point(u64::MAX, &[])],
            }),
        );
        let dropped = drop_out_of_window(&mut request, ingest::IngestWindow::now());
        assert_eq!(dropped, (2, Some(ingest::WindowDiscard::TooNew)));
    }

    #[test]
    fn otlp_mixed_points_keep_only_the_in_window_points_and_exemplars() {
        let (now, old, new) = window_edges_nanos();
        let mut request = one_metric_request(
            "m",
            Data::Sum(Sum {
                data_points: vec![
                    timed_point(new, &[]),
                    timed_point(now, &[now, old, new]),
                    timed_point(old, &[now]),
                ],
                ..Default::default()
            }),
        );
        let dropped = drop_out_of_window(&mut request, ingest::IngestWindow::now());
        assert_eq!(dropped, (2, Some(ingest::WindowDiscard::TooNew)));
        let Data::Sum(sum) = only_metric(&request) else {
            unreachable!()
        };
        assert_eq!(sum.data_points.len(), 1);
        assert_eq!(sum.data_points[0].time_unix_nano, now);
        let exemplar_times: Vec<u64> = sum.data_points[0]
            .exemplars
            .iter()
            .map(|e| e.time_unix_nano)
            .collect();
        assert_eq!(exemplar_times, [now]);
    }

    // cloud builds reject the unknown test org at the trial check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_otlp_rejects_only_the_out_of_window_points_as_partial_success() {
        let (now, old, new) = window_edges_nanos();
        let mut request = one_metric_request(
            "test_otlp_window_mixed",
            Data::Gauge(Gauge {
                data_points: vec![
                    timed_point(old, &[]),
                    timed_point(now, &[]),
                    timed_point(new, &[]),
                ],
            }),
        );
        request.resource_metrics[0].scope_metrics[0]
            .metrics
            .push(Metric {
                name: "test_otlp_window_all_old".to_string(),
                data: Some(Data::Gauge(Gauge {
                    data_points: vec![timed_point(old, &[])],
                })),
                ..Default::default()
            });
        let resp = otlp_proto(
            "test_org_id",
            request.encode_to_vec().into(),
            IngestUser::from_user_email("a@a.com"),
        )
        .await;
        assert_eq!(resp.status(), http::StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let partial = ExportMetricsServiceResponse::decode(body)
            .unwrap()
            .partial_success
            .unwrap();
        assert_eq!(partial.rejected_data_points, 3);
        assert_eq!(
            partial.error_message,
            schema::get_upto_discard_error().to_string()
        );
        assert!(
            infra::schema::exists("test_org_id", StreamType::Metrics, "test_otlp_window_mixed")
                .await
        );
        assert!(
            !infra::schema::exists(
                "test_org_id",
                StreamType::Metrics,
                "test_otlp_window_all_old"
            )
            .await
        );
    }

    #[test]
    fn test_write_failure_keeps_write_status_mapping() {
        let status =
            |e: anyhow::Error| write_failure_response(OtlpRequestType::HttpProtobuf, &e).status();
        assert_eq!(
            status(infra::errors::Error::ResourceError("memtable is full".to_string()).into()),
            http::StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            status(infra::errors::Error::ColumnsLimitExceeded("too many".to_string()).into()),
            http::StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status(infra::errors::Error::IngestionError("wal write failed".to_string()).into()),
            http::StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(
            status(anyhow::anyhow!("invalid label")),
            http::StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn test_append_number_points_shared_matches_per_metric_path() {
        use datafusion::arrow::datatypes::{DataType, Field, Schema};
        use opentelemetry_proto::tonic::resource::v1::Resource;

        let resource = Resource {
            attributes: vec![
                string_attr("service.name", "payments"),
                string_attr("env", "prod"),
                string_attr("region", "us-east"),
            ],
            ..Default::default()
        };
        let mut scope_rec = build_resource_rec(Some(&resource));
        scope_rec.insert("instrumentation_library_name".to_string(), json!("otel-rs"));
        scope_rec.insert("instrumentation_library_version".to_string(), json!("1.0"));
        let base_labels = columnar_base_labels_from_map(&scope_rec).unwrap();
        let mut scratch = PointLabels::from_base(&base_labels);

        let schema = Schema::new(vec![
            Field::new(NAME_LABEL, DataType::Utf8, true),
            Field::new("service_name", DataType::Utf8, true),
            Field::new("env", DataType::Utf8, true),
            Field::new("region", DataType::Utf8, true),
            Field::new("instrumentation_library_name", DataType::Utf8, true),
            Field::new("instrumentation_library_version", DataType::Utf8, true),
            Field::new("aggregation_temporality", DataType::Utf8, true),
            Field::new("is_monotonic", DataType::Utf8, true),
            Field::new("start_time", DataType::Utf8, true),
            Field::new("flag", DataType::Utf8, true),
            Field::new(VALUE_LABEL, DataType::Float64, true),
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new(HASH_LABEL, DataType::UInt64, true),
        ]);

        let cases = [
            (
                "cpu_usage",
                None,
                vec![
                    number_point(vec![string_attr("region", "eu-west")], 42.5, 1),
                    number_point(vec![], 12.0, 2),
                ],
            ),
            (
                "http_total",
                Some((aggregation_temporality_str(2), "true")),
                vec![
                    number_point(vec![string_attr("env", "staging")], 100.0, 3),
                    number_point(vec![], 105.0, 4),
                ],
            ),
        ];

        for (metric_name, sum_attrs, points) in cases {
            let mut shared_col = ColumnarStream::for_schema(&schema).unwrap();
            let rejected = append_number_points_shared(
                &mut shared_col,
                &base_labels,
                &mut scratch,
                MetricExtras {
                    name: metric_name,
                    sum: sum_attrs,
                },
                &points,
            );
            assert!(rejected.is_empty(), "{metric_name}");

            let mut direct_col = ColumnarStream::for_schema(&schema).unwrap();
            let rec = build_metric_rec(&scope_rec, metric_name, sum_attrs);
            assert!(append_number_points(&mut direct_col, &rec, &points).is_empty());

            let shared_entries = shared_col.into_entries("org", metric_name).unwrap();
            let direct_entries = direct_col.into_entries("org", metric_name).unwrap();
            assert_eq!(shared_entries.len(), direct_entries.len());
            assert_eq!(shared_entries[0].data_size, direct_entries[0].data_size);
            assert_eq!(
                shared_entries[0].batch.as_ref().unwrap(),
                direct_entries[0].batch.as_ref().unwrap(),
                "{metric_name}"
            );
        }
    }
}
