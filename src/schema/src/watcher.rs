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

//! Runtime watcher for schema cache updates and stream-local cache cleanup.

use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, OnceLock, atomic::Ordering},
    time::Duration,
};

use arrow_schema::Schema;
use async_trait::async_trait;
use common::infra::config::ORGANIZATIONS;
use config::{
    cluster::LOCAL_NODE_ID, get_config, ider::SnowflakeIdGenerator, is_local_disk_storage,
    meta::stream::StreamType, utils::json,
};
use infra::{
    cache,
    schema::{
        STREAM_RECORD_ID_GENERATOR, STREAM_SCHEMAS, STREAM_SCHEMAS_LATEST, SchemaCache,
        unwrap_stream_settings,
    },
};

#[async_trait]
pub trait OrganizationProvisioner: Send + Sync + 'static {
    fn should_auto_create_missing_orgs(&self) -> bool;

    async fn ensure_org_exists(&self, org_id: &str) -> Result<(), anyhow::Error>;
}

static ORGANIZATION_PROVISIONER: OnceLock<Arc<dyn OrganizationProvisioner>> = OnceLock::new();
static STREAM_DELETE_HOOK: OnceLock<StreamDeleteHook> = OnceLock::new();

pub type SchemaWatcher = Pin<Box<dyn Future<Output = Result<(), anyhow::Error>> + Send + 'static>>;

/// Gets a fully deleted stream's org, type and name inside the watcher loop, so it must not block.
pub type StreamDeleteHook = fn(&str, StreamType, &str);

pub fn set_organization_provisioner(
    provisioner: Arc<dyn OrganizationProvisioner>,
) -> Result<(), Arc<dyn OrganizationProvisioner>> {
    ORGANIZATION_PROVISIONER.set(provisioner)
}

/// Registers the full-stream-delete hook; a second registration is ignored.
pub fn set_stream_delete_hook(hook: StreamDeleteHook) {
    _ = STREAM_DELETE_HOOK.set(hook);
}

pub fn create_watcher() -> Result<SchemaWatcher, anyhow::Error> {
    let organization_provisioner = ORGANIZATION_PROVISIONER
        .get()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("organization provisioner is not initialized"))?;
    Ok(Box::pin(watch(organization_provisioner)))
}

async fn watch(
    organization_provisioner: Arc<dyn OrganizationProvisioner>,
) -> Result<(), anyhow::Error> {
    let key = "/schema/";
    let cluster_coordinator = infra::db::get_coordinator().await;
    let mut events = cluster_coordinator.watch(key).await?;
    let events = Arc::get_mut(&mut events).unwrap();
    log::info!("[Schema:watch] Start watching stream schema");
    loop {
        let ev = match events.recv().await {
            Some(ev) => ev,
            None => {
                log::error!("[Schema:watch] Event channel closed");
                break;
            }
        };
        log::debug!("[Schema:watch] Received event: {ev:?}");
        match ev {
            infra::db::Event::Put(ev) => {
                let key_columns = ev.key.split('/').collect::<Vec<&str>>();
                let (ev_key, ev_start_dt) = if key_columns.len() > 5 {
                    (
                        key_columns[..5].join("/"),
                        key_columns[5].parse().ok().or(ev.start_dt),
                    )
                } else {
                    (ev.key.to_string(), ev.start_dt)
                };

                let item_key = ev_key.strip_prefix(key).unwrap();
                let r = STREAM_SCHEMAS.read().await;
                let prev_start_dt = if let Some(schemas) = r.get(&item_key.to_owned()) {
                    let idx = if schemas.len() >= 2 {
                        schemas.len() - 2
                    } else {
                        0
                    };
                    schemas[idx].0
                } else {
                    0
                };
                drop(r);
                let ts_range = Some(version_range(ev_start_dt, prev_start_dt));

                let mut schema_versions =
                    match db::list_values_by_start_dt(&format!("{ev_key}/"), ts_range).await {
                        Ok(val) => val,
                        Err(e) => {
                            log::error!("[Schema:watch] Error getting value: {e}");
                            continue;
                        }
                    };
                if schema_versions.is_empty() {
                    log::warn!("[Schema:watch] No schema versions found, skip");
                    continue;
                }
                let latest_start_dt = schema_versions.last().unwrap().0;
                let mut latest_schema: Vec<Schema> =
                    match json::from_slice(&schema_versions.last().unwrap().1) {
                        Ok(val) => val,
                        Err(e) => {
                            log::error!(
                                "[Schema:watch] Error parsing schema, key: {item_key}, error: {e}"
                            );
                            continue;
                        }
                    };
                if latest_schema.is_empty() {
                    log::warn!("[Schema:watch] Latest schema is empty, skip");
                    continue;
                }
                let latest_schema = latest_schema.pop().unwrap();
                let settings = unwrap_stream_settings(&latest_schema).unwrap_or_default();
                if settings.store_original_data
                    && let dashmap::Entry::Vacant(entry) =
                        STREAM_RECORD_ID_GENERATOR.entry(item_key.to_string())
                {
                    entry.insert(SnowflakeIdGenerator::new(
                        LOCAL_NODE_ID.load(Ordering::Relaxed),
                    ));
                }
                infra::schema::put_stream_settings(item_key.to_string(), Arc::new(settings)).await;
                let mut w = STREAM_SCHEMAS_LATEST.write().await;
                infra::schema::insert_latest(
                    &mut w,
                    item_key.to_string(),
                    SchemaCache::new(latest_schema.clone()),
                );
                drop(w);
                // remove latest, already parsed it
                _ = schema_versions.pop().unwrap();
                // parse other versions
                let schema_versions = itertools::chain(
                    schema_versions.into_iter().map(|(start_dt, data)| {
                        (
                            start_dt,
                            json::from_slice::<Vec<Schema>>(&data)
                                .unwrap()
                                .pop()
                                .unwrap(),
                        )
                    }),
                    // add latest version here
                    vec![(latest_start_dt, latest_schema)],
                )
                .collect::<Vec<_>>();
                let mut w = STREAM_SCHEMAS.write().await;
                w.entry(item_key.to_string())
                    .and_modify(|existing_vec| {
                        existing_vec.retain(|(v, _)| schema_versions.iter().all(|(v1, _)| v1 != v));
                        existing_vec.extend(schema_versions.clone())
                    })
                    .or_insert(schema_versions);
                drop(w);
                let keys = item_key.split('/').collect::<Vec<&str>>();
                let org_id = keys[0];

                // if create_org_through_ingestion is enabled, we need to create the org
                // if it doesn't exist. Hence, we need to check if the org exists in the cache
                if organization_provisioner.should_auto_create_missing_orgs()
                    && !ORGANIZATIONS.read().await.contains_key(org_id)
                    && let Err(e) = organization_provisioner.ensure_org_exists(org_id).await
                {
                    log::error!("Failed to save organization in database: {e}");
                }
            }
            infra::db::Event::Delete(ev) => {
                let item_key = ev.key.strip_prefix(key).unwrap();
                let columns = item_key.split('/').collect::<Vec<&str>>();
                let org_id = columns[0];
                let stream_type = StreamType::from(columns[1]);
                let stream_name = columns[2];
                let start_dt = deleted_start_dt(&columns, ev.start_dt);
                log::warn!(
                    "[Schema:watch] Deleting schema cache for {org_id}/{stream_type}/{stream_name} with start_dt {start_dt}",
                );
                if start_dt > 0 {
                    // delete only one version
                    continue;
                }
                let mut w = STREAM_SCHEMAS.write().await;
                w.remove(item_key);
                drop(w);
                let mut w = STREAM_SCHEMAS_LATEST.write().await;
                infra::schema::remove_latest(&mut w, item_key);
                drop(w);
                STREAM_RECORD_ID_GENERATOR.remove(item_key);
                infra::schema::remove_stream_settings(item_key).await;
                notify_stream_deleted(org_id, stream_type, stream_name);
                cache::stats::remove_stream_stats(org_id, stream_name, stream_type);
                if let Err(e) =
                    ::db::compact::files::del_offset(org_id, stream_type, stream_name).await
                {
                    log::error!("[Schema:watch] del_offset: {e}");
                }
                ::db::compact::downsampling::evict_stream(org_id, stream_type, stream_name).await;

                if stream_type.eq(&StreamType::EnrichmentTables) && is_local_disk_storage() {
                    let data_dir = format!(
                        "{}files/{org_id}/{stream_type}/{stream_name}",
                        get_config().common.data_wal_dir
                    );
                    let path = std::path::Path::new(&data_dir);
                    if path.exists()
                        && let Err(e) = tokio::fs::remove_dir_all(path).await
                    {
                        log::error!("[Schema:watch] remove_dir_all: {e}");
                    };
                }
                if stream_type.eq(&StreamType::EnrichmentTables)
                    && let Err(e) =
                        config::utils::enrichment_local_cache::delete(org_id, stream_name).await
                {
                    log::error!("[Schema:watch] delete local enrichment file error: {e}");
                }

                // flush cache for the stream
                let org_id = org_id.to_string();
                let stream_name = stream_name.to_string();
                tokio::task::spawn(async move {
                    match flush_cache_for_stream(&org_id, stream_type, &stream_name).await {
                        Ok(()) => {
                            log::info!(
                                "[Schema:watch] flushed cache for stream {org_id}/{stream_type}/{stream_name}"
                            );
                        }
                        Err(e) => {
                            log::error!("[Schema:watch] flush cache for stream error: {e}");
                        }
                    }
                });
            }
            infra::db::Event::Empty => {}
        }
    }
    Ok(())
}

async fn flush_cache_for_stream(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> Result<(), anyhow::Error> {
    let stream_key = format!("{org_id}/{stream_type}/{stream_name}");
    // flush all memtables and persist to disk also delete parquet files from wal on ingester
    if config::cluster::LOCAL_NODE.is_ingester() {
        // get current max memtable id
        let max_memtable_id = ingester::get_max_memtable_id().await;
        ingester::rotate_all().await?;
        let ttl = get_config().limit.mem_persist_interval;
        // wait for max memtable id to be updated, skip it after retry 10 times
        for _ in 0..10 {
            let new_max_id = ingester::get_max_memtable_id().await;
            if new_max_id > max_memtable_id {
                break;
            }
            tokio::time::sleep(Duration::from_secs(ttl)).await;
        }
        // wait for persist done, skip it after retry 10 times
        for _ in 0..10 {
            if ingester::check_persist_done(max_memtable_id).await {
                break;
            }
            tokio::time::sleep(Duration::from_secs(ttl)).await;
        }
        // delete parquet files from wal
        let wal_dir = &get_config().common.data_wal_dir;
        let stream_dir = format!("{wal_dir}files/{stream_key}");
        if let Err(e) = tokio::fs::remove_dir_all(&stream_dir).await
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(anyhow::anyhow!(
                "Failed to delete parquet files from wal: {stream_dir}, error: {e}"
            ));
        }
    }

    // remove result cache / agg cache / files cache for the stream on querier
    // also try to remove the cache from ingester, some test case will query from ingester directly
    if config::cluster::LOCAL_NODE.is_ingester() || config::cluster::LOCAL_NODE.is_querier() {
        let cache_dir = &get_config().common.data_cache_dir;
        // remove result cache
        let result_cache_dir = format!("{cache_dir}results/{stream_key}");
        if let Err(e) = tokio::fs::remove_dir_all(&result_cache_dir).await
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(anyhow::anyhow!(
                "Failed to delete result cache: {result_cache_dir}, error: {e}"
            ));
        }
        // remove agg cache
        let agg_cache_dir = format!("{cache_dir}aggregations/{stream_key}");
        if let Err(e) = tokio::fs::remove_dir_all(&agg_cache_dir).await
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(anyhow::anyhow!(
                "Failed to delete agg cache: {agg_cache_dir}, error: {e}"
            ));
        }
        // remove parquet cache
        let parquet_cache_dir = format!("{cache_dir}files/{stream_key}");
        if let Err(e) = tokio::fs::remove_dir_all(&parquet_cache_dir).await
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(anyhow::anyhow!(
                "Failed to delete parquet cache: {parquet_cache_dir}, error: {e}"
            ));
        }
        // remove metrics cache
        // !!! we can't remove metrics cache, because metrics cache doesn't persist with stream name
    }

    Ok(())
}

fn version_range(event: Option<i64>, previous: i64) -> (i64, i64) {
    // Some(0) refreshes a rewritten legacy row. An unbounded SQL read loses the physical starts.
    let start = match event {
        Some(ts) if previous == 0 || ts < previous => ts,
        _ => previous,
    };
    (start, i64::MAX)
}

/// The schema version a delete event removes; 0 means the whole stream.
fn deleted_start_dt(columns: &[&str], ev_start_dt: Option<i64>) -> i64 {
    match columns.get(3) {
        Some(start_dt) => start_dt.parse::<i64>().unwrap_or_default(),
        None => ev_start_dt.unwrap_or_default(),
    }
}

fn notify_stream_deleted(org_id: &str, stream_type: StreamType, stream_name: &str) {
    if let Some(hook) = STREAM_DELETE_HOOK.get() {
        hook(org_id, stream_type, stream_name);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    static DELETED: Mutex<Vec<String>> = Mutex::new(Vec::new());

    fn record(org_id: &str, stream_type: StreamType, stream_name: &str) {
        DELETED
            .lock()
            .unwrap()
            .push(format!("{org_id}/{stream_type}/{stream_name}"));
    }

    fn ignore(_: &str, _: StreamType, _: &str) {}

    #[tokio::test]
    async fn widening_watch_keeps_physical_starts_after_version_zero() -> anyhow::Result<()> {
        infra::db::create_table().await?;
        let org = format!("legacy_{}", config::utils::time::now_micros());
        let key = infra::schema::mk_key(&org, StreamType::Logs, "app");
        let db = infra::db::get_db().await;
        for start in [0, 100, 200, 300] {
            let mut schema = Schema::empty();
            schema.metadata.insert("start_dt", start.to_string());
            db.put(
                &key,
                json::to_vec(&[schema])?.into(),
                infra::db::NO_NEED_WATCH,
                Some(start),
            )
            .await?;
        }
        for previous in [200, 0] {
            let versions = db
                .list_values_by_start_dt(&format!("{key}/"), Some(version_range(Some(0), previous)))
                .await?;
            assert_eq!(
                versions.iter().map(|(ts, _)| *ts).collect::<Vec<_>>(),
                [0, 100, 200, 300]
            );
        }
        Ok(())
    }

    #[test]
    fn widening_watch_refresh_includes_future_versions() {
        let now = config::utils::time::now_micros();
        let future = now + 3_600_000_000;
        for (event, previous) in [(now, future), (future, now), (0, future)] {
            let (start, end) = version_range(Some(event), previous);
            assert!(start <= future && end > future);
        }
    }

    #[test]
    fn only_a_delete_without_a_version_removes_the_whole_stream() {
        let key = |item: &'static str| item.split('/').collect::<Vec<&str>>();
        assert_eq!(deleted_start_dt(&key("o1/logs/triggers"), None), 0);
        assert_eq!(deleted_start_dt(&key("o1/logs/triggers/1700"), None), 1700);
        assert_eq!(deleted_start_dt(&key("o1/logs/triggers"), Some(1700)), 1700);
    }

    #[test]
    fn the_delete_hook_is_optional_and_set_once() {
        notify_stream_deleted("o1", StreamType::Logs, "triggers");
        set_stream_delete_hook(record);
        set_stream_delete_hook(ignore);
        notify_stream_deleted("o1", StreamType::Logs, "triggers");
        assert_eq!(
            *DELETED.lock().unwrap(),
            vec!["o1/logs/triggers".to_string()]
        );
    }
}
