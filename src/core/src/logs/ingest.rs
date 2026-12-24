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
    collections::{HashMap, HashSet, VecDeque},
    io::{BufRead, Cursor, Read},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::http;
use chrono::Utc;
use config::{
    TIMESTAMP_COL_NAME,
    meta::{
        db_monitoring::is_dbm_server_stream,
        self_reporting::usage::{UsageType, is_internal_rollup_stream},
        stream::{StreamParams, StreamType},
    },
    metrics,
    utils::{
        flatten,
        json::{self, estimate_json_bytes},
        schema::format_stream_name,
        time::now_micros,
    },
};
use flate2::read::GzDecoder;
use infra::{
    errors::{Error, Result},
    schema::get_flatten_level,
};
use ingestion_common::{
    AWSRecordType, BulkResponse, GCPIngestionResponse, IngestUser, IngestionData,
    IngestionDataIter, IngestionError, IngestionRequest, IngestionResponse, IngestionStatus,
    IngestionValueType, KinesisFHIngestionResponse, KinesisFHRequest, RecordStatus, StreamStatus,
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::re_patterns::get_pattern_manager;
use opentelemetry_proto::tonic::{
    collector::metrics::v1::ExportMetricsServiceRequest,
    common::v1::{AnyValue, KeyValue, any_value::Value},
    metrics::v1::metric::Data,
};
use prost::Message;
use transform::TRANSFORM_FAILED;

use super::{
    DestinationSettings, IngestJsonData,
    bulk::{BulkResponseOrder, TS_PARSE_FAILED},
    columnar::JsonColumnar,
    ingestion_log_enabled, log_failed_record,
};
use crate::{
    ingestion::check_ingestion_allowed, logs::handle_timestamp_for_value,
    pipeline::batch_execution::ExecutablePipeline, service::get_formatted_stream_name,
};

/// A misbehaving client can wholly fail thousands of batches a second per stream.
const DISCARD_WARN_INTERVAL: Duration = Duration::from_secs(60);

/// Last wholly-discarded warn per `org/stream`, so the log stays one line a minute each.
static DISCARD_WARN_AT: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

type LogDataByStream = HashMap<String, IngestJsonData>;

struct FinalizeRecordContext<'a> {
    stream_name: &'a str,
    org_id: &'a str,
    flatten_level: u32,
    min_ts: i64,
    max_ts: i64,
    columns_limit: usize,
    user_defined_schema_map: &'a HashMap<String, Option<HashSet<String>>>,
    streams_need_original_map: &'a HashMap<String, bool>,
    streams_need_all_values_map: &'a HashMap<String, bool>,
    need_usage_report: bool,
    log_ingestion_errors: bool,
    dbm_enabled: bool,
    stream_status: &'a mut StreamStatus,
    json_data_by_stream: &'a mut LogDataByStream,
    /// A `_bulk` record's request position, and the accepted positions it joins once buffered.
    bulk_position: Option<(&'a mut VecDeque<usize>, usize)>,
}

/// Why a record could not be prepared for writing.
pub enum PrepareRecordError {
    /// Flattening failed; the record is unusable.
    Flatten(anyhow::Error),
    /// Timestamp unresolvable or window-rejected; carries the flattened record.
    Timestamp(json::Value, anyhow::Error),
}

/// A stream's pipelines and the settings they and the stream impose on each record.
struct StreamRecordNeeds {
    executable_pipelines: Vec<ExecutablePipeline>,
    user_defined_schema_map: HashMap<String, Option<HashSet<String>>>,
    streams_need_original_map: HashMap<String, bool>,
    streams_need_all_values_map: HashMap<String, bool>,
}

impl StreamRecordNeeds {
    async fn load(stream_param: StreamParams) -> Self {
        // No user pipeline may copy a protected stream's rows elsewhere or rewrite them.
        let executable_pipelines =
            if config::meta::self_reporting::protected_streams::is_read_protected_stream(
                &stream_param.stream_name,
            ) {
                Vec::new()
            } else {
                crate::ingestion::get_stream_executable_pipelines(&stream_param).await
            };
        let mut stream_params = vec![stream_param];
        for exec_pl in &executable_pipelines {
            stream_params.extend(exec_pl.get_all_destination_streams());
        }
        let mut needs = Self {
            executable_pipelines,
            user_defined_schema_map: HashMap::new(),
            streams_need_original_map: HashMap::new(),
            streams_need_all_values_map: HashMap::new(),
        };
        crate::ingestion::get_uds_and_original_data_streams(
            &stream_params,
            &mut needs.user_defined_schema_map,
            &mut needs.streams_need_original_map,
            &mut needs.streams_need_all_values_map,
        )
        .await;
        needs
    }

    /// Whether the stream's records must keep their JSON form, ruling out the columnar path.
    fn json_records(&self, stream_name: &str) -> bool {
        !self.executable_pipelines.is_empty()
            || matches!(self.user_defined_schema_map.get(stream_name), Some(Some(_)))
            || self
                .streams_need_original_map
                .get(stream_name)
                .is_some_and(|v| *v)
            || self
                .streams_need_all_values_map
                .get(stream_name)
                .is_some_and(|v| *v)
    }
}

/// A `_bulk` stream's columnar rows with the pipeline and settings snapshot they were planned
/// under.
pub struct BulkPlan {
    pub columnar: JsonColumnar,
    needs: StreamRecordNeeds,
}

/// The `_o2_` write-guard predicate (design §5.3): true when a logs ingest
/// request targeting `stream_name` must be rejected because the stream is an
/// internal rollup stream and the request is user-initiated. Internal writers
/// pass on either flag the gRPC ServiceGraph arm already carries into this
/// module: a `SystemJob` ingest user, or `is_derived`.
fn is_blocked_internal_rollup_write(
    stream_name: &str,
    user: &IngestUser,
    is_derived: bool,
) -> bool {
    is_internal_rollup_stream(stream_name) && !is_internal_writer(user, is_derived)
}

/// A pipeline-derived write or a server-side job; a user credential is never one.
fn is_internal_writer(user: &IngestUser, is_derived: bool) -> bool {
    is_derived || matches!(user, IngestUser::SystemJob(_))
}

/// Keyed on the destination: gRPC relabels forwarded customer writes as `InternalGrpc`.
#[cfg(any(feature = "enterprise", test))]
fn should_apply_sdr(org_id: &str, stream_name: &str) -> bool {
    !config::meta::self_reporting::redaction::is_self_reporting_stream(
        org_id,
        stream_name,
        StreamType::Logs,
    )
}

pub async fn ingest(
    thread_id: usize,
    org_id: &str,
    in_stream_name: &str,
    in_req: IngestionRequest,
    user: IngestUser,
    extend_json: Option<&HashMap<String, serde_json::Value>>,
    is_derived: bool,
) -> Result<IngestionResponse> {
    ingest_inner(
        thread_id,
        org_id,
        in_stream_name,
        in_req,
        user,
        extend_json,
        is_derived,
        None,
        None,
    )
    .await
}

/// Ingests one stream's `_bulk` records beside the rows its data lines already built.
pub(super) async fn ingest_bulk(
    thread_id: usize,
    org_id: &str,
    stream_name: &str,
    records: Vec<json::Value>,
    plan: Option<BulkPlan>,
    user: IngestUser,
    response_order: &mut BulkResponseOrder,
) -> Result<IngestionResponse> {
    ingest_inner(
        thread_id,
        org_id,
        stream_name,
        IngestionRequest::JsonValues(IngestionValueType::Bulk, records),
        user,
        None,
        false,
        plan,
        Some(response_order),
    )
    .await
}

/// The columnar plan for a `_bulk` stream, under the preconditions `ingest` applies to `_json`.
pub async fn plan_bulk_columnar(
    org_id: &str,
    stream_name: &str,
    time_range: (i64, i64),
) -> Option<BulkPlan> {
    // rows are matched to their stream by the name `ingest` resolves
    if resolve_stream_name(org_id, stream_name).await.ok()? != stream_name {
        return None;
    }
    let needs =
        StreamRecordNeeds::load(StreamParams::new(org_id, stream_name, StreamType::Logs)).await;
    if needs.json_records(stream_name) {
        return None;
    }
    let flatten_level = get_flatten_level(org_id, stream_name, StreamType::Logs).await;
    let columnar = JsonColumnar::plan(org_id, stream_name, flatten_level, time_range).await?;
    Some(BulkPlan { columnar, needs })
}

/// Flatten a record and resolve its timestamp — the only two steps of record
/// preparation that can reject an event.
///
/// Shared with the HEC collector's pre-write validation pass, which must reach
/// the same verdict as the write does; a second implementation would drift.
pub fn prepare_record(
    item: json::Value,
    flatten_level: u32,
    min_ts: i64,
    max_ts: i64,
) -> std::result::Result<(json::Value, i64), PrepareRecordError> {
    let mut res =
        flatten::flatten_with_level(item, flatten_level).map_err(PrepareRecordError::Flatten)?;
    match handle_timestamp_for_value(&mut res, min_ts, max_ts) {
        Ok(ts) => Ok((res, ts)),
        Err(e) => Err(PrepareRecordError::Timestamp(res, e)),
    }
}

#[allow(clippy::too_many_arguments)]
async fn ingest_inner(
    thread_id: usize,
    org_id: &str,
    in_stream_name: &str,
    in_req: IngestionRequest,
    user: IngestUser,
    extend_json: Option<&HashMap<String, serde_json::Value>>,
    is_derived: bool,
    bulk_plan: Option<BulkPlan>,
    response_order: Option<&mut BulkResponseOrder>,
) -> Result<IngestionResponse> {
    let start = std::time::Instant::now();
    let started_at: i64 = Utc::now().timestamp_micros();
    let cfg = config::get_config();
    let need_usage_report = in_req.should_report_usage();
    // Usage counts only from a server-side identity; a user credential cannot claim it.
    #[cfg(feature = "enterprise")]
    let usage_request =
        matches!(in_req, IngestionRequest::Usage(_)) && matches!(user, IngestUser::SystemJob(_));
    let log_ingestion_errors = ingestion_log_enabled().await;
    // A scanner outage must never fail ingestion; the evidence row says it failed open.
    #[cfg(feature = "enterprise")]
    let pattern_manager = match get_pattern_manager().await {
        Ok(manager) => Some(manager),
        Err(_) if !should_apply_sdr(org_id, in_stream_name) => None,
        Err(e) => {
            // Reported once the destination streams and their records are known, below.
            log::error!(
                "[LOGS:JSON] failed to get pattern manager for SDR redaction: org_id: {org_id}, error: {e}"
            );
            None
        }
    };
    let stream_type = StreamType::Logs;

    // check stream
    let stream_name = resolve_stream_name(org_id, in_stream_name).await?;
    if stream_name.is_empty() {
        return Err(Error::IngestionError("Stream name is empty".to_string()));
    }
    // Internal writers pass the same test as the rollup write guard below.
    #[cfg(feature = "enterprise")]
    let platform_write = {
        let internal_writer = is_internal_writer(&user, is_derived);
        let source = stream_name.clone();
        move |stream: &str| {
            config::meta::self_reporting::redaction::is_platform_write(
                usage_request,
                internal_writer,
                &source,
                stream,
            )
        }
    };
    // Refused here, before any pipeline runs: a remote-stream destination writes inside it.
    #[cfg(feature = "enterprise")]
    if let Some(reason) = crate::ingestion::sdr_fail_closed_refusal(
        org_id,
        StreamType::Logs,
        &[(&stream_name, 0)],
        &platform_write,
    )
    .await
    {
        return Err(Error::ResourceError(reason));
    }
    let dbm_gate = cfg.db_monitoring.enabled && is_dbm_server_stream(&stream_name);

    // Block user ingestion into internal rollup streams (_o2_*,
    // _agent_signals) in ALL editions — they are written only by internal
    // aggregation jobs (service graph, agent signals, database monitoring); a
    // user write here would poison what the topology and DBM APIs serve. The
    // platform's own writers pass: the gRPC ServiceGraph arm ingests as a
    // `SystemJob` user with `is_derived` set (see
    // `src/api/grpc/.../request/ingest.rs`), and pipeline-derived routing
    // carries `is_derived` as well.
    if is_blocked_internal_rollup_write(&stream_name, &user, is_derived) {
        return Err(Error::IngestionError(format!(
            "stream '{stream_name}' is an internal rollup stream and cannot be ingested into"
        )));
    }

    // check system resource
    check_ingestion_allowed(org_id, stream_type, Some(&stream_name)).await?;

    let now = now_micros();
    let min_ts = now - cfg.limit.ingest_allowed_upto_micro;
    let max_ts = now + cfg.limit.ingest_allowed_in_future_micro;

    let index_all_max_value_length = cfg.limit.index_all_max_value_length;
    let columns_limit = cfg.limit.req_cols_per_record_limit;

    let mut derived_streams = HashSet::new();
    if is_derived {
        derived_streams.insert(stream_name.to_string());
    }

    let (needs, bulk_columnar) = request_needs(
        StreamParams::new(org_id, &stream_name, stream_type),
        bulk_plan,
    )
    .await;
    // JsonColumnar::plan already refuses the fast path for streams SDR acts on.
    let needs_json_records = extend_json.is_some() || needs.json_records(&stream_name);
    let StreamRecordNeeds {
        executable_pipelines,
        mut user_defined_schema_map,
        mut streams_need_original_map,
        mut streams_need_all_values_map,
    } = needs;
    // Pipeline outputs have no per-record provenance, so their items carry no request position.
    let mut response_order = response_order.filter(|_| executable_pipelines.is_empty());
    let mut bulk_positions = response_order
        .as_deref_mut()
        .map(|order| (order.records.iter().copied(), &mut order.accepted));
    let mut pipeline_inputs = Vec::new();
    let mut original_options = Vec::new();
    // with pipeline, we need to store original if any of the destinations requires original
    let store_original_when_pipeline_exists =
        !executable_pipelines.is_empty() && streams_need_original_map.values().any(|val| *val);
    // End get user defined schema

    let flatten_level = match &bulk_columnar {
        Some(columnar) => columnar.flatten_level(),
        None => get_flatten_level(org_id, &stream_name, stream_type).await,
    };

    let mut columnar = if bulk_columnar.is_some() {
        bulk_columnar
    } else if matches!(
        in_req,
        IngestionRequest::JSON(_) | IngestionRequest::Multi(_)
    ) && !needs_json_records
    {
        JsonColumnar::plan(org_id, &stream_name, flatten_level, (min_ts, max_ts)).await
    } else {
        None
    };

    let json_req: Vec<json::Value>; // to hold json request because of borrow checker
    let (endpoint, usage_type, data) = match in_req {
        IngestionRequest::JSON(req) => {
            json_req = match columnar.as_mut().and_then(|c| c.parse(&req)) {
                Some(unaccepted) => unaccepted,
                None => {
                    columnar = None;
                    parse_json_body(&req)?
                }
            };
            (
                "/api/org/ingest/logs/_json",
                UsageType::Json,
                IngestionData::JSON(json_req),
            )
        }
        IngestionRequest::Multi(req) => {
            let data = if let Some(c) = columnar.as_mut()
                && c.parse_multi(&req).await
            {
                IngestionData::JSON(Vec::new())
            } else {
                columnar = None;
                IngestionData::Multi(req)
            };
            ("/api/org/ingest/logs/_multi", UsageType::Multi, data)
        }
        IngestionRequest::JsonValues(IngestionValueType::Bulk, logs) => (
            "/api/org/ingest/logs/_bulk",
            UsageType::Bulk,
            IngestionData::JSON(logs),
        ),
        IngestionRequest::JsonValues(IngestionValueType::Hec, logs) => (
            "/api/org/ingest/logs/_hec",
            UsageType::Hec,
            IngestionData::JSON(logs),
        ),
        IngestionRequest::JsonValues(IngestionValueType::Loki, logs) => (
            "/api/org/ingest/logs/_loki",
            UsageType::Loki,
            IngestionData::JSON(logs),
        ),
        IngestionRequest::GCP(req) => (
            "/api/org/ingest/logs/_gcs",
            UsageType::GCPSubscription,
            IngestionData::GCP(req),
        ),
        IngestionRequest::KinesisFH(req) => (
            "/api/org/ingest/logs/_kinesis",
            UsageType::KinesisFirehose,
            IngestionData::KinesisFH(req),
        ),
        IngestionRequest::RUM(req) => (
            "/api/org/ingest/logs/_rum",
            UsageType::RUM,
            IngestionData::Multi(req),
        ),
        IngestionRequest::Usage(req) => {
            json_req = parse_json_body(&req)?;
            (
                "/api/org/ingest/logs/_usage",
                UsageType::Json,
                IngestionData::JSON(json_req),
            )
        }
    };

    let mut stream_status = StreamStatus::new(&stream_name);
    let mut json_data_by_stream: LogDataByStream = HashMap::new();
    let mut size_by_stream = HashMap::new();
    for ret in data.iter() {
        let input_position = bulk_positions
            .as_mut()
            .and_then(|(records, _)| records.next());
        let mut item = match ret {
            Ok(item) => item,
            Err(IngestionError::PayloadTooLarge(e)) => {
                log::error!("IngestionError: {e}");
                return Err(Error::PayloadTooLarge(e));
            }
            Err(e) => {
                log::error!("[LOGS:JSON] IngestionError: org_id: {org_id}, error: {e:?}");
                return Err(Error::IngestionError(format!("Failed processing: {e:?}")));
            }
        };

        if let Some(extend) = extend_json.as_ref()
            && let Err(e) = add_extra_fields(&mut item, extend)
        {
            log::error!("[LOGS:JSON] IngestionError: org_id: {org_id}, error: {e}");
            return Err(e);
        }

        // store a copy of original data before it's being transformed and/or flattened, when
        // 1. original data is an object
        let original_data = if item.is_object() {
            // 2. current stream does not have pipeline
            if executable_pipelines.is_empty() {
                // current stream requires original
                streams_need_original_map
                    .get(&stream_name)
                    .is_some_and(|v| *v)
                    .then(|| item.to_string())
            } else {
                // 3. with pipeline, storing original as long as streams_need_original_set is not
                //    empty
                // because not sure the pipeline destinations
                store_original_when_pipeline_exists.then(|| item.to_string())
            }
        } else {
            None // `item` won't be flattened, no need to store original
        };

        // we report stream size before pushing data to pipeline
        // this is to capture the actual size of stream at the time of ingestion
        let size: &mut usize = size_by_stream.entry(stream_name.clone()).or_insert(0);
        *size += estimate_json_bytes(&item);

        if !executable_pipelines.is_empty() {
            // a function can run before flatten, which reads `-0` as `0`
            json::drop_zero_sign(&mut item);
            // buffer the records, timestamp, and originals for pipeline batch processing
            pipeline_inputs.push(item);
            original_options.push(original_data);
        } else if !finalize_and_buffer_record(
            item,
            original_data,
            &mut FinalizeRecordContext {
                stream_name: &stream_name,
                org_id,
                flatten_level,
                min_ts,
                max_ts,
                columns_limit,
                user_defined_schema_map: &user_defined_schema_map,
                streams_need_original_map: &streams_need_original_map,
                streams_need_all_values_map: &streams_need_all_values_map,
                need_usage_report,
                log_ingestion_errors,
                dbm_enabled: dbm_gate,
                stream_status: &mut stream_status,
                json_data_by_stream: &mut json_data_by_stream,
                bulk_position: bulk_positions
                    .as_mut()
                    .map(|(_, accepted)| &mut **accepted)
                    .zip(input_position),
            },
        ) {
            continue;
        }
        tokio::task::coop::consume_budget().await;
    }

    if let Some(columnar) = columnar.as_ref().filter(|c| c.rows() > 0) {
        *size_by_stream.entry(stream_name.clone()).or_insert(0) += columnar.input_bytes();
        json_data_by_stream
            .entry(stream_name.clone())
            .or_insert_with(|| (Vec::new(), need_usage_report.then_some(0)));
    }

    // batch process records through pipeline
    if !executable_pipelines.is_empty() {
        let records_count = pipeline_inputs.len();
        let evaluation_tasks = crate::ingestion::spawn_llm_evaluations(
            org_id,
            &stream_name,
            &executable_pipelines,
            &pipeline_inputs,
            Some(&stream_name),
        );
        for exec_pl in executable_pipelines
            .iter()
            .filter(|p| !crate::ingestion::is_llm_evaluation(p))
        {
            let pipeline_start = std::time::Instant::now();
            let pl_result = exec_pl
                .process_batch(org_id, pipeline_inputs.clone(), Some(stream_name.clone()))
                .await;
            if cfg.common.print_key_event {
                // Pipeline wall-time vs total ingest elapsed so far, to see the realtime
                // pipeline's share of ingestion latency at the ingest layer.
                log::info!(
                    "[Pipeline:Timing] ingest org={org_id} stream={stream_name} pipeline={} records={records_count} pipeline_ms={} ingest_elapsed_ms={}",
                    exec_pl.get_pipeline_name(),
                    pipeline_start.elapsed().as_millis(),
                    start.elapsed().as_millis(),
                );
            }
            match pl_result {
                Err(e) => {
                    log::error!(
                        "[Pipeline] for stream {org_id}/{stream_name}: Batch execution error: {e}.",
                    );
                    stream_status.status.failed += records_count as u32;
                    stream_status.status.error = format!("Pipeline batch execution error: {e}");
                    metrics::INGEST_ERRORS
                        .with_label_values(&[
                            org_id,
                            StreamType::Logs.as_str(),
                            &stream_name,
                            TRANSFORM_FAILED,
                        ])
                        .inc();
                }
                Ok(pl_results) => {
                    let function_no = exec_pl.num_of_func();
                    for (stream_params, stream_pl_results) in pl_results {
                        if stream_params.stream_type != StreamType::Logs {
                            continue;
                        }

                        let destination_stream = stream_params.stream_name.to_string();
                        let dest_dbm_gate =
                            cfg.db_monitoring.enabled && is_dbm_server_stream(&destination_stream);
                        if config::meta::pipeline::is_forbidden_destination(
                            &stream_name,
                            &destination_stream,
                            false,
                        ) {
                            log::warn!(
                                "[Pipeline] {org_id}/{stream_name}: dropped records routed to \
                                 internal stream {destination_stream}"
                            );
                            stream_status.status.failed += stream_pl_results.len() as u32;
                            continue;
                        }
                        if !derived_streams.contains(&destination_stream) {
                            derived_streams.insert(destination_stream.clone());
                        }

                        if !user_defined_schema_map.contains_key(&destination_stream) {
                            // a new dynamically created stream. need to check the two maps
                            // again
                            crate::ingestion::get_uds_and_original_data_streams(
                                &[stream_params],
                                &mut user_defined_schema_map,
                                &mut streams_need_original_map,
                                &mut streams_need_all_values_map,
                            )
                            .await;
                        }
                        let settings = DestinationSettings {
                            org_id,
                            stream_name: &destination_stream,
                            dbm: dest_dbm_gate,
                            uds_fields: user_defined_schema_map
                                .get(&destination_stream)
                                .and_then(Option::as_ref),
                            need_original: streams_need_original_map
                                .get(&destination_stream)
                                .is_some_and(|v| *v),
                        };
                        let need_all_values = streams_need_all_values_map
                            .get(&destination_stream)
                            .is_some_and(|v| *v);

                        for (idx, mut res) in stream_pl_results {
                            // handle timestamp
                            let timestamp =
                                match handle_timestamp_for_value(&mut res, min_ts, max_ts) {
                                    Ok(ts) => ts,
                                    Err(e) => {
                                        count_timestamp_rejection(&mut stream_status.status, &e);
                                        metrics::INGEST_ERRORS
                                            .with_label_values(&[
                                                org_id,
                                                StreamType::Logs.as_str(),
                                                &stream_name,
                                                TS_PARSE_FAILED,
                                            ])
                                            .inc();
                                        log_failed_record(
                                            log_ingestion_errors,
                                            &res,
                                            &e.to_string(),
                                        );
                                        continue;
                                    }
                                };

                            // we calculate the size BEFORE applying uds
                            let original_size = estimate_json_bytes(&res);

                            let local_val = match res.take() {
                                json::Value::Object(val) => val,
                                _ => unreachable!(),
                            };
                            // a ResultArray record carries idx usize::MAX and has no source record
                            let local_val = settings.apply(
                                local_val,
                                original_options
                                    .get(idx)
                                    .and_then(|o| o.as_deref())
                                    .map(Cow::Borrowed),
                                None,
                            );
                            if let Err(e) = crate::ingestion::check_record_columns_limit(
                                org_id,
                                StreamType::Logs,
                                &destination_stream,
                                &local_val,
                                columns_limit,
                                if need_all_values {
                                    &[config::ALL_VALUES_COL_NAME]
                                } else {
                                    &[]
                                },
                            ) {
                                stream_status.status.failed += 1;
                                stream_status.status.error = e.to_string();
                                continue;
                            }

                            let (ts_data, fn_num) = json_data_by_stream
                                .entry(destination_stream.clone())
                                .or_insert_with(|| (Vec::new(), None));
                            ts_data.push((timestamp, local_val));
                            *fn_num = need_usage_report.then_some(function_no);

                            // Since we report the size for the original stream before the
                            // pipeline execution we need to
                            // skip reporting the actual size on disk.
                            if destination_stream.ne(&stream_name) {
                                let size = size_by_stream
                                    .entry(destination_stream.clone())
                                    .or_insert(0);
                                *size += original_size;
                            }

                            tokio::task::coop::consume_budget().await;
                        }
                    }
                }
            }
        } // for each pipeline

        crate::ingestion::join_llm_evaluations(evaluation_tasks, org_id, &stream_name).await;

        if crate::ingestion::should_preserve_source(
            org_id,
            &stream_name,
            &executable_pipelines,
            json_data_by_stream.contains_key(&stream_name),
        ) {
            for (idx, item) in pipeline_inputs.iter().enumerate() {
                let _ = finalize_and_buffer_record(
                    item.clone(),
                    original_options[idx].clone(),
                    &mut FinalizeRecordContext {
                        stream_name: &stream_name,
                        org_id,
                        flatten_level,
                        min_ts,
                        max_ts,
                        columns_limit,
                        user_defined_schema_map: &user_defined_schema_map,
                        streams_need_original_map: &streams_need_original_map,
                        streams_need_all_values_map: &streams_need_all_values_map,
                        need_usage_report,
                        log_ingestion_errors,
                        dbm_enabled: dbm_gate,
                        stream_status: &mut stream_status,
                        json_data_by_stream: &mut json_data_by_stream,
                        bulk_position: None,
                    },
                );
            }
        }
    }

    // if no data, fast return
    if json_data_by_stream.is_empty() {
        // Wholly-discarded batch skips the write path below, so count/warn its drops here.
        warn_and_count_discards(org_id, endpoint, &stream_status);
        return Ok(IngestionResponse::new(
            http::StatusCode::OK.into(),
            vec![stream_status],
        ));
    }

    // drop memory-intensive variables
    drop(streams_need_original_map);
    drop(executable_pipelines);
    drop(original_options);
    drop(user_defined_schema_map);

    // Pipeline destinations, which the check before the pipelines could not see.
    #[cfg(feature = "enterprise")]
    {
        let streams: Vec<(&str, u64)> = json_data_by_stream
            .iter()
            .map(|(stream, data)| (stream.as_str(), data.0.len() as u64))
            .collect();
        if let Some(reason) = crate::ingestion::sdr_fail_closed_refusal(
            org_id,
            StreamType::Logs,
            &streams,
            &platform_write,
        )
        .await
        {
            return Err(Error::ResourceError(reason));
        }
    }

    #[cfg(feature = "enterprise")]
    if pattern_manager.is_none() {
        // One row per destination stream: a pipeline fans a request out to several.
        for (stream, data) in json_data_by_stream.iter() {
            if !should_apply_sdr(org_id, stream) {
                continue;
            }
            let records = &data.0;
            crate::self_reporting::redaction_evidence::publish_scan_unavailable(
                &config::meta::self_reporting::redaction::EvidenceScope::new(
                    org_id,
                    stream,
                    StreamType::Logs,
                ),
                config::meta::self_reporting::redaction::FailPosture::Open,
                records.len() as u64,
                config::meta::self_reporting::redaction::DataWindow::from_timestamps(
                    records.iter().map(|(ts, _)| *ts),
                ),
            )
            .await;
        }
    }

    #[cfg(feature = "enterprise")]
    if let Some(pattern_manager) = pattern_manager.as_ref() {
        for (stream, data) in json_data_by_stream.iter_mut() {
            if !should_apply_sdr(org_id, stream) {
                continue;
            }
            if let Err(e) =
                pattern_manager.process_at_ingestion(org_id, StreamType::Logs, stream, &mut data.0)
            {
                log::error!(
                    "[LOGS:JSON] error in processing records for patterns for stream {org_id}/{stream} : {e}"
                );
            }
        }
    }

    super::insert_all_values(
        &mut json_data_by_stream,
        &streams_need_all_values_map,
        index_all_max_value_length,
    );
    drop(streams_need_all_values_map);

    let mut write_status = None;
    let (metric_rpt_status_code, response_body, stream_skipped) = {
        let mut status = if usage_type == UsageType::Bulk {
            IngestionStatus::Bulk(BulkResponse {
                took: 0,
                errors: false,
                items: vec![],
            })
        } else {
            IngestionStatus::Record(stream_status.status.clone())
        };
        let write_result = super::write_logs_by_stream(
            thread_id,
            org_id,
            &user.to_email(),
            (started_at, &start),
            usage_type,
            &mut status,
            json_data_by_stream,
            size_by_stream,
            derived_streams,
            columnar,
            response_order,
        )
        .await;
        match status {
            IngestionStatus::Record(status) => {
                stream_status.status = status;
            }
            IngestionStatus::Bulk(items) => {
                stream_status.items.extend(items.items);
            }
        };
        match write_result {
            Ok(skipped) => ("200", stream_status, skipped),
            Err(e) => {
                log::error!("[LOGS:JSON] Error while writing logs: org_id: {org_id}, error: {e}");
                write_status = Some(crate::ingestion::write_error_status(&e).as_u16());
                ("500", stream_status, false)
            }
        }
    };

    // update ingestion metrics
    let took_time = start.elapsed().as_secs_f64();
    // Bulk requests are counted by the bulk handler (bulk.rs) once per HTTP request.
    // Counting here would result in N increments (one per stream) plus 1 from bulk.rs.
    if !matches!(usage_type, UsageType::Bulk) {
        metrics::HTTP_RESPONSE_TIME
            .with_label_values(&[
                endpoint,
                metric_rpt_status_code,
                org_id,
                StreamType::Logs.as_str(),
                "",
                "",
            ])
            .observe(took_time);
        metrics::HTTP_INCOMING_REQUESTS
            .with_label_values(&[
                endpoint,
                metric_rpt_status_code,
                org_id,
                StreamType::Logs.as_str(),
                "",
                "",
            ])
            .inc();
    }

    warn_and_count_discards(org_id, endpoint, &response_body);

    // A write failure used to be visible only in the metric label while the
    // caller still saw 200. Signalled on `write_failed` and NOT on `code`, which
    // is a serialized body field on every legacy route sharing this function.
    Ok(
        IngestionResponse::new(http::StatusCode::OK.into(), vec![response_body])
            .with_write_failed(metric_rpt_status_code == "500")
            .with_write_status(write_status)
            .with_stream_skipped(stream_skipped),
    )
}

/// The snapshot a request runs under; a `_bulk` stream's whole batch keeps its plan's.
async fn request_needs(
    stream_param: StreamParams,
    bulk_plan: Option<BulkPlan>,
) -> (StreamRecordNeeds, Option<JsonColumnar>) {
    match bulk_plan {
        Some(BulkPlan { columnar, needs }) => (needs, Some(columnar)),
        None => (StreamRecordNeeds::load(stream_param).await, None),
    }
}

/// The name the writer uses for `in_stream_name`; `skip_formatting_stream_name` looks it up.
pub(super) async fn resolve_stream_name(org_id: &str, in_stream_name: &str) -> Result<String> {
    Ok(if config::get_config().common.skip_formatting_stream_name {
        get_formatted_stream_name(StreamParams::new(org_id, in_stream_name, StreamType::Logs))
            .await?
    } else {
        format_stream_name(in_stream_name.to_string())
    })
}

/// Whether SDR rewrites or counts this stream's records, which it reads only as JSON.
/// Fails toward JSON: without the pattern manager the fail-open evidence counts the JSON records.
#[cfg(feature = "enterprise")]
pub(super) async fn sdr_acts_on(org_id: &str, stream_name: &str) -> bool {
    should_apply_sdr(org_id, stream_name)
        && match get_pattern_manager().await {
            Ok(manager) => manager.has_stream_associations(org_id, StreamType::Logs, stream_name),
            Err(_) => true,
        }
}

/// A body is an array of records or a single record.
fn parse_json_body(body: &[u8]) -> Result<Vec<json::Value>> {
    match json::from_slice(body) {
        Ok(records) => Ok(records),
        Err(_) => Ok(vec![json::from_slice(body)?]),
    }
}

/// RUM intake is NDJSON with one object per line, so any other record is refused.
fn add_extra_fields(item: &mut json::Value, extend: &HashMap<String, json::Value>) -> Result<()> {
    let Some(record) = item.as_object_mut() else {
        return Err(Error::IngestionError(
            "Failed processing: each line must be a JSON object".to_string(),
        ));
    };
    for (key, val) in extend {
        record.insert(key.clone(), val.clone());
    }
    Ok(())
}

/// Count one rejected record on a stream's status, separating an ingestion-window
/// POLICY drop from a record that genuinely could not be prepared.
///
/// Both the pipeline and non-pipeline timestamp paths must agree here: the HEC
/// collector reads `failed > policy_dropped` to decide code 6 vs code 0, so a
/// window drop counted only as `failed` returns a 400 the client never retries
/// and makes it discard its in-window events too.
fn count_timestamp_rejection(status: &mut ingestion_common::RecordStatus, e: &anyhow::Error) {
    status.failed += 1;
    if schema::is_window_discard_error(e) {
        status.policy_dropped += 1;
    }
    status.error = e.to_string();
}

/// True when a batch stored nothing at all, the case a 200 hides most completely.
fn is_wholly_discarded(status: &RecordStatus) -> bool {
    status.failed > 0 && status.successful == 0
}

/// True when a discarded batch is worth a warn at all.
///
/// A partial drop qualifies: a mixed batch keeps `successful > 0` forever, so a source with
/// skewed timestamps loses records indefinitely with nothing said.
fn warrants_discard_warn(status: &RecordStatus) -> bool {
    status.failed > 0
}

/// Warn and count the records a success status hides.
fn warn_and_count_discards(org_id: &str, endpoint: &str, status: &StreamStatus) {
    if status.status.policy_dropped > 0 {
        metrics::INGEST_RECORDS_DROPPED
            .with_label_values(&[org_id, StreamType::Logs.as_str(), "ingestion_window"])
            .inc_by(status.status.policy_dropped as u64);
    }
    if !warrants_discard_warn(&status.status) {
        return;
    }
    if !discard_warn_permitted(&format!("{org_id}/{}", status.name), Instant::now()) {
        return;
    }
    if is_wholly_discarded(&status.status) {
        log::warn!(
            "[INGEST] {endpoint} {org_id}/{}: discarded all {} record(s), none stored: {}",
            status.name,
            status.status.failed,
            status.status.error
        );
    } else {
        log::warn!(
            "[INGEST] {endpoint} {org_id}/{}: discarded {} of {} record(s), {} stored: {}",
            status.name,
            status.status.failed,
            status.status.failed + status.status.successful,
            status.status.successful,
            status.status.error
        );
    }
}

/// At most one warn per stream per interval; a poisoned lock silences rather than panics.
fn discard_warn_permitted(key: &str, now: Instant) -> bool {
    let Ok(mut warned_at) = DISCARD_WARN_AT.lock() else {
        return false;
    };
    match warned_at.get(key) {
        Some(last) if now.duration_since(*last) < DISCARD_WARN_INTERVAL => false,
        _ => {
            warned_at.insert(key.to_string(), now);
            true
        }
    }
}

/// Finalize a log record (flatten, resolve timestamp, apply UDS, add
/// `_original` if configured) and push it into `json_data_by_stream`.
///
/// Returns `true` on success, `false` when the record should be skipped
/// (the caller should `continue`).
fn finalize_and_buffer_record(
    item: json::Value,
    original_data: Option<String>,
    ctx: &mut FinalizeRecordContext<'_>,
) -> bool {
    let bulk_doc_id = ctx
        .bulk_position
        .as_ref()
        .and_then(|_| item.get("_id")?.as_str())
        .map(String::from);
    let (mut res, timestamp) = match prepare_record(item, ctx.flatten_level, ctx.min_ts, ctx.max_ts)
    {
        Ok(v) => v,
        Err(PrepareRecordError::Flatten(e)) => {
            ctx.stream_status.status.failed += 1;
            ctx.stream_status.status.error = e.to_string();
            log::error!("Record flattening error: {e}");
            reject_bulk_record(
                ctx,
                bulk_doc_id,
                None,
                crate::logs::bulk::SCHEMA_CONFORMANCE_FAILED,
                e.to_string(),
            );
            return false;
        }
        Err(PrepareRecordError::Timestamp(res, e)) => {
            count_timestamp_rejection(&mut ctx.stream_status.status, &e);
            metrics::INGEST_ERRORS
                .with_label_values(&[
                    ctx.org_id,
                    StreamType::Logs.as_str(),
                    ctx.stream_name,
                    crate::logs::bulk::TS_PARSE_FAILED,
                ])
                .inc();
            log_failed_record(ctx.log_ingestion_errors, &res, &e.to_string());
            reject_bulk_record(
                ctx,
                bulk_doc_id,
                Some(res),
                crate::logs::bulk::TS_PARSE_FAILED,
                e.to_string(),
            );
            return false;
        }
    };
    let local_val = match res.take() {
        json::Value::Object(val) => val,
        _ => {
            ctx.stream_status.status.failed += 1;
            reject_bulk_record(
                ctx,
                bulk_doc_id,
                None,
                crate::logs::bulk::SCHEMA_CONFORMANCE_FAILED,
                "record is not a JSON object".to_string(),
            );
            return false;
        }
    };
    let settings = DestinationSettings {
        org_id: ctx.org_id,
        stream_name: ctx.stream_name,
        dbm: ctx.dbm_enabled,
        uds_fields: ctx
            .user_defined_schema_map
            .get(ctx.stream_name)
            .and_then(Option::as_ref),
        need_original: ctx
            .streams_need_original_map
            .get(ctx.stream_name)
            .is_some_and(|v| *v),
    };
    let local_val = settings.apply(local_val, original_data.map(Cow::Owned), None);
    let need_all_values = ctx
        .streams_need_all_values_map
        .get(ctx.stream_name)
        .is_some_and(|v| *v);
    // after UDS packing and `_original`, and counting the `_all_values` added after SDR, so it
    // counts the columns the batch check will see
    if let Err(e) = crate::ingestion::check_record_columns_limit(
        ctx.org_id,
        StreamType::Logs,
        ctx.stream_name,
        &local_val,
        ctx.columns_limit,
        if need_all_values {
            &[config::ALL_VALUES_COL_NAME]
        } else {
            &[]
        },
    ) {
        ctx.stream_status.status.failed += 1;
        ctx.stream_status.status.error = e.to_string();
        reject_bulk_record(
            ctx,
            bulk_doc_id,
            None,
            crate::logs::bulk::SCHEMA_CONFORMANCE_FAILED,
            e.to_string(),
        );
        return false;
    }
    match ctx.json_data_by_stream.get_mut(ctx.stream_name) {
        Some((ts_data, fn_num)) => {
            ts_data.push((timestamp, local_val));
            *fn_num = ctx.need_usage_report.then_some(0);
        }
        None => {
            ctx.json_data_by_stream.insert(
                ctx.stream_name.to_string(),
                (
                    vec![(timestamp, local_val)],
                    ctx.need_usage_report.then_some(0),
                ),
            );
        }
    };
    if let Some((accepted, position)) = ctx.bulk_position.as_mut() {
        accepted.push_back(*position);
    }
    true
}

/// Answers a `_bulk` record finalization refused with a failed item at its request position.
fn reject_bulk_record(
    ctx: &mut FinalizeRecordContext<'_>,
    doc_id: Option<String>,
    value: Option<json::Value>,
    failure_type: &str,
    reason: String,
) {
    let Some((_, position)) = ctx.bulk_position.as_ref() else {
        return;
    };
    let mut item = crate::logs::bulk::failed_item(
        "index".to_string(),
        ctx.stream_name.to_string(),
        doc_id.unwrap_or_default(),
        value,
        failure_type.to_string(),
        reason,
    );
    for failed in item.values_mut() {
        failed.request_position = Some(*position);
    }
    ctx.stream_status.items.push(item);
}

struct IngestionDataIterator(IngestionDataIter);

impl Iterator for IngestionDataIterator {
    type Item = Result<json::Value, IngestionError>;

    fn next(&mut self) -> Option<Result<json::Value, IngestionError>> {
        match &mut self.0 {
            IngestionDataIter::JSONIter(iter) => iter.next().map(Ok),
            IngestionDataIter::MultiIter(iter) => loop {
                match iter.next() {
                    Some(Ok(line)) if line.trim().is_empty() => {
                        // If the line is empty, just continue to the next iteration.
                        continue;
                    }
                    Some(Ok(line)) => {
                        // If the line is not empty, attempt to parse it as JSON.
                        return Some(json::from_str(&line).map_err(IngestionError::from));
                    }
                    Some(Err(e)) => {
                        // If there's an error reading the line, return it.
                        return Some(Err(IngestionError::from(e)));
                    }
                    None => {
                        // If there are no more lines, return None.
                        return None;
                    }
                }
            },
            IngestionDataIter::GCP(iter, err) => match err {
                Some(e) => Some(Err(IngestionError::GCPError(e.clone()))),
                None => iter.next().map(Ok),
            },
            IngestionDataIter::KinesisFH(iter, err) => match err.take() {
                Some(e) => Some(Err(e)),
                None => iter.next().map(Ok),
            },
        }
    }
}

#[derive(Debug)]
struct DecompressedTooLarge;

impl std::fmt::Display for DecompressedTooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("decompressed record exceeds the size limit")
    }
}

impl std::error::Error for DecompressedTooLarge {}

trait IngestionDataExt {
    fn iter(self) -> IngestionDataIterator;
}

impl IngestionDataExt for IngestionData {
    fn iter(self) -> IngestionDataIterator {
        let iter = match self {
            IngestionData::JSON(vec) => IngestionDataIter::JSONIter(vec.into_iter()),
            IngestionData::Multi(data) => {
                let cursor = Cursor::new(data);
                IngestionDataIter::MultiIter(std::io::BufReader::new(cursor).lines())
            }
            IngestionData::GCP(request) => {
                let data = &request.message.data;
                let request_id = &request.message.message_id;
                let req_timestamp = &request.message.publish_time;
                let limit = config::get_config().limit.req_payload_limit;
                let parsed = decode_and_decompress_to_string(data, limit)
                    .map_err(|e| e.to_string())
                    .and_then(|decompressed| {
                        json::from_str::<json::Value>(&decompressed).map_err(|e| e.to_string())
                    });
                match parsed {
                    Ok(value) => IngestionDataIter::GCP(vec![value].into_iter(), None),
                    Err(e) => IngestionDataIter::GCP(
                        vec![].into_iter(),
                        Some(GCPIngestionResponse {
                            request_id: request_id.to_string(),
                            error_message: Some(e),
                            timestamp: req_timestamp.to_string(),
                        }),
                    ),
                }
            }
            IngestionData::KinesisFH(request) => kinesis_fh_iter(
                &request,
                config::get_config().limit.firehose_decompressed_limit,
            ),
        };
        IngestionDataIterator(iter)
    }
}

// Protobufs are not valid UTF-8 strings, so we need to maintain them as byte arrays
pub fn decode_and_decompress_to_vec(
    encoded_data: &str,
    limit: usize,
) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let decoded_data = config::utils::base64::decode_raw(encoded_data)?;
    let mut gz = GzDecoder::new(decoded_data.as_slice());
    let mut vec = Vec::new();
    match gz.by_ref().take(limit as u64 + 1).read_to_end(&mut vec) {
        Ok(_) if vec.len() > limit => Err(Box::new(DecompressedTooLarge)),
        Ok(_) => Ok(vec),
        Err(_) => Ok(decoded_data),
    }
}

// Use this function when we know the data is JSON since it will be valid UTF-8
pub fn decode_and_decompress_to_string(
    encoded_data: &str,
    limit: usize,
) -> Result<String, Box<dyn std::error::Error>> {
    let decoded_data = config::utils::base64::decode_raw(encoded_data)?;
    let mut gz = GzDecoder::new(decoded_data.as_slice());
    let mut buf = Vec::new();
    match gz.by_ref().take(limit as u64 + 1).read_to_end(&mut buf) {
        Ok(_) if buf.len() > limit => Err(Box::new(DecompressedTooLarge)),
        Ok(_) => Ok(String::from_utf8(buf)?),
        Err(_) => Ok(String::from_utf8(decoded_data)?),
    }
}

/// Calculate size of VarInt header from byte array
///
/// See https://protobuf.dev/programming-guides/encoding/#varints for more info
pub fn get_size_of_var_int_header(bytes: &[u8]) -> Option<usize> {
    for (i, &b) in bytes.iter().enumerate() {
        // if most significant bit is 0
        if b & 0x80 == 0 {
            return Some(i + 1);
        }
    }

    None
}

fn kinesis_fh_iter(request: &KinesisFHRequest, limit: usize) -> IngestionDataIter {
    let mut events = Vec::with_capacity(request.records.len());
    let request_id = &request.request_id;
    let req_timestamp = request.timestamp.unwrap_or(Utc::now().timestamp_micros());

    // one budget for the whole request, or N records could each expand to `limit`
    let mut remaining = limit;
    for record in &request.records {
        let parsed = match decode_and_decompress_to_vec(&record.data, remaining) {
            Err(e) if e.is::<DecompressedTooLarge>() => Err(None),
            Err(e) => Err(Some(e.to_string())),
            Ok(data) => match remaining.checked_sub(data.len()) {
                None => Err(None),
                Some(left) => {
                    remaining = left;
                    deserialize_aws_record_from_vec(data, request_id)
                        .map_err(|e| Some(e.to_string()))
                }
            },
        };
        match parsed {
            Ok(parsed_events) => events.extend(parsed_events),
            Err(err) => {
                let err = match err {
                    None => IngestionError::PayloadTooLarge(format!(
                        "decompressed records of request {request_id} exceed the {limit} byte limit (ZO_FIREHOSE_DECOMPRESSED_LIMIT)"
                    )),
                    Some(err) => IngestionError::AWSError(KinesisFHIngestionResponse {
                        request_id: request_id.to_string(),
                        error_message: Some(err),
                        timestamp: req_timestamp,
                    }),
                };
                return IngestionDataIter::KinesisFH(events.into_iter(), Some(err));
            }
        }
    }
    IngestionDataIter::KinesisFH(events.into_iter(), None)
}

fn deserialize_aws_record_from_vec(data: Vec<u8>, request_id: &str) -> Result<Vec<json::Value>> {
    // If it's a protobuf, process it as an OpenTelemetry 1.0 metric
    if let Some(header) = get_size_of_var_int_header(&data)
        && let Ok(a) = ExportMetricsServiceRequest::decode(&mut Cursor::new(&data[header..]))
    {
        return construct_values_from_open_telemetry_v1_metric(a);
    }

    let mut events = vec![];
    let mut value;
    let data = String::from_utf8(data)?;

    // It's likely newline-delimited JSON objects
    for line in data.lines() {
        match json::from_str(line) {
            Ok(AWSRecordType::KinesisFHLogs(kfh_log_data)) => {
                for event in kfh_log_data.log_events.iter() {
                    value = json::to_value(event)?;
                    let local_val = value
                        .as_object_mut()
                        .ok_or_else(|| anyhow::anyhow!("Error to convert Value to object"))?;

                    local_val.insert("requestId".to_owned(), request_id.into());
                    local_val.insert(
                        "messageType".to_owned(),
                        kfh_log_data.message_type.clone().into(),
                    );
                    local_val.insert("owner".to_owned(), kfh_log_data.owner.clone().into());
                    local_val.insert("logGroup".to_owned(), kfh_log_data.log_group.clone().into());
                    local_val.insert(
                        "logStream".to_owned(),
                        kfh_log_data.log_stream.clone().into(),
                    );
                    local_val.insert(
                        "subscriptionFilters".to_owned(),
                        kfh_log_data.subscription_filters.clone().into(),
                    );

                    let local_msg = event.message.as_str().unwrap();

                    if local_msg.starts_with('{') && local_msg.ends_with('}') {
                        let result: Result<json::Value, json::Error> = json::from_str(local_msg);

                        match result {
                            Err(_e) => {
                                local_val.insert("message".to_owned(), event.message.clone());
                            }
                            Ok(message_val) => {
                                local_val.insert("message".to_owned(), message_val.clone());
                            }
                        }
                    } else {
                        local_val.insert("message".to_owned(), local_msg.into());
                    }

                    local_val.insert(TIMESTAMP_COL_NAME.to_string(), event.timestamp.into());

                    value = local_val.clone().into();
                    events.push(value);
                }
            }
            Ok(AWSRecordType::KinesisFHMetrics(kfh_metric_data)) => {
                // Parse "dimensions" and "values" fields from KinesisFHMetricData
                let values = json::to_value(kfh_metric_data.value.clone())?;
                let mut dimensions = kfh_metric_data.dimensions.clone();
                json::drop_zero_sign(&mut dimensions);
                let timestamp = kfh_metric_data.timestamp;

                let mut parsed_metric_value = json::to_value(kfh_metric_data)?;
                let local_parsed_metric_value =
                    parsed_metric_value.as_object_mut().ok_or_else(|| {
                        anyhow::anyhow!("CloudWatch metrics failed to parse Metric Object")
                    })?;

                for (value_name, value_val) in values.as_object().ok_or_else(|| {
                    anyhow::anyhow!("CloudWatch metrics failed to Metric Value Object")
                })? {
                    local_parsed_metric_value.insert(value_name.to_owned(), value_val.to_owned());
                }
                local_parsed_metric_value.remove("value");

                let metric_dimensions = dimensions
                    .as_object()
                    .ok_or_else(|| anyhow::anyhow!("CloudWatch metrics dimensions parsing failed"))?
                    .iter()
                    .map(|(k, v)| format!("{k}=[{v}]"))
                    .collect::<Vec<_>>()
                    .join(", ");

                local_parsed_metric_value
                    .insert("metric_dimensions".to_owned(), metric_dimensions.into());
                local_parsed_metric_value.remove("dimensions");

                local_parsed_metric_value.insert(TIMESTAMP_COL_NAME.to_string(), timestamp.into());
                local_parsed_metric_value.remove("timestamp");

                value = local_parsed_metric_value.clone().into();
                events.push(value);
            }
            _ => {
                value = json::from_str(line)?;
                events.push(value);
            }
        }
    }
    Ok(events)
}

/// Extract a resource ID from an Amazon Resource Number string
///
/// See https://docs.aws.amazon.com/IAM/latest/UserGuide/reference-arns.html for more information
/// on ARNs
fn extract_resource_id_from_amazon_resource_number(arn: &str) -> &str {
    // skip the "arn" through the "account-id"
    let mut iter = arn.split(':').skip(5);
    // store directly into static array to avoid allocating Vec since we know what we want
    let split = [iter.next(), iter.next()];

    // If ARN looks like "arn:partition:service:region:account-id:resource-type:resource-id"
    if let Some(resource_id) = split[1] {
        return resource_id;
    }

    // If ARN looks like "arn:partition:service:region:account-id:resource-type/resource-id"
    if let Some((_, resource_id)) = split[0].unwrap().split_once('/') {
        return resource_id;
    }

    // ARN looks like "arn:partition:service:region:account-id:resource-id"
    split[0].unwrap()
}

/// Get the StringValue pair from the nested open telemetry KeyValue struct, else return None if it
/// isn't a StringValue
fn get_tuple_from_open_telemetry_key_value(kv: KeyValue) -> Option<(String, String)> {
    if let Some(AnyValue {
        value: Some(Value::StringValue(s)),
    }) = kv.value
    {
        Some((kv.key, s))
    } else {
        None
    }
}

/// Convert an OpenTelemetry v1.0 formatted request into a vector of json values.
///
/// The values are formatted to look the same as the ones extracted from AWS JSON telemetry format
fn construct_values_from_open_telemetry_v1_metric(
    data: ExportMetricsServiceRequest,
) -> Result<Vec<json::Value>> {
    let mut events = Vec::new();

    for resource_metric in data.resource_metrics {
        if resource_metric.resource.is_none() {
            continue;
        }

        // Collect all resource key value attributes e.g. cloud account ID and region
        let resource_attributes: HashMap<_, _> = resource_metric
            .resource
            .unwrap()
            .attributes
            .into_iter()
            .filter_map(get_tuple_from_open_telemetry_key_value)
            .collect();

        for sm in resource_metric.scope_metrics {
            for m in sm.metrics {
                let summary = match m.data {
                    Some(Data::Summary(summary)) => summary,
                    _ => continue, // AWS docs state that type should always be Summary
                };

                for i_sum in summary.data_points {
                    let dimensions = i_sum
                        .attributes
                        .iter()
                        .find(|kv| kv.key == "Dimensions")
                        .cloned();

                    let summary_attributes: HashMap<_, _> = i_sum
                        .attributes
                        .into_iter()
                        .filter_map(get_tuple_from_open_telemetry_key_value)
                        .collect();

                    let resource_id = extract_resource_id_from_amazon_resource_number(
                        resource_attributes.get("aws.exporter.arn").unwrap(),
                    );

                    let mut mv = json::json!({
                        "metric_stream_name": resource_id,
                        "account_id": resource_attributes.get("cloud.account.id").unwrap(),
                        "region": resource_attributes.get("cloud.region").unwrap(),
                        "namespace": summary_attributes.get("Namespace").unwrap(),
                        "metric_name": summary_attributes.get("MetricName").unwrap(),
                        TIMESTAMP_COL_NAME: std::time::Duration::from_nanos(i_sum.time_unix_nano).as_millis(),
                        "unit": m.unit,
                        "count": i_sum.count,
                        "sum": i_sum.sum,
                    });
                    let metric_value = mv.as_object_mut().unwrap();

                    if let Some(dimensions) = dimensions {
                        let string = match dimensions.value {
                            Some(AnyValue {
                                value: Some(Value::KvlistValue(kv_list)),
                            }) => kv_list.values,
                            _ => Vec::new(),
                        }
                        .into_iter()
                        .filter_map(get_tuple_from_open_telemetry_key_value)
                        .map(|(k, v)| format!("{k}=[\"{v}\"]"))
                        .collect::<Vec<_>>()
                        .join(", ");
                        metric_value.insert("metric_dimensions".to_string(), string.into());
                    }

                    for q in i_sum.quantile_values {
                        match q.quantile {
                            // Min and max values are the observed values for 0.0 and 1.0 quantiles
                            0.0 => metric_value.insert("min".to_string(), q.value.into()),
                            1.0 => metric_value.insert("max".to_string(), q.value.into()),
                            // Insert the rest of the quantiles in a format similar to p99.9
                            _ => metric_value
                                .insert(format!("p{:.1}", q.quantile * 100.0), q.value.into()),
                        };
                    }

                    events.push(mv);
                }
            }
        }
    }

    Ok(events)
}

#[cfg(test)]
mod tests {

    use config::meta::{
        pipeline::{
            Pipeline, PipelineKind,
            components::{Edge, Node, NodeData, PipelineSource},
        },
        self_reporting::{
            redaction::REDACTION_EVIDENCE_STREAM,
            usage::{
                AUDIT_STREAM, DATA_RETENTION_USAGE_STREAM, ERROR_STREAM, STATS_STREAM,
                TRIGGERS_STREAM, USAGE_STREAM,
            },
        },
    };
    use ingestion_common::{IngestUser, SystemJobType};

    use super::*;
    use crate::cache::STREAM_EXECUTABLE_PIPELINES;

    /// A bulk ingest returned 200 while dropping every record as "Too old data", and
    /// nothing server-side said so. The status code has to stay 200 — clients and
    /// OpenObserve's own self-reporting retry a non-2xx, and "too old" never becomes
    /// ingestible — so the total loss must be detected here to be logged.
    #[test]
    fn a_batch_that_stored_nothing_is_reported_as_wholly_discarded() {
        let all_dropped = RecordStatus {
            successful: 0,
            failed: 1000,
            policy_dropped: 1000,
            error: "Too old data, only last 5 hours data can be ingested".to_string(),
        };
        assert!(is_wholly_discarded(&all_dropped));
    }

    /// A partial failure still stored data, and a clean batch failed nothing: neither is the
    /// silent total loss, and warning on them would train operators to ignore the line.
    #[test]
    fn a_partial_or_clean_batch_is_not_wholly_discarded() {
        let partial = RecordStatus {
            successful: 57,
            failed: 6_567,
            policy_dropped: 6_567,
            error: "Too old data".to_string(),
        };
        assert!(!is_wholly_discarded(&partial));
        assert!(!is_wholly_discarded(&RecordStatus::default()));
        assert!(!is_wholly_discarded(&RecordStatus {
            successful: 10,
            failed: 0,
            policy_dropped: 0,
            error: String::new(),
        }));
    }

    #[test]
    fn a_partial_drop_warrants_a_warn_even_though_the_batch_stored_records() {
        let partial = RecordStatus {
            successful: 9,
            failed: 1,
            policy_dropped: 1,
            error: "too old".to_string(),
        };
        // The regression: gating the warn on `is_wholly_discarded` alone skips this,
        // so a skewed source loses records indefinitely with nothing logged.
        assert!(!is_wholly_discarded(&partial));
        assert!(warrants_discard_warn(&partial));

        // A batch that stored everything stays silent.
        assert!(!warrants_discard_warn(&RecordStatus {
            successful: 10,
            failed: 0,
            policy_dropped: 0,
            error: String::new(),
        }));
    }

    #[test]
    fn a_policy_drop_increments_the_dropped_counter() {
        let mut status = StreamStatus::new("s");
        status.status = RecordStatus {
            successful: 9,
            failed: 1,
            policy_dropped: 1,
            error: "too old".to_string(),
        };
        let counter = metrics::INGEST_RECORDS_DROPPED
            .get_metric_with_label_values(&["org_partial_drop", "logs", "ingestion_window"])
            .unwrap();
        let before = counter.get();

        warn_and_count_discards("org_partial_drop", "/test", &status);

        assert_eq!(counter.get(), before + 1);
    }

    /// The interval throttles per stream, so one bad client cannot drown the log.
    #[test]
    fn wholly_discarded_warns_are_rate_limited_per_stream() {
        let now = Instant::now();
        assert!(discard_warn_permitted("org_rl/stream_a", now));
        assert!(!discard_warn_permitted("org_rl/stream_a", now));
        assert!(!discard_warn_permitted(
            "org_rl/stream_a",
            now + DISCARD_WARN_INTERVAL - Duration::from_secs(1)
        ));
        assert!(discard_warn_permitted(
            "org_rl/stream_a",
            now + DISCARD_WARN_INTERVAL
        ));
        // Another stream is its own bucket.
        assert!(discard_warn_permitted("org_rl/stream_b", now));
    }

    #[test]
    fn a_window_drop_is_counted_as_a_policy_drop_on_both_timestamp_paths() {
        // §11.1: the pipeline path timestamps the pipeline OUTPUT and used to
        // count only `failed`, so one out-of-window event in a pipeline-attached
        // HEC stream answered 400/code 6 and the client dropped its in-window
        // events with it. Both paths now route through this one helper.
        let mut status = ingestion_common::RecordStatus::default();
        count_timestamp_rejection(&mut status, &schema::get_upto_discard_error());
        assert_eq!(status.failed, 1);
        assert_eq!(status.policy_dropped, 1);

        count_timestamp_rejection(&mut status, &schema::get_future_discard_error());
        assert_eq!(status.failed, 2);
        assert_eq!(status.policy_dropped, 2);

        // The collector's code-0 test: nothing but window drops.
        assert!(status.failed <= status.policy_dropped);
    }

    #[test]
    fn a_malformed_timestamp_is_not_a_policy_drop() {
        let mut status = ingestion_common::RecordStatus::default();
        count_timestamp_rejection(&mut status, &anyhow::anyhow!("Can't parse timestamp"));
        assert_eq!(status.failed, 1);
        assert_eq!(status.policy_dropped, 0);
        // Which is what the collector turns into code 6.
        assert!(status.failed > status.policy_dropped);
        assert_eq!(status.error, "Can't parse timestamp");
    }

    #[test]
    fn a_rum_line_must_be_a_json_object() {
        let extend = HashMap::from([("ip".to_string(), json::json!("127.0.0.1"))]);
        let mut array = json::json!([{"service": "web"}]);
        assert_eq!(
            add_extra_fields(&mut array, &extend)
                .unwrap_err()
                .to_string(),
            "Error# Failed processing: each line must be a JSON object"
        );
        let mut object = json::json!({"service": "web"});
        add_extra_fields(&mut object, &extend).unwrap();
        assert_eq!(object, json::json!({"service": "web", "ip": "127.0.0.1"}));
    }

    #[test]
    fn test_internal_rollup_write_guard_blocks_users_in_all_editions() {
        let user = IngestUser::User("someone@example.com".to_string());
        assert!(is_blocked_internal_rollup_write(
            "_o2_db_stats",
            &user,
            false
        ));
        assert!(is_blocked_internal_rollup_write(
            "_o2_service_graph",
            &user,
            false
        ));
        assert!(is_blocked_internal_rollup_write(
            "_agent_signals",
            &user,
            false
        ));
        for stream in config::meta::telemetry_advisor::STREAMS {
            assert!(is_blocked_internal_rollup_write(stream, &user, false));
        }
        // Ordinary streams are unaffected.
        assert!(!is_blocked_internal_rollup_write("default", &user, false));
        assert!(!is_blocked_internal_rollup_write("o2_stuff", &user, false));
    }

    #[test]
    fn test_internal_rollup_write_guard_exempts_internal_writers() {
        // The gRPC ServiceGraph arm ingests as SystemJob(InternalGrpc) with
        // is_derived=true — both flags independently pass the guard.
        let internal = IngestUser::SystemJob(SystemJobType::InternalGrpc);
        assert!(!is_blocked_internal_rollup_write(
            "_o2_service_graph",
            &internal,
            true
        ));
        assert!(!is_blocked_internal_rollup_write(
            "_o2_db_stats",
            &internal,
            false
        ));
        let user = IngestUser::User("someone@example.com".to_string());
        assert!(!is_blocked_internal_rollup_write(
            "_o2_db_stats",
            &user,
            true
        ));
    }

    #[test]
    fn feature_writers_pass_the_rollup_guard_and_sdr_fail_closed() {
        use config::meta::{
            alerts::alert_calibration::DIGEST_STREAM, autoresolve::AUTORESOLVE_RUNS_STREAM,
            self_reporting::redaction::is_platform_write,
        };
        for job in [
            SystemJobType::AlertCalibration,
            SystemJobType::AutoResolve,
            SystemJobType::AutoObserve,
            SystemJobType::SessionReplay,
            SystemJobType::TelemetryAdvisor,
        ] {
            let writer = IngestUser::SystemJob(job);
            assert!(is_internal_writer(&writer, false), "{job:?}");
            for stream in [
                DIGEST_STREAM,
                AUTORESOLVE_RUNS_STREAM,
                "_o2_autoobserve_health",
                "_o2_sessionreplay_resources",
                config::meta::telemetry_advisor::FACTS_STREAM,
            ] {
                assert!(!is_blocked_internal_rollup_write(stream, &writer, false));
                assert!(is_platform_write(false, true, stream, stream), "{stream}");
            }
        }
        let user = IngestUser::User("someone@example.com".to_string());
        assert!(!is_internal_writer(&user, false));
    }

    #[test]
    fn test_should_apply_sdr_exempts_only_self_reporting_streams() {
        for stream in [REDACTION_EVIDENCE_STREAM, USAGE_STREAM, TRIGGERS_STREAM] {
            assert!(
                !should_apply_sdr("any_org", stream),
                "{stream} is per-org and must not be scanned in any org"
            );
        }
        for stream in [
            AUDIT_STREAM,
            ERROR_STREAM,
            STATS_STREAM,
            DATA_RETENTION_USAGE_STREAM,
        ] {
            assert!(
                !should_apply_sdr(config::META_ORG_ID, stream),
                "{stream} must not be scanned in the meta org"
            );
        }
    }

    #[test]
    fn test_should_apply_sdr_scans_customer_streams() {
        // The gRPC funnel stamps InternalGrpc on these too, and they carry customer data.
        for stream in ["default", "app_logs", "_o2_service_graph", "k8s_events"] {
            assert!(should_apply_sdr("acme", stream), "{stream} must be scanned");
        }
    }

    #[test]
    fn a_customer_stream_named_like_a_meta_only_one_is_still_scanned() {
        for stream in [
            AUDIT_STREAM,
            ERROR_STREAM,
            STATS_STREAM,
            DATA_RETENTION_USAGE_STREAM,
        ] {
            assert!(
                should_apply_sdr("acme", stream),
                "acme/{stream} is customer data and must be scanned"
            );
        }
    }

    #[test]
    fn test_get_tuple_from_open_telemetry_key_value_string_value() {
        use opentelemetry_proto::tonic::common::v1::{AnyValue, KeyValue, any_value::Value};
        let kv = KeyValue {
            key: "my_key".to_string(),
            value: Some(AnyValue {
                value: Some(Value::StringValue("my_val".to_string())),
            }),
            ..Default::default()
        };
        let result = get_tuple_from_open_telemetry_key_value(kv);
        assert_eq!(result, Some(("my_key".to_string(), "my_val".to_string())));
    }

    #[test]
    fn test_get_tuple_from_open_telemetry_key_value_non_string() {
        use opentelemetry_proto::tonic::common::v1::{AnyValue, KeyValue, any_value::Value};
        let kv = KeyValue {
            key: "my_key".to_string(),
            value: Some(AnyValue {
                value: Some(Value::IntValue(42)),
            }),
            ..Default::default()
        };
        let result = get_tuple_from_open_telemetry_key_value(kv);
        assert_eq!(result, None);
    }

    #[test]
    fn test_get_tuple_from_open_telemetry_key_value_no_value() {
        use opentelemetry_proto::tonic::common::v1::KeyValue;
        let kv = KeyValue {
            key: "my_key".to_string(),
            value: None,
            ..Default::default()
        };
        let result = get_tuple_from_open_telemetry_key_value(kv);
        assert_eq!(result, None);
    }

    #[test]
    fn test_decode_and_decompress_success_string() {
        let encoded_data = "H4sIAAAAAAAAADWO0QqCMBiFX2XsOkKJZHkXot5YQgpdhMTSPzfSTbaZhPjuzbTLj3M45xtxC1rTGvJPB9jHQXrOL2lyP4VZdoxDvMFyEKDmpJF9NVBTskTW2gaNrGMl+85mC2VGAW0X1P1Dl4p3hksR8caA0ti/Fb9e+AZhZhwxr5a64VbD0NaOuR5xPLJzycEh+81fbxa4JmjVQ6uejwIG5YuLGjGgjWFIPlFll7ig8zOKuAImNWzxVExfL8ipzewAAAA=";
        let expected = "{\"messageType\":\"CONTROL_MESSAGE\",\"owner\":\"CloudwatchLogs\",\"logGroup\":\"\",\"logStream\":\"\",\"subscriptionFilters\":[],\"logEvents\":[{\"id\":\"\",\"timestamp\":1680683189085,\"message\":\"CWL CONTROL MESSAGE: Checking health of destination Firehose.\"}]}";
        let result = decode_and_decompress_to_string(encoded_data, 1024 * 1024)
            .expect("Failed to decode and decompress data");
        assert_eq!(result, expected);
    }

    #[test]
    fn test_decode_and_decompress_success_vec() {
        let encoded_data = "H4sIAAAAAAAAADWO0QqCMBiFX2XsOkKJZHkXot5YQgpdhMTSPzfSTbaZhPjuzbTLj3M45xtxC1rTGvJPB9jHQXrOL2lyP4VZdoxDvMFyEKDmpJF9NVBTskTW2gaNrGMl+85mC2VGAW0X1P1Dl4p3hksR8caA0ti/Fb9e+AZhZhwxr5a64VbD0NaOuR5xPLJzycEh+81fbxa4JmjVQ6uejwIG5YuLGjGgjWFIPlFll7ig8zOKuAImNWzxVExfL8ipzewAAAA=";
        let expected = vec![
            123, 34, 109, 101, 115, 115, 97, 103, 101, 84, 121, 112, 101, 34, 58, 34, 67, 79, 78,
            84, 82, 79, 76, 95, 77, 69, 83, 83, 65, 71, 69, 34, 44, 34, 111, 119, 110, 101, 114,
            34, 58, 34, 67, 108, 111, 117, 100, 119, 97, 116, 99, 104, 76, 111, 103, 115, 34, 44,
            34, 108, 111, 103, 71, 114, 111, 117, 112, 34, 58, 34, 34, 44, 34, 108, 111, 103, 83,
            116, 114, 101, 97, 109, 34, 58, 34, 34, 44, 34, 115, 117, 98, 115, 99, 114, 105, 112,
            116, 105, 111, 110, 70, 105, 108, 116, 101, 114, 115, 34, 58, 91, 93, 44, 34, 108, 111,
            103, 69, 118, 101, 110, 116, 115, 34, 58, 91, 123, 34, 105, 100, 34, 58, 34, 34, 44,
            34, 116, 105, 109, 101, 115, 116, 97, 109, 112, 34, 58, 49, 54, 56, 48, 54, 56, 51, 49,
            56, 57, 48, 56, 53, 44, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 67, 87, 76,
            32, 67, 79, 78, 84, 82, 79, 76, 32, 77, 69, 83, 83, 65, 71, 69, 58, 32, 67, 104, 101,
            99, 107, 105, 110, 103, 32, 104, 101, 97, 108, 116, 104, 32, 111, 102, 32, 100, 101,
            115, 116, 105, 110, 97, 116, 105, 111, 110, 32, 70, 105, 114, 101, 104, 111, 115, 101,
            46, 34, 125, 93, 125,
        ];
        let result = decode_and_decompress_to_vec(encoded_data, 1024 * 1024)
            .expect("Failed to decode and decompress data");
        assert_eq!(result, expected);
    }

    #[test]
    fn test_decode_success_string() {
        let encoded_data = "eyJtZXNzYWdlIjoiMiAwNTg2OTQ4NTY0NzYgZW5pLTAzYzBmNWJhNzlhNjZlZjE3IDEwLjMuMTY2LjcxIDEwLjMuMTQxLjIwOSA0NDMgMzg2MzQgNiAxMDMgNDI5MjYgMTY4MDgzODU1NiAxNjgwODM4NTc4IEFDQ0VQVCBPSyJ9Cg==";
        let expected = "{\"message\":\"2 058694856476 eni-03c0f5ba79a66ef17 10.3.166.71 10.3.141.209 443 38634 6 103 42926 1680838556 1680838578 ACCEPT OK\"}\n";
        let result = decode_and_decompress_to_string(encoded_data, 1024 * 1024)
            .expect("Failed to decode data");
        assert_eq!(result, expected);
    }

    #[test]
    fn test_decode_success_vec() {
        let encoded_data = "eyJtZXNzYWdlIjoiMiAwNTg2OTQ4NTY0NzYgZW5pLTAzYzBmNWJhNzlhNjZlZjE3IDEwLjMuMTY2LjcxIDEwLjMuMTQxLjIwOSA0NDMgMzg2MzQgNiAxMDMgNDI5MjYgMTY4MDgzODU1NiAxNjgwODM4NTc4IEFDQ0VQVCBPSyJ9Cg==";
        let expected = vec![
            123, 34, 109, 101, 115, 115, 97, 103, 101, 34, 58, 34, 50, 32, 48, 53, 56, 54, 57, 52,
            56, 53, 54, 52, 55, 54, 32, 101, 110, 105, 45, 48, 51, 99, 48, 102, 53, 98, 97, 55, 57,
            97, 54, 54, 101, 102, 49, 55, 32, 49, 48, 46, 51, 46, 49, 54, 54, 46, 55, 49, 32, 49,
            48, 46, 51, 46, 49, 52, 49, 46, 50, 48, 57, 32, 52, 52, 51, 32, 51, 56, 54, 51, 52, 32,
            54, 32, 49, 48, 51, 32, 52, 50, 57, 50, 54, 32, 49, 54, 56, 48, 56, 51, 56, 53, 53, 54,
            32, 49, 54, 56, 48, 56, 51, 56, 53, 55, 56, 32, 65, 67, 67, 69, 80, 84, 32, 79, 75, 34,
            125, 10,
        ];
        let result =
            decode_and_decompress_to_vec(encoded_data, 1024 * 1024).expect("Failed to decode data");
        assert_eq!(result, expected);
    }

    #[test]
    fn test_decode_and_decompress_invalid_base64_string() {
        let encoded_data = "H4sIAAAAAAAC/ytJLS4BAAxGw7gNAAA&"; // Invalid base64 string
        let result = decode_and_decompress_to_string(encoded_data, 1024 * 1024);
        assert!(
            result.is_err(),
            "Expected an error due to invalid base64 input"
        );
    }

    #[test]
    fn test_decode_and_decompress_invalid_base64_vec() {
        let encoded_data = "H4sIAAAAAAAC/ytJLS4BAAxGw7gNAAA&"; // Invalid base64 string
        let result = decode_and_decompress_to_vec(encoded_data, 1024 * 1024);
        assert!(
            result.is_err(),
            "Expected an error due to invalid base64 input"
        );
    }

    #[test]
    fn test_deserialize_from_str_metrics() {
        let encoded_data = "eyJtZXRyaWNfc3RyZWFtX25hbWUiOiJDdXN0b21QYXJ0aWFsLUJDbjVjQSIsImFjY291bnRfaWQiOiI3MzkxNDcyMjI5ODkiLCJyZWdpb24iOiJ1cy1lYXN0LTIiLCJuYW1lc3BhY2UiOiJBV1MvVXNhZ2UiLCJtZXRyaWNfbmFtZSI6IkNhbGxDb3VudCIsImRpbWVuc2lvbnMiOnsiQ2xhc3MiOiJOb25lIiwiUmVzb3VyY2UiOiJHZXRNZXRyaWNEYXRhIiwiU2VydmljZSI6IkNsb3VkV2F0Y2giLCJUeXBlIjoiQVBJIn0sInRpbWVzdGFtcCI6MTcxMzkwMjcwMDAwMCwidmFsdWUiOnsibWF4IjoxLjAsIm1pbiI6MS4wLCJzdW0iOjMuMCwiY291bnQiOjMuMH0sInVuaXQiOiJOb25lIn0KeyJtZXRyaWNfc3RyZWFtX25hbWUiOiJDdXN0b21QYXJ0aWFsLUJDbjVjQSIsImFjY291bnRfaWQiOiI3MzkxNDcyMjI5ODkiLCJyZWdpb24iOiJ1cy1lYXN0LTIiLCJuYW1lc3BhY2UiOiJBV1MvRmlyZWhvc2UiLCJtZXRyaWNfbmFtZSI6IktNU0tleUludmFsaWRTdGF0ZSIsImRpbWVuc2lvbnMiOnsiRGVsaXZlcnlTdHJlYW1OYW1lIjoiUFVULUhUUC1SZFFXOCJ9LCJ0aW1lc3RhbXAiOjE3MTM5MDI2NDAwMDAsInZhbHVlIjp7Im1heCI6MC4wLCJtaW4iOjAuMCwic3VtIjowLjAsImNvdW50Ijo2MC4wfSwidW5pdCI6IkNvdW50In0KeyJtZXRyaWNfc3RyZWFtX25hbWUiOiJDdXN0b21QYXJ0aWFsLUJDbjVjQSIsImFjY291bnRfaWQiOiI3MzkxNDcyMjI5ODkiLCJyZWdpb24iOiJ1cy1lYXN0LTIiLCJuYW1lc3BhY2UiOiJBV1MvRmlyZWhvc2UiLCJtZXRyaWNfbmFtZSI6IktNU0tleU5vdEZvdW5kIiwiZGltZW5zaW9ucyI6eyJEZWxpdmVyeVN0cmVhbU5hbWUiOiJQVVQtSFRQLVJkUVc4In0sInRpbWVzdGFtcCI6MTcxMzkwMjY0MDAwMCwidmFsdWUiOnsibWF4IjowLjAsIm1pbiI6MC4wLCJzdW0iOjAuMCwiY291bnQiOjYwLjB9LCJ1bml0IjoiQ291bnQifQo=";
        let decoded = decode_and_decompress_to_vec(encoded_data, 1024 * 1024);
        assert!(decoded.is_ok());
        let decoded = decoded.unwrap();
        let request_id = "test_id".to_string();
        let result = deserialize_aws_record_from_vec(decoded, &request_id);
        assert!(result.is_ok());
        let value = result.unwrap();
        for val in value {
            assert_eq!(val.get("account_id").unwrap(), "739147222989");
        }
    }

    #[test]
    fn test_deserialize_from_str_logs() {
        let encoded_data = "eyJtZXNzYWdlVHlwZSI6IkRBVEFfTUVTU0FHRSIsIm93bmVyIjoiMTIzNDU2Nzg5MDEyIiwibG9nR3JvdXAiOiJsb2dfZ3JvdXBfbmFtZSIsImxvZ1N0cmVhbSI6ImxvZ19zdHJlYW1fbmFtZSIsInN1YnNjcmlwdGlvbkZpbHRlcnMiOlsic3Vic2NyaXB0aW9uX2ZpbHRlcl9uYW1lIl0sImxvZ0V2ZW50cyI6W3siaWQiOiIwMTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDEyMzQ1IiwidGltZXN0YW1wIjoxNzEzOTgzNDQ2LCJtZXNzYWdlIjoibG9nbWVzc2FnZTEifSx7ImlkIjoiMDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NSIsInRpbWVzdGFtcCI6IDE3MTM5ODM0NDYsIm1lc3NhZ2UiOiJsb2dtZXNzYWdlMiJ9XX0=";
        let decoded = decode_and_decompress_to_vec(encoded_data, 1024 * 1024);
        assert!(decoded.is_ok());
        let decoded = decoded.unwrap();
        let request_id = "test_id".to_string();
        let result = deserialize_aws_record_from_vec(decoded, &request_id);
        assert!(result.is_ok());
        let result = result.unwrap();
        for val in result {
            assert_eq!(val.get("owner").unwrap(), "123456789012");
        }
    }

    #[test]
    fn test_var_int_header_empty_array() {
        let bytes = [];
        assert_eq!(get_size_of_var_int_header(&bytes), None);
    }

    #[test]
    fn test_var_int_header_no_valid_bytes() {
        let bytes = [0xFF; 100];
        assert_eq!(get_size_of_var_int_header(&bytes), None);
    }

    #[test]
    fn test_var_int_header() {
        let bytes: Vec<_> = (0..=u8::MAX).rev().collect();
        assert_eq!(get_size_of_var_int_header(&bytes), Some(129));
    }

    #[test]
    fn extract_resource_id_with_colon() {
        let arn = "arn:partition:service:region:account-id:resource-type:resource-id";
        assert_eq!(
            extract_resource_id_from_amazon_resource_number(arn),
            "resource-id"
        );
    }

    #[test]
    fn extract_resource_id_with_slash() {
        let arn = "arn:partition:service:region:account-id:resource-type/resource-id";
        assert_eq!(
            extract_resource_id_from_amazon_resource_number(arn),
            "resource-id"
        );
    }

    #[test]
    fn extract_resource_id_without_resource_type() {
        let arn = "arn:partition:service:region:account-id:resource-id";
        assert_eq!(
            extract_resource_id_from_amazon_resource_number(arn),
            "resource-id"
        );
    }

    #[test]
    fn test_parse_json_body_takes_an_array_or_a_single_record() {
        assert_eq!(
            parse_json_body(br#"[{"a":1},{"b":2}]"#).unwrap(),
            vec![json::json!({"a": 1}), json::json!({"b": 2})]
        );
        assert_eq!(
            parse_json_body(br#"{"a":1}"#).unwrap(),
            vec![json::json!({"a": 1})]
        );
        assert!(parse_json_body(br#"[{"a":1}"#).is_err());
    }

    fn numbered_fields(prefix: &str, count: usize) -> json::Map<String, json::Value> {
        (0..count)
            .map(|i| (format!("{prefix}_{i}"), json::json!(i)))
            .collect()
    }

    async fn ingest_logs(stream_name: &str, req: IngestionRequest) -> IngestionResponse {
        ingest(
            0,
            "test_org_id",
            stream_name,
            req,
            IngestUser::from_user_email("a@a.com"),
            None,
            false,
        )
        .await
        .unwrap()
    }

    // cloud builds reject the unknown test org at the trial check before the columns check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_ingest_json_rows_whose_columns_together_exceed_the_limit_fail_every_row() {
        let half = config::get_config().limit.req_cols_per_record_limit / 2 + 1;
        let body = json::json!([numbered_fields("a", half), numbered_fields("b", half)]);
        let resp = ingest_logs(
            "test_json_columns_limit",
            IngestionRequest::JSON(body.to_string().into()),
        )
        .await;

        assert_eq!(resp.code, 200);
        let status = &resp.status[0].status;
        assert_eq!((status.successful, status.failed), (0, 2));
        assert!(
            status.error.contains("ZO_COLS_PER_RECORD_LIMIT"),
            "{status:?}"
        );
        assert!(resp.write_failed);
    }

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_ingest_json_drops_only_the_row_over_the_columns_limit() {
        let limit = config::get_config().limit.req_cols_per_record_limit;
        let body = json::json!([{"message": "small"}, numbered_fields("f", limit + 1)]);
        let resp = ingest_logs(
            "test_json_columns_limit_row",
            IngestionRequest::JSON(body.to_string().into()),
        )
        .await;

        let status = &resp.status[0].status;
        assert_eq!((status.successful, status.failed), (1, 1));
        assert!(
            status.error.contains("ZO_COLS_PER_RECORD_LIMIT"),
            "{status:?}"
        );
        assert!(!resp.write_failed);
    }

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_ingest_multi_drops_only_the_row_over_the_columns_limit() {
        let limit = config::get_config().limit.req_cols_per_record_limit;
        let body = format!(
            "{}\n{}\n",
            json::json!({"message": "small"}),
            json::Value::Object(numbered_fields("f", limit + 1))
        );
        let resp = ingest_logs(
            "test_multi_columns_limit_row",
            IngestionRequest::Multi(body.into()),
        )
        .await;

        let status = &resp.status[0].status;
        assert_eq!((status.successful, status.failed), (1, 1));
        assert!(!resp.write_failed);
    }

    #[test]
    fn test_finalize_drops_a_record_over_the_columns_limit_counting_timestamp() {
        let limit = config::get_config().limit.req_cols_per_record_limit;
        let mut stream_status = StreamStatus::new("s");
        let mut buffered = LogDataByStream::new();
        let schema_map = HashMap::new();
        let settings = HashMap::new();
        for (record, accepted) in [
            (json::Value::Object(numbered_fields("f", limit - 1)), true),
            (json::Value::Object(numbered_fields("f", limit)), false),
        ] {
            assert_eq!(
                finalize_and_buffer_record(
                    record,
                    None,
                    &mut FinalizeRecordContext {
                        stream_name: "s",
                        org_id: "o",
                        flatten_level: 0,
                        min_ts: 1,
                        max_ts: i64::MAX,
                        columns_limit: limit,
                        user_defined_schema_map: &schema_map,
                        streams_need_original_map: &settings,
                        streams_need_all_values_map: &settings,
                        need_usage_report: false,
                        log_ingestion_errors: false,
                        dbm_enabled: false,
                        stream_status: &mut stream_status,
                        json_data_by_stream: &mut buffered,
                        bulk_position: None,
                    }
                ),
                accepted,
            );
        }
        assert_eq!(stream_status.status.failed, 1);
    }

    fn gzip_base64(raw: &[u8]) -> String {
        use std::io::Write;

        use base64::Engine;
        use flate2::{Compression, write::GzEncoder};
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw).unwrap();
        let compressed = enc.finish().unwrap();
        base64::engine::general_purpose::STANDARD.encode(compressed)
    }

    #[test]
    fn decode_and_decompress_to_vec_rejects_a_gzip_bomb_over_the_limit() {
        let raw = vec![b'a'; 10 * 1024 * 1024];
        let encoded = gzip_base64(&raw);
        assert!(decode_and_decompress_to_vec(&encoded, 1024).is_err());
    }

    #[test]
    fn decode_and_decompress_to_vec_accepts_data_within_the_limit() {
        let raw = b"hello world".to_vec();
        let encoded = gzip_base64(&raw);
        assert_eq!(decode_and_decompress_to_vec(&encoded, 1024).unwrap(), raw);
    }

    #[test]
    fn decode_and_decompress_to_string_rejects_a_gzip_bomb_over_the_limit() {
        let raw = vec![b'a'; 10 * 1024 * 1024];
        let encoded = gzip_base64(&raw);
        assert!(decode_and_decompress_to_string(&encoded, 1024).is_err());
    }

    #[test]
    fn gcp_ingestion_data_with_non_json_payload_returns_an_error_not_a_panic() {
        let encoded = gzip_base64(b"not json");
        let request = ingestion_common::GCPIngestionRequest {
            message: ingestion_common::GCPMessage {
                data: encoded,
                message_id: "id1".to_string(),
                message_id_dup: "id1".to_string(),
                publish_time: "2024-01-01T00:00:00Z".to_string(),
                publish_time_dup: "2024-01-01T00:00:00Z".to_string(),
                attributes: ingestion_common::GCPAttributes::default(),
            },
            subscription: String::new(),
        };
        let mut iterator = IngestionData::GCP(request).iter();
        assert!(iterator.next().unwrap().is_err());
    }

    fn kinesis_request(records: &[&[u8]]) -> ingestion_common::KinesisFHRequest {
        ingestion_common::KinesisFHRequest {
            records: records
                .iter()
                .map(|raw| ingestion_common::KFHRecordRequest {
                    data: gzip_base64(raw),
                })
                .collect(),
            request_id: "req1".to_string(),
            timestamp: Some(0),
        }
    }

    fn json_record(len: usize) -> Vec<u8> {
        let mut record = br#"{"m":""#.to_vec();
        record.resize(len - 2, b'a');
        record.extend_from_slice(br#""}"#);
        record
    }

    #[test]
    fn kinesis_records_share_one_decompressed_budget() {
        let limit = 1000;
        let record = json_record(600);
        let request = kinesis_request(&[&record, &record, &record]);
        let IngestionDataIter::KinesisFH(_, err) = kinesis_fh_iter(&request, limit) else {
            unreachable!()
        };
        assert!(
            matches!(err, Some(IngestionError::PayloadTooLarge(_))),
            "1800 decompressed bytes under a 1000-byte budget gave {err:?}"
        );
    }

    #[test]
    fn kinesis_record_that_is_not_json_is_not_reported_as_too_large() {
        let request = kinesis_request(&[b"not json"]);
        let IngestionDataIter::KinesisFH(_, err) = kinesis_fh_iter(&request, 1000) else {
            unreachable!()
        };
        assert!(matches!(err, Some(IngestionError::AWSError(_))), "{err:?}");
    }

    #[test]
    fn kinesis_records_under_the_budget_all_decode() {
        let record = json_record(300);
        let request = kinesis_request(&[&record, &record, &record]);
        let IngestionDataIter::KinesisFH(events, err) = kinesis_fh_iter(&request, 1000) else {
            unreachable!()
        };
        assert!(err.is_none(), "{err:?}");
        assert_eq!(events.count(), 3);
    }

    #[test]
    fn kinesis_batch_inflating_past_the_body_cap_still_decodes() {
        let body_cap = config::get_config().limit.req_payload_limit;
        // 'w' is protobuf wire type 7, so the record cannot also decode as a metrics protobuf
        let mut record = json_record(1024 * 1024);
        record[6..1024 * 1024 - 2].fill(b'w');
        let encoded = gzip_base64(&record);
        let records = (0..body_cap / (1024 * 1024) + 2)
            .map(|_| ingestion_common::KFHRecordRequest {
                data: encoded.clone(),
            })
            .collect();
        let request = KinesisFHRequest {
            records,
            request_id: "req1".to_string(),
            timestamp: Some(0),
        };
        let mut decoded = 0;
        for item in IngestionData::KinesisFH(request).iter() {
            assert!(item.is_ok(), "refused after {decoded} records: {item:?}");
            decoded += 1;
        }
        assert_eq!(decoded, body_cap / (1024 * 1024) + 2);
    }

    #[test]
    fn kinesis_metric_dimensions_read_negative_zero_as_zero() {
        let record = r#"{"metric_stream_name":"s","account_id":"1","region":"r","namespace":"n",
            "metric_name":"m","dimensions":{"Shard":-0},"timestamp":1766000000000,
            "value":{"count":1,"sum":1,"max":1,"min":1},"unit":"Count"}"#
            .replace('\n', "");
        let request = kinesis_request(&[record.as_bytes()]);
        let IngestionDataIter::KinesisFH(mut events, err) = kinesis_fh_iter(&request, 1000) else {
            unreachable!()
        };
        assert!(err.is_none(), "{err:?}");
        assert_eq!(events.next().unwrap()["metric_dimensions"], "Shard=[0]");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_function_before_flatten_reads_negative_zero_as_zero() {
        infra::db::create_table().await.unwrap();
        let stream = StreamParams::new("negative_zero_org", "negative_zero", StreamType::Logs);
        // a wrong value moves the record out of the ingest window, so it counts as failed
        let function = r#"
            const ok = { int: 0, float: -0, text: "-0" };
            if (!Object.is(row.code, ok[row.kind])) row._timestamp = 1;"#;
        transform::QUERY_FUNCTIONS.insert(
            format!("{}/check_zero", stream.org_id),
            config::meta::function::Transform {
                function: function.to_string(),
                name: "check_zero".to_string(),
                params: "row".to_string(),
                num_args: 1,
                trans_type: Some(1),
                streams: None,
            },
        );
        let mut pipeline = realtime_pipeline(&stream);
        pipeline.nodes.push(Node::new(
            "func".to_string(),
            NodeData::Function(config::meta::pipeline::components::FunctionParams {
                name: "check_zero".to_string(),
                after_flatten: false,
                num_args: 0,
                raw_fn: None,
            }),
            0.0,
            0.0,
            "default".to_string(),
        ));
        pipeline.edges = vec![
            Edge::new("source".to_string(), "func".to_string()),
            Edge::new("func".to_string(), "dest".to_string()),
        ];
        let pipeline = ExecutablePipeline::new(&pipeline).await.unwrap();
        STREAM_EXECUTABLE_PIPELINES
            .write()
            .await
            .insert(stream.clone(), vec![pipeline]);
        let mut results = Vec::new();
        for (kind, code) in [
            ("int", "-0"),
            ("int", "0"),
            ("float", "-0.0"),
            ("text", r#""-0""#),
        ] {
            let body = format!(
                r#"[{{"_timestamp":{},"kind":"{kind}","code":{code}}}]"#,
                Utc::now().timestamp_micros()
            );
            let response = ingest(
                0,
                &stream.org_id,
                &stream.stream_name,
                IngestionRequest::JSON(body.into()),
                IngestUser::from_user_email("root@example.com".to_string()),
                None,
                false,
            )
            .await
            .unwrap();
            let status = &response.status[0].status;
            results.push((code, status.successful, status.failed));
        }
        STREAM_EXECUTABLE_PIPELINES.write().await.remove(&stream);
        transform::QUERY_FUNCTIONS.remove(&format!("{}/check_zero", stream.org_id));
        assert_eq!(
            results,
            [("-0", 1, 0), ("0", 1, 0), ("-0.0", 1, 0), (r#""-0""#, 1, 0)]
        );
    }

    fn realtime_pipeline(source_stream: &StreamParams) -> Pipeline {
        let node = |id: &str, stream: StreamParams| {
            Node::new(
                id.to_string(),
                NodeData::Stream(stream),
                0.0,
                0.0,
                "input".to_string(),
            )
        };
        let dest = StreamParams::new(&source_stream.org_id, "dest_stream", StreamType::Logs);
        Pipeline {
            id: "bulk_snapshot_pl".to_string(),
            version: 1,
            enabled: true,
            org: source_stream.org_id.to_string(),
            name: "bulk_snapshot_pl".to_string(),
            description: String::new(),
            source: PipelineSource::Realtime(source_stream.clone()),
            nodes: vec![node("source", source_stream.clone()), node("dest", dest)],
            edges: vec![Edge::new("source".to_string(), "dest".to_string())],
            kind: PipelineKind::User,
        }
    }

    // regression: a pipeline enabled between a `_bulk` plan and its ingest reached only the
    // fallback rows
    #[tokio::test]
    async fn test_bulk_batch_keeps_the_snapshot_it_was_planned_under() {
        let stream = StreamParams::new(
            "bulk_snapshot_org",
            "bulk_snapshot_stream",
            StreamType::Logs,
        );
        let needs = StreamRecordNeeds::load(stream.clone()).await;
        assert!(!needs.json_records(&stream.stream_name));
        let schema = arrow_schema::Schema::new(vec![arrow_schema::Field::new(
            TIMESTAMP_COL_NAME,
            arrow_schema::DataType::Int64,
            false,
        )]);
        let columnar =
            JsonColumnar::for_schema(&stream.stream_name, &schema, 0, (0, i64::MAX), false)
                .unwrap();
        let plan = BulkPlan { columnar, needs };

        let pipeline = ExecutablePipeline::new(&realtime_pipeline(&stream))
            .await
            .unwrap();
        STREAM_EXECUTABLE_PIPELINES
            .write()
            .await
            .insert(stream.clone(), vec![pipeline]);
        let reloaded = StreamRecordNeeds::load(stream.clone()).await;
        let (needs, columnar) = request_needs(stream.clone(), Some(plan)).await;
        STREAM_EXECUTABLE_PIPELINES.write().await.remove(&stream);

        assert!(reloaded.json_records(&stream.stream_name));
        assert!(columnar.is_some());
        assert!(needs.executable_pipelines.is_empty());
        let (needs, columnar) = request_needs(stream.clone(), None).await;
        assert!(columnar.is_none());
        assert!(needs.executable_pipelines.is_empty());
    }

    #[test]
    fn test_bulk_rejected_finalized_records_answer_at_their_positions() {
        let mut accepted_positions = VecDeque::new();
        let mut stream_status = StreamStatus::new("s");
        let mut buffered = LogDataByStream::new();
        let schema_map = HashMap::new();
        let settings = HashMap::new();
        for (position, record, accepted) in [
            (0, json::json!({"_timestamp": 1000000000000000_i64}), true),
            (1, json::json!({"_id": "b", "_timestamp": "invalid"}), false),
            (2, json::json!({"_timestamp": 1000000000000001_i64}), true),
        ] {
            assert_eq!(
                finalize_and_buffer_record(
                    record,
                    None,
                    &mut FinalizeRecordContext {
                        stream_name: "s",
                        org_id: "o",
                        flatten_level: 0,
                        min_ts: 1,
                        max_ts: i64::MAX,
                        columns_limit: usize::MAX,
                        user_defined_schema_map: &schema_map,
                        streams_need_original_map: &settings,
                        streams_need_all_values_map: &settings,
                        need_usage_report: false,
                        log_ingestion_errors: false,
                        dbm_enabled: false,
                        stream_status: &mut stream_status,
                        json_data_by_stream: &mut buffered,
                        bulk_position: Some((&mut accepted_positions, position)),
                    }
                ),
                accepted,
            );
        }
        assert_eq!(accepted_positions, [0, 2]);
        assert_eq!(buffered["s"].0.len(), 2);
        assert_eq!(stream_status.status.failed, 1);
        let [rejected] = stream_status.items.as_slice() else {
            panic!("one failed item expected, got {:?}", stream_status.items);
        };
        let rejected = &rejected["index"];
        assert_eq!(rejected.request_position, Some(1));
        assert_eq!(rejected._id, "b");
        assert_eq!(rejected.error.as_ref().unwrap().err_type, TS_PARSE_FAILED);
    }
}
