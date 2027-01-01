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

use std::sync::Arc;

use anyhow::{Result, anyhow};
use arrow::array::{Array, Int64Array, RecordBatch};
use arrow_schema::SchemaRef;
use bytes::Bytes;
use config::{
    TIMESTAMP_COL_NAME, get_batch_size, spawn_pausable_job,
    utils::{
        enrichment_local_cache::{
            get_key, get_metadata_content, get_metadata_path, get_table_dir, get_table_path,
            update_metadata,
        },
        json::Value,
        record_batch_ext::{convert_json_to_record_batch, convert_vrl_to_record_batch},
    },
};
use rayon::prelude::*;
use tokio::task::JoinHandle;

#[derive(Debug, Clone)]
pub enum Values {
    Json(Arc<Vec<serde_json::Value>>),
    Vrl(Arc<Vec<vrl::value::Value>>),
    RecordBatch(Vec<RecordBatch>),
}

impl Values {
    pub fn len(&self) -> usize {
        match self {
            Values::Json(data) => data.len(),
            Values::Vrl(data) => data.len(),
            Values::RecordBatch(batches) => batches.iter().map(|b| b.num_rows()).sum(),
        }
    }

    pub fn is_empty(&self) -> bool {
        match self {
            Values::Json(data) => data.is_empty(),
            Values::Vrl(data) => data.is_empty(),
            Values::RecordBatch(batches) => batches.iter().all(|b| b.num_rows() == 0),
        }
    }

    pub fn last_updated_at(&self) -> i64 {
        match self {
            Values::RecordBatch(batches) => {
                let mut max_ts = 0;
                for batch in batches {
                    if let Some(column) = batch.column_by_name(TIMESTAMP_COL_NAME)
                        && let Some(array) = column.as_any().downcast_ref::<Int64Array>()
                    {
                        for v in array.values() {
                            if *v > max_ts {
                                max_ts = *v;
                            }
                        }
                    }
                }
                max_ts
            }
            Values::Json(data) => data
                .iter()
                .map(|r| r.get(TIMESTAMP_COL_NAME).unwrap().as_i64().unwrap())
                .max()
                .unwrap(),
            _ => unimplemented!("last_updated_at is not implement for vrl"),
        }
    }

    /// Convert to JSON format if not already in that format
    pub fn to_json(&self) -> Result<Arc<Vec<serde_json::Value>>> {
        match self {
            Values::Json(data) => Ok(Arc::clone(data)),
            Values::Vrl(data) => {
                let pool = rayon::ThreadPoolBuilder::new()
                    .num_threads(config::get_config().limit.cpu_num)
                    .build()?;
                let json_data =
                    pool.install(|| data.par_iter().map(transform::convert_from_vrl).collect());
                Ok(Arc::new(json_data))
            }
            Values::RecordBatch(batches) => {
                let mut records = Vec::new();
                for batch in batches {
                    let mut buf = Vec::new();
                    let mut writer = arrow_json::ArrayWriter::new(&mut buf);
                    writer
                        .write(batch)
                        .map_err(|e| anyhow!("Failed to write batch as JSON: {e}"))?;
                    writer
                        .finish()
                        .map_err(|e| anyhow!("Failed to finish JSON writer: {e}"))?;

                    let json_str = String::from_utf8(buf)
                        .map_err(|e| anyhow!("Failed to convert JSON bytes to string: {e}"))?;
                    let batch_data: Vec<Value> = serde_json::from_str(&json_str)
                        .map_err(|e| anyhow!("Failed to parse JSON: {e}"))?;
                    records.extend(batch_data);
                }
                Ok(Arc::new(records))
            }
        }
    }

    /// Convert to VRL format if not already in that format
    pub fn to_vrl(&self) -> Result<Arc<Vec<vrl::value::Value>>> {
        match self {
            Values::Vrl(data) => Ok(Arc::clone(data)),
            Values::Json(data) => {
                let pool = rayon::ThreadPoolBuilder::new()
                    .num_threads(config::get_config().limit.cpu_num)
                    .build()?;
                let vrl_data =
                    pool.install(|| data.par_iter().map(transform::convert_to_vrl).collect());
                Ok(Arc::new(vrl_data))
            }
            Values::RecordBatch(batches) => {
                // Convert RecordBatch directly to VRL without intermediate JSON
                let vrl_data = db::enrichment_table::convert_recordbatch_to_vrl(batches)?;
                Ok(Arc::new(vrl_data))
            }
        }
    }

    /// Convert to RecordBatch format if not already in that format
    pub fn to_record_batch(&self, schema: &SchemaRef) -> Result<Vec<RecordBatch>> {
        match self {
            Values::RecordBatch(batches) => Ok(batches.clone()),
            Values::Vrl(data) => {
                let chunks: Vec<&[vrl::value::Value]> =
                    data.as_ref().chunks(get_batch_size()).collect();

                chunks
                    .iter()
                    .map(|chunk| convert_vrl_to_record_batch(schema, chunk))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| anyhow!("Failed to convert VRL to RecordBatch: {}", e))
            }
            Values::Json(data) => {
                let data_refs: Vec<_> = data.iter().map(|row| Arc::new(row.clone())).collect();
                convert_json_to_record_batch(schema, &data_refs)
                    .map(|batch| vec![batch])
                    .map_err(|e| anyhow!("Failed to convert JSON to RecordBatch: {}", e))
            }
        }
    }
}

pub mod remote {
    use std::sync::Arc;

    use chrono::{Datelike, Timelike};
    use config::{
        meta::stream::{FileListDeleted, FileMeta, StreamType},
        utils::{
            json::estimate_json_bytes, parquet::write_recordbatch_to_parquet,
            record_batch_ext::convert_json_to_record_batch, time::now_micros,
        },
    };
    use infra::{
        cluster::job_owner, schema::get_stream_setting_bloom_filter_fields,
        table::enrichment_tables::EnrichmentTableData,
    };

    use super::*;

    /// Names the compactor that merges. An older version stores its plain node uuid here, which
    /// `job_owner` reads as no owner.
    pub(super) const MERGE_OWNER_KEY: &str = "/compact/enrichment_table";

    pub(crate) fn get_remote_key_prefix(org_id: &str, table_name: &str) -> String {
        format!(
            "files/{}/{}/{}",
            org_id,
            StreamType::EnrichmentTables,
            table_name
        )
    }

    /// Create remote key with enrichment table prefix
    pub(crate) fn create_remote_key(org_id: &str, table_name: &str, created_at: i64) -> String {
        let ts = chrono::DateTime::from_timestamp_micros(created_at).unwrap();
        let file_name = format!(
            "{:04}/{:02}/{:02}/{:02}/{}.parquet",
            ts.year(),
            ts.month(),
            ts.day(),
            ts.hour(),
            config::ider::generate()
        );
        format!(
            "{}/{}",
            get_remote_key_prefix(org_id, table_name),
            file_name
        )
    }

    /// Uploads the file, registers it in the file list and returns its account and key.
    pub async fn upload_to_remote(
        org_id: &str,
        table_name: &str,
        file_meta: FileMeta,
        data: &[u8],
        created_at: i64,
    ) -> Result<(String, String)> {
        // Create remote key with enrichment table prefix
        let remote_key = create_remote_key(org_id, table_name, created_at);
        let account = infra::storage::get_account(org_id, &remote_key).unwrap_or_default();

        // Use existing storage::put function for remote upload
        infra::storage::put(&account, &remote_key, Bytes::from(data.to_owned()))
            .await
            .map_err(|e| anyhow!("Failed to upload enrichment table to remote: {}", e))?;

        db::file_list::set(&account, &remote_key, Some(file_meta), false).await?;

        log::debug!("Uploaded enrichment table {table_name} to remote");
        Ok((account, remote_key))
    }

    /// Merge and upload data to remote
    pub async fn merge_and_upload_to_remote(org_id: &str, table_name: &str) -> Result<()> {
        // A list rewrite reads the files and then the batches, so a merge between the two reads
        // would hide rows from it; threat-intel lists are small and stay in the database.
        if crate::enrichment_table::write_lock::is_guarded(table_name) {
            return Ok(());
        }
        merge_unlocked(org_id, table_name).await
    }

    pub async fn store(
        org_id: &str,
        table_name: &str,
        data: &[Value],
        created_at: i64,
    ) -> Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        let schema = infra::schema::get_cache(org_id, table_name, StreamType::EnrichmentTables)
            .await
            .map_err(|e| anyhow!("Failed to get schema from cache: {}", e))?;

        let original_size = data.iter().map(estimate_json_bytes).sum::<usize>() as i64;
        let mut file_meta = FileMeta {
            min_ts: created_at,
            max_ts: created_at,
            records: data.len() as i64,
            original_size,
            compressed_size: original_size,
            ..Default::default()
        };

        let stream_settings =
            infra::schema::get_settings(org_id, table_name, StreamType::EnrichmentTables).await;
        let bloom_filter_fields = get_stream_setting_bloom_filter_fields(&stream_settings);
        let data: Vec<_> = data.iter().map(|row| Arc::new(row.clone())).collect();
        let data = convert_json_to_record_batch(schema.schema(), &data)?;
        let data = write_recordbatch_to_parquet(
            schema.schema().clone(),
            &[data],
            &bloom_filter_fields,
            &file_meta,
        )
        .await?;
        file_meta.compressed_size = data.len() as i64;
        upload_to_remote(org_id, table_name, file_meta, &data, created_at).await?;
        Ok(())
    }

    pub async fn get_merge_threshold_mb() -> Result<i64> {
        let cfg = config::get_config();
        let merge_threshold_mb = cfg.enrichment_table.merge_threshold_mb;
        Ok(merge_threshold_mb as i64)
    }

    /// Started on every compactor; each tick decides again which of them merges.
    pub fn run_merge_job() -> JoinHandle<()> {
        log::info!("[ENRICHMENT::STORAGE] Running enrichment table merge job");

        config::spawn_pausable_job!(
            "enchrichment_table_merge_job",
            config::get_config().enrichment_table.merge_interval,
            {
                if let Err(e) = merge_tables_if_owner().await {
                    log::error!("[ENRICHMENT::STORAGE] Failed to merge enrichment tables: {e}");
                }
            }
        )
    }

    /// One tick of the merge job, which does nothing while another live compactor owns it.
    pub(super) async fn merge_tables_if_owner() -> Result<()> {
        if job_owner::take_ownership(MERGE_OWNER_KEY).await?.is_none() {
            return Ok(());
        }
        let org_table_pairs = database::list().await?;
        if org_table_pairs.is_empty() {
            return Ok(());
        }
        log::info!(
            "[ENRICHMENT::STORAGE] Found {} enrichment tables, {:?}",
            org_table_pairs.len(),
            org_table_pairs
        );
        for (org_id, table_name) in org_table_pairs {
            match merge_and_upload_to_remote(&org_id, &table_name).await {
                Ok(_) => {
                    log::debug!("Merged and uploaded enrichment table {table_name} to remote");
                }
                Err(e) => {
                    log::error!("Failed to merge and upload enrichment table {table_name}: {e}");
                }
            }
        }
        Ok(())
    }

    async fn merge_unlocked(org_id: &str, table_name: &str) -> Result<()> {
        // A lookup split by day cannot find a file that holds batches of several days.
        for day in infra::table::enrichment_tables::get_data_by_day(org_id, table_name).await? {
            if !day.rows.is_empty() {
                move_to_remote(org_id, table_name, day).await?;
            }
        }
        Ok(())
    }

    /// Uploads the batches as one parquet file, then deletes exactly those from the database.
    pub(super) async fn move_to_remote(
        org_id: &str,
        table_name: &str,
        batches: EnrichmentTableData,
    ) -> Result<()> {
        // Get schema from cache
        let schema = infra::schema::get_cache(org_id, table_name, StreamType::EnrichmentTables)
            .await
            .map_err(|e| anyhow!("Failed to get schema from cache: {}", e))?;

        let EnrichmentTableData {
            rows: data,
            ids,
            min_ts,
            max_ts,
        } = batches;
        let original_size = data.iter().map(estimate_json_bytes).sum::<usize>() as i64;
        let mut file_meta = FileMeta {
            min_ts,
            max_ts,
            records: data.len() as i64,
            original_size,
            compressed_size: original_size,
            ..Default::default()
        };

        let stream_settings =
            infra::schema::get_settings(org_id, table_name, StreamType::EnrichmentTables).await;
        let bloom_filter_fields = get_stream_setting_bloom_filter_fields(&stream_settings);
        let data: Vec<_> = data.into_iter().map(Arc::new).collect();
        let data = convert_json_to_record_batch(schema.schema(), &data)?;
        let data = write_recordbatch_to_parquet(
            schema.schema().clone(),
            &[data],
            &bloom_filter_fields,
            &file_meta,
        )
        .await?;

        file_meta.compressed_size = data.len() as i64;

        let (account, key) = upload_to_remote(org_id, table_name, file_meta, &data, min_ts).await?;

        log::debug!("Merged and uploaded enrichment table {table_name} to remote");

        // A replace, a table delete or another merge took some of them, so this file must not stay:
        // it would bring rows back or hold them twice.
        if !infra::table::enrichment_tables::delete_all_by_ids(&ids).await? {
            db::file_list::set(&account, &key, None, true).await?;
            // Queued, because a lookup that already listed the file can still be reading it.
            let file = FileListDeleted {
                account,
                file: key,
                ..Default::default()
            };
            infra::file_list::batch_add_deleted(org_id, now_micros(), &[file]).await?;
        }
        Ok(())
    }
}

pub mod local {
    use config::{
        meta::stream::{FileMeta, StreamType},
        utils::parquet::write_recordbatch_to_parquet,
    };
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;

    use super::*;

    pub async fn store(
        org_id: &str,
        table_name: &str,
        data: Values,
        updated_at: i64,
    ) -> Result<()> {
        if db::org_status::is_blocked(org_id) {
            return Ok(());
        }
        let key = get_key(org_id, table_name);
        let table_dir = get_table_dir(&key);
        let file_path = get_table_path(table_dir.to_str().unwrap(), updated_at);

        // Ensure directory exists
        if let Some(parent) = file_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }

        // Get schema from cache
        let schema = infra::schema::get_cache(org_id, table_name, StreamType::EnrichmentTables)
            .await
            .map_err(|e| anyhow!("Failed to get schema from cache: {e}"))?
            .schema()
            .clone();

        let data = data.to_record_batch(&schema)?;
        let file_meta = FileMeta {
            min_ts: updated_at,
            max_ts: updated_at,
            records: data.iter().map(|b| b.num_rows()).sum::<usize>() as i64,
            ..Default::default()
        };

        let parquet_data =
            write_recordbatch_to_parquet(schema.clone(), &data, &[], &file_meta).await?;

        // Write parquet data to file
        tokio::fs::write(&file_path, parquet_data)
            .await
            .map_err(|e| anyhow!("Failed to write enrichment table file: {}", e))?;

        let metadata_update = update_metadata(|metadata| {
            if db::org_status::is_blocked(org_id) {
                return false;
            }
            metadata.insert(key.to_string(), updated_at);
            true
        })
        .await;
        if db::org_status::is_gone(org_id) {
            config::utils::enrichment_local_cache::delete_org(org_id).await?;
        }
        metadata_update?;

        log::debug!("Stored enrichment table {key} to local storage");
        Ok(())
    }

    /// Retrieve enrichment table data as Values (optimized version)
    /// This returns data in RecordBatch format directly from parquet files,
    /// avoiding unnecessary conversions
    pub async fn retrieve(org_id: &str, table_name: &str) -> Result<Values> {
        if db::org_status::is_blocked(org_id) {
            return Ok(Values::RecordBatch(vec![]));
        }
        let key = get_key(org_id, table_name);
        let file_dir = get_table_dir(&key);
        let mut files = Vec::new();
        let mut entries = tokio::fs::read_dir(&file_dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            let file_path = entry.path();
            if file_path.is_file() && file_path.extension().unwrap_or_default() == "parquet" {
                files.push(file_path);
            }
        }

        if files.is_empty() {
            return Ok(Values::RecordBatch(vec![]));
        }

        // sort the files by created_at
        files.sort_by_key(|f| f.metadata().unwrap().created().unwrap());

        // read the files in order and keep as RecordBatch
        let mut batches = Vec::new();
        for file in files {
            let file_content = tokio::fs::read(&file)
                .await
                .map_err(|e| anyhow!("Failed to read enrichment table file: {e}"))?;

            // Parse parquet file
            let reader = ParquetRecordBatchReaderBuilder::try_new(Bytes::from(file_content))
                .map_err(|e| anyhow!("Failed to create parquet reader: {e}"))?
                .build()
                .map_err(|e| anyhow!("Failed to build parquet reader: {e}"))?;

            for batch in reader {
                let batch = batch.map_err(|e| anyhow!("Failed to read record batch: {e}"))?;
                batches.push(batch);
            }
        }
        if db::org_status::is_blocked(org_id) {
            return Ok(Values::RecordBatch(vec![]));
        }
        Ok(Values::RecordBatch(batches))
    }

    pub async fn delete(org_id: &str, table_name: &str) -> Result<()> {
        let key = get_key(org_id, table_name);
        let file_dir = get_table_dir(&key);
        let metadata_path = get_metadata_path();
        log::debug!(
            "enrichment table {org_id}/{table_name} to be deleted metadata path: {:?}",
            metadata_path
        );
        if !metadata_path.exists() {
            return Ok(());
        }

        log::debug!(
            "enrichment table {org_id}/{table_name} to be deleted metadata_path exists, file dir: {:?}",
            file_dir
        );
        if file_dir.exists() {
            tokio::fs::remove_dir_all(&file_dir)
                .await
                .map_err(|e| anyhow!("Failed to remove enrichment table file: {}", e))?;
        }

        log::debug!("enrichment table {org_id}/{table_name} to be deleted file dir removed");
        update_metadata(|metadata| metadata.remove(&key).is_some()).await?;

        log::debug!("Deleted enrichment table {key} from local storage");
        Ok(())
    }

    pub async fn get_last_updated_at(org_id: &str, table_name: &str) -> Result<i64> {
        if db::org_status::is_blocked(org_id) {
            return Ok(0);
        }
        let key = get_key(org_id, table_name);
        let metadata_content = get_metadata_content().await?;
        Ok(metadata_content.get(&key).cloned().unwrap_or_default())
    }

    pub async fn store_data_if_needed(
        org_id: &str,
        table_name: &str,
        data: Values,
        updated_at: i64,
    ) -> Result<()> {
        if db::org_status::is_blocked(org_id) {
            return Ok(());
        }
        let key = get_key(org_id, table_name);
        let metadata_content = get_metadata_content().await?;
        let last_updated_at = metadata_content.get(&key).cloned().unwrap_or_default();
        log::debug!(
            "Checking if need to store the latest enrichment table here: metadata json updated: {last_updated_at}, updated at : {updated_at}"
        );
        if last_updated_at < updated_at || last_updated_at == 0 {
            delete(org_id, table_name).await?;
            store(org_id, table_name, data, updated_at).await?;
        }
        Ok(())
    }

    pub async fn store_data_if_needed_background(
        org_id: &str,
        table_name: &str,
        data: Values,
        updated_at: i64,
    ) -> Result<()> {
        let org_id = org_id.to_string();
        let table_name = table_name.to_string();
        tokio::task::spawn(async move {
            if let Err(e) = store_data_if_needed(&org_id, &table_name, data, updated_at).await {
                log::error!("Failed to save {org_id}/{table_name} data in the disk: {e}");
            }
        });
        Ok(())
    }
}

pub mod database {
    use super::*;

    pub async fn store(
        org_id: &str,
        table_name: &str,
        data: &Vec<Value>,
        created_at: i64,
    ) -> Result<()> {
        // Use existing enrichment table storage
        db::enrichment_table::save_enrichment_data_to_db(
            org_id, table_name, data, created_at, // append_data = false for now
        )
        .await
        .map_err(|e| anyhow::anyhow!("Failed to save enrichment data: {}", e))?;

        log::debug!("Stored enrichment table {table_name} to database");
        Ok(())
    }

    /// [`store`] under a guarded table's `hold`; false when the fence moved and nothing landed.
    pub async fn store_held(
        hold: &crate::enrichment_table::write_lock::FenceHold,
        table_name: &str,
        data: &[Value],
        created_at: i64,
        replace: bool,
    ) -> Result<bool> {
        let payload = if data.is_empty() {
            None
        } else {
            Some((serde_json::to_vec(data)?, created_at))
        };
        hold.write_rows(table_name, replace, payload)
            .await
            .map_err(|e| anyhow!("Failed to save enrichment data: {e}"))
    }

    pub async fn delete(org_id: &str, table_name: &str) -> Result<()> {
        // Use existing enrichment table deletion
        db::enrichment_table::delete_enrichment_data_from_db(org_id, table_name)
            .await
            .map_err(|e| {
                anyhow::anyhow!("Failed to delete enrichment table {}: {e}", table_name)
            })?;

        log::debug!("Deleted enrichment table {table_name} from database storage");
        Ok(())
    }

    /// List all the (org_id, table_name) pairs present in the table
    pub async fn list() -> Result<Vec<(String, String)>> {
        let records = infra::table::enrichment_tables::list()
            .await
            .map_err(|e| anyhow!("Failed to list enrichment tables: {}", e))?;
        Ok(records)
    }

    pub async fn exists(org_id: &str, table_name: &str) -> Result<bool> {
        // Check if table exists by trying to get its metadata
        match db::enrichment_table::get_meta_table_stats(org_id, table_name).await {
            Some(_) => Ok(true),
            None => Ok(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, sync::Arc};

    use arrow::{
        array::{RecordBatch, StringArray},
        datatypes::{DataType, Field, Schema},
    };
    use config::meta::{
        cluster::{Node, NodeStatus},
        stream::{FileKey, PartitionTimeLevel, StreamType},
    };
    use infra::table::enrichment_tables::EnrichmentTableData;
    use serde_json::json;
    use tokio;

    use super::*;
    use crate::enrichment::storage::Values;

    #[tokio::test]
    async fn test_local_cache_rejects_blocked_org_reads_and_writes() {
        use common::{infra::config::ORG_STATUS_CACHE, meta::organization::OrgStatus};
        for (suffix, status) in [
            ("pending", OrgStatus::PendingDeletion),
            ("deleting", OrgStatus::Deleting),
            ("deleted", OrgStatus::Deleted),
        ] {
            let org = format!("enrichment_blocked_{suffix}");
            let table = "blocked_cache";
            ORG_STATUS_CACHE.insert(org.clone(), status);
            local::store(&org, table, Values::RecordBatch(vec![]), 42)
                .await
                .unwrap();
            local::store_data_if_needed(&org, table, Values::RecordBatch(vec![]), 42)
                .await
                .unwrap();
            assert!(local::retrieve(&org, table).await.unwrap().is_empty());
            assert_eq!(local::get_last_updated_at(&org, table).await.unwrap(), 0);
            assert!(!get_table_dir(&get_key(&org, table)).exists());
            ORG_STATUS_CACHE.remove(&org);
        }
    }

    // current ignore because it need database to get schema
    #[ignore]
    #[tokio::test]
    async fn test_all_sequential() {
        // Run all tests sequentially to avoid directory conflicts
        test_store_and_retrieve().await;
        test_store_multiple_versions().await;
        test_retrieve_nonexistent_table().await;
        test_delete().await;
        test_delete_nonexistent_table().await;
        test_get_last_updated_at().await;
        test_store_data_if_needed().await;
        test_store_data_if_needed_background().await;
        test_metadata_persistence().await;
        test_large_data_handling().await;
        test_error_handling().await;
    }

    async fn test_store_and_retrieve() {
        let org_id = "test_org";
        let table_name = "test_table";
        let test_data = vec![
            json!({"id": 1, "name": "Alice", "age": 25}),
            json!({"id": 2, "name": "Bob", "age": 30}),
        ];
        let updated_at = 1640995200;

        // Test store function
        let test_data = Values::Json(Arc::new(test_data));
        let result = local::store(org_id, table_name, test_data, updated_at).await;
        println!("Store result: {result:?}");
        assert!(result.is_ok(), "Store should succeed");

        // Verify file was created
        let key = get_key(org_id, table_name);
        let table_dir = get_table_dir(&key);
        let file_path = get_table_path(table_dir.to_str().unwrap(), updated_at);
        assert!(file_path.exists(), "Data file should exist");

        // Verify metadata was created
        let metadata_path = get_metadata_path();
        assert!(metadata_path.exists(), "Metadata file should exist");

        // Test retrieve function
        let retrieved_data = local::retrieve(org_id, table_name).await;
        assert!(retrieved_data.is_ok(), "Retrieve should succeed");

        let retrieved_data = retrieved_data.unwrap().to_json().unwrap();
        assert_eq!(retrieved_data.len(), 2, "Should retrieve 2 records");
        assert_eq!(
            retrieved_data[0]["id"],
            json!(1),
            "First record should match"
        );
        assert_eq!(
            retrieved_data[1]["id"],
            json!(2),
            "Second record should match"
        );
    }

    async fn test_store_multiple_versions() {
        let org_id = "test_org";
        let table_name = "versioned_table";

        // Store first version
        let data_v1 = Values::Json(Arc::new(vec![json!({"id": 1, "version": "v1"})]));
        let updated_at_v1 = 1640995200;
        let result = local::store(org_id, table_name, data_v1, updated_at_v1).await;
        assert!(result.is_ok(), "First store should succeed");

        // Store second version
        let data_v2 = Values::Json(Arc::new(vec![json!({"id": 2, "version": "v2"})]));
        let updated_at_v2 = 1640995300;
        let result = local::store(org_id, table_name, data_v2, updated_at_v2).await;
        assert!(result.is_ok(), "Second store should succeed");

        // Retrieve should get both versions
        let retrieved_data = local::retrieve(org_id, table_name).await.unwrap();
        assert_eq!(retrieved_data.len(), 2, "Should retrieve both versions");
    }

    async fn test_retrieve_nonexistent_table() {
        let result = local::retrieve("nonexistent_org", "nonexistent_table").await;
        assert!(
            result.is_err(),
            "Should return an error for nonexistent table"
        );
    }

    async fn test_delete() {
        let org_id = "test_org";
        let table_name = "delete_test_table";
        let test_data = Values::Json(Arc::new(vec![json!({"id": 1, "data": "test"})]));
        let updated_at = 1640995200;

        // First store some data
        let result = local::store(org_id, table_name, test_data, updated_at).await;
        assert!(result.is_ok(), "Store should succeed");

        // Verify data exists
        let key = get_key(org_id, table_name);
        let table_dir = get_table_dir(&key);
        assert!(table_dir.exists(), "Table directory should exist");

        // Test delete function
        let result = local::delete(org_id, table_name).await;
        assert!(result.is_ok(), "Delete should succeed");

        // Verify directory was removed
        assert!(!table_dir.exists(), "Table directory should be removed");

        // Verify metadata was updated
        let metadata_content = get_metadata_content().await.unwrap();
        assert!(
            !metadata_content.contains_key(&key),
            "Key should be removed from metadata"
        );
    }

    async fn test_delete_nonexistent_table() {
        // Delete non-existent table should succeed gracefully
        let result = local::delete("nonexistent_org", "nonexistent_table").await;
        assert!(
            result.is_ok(),
            "Delete should handle nonexistent table gracefully"
        );
    }

    async fn test_get_last_updated_at() {
        let org_id = "test_org";
        let table_name = "timestamp_test_table";
        let test_data = Values::Json(Arc::new(vec![json!({"id": 1, "data": "test"})]));
        let updated_at = 1640995200;

        // Test getting timestamp before storing data
        let result = local::get_last_updated_at(org_id, table_name).await;
        assert!(result.is_ok(), "Get last updated should succeed");
        assert_eq!(result.unwrap(), 0, "Should return 0 for non-existent table");

        // Store data
        local::store(org_id, table_name, test_data, updated_at)
            .await
            .unwrap();

        // Test getting timestamp after storing data
        let result = local::get_last_updated_at(org_id, table_name).await;
        assert!(result.is_ok(), "Get last updated should succeed");
        assert_eq!(
            result.unwrap(),
            updated_at,
            "Should return correct timestamp"
        );
    }

    async fn test_store_data_if_needed() {
        let org_id = "test_org";
        let table_name = "conditional_test_table";
        let test_data_v1 = Values::Json(Arc::new(vec![json!({"id": 1, "version": "v1"})]));
        let test_data_v2 = Values::Json(Arc::new(vec![json!({"id": 1, "version": "v2"})]));
        let updated_at_v1 = 1640995200;
        let updated_at_v2 = 1640995300;

        // Store initial data
        let result =
            local::store_data_if_needed(org_id, table_name, test_data_v1, updated_at_v1).await;
        assert!(result.is_ok(), "Initial store should succeed");

        // Verify data was stored
        let retrieved_data = local::retrieve(org_id, table_name)
            .await
            .unwrap()
            .to_json()
            .unwrap();
        assert_eq!(
            retrieved_data[0]["version"],
            json!("v1"),
            "Should have v1 data"
        );

        // Try to store older data (should be ignored)
        let old_updated_at = 1640995100;
        let result =
            local::store_data_if_needed(org_id, table_name, test_data_v2.clone(), old_updated_at)
                .await;
        assert!(
            result.is_ok(),
            "Store with old timestamp should succeed but not update"
        );

        // Verify data wasn't changed
        let retrieved_data = local::retrieve(org_id, table_name)
            .await
            .unwrap()
            .to_json()
            .unwrap();
        assert_eq!(
            retrieved_data[0]["version"],
            json!("v1"),
            "Should still have v1 data"
        );

        // Store newer data (should update)
        let result =
            local::store_data_if_needed(org_id, table_name, test_data_v2, updated_at_v2).await;
        assert!(result.is_ok(), "Store with newer timestamp should succeed");

        // Verify data was updated
        let retrieved_data = local::retrieve(org_id, table_name)
            .await
            .unwrap()
            .to_json()
            .unwrap();
        assert_eq!(
            retrieved_data[0]["version"],
            json!("v2"),
            "Should now have v2 data"
        );
    }

    async fn test_store_data_if_needed_background() {
        let org_id = "test_org";
        let table_name = "background_test_table";
        let test_data = Values::Json(Arc::new(vec![json!({"id": 1, "data": "background"})]));
        let updated_at = 1640995200;

        // Test background store
        let result =
            local::store_data_if_needed_background(org_id, table_name, test_data, updated_at).await;
        assert!(result.is_ok(), "Background store should succeed");

        // Wait a bit for background task to complete
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;

        // Verify data was eventually stored
        let retrieved_data = local::retrieve(org_id, table_name)
            .await
            .unwrap()
            .to_json()
            .unwrap();
        assert_eq!(retrieved_data.len(), 1, "Should have stored 1 record");
        assert_eq!(
            retrieved_data[0]["data"],
            json!("background"),
            "Should have correct data"
        );
    }

    async fn test_metadata_persistence() {
        let org_id = "test_org";
        let table_name = "metadata_test_table";
        let test_data = Values::Json(Arc::new(vec![json!({"id": 1, "data": "test"})]));
        let updated_at = 1640995200;

        // Store data
        local::store(org_id, table_name, test_data, updated_at)
            .await
            .unwrap();

        // Manually read metadata file
        let metadata_path = get_metadata_path();
        let metadata_content = tokio::fs::read_to_string(&metadata_path).await.unwrap();
        let metadata: HashMap<String, i64> = serde_json::from_str(&metadata_content).unwrap();

        let key = get_key(org_id, table_name);
        assert!(
            metadata.contains_key(&key),
            "Metadata should contain the key"
        );
        assert_eq!(
            metadata[&key], updated_at,
            "Metadata should have correct timestamp"
        );
    }

    async fn test_large_data_handling() {
        let org_id = "test_org";
        let table_name = "large_data_table";

        // Create large dataset (1000 records)
        let large_data: Vec<_> = (0..1000)
            .map(|i| {
                json!({
                    "id": i,
                    "name": format!("name_{}", i),
                    "data": "x".repeat(100), // 100 characters per record
                    "nested": {
                        "field1": i * 2,
                        "field2": format!("nested_value_{}", i)
                    }
                })
            })
            .collect();

        let updated_at = 1640995200;

        // Test storing large data
        let large_data = Values::Json(Arc::new(large_data));
        let result = local::store(org_id, table_name, large_data, updated_at).await;
        assert!(result.is_ok(), "Should handle large data successfully");

        // Test retrieving large data
        let retrieved_data = local::retrieve(org_id, table_name)
            .await
            .unwrap()
            .to_json()
            .unwrap();
        assert_eq!(
            retrieved_data.len(),
            1000,
            "Should retrieve all 1000 records"
        );
        assert_eq!(
            retrieved_data[0]["id"],
            json!(0),
            "First record should be correct"
        );
        assert_eq!(
            retrieved_data[999]["id"],
            json!(999),
            "Last record should be correct"
        );
    }

    async fn test_error_handling() {
        // Test with invalid JSON data
        let org_id = "test_org";
        let table_name = "error_test_table";

        // Create data that will serialize fine but test edge cases
        let test_data = Values::Json(Arc::new(vec![
            json!({"id": 1, "data": null}),
            json!({"id": 2, "special_chars": "!@#$%^&*()"}),
        ]));
        let updated_at = 1640995200;

        let result = local::store(org_id, table_name, test_data, updated_at).await;
        assert!(
            result.is_ok(),
            "Should handle special characters and null values"
        );

        let retrieved_data = local::retrieve(org_id, table_name)
            .await
            .unwrap()
            .to_json()
            .unwrap();
        assert_eq!(retrieved_data.len(), 2, "Should retrieve both records");
        assert!(
            retrieved_data[0]["data"].is_null(),
            "Should preserve null values"
        );
    }

    // ---------------------------------------------------------------------------
    // Values::len() tests
    // ---------------------------------------------------------------------------

    #[test]
    fn test_values_json_len_empty() {
        let v = Values::Json(Arc::new(vec![]));
        assert_eq!(v.len(), 0);
    }

    #[test]
    fn test_values_json_len_nonempty() {
        let v = Values::Json(Arc::new(vec![
            serde_json::json!({"a": 1}),
            serde_json::json!({"a": 2}),
            serde_json::json!({"a": 3}),
        ]));
        assert_eq!(v.len(), 3);
    }

    #[test]
    fn test_values_vrl_len_empty() {
        let v = Values::Vrl(Arc::new(vec![]));
        assert_eq!(v.len(), 0);
    }

    #[test]
    fn test_values_vrl_len_nonempty() {
        use vrl::value::Value as VrlValue;
        let v = Values::Vrl(Arc::new(vec![VrlValue::Null, VrlValue::Null]));
        assert_eq!(v.len(), 2);
    }

    #[test]
    fn test_values_recordbatch_len_empty_vec() {
        let v = Values::RecordBatch(vec![]);
        assert_eq!(v.len(), 0);
    }

    #[test]
    fn test_values_recordbatch_len_single_batch() {
        let schema = Arc::new(Schema::new(vec![Field::new("val", DataType::Int64, false)]));
        let arr = Int64Array::from(vec![1, 2, 3, 4]);
        let batch = RecordBatch::try_new(Arc::clone(&schema), vec![Arc::new(arr)]).unwrap();
        let v = Values::RecordBatch(vec![batch]);
        assert_eq!(v.len(), 4);
    }

    #[test]
    fn test_values_recordbatch_len_multiple_batches_summed() {
        let schema = Arc::new(Schema::new(vec![Field::new("val", DataType::Int64, false)]));
        let arr1 = Int64Array::from(vec![10, 20]);
        let arr2 = Int64Array::from(vec![30, 40, 50]);
        let batch1 = RecordBatch::try_new(Arc::clone(&schema), vec![Arc::new(arr1)]).unwrap();
        let batch2 = RecordBatch::try_new(Arc::clone(&schema), vec![Arc::new(arr2)]).unwrap();
        let v = Values::RecordBatch(vec![batch1, batch2]);
        assert_eq!(v.len(), 5);
    }

    // ---------------------------------------------------------------------------
    // Values::is_empty() tests
    // ---------------------------------------------------------------------------

    #[test]
    fn test_values_json_is_empty_true() {
        let v = Values::Json(Arc::new(vec![]));
        assert!(v.is_empty());
    }

    #[test]
    fn test_values_json_is_empty_false() {
        let v = Values::Json(Arc::new(vec![serde_json::json!({"x": 1})]));
        assert!(!v.is_empty());
    }

    #[test]
    fn test_values_vrl_is_empty_true() {
        let v = Values::Vrl(Arc::new(vec![]));
        assert!(v.is_empty());
    }

    #[test]
    fn test_values_vrl_is_empty_false() {
        use vrl::value::Value as VrlValue;
        let v = Values::Vrl(Arc::new(vec![VrlValue::Null]));
        assert!(!v.is_empty());
    }

    #[test]
    fn test_values_recordbatch_is_empty_empty_vec() {
        let v = Values::RecordBatch(vec![]);
        assert!(v.is_empty());
    }

    #[test]
    fn test_values_recordbatch_is_empty_all_zero_row_batches() {
        let schema = Arc::new(Schema::new(vec![Field::new("val", DataType::Int64, false)]));
        // A batch with 0 rows
        let empty_arr: Int64Array = Int64Array::from(Vec::<i64>::new());
        let empty_batch =
            RecordBatch::try_new(Arc::clone(&schema), vec![Arc::new(empty_arr)]).unwrap();
        let v = Values::RecordBatch(vec![empty_batch]);
        assert!(v.is_empty());
    }

    #[test]
    fn test_values_recordbatch_is_empty_has_rows() {
        let schema = Arc::new(Schema::new(vec![Field::new("val", DataType::Int64, false)]));
        let arr = Int64Array::from(vec![1]);
        let batch = RecordBatch::try_new(Arc::clone(&schema), vec![Arc::new(arr)]).unwrap();
        let v = Values::RecordBatch(vec![batch]);
        assert!(!v.is_empty());
    }

    // ---------------------------------------------------------------------------
    // Values::last_updated_at() — Json variant
    // ---------------------------------------------------------------------------

    #[test]
    fn test_last_updated_at_json_single_row() {
        let data = vec![serde_json::json!({"_timestamp": 5000_i64})];
        let v = Values::Json(Arc::new(data));
        assert_eq!(v.last_updated_at(), 5000);
    }

    #[test]
    fn test_last_updated_at_json_multiple_rows_returns_max() {
        let data = vec![
            serde_json::json!({"_timestamp": 100_i64}),
            serde_json::json!({"_timestamp": 9999_i64}),
            serde_json::json!({"_timestamp": 500_i64}),
        ];
        let v = Values::Json(Arc::new(data));
        assert_eq!(v.last_updated_at(), 9999);
    }

    // ---------------------------------------------------------------------------
    // Values clone / Debug
    // ---------------------------------------------------------------------------

    #[test]
    fn test_values_json_clone_and_debug() {
        let v = Values::Json(Arc::new(vec![serde_json::json!({"k": "v"})]));
        let cloned = v.clone();
        assert_eq!(cloned.len(), 1);
        // Debug should not panic
        let _ = format!("{:?}", v);
    }

    #[test]
    fn test_values_vrl_clone_and_debug() {
        use vrl::value::Value as VrlValue;
        let v = Values::Vrl(Arc::new(vec![VrlValue::Null]));
        let cloned = v.clone();
        assert_eq!(cloned.len(), 1);
        let _ = format!("{:?}", v);
    }

    #[test]
    fn test_values_recordbatch_clone_and_debug() {
        let schema = Arc::new(Schema::new(vec![Field::new("val", DataType::Int64, false)]));
        let arr = Int64Array::from(vec![42]);
        let batch = RecordBatch::try_new(Arc::clone(&schema), vec![Arc::new(arr)]).unwrap();
        let v = Values::RecordBatch(vec![batch]);
        let cloned = v.clone();
        assert_eq!(cloned.len(), 1);
        let _ = format!("{:?}", v);
    }

    // ---------------------------------------------------------------------------
    // Values::to_json() — RecordBatch with multiple batches
    // ---------------------------------------------------------------------------

    #[test]
    fn test_values_recordbatch_to_json_multiple_batches() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("name", DataType::Utf8, false),
        ]));

        let batch1 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(StringArray::from(vec!["a"])),
            ],
        )
        .unwrap();
        let batch2 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![2, 3])),
                Arc::new(StringArray::from(vec!["b", "c"])),
            ],
        )
        .unwrap();

        let v = Values::RecordBatch(vec![batch1, batch2]);
        let json = v.to_json().unwrap();
        assert_eq!(json.len(), 3);
    }

    #[test]
    fn test_values_recordbatch_to_json_empty_batches_vec() {
        let v = Values::RecordBatch(vec![]);
        let json = v.to_json().unwrap();
        assert_eq!(json.len(), 0);
    }

    // ---------------------------------------------------------------------------
    // Values::to_record_batch() — RecordBatch passthrough
    // ---------------------------------------------------------------------------

    #[test]
    fn test_values_recordbatch_to_record_batch_passthrough() {
        let schema = Arc::new(Schema::new(vec![Field::new("x", DataType::Int64, false)]));
        let arr = Int64Array::from(vec![7, 8]);
        let batch = RecordBatch::try_new(Arc::clone(&schema), vec![Arc::new(arr)]).unwrap();
        let v = Values::RecordBatch(vec![batch]);
        let result = v.to_record_batch(&schema).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].num_rows(), 2);
    }

    #[test]
    fn test_values_conversions() {
        // Test JSON -> JSON (no conversion)
        let json_data = Arc::new(vec![
            serde_json::json!({"name": "Alice", "age": 30}),
            serde_json::json!({"name": "Bob", "age": 25}),
        ]);
        let value_type = Values::Json(Arc::clone(&json_data));
        let result = value_type.to_json().unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(result[0]["name"], "Alice");

        // Test JSON -> VRL
        let vrl_data = value_type.to_vrl().unwrap();
        assert_eq!(vrl_data.len(), 2);

        // Test VRL -> VRL (no conversion)
        let value_type_vrl = Values::Vrl(Arc::clone(&vrl_data));
        let result_vrl = value_type_vrl.to_vrl().unwrap();
        assert_eq!(result_vrl.len(), 2);

        // Test VRL -> JSON
        let json_from_vrl = value_type_vrl.to_json().unwrap();
        assert_eq!(json_from_vrl.len(), 2);
    }

    #[test]
    fn test_values_record_batch_conversion() {
        // Create a simple RecordBatch
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("age", DataType::Int64, false),
        ]));

        let name_array = StringArray::from(vec!["Alice", "Bob"]);
        let age_array = Int64Array::from(vec![30, 25]);

        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(name_array), Arc::new(age_array)],
        )
        .unwrap();

        let value_type = Values::RecordBatch(vec![batch]);

        // Test RecordBatch -> JSON
        let json_data = value_type.to_json().unwrap();
        assert_eq!(json_data.len(), 2);
        assert_eq!(json_data[0]["name"], "Alice");
        assert_eq!(json_data[0]["age"], 30);

        // Test RecordBatch -> RecordBatch (no conversion)
        let result_batch = value_type.to_record_batch(&schema).unwrap();
        assert_eq!(result_batch.len(), 1);
        assert_eq!(result_batch[0].num_rows(), 2);
    }

    #[test]
    fn test_last_updated_at() {
        // Create a schema with _timestamp column
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("_timestamp", DataType::Int64, false),
        ]));

        // Create first batch with timestamps
        let name_array1 = StringArray::from(vec!["Alice", "Bob"]);
        let timestamp_array1 = Int64Array::from(vec![1000, 2000]);

        let batch1 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(name_array1), Arc::new(timestamp_array1)],
        )
        .unwrap();

        // Create second batch with timestamps
        let name_array2 = StringArray::from(vec!["Charlie", "David"]);
        let timestamp_array2 = Int64Array::from(vec![1500, 3000]);

        let batch2 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(name_array2), Arc::new(timestamp_array2)],
        )
        .unwrap();

        // Test with multiple batches
        let value_type = Values::RecordBatch(vec![batch1, batch2]);
        let max_ts = value_type.last_updated_at();
        assert_eq!(max_ts, 3000);

        // Test with empty batches
        let empty_value_type = Values::RecordBatch(vec![]);
        let max_ts_empty = empty_value_type.last_updated_at();
        assert_eq!(max_ts_empty, 0);

        // Test with batch without _timestamp column
        let schema_no_ts = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("age", DataType::Int64, false),
        ]));
        let name_array3 = StringArray::from(vec!["Eve"]);
        let age_array3 = Int64Array::from(vec![25]);
        let batch3 = RecordBatch::try_new(
            schema_no_ts,
            vec![Arc::new(name_array3), Arc::new(age_array3)],
        )
        .unwrap();
        let value_type_no_ts = Values::RecordBatch(vec![batch3]);
        let max_ts_no_ts = value_type_no_ts.last_updated_at();
        assert_eq!(max_ts_no_ts, 0);
    }

    /// A table with one stored batch, and that batch as the merge read it.
    async fn table_read_by_a_merge(org: &str) -> (String, EnrichmentTableData) {
        crate::meta_store().await;
        let table = format!("merge_{}", config::ider::generate_trace_id());
        let schema = Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("city", DataType::Utf8, true),
        ]);
        infra::schema::merge(org, &table, StreamType::EnrichmentTables, &schema, Some(1))
            .await
            .unwrap();
        store_city(org, &table, "read", 1_700_000_000_000_000).await;
        let read = infra::table::enrichment_tables::get_data_by_day(org, &table)
            .await
            .unwrap()
            .remove(0);
        (table, read)
    }

    async fn store_city(org: &str, table: &str, city: &str, created_at: i64) {
        let rows = vec![json!({ TIMESTAMP_COL_NAME: created_at, "city": city })];
        database::store(org, table, &rows, created_at)
            .await
            .unwrap();
    }

    /// The cities left in the database, and the row count of each file of the table.
    async fn cities_and_files(org: &str, table: &str) -> (Vec<String>, Vec<i64>) {
        let (left, ..) = db::enrichment_table::get_enrichment_data_from_db(org, table, None)
            .await
            .unwrap();
        let cities = left
            .iter()
            .map(|row| row["city"].as_str().unwrap().to_string())
            .collect();
        let files = files_of(org, table).await;
        (cities, files.iter().map(|f| f.meta.records).collect())
    }

    async fn files_of(org: &str, table: &str) -> Vec<FileKey> {
        infra::file_list::query(
            org,
            StreamType::EnrichmentTables,
            table,
            PartitionTimeLevel::Unset,
            (1, config::utils::time::now_micros()),
            None,
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn test_a_merge_keeps_a_batch_appended_after_its_read() {
        let (table, read) = table_read_by_a_merge("org").await;
        // Same write time as the batch that was read, which only the row id tells apart.
        store_city("org", &table, "appended", 1_700_000_000_000_000).await;

        remote::move_to_remote("org", &table, read).await.unwrap();

        let (cities, files) = cities_and_files("org", &table).await;
        assert_eq!(cities, ["appended"]);
        assert_eq!(files, [1]);
    }

    #[tokio::test]
    async fn test_a_merge_does_not_bring_back_rows_deleted_after_its_read() {
        let (table, read) = table_read_by_a_merge("org").await;
        database::delete("org", &table).await.unwrap();
        store_city("org", &table, "replacement", 1_700_000_000_000_001).await;

        remote::move_to_remote("org", &table, read).await.unwrap();

        let (cities, files) = cities_and_files("org", &table).await;
        assert_eq!(cities, ["replacement"]);
        assert!(files.is_empty(), "the old rows were uploaded: {files:?}");
        let queued = infra::file_list::query_deleted("org", i64::MAX, 1000)
            .await
            .unwrap();
        let queued = queued.iter().filter(|f| f.file.contains(&table)).count();
        assert_eq!(queued, 1, "nothing will delete the uploaded object");
    }

    #[tokio::test]
    async fn test_a_bad_batch_stays_and_does_not_date_the_merged_file() {
        let (table, read) = table_read_by_a_merge("org").await;
        // On the day of the other batch, as each day has its own file.
        let bad_ts = read.min_ts - config::utils::time::hour_micros(1);
        infra::table::enrichment_tables::add("org", &table, b"not json".to_vec(), bad_ts)
            .await
            .unwrap();

        remote::merge_and_upload_to_remote("org", &table)
            .await
            .unwrap();

        let left = infra::table::enrichment_tables::get_by_org_and_name("org", &table)
            .await
            .unwrap();
        assert_eq!(
            left.iter().map(|b| b.created_at).collect::<Vec<_>>(),
            [bad_ts]
        );
        let files = files_of("org", &table).await;
        let times: Vec<_> = files
            .iter()
            .map(|f| (f.meta.min_ts, f.meta.max_ts))
            .collect();
        assert_eq!(times, [(read.min_ts, read.max_ts)]);
    }

    #[tokio::test]
    async fn test_a_merge_writes_one_file_per_day() {
        let (table, read) = table_read_by_a_merge("org").await;
        let next_day = read.min_ts + config::utils::time::day_micros(1);
        store_city("org", &table, "next day", next_day).await;

        remote::merge_and_upload_to_remote("org", &table)
            .await
            .unwrap();

        let mut times: Vec<_> = files_of("org", &table)
            .await
            .iter()
            .map(|f| (f.meta.min_ts, f.meta.max_ts))
            .collect();
        times.sort_unstable();
        assert_eq!(times, [(read.min_ts, read.min_ts), (next_day, next_day)]);
        assert!(cities_and_files("org", &table).await.0.is_empty());
    }

    #[tokio::test]
    async fn test_two_merges_at_once_upload_a_shared_batch_once() {
        let (table, read) = table_read_by_a_merge("org").await;
        store_city("org", &table, "appended", 1_700_000_000_000_001).await;
        let read_later = infra::table::enrichment_tables::get_data_by_day("org", &table)
            .await
            .unwrap()
            .remove(0);

        remote::move_to_remote("org", &table, read).await.unwrap();
        remote::move_to_remote("org", &table, read_later)
            .await
            .unwrap();

        // The appended batch waits for the next merge.
        let (cities, files) = cities_and_files("org", &table).await;
        assert_eq!(cities, ["appended"]);
        assert_eq!(files, [1]);
    }

    #[tokio::test]
    async fn test_the_merge_job_skips_while_another_live_node_owns_it() {
        let (table, _) = table_read_by_a_merge("org").await;
        infra::cluster::add_node_to_cache(Node {
            uuid: "merge-peer".to_string(),
            status: NodeStatus::Prepare,
            ..Default::default()
        })
        .await;
        infra::db::get_db()
            .await
            .put(remote::MERGE_OWNER_KEY, "0;merge-peer".into(), false, None)
            .await
            .unwrap();

        remote::merge_tables_if_owner().await.unwrap();

        let (cities, files) = cities_and_files("org", &table).await;
        assert_eq!(cities, ["read"]);
        assert!(files.is_empty());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_merge_job_leaves_a_threat_intel_list_in_the_database() {
        crate::meta_store().await;
        let table = format!("ioc_merge_{}", config::ider::generate_trace_id());
        let batch = serde_json::to_vec(&serde_json::json!([{ "indicator": "1.1.1.1" }])).unwrap();
        infra::table::enrichment_tables::add("org", &table, batch, 10)
            .await
            .unwrap();
        remote::merge_and_upload_to_remote("org", &table)
            .await
            .unwrap();
        let left = infra::table::enrichment_tables::get_by_org_and_name("org", &table)
            .await
            .unwrap();
        assert_eq!(left.len(), 1);
    }
}
