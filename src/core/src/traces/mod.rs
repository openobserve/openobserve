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
    io::Error,
    sync::Arc,
    time::Instant,
};

use axum::{
    Json,
    body::Bytes,
    http,
    response::{IntoResponse, Response as HttpResponse},
};
use chrono::{Duration, Utc};
use config::{
    O2_INGEST_TS_COL_NAME, TIMESTAMP_COL_NAME, get_config,
    meta::{
        alerts::alert::Alert,
        gen_ai::GenAiAgentMappingConfig,
        otlp::OtlpRequestType,
        self_reporting::usage::{RequestStats, UsageType},
        service_identity::SERVICE_IDENTITY_FIELDS,
        stream::{StreamParams, StreamPartition, StreamType},
    },
    metrics,
    utils::{flatten, json, schema_ext::SchemaExt, time::now_micros},
};
use infra::schema::{SchemaCache, get_partition_time_level};
use ingestion_common::IngestUser;
use opentelemetry::trace::{SpanId, TraceId};
use opentelemetry_proto::tonic::{
    collector::trace::v1::{
        ExportTracePartialSuccess, ExportTraceServiceRequest, ExportTraceServiceResponse,
    },
    resource::v1::Resource,
    trace::v1::{Status, status::StatusCode},
};
use prost::Message;
use schema::stream_schema_exists;
use serde_json::Map;

pub mod agent_signals;
pub mod inferred;
pub mod otel;
pub mod red_insights;
pub mod sampling;
pub mod service_graph;
pub mod service_identity;
pub mod session;
#[cfg(test)]
mod tests_enrich_golden;
pub mod time_index;

#[cfg(feature = "cloud")]
use ::stream::get_stream;
use config::utils::schema::format_stream_name;

use crate::{
    common::meta::{
        http::{ERROR_HEADER, HttpResponse as MetaHttpResponse, error_header_value},
        otlp::{otlp_error_response, otlp_export_response, otlp_rejection_response},
        stream::SchemaRecords,
        traces::{Event, Span, SpanLink, SpanLinkContext},
    },
    ingestion::{
        PartitionMemo, TriggerAlertData, check_batch_schema, check_ingestion_allowed,
        get_thread_id, grpc::get_val, spawn_realtime_triggers, write_file,
    },
    logs::IngestJsonData,
    traces::{
        otel::{OtelIngestionProcessor, SpanContext, is_llm_trace},
        service_identity::{SERVICE_IDENTITY_FIELD_PREFIX, ServiceIdentityCollector},
    },
};

const SERVICE_NAME: &str = "service.name";
const SERVICE: &str = "service";
const PARENT_SPAN_ID: &str = "reference.parent_span_id";
const PARENT_TRACE_ID: &str = "reference.parent_trace_id";
const REF_TYPE: &str = "reference.ref_type";
const RESERVED_SPAN_FIELDS: [&str; 39] = [
    "trace_id",
    "span_id",
    "flags",
    "span_status",
    "span_kind",
    "operation_name",
    "start_time",
    "end_time",
    "duration",
    "service_name",
    inferred::INFER_SERVICE_NAME,
    inferred::INFER_SERVICE_TYPE,
    inferred::INFER_SERVICE_SYSTEM,
    inferred::INFER_PEER_KEY,
    inferred::INFER_PEER_PORT,
    inferred::INFER_PEER_IP,
    inferred::INFER_SELF_KEY,
    inferred::INFER_SELF_PORT,
    inferred::INFER_SELF_IP,
    // DBM identity columns written by crate::db_monitoring::enrich (design D1
    // condition 1): a user span attribute named e.g. `o2.db.fingerprint` gets
    // the attr_ prefix instead of spoofing aggregates.
    crate::db_monitoring::O2_DB_FINGERPRINT,
    crate::db_monitoring::O2_DB_QUERY_NORM,
    crate::db_monitoring::O2_DB_SYSTEM,
    crate::db_monitoring::O2_DB_NAMESPACE,
    crate::db_monitoring::O2_DB_INSTANCE,
    crate::db_monitoring::O2_DB_OPERATION,
    crate::db_monitoring::O2_DB_STATUS_CODE,
    crate::db_monitoring::O2_DB_USER,
    crate::db_monitoring::O2_DB_ENV,
    crate::db_monitoring::O2_DB_STMT_CLASS,
    crate::db_monitoring::O2_DB_BATCH_MULTIPLIER,
    // The ingest pricing marker: any spelling a client sends (`gen_ai.usage.cost_status`,
    // `gen_ai_usage_cost_status`, …) on any span gets the attr_ prefix, so only the
    // processor's own value reaches the column.
    config::meta::model_pricing::COST_STATUS_COLUMN,
    config::meta::service_identity::O2_SERVICE_WHERE,
    config::meta::service_identity::O2_SERVICE_ENV,
    config::meta::service_identity::O2_SERVICE_VERSION,
    config::meta::service_identity::O2_SERVICE_IMAGE,
    // Only the sampler's own threshold may weight a span in the RED aggregates.
    sampling::O2_SAMPLING_ADJUSTED_COUNT,
    "events",
    "links",
    TIMESTAMP_COL_NAME,
];
// ref https://opentelemetry.io/docs/specs/otel/trace/api/#retrieving-the-traceid-and-spanid
const SPAN_ID_BYTES_COUNT: usize = 8;
const TRACE_ID_BYTES_COUNT: usize = 16;
const ATTR_STATUS_CODE: &str = "status_code";
const ATTR_STATUS_MESSAGE: &str = "status_message";

// Gen-AI semantic-convention column names produced by the OTEL processor after
// dot→underscore flattening. Must stay in sync with GEN_AI_SCHEMA_FIELDS in
// service/db/schema.rs.
const GEN_AI_INT64_FIELDS: [&str; 6] = [
    "gen_ai_usage_input_tokens",
    "gen_ai_usage_output_tokens",
    "gen_ai_usage_total_tokens",
    "gen_ai_usage_cache_read_input_tokens",
    "gen_ai_usage_cache_creation_input_tokens",
    "gen_ai_usage_reasoning_output_tokens",
];
const TIME_TO_FIRST_CHUNK_FIELD: &str = "gen_ai_response_time_to_first_chunk";
const GEN_AI_FLOAT64_FIELDS: [&str; 8] = [
    "gen_ai_usage_cost",
    "gen_ai_usage_cost_input",
    "gen_ai_usage_cost_output",
    "gen_ai_usage_cost_cache_read_input",
    "gen_ai_usage_cost_cache_creation_input",
    "gen_ai_usage_cost_estimated_without_cache",
    "gen_ai_usage_cost_cache_read_savings",
    "gen_ai_usage_cost_net_cache_impact",
];

#[cfg(feature = "enterprise")]
type AgentObservationBuffer = std::collections::BTreeMap<
    String,
    o2_enterprise::enterprise::llm_evaluations::agent_registry::AgentObservation,
>;

#[cfg(not(feature = "enterprise"))]
type AgentObservationBuffer = Option<std::convert::Infallible>;

/// Canonical agent-identity fields the registry wrote onto the span, captured
/// before UDS refactoring so they can be re-inserted if the stream's UDS field
/// list does not (yet) include them (see [`restore_canonical_agent_fields`]).
struct CanonicalAgentFields {
    agent_name: Option<String>,
    agent_id: Option<String>,
    root_agent: Option<String>,
    env: Option<String>,
    version: Option<String>,
}

struct SpanServiceScope<'a> {
    fallback: &'a str,
    name: String,
    attrs: HashMap<String, json::Value>,
    explicit: bool,
}

impl<'a> SpanServiceScope<'a> {
    fn new(fallback: &'a str) -> Self {
        Self {
            fallback,
            name: fallback.to_string(),
            attrs: HashMap::new(),
            explicit: false,
        }
    }

    fn enter_resource(&mut self, resource: Option<Resource>) {
        // one export request carries many resources; none may inherit another's service name
        self.name = self.fallback.to_string();
        self.attrs = HashMap::new();
        self.explicit = false;
        let Some(resource) = resource else {
            return;
        };
        for res_attr in resource.attributes {
            if res_attr.key.eq(SERVICE_NAME) {
                let loc_service_name = get_val(&res_attr.value.as_ref());
                if let Some(name) = loc_service_name.as_str() {
                    self.name = name.to_string();
                    self.attrs
                        .insert(SERVICE_NAME.to_string(), loc_service_name);
                    if self.name.to_lowercase().replace("_", " ") != "unknown service" {
                        self.explicit = true;
                    }
                }
            } else {
                let key = resource_attribute_key(res_attr.key);
                self.attrs.insert(key, get_val(&res_attr.value.as_ref()));
            }
        }
    }

    fn attrs(&self) -> &HashMap<String, json::Value> {
        &self.attrs
    }

    /// An LLM span's own service name applies to that span only.
    fn for_span(
        &self,
        is_llm_span: bool,
        span_att_map: &HashMap<String, json::Value>,
        otel_processor: &OtelIngestionProcessor,
    ) -> (String, std::borrow::Cow<'_, HashMap<String, json::Value>>) {
        if is_llm_span
            && !self.explicit
            && let Some(val) = otel_processor.extract_service_name_from_span(span_att_map)
        {
            let mut attrs = self.attrs.clone();
            attrs.insert(SERVICE_NAME.to_string(), json::json!(val));
            return (val, std::borrow::Cow::Owned(attrs));
        }
        (self.name.clone(), std::borrow::Cow::Borrowed(&self.attrs))
    }
}

fn normalize_llm_field_types(record_val: &mut Map<String, json::Value>) {
    if let Some(value) = record_val.get_mut("gen_ai_prompt_version")
        && let Some(num) = value.as_i64()
    {
        *value = json::Value::String(num.to_string());
    }

    for &field in GEN_AI_INT64_FIELDS.iter() {
        if let Some(value) = record_val.get_mut(field)
            && value.as_i64().is_none()
        {
            *value = json::Value::Number(json::Number::from(json::get_int_value(value)));
        }
    }

    // The conversion below stores 0 for text it cannot read, and 0 is a real delay.
    if let Some(value) = record_val.get_mut(TIME_TO_FIRST_CHUNK_FIELD) {
        match otel::processor::finite_seconds(value) {
            Some(seconds) => *value = json::json!(seconds),
            None => {
                record_val.remove(TIME_TO_FIRST_CHUNK_FIELD);
            }
        }
    }

    for &field in GEN_AI_FLOAT64_FIELDS.iter() {
        if let Some(value) = record_val.get_mut(field)
            && !value.is_f64()
        {
            let float_value = json::get_float_value(value);
            *value = json::Value::Number(
                json::Number::from_f64(float_value)
                    .unwrap_or_else(|| json::Number::from_f64(0.0).unwrap()),
            );
        }
    }
}

fn set_o2_ingest_ts(record_val: &mut Map<String, json::Value>) {
    record_val.insert(
        O2_INGEST_TS_COL_NAME.to_string(),
        json::Value::Number(now_micros().into()),
    );
}

fn collect_gen_ai_agent_observation(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    timestamp: i64,
    record_val: &mut Map<String, json::Value>,
    mapping_config: &GenAiAgentMappingConfig,
    observations: &mut AgentObservationBuffer,
) -> Option<CanonicalAgentFields> {
    #[cfg(feature = "enterprise")]
    {
        let observation =
            o2_enterprise::enterprise::llm_evaluations::agent_registry::observation_from_record(
                org_id,
                stream_type,
                stream_name,
                timestamp,
                record_val,
                mapping_config,
            )?;
        // The observation names the root agent; the span keeps its own name and id.
        let span_field = |field: &str| {
            record_val
                .get(field)
                .and_then(|value| value.as_str())
                .map(str::to_string)
        };
        let canonical_fields = CanonicalAgentFields {
            agent_name: span_field("gen_ai_agent_name"),
            agent_id: span_field("gen_ai_agent_id"),
            root_agent: span_field(config::meta::traces::GEN_AI_ROOT_AGENT_NAME_COLUMN),
            env: observation.env.clone(),
            version: observation.version.clone(),
        };
        let agent_key = observation.agent_key.clone();
        let identity_source = observation.identity_source.clone();
        let buffer_size_before = observations.len();
        observations
            .entry(observation.agent_key.clone())
            .and_modify(|existing| existing.merge(&observation))
            .or_insert(observation);
        log::debug!(
            "[GenAiAgentRegistry] collected observation org={org_id} stream_type={} stream={stream_name} agent_key={agent_key} identity_source={identity_source} buffer_size_before={buffer_size_before} buffer_size_after={}",
            stream_type.as_str(),
            observations.len()
        );
        Some(canonical_fields)
    }

    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (
            org_id,
            stream_type,
            stream_name,
            timestamp,
            record_val,
            mapping_config,
            observations,
        );
        None
    }
}

fn restore_canonical_agent_fields(
    record_val: &mut Map<String, json::Value>,
    canonical_fields: Option<CanonicalAgentFields>,
) {
    let Some(fields) = canonical_fields else {
        return;
    };

    if let Some(agent_name) = fields.agent_name {
        record_val.insert("gen_ai_agent_name".to_string(), json::json!(agent_name));
    }
    if let Some(agent_id) = fields.agent_id {
        record_val.insert("gen_ai_agent_id".to_string(), json::json!(agent_id));
    }
    if let Some(root_agent) = fields.root_agent {
        record_val.insert(
            config::meta::traces::GEN_AI_ROOT_AGENT_NAME_COLUMN.to_string(),
            json::json!(root_agent),
        );
    }
    if let Some(env) = fields.env {
        record_val.insert("gen_ai_agent_env".to_string(), json::json!(env));
    }
    if let Some(version) = fields.version {
        record_val.insert("gen_ai_agent_version".to_string(), json::json!(version));
    }
}

#[cfg(feature = "enterprise")]
async fn queue_gen_ai_agent_observations(org_id: &str, mut observations: AgentObservationBuffer) {
    // spans of a destination skipped for its key length were never written
    observations.retain(|_, o| {
        infra::file_list::stream_key_violation(org_id, StreamType::Traces, &o.stream_name).is_none()
    });
    o2_enterprise::enterprise::llm_evaluations::agent_registry::queue_observations(
        org_id.to_string(),
        observations,
    )
    .await;
}

/// Strip client-supplied derived keys (`o2_db_*`, `infer_service_*`, the ingest pricing
/// marker) from a JSON-path record BEFORE re-derivation (design D1 condition 1):
/// `RESERVED_SPAN_FIELDS` protects the OTLP path only — the JSON ingest path
/// flattens the caller's record keys directly, so a spoofed `o2_db_fingerprint`
/// (or `infer_service_name`, fixed in the same PR per the design) would land as
/// a trusted aggregation key. Legitimate values written by a first-pass OTLP
/// enrichment re-derive identically from the raw `db_*` / peer attributes that
/// are still on the record (the derivations are deterministic). This path does not
/// price spans, so it never sets `gen_ai_usage_cost_status`; a value on the record is
/// not ingest's.
fn strip_client_supplied_derived_fields(
    record_val: &mut Map<String, json::Value>,
    keep_service_identity: bool,
) {
    record_val.remove(config::meta::model_pricing::COST_STATUS_COLUMN);
    // one key scan instead of 20 map removals: a record almost never carries a derived key
    if !record_val.keys().any(|k| {
        k.starts_with(DB_FIELD_PREFIX)
            || k.starts_with(INFER_FIELD_PREFIX)
            || (!keep_service_identity && k.starts_with(SERVICE_IDENTITY_FIELD_PREFIX))
    }) {
        return;
    }
    for field in crate::db_monitoring::ALL_DB_FIELDS {
        record_val.remove(field);
    }
    for field in inferred::ALL_INFER_FIELDS {
        record_val.remove(field);
    }
    if !keep_service_identity {
        for field in SERVICE_IDENTITY_FIELDS {
            record_val.remove(field);
        }
    }
}

const DB_FIELD_PREFIX: &str = "o2_db_";
const INFER_FIELD_PREFIX: &str = "infer_";

/// Save the derived identity columns a UDS list omits; they are keys, not user attrs (D1 cond. 2).
fn save_derived_fields_for_uds(
    record_val: &Map<String, json::Value>,
    fields: &HashSet<String>,
) -> Vec<(&'static str, json::Value)> {
    crate::db_monitoring::ALL_DB_FIELDS
        .iter()
        .chain(inferred::ALL_INFER_FIELDS.iter())
        .chain(SERVICE_IDENTITY_FIELDS.iter())
        .chain(&[sampling::O2_SAMPLING_ADJUSTED_COUNT])
        .filter(|f| !fields.contains(**f))
        .filter_map(|f| record_val.get(*f).map(|v| (*f, v.clone())))
        .collect()
}

fn restore_derived_fields(
    record_val: &mut Map<String, json::Value>,
    saved: Vec<(&'static str, json::Value)>,
) {
    for (field, value) in saved {
        record_val.insert(field.to_string(), value);
    }
}

/// Packs a batch into a UDS its own schema check turned on, keeping what per-span packing keeps.
fn repack_for_new_uds(json_data: &mut [(i64, Map<String, json::Value>)], fields: &HashSet<String>) {
    let mut fields = fields.clone();
    // per-span packing writes these after refactor_map, so they stay columns
    fields.extend(
        [
            "gen_ai_agent_name",
            "gen_ai_agent_id",
            "gen_ai_agent_env",
            "gen_ai_agent_version",
            O2_INGEST_TS_COL_NAME,
        ]
        .map(str::to_string),
    );
    for (_, record_val) in json_data.iter_mut() {
        let saved_fields = save_derived_fields_for_uds(record_val, &fields);
        *record_val = crate::ingestion::refactor_map(std::mem::take(record_val), &fields);
        restore_derived_fields(record_val, saved_fields);
    }
}

/// Derived identity columns of one OTLP span; true when DBM stamped it.
pub fn enrich_otlp_span(
    span_kind: i32,
    span_att_map: &mut HashMap<String, json::Value>,
    service_att_map: &HashMap<String, json::Value>,
    db_monitoring_enabled: bool,
    db_enrich_opts: &crate::db_monitoring::EnrichOptions,
) -> bool {
    // uninstrumented dependencies (databases, queues, APIs) show up only as client peer attributes
    if let Some(inferred_svc) = inferred::derive_inferred_service(span_kind, |key| {
        span_att_map
            .get(key)
            .and_then(|v| v.as_str())
            .map(String::from)
    }) {
        span_att_map.insert(
            inferred::INFER_SERVICE_NAME.to_string(),
            inferred_svc.name.into(),
        );
        span_att_map.insert(
            inferred::INFER_SERVICE_TYPE.to_string(),
            inferred_svc.service_type.into(),
        );
        if let Some(system) = inferred_svc.system {
            span_att_map.insert(inferred::INFER_SERVICE_SYSTEM.to_string(), system.into());
        }
    }

    // the self side needs resource attributes too: `k8s.pod.ip` is one
    let graph_fields = derive_service_graph_fields(span_kind, |key| {
        span_graph_attr(key, &*span_att_map, service_att_map)
    });
    for (field, value) in graph_fields {
        span_att_map.insert(field.to_string(), value);
    }

    // resource overlaid because o2_db_env comes from the resource `deployment.environment`
    if db_monitoring_enabled
        && let Some(db_fields) = crate::db_monitoring::enrich_with_opts(
            &crate::db_monitoring::SpanWithResource {
                span: &*span_att_map,
                resource: service_att_map,
            },
            span_kind,
            db_enrich_opts,
        )
    {
        for (field, value) in db_fields {
            span_att_map.insert(field, value);
        }
        return true;
    }
    false
}

/// Derived identity columns of one flattened JSON-path record; true when DBM stamped it.
pub fn enrich_json_record(
    record_val: &mut Map<String, json::Value>,
    db_monitoring_enabled: bool,
    db_enrich_opts: &crate::db_monitoring::EnrichOptions,
    keep_service_identity: bool,
) -> bool {
    // RESERVED_SPAN_FIELDS protects OTLP only, so client-supplied derived keys go (D1 cond. 1)
    strip_client_supplied_derived_fields(record_val, keep_service_identity);

    let span_kind = normalize_span_kind(record_val);

    if let Some(inferred_svc) = inferred::derive_inferred_service(span_kind, |key| {
        record_val
            .get(key)
            .and_then(|v| v.as_str())
            .map(String::from)
    }) {
        record_val.insert(
            inferred::INFER_SERVICE_NAME.to_string(),
            inferred_svc.name.into(),
        );
        record_val.insert(
            inferred::INFER_SERVICE_TYPE.to_string(),
            inferred_svc.service_type.into(),
        );
        if let Some(system) = inferred_svc.system {
            record_val.insert(inferred::INFER_SERVICE_SYSTEM.to_string(), system.into());
        }
    }

    // resource attributes are already `service_`-prefixed and flattened on this path
    let graph_fields =
        derive_service_graph_fields(span_kind, |key| record_graph_attr(key, record_val));
    for (field, value) in graph_fields {
        record_val.insert(field.to_string(), value);
    }

    if db_monitoring_enabled
        && let Some(db_fields) =
            crate::db_monitoring::enrich_with_opts(&*record_val, span_kind, db_enrich_opts)
    {
        for (field, value) in db_fields {
            record_val.insert(field, value);
        }
        return true;
    }
    false
}

/// Service-graph join keys of one span, as columns; an absent value yields no column at all.
fn derive_service_graph_fields<F>(span_kind: i32, get_attr: F) -> Vec<(&'static str, json::Value)>
where
    F: Fn(&inferred::AttrKey) -> Option<String>,
{
    let mut fields: Vec<(&'static str, json::Value)> = Vec::new();
    if let Some(peer) = inferred::derive_peer_keys(span_kind, &get_attr) {
        if let Some(key) = peer.key {
            fields.push((inferred::INFER_PEER_KEY, key.into()));
        }
        if let Some(port) = peer.port {
            fields.push((inferred::INFER_PEER_PORT, port.into()));
        }
        if let Some(ip) = peer.ip {
            fields.push((inferred::INFER_PEER_IP, ip.into()));
        }
    }
    if let Some(own) = inferred::derive_self_keys(span_kind, &get_attr) {
        if let Some(key) = own.key {
            fields.push((inferred::INFER_SELF_KEY, key.into()));
        }
        if let Some(port) = own.port {
            fields.push((inferred::INFER_SELF_PORT, port.into()));
        }
        if let Some(ip) = own.ip {
            fields.push((inferred::INFER_SELF_IP, ip.into()));
        }
    }
    fields
}

/// Span attributes win over resource attributes; both spellings are tried in each map.
fn span_graph_attr(
    key: &inferred::AttrKey,
    span_att_map: &HashMap<String, json::Value>,
    service_att_map: &HashMap<String, json::Value>,
) -> Option<String> {
    let found = span_att_map
        .get(key.dotted)
        .or_else(|| span_att_map.get(key.flat))
        .or_else(|| service_att_map.get(key.dotted))
        .or_else(|| service_att_map.get(key.flat))
        .or_else(|| service_att_map.get(key.service_dotted))
        .or_else(|| service_att_map.get(key.service_flat))?;
    attr_string(found).or_else(|| {
        span_att_map
            .get(key.flat)
            .or_else(|| service_att_map.get(key.flat))
            .or_else(|| service_att_map.get(key.service_flat))
            .and_then(attr_string)
    })
}

/// Same precedence as [`span_graph_attr`], on the already-flattened JSON record.
fn record_graph_attr(
    key: &inferred::AttrKey,
    record_val: &Map<String, json::Value>,
) -> Option<String> {
    let found = record_val
        .get(key.dotted)
        .or_else(|| record_val.get(key.flat))
        .or_else(|| record_val.get(key.service_dotted))
        .or_else(|| record_val.get(key.service_flat))?;
    attr_string(found).or_else(|| {
        record_val
            .get(key.flat)
            .or_else(|| record_val.get(key.service_flat))
            .and_then(attr_string)
    })
}

/// Attribute value as a lookup string; JSON-path clients send ports as numbers.
fn attr_string(value: &json::Value) -> Option<String> {
    match value {
        json::Value::String(v) => Some(v.clone()),
        json::Value::Number(v) => Some(v.to_string()),
        _ => None,
    }
}

/// Parse `span_kind`, rewriting a known kind to the numeric string the OTLP path writes.
fn normalize_span_kind(record_val: &mut Map<String, json::Value>) -> i32 {
    let span_kind = match record_val.get("span_kind") {
        Some(json::Value::String(s)) => inferred::span_kind_to_i32(s),
        Some(v) => v
            .as_i64()
            .and_then(|kind| i32::try_from(kind).ok())
            .unwrap_or(0),
        None => 0,
    };
    if (1..=5).contains(&span_kind) {
        record_val.insert("span_kind".to_string(), span_kind.to_string().into());
    }
    span_kind
}

/// The resource attribute keys as flatten will spell them, computed once per resource.
fn normalized_resource_keys(service_att_map: &HashMap<String, json::Value>) -> HashSet<String> {
    service_att_map
        .keys()
        .map(|key| flatten::format_label_name_cow(key).into_owned())
        .collect()
}

fn span_attribute_key(raw_key: String, normalized_resource_keys: &HashSet<String>) -> String {
    let normalized_key = flatten::format_label_name_cow(&raw_key);
    let collides_with_reserved = RESERVED_SPAN_FIELDS.contains(&normalized_key.as_ref());
    let collides_with_resource = normalized_resource_keys.contains(normalized_key.as_ref());

    if collides_with_reserved || collides_with_resource {
        format!("attr_{raw_key}")
    } else {
        raw_key
    }
}

fn resource_attribute_key(raw_key: String) -> String {
    let service_key = format!("{SERVICE}_{raw_key}");
    let normalized_key = flatten::format_label_name_cow(&service_key);

    if RESERVED_SPAN_FIELDS.contains(&normalized_key.as_ref()) {
        format!("{SERVICE}_attr_{raw_key}")
    } else {
        service_key
    }
}

// Clock skew can deliver end < start; saturate instead of wrapping to ~585M years.
fn span_duration_micros(start_time_nanos: u64, end_time_nanos: u64) -> u64 {
    end_time_nanos.saturating_sub(start_time_nanos) / 1000
}

/// The first span of the resource's first scope: where a cluster name may sit.
fn first_span_attributes(
    scope_spans: &[opentelemetry_proto::tonic::trace::v1::ScopeSpans],
) -> &[opentelemetry_proto::tonic::common::v1::KeyValue] {
    scope_spans
        .first()
        .and_then(|scope| scope.spans.first())
        .map_or(&[], |span| span.attributes.as_slice())
}

pub async fn otlp_proto(
    org_id: &str,
    body: Bytes,
    in_stream_name: Option<&str>,
    user: IngestUser,
) -> Result<HttpResponse, Error> {
    let request = match ExportTraceServiceRequest::decode(body) {
        Ok(v) => v,
        Err(e) => {
            log::error!("[TRACES:OTLP] Invalid proto: org_id: {org_id}, error: {e}");
            return Ok(otlp_error_response(
                OtlpRequestType::HttpProtobuf,
                http::StatusCode::BAD_REQUEST,
                3, // INVALID_ARGUMENT
                format!("Invalid proto: {e}"),
            ));
        }
    };
    match handle_otlp_request(
        org_id,
        request,
        OtlpRequestType::HttpProtobuf,
        in_stream_name,
        user,
    )
    .await
    {
        Ok(v) => Ok(v),
        Err(e) => {
            log::error!(
                "[TRACES:OTLP] Error while handling grpc trace request: org_id: {org_id}, error: {e}"
            );
            Err(e)
        }
    }
}

pub async fn otlp_json(
    org_id: &str,
    body: Bytes,
    in_stream_name: Option<&str>,
    user: IngestUser,
) -> Result<HttpResponse, Error> {
    let request = match json::from_slice_lenient_otlp::<ExportTraceServiceRequest>(body.as_ref()) {
        Ok(req) => req,
        Err(e) => {
            log::error!("[TRACES:OTLP] Invalid json: org_id: {org_id}, error: {e}");
            return Ok(otlp_error_response(
                OtlpRequestType::HttpJson,
                http::StatusCode::BAD_REQUEST,
                3, // INVALID_ARGUMENT
                format!("Invalid json: {e}"),
            ));
        }
    };
    match handle_otlp_request(
        org_id,
        request,
        OtlpRequestType::HttpJson,
        in_stream_name,
        user,
    )
    .await
    {
        Ok(v) => Ok(v),
        Err(e) => {
            log::error!(
                "[TRACES:OTLP] Error while handling http trace request: org_id: {org_id}, error: {e}"
            );
            Err(e)
        }
    }
}

pub async fn handle_otlp_request(
    org_id: &str,
    request: ExportTraceServiceRequest,
    req_type: OtlpRequestType,
    in_stream_name: Option<&str>,
    user: IngestUser,
) -> Result<HttpResponse, Error> {
    // check system resource
    if let Err(e) = check_ingestion_allowed(org_id, StreamType::Traces, None).await {
        // we do not want to log trial period expired errors
        let status = if matches!(e, infra::errors::Error::TrialPeriodExpired) {
            http::StatusCode::TOO_MANY_REQUESTS
        } else {
            log::error!("[TRACES:OTLP] ingestion error: org_id: {org_id}, error: {e}");
            http::StatusCode::SERVICE_UNAVAILABLE
        };
        return Ok(otlp_rejection_response(req_type, status, e.to_string()));
    }

    #[cfg(feature = "cloud")]
    {
        match super::organization::is_org_in_free_trial_period(org_id).await {
            Ok(false) => {
                return Ok(otlp_rejection_response(
                    req_type,
                    http::StatusCode::TOO_MANY_REQUESTS,
                    format!("org {org_id} has expired its trial period"),
                ));
            }
            // a failed org lookup is not a trial expiry
            Err(e) => {
                return Ok(otlp_rejection_response(
                    req_type,
                    http::StatusCode::SERVICE_UNAVAILABLE,
                    e.to_string(),
                ));
            }
            _ => {}
        }
    }

    let start = std::time::Instant::now();
    let started_at = Utc::now().timestamp_micros();

    let cfg = get_config();
    let traces_stream_name = match in_stream_name {
        Some(name) => format_stream_name(name.to_string()),
        None => "default".to_owned(),
    };
    // before anything that writes for the stream, so one that cannot be stored is never created
    if let Err(e) = schema::check_stream_key_len(org_id, StreamType::Traces, &traces_stream_name) {
        return Ok(otlp_rejection_response(
            req_type,
            http::StatusCode::BAD_REQUEST,
            e.to_string(),
        ));
    }
    // Refused before the pipelines run: a remote-stream destination writes inside them.
    #[cfg(feature = "enterprise")]
    if let Some(reason) = crate::ingestion::sdr_fail_closed_refusal(
        org_id,
        StreamType::Traces,
        &[(&traces_stream_name, 0)],
        |_| false,
    )
    .await
    {
        return Ok(otlp_rejection_response(
            req_type,
            http::StatusCode::SERVICE_UNAVAILABLE,
            reason,
        ));
    }

    let now = now_micros();
    let min_ts = now - cfg.limit.ingest_allowed_upto_micro;
    let max_ts = now + cfg.limit.ingest_allowed_in_future_micro;

    if infra::schema::get_is_llm_stream(org_id, &traces_stream_name, StreamType::Traces).await
        && let Err(e) = super::db::schema::ensure_gen_ai_fields_in_schema(
            org_id,
            &traces_stream_name,
            StreamType::Traces,
        )
        .await
    {
        log::warn!(
            "[TRACES:OTLP] Failed to ensure gen_ai schema fields for {}/{}: {e}",
            org_id,
            traces_stream_name
        );
    }

    // Database Monitoring enrichment options (design §8): the fixed defaults —
    // the old per-option config knobs were removed when DBM collapsed to a
    // single `enabled` switch.
    let mut has_db_spans = false;
    let db_enrich_opts = crate::db_monitoring::EnrichOptions::default();

    // Start retrieving associated pipeline and construct pipeline params
    let stream_param = StreamParams::new(org_id, &traces_stream_name, StreamType::Traces);
    let executable_pipelines =
        crate::ingestion::get_stream_executable_pipelines(&stream_param).await;
    let mut stream_pipeline_inputs = Vec::new();
    // End pipeline params construction

    // Start get user defined schema
    let mut user_defined_schema_map: HashMap<String, Option<HashSet<String>>> =
        HashMap::with_capacity(1);
    let mut streams_need_original_map: HashMap<String, bool> = HashMap::with_capacity(1);
    let mut streams_need_all_values_map: HashMap<String, bool> = HashMap::with_capacity(1);
    crate::ingestion::get_uds_and_original_data_streams(
        std::slice::from_ref(&stream_param),
        &mut user_defined_schema_map,
        &mut streams_need_original_map,
        &mut streams_need_all_values_map,
    )
    .await;
    // End get user defined schema

    let mut service_scope = SpanServiceScope::new(&traces_stream_name);
    let res_spans = request.resource_spans;
    let mut json_data_by_stream = HashMap::new();
    let mut llm_streams = HashSet::new();
    let mut partial_success = ExportTracePartialSuccess::default();

    // Initialize OTEL processor for enriching spans with AI/ML observability attributes
    let otel_processor = OtelIngestionProcessor::new();

    // Pre-load user-defined model pricing entries for this org (in-memory cache, no I/O).
    // When ZO_MODEL_PRICING_ENABLED=false, nothing is priced or marked and spans keep only
    // reported costs.
    let org_pricing_entries = config::get_config()
        .common
        .model_pricing_enabled
        .then(|| crate::db::model_pricing::get_org_pricing_entries(org_id));

    let gen_ai_agent_mapping_config =
        crate::db::system_settings::get_gen_ai_agent_mapping_config(org_id).await;
    let mut agent_observations = AgentObservationBuffer::default();
    let mut service_identity = ServiceIdentityCollector::for_org(org_id).await;

    for res_span in res_spans {
        service_scope.enter_resource(res_span.resource);
        let resource_keys = normalized_resource_keys(service_scope.attrs());
        service_identity.enter_resource(first_span_attributes(&res_span.scope_spans));
        let inst_resources = res_span.scope_spans;
        for inst_span in inst_resources {
            let spans = inst_span.spans;
            for span in spans {
                if span.trace_id.len() != TRACE_ID_BYTES_COUNT {
                    log::error!(
                        "[TRACES:OTLP] skipping span with invalid trace id, org_id: {org_id}"
                    );
                    partial_success.rejected_spans += 1;
                    continue;
                }
                let trace_id: String =
                    TraceId::from_bytes(span.trace_id.try_into().unwrap()).to_string();
                if span.span_id.len() != SPAN_ID_BYTES_COUNT {
                    log::error!(
                        "[TRACES:OTLP] skipping span with invalid span id, org_id: {org_id}, trace_id: {trace_id}"
                    );
                    partial_success.rejected_spans += 1;
                    continue;
                }
                let span_id: String =
                    SpanId::from_bytes(span.span_id.try_into().unwrap()).to_string();
                let start_time: u64 = span.start_time_unix_nano;
                let timestamp = (start_time / 1000) as i64;
                if timestamp < min_ts {
                    log::error!(
                        "[TRACES:OTLP] skipping span with timestamp older than allowed retention period, org_id: {org_id}, trace_id: {trace_id}"
                    );
                    partial_success.rejected_spans += 1;
                    continue;
                }
                if timestamp > max_ts {
                    log::error!(
                        "[TRACES:OTLP] skipping span with timestamp newer than allowed retention period, org_id: {org_id}, trace_id: {trace_id}"
                    );
                    partial_success.rejected_spans += 1;
                    continue;
                }
                let mut span_ref = HashMap::new();
                if !span.parent_span_id.is_empty()
                    && span.parent_span_id.len() == SPAN_ID_BYTES_COUNT
                {
                    span_ref.insert(PARENT_TRACE_ID.to_string(), trace_id.clone());
                    span_ref.insert(
                        PARENT_SPAN_ID.to_string(),
                        SpanId::from_bytes(span.parent_span_id.try_into().unwrap()).to_string(),
                    );
                    span_ref.insert(REF_TYPE.to_string(), "ChildOf".to_string());
                }
                let end_time: u64 = span.end_time_unix_nano;
                let mut span_att_map: HashMap<String, json::Value> = HashMap::new();
                for span_att in span.attributes {
                    let key = span_attribute_key(span_att.key, &resource_keys);
                    span_att_map.insert(key, get_val(&span_att.value.as_ref()));
                }

                let scope_name = inst_span.scope.as_ref().map(|s| s.name.as_str());
                let is_llm_span = is_llm_trace(&span_att_map, scope_name, &span.name);
                let (service_name, service_att_map) =
                    service_scope.for_span(is_llm_span, &span_att_map, &otel_processor);
                let service_stamp =
                    service_identity.stamp_for_span(&service_name, service_scope.attrs());

                // special addition for https://github.com/openobserve/openobserve/issues/4851
                // we set the status (error/non-error) properly, but skip the message
                // however, that can be useful when debugging with traces, so we
                // extract that as an attribute here.
                if let Some(ref status) = span.status {
                    span_att_map.insert(ATTR_STATUS_CODE.into(), status.code.into());
                    span_att_map.insert(ATTR_STATUS_MESSAGE.into(), status.message.clone().into());
                }

                // A sampled span stands for more than one request; keep its adjusted count.
                if let Some(weight) =
                    sampling::adjusted_count(&span.trace_state).and_then(json::Number::from_f64)
                {
                    span_att_map.insert(
                        sampling::O2_SAMPLING_ADJUSTED_COUNT.to_string(),
                        json::Value::Number(weight),
                    );
                }

                let mut events = vec![];
                for event in span.events {
                    let mut event_att_map: HashMap<String, json::Value> = HashMap::new();
                    for event_att in event.attributes {
                        event_att_map.insert(event_att.key, get_val(&event_att.value.as_ref()));
                    }

                    events.push(Event {
                        name: event.name,
                        _timestamp: event.time_unix_nano,
                        attributes: event_att_map,
                    });
                }

                // Enrich span attributes with OTEL processor if enabled
                // This adds AI/ML observability fields like model_name, usage_details, etc.
                if is_llm_span {
                    otel_processor.process_span_with_pricing_and_agent_mapping(
                        &mut span_att_map,
                        &service_att_map,
                        scope_name,
                        &events,
                        org_pricing_entries.as_deref().map(Vec::as_slice),
                        SpanContext {
                            name: &span.name,
                            start_nanos: start_time,
                            end_nanos: end_time,
                            is_error: span
                                .status
                                .as_ref()
                                .is_some_and(|s| s.code == StatusCode::Error as i32),
                        },
                        &gen_ai_agent_mapping_config,
                    );
                }

                let mut links = vec![];
                for link in span.links {
                    let mut link_att_map: HashMap<String, json::Value> = HashMap::new();
                    for link_att in link.attributes {
                        link_att_map.insert(link_att.key, get_val(&link_att.value.as_ref()));
                    }
                    if link.span_id.len() != SPAN_ID_BYTES_COUNT {
                        log::error!(
                            "[TRACES:OTLP] skipping link with invalid span id, org_id: {org_id}, trace_id: {trace_id}"
                        );
                        continue;
                    }
                    let span_id: String =
                        SpanId::from_bytes(link.span_id.try_into().unwrap()).to_string();
                    if link.trace_id.len() != TRACE_ID_BYTES_COUNT {
                        log::error!(
                            "[TRACES:OTLP] skipping link with invalid trace id, org_id: {org_id}, trace_id: {trace_id}"
                        );
                        continue;
                    }
                    let trace_id: String =
                        TraceId::from_bytes(link.trace_id.try_into().unwrap()).to_string();
                    links.push(SpanLink {
                        context: SpanLinkContext {
                            span_id,
                            trace_id,
                            trace_flags: Some(link.flags),
                            trace_state: Some(link.trace_state),
                        },
                        attributes: link_att_map,
                        dropped_attributes_count: link.dropped_attributes_count,
                    })
                }

                if enrich_otlp_span(
                    span.kind,
                    &mut span_att_map,
                    &service_att_map,
                    cfg.db_monitoring.enabled,
                    &db_enrich_opts,
                ) {
                    has_db_spans = true;
                }

                let local_val = Span {
                    trace_id: trace_id.clone(),
                    span_id,
                    span_kind: span.kind.to_string(),
                    span_status: get_span_status(span.status),
                    operation_name: span.name,
                    start_time,
                    end_time,
                    duration: span_duration_micros(start_time, end_time),
                    reference: span_ref,
                    service_name,
                    attributes: span_att_map,
                    service: service_att_map.into_owned(),
                    flags: 1, // TODO add appropriate value
                    events: if events.is_empty() {
                        "[]".to_string()
                    } else {
                        json::to_string(&events).unwrap()
                    },
                    links: if links.is_empty() {
                        "[]".to_string()
                    } else {
                        json::to_string(&links).unwrap()
                    },
                };

                // Service graph processing is handled by periodic daemon
                // No inline processing during trace ingestion

                let mut value: json::Value = json::to_value(local_val).unwrap();
                // add timestamp
                let record = value.as_object_mut().unwrap();
                record.insert(
                    TIMESTAMP_COL_NAME.to_string(),
                    json::Value::Number(timestamp.into()),
                );
                set_o2_ingest_ts(record);
                if let Some(stamp) = &service_stamp {
                    stamp.apply(record);
                }

                if !executable_pipelines.is_empty() {
                    stream_pipeline_inputs.push(value);
                } else if !finalize_and_buffer_trace_span(
                    value,
                    org_id,
                    &user_defined_schema_map,
                    &traces_stream_name,
                    &gen_ai_agent_mapping_config,
                    &mut partial_success,
                    &mut json_data_by_stream,
                    &mut llm_streams,
                    &mut agent_observations,
                    &mut service_identity,
                ) {
                    log::error!(
                        "[TRACES:OTLP] stream did not receive a valid json object, org_id: {org_id}, trace_id: {trace_id}"
                    );
                    return Ok(otlp_rejection_response(
                        req_type,
                        http::StatusCode::INTERNAL_SERVER_ERROR,
                        format!(
                            "[trace_id: {trace_id}] stream did not receive a valid json object"
                        ),
                    ));
                }
            }
        }
    }

    // batch process records through pipeline
    if !executable_pipelines.is_empty() {
        let records = stream_pipeline_inputs.clone();
        let evaluation_tasks = crate::ingestion::spawn_llm_evaluations(
            org_id,
            &traces_stream_name,
            &executable_pipelines,
            &records,
            in_stream_name,
        );

        for exec_pl in executable_pipelines
            .iter()
            .filter(|p| !crate::ingestion::is_llm_evaluation(p))
        {
            let records_count = records.len();
            match exec_pl
                .process_batch(org_id, records.clone(), in_stream_name.map(String::from))
                .await
            {
                Err(e) => {
                    log::error!(
                        "[TRACES:OTLP] pipeline({org_id}/{traces_stream_name}) batch execution error: {e}."
                    );
                    partial_success.rejected_spans += records_count as i64;
                    partial_success.error_message = format!("Pipeline batch execution error: {e}");
                }
                Ok(pl_results) => {
                    log::debug!(
                        "[TRACES:OTLP] pipeline returned results map of size: {}, org_id: {org_id}",
                        pl_results.len()
                    );
                    for (stream_params, stream_pl_results) in pl_results {
                        if stream_params.stream_type != StreamType::Traces {
                            log::warn!(
                                "[TRACES:OTLP] stream {stream_params:?} returned by pipeline is not a Trace stream. Records dropped, org_id: {org_id}"
                            );
                            continue;
                        }

                        for (_idx, mut res) in stream_pl_results {
                            // get json object
                            let mut record_val = match res.take() {
                                json::Value::Object(v) => v,
                                _ => {
                                    log::error!(
                                        "[TRACES:OTLP] stream did not receive a valid json object, org_id: {org_id}"
                                    );
                                    return Ok(otlp_rejection_response(
                                        req_type,
                                        http::StatusCode::INTERNAL_SERVER_ERROR,
                                        "stream did not receive a valid json object",
                                    ));
                                }
                            };
                            normalize_llm_field_types(&mut record_val);

                            let Some(timestamp) = record_val
                                .get(TIMESTAMP_COL_NAME)
                                .and_then(|ts| ts.as_i64())
                            else {
                                log::error!(
                                    "[TRACES:OTLP] skipping span due to missing inserted timestamp, org_id: {org_id}",
                                );
                                partial_success.rejected_spans += 1;
                                continue;
                            };
                            let canonical_agent_fields = collect_gen_ai_agent_observation(
                                org_id,
                                StreamType::Traces,
                                &stream_params.stream_name,
                                timestamp,
                                &mut record_val,
                                &gen_ai_agent_mapping_config,
                                &mut agent_observations,
                            );
                            note_llm_span(
                                &stream_params.stream_name,
                                &record_val,
                                &mut llm_streams,
                            );

                            if let Some(Some(fields)) =
                                user_defined_schema_map.get(&stream_params.stream_name.to_string())
                            {
                                // identity columns are keys, not user attrs (D1 cond. 2)
                                let saved_fields = save_derived_fields_for_uds(&record_val, fields);
                                record_val = crate::ingestion::refactor_map(record_val, fields);
                                restore_derived_fields(&mut record_val, saved_fields);
                            }
                            restore_canonical_agent_fields(&mut record_val, canonical_agent_fields);
                            set_o2_ingest_ts(&mut record_val);
                            service_identity.observe(&stream_params.stream_name, &record_val);

                            log::debug!(
                                "[TRACES:OTLP] pipeline result for stream: {org_id}/{} got {} records",
                                stream_params.stream_name,
                                record_val.len()
                            );

                            let (ts_data, _) = json_data_by_stream
                                .entry(stream_params.stream_name.to_string())
                                .or_insert((Vec::new(), None));
                            ts_data.push((timestamp, record_val));
                        }
                    }
                }
            }
        } // for each pipeline

        crate::ingestion::join_llm_evaluations(evaluation_tasks, org_id, &traces_stream_name).await;

        if crate::ingestion::should_preserve_source(
            org_id,
            &traces_stream_name,
            &executable_pipelines,
            json_data_by_stream.contains_key(&traces_stream_name),
        ) {
            for value in &stream_pipeline_inputs {
                let _ = finalize_and_buffer_trace_span(
                    value.clone(),
                    org_id,
                    &user_defined_schema_map,
                    &traces_stream_name,
                    &gen_ai_agent_mapping_config,
                    &mut partial_success,
                    &mut json_data_by_stream,
                    &mut llm_streams,
                    &mut agent_observations,
                    &mut service_identity,
                );
            }
        }
    }

    // if no data, fast return
    if json_data_by_stream.is_empty() {
        return format_response(partial_success, req_type);
    }

    // Ensure the o2_db_* columns exist on streams that carried db spans
    // (design §4 — idempotent, mirrors ensure_gen_ai_fields_in_schema; only
    // when a DB span was enriched, so non-DB workloads pay nothing).
    if has_db_spans
        && let Err(e) = super::db::schema::ensure_db_fields_in_schema(
            org_id,
            &traces_stream_name,
            StreamType::Traces,
        )
        .await
    {
        log::error!(
            "[TRACES:OTLP] failed to ensure db monitoring fields in schema: org_id: {org_id}, error: {e}"
        );
    }

    #[cfg(feature = "enterprise")]
    {
        let streams: Vec<(&str, u64)> = json_data_by_stream
            .iter()
            .map(|(stream, data)| (stream.as_str(), data.0.len() as u64))
            .collect();
        if let Some(reason) =
            crate::ingestion::sdr_fail_closed_refusal(org_id, StreamType::Traces, &streams, |_| {
                false
            })
            .await
        {
            return Ok(otlp_rejection_response(
                req_type,
                http::StatusCode::SERVICE_UNAVAILABLE,
                reason,
            ));
        }
    }

    // Apply sensitive-data redaction (SDR) regex patterns to trace records before writing.
    // Span attributes are flattened to top-level string fields (see
    // finalize_and_buffer_trace_span), so the same field-level pattern engine used for logs
    // applies directly here.
    #[cfg(feature = "enterprise")]
    {
        match o2_enterprise::enterprise::re_patterns::get_pattern_manager().await {
            Ok(pattern_manager) => {
                for (stream, data) in json_data_by_stream.iter_mut() {
                    if config::meta::self_reporting::redaction::is_self_reporting_stream(
                        org_id,
                        stream,
                        StreamType::Traces,
                    ) {
                        continue;
                    }
                    if let Err(e) = pattern_manager.process_at_ingestion(
                        org_id,
                        StreamType::Traces,
                        stream,
                        &mut data.0,
                    ) {
                        log::error!(
                            "[TRACES] error applying SDR patterns for stream {org_id}/{stream}: {e}"
                        );
                    }
                }
            }
            Err(e) => {
                log::error!(
                    "[TRACES] failed to get pattern manager for SDR redaction: org_id: {org_id}, error: {e}"
                );
                crate::self_reporting::redaction_evidence::publish_scan_unavailable_for_streams(
                    org_id,
                    StreamType::Traces,
                    json_data_by_stream
                        .iter()
                        .map(|(stream, data)| (stream.as_str(), data.0.as_slice())),
                    config::meta::self_reporting::redaction::FailPosture::Open,
                )
                .await;
            }
        }
    }

    if let Err(e) = write_traces_by_stream(
        org_id,
        (started_at, &start),
        json_data_by_stream,
        &llm_streams,
        &user.to_email(),
        &mut partial_success,
    )
    .await
    {
        log::error!("[TRACES] Error while writing traces: org_id: {org_id}, error: {e}");
        return Ok(otlp_rejection_response(
            req_type,
            trace_write_error_status(&e),
            format!("error while writing trace data: {e}"),
        ));
    }

    #[cfg(feature = "enterprise")]
    queue_gen_ai_agent_observations(org_id, agent_observations).await;
    #[cfg(feature = "enterprise")]
    service_identity.queue(org_id);

    let time = start.elapsed().as_secs_f64();
    let ep = match req_type {
        OtlpRequestType::Grpc => "/grpc/otlp/traces",
        _ => "/api/otlp/v1/traces",
    };

    metrics::HTTP_RESPONSE_TIME
        .with_label_values(&[ep, "200", org_id, StreamType::Traces.as_str(), "", ""])
        .observe(time);
    metrics::HTTP_INCOMING_REQUESTS
        .with_label_values(&[ep, "200", org_id, StreamType::Traces.as_str(), "", ""])
        .inc();

    format_response(partial_success, req_type)
}

/// Notes that `stream` accepted an LLM span; call it before the user-defined schema drops columns.
fn note_llm_span(
    stream: &str,
    record: &Map<String, json::Value>,
    llm_streams: &mut HashSet<String>,
) {
    if !llm_streams.contains(stream)
        && config::meta::gen_ai::has_llm_span_marker(|key| record.contains_key(key))
    {
        llm_streams.insert(stream.to_string());
    }
}

/// Finalize a trace span (flatten, normalize LLM field types, apply UDS)
/// and push it into `json_data_by_stream`.
///
/// Returns `true` on success, `false` when the span should be skipped.
#[allow(clippy::too_many_arguments)]
fn finalize_and_buffer_trace_span(
    mut value: json::Value,
    org_id: &str,
    user_defined_schema_map: &HashMap<String, Option<HashSet<String>>>,
    traces_stream_name: &str,
    gen_ai_agent_mapping_config: &GenAiAgentMappingConfig,
    partial_success: &mut ExportTracePartialSuccess,
    json_data_by_stream: &mut HashMap<String, IngestJsonData>,
    llm_streams: &mut HashSet<String>,
    agent_observations: &mut AgentObservationBuffer,
    service_identity: &mut ServiceIdentityCollector,
) -> bool {
    value = match flatten::flatten(value) {
        Ok(v) => v,
        Err(_) => {
            partial_success.rejected_spans += 1;
            return false;
        }
    };
    let mut record_val = match value.take() {
        json::Value::Object(v) => v,
        _ => {
            partial_success.rejected_spans += 1;
            return false;
        }
    };
    normalize_llm_field_types(&mut record_val);
    let Some(timestamp) = record_val
        .get(TIMESTAMP_COL_NAME)
        .and_then(|ts| ts.as_i64())
    else {
        partial_success.rejected_spans += 1;
        return false;
    };
    let canonical_agent_fields = collect_gen_ai_agent_observation(
        org_id,
        StreamType::Traces,
        traces_stream_name,
        timestamp,
        &mut record_val,
        gen_ai_agent_mapping_config,
        agent_observations,
    );
    note_llm_span(traces_stream_name, &record_val, llm_streams);
    if let Some(Some(fields)) = user_defined_schema_map.get(traces_stream_name) {
        // derived identity columns are aggregation and graph keys, not user attributes (D1 cond. 2)
        let saved_fields = save_derived_fields_for_uds(&record_val, fields);
        record_val = crate::ingestion::refactor_map(record_val, fields);
        restore_derived_fields(&mut record_val, saved_fields);
    }
    restore_canonical_agent_fields(&mut record_val, canonical_agent_fields);
    set_o2_ingest_ts(&mut record_val);
    service_identity.observe(traces_stream_name, &record_val);
    let (ts_data, _) = json_data_by_stream
        .entry(traces_stream_name.to_string())
        .or_insert((Vec::new(), None));
    ts_data.push((timestamp, record_val));
    true
}

/// This ingestion handler is designated to ScheduledPipeline's gPRC ingestion service.
/// Only accepts data that has already been validated against the otlp protocol.
/// Please use other ingestion handlers when ingesting raw trace data.
/// For internal service only, so don't need to check UDS
pub async fn ingest_json(
    org_id: &str,
    body: Bytes,
    req_type: OtlpRequestType,
    traces_stream_name: &str,
    user: IngestUser,
) -> Result<HttpResponse, Error> {
    // check system resource
    if let Err(e) = check_ingestion_allowed(org_id, StreamType::Traces, None).await {
        // we do not want to log trial period expired errors
        if matches!(e, infra::errors::Error::TrialPeriodExpired) {
            return Ok(MetaHttpResponse::too_many_requests(e));
        } else {
            log::error!("[TRACES:JSON] ingestion error: org_id: {org_id}, error: {e}");
            return Ok((
                http::StatusCode::SERVICE_UNAVAILABLE,
                Json(MetaHttpResponse::error(
                    http::StatusCode::SERVICE_UNAVAILABLE,
                    e,
                )),
            )
                .into_response());
        }
    }

    // before anything that writes for the stream, so one that cannot be stored is never created
    if let Err(e) = schema::check_stream_key_len(org_id, StreamType::Traces, traces_stream_name) {
        return Ok(MetaHttpResponse::bad_request(e));
    }

    let start = std::time::Instant::now();
    let started_at = Utc::now().timestamp_micros();

    if infra::schema::get_is_llm_stream(org_id, traces_stream_name, StreamType::Traces).await
        && let Err(e) = super::db::schema::ensure_gen_ai_fields_in_schema(
            org_id,
            traces_stream_name,
            StreamType::Traces,
        )
        .await
    {
        log::warn!(
            "[TRACES:JSON] Failed to ensure gen_ai schema fields for {}/{}: {e}",
            org_id,
            traces_stream_name
        );
    }

    let cfg = get_config();
    let min_ts = (Utc::now() - Duration::try_hours(cfg.limit.ingest_allowed_upto).unwrap())
        .timestamp_micros();
    let max_ts = (Utc::now() + Duration::try_hours(cfg.limit.ingest_allowed_in_future).unwrap())
        .timestamp_micros();

    // Database Monitoring enrichment options (design §8): the fixed defaults —
    // the old per-option config knobs were removed when DBM collapsed to a
    // single `enabled` switch.
    let mut has_db_spans = false;
    let db_enrich_opts = crate::db_monitoring::EnrichOptions::default();

    let json_values: Vec<json::Value> = json::from_slice(&body)?;
    let mut json_data_by_stream = HashMap::new();
    let mut llm_streams = HashSet::new();
    let mut partial_success = ExportTracePartialSuccess::default();
    let gen_ai_agent_mapping_config =
        crate::db::system_settings::get_gen_ai_agent_mapping_config(org_id).await;
    let mut agent_observations = AgentObservationBuffer::default();
    let mut service_identity = ServiceIdentityCollector::for_org(org_id).await;
    for mut value in json_values {
        let timestamp = value[TIMESTAMP_COL_NAME].as_i64().unwrap_or(
            value["start_time"]
                .as_i64()
                .map(|ts| ts / 1000)
                .unwrap_or(min_ts),
        );
        let trace_id = value["trace_id"].to_string();
        if timestamp < min_ts {
            log::error!(
                "[TRACES:JSON] skipping span with timestamp older than allowed retention period, org_id: {org_id}, trace_id: {trace_id}"
            );
            partial_success.rejected_spans += 1;
            continue;
        }
        if timestamp > max_ts {
            log::error!(
                "[TRACES:JSON] skipping span with timestamp newer than allowed retention period, org_id: {org_id}, trace_id: {trace_id}"
            );
            partial_success.rejected_spans += 1;
            continue;
        }

        // JSON Flattening
        value = flatten::flatten(value)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))?;

        // get json object
        let mut record_val = match value.take() {
            json::Value::Object(v) => v,
            _ => {
                log::error!(
                    "[TRACES:JSON] stream did not receive a valid json object, org_id: {org_id}, trace_id: {trace_id}"
                );
                return Ok((
                    http::StatusCode::INTERNAL_SERVER_ERROR,
                    [(
                        ERROR_HEADER,
                        error_header_value(&format!(
                            "[trace_id: {trace_id}] stream did not receive a valid json object"
                        )),
                    )],
                    Json(MetaHttpResponse::error(
                        http::StatusCode::INTERNAL_SERVER_ERROR,
                        "stream did not receive a valid json object",
                    )),
                )
                    .into_response());
            }
        };
        normalize_llm_field_types(&mut record_val);

        // the scheduled pipeline the org configured may set o2_service_* on purpose
        if enrich_json_record(
            &mut record_val,
            cfg.db_monitoring.enabled,
            &db_enrich_opts,
            true,
        ) {
            has_db_spans = true;
        }
        service_identity.stamp_json_record(&mut record_val);

        // add timestamp
        record_val.insert(
            TIMESTAMP_COL_NAME.to_string(),
            json::Value::Number(timestamp.into()),
        );
        set_o2_ingest_ts(&mut record_val);
        let _ = collect_gen_ai_agent_observation(
            org_id,
            StreamType::Traces,
            traces_stream_name,
            timestamp,
            &mut record_val,
            &gen_ai_agent_mapping_config,
            &mut agent_observations,
        );
        note_llm_span(traces_stream_name, &record_val, &mut llm_streams);
        service_identity.observe(traces_stream_name, &record_val);
        let (ts_data, _) = json_data_by_stream
            .entry(traces_stream_name.to_string())
            .or_insert((Vec::new(), None));
        ts_data.push((timestamp, record_val));
    }

    // if no data, fast return
    if json_data_by_stream.is_empty() {
        return format_response(partial_success, req_type);
    }

    // Ensure the o2_db_* columns exist on streams that carried db spans
    // (design §4 — idempotent, mirrors ensure_gen_ai_fields_in_schema; only
    // when a DB span was enriched, so non-DB workloads pay nothing).
    if has_db_spans
        && let Err(e) = super::db::schema::ensure_db_fields_in_schema(
            org_id,
            traces_stream_name,
            StreamType::Traces,
        )
        .await
    {
        log::error!(
            "[TRACES:JSON] failed to ensure db monitoring fields in schema: org_id: {org_id}, error: {e}"
        );
    }

    #[cfg(feature = "enterprise")]
    {
        let streams: Vec<(&str, u64)> = json_data_by_stream
            .iter()
            .map(|(stream, data)| (stream.as_str(), data.0.len() as u64))
            .collect();
        if let Some(reason) =
            crate::ingestion::sdr_fail_closed_refusal(org_id, StreamType::Traces, &streams, |_| {
                false
            })
            .await
        {
            return Ok(MetaHttpResponse::error_with_header(
                http::StatusCode::SERVICE_UNAVAILABLE,
                reason,
            ));
        }
    }

    // Apply sensitive-data redaction (SDR) regex patterns to trace records before writing.
    // Span attributes are flattened to top-level string fields (see
    // finalize_and_buffer_trace_span), so the same field-level pattern engine used for logs
    // applies directly here.
    #[cfg(feature = "enterprise")]
    {
        match o2_enterprise::enterprise::re_patterns::get_pattern_manager().await {
            Ok(pattern_manager) => {
                for (stream, data) in json_data_by_stream.iter_mut() {
                    if config::meta::self_reporting::redaction::is_self_reporting_stream(
                        org_id,
                        stream,
                        StreamType::Traces,
                    ) {
                        continue;
                    }
                    if let Err(e) = pattern_manager.process_at_ingestion(
                        org_id,
                        StreamType::Traces,
                        stream,
                        &mut data.0,
                    ) {
                        log::error!(
                            "[TRACES] error applying SDR patterns for stream {org_id}/{stream}: {e}"
                        );
                    }
                }
            }
            Err(e) => {
                log::error!(
                    "[TRACES] failed to get pattern manager for SDR redaction: org_id: {org_id}, error: {e}"
                );
                crate::self_reporting::redaction_evidence::publish_scan_unavailable_for_streams(
                    org_id,
                    StreamType::Traces,
                    json_data_by_stream
                        .iter()
                        .map(|(stream, data)| (stream.as_str(), data.0.as_slice())),
                    config::meta::self_reporting::redaction::FailPosture::Open,
                )
                .await;
            }
        }
    }

    if let Err(e) = write_traces_by_stream(
        org_id,
        (started_at, &start),
        json_data_by_stream,
        &llm_streams,
        &user.to_email(),
        &mut partial_success,
    )
    .await
    {
        log::error!("[TRACES] Error while writing traces: org_id: {org_id}, error: {e}");
        return Ok(MetaHttpResponse::error_with_header(
            trace_write_error_status(&e),
            format!("error while writing trace data: {e}"),
        ));
    }

    #[cfg(feature = "enterprise")]
    queue_gen_ai_agent_observations(org_id, agent_observations).await;
    #[cfg(feature = "enterprise")]
    service_identity.queue(org_id);

    let time = start.elapsed().as_secs_f64();
    let ep = match req_type {
        OtlpRequestType::Grpc => "/grpc/traces/json",
        _ => "/api/traces/json",
    };

    metrics::HTTP_RESPONSE_TIME
        .with_label_values(&[ep, "200", org_id, StreamType::Traces.as_str(), "", ""])
        .observe(time);
    metrics::HTTP_INCOMING_REQUESTS
        .with_label_values(&[ep, "200", org_id, StreamType::Traces.as_str(), "", ""])
        .inc();

    format_response(partial_success, req_type)
}

fn get_span_status(status: Option<Status>) -> String {
    match status {
        Some(v) => match v.code() {
            StatusCode::Ok => "OK".to_string(),
            StatusCode::Error => "ERROR".to_string(),
            StatusCode::Unset => "UNSET".to_string(),
        },
        // unset is the default status for span - https://opentelemetry.io/docs/languages/go/instrumentation/#set-span-status
        None => "UNSET".to_string(),
    }
}

fn format_response(
    mut partial_success: ExportTracePartialSuccess,
    req_type: OtlpRequestType,
) -> Result<HttpResponse, Error> {
    let partial = partial_success.rejected_spans > 0;

    let res = if partial {
        // the retention checks set no reason of their own
        if partial_success.error_message.is_empty() {
            partial_success.error_message =
                "Some spans were rejected due to exceeding the allowed retention period"
                    .to_string();
        }
        ExportTraceServiceResponse {
            partial_success: Some(partial_success),
        }
    } else {
        ExportTraceServiceResponse::default()
    };

    Ok(otlp_export_response(&res, req_type))
}

/// Schema rejections are tagged `InvalidData`; a failed WAL write carries the ingestion error.
fn trace_write_error_status(e: &Error) -> http::StatusCode {
    if e.kind() == std::io::ErrorKind::InvalidData {
        return http::StatusCode::BAD_REQUEST;
    }
    e.get_ref()
        .and_then(|inner| inner.downcast_ref::<infra::errors::Error>())
        .map_or(
            http::StatusCode::INTERNAL_SERVER_ERROR,
            crate::ingestion::write_error_status,
        )
}

async fn write_traces_by_stream(
    org_id: &str,
    time_stats: (i64, &Instant),
    json_data_by_stream: HashMap<String, IngestJsonData>,
    llm_streams: &HashSet<String>,
    user_email: &str,
    partial_success: &mut ExportTracePartialSuccess,
) -> Result<(), Error> {
    for (traces_stream_name, (json_data, fn_num)) in json_data_by_stream {
        // only a pipeline destination can fail here; the request's own stream is checked on entry
        if let Err(e) =
            schema::check_stream_key_len(org_id, StreamType::Traces, &traces_stream_name)
        {
            partial_success.rejected_spans += json_data.len() as i64;
            partial_success.error_message = e.to_string();
            continue;
        }
        if crate::ingestion::checks_for_new_stream(org_id)
            && !infra::schema::exists(org_id, StreamType::Traces, &traces_stream_name).await
        {
            // for cloud, we want to sent event when user creates a new stream
            #[cfg(feature = "cloud")]
            if get_stream(org_id, &traces_stream_name, StreamType::Traces)
                .await
                .is_none()
            {
                let org = super::organization::get_org(org_id).await.unwrap();

                super::self_reporting::cloud_events::enqueue_cloud_event(
                    super::self_reporting::cloud_events::CloudEvent {
                        org_id: org.identifier.clone(),
                        org_name: org.name.clone(),
                        org_type: org.org_type.clone(),
                        user: None,
                        event: super::self_reporting::cloud_events::EventType::StreamCreated,
                        subscription_type: None,
                        stream_name: Some(traces_stream_name.clone()),
                    },
                )
                .await;
            }
            super::onboarding::on_user_stream_created(
                org_id,
                StreamType::Traces,
                &traces_stream_name,
            );
        }

        let mut req_stats = match write_traces(org_id, &traces_stream_name, json_data).await {
            Ok(v) => v,
            Err(e) => {
                return Err(e);
            }
        };
        if llm_streams.contains(&traces_stream_name)
            && !infra::schema::get_is_llm_stream(org_id, &traces_stream_name, StreamType::Traces)
                .await
            && let Err(e) = super::db::schema::set_stream_is_llm(
                org_id,
                &traces_stream_name,
                StreamType::Traces,
                true,
            )
            .await
        {
            log::error!(
                "[TRACES] Error while marking llm stream {org_id}/{traces_stream_name}: {e}"
            );
        }
        let time = time_stats.1.elapsed().as_secs_f64();
        req_stats.response_time = time * 1000.0;
        req_stats.user_email = if user_email.is_empty() {
            None
        } else {
            Some(user_email.to_string())
        };
        // metric + data usage
        usage_reporting::report_request_usage_stats(
            req_stats,
            org_id,
            &traces_stream_name,
            StreamType::Traces,
            UsageType::Traces,
            fn_num.map_or(0, |cnt| cnt as u16),
            time_stats.0,
        )
        .await;
    }
    Ok(())
}

async fn write_traces(
    org_id: &str,
    stream_name: &str,
    mut json_data: Vec<(i64, json::Map<String, json::Value>)>,
) -> Result<RequestStats, Error> {
    let cfg = get_config();
    // get schema and stream settings
    let mut traces_schema_map: HashMap<String, SchemaCache> = HashMap::new();
    let stream_schema = stream_schema_exists(
        org_id,
        stream_name,
        StreamType::Traces,
        &mut traces_schema_map,
    )
    .await;

    let mut partition_keys: Vec<StreamPartition> = vec![];
    let partition_time_level = get_partition_time_level(StreamType::Traces);
    if stream_schema.has_partition_keys {
        partition_keys =
            crate::ingestion::get_stream_partition_keys(org_id, &StreamType::Traces, stream_name)
                .await
    }

    // Start get stream alerts
    let mut stream_alerts_map: HashMap<String, Vec<Arc<Alert>>> = HashMap::new();
    crate::ingestion::get_stream_alerts(
        &[StreamParams {
            org_id: org_id.to_owned().into(),
            stream_name: stream_name.to_owned().into(),
            stream_type: StreamType::Traces,
        }],
        &mut stream_alerts_map,
    )
    .await;
    let cur_stream_alerts = stream_alerts_map.get(&format!(
        "{}/{}/{}",
        org_id,
        StreamType::Traces,
        stream_name
    ));
    let mut triggers: TriggerAlertData =
        Vec::with_capacity(cur_stream_alerts.map_or(0, |v| v.len()));
    let mut evaluated_alerts = HashSet::new();
    let alert_keys: Vec<String> = cur_stream_alerts
        .into_iter()
        .flatten()
        .map(|alert| {
            format!(
                "{}/{}/{}/{}",
                org_id,
                StreamType::Traces,
                stream_name,
                alert.get_unique_key()
            )
        })
        .collect();
    // An org with an alert downtime classifies every matching row, so a muted row hides none.
    let mut mute_split = cur_stream_alerts
        .and_then(|_| crate::ingestion::realtime_mute::RealtimeMuteSplit::for_org(org_id, 1));
    // End get stream alert

    // Start check for schema
    let has_uds = infra::schema::get_settings(org_id, stream_name, StreamType::Traces)
        .await
        .is_some_and(|settings| !settings.defined_schema_fields.is_empty());
    // traces write every batch with the whole stream schema, so the batch subset is not needed
    check_batch_schema(
        org_id,
        stream_name,
        StreamType::Traces,
        &mut traces_schema_map,
        &json_data,
        false,
        has_uds,
    )
    .await
    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))?;
    // the check that turned the UDS on projected the schema, which would drop unpacked columns
    if let Some(fields) = crate::ingestion::newly_enabled_uds_fields(
        StreamType::Traces,
        has_uds,
        traces_schema_map.get(stream_name),
    ) {
        repack_for_new_uds(&mut json_data, &fields);
        check_batch_schema(
            org_id,
            stream_name,
            StreamType::Traces,
            &mut traces_schema_map,
            &json_data,
            false,
            true,
        )
        .await
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))?;
    }
    let record_schema = traces_schema_map
        .get(stream_name)
        .unwrap()
        .schema()
        .as_ref()
        .clone()
        .with_metadata(HashMap::new());
    let record_schema = Arc::new(record_schema);
    let schema_key = record_schema.hash_key();

    if let Err(e) = time_index::write(org_id, stream_name, &json_data).await {
        metrics::TRACE_TIME_INDEX_OPERATIONS
            .with_label_values(&[org_id, "write", "error"])
            .inc();
        log::error!("[TRACE_TIME_INDEX] failed to write index for {org_id}/{stream_name}: {e}");
    }

    let mut data_buf: HashMap<String, SchemaRecords> = HashMap::new();
    let mut partition_memo = PartitionMemo::new(&partition_keys, partition_time_level);

    for (timestamp, record_val) in json_data {
        // Start check for alert trigger
        if let Some(alerts) = cur_stream_alerts
            && match &mute_split {
                Some(split) => split.full_alerts() < alerts.len(),
                None => triggers.len() < alerts.len(),
            }
        {
            for (alert, key) in alerts.iter().zip(&alert_keys) {
                // check if alert already evaluated
                let done = match &mute_split {
                    Some(split) => split.is_full(key),
                    None => evaluated_alerts.contains(key),
                };
                if done {
                    continue;
                }

                if crate::alerts::realtime_matches(&alert.query_condition, &record_val) {
                    let data = vec![record_val.clone()];
                    match mute_split.as_mut() {
                        Some(split) => split.push(key, alert, data, None).await,
                        None => {
                            triggers.push((
                                alert.clone(),
                                data,
                                crate::ingestion::RealtimeMute::Unchecked,
                            ));
                            evaluated_alerts.insert(key);
                        }
                    }
                }
            }
        }
        // End check for alert trigger

        // get hour key
        let hour_buf =
            partition_memo.buffer(timestamp, &record_val, &schema_key, &mut data_buf, || {
                SchemaRecords {
                    schema_key: schema_key.clone(),
                    schema: record_schema.clone(),
                    records: vec![],
                    records_size: 0,
                }
            });
        let record_val = json::Value::Object(record_val);
        let record_size = json::estimate_json_bytes(&record_val);
        hour_buf.records.push(Arc::new(record_val));
        hour_buf.records_size += record_size;
    }

    // write data to wal
    let writer = ingester::get_writer(
        get_thread_id(),
        org_id,
        StreamType::Traces.as_str(),
        stream_name,
    )
    .await;
    let req_stats = write_file(
        &writer,
        org_id,
        stream_name,
        data_buf,
        !cfg.common.wal_fsync_disabled,
    )
    .await
    .map_err(|e| {
        log::error!("[TRACES] Error while writing traces: org_id: {org_id}, error: {e}");
        std::io::Error::other(e)
    })?;

    if let Some(split) = mute_split {
        split.spawn();
    }
    // only one trigger per request; notification/db work must not block ingestion
    if !triggers.is_empty() {
        spawn_realtime_triggers(triggers);
    }

    Ok(req_stats)
}

#[cfg(test)]
mod tests {
    use std::collections::{HashMap, HashSet};

    use arrow::{
        array::{Array, StringArray},
        compute::cast,
        datatypes::DataType,
    };
    use config::utils::json::{self, json};
    use opentelemetry_proto::tonic::trace::v1::{Status, status::StatusCode};

    fn attr_key(
        raw: &str,
        service_att_map: &std::collections::HashMap<String, config::utils::json::Value>,
    ) -> String {
        super::span_attribute_key(
            raw.to_string(),
            &super::normalized_resource_keys(service_att_map),
        )
    }

    use super::span_duration_micros;

    #[test]
    fn test_otlp_json_decodes_empty_any_values() {
        use opentelemetry_proto::tonic::{
            collector::trace::v1::ExportTraceServiceRequest,
            common::v1::{ArrayValue, KeyValue, KeyValueList, any_value::Value},
        };

        let body = br#"{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"repro"}},{"key":"geo.locality.region","value":{}}]},"scopeSpans":[{"scope":{"name":"s","attributes":[{"key":"scope.empty","value":{}}]},"spans":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"0123456789abcdef","name":"repro","kind":1,"startTimeUnixNano":"1793184000000000000","endTimeUnixNano":"1793184000000000001","attributes":[{"key":"probe","value":{}},{"key":"list","value":{"arrayValue":{}}},{"key":"map","value":{"kvlistValue":{}}}],"events":[{"timeUnixNano":"1793184000000000000","name":"e","attributes":[{"key":"b","value":{}}]}],"links":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"0123456789abcdee","attributes":[{"key":"c","value":{}}]}]}]}]}]}"#;
        assert!(config::utils::json::from_slice::<ExportTraceServiceRequest>(body).is_err());

        let request: ExportTraceServiceRequest =
            config::utils::json::from_slice_lenient_otlp(body).unwrap();
        let value = |kv: &KeyValue| kv.value.as_ref().and_then(|v| v.value.clone());
        let resource_spans = &request.resource_spans[0];
        let resource = resource_spans.resource.as_ref().unwrap();
        assert_eq!(
            value(&resource.attributes[0]),
            Some(Value::StringValue("repro".into()))
        );
        assert_eq!(resource.attributes[1].value, None);
        let scope_spans = &resource_spans.scope_spans[0];
        assert_eq!(
            scope_spans.scope.as_ref().unwrap().attributes[0].value,
            None
        );
        let span = &scope_spans.spans[0];
        assert_eq!(span.attributes[0].value, None);
        assert_eq!(
            value(&span.attributes[1]),
            Some(Value::ArrayValue(ArrayValue { values: vec![] }))
        );
        assert_eq!(
            value(&span.attributes[2]),
            Some(Value::KvlistValue(KeyValueList { values: vec![] }))
        );
        assert_eq!(span.events[0].attributes[0].value, None);
        assert_eq!(span.links[0].attributes[0].value, None);
    }

    #[test]
    fn test_otlp_json_decodes_non_canonical_doubles() {
        use opentelemetry_proto::tonic::{
            collector::trace::v1::ExportTraceServiceRequest,
            common::v1::{KeyValue, any_value::Value},
        };

        let body = br#"{"resourceSpans":[{"resource":{"attributes":[{"key":"ratio","value":{"doubleValue":0.10}}]},"scopeSpans":[{"scope":{"name":"s"},"spans":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","name":"op","kind":2,"startTimeUnixNano":"1789000000000000001","endTimeUnixNano":"1789000000000000002","attributes":[{"key":"a","value":{"doubleValue":1e0}}],"events":[{"timeUnixNano":"1789000000000000001","name":"e","attributes":[{"key":"b","value":{"doubleValue":1.50}}]}],"links":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b175","attributes":[{"key":"c","value":{"doubleValue":-2.5E-3}}]}]}]}]}]}"#;
        assert!(config::utils::json::from_slice::<ExportTraceServiceRequest>(body).is_err());

        let request: ExportTraceServiceRequest =
            config::utils::json::from_slice_lenient_otlp(body).unwrap();
        let value = |kv: &KeyValue| kv.value.as_ref().and_then(|v| v.value.clone());
        let resource_spans = &request.resource_spans[0];
        let resource = resource_spans.resource.as_ref().unwrap();
        assert_eq!(
            value(&resource.attributes[0]),
            Some(Value::DoubleValue(0.1))
        );
        let span = &resource_spans.scope_spans[0].spans[0];
        assert_eq!(span.start_time_unix_nano, 1_789_000_000_000_000_001);
        assert_eq!(value(&span.attributes[0]), Some(Value::DoubleValue(1.0)));
        assert_eq!(
            value(&span.events[0].attributes[0]),
            Some(Value::DoubleValue(1.5))
        );
        assert_eq!(
            value(&span.links[0].attributes[0]),
            Some(Value::DoubleValue(-0.0025))
        );
    }

    #[test]
    fn test_get_span_status_ok() {
        let status = Status {
            code: StatusCode::Ok as i32,
            message: "success".to_string(),
        };
        assert_eq!(super::get_span_status(Some(status)), "OK");
    }

    #[test]
    fn test_get_span_status_error() {
        let status = Status {
            code: StatusCode::Error as i32,
            message: "error occurred".to_string(),
        };
        assert_eq!(super::get_span_status(Some(status)), "ERROR");
    }

    #[test]
    fn test_get_span_status_unset() {
        let status = Status {
            code: StatusCode::Unset as i32,
            message: "".to_string(),
        };
        assert_eq!(super::get_span_status(Some(status)), "UNSET");
    }

    #[test]
    fn test_get_span_status_none() {
        // Test None status (default case)
        assert_eq!(super::get_span_status(None), "UNSET");
    }

    #[test]
    fn test_set_o2_ingest_ts_overwrites_existing_value() {
        let mut record = json!({
            "_o2_ingest_ts": 1,
            "trace_id": "trace-1"
        })
        .as_object()
        .unwrap()
        .clone();

        super::set_o2_ingest_ts(&mut record);

        assert!(
            record
                .get("_o2_ingest_ts")
                .and_then(|value| value.as_i64())
                .is_some_and(|value| value > 1)
        );
    }

    #[test]
    fn test_restore_canonical_agent_fields_restores_env_and_version() {
        // Simulates a UDS stream whose field list dropped the canonical agent
        // columns during refactor_map: every canonical field must be restored,
        // env/version included, so version-scoped queries can filter on them.
        let mut record = json!({"_timestamp": 1_i64}).as_object().unwrap().clone();

        super::restore_canonical_agent_fields(
            &mut record,
            Some(super::CanonicalAgentFields {
                agent_name: Some("o2_ai_agent".to_string()),
                agent_id: None,
                root_agent: None,
                env: Some("production".to_string()),
                version: Some("0.1.0".to_string()),
            }),
        );

        assert_eq!(
            record.get("gen_ai_agent_name").and_then(|v| v.as_str()),
            Some("o2_ai_agent")
        );
        assert!(!record.contains_key("gen_ai_agent_id"));
        assert_eq!(
            record.get("gen_ai_agent_env").and_then(|v| v.as_str()),
            Some("production")
        );
        assert_eq!(
            record.get("gen_ai_agent_version").and_then(|v| v.as_str()),
            Some("0.1.0")
        );
    }

    #[test]
    fn test_normalize_drops_a_malformed_time_to_first_chunk() {
        let column = "gen_ai_response_time_to_first_chunk";
        for (sent, stored) in [
            (json!("0.25junk"), None),
            (json!(null), None),
            (json!(" 0.25 "), Some(0.25)),
            (json!(3), Some(3.0)),
        ] {
            let mut record = json!({ column: sent }).as_object().unwrap().clone();
            super::normalize_llm_field_types(&mut record);
            assert_eq!(
                record.get(column),
                stored.map(|v: f64| json!(v)).as_ref(),
                "{sent}"
            );
        }
    }

    #[test]
    fn test_normalize_llm_field_types() {
        let mut record = json!({
            "gen_ai_usage_input_tokens": "12",
            "gen_ai_usage_output_tokens": 34.8,
            "gen_ai_usage_total_tokens": true,
            "gen_ai_usage_cache_read_input_tokens": "7",
            "gen_ai_usage_cache_creation_input_tokens": 3.8,
            "gen_ai_response_time_to_first_chunk": "123456789",
            "gen_ai_usage_cost_input": "0.25",
            "gen_ai_usage_cost_output": 1,
            "gen_ai_usage_cost_cache_read_input": "0.07",
            "gen_ai_usage_cost_cache_creation_input": 2,
            "gen_ai_usage_cost_estimated_without_cache": "0.32",
            "gen_ai_usage_cost_cache_read_savings": "0.18",
            "gen_ai_usage_cost_net_cache_impact": "0.11",
            "gen_ai_usage_cost": false,
            "gen_ai_prompt_version": 3,
            "unrelated": "value"
        })
        .as_object()
        .unwrap()
        .clone();

        super::normalize_llm_field_types(&mut record);

        assert_eq!(
            record
                .get("gen_ai_usage_input_tokens")
                .and_then(|v| v.as_i64()),
            Some(12)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_output_tokens")
                .and_then(|v| v.as_i64()),
            Some(34)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_total_tokens")
                .and_then(|v| v.as_i64()),
            Some(1)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_cache_read_input_tokens")
                .and_then(|v| v.as_i64()),
            Some(7)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_cache_creation_input_tokens")
                .and_then(|v| v.as_i64()),
            Some(3)
        );
        assert_eq!(
            record
                .get("gen_ai_response_time_to_first_chunk")
                .and_then(|v| v.as_f64()),
            Some(123456789.0)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_cost_input")
                .and_then(|v| v.as_f64()),
            Some(0.25)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_cost_output")
                .and_then(|v| v.as_f64()),
            Some(1.0)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_cost_cache_read_input")
                .and_then(|v| v.as_f64()),
            Some(0.07)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_cost_cache_creation_input")
                .and_then(|v| v.as_f64()),
            Some(2.0)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_cost_estimated_without_cache")
                .and_then(|v| v.as_f64()),
            Some(0.32)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_cost_cache_read_savings")
                .and_then(|v| v.as_f64()),
            Some(0.18)
        );
        assert_eq!(
            record
                .get("gen_ai_usage_cost_net_cache_impact")
                .and_then(|v| v.as_f64()),
            Some(0.11)
        );
        assert_eq!(
            record.get("gen_ai_usage_cost").and_then(|v| v.as_f64()),
            Some(0.0)
        );
        assert_eq!(
            record.get("gen_ai_prompt_version").and_then(|v| v.as_str()),
            Some("3")
        );
        assert_eq!(
            record.get("unrelated").and_then(|v| v.as_str()),
            Some("value")
        );
    }

    #[test]
    fn test_format_response_success() {
        let partial_success =
            opentelemetry_proto::tonic::collector::trace::v1::ExportTracePartialSuccess {
                rejected_spans: 0,
                error_message: "".to_string(),
            };

        let result = super::format_response(
            partial_success,
            config::meta::otlp::OtlpRequestType::HttpJson,
        );
        assert!(result.is_ok());

        let response = result.unwrap();
        assert_eq!(response.status(), http::StatusCode::OK);
    }

    #[tokio::test]
    async fn test_format_response_partial_success() {
        let partial_success =
            opentelemetry_proto::tonic::collector::trace::v1::ExportTracePartialSuccess {
                rejected_spans: 5,
                error_message: "Some spans rejected".to_string(),
            };

        let response = super::format_response(
            partial_success,
            config::meta::otlp::OtlpRequestType::HttpJson,
        )
        .unwrap();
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
                    "rejectedSpans": "5",
                    "errorMessage": "Some spans rejected"
                }
            })
        );
    }

    #[tokio::test]
    async fn test_format_response_json_partial_success_default_message() {
        let partial_success =
            opentelemetry_proto::tonic::collector::trace::v1::ExportTracePartialSuccess {
                rejected_spans: 2,
                error_message: String::new(),
            };

        let response = super::format_response(
            partial_success,
            config::meta::otlp::OtlpRequestType::HttpJson,
        )
        .unwrap();
        assert_eq!(response.status(), http::StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: json::Value = json::from_slice(&body).unwrap();
        assert_eq!(body["partialSuccess"]["rejectedSpans"], "2");
        assert!(
            body["partialSuccess"]["errorMessage"]
                .as_str()
                .unwrap()
                .contains("retention period")
        );
    }

    #[tokio::test]
    async fn test_format_response_keeps_specific_error_message() {
        use prost::Message;

        let partial_success =
            opentelemetry_proto::tonic::collector::trace::v1::ExportTracePartialSuccess {
                rejected_spans: 2,
                error_message: "Pipeline batch execution error: boom".to_string(),
            };
        let response = super::format_response(
            partial_success,
            config::meta::otlp::OtlpRequestType::HttpProtobuf,
        )
        .unwrap();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let decoded =
            opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceResponse::decode(
                body,
            )
            .unwrap()
            .partial_success
            .unwrap();
        assert_eq!(decoded.rejected_spans, 2);
        assert_eq!(
            decoded.error_message,
            "Pipeline batch execution error: boom"
        );

        let generic = opentelemetry_proto::tonic::collector::trace::v1::ExportTracePartialSuccess {
            rejected_spans: 1,
            error_message: String::new(),
        };
        let response =
            super::format_response(generic, config::meta::otlp::OtlpRequestType::Grpc).unwrap();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let decoded =
            opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceResponse::decode(
                body,
            )
            .unwrap()
            .partial_success
            .unwrap();
        assert!(decoded.error_message.contains("retention period"));
    }

    #[test]
    fn test_format_response_grpc() {
        let partial_success =
            opentelemetry_proto::tonic::collector::trace::v1::ExportTracePartialSuccess {
                rejected_spans: 0,
                error_message: "".to_string(),
            };

        let result =
            super::format_response(partial_success, config::meta::otlp::OtlpRequestType::Grpc);
        assert!(result.is_ok());

        let response = result.unwrap();
        assert_eq!(response.status(), http::StatusCode::OK);
        assert_eq!(
            response.headers().get("content-type").unwrap(),
            "application/x-protobuf"
        );
    }

    #[test]
    fn test_format_response_http_protobuf() {
        let partial_success =
            opentelemetry_proto::tonic::collector::trace::v1::ExportTracePartialSuccess {
                rejected_spans: 0,
                error_message: "".to_string(),
            };

        let result = super::format_response(
            partial_success,
            config::meta::otlp::OtlpRequestType::HttpProtobuf,
        );
        assert!(result.is_ok());

        let response = result.unwrap();
        assert_eq!(response.status(), http::StatusCode::OK);
        assert_eq!(
            response.headers().get("content-type").unwrap(),
            "application/x-protobuf"
        );
    }

    // Test get_span_status with invalid status codes
    #[test]
    fn test_get_span_status_invalid_code() {
        let status = Status {
            code: 999, // Invalid status code
            message: "invalid".to_string(),
        };
        // Should handle gracefully and return a valid string
        let result = super::get_span_status(Some(status));
        assert!(!result.is_empty());
        assert!(result == "OK" || result == "ERROR" || result == "UNSET");
    }

    // Test get_span_status with long message
    #[test]
    fn test_get_span_status_long_message() {
        let long_message = "a".repeat(1000);
        let status = Status {
            code: StatusCode::Error as i32,
            message: long_message,
        };
        assert_eq!(super::get_span_status(Some(status)), "ERROR");
    }

    // Test constants and validation logic

    #[test]
    fn test_reserved_span_fields() {
        let reserved_span_fields = &super::RESERVED_SPAN_FIELDS;
        assert_eq!(reserved_span_fields.len(), 39);
        assert!(reserved_span_fields.contains(&super::sampling::O2_SAMPLING_ADJUSTED_COUNT));
        for field in super::SERVICE_IDENTITY_FIELDS {
            assert!(
                reserved_span_fields.contains(&field),
                "missing service identity reserved field {field}"
            );
        }
        // All eleven DBM identity columns are reserved (design D1 condition 1).
        for field in crate::db_monitoring::ALL_DB_FIELDS {
            assert!(
                reserved_span_fields.contains(&field),
                "missing DBM reserved field {field}"
            );
        }
        // Same for every column the inferred module derives (design §3).
        for field in super::inferred::ALL_INFER_FIELDS {
            assert!(
                reserved_span_fields.contains(&field),
                "missing inferred reserved field {field}"
            );
        }
        assert!(reserved_span_fields.contains(&"_timestamp"));
        assert!(reserved_span_fields.contains(&"duration"));
        assert!(reserved_span_fields.contains(&"start_time"));
        assert!(reserved_span_fields.contains(&"end_time"));
        assert!(reserved_span_fields.contains(&"service_name"));
        assert!(reserved_span_fields.contains(&"trace_id"));
        assert!(reserved_span_fields.contains(&"span_id"));
        assert!(reserved_span_fields.contains(&"events"));
        assert!(reserved_span_fields.contains(&"links"));
    }

    // Test validation helper functions

    #[test]
    fn test_invalid_trace_id_length() {
        let invalid_trace_id = [0u8; 10]; // Wrong length
        assert_ne!(invalid_trace_id.len(), super::TRACE_ID_BYTES_COUNT);
    }

    #[test]
    fn test_invalid_span_id_length() {
        let invalid_span_id = [0u8; 5]; // Wrong length
        assert_ne!(invalid_span_id.len(), super::SPAN_ID_BYTES_COUNT);
    }

    // Test timestamp validation logic (without actual ingestion)
    #[test]
    fn test_timestamp_conversion() {
        let start_time_nano = 1_640_995_200_000_000_000u64; // 2022-01-01 00:00:00 UTC in nanoseconds
        let timestamp_micros = (start_time_nano / 1000) as i64;
        assert_eq!(timestamp_micros, 1_640_995_200_000_000);
    }

    #[test]
    fn test_duration_calculation() {
        let start_time = 1_640_995_200_000_000_000u64;
        let end_time = 1_640_995_201_500_000_000u64; // 1.5 seconds later
        assert_eq!(span_duration_micros(start_time, end_time), 1_500_000);
    }

    // Test attribute key transformation for blocked fields
    #[test]
    fn test_blocked_field_transformation() {
        let blocked_field = "_timestamp";
        let transformed = if super::RESERVED_SPAN_FIELDS.contains(&blocked_field) {
            format!("attr_{blocked_field}")
        } else {
            blocked_field.to_string()
        };
        assert_eq!(transformed, "attr__timestamp");
    }

    #[test]
    fn test_non_blocked_field_no_transformation() {
        let normal_field = "http.method";
        let transformed = if super::RESERVED_SPAN_FIELDS.contains(&normal_field) {
            format!("attr_{normal_field}")
        } else {
            normal_field.to_string()
        };
        assert_eq!(transformed, "http.method");
    }

    // Test service name extraction logic
    #[test]
    fn test_service_attribute_key_transformation() {
        let service_attr_key = "version";
        let transformed = format!("{}_{}", super::SERVICE, service_attr_key);
        assert_eq!(transformed, "service_version");
    }

    #[test]
    fn test_format_response_negative_rejected_spans() {
        let partial_success =
            opentelemetry_proto::tonic::collector::trace::v1::ExportTracePartialSuccess {
                rejected_spans: -1, // Negative value
                error_message: "".to_string(),
            };

        let result = super::format_response(
            partial_success,
            config::meta::otlp::OtlpRequestType::HttpJson,
        );
        assert!(result.is_ok());

        let response = result.unwrap();
        assert_eq!(response.status(), http::StatusCode::OK); // Negative is treated as no rejection
    }

    // Test span status edge cases
    #[test]
    fn test_get_span_status_all_variants() {
        // Test all possible StatusCode values
        let ok_status = Status {
            code: StatusCode::Ok as i32,
            message: "".to_string(),
        };
        assert_eq!(super::get_span_status(Some(ok_status)), "OK");

        let error_status = Status {
            code: StatusCode::Error as i32,
            message: "".to_string(),
        };
        assert_eq!(super::get_span_status(Some(error_status)), "ERROR");

        let unset_status = Status {
            code: StatusCode::Unset as i32,
            message: "".to_string(),
        };
        assert_eq!(super::get_span_status(Some(unset_status)), "UNSET");
    }

    // Test JSON value creation and validation
    #[test]
    fn test_json_value_creation() {
        use config::utils::json::json;

        let test_value = json!({
            "trace_id": "1234567890abcdef1234567890abcdef",
            "span_id": "abcdef1234567890",
            "operation_name": "test_operation",
            "service_name": "test_service",
            "duration": 1500,
            "start_time": 1640995200000000000u64,
            "end_time": 1640995201500000000u64
        });

        assert!(test_value.is_object());
        assert_eq!(test_value["trace_id"], "1234567890abcdef1234567890abcdef");
        assert_eq!(test_value["span_id"], "abcdef1234567890");
        assert_eq!(test_value["duration"], 1500);
    }

    // Test empty collections handling
    #[test]
    fn test_empty_events_serialization() {
        use config::utils::json;
        let empty_events: Vec<common::meta::traces::Event> = vec![];
        let serialized = json::to_string(&empty_events).unwrap();
        assert_eq!(serialized, "[]");
    }

    #[test]
    fn test_empty_links_serialization() {
        use config::utils::json;
        let empty_links: Vec<common::meta::traces::SpanLink> = vec![];
        let serialized = json::to_string(&empty_links).unwrap();
        assert_eq!(serialized, "[]");
    }

    // Test error message formatting
    #[test]
    fn test_error_message_formatting() {
        let error_msg = format!("Invalid proto: {}", "test error");
        assert_eq!(error_msg, "Invalid proto: test error");

        let trace_error = format!(
            "[trace_id: {}] stream did not receive a valid json object",
            "test_trace_id"
        );
        assert_eq!(
            trace_error,
            "[trace_id: test_trace_id] stream did not receive a valid json object"
        );
    }

    // Test TraceId and SpanId conversions
    #[test]
    fn test_trace_id_conversion() {
        use opentelemetry::trace::TraceId;

        // Test valid trace ID conversion
        let trace_bytes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        let trace_id = TraceId::from_bytes(trace_bytes);
        let trace_id_string = trace_id.to_string();

        assert_eq!(trace_bytes.len(), super::TRACE_ID_BYTES_COUNT);
        assert!(!trace_id_string.is_empty());
        assert_eq!(trace_id_string.len(), 32); // Hex string representation
    }

    #[test]
    fn test_span_id_conversion() {
        use opentelemetry::trace::SpanId;

        // Test valid span ID conversion
        let span_bytes = [1, 2, 3, 4, 5, 6, 7, 8];
        let span_id = SpanId::from_bytes(span_bytes);
        let span_id_string = span_id.to_string();

        assert_eq!(span_bytes.len(), super::SPAN_ID_BYTES_COUNT);
        assert!(!span_id_string.is_empty());
        assert_eq!(span_id_string.len(), 16); // Hex string representation
    }

    #[test]
    fn test_zero_trace_id() {
        use opentelemetry::trace::TraceId;

        let zero_trace_bytes = [0u8; super::TRACE_ID_BYTES_COUNT];
        let trace_id = TraceId::from_bytes(zero_trace_bytes);
        let trace_id_string = trace_id.to_string();

        assert_eq!(trace_id_string, "00000000000000000000000000000000");
    }

    #[test]
    fn test_zero_span_id() {
        use opentelemetry::trace::SpanId;

        let zero_span_bytes = [0u8; super::SPAN_ID_BYTES_COUNT];
        let span_id = SpanId::from_bytes(zero_span_bytes);
        let span_id_string = span_id.to_string();

        assert_eq!(span_id_string, "0000000000000000");
    }

    // Test span reference creation logic
    #[test]
    fn test_span_reference_creation() {
        use std::collections::HashMap;

        use opentelemetry::trace::{SpanId, TraceId};

        let trace_bytes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        let span_bytes = [1, 2, 3, 4, 5, 6, 7, 8];

        let trace_id = TraceId::from_bytes(trace_bytes).to_string();
        let parent_span_id = SpanId::from_bytes(span_bytes).to_string();

        let mut span_ref = HashMap::new();
        span_ref.insert(super::PARENT_TRACE_ID.to_string(), trace_id.clone());
        span_ref.insert(super::PARENT_SPAN_ID.to_string(), parent_span_id.clone());
        span_ref.insert(super::REF_TYPE.to_string(), "ChildOf".to_string());

        assert_eq!(span_ref.get(super::PARENT_TRACE_ID).unwrap(), &trace_id);
        assert_eq!(
            span_ref.get(super::PARENT_SPAN_ID).unwrap(),
            &parent_span_id
        );
        assert_eq!(span_ref.get(super::REF_TYPE).unwrap(), "ChildOf");
        assert_eq!(span_ref.len(), 3);
    }

    #[test]
    fn test_empty_parent_span_reference() {
        use std::collections::HashMap;

        let mut span_ref = HashMap::new();
        let empty_parent_span_id: Vec<u8> = vec![];

        // Test logic for when parent_span_id is empty (no reference should be created)
        if !empty_parent_span_id.is_empty()
            && empty_parent_span_id.len() == super::SPAN_ID_BYTES_COUNT
        {
            // This should not execute for empty span ID
            span_ref.insert("should_not_exist".to_string(), "value".to_string());
        }

        assert!(span_ref.is_empty());
    }

    // Test attribute processing edge cases
    #[test]
    fn test_attribute_key_conflicts() {
        use std::collections::HashMap;

        use config::utils::json;

        // Test handling of keys that conflict with block fields
        let mut span_att_map: HashMap<String, json::Value> = HashMap::new();

        let test_keys = vec![
            "_timestamp",
            "duration",
            "start_time",
            "end_time",
            "normal_key",
        ];

        for key in test_keys {
            let processed_key = if super::RESERVED_SPAN_FIELDS.contains(&key) {
                format!("attr_{key}")
            } else {
                key.to_string()
            };
            span_att_map.insert(processed_key, json::Value::String("test_value".to_string()));
        }

        assert!(span_att_map.contains_key("attr__timestamp"));
        assert!(span_att_map.contains_key("attr_duration"));
        assert!(span_att_map.contains_key("attr_start_time"));
        assert!(span_att_map.contains_key("attr_end_time"));
        assert!(span_att_map.contains_key("normal_key"));
        assert_eq!(span_att_map.len(), 5);
    }

    #[test]
    fn test_service_name_extraction() {
        use std::collections::HashMap;

        use config::utils::json;

        let mut service_att_map: HashMap<String, json::Value> = HashMap::new();

        // Test service.name attribute handling
        let service_name_key = super::SERVICE_NAME;
        let service_name_value = json::Value::String("test-service".to_string());

        if service_name_key == super::SERVICE_NAME {
            service_att_map.insert(super::SERVICE_NAME.to_string(), service_name_value.clone());
        } else {
            service_att_map.insert(
                format!("{}_{}", super::SERVICE, "other_attr"),
                service_name_value,
            );
        }

        assert!(service_att_map.contains_key(super::SERVICE_NAME));
        assert_eq!(
            service_att_map.get(super::SERVICE_NAME).unwrap(),
            "test-service"
        );
    }

    #[test]
    fn test_non_service_name_attribute() {
        use std::collections::HashMap;

        use config::utils::json;

        let mut service_att_map: HashMap<String, json::Value> = HashMap::new();
        let attr_key = "version";
        let attr_value = json::Value::String("1.0.0".to_string());

        // Test non-service.name attribute (should get service_ prefix)
        if attr_key != super::SERVICE_NAME {
            service_att_map.insert(
                super::resource_attribute_key(attr_key.to_string()),
                attr_value.clone(),
            );
        }

        assert!(service_att_map.contains_key("service_version"));
        assert_eq!(service_att_map.get("service_version").unwrap(), "1.0.0");
    }

    #[test]
    fn test_resource_attribute_key_preserves_canonical_service_name() {
        let key = super::resource_attribute_key("name".to_string());

        assert_eq!(key, "service_attr_name");
    }

    #[test]
    fn test_span_attribute_key_preserves_resource_service_name() {
        use std::collections::HashMap;

        use config::utils::json;

        let mut service_att_map: HashMap<String, json::Value> = HashMap::new();
        service_att_map.insert(super::SERVICE_NAME.to_string(), json!("serviceA"));

        let key = attr_key("service_name", &service_att_map);

        assert_eq!(key, "attr_service_name");
    }

    #[test]
    fn test_span_attribute_key_preserves_resource_fields_after_normalization() {
        use std::collections::HashMap;

        use config::utils::json;

        let mut service_att_map: HashMap<String, json::Value> = HashMap::new();
        service_att_map.insert("service.version".to_string(), json!("1.0.0"));

        let key = attr_key("service_version", &service_att_map);

        assert_eq!(key, "attr_service_version");
    }

    #[test]
    fn test_span_attribute_key_allows_non_colliding_attributes() {
        let service_att_map = std::collections::HashMap::new();

        let key = attr_key("http.method", &service_att_map);

        assert_eq!(key, "http.method");
    }

    #[test]
    fn test_span_attribute_key_blocks_o2_db_field_spoofing() {
        // A user span attribute must not be able to write the canonical
        // o2_db_* columns — they are DBM aggregation keys (design D1 cond. 1).
        let service_att_map = std::collections::HashMap::new();
        for field in crate::db_monitoring::ALL_DB_FIELDS {
            let dotted = field.replace('_', ".");
            assert_eq!(
                attr_key(&dotted, &service_att_map),
                format!("attr_{dotted}"),
                "dotted form of {field} must be attr_-prefixed"
            );
            assert_eq!(
                attr_key(field, &service_att_map),
                format!("attr_{field}"),
                "literal {field} must be attr_-prefixed"
            );
        }
    }

    #[test]
    fn test_span_attribute_key_blocks_sampling_weight_spoofing() {
        // Only the sampler's tracestate may weight a span; a span attribute of the
        // same name keeps its data under an attr_ key.
        let service_att_map = std::collections::HashMap::new();
        for raw in ["o2_sampling_adjusted_count", "o2.sampling.adjusted.count"] {
            assert_eq!(attr_key(raw, &service_att_map), format!("attr_{raw}"));
        }
    }

    #[test]
    fn test_uds_save_restore_keeps_sampling_weight() {
        use std::collections::HashSet;

        use config::utils::json;

        let mut record_val: json::Map<String, json::Value> = json::Map::new();
        record_val.insert(
            super::sampling::O2_SAMPLING_ADJUSTED_COUNT.to_string(),
            json::json!(10.0),
        );
        let saved = super::save_derived_fields_for_uds(&record_val, &HashSet::new());
        record_val.clear(); // simulate refactor_map stripping it
        super::restore_derived_fields(&mut record_val, saved);
        assert_eq!(
            record_val
                .get(super::sampling::O2_SAMPLING_ADJUSTED_COUNT)
                .and_then(|v| v.as_f64()),
            Some(10.0)
        );
    }

    #[test]
    fn test_span_attribute_key_blocks_cost_status_spoofing() {
        // Only the processor's own marker may reach gen_ai_usage_cost_status; a client's
        // value in any spelling, on any span, keeps its data under an attr_ key.
        let service_att_map = std::collections::HashMap::new();
        for raw in [
            "gen_ai.usage.cost_status",
            "gen_ai_usage_cost_status",
            "Gen_AI.Usage.Cost-Status",
        ] {
            assert_eq!(attr_key(raw, &service_att_map), format!("attr_{raw}"));
        }
    }

    #[test]
    fn test_strip_client_cost_status_on_json_path() {
        use config::utils::json;

        let mut record_val: json::Map<String, json::Value> = json::Map::new();
        record_val.insert(
            config::meta::model_pricing::COST_STATUS_COLUMN.to_string(),
            json::json!("unpriced"),
        );
        record_val.insert("gen_ai_usage_cost".to_string(), json::json!(0.25));

        super::strip_client_supplied_derived_fields(&mut record_val, false);

        assert!(!record_val.contains_key(config::meta::model_pricing::COST_STATUS_COLUMN));
        assert!(record_val.contains_key("gen_ai_usage_cost"));
    }

    #[test]
    fn test_strip_client_supplied_derived_fields_on_json_path() {
        // The JSON ingest path flattens client keys directly — RESERVED_SPAN_FIELDS
        // protects OTLP only. Incoming o2_db_* AND infer_service_* keys must be
        // stripped before (re-)derivation (design D1 cond. 1, same-PR infer fix).
        use config::utils::json;

        let mut record_val: json::Map<String, json::Value> = json::Map::new();
        record_val.insert("span_kind".to_string(), json::json!("3"));
        record_val.insert("db_system".to_string(), json::json!("postgresql"));
        record_val.insert(
            "db_statement".to_string(),
            json::json!("SELECT id FROM users WHERE id = 42"),
        );
        // Spoofed / stale derived identity keys:
        record_val.insert(
            "o2_db_fingerprint".to_string(),
            json::json!("deadbeef00000000"),
        );
        record_val.insert("o2_db_system".to_string(), json::json!("mysql"));
        record_val.insert(
            "o2_db_query_norm".to_string(),
            json::json!("DROP TABLE spoof"),
        );
        record_val.insert("o2_db_batch_multiplier".to_string(), json::json!(999));
        record_val.insert("infer_service_name".to_string(), json::json!("evil-svc"));
        record_val.insert("infer_service_type".to_string(), json::json!("database"));
        record_val.insert("infer_service_system".to_string(), json::json!("spoofql"));
        record_val.insert("infer_peer_key".to_string(), json::json!("evil-peer"));
        record_val.insert("infer_peer_port".to_string(), json::json!(1));
        record_val.insert("infer_peer_ip".to_string(), json::json!("10.0.0.1"));
        record_val.insert("infer_self_key".to_string(), json::json!("evil-self"));
        record_val.insert("infer_self_port".to_string(), json::json!(2));
        record_val.insert("infer_self_ip".to_string(), json::json!("10.0.0.2"));

        super::strip_client_supplied_derived_fields(&mut record_val, false);

        for field in crate::db_monitoring::ALL_DB_FIELDS {
            assert!(
                !record_val.contains_key(field),
                "client-supplied {field} must not survive the JSON path"
            );
        }
        for field in super::inferred::ALL_INFER_FIELDS {
            assert!(
                !record_val.contains_key(field),
                "client-supplied {field} must not survive the JSON path"
            );
        }
        // Ordinary keys are untouched — re-derivation has its raw inputs.
        assert_eq!(
            record_val.get("db_system").and_then(|v| v.as_str()),
            Some("postgresql")
        );
        assert!(record_val.contains_key("db_statement"));
        assert!(record_val.contains_key("span_kind"));
    }

    #[test]
    fn test_strip_prefix_gate_covers_every_derived_field() {
        // the strip's pre-check skips a record with no key under these prefixes
        for field in crate::db_monitoring::ALL_DB_FIELDS {
            assert!(field.starts_with(super::DB_FIELD_PREFIX), "{field}");
        }
        for field in super::inferred::ALL_INFER_FIELDS {
            assert!(field.starts_with(super::INFER_FIELD_PREFIX), "{field}");
        }
    }

    #[test]
    fn test_strip_leaves_a_record_without_derived_keys_untouched() {
        use config::utils::json;

        let mut record_val: json::Map<String, json::Value> = json::Map::new();
        record_val.insert("span_kind".to_string(), json::json!("3"));
        record_val.insert("db_system".to_string(), json::json!("postgresql"));
        record_val.insert("o2_db".to_string(), json::json!("not derived"));
        record_val.insert("infer".to_string(), json::json!("not derived"));
        let before = record_val.clone();
        super::strip_client_supplied_derived_fields(&mut record_val, false);
        assert_eq!(record_val, before);

        record_val.insert("infer_self_ip".to_string(), json::json!("10.0.0.2"));
        super::strip_client_supplied_derived_fields(&mut record_val, false);
        assert_eq!(record_val, before);
    }

    #[test]
    fn test_repack_for_new_uds_keeps_derived_and_agent_columns() {
        use config::utils::json;

        let record = json::json!({
            "trace_id": "5b8efff798038103d269b633813fc60c",
            "o2_db_system": "postgresql",
            "infer_peer_key": "db:5432",
            "gen_ai_agent_name": "planner",
            "junk_attr": "packed",
        });
        let mut json_data = vec![(1, record.as_object().unwrap().clone())];
        let fields = std::collections::HashSet::from(["trace_id".to_string()]);

        super::repack_for_new_uds(&mut json_data, &fields);

        let record = &json_data[0].1;
        for name in [
            "trace_id",
            "o2_db_system",
            "infer_peer_key",
            "gen_ai_agent_name",
        ] {
            assert!(record.contains_key(name), "missing {name}");
        }
        assert!(!record.contains_key("junk_attr"));
    }

    #[test]
    fn test_finalize_keeps_o2_db_fields_under_uds() {
        // A user-defined schema that doesn't list the o2_db_* columns must not
        // strip them — they are DBM aggregation keys (same guarantee
        // restore_canonical_agent_fields provides for gen_ai identity).
        use std::collections::{HashMap, HashSet};

        use config::{meta::gen_ai::GenAiAgentMappingConfig, utils::json};

        let value = json::json!({
            "trace_id": "5b8efff798038103d269b633813fc60c",
            "span_id": "eee19b7ec3c1b174",
            "service_name": "svc",
            "duration": 5,
            "_timestamp": 1722172800000000i64,
            "o2_db_fingerprint": "813e1ea2c1fbf511",
            "o2_db_system": "postgresql",
            "o2_db_query_norm": "SELECT * FROM t WHERE id = ?",
            "o2_db_batch_multiplier": 4,
            "junk_attr": "should be stripped by UDS"
        });
        let mut uds: HashMap<String, Option<HashSet<String>>> = HashMap::new();
        uds.insert(
            "default".to_string(),
            Some(HashSet::from([
                "trace_id".to_string(),
                "span_id".to_string(),
                "service_name".to_string(),
                "duration".to_string(),
                config::TIMESTAMP_COL_NAME.to_string(),
            ])),
        );
        let mut partial = super::ExportTracePartialSuccess::default();
        let mut out: HashMap<String, super::IngestJsonData> = HashMap::new();
        let mut observations: super::AgentObservationBuffer = Default::default();

        let ok = super::finalize_and_buffer_trace_span(
            value,
            "org1",
            &uds,
            "default",
            &GenAiAgentMappingConfig::default(),
            &mut partial,
            &mut out,
            &mut Default::default(),
            &mut observations,
            &mut super::ServiceIdentityCollector::default(),
        );
        assert!(ok);
        let (ts_data, _) = out.get("default").unwrap();
        let record = &ts_data[0].1;
        // UDS did its job on ordinary attributes…
        assert!(!record.contains_key("junk_attr"));
        // …but the DBM identity survives, Int64 included.
        assert_eq!(
            record.get("o2_db_fingerprint").and_then(|v| v.as_str()),
            Some("813e1ea2c1fbf511")
        );
        assert_eq!(
            record.get("o2_db_system").and_then(|v| v.as_str()),
            Some("postgresql")
        );
        assert_eq!(
            record.get("o2_db_query_norm").and_then(|v| v.as_str()),
            Some("SELECT * FROM t WHERE id = ?")
        );
        assert_eq!(
            record
                .get("o2_db_batch_multiplier")
                .and_then(|v| v.as_i64()),
            Some(4)
        );
    }

    #[test]
    fn test_uds_save_restore_helpers_only_cover_unlisted_fields() {
        // When the UDS field list DOES include an o2_db_* column, refactor_map
        // keeps it — the save/restore pair must not duplicate or override it.
        use std::collections::HashSet;

        use config::utils::json;

        let mut record_val: json::Map<String, json::Value> = json::Map::new();
        record_val.insert(
            "o2_db_fingerprint".to_string(),
            json::json!("aaaa000000000000"),
        );
        record_val.insert("o2_db_system".to_string(), json::json!("postgresql"));
        let fields: HashSet<String> = HashSet::from(["o2_db_fingerprint".to_string()]);

        let saved = super::save_derived_fields_for_uds(&record_val, &fields);
        // Listed field is not saved (refactor_map will keep it); unlisted is.
        assert!(saved.iter().all(|(name, _)| *name != "o2_db_fingerprint"));
        assert!(saved.iter().any(|(name, _)| *name == "o2_db_system"));

        record_val.remove("o2_db_system"); // simulate refactor_map stripping it
        super::restore_derived_fields(&mut record_val, saved);
        assert_eq!(
            record_val.get("o2_db_system").and_then(|v| v.as_str()),
            Some("postgresql")
        );
        assert_eq!(
            record_val.get("o2_db_fingerprint").and_then(|v| v.as_str()),
            Some("aaaa000000000000")
        );
    }

    #[test]
    fn test_service_name_collisions_preserve_canonical_service_name() {
        use std::collections::HashMap;

        use common::meta::traces::Span;
        use config::utils::{flatten, json};

        let mut service_att_map: HashMap<String, json::Value> = HashMap::new();
        service_att_map.insert(super::SERVICE_NAME.to_string(), json!("my.service1"));
        service_att_map.insert(
            super::resource_attribute_key("name".to_string()),
            json!("my.service2"),
        );

        let mut span_att_map: HashMap<String, json::Value> = HashMap::new();
        span_att_map.insert(
            attr_key("service_name", &service_att_map),
            json!("my.service3"),
        );

        let local_val = Span {
            trace_id: "5b8efff798038103d269b633813fc60c".to_string(),
            span_id: "eee19b7ec3c1b174".to_string(),
            flags: 1,
            span_status: "Ok".to_string(),
            span_kind: "2".to_string(),
            operation_name: "I'm a server span".to_string(),
            start_time: 1780645897000000001,
            end_time: 1780645909000000001,
            duration: 12_000_000,
            reference: HashMap::new(),
            service_name: "my.service1".to_string(),
            attributes: span_att_map,
            service: service_att_map,
            events: "[]".to_string(),
            links: "[]".to_string(),
        };

        let value = json::to_value(local_val).unwrap();
        let flattened = flatten::flatten(value).unwrap();
        let record = flattened.as_object().unwrap();

        assert_eq!(record.get("service_name").unwrap(), "my.service1");
        assert_eq!(record.get("service_attr_name").unwrap(), "my.service2");
        assert_eq!(record.get("attr_service_name").unwrap(), "my.service3");
    }

    // Test time validation boundary conditions
    #[test]
    fn test_timestamp_boundary_validation() {
        use chrono::{Duration, Utc};

        let now = Utc::now();
        let hours_back = 24;
        let hours_forward = 1;

        let min_ts = (now - Duration::try_hours(hours_back).unwrap()).timestamp_micros();
        let max_ts = (now + Duration::try_hours(hours_forward).unwrap()).timestamp_micros();
        let current_ts = now.timestamp_micros();

        // Test current timestamp (should be valid)
        assert!(current_ts >= min_ts);
        assert!(current_ts <= max_ts);

        // Test timestamp exactly at boundaries
        assert!(min_ts < max_ts);
    }

    #[test]
    fn test_nanosecond_to_microsecond_conversion() {
        let nano_timestamp = 1_640_995_200_123_456_789u64; // nanoseconds
        let micro_timestamp = (nano_timestamp / 1000) as i64; // convert to microseconds

        assert_eq!(micro_timestamp, 1_640_995_200_123_456);

        // Test edge case: exactly divisible by 1000
        let exact_nano = 1_000_000_000u64;
        let exact_micro = (exact_nano / 1000) as i64;
        assert_eq!(exact_micro, 1_000_000);
    }

    #[test]
    fn test_span_duration_edge_cases() {
        let start_time = 1_640_995_200_000_000_000u64;
        assert_eq!(span_duration_micros(start_time, start_time), 0);
        assert_eq!(span_duration_micros(start_time, start_time + 1), 0);
        assert_eq!(span_duration_micros(start_time, start_time + 1000), 1);
    }

    #[test]
    fn test_span_duration_end_before_start_saturates_to_zero() {
        let start_time = 1_640_995_200_000_000_000u64;
        assert_eq!(span_duration_micros(start_time, start_time - 50_000_000), 0);
        assert_eq!(span_duration_micros(start_time, 0), 0);
    }

    // Test span status extraction with attributes
    #[test]
    fn test_status_attribute_extraction() {
        use std::collections::HashMap;

        use config::utils::json;
        use opentelemetry_proto::tonic::trace::v1::{Status, status::StatusCode};

        let mut span_att_map: HashMap<String, json::Value> = HashMap::new();
        let status = Status {
            code: StatusCode::Error as i32,
            message: "Internal server error".to_string(),
        };

        // Simulate the status attribute extraction logic
        span_att_map.insert(super::ATTR_STATUS_CODE.into(), status.code.into());
        span_att_map.insert(
            super::ATTR_STATUS_MESSAGE.into(),
            status.message.clone().into(),
        );

        assert_eq!(
            span_att_map.get(super::ATTR_STATUS_CODE).unwrap(),
            &(StatusCode::Error as i32)
        );
        assert_eq!(
            span_att_map.get(super::ATTR_STATUS_MESSAGE).unwrap(),
            "Internal server error"
        );
    }

    #[test]
    fn test_span_attribute_key_blocks_infer_field_spoofing() {
        // a user span attribute must not be able to write a derived column (design §3)
        let service_att_map = std::collections::HashMap::new();
        for field in super::inferred::ALL_INFER_FIELDS {
            let dotted = field.replace('_', ".");
            assert_eq!(
                attr_key(&dotted, &service_att_map),
                format!("attr_{dotted}"),
                "dotted form of {field} must be attr_-prefixed"
            );
            assert_eq!(
                attr_key(field, &service_att_map),
                format!("attr_{field}"),
                "literal {field} must be attr_-prefixed"
            );
        }
    }

    #[test]
    fn test_finalize_keeps_infer_fields_under_uds() {
        // a UDS list that omits the graph keys must not strip them (design §3)
        use std::collections::{HashMap, HashSet};

        use config::{meta::gen_ai::GenAiAgentMappingConfig, utils::json};

        let value = json::json!({
            "trace_id": "5b8efff798038103d269b633813fc60c",
            "span_id": "eee19b7ec3c1b174",
            "service_name": "svc",
            "duration": 5,
            "_timestamp": 1722172800000000i64,
            "infer_service_name": "orders",
            "infer_peer_key": "orders-db.prod",
            "infer_peer_port": 5432,
            "infer_peer_ip": "10.0.0.8",
            "junk_attr": "should be stripped by UDS"
        });
        let mut uds: HashMap<String, Option<HashSet<String>>> = HashMap::new();
        uds.insert(
            "default".to_string(),
            Some(HashSet::from([
                "trace_id".to_string(),
                "span_id".to_string(),
                "service_name".to_string(),
                "duration".to_string(),
                config::TIMESTAMP_COL_NAME.to_string(),
            ])),
        );
        let mut partial = super::ExportTracePartialSuccess::default();
        let mut out: HashMap<String, super::IngestJsonData> = HashMap::new();
        let mut observations: super::AgentObservationBuffer = Default::default();

        let ok = super::finalize_and_buffer_trace_span(
            value,
            "org1",
            &uds,
            "default",
            &GenAiAgentMappingConfig::default(),
            &mut partial,
            &mut out,
            &mut Default::default(),
            &mut observations,
            &mut super::ServiceIdentityCollector::default(),
        );
        assert!(ok);
        let (ts_data, _) = out.get("default").unwrap();
        let record = &ts_data[0].1;
        assert!(!record.contains_key("junk_attr"));
        assert_eq!(
            record.get("infer_service_name").and_then(|v| v.as_str()),
            Some("orders")
        );
        assert_eq!(
            record.get("infer_peer_key").and_then(|v| v.as_str()),
            Some("orders-db.prod")
        );
        assert_eq!(
            record.get("infer_peer_port").and_then(|v| v.as_i64()),
            Some(5432)
        );
        assert_eq!(
            record.get("infer_peer_ip").and_then(|v| v.as_str()),
            Some("10.0.0.8")
        );
    }

    #[test]
    fn test_uds_save_restore_covers_infer_fields_only_when_unlisted() {
        use std::collections::HashSet;

        use config::utils::json;

        let mut record_val: json::Map<String, json::Value> = json::Map::new();
        record_val.insert("infer_peer_key".to_string(), json::json!("orders-db.prod"));
        record_val.insert("infer_self_key".to_string(), json::json!("cart.svc"));
        let fields: HashSet<String> = HashSet::from(["infer_peer_key".to_string()]);

        let saved = super::save_derived_fields_for_uds(&record_val, &fields);
        assert!(saved.iter().all(|(name, _)| *name != "infer_peer_key"));
        assert!(saved.iter().any(|(name, _)| *name == "infer_self_key"));

        record_val.remove("infer_self_key"); // simulate refactor_map stripping it
        super::restore_derived_fields(&mut record_val, saved);
        assert_eq!(
            record_val.get("infer_self_key").and_then(|v| v.as_str()),
            Some("cart.svc")
        );
        assert_eq!(
            record_val.get("infer_peer_key").and_then(|v| v.as_str()),
            Some("orders-db.prod")
        );
    }

    #[test]
    fn test_normalize_span_kind_on_json_path() {
        // the rollup matches span_kind IN ('2','5'), so a known kind is stored numerically
        use config::utils::json;

        for (input, expected_value, expected_kind) in [
            (json::json!("SPAN_KIND_SERVER"), json::json!("2"), 2),
            (json::json!(2), json::json!("2"), 2),
            (json::json!("2"), json::json!("2"), 2),
            (json::json!("SPAN_KIND_CONSUMER"), json::json!("5"), 5),
            (json::json!("garbage"), json::json!("garbage"), 0),
            // 2^32 + 2 must not narrow into SPAN_KIND_SERVER and overwrite the client's value
            (json::json!(4294967298i64), json::json!(4294967298i64), 0),
            (json::json!(-1), json::json!(-1), -1),
            (json::json!("0"), json::json!("0"), 0),
            (json::json!(9), json::json!(9), 9),
        ] {
            let mut record_val: json::Map<String, json::Value> = json::Map::new();
            record_val.insert("span_kind".to_string(), input.clone());
            let kind = super::normalize_span_kind(&mut record_val);
            assert_eq!(kind, expected_kind, "kind for {input}");
            assert_eq!(record_val.get("span_kind"), Some(&expected_value));
        }

        let mut record_val: json::Map<String, json::Value> = json::Map::new();
        assert_eq!(super::normalize_span_kind(&mut record_val), 0);
        assert!(!record_val.contains_key("span_kind"));
    }

    #[test]
    fn test_graph_attr_span_attribute_wins_over_resource() {
        use std::collections::HashMap;

        use config::utils::json;

        // the span carries the flattened spelling, the resource the dotted one
        for resource_key in ["server.address", "service_server.address"] {
            let span_att_map: HashMap<String, json::Value> =
                HashMap::from([("server_address".to_string(), json::json!("orders.svc"))]);
            let service_att_map: HashMap<String, json::Value> =
                HashMap::from([(resource_key.to_string(), json::json!("gateway.svc"))]);
            let derived: HashMap<&str, json::Value> =
                super::derive_service_graph_fields(3, |key| {
                    super::span_graph_attr(key, &span_att_map, &service_att_map)
                })
                .into_iter()
                .collect();
            assert_eq!(
                derived.get("infer_peer_key"),
                Some(&json::json!("orders.svc")),
                "resource key {resource_key}"
            );
        }

        // the same span, flattened, must derive the same key on the JSON path
        let mut record_val: json::Map<String, json::Value> = json::Map::new();
        record_val.insert("server_address".to_string(), json::json!("orders.svc"));
        record_val.insert(
            "service_server_address".to_string(),
            json::json!("gateway.svc"),
        );
        let derived: HashMap<&str, json::Value> =
            super::derive_service_graph_fields(3, |key| super::record_graph_attr(key, &record_val))
                .into_iter()
                .collect();
        assert_eq!(
            derived.get("infer_peer_key"),
            Some(&json::json!("orders.svc"))
        );
    }

    #[test]
    fn test_derive_service_graph_fields_by_span_kind() {
        use std::collections::HashMap;

        use config::utils::json;

        let attrs: HashMap<String, json::Value> = HashMap::from([
            ("server.address".to_string(), json::json!("orders-db.prod")),
            ("server.port".to_string(), json::json!(5432)),
            ("net.peer.ip".to_string(), json::json!("10.0.0.8")),
            ("service_k8s.pod.ip".to_string(), json::json!("10.42.0.7")),
        ]);
        let probe = |key: &str| {
            attrs
                .get(key)
                .or_else(|| attrs.get(&format!("service_{key}")))
                .and_then(super::attr_string)
        };
        let lookup = |key: &super::inferred::AttrKey| probe(key.dotted).or_else(|| probe(key.flat));

        let client: HashMap<&str, json::Value> = super::derive_service_graph_fields(3, lookup)
            .into_iter()
            .collect();
        assert_eq!(
            client.get("infer_peer_key"),
            Some(&json::json!("orders-db.prod"))
        );
        assert_eq!(client.get("infer_peer_port"), Some(&json::json!(5432)));
        assert_eq!(client.get("infer_peer_ip"), Some(&json::json!("10.0.0.8")));
        assert!(!client.contains_key("infer_self_key"));

        let server: HashMap<&str, json::Value> = super::derive_service_graph_fields(2, lookup)
            .into_iter()
            .collect();
        assert_eq!(
            server.get("infer_self_key"),
            Some(&json::json!("orders-db.prod"))
        );
        assert_eq!(server.get("infer_self_port"), Some(&json::json!(5432)));
        assert_eq!(server.get("infer_self_ip"), Some(&json::json!("10.42.0.7")));
        assert!(!server.contains_key("infer_peer_key"));

        for kind in [0, 1] {
            assert!(super::derive_service_graph_fields(kind, lookup).is_empty());
        }
    }

    #[test]
    fn test_trace_write_error_status() {
        use super::trace_write_error_status;

        let schema = std::io::Error::new(std::io::ErrorKind::InvalidData, "too many columns");
        assert_eq!(
            trace_write_error_status(&schema),
            http::StatusCode::BAD_REQUEST
        );
        let overload = std::io::Error::other(infra::errors::Error::ResourceError(
            "write queue full".to_string(),
        ));
        assert_eq!(
            trace_write_error_status(&overload),
            http::StatusCode::SERVICE_UNAVAILABLE
        );
        let fault = std::io::Error::other(infra::errors::Error::IngestionError(
            "disk failure".to_string(),
        ));
        assert_eq!(
            trace_write_error_status(&fault),
            http::StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    fn string_kv(key: &str, val: &str) -> opentelemetry_proto::tonic::common::v1::KeyValue {
        use opentelemetry_proto::tonic::common::v1::{AnyValue, KeyValue, any_value::Value};
        KeyValue {
            key: key.to_string(),
            value: Some(AnyValue {
                value: Some(Value::StringValue(val.to_string())),
            }),
            ..Default::default()
        }
    }

    fn llm_span_attrs(source: &str) -> Vec<opentelemetry_proto::tonic::common::v1::KeyValue> {
        use super::otel::attributes::{GenAiAttributes, LangfuseAttributes};
        vec![
            string_kv(GenAiAttributes::OPERATION_NAME, "chat"),
            string_kv(LangfuseAttributes::METADATA_SOURCE, source),
        ]
    }

    type ResourceInput<'a> = (
        Option<&'a str>,
        Vec<Vec<opentelemetry_proto::tonic::common::v1::KeyValue>>,
    );

    fn export_request(
        resources: Vec<ResourceInput<'_>>,
    ) -> opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest {
        use opentelemetry_proto::tonic::{
            collector::trace::v1::ExportTraceServiceRequest,
            resource::v1::Resource,
            trace::v1::{ResourceSpans, ScopeSpans, Span},
        };
        let now = chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64;
        let mut next_span_id = 0u8;
        let resource_spans = resources
            .into_iter()
            .map(|(service_name, spans)| {
                let mut attributes = vec![string_kv("host.name", "node-1")];
                if let Some(name) = service_name {
                    attributes.push(string_kv(super::SERVICE_NAME, name));
                }
                let spans = spans
                    .into_iter()
                    .map(|attributes| {
                        next_span_id += 1;
                        Span {
                            trace_id: vec![9; 16],
                            span_id: vec![next_span_id; 8],
                            name: "op".to_string(),
                            start_time_unix_nano: now,
                            end_time_unix_nano: now + 1000,
                            attributes,
                            ..Default::default()
                        }
                    })
                    .collect();
                ResourceSpans {
                    resource: Some(Resource {
                        attributes,
                        ..Default::default()
                    }),
                    scope_spans: vec![ScopeSpans {
                        spans,
                        ..Default::default()
                    }],
                    ..Default::default()
                }
            })
            .collect();
        ExportTraceServiceRequest { resource_spans }
    }

    // cloud builds reject the unknown test org at the trial check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_too_long_stream_key_is_rejected_on_entry() {
        use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;

        let org_id = "test_org_id";
        let long_name = "t".repeat(infra::file_list::STREAM_KEY_MAX_LEN);
        let expected = axum::http::StatusCode::BAD_REQUEST;

        let resp = super::handle_otlp_request(
            org_id,
            ExportTraceServiceRequest::default(),
            config::meta::otlp::OtlpRequestType::HttpProtobuf,
            Some(&long_name),
            ingestion_common::IngestUser::from_user_email("a@a.com"),
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), expected);

        let resp = super::ingest_json(
            org_id,
            bytes::Bytes::from_static(b"[]"),
            config::meta::otlp::OtlpRequestType::HttpJson,
            &long_name,
            ingestion_common::IngestUser::from_user_email("a@a.com"),
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), expected);
    }

    // cloud builds reject the unknown test org at the trial check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_write_skips_only_a_destination_whose_stream_key_is_too_long() {
        use std::collections::{HashMap, HashSet};

        use config::meta::stream::StreamType;
        use opentelemetry_proto::tonic::collector::trace::v1::ExportTracePartialSuccess;

        let org_id = "test_org_id";
        let long_name = "t".repeat(infra::file_list::STREAM_KEY_MAX_LEN);
        let now = config::utils::time::now_micros();
        let span = json!({
            "_timestamp": now,
            "trace_id": "0af7651916cd43dd8448eb211c80319c",
            "span_id": "b7ad6b7169203331",
            "start_time": now * 1000,
            "end_time": now * 1000 + 1000,
        });
        let rows = |n: usize| {
            let row = (now, span.as_object().unwrap().clone());
            (vec![row; n], None)
        };
        let json_data_by_stream = HashMap::from([
            ("test_traces_key_len_ok".to_string(), rows(1)),
            (long_name.clone(), rows(2)),
        ]);
        let mut partial_success = ExportTracePartialSuccess::default();
        super::write_traces_by_stream(
            org_id,
            (now, &std::time::Instant::now()),
            json_data_by_stream,
            &HashSet::from([long_name.clone()]),
            "a@a.com",
            &mut partial_success,
        )
        .await
        .unwrap();

        assert_eq!(partial_success.rejected_spans, 2);
        assert!(
            partial_success
                .error_message
                .starts_with("Stream name too long")
        );
        assert!(infra::schema::exists(org_id, StreamType::Traces, "test_traces_key_len_ok").await);
        assert!(!infra::schema::exists(org_id, StreamType::Traces, &long_name).await);
    }

    async fn stored_llm_flag(org_id: &str, stream: &str) -> Option<bool> {
        let schema =
            infra::schema::get_from_db(org_id, stream, config::meta::stream::StreamType::Traces)
                .await
                .unwrap();
        if schema.fields().is_empty() {
            return None;
        }
        let settings = infra::schema::unwrap_stream_settings(&schema);
        Some(settings.is_some_and(|settings| settings.is_llm_stream))
    }

    /// Sends spans whose `test_attr` is not `http` to `llm_dest` and keeps the rest on `source`.
    fn split_pipeline(
        source: &config::meta::stream::StreamParams,
        llm_dest: &str,
    ) -> config::meta::pipeline::Pipeline {
        let stream_node = |id: &str, name: &str| {
            json!({
                "id": id, "io_type": "default", "position": {"x": 0.0, "y": 0.0},
                "data": {
                    "node_type": "stream", "org_id": source.org_id.as_str(),
                    "stream_name": name, "stream_type": "traces",
                },
            })
        };
        let condition_node = |id: &str, operator: &str| {
            json!({
                "id": id, "io_type": "default", "position": {"x": 0.0, "y": 0.0},
                "data": {
                    "node_type": "condition", "version": 2,
                    "conditions": {
                        "filterType": "group", "logicalOperator": "AND",
                        "conditions": [{
                            "filterType": "condition", "column": "test_attr",
                            "operator": operator, "value": "http", "logicalOperator": "AND",
                        }],
                    },
                },
            })
        };
        let edge = |from: &str, to: &str| json!({"id": format!("e{from}-{to}"), "source": from, "target": to});
        serde_json::from_value(json!({
            "pipeline_id": "llm_split", "version": 1, "enabled": true,
            "org": source.org_id.as_str(), "name": "llm_split", "description": "",
            "source": {
                "source_type": "realtime", "org_id": source.org_id.as_str(),
                "stream_name": source.stream_name.as_str(), "stream_type": "traces",
            },
            "nodes": [
                stream_node("in", source.stream_name.as_str()),
                condition_node("is_http", "="),
                condition_node("is_llm", "!="),
                stream_node("kept", source.stream_name.as_str()),
                stream_node("moved", llm_dest),
            ],
            "edges": [
                edge("in", "is_http"), edge("is_http", "kept"),
                edge("in", "is_llm"), edge("is_llm", "moved"),
            ],
        }))
        .unwrap()
    }

    // regression: one LLM span in the batch marked the source stream wherever that span went
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_llm_mark_goes_to_the_stream_that_stored_the_llm_span() {
        use config::meta::stream::{StreamParams, StreamType};

        use crate::{
            cache::STREAM_EXECUTABLE_PIPELINES, pipeline::batch_execution::ExecutablePipeline,
        };

        infra::db::create_table().await.unwrap();
        let org_id = &format!("test_llm_split_{}", config::utils::rand::random_hex(6));
        let source = StreamParams::new(org_id, "llm_split_source", StreamType::Traces);
        let pipeline = ExecutablePipeline::new(&split_pipeline(&source, "llm_split_dest"))
            .await
            .unwrap();
        STREAM_EXECUTABLE_PIPELINES
            .write()
            .await
            .insert(source.clone(), vec![pipeline]);
        let mut llm = llm_span_attrs("llm-svc");
        llm.push(string_kv("test_attr", "llm"));
        let http = vec![string_kv("test_attr", "http")];
        let resp = super::handle_otlp_request(
            org_id,
            export_request(vec![(Some("svc"), vec![http, llm])]),
            config::meta::otlp::OtlpRequestType::HttpProtobuf,
            Some(source.stream_name.as_str()),
            ingestion_common::IngestUser::from_user_email("a@a.com"),
        )
        .await
        .unwrap();
        STREAM_EXECUTABLE_PIPELINES.write().await.remove(&source);

        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        assert_eq!(
            stored_llm_flag(org_id, "llm_split_source").await,
            Some(false)
        );
        assert_eq!(stored_llm_flag(org_id, "llm_split_dest").await, Some(true));
    }

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_llm_mark_ignores_an_expired_llm_span() {
        infra::db::create_table().await.unwrap();
        let org_id = &format!("test_llm_expired_{}", config::utils::rand::random_hex(6));
        for (stream, expired) in [("llm_expired", true), ("llm_current", false)] {
            let mut request =
                export_request(vec![(Some("svc"), vec![vec![], llm_span_attrs("llm-svc")])]);
            let llm_span = &mut request.resource_spans[0].scope_spans[0].spans[1];
            if expired {
                llm_span.start_time_unix_nano = 1_000_000_000;
                llm_span.end_time_unix_nano = 1_000_001_000;
            }
            let resp = super::handle_otlp_request(
                org_id,
                request,
                config::meta::otlp::OtlpRequestType::HttpProtobuf,
                Some(stream),
                ingestion_common::IngestUser::from_user_email("a@a.com"),
            )
            .await
            .unwrap();
            assert_eq!(resp.status(), axum::http::StatusCode::OK);
            assert_eq!(
                stored_llm_flag(org_id, stream).await,
                Some(!expired),
                "{stream}"
            );
        }
    }

    #[test]
    fn test_llm_span_is_noted_before_the_user_defined_schema_drops_its_columns() {
        use std::collections::{HashMap, HashSet};

        let stream = "s";
        let kept = Some(HashSet::from(["trace_id".to_string()]));
        let mut llm_streams = HashSet::new();
        let mut buffered = HashMap::new();
        assert!(super::finalize_and_buffer_trace_span(
            json!({"_timestamp": 1, "trace_id": "t", "gen_ai.operation.name": "chat"}),
            "o",
            &HashMap::from([(stream.to_string(), kept)]),
            stream,
            &Default::default(),
            &mut Default::default(),
            &mut buffered,
            &mut llm_streams,
            &mut Default::default(),
            &mut super::ServiceIdentityCollector::default(),
        ));
        assert!(
            !buffered[stream].0[0]
                .1
                .contains_key("gen_ai_operation_name")
        );
        assert_eq!(llm_streams, HashSet::from([stream.to_string()]));
    }

    async fn ingest_and_read_service_names(
        stream: &str,
        resources: Vec<ResourceInput<'_>>,
    ) -> Vec<String> {
        let org_id = "test_service_name_scope_org";
        infra::db::create_table().await.unwrap();
        let resp = super::handle_otlp_request(
            org_id,
            export_request(resources),
            config::meta::otlp::OtlpRequestType::HttpProtobuf,
            Some(stream),
            ingestion_common::IngestUser::from_user_email("a@a.com"),
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);

        let (_, batches) = ingester::read_from_memtable(
            org_id,
            config::meta::stream::StreamType::Traces.as_str(),
            stream,
            None,
            &[],
        )
        .await
        .unwrap();
        let mut by_span_id = std::collections::BTreeMap::new();
        for entry in batches.into_iter().flat_map(|(_, entries)| entries) {
            let column = |name: &str| {
                cast(entry.data.column_by_name(name).unwrap(), &DataType::Utf8).unwrap()
            };
            let span_ids = column("span_id");
            let names = column("service_name");
            let span_ids = span_ids.as_any().downcast_ref::<StringArray>().unwrap();
            let names = names.as_any().downcast_ref::<StringArray>().unwrap();
            for row in 0..entry.data.num_rows() {
                by_span_id.insert(
                    span_ids.value(row).to_string(),
                    names.value(row).to_string(),
                );
            }
        }
        by_span_id.into_values().collect()
    }

    // cloud builds reject the unknown test org at the trial check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_handle_otlp_request_resource_without_service_name_gets_stream_fallback() {
        let stream = "test_svc_scope_resource";
        let names = ingest_and_read_service_names(
            stream,
            vec![(Some("svc-a"), vec![vec![]]), (None, vec![vec![], vec![]])],
        )
        .await;
        assert_eq!(names, ["svc-a", stream, stream]);
    }

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_handle_otlp_request_llm_span_service_name_stays_on_its_span() {
        let stream = "test_svc_scope_llm";
        let names = ingest_and_read_service_names(
            stream,
            vec![
                (
                    None,
                    vec![
                        vec![],
                        llm_span_attrs("llm-svc"),
                        vec![],
                        llm_span_attrs("other-svc"),
                    ],
                ),
                (None, vec![vec![]]),
            ],
        )
        .await;
        assert_eq!(names, [stream, "llm-svc", stream, "other-svc", stream]);
    }

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_handle_otlp_request_llm_span_service_name_only_replaces_placeholder() {
        let names = ingest_and_read_service_names(
            "test_svc_scope_placeholder",
            vec![
                (Some("svc-a"), vec![llm_span_attrs("llm-svc")]),
                (
                    Some("unknown_service"),
                    vec![llm_span_attrs("llm-svc"), vec![]],
                ),
            ],
        )
        .await;
        assert_eq!(names, ["svc-a", "llm-svc", "unknown_service"]);
    }

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_handle_otlp_request_llm_processing_sees_span_name_and_error_status() {
        use arrow::array::ArrayRef;
        use opentelemetry_proto::tonic::{
            collector::trace::v1::ExportTraceServiceRequest,
            common::v1::InstrumentationScope,
            resource::v1::Resource,
            trace::v1::{ResourceSpans, ScopeSpans, Span, Status, status::StatusCode},
        };

        let org_id = "test_llm_span_context_org";
        let stream = "test_llm_span_context";
        let now = chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64;
        let call_attrs = || {
            vec![
                string_kv("ai.model.id", "gpt-4o"),
                string_kv(
                    "ai.prompt.messages",
                    r#"[{"role":"user","content":"Say hello to everyone"}]"#,
                ),
            ]
        };
        let span = |id: u8, name: &str, attributes, status| Span {
            trace_id: vec![7; 16],
            span_id: vec![id; 8],
            name: name.to_string(),
            start_time_unix_nano: now,
            end_time_unix_nano: now + 1000,
            attributes,
            status,
            ..Default::default()
        };
        let wrapper = span(
            1,
            "ai.generateText",
            vec![
                string_kv("ai.model.id", "gpt-4o"),
                string_kv("ai.prompt", r#"{"prompt":"Say hello to everyone"}"#),
                string_kv("ai.response.text", "Hello everyone!"),
            ],
            None,
        );
        let failed = span(
            2,
            "ai.generateText.doGenerate",
            call_attrs(),
            Some(Status {
                code: StatusCode::Error as i32,
                message: "upstream 500".to_string(),
            }),
        );
        let succeeded = span(3, "ai.generateText.doGenerate", call_attrs(), None);
        let request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: vec![string_kv(super::SERVICE_NAME, "svc")],
                    ..Default::default()
                }),
                scope_spans: vec![ScopeSpans {
                    scope: Some(InstrumentationScope {
                        name: "ai".to_string(),
                        ..Default::default()
                    }),
                    spans: vec![wrapper, failed, succeeded],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let resp = super::handle_otlp_request(
            org_id,
            request,
            config::meta::otlp::OtlpRequestType::HttpProtobuf,
            Some(stream),
            ingestion_common::IngestUser::from_user_email("a@a.com"),
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);

        let (_, batches) = ingester::read_from_memtable(
            org_id,
            config::meta::stream::StreamType::Traces.as_str(),
            stream,
            None,
            &[],
        )
        .await
        .unwrap();
        // span_id -> (operation, input tokens, response model)
        let mut rows = std::collections::BTreeMap::new();
        for entry in batches.into_iter().flat_map(|(_, entries)| entries) {
            let column = |name: &str| {
                entry
                    .data
                    .column_by_name(name)
                    .map(|c| cast(c, &DataType::Utf8).unwrap())
            };
            let value = |col: &Option<ArrayRef>, row: usize| {
                col.as_ref().and_then(|c| {
                    let c = c.as_any().downcast_ref::<StringArray>().unwrap();
                    (!c.is_null(row)).then(|| c.value(row).to_string())
                })
            };
            let (span_ids, ops, input_tokens, response_models) = (
                column("span_id"),
                column("gen_ai_operation_name"),
                column("gen_ai_usage_input_tokens"),
                column("gen_ai_response_model"),
            );
            for row in 0..entry.data.num_rows() {
                rows.insert(
                    value(&span_ids, row).unwrap(),
                    (
                        value(&ops, row),
                        value(&input_tokens, row)
                            .map(|v| v.parse::<i64>().unwrap())
                            .unwrap_or(0),
                        value(&response_models, row),
                    ),
                );
            }
        }
        let rows: Vec<_> = rows.into_values().collect();
        // The wrapper is recognised by its span name alone and is not estimated.
        assert_eq!(rows[0].0.as_deref(), Some("invoke_workflow"));
        assert_eq!(rows[0].1, 0);
        // The ERROR call without usage gets no estimate and no request-derived response model.
        assert_eq!(rows[1], (Some("chat".to_string()), 0, None));
        // The same call without an error status is estimated.
        assert_eq!(rows[2].0.as_deref(), Some("chat"));
        assert!(rows[2].1 > 0);
        assert_eq!(rows[2].2.as_deref(), Some("gpt-4o"));
    }

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_handle_otlp_request_does_not_process_an_llm_span_it_rejects_for_its_time() {
        use config::meta::stream::StreamType;
        use opentelemetry_proto::tonic::{
            collector::trace::v1::{ExportTraceServiceRequest, ExportTraceServiceResponse},
            trace::v1::{ResourceSpans, ScopeSpans, Span},
        };
        use prost::Message;

        let org_id = "test_rejected_llm_span_org";
        let now = chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64;
        let year = 365 * 24 * 3600 * 1_000_000_000;
        for (stream, llm_start, is_llm) in [
            ("test_llm_span_too_old", now - year, false),
            ("test_llm_span_too_new", now + year, false),
            ("test_llm_span_in_time", now, true),
        ] {
            let span = |id: u8, start, attributes| Span {
                trace_id: vec![7; 16],
                span_id: vec![id; 8],
                name: "s".to_string(),
                start_time_unix_nano: start,
                end_time_unix_nano: start + 1000,
                attributes,
                ..Default::default()
            };
            let request = ExportTraceServiceRequest {
                resource_spans: vec![ResourceSpans {
                    scope_spans: vec![ScopeSpans {
                        spans: vec![
                            span(1, now, vec![]),
                            span(2, llm_start, llm_span_attrs("s")),
                        ],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
            };
            let answer = super::handle_otlp_request(
                org_id,
                request,
                config::meta::otlp::OtlpRequestType::HttpProtobuf,
                Some(stream),
                ingestion_common::IngestUser::from_user_email("a@a.com"),
            )
            .await
            .unwrap();
            assert_eq!(answer.status(), axum::http::StatusCode::OK);
            let body = axum::body::to_bytes(answer.into_body(), usize::MAX)
                .await
                .unwrap();
            let partial = ExportTraceServiceResponse::decode(body)
                .unwrap()
                .partial_success;
            let rejected = partial.map(|p| (p.rejected_spans, p.error_message));
            let reason = "Some spans were rejected due to exceeding the allowed retention period";
            let expected = (!is_llm).then(|| (1, reason.to_string()));
            assert_eq!(rejected, expected, "{stream}");
            // the schema cache is refreshed after the answer, so read the store
            let stored = infra::schema::get_from_db(org_id, stream, StreamType::Traces)
                .await
                .unwrap();
            assert!(!stored.fields().is_empty(), "{stream}");
            let marked = infra::schema::unwrap_stream_settings(&stored)
                .is_some_and(|settings| settings.is_llm_stream);
            assert_eq!(marked, is_llm, "{stream}");
        }
    }

    // cloud builds reject the unknown test org at the trial check before the columns check
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn test_handle_otlp_request_columns_limit_is_rpc_status() {
        use opentelemetry_proto::tonic::{
            collector::trace::v1::ExportTraceServiceRequest,
            common::v1::{AnyValue, KeyValue, any_value::Value},
            trace::v1::{ResourceSpans, ScopeSpans, Span},
        };
        use prost::Message;

        use crate::common::meta::{http::CONTENT_TYPE_PROTO, otlp::GoogleRpcStatus};

        let limit = config::get_config().limit.req_cols_per_record_limit;
        let now = chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64;
        let span = Span {
            trace_id: vec![1; 16],
            span_id: vec![2; 8],
            name: "op".to_string(),
            start_time_unix_nano: now,
            end_time_unix_nano: now + 1000,
            attributes: (0..=limit)
                .map(|i| KeyValue {
                    key: format!("attr_{i}"),
                    value: Some(AnyValue {
                        value: Some(Value::IntValue(i as i64)),
                    }),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        };
        let request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                scope_spans: vec![ScopeSpans {
                    spans: vec![span],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let resp = super::handle_otlp_request(
            "test_org_id",
            request,
            config::meta::otlp::OtlpRequestType::HttpProtobuf,
            Some("test_columns_limit"),
            ingestion_common::IngestUser::from_user_email("a@a.com"),
        )
        .await
        .unwrap();
        let status_code = resp.status();
        let headers = resp.headers().clone();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(status_code, axum::http::StatusCode::BAD_REQUEST);
        assert_eq!(
            headers[axum::http::header::CONTENT_TYPE],
            CONTENT_TYPE_PROTO
        );
        let status = GoogleRpcStatus::decode(body).unwrap();
        assert_eq!(status.code, 3);
        assert!(
            status
                .message
                .starts_with("error while writing trace data: ")
        );
        assert!(
            status
                .message
                .contains(&format!("only {limit} columns accept"))
        );
        assert!(status.message.contains("ZO_COLS_PER_RECORD_LIMIT"));
    }

    type SpanAttrs = Vec<opentelemetry_proto::tonic::common::v1::KeyValue>;

    /// Resources of (attributes, spans), each span (attributes, start offset in µs from now).
    fn identity_request(
        resources: Vec<(SpanAttrs, Vec<(SpanAttrs, u64)>)>,
    ) -> opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest {
        identity_request_at(
            chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64,
            resources,
        )
    }

    fn identity_request_at(
        now: u64,
        resources: Vec<(SpanAttrs, Vec<(SpanAttrs, u64)>)>,
    ) -> opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest {
        use opentelemetry_proto::tonic::{
            collector::trace::v1::ExportTraceServiceRequest,
            resource::v1::Resource,
            trace::v1::{ResourceSpans, ScopeSpans, Span},
        };
        // span ids stay unique across requests, so rows read back never collide
        static NEXT_SPAN_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let resource_spans = resources
            .into_iter()
            .map(|(attributes, spans)| {
                let spans = spans
                    .into_iter()
                    .map(|(attributes, offset_us)| {
                        let span_id =
                            NEXT_SPAN_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        Span {
                            trace_id: vec![7; 16],
                            span_id: span_id.to_be_bytes().to_vec(),
                            name: "op".to_string(),
                            start_time_unix_nano: now - offset_us * 1000,
                            end_time_unix_nano: now - offset_us * 1000 + 1000,
                            attributes,
                            ..Default::default()
                        }
                    })
                    .collect();
                ResourceSpans {
                    resource: Some(Resource {
                        attributes,
                        ..Default::default()
                    }),
                    scope_spans: vec![ScopeSpans {
                        spans,
                        ..Default::default()
                    }],
                    ..Default::default()
                }
            })
            .collect();
        ExportTraceServiceRequest { resource_spans }
    }

    fn kvs(pairs: &[(&str, &str)]) -> SpanAttrs {
        pairs.iter().map(|(k, v)| string_kv(k, v)).collect()
    }

    async fn ingest_identity(
        org_id: &str,
        stream: &str,
        request: opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest,
    ) -> axum::http::StatusCode {
        super::service_identity::enable_for_tests();
        infra::db::create_table().await.unwrap();
        super::handle_otlp_request(
            org_id,
            request,
            config::meta::otlp::OtlpRequestType::HttpProtobuf,
            Some(stream),
            ingestion_common::IngestUser::from_user_email("a@a.com"),
        )
        .await
        .unwrap()
        .status()
    }

    /// Every memtable row of the stream by span id: each column castable to text.
    async fn stored_rows(
        org_id: &str,
        stream: &str,
    ) -> std::collections::BTreeMap<String, HashMap<String, String>> {
        let (_, batches) = ingester::read_from_memtable(
            org_id,
            config::meta::stream::StreamType::Traces.as_str(),
            stream,
            None,
            &[],
        )
        .await
        .unwrap();
        let mut rows = std::collections::BTreeMap::new();
        for entry in batches.into_iter().flat_map(|(_, entries)| entries) {
            let schema = entry.data.schema();
            for row in 0..entry.data.num_rows() {
                let mut values = HashMap::new();
                for (i, field) in schema.fields().iter().enumerate() {
                    let Ok(column) = cast(entry.data.column(i), &DataType::Utf8) else {
                        continue;
                    };
                    let column = column.as_any().downcast_ref::<StringArray>().unwrap();
                    if column.is_valid(row) {
                        values.insert(field.name().clone(), column.value(row).to_string());
                    }
                }
                rows.insert(values["span_id"].clone(), values);
            }
        }
        rows
    }

    #[cfg(feature = "enterprise")]
    fn expected_identity(
        resource: &[(&str, &str)],
        service_name: &str,
    ) -> o2_enterprise::enterprise::service_identity::resolver::ResolvedIdentity {
        let attrs: HashMap<String, String> = resource
            .iter()
            .filter(|(k, _)| *k != super::SERVICE_NAME)
            .map(|(k, v)| (format!("service_{k}"), v.to_string()))
            .collect();
        o2_enterprise::enterprise::service_identity::resolver::resolve_resource(
            |key| attrs.get(key).cloned(),
            |_| None,
            service_name,
            &config::meta::service_identity::OrgIdentity::default(),
            &o2_enterprise::enterprise::service_identity::fields::IdentityFields::from_defaults(),
        )
    }

    #[cfg(feature = "enterprise")]
    fn drained(org_id: &str) -> Vec<config::meta::service_identity::ServiceVersionRecord> {
        o2_enterprise::enterprise::service_identity::registry::drain(org_id)
    }

    #[cfg(feature = "enterprise")]
    fn assert_stamped(
        row: &HashMap<String, String>,
        identity: &o2_enterprise::enterprise::service_identity::resolver::ResolvedIdentity,
    ) {
        use config::meta::service_identity::{
            O2_SERVICE_ENV, O2_SERVICE_VERSION, O2_SERVICE_WHERE,
        };
        assert_eq!(row[O2_SERVICE_WHERE], identity.where_identity.where_key);
        assert_eq!(row[O2_SERVICE_ENV], identity.env.env);
        let version = (!identity.version.version.is_empty()).then_some(&identity.version.version);
        assert_eq!(row.get(O2_SERVICE_VERSION), version);
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn otlp_two_resources_stamp_their_own_identity() {
        let (org, stream) = ("svcid_two_res_org", "svcid_two_res");
        let request = identity_request(vec![
            (kvs(&CHECKOUT), vec![(vec![], 0), (vec![], 1)]),
            (kvs(&CART), vec![(vec![], 2)]),
        ]);
        assert_eq!(
            ingest_identity(org, stream, request).await,
            axum::http::StatusCode::OK
        );
        let rows = stored_rows(org, stream).await;
        assert_eq!(rows.len(), 3);
        let checkout = expected_identity(&CHECKOUT, "checkout");
        let cart = expected_identity(&CART, "cart");
        assert_eq!(checkout.where_identity.where_key, "k8s:prod-eu/shop");
        assert_eq!(cart.where_identity.where_key, "env:staging");
        for row in rows.values() {
            match row["service_name"].as_str() {
                "checkout" => assert_stamped(row, &checkout),
                "cart" => assert_stamped(row, &cart),
                other => panic!("unexpected service {other}"),
            }
        }
        assert!(
            rows.values()
                .filter(|r| r["service_name"] == "cart")
                .all(|r| !r.contains_key(config::meta::service_identity::O2_SERVICE_VERSION)),
            "the first resource's version never leaks into the second"
        );
        drained(org);
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn otlp_image_digest_stamps_its_column_and_splits_the_registry_row() {
        use config::meta::service_identity::{O2_SERVICE_IMAGE, version_key, version_key_for};
        let (org, stream) = ("svcid_image_org", "svcid_image");
        let build = |id: &'static str| {
            [
                ("service.name", "checkout"),
                ("k8s.cluster.name", "prod-eu"),
                ("k8s.namespace.name", "shop"),
                ("service.version", "2.4.0"),
                ("container.image.name", "ghcr.io/acme/checkout"),
                ("container.image.tag", "2.4.0"),
                ("container.image.id", id),
            ]
        };
        let a = build("sha256:3f9c2ab14e0d7c55a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677ab");
        let b = build("sha256:9c1e4b7f00112233445566778899aabbccddeeff00112233445566778899aabb");
        let request = identity_request(vec![
            (kvs(&a), vec![(vec![], 0)]),
            (kvs(&b), vec![(vec![], 1)]),
            (kvs(&CHECKOUT), vec![(vec![], 2)]),
        ]);
        assert_eq!(
            ingest_identity(org, stream, request).await,
            axum::http::StatusCode::OK
        );
        let mut images: Vec<_> = stored_rows(org, stream)
            .await
            .values()
            .map(|row| row.get(O2_SERVICE_IMAGE).cloned())
            .collect();
        images.sort();
        assert_eq!(
            images,
            [
                None,
                Some("3f9c2ab".to_string()),
                Some("9c1e4b7".to_string())
            ]
        );
        let mut records: Vec<_> = drained(org)
            .into_iter()
            .filter(|row| row.version == "2.4.0")
            .map(|row| (row.version_key, row.image, row.image_ref))
            .collect();
        records.sort();
        let place = "k8s:prod-eu/shop";
        let mut expected = vec![
            (
                version_key_for(org, "checkout", place, "2.4.0", Some("3f9c2ab")),
                Some("3f9c2ab".to_string()),
                Some("ghcr.io/acme/checkout:2.4.0".to_string()),
            ),
            (
                version_key_for(org, "checkout", place, "2.4.0", Some("9c1e4b7")),
                Some("9c1e4b7".to_string()),
                Some("ghcr.io/acme/checkout:2.4.0".to_string()),
            ),
        ];
        expected.sort();
        assert_eq!(records, expected);
        assert_ne!(expected[0].0, version_key(org, "checkout", place, "2.4.0"));
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn otlp_span_rejected_for_its_time_adds_no_service_observation() {
        const YEAR_US: u64 = 365 * 24 * 3600 * 1_000_000;
        for (stream, offset_us, late_service) in [
            ("svcid_rejected", YEAR_US, false),
            ("svcid_accepted", 1, true),
        ] {
            let spans = vec![(vec![], 0), (llm_span_attrs("late-svc"), offset_us)];
            let request = identity_request(vec![(vec![], spans)]);
            assert_eq!(
                ingest_identity(stream, stream, request).await,
                axum::http::StatusCode::OK
            );
            let mut services: Vec<_> = drained(stream)
                .into_iter()
                .map(|row| row.service_name)
                .collect();
            services.sort();
            let mut expected = vec![stream.to_string()];
            if late_service {
                expected.insert(0, "late-svc".to_string());
            }
            assert_eq!(services, expected);
        }
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn otlp_llm_span_renamed_service_gets_its_own_identity() {
        let (org, stream) = ("svcid_llm_org", "svcid_llm");
        let resource = [
            ("k8s.cluster.name", "prod-eu"),
            ("k8s.namespace.name", "ml"),
        ];
        let request = identity_request(vec![(
            kvs(&resource),
            vec![(vec![], 0), (llm_span_attrs("llm-svc"), 1)],
        )]);
        assert_eq!(
            ingest_identity(org, stream, request).await,
            axum::http::StatusCode::OK
        );
        let rows = stored_rows(org, stream).await;
        let llm = rows
            .values()
            .find(|r| r["service_name"] == "llm-svc")
            .expect("the LLM span keeps its own name");
        assert_stamped(llm, &expected_identity(&resource, "llm-svc"));
        let plain = rows.values().find(|r| r["service_name"] == stream).unwrap();
        assert_stamped(plain, &expected_identity(&resource, stream));
        let mut services: Vec<String> = drained(org).into_iter().map(|r| r.service_name).collect();
        services.sort();
        assert_eq!(services, vec!["llm-svc".to_string(), stream.to_string()]);
    }

    const CHECKOUT: [(&str, &str); 4] = [
        ("service.name", "checkout"),
        ("k8s.cluster.name", "prod-eu"),
        ("k8s.namespace.name", "shop"),
        ("service.version", "1.4.2"),
    ];
    const CART: [(&str, &str); 2] = [
        ("service.name", "cart"),
        ("deployment.environment.name", "staging"),
    ];

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn otlp_span_attr_o2_service_env_is_renamed() {
        let (org, stream) = ("svcid_rename_org", "svcid_rename");
        let request = identity_request(vec![(
            kvs(&CART),
            vec![(kvs(&[("o2.service.env", "spoofed")]), 0)],
        )]);
        assert_eq!(
            ingest_identity(org, stream, request).await,
            axum::http::StatusCode::OK
        );
        let rows = stored_rows(org, stream).await;
        let row = rows.values().next().unwrap();
        assert_eq!(row["attr_o2_service_env"], "spoofed");
        assert_ne!(
            row.get(config::meta::service_identity::O2_SERVICE_ENV)
                .map(String::as_str),
            Some("spoofed")
        );
        #[cfg(feature = "enterprise")]
        drained(org);
    }

    #[cfg(not(feature = "enterprise"))]
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn oss_build_stamps_nothing() {
        let (org, stream) = ("svcid_oss_org", "svcid_oss");
        let request = identity_request(vec![
            (kvs(&CHECKOUT), vec![(vec![], 0)]),
            (kvs(&CART), vec![(vec![], 1)]),
        ]);
        assert_eq!(
            ingest_identity(org, stream, request).await,
            axum::http::StatusCode::OK
        );
        let rows = stored_rows(org, stream).await;
        assert_eq!(rows.len(), 2);
        for row in rows.values() {
            assert!(
                !row.keys().any(|k| k.starts_with("o2_service_")),
                "OSS writes no o2_service_* column: {row:?}"
            );
        }
    }

    fn client_record() -> serde_json::Map<String, json::Value> {
        json::json!({
            "service_name": "checkout",
            "o2_service_where": "k8s:spoofed/ns",
            "o2_service_env": "spoofed",
            "o2_service_version": "6.6.6",
            "o2_service_image": "0000000",
            "span_kind": "2",
        })
        .as_object()
        .cloned()
        .unwrap()
    }

    #[test]
    fn json_ingest_drops_client_o2_service_keys() {
        let opts = crate::db_monitoring::EnrichOptions::default();
        let mut record = client_record();
        super::enrich_json_record(&mut record, false, &opts, false);
        assert!(!record.keys().any(|k| k.starts_with("o2_service_")));

        let mut kept = client_record();
        super::enrich_json_record(&mut kept, false, &opts, true);
        assert_eq!(kept["o2_service_version"], "6.6.6");
        assert_eq!(kept["o2_service_where"], "k8s:spoofed/ns");
    }

    #[test]
    fn uds_field_list_keeps_stamped_fields() {
        let mut record = client_record();
        record.insert("kept_attr".to_string(), json::json!("x"));
        record.insert("dropped_attr".to_string(), json::json!("y"));
        let fields: HashSet<String> = ["service_name", "kept_attr"]
            .into_iter()
            .map(String::from)
            .collect();
        let saved = super::save_derived_fields_for_uds(&record, &fields);
        let mut record = crate::ingestion::refactor_map(record, &fields);
        super::restore_derived_fields(&mut record, saved);
        for field in super::SERVICE_IDENTITY_FIELDS {
            assert!(record.contains_key(field), "{field} survives the UDS list");
        }
        assert!(!record.contains_key("dropped_attr"));
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn one_observation_per_service_where_version_per_request() {
        let (org, stream) = ("svcid_one_obs_org", "svcid_one_obs");
        let mut v2 = CHECKOUT;
        v2[3] = ("service.version", "1.5.0");
        let request = identity_request(vec![
            (
                kvs(&CHECKOUT),
                vec![(vec![], 40), (vec![], 10), (vec![], 30)],
            ),
            (kvs(&CHECKOUT), vec![(vec![], 50), (vec![], 5)]),
            (kvs(&v2), vec![(vec![], 20)]),
        ]);
        assert_eq!(
            ingest_identity(org, stream, request).await,
            axum::http::StatusCode::OK
        );
        let times: HashMap<String, i64> = stored_rows(org, stream)
            .await
            .into_values()
            .map(|r| {
                (
                    r["o2_service_version"].clone(),
                    r["_timestamp"].parse().unwrap(),
                )
            })
            .fold(HashMap::new(), |mut acc, (v, ts)| {
                acc.entry(format!("{v}/min"))
                    .and_modify(|m: &mut i64| *m = (*m).min(ts))
                    .or_insert(ts);
                acc.entry(format!("{v}/max"))
                    .and_modify(|m: &mut i64| *m = (*m).max(ts))
                    .or_insert(ts);
                acc
            });
        let mut records = drained(org);
        records.sort_by(|a, b| a.version.cmp(&b.version));
        assert_eq!(
            records.len(),
            2,
            "one per (stream, service, where, version)"
        );
        for record in &records {
            assert_eq!(
                record.traces_first_seen,
                Some(times[&format!("{}/min", record.version)])
            );
            assert_eq!(
                record.traces_last_seen,
                Some(times[&format!("{}/max", record.version)])
            );
        }
        assert_eq!(
            records[0].traces_last_seen.unwrap() - records[0].traces_first_seen.unwrap(),
            45
        );
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn rejected_write_queues_nothing() {
        let (org, stream) = ("svcid_rejected_org", "svcid_rejected");
        let limit = config::get_config().limit.req_cols_per_record_limit;
        let wide: SpanAttrs = (0..=limit)
            .map(|i| string_kv(&format!("wide_{i}"), "x"))
            .collect();
        let request = identity_request(vec![(kvs(&CHECKOUT), vec![(wide, 0)])]);
        assert_eq!(
            ingest_identity(org, stream, request).await,
            axum::http::StatusCode::BAD_REQUEST
        );
        assert!(
            !o2_enterprise::enterprise::service_identity::registry::pending_orgs()
                .iter()
                .any(|o| o == org)
        );
        assert!(drained(org).is_empty());
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn flush_from_real_ingest_matches_span_bounds() {
        use config::meta::service_identity::ServiceVersionRecord;
        use infra::table::{
            service_versions::{
                create_tables_for_tests, get_by_keys, sqlite_and_postgres_for_tests,
            },
            service_where_summary,
        };

        let mut v2 = CHECKOUT;
        v2[3] = ("service.version", "1.5.0");
        let now = chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64;
        let first = || {
            identity_request_at(
                now,
                vec![
                    (kvs(&CHECKOUT), vec![(vec![], 90), (vec![], 70)]),
                    (kvs(&CART), vec![(vec![], 60)]),
                ],
            )
        };
        let second = || {
            identity_request_at(
                now,
                vec![
                    (kvs(&CHECKOUT), vec![(vec![], 80), (vec![], 20)]),
                    (kvs(&v2), vec![(vec![], 10)]),
                ],
            )
        };
        let comparable = |mut rows: Vec<ServiceVersionRecord>| {
            rows.sort_by(|a, b| (&a.service_name, &a.version).cmp(&(&b.service_name, &b.version)));
            rows.into_iter()
                .map(|r| {
                    (
                        r.service_name,
                        r.where_key,
                        r.version,
                        r.env,
                        r.traces_last_seen.unwrap() - r.traces_first_seen.unwrap(),
                    )
                })
                .collect::<Vec<_>>()
        };
        for (i, db) in sqlite_and_postgres_for_tests("svcid_flush")
            .await
            .into_iter()
            .enumerate()
        {
            create_tables_for_tests(&db).await.unwrap();
            let mut finals = Vec::new();
            for (order, requests) in [[first(), second()], [second(), first()]]
                .into_iter()
                .enumerate()
            {
                let org = format!("svcid_flush_{i}_{order}");
                let stream = format!("svcid_flush_{i}_{order}");
                for request in requests {
                    assert_eq!(
                        ingest_identity(&org, &stream, request).await,
                        axum::http::StatusCode::OK
                    );
                    crate::db::service_versions::flush_org_with(&db, &org)
                        .await
                        .unwrap();
                }
                let spans = stored_rows(&org, &stream).await;
                let mut keys = Vec::new();
                for record in spans.values() {
                    let version = record.get("o2_service_version").map_or("", String::as_str);
                    keys.push(config::meta::service_identity::version_key(
                        &org,
                        &record["service_name"],
                        &record["o2_service_where"],
                        version,
                    ));
                }
                keys.sort();
                keys.dedup();
                let rows = get_by_keys(&db, &org, &keys).await.unwrap();
                assert_eq!(rows.len(), 3, "checkout 1.4.2, checkout 1.5.0, cart");
                for row in &rows {
                    let times: Vec<i64> = spans
                        .values()
                        .filter(|s| {
                            s["service_name"] == row.service_name
                                && s.get("o2_service_version").map_or("", String::as_str)
                                    == row.version
                        })
                        .map(|s| s["_timestamp"].parse().unwrap())
                        .collect();
                    assert_eq!(row.traces_first_seen, times.iter().min().copied());
                    assert_eq!(row.traces_last_seen, times.iter().max().copied());
                    assert_eq!(row.first_seen, row.traces_first_seen.unwrap());
                }
                let summaries = service_where_summary::list_by_org(&db, &org).await.unwrap();
                assert_eq!(
                    summaries.len(),
                    2,
                    "one summary row per (service, where, stream)"
                );
                assert!(
                    summaries
                        .iter()
                        .any(|s| s.service_name == "checkout" && s.newest_version == "1.5.0")
                );
                finals.push(comparable(rows));
            }
            assert_eq!(finals[0], finals[1], "flush order does not change the rows");
        }
    }
}
