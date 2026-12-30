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

use std::sync::{Arc, atomic::Ordering};

use arrow_schema::{DataType, Field, Metadata, Schema};
use bytes::Bytes;
use common::meta::stream::StreamSchema;
use config::{
    O2_INGEST_TS_COL_NAME,
    cluster::LOCAL_NODE_ID,
    ider::SnowflakeIdGenerator,
    meta::{
        stream::{StreamSettings, StreamType},
        traces::GEN_AI_SCHEMA_FIELDS,
    },
    utils::json,
};
use hashbrown::{HashMap, HashSet};
use infra::schema::{
    STREAM_RECORD_ID_GENERATOR, STREAM_SCHEMAS, STREAM_SCHEMAS_LATEST, SchemaCache,
    unwrap_stream_settings,
};
#[cfg(feature = "enterprise")]
use {
    infra::{errors::Error, schema::mk_key},
    o2_enterprise::enterprise::common::config::get_config as get_o2_config,
};

use crate as db;

pub async fn merge(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    schema: &Schema,
    min_ts: Option<i64>,
) -> Result<Option<(Schema, Vec<Field>)>, anyhow::Error> {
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
) -> Result<Option<(Schema, Vec<Field>, infra::schema::MergeChange)>, anyhow::Error> {
    let ret =
        infra::schema::merge_with_change(org_id, stream_name, stream_type, schema, min_ts).await?;

    // super cluster
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let key = mk_key(org_id, stream_type, stream_name);
        o2_enterprise::enterprise::super_cluster::queue::schema_merge(
            &key,
            json::to_vec(&schema).unwrap().into(),
            infra::db::NEED_WATCH,
            min_ts,
        )
        .await
        .map_err(|e| Error::Message(e.to_string()))?;
    }

    Ok(ret)
}

/// [infra::schema::add_missing_fields], replicated to the super cluster with the same add-only
/// rule. Every requested field the schema holds is sent, so retrying after a failed send heals.
pub async fn add_missing_fields<R: Send + 'static>(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    fields: Vec<Field>,
    refuse: impl FnOnce(&Schema) -> Option<R> + Send + 'static,
) -> Result<infra::schema::FieldsAdded<R>, anyhow::Error> {
    let outcome =
        infra::schema::add_missing_fields(org_id, stream_name, stream_type, fields, refuse).await?;

    // super cluster
    #[cfg(feature = "enterprise")]
    if let infra::schema::FieldsAdded::Done { stored, .. } = &outcome
        && !stored.is_empty()
        && get_o2_config().super_cluster.enabled
    {
        let key = mk_key(org_id, stream_type, stream_name);
        o2_enterprise::enterprise::super_cluster::queue::schema_add_fields(
            &key,
            json::to_vec(&Schema::new(stored.clone())).unwrap().into(),
            infra::db::NEED_WATCH,
        )
        .await
        .map_err(|e| Error::Message(e.to_string()))?;
    }

    Ok(outcome)
}

pub async fn update_setting(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    metadata: impl Into<Metadata>,
) -> Result<(), anyhow::Error> {
    update_setting_with_change(org_id, stream_name, stream_type, metadata).await?;
    Ok(())
}

/// [update_setting], also saying whether it created the stream's schema row.
pub async fn update_setting_with_change(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    metadata: impl Into<Metadata>,
) -> Result<bool, anyhow::Error> {
    let metadata: Metadata = metadata.into();
    let created = infra::schema::update_setting_with_change(
        org_id,
        stream_name,
        stream_type,
        metadata.clone(),
    )
    .await?;

    publish_setting(org_id, stream_name, stream_type, &metadata).await?;

    Ok(created)
}

/// Changes the latest stored settings under the row lock. Other nodes and clusters are told after
/// the commit, so if that is lost they stay stale until the next write.
async fn mutate_settings(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    mutate: impl FnOnce(&mut StreamSettings) + Send + 'static,
) -> Result<(), anyhow::Error> {
    let Some(settings) =
        infra::schema::mutate_settings(org_id, stream_name, stream_type, mutate).await?
    else {
        return Ok(());
    };
    let metadata = Metadata::from([("settings".to_string(), settings)]);
    publish_setting(org_id, stream_name, stream_type, &metadata).await
}

pub async fn set_stream_is_llm(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    is_llm_stream: bool,
) -> Result<(), anyhow::Error> {
    if is_llm_stream {
        // Provision Gen-AI semantic-convention columns for the stream. Always merge
        // gen_ai_* fields into the Arrow schema so they are available at ingestion
        // time, even for streams that only have legacy llm_* fields or for non-UDS
        // streams. Legacy llm_* columns are left as-is so historical data still reads
        // cleanly.
        ensure_gen_ai_fields_in_schema_inner(org_id, stream_name, stream_type, false).await?;
    }

    // written even when nothing changes, so a repeated mark repairs a lost change event
    mutate_settings(org_id, stream_name, stream_type, move |settings| {
        settings.is_llm_stream = is_llm_stream;
        if is_llm_stream {
            // The schema migration above must succeed before its query fields are
            // persisted into an already-enabled UDS.
            append_gen_ai_fields_to_defined_schema_fields(&mut settings.defined_schema_fields);
        }
    })
    .await
}

/// Ensure LLM query fields are present in a stream's Arrow schema.
///
/// This adds the internal ingest timestamp and any missing gen_ai_* fields from
/// [`GEN_AI_SCHEMA_FIELDS`] into the stream's Arrow schema so they are available
/// at ingestion and query time. For streams with User-Defined Schema already
/// enabled, the migrated gen_ai_* fields and ingest timestamp are appended to
/// `defined_schema_fields` after the Arrow schema migration succeeds.
///
/// Handles the case where a stream was already marked as an LLM stream but has
/// only legacy `llm_*` fields — calling this ensures the newer `gen_ai_*`
/// columns exist for querying.
pub async fn ensure_gen_ai_fields_in_schema(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Result<(), anyhow::Error> {
    ensure_gen_ai_fields_in_schema_inner(org_id, stream_name, stream_type, true).await
}

async fn ensure_gen_ai_fields_in_schema_inner(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    update_defined_schema_fields: bool,
) -> Result<(), anyhow::Error> {
    let schema_cache = infra::schema::get_cache(org_id, stream_name, stream_type).await?;
    let missing_fields = get_missing_or_widened_gen_ai_fields(&schema_cache);

    if !missing_fields.is_empty() {
        let llm_schema = Schema::new(missing_fields);
        merge(org_id, stream_name, stream_type, &llm_schema, None).await?;
    }
    if update_defined_schema_fields {
        ensure_gen_ai_fields_in_defined_schema_fields(org_id, stream_name, stream_type).await?;
    }
    Ok(())
}

fn get_missing_or_widened_gen_ai_fields(schema_cache: &SchemaCache) -> Vec<Field> {
    let mut missing_fields: Vec<Field> = GEN_AI_SCHEMA_FIELDS
        .iter()
        .filter(|f| match schema_cache.field_with_name(f.name()) {
            None => true,
            Some(existing) => {
                existing.data_type() != f.data_type()
                    && infra::schema::is_widening_conversion(existing.data_type(), f.data_type())
            }
        })
        .cloned()
        .collect();
    if !schema_cache.contains_field(O2_INGEST_TS_COL_NAME) {
        missing_fields.push(Field::new(O2_INGEST_TS_COL_NAME, DataType::Int64, true));
    }
    missing_fields
}

async fn ensure_gen_ai_fields_in_defined_schema_fields(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Result<(), anyhow::Error> {
    let mut defined = infra::schema::get_settings(org_id, stream_name, stream_type)
        .await
        .map(|s| s.defined_schema_fields.clone())
        .unwrap_or_default();
    if !append_gen_ai_fields_to_defined_schema_fields(&mut defined) {
        return Ok(());
    }
    mutate_settings(org_id, stream_name, stream_type, |settings| {
        append_gen_ai_fields_to_defined_schema_fields(&mut settings.defined_schema_fields);
    })
    .await
}

fn append_gen_ai_fields_to_defined_schema_fields(defined_schema_fields: &mut Vec<String>) -> bool {
    if defined_schema_fields.is_empty() {
        return false;
    }

    let mut updated = false;
    let migrated_fields = GEN_AI_SCHEMA_FIELDS
        .iter()
        .map(|field| field.name().as_str())
        .chain(std::iter::once(O2_INGEST_TS_COL_NAME));
    for field_name in migrated_fields {
        if !defined_schema_fields.iter().any(|name| name == field_name) {
            defined_schema_fields.push(field_name.to_string());
            updated = true;
        }
    }
    if updated {
        defined_schema_fields.sort();
    }
    updated
}

/// Ensure the eleven DBM identity columns (`o2_db_*`, written by trace-ingest
/// enrichment) exist in the stream's Arrow schema, and — for streams with
/// User-Defined Schema enabled — appear in `defined_schema_fields` (design §4,
/// D1 condition 2 belt-and-braces). Called per ingest request only for streams
/// that carried db spans, so non-DB workloads never grow these columns;
/// idempotent and cheap once the fields exist (schema-cache contains check).
pub async fn ensure_db_fields_in_schema(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Result<(), anyhow::Error> {
    let schema_cache = infra::schema::get_cache(org_id, stream_name, stream_type).await?;
    let missing_fields: Vec<Field> = DB_SCHEMA_FIELDS
        .iter()
        .filter(|f| !schema_cache.contains_field(f.name()))
        .cloned()
        .collect();
    if !missing_fields.is_empty() {
        let db_schema = Schema::new(missing_fields);
        // Adding fields never needs a new version, so Some(now) only stamps a create.
        let now = chrono::Utc::now().timestamp_micros();
        merge(org_id, stream_name, stream_type, &db_schema, Some(now)).await?;
    }

    let mut defined = infra::schema::get_settings(org_id, stream_name, stream_type)
        .await
        .map(|s| s.defined_schema_fields.clone())
        .unwrap_or_default();
    if !append_db_fields_to_defined_schema_fields(&mut defined) {
        return Ok(());
    }
    mutate_settings(org_id, stream_name, stream_type, |settings| {
        append_db_fields_to_defined_schema_fields(&mut settings.defined_schema_fields);
    })
    .await
}

/// Append the `o2_db_*` columns to an already-enabled UDS field list so the
/// UDS refactor keeps them (mirror of `append_gen_ai_fields_to_defined_schema_fields`).
/// No-op (returns false) when UDS is not enabled (empty list) or when every
/// field is already present.
fn append_db_fields_to_defined_schema_fields(defined_schema_fields: &mut Vec<String>) -> bool {
    if defined_schema_fields.is_empty() {
        return false;
    }

    let mut updated = false;
    for field in DB_SCHEMA_FIELDS.iter() {
        if !defined_schema_fields
            .iter()
            .any(|name| name == field.name())
        {
            defined_schema_fields.push(field.name().to_string());
            updated = true;
        }
    }
    if updated {
        defined_schema_fields.sort();
    }
    updated
}

/// Arrow schema fields provisioned on trace streams that carry db spans
/// (design §3.1 table / §4): ten Utf8 columns plus the one Int64 exception,
/// `o2_db_batch_multiplier`. Must stay in sync with
/// `db_monitoring::ALL_DB_FIELDS` in openobserve-core.
static DB_SCHEMA_FIELDS: std::sync::LazyLock<Vec<Field>> = std::sync::LazyLock::new(|| {
    let mut fields: Vec<Field> = [
        "o2_db_fingerprint",
        "o2_db_query_norm",
        "o2_db_system",
        "o2_db_namespace",
        "o2_db_instance",
        "o2_db_operation",
        "o2_db_status_code",
        "o2_db_user",
        "o2_db_env",
        "o2_db_stmt_class",
    ]
    .iter()
    .map(|name| Field::new(*name, DataType::Utf8, true))
    .collect();
    // The one non-Utf8 exception (design §4): written only when the normalizer
    // collapsed N>1 repeated statement blocks in a batch.
    fields.push(Field::new("o2_db_batch_multiplier", DataType::Int64, true));
    fields
});

pub async fn delete_fields(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    deleted_fields: Vec<String>,
) -> Result<(), anyhow::Error> {
    infra::schema::delete_fields(org_id, stream_name, stream_type, deleted_fields.clone()).await?;

    // super cluster
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let key = mk_key(org_id, stream_type, stream_name);
        o2_enterprise::enterprise::super_cluster::queue::schema_delete_fields(
            &key,
            json::to_vec(&deleted_fields).unwrap().into(),
            infra::db::NEED_WATCH,
            None,
        )
        .await
        .map_err(|e| Error::Message(e.to_string()))?;
    }

    Ok(())
}

pub async fn delete(
    org_id: &str,
    stream_name: &str,
    stream_type: Option<StreamType>,
) -> Result<(), anyhow::Error> {
    let stream_type = stream_type.unwrap_or(StreamType::Logs);
    infra::schema::delete(org_id, stream_type, stream_name, None).await?;
    #[cfg(feature = "enterprise")]
    if stream_type == StreamType::Traces
        && let Err(e) = o2_enterprise::enterprise::llm_evaluations::agent_registry::clear_registry(
            org_id,
            Some(stream_name),
            Some(stream_type.as_str()),
        )
        .await
    {
        log::error!("Failed to delete Gen-AI agent registry rows for {org_id}/{stream_name}: {e}");
    }
    if stream_type == StreamType::EnrichmentTables {
        // Enrichment table size is not deleted by schema delete
        // Since we are storing the current size of the table in bytes in the meta table,
        // when we delete enrichment table, we need to delete the size from the db as well.
        if let Err(e) = super::enrichment_table::delete_table_size(org_id, stream_name).await {
            log::error!("Failed to delete table size: {e}");
        }
        if let Err(e) = super::enrichment_table::delete_meta_table_stats(org_id, stream_name).await
        {
            log::error!("Failed to delete meta table stats: {e}");
        }
    }

    // super cluster
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let key = mk_key(org_id, stream_type, stream_name);
        o2_enterprise::enterprise::super_cluster::queue::delete(
            &key,
            false,
            infra::db::NEED_WATCH,
            None,
        )
        .await
        .map_err(|e| Error::Message(e.to_string()))?;
        // sync to other regions to delete data of this stream
        o2_enterprise::enterprise::super_cluster::queue::stream_delete(&key)
            .await
            .map_err(|e| Error::Message(e.to_string()))?;
    }

    Ok(())
}

async fn list_stream_schemas(
    org_id: &str,
    stream_type: Option<StreamType>,
    fetch_schema: bool,
) -> Vec<StreamSchema> {
    let r = STREAM_SCHEMAS_LATEST.read().await;
    if r.is_empty() {
        return vec![];
    }

    let prefix = match stream_type {
        None => format!("{org_id}/"),
        Some(stream_type) => format!("{org_id}/{stream_type}/"),
    };
    r.iter()
        .filter_map(|(key, val)| {
            key.strip_prefix(&prefix).map(|key| {
                let (stream_type, stream_name) = match stream_type {
                    Some(stream_type) => (stream_type, key.into()),
                    None => {
                        let columns = key.split('/').take(2).collect::<Vec<_>>();
                        assert_eq!(columns.len(), 2, "BUG");
                        (columns[0].into(), columns[1].into())
                    }
                };
                StreamSchema {
                    stream_name,
                    stream_type,
                    schema: if fetch_schema {
                        val.schema().as_ref().clone()
                    } else {
                        // Even when the caller did not ask for the full schema,
                        // preserve the metadata (which carries `settings`,
                        // `created_at`, etc.) so downstream consumers can read
                        // properties like `is_llm_stream` from the cached
                        // schema. The fields list itself is omitted.
                        Schema::empty().with_metadata(val.schema().metadata().clone())
                    },
                }
            })
        })
        .collect()
}

/// Splits a listed key into `lead` segments plus its version; a missing one is 0.
fn split_start_dt(key: &str, lead: usize) -> Option<(Vec<&str>, i64)> {
    let mut columns: Vec<&str> = key.splitn(lead + 1, '/').collect();
    let start_dt = if columns.len() > lead {
        columns.pop()?.parse().ok()?
    } else {
        0
    };
    (columns.len() == lead && !columns.iter().any(|column| column.is_empty()))
        .then_some((columns, start_dt))
}

pub async fn list(
    org_id: &str,
    stream_type: Option<StreamType>,
    fetch_schema: bool,
) -> Result<Vec<StreamSchema>, anyhow::Error> {
    let r = STREAM_SCHEMAS_LATEST.read().await;
    if !r.is_empty() {
        drop(r);
        return Ok(list_stream_schemas(org_id, stream_type, fetch_schema).await);
    }
    drop(r);

    let db_key = match stream_type {
        None => format!("/schema/{org_id}/"),
        Some(stream_type) => format!("/schema/{org_id}/{stream_type}/"),
    };
    let items = db::list(&db_key).await?;
    let mut schemas: HashMap<(String, StreamType), Vec<(Bytes, i64)>> =
        HashMap::with_capacity(items.len());
    for (key, val) in items {
        let key = key.strip_prefix(&db_key).unwrap();
        let parsed = match stream_type {
            Some(stream_type) => split_start_dt(key, 1)
                .map(|(columns, start_dt)| (stream_type, columns[0].into(), start_dt)),
            None => split_start_dt(key, 2)
                .map(|(columns, start_dt)| (columns[0].into(), columns[1].into(), start_dt)),
        };
        let Some((stream_type, stream_name, start_dt)) = parsed else {
            log::error!("[SCHEMA] skipping malformed schema key: {key}");
            continue;
        };
        let entry = schemas
            .entry((stream_name, stream_type))
            .or_insert(Vec::new());
        entry.push((val, start_dt));
    }
    Ok(schemas
        .into_iter()
        .map(|((stream_name, stream_type), versions)| {
            let latest = versions
                .iter()
                .max_by_key(|(_, start_dt)| *start_dt)
                .map(|(val, _)| {
                    let mut schema: Vec<Schema> = json::from_slice(val).unwrap();
                    if !schema.is_empty() {
                        schema.remove(schema.len() - 1)
                    } else {
                        Schema::empty()
                    }
                })
                .unwrap_or_else(Schema::empty);
            // When the caller didn't request full schema, drop the field list
            // but keep the metadata so settings (e.g. `is_llm_stream`) survive.
            let schema = if fetch_schema {
                latest
            } else {
                Schema::empty().with_metadata(latest.metadata().clone())
            };
            StreamSchema {
                stream_name,
                stream_type,
                schema,
            }
        })
        .collect())
}

pub async fn cache() -> Result<(), anyhow::Error> {
    let db_key = "/schema/";
    let items = db::list(db_key).await?;
    let items_num = items.len();
    let mut schemas: HashMap<String, Vec<(i64, Bytes)>> = HashMap::with_capacity(items_num);

    log::info!("Cache schema got {items_num} items");
    for (i, (key, val)) in items.into_iter().enumerate() {
        let key = key.strip_prefix(db_key).unwrap();
        let Some((columns, start_dt)) = split_start_dt(key, 3) else {
            log::error!("[SCHEMA] skipping malformed schema key: {key}");
            continue;
        };
        if start_dt == 0 {
            log::warn!("[SCHEMA] key carries no start_dt, reading it as version 0: {key}");
        }
        let item_key = format!("{}/{}/{}", columns[0], columns[1], columns[2]);
        let entry = schemas.entry(item_key).or_insert(Vec::new());
        entry.push((start_dt, val));
        if i.is_multiple_of(1000) {
            log::info!("Cache schema progress: {i}/{items_num}");
        }
    }
    log::info!("Stream schemas Cached {items_num} schemas");
    let keys_num = schemas.keys().len();
    let keys = schemas.keys().map(|k| k.to_string()).collect::<Vec<_>>();
    let mut settings_batch = Vec::with_capacity(keys_num);
    for (i, item_key) in keys.iter().enumerate() {
        let Some(mut schema_versions) = schemas.remove(item_key) else {
            continue;
        };
        if schema_versions.is_empty() {
            continue;
        }
        schema_versions.sort_by_key(|k| k.0);
        let latest_schema: Vec<Schema> = match json::from_slice(&schema_versions.last().unwrap().1)
        {
            Ok(s) => s,
            Err(e) => {
                // A corrupt or empty schema entry (e.g. an empty or unreadable
                // value in the metadata store) must not bring down the whole process.
                // Log and skip this stream; it can be repaired manually.
                log::error!("Error parsing schema, key: {item_key}, error: {e}; skipping");
                continue;
            }
        };
        if latest_schema.is_empty() {
            continue;
        }
        let latest_schema = latest_schema.last().unwrap();
        let settings = unwrap_stream_settings(latest_schema).unwrap_or_default();
        if settings.store_original_data
            && let dashmap::Entry::Vacant(entry) =
                STREAM_RECORD_ID_GENERATOR.entry(item_key.to_string())
        {
            entry.insert(SnowflakeIdGenerator::new(
                LOCAL_NODE_ID.load(Ordering::Relaxed),
            ));
        }
        settings_batch.push((item_key.to_string(), Arc::new(settings)));
        let mut w = STREAM_SCHEMAS_LATEST.write().await;
        infra::schema::insert_latest(
            &mut w,
            item_key.to_string(),
            SchemaCache::new(latest_schema.clone()),
        );
        drop(w);
        let schema_versions = schema_versions
            .into_iter()
            .filter_map(
                |(start_dt, data)| match json::from_slice::<Vec<Schema>>(&data) {
                    Ok(mut v) => v.pop().map(|s| (start_dt, s)),
                    Err(e) => {
                        log::error!(
                            "Error parsing schema version, key: {item_key}, \
                             start_dt: {start_dt}, error: {e}; skipping version"
                        );
                        None
                    }
                },
            )
            .collect::<Vec<_>>();
        let mut w = STREAM_SCHEMAS.write().await;
        w.insert(item_key.to_string(), schema_versions);
        drop(w);
        if i.is_multiple_of(1000) {
            log::info!("Stream schemas Cached progress: {}/{}", i, keys.len());
        }
    }
    // insert all settings and publish the read snapshot once; publishing per
    // stream inside the loop would be O(n^2) and stall startup with many streams
    infra::schema::put_stream_settings_batch(settings_batch).await;
    log::info!("Stream schemas Cached {keys_num} streams");
    Ok(())
}

pub async fn list_organizations_from_cache() -> Vec<String> {
    let mut names = HashSet::new();
    let r = STREAM_SCHEMAS_LATEST.read().await;
    for schema_key in r.keys() {
        if !schema_key.contains('/') {
            continue;
        }
        let name = schema_key.split('/').collect::<Vec<&str>>()[0].to_string();
        if !names.contains(&name) {
            names.insert(name);
        }
    }
    names.into_iter().collect::<Vec<String>>()
}

/// Get stream count for an org+type, cached to avoid per-file schema cache scans.
///
/// Stream counts are mostly stagnant (streams rarely added/removed), so we cache
/// aggressively with a 5-minute TTL. This avoids the cost of iterating all schema
/// keys on every file processed during service discovery.
pub async fn get_stream_count_cached(org_id: &str, stream_type: StreamType) -> u64 {
    use std::{
        collections::HashMap as StdHashMap,
        sync::{LazyLock, RwLock},
        time::Instant,
    };

    static CACHE: LazyLock<RwLock<StdHashMap<String, (u64, Instant)>>> =
        LazyLock::new(|| RwLock::new(StdHashMap::new()));

    const TTL_SECS: u64 = 300; // 5 minutes

    let key = format!("{org_id}/{stream_type}");

    if let Ok(cache) = CACHE.read()
        && let Some((count, ts)) = cache.get(&key)
        && ts.elapsed().as_secs() < TTL_SECS
    {
        return *count;
    }

    let count = list_streams_from_cache(org_id, stream_type).await.len() as u64;
    if let Ok(mut cache) = CACHE.write() {
        cache.insert(key, (count, Instant::now()));
    }
    count
}

/// One-pass enumeration of all cached streams grouped by org and stream type.
///
/// Periodic jobs that iterate every org and stream type should call this once
/// per cycle instead of calling [`list_streams_from_cache`] per (org, type)
/// pair, which rescans the whole schema cache on every call.
pub async fn list_all_streams_grouped() -> HashMap<String, HashMap<StreamType, Vec<String>>> {
    let mut grouped: HashMap<String, HashMap<StreamType, Vec<String>>> = HashMap::new();
    let r = STREAM_SCHEMAS_LATEST.read().await;
    for schema_key in r.keys() {
        let mut parts = schema_key.split('/');
        let (Some(org_id), Some(stream_type), Some(stream_name)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        grouped
            .entry(org_id.to_string())
            .or_default()
            .entry(StreamType::from(stream_type))
            .or_default()
            .push(stream_name.to_string());
    }
    drop(r);
    // cache keys are unique, but names truncated at the third segment may
    // collide; dedup to match list_streams_from_cache
    for types in grouped.values_mut() {
        for names in types.values_mut() {
            names.sort_unstable();
            names.dedup();
        }
    }
    grouped
}

pub async fn list_streams_from_cache(org_id: &str, stream_type: StreamType) -> Vec<String> {
    let mut names = HashSet::new();
    let r = STREAM_SCHEMAS_LATEST.read().await;
    for schema_key in r.keys() {
        if !schema_key.contains('/') {
            continue;
        }
        let columns = schema_key.split('/').collect::<Vec<&str>>();
        let cur_org_id = columns[0];
        if !org_id.eq(cur_org_id) {
            continue;
        }
        let cur_stream_type = StreamType::from(columns[1]);
        if !stream_type.eq(&cur_stream_type) {
            continue;
        }
        let cur_stream_name = columns[2].to_string();
        names.insert(cur_stream_name);
    }
    names.into_iter().collect::<Vec<String>>()
}

#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
async fn publish_setting(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    metadata: &Metadata,
) -> Result<(), anyhow::Error> {
    // super cluster
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        let key = mk_key(org_id, stream_type, stream_name);
        o2_enterprise::enterprise::super_cluster::queue::schema_setting(
            &key,
            json::to_vec(metadata).unwrap().into(),
            infra::db::NEED_WATCH,
            None,
        )
        .await
        .map_err(|e| Error::Message(e.to_string()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_list_all_streams_grouped() {
        // unique org name so the shared global cache can host parallel tests
        let org = "grouped_enum_test_org";
        let keys = [
            format!("{org}/logs/app_a"),
            format!("{org}/logs/app_b"),
            format!("{org}/traces/svc"),
        ];
        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            for key in &keys {
                w.insert(key.clone(), SchemaCache::new(Schema::empty()));
            }
        }

        let grouped = list_all_streams_grouped().await;
        let org_streams = grouped.get(org).unwrap();
        let mut logs = org_streams.get(&StreamType::Logs).unwrap().clone();
        logs.sort();
        assert_eq!(logs, vec!["app_a".to_string(), "app_b".to_string()]);
        assert_eq!(
            org_streams.get(&StreamType::Traces).unwrap(),
            &vec!["svc".to_string()]
        );
        // matches the per-(org, type) enumeration
        let mut listed = list_streams_from_cache(org, StreamType::Logs).await;
        listed.sort();
        assert_eq!(logs, listed);

        let mut w = STREAM_SCHEMAS_LATEST.write().await;
        for key in &keys {
            w.remove(key);
        }
    }

    #[test]
    fn test_append_gen_ai_fields_to_defined_schema_fields_skips_non_uds_streams() {
        let mut fields = Vec::new();

        let updated = append_gen_ai_fields_to_defined_schema_fields(&mut fields);

        assert!(!updated);
        assert!(fields.is_empty());
    }

    #[test]
    fn test_append_gen_ai_fields_to_defined_schema_fields_adds_migrated_fields() {
        let mut fields = vec![
            "trace_id".to_string(),
            "gen_ai_usage_input_tokens".to_string(),
        ];

        let updated = append_gen_ai_fields_to_defined_schema_fields(&mut fields);

        assert!(updated);
        assert!(fields.iter().any(|i: &String| i == "trace_id"));
        assert!(
            fields
                .iter()
                .any(|i: &String| i == "gen_ai_usage_cache_read_input_tokens")
        );
        assert!(
            fields
                .iter()
                .any(|i: &String| i == "gen_ai_usage_cache_creation_input_tokens")
        );
        assert!(
            fields
                .iter()
                .any(|i: &String| i == "gen_ai_usage_cost_net_cache_impact")
        );
        assert!(fields.iter().any(|i: &String| i == "gen_ai_agent_env"));
        assert!(fields.iter().any(|i: &String| i == "gen_ai_agent_version"));
        assert!(fields.iter().any(|i: &String| i == "gen_ai_tool_name"));
        assert!(fields.iter().any(|i: &String| i == O2_INGEST_TS_COL_NAME));
    }

    #[test]
    fn test_append_gen_ai_fields_to_defined_schema_fields_is_idempotent() {
        let mut fields = vec!["trace_id".to_string()];

        assert!(append_gen_ai_fields_to_defined_schema_fields(&mut fields));
        let len_after_first_append = fields.len();

        assert!(!append_gen_ai_fields_to_defined_schema_fields(&mut fields));
        assert_eq!(fields.len(), len_after_first_append);
    }

    async fn persisted_settings(org: &str, stream: &str) -> (Schema, StreamSettings) {
        let schema = infra::schema::get_from_db(org, stream, StreamType::Traces)
            .await
            .unwrap();
        let settings = infra::schema::unwrap_stream_settings(&schema).unwrap();
        (schema, settings)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_concurrent_settings_changes_are_all_kept() {
        infra::db::create_table().await.unwrap();
        let org = format!("settings_race_{}", config::utils::rand::random_hex(6));
        for round in 0..5 {
            let stream = format!("s{round}");
            let mut writers = tokio::task::JoinSet::new();
            for i in 0..8 {
                let (org, stream) = (org.clone(), stream.clone());
                writers.spawn(async move {
                    infra::schema::mutate_settings(&org, &stream, StreamType::Traces, move |s| {
                        s.index_fields.push(format!("user_field_{i}"));
                    })
                    .await
                    .unwrap();
                });
            }
            for _ in 0..3 {
                let (org, stream) = (org.clone(), stream.clone());
                writers.spawn(async move {
                    set_stream_is_llm(&org, &stream, StreamType::Traces, true)
                        .await
                        .unwrap();
                });
            }
            for i in 0..3 {
                let (org, stream) = (org.clone(), stream.clone());
                writers.spawn(async move {
                    let field = Field::new(format!("column_{i}"), DataType::Utf8, true);
                    let schema = Schema::new(vec![field]);
                    merge(&org, &stream, StreamType::Traces, &schema, None)
                        .await
                        .unwrap();
                });
            }
            while let Some(result) = writers.join_next().await {
                result.unwrap();
            }

            let (schema, settings) = persisted_settings(&org, &stream).await;
            assert!(settings.is_llm_stream);
            let mut index_fields = settings.index_fields.clone();
            index_fields.sort();
            let expected: Vec<String> = (0..8).map(|i| format!("user_field_{i}")).collect();
            assert_eq!(index_fields, expected);
            for i in 0..3 {
                assert!(schema.field_with_name(&format!("column_{i}")).is_ok());
            }
        }
    }

    // regression: a node that missed the change event stayed stale however often it marked again
    #[tokio::test]
    async fn test_repeated_llm_mark_is_written_again() {
        infra::db::create_table().await.unwrap();
        let org = format!("llm_remark_{}", config::utils::rand::random_hex(6));
        let mark = || set_stream_is_llm(&org, "s", StreamType::Traces, true);
        mark().await.unwrap();

        // every write restores `created_at`, and every write sends the change event
        let (schema, _) = persisted_settings(&org, "s").await;
        let mut metadata = schema.metadata().clone();
        let start_dt = metadata["start_dt"].parse().unwrap();
        metadata.remove("created_at");
        let key = infra::schema::mk_key(&org, StreamType::Traces, "s");
        let value = json::to_vec(&[schema.with_metadata(metadata)]).unwrap();
        let store = infra::db::get_db().await;
        store
            .put(&key, value.into(), infra::db::NO_NEED_WATCH, Some(start_dt))
            .await
            .unwrap();

        mark().await.unwrap();
        let (schema, settings) = persisted_settings(&org, "s").await;
        assert!(schema.metadata().contains_key("created_at"));
        assert!(settings.is_llm_stream);
    }

    // ── DB Monitoring schema fields (design §4) ──────────────────────────────

    #[test]
    fn test_db_schema_fields_are_ten_utf8_plus_int64_batch_multiplier() {
        // Eleven columns total: ten Utf8 + the one Int64 exception.
        assert_eq!(DB_SCHEMA_FIELDS.len(), 11);
        for field in DB_SCHEMA_FIELDS.iter() {
            assert!(
                field.name().starts_with("o2_db_"),
                "bad name {}",
                field.name()
            );
            assert!(field.is_nullable());
            if field.name() == "o2_db_batch_multiplier" {
                assert_eq!(field.data_type(), &DataType::Int64);
            } else {
                assert_eq!(field.data_type(), &DataType::Utf8, "{}", field.name());
            }
        }
        assert!(
            DB_SCHEMA_FIELDS
                .iter()
                .any(|f| f.name() == "o2_db_batch_multiplier")
        );
    }

    #[test]
    fn test_append_db_fields_noop_without_uds() {
        // Empty defined_schema_fields means UDS is not enabled — nothing to
        // maintain and no settings write.
        let mut fields: Vec<String> = vec![];
        assert!(!append_db_fields_to_defined_schema_fields(&mut fields));
        assert!(fields.is_empty());
    }

    #[test]
    fn test_append_db_fields_appends_all_and_sorts() {
        let mut fields = vec!["service_name".to_string(), "duration".to_string()];
        assert!(append_db_fields_to_defined_schema_fields(&mut fields));
        for f in DB_SCHEMA_FIELDS.iter() {
            assert!(fields.iter().any(|n| n == f.name()), "missing {}", f.name());
        }
        let mut sorted = fields.clone();
        sorted.sort();
        assert_eq!(fields, sorted);
    }

    #[test]
    fn test_append_db_fields_idempotent() {
        let mut fields = vec!["service_name".to_string()];
        assert!(append_db_fields_to_defined_schema_fields(&mut fields));
        let after_first = fields.clone();
        assert!(!append_db_fields_to_defined_schema_fields(&mut fields));
        assert_eq!(fields, after_first);
    }

    #[test]
    fn test_split_start_dt_reads_the_version() {
        assert_eq!(
            split_start_dt("default/logs/slo_slices/1790056698540533", 3),
            Some((vec!["default", "logs", "slo_slices"], 1790056698540533))
        );
        assert_eq!(
            split_start_dt("logs/app/1790056698540533", 2),
            Some((vec!["logs", "app"], 1790056698540533))
        );
        assert_eq!(
            split_start_dt("app/1790056698540533", 1),
            Some((vec!["app"], 1790056698540533))
        );
        assert_eq!(
            split_start_dt("default/logs/slo_slices/-5", 3),
            Some((vec!["default", "logs", "slo_slices"], -5)),
            "back-dated versions sort before zero and are still valid keys"
        );
    }

    #[test]
    fn test_split_start_dt_reads_a_missing_version_as_zero() {
        assert_eq!(
            split_start_dt("default/logs/slo_slices", 3),
            Some((vec!["default", "logs", "slo_slices"], 0)),
            "build_key drops a zero start_dt"
        );
        assert_eq!(
            split_start_dt("logs/app", 2),
            Some((vec!["logs", "app"], 0))
        );
        assert_eq!(split_start_dt("app", 1), Some((vec!["app"], 0)));
    }

    #[test]
    fn test_split_start_dt_rejects_malformed_keys() {
        // a non-numeric version, rather than a panic on parse
        assert_eq!(split_start_dt("default/logs/slo_slices/soon", 3), None);
        // a stream name carrying a slash lands in the version's place
        assert_eq!(split_start_dt("default/logs/a/b/123", 3), None);
        // too few segments
        assert_eq!(split_start_dt("default/logs", 3), None);
        assert_eq!(split_start_dt("", 1), None);
        // an empty segment is not a stream
        assert_eq!(split_start_dt("default//slo_slices", 3), None);
    }

    #[test]
    fn test_gen_ai_prompt_version_is_utf8_in_schema_fields() {
        let field = GEN_AI_SCHEMA_FIELDS
            .iter()
            .find(|f| f.name() == "gen_ai_prompt_version")
            .expect("gen_ai_prompt_version field missing from GEN_AI_SCHEMA_FIELDS");
        assert_eq!(field.data_type(), &DataType::Utf8);
        assert!(field.is_nullable());
    }

    #[test]
    fn test_gen_ai_schema_fields_widens_existing_int64_prompt_version() {
        let existing_schema = SchemaCache::new(Schema::new(vec![Field::new(
            "gen_ai_prompt_version",
            DataType::Int64,
            true,
        )]));

        let missing = get_missing_or_widened_gen_ai_fields(&existing_schema);
        let prompt_version_field = missing.iter().find(|f| f.name() == "gen_ai_prompt_version");
        assert!(prompt_version_field.is_some());
        assert_eq!(prompt_version_field.unwrap().data_type(), &DataType::Utf8);
    }
}
