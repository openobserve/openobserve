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
    sync::{Arc, LazyLock as Lazy},
};

use arc_swap::ArcSwap;
use chrono::Utc;
use config::{
    ALL_VALUES_COL_NAME, BLOOM_FILTER_DEFAULT_FIELDS, DYNAMIC_PARTITION_STREAM_TYPES,
    ORIGINAL_DATA_COL_NAME, RwAHashMap, RwHashMap, RwHashSet, SQL_FULL_TEXT_SEARCH_FIELDS,
    SQL_SECONDARY_INDEX_SEARCH_FIELDS, TIMESTAMP_COL_NAME, get_config,
    ider::SnowflakeIdGenerator,
    meta::{
        self_reporting::usage::is_user_data_stream,
        stream::{PartitionTimeLevel, StreamSettings, StreamType},
    },
    stats::MemorySize,
    utils::{
        json,
        schema_ext::SchemaExt,
        time::{BASE_TIME, now_micros},
    },
};
use datafusion::arrow::datatypes::{DataType, Field, FieldRef, Metadata, Schema, SchemaRef};
use serde::Serialize;

use crate::{
    db as infra_db,
    errors::{DbError, Error, Result},
};

pub mod history;

pub static STREAM_SCHEMAS: Lazy<RwAHashMap<String, Vec<(i64, Schema)>>> =
    Lazy::new(Default::default);
pub static STREAM_SCHEMAS_LATEST: Lazy<RwAHashMap<String, SchemaCache>> =
    Lazy::new(Default::default);
pub static ORG_USER_STREAMS: Lazy<RwHashMap<String, u32>> = Lazy::new(Default::default);
static STREAM_SETTINGS: Lazy<RwAHashMap<String, Arc<StreamSettings>>> = Lazy::new(Default::default);
/// Used for filtering records when a stream is configured to store original unflattened records
/// use a RwHashMap instead of RwAHashMap because of high write ratio as
/// SnowflakeIdGenerator::generate() requires a &mut
pub static STREAM_RECORD_ID_GENERATOR: Lazy<RwHashMap<String, SnowflakeIdGenerator>> =
    Lazy::new(Default::default);
/// Cache if the stream stats exist, used for calculating stats
pub static STREAM_STATS_EXISTS: Lazy<RwHashSet<String>> = Lazy::new(Default::default);

// atomic version of cache, values shared with STREAM_SETTINGS via Arc so the
// snapshot republish below is a shallow clone
type StreamSettingsCache = hashbrown::HashMap<String, Arc<StreamSettings>>;
static STREAM_SETTINGS_ATOMIC: Lazy<ArcSwap<StreamSettingsCache>> =
    Lazy::new(|| ArcSwap::from(Arc::new(hashbrown::HashMap::new())));

pub const SCHEMA_KEY: &str = "/schema/";
/// Every metric the service-graph writer derives from trace spans starts with this.
pub const SERVICE_GRAPH_METRICS_PREFIX: &str = "traces_service_graph_";

/// What a merge did to the stored schema; every ingester merges, so only a change is news.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MergeChange {
    Unchanged,
    Created,
    Updated,
}

pub async fn init() -> Result<()> {
    history::init().await?;
    Ok(())
}

/// Lock-free point read of the settings cache snapshot. Unlike
/// [`get_settings`] this never falls back to the DB, so it also serves as an
/// exact "is this stream cached" check.
pub fn get_stream_settings_atomic(key: &str) -> Option<Arc<StreamSettings>> {
    STREAM_SETTINGS_ATOMIC.load().get(key).cloned()
}

/// Lock-free list of one org's `org/type/name` keys in the settings cache snapshot, every
/// stream type included.
pub fn list_stream_settings_keys(org_id: &str) -> Vec<String> {
    let prefix = format!("{org_id}/");
    STREAM_SETTINGS_ATOMIC
        .load()
        .keys()
        .filter(|key| key.starts_with(&prefix))
        .cloned()
        .collect()
}

/// Republish the atomic snapshot from the locked map. Called with the write
/// lock held so concurrent mutations cannot publish snapshots out of order;
/// the clone is shallow (String keys + Arc refcount bumps).
fn publish_stream_settings(settings: &StreamSettingsCache) {
    STREAM_SETTINGS_ATOMIC.store(Arc::new(settings.clone()));
}

/// Insert or replace one stream's settings and republish the read snapshot.
///
/// All mutations of the settings cache must go through this function,
/// [`put_stream_settings_batch`] or [`remove_stream_settings`]; callers must
/// never rebuild the snapshot themselves.
pub async fn put_stream_settings(key: String, settings: Arc<StreamSettings>) {
    let mut w = STREAM_SETTINGS.write().await;
    w.insert(key, settings);
    publish_stream_settings(&w);
}

/// Insert many streams' settings and republish the read snapshot once.
pub async fn put_stream_settings_batch(items: Vec<(String, Arc<StreamSettings>)>) {
    if items.is_empty() {
        return;
    }
    let mut w = STREAM_SETTINGS.write().await;
    for (key, settings) in items {
        w.insert(key, settings);
    }
    publish_stream_settings(&w);
}

/// Remove one stream's settings; republishes only if the key existed.
pub async fn remove_stream_settings(key: &str) {
    let mut w = STREAM_SETTINGS.write().await;
    if w.remove(key).is_some() {
        publish_stream_settings(&w);
    }
}

/// (len, capacity, memory size) of the settings cache, for the status API.
pub async fn get_stream_settings_stats() -> (usize, usize, usize) {
    use config::stats::CacheStatsAsync;
    STREAM_SETTINGS.stats().await
}

pub async fn get_stream_schema_from_cache(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Option<Schema> {
    let key = mk_key(org_id, stream_type, stream_name);
    let cache_key = key.strip_prefix(SCHEMA_KEY).unwrap();
    STREAM_SCHEMAS_LATEST
        .read()
        .await
        .get(cache_key)
        .map(|schema| schema.schema().as_ref().clone())
}

pub fn mk_key(org_id: &str, stream_type: StreamType, stream_name: &str) -> String {
    format!("{SCHEMA_KEY}{org_id}/{stream_type}/{stream_name}")
}

pub async fn exists(org_id: &str, stream_type: StreamType, stream_name: &str) -> bool {
    let Ok(schema) = get_cache(org_id, stream_name, stream_type).await else {
        return false;
    };
    !schema.is_empty()
}

pub async fn get(org_id: &str, stream_name: &str, stream_type: StreamType) -> Result<Schema> {
    let schema = get_cache(org_id, stream_name, stream_type).await?;
    Ok(schema.schema().as_ref().clone())
}

pub async fn get_cache(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Result<SchemaCache> {
    let key = mk_key(org_id, stream_type, stream_name);
    let cache_key = key.strip_prefix(SCHEMA_KEY).unwrap();
    if let Some(schema) = STREAM_SCHEMAS_LATEST.read().await.get(cache_key).cloned() {
        return Ok(schema);
    }

    // Get from DB without holding any locks
    let db_schema = get_from_db(org_id, stream_name, stream_type).await?;
    // if the schema is empty, return an empty schema , Don't write to cache
    if db_schema.fields().is_empty() && db_schema.metadata().is_empty() {
        return Ok(SchemaCache::new(db_schema));
    }
    let schema = SchemaCache::new(db_schema);

    // Only acquire write lock after DB read is complete
    let mut write_guard = STREAM_SCHEMAS_LATEST.write().await;
    // Check again before inserting in case another thread updated while we were reading DB
    if let Some(schema) = write_guard.get(cache_key) {
        Ok(schema.clone())
    } else {
        insert_latest(&mut write_guard, cache_key.to_string(), schema.clone());
        Ok(schema)
    }
}

/// Inserts into the `STREAM_SCHEMAS_LATEST` map behind its write guard, keeping `ORG_USER_STREAMS`.
pub fn insert_latest(
    map: &mut hashbrown::HashMap<String, SchemaCache>,
    key: String,
    schema: SchemaCache,
) {
    insert_counted(map, &ORG_USER_STREAMS, key, schema);
}

/// Removes from the `STREAM_SCHEMAS_LATEST` map behind its write guard, keeping `ORG_USER_STREAMS`.
pub fn remove_latest(map: &mut hashbrown::HashMap<String, SchemaCache>, key: &str) {
    remove_counted(map, &ORG_USER_STREAMS, key);
}

/// Whether the org has a logs, metrics, traces or profiles stream outside the internal ones; O(1).
pub fn org_has_user_stream(org_id: &str) -> bool {
    ORG_USER_STREAMS.contains_key(org_id)
}

/// The org of an `org/type/name` cache key when it names a user-data stream.
pub fn user_data_org(key: &str) -> Option<&str> {
    let mut parts = key.splitn(3, '/');
    let (org_id, stream_type, stream_name) = (parts.next()?, parts.next()?, parts.next()?);
    let stream_type = match stream_type {
        "logs" => StreamType::Logs,
        "metrics" => StreamType::Metrics,
        "traces" => StreamType::Traces,
        "profiles" => StreamType::Profiles,
        _ => return None,
    };
    is_user_data_stream(org_id, stream_name, stream_type).then_some(org_id)
}

/// Streams whose records may name a service: user data, minus the metrics O2 derives from traces.
pub fn is_service_source_stream(stream_type: StreamType, stream_name: &str) -> bool {
    matches!(
        stream_type,
        StreamType::Logs | StreamType::Metrics | StreamType::Traces | StreamType::Profiles
    ) && !config::meta::self_reporting::usage::INTERNAL_STREAM_NAMES.contains(&stream_name)
        && !stream_name.starts_with("_o2_")
        && !(stream_type == StreamType::Metrics
            && stream_name.starts_with(SERVICE_GRAPH_METRICS_PREFIX))
}

pub async fn get_from_db(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Result<Schema> {
    let key = mk_key(org_id, stream_type, stream_name);
    let db = infra_db::get_db().await;
    Ok(match db.get(&key).await {
        Err(e) => {
            if let Error::DbError(DbError::KeyNotExists(_)) = e {
                Schema::empty()
            } else {
                return Err(Error::Message(format!("Error getting schema: {e}")));
            }
        }
        Ok(v) => {
            let schemas: Result<Vec<Schema>> = json::from_slice(&v).map_err(|e| e.into());
            if let Ok(mut schemas) = schemas {
                if schemas.is_empty() {
                    Schema::empty()
                } else {
                    schemas.remove(schemas.len() - 1)
                }
            } else {
                json::from_slice(&v)?
            }
        }
    })
}

/// Sums the versions created at or after `since` across `streams`, excluding each stream's oldest
/// (its creation), under one cache read lock.
pub async fn count_cached_versions_since(
    org_id: &str,
    streams: &[(StreamType, &str)],
    since: i64,
) -> usize {
    let r = STREAM_SCHEMAS.read().await;
    streams
        .iter()
        .map(|(stream_type, stream_name)| {
            let cache_key = format!("{org_id}/{stream_type}/{stream_name}");
            r.get(&cache_key).map_or(0, |versions| {
                let oldest = versions.iter().map(|(t, _)| *t).min();
                let in_window = versions.iter().filter(|(t, _)| *t >= since).count();
                in_window - usize::from(oldest.is_some_and(|t| t >= since))
            })
        })
        .sum()
}

#[tracing::instrument(name = "infra:schema:get_versions", skip_all)]
pub async fn get_versions(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    time_range: Option<(i64, i64)>,
) -> Result<Vec<Schema>> {
    let key = mk_key(org_id, stream_type, stream_name);
    let cache_key = key.strip_prefix(SCHEMA_KEY).unwrap();

    let (min_ts, max_ts) = time_range.unwrap_or_default();
    let mut last_schema_index = None;
    let r = STREAM_SCHEMAS.read().await;
    if let Some(versions) = r.get(cache_key) {
        let mut schemas = Vec::new();

        for (index, (start_dt, data)) in versions.iter().enumerate() {
            if *start_dt >= min_ts && (max_ts == 0 || *start_dt <= max_ts) {
                schemas.push(data.clone());
                if last_schema_index.is_none() {
                    last_schema_index = Some(index);
                }
            }
        }

        if let Some(last_index) = last_schema_index {
            if last_index > 0
                && let Some((_, data)) = versions.get(last_index - 1)
            {
                // older version of schema before start_dt should be added in start
                schemas.insert(0, data.clone());
            }
        } else {
            // this is latest version of schema hence added in end
            schemas.push(versions.last().unwrap().1.clone());
        }

        return Ok(schemas);
    }
    drop(r);

    log::warn!("get_versions: cache missing and get from db for key: {cache_key}");

    let db = infra_db::get_db().await;
    let ret = match db.get(&key).await {
        Err(e) => {
            if let Error::DbError(DbError::KeyNotExists(_)) = e {
                vec![]
            } else {
                return Err(Error::Message(format!(
                    "Error getting schema versions: {e}",
                )));
            }
        }
        Ok(v) => {
            let schemas: Result<Vec<Schema>> = json::from_slice(&v).map_err(|e| e.into());
            if let Ok(schemas) = schemas {
                schemas
            } else {
                vec![json::from_slice(&v)?]
            }
        }
    };
    if ret.is_empty() {
        return Ok(vec![]);
    }

    log::warn!("get_versions: got from db and cache for key: {cache_key}");

    // cache the latest versions
    let latest_schema = ret.last().cloned().unwrap();
    let start_dt = unwrap_stream_start_dt(&latest_schema).unwrap_or(now_micros());
    let schema_versions = vec![(start_dt, latest_schema)];
    let mut w = STREAM_SCHEMAS.write().await;
    w.entry(cache_key.to_string())
        .and_modify(|existing_vec| {
            existing_vec.retain(|(v, _)| schema_versions.iter().all(|(v1, _)| v1 != v));
            existing_vec.extend(schema_versions.clone())
        })
        .or_insert(schema_versions);
    drop(w);

    Ok(ret)
}

pub async fn get_settings(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Option<Arc<StreamSettings>> {
    try_get_settings(org_id, stream_name, stream_type)
        .await
        .ok()
        .flatten()
}

/// [`get_settings`], with a failed schema read as `Err` instead of a stream without settings.
pub async fn try_get_settings(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Result<Option<Arc<StreamSettings>>> {
    let key = format!("{org_id}/{stream_type}/{stream_name}");

    // Try to get from the lock-free snapshot first
    if let Some(settings) = get_stream_settings_atomic(&key) {
        return Ok(Some(settings));
    }

    // Get from DB without holding any locks
    let settings =
        unwrap_stream_settings(&get(org_id, stream_name, stream_type).await?).map(Arc::new);

    // Only acquire write lock if we have settings to update
    if let Some(ref s) = settings {
        // Check cache again before updating as another thread might updated while we reading DB
        let mut w = STREAM_SETTINGS.write().await;
        if !w.contains_key(&key) {
            w.insert(key, s.clone());
            publish_stream_settings(&w);
        }
        drop(w);
    }

    Ok(settings)
}

pub async fn get_flatten_level(org_id: &str, stream_name: &str, stream_type: StreamType) -> u32 {
    if let Some(settings) = get_settings(org_id, stream_name, stream_type).await
        && let Some(level) = settings.flatten_level
        && level > 0
    {
        return level as u32;
    }
    get_config().limit.ingest_flatten_level
}

pub async fn get_is_llm_stream(org_id: &str, stream_name: &str, stream_type: StreamType) -> bool {
    if let Some(settings) = get_settings(org_id, stream_name, stream_type).await {
        return settings.is_llm_stream;
    }
    false
}

pub fn unwrap_stream_settings(schema: &Schema) -> Option<StreamSettings> {
    if schema.metadata().is_empty() {
        return None;
    }
    schema
        .metadata()
        .get("settings")
        .map(|v| StreamSettings::from(v.as_str()))
}

pub fn unwrap_stream_created_at(schema: &Schema) -> Option<i64> {
    schema
        .metadata()
        .get("created_at")
        .and_then(|v| v.parse().ok())
}

pub fn unwrap_stream_start_dt(schema: &Schema) -> Option<i64> {
    schema
        .metadata()
        .get("start_dt")
        .and_then(|v| v.parse().ok())
}

pub fn unwrap_stream_is_derived(schema: &Schema) -> Option<bool> {
    schema
        .metadata()
        .get("is_derived")
        .and_then(|v| v.parse().ok())
}

pub fn get_partition_time_level(stream_type: StreamType) -> PartitionTimeLevel {
    match stream_type {
        // file retention is always hourly for logs, metrics, traces, and profiles
        StreamType::Logs | StreamType::Metrics | StreamType::Traces | StreamType::Profiles => {
            PartitionTimeLevel::Hourly
        }
        // for file list dump streams, we want to compact by daily
        StreamType::Filelist => PartitionTimeLevel::Daily,
        _ => PartitionTimeLevel::default(),
    }
}

/// The level of the stream's day holding `ts`; types without a history stay at the type's level.
pub fn get_partition_time_level_at(
    stream_type: StreamType,
    settings: Option<&StreamSettings>,
    ts: i64,
) -> PartitionTimeLevel {
    settings
        .filter(|_| stream_type.support_dynamic_partition())
        .and_then(|settings| settings.partition_time_level.level_at(ts))
        .unwrap_or_else(|| get_partition_time_level(stream_type))
}

/// Whether the classifier decides the stream's level: its own switch, else its type in the env.
pub fn get_stream_setting_dynamic_partition(
    stream_type: StreamType,
    settings: Option<&StreamSettings>,
) -> bool {
    stream_type.support_dynamic_partition()
        && settings
            .and_then(|settings| settings.partition_time_level.dynamic)
            .unwrap_or_else(|| DYNAMIC_PARTITION_STREAM_TYPES.contains(&stream_type))
}

pub fn get_stream_setting_defined_schema_fields<T: std::borrow::Borrow<StreamSettings>>(
    settings: &Option<T>,
) -> Vec<String> {
    settings
        .as_ref()
        .map(|settings| settings.borrow().defined_schema_fields.clone())
        .unwrap_or_default()
}

// The setting helpers here are generic over `Borrow<StreamSettings>` so
// callers can pass either `&Option<StreamSettings>` or the
// `Option<Arc<StreamSettings>>` returned by [`get_settings`].
pub fn get_stream_setting_fts_fields<T: std::borrow::Borrow<StreamSettings>>(
    settings: &Option<T>,
) -> Vec<String> {
    let default_fields = SQL_FULL_TEXT_SEARCH_FIELDS.clone();
    match settings {
        Some(settings) => {
            let settings = settings.borrow();
            let mut fields = settings.full_text_search_keys.clone();
            // older settings may still list them; validation now rejects both
            fields.retain(|field| field != ORIGINAL_DATA_COL_NAME && field != ALL_VALUES_COL_NAME);
            fields.extend(default_fields);
            if settings.index_all_values {
                fields.push(ALL_VALUES_COL_NAME.to_string());
            }
            fields.sort();
            fields.dedup();
            fields
        }
        None => default_fields,
    }
}

pub fn get_stream_setting_index_fields<T: std::borrow::Borrow<StreamSettings>>(
    settings: &Option<T>,
    stream_type: StreamType,
) -> Vec<String> {
    // Bloom filter is built on top of the secondary index, so every bloom
    // field must also be a secondary-index field. Fold the default bloom
    // fields into the index defaults here; the per-stream configured bloom
    // fields are unioned in the `Some` branch below (defensive for settings
    // persisted before bloom fields were merged into index_fields on update).
    // metrics streams only index the fields their own stream settings ask for
    let default_fields = if stream_type == StreamType::Metrics {
        Vec::new()
    } else {
        let mut fields = SQL_SECONDARY_INDEX_SEARCH_FIELDS.clone();
        fields.extend(BLOOM_FILTER_DEFAULT_FIELDS.clone());
        fields
    };
    let mut fields = match settings {
        Some(settings) => {
            let settings = settings.borrow();
            let mut fields = settings.index_fields.clone();
            fields.extend(default_fields);
            fields.extend(settings.bloom_filter_fields.clone());
            // distinct value fields are secondary index fields while enabled;
            // fields that cannot be indexed (fts / partition keys / reserved) are skipped
            if settings.enable_distinct_fields && !settings.distinct_value_fields.is_empty() {
                let cfg = get_config();
                let reserved = [
                    TIMESTAMP_COL_NAME,
                    cfg.common.column_all.as_str(),
                    ALL_VALUES_COL_NAME,
                    ORIGINAL_DATA_COL_NAME,
                ];
                fields.extend(
                    settings
                        .distinct_value_fields
                        .iter()
                        .map(|field| field.name.clone())
                        .filter(|field| {
                            !settings.full_text_search_keys.contains(field)
                                && !settings
                                    .partition_keys
                                    .iter()
                                    .any(|partition| partition.field == *field)
                                && !reserved.contains(&field.as_str())
                        }),
                );
            }
            fields
        }
        None => default_fields,
    };
    fields.sort();
    fields.dedup();
    fields
}

pub fn get_stream_setting_bloom_filter_fields<T: std::borrow::Borrow<StreamSettings>>(
    settings: &Option<T>,
) -> Vec<String> {
    let default_fields = BLOOM_FILTER_DEFAULT_FIELDS.clone();
    match settings {
        Some(settings) => {
            let settings = settings.borrow();
            let mut fields = settings.bloom_filter_fields.clone();
            fields.extend(default_fields);
            fields.sort();
            fields.dedup();
            fields
        }
        None => default_fields,
    }
}

pub fn get_stream_setting_index_updated_at_for_fields<T: std::borrow::Borrow<StreamSettings>>(
    settings: &Option<T>,
    stream_type: StreamType,
    fields: &[String],
    distinct_fields_updated_at: i64,
) -> i64 {
    if fields.is_empty() {
        return 0;
    }
    let default_updated_at = match settings {
        Some(settings) if settings.borrow().index_updated_at > 0 => {
            settings.borrow().index_updated_at
        }
        _ => BASE_TIME.timestamp_micros(),
    };
    fields
        .iter()
        .map(|f| {
            // metrics files only carry the built-in defaults when a stream setting asked for them
            if stream_type != StreamType::Metrics && SQL_SECONDARY_INDEX_SEARCH_FIELDS.contains(f) {
                BASE_TIME.timestamp_micros()
            } else if let Some(updated_at) = settings
                .as_ref()
                .and_then(|s| s.borrow().index_fields_updated_at.get(f))
                .copied()
            {
                updated_at
            } else if let Some(added_ts) = settings.as_ref().and_then(|s| {
                let s = s.borrow();
                if s.enable_distinct_fields && !s.index_fields.contains(f) {
                    s.distinct_value_fields
                        .iter()
                        .find(|field| field.name == *f)
                        .map(|field| field.added_ts.max(distinct_fields_updated_at))
                } else {
                    None
                }
            }) {
                added_ts
            } else {
                default_updated_at
            }
        })
        .max()
        .unwrap_or(default_updated_at)
}

pub async fn merge(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    schema: &Schema,
    min_ts: Option<i64>,
) -> Result<Option<(Schema, Vec<Field>)>> {
    let merged = merge_with_change(org_id, stream_name, stream_type, schema, min_ts).await?;
    Ok(merged.map(|(schema, delta, _)| (schema, delta)))
}

/// [merge], also saying whether it created or changed the stored schema.
pub async fn merge_with_change(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    schema: &Schema,
    min_ts: Option<i64>,
) -> Result<Option<(Schema, Vec<Field>, MergeChange)>> {
    let stream_name = stream_name.trim();
    if stream_name.is_empty() {
        return Ok(None);
    }
    let start_dt = min_ts;
    // build_key drops a zero start_dt, so a new schema row must get a real one
    let create_start_dt = min_ts
        .filter(|min_ts| *min_ts > 0)
        .unwrap_or_else(|| Utc::now().timestamp_micros());
    let key = mk_key(org_id, stream_type, stream_name);
    let inferred_schema = schema.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let db = infra_db::get_db().await;
    db.get_for_update(
        &key.clone(),
        infra_db::NEED_WATCH,
        None,
        Box::new(move |value| {
            match value {
                None => Ok(Some((
                    None,
                    Some((
                        key,
                        json::to_vec(&vec![{
                            // there is no schema, just set the new schema
                            let schema_metadata = inferred_schema.metadata();
                            let inferred_schema = if schema_metadata.contains_key("created_at")
                                && schema_metadata.contains_key("start_dt")
                            {
                                inferred_schema
                            } else {
                                let mut schema_metadata = inferred_schema.metadata().clone();
                                if !schema_metadata.contains_key("created_at") {
                                    schema_metadata.insert(
                                        "created_at".to_string(),
                                        create_start_dt.to_string(),
                                    );
                                }
                                if !schema_metadata.contains_key("start_dt") {
                                    schema_metadata.insert(
                                        "start_dt".to_string(),
                                        create_start_dt.to_string(),
                                    );
                                }
                                inferred_schema.with_metadata(schema_metadata)
                            };
                            tx.send(Some((
                                inferred_schema.clone(),
                                vec![],
                                MergeChange::Created,
                            )))
                            .unwrap();
                            inferred_schema
                        }])
                        .unwrap()
                        .into(),
                        Some(create_start_dt),
                    )),
                ))),
                Some(value) => {
                    // there is schema, merge the schema
                    // parse latest schema
                    let mut schemas: Vec<Schema> = json::from_slice(&value)?;
                    let latest_schema = match schemas.last_mut() {
                        Some(s) => s,
                        None => {
                            return Err(Error::Message(format!(
                                "Error parsing latest schema for schema: {key}"
                            )));
                        }
                    };
                    // merge schema
                    let (is_schema_changed, field_datatype_delta, merged_fields) =
                        get_merge_schema_changes(latest_schema, &inferred_schema);

                    if !is_schema_changed {
                        tx.send(Some((
                            latest_schema.clone(),
                            field_datatype_delta,
                            MergeChange::Unchanged,
                        )))
                        .unwrap();
                        return Ok(None); // no change, return
                    }
                    let metadata = latest_schema.metadata().clone();
                    let final_schema = Schema::new(merged_fields).with_metadata(metadata);

                    // Casting of data to existing schema isnt new version, we remove records
                    // with zo_cast metadata
                    let schema_version_changes = field_datatype_delta
                        .iter()
                        .filter(|f| f.metadata().get("zo_cast").is_none())
                        .collect::<Vec<_>>();
                    let need_new_version = !schema_version_changes.is_empty();

                    if need_new_version
                        && let Some(start_dt) = start_dt.filter(|start_dt| *start_dt > 0)
                    {
                        // Latest is the version with the greatest start, so a back-filled change
                        // must start after the current latest or readers keep the narrower type.
                        let latest_start =
                            unwrap_stream_start_dt(latest_schema).unwrap_or_default();
                        let start_dt = if start_dt > latest_start {
                            start_dt
                        } else {
                            now_micros().max(latest_start.saturating_add(1))
                        };
                        // update old version end_dt
                        let mut metadata = latest_schema.metadata().clone();
                        metadata.insert("end_dt".to_string(), start_dt.to_string());
                        let prev_schema = vec![latest_schema.clone().with_metadata(metadata)];
                        let mut new_metadata = latest_schema.metadata().clone();
                        new_metadata.insert("start_dt".to_string(), start_dt.to_string());
                        let final_schema = final_schema.with_metadata(new_metadata);
                        let new_schema = vec![final_schema.clone()];
                        tx.send(Some((
                            final_schema,
                            field_datatype_delta,
                            MergeChange::Updated,
                        )))
                        .unwrap();
                        Ok(Some((
                            Some(json::to_vec(&prev_schema).unwrap().into()),
                            Some((
                                key,
                                json::to_vec(&new_schema).unwrap().into(),
                                Some(start_dt),
                            )),
                        )))
                    } else {
                        // just update the latest schema
                        tx.send(Some((
                            final_schema.clone(),
                            field_datatype_delta,
                            MergeChange::Updated,
                        )))
                        .unwrap();
                        Ok(Some((
                            Some(json::to_vec(&vec![final_schema]).unwrap().into()),
                            None,
                        )))
                    }
                }
            }
        }),
    )
    .await?;
    rx.await.map_err(|e| Error::Message(e.to_string()))
}

/// Appends to the stored latest schema only the fields it lacks, under the schema row's update
/// lock, so a field another writer created meanwhile keeps its type.
/// `refuse` judges the locked schema first, so a settings change made meanwhile is honoured.
pub async fn add_missing_fields<R: Send + 'static>(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    fields: Vec<Field>,
    refuse: impl FnOnce(&Schema) -> Option<R> + Send + 'static,
) -> Result<FieldsAdded<R>> {
    let key = mk_key(org_id, stream_type, stream_name);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let db = infra_db::get_db().await;
    db.get_for_update(
        &key.clone(),
        infra_db::NEED_WATCH,
        None,
        Box::new(move |value| {
            let Some(value) = value else {
                return Err(Error::Message(format!("no schema for {key}")));
            };
            let mut schemas: Vec<Schema> = json::from_slice(&value)?;
            let Some(latest) = schemas.last_mut() else {
                return Err(Error::Message(format!(
                    "Error parsing latest schema for schema: {key}"
                )));
            };
            if let Some(refusal) = refuse(latest) {
                let _ = tx.send(FieldsAdded::Refused(refusal));
                return Ok(None);
            }
            let added = missing_fields(latest, &fields);
            let write = (!added.is_empty()).then(|| {
                let mut merged: Vec<Field> =
                    latest.fields().iter().map(|f| f.as_ref().clone()).collect();
                merged.extend(added.iter().cloned());
                merged.sort_by(|a, b| a.name().cmp(b.name()));
                Schema::new(merged).with_metadata(latest.metadata().clone())
            });
            let stored_schema = write.as_ref().unwrap_or(latest);
            let stored = fields
                .iter()
                .filter_map(|f| stored_schema.field_with_name(f.name()).ok().cloned())
                .collect();
            let _ = tx.send(FieldsAdded::Done { added, stored });
            Ok(write.map(|schema| (Some(json::to_vec(&vec![schema]).unwrap().into()), None)))
        }),
    )
    .await?;
    rx.await.map_err(|e| Error::Message(e.to_string()))
}

/// The fields `schema` does not have yet, the first spelling of each name winning.
pub fn missing_fields(schema: &Schema, fields: &[Field]) -> Vec<Field> {
    let mut out: Vec<Field> = Vec::new();
    for field in fields {
        if schema.field_with_name(field.name()).is_err()
            && !out.iter().any(|f| f.name() == field.name())
        {
            out.push(field.clone());
        }
    }
    out
}

pub async fn update_setting(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    metadata: impl Into<Metadata>,
) -> Result<()> {
    update_setting_with_change(org_id, stream_name, stream_type, metadata).await?;
    Ok(())
}

/// [update_setting], also saying whether it created the stream's schema row.
pub async fn update_setting_with_change(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    metadata: impl Into<Metadata>,
) -> Result<bool> {
    let metadata = metadata.into();
    let stream_name = stream_name.trim();
    if stream_name.is_empty() {
        return Ok(false);
    }
    let key = mk_key(org_id, stream_type, stream_name);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let db = infra_db::get_db().await;
    db.get_for_update(
        &key.clone(),
        infra_db::NEED_WATCH,
        None,
        Box::new(move |value| {
            let (latest_schema, not_exists) = match value {
                None => (Schema::empty(), true),
                Some(value) => {
                    let mut schemas: Vec<Schema> = json::from_slice(&value)?;
                    if schemas.is_empty() {
                        (Schema::empty(), false)
                    } else {
                        (schemas.remove(schemas.len() - 1), false)
                    }
                }
            };
            let mut schema_metadata = latest_schema.metadata().clone();
            for (k, v) in metadata.iter() {
                schema_metadata.insert(k.clone(), v.clone());
            }
            let start_dt = schema_metadata
                .get("created_at")
                .and_then(|created_at| created_at.parse::<i64>().ok())
                .filter(|created_at| *created_at > 0)
                .unwrap_or_else(|| Utc::now().timestamp_micros());
            if !schema_metadata.contains_key("created_at") {
                schema_metadata.insert("created_at".to_string(), start_dt.to_string());
            }
            if !schema_metadata.contains_key("start_dt") {
                schema_metadata.insert("start_dt".to_string(), start_dt.to_string());
            }
            tx.send(not_exists).ok();
            // concurrent requests describe the same stream, and every write reloads it on all nodes
            if schema_metadata == *latest_schema.metadata() {
                return Ok(None);
            }
            let new_schema = vec![latest_schema.with_metadata(schema_metadata)];
            if not_exists {
                Ok(Some((
                    None,
                    Some((
                        key,
                        json::to_vec(&new_schema).unwrap().into(),
                        Some(start_dt),
                    )),
                )))
            } else {
                Ok(Some((
                    Some(json::to_vec(&new_schema).unwrap().into()),
                    None,
                )))
            }
        }),
    )
    .await?;
    rx.await.map_err(|e| Error::Message(e.to_string()))
}

pub async fn delete_fields(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    deleted_fields: Vec<String>,
) -> Result<()> {
    let key = mk_key(org_id, stream_type, stream_name);
    let db = infra_db::get_db().await;
    db.get_for_update(
        &key.clone(),
        infra_db::NEED_WATCH,
        None,
        Box::new(move |value| {
            let Some(value) = value else {
                return Ok(None);
            };
            let mut schemas: Vec<Schema> = json::from_slice(&value)?;
            let latest_schema = if schemas.is_empty() {
                return Ok(None);
            } else {
                schemas.remove(schemas.len() - 1)
            };
            let start_dt = Utc::now().timestamp_micros();
            // update previous version schema
            let mut latest_metadata = latest_schema.metadata().clone();
            latest_metadata.insert("end_dt".to_string(), start_dt.to_string());
            let prev_schema = vec![latest_schema.clone().with_metadata(latest_metadata)];
            // new version schema
            let mut new_metadata = latest_schema.metadata().clone();
            new_metadata.insert("start_dt".to_string(), start_dt.to_string());
            let fields = latest_schema
                .fields()
                .iter()
                .filter_map(|f| {
                    if deleted_fields.contains(&f.name().to_string()) {
                        None
                    } else {
                        Some(f.clone())
                    }
                })
                .collect::<Vec<_>>();

            let mut settings = unwrap_stream_settings(&latest_schema).unwrap_or_default();

            settings
                .defined_schema_fields
                .retain(|f| !deleted_fields.contains(f));

            new_metadata.insert("settings".to_string(), json::to_string(&settings).unwrap());
            let new_schema = vec![Schema::new_with_metadata(fields, new_metadata)];
            Ok(Some((
                Some(json::to_vec(&prev_schema).unwrap().into()),
                Some((
                    key,
                    json::to_vec(&new_schema).unwrap().into(),
                    Some(start_dt),
                )),
            )))
        }),
    )
    .await?;

    Ok(())
}

pub async fn delete(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    start_dt: Option<i64>,
) -> Result<()> {
    let key = format!("{SCHEMA_KEY}{org_id}/{stream_type}/{stream_name}");
    let db = infra_db::get_db().await;
    match db.delete(&key, false, infra_db::NEED_WATCH, start_dt).await {
        Ok(_) => {}
        Err(e) => {
            log::error!("Error deleting schema: {e}");
            return Err(Error::Message(format!("Error deleting schema: {e}")));
        }
    }
    Ok(())
}

pub fn get_merge_schema_changes(
    schema: &Schema,
    inferred_schema: &Schema,
) -> (bool, Vec<Field>, Vec<Field>) {
    let mut is_schema_changed = false;
    let mut field_datatype_delta: Vec<_> = vec![];

    let mut merged_fields = schema.fields().iter().collect::<Vec<_>>();
    let mut merged_fields_chk = hashbrown::HashMap::with_capacity(merged_fields.len());
    for (i, f) in merged_fields.iter().enumerate() {
        merged_fields_chk.insert(f.name(), i);
    }

    for item in inferred_schema.fields.iter() {
        let item_name = item.name();
        let item_data_type = item.data_type();

        match merged_fields_chk.get(item_name) {
            None => {
                is_schema_changed = true;
                merged_fields.push(item);
                merged_fields_chk.insert(item_name, merged_fields.len() - 1);
            }
            Some(idx) => {
                let existing_field = &merged_fields[*idx];
                if existing_field.data_type() != item_data_type {
                    if is_widening_conversion(existing_field.data_type(), item_data_type) {
                        is_schema_changed = true;
                        merged_fields[*idx] = item;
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
    if !is_schema_changed {
        (false, field_datatype_delta, vec![])
    } else {
        let mut merged_fields = merged_fields
            .into_iter()
            .map(|f| f.as_ref().clone())
            .collect::<Vec<_>>();
        merged_fields.sort_by(|a, b| a.name().cmp(b.name()));
        (true, field_datatype_delta, merged_fields)
    }
}

/// The outcome of [add_missing_fields].
#[derive(Debug, PartialEq)]
pub enum FieldsAdded<R> {
    /// The locked schema's own check turned the request down; nothing was written.
    Refused(R),
    /// `added` were appended; `stored` is every requested field as the schema now holds it.
    Done {
        added: Vec<Field>,
        stored: Vec<Field>,
    },
}

#[derive(Clone, Debug, Serialize)]
pub struct SchemaCache {
    schema: SchemaRef,
    // Arc so cloning a cached entry does not deep-copy the field index,
    // which can hold thousands of entries for wide streams
    fields_map: Arc<HashMap<String, usize>>,
    hash_key: String,
    is_derived: bool,
}

impl SchemaCache {
    pub fn new(schema: Schema) -> Self {
        Self::new_from_arc(Arc::new(schema))
    }

    pub fn new_from_arc(schema: Arc<Schema>) -> Self {
        let hash_key = schema.hash_key();
        let fields_map = Arc::new(
            schema
                .fields()
                .iter()
                .enumerate()
                .map(|(i, f)| (f.name().to_owned(), i))
                .collect(),
        );
        Self {
            schema,
            fields_map,
            hash_key,
            is_derived: false,
        }
    }

    pub fn hash_key(&self) -> &str {
        &self.hash_key
    }

    pub fn schema(&self) -> &Arc<Schema> {
        &self.schema
    }

    pub fn fields_map(&self) -> &HashMap<String, usize> {
        &self.fields_map
    }

    pub fn contains_field(&self, field_name: &str) -> bool {
        self.fields_map.contains_key(field_name)
    }

    pub fn field_with_name(&self, field_name: &str) -> Option<&FieldRef> {
        self.fields_map
            .get(field_name)
            .and_then(|i| self.schema.fields().get(*i))
    }

    pub fn size(&self) -> usize {
        let mut size = std::mem::size_of::<SchemaRef>() + self.schema.size();
        size += std::mem::size_of::<HashMap<String, usize>>();
        for key in self.fields_map.keys() {
            size += std::mem::size_of::<String>() + key.len();
            size += std::mem::size_of::<usize>();
        }
        size += std::mem::size_of::<String>() + self.hash_key.len();
        size
    }

    pub fn is_empty(&self) -> bool {
        self.fields_map.is_empty()
    }
}

impl MemorySize for SchemaCache {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<SchemaCache>()
            + self.schema.size()
            + self.fields_map.mem_size()
            + self.hash_key.mem_size()
    }
}

pub fn is_widening_conversion(from: &DataType, to: &DataType) -> bool {
    let allowed_type = match from {
        DataType::Boolean => vec![
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::Int8,
            DataType::Int16,
            DataType::Int32,
            DataType::Int64,
            DataType::Float16,
            DataType::Float32,
            DataType::Float64,
        ],
        DataType::Int8 => vec![
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::Int16,
            DataType::Int32,
            DataType::Int64,
            DataType::Float16,
            DataType::Float32,
            DataType::Float64,
        ],
        DataType::Int16 => vec![
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::Int32,
            DataType::Int64,
            DataType::Float16,
            DataType::Float32,
            DataType::Float64,
        ],
        DataType::Int32 => vec![
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::Int64,
            DataType::UInt32,
            DataType::UInt64,
            DataType::Float32,
            DataType::Float64,
        ],
        DataType::Int64 => vec![
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::UInt64,
            DataType::Float64,
        ],
        DataType::UInt8 => vec![
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::UInt16,
            DataType::UInt32,
            DataType::UInt64,
        ],
        DataType::UInt16 => vec![
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::UInt32,
            DataType::UInt64,
        ],
        DataType::UInt32 => vec![DataType::Utf8, DataType::LargeUtf8, DataType::UInt64],
        DataType::UInt64 => vec![DataType::Utf8, DataType::LargeUtf8],
        DataType::Float16 => vec![
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::Float32,
            DataType::Float64,
        ],
        DataType::Float32 => vec![DataType::Utf8, DataType::LargeUtf8, DataType::Float64],
        DataType::Float64 => vec![DataType::Utf8, DataType::LargeUtf8],
        DataType::Utf8 => vec![DataType::LargeUtf8],
        DataType::LargeUtf8 => vec![DataType::LargeUtf8],
        _ => vec![DataType::Utf8],
    };
    allowed_type.contains(to)
}

fn insert_counted(
    map: &mut hashbrown::HashMap<String, SchemaCache>,
    index: &RwHashMap<String, u32>,
    key: String,
    schema: SchemaCache,
) {
    match map.entry(key) {
        hashbrown::hash_map::Entry::Occupied(mut entry) => {
            entry.insert(schema);
        }
        hashbrown::hash_map::Entry::Vacant(entry) => {
            if let Some(org_id) = user_data_org(entry.key()) {
                match index.get_mut(org_id) {
                    Some(mut count) => *count += 1,
                    None => {
                        index.insert(org_id.to_string(), 1);
                    }
                }
            }
            entry.insert(schema);
        }
    }
}

fn remove_counted(
    map: &mut hashbrown::HashMap<String, SchemaCache>,
    index: &RwHashMap<String, u32>,
    key: &str,
) {
    if map.remove(key).is_none() {
        return;
    }
    let Some(org_id) = user_data_org(key) else {
        return;
    };
    let emptied = index.get_mut(org_id).is_some_and(|mut count| {
        *count = count.saturating_sub(1);
        *count == 0
    });
    if emptied {
        index.remove_if(org_id, |_, count| *count == 0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_update_setting_writes_nothing_when_nothing_changes() {
        infra_db::create_table().await.unwrap();
        let (org, name, stream_type) = ("unchanged_setting_org", "s", StreamType::Metrics);
        let set = |k: &str, v: &str| Metadata::from([(k.to_string(), v.to_string())]);
        let fields = vec![Field::new("value", DataType::Float64, true)];
        let created = Schema::new(fields).with_metadata(set("created_at", "7"));

        let key = mk_key(org, stream_type, name);
        let db = infra_db::get_db().await;
        let mut schemas = vec![created];
        for (metadata, unchanged) in [
            (set("k", "v"), false),
            (set("k", "v"), true),
            (set("k", "v2"), false),
        ] {
            // a write stores the bare JSON, so a trailing space survives only when there is none
            let before = bytes::Bytes::from(json::to_string(&schemas).unwrap() + " ");
            db.put(&key, before.clone(), infra_db::NO_NEED_WATCH, None)
                .await
                .unwrap();
            update_setting(org, name, stream_type, metadata.clone())
                .await
                .unwrap();
            let after = db.get(&key).await.unwrap();
            assert_eq!(after == before, unchanged, "{metadata:?}");
            schemas = json::from_slice(&after).unwrap();
        }
        assert_eq!(schemas[0].fields().len(), 1);
        assert_eq!(schemas[0].metadata()["start_dt"], "7");
        assert_eq!(schemas[0].metadata()["k"], "v2");
    }

    #[test]
    fn test_missing_fields_never_retypes_an_existing_field() {
        let schema = Schema::new(vec![Field::new("event_id", DataType::Int64, true)]);
        let wanted = vec![
            Field::new("event_id", DataType::Utf8, true),
            Field::new("eventtype", DataType::Utf8, true),
            Field::new("eventtype", DataType::Int64, true),
        ];
        let added = missing_fields(&schema, &wanted);
        assert_eq!(added, vec![Field::new("eventtype", DataType::Utf8, true)]);
    }

    #[tokio::test]
    async fn test_count_cached_versions_since_skips_creation_and_includes_boundary() {
        let schema = Schema::empty();
        let versions = vec![
            (100, schema.clone()),
            (200, schema.clone()),
            (300, schema.clone()),
        ];
        {
            let mut w = STREAM_SCHEMAS.write().await;
            w.insert("count_versions_org/logs/three".to_string(), versions);
            w.insert(
                "count_versions_org/logs/one".to_string(),
                vec![(300, schema)],
            );
        }
        let count = |name: &'static str, since: i64| async move {
            count_cached_versions_since("count_versions_org", &[(StreamType::Logs, name)], since)
                .await
        };
        assert_eq!(count("three", 200).await, 2);
        assert_eq!(count("three", 201).await, 1);
        assert_eq!(count("three", 0).await, 2);
        assert_eq!(count("one", 0).await, 0);
        assert_eq!(count("one", 300).await, 0);
        assert_eq!(count("missing", 0).await, 0);

        let all = [
            (StreamType::Logs, "three"),
            (StreamType::Logs, "one"),
            (StreamType::Logs, "missing"),
        ];
        assert_eq!(
            count_cached_versions_since("count_versions_org", &all, 0).await,
            2
        );
        assert_eq!(
            count_cached_versions_since("count_versions_org", &[], 0).await,
            0
        );
    }

    #[tokio::test]
    async fn test_stream_settings_mutation_api() {
        // unique org prefix so the shared global caches can host parallel tests
        let key1 = "settings_api_test_org/logs/s1".to_string();
        let key2 = "settings_api_test_org/logs/s2".to_string();

        let s1 = Arc::new(StreamSettings {
            data_retention: 7,
            ..Default::default()
        });
        put_stream_settings(key1.clone(), s1.clone()).await;
        let got = get_stream_settings_atomic(&key1).unwrap();
        assert_eq!(got.data_retention, 7);
        // the snapshot shares the value, it does not deep-copy it
        assert!(Arc::ptr_eq(&got, &s1));

        put_stream_settings_batch(vec![
            (
                key1.clone(),
                Arc::new(StreamSettings {
                    data_retention: 30,
                    ..Default::default()
                }),
            ),
            (key2.clone(), Arc::new(StreamSettings::default())),
        ])
        .await;
        assert_eq!(
            get_stream_settings_atomic(&key1).unwrap().data_retention,
            30
        );
        assert!(get_stream_settings_atomic(&key2).is_some());

        remove_stream_settings(&key1).await;
        assert!(get_stream_settings_atomic(&key1).is_none());
        // removing one key republishes without dropping the others
        assert!(get_stream_settings_atomic(&key2).is_some());
        remove_stream_settings(&key2).await;
        assert!(get_stream_settings_atomic(&key2).is_none());
    }

    #[tokio::test]
    async fn list_stream_settings_keys_holds_only_one_orgs_keys() {
        let keys = [
            "settings_keys_org/logs/a",
            "settings_keys_org/metrics/b",
            "settings_keys_org2/logs/c",
            "settings_keys_orgx/logs/d",
        ];
        put_stream_settings_batch(
            keys.iter()
                .map(|key| (key.to_string(), Arc::default()))
                .collect(),
        )
        .await;
        let mut listed = list_stream_settings_keys("settings_keys_org");
        listed.sort();
        assert_eq!(
            listed,
            ["settings_keys_org/logs/a", "settings_keys_org/metrics/b"]
        );
        remove_stream_settings(keys[0]).await;
        assert_eq!(
            list_stream_settings_keys("settings_keys_org"),
            ["settings_keys_org/metrics/b"]
        );
        for key in &keys[1..] {
            remove_stream_settings(key).await;
        }
        assert!(list_stream_settings_keys("settings_keys_org").is_empty());
    }

    #[test]
    fn test_get_stream_setting_fts_fields() {
        let schema = Schema::new(vec![Field::new("f.c", DataType::Int32, false)]);
        let settings = unwrap_stream_settings(&schema);
        let res = get_stream_setting_fts_fields(&settings);
        assert!(!res.is_empty());
    }

    #[test]
    fn test_mk_key() {
        let key = mk_key("test_org", StreamType::Logs, "test_stream");
        assert_eq!(key, "/schema/test_org/logs/test_stream");

        let key = mk_key("org123", StreamType::Metrics, "metrics_stream");
        assert_eq!(key, "/schema/org123/metrics/metrics_stream");

        let key = mk_key("org_id", StreamType::Traces, "trace_data");
        assert_eq!(key, "/schema/org_id/traces/trace_data");
    }

    #[test]
    fn test_unwrap_stream_settings() {
        // Test with empty metadata
        let schema = Schema::new(vec![Field::new("field1", DataType::Int32, false)]);
        let settings = unwrap_stream_settings(&schema);
        assert!(settings.is_none());

        // Test with settings in metadata
        let mut metadata = HashMap::new();
        let stream_settings = StreamSettings::default();
        metadata.insert(
            "settings".to_string(),
            json::to_string(&stream_settings).unwrap(),
        );
        let schema =
            Schema::new(vec![Field::new("field1", DataType::Int32, false)]).with_metadata(metadata);
        let settings = unwrap_stream_settings(&schema);
        assert!(settings.is_some());
    }

    #[test]
    fn test_first_settings_save_keeps_env_approx_partition() {
        let saved = config::CONFIG.load_full();
        let mut cfg = config::Config::init().unwrap();
        cfg.common.use_stream_settings_for_partitions_enabled = true;
        config::CONFIG.store(Arc::new(cfg));

        let schema = Schema::new(vec![Field::new("field1", DataType::Int32, false)]);
        let settings = unwrap_stream_settings(&schema).unwrap_or_default();
        let metadata =
            HashMap::from([("settings".to_string(), json::to_string(&settings).unwrap())]);
        let reloaded = unwrap_stream_settings(&schema.with_metadata(metadata)).unwrap();

        config::CONFIG.store(saved);
        assert!(reloaded.approx_partition);
    }

    #[test]
    fn test_unwrap_stream_created_at() {
        // Test with created_at in metadata
        let mut metadata = HashMap::new();
        metadata.insert("created_at".to_string(), "1234567890".to_string());
        let schema =
            Schema::new(vec![Field::new("field1", DataType::Int32, false)]).with_metadata(metadata);
        let created_at = unwrap_stream_created_at(&schema);
        assert_eq!(created_at, Some(1234567890));

        // Test without created_at
        let schema = Schema::new(vec![Field::new("field1", DataType::Int32, false)]);
        let created_at = unwrap_stream_created_at(&schema);
        assert!(created_at.is_none());

        // Test with invalid created_at
        let mut metadata = HashMap::new();
        metadata.insert("created_at".to_string(), "invalid".to_string());
        let schema =
            Schema::new(vec![Field::new("field1", DataType::Int32, false)]).with_metadata(metadata);
        let created_at = unwrap_stream_created_at(&schema);
        assert!(created_at.is_none());
    }

    #[test]
    fn test_unwrap_stream_start_dt() {
        // Test with start_dt in metadata
        let mut metadata = HashMap::new();
        metadata.insert("start_dt".to_string(), "9876543210".to_string());
        let schema =
            Schema::new(vec![Field::new("field1", DataType::Int32, false)]).with_metadata(metadata);
        let start_dt = unwrap_stream_start_dt(&schema);
        assert_eq!(start_dt, Some(9876543210));

        // Test without start_dt
        let schema = Schema::new(vec![Field::new("field1", DataType::Int32, false)]);
        let start_dt = unwrap_stream_start_dt(&schema);
        assert!(start_dt.is_none());
    }

    #[test]
    fn test_unwrap_stream_is_derived() {
        // Test with is_derived = true
        let mut metadata = HashMap::new();
        metadata.insert("is_derived".to_string(), "true".to_string());
        let schema =
            Schema::new(vec![Field::new("field1", DataType::Int32, false)]).with_metadata(metadata);
        let is_derived = unwrap_stream_is_derived(&schema);
        assert_eq!(is_derived, Some(true));

        // Test with is_derived = false
        let mut metadata = HashMap::new();
        metadata.insert("is_derived".to_string(), "false".to_string());
        let schema =
            Schema::new(vec![Field::new("field1", DataType::Int32, false)]).with_metadata(metadata);
        let is_derived = unwrap_stream_is_derived(&schema);
        assert_eq!(is_derived, Some(false));

        // Test without is_derived
        let schema = Schema::new(vec![Field::new("field1", DataType::Int32, false)]);
        let is_derived = unwrap_stream_is_derived(&schema);
        assert!(is_derived.is_none());
    }

    #[test]
    fn test_get_partition_time_level() {
        // Test with specific level
        let level = get_partition_time_level(StreamType::Logs);
        assert_eq!(level, PartitionTimeLevel::Hourly);

        // Traces also always hourly
        let level = get_partition_time_level(StreamType::Traces);
        assert_eq!(level, PartitionTimeLevel::Hourly);

        // Metrics also always hourly
        let level = get_partition_time_level(StreamType::Metrics);
        assert_eq!(level, PartitionTimeLevel::Hourly);

        // Test Filelist stream type
        let level = get_partition_time_level(StreamType::Filelist);
        assert_eq!(level, PartitionTimeLevel::Daily);
    }

    #[test]
    fn test_get_stream_setting_defined_schema_fields() {
        // Test with None
        let fields = get_stream_setting_defined_schema_fields(&None::<StreamSettings>);
        assert!(fields.is_empty());

        // Test with Some settings
        let settings = StreamSettings {
            defined_schema_fields: vec!["field1".to_string(), "field2".to_string()],
            ..Default::default()
        };
        let fields = get_stream_setting_defined_schema_fields(&Some(settings));
        assert_eq!(fields.len(), 2);
        assert!(fields.iter().any(|i| i == "field1"));
        assert!(fields.iter().any(|i| i == "field2"));
    }

    #[test]
    fn test_get_stream_setting_fts_fields_with_settings() {
        // Test with custom FTS fields
        let settings = StreamSettings {
            full_text_search_keys: vec![
                "custom_field".to_string(),
                ORIGINAL_DATA_COL_NAME.to_string(),
            ],
            store_original_data: true,
            index_all_values: true,
            ..Default::default()
        };

        let fields = get_stream_setting_fts_fields(&Some(settings));
        assert!(fields.iter().any(|i| i == "custom_field"));
        assert!(!fields.iter().any(|i| i == ORIGINAL_DATA_COL_NAME));
        assert!(fields.iter().any(|i| i == ALL_VALUES_COL_NAME));

        // Verify no duplicates
        let unique_count = fields.iter().collect::<hashbrown::HashSet<_>>().len();
        assert_eq!(unique_count, fields.len());
    }

    #[test]
    fn test_get_stream_setting_index_fields() {
        // Test with None
        let fields = get_stream_setting_index_fields(&None::<StreamSettings>, StreamType::Logs);
        assert!(!fields.is_empty()); // Should have default fields

        // Test with custom index fields
        let settings = StreamSettings {
            index_fields: vec!["index_field1".to_string(), "index_field2".to_string()],
            ..Default::default()
        };
        let fields = get_stream_setting_index_fields(&Some(settings), StreamType::Logs);
        assert!(fields.iter().any(|i| i == "index_field1"));
        assert!(fields.iter().any(|i| i == "index_field2"));

        // Verify no duplicates
        let unique_count = fields.iter().collect::<hashbrown::HashSet<_>>().len();
        assert_eq!(unique_count, fields.len());
    }

    #[test]
    fn test_get_stream_setting_index_fields_metrics_skip_defaults() {
        let fields = get_stream_setting_index_fields(&None::<StreamSettings>, StreamType::Metrics);
        assert!(fields.is_empty());

        // explicit per-stream settings still apply to metrics
        let settings = StreamSettings {
            index_fields: vec!["service_name".to_string()],
            bloom_filter_fields: vec!["trace_id".to_string()],
            ..Default::default()
        };
        let fields = get_stream_setting_index_fields(&Some(settings), StreamType::Metrics);
        assert!(fields.iter().any(|i| i == "service_name"));
        assert!(fields.iter().any(|i| i == "trace_id"));
    }

    #[test]
    fn test_get_stream_setting_bloom_filter_fields() {
        // Test with None: returns the configured default fields (empty unless
        // ZO_BLOOM_FILTER_DEFAULT_FIELDS is set)
        let fields = get_stream_setting_bloom_filter_fields(&None::<StreamSettings>);
        assert_eq!(fields, BLOOM_FILTER_DEFAULT_FIELDS.clone());

        // Test with custom bloom filter fields
        let settings = StreamSettings {
            bloom_filter_fields: vec!["bloom_field".to_string()],
            ..Default::default()
        };
        let fields = get_stream_setting_bloom_filter_fields(&Some(settings));
        assert!(fields.iter().any(|i| i == "bloom_field"));

        // Verify no duplicates
        let unique_count = fields.iter().collect::<hashbrown::HashSet<_>>().len();
        assert_eq!(unique_count, fields.len());
    }

    #[test]
    fn test_get_stream_setting_index_fields_includes_distinct_fields() {
        use config::meta::stream::{DistinctField, StreamPartition};

        let make_distinct = |name: &str| DistinctField {
            name: name.to_string(),
            added_ts: 1,
        };
        let settings = StreamSettings {
            index_fields: vec!["index_field".to_string()],
            full_text_search_keys: vec!["fts".to_string()],
            partition_keys: vec![StreamPartition::new("pk")],
            distinct_value_fields: vec![
                make_distinct("svc"),
                // full text search keys cannot be secondary index fields
                make_distinct("fts"),
                // partition keys cannot be secondary index fields
                make_distinct("pk"),
                // reserved columns cannot be secondary index fields
                make_distinct(TIMESTAMP_COL_NAME),
            ],
            ..Default::default()
        };

        let fields = get_stream_setting_index_fields(&Some(settings.clone()), StreamType::Logs);
        assert!(fields.iter().any(|i| i == "index_field"));
        assert!(fields.iter().any(|i| i == "svc"));
        assert!(!fields.iter().any(|i| i == "fts"));
        assert!(!fields.iter().any(|i| i == "pk"));
        assert!(!fields.iter().any(|i| i == TIMESTAMP_COL_NAME));
        let unique_count = fields.iter().collect::<hashbrown::HashSet<_>>().len();
        assert_eq!(unique_count, fields.len());

        // distinct fields are not index fields when the feature is disabled
        let settings = StreamSettings {
            enable_distinct_fields: false,
            ..settings
        };
        let fields = get_stream_setting_index_fields(&Some(settings), StreamType::Logs);
        assert!(fields.iter().any(|i| i == "index_field"));
        assert!(!fields.iter().any(|i| i == "svc"));
    }

    #[test]
    fn test_get_stream_setting_index_updated_at_for_distinct_fields() {
        use config::meta::stream::DistinctField;

        let added_ts = 1_755_000_000_000_000;
        let settings = StreamSettings {
            index_updated_at: 1_750_000_000_000_000,
            distinct_value_fields: vec![DistinctField {
                name: "svc".to_string(),
                added_ts,
            }],
            ..Default::default()
        };

        // a distinct-only field is indexed since its added_ts
        let fields = vec!["svc".to_string()];
        let result = get_stream_setting_index_updated_at_for_fields(
            &Some(settings.clone()),
            StreamType::Logs,
            &fields,
            0,
        );
        assert_eq!(result, added_ts);

        // but never before the release-wide distinct fields cutoff
        let cutoff = added_ts + 1_000_000;
        let result = get_stream_setting_index_updated_at_for_fields(
            &Some(settings.clone()),
            StreamType::Logs,
            &fields,
            cutoff,
        );
        assert_eq!(result, cutoff);

        // a field also present in index_fields keeps the index semantics
        let settings_both = StreamSettings {
            index_fields: vec!["svc".to_string()],
            ..settings.clone()
        };
        let result = get_stream_setting_index_updated_at_for_fields(
            &Some(settings_both),
            StreamType::Logs,
            &fields,
            0,
        );
        assert_eq!(result, 1_750_000_000_000_000);

        // disabled distinct fields fall back to the stream-level value
        let settings_disabled = StreamSettings {
            enable_distinct_fields: false,
            ..settings
        };
        let result = get_stream_setting_index_updated_at_for_fields(
            &Some(settings_disabled),
            StreamType::Logs,
            &fields,
            0,
        );
        assert_eq!(result, 1_750_000_000_000_000);
    }

    #[test]
    fn test_get_stream_setting_index_updated_at_for_fields() {
        let base_time = BASE_TIME.timestamp_micros();
        let mut stream_settings = StreamSettings {
            index_updated_at: 1_750_000_000_000_000,
            ..Default::default()
        };
        stream_settings
            .index_fields_updated_at
            .insert("user_id".to_string(), 1_760_000_000_000_000);
        let settings = Some(stream_settings.clone());

        // no referenced fields -> no cutoff
        let fields = Vec::new();
        let result =
            get_stream_setting_index_updated_at_for_fields(&settings, StreamType::Logs, &fields, 0);
        assert_eq!(result, 0);

        // a field with its own entry uses it
        let fields = vec!["user_id".to_string()];
        let result =
            get_stream_setting_index_updated_at_for_fields(&settings, StreamType::Logs, &fields, 0);
        assert_eq!(result, 1_760_000_000_000_000);

        // a field without an entry falls back to the stream-level value
        let fields = vec!["level".to_string()];
        let result =
            get_stream_setting_index_updated_at_for_fields(&settings, StreamType::Logs, &fields, 0);
        assert_eq!(result, 1_750_000_000_000_000);

        // multiple fields use the max
        let fields = vec!["user_id".to_string(), "level".to_string()];
        let result =
            get_stream_setting_index_updated_at_for_fields(&settings, StreamType::Logs, &fields, 0);
        assert_eq!(result, 1_760_000_000_000_000);

        // None settings falls back to BASE_TIME
        let fields = vec!["user_id".to_string()];
        let result = get_stream_setting_index_updated_at_for_fields(
            &None::<StreamSettings>,
            StreamType::Logs,
            &fields,
            0,
        );
        assert_eq!(result, base_time);

        // default-enabled index fields always resolve to BASE_TIME, even with an entry
        stream_settings
            .index_fields_updated_at
            .insert("trace_id".to_string(), 1_760_000_000_000_000);
        let settings = Some(stream_settings);
        let fields = vec!["trace_id".to_string()];
        let result =
            get_stream_setting_index_updated_at_for_fields(&settings, StreamType::Logs, &fields, 0);
        assert_eq!(result, base_time);
        let fields = vec!["service_name".to_string()];
        let result = get_stream_setting_index_updated_at_for_fields(
            &None::<StreamSettings>,
            StreamType::Logs,
            &fields,
            0,
        );
        assert_eq!(result, base_time);

        // a default field combined with a configured field still uses the max
        let fields = vec!["trace_id".to_string(), "user_id".to_string()];
        let result =
            get_stream_setting_index_updated_at_for_fields(&settings, StreamType::Logs, &fields, 0);
        assert_eq!(result, 1_760_000_000_000_000);

        // metrics streams have no built-in default index fields, so the field's own entry wins
        let fields = vec!["trace_id".to_string()];
        let result = get_stream_setting_index_updated_at_for_fields(
            &settings,
            StreamType::Metrics,
            &fields,
            0,
        );
        assert_eq!(result, 1_760_000_000_000_000);
    }

    #[test]
    fn test_get_merge_schema_changes_no_changes() {
        // Test when schemas are identical
        let schema = Schema::new(vec![
            Field::new("field1", DataType::Int32, false),
            Field::new("field2", DataType::Utf8, false),
        ]);
        let inferred_schema = schema.clone();

        let (is_changed, delta, merged) = get_merge_schema_changes(&schema, &inferred_schema);
        assert!(!is_changed);
        assert!(delta.is_empty());
        assert!(merged.is_empty());
    }

    #[test]
    fn test_get_merge_schema_changes_new_field() {
        // Test when new field is added
        let schema = Schema::new(vec![Field::new("field1", DataType::Int32, false)]);
        let inferred_schema = Schema::new(vec![
            Field::new("field1", DataType::Int32, false),
            Field::new("field2", DataType::Utf8, false),
        ]);

        let (is_changed, delta, merged) = get_merge_schema_changes(&schema, &inferred_schema);
        assert!(is_changed);
        assert!(delta.is_empty()); // No type changes, just new field
        assert_eq!(merged.len(), 2);
    }

    #[test]
    fn test_get_merge_schema_changes_widening_conversion() {
        // Test widening conversion (Int32 -> Int64)
        let schema = Schema::new(vec![Field::new("field1", DataType::Int32, false)]);
        let inferred_schema = Schema::new(vec![Field::new("field1", DataType::Int64, false)]);

        let (is_changed, delta, merged) = get_merge_schema_changes(&schema, &inferred_schema);
        assert!(is_changed);
        assert_eq!(delta.len(), 1);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].data_type(), &DataType::Int64);
    }

    #[test]
    fn test_get_merge_schema_changes_narrowing_conversion() {
        // Test narrowing conversion (Int64 -> Int32) - should add zo_cast
        let schema = Schema::new(vec![Field::new("field1", DataType::Int64, false)]);
        let inferred_schema = Schema::new(vec![Field::new("field1", DataType::Int32, false)]);

        let (is_changed, delta, merged) = get_merge_schema_changes(&schema, &inferred_schema);
        assert!(!is_changed); // No actual schema change
        assert_eq!(delta.len(), 1);
        assert!(delta[0].metadata().contains_key("zo_cast"));
        assert!(merged.is_empty());
    }

    #[test]
    fn test_is_widening_conversion_comprehensive() {
        // Test Boolean conversions
        assert!(is_widening_conversion(&DataType::Boolean, &DataType::Utf8));
        assert!(is_widening_conversion(
            &DataType::Boolean,
            &DataType::LargeUtf8
        ));

        // Test Int8 conversions
        assert!(is_widening_conversion(&DataType::Int8, &DataType::Int16));
        assert!(is_widening_conversion(&DataType::Int8, &DataType::Int32));
        assert!(is_widening_conversion(&DataType::Int8, &DataType::Int64));
        assert!(is_widening_conversion(&DataType::Int8, &DataType::Float32));
        assert!(is_widening_conversion(&DataType::Int8, &DataType::Float64));
        assert!(is_widening_conversion(&DataType::Int8, &DataType::Utf8));

        // Test Int32 conversions
        assert!(is_widening_conversion(&DataType::Int32, &DataType::Int64));
        assert!(is_widening_conversion(&DataType::Int32, &DataType::UInt32));
        assert!(is_widening_conversion(&DataType::Int32, &DataType::UInt64));
        assert!(is_widening_conversion(&DataType::Int32, &DataType::Float64));
        assert!(!is_widening_conversion(&DataType::Int32, &DataType::Int16));

        // Test Float conversions
        assert!(is_widening_conversion(
            &DataType::Float32,
            &DataType::Float64
        ));
        assert!(!is_widening_conversion(
            &DataType::Float64,
            &DataType::Float32
        ));

        // Test UInt conversions
        assert!(is_widening_conversion(&DataType::UInt8, &DataType::UInt16));
        assert!(is_widening_conversion(&DataType::UInt16, &DataType::UInt32));
        assert!(is_widening_conversion(&DataType::UInt32, &DataType::UInt64));
        assert!(!is_widening_conversion(
            &DataType::UInt64,
            &DataType::UInt32
        ));

        // Test Utf8 conversions
        assert!(is_widening_conversion(
            &DataType::Utf8,
            &DataType::LargeUtf8
        ));
        assert!(!is_widening_conversion(
            &DataType::LargeUtf8,
            &DataType::Utf8
        ));
    }

    #[test]
    fn test_schema_cache_new() {
        let schema = Schema::new(vec![
            Field::new("field1", DataType::Int32, false),
            Field::new("field2", DataType::Utf8, false),
        ]);

        let cache = SchemaCache::new(schema.clone());
        assert_eq!(cache.schema().fields().len(), 2);
        assert_eq!(cache.fields_map().len(), 2);
        assert!(!cache.hash_key().is_empty());
    }

    #[test]
    fn test_schema_cache_contains_field() {
        let schema = Schema::new(vec![
            Field::new("field1", DataType::Int32, false),
            Field::new("field2", DataType::Utf8, false),
        ]);

        let cache = SchemaCache::new(schema);
        assert!(cache.contains_field("field1"));
        assert!(cache.contains_field("field2"));
        assert!(!cache.contains_field("field3"));
    }

    #[test]
    fn test_schema_cache_field_with_name() {
        let schema = Schema::new(vec![
            Field::new("field1", DataType::Int32, false),
            Field::new("field2", DataType::Utf8, false),
        ]);

        let cache = SchemaCache::new(schema);
        let field = cache.field_with_name("field1");
        assert!(field.is_some());
        assert_eq!(field.unwrap().name(), "field1");

        let field = cache.field_with_name("nonexistent");
        assert!(field.is_none());
    }

    #[test]
    fn test_schema_cache_size() {
        let schema = Schema::new(vec![
            Field::new("field1", DataType::Int32, false),
            Field::new("field2", DataType::Utf8, false),
        ]);

        let cache = SchemaCache::new(schema);
        let size = cache.size();
        assert!(size > 0);
    }

    #[test]
    fn test_schema_cache_hash_key() {
        let schema1 = Schema::new(vec![Field::new("field1", DataType::Int32, false)]);
        let schema2 = Schema::new(vec![Field::new("field2", DataType::Utf8, false)]);

        let cache1 = SchemaCache::new(schema1.clone());
        let cache2 = SchemaCache::new(schema2);
        let cache3 = SchemaCache::new(schema1.clone());

        // Different schemas should have different hash keys
        assert_ne!(cache1.hash_key(), cache2.hash_key());
        // Same schema should have same hash key
        assert_eq!(cache1.hash_key(), cache3.hash_key());
    }

    #[test]
    fn test_get_merge_schema_changes_multiple_fields() {
        // Test with multiple fields and mixed changes
        let schema = Schema::new(vec![
            Field::new("field1", DataType::Int32, false),
            Field::new("field2", DataType::Utf8, false),
            Field::new("field3", DataType::Float32, false),
        ]);

        let inferred_schema = Schema::new(vec![
            Field::new("field1", DataType::Int64, false), // Widening
            Field::new("field2", DataType::Utf8, false),  // No change
            Field::new("field3", DataType::Float64, false), // Widening
            Field::new("field4", DataType::Boolean, false), // New field
        ]);

        let (is_changed, delta, merged) = get_merge_schema_changes(&schema, &inferred_schema);
        assert!(is_changed);
        assert_eq!(delta.len(), 2); // Two widening conversions
        assert_eq!(merged.len(), 4); // All four fields
    }

    #[test]
    fn test_schema_cache_new_from_arc() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("a", DataType::Int64, false),
            Field::new("b", DataType::Utf8, true),
        ]));
        let cache = SchemaCache::new_from_arc(schema.clone());
        assert_eq!(cache.schema().fields().len(), 2);
        assert!(!cache.hash_key().is_empty());
    }

    #[test]
    fn test_schema_cache_is_empty() {
        let empty = SchemaCache::new(Schema::new(Vec::<Field>::new()));
        assert!(empty.is_empty());

        let non_empty =
            SchemaCache::new(Schema::new(vec![Field::new("f", DataType::Boolean, false)]));
        assert!(!non_empty.is_empty());
    }

    #[test]
    fn test_schema_cache_schema_accessor() {
        let schema = Schema::new(vec![Field::new("f1", DataType::Int32, false)]);
        let cache = SchemaCache::new(schema);
        assert_eq!(cache.schema().fields().len(), 1);
    }

    #[test]
    fn test_get_stream_setting_dynamic_partition() {
        use config::meta::stream::StreamPartitionTimeLevel;
        let with = |dynamic| StreamSettings {
            partition_time_level: StreamPartitionTimeLevel {
                dynamic,
                changes: Vec::new(),
            },
            ..Default::default()
        };
        let check = get_stream_setting_dynamic_partition;
        // the env list is empty in tests, so only the stream's own switch turns it on
        assert!(!check(StreamType::Logs, None));
        assert!(!check(StreamType::Logs, Some(&with(None))));
        assert!(!check(StreamType::Logs, Some(&with(Some(false)))));
        assert!(check(StreamType::Traces, Some(&with(Some(true)))));
        assert!(!check(StreamType::Profiles, Some(&with(Some(true)))));
    }

    #[test]
    fn test_get_partition_time_level_at_reads_the_history_of_merged_types() {
        use config::meta::stream::{PartitionTimeLevelChange, StreamPartitionTimeLevel};
        let daily_from_100 = StreamSettings {
            partition_time_level: StreamPartitionTimeLevel {
                dynamic: None,
                changes: vec![PartitionTimeLevelChange {
                    since: 100,
                    level: PartitionTimeLevel::Daily,
                }],
            },
            ..Default::default()
        };
        let at = |stream_type, settings, ts| get_partition_time_level_at(stream_type, settings, ts);
        let history = Some(&daily_from_100);
        for stream_type in [StreamType::Logs, StreamType::Metrics, StreamType::Traces] {
            assert_eq!(at(stream_type, history, 100), PartitionTimeLevel::Daily);
            assert_eq!(at(stream_type, history, 99), PartitionTimeLevel::Hourly);
            assert_eq!(at(stream_type, None, 100), PartitionTimeLevel::Hourly);
        }
        // a history on other types does not count; the file-list stream stays daily
        assert_eq!(
            at(StreamType::Profiles, history, 100),
            PartitionTimeLevel::Hourly
        );
        assert_eq!(
            at(StreamType::Filelist, None, 100),
            PartitionTimeLevel::Daily
        );
    }

    fn empty_cache() -> SchemaCache {
        SchemaCache::new(Schema::empty())
    }

    fn recount(map: &hashbrown::HashMap<String, SchemaCache>) -> hashbrown::HashMap<String, u32> {
        let mut counts = hashbrown::HashMap::new();
        for key in map.keys() {
            if let Some(org_id) = user_data_org(key) {
                *counts.entry(org_id.to_string()).or_insert(0) += 1;
            }
        }
        counts
    }

    #[test]
    fn test_user_stream_index_counts_new_keys_once_and_drops_the_org_at_zero() {
        let mut map = hashbrown::HashMap::new();
        let index = RwHashMap::default();
        insert_counted(&mut map, &index, "acme/logs/app".to_string(), empty_cache());
        assert_eq!(index.get("acme").map(|c| *c), Some(1));
        insert_counted(&mut map, &index, "acme/logs/app".to_string(), empty_cache());
        assert_eq!(
            index.get("acme").map(|c| *c),
            Some(1),
            "a re-insert is not new"
        );
        insert_counted(
            &mut map,
            &index,
            "acme/traces/default".to_string(),
            empty_cache(),
        );
        assert_eq!(index.get("acme").map(|c| *c), Some(2));

        remove_counted(&mut map, &index, "acme/logs/app");
        remove_counted(&mut map, &index, "acme/logs/app");
        assert_eq!(
            index.get("acme").map(|c| *c),
            Some(1),
            "a missing key lowers nothing"
        );
        remove_counted(&mut map, &index, "acme/traces/default");
        assert!(!index.contains_key("acme"), "the org leaves at zero");
    }

    #[test]
    fn test_internal_names_o2_prefix_and_non_user_types_never_count() {
        let mut map = hashbrown::HashMap::new();
        let index = RwHashMap::default();
        let mut keys = config::meta::self_reporting::usage::INTERNAL_STREAM_NAMES
            .iter()
            .map(|name| format!("{}/logs/{name}", config::META_ORG_ID))
            .collect::<Vec<_>>();
        keys.extend([
            "acme/logs/_o2_pipeline".to_string(),
            "acme/logs/slo_slices".to_string(),
            "acme/logs/usage".to_string(),
            "acme/metrics/_o2_x".to_string(),
            "acme/enrichment_tables/lookup".to_string(),
            "acme/metadata/meta".to_string(),
            "acme/index/idx".to_string(),
            "acme/filelist/dump".to_string(),
            "acme/logs".to_string(),
        ]);
        for key in keys {
            insert_counted(&mut map, &index, key, empty_cache());
        }
        assert!(index.is_empty());
        assert_eq!(user_data_org("acme/metrics/cpu_usage"), Some("acme"));
        assert_eq!(user_data_org("acme/metrics/up/with/slash"), Some("acme"));
        assert_eq!(user_data_org("acme/profiles/default"), Some("acme"));
    }

    #[test]
    fn service_sources_exclude_streams_o2_writes_or_derives() {
        for (stream_type, name) in [
            (StreamType::Logs, "triggers"),
            (StreamType::Logs, "usage"),
            (StreamType::Traces, "_evaluator"),
            (StreamType::Metrics, "_o2_service_requests_total"),
            (StreamType::Metrics, "traces_service_graph_request_total"),
            (
                StreamType::Metrics,
                "traces_service_graph_request_server_seconds_bucket",
            ),
        ] {
            assert!(!is_service_source_stream(stream_type, name), "{name}");
        }
        for (stream_type, name) in [
            (StreamType::Traces, "default"),
            (StreamType::Logs, "shop_logs"),
            (StreamType::Logs, "_rumdata"),
            (StreamType::Logs, "traces_service_graph_audit"),
            (StreamType::Metrics, "http_requests_total"),
        ] {
            assert!(is_service_source_stream(stream_type, name), "{name}");
        }
    }

    #[test]
    fn test_user_stream_index_equals_a_recount_after_10k_random_inserts_and_removes() {
        let mut map = hashbrown::HashMap::new();
        let index = RwHashMap::default();
        let types = ["logs", "metrics", "traces", "profiles", "metadata"];
        let names = ["app", "usage", "_o2_x", "default", "cpu"];
        let mut seed: u64 = 0x5eed;
        let mut next = || {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (seed >> 33) as usize
        };
        for _ in 0..10_000 {
            let key = format!(
                "org{}/{}/{}",
                next() % 20,
                types[next() % types.len()],
                names[next() % names.len()]
            );
            if next() % 3 == 0 {
                remove_counted(&mut map, &index, &key);
            } else {
                insert_counted(&mut map, &index, key, empty_cache());
            }
        }
        let indexed = index
            .iter()
            .map(|item| (item.key().clone(), *item.value()))
            .collect::<hashbrown::HashMap<_, _>>();
        assert_eq!(indexed, recount(&map));
        assert!(index.iter().all(|item| *item.value() > 0));
    }

    #[test]
    fn test_user_stream_index_classifies_names_by_org() {
        assert_eq!(user_data_org("acme/logs/errors"), Some("acme"));
        assert_eq!(user_data_org("acme/logs/_o2_dbm_server"), Some("acme"));
        assert_eq!(user_data_org("acme/logs/slo_slices"), None);
        let meta_errors = format!("{}/logs/errors", config::META_ORG_ID);
        assert_eq!(user_data_org(&meta_errors), None);
    }

    #[test]
    fn test_org_has_user_stream_counts_a_customer_errors_stream() {
        let org = "infra_schema_errors_only_org";
        let key = format!("{org}/logs/errors");
        let mut map = hashbrown::HashMap::new();
        insert_latest(&mut map, key.clone(), empty_cache());
        assert!(org_has_user_stream(org));
        remove_latest(&mut map, &key);
        assert!(!org_has_user_stream(org));
    }

    #[test]
    fn test_org_has_user_stream_reads_the_live_index() {
        let org = "infra_schema_live_index_org";
        let key = format!("{org}/logs/app");
        let mut map = hashbrown::HashMap::new();
        insert_latest(&mut map, key.clone(), empty_cache());
        assert!(org_has_user_stream(org));
        remove_latest(&mut map, &key);
        assert!(!org_has_user_stream(org));
    }

    /// Fails on any non-test write of `STREAM_SCHEMAS_LATEST` that bypasses the user-stream index.
    #[test]
    fn test_every_latest_cache_write_keeps_the_user_stream_index() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .to_path_buf();
        let mut files = Vec::new();
        collect_rust_files(&src, &mut files);
        assert!(files.len() > 100, "scanned {} files", files.len());
        let mut sites = 0;
        let mut offenders = Vec::new();
        for file in files {
            let text = std::fs::read_to_string(&file).unwrap();
            let code = text
                .find("\n#[cfg(test)]\nmod tests")
                .map_or(text.as_str(), |end| &text[..end]);
            let lines = code.lines().collect::<Vec<_>>();
            for (at, line) in lines.iter().enumerate() {
                if !line.contains("STREAM_SCHEMAS_LATEST.write()") {
                    continue;
                }
                sites += 1;
                if !latest_write_keeps_index(&lines[at..lines.len().min(at + 12)]) {
                    offenders.push(format!("{}:{}", file.display(), at + 1));
                }
            }
        }
        assert!(sites >= 9, "found {sites} write sites");
        assert!(offenders.is_empty(), "bypass the index: {offenders:?}");
    }

    fn latest_write_keeps_index(window: &[&str]) -> bool {
        let guard = window[0]
            .split("let mut ")
            .nth(1)
            .and_then(|rest| rest.split_whitespace().next())
            .unwrap_or("");
        if guard.is_empty() {
            return false;
        }
        let mut uses_index = false;
        for line in window {
            for method in [
                "insert", "remove", "retain", "clear", "extend", "entry", "drain",
            ] {
                if line.contains(&format!("{guard}.{method}(")) {
                    return false;
                }
            }
            uses_index |= line.contains("insert_latest(") || line.contains("remove_latest(");
            if line.contains(&format!("drop({guard})")) {
                break;
            }
        }
        uses_index
    }

    fn collect_rust_files(dir: &std::path::Path, files: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if path.is_dir() {
                if !matches!(name.as_str(), "target" | "tests" | "data" | "generated") {
                    collect_rust_files(&path, files);
                }
            } else if name.ends_with(".rs")
                && !name.starts_with("tests")
                && !name.ends_with("_test.rs")
                && !name.ends_with("_tests.rs")
            {
                files.push(path);
            }
        }
    }
}
