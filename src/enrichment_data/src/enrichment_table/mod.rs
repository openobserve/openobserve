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

use std::{collections::HashMap, io::Error, sync::Arc};

use arrow_schema::Schema;
use axum::{extract::Multipart, http::StatusCode, response::Response as HttpResponse};
use bytes::Bytes;
use chrono::Utc;
use common::meta::http::{ERROR_HEADER, HttpResponse as MetaHttpResponse, error_header_value};
use config::{
    SIZE_IN_MB, TIMESTAMP_COL_NAME,
    cluster::LOCAL_NODE,
    get_config,
    meta::stream::StreamType,
    utils::{
        flatten::format_key,
        json,
        schema::{format_stream_name, infer_json_schema_from_map},
    },
};
use db;
use hashbrown::HashSet;
use infra::{
    cache::stats,
    schema::{STREAM_RECORD_ID_GENERATOR, STREAM_SCHEMAS, STREAM_SCHEMAS_LATEST, SchemaCache},
};

use crate::enrichment::storage::Values;

pub mod cache;
pub mod geoip;
pub mod list_marker;
pub mod runtime;
pub mod snapshot;
mod upload;
pub mod url_processor;
pub mod write_lock;

// Re-export the initialization function for easy access
pub use url_processor::init_url_processor;

/// A delete waits this long for a list's writer, not the hour a background write may.
const DELETE_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// Saves a table's rows; a threat-intel list is written under its table write lock.
pub async fn save_enrichment_data(
    org_id: &str,
    table_name: &str,
    payload: Vec<json::Map<String, json::Value>>,
    append_data: bool,
) -> Result<HttpResponse, Error> {
    save_enrichment_data_as(org_id, table_name, payload, append_data, None, false).await
}

/// [`save_enrichment_data`] authorized for the table as it was; a list changed since is a 409.
/// `security_list` is a Security route's write, which marks the table as a list.
pub async fn save_enrichment_data_as(
    org_id: &str,
    table_name: &str,
    payload: Vec<json::Map<String, json::Value>>,
    append_data: bool,
    authorized_existing: Option<bool>,
    security_list: bool,
) -> Result<HttpResponse, Error> {
    let stream_name = format_stream_name(table_name.trim().to_string());
    let lock = match write_lock::TableWriteLock::acquire_if_guarded(org_id, &stream_name).await {
        Ok(lock) => lock,
        Err(e) => {
            return Ok(MetaHttpResponse::service_unavailable(format!(
                "enrichment table [{stream_name}] is being written, try again: {e}"
            )));
        }
    };
    let Some(lock) = lock else {
        return save_unlocked(org_id, table_name, payload, append_data, None).await;
    };
    let res = match changed_since_authorized(org_id, &stream_name, authorized_existing).await {
        Some(refused) => Ok(refused),
        None => {
            save_list(
                &lock,
                org_id,
                table_name,
                &stream_name,
                payload,
                (append_data, security_list),
            )
            .await
        }
    };
    lock.release().await;
    res
}

/// [`save_enrichment_data`] for a caller already holding the table's write lock.
pub async fn save_enrichment_data_under(
    lock: &write_lock::TableWriteLock,
    org_id: &str,
    table_name: &str,
    payload: Vec<json::Map<String, json::Value>>,
    append_data: bool,
) -> Result<HttpResponse, Error> {
    save_held(lock, org_id, table_name, payload, append_data).await
}

/// For a write under `lock` that stores nothing new: shows rows an earlier write left hidden.
pub async fn reconcile_list(
    lock: &write_lock::TableWriteLock,
    org_id: &str,
    stream_name: &str,
) -> HttpResponse {
    let Some(fence) = lock.fence() else {
        return MetaHttpResponse::json(MetaHttpResponse::message(
            StatusCode::OK,
            "Nothing to save",
        ));
    };
    let hold = match fence.hold().await {
        Ok(Some(hold)) => hold,
        Ok(None) => return lost_lock(stream_name),
        Err(e) => return unchecked_lock(stream_name, &e),
    };
    if let Err(res) = reconcile_cutoff(&hold, org_id, stream_name).await {
        return res;
    }
    if let Err(e) = hold.commit().await {
        return MetaHttpResponse::service_unavailable(format!(
            "enrichment table [{stream_name}] write could not be committed; nothing was written: {e}"
        ));
    }
    notify(org_id, stream_name).await;
    if let Err(e) = sync_regions(fence, org_id, stream_name).await {
        return MetaHttpResponse::service_unavailable(format!(
            "enrichment table [{stream_name}] was saved here, but other regions were not told; \
             save it again: {e}"
        ));
    }
    MetaHttpResponse::json(MetaHttpResponse::message(
        StatusCode::OK,
        "Saved enrichment table",
    ))
}

/// Whether a table has a schema, stats or URL jobs, from the primary, as a lock holder must read.
pub async fn table_exists_now(org_id: &str, stream_name: &str) -> anyhow::Result<bool> {
    Ok(infra::table::enrichment_tables::exists_primary(org_id, stream_name).await?)
}

/// Rows a guarded delete left behind its schema, even with a URL job or stats left beside them.
pub async fn has_orphan_rows(org_id: &str, stream_name: &str) -> anyhow::Result<bool> {
    use infra::table::enrichment_tables::{max_created_at_primary, schema_exists_primary};
    Ok(!schema_exists_primary(org_id, stream_name).await?
        && max_created_at_primary(org_id, stream_name).await?.is_some())
}

/// The write lock a delete of `stream_name` holds throughout, or the 503 refusing the delete.
pub async fn lock_for_delete(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Result<Option<write_lock::TableWriteLock>, HttpResponse> {
    lock_for_delete_within(org_id, stream_name, stream_type, DELETE_LOCK_WAIT).await
}

/// The fence a delete under `lock` runs every step in, or the 503 when another writer has it.
pub async fn hold_for_delete(
    lock: Option<&write_lock::TableWriteLock>,
    stream_name: &str,
) -> Result<Option<write_lock::FenceHold>, HttpResponse> {
    let Some(fence) = lock.and_then(write_lock::TableWriteLock::fence) else {
        return Ok(None);
    };
    match fence.hold().await {
        Ok(Some(hold)) => Ok(Some(hold)),
        Ok(None) => Err(MetaHttpResponse::service_unavailable(format!(
            "enrichment table [{stream_name}] write lock passed to another writer; nothing was deleted"
        ))),
        Err(e) => Err(MetaHttpResponse::service_unavailable(format!(
            "enrichment table [{stream_name}] write lock could not be checked; nothing was deleted: {e}"
        ))),
    }
}

pub async fn delete_enrichment_table(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    time_range: (i64, i64),
    db_rows: bool,
) {
    log::info!("deleting enrichment table  {stream_name}");
    // delete stream schema
    if let Err(e) = db::schema::delete(org_id, stream_name, Some(stream_type)).await {
        log::error!("Error deleting stream schema: {e}");
    }

    if let Err(e) = crate::enrichment::storage::local::delete(org_id, stream_name).await {
        log::error!("Error deleting enrichment table from local cache: {e}");
    }
    if db_rows
        && let Err(e) = crate::enrichment::storage::database::delete(org_id, stream_name).await
    {
        log::error!("Error deleting enrichment table from database: {e}");
    }

    if let Err(e) = delete_from_file_list(org_id, stream_type, stream_name, time_range).await {
        log::error!("Error deleting enrichment table from file list: {e}");
    }

    // delete stream schema cache
    let key = format!("{org_id}/{stream_type}/{stream_name}");
    let mut w = STREAM_SCHEMAS.write().await;
    w.remove(&key);
    drop(w);
    let mut w = STREAM_SCHEMAS_LATEST.write().await;
    infra::schema::remove_latest(&mut w, &key);
    drop(w);

    // delete stream settings cache
    infra::schema::remove_stream_settings(&key).await;

    // delete record_id generator if present
    {
        STREAM_RECORD_ID_GENERATOR.remove(&key);
    }

    // delete stream key
    if let Err(e) = db::enrichment_table::delete(org_id, stream_name).await {
        log::error!("Error deleting enrichment table: {e}");
    }

    // delete stream stats cache
    stats::remove_stream_stats(org_id, stream_name, stream_type);
    log::info!("deleted enrichment table  {stream_name}");
}

pub async fn extract_multipart(
    mut payload: Multipart,
    append_data: bool,
) -> Result<Vec<json::Map<String, json::Value>>, Error> {
    let mut records = Vec::new();
    let mut headers_set = HashSet::new();

    while let Ok(Some(mut field)) = payload.next_field().await {
        if field.file_name().is_none() {
            continue;
        }

        let mut data = Bytes::new();
        while let Some(chunk) = field.chunk().await.transpose() {
            let chunk = chunk.unwrap();
            // Reconstruct entire data bytes here to prevent fragmentation of values.
            data = Bytes::from([data.as_ref(), chunk.as_ref()].concat());
        }

        let mut rdr = csv::Reader::from_reader(data.as_ref());
        let headers: csv::StringRecord = rdr
            .headers()?
            .iter()
            .map(|x| {
                let mut x = x.trim().to_string();
                format_key(&mut x);
                headers_set.insert(x.clone());
                x
            })
            .collect::<Vec<_>>()
            .into();

        for result in rdr.records() {
            // The iterator yields Result<StringRecord, Error>, so we check the
            // error here.
            let record = result?;
            // Transform the record to a JSON value
            let mut json_record = json::Map::new();

            for (header, field) in headers.iter().zip(record.iter()) {
                json_record.insert(header.into(), json::Value::String(field.into()));
            }

            if !json_record.is_empty() {
                records.push(json_record);
            }
        }
    }

    if records.is_empty() && !headers_set.is_empty() && !append_data {
        // If the records are empty, that means user has uploaded only headers, not the data
        // So, we can assume that the user wants to upload an enrichment table with no row data.
        // The headers are the columns of the enrichment table. Lets push a json
        // with the headers as the keys and empty strings as the values.

        // This way we will still have the headers in the enrichment table.
        // And the enrichment table will not be deleted.
        let mut json_record = json::Map::new();
        for header in headers_set {
            json_record.insert(header, json::Value::String("".to_string()));
        }
        records.push(json_record);
    }

    Ok(records)
}

pub async fn cleanup_enrichment_table_resources(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) {
    // Only org deletion lands here: no one waits to retry, and the org's data goes regardless.
    let lock = write_lock::TableWriteLock::acquire_if_guarded(org_id, stream_name)
        .await
        .inspect_err(|e| log::error!("[ENRICHMENT_TABLE] write lock for {stream_name}: {e}"))
        .ok()
        .flatten();
    let hold = hold_for_delete(lock.as_ref(), stream_name)
        .await
        .ok()
        .flatten();
    if !cleanup_enrichment_table_resources_under(hold.as_ref(), org_id, stream_name, stream_type)
        .await
    {
        cleanup_unlocked(org_id, stream_name, stream_type, true).await;
    }
    if let Some(hold) = hold
        && let Err(e) = hold.commit().await
    {
        log::error!("[ENRICHMENT_TABLE] committing the delete of {org_id}/{stream_name}: {e}");
    }
    if let Some(lock) = lock {
        lock.release().await;
    }
}

/// [`cleanup_enrichment_table_resources`] under [`hold_for_delete`]'s hold; false if fenced out.
pub async fn cleanup_enrichment_table_resources_under(
    hold: Option<&write_lock::FenceHold>,
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> bool {
    if let Some(hold) = hold {
        match hold.write_rows(stream_name, true, None).await {
            Ok(true) => {}
            Ok(false) => {
                log::warn!(
                    "[ENRICHMENT_TABLE] delete of {org_id}/{stream_name} fenced out by a later writer"
                );
                return false;
            }
            Err(e) => {
                log::error!("[ENRICHMENT_TABLE] deleting the rows of {org_id}/{stream_name}: {e}");
                return false;
            }
        }
    }
    cleanup_unlocked(org_id, stream_name, stream_type, hold.is_none()).await;
    true
}

pub async fn delete_from_file_list(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: (i64, i64),
) -> Result<(), anyhow::Error> {
    compaction::retention::delete_from_file_list(org_id, stream_type, stream_name, time_range)
        .await
        .map_err(|e| {
            log::error!("[ENRICHMENT_TABLE] delete_from_file_list failed: {e}");
            e
        })?;

    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
        let cfg = get_o2_config();
        if cfg.super_cluster.enabled {
            let time_range = config::meta::stream::TimeRange::new(time_range.0, time_range.1);
            let time_range_str = serde_json::to_string(&time_range).unwrap();
            let file_list_key =
                format!("/enrichment_file_list_delete/{org_id}/{stream_type}/{stream_name}");

            // broadcast the event to other region compactor nodes
            if let Err(e) = o2_enterprise::enterprise::super_cluster::queue::put(
                &file_list_key,
                time_range_str.into(),
                false,
                None,
            )
            .await
            {
                log::error!(
                    "[ENRICHMENT_TABLE] Error broadcasting enrichment table {org_id}/{stream_name} file list delete event: {e}"
                );
            }
            // let _ = o2_enterprise::enterprise::super_cluster::queue::file_list_delete(
            //     file_list_key,
            //     time_range,
            // )
            // .await;
        }
    }
    Ok(())
}

async fn lock_for_delete_within(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    wait: std::time::Duration,
) -> Result<Option<write_lock::TableWriteLock>, HttpResponse> {
    if stream_type != StreamType::EnrichmentTables || !write_lock::is_guarded(stream_name) {
        return Ok(None);
    }
    match write_lock::TableWriteLock::acquire_within(org_id, stream_name, wait).await {
        Ok(lock) => Ok(Some(lock)),
        Err(e) => {
            log::warn!("[ENRICHMENT_TABLE] delete of {org_id}/{stream_name} refused: {e}");
            Err(MetaHttpResponse::service_unavailable(format!(
                "Enrichment table {stream_name} is being written; try the delete again"
            )))
        }
    }
}

async fn cleanup_unlocked(org_id: &str, stream_name: &str, stream_type: StreamType, db_rows: bool) {
    log::info!("cleaning up enrichment table  resources {stream_name}");
    if let Err(e) = crate::enrichment::storage::local::delete(org_id, stream_name).await {
        log::error!("Error deleting enrichment table from local cache: {e}");
    }
    if db_rows
        && let Err(e) = crate::enrichment::storage::database::delete(org_id, stream_name).await
    {
        log::error!("Error deleting enrichment table from database: {e}");
    }

    // delete stream key
    if let Err(e) = db::enrichment_table::delete(org_id, stream_name).await {
        log::error!("Error deleting enrichment table: {e}");
    }

    // delete URL job record if it exists
    if let Err(e) = db::enrichment_table::delete_url_job(org_id, stream_name).await {
        log::error!("Error deleting enrichment table URL job: {e}");
    }
    if stream_type == StreamType::EnrichmentTables
        && let Err(e) = list_marker::unmark(org_id, stream_name).await
    {
        log::error!("Error deleting the Security list marker of {stream_name}: {e}");
    }

    // delete stream stats cache
    stats::remove_stream_stats(org_id, stream_name, stream_type);
    log::info!("deleted enrichment table  {stream_name}");
}

/// A Security list upload: every row under the list rules, or nothing stored; a table of an intel
/// name that no Security route wrote is stored as any other table.
async fn save_list(
    lock: &write_lock::TableWriteLock,
    org_id: &str,
    table_name: &str,
    _stream_name: &str,
    payload: Vec<json::Map<String, json::Value>>,
    (append_data, security_list): (bool, bool),
) -> Result<HttpResponse, Error> {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::security::intel::lists::plan_upload;

        let marked = match list_marker::has_list_rules(org_id, _stream_name).await {
            Ok(marked) => marked,
            Err(e) => {
                return Ok(MetaHttpResponse::service_unavailable(format!(
                    "enrichment table [{_stream_name}] could not be checked for the Security list \
                     rules, so nothing was stored: {e}"
                )));
            }
        };
        if !marked && !security_list {
            return save_held(lock, org_id, table_name, payload, append_data).await;
        }
        let stored = if append_data {
            match snapshot::read_complete_rows(lock, org_id, _stream_name).await {
                Ok(rows) => rows,
                Err(e) => {
                    return Ok(MetaHttpResponse::service_unavailable(format!(
                        "enrichment table [{_stream_name}] could not be read in full to check \
                         for duplicates, so nothing was stored: {e}"
                    )));
                }
            }
        } else {
            Vec::new()
        };
        let plan = match plan_upload(&stored, payload, append_data) {
            Ok(plan) => plan,
            Err(refusal) => return Ok(MetaHttpResponse::bad_request(refusal.to_string())),
        };
        // An append of nothing new has no schema to check, only rows to show.
        let res = if append_data && plan.rows.is_empty() {
            reconcile_list(lock, org_id, _stream_name).await
        } else {
            save_held(lock, org_id, table_name, plan.rows, append_data).await?
        };
        if !res.status().is_success() {
            return Ok(res);
        }
        if !marked && let Err(e) = list_marker::mark(org_id, _stream_name).await {
            return Ok(MetaHttpResponse::service_unavailable(format!(
                "enrichment table [{_stream_name}] was saved but not recorded as a Security list; \
                 save it again: {e}"
            )));
        }
        if plan.duplicates == 0 {
            return Ok(res);
        }
        Ok(MetaHttpResponse::json(MetaHttpResponse::message(
            StatusCode::OK,
            format!(
                "Saved enrichment table; skipped {} duplicate indicators",
                plan.duplicates
            ),
        )))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = security_list;
        save_held(lock, org_id, table_name, payload, append_data).await
    }
}

/// The 409 for an upload authorized against a table state that another writer has changed.
async fn changed_since_authorized(
    org_id: &str,
    stream_name: &str,
    authorized_existing: Option<bool>,
) -> Option<HttpResponse> {
    let authorized_existing = authorized_existing?;
    match table_exists_now(org_id, stream_name).await {
        Ok(exists) if exists == authorized_existing => None,
        Ok(_) => Some(MetaHttpResponse::conflict(format!(
            "enrichment table [{stream_name}] was created or deleted while this upload was \
             received; nothing was stored, send it again"
        ))),
        Err(e) => Some(MetaHttpResponse::service_unavailable(format!(
            "enrichment table [{stream_name}] could not be checked, so nothing was stored: {e}"
        ))),
    }
}

/// [`save_unlocked`] in one fence hold, committed only when every step succeeded.
async fn save_held(
    lock: &write_lock::TableWriteLock,
    org_id: &str,
    table_name: &str,
    payload: Vec<json::Map<String, json::Value>>,
    append_data: bool,
) -> Result<HttpResponse, Error> {
    let stream_name = format_stream_name(table_name.trim().to_string());
    let Some(fence) = lock.fence() else {
        return save_unlocked(org_id, table_name, payload, append_data, None).await;
    };
    let hold = match fence.hold().await {
        Ok(Some(hold)) => hold,
        Ok(None) => return Ok(lost_lock(&stream_name)),
        Err(e) => return Ok(unchecked_lock(&stream_name, &e)),
    };
    let res = save_unlocked(org_id, table_name, payload, append_data, Some(&hold)).await?;
    if !res.status().is_success() {
        return Ok(res);
    }
    if let Err(e) = hold.commit().await {
        return Ok(MetaHttpResponse::service_unavailable(format!(
            "enrichment table [{stream_name}] write could not be committed; nothing was written: {e}"
        )));
    }
    notify(org_id, &stream_name).await;
    if let Err(e) = sync_regions(fence, org_id, &stream_name).await {
        return Ok(MetaHttpResponse::service_unavailable(format!(
            "enrichment table [{stream_name}] was saved here, but other regions were not told; \
             save it again: {e}"
        )));
    }
    Ok(res)
}

/// Sends a guarded list's committed stats to the regions that search this one for its rows.
pub(crate) async fn sync_regions(
    fence: &write_lock::Fence,
    org_id: &str,
    stream_name: &str,
) -> anyhow::Result<()> {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::{common::config::get_config, super_cluster::queue};

        if !get_config().super_cluster.enabled {
            return Ok(());
        }
        // Held while sent, so a later holder's stats always follow these; it sends its own.
        let Some(hold) = fence.hold().await? else {
            return Ok(());
        };
        let Some(stats) =
            infra::table::enrichment_tables::get_meta_stats_primary(org_id, stream_name).await
        else {
            return Ok(());
        };
        let key = format!(
            "{}/{org_id}/{stream_name}",
            infra::table::enrichment_tables::ENRICHMENT_TABLE_META_STREAM_STATS_KEY
        );
        queue::put(&key, serde_json::to_vec(&stats)?.into(), false, None).await?;
        hold.commit().await?;
    }
    #[cfg(not(feature = "enterprise"))]
    let _ = (fence, org_id, stream_name);
    Ok(())
}

/// Republishes the cutoff, so rows an earlier write committed without one become visible.
async fn reconcile_cutoff(
    hold: &write_lock::FenceHold,
    org_id: &str,
    stream_name: &str,
) -> Result<(), HttpResponse> {
    let stats = infra::table::enrichment_tables::get_meta_stats_primary(org_id, stream_name)
        .await
        .unwrap_or_default();
    publish_stats(
        Some(hold),
        org_id,
        stream_name,
        None,
        stats.end_time,
        stats.size,
    )
    .await
}

/// Tells every node to reload the table, once its rows are what a reload would read.
async fn notify(org_id: &str, stream_name: &str) {
    if let Err(e) = db::enrichment_table::notify_update(org_id, stream_name).await {
        log::error!("Error notifying enrichment table {org_id}/{stream_name} update: {e}");
    }
}

/// Publishes the table's visibility cutoff and size; a guarded table only while `hold` holds.
async fn publish_stats(
    hold: Option<&write_lock::FenceHold>,
    org_id: &str,
    stream_name: &str,
    replaced_at: Option<i64>,
    end_time: i64,
    size: i64,
) -> Result<(), HttpResponse> {
    let mut stats = match hold {
        Some(hold) => {
            match hold.is_current().await {
                Ok(true) => {}
                Ok(false) => return Err(lost_lock(stream_name)),
                Err(e) => return Err(unchecked_lock(stream_name, &e)),
            }
            infra::table::enrichment_tables::get_meta_stats_primary(org_id, stream_name).await
        }
        None => db::enrichment_table::get_meta_table_stats(org_id, stream_name).await,
    }
    .unwrap_or_default();
    if let Some(started_at) = replaced_at {
        stats.start_time = started_at;
    }
    if stats.start_time == 0 {
        stats.start_time = db::enrichment_table::get_start_time(org_id, stream_name).await;
    }
    stats.end_time = end_time;
    stats.size = size;
    // Stream stats lag an upload, so the size `ZO_ENRICHMENT_TABLE_LIMIT` checks is kept here.
    let Some(hold) = hold else {
        if let Err(e) =
            db::enrichment_table::update_meta_table_stats(org_id, stream_name, stats).await
        {
            log::error!("[ENRICHMENT_TABLE] publishing the stats of {org_id}/{stream_name}: {e}");
        }
        return Ok(());
    };
    // A batch committed by a write whose cutoff never landed is part of the list too.
    match infra::table::enrichment_tables::max_created_at_primary(org_id, stream_name).await {
        Ok(stored) => stats.end_time = stats.end_time.max(stored.unwrap_or_default()),
        Err(e) => {
            return Err(MetaHttpResponse::internal_error(format!(
                "enrichment table [{stream_name}] stats could not be published: {e}"
            )));
        }
    }
    match hold.put_meta_stats(stream_name, &stats).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(lost_lock(stream_name)),
        Err(e) => Err(MetaHttpResponse::internal_error(format!(
            "enrichment table [{stream_name}] stats could not be published: {e}"
        ))),
    }
}

async fn save_unlocked(
    org_id: &str,
    table_name: &str,
    payload: Vec<json::Map<String, json::Value>>,
    append_data: bool,
    hold: Option<&write_lock::FenceHold>,
) -> Result<HttpResponse, Error> {
    // let start = std::time::Instant::now();
    let started_at = Utc::now().timestamp_micros();
    let cfg = get_config();

    // let mut hour_key = String::new();
    // let mut buf: HashMap<String, SchemaRecords> = HashMap::new();
    let table_name = table_name.trim();
    let stream_name = format_stream_name(table_name.to_string());

    if !LOCAL_NODE.is_ingester() {
        return Ok(MetaHttpResponse::error_with_header(
            StatusCode::INTERNAL_SERVER_ERROR,
            "not an ingester",
        ));
    }

    // check if we are allowed to ingest
    if db::compact::retention::is_deleting_stream(
        org_id,
        StreamType::EnrichmentTables,
        &stream_name,
        None,
    ) {
        return Ok(MetaHttpResponse::error_with_header(
            StatusCode::BAD_REQUEST,
            format!("enrichment table [{stream_name}] is being deleted"),
        ));
    }
    // checked before a replace deletes the table's current data
    if let Some(violation) =
        infra::file_list::stream_key_violation(org_id, StreamType::EnrichmentTables, &stream_name)
    {
        return Ok(MetaHttpResponse::bad_request(violation));
    }

    // Estimate the size of the payload in json format in bytes
    let mut bytes_in_payload = 0;
    for p in payload.iter() {
        match json::to_value(p) {
            Ok(v) => bytes_in_payload += json::estimate_json_bytes(&v),
            Err(_) => {
                return Ok(MetaHttpResponse::bad_request(
                    "Invalid JSON payload: Could not convert file data into valid JSON object",
                ));
            }
        }
    }

    let current_size_in_bytes = if append_data {
        db::enrichment_table::get_table_size(org_id, &stream_name).await
    } else {
        // If we are not appending data, we do not need to check the current size
        // we will simply use the payload size to check if it exceeds the max size
        0.0
    };
    let enrichment_table_max_size = cfg.limit.enrichment_table_max_size as f64;
    let total_expected_size_in_bytes = current_size_in_bytes + bytes_in_payload as f64;
    let total_expected_size_in_mb = total_expected_size_in_bytes / SIZE_IN_MB;
    log::info!(
        "enrichment table [{stream_name}] current stats in bytes: {current_size_in_bytes:?} vs total expected size in mb: {total_expected_size_in_mb} vs max_table_size in mb: {enrichment_table_max_size}"
    );

    // we need to check if the storage size exceeds the max size
    // if not, we can append the data
    // if it does, we need to return an error
    if total_expected_size_in_mb > enrichment_table_max_size {
        return Ok(MetaHttpResponse::bad_request(format!(
            "enrichment table [{stream_name}] total expected storage size {total_expected_size_in_mb} exceeds max storage size {enrichment_table_max_size}"
        )));
    }

    if let Some(res) = stale_hold(hold, &stream_name).await {
        return Ok(res);
    }
    let mut stream_schema_map: HashMap<String, SchemaCache> = HashMap::new();
    let upload = upload::begin_upload(
        org_id,
        &stream_name,
        append_data,
        hold.is_some(),
        &mut stream_schema_map,
    )
    .await;

    let mut records = vec![];
    let mut records_size = 0;
    let timestamp = Utc::now().timestamp_micros();
    for mut json_record in payload {
        // Use now as _timestamp in the json records, as we don't
        // care about the timestamp in enrichment tables. Also, we can use the timestamp
        // as start_time and end_time in the meta table stats.
        json_record.insert(
            TIMESTAMP_COL_NAME.to_string(),
            json::Value::Number(timestamp.into()),
        );

        let record = json::Value::Object(json_record);
        let record_size = json::estimate_json_bytes(&record);
        records.push(record);
        records_size += record_size;
    }

    let mut record_vals = vec![];
    for record in records.iter() {
        record_vals.push(record.as_object().unwrap());
    }

    // disallow schema change for enrichment tables
    let inferred_schema = infer_json_schema_from_map(
        &stream_name,
        StreamType::EnrichmentTables,
        record_vals.iter().take(1).copied(),
    )
    .map_err(|_e| std::io::Error::other("Error inferring schema"))?;
    let db_schema = stream_schema_map
        .get(&stream_name)
        .map(|s| s.schema().as_ref().clone())
        .unwrap_or_else(Schema::empty);
    if !db_schema.fields().is_empty() && db_schema.fields().ne(inferred_schema.fields()) {
        log::error!("Schema mismatch for enrichment table {org_id}/{stream_name}");
        return Ok(MetaHttpResponse::error_with_header(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Schema mismatch for enrichment table {org_id}/{stream_name}"),
        ));
    }

    let check = upload::check_upload_schema(
        upload,
        org_id,
        &stream_name,
        &mut stream_schema_map,
        record_vals,
        timestamp,
    )
    .await;
    let schema = match checked_schema(check.map(drop), &stream_schema_map, &stream_name) {
        Ok(schema) => schema,
        Err(res) => return Ok(res),
    };

    // A guarded replace deletes its rows whether or not a schema survived an interrupted one.
    if let Some(hold) = hold {
        match crate::enrichment::storage::database::store_held(
            hold,
            &stream_name,
            &records,
            timestamp,
            !append_data,
        )
        .await
        {
            Ok(true) => {}
            Ok(false) => return Ok(lost_lock(&stream_name)),
            Err(e) => {
                log::error!("Error writing enrichment table to database: {e}");
                return Ok(MetaHttpResponse::internal_error(format!(
                    "Error writing enrichment table to database: {e}"
                )));
            }
        }
    }
    if records.is_empty() {
        if let Some(hold) = hold
            && let Err(res) = reconcile_cutoff(hold, org_id, &stream_name).await
        {
            return Ok(res);
        }
        return Ok(MetaHttpResponse::json(MetaHttpResponse::message(
            StatusCode::OK,
            "Saved enrichment table",
        )));
    }

    // A guarded table's rows went to the database in the fenced write above.
    if hold.is_none() {
        // If data size is less than the merge threshold, we can store it in the database
        let merge_threshold_mb = crate::enrichment::storage::remote::get_merge_threshold_mb()
            .await
            .unwrap_or(100) as f64;
        if (records_size as f64) < merge_threshold_mb * SIZE_IN_MB {
            if let Err(e) = crate::enrichment::storage::database::store(
                org_id,
                &stream_name,
                &records,
                timestamp,
            )
            .await
            {
                log::error!("Error writing enrichment table to database: {e}");
                let mut resp =
                    MetaHttpResponse::internal_error("Error writing enrichment table to database");
                resp.headers_mut().insert(
                    ERROR_HEADER,
                    error_header_value(&format!("Error writing enrichment table to database: {e}")),
                );
                return Ok(resp);
            }
        } else {
            // If data size is greater than the merge threshold, we can store it directly to s3
            if let Err(e) =
                crate::enrichment::storage::remote::store(org_id, &stream_name, &records, timestamp)
                    .await
            {
                log::error!("Error writing enrichment table to S3: {e}");
                return Ok(MetaHttpResponse::internal_error(format!(
                    "Error writing enrichment table to storage: {e}"
                )));
            }
        }
    }

    // A guarded write is not visible before its hold commits, so it neither caches nor notifies.
    if hold.is_none()
        && let Err(e) = crate::enrichment::storage::local::store(
            org_id,
            &stream_name,
            Values::Json(std::sync::Arc::new(records)),
            timestamp,
        )
        .await
    {
        log::error!("Error writing enrichment table to local cache: {e}");
    }

    if let Err(res) = publish_stats(
        hold,
        org_id,
        &stream_name,
        (!append_data).then_some(started_at),
        timestamp,
        total_expected_size_in_bytes as i64,
    )
    .await
    {
        return Ok(res);
    }

    if hold.is_none() && !schema.fields().is_empty() {
        notify(org_id, &stream_name).await;
    }

    log::info!("save enrichment data to: {org_id}/{table_name}/{append_data} success with stats");

    Ok(MetaHttpResponse::json(MetaHttpResponse::message(
        StatusCode::OK,
        "Saved enrichment table",
    )))
}

/// The 503 for a guarded write whose lock another writer took; `None` while the hold holds.
async fn stale_hold(
    hold: Option<&write_lock::FenceHold>,
    stream_name: &str,
) -> Option<HttpResponse> {
    match hold?.is_current().await {
        Ok(true) => None,
        Ok(false) => Some(lost_lock(stream_name)),
        Err(e) => Some(unchecked_lock(stream_name, &e)),
    }
}

fn lost_lock(stream_name: &str) -> HttpResponse {
    MetaHttpResponse::service_unavailable(format!(
        "enrichment table [{stream_name}] write lock passed to another writer; nothing was written"
    ))
}

fn unchecked_lock(stream_name: &str, e: &dyn std::fmt::Display) -> HttpResponse {
    MetaHttpResponse::service_unavailable(format!(
        "enrichment table [{stream_name}] write lock could not be checked; nothing was written: {e}"
    ))
}

/// The schema an upload writes with; a replace has already deleted the table by then, so a failed
/// check or a missing schema is an error response for the caller to recover from, never a panic.
fn checked_schema(
    check: anyhow::Result<()>,
    schemas: &HashMap<String, SchemaCache>,
    stream_name: &str,
) -> Result<Arc<Schema>, HttpResponse> {
    if let Err(e) = check {
        log::error!("Schema check for enrichment table {stream_name} failed: {e}");
        return Err(MetaHttpResponse::internal_error(format!(
            "Schema check for enrichment table {stream_name} failed: {e}"
        )));
    }
    let Some(schema) = schemas.get(stream_name) else {
        return Err(MetaHttpResponse::internal_error(format!(
            "enrichment table [{stream_name}] has no schema after its schema check"
        )));
    };
    Ok(Arc::new(
        schema
            .schema()
            .as_ref()
            .clone()
            .with_metadata(HashMap::new()),
    ))
}

#[cfg(test)]
mod tests {
    use bytes::Bytes;
    use futures_util::stream;

    use super::*;

    #[cfg(feature = "enterprise")]
    fn ioc(indicator: &str) -> json::Map<String, json::Value> {
        json::Map::from_iter([(
            "indicator".to_string(),
            json::Value::String(indicator.to_string()),
        )])
    }

    /// The indicators in the table's database batches, sorted.
    #[cfg(feature = "enterprise")]
    async fn stored_indicators(org_id: &str, table: &str) -> Vec<String> {
        let mut out = Vec::new();
        for record in infra::table::enrichment_tables::get_by_org_and_name(org_id, table)
            .await
            .unwrap()
        {
            let rows: Vec<json::Value> = serde_json::from_slice(&record.data).unwrap();
            out.extend(
                rows.iter()
                    .filter_map(|row| row["indicator"].as_str().map(str::to_string)),
            );
        }
        out.sort();
        out
    }

    #[cfg(feature = "enterprise")]
    async fn status_and_message(res: HttpResponse) -> (StatusCode, String) {
        let status = res.status();
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&body).to_string())
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_intel_list_upload_stores_every_valid_row_or_none() {
        crate::meta_store().await;
        let name = format!("ioc_rules_{}", config::ider::generate_trace_id());
        let save = |rows: Vec<&str>, append: bool, security_list: bool| {
            let name = name.clone();
            let rows: Vec<_> = rows.into_iter().map(ioc).collect();
            async move {
                status_and_message(
                    save_enrichment_data_as("org1", &name, rows, append, None, security_list)
                        .await
                        .unwrap(),
                )
                .await
            }
        };
        let (status, msg) = save(vec!["1.2.3.4", "not-an-ip"], false, true).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{msg}");
        assert!(
            msg.contains("row 2: not-an-ip is not an indicator"),
            "{msg}"
        );
        assert!(stored_indicators("org1", &name).await.is_empty());

        assert!(!list_marker::has_list_rules("org1", &name).await.unwrap());
        let (status, msg) = save(vec!["1.2.3.4", "1.2.3.4", "5.6.7.8"], false, true).await;
        assert_eq!(status, StatusCode::OK, "{msg}");
        assert!(msg.contains("skipped 1 duplicate"), "{msg}");
        assert_eq!(
            stored_indicators("org1", &name).await,
            ["1.2.3.4", "5.6.7.8"]
        );

        assert!(list_marker::has_list_rules("org1", &name).await.unwrap());
        // The marker keeps the rules on uploads from any page, not only the Security one.
        let (status, msg) = save(vec!["5.6.7.8", "9.9.9.9"], true, false).await;
        assert_eq!(status, StatusCode::OK, "{msg}");
        assert_eq!(
            stored_indicators("org1", &name).await,
            ["1.2.3.4", "5.6.7.8", "9.9.9.9"],
            "an append skips what the list holds"
        );

        let (status, msg) = save(vec!["8.8.8.8"], false, false).await;
        assert_eq!(status, StatusCode::OK, "{msg}");
        assert_eq!(stored_indicators("org1", &name).await, ["8.8.8.8"]);
        let (status, msg) = save(vec!["not-an-ip"], true, false).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{msg}");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_ordinary_table_with_an_intel_name_takes_any_columns_and_rows() {
        use o2_enterprise::enterprise::security::intel::MAX_LIST_INDICATORS;

        crate::meta_store().await;
        let name = format!("ioc_plain_{}", config::ider::generate_trace_id());
        let rows: Vec<_> = (0..MAX_LIST_INDICATORS + 10)
            .map(|i| {
                json::Map::from_iter([
                    ("host".to_string(), json::json!(format!("host-{i}"))),
                    ("owner".to_string(), json::json!("ops")),
                ])
            })
            .collect();
        let res = save_enrichment_data("org1", &name, rows, false)
            .await
            .unwrap();
        let (status, msg) = status_and_message(res).await;
        assert_eq!(status, StatusCode::OK, "{msg}");
        let stored: usize = infra::table::enrichment_tables::get_by_org_and_name("org1", &name)
            .await
            .unwrap()
            .iter()
            .map(|r| {
                serde_json::from_slice::<Vec<json::Value>>(&r.data)
                    .unwrap()
                    .len()
            })
            .sum();
        assert_eq!(stored, MAX_LIST_INDICATORS + 10);
        assert!(!list_marker::has_list_rules("org1", &name).await.unwrap());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_deleting_a_list_forgets_its_security_marker() {
        crate::meta_store().await;
        let name = format!("ioc_unmark_{}", config::ider::generate_trace_id());
        let res = save_enrichment_data_as("org1", &name, vec![ioc("1.2.3.4")], false, None, true)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(list_marker::has_list_rules("org1", &name).await.unwrap());
        cleanup_enrichment_table_resources("org1", &name, StreamType::EnrichmentTables).await;
        assert!(!list_marker::has_list_rules("org1", &name).await.unwrap());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_intel_list_upload_past_the_cap_stores_nothing() {
        use o2_enterprise::enterprise::security::intel::MAX_LIST_INDICATORS;

        crate::meta_store().await;
        let name = format!("ioc_cap_{}", config::ider::generate_trace_id());
        let rows = (0..=MAX_LIST_INDICATORS)
            .map(|i| ioc(&format!("10.{}.{}.{}", i / 65536, (i / 256) % 256, i % 256)))
            .collect();
        let res = save_enrichment_data_as("org1", &name, rows, false, None, true)
            .await
            .unwrap();
        let (status, msg) = status_and_message(res).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{msg}");
        assert!(msg.contains("the limit is 5000"), "{msg}");
        assert!(stored_indicators("org1", &name).await.is_empty());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_writer_whose_lock_was_taken_over_writes_nothing() {
        crate::meta_store().await;
        let name = format!("ioc_fenced_{}", config::ider::generate_trace_id());
        let stale = write_lock::TableWriteLock::acquire("org1", &name)
            .await
            .unwrap();
        let early = stale.fence().unwrap().hold().await.unwrap().unwrap();
        // What a second holder's acquire does once the first one's lease expired.
        write_lock::Fence::next("org1", &name).await.unwrap();
        let res = save_enrichment_data_under(&stale, "org1", &name, vec![ioc("1.2.3.4")], false)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        let written = crate::enrichment::storage::database::store_held(
            &early,
            &name,
            &[json::json!({"indicator": "1.2.3.4"})],
            1,
            false,
        )
        .await
        .unwrap();
        assert!(!written, "a hold taken before the takeover writes nothing");
        assert!(stored_indicators("org1", &name).await.is_empty());
        stale.release().await;
    }

    /// A takeover past the current holder's expiry, storing `rows` as the new holder would.
    #[cfg(feature = "enterprise")]
    async fn take_over(name: &str, rows: &[&str]) -> write_lock::Fence {
        let newer = write_lock::Fence::next("org1", name).await.unwrap();
        let hold = newer.hold().await.unwrap().unwrap();
        let rows: Vec<json::Value> = rows.iter().map(|i| json::json!({"indicator": i})).collect();
        assert!(
            crate::enrichment::storage::database::store_held(&hold, name, &rows, 200, true)
                .await
                .unwrap()
        );
        hold.commit().await.unwrap();
        newer
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_stale_delete_leaves_the_new_holders_rows() {
        crate::meta_store().await;
        let name = format!("ioc_stale_delete_{}", config::ider::generate_trace_id());
        let stale = write_lock::TableWriteLock::acquire("org1", &name)
            .await
            .unwrap();
        let early = hold_for_delete(Some(&stale), &name).await.unwrap();
        take_over(&name, &["1.2.3.4", "5.6.7.8"]).await;
        let refused = hold_for_delete(Some(&stale), &name).await;
        assert_eq!(
            refused.err().map(|res| res.status()),
            Some(StatusCode::SERVICE_UNAVAILABLE)
        );
        let deleted = cleanup_enrichment_table_resources_under(
            early.as_ref(),
            "org1",
            &name,
            StreamType::EnrichmentTables,
        )
        .await;
        assert!(!deleted, "a delete fenced out after its hold began stops");
        assert_eq!(
            stored_indicators("org1", &name).await,
            ["1.2.3.4", "5.6.7.8"]
        );
        stale.release().await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_stale_writer_cannot_roll_back_the_visibility_cutoff() {
        crate::meta_store().await;
        let name = format!("ioc_cutoff_{}", config::ider::generate_trace_id());
        let stale = write_lock::TableWriteLock::acquire("org1", &name)
            .await
            .unwrap();
        let early = stale.fence().unwrap().hold().await.unwrap().unwrap();
        let newer = take_over(&name, &["1.2.3.4"]).await;
        let hold = newer.hold().await.unwrap().unwrap();
        publish_stats(Some(&hold), "org1", &name, Some(150), 200, 1)
            .await
            .unwrap();
        hold.commit().await.unwrap();
        let refused = publish_stats(Some(&early), "org1", &name, Some(50), 100, 1).await;
        assert_eq!(
            refused.err().map(|res| res.status()),
            Some(StatusCode::SERVICE_UNAVAILABLE)
        );
        let stats = infra::table::enrichment_tables::get_meta_stats_primary("org1", &name)
            .await
            .unwrap();
        assert_eq!(stats.end_time, 200);
        stale.release().await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_retrying_an_interrupted_replace_drops_the_old_rows() {
        crate::meta_store().await;
        let name = format!("ioc_retry_{}", config::ider::generate_trace_id());
        let rows = |r: &[&str]| r.iter().map(|i| ioc(i)).collect::<Vec<_>>();
        let res = save_enrichment_data("org1", &name, rows(&["1.2.3.4", "5.6.7.8"]), false)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        // A replace that stopped after removing the schema but before its fenced row write.
        let range = (0, Utc::now().timestamp_micros());
        delete_enrichment_table("org1", &name, StreamType::EnrichmentTables, range, false).await;
        let res = save_enrichment_data("org1", &name, rows(&["9.9.9.9"]), false)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(stored_indicators("org1", &name).await, ["9.9.9.9"]);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_guarded_save_leaves_the_node_cache_to_the_reload_after_commit() {
        crate::meta_store().await;
        let name = format!("ioc_cache_{}", config::ider::generate_trace_id());
        let res = save_enrichment_data("org1", &name, vec![ioc("1.2.3.4")], false)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let cached = crate::enrichment::storage::local::get_last_updated_at("org1", &name)
            .await
            .unwrap_or_default();
        assert_eq!(
            cached, 0,
            "a cache written inside the hold could outlive a rollback"
        );
        let stats = infra::table::enrichment_tables::get_meta_stats_primary("org1", &name).await;
        assert!(
            stats.is_some_and(|s| s.end_time > 0),
            "stats publish with the rows"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_same_size_replace_changes_the_content_version() {
        crate::meta_store().await;
        let name = format!("ioc_version_{}", config::ider::generate_trace_id());
        let version = || infra::table::enrichment_tables::content_version("org1", &name);
        let save =
            |ips: [&str; 2]| save_enrichment_data("org1", &name, ips.map(ioc).to_vec(), false);
        assert_eq!(
            save(["1.2.3.4", "5.6.7.8"]).await.unwrap().status(),
            StatusCode::OK
        );
        let first = version().await.unwrap();
        assert_eq!(
            version().await.unwrap(),
            first,
            "stable while the list holds still"
        );
        assert_eq!(
            save(["1.2.3.5", "5.6.7.8"]).await.unwrap().status(),
            StatusCode::OK
        );
        assert_ne!(version().await.unwrap(), first);
    }

    #[tokio::test]
    async fn test_the_locked_recheck_sees_a_list_created_by_stats_or_a_url_job() {
        crate::meta_store().await;
        let id = config::ider::generate_trace_id();
        let (by_job, by_stats) = (format!("ioc_job_{id}"), format!("ioc_stats_{id}"));
        assert!(!table_exists_now("org1", &by_job).await.unwrap());
        let job = config::meta::enrichment_table::EnrichmentTableUrlJob::new(
            "org1".into(),
            by_job.clone(),
            "https://feeds.example/ioc.csv".into(),
            false,
        );
        db::enrichment_table::save_url_job(&job).await.unwrap();
        assert!(table_exists_now("org1", &by_job).await.unwrap());
        let stats = config::meta::stream::EnrichmentTableMetaStreamStats {
            end_time: 1,
            ..Default::default()
        };
        db::enrichment_table::update_meta_table_stats("org1", &by_stats, stats)
            .await
            .unwrap();
        assert!(table_exists_now("org1", &by_stats).await.unwrap());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_rows_left_behind_their_schema_are_removed_by_a_retried_delete() {
        crate::meta_store().await;
        let name = format!("ioc_orphan_{}", config::ider::generate_trace_id());
        let res = save_enrichment_data("org1", &name, vec![ioc("1.2.3.4")], false)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!has_orphan_rows("org1", &name).await.unwrap());
        // A delete that removed the schema and then failed to delete the rows.
        let range = (0, Utc::now().timestamp_micros());
        delete_enrichment_table("org1", &name, StreamType::EnrichmentTables, range, false).await;
        assert!(has_orphan_rows("org1", &name).await.unwrap());
        let job = config::meta::enrichment_table::EnrichmentTableUrlJob::new(
            "org1".into(),
            name.clone(),
            "https://feeds.example/ioc.csv".into(),
            false,
        );
        db::enrichment_table::save_url_job(&job).await.unwrap();
        assert!(
            has_orphan_rows("org1", &name).await.unwrap(),
            "a surviving URL job does not make the rows whole"
        );
        let lock = lock_for_delete("org1", &name, StreamType::EnrichmentTables)
            .await
            .unwrap();
        let hold = hold_for_delete(lock.as_ref(), &name).await.unwrap();
        assert!(
            cleanup_enrichment_table_resources_under(
                hold.as_ref(),
                "org1",
                &name,
                StreamType::EnrichmentTables
            )
            .await
        );
        hold.unwrap().commit().await.unwrap();
        lock.unwrap().release().await;
        assert!(stored_indicators("org1", &name).await.is_empty());
        let jobs = db::enrichment_table::get_url_jobs_for_table("org1", &name).await;
        assert!(
            jobs.unwrap().is_empty(),
            "the retry also removed the URL job"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_duplicate_only_append_shows_rows_committed_without_their_cutoff() {
        crate::meta_store().await;
        let name = format!("ioc_hidden_{}", config::ider::generate_trace_id());
        let res = save_enrichment_data_as("org1", &name, vec![ioc("1.2.3.4")], false, None, true)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let cutoff = || async {
            infra::table::enrichment_tables::get_meta_stats_primary("org1", &name)
                .await
                .unwrap()
                .end_time
        };
        // A write whose rows committed and whose stats publication then failed.
        let hidden_at = cutoff().await + 1_000;
        let lock = write_lock::TableWriteLock::acquire("org1", &name)
            .await
            .unwrap();
        let hold = lock.fence().unwrap().hold().await.unwrap().unwrap();
        let row = json::json!({"indicator": "5.6.7.8", "_timestamp": hidden_at});
        crate::enrichment::storage::database::store_held(&hold, &name, &[row], hidden_at, false)
            .await
            .unwrap();
        hold.commit().await.unwrap();
        lock.release().await;
        let res = save_enrichment_data("org1", &name, vec![ioc("5.6.7.8")], true)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(
            cutoff().await >= hidden_at,
            "the committed row is visible again"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_upload_authorized_as_a_create_is_refused_once_the_list_exists() {
        crate::meta_store().await;
        let name = format!("ioc_raced_{}", config::ider::generate_trace_id());
        let first = save_enrichment_data_as(
            "org1",
            &name,
            vec![ioc("1.2.3.4")],
            false,
            Some(false),
            false,
        )
        .await
        .unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        let late = save_enrichment_data_as(
            "org1",
            &name,
            vec![ioc("5.6.7.8")],
            false,
            Some(false),
            false,
        )
        .await
        .unwrap();
        assert_eq!(late.status(), StatusCode::CONFLICT);
        assert_eq!(stored_indicators("org1", &name).await, ["1.2.3.4"]);
        let edit = save_enrichment_data_as(
            "org1",
            &name,
            vec![ioc("5.6.7.8")],
            false,
            Some(true),
            false,
        )
        .await
        .unwrap();
        assert_eq!(edit.status(), StatusCode::OK);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_delete_is_refused_while_a_writer_holds_the_list() {
        crate::meta_store().await;
        let name = format!("ioc_delete_{}", config::ider::generate_trace_id());
        let wait = std::time::Duration::from_millis(50);
        let held = write_lock::TableWriteLock::acquire("org1", &name)
            .await
            .unwrap();
        let refused =
            lock_for_delete_within("org1", &name, StreamType::EnrichmentTables, wait).await;
        assert_eq!(
            refused.err().map(|res| res.status()),
            Some(StatusCode::SERVICE_UNAVAILABLE)
        );
        held.release().await;
        let lock = lock_for_delete_within("org1", &name, StreamType::EnrichmentTables, wait)
            .await
            .unwrap()
            .unwrap();
        assert!(
            lock.fence().is_some(),
            "the delete fences out older writers"
        );
        lock.release().await;
        let plain = lock_for_delete("org1", "geo_city", StreamType::EnrichmentTables).await;
        assert!(plain.unwrap().is_none());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_upload_to_an_intel_list_waits_for_its_write_lock() {
        crate::meta_store().await;
        let name = format!("ioc_locked_{}", config::ider::generate_trace_id());
        let held = write_lock::TableWriteLock::acquire("org1", &name)
            .await
            .unwrap();
        let upload = {
            let name = name.clone();
            tokio::spawn(async move {
                let row = json::Map::from_iter([(
                    "indicator".to_string(),
                    json::Value::String("1.2.3.4".into()),
                )]);
                save_enrichment_data("org1", &name, vec![row], false).await
            })
        };
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(
            !upload.is_finished(),
            "the upload ran while another writer held the list"
        );
        held.release().await;
        upload.await.unwrap().unwrap();
    }

    #[test]
    fn test_a_failed_or_empty_schema_check_is_an_error_not_a_panic() {
        let failed = checked_schema(
            Err(anyhow::anyhow!("meta store down")),
            &HashMap::new(),
            "t",
        );
        assert_eq!(
            failed.unwrap_err().status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        let missing = checked_schema(Ok(()), &HashMap::new(), "t");
        assert_eq!(
            missing.unwrap_err().status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[tokio::test]
    async fn test_save_enrichment_data_rejects_a_table_key_too_long() {
        let name = "e".repeat(infra::file_list::STREAM_KEY_MAX_LEN);
        // An unbounded store goes on to a real save, which needs a migrated meta store.
        if infra::file_list::stream_key_violation("org1", StreamType::EnrichmentTables, &name)
            .is_none()
        {
            eprintln!("skipped: only a PostgreSQL meta store bounds the table key");
            return;
        }
        let mut row = json::Map::new();
        row.insert("city".to_string(), json::Value::String("x".to_string()));
        let resp = save_enrichment_data("org1", &name, vec![row], false)
            .await
            .unwrap();
        let status = resp.status();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(String::from_utf8_lossy(&body).contains("Stream name too long"));
    }

    // Since axum::Multipart has a private inner field and no public constructor,
    // we use unsafe transmute to convert multer::Multipart to axum::Multipart.
    // This is safe because axum::Multipart is a simple wrapper struct with the same memory layout:
    // pub struct Multipart { inner: multer::Multipart<'static> }
    unsafe fn create_axum_multipart(multer_multipart: multer::Multipart<'static>) -> Multipart {
        unsafe { std::mem::transmute::<multer::Multipart<'static>, Multipart>(multer_multipart) }
    }

    // Helper function to create a mock Multipart from CSV data
    fn create_multipart_from_csv(csv_data: &str, filename: &str) -> Multipart {
        let boundary = "----WebKitFormBoundary7MA4YWxkTrZu0gW";
        let mut body = Vec::new();

        // Create multipart form data
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n")
                .as_bytes(),
        );
        body.extend_from_slice(b"Content-Type: text/csv\r\n\r\n");
        body.extend_from_slice(csv_data.as_bytes());
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

        // Create a stream from the body
        let stream = stream::iter(vec![Ok::<_, std::io::Error>(Bytes::from(body))]);

        // Create multer::Multipart directly
        let multer_multipart = multer::Multipart::new(stream, boundary);

        // Wrap it in Axum's Multipart using unsafe transmute
        unsafe { create_axum_multipart(multer_multipart) }
    }

    // Helper function to create empty multipart
    fn create_empty_multipart() -> Multipart {
        let boundary = "----WebKitFormBoundary7MA4YWxkTrZu0gW";
        let body = format!("--{boundary}--\r\n");

        let stream = stream::iter(vec![Ok::<_, std::io::Error>(Bytes::from(body))]);
        let multer_multipart = multer::Multipart::new(stream, boundary);
        unsafe { create_axum_multipart(multer_multipart) }
    }

    // Helper function to create multipart with field without filename
    fn create_multipart_without_filename() -> Multipart {
        let boundary = "----WebKitFormBoundary7MA4YWxkTrZu0gW";
        let mut body = Vec::new();

        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(b"Content-Disposition: form-data; name=\"field\"\r\n\r\n");
        body.extend_from_slice(b"some value");
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

        let stream = stream::iter(vec![Ok::<_, std::io::Error>(Bytes::from(body))]);
        let multer_multipart = multer::Multipart::new(stream, boundary);
        unsafe { create_axum_multipart(multer_multipart) }
    }

    #[tokio::test]
    async fn test_extract_multipart_valid_csv_data() {
        let csv_data = "name,age,city\nJohn,25,New York\nJane,30,Los Angeles\nBob,35,Chicago";
        let multipart = create_multipart_from_csv(csv_data, "test.csv");

        let result = extract_multipart(multipart, false).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        assert_eq!(records.len(), 3);

        // Check first record
        assert_eq!(
            records[0].get("name"),
            Some(&json::Value::String("John".to_string()))
        );
        assert_eq!(
            records[0].get("age"),
            Some(&json::Value::String("25".to_string()))
        );
        assert_eq!(
            records[0].get("city"),
            Some(&json::Value::String("New York".to_string()))
        );

        // Check second record
        assert_eq!(
            records[1].get("name"),
            Some(&json::Value::String("Jane".to_string()))
        );
        assert_eq!(
            records[1].get("age"),
            Some(&json::Value::String("30".to_string()))
        );
        assert_eq!(
            records[1].get("city"),
            Some(&json::Value::String("Los Angeles".to_string()))
        );

        // Check third record
        assert_eq!(
            records[2].get("name"),
            Some(&json::Value::String("Bob".to_string()))
        );
        assert_eq!(
            records[2].get("age"),
            Some(&json::Value::String("35".to_string()))
        );
        assert_eq!(
            records[2].get("city"),
            Some(&json::Value::String("Chicago".to_string()))
        );
    }

    #[tokio::test]
    async fn test_extract_multipart_headers_only_append_false() {
        let csv_data = "name,age,city\n";
        let multipart = create_multipart_from_csv(csv_data, "headers_only.csv");

        let result = extract_multipart(multipart, false).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        assert_eq!(records.len(), 1);

        // Should create a record with empty values for each header
        assert_eq!(
            records[0].get("name"),
            Some(&json::Value::String("".to_string()))
        );
        assert_eq!(
            records[0].get("age"),
            Some(&json::Value::String("".to_string()))
        );
        assert_eq!(
            records[0].get("city"),
            Some(&json::Value::String("".to_string()))
        );
    }

    #[tokio::test]
    async fn test_extract_multipart_headers_only_append_true() {
        let csv_data = "name,age,city\n";
        let multipart = create_multipart_from_csv(csv_data, "headers_only.csv");

        let result = extract_multipart(multipart, true).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        assert_eq!(records.len(), 0); // Should return empty when append_data=true
    }

    #[tokio::test]
    async fn test_extract_multipart_empty_payload() {
        let multipart = create_empty_multipart();

        let result = extract_multipart(multipart, false).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        assert_eq!(records.len(), 0);
    }

    #[tokio::test]
    async fn test_extract_multipart_field_without_filename() {
        let multipart = create_multipart_without_filename();

        let result = extract_multipart(multipart, false).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        assert_eq!(records.len(), 0); // Should skip fields without filename
    }

    #[tokio::test]
    async fn test_extract_multipart_malformed_csv() {
        let csv_data = "name,age,city\nJohn,25\nJane,30,Los Angeles,Extra"; // Malformed CSV
        let multipart = create_multipart_from_csv(csv_data, "malformed.csv");

        let result = extract_multipart(multipart, false).await;

        // Should handle malformed CSV gracefully - might return partial data or error
        // The exact behavior depends on the CSV parser, but it shouldn't panic
        match result {
            Ok(records) => {
                // If it succeeds, it should have processed what it could
                // records.len() is always >= 0, so we just verify it's a valid result
                let _ = records.len();
            }
            Err(_) => {
                // If it fails, that's also acceptable for malformed data
            }
        }
    }

    #[tokio::test]
    async fn test_extract_multipart_headers_with_whitespace() {
        let csv_data = " name , age , city \nJohn,25,New York";
        let multipart = create_multipart_from_csv(csv_data, "whitespace.csv");

        let result = extract_multipart(multipart, false).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        assert_eq!(records.len(), 1);

        // Headers should be trimmed and formatted
        assert_eq!(
            records[0].get("name"),
            Some(&json::Value::String("John".to_string()))
        );
        assert_eq!(
            records[0].get("age"),
            Some(&json::Value::String("25".to_string()))
        );
        assert_eq!(
            records[0].get("city"),
            Some(&json::Value::String("New York".to_string()))
        );
    }

    #[tokio::test]
    async fn test_extract_multipart_empty_records_included() {
        let csv_data = "name,age,city\nJohn,25,New York\n,,\nJane,30,Los Angeles";
        let multipart = create_multipart_from_csv(csv_data, "with_empty.csv");

        let result = extract_multipart(multipart, false).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        // Should have 3 records (empty record is included)
        assert_eq!(records.len(), 3);

        assert_eq!(
            records[0].get("name"),
            Some(&json::Value::String("John".to_string()))
        );
        assert_eq!(
            records[1].get("name"),
            Some(&json::Value::String("".to_string()))
        ); // Empty record
        assert_eq!(
            records[2].get("name"),
            Some(&json::Value::String("Jane".to_string()))
        );
    }

    #[tokio::test]
    async fn test_extract_multipart_single_column() {
        let csv_data = "id\n1\n2\n3";
        let multipart = create_multipart_from_csv(csv_data, "single_column.csv");

        let result = extract_multipart(multipart, false).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        assert_eq!(records.len(), 3);

        for (i, record) in records.iter().enumerate() {
            assert_eq!(
                record.get("id"),
                Some(&json::Value::String((i + 1).to_string()))
            );
        }
    }

    #[tokio::test]
    async fn test_extract_multipart_special_characters() {
        let csv_data = "name,description\n\"John, Jr.\",\"A person with, commas\"\nJane,\"A person with \"\"quotes\"\"\"";
        let multipart = create_multipart_from_csv(csv_data, "special_chars.csv");

        let result = extract_multipart(multipart, false).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        assert_eq!(records.len(), 2);

        assert_eq!(
            records[0].get("name"),
            Some(&json::Value::String("John, Jr.".to_string()))
        );
        assert_eq!(
            records[0].get("description"),
            Some(&json::Value::String("A person with, commas".to_string()))
        );
        assert_eq!(
            records[1].get("name"),
            Some(&json::Value::String("Jane".to_string()))
        );
        assert_eq!(
            records[1].get("description"),
            Some(&json::Value::String("A person with \"quotes\"".to_string()))
        );
    }

    #[tokio::test]
    async fn test_extract_multipart_multiple_files() {
        let boundary = "----WebKitFormBoundary7MA4YWxkTrZu0gW";
        let mut body = Vec::new();

        // First file
        let csv1 = "id,name\n1,John\n2,Jane";
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"file1\"; filename=\"file1.csv\"\r\n",
        );
        body.extend_from_slice(b"Content-Type: text/csv\r\n\r\n");
        body.extend_from_slice(csv1.as_bytes());
        body.extend_from_slice(b"\r\n");

        // Second file
        let csv2 = "id,age\n1,25\n2,30";
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"file2\"; filename=\"file2.csv\"\r\n",
        );
        body.extend_from_slice(b"Content-Type: text/csv\r\n\r\n");
        body.extend_from_slice(csv2.as_bytes());
        body.extend_from_slice(b"\r\n");

        // End boundary
        body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());

        let stream = stream::iter(vec![Ok::<_, std::io::Error>(Bytes::from(body))]);
        let multer_multipart = multer::Multipart::new(stream, boundary);
        let multipart = unsafe { create_axum_multipart(multer_multipart) };

        let result = extract_multipart(multipart, false).await;

        assert!(result.is_ok());
        let records = result.unwrap();
        // Should process both files and combine all records
        assert_eq!(records.len(), 4); // 2 records from each file

        // Check that we have records from both files
        let has_john = records
            .iter()
            .any(|r| r.get("name") == Some(&json::Value::String("John".to_string())));
        let has_jane = records
            .iter()
            .any(|r| r.get("name") == Some(&json::Value::String("Jane".to_string())));
        let has_age_25 = records
            .iter()
            .any(|r| r.get("age") == Some(&json::Value::String("25".to_string())));
        let has_age_30 = records
            .iter()
            .any(|r| r.get("age") == Some(&json::Value::String("30".to_string())));

        assert!(has_john);
        assert!(has_jane);
        assert!(has_age_25);
        assert!(has_age_30);
    }
}
