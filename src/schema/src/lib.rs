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
    collections::HashMap,
    sync::{Arc, atomic::Ordering},
};

use anyhow::Result;
use arrow_schema::{Field, Schema};
use common::meta::{authz::Authz, stream::SchemaEvolution};
use config::{
    ALL_VALUES_COL_NAME, ID_COL_NAME, O2_INGEST_TS_COL_NAME, ORIGINAL_DATA_COL_NAME,
    TIMESTAMP_COL_NAME,
    cluster::LOCAL_NODE_ID,
    get_config,
    ider::SnowflakeIdGenerator,
    is_uds_internal_column,
    meta::{
        promql::{
            BUCKET_LABEL, EXEMPLARS_LABEL, HASH_LABEL, METADATA_LABEL, NAME_LABEL, QUANTILE_LABEL,
            VALUE_LABEL,
        },
        service_identity::SERVICE_IDENTITY_FIELDS,
        stream::{StreamSettings, StreamType},
        traces::{ALL_INFER_FIELDS, GEN_AI_UDS_KEEP_FIELDS},
    },
    metrics,
    utils::{
        json,
        schema::{infer_json_schema_from_map, schema_eq},
        schema_ext::SchemaExt,
        time::now_micros,
    },
};
#[cfg(feature = "enterprise")]
use config::{META_ORG_ID, meta::self_reporting::usage::USAGE_STREAM};
use hashbrown::HashSet;
use infra::schema::{
    STREAM_RECORD_ID_GENERATOR, STREAM_SCHEMAS_LATEST, SchemaCache, get_stream_setting_fts_fields,
    get_stream_setting_index_fields, unwrap_stream_settings,
};
use ingestion_common::StreamSchemaChk;
use serde_json::{Map, Value};

mod watcher;

pub use watcher::{
    OrganizationProvisioner, SchemaWatcher, StreamDeleteHook, create_watcher,
    set_organization_provisioner, set_stream_delete_hook,
};

tokio::task_local! {
    static REPLACING_CONTENT: ();
}

const SCHEMA_CONFORMANCE_FAILED: &str = "schema_conformance_failed";
const STREAM_NAME_TOO_LONG: &str = "stream_name_too_long";
/// Shared by both ingestion-window discard messages and the test for them.
const WINDOW_DISCARD_MARKER: &str = " data can be ingested. Data discarded.";
#[cfg(feature = "enterprise")]
const INGESTION_ACTOR: &str = "ingestion";

/// True when this error is an ingestion-window POLICY drop rather than a record
/// that could not be prepared.
///
/// The window drops by design on every route, so a caller must be able to keep
/// reporting success for the rest of the batch instead of failing all of it.
pub fn is_window_discard_error(e: &anyhow::Error) -> bool {
    e.to_string().contains(WINDOW_DISCARD_MARKER)
}

pub fn get_upto_discard_error() -> anyhow::Error {
    anyhow::anyhow!(
        "Too old data, only last {} hours data can be ingested. Data discarded. You can adjust ingestion max time by setting the environment variable ZO_INGEST_ALLOWED_UPTO=<max_hours>",
        get_config().limit.ingest_allowed_upto
    )
}

pub fn get_future_discard_error() -> anyhow::Error {
    anyhow::anyhow!(
        "Too far data, only future {} hours data can be ingested. Data discarded. You can adjust ingestion max time by setting the environment variable ZO_INGEST_ALLOWED_IN_FUTURE=<max_hours>",
        get_config().limit.ingest_allowed_in_future
    )
}

pub fn get_request_columns_limit_error(stream_name: &str, num_fields: usize) -> anyhow::Error {
    infra::errors::Error::ColumnsLimitExceeded(format!(
        "Got {num_fields} columns for stream {stream_name}, only {} columns accept. Data discarded. You can adjust ingestion columns limit by setting the environment variable ZO_COLS_PER_RECORD_LIMIT=<max_columns>",
        get_config().limit.req_cols_per_record_limit
    ))
    .into()
}

/// The `ZO_COLS_PER_RECORD_LIMIT` rule, with the ingest-error counter the rejection is counted by.
pub fn check_request_columns_limit(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    num_fields: usize,
) -> Result<(), anyhow::Error> {
    if num_fields <= get_config().limit.req_cols_per_record_limit {
        return Ok(());
    }
    metrics::INGEST_ERRORS
        .with_label_values(&[
            org_id,
            stream_type.as_str(),
            stream_name,
            SCHEMA_CONFORMANCE_FAILED,
        ])
        .inc();
    Err(get_request_columns_limit_error(
        &format!("{org_id}/{stream_type}/{stream_name}"),
        num_fields,
    ))
}

#[derive(Debug)]
pub enum StreamSettingsError {
    StreamDeleting(String),
    BadRequest(String),
    NotFound(String),
}

impl std::fmt::Display for StreamSettingsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::StreamDeleting(message) | Self::BadRequest(message) | Self::NotFound(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for StreamSettingsError {}

pub struct SavedStreamSettings {
    pub settings: StreamSettings,
    pub previous_settings: Option<StreamSettings>,
}

/// Rejects a stream whose file_list key or org cannot be stored, counting it as an ingest error.
pub fn check_stream_key_len(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> Result<()> {
    let Some(violation) = infra::file_list::stream_key_violation(org_id, stream_type, stream_name)
    else {
        return Ok(());
    };
    metrics::INGEST_ERRORS
        .with_label_values(&[
            org_id,
            stream_type.as_str(),
            stream_name,
            STREAM_NAME_TOO_LONG,
        ])
        .inc();
    Err(anyhow::anyhow!("{violation}. Data discarded."))
}

/// Validate, normalize, and persist stream settings stored in schema metadata.
///
/// This is the canonical settings write path outside schema auto-evolution, which persists through
/// `save_stream_settings_with_schema` and publishes to the caches itself. On success it also
/// refreshes this node's latest-schema and settings caches, so callers need not publish the
/// returned settings themselves.
pub async fn save_stream_settings(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    mut settings: StreamSettings,
) -> std::result::Result<SavedStreamSettings, StreamSettingsError> {
    validate_stream_settings(org_id, stream_name, stream_type, &mut settings)?;
    // The cache lags a merge made just before this save, which would drop the new field from UDS.
    let schema = infra::schema::get_from_db(org_id, stream_name, stream_type)
        .await
        .map_err(|_| StreamSettingsError::NotFound("stream not found".to_string()))?;
    let saved =
        persist_stream_settings(org_id, stream_name, stream_type, &schema, settings).await?;
    refresh_local_stream_cache(org_id, stream_name, stream_type).await;
    Ok(saved)
}

/// Reload this node's latest-schema and settings caches for a stream from the DB after a settings
/// write. The schema versions cache (`STREAM_SCHEMAS`) is left to the watcher.
///
/// The schema watcher refreshes these caches too, but asynchronously, so without this a read on
/// this node right after the write can still be served the previous settings, and a following
/// settings update would start from them. Reading back from the DB, rather than caching the
/// settings just written, picks up whatever a concurrent writer committed before the read. As with
/// the unconditional cache insert in `handle_diff_schema`, the read and the insert are not atomic:
/// a write or delete that commits in between, and that the watcher has already applied, can be
/// overwritten here until the stream's next write. Other nodes catch up only through the watcher.
pub async fn refresh_local_stream_cache(org_id: &str, stream_name: &str, stream_type: StreamType) {
    let schema = match infra::schema::get_from_db(org_id, stream_name, stream_type).await {
        Ok(schema) => schema,
        Err(e) => {
            log::warn!(
                "refresh stream cache after settings write [{org_id}/{stream_type}/{stream_name}]: {e}"
            );
            return;
        }
    };
    if schema.fields().is_empty() && schema.metadata().is_empty() {
        return;
    }
    let cache_key = format!("{org_id}/{stream_type}/{stream_name}");
    let settings = unwrap_stream_settings(&schema).unwrap_or_default();
    if settings.store_original_data
        && let dashmap::Entry::Vacant(entry) = STREAM_RECORD_ID_GENERATOR.entry(cache_key.clone())
    {
        entry.insert(SnowflakeIdGenerator::new(
            LOCAL_NODE_ID.load(Ordering::Relaxed),
        ));
    }
    let mut w = STREAM_SCHEMAS_LATEST.write().await;
    infra::schema::insert_latest(&mut w, cache_key.clone(), SchemaCache::new(schema));
    drop(w);
    infra::schema::put_stream_settings(cache_key, Arc::new(settings)).await;
}

async fn save_stream_settings_with_schema(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    schema: &Schema,
    mut settings: StreamSettings,
) -> std::result::Result<SavedStreamSettings, StreamSettingsError> {
    validate_stream_settings(org_id, stream_name, stream_type, &mut settings)?;
    persist_stream_settings(org_id, stream_name, stream_type, schema, settings).await
}

/// Settings-level validation that does not need the stored schema. Runs before the schema fetch
/// so invalid settings are rejected as bad-request even when the stream doesn't exist.
fn validate_stream_settings(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    settings: &mut StreamSettings,
) -> std::result::Result<(), StreamSettingsError> {
    if db::compact::retention::is_deleting_stream(org_id, stream_type, stream_name, None) {
        return Err(StreamSettingsError::StreamDeleting(format!(
            "stream [{stream_name}] is being deleted"
        )));
    }

    if !stream_type.support_uds() && !settings.defined_schema_fields.is_empty() {
        return Err(StreamSettingsError::BadRequest(format!(
            "stream type [{stream_type}] don't support user defined schema"
        )));
    }

    if settings.data_retention > 0
        && settings.data_retention < 30
        && settings.storage_type.is_compliance()
    {
        return Err(StreamSettingsError::BadRequest(
            "data_retention must be at least 30 days when storage_type is compliance".to_string(),
        ));
    }

    let default_days = get_config().compact.data_retention.for_type(stream_type);
    if config::meta::telemetry_advisor::retention_too_short(
        stream_name,
        settings.data_retention,
        default_days,
    ) {
        return Err(StreamSettingsError::BadRequest(format!(
            "data_retention of {stream_name} must be at least {} days, the longest Telemetry Advisor window plus a margin",
            config::meta::telemetry_advisor::RETENTION_DAYS
        )));
    }

    #[cfg(feature = "enterprise")]
    if org_id == META_ORG_ID && stream_name == USAGE_STREAM && settings.data_retention < 32 {
        settings.data_retention = 0;
    }

    Ok(())
}

async fn persist_stream_settings(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    schema: &Schema,
    mut settings: StreamSettings,
) -> std::result::Result<SavedStreamSettings, StreamSettingsError> {
    let cfg = get_config();
    let schema_fields = schema
        .fields()
        .iter()
        .map(|field| field.name())
        .collect::<HashSet<_>>();
    let previous_settings = unwrap_stream_settings(schema);

    normalize_stream_settings(&mut settings);

    let required_fields = required_uds_fields(stream_type);
    if !settings.defined_schema_fields.is_empty() {
        settings.defined_schema_fields = uds_fields_to_save(stream_type, &settings, &schema_fields);
    }

    // required columns are product-mandated, so they never occupy user field slots
    let uds_user_fields = settings
        .defined_schema_fields
        .iter()
        .filter(|field| !is_uds_internal_column(field) && !required_fields.contains(*field))
        .count();
    if uds_user_fields > cfg.limit.user_defined_schema_max_fields {
        return Err(StreamSettingsError::BadRequest(format!(
            "user defined schema fields count exceeds the limit: {}",
            cfg.limit.user_defined_schema_max_fields
        )));
    }

    let fts_set = settings
        .full_text_search_keys
        .iter()
        .cloned()
        .collect::<HashSet<_>>();
    let index_set = settings
        .index_fields
        .iter()
        .cloned()
        .collect::<HashSet<_>>();
    let bloom_set = settings
        .bloom_filter_fields
        .iter()
        .cloned()
        .collect::<HashSet<_>>();
    let pk_set = settings
        .partition_keys
        .iter()
        .map(|partition| partition.field.clone())
        .collect::<HashSet<_>>();

    refuse_reserved_fields(&settings)?;

    if let Some(name) = fts_set.intersection(&index_set).next() {
        return Err(StreamSettingsError::BadRequest(format!(
            "field [{name}] cannot be both full text search and secondary index — choose one"
        )));
    }
    if let Some(name) = fts_set.intersection(&bloom_set).next() {
        return Err(StreamSettingsError::BadRequest(format!(
            "field [{name}] cannot be both full text search and bloom filter"
        )));
    }
    if let Some(name) = bloom_set.difference(&index_set).next() {
        return Err(StreamSettingsError::BadRequest(format!(
            "bloom filter field [{name}] must also be a secondary index field"
        )));
    }
    if let Some(name) = pk_set.intersection(&fts_set).next() {
        return Err(StreamSettingsError::BadRequest(format!(
            "partition key [{name}] cannot also be a full text search field"
        )));
    }
    if let Some(name) = pk_set.intersection(&index_set).next() {
        return Err(StreamSettingsError::BadRequest(format!(
            "partition key [{name}] cannot also be a secondary index field"
        )));
    }
    if let Some(name) = pk_set.intersection(&bloom_set).next() {
        return Err(StreamSettingsError::BadRequest(format!(
            "partition key [{name}] cannot also be a bloom filter field"
        )));
    }

    let mut old_partition_keys = previous_settings
        .as_ref()
        .map(|previous| previous.partition_keys.clone())
        .unwrap_or_default();
    for partition in &mut old_partition_keys {
        partition.disabled = true;
    }
    for partition in &settings.partition_keys {
        if let Some(old_partition) = old_partition_keys
            .iter_mut()
            .find(|old| old.field == partition.field)
        {
            if old_partition.types != partition.types {
                return Err(StreamSettingsError::BadRequest(format!(
                    "field [{}] partition types can't be changed",
                    partition.field
                )));
            }
            old_partition.disabled = partition.disabled;
        } else {
            old_partition_keys.push(partition.clone());
        }
    }
    settings.partition_keys = old_partition_keys;

    validate_extended_retention_days(&settings.extended_retention_days)?;

    let mut metadata = schema.metadata.clone();
    metadata.insert("settings".to_string(), json::to_string(&settings).unwrap());
    if !metadata.contains_key("created_at") {
        metadata.insert("created_at".to_string(), now_micros().to_string());
    }
    db::schema::update_setting(org_id, stream_name, stream_type, metadata)
        .await
        .unwrap();

    Ok(SavedStreamSettings {
        settings,
        previous_settings,
    })
}

/// The UDS a save stores: the saved fields, required columns and enabled partition keys in schema.
fn uds_fields_to_save(
    stream_type: StreamType,
    settings: &StreamSettings,
    schema_fields: &HashSet<&String>,
) -> Vec<String> {
    let mut fields = effective_uds_fields(stream_type, &settings.defined_schema_fields);
    fields.extend(enabled_partition_fields(settings).cloned());
    let mut fields = fields
        .into_iter()
        .filter(|field| schema_fields.contains(field))
        .collect::<Vec<_>>();
    fields.sort_unstable();
    fields
}

/// `None` when user-defined schema stays as it was: under the limit, already on, or not saved.
async fn auto_enable_uds(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    schema: &Schema,
    settings: &StreamSettings,
    current: Option<&Schema>,
    limit: usize,
) -> Option<StreamSettings> {
    if limit == 0
        || !stream_type.support_uds()
        || !settings.defined_schema_fields.is_empty()
        || schema.fields().len() <= limit
    {
        return None;
    }
    let mut candidate = settings.clone();
    candidate.defined_schema_fields =
        auto_uds_fields(stream_type, settings, schema, current, limit)
            .into_iter()
            .collect();
    match save_stream_settings_with_schema(org_id, stream_name, stream_type, schema, candidate)
        .await
    {
        Ok(saved) => {
            // The server switches it on past the limit, so the ingesting caller is not its actor.
            #[cfg(feature = "enterprise")]
            record_as_ingestion(audit::Change {
                reason: Some(format!(
                    "user-defined schema switched on: {} fields > {limit}",
                    schema.fields().len()
                )),
                ..audit::Change::new(
                    org_id,
                    config::meta::audit::ObjectType::StreamSettings,
                    &format!("{stream_type}/{stream_name}"),
                    config::meta::audit::ChangeAction::Update,
                )
            });
            Some(saved.settings)
        }
        Err(e) => {
            log::warn!("skip auto UDS settings [{org_id}/{stream_type}/{stream_name}]: {e}");
            None
        }
    }
}

fn auto_uds_fields(
    stream_type: StreamType,
    settings: &StreamSettings,
    final_schema: &Schema,
    current_schema: Option<&Schema>,
    limit: usize,
) -> HashSet<String> {
    let mut uds_fields = HashSet::with_capacity(limit);

    let mut keep_fields = required_uds_fields(stream_type);
    keep_fields.extend(get_stream_setting_fts_fields(&Some(settings)));
    keep_fields.extend(get_stream_setting_index_fields(
        &Some(settings),
        stream_type,
    ));
    keep_fields.extend(enabled_partition_fields(settings).cloned());
    for field in keep_fields {
        if !is_uds_internal_column(&field) && final_schema.field_with_name(&field).is_ok() {
            uds_fields.insert(field);
        }
    }

    if let Some(schema) = current_schema {
        fill_uds_fields(&mut uds_fields, schema, limit);
    }
    fill_uds_fields(&mut uds_fields, final_schema, limit);
    uds_fields
}

fn fill_uds_fields(uds_fields: &mut HashSet<String>, schema: &Schema, limit: usize) {
    for field in schema.fields() {
        if uds_fields.len() >= limit {
            break;
        }
        let field = field.name();
        if !is_uds_internal_column(field) {
            uds_fields.insert(field.to_string());
        }
    }
}

/// A partition key outside the UDS is packed into `_all`, so its rows would partition as null.
fn enabled_partition_fields(settings: &StreamSettings) -> impl Iterator<Item = &String> {
    settings
        .partition_keys
        .iter()
        .filter(|partition| !partition.disabled)
        .map(|partition| &partition.field)
}

/// Make stream settings internally consistent before validation and persistence.
fn normalize_stream_settings(settings: &mut StreamSettings) {
    dedup_preserve_order(&mut settings.full_text_search_keys);
    dedup_preserve_order(&mut settings.index_fields);
    dedup_preserve_order(&mut settings.bloom_filter_fields);
    dedup_preserve_order(&mut settings.defined_schema_fields);

    let mut seen = HashSet::new();
    settings
        .partition_keys
        .retain(|partition| seen.insert(partition.field.clone()));
    seen.clear();
    settings
        .distinct_value_fields
        .retain(|field| seen.insert(field.name.clone()));
    seen.clear();
    let mut seen_ranges = HashSet::new();
    settings
        .extended_retention_days
        .retain(|range| seen_ranges.insert((range.start, range.end)));
    seen.clear();
    settings
        .cross_links
        .retain(|link| seen.insert(link.to_string()));

    let missing_index = settings
        .bloom_filter_fields
        .iter()
        .filter(|field| !settings.index_fields.contains(field))
        .cloned()
        .collect::<Vec<_>>();
    if !missing_index.is_empty() {
        let now = now_micros();
        for field in &missing_index {
            settings.index_fields_updated_at.insert(field.clone(), now);
        }
        settings.index_fields.extend(missing_index);
    }

    if !settings.index_fields_updated_at.is_empty() {
        let indexed = get_stream_setting_fts_fields(&Some(&*settings))
            .into_iter()
            .chain(settings.index_fields.iter().cloned())
            .collect::<HashSet<_>>();
        settings
            .index_fields_updated_at
            .retain(|field, _| indexed.contains(field));
    }
}

fn validate_extended_retention_days(
    ranges: &[config::meta::stream::TimeRange],
) -> std::result::Result<(), StreamSettingsError> {
    for range in ranges {
        if range.start.checked_mul(1000).is_none() || range.end.checked_mul(1000).is_none() {
            return Err(StreamSettingsError::BadRequest(
                "extended retention time range is out of range".to_string(),
            ));
        }
        if range.start > range.end {
            return Err(StreamSettingsError::BadRequest(
                "start day should be less than end day".to_string(),
            ));
        }
    }
    Ok(())
}

fn refuse_reserved_fields(
    settings: &StreamSettings,
) -> std::result::Result<(), StreamSettingsError> {
    let cfg = get_config();
    let reserved_fields = [
        TIMESTAMP_COL_NAME,
        cfg.common.column_all.as_str(),
        ALL_VALUES_COL_NAME,
        ORIGINAL_DATA_COL_NAME,
    ];
    for reserved in reserved_fields {
        let lists = |fields: &[String]| fields.iter().any(|field| field == reserved);
        let usage = if lists(&settings.index_fields) {
            "be used for secondary index"
        } else if lists(&settings.bloom_filter_fields) {
            "be used for bloom filter"
        } else if settings.partition_keys.iter().any(|p| p.field == reserved) {
            "be used as partition key"
        } else if lists(&settings.full_text_search_keys) {
            // `_all_values` is searched through `index_all_values` alone, and `_original` never is.
            "be used for full text search"
        } else {
            continue;
        };
        return Err(StreamSettingsError::BadRequest(format!(
            "field [{reserved}] is reserved and cannot {usage}"
        )));
    }
    Ok(())
}

fn dedup_preserve_order(values: &mut Vec<String>) {
    let mut seen = HashSet::new();
    values.retain(|value| seen.insert(value.clone()));
}

/// The change row of an ingestion merge that created a stream or retyped one of its fields.
#[cfg(feature = "enterprise")]
fn record_schema_change(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    change: infra::schema::MergeChange,
    delta: &[Field],
    before: Option<&Schema>,
) {
    use config::meta::audit::{ChangeAction, ObjectType};
    use infra::schema::MergeChange;

    // A replace re-creates the schema it deleted to drop the old rows; the stream did not change.
    if REPLACING_CONTENT.try_with(|_| ()).is_ok() {
        return;
    }
    let (action, reason) = match change {
        MergeChange::Unchanged => return,
        MergeChange::Created => (ChangeAction::Create, "created by ingestion".to_string()),
        // Routine ingestion adds fields all the time; only a retyped field is a change.
        MergeChange::Updated => match schema_change_reason(before, delta) {
            Some(reason) => (ChangeAction::Update, reason),
            None => return,
        },
    };
    record_as_ingestion(audit::Change {
        reason: Some(reason),
        ..audit::Change::new(
            org_id,
            ObjectType::Stream,
            &format!("{stream_type}/{stream_name}"),
            action,
        )
    });
}

/// Keeps the scope's trace as `caused_by`; a replay scope still records nothing.
#[cfg(feature = "enterprise")]
fn record_as_ingestion(change: audit::Change<'_>) {
    use config::meta::audit::{AUDIT_CTX, AuditCtx, audit_ctx};

    let trace_id = match audit_ctx::current() {
        Some(ctx) if ctx.replay => return audit::record_change(change),
        ctx => ctx.map(|ctx| ctx.trace_id).unwrap_or_default(),
    };
    AUDIT_CTX.sync_scope(
        std::cell::RefCell::new(AuditCtx::job(INGESTION_ACTOR, trace_id)),
        || audit::record_change(change),
    );
}

/// "N type changes (x: Utf8→Int64, ...)" naming at most five; None when no field changed type.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn schema_change_reason(before: Option<&Schema>, delta: &[Field]) -> Option<String> {
    const NAMED: usize = 5;
    // A `zo_cast` field keeps its stored type; only the incoming values are cast.
    let retyped: Vec<String> = delta
        .iter()
        .filter(|f| !f.metadata().contains_key("zo_cast"))
        .map(
            |f| match before.and_then(|b| b.field_with_name(f.name()).ok()) {
                Some(old) => format!("{}: {}→{}", f.name(), old.data_type(), f.data_type()),
                None => format!("{}: →{}", f.name(), f.data_type()),
            },
        )
        .collect();
    if retyped.is_empty() {
        return None;
    }
    let more = if retyped.len() > NAMED { ", ..." } else { "" };
    let named = retyped[..retyped.len().min(NAMED)].join(", ");
    Some(format!("{} type changes ({named}{more})", retyped.len()))
}

/// Runs `fut` as an upload replacing a stream's existing content, which records no change row.
pub async fn replacing_content<F: std::future::Future>(fut: F) -> F::Output {
    REPLACING_CONTENT.scope((), fut).await
}

pub async fn check_for_schema(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    stream_schema_map: &mut HashMap<String, SchemaCache>,
    record_vals: Vec<&Map<String, Value>>,
    record_ts: i64,
    is_derived: bool,
) -> Result<(SchemaEvolution, Option<Schema>)> {
    if !stream_schema_map.contains_key(stream_name) {
        let schema = infra::schema::get_cache(org_id, stream_name, stream_type).await?;
        stream_schema_map.insert(stream_name.to_string(), schema);
    }
    let schema = stream_schema_map.get(stream_name).unwrap();

    // get infer schema
    let value_iter = record_vals.into_iter();
    let inferred_schema = infer_json_schema_from_map(stream_name, stream_type, value_iter)?;

    // fast path
    if schema_eq(schema.schema(), &inferred_schema) {
        return Ok((
            SchemaEvolution {
                is_schema_changed: false,
                types_delta: None,
            },
            None,
        ));
    }

    check_request_columns_limit(
        org_id,
        stream_type,
        stream_name,
        inferred_schema.fields.len(),
    )?;

    let is_new = schema.schema().fields().is_empty();
    if !is_new {
        let (is_schema_changed, field_datatype_delta) =
            get_schema_changes(stream_type, schema, &inferred_schema);
        if !is_schema_changed {
            // check defined_schema_fields
            let stream_setting = unwrap_stream_settings(schema.schema());
            let (defined_schema_fields, need_original, index_all_values) = match stream_setting {
                Some(s) => (
                    s.defined_schema_fields,
                    s.store_original_data,
                    s.index_all_values,
                ),
                None => (Vec::new(), false, false),
            };
            if !defined_schema_fields.is_empty() {
                let schema = generate_schema_for_defined_schema_fields(
                    stream_type,
                    schema,
                    &defined_schema_fields,
                    need_original,
                    index_all_values,
                );
                stream_schema_map.insert(stream_name.to_string(), schema);
            }
            return Ok((
                SchemaEvolution {
                    is_schema_changed: false,
                    types_delta: Some(field_datatype_delta),
                },
                Some(inferred_schema),
            ));
        }
    }

    // slow path
    let ret = handle_diff_schema(
        org_id,
        stream_name,
        stream_type,
        is_new,
        &inferred_schema,
        record_ts,
        stream_schema_map,
        is_derived,
    )
    .await?
    .unwrap_or(SchemaEvolution {
        is_schema_changed: false,
        types_delta: None,
    });

    Ok((ret, Some(inferred_schema)))
}

// handle_diff_schema is a slow path, it acquires a lock to update schema
// steps:
// 1. get schema from db, if schema is empty, set schema and return
// 2. get schema from db for update,
// 3. if db_schema is identical to inferred_schema, return (means another thread has updated schema)
// 4. if db_schema is not identical to inferred_schema, merge schema and update db
#[allow(clippy::too_many_arguments)]
pub async fn handle_diff_schema(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    is_new: bool,
    inferred_schema: &Schema,
    record_ts: i64,
    stream_schema_map: &mut HashMap<String, SchemaCache>,
    is_derived: bool,
) -> Result<Option<SchemaEvolution>> {
    let start = std::time::Instant::now();
    let cfg = get_config();

    log::debug!(
        "handle_diff_schema start for [{org_id}/{stream_type}/{stream_name}] start_dt: {record_ts}"
    );

    // acquire a local_lock to ensure only one thread can update schema
    let cache_key = format!("{org_id}/{stream_type}/{stream_name}");
    let local_lock = infra::local_lock::lock(&cache_key).await?;
    let _guard = local_lock.lock().await;

    // check if the schema has been updated by another thread
    let read_cache = STREAM_SCHEMAS_LATEST.read().await;
    if let Some(updated_schema) = read_cache.get(&cache_key)
        && let (false, _) = get_schema_changes(stream_type, updated_schema, inferred_schema)
    {
        // the caller still holds the schema it started from, empty for a just-created stream
        stream_schema_map.insert(stream_name.to_string(), updated_schema.clone());
        return Ok(None);
    }
    drop(read_cache);

    // first update thread cache
    if is_new {
        let mut metadata = HashMap::with_capacity(1);
        metadata.insert("created_at".to_string(), record_ts.to_string());
        if is_derived {
            metadata.insert("is_derived".to_string(), "true".to_string());
        }
        stream_schema_map.insert(
            stream_name.to_string(),
            SchemaCache::new(inferred_schema.clone().with_metadata(metadata)),
        );
    }

    let mut retries = 0;
    let mut err: Option<anyhow::Error> = None;
    let mut ret: Option<_> = None;
    // retry x times for update schema
    while retries < cfg.limit.meta_transaction_retries {
        let schema_for_merge = if is_derived {
            let mut metadata = HashMap::with_capacity(1);
            metadata.insert("is_derived".to_string(), "true".to_string());
            &inferred_schema.clone().with_metadata(metadata)
        } else {
            inferred_schema
        };
        match db::schema::merge_with_change(
            org_id,
            stream_name,
            stream_type,
            schema_for_merge,
            Some(record_ts),
        )
        .await
        {
            Err(e) => {
                log::error!(
                    "handle_diff_schema [{org_id}/{stream_type}/{stream_name}] with hash {}, start_dt {record_ts}, error: {e}, retrying...{retries}",
                    inferred_schema.hash_key(),
                );
                err = Some(e);
                retries += 1;
                continue;
            }
            Ok(v) => {
                ret = v;
                err = None;
                break;
            }
        };
    }
    if let Some(e) = err {
        log::error!(
            "handle_diff_schema [{org_id}/{stream_type}/{stream_name}] with hash {}, start_dt {record_ts}, abort after retry {retries} times, error: {e}",
            inferred_schema.hash_key(),
        );
        return Err(e);
    }
    let Some((mut final_schema, field_datatype_delta, change)) = ret else {
        return Ok(None);
    };
    #[cfg(feature = "enterprise")]
    record_schema_change(
        org_id,
        stream_type,
        stream_name,
        change,
        &field_datatype_delta,
        stream_schema_map
            .get(stream_name)
            .map(|s| s.schema().as_ref()),
    );
    #[cfg(not(feature = "enterprise"))]
    let _ = change;

    if is_new {
        db::authz::set_ownership(org_id, stream_type.as_str(), Authz::new(stream_name)).await;
    }

    // check defined_schema_fields
    let mut stream_setting = unwrap_stream_settings(&final_schema).unwrap_or_default();
    let mut defined_schema_fields = stream_setting.defined_schema_fields.clone();

    if cfg.common.allow_user_defined_schemas
        && let Some(saved) = auto_enable_uds(
            org_id,
            stream_name,
            stream_type,
            &final_schema,
            &stream_setting,
            stream_schema_map
                .get(stream_name)
                .map(|schema| schema.schema().as_ref()),
            cfg.limit.schema_max_fields_to_enable_uds,
        )
        .await
    {
        stream_setting = saved;
        defined_schema_fields = stream_setting.defined_schema_fields.clone();
        final_schema.metadata.insert(
            "settings".to_string(),
            json::to_string(&stream_setting).unwrap(),
        );
    }

    // update node cache
    let final_schema = SchemaCache::new(final_schema);
    let mut w = STREAM_SCHEMAS_LATEST.write().await;
    infra::schema::insert_latest(&mut w, cache_key.clone(), final_schema.clone());
    drop(w);
    let need_original = stream_setting.store_original_data;
    let index_all_values = stream_setting.index_all_values;
    if need_original
        && let dashmap::Entry::Vacant(entry) = STREAM_RECORD_ID_GENERATOR.entry(cache_key.clone())
    {
        entry.insert(SnowflakeIdGenerator::new(
            LOCAL_NODE_ID.load(Ordering::Relaxed),
        ));
    }
    infra::schema::put_stream_settings(cache_key.clone(), Arc::new(stream_setting)).await;

    // update thread cache
    let final_schema = generate_schema_for_defined_schema_fields(
        stream_type,
        &final_schema,
        &defined_schema_fields,
        need_original,
        index_all_values,
    );
    stream_schema_map.insert(stream_name.to_string(), final_schema);

    log::debug!(
        "handle_diff_schema end for [{org_id}/{stream_type}/{stream_name}] start_dt: {record_ts}, elapsed: {} ms",
        start.elapsed().as_millis()
    );

    Ok(Some(SchemaEvolution {
        is_schema_changed: true,
        types_delta: Some(field_datatype_delta),
    }))
}

/// [db::schema::merge] for a stream's first schema; records the stream if this call created it.
pub async fn merge_new_stream_schema(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    schema: &Schema,
    min_ts: Option<i64>,
) -> Result<bool> {
    let merged =
        db::schema::merge_with_change(org_id, stream_name, stream_type, schema, min_ts).await?;
    let created = matches!(merged, Some((_, _, infra::schema::MergeChange::Created)));
    #[cfg(feature = "enterprise")]
    if created {
        use infra::schema::MergeChange::Created;
        record_schema_change(org_id, stream_type, stream_name, Created, &[], None);
    }
    Ok(created)
}

/// [db::schema::update_setting]; records the stream if this call created it.
pub async fn update_stream_metadata(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    metadata: HashMap<String, String>,
) -> Result<bool> {
    let created =
        db::schema::update_setting_with_change(org_id, stream_name, stream_type, metadata).await?;
    #[cfg(feature = "enterprise")]
    if created {
        use infra::schema::MergeChange::Created;
        record_schema_change(org_id, stream_type, stream_name, Created, &[], None);
    }
    Ok(created)
}

// Generate filtered schema for UDS (User Defined Schema)
// if defined_schema_fields is not empty, and schema fields greater than defined_schema_fields + 10,
// then we will use defined_schema_fields
pub fn generate_schema_for_defined_schema_fields(
    stream_type: StreamType,
    schema: &SchemaCache,
    fields: &[String],
    need_original: bool,
    index_all_values: bool,
) -> SchemaCache {
    if fields.is_empty() || schema.fields_map().len() < fields.len() + 10 {
        return schema.clone();
    }

    let cfg = get_config();
    let mut fields = effective_uds_fields(stream_type, fields);
    fields.insert(TIMESTAMP_COL_NAME.to_string());
    let is_llm_trace_stream = matches!(stream_type, StreamType::Traces)
        && unwrap_stream_settings(schema.schema()).is_some_and(|settings| settings.is_llm_stream);
    if is_llm_trace_stream {
        fields.insert(O2_INGEST_TS_COL_NAME.to_string());
    }
    fields.insert(cfg.common.column_all.to_string());
    if need_original {
        fields.insert(ID_COL_NAME.to_string());
        fields.insert(ORIGINAL_DATA_COL_NAME.to_string());
    }
    if index_all_values {
        fields.insert(ALL_VALUES_COL_NAME.to_string());
    }

    let mut new_fields = Vec::with_capacity(fields.len());
    for field in fields {
        if let Some(f) = schema.fields_map().get(&field) {
            new_fields.push(schema.schema().fields()[*f].clone());
        }
    }

    // sort the fields by name to make sure the order is consistent
    new_fields.sort_by(|a, b| a.name().cmp(b.name()));

    SchemaCache::new(Schema::new_with_metadata(
        new_fields,
        schema.schema().metadata().clone(),
    ))
}

/// Columns the product queries read per stream type; a UDS keeps them without persisting.
pub fn required_uds_fields(stream_type: StreamType) -> HashSet<String> {
    let mut fields = HashSet::new();
    match stream_type {
        StreamType::Logs => {}
        StreamType::Metrics => {
            fields.insert(NAME_LABEL.to_string());
            fields.insert(HASH_LABEL.to_string());
            fields.insert(BUCKET_LABEL.to_string());
            fields.insert(QUANTILE_LABEL.to_string());
            fields.insert(EXEMPLARS_LABEL.to_string());
            fields.insert(VALUE_LABEL.to_string());
            fields.insert("trace_id".to_string());
            fields.insert("span_id".to_string());
        }
        StreamType::Traces => {
            fields.insert("service_name".to_string());
            fields.insert("operation_name".to_string());
            fields.insert("trace_id".to_string());
            fields.insert("span_id".to_string());
            fields.insert("span_kind".to_string());
            fields.insert("span_status".to_string());
            fields.insert("reference_parent_span_id".to_string());
            fields.insert("reference_parent_trace_id".to_string());
            fields.insert("reference_ref_type".to_string());
            fields.insert("start_time".to_string());
            fields.insert("end_time".to_string());
            fields.insert("duration".to_string());
            fields.insert("events".to_string());
            // ingest-derived join keys are not user attributes, so UDS keeps them
            fields.extend(ALL_INFER_FIELDS.iter().map(|f| f.to_string()));
            fields.extend(SERVICE_IDENTITY_FIELDS.iter().map(|f| f.to_string()));
            fields.extend(GEN_AI_UDS_KEEP_FIELDS.iter().map(|f| f.to_string()));
        }
        StreamType::Profiles => {
            fields.insert("stack".to_string());
            fields.insert("value".to_string());
            fields.insert("profile_type".to_string());
            fields.insert("profile_unit".to_string());
            fields.insert("service_name".to_string());
            fields.insert("otel_scope_name".to_string());
            fields.insert("service_instance_id".to_string());
            fields.insert("host_name".to_string());
            fields.insert("process_pid".to_string());
            fields.insert("profile_duration_nanos".to_string());
            fields.insert("trace_id".to_string());
            fields.insert("span_id".to_string());
        }
        _ => {}
    }
    fields
}

/// Saved UDS fields plus required columns; empty while UDS is off (empty saved list).
pub fn effective_uds_fields(
    stream_type: StreamType,
    defined_schema_fields: &[String],
) -> HashSet<String> {
    if defined_schema_fields.is_empty() {
        return HashSet::new();
    }
    let mut fields = required_uds_fields(stream_type);
    fields.extend(defined_schema_fields.iter().cloned());
    fields
}

pub fn get_schema_changes(
    stream_type: StreamType,
    schema: &SchemaCache,
    inferred_schema: &Schema,
) -> (bool, Vec<Field>) {
    let mut is_schema_changed = false;
    let mut field_datatype_delta: Vec<Field> = vec![];

    let stream_setting = unwrap_stream_settings(schema.schema());
    let defined_schema_fields = stream_setting
        .map(|s| s.defined_schema_fields)
        .unwrap_or_default();
    let uds_fields = effective_uds_fields(stream_type, &defined_schema_fields);

    for item in inferred_schema.fields.iter() {
        let item_name = item.name();
        let item_data_type = item.data_type();

        match schema.fields_map().get(item_name) {
            None => {
                is_schema_changed = true;
            }
            Some(idx) => {
                if !uds_fields.is_empty() && !uds_fields.contains(item_name) {
                    continue;
                }
                let existing_field: Arc<Field> = schema.schema().fields()[*idx].clone();
                if existing_field.data_type() != item_data_type {
                    if infra::schema::is_widening_conversion(
                        existing_field.data_type(),
                        item_data_type,
                    ) {
                        is_schema_changed = true;
                        field_datatype_delta.push((**item).clone());
                    } else {
                        let mut meta = existing_field.metadata().clone();
                        meta.insert("zo_cast".to_owned(), true.to_string());
                        field_datatype_delta
                            .push(existing_field.as_ref().clone().with_metadata(meta));
                    }
                }
            }
        }
    }

    (is_schema_changed, field_datatype_delta)
}

pub async fn stream_schema_exists(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    stream_schema_map: &mut HashMap<String, SchemaCache>,
) -> StreamSchemaChk {
    let mut schema_chk = StreamSchemaChk {
        conforms: true,
        has_fields: false,
        has_partition_keys: false,
        has_metrics_metadata: false,
    };
    let schema = match stream_schema_map.get(stream_name) {
        Some(schema) => schema.schema().clone(),
        None => {
            let schema_cache = infra::schema::get_cache(org_id, stream_name, stream_type)
                .await
                .unwrap();
            let db_schema = schema_cache.schema().clone();
            stream_schema_map.insert(stream_name.to_string(), schema_cache);
            db_schema
        }
    };
    if !schema.fields().is_empty() {
        schema_chk.has_fields = true;
    }

    let settings = unwrap_stream_settings(&schema);
    if let Some(stream_setting) = settings
        && !stream_setting.partition_keys.is_empty()
    {
        schema_chk.has_partition_keys = true;
    }
    if schema.metadata().contains_key(METADATA_LABEL) {
        schema_chk.has_metrics_metadata = true;
    }
    schema_chk
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use arrow_schema::DataType;
    use config::meta::stream::StreamPartition;

    #[test]
    fn advisor_streams_refuse_a_retention_below_the_seeded_floor() {
        use config::meta::telemetry_advisor::{FACTS_STREAM, RETENTION_DAYS};
        let validate = |stream: &str, days: i64| {
            let mut settings = StreamSettings {
                data_retention: days,
                ..Default::default()
            };
            validate_stream_settings("acme", stream, StreamType::Logs, &mut settings)
        };
        let refused = validate(FACTS_STREAM, RETENTION_DAYS - 1).unwrap_err();
        assert!(matches!(refused, StreamSettingsError::BadRequest(_)));
        assert!(validate(FACTS_STREAM, RETENTION_DAYS).is_ok());
        assert!(validate("default", 1).is_ok());
    }

    #[test]
    fn test_reserved_fields_are_refused_as_full_text_search_keys() {
        for reserved in [
            ORIGINAL_DATA_COL_NAME,
            ALL_VALUES_COL_NAME,
            TIMESTAMP_COL_NAME,
        ] {
            let settings = StreamSettings {
                full_text_search_keys: vec![reserved.to_string()],
                ..Default::default()
            };
            let refused = refuse_reserved_fields(&settings);
            assert!(
                matches!(refused, Err(StreamSettingsError::BadRequest(ref m)) if m.contains("full text search")),
                "{reserved}: {refused:?}"
            );
        }
    }

    use super::*;

    /// The predicate that lets a caller keep reporting success for the rest of a
    /// batch when only the ingestion window rejected some events.
    #[test]
    fn window_discards_are_told_apart_from_real_failures() {
        assert!(is_window_discard_error(&get_upto_discard_error()));
        assert!(is_window_discard_error(&get_future_discard_error()));

        assert!(!is_window_discard_error(&get_request_columns_limit_error(
            "s", 9999
        )));
        assert!(!is_window_discard_error(&anyhow::anyhow!(
            "Can't parse timestamp"
        )));
        assert!(!is_window_discard_error(&anyhow::anyhow!(
            "Record flattening error"
        )));
    }

    #[test]
    fn test_check_stream_key_len_counts_and_discards() {
        let over = "s".repeat(infra::file_list::STREAM_KEY_MAX_LEN);
        let result = check_stream_key_len("org", StreamType::Logs, &over);
        assert_eq!(
            result.is_err(),
            infra::file_list::stream_key_violation("org", StreamType::Logs, &over).is_some()
        );
        if let Err(err) = result {
            assert!(err.to_string().ends_with("Data discarded."), "{err}");
        }
        assert!(check_stream_key_len("org", StreamType::Logs, "s").is_ok());
    }

    #[test]
    fn all_values_is_a_derived_fts_field() {
        let mut settings = StreamSettings {
            full_text_search_keys: vec!["custom".into()],
            index_all_values: true,
            index_fields_updated_at: [(ALL_VALUES_COL_NAME.into(), 100)].into_iter().collect(),
            ..Default::default()
        };
        normalize_stream_settings(&mut settings);
        assert_eq!(settings.full_text_search_keys, ["custom"]);
        assert_eq!(
            settings.index_fields_updated_at.get(ALL_VALUES_COL_NAME),
            Some(&100)
        );
        assert!(refuse_reserved_fields(&settings).is_ok());

        let mut illegal = settings.clone();
        illegal
            .full_text_search_keys
            .push(ALL_VALUES_COL_NAME.into());
        assert!(refuse_reserved_fields(&illegal).is_err());

        settings.index_all_values = false;
        normalize_stream_settings(&mut settings);
        assert!(settings.index_fields_updated_at.is_empty());
    }

    #[test]
    fn test_normalize_stream_settings_index_fields_updated_at() {
        let mut settings = StreamSettings {
            index_fields: vec!["a".to_string(), "a".to_string()],
            bloom_filter_fields: vec!["b".to_string(), "b".to_string()],
            ..Default::default()
        };
        settings
            .index_fields_updated_at
            .insert("a".to_string(), 100);
        settings
            .index_fields_updated_at
            .insert("removed".to_string(), 200);

        normalize_stream_settings(&mut settings);

        assert_eq!(settings.index_fields, vec!["a", "b"]);
        assert_eq!(settings.bloom_filter_fields, vec!["b"]);
        assert!(
            settings
                .index_fields_updated_at
                .get("b")
                .is_some_and(|value| *value > 0)
        );
        assert!(!settings.index_fields_updated_at.contains_key("removed"));
        assert_eq!(settings.index_fields_updated_at.get("a"), Some(&100));
    }

    #[test]
    fn test_extended_retention_days_out_of_range_does_not_overflow() {
        let mut settings = StreamSettings {
            extended_retention_days: vec![
                config::meta::stream::TimeRange {
                    start: 9_223_372_036_854_775_806,
                    end: 0,
                },
                config::meta::stream::TimeRange {
                    start: 9_223_372_036_854_775_806,
                    end: 0,
                },
            ],
            ..Default::default()
        };

        normalize_stream_settings(&mut settings);
        assert_eq!(settings.extended_retention_days.len(), 1);
        assert!(matches!(
            validate_extended_retention_days(&settings.extended_retention_days),
            Err(StreamSettingsError::BadRequest(_))
        ));
    }

    #[test]
    fn test_auto_uds_keeps_default_bloom_fields() {
        let mut fields = (0..10)
            .map(|i| Field::new(format!("a{i}"), DataType::Utf8, true))
            .collect::<Vec<_>>();
        fields.extend(
            config::BLOOM_FILTER_DEFAULT_FIELDS
                .iter()
                .map(|field| Field::new(field, DataType::Utf8, true)),
        );
        let schema = Schema::new(fields);
        let settings = StreamSettings::default();
        for current_schema in [None, Some(&schema)] {
            let selected = auto_uds_fields(StreamType::Logs, &settings, &schema, current_schema, 3);
            for field in config::BLOOM_FILTER_DEFAULT_FIELDS.iter() {
                assert!(
                    selected.contains(field),
                    "default bloom field {field} was omitted"
                );
            }
        }
    }

    #[test]
    fn test_auto_uds_keeps_configured_index_fields() {
        let mut fields = (0..10)
            .map(|i| Field::new(format!("a{i}"), DataType::Utf8, true))
            .collect::<Vec<_>>();
        fields.extend(
            ["z_fts", "z_index", "z_bloom"].map(|field| Field::new(field, DataType::Utf8, true)),
        );
        let schema = Schema::new(fields);
        let settings = StreamSettings {
            full_text_search_keys: vec!["z_fts".into()],
            index_fields: vec!["z_index".into(), "missing_index".into()],
            bloom_filter_fields: vec!["z_bloom".into()],
            ..Default::default()
        };
        for current_schema in [None, Some(&schema)] {
            let selected = auto_uds_fields(StreamType::Logs, &settings, &schema, current_schema, 5);
            for field in ["z_fts", "z_index", "z_bloom"] {
                assert!(
                    selected.contains(field),
                    "configured index field {field} was omitted"
                );
            }
            assert!(!selected.contains("missing_index"));
        }
    }

    #[test]
    fn test_auto_uds_keeps_enabled_distinct_fields() {
        use config::meta::stream::DistinctField;

        let schema = Schema::new(
            ["a_filler", "z_distinct"]
                .map(|field| Field::new(field, DataType::Utf8, true))
                .to_vec(),
        );
        for enable_distinct_fields in [true, false] {
            let settings = StreamSettings {
                distinct_value_fields: vec![DistinctField {
                    name: "z_distinct".into(),
                    added_ts: 1,
                }],
                enable_distinct_fields,
                ..Default::default()
            };
            for current_schema in [None, Some(&schema)] {
                let selected =
                    auto_uds_fields(StreamType::Logs, &settings, &schema, current_schema, 1);
                assert_eq!(selected.contains("z_distinct"), enable_distinct_fields);
            }
        }
    }

    #[test]
    fn test_auto_uds_prioritizes_indexes_when_field_budget_is_full() {
        let settings = StreamSettings {
            index_fields: vec!["z_index1".into(), "z_index2".into()],
            ..Default::default()
        };
        let schema = Schema::new(
            ["a_filler", "z_index1", "z_index2"]
                .map(|field| Field::new(field, DataType::Utf8, true))
                .to_vec(),
        );
        for max_fields in [1, 2] {
            for current_schema in [None, Some(&schema)] {
                let selected = auto_uds_fields(
                    StreamType::Logs,
                    &settings,
                    &schema,
                    current_schema,
                    max_fields,
                );
                assert_eq!(selected, HashSet::from_iter(settings.index_fields.clone()));
            }
        }
    }

    #[test]
    fn test_generate_schema_for_defined_schema_fields_includes_internal_columns() {
        // internal columns must be part of the effective schema even when they
        // are not persisted in defined_schema_fields
        let mut fields = vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, true),
            Field::new(O2_INGEST_TS_COL_NAME, DataType::Int64, true),
            Field::new(
                get_config().common.column_all.as_str(),
                DataType::Utf8,
                true,
            ),
            Field::new(ID_COL_NAME, DataType::Utf8, true),
            Field::new(ORIGINAL_DATA_COL_NAME, DataType::Utf8, true),
            Field::new(ALL_VALUES_COL_NAME, DataType::Utf8, true),
        ];
        for i in 0..15 {
            fields.push(Field::new(format!("field{i}"), DataType::Utf8, true));
        }
        let schema = SchemaCache::new(Schema::new(fields));
        let defined_fields = vec!["field0".to_string(), "field1".to_string()];

        let result = generate_schema_for_defined_schema_fields(
            StreamType::Logs,
            &schema,
            &defined_fields,
            true,
            true,
        );
        let names: Vec<_> = result
            .schema()
            .fields()
            .iter()
            .map(|f| f.name().to_string())
            .collect();
        assert!(names.iter().any(|i: &String| i == TIMESTAMP_COL_NAME));
        assert!(!names.iter().any(|i: &String| i == O2_INGEST_TS_COL_NAME));
        assert!(names.contains(&get_config().common.column_all));
        assert!(names.iter().any(|i: &String| i == ID_COL_NAME));
        assert!(names.iter().any(|i: &String| i == ORIGINAL_DATA_COL_NAME));
        assert!(names.iter().any(|i: &String| i == ALL_VALUES_COL_NAME));
        assert!(names.iter().any(|i: &String| i == "field0"));
        assert!(names.iter().any(|i: &String| i == "field1"));
        assert!(!names.iter().any(|i: &String| i == "field2"));
    }

    #[test]
    fn test_generate_schema_for_defined_schema_fields_keeps_derived_columns_for_traces() {
        let mut fields = vec![Field::new(TIMESTAMP_COL_NAME, DataType::Int64, true)];
        let query_columns = [
            "gen_ai_usage_cost",
            "gen_ai_usage_cost_usd",
            "gen_ai_tool_input",
            "gen_ai_tool_output",
            "gen_ai_usage_prompt_tokens",
            "gen_ai_usage_completion_tokens",
            "llm_request_type",
            "llm_agent_id",
        ];
        let kept: Vec<&str> = ALL_INFER_FIELDS
            .iter()
            .chain(SERVICE_IDENTITY_FIELDS.iter())
            .copied()
            .chain(query_columns)
            .collect();
        for name in &kept {
            fields.push(Field::new(*name, DataType::Utf8, true));
        }
        for i in 0..15 {
            fields.push(Field::new(format!("field{i}"), DataType::Utf8, true));
        }
        let schema = SchemaCache::new(Schema::new(fields));
        let defined_fields = vec!["field0".to_string()];

        let names = |stream_type| {
            generate_schema_for_defined_schema_fields(
                stream_type,
                &schema,
                &defined_fields,
                false,
                false,
            )
            .schema()
            .fields()
            .iter()
            .map(|field| field.name().to_string())
            .collect::<HashSet<_>>()
        };

        let traces = names(StreamType::Traces);
        for name in &kept {
            assert!(
                traces.contains(*name),
                "{name} dropped from the traces UDS schema"
            );
        }
        assert!(traces.contains("field0"));
        assert!(!traces.contains("field1"));

        let logs = names(StreamType::Logs);
        assert!(kept.iter().all(|name| !logs.contains(*name)));
    }

    #[test]
    fn test_generate_schema_for_defined_schema_fields_includes_ingest_ts_for_llm_traces() {
        let mut fields = vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, true),
            Field::new(O2_INGEST_TS_COL_NAME, DataType::Int64, true),
        ];
        for i in 0..15 {
            fields.push(Field::new(format!("field{i}"), DataType::Utf8, true));
        }
        let schema_for = |is_llm_stream| {
            let settings = StreamSettings {
                is_llm_stream,
                ..Default::default()
            };
            let metadata =
                HashMap::from([("settings".to_string(), json::to_string(&settings).unwrap())]);
            SchemaCache::new(Schema::new_with_metadata(fields.clone(), metadata))
        };
        let defined_fields = vec!["field0".to_string(), "field1".to_string()];

        let non_llm_result = generate_schema_for_defined_schema_fields(
            StreamType::Traces,
            &schema_for(false),
            &defined_fields,
            false,
            false,
        );
        assert!(
            non_llm_result
                .schema()
                .field_with_name(O2_INGEST_TS_COL_NAME)
                .is_err()
        );

        let result = generate_schema_for_defined_schema_fields(
            StreamType::Traces,
            &schema_for(true),
            &defined_fields,
            false,
            false,
        );
        let names = result
            .schema()
            .fields()
            .iter()
            .map(|field| field.name().as_str())
            .collect::<HashSet<_>>();

        assert!(names.contains(O2_INGEST_TS_COL_NAME));
        assert!(names.contains("field0"));
        assert!(names.contains("field1"));
        assert!(!names.contains("field2"));
    }

    #[test]
    fn test_effective_uds_fields_logs_keeps_saved_fields() {
        let input = vec!["level".to_string(), "message".to_string()];
        let result = effective_uds_fields(StreamType::Logs, &input);
        assert!(result.contains("level"));
        assert!(result.contains("message"));
    }

    #[test]
    fn test_effective_uds_fields_metrics_adds_labels() {
        let input = vec!["custom_field".to_string()];
        let result = effective_uds_fields(StreamType::Metrics, &input);
        // Metrics should include the special labels
        assert!(result.contains(NAME_LABEL));
        assert!(result.contains(HASH_LABEL));
        assert!(result.contains(VALUE_LABEL));
        assert!(result.contains("custom_field"));
        assert!(result.contains("trace_id"));
    }

    #[test]
    fn test_effective_uds_fields_traces_adds_trace_fields() {
        let input = vec!["my_field".to_string()];
        let result = effective_uds_fields(StreamType::Traces, &input);
        assert!(result.contains("trace_id"));
        assert!(result.contains("span_id"));
        assert!(result.contains("service_name"));
        assert!(result.contains("duration"));
        assert!(result.contains("my_field"));
    }

    #[test]
    fn test_effective_uds_fields_empty_saved_list_means_uds_off() {
        assert!(effective_uds_fields(StreamType::Profiles, &[]).is_empty());
        assert!(effective_uds_fields(StreamType::Metrics, &[]).is_empty());
        assert!(effective_uds_fields(StreamType::Traces, &[]).is_empty());
    }

    #[test]
    fn test_required_uds_fields_traces_uses_static_list_not_prefixes() {
        let result = required_uds_fields(StreamType::Traces);
        assert!(result.contains("gen_ai_usage_cost"));
        assert!(result.contains("gen_ai_system"));
        assert!(result.contains("llm_model_name"));
        assert!(result.contains("session_id"));
        // non-canonical prefix matches stay ordinary user fields under UDS
        assert!(!result.contains("gen_ai_prompt"));
        assert!(!result.contains("llm_model"));
        assert!(!result.contains("other_field"));
    }

    #[test]
    fn test_effective_uds_fields_profiles_adds_query_columns() {
        let input = vec!["k8s_pod_name".to_string()];
        let result = effective_uds_fields(StreamType::Profiles, &input);
        let mut fields = result.iter().map(String::as_str).collect::<Vec<_>>();
        fields.sort_unstable();
        assert_eq!(
            fields,
            [
                "host_name",
                "k8s_pod_name",
                "otel_scope_name",
                "process_pid",
                "profile_duration_nanos",
                "profile_type",
                "profile_unit",
                "service_instance_id",
                "service_name",
                "span_id",
                "stack",
                "trace_id",
                "value",
            ]
        );
    }

    fn partitioned_settings(disabled: bool) -> StreamSettings {
        StreamSettings {
            partition_keys: vec![StreamPartition {
                disabled,
                ..StreamPartition::new("pk")
            }],
            ..Default::default()
        }
    }

    #[test]
    fn test_auto_uds_fields_keeps_partition_key_past_the_cap() {
        let schema = Schema::new(
            ["_timestamp", "a", "b", "c", "pk"]
                .map(|name| Field::new(name, DataType::Utf8, true))
                .to_vec(),
        );
        let fields = |disabled, limit| {
            let fields = auto_uds_fields(
                StreamType::Logs,
                &partitioned_settings(disabled),
                &schema,
                Some(&schema),
                limit,
            );
            let mut fields = fields.into_iter().collect::<Vec<_>>();
            fields.sort_unstable();
            fields
        };
        assert_eq!(fields(false, 2), ["a", "pk"]);
        assert_eq!(fields(true, 2), ["a", "b"]);
        assert_eq!(fields(false, 1), ["pk"]);
    }

    #[test]
    fn test_uds_fields_to_save_adds_enabled_partition_keys_in_schema() {
        let mut settings = partitioned_settings(false);
        settings.defined_schema_fields = vec!["a".to_string()];
        settings.partition_keys.extend([
            StreamPartition {
                disabled: true,
                ..StreamPartition::new("old")
            },
            StreamPartition::new("missing"),
        ]);
        let names = ["a", "b", "pk", "old"].map(String::from);
        let schema_fields = names.iter().collect::<HashSet<_>>();
        assert_eq!(
            uds_fields_to_save(StreamType::Logs, &settings, &schema_fields),
            ["a", "pk"]
        );
    }

    #[tokio::test]
    async fn test_check_for_schema() {
        let stream_name = "Sample";
        let org_name = "nexus";
        let record: json::Value =
            json::from_str(r#"{"Year": 1896, "City": "Athens", "_timestamp": 1234234234234}"#)
                .unwrap();

        let schema = Schema::new(vec![
            Field::new("Year", DataType::Int64, false),
            Field::new("City", DataType::Utf8, false),
            Field::new("_timestamp", DataType::Int64, false),
        ]);
        let mut map: HashMap<String, SchemaCache> = HashMap::new();

        map.insert(stream_name.to_string(), SchemaCache::new(schema));
        #[cfg(feature = "enterprise")]
        let capture = audit::capture_changes();
        let (result, _) = check_for_schema(
            org_name,
            stream_name,
            StreamType::Logs,
            &mut map,
            vec![record.as_object().unwrap()],
            1234234234234,
            false,
        )
        .await
        .unwrap();
        assert!(!result.is_schema_changed);
        #[cfg(feature = "enterprise")]
        assert!(
            capture.take().is_empty(),
            "an unchanged schema records nothing"
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn ingestion_records_only_a_created_stream_or_a_retyped_field_as_itself() {
        use config::meta::audit::{AUDIT_CTX, AuditCtx, ChangeAction, Channel};
        use infra::schema::MergeChange::{Created, Updated};

        let before = Schema::new(vec![Field::new("x", DataType::Int32, true)]);
        let widened = [Field::new("x", DataType::Int64, true)];
        let cast = HashMap::from([("zo_cast".to_string(), "true".to_string())]);
        let cast = [Field::new("x", DataType::Int32, true).with_metadata(cast)];
        let update = (ChangeAction::Update, "1 type changes (x: Int32→Int64)");
        let create = (ChangeAction::Create, "created by ingestion");
        let cases: [(&str, _, &[Field], _); 4] = [
            ("new fields or metadata only", Updated, &[], None),
            ("cast to the stored type", Updated, &cast, None),
            ("retyped field", Updated, &widened, Some(update)),
            ("created", Created, &[], Some(create)),
        ];
        let capture = audit::capture_changes();
        for (name, change, delta, want) in cases {
            let user = AuditCtx::user("alice@acme.io", Channel::Api, "req-1");
            AUDIT_CTX.sync_scope(std::cell::RefCell::new(user), || {
                record_schema_change("acme", StreamType::Logs, "s", change, delta, Some(&before))
            });
            let got: Vec<_> = capture
                .take()
                .into_iter()
                .map(|row| {
                    let (who, v2) = (row.user_email, row.v2);
                    (v2.action, v2.reason, who, v2.caused_by)
                })
                .collect();
            let want = want.map(|(action, reason)| {
                let who = "job:ingestion".to_string();
                (
                    Some(action),
                    Some(reason.to_string()),
                    who,
                    Some("req-1".to_string()),
                )
            });
            assert_eq!(got, Vec::from_iter(want), "{name}");
        }
    }

    #[tokio::test]
    async fn a_stream_created_outside_the_schema_check_is_recorded_once() {
        infra::db::create_table().await.unwrap();
        let org = format!("created_once_{}", config::utils::time::now_micros());
        let schema = Schema::new(vec![Field::new("value", DataType::Float64, true)]);
        let metadata = || HashMap::from([("prom_metadata".to_string(), "{}".to_string())]);
        #[cfg(feature = "enterprise")]
        let capture = audit::capture_changes();
        // JSON metrics and profiles merge a first schema; OTLP and remote write set metadata first.
        for (name, stream_type, by_metadata) in [
            ("json", StreamType::Metrics, false),
            ("profiles", StreamType::Profiles, false),
            ("otlp_and_prom", StreamType::Metrics, true),
        ] {
            for first in [true, false] {
                let created = if by_metadata {
                    update_stream_metadata(&org, name, stream_type, metadata()).await
                } else {
                    merge_new_stream_schema(&org, name, stream_type, &schema, Some(1)).await
                };
                assert_eq!(created.unwrap(), first, "{name} first={first}");
                #[cfg(feature = "enterprise")]
                {
                    let got: Vec<_> = capture
                        .take()
                        .into_iter()
                        .map(|row| (row.user_email, row.v2.action, row.v2.object_id))
                        .collect();
                    let want = first.then(|| {
                        (
                            "job:ingestion".to_string(),
                            Some(config::meta::audit::ChangeAction::Create),
                            Some(format!("{stream_type}/{name}")),
                        )
                    });
                    assert_eq!(got, Vec::from_iter(want), "{name} first={first}");
                }
            }
        }
    }

    /// The loser of a create race must adopt the winner's schema, not keep its empty one.
    #[tokio::test]
    async fn test_check_for_schema_adopts_schema_another_writer_created() {
        let org_name = "nexus";
        let stream_name = "race_created_by_peer";
        let record: json::Value =
            json::from_str(r#"{"city": "Athens", "_timestamp": 1234234234234}"#).unwrap();

        let peer_schema = Schema::new(vec![
            Field::new("city", DataType::Utf8, false),
            Field::new("_timestamp", DataType::Int64, false),
        ]);
        STREAM_SCHEMAS_LATEST.write().await.insert(
            format!("{org_name}/{}/{stream_name}", StreamType::Logs),
            SchemaCache::new(peer_schema),
        );

        let mut map: HashMap<String, SchemaCache> = HashMap::new();
        map.insert(stream_name.to_string(), SchemaCache::new(Schema::empty()));
        check_for_schema(
            org_name,
            stream_name,
            StreamType::Logs,
            &mut map,
            vec![record.as_object().unwrap()],
            1234234234234,
            false,
        )
        .await
        .unwrap();

        let adopted = map.get(stream_name).unwrap().schema();
        assert_eq!(adopted.fields().len(), 2);
        assert!(adopted.field_with_name("city").is_ok());
    }

    /// A settings save must be visible to this node's next read, without waiting for the watcher.
    /// The watcher is not running in unit tests, so only the synchronous refresh can update the
    /// caches here.
    #[tokio::test]
    async fn test_save_stream_settings_refreshes_local_cache() {
        let org_id = "cache_refresh_org";
        let stream_name = "settings_read_after_write";
        let stream_type = StreamType::Logs;
        let cache_key = format!("{org_id}/{stream_type}/{stream_name}");

        infra::db::create_table().await.unwrap();
        let old_settings = StreamSettings {
            enable_distinct_fields: false,
            ..Default::default()
        };
        let mut metadata = HashMap::new();
        metadata.insert(
            "settings".to_string(),
            json::to_string(&old_settings).unwrap(),
        );
        infra::schema::update_setting(org_id, stream_name, stream_type, metadata)
            .await
            .unwrap();

        // Prime both caches with the old settings, as an earlier read would.
        infra::schema::get_cache(org_id, stream_name, stream_type)
            .await
            .unwrap();
        let before = infra::schema::get_settings(org_id, stream_name, stream_type)
            .await
            .unwrap();
        assert!(!before.enable_distinct_fields);

        let settings = StreamSettings {
            enable_distinct_fields: true,
            ..Default::default()
        };
        save_stream_settings(org_id, stream_name, stream_type, settings)
            .await
            .unwrap();

        let schema = infra::schema::get(org_id, stream_name, stream_type)
            .await
            .unwrap();
        assert!(
            unwrap_stream_settings(&schema)
                .unwrap()
                .enable_distinct_fields
        );
        assert!(
            infra::schema::get_stream_settings_atomic(&cache_key)
                .unwrap()
                .enable_distinct_fields
        );
    }

    /// A field merged just before the save is not in this node's cache until the watcher runs.
    #[tokio::test]
    async fn test_save_stream_settings_keeps_uds_field_merged_before_the_save() {
        let (org_id, stream_type) = ("uds_merge_org", StreamType::Logs);
        let stream_name = format!("uds_merge_{}", now_micros());
        let fields = |names: &[&str]| {
            Schema::new(
                names
                    .iter()
                    .map(|name| Field::new(*name, DataType::Utf8, true))
                    .collect::<Vec<_>>(),
            )
        };

        infra::db::create_table().await.unwrap();
        infra::schema::merge(
            org_id,
            &stream_name,
            stream_type,
            &fields(&["a", "b"]),
            None,
        )
        .await
        .unwrap();
        infra::schema::get_cache(org_id, &stream_name, stream_type)
            .await
            .unwrap();
        infra::schema::merge(org_id, &stream_name, stream_type, &fields(&["c"]), None)
            .await
            .unwrap();

        let settings = StreamSettings {
            defined_schema_fields: vec!["a".to_string(), "b".to_string(), "c".to_string()],
            ..Default::default()
        };
        let saved = save_stream_settings(org_id, &stream_name, stream_type, settings)
            .await
            .unwrap();

        let uds = &saved.settings.defined_schema_fields;
        assert!(uds.iter().any(|field| field == "c"), "{uds:?}");
    }

    #[test]
    fn test_get_schema_changes_widens_required_column_missing_from_saved_uds() {
        let mut metadata = HashMap::new();
        metadata.insert(
            "settings".to_string(),
            json::to_string(&StreamSettings {
                defined_schema_fields: vec!["foo".to_string()],
                ..Default::default()
            })
            .unwrap(),
        );
        let schema = SchemaCache::new(
            Schema::new(vec![
                Field::new("foo", DataType::Utf8, true),
                Field::new("le", DataType::Int64, true),
            ])
            .with_metadata(metadata),
        );
        let inferred = Schema::new(vec![Field::new("le", DataType::Float64, true)]);

        let (changed, delta) = get_schema_changes(StreamType::Metrics, &schema, &inferred);

        assert!(changed);
        assert_eq!(delta.len(), 1);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn user_defined_schema_switches_on_once_past_the_limit_with_its_change_row() {
        use config::meta::audit::{ActorKind, AuditCtx, ChangeAction, Channel, audit_ctx};

        infra::db::create_table().await.unwrap();
        let (org, name) = ("uds_org", format!("uds_{}", now_micros()));
        let schema = Schema::new(
            ["_timestamp", "a", "b"]
                .map(|name| Field::new(name, DataType::Utf8, true))
                .to_vec(),
        );
        db::schema::merge(org, &name, StreamType::Logs, &schema, None)
            .await
            .unwrap();
        let switch = |settings, limit| {
            auto_enable_uds(org, &name, StreamType::Logs, &schema, settings, None, limit)
        };

        let capture = audit::capture_changes();
        let off = StreamSettings::default();
        let principal = AuditCtx::user("alice@acme.io", Channel::Api, "req-1");
        let on = audit_ctx::scope(principal, switch(&off, 2))
            .await
            .expect("3 fields > 2");
        assert!(!on.defined_schema_fields.is_empty());
        let rows = capture.take();
        let got: Vec<_> = rows
            .iter()
            .map(|r| {
                (
                    r.v2.object_type.as_deref(),
                    r.v2.object_id.as_deref(),
                    r.v2.action,
                )
            })
            .collect();
        let id = format!("logs/{name}");
        let update = Some(ChangeAction::Update);
        assert_eq!(got, [(Some("stream_settings"), Some(id.as_str()), update)]);
        let row = &rows[0];
        let reason = "user-defined schema switched on: 3 fields > 2";
        assert_eq!(row.v2.reason.as_deref(), Some(reason));
        assert_eq!(
            (row.v2.actor_kind, row.user_email.as_str(), row.v2.channel),
            (
                Some(ActorKind::Job),
                "job:ingestion",
                Some(Channel::Internal)
            ),
            "an HTTP ingest's switch-on is still the server's"
        );
        assert_eq!(row.v2.caused_by.as_deref(), Some("req-1"));
        for (settings, limit) in [(&off, 3), (&on, 2)] {
            assert!(switch(settings, limit).await.is_none(), "{limit}");
        }
        assert!(
            capture.take().is_empty(),
            "a stream that stays as it was records nothing"
        );
    }

    #[tokio::test]
    async fn test_infer_schema() {
        let mut record_val: Vec<&Map<String, Value>> = vec![];

        let record1: serde_json::Value = serde_json::Value::from_str(
            r#"{"Year": 1896.99, "City": "Athens", "_timestamp": 1234234234234}"#,
        )
        .unwrap();
        record_val.push(record1.as_object().unwrap());

        let record: serde_json::Value = serde_json::Value::from_str(
            r#"{"Year": 1896, "City": "Athens", "_timestamp": 1234234234234}"#,
        )
        .unwrap();
        record_val.push(record.as_object().unwrap());
        let stream_type = StreamType::Logs;
        let value_iter = record_val.into_iter();
        infer_json_schema_from_map("test", stream_type, value_iter).unwrap();
    }
}
