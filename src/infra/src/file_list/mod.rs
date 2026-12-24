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

use std::{collections::HashMap as stdHashMap, sync::LazyLock as Lazy};

use async_trait::async_trait;
use config::{
    get_config,
    meta::{
        meta_store::MetaStore,
        search::ScanStats,
        stream::{
            FileKey, FileListDeleted, FileMeta, PartitionTimeLevel, StreamPartitionTimeLevel,
            StreamStats, StreamType,
        },
    },
    utils::time::{hour_micros, second_micros},
};

use crate::{
    errors::{Error, Result},
    storage,
};

pub mod pending_delete;
pub mod postgres;
pub mod sqlite;

const STREAM_SCAN_WINDOW_MICROS: i64 = 3600 * 1_000_000;
const STREAMS_PER_QUERY: usize = 1000;
/// Longest org id; enforced on every meta store so a deployment can move to PostgreSQL's columns.
pub const ORG_ID_MAX_LEN: usize = 100;
/// Longest `{org}/{stream_type}/{stream}` key; enforced on every meta store like
/// [`ORG_ID_MAX_LEN`].
pub const STREAM_KEY_MAX_LEN: usize = 256;

static CLIENT: Lazy<Box<dyn FileList>> = Lazy::new(connect_default);
pub static LOCAL_CACHE: Lazy<Box<dyn FileList>> = Lazy::new(connect_local_cache);

#[inline]
pub async fn calculate_files_size(files: &[FileKey]) -> Result<ScanStats> {
    let mut stats = ScanStats::new();
    stats.files = files.len() as i64;
    for file in files {
        stats.records += file.meta.records;
        stats.original_size += file.meta.original_size;
        stats.compressed_size += file.meta.compressed_size;
        stats.idx_scan_size += file.meta.index_size;
    }
    Ok(stats)
}

pub fn connect_default() -> Box<dyn FileList> {
    match get_config().common.meta_store.as_str().into() {
        MetaStore::Sqlite => Box::<sqlite::SqliteFileList>::default(),
        MetaStore::Nats => Box::<sqlite::SqliteFileList>::default(),
        MetaStore::PostgreSQL => Box::<postgres::PostgresFileList>::default(),
    }
}

pub fn connect_local_cache() -> Box<dyn FileList> {
    Box::<sqlite::SqliteFileList>::default()
}

/// Why a stream's file_list key or its org cannot be stored, if it cannot.
pub fn stream_key_violation(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> Option<String> {
    stream_key_length_violation(org_id, stream_type, stream_name)
}

/// Why an org id cannot be stored in the file_list `org` columns, if it cannot.
pub fn org_id_violation(org_id: &str) -> Option<String> {
    org_id_length_violation(org_id)
}

/// The two file tables an org deletion empties stream by stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamRowsTable {
    FileList,
    History,
}

impl StreamRowsTable {
    fn name(self) -> &'static str {
        match self {
            Self::FileList => "file_list",
            Self::History => "file_list_history",
        }
    }
}

#[async_trait]
pub trait FileList: Sync + Send + 'static {
    async fn health_check(&self) -> Result<()>;
    async fn create_table(&self) -> Result<()>;
    async fn create_table_index(&self) -> Result<()>;
    async fn add(&self, account: &str, file: &str, meta: &FileMeta) -> Result<i64>;
    async fn add_history(&self, account: &str, file: &str, meta: &FileMeta) -> Result<i64>;
    async fn remove(&self, file: &str) -> Result<()>;
    async fn batch_add(&self, files: &[FileKey]) -> Result<()>;
    async fn batch_add_with_id(&self, files: &[FileKey]) -> Result<()>;
    async fn batch_add_history(&self, files: &[FileKey]) -> Result<()>;
    /// `dumped_ids` pairs each file_list id with its `date` so partitioned backends can prune.
    async fn update_dump_records(
        &self,
        dump_file: &FileKey,
        dumped_ids: &[(i64, String)],
    ) -> Result<()>;
    async fn batch_process(&self, files: &[FileKey]) -> Result<()>;
    async fn batch_add_deleted(
        &self,
        org_id: &str,
        created_at: i64,
        files: &[FileListDeleted],
    ) -> Result<()>;
    async fn batch_remove_deleted(&self, files: &[FileKey]) -> Result<()>;
    async fn release_deleted(&self, ids: &[i64], created_at: i64) -> Result<()>;
    async fn get(&self, file: &str) -> Result<FileMeta>;
    async fn contains(&self, file: &str) -> Result<bool>;
    async fn update_flattened(&self, file: &str, flattened: bool) -> Result<()>;
    async fn update_compressed_size(&self, file: &str, size: i64) -> Result<()>;
    /// Bulk-set `bloom_ver` for the given file_list ids. Used by the
    /// post-merge bloom builder (`compaction::bloom::compact`).
    /// Empty `ids` is a no-op.
    async fn update_bloom_ver(&self, ids: &[i64], bloom_ver: i64) -> Result<()>;
    /// Is `bloom_ver` still referenced by at least one live file_list row in
    /// this `(stream, date)` bucket? Used by the post-merge orphan cleanup to
    /// decide whether a `.bf` can be retired. `stream` is the combined
    /// `{org}/{stream_type}/{stream}` key; `date` is the `YYYY/MM/DD/HH` value.
    async fn bloom_ver_referenced(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        date: &str,
        bloom_ver: i64,
    ) -> Result<bool>;
    async fn list(&self) -> Result<Vec<FileKey>>;
    async fn query(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        time_level: PartitionTimeLevel,
        time_range: (i64, i64),
        flattened: Option<bool>,
    ) -> Result<Vec<FileKey>>;
    /// Files of `date_range` with `original_size <= max_original_size`, the
    /// compactor's merge candidates.
    async fn query_for_merge(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        date_range: (String, String),
        max_original_size: i64,
    ) -> Result<Vec<FileKey>>;
    async fn query_for_dump(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        time_range: (i64, i64),
    ) -> Result<Vec<FileRecord>>;
    async fn query_for_dump_by_updated_at(&self, time_range: (i64, i64))
    -> Result<Vec<FileRecord>>;
    async fn query_for_bloom(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        date: &str,
    ) -> Result<Vec<FileKey>>;
    async fn query_by_ids(
        &self,
        ids: &[i64],
        time_range: Option<(i64, i64)>,
    ) -> Result<Vec<FileKey>>;
    async fn query_ids(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        time_range: (i64, i64),
    ) -> Result<Vec<FileId>>;
    async fn query_ids_by_files(&self, files: &[FileKey]) -> Result<stdHashMap<String, i64>>;
    async fn query_old_data_hours(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        time_range: (i64, i64),
    ) -> Result<Vec<String>>;
    async fn query_deleted(
        &self,
        org_id: &str,
        time_max: i64,
        limit: i64,
    ) -> Result<Vec<FileListDeleted>>;
    async fn list_deleted(&self) -> Result<Vec<FileListDeleted>>;
    async fn has_deleted_by_org(&self, org_id: &str) -> Result<bool>;
    /// Removes `ids` from `file_list_deleted` unless the org is deleting; false when it is.
    async fn remove_deleted_unless_org_deleting(&self, org_id: &str, ids: &[i64]) -> Result<bool>;
    async fn get_min_date(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        date_range: Option<(String, String)>,
    ) -> Result<String>;
    async fn get_min_update_at(&self) -> Result<i64>;
    async fn get_max_update_at(&self) -> Result<i64>;
    async fn clean_by_min_update_at(&self, val: i64) -> Result<()>;

    // stream stats table
    async fn get_updated_streams(&self, time_range: (i64, i64)) -> Result<Vec<String>>;
    /// Records per `(stream, date)` partition of live files, or of dumped ones from the dump
    /// stats, for the given stream keys only.
    async fn records_by_date(
        &self,
        streams: &[String],
        date_range: (String, String),
        dumped: bool,
    ) -> Result<Vec<(String, String, i64)>>;
    /// Uncompressed bytes per stream in `range` for the given stream keys only; see
    /// [`ingested_bytes`].
    async fn ingested_bytes(
        &self,
        streams: &[String],
        range: (i64, i64),
        dumped: bool,
    ) -> Result<Vec<(String, i64)>>;
    async fn stats_by_date_range(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        date_range: (String, String),
    ) -> Result<StreamStats>;
    async fn get_stream_stats(
        &self,
        org_id: &str,
        stream_type: Option<StreamType>,
        stream_name: Option<&str>,
    ) -> Result<Vec<(String, StreamStats)>>;
    async fn del_stream_stats(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
    ) -> Result<()>;
    async fn set_stream_stats(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        stats: &StreamStats,
        is_recent: bool,
    ) -> Result<()>;
    async fn reset_stream_stats(&self) -> Result<()>;
    async fn len(&self) -> usize;
    async fn is_empty(&self) -> bool;
    async fn clear(&self) -> Result<()>;
    // merge job
    async fn add_job(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream: &str,
        offset: i64,
    ) -> Result<i64>;
    async fn get_pending_jobs(
        &self,
        node: &str,
        limit: i64,
        fast_mode: bool,
    ) -> Result<Vec<MergeJobRecord>>;
    async fn get_pending_jobs_count(&self) -> Result<stdHashMap<String, stdHashMap<String, i64>>>;
    async fn set_job_pending(&self, ids: &[i64], offsets: i64, stream: Option<&str>)
    -> Result<u64>;
    async fn set_job_done(&self, ids: &[i64]) -> Result<()>;
    async fn update_running_jobs(&self, ids: &[i64]) -> Result<()>;
    async fn check_running_jobs(&self, before_date: i64) -> Result<()>;
    async fn clean_done_jobs(&self, before_date: i64) -> Result<()>;
    async fn get_pending_dump_jobs(
        &self,
        node: &str,
        limit: i64,
    ) -> Result<Vec<(i64, String, i64)>>;
    async fn set_job_dumped_status(&self, ids: &[i64], dumped: bool) -> Result<()>;

    // file_list_dump_stats table methods
    async fn insert_dump_stats(&self, file: &str, stats: &StreamStats) -> Result<()>;
    async fn delete_dump_stats(&self, file: &str) -> Result<()>;
    async fn query_dump_stats_by_date_range(
        &self,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        date_range: (String, String),
    ) -> Result<StreamStats>;
    async fn org_stats_by_account(&self, org_id: &str, account: &str) -> Result<(i64, i64)>;
    async fn list_stats_streams_by_org(&self, org_id: &str) -> Result<Vec<String>>;
    async fn list_streams_updated_between(
        &self,
        org_id: &str,
        time_range: (i64, i64),
    ) -> Result<Vec<String>>;
    async fn list_org_streams_by_scan(&self, org_id: &str) -> Result<Vec<String>>;
    async fn remove_stream_batch(
        &self,
        table: StreamRowsTable,
        org_id: &str,
        stream: &str,
        limit: i64,
        to_deleted: bool,
    ) -> Result<u64>;
    async fn delete_stream_stats_by_org(&self, org_id: &str) -> Result<()>;
    async fn delete_jobs_by_streams(&self, org_id: &str, streams: &[String]) -> Result<()>;
}

/// The streams of the org's `stream_stats` rows, an indexed read.
pub async fn list_stats_streams_by_org(org_id: &str) -> Result<Vec<String>> {
    CLIENT.list_stats_streams_by_org(org_id).await
}

/// Streams of the org with a `file_list` or history row updated in `[since, until)`.
pub async fn list_streams_updated_since(
    org_id: &str,
    since: i64,
    until: i64,
) -> Result<Vec<String>> {
    let mut streams = std::collections::BTreeSet::new();
    let mut start = since;
    // Hour windows keep each read an index range on `updated_at`, however long ago `since` is.
    while start < until {
        let end = until.min(start.saturating_add(STREAM_SCAN_WINDOW_MICROS));
        streams.extend(
            CLIENT
                .list_streams_updated_between(org_id, (start, end))
                .await?,
        );
        start = end;
    }
    Ok(streams.into_iter().collect())
}

/// Every stream with a file, history or job row of the org; scans each table once (no org index).
pub async fn list_org_streams_by_scan(org_id: &str) -> Result<Vec<String>> {
    CLIENT.list_org_streams_by_scan(org_id).await
}

/// Removes up to `limit` of the stream's rows; `to_deleted` first queues their objects.
pub async fn remove_stream_batch(
    table: StreamRowsTable,
    org_id: &str,
    stream: &str,
    limit: i64,
    to_deleted: bool,
) -> Result<u64> {
    CLIENT
        .remove_stream_batch(table, org_id, stream, limit.max(1), to_deleted)
        .await
}

pub async fn delete_stream_stats_by_org(org_id: &str) -> Result<()> {
    CLIENT.delete_stream_stats_by_org(org_id).await
}

/// Deletes the org's `file_list_jobs` rows of these streams, through the stream-led index.
pub async fn delete_jobs_by_streams(org_id: &str, streams: &[String]) -> Result<()> {
    for chunk in streams.chunks(STREAMS_PER_QUERY) {
        CLIENT.delete_jobs_by_streams(org_id, chunk).await?;
    }
    Ok(())
}

pub async fn health_check() -> Result<()> {
    CLIENT.health_check().await
}

pub async fn create_table() -> Result<()> {
    CLIENT.create_table().await
}

pub async fn create_table_index() -> Result<()> {
    CLIENT.create_table_index().await
}

#[inline]
pub async fn add(account: &str, file: &str, meta: &FileMeta) -> Result<i64> {
    CLIENT.add(account, file, meta).await
}

#[inline]
pub async fn add_history(account: &str, file: &str, meta: &FileMeta) -> Result<i64> {
    CLIENT.add_history(account, file, meta).await
}

#[inline]
pub async fn remove(file: &str) -> Result<()> {
    CLIENT.remove(file).await
}

#[inline]
pub async fn batch_add(files: &[FileKey]) -> Result<()> {
    CLIENT.batch_add(files).await
}

#[inline]
pub async fn batch_add_history(files: &[FileKey]) -> Result<()> {
    CLIENT.batch_add_history(files).await
}

#[inline]
pub async fn batch_process(files: &[FileKey]) -> Result<()> {
    CLIENT.batch_process(files).await
}

#[inline]
pub async fn update_dump_records(dump_file: &FileKey, dumped_ids: &[(i64, String)]) -> Result<()> {
    CLIENT.update_dump_records(dump_file, dumped_ids).await
}

#[inline]
pub async fn batch_add_deleted(
    org_id: &str,
    created_at: i64,
    files: &[FileListDeleted],
) -> Result<()> {
    CLIENT.batch_add_deleted(org_id, created_at, files).await
}

#[inline]
pub async fn batch_remove_deleted(files: &[FileKey]) -> Result<()> {
    CLIENT.batch_remove_deleted(files).await
}

/// Re-stamps claimed `file_list_deleted` rows, undoing the claim `query_deleted` stamped on them.
#[inline]
pub async fn release_deleted(ids: &[i64], created_at: i64) -> Result<()> {
    CLIENT.release_deleted(ids, created_at).await
}

#[inline]
pub async fn get(file: &str) -> Result<FileMeta> {
    CLIENT.get(file).await
}

#[inline]
pub async fn contains(file: &str) -> Result<bool> {
    CLIENT.contains(file).await
}

#[inline]
pub async fn update_flattened(file: &str, flattened: bool) -> Result<()> {
    CLIENT.update_flattened(file, flattened).await
}

#[inline]
pub async fn update_bloom_ver(ids: &[i64], bloom_ver: i64) -> Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    CLIENT.update_bloom_ver(ids, bloom_ver).await
}

#[inline]
pub async fn bloom_ver_referenced(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    date: &str,
    bloom_ver: i64,
) -> Result<bool> {
    CLIENT
        .bloom_ver_referenced(org_id, stream_type, stream_name, date, bloom_ver)
        .await
}

#[inline]
#[tracing::instrument(name = "infra:file_list:db:update_compressed_size")]
pub async fn update_compressed_size(file: &str, size: i64) -> Result<()> {
    CLIENT.update_compressed_size(file, size).await
}

/// Remove a parquet file from the metastore and optionally from object storage.
pub async fn delete_parquet_file(account: &str, key: &str, file_list_only: bool) -> Result<()> {
    batch_process(&[FileKey::new(
        0,
        account.to_string(),
        key.to_string(),
        Default::default(),
        true,
    )])
    .await?;

    if !file_list_only {
        _ = storage::del(vec![(account, key)]).await;
    }
    Ok(())
}

#[inline]
pub async fn list() -> Result<Vec<FileKey>> {
    CLIENT.list().await
}

#[inline]
#[tracing::instrument(name = "infra:file_list:db:query")]
pub async fn query(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_level: PartitionTimeLevel,
    time_range: (i64, i64),
    flattened: Option<bool>,
) -> Result<Vec<FileKey>> {
    validate_time_range(time_range)?;
    CLIENT
        .query(
            org_id,
            stream_type,
            stream_name,
            time_level,
            time_range,
            flattened,
        )
        .await
}

#[inline]
/// Classic upper bound on `original_size` for merge candidates: files at or
/// above ~95% of `ZO_COMPACT_MAX_FILE_SIZE` are already "big enough" and are
/// not merged again.
pub fn merge_max_original_size() -> i64 {
    get_config().compact.max_file_size as i64 * 95 / 100
}

#[tracing::instrument(name = "infra:file_list:db:query_for_merge")]
pub async fn query_for_merge(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    date_range: (String, String),
    max_original_size: i64,
) -> Result<Vec<FileKey>> {
    CLIENT
        .query_for_merge(
            org_id,
            stream_type,
            stream_name,
            date_range,
            max_original_size,
        )
        .await
}

#[inline]
#[tracing::instrument(name = "infra:file_list:db:query_for_dump")]
pub async fn query_for_dump(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: (i64, i64),
) -> Result<Vec<FileRecord>> {
    validate_time_range(time_range)?;
    CLIENT
        .query_for_dump(org_id, stream_type, stream_name, time_range)
        .await
}

#[inline]
#[tracing::instrument(name = "infra:file_list:db:query_for_dump_by_updated_at")]
pub async fn query_for_dump_by_updated_at(time_range: (i64, i64)) -> Result<Vec<FileRecord>> {
    CLIENT.query_for_dump_by_updated_at(time_range).await
}

#[inline]
#[tracing::instrument(name = "infra:file_list:db:query_for_bloom")]
pub async fn query_for_bloom(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    date: &str,
) -> Result<Vec<FileKey>> {
    CLIENT
        .query_for_bloom(org_id, stream_type, stream_name, date)
        .await
}

#[inline]
#[tracing::instrument(name = "infra:file_list:query_db_by_ids", skip_all)]
pub async fn query_by_ids(ids: &[i64], time_range: Option<(i64, i64)>) -> Result<Vec<FileKey>> {
    if ids.is_empty() {
        return Ok(Vec::default());
    }
    CLIENT.query_by_ids(ids, time_range).await
}

#[inline]
#[tracing::instrument(name = "infra:file_list:db:query_ids")]
pub async fn query_ids(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: (i64, i64),
) -> Result<Vec<FileId>> {
    validate_time_range(time_range)?;
    CLIENT
        .query_ids(org_id, stream_type, stream_name, time_range)
        .await
}

#[inline]
#[tracing::instrument(name = "infra:file_list:db:query_ids_by_files")]
pub async fn query_ids_by_files(files: &[FileKey]) -> Result<stdHashMap<String, i64>> {
    CLIENT.query_ids_by_files(files).await
}

#[inline]
#[tracing::instrument(name = "infra:file_list:db:query_old_data_hours")]
pub async fn query_old_data_hours(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: (i64, i64),
) -> Result<Vec<String>> {
    validate_time_range(time_range)?;
    CLIENT
        .query_old_data_hours(org_id, stream_type, stream_name, time_range)
        .await
}

#[inline]
pub async fn query_deleted(
    org_id: &str,
    time_max: i64,
    limit: i64,
) -> Result<Vec<FileListDeleted>> {
    CLIENT.query_deleted(org_id, time_max, limit).await
}

#[inline]
pub async fn list_deleted() -> Result<Vec<FileListDeleted>> {
    CLIENT.list_deleted().await
}

/// Whether the org has any row in `file_list_deleted`.
#[inline]
pub async fn has_deleted_by_org(org_id: &str) -> Result<bool> {
    CLIENT.has_deleted_by_org(org_id).await
}

/// Removes the rows unless the org is deleting; the caller's `OrgLifecycleGuard` keeps a flip out.
#[inline]
pub async fn remove_deleted_unless_org_deleting(org_id: &str, ids: &[i64]) -> Result<bool> {
    CLIENT.remove_deleted_unless_org_deleting(org_id, ids).await
}

#[inline]
pub async fn get_min_date(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    date_range: Option<(String, String)>,
) -> Result<String> {
    CLIENT
        .get_min_date(org_id, stream_type, stream_name, date_range)
        .await
}

#[inline]
pub async fn get_min_update_at() -> Result<i64> {
    CLIENT.get_min_update_at().await
}

#[inline]
pub async fn get_max_update_at() -> Result<i64> {
    CLIENT.get_max_update_at().await
}

#[inline]
pub async fn get_updated_streams(time_range: (i64, i64)) -> Result<Vec<String>> {
    CLIENT.get_updated_streams(time_range).await
}

/// Records per `(stream, date)` of live files, then of dumped ones when dumping is on; a dumped
/// row, marked `true`, covers its whole day.
pub async fn records_by_date(
    streams: &[String],
    date_range: (String, String),
) -> Result<Vec<(String, String, i64, bool)>> {
    let mut out: Vec<(String, String, i64, bool)> = CLIENT
        .records_by_date(streams, date_range.clone(), false)
        .await?
        .into_iter()
        .map(|(s, d, r)| (s, d, r, false))
        .collect();
    if !get_config().compact.file_list_dump_enabled {
        return Ok(out);
    }
    let live: stdHashMap<String, &String> = streams
        .iter()
        .filter_map(|s| Some((dump_stream_key(s)?, s)))
        .collect();
    let keys: Vec<String> = live.keys().cloned().collect();
    let days = (day_start_key(&date_range.0), date_range.1);
    for (key, date, records) in CLIENT.records_by_date(&keys, days, true).await? {
        if let Some(stream) = live.get(&key) {
            out.push(((*stream).clone(), date, records, true));
        }
    }
    Ok(out)
}

/// Uncompressed bytes per stream with data in `range`, whole hours in microseconds. A file that
/// crosses an end of the range counts by the share of its time inside.
pub async fn ingested_bytes(streams: &[String], range: (i64, i64)) -> Result<Vec<(String, i64)>> {
    let mut out = Vec::new();
    // Dumped files first: a file dumped between the two reads is missed, not counted twice.
    if get_config().compact.file_list_dump_enabled {
        let live: stdHashMap<String, &String> = streams
            .iter()
            .filter_map(|s| Some((dump_stream_key(s)?, s)))
            .collect();
        let keys: Vec<String> = live.keys().cloned().collect();
        for (key, bytes) in CLIENT.ingested_bytes(&keys, range, true).await? {
            if let Some(stream) = live.get(&key) {
                out.push(((*stream).clone(), bytes));
            }
        }
    }
    out.extend(CLIENT.ingested_bytes(streams, range, false).await?);
    Ok(out)
}

#[inline]
pub async fn stats_by_date_range(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    date_range: (String, String),
) -> Result<StreamStats> {
    CLIENT
        .stats_by_date_range(org_id, stream_type, stream_name, date_range)
        .await
}

#[inline]
pub async fn get_stream_stats(
    org_id: &str,
    stream_type: Option<StreamType>,
    stream_name: Option<&str>,
) -> Result<Vec<(String, StreamStats)>> {
    CLIENT
        .get_stream_stats(org_id, stream_type, stream_name)
        .await
}

#[inline]
pub async fn del_stream_stats(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> Result<()> {
    CLIENT
        .del_stream_stats(org_id, stream_type, stream_name)
        .await
}

#[inline]
pub async fn set_stream_stats(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    stats: &StreamStats,
    is_recent: bool,
) -> Result<()> {
    CLIENT
        .set_stream_stats(org_id, stream_type, stream_name, stats, is_recent)
        .await
}

#[inline]
pub async fn reset_stream_stats() -> Result<()> {
    CLIENT.reset_stream_stats().await
}

#[inline]
pub async fn len() -> usize {
    CLIENT.len().await
}

#[inline]
pub async fn is_empty() -> bool {
    CLIENT.is_empty().await
}

#[inline]
pub async fn clear() -> Result<()> {
    CLIENT.clear().await
}

#[inline]
pub async fn add_job(
    org_id: &str,
    stream_type: StreamType,
    stream: &str,
    offset: i64,
) -> Result<i64> {
    CLIENT.add_job(org_id, stream_type, stream, offset).await
}

#[inline]
pub async fn get_pending_jobs(
    node: &str,
    limit: i64,
    fast_mode: bool,
) -> Result<Vec<MergeJobRecord>> {
    CLIENT.get_pending_jobs(node, limit, fast_mode).await
}

#[inline]
pub async fn get_pending_jobs_count() -> Result<stdHashMap<String, stdHashMap<String, i64>>> {
    CLIENT.get_pending_jobs_count().await
}

#[inline]
pub async fn set_job_pending(ids: &[i64], offsets: i64, stream: Option<&str>) -> Result<u64> {
    CLIENT.set_job_pending(ids, offsets, stream).await
}

#[inline]
pub async fn set_job_done(ids: &[i64]) -> Result<()> {
    CLIENT.set_job_done(ids).await
}

#[inline]
pub async fn update_running_jobs(ids: &[i64]) -> Result<()> {
    CLIENT.update_running_jobs(ids).await
}

#[inline]
pub async fn check_running_jobs(before_date: i64) -> Result<()> {
    CLIENT.check_running_jobs(before_date).await
}

#[inline]
pub async fn clean_done_jobs(before_date: i64) -> Result<()> {
    CLIENT.clean_done_jobs(before_date).await
}

#[inline]
pub async fn get_pending_dump_jobs(node: &str, limit: i64) -> Result<Vec<(i64, String, i64)>> {
    CLIENT.get_pending_dump_jobs(node, limit).await
}

#[inline]
pub async fn set_job_dumped_status(ids: &[i64], dumped: bool) -> Result<()> {
    CLIENT.set_job_dumped_status(ids, dumped).await
}

#[inline]
pub async fn insert_dump_stats(file: &str, stats: &StreamStats) -> Result<()> {
    CLIENT.insert_dump_stats(file, stats).await
}

#[inline]
pub async fn delete_dump_stats(file: &str) -> Result<()> {
    CLIENT.delete_dump_stats(file).await
}

#[inline]
pub async fn query_dump_stats_by_date_range(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    date_range: (String, String),
) -> Result<StreamStats> {
    CLIENT
        .query_dump_stats_by_date_range(org_id, stream_type, stream_name, date_range)
        .await
}

#[inline]
pub async fn org_stats_by_account(org_id: &str, account: &str) -> Result<(i64, i64)> {
    CLIENT.org_stats_by_account(org_id, account).await
}

pub async fn local_cache_gc() -> Result<()> {
    tokio::task::spawn(async move {
        let cfg = get_config();
        if cfg.common.local_mode {
            return;
        }

        // gc every hour
        loop {
            if let Ok(min_update_at) = get_min_update_at().await
                && min_update_at > 0
            {
                match LOCAL_CACHE.clean_by_min_update_at(min_update_at).await {
                    Ok(_) => log::info!("[file_list] local cache gc done"),
                    Err(e) => log::error!("[file_list] local cache gc failed: {e}"),
                }
            }
            tokio::time::sleep(tokio::time::Duration::from_secs(3600)).await;
        }
    });

    Ok(())
}

/// `{org}/{type}/{name}` as file list dumps key it, `{org}/file_list/{name}_{type}`.
fn dump_stream_key(stream: &str) -> Option<String> {
    let mut parts = stream.splitn(3, '/');
    let (org, stream_type, name) = (parts.next()?, parts.next()?, parts.next()?);
    Some(format!(
        "{org}/{}/{name}_{stream_type}",
        StreamType::Filelist
    ))
}

/// Dumps are partitioned by day at hour `00`, so a range starting mid-day still reads that day.
fn day_start_key(date: &str) -> String {
    date.rsplit_once('/')
        .map_or_else(|| date.to_string(), |(day, _)| format!("{day}/00"))
}

/// Binds: start, end, day of the start, end date, then the stream keys.
fn ingested_bytes_sql(streams: usize, dumped: bool) -> String {
    let from = if dumped {
        "file_list_dump_stats WHERE"
    } else {
        "file_list WHERE deleted = false AND"
    };
    let keys: Vec<String> = (5..5 + streams).map(|i| format!("${i}")).collect();
    // Daily and dumped partitions sit at hour 00 of their day, so one can cross either end.
    format!(
        "SELECT stream, CAST(SUM(CASE WHEN min_ts >= $1 AND max_ts < $2 THEN original_size \
         ELSE original_size * (CAST(CASE WHEN max_ts < $2 THEN max_ts ELSE $2 END \
         - CASE WHEN min_ts > $1 THEN min_ts ELSE $1 END AS DOUBLE PRECISION) \
         / (max_ts - min_ts)) END) AS BIGINT) AS original_size FROM {from} \
         date >= $3 AND date < $4 AND max_ts >= $1 AND min_ts < $2 \
         AND stream IN ({}) GROUP BY stream",
        keys.join(", ")
    )
}

#[inline]
fn validate_time_range(time_range: (i64, i64)) -> Result<()> {
    let (start, end) = time_range;
    if start > end || start == 0 || end == 0 {
        return Err(Error::Message("[file_list] invalid time range".to_string()));
    }
    Ok(())
}

// VARCHAR(n) counts characters, not bytes
fn org_id_length_violation(org_id: &str) -> Option<String> {
    let org_len = org_id.chars().count();
    (org_len > ORG_ID_MAX_LEN).then(|| {
        format!(
            "Organization id too long: {org_id} is {org_len} characters, only {ORG_ID_MAX_LEN} accepted"
        )
    })
}

fn stream_key_length_violation(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> Option<String> {
    if let Some(violation) = org_id_length_violation(org_id) {
        return Some(violation);
    }
    let name_len = stream_name.chars().count();
    let prefix_len = org_id.chars().count() + stream_type.as_str().len() + 2;
    (prefix_len + name_len > STREAM_KEY_MAX_LEN).then(|| {
        let max = STREAM_KEY_MAX_LEN.saturating_sub(prefix_len);
        format!(
            "Stream name too long: {stream_name} is {name_len} characters, at most {max} accepted for a {stream_type} stream in this organization"
        )
    })
}

/// The level bounding `max_ts` of a query ending at `time_end`, see [`day_max_ts_level`].
pub async fn max_ts_bound_level(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_end: i64,
) -> PartitionTimeLevel {
    let level = query_retention_level(stream_type);
    if level == PartitionTimeLevel::Daily || !stream_type.support_dynamic_partition() {
        return level;
    }
    match crate::schema::get_settings(org_id, stream_name, stream_type).await {
        Some(settings) => day_max_ts_level(&settings.partition_time_level, level, time_end),
        None => level,
    }
}

/// Daily when `time_end` is on or an hour from a daily day; earlier daily files end before it.
fn day_max_ts_level(
    history: &StreamPartitionTimeLevel,
    level: PartitionTimeLevel,
    time_end: i64,
) -> PartitionTimeLevel {
    let daily = Some(PartitionTimeLevel::Daily);
    if history.level_at(time_end) == daily || history.level_at(time_end + hour_micros(1)) == daily {
        PartitionTimeLevel::Daily
    } else {
        level
    }
}

/// `ZO_*_QUERY_RETENTION` of the type; `Filelist` is daily, a dump file can hold a merged day.
pub fn query_retention_level(stream_type: StreamType) -> PartitionTimeLevel {
    let cfg = get_config();
    let level = match stream_type {
        StreamType::Logs => PartitionTimeLevel::from(cfg.limit.logs_query_retention.as_str()),
        StreamType::Traces => PartitionTimeLevel::from(cfg.limit.traces_query_retention.as_str()),
        StreamType::Metrics => PartitionTimeLevel::from(cfg.limit.metrics_query_retention.as_str()),
        StreamType::Filelist => PartitionTimeLevel::Daily,
        _ => PartitionTimeLevel::Hourly,
    };
    if level.duration() > 0 {
        level
    } else {
        PartitionTimeLevel::Hourly
    }
}

pub fn calculate_max_ts_upper_bound(time_end: i64, level: PartitionTimeLevel) -> i64 {
    time_end + second_micros(level.duration())
}

#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct FileRecord {
    #[sqlx(default)]
    pub id: i64,
    #[sqlx(default)]
    pub account: String,
    #[sqlx(default)]
    pub org: String,
    #[sqlx(default)]
    pub stream: String,
    pub date: String,
    pub file: String,
    #[sqlx(default)]
    pub deleted: bool,
    #[sqlx(default)]
    pub min_ts: i64,
    #[sqlx(default)]
    pub max_ts: i64,
    #[sqlx(default)]
    pub records: i64,
    #[sqlx(default)]
    pub original_size: i64,
    #[sqlx(default)]
    pub compressed_size: i64,
    #[sqlx(default)]
    pub index_size: i64,
    #[sqlx(default)]
    pub mindex_size: i64,
    #[sqlx(default)]
    pub bloom_ver: i64,
    #[sqlx(default)]
    pub flattened: bool,
    #[sqlx(default)]
    pub updated_at: i64,
}

impl From<&FileRecord> for FileKey {
    fn from(r: &FileRecord) -> Self {
        Self {
            id: r.id,
            account: r.account.to_string(),
            key: "files/".to_string() + &r.stream + "/" + &r.date + "/" + &r.file,
            meta: r.into(),
            deleted: r.deleted,
            selection: None,
        }
    }
}

impl From<&FileRecord> for FileMeta {
    fn from(r: &FileRecord) -> Self {
        Self {
            min_ts: r.min_ts,
            max_ts: r.max_ts,
            records: r.records,
            original_size: r.original_size,
            compressed_size: r.compressed_size,
            index_size: r.index_size,
            mindex_size: r.mindex_size,
            bloom_ver: r.bloom_ver,
            flattened: r.flattened,
        }
    }
}

#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct StatsRecord {
    #[sqlx(default)]
    pub stream: String,
    pub file_num: i64,
    pub min_ts: Option<i64>,
    pub max_ts: i64,
    pub records: i64,
    pub original_size: i64,
    pub compressed_size: i64,
    pub index_size: i64,
    pub mindex_size: i64,
}

impl From<&StatsRecord> for StreamStats {
    fn from(record: &StatsRecord) -> Self {
        Self {
            created_at: 0,
            doc_time_min: record.min_ts.unwrap_or_default(),
            doc_time_max: record.max_ts,
            doc_num: record.records,
            file_num: record.file_num,
            storage_size: record.original_size as f64,
            compressed_size: record.compressed_size as f64,
            index_size: record.index_size as f64,
            mindex_size: record.mindex_size as f64,
        }
    }
}

impl From<StatsRecord> for StreamStats {
    fn from(record: StatsRecord) -> Self {
        (&record).into()
    }
}

#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct FileDeletedRecord {
    #[sqlx(default)]
    pub id: i64,
    #[sqlx(default)]
    pub account: String,
    pub stream: String,
    pub date: String,
    pub file: String,
    pub index_file: bool,
    pub mindex_file: bool,
    pub flattened: bool,
}

#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct MergeJobRecord {
    pub id: i64,
    pub stream: String, // default/logs/default
    pub offsets: i64,   // 1718603746000000
}

#[derive(Debug, Clone, PartialEq, sqlx::FromRow)]
pub struct MergeJobPendingRecord {
    pub id: i64,
    pub stream: String,
    pub num: i64,
}

#[derive(Debug, Clone, sqlx::Type, PartialEq, Default)]
#[repr(i32)]
pub enum FileListJobStatus {
    #[default]
    Pending,
    Running,
    Done,
}

impl From<i32> for FileListJobStatus {
    fn from(status: i32) -> Self {
        match status {
            0 => Self::Pending,
            1 => Self::Running,
            2 => Self::Done,
            _ => Self::Pending,
        }
    }
}

#[derive(Clone, Debug, Default, sqlx::FromRow)]
pub struct FileId {
    pub id: i64,
    pub records: i64,
    pub original_size: i64,
    #[sqlx(default)]
    pub deleted: bool,
}

#[derive(Clone, Debug, Default, sqlx::FromRow)]
pub struct FileIdWithFile {
    pub id: i64,
    pub file: String,
}

#[cfg(test)]
pub(crate) mod tests {
    use config::{
        meta::stream::StreamStats,
        utils::time::{day_micros, hour_micros},
    };

    use super::*;

    /// Runs on whichever meta store `list` reads.
    pub(crate) async fn check_ingested_bytes(list: &dyn FileList) {
        let day = 1_609_459_200_000_000; // 2021-01-01 00:00 UTC
        let hour = |n: i64| day + hour_micros(n);
        let range = (hour(14), hour(38));
        let org = format!("ingested_{}", config::ider::uuid());
        let [a, b, empty] = ["a", "b", "empty"].map(|name| format!("{org}/logs/{name}"));
        let add = async |stream: &str, date: &str, span: (i64, i64), original_size| {
            let meta = FileMeta {
                min_ts: span.0,
                max_ts: span.1,
                original_size,
                ..Default::default()
            };
            let key = format!("files/{stream}/{date}/{}.parquet", config::ider::uuid());
            list.add("", &key, &meta).await.unwrap();
        };
        add(&a, "2021/01/01/13", (hour(13), hour(14) - 1), 1).await;
        add(&a, "2021/01/01/14", (hour(14), hour(15) - 1), 10).await;
        add(&a, "2021/01/02/13", (hour(37), hour(38) - 1), 100).await;
        add(&a, "2021/01/02/14", (hour(38), hour(39) - 1), 1000).await;
        // Merged by day: 10 of its 24 hours are in the range.
        add(&b, "2021/01/01/00", (day, day + day_micros(1)), 2400).await;
        add(&b, "2021/01/02/00", (hour(24), hour(25) - 1), 7).await;
        add(&b, "2021/01/02/00", (hour(36), hour(40)), 40).await;

        let sums = async |streams: &[String], dumped| {
            let mut sums = list.ingested_bytes(streams, range, dumped).await.unwrap();
            sums.sort();
            sums
        };
        let streams = [a.clone(), b.clone(), empty];
        assert_eq!(sums(&streams, false).await, [(a.clone(), 110), (b, 1027)]);
        assert!(sums(&[], false).await.is_empty());

        let dumped = dump_stream_key(&a).unwrap();
        for (file, span, bytes) in [
            ("before", (hour(12), hour(13) - 1), 1),
            ("across", (hour(13), hour(15)), 20),
            ("inside", (hour(20), hour(21) - 1), 300),
        ] {
            let stats = StreamStats {
                doc_time_min: span.0,
                doc_time_max: span.1,
                storage_size: bytes as f64,
                ..Default::default()
            };
            let key = format!("files/{dumped}/2021/01/01/00/{file}.parquet");
            list.insert_dump_stats(&key, &stats).await.unwrap();
        }
        let keys = [dumped.clone()];
        assert_eq!(sums(&keys, true).await, [(dumped, 310)]);
    }

    #[test]
    fn a_stream_maps_to_its_dump_key_and_day_start() {
        for (live, dumped) in [
            ("org/logs/app_web", Some("org/file_list/app_web_logs")),
            ("org/traces/default", Some("org/file_list/default_traces")),
            (
                "org/enrichment_tables/geo",
                Some("org/file_list/geo_enrichment_tables"),
            ),
            ("org/logs", None),
        ] {
            assert_eq!(dump_stream_key(live).as_deref(), dumped);
        }
        assert_eq!(day_start_key("2026/01/02/13"), "2026/01/02/00");
    }

    #[test]
    fn test_stream_key_length_boundary() {
        // "org/metrics/" is 12 characters
        let fits = "m".repeat(STREAM_KEY_MAX_LEN - 12);
        assert!(stream_key_length_violation("org", StreamType::Metrics, &fits).is_none());
        let over = format!("{fits}m");
        let violation = stream_key_length_violation("org", StreamType::Metrics, &over).unwrap();
        assert!(violation.starts_with("Stream name too long"), "{violation}");
        assert!(
            violation.contains("is 245 characters, at most 244 accepted"),
            "{violation}"
        );
        assert!(!violation.contains("org/"), "{violation}");
        // a multi-byte name is measured in characters, as the VARCHAR column is
        let wide = "é".repeat(STREAM_KEY_MAX_LEN - 12);
        assert!(stream_key_length_violation("org", StreamType::Metrics, &wide).is_none());
    }

    #[test]
    fn test_stream_key_length_org_boundary() {
        let org = "o".repeat(ORG_ID_MAX_LEN);
        assert!(stream_key_length_violation(&org, StreamType::Logs, "s").is_none());
        let org = format!("{org}o");
        let violation = stream_key_length_violation(&org, StreamType::Logs, "s").unwrap();
        assert!(
            violation.starts_with("Organization id too long"),
            "{violation}"
        );
    }

    /// The default test meta store is SQLite, which must enforce the same limits as PostgreSQL.
    #[test]
    fn test_stream_key_violation_holds_on_every_meta_store() {
        let over = "s".repeat(STREAM_KEY_MAX_LEN);
        assert!(stream_key_violation("org", StreamType::Logs, &over).is_some());
        assert!(stream_key_violation("org", StreamType::Logs, "s").is_none());
        let long_org = "o".repeat(ORG_ID_MAX_LEN + 1);
        assert!(org_id_violation(&long_org).is_some());
        assert!(org_id_violation("org").is_none());
    }

    // ── FileListJobStatus::from(i32) ──────────────────────────────────────────

    #[test]
    fn test_file_list_job_status_from_i32() {
        assert_eq!(FileListJobStatus::from(0), FileListJobStatus::Pending);
        assert_eq!(FileListJobStatus::from(1), FileListJobStatus::Running);
        assert_eq!(FileListJobStatus::from(2), FileListJobStatus::Done);
        // Unknown values fall back to Pending
        assert_eq!(FileListJobStatus::from(99), FileListJobStatus::Pending);
        assert_eq!(FileListJobStatus::from(-1), FileListJobStatus::Pending);
    }

    #[test]
    fn test_file_list_job_status_default() {
        assert_eq!(FileListJobStatus::default(), FileListJobStatus::Pending);
    }

    // ── From<&FileRecord> for FileMeta ────────────────────────────────────────

    #[test]
    fn test_file_meta_from_file_record() {
        let record = FileRecord {
            id: 1,
            account: "acc".to_string(),
            org: "org1".to_string(),
            stream: "default/logs/test".to_string(),
            date: "2024-01-01".to_string(),
            file: "file1.parquet".to_string(),
            deleted: false,
            min_ts: 1000,
            max_ts: 2000,
            records: 500,
            original_size: 102400,
            compressed_size: 51200,
            index_size: 1024,
            mindex_size: 0,
            bloom_ver: 0,
            flattened: true,
            updated_at: 9999,
        };

        let meta = FileMeta::from(&record);
        assert_eq!(meta.min_ts, 1000);
        assert_eq!(meta.max_ts, 2000);
        assert_eq!(meta.records, 500);
        assert_eq!(meta.original_size, 102400);
        assert_eq!(meta.compressed_size, 51200);
        assert_eq!(meta.index_size, 1024);
        assert!(meta.flattened);
    }

    // ── From<&FileRecord> for FileKey ────────────────────────────────────────

    #[test]
    fn test_file_key_from_file_record() {
        let record = FileRecord {
            id: 42,
            account: "myaccount".to_string(),
            org: "org1".to_string(),
            stream: "default/logs/nginx".to_string(),
            date: "2024-01-15".to_string(),
            file: "chunk001.parquet".to_string(),
            deleted: false,
            min_ts: 100,
            max_ts: 200,
            records: 10,
            original_size: 4096,
            compressed_size: 2048,
            index_size: 0,
            mindex_size: 0,
            bloom_ver: 0,
            flattened: false,
            updated_at: 0,
        };

        let key = FileKey::from(&record);
        assert_eq!(key.id, 42);
        assert_eq!(key.account, "myaccount");
        assert_eq!(
            key.key,
            "files/default/logs/nginx/2024-01-15/chunk001.parquet"
        );
        assert!(!key.deleted);
        assert!(key.selection.is_none());
        assert_eq!(key.meta.min_ts, 100);
        assert_eq!(key.meta.max_ts, 200);
    }

    // ── bloom_ver coverage on FileRecord ─────────────────────────────────────

    #[test]
    fn test_file_meta_from_file_record_carries_bloom_ver() {
        let record = FileRecord {
            id: 1,
            account: "a".to_string(),
            org: "o".to_string(),
            stream: "s/logs/x".to_string(),
            date: "2026/05/08/00".to_string(),
            file: "f.parquet".to_string(),
            deleted: false,
            min_ts: 1,
            max_ts: 2,
            records: 3,
            original_size: 4,
            compressed_size: 5,
            index_size: 6,
            mindex_size: 0,
            bloom_ver: 1_715_000_000_000_000,
            flattened: false,
            updated_at: 0,
        };
        let meta = FileMeta::from(&record);
        assert_eq!(meta.bloom_ver, record.bloom_ver);
    }

    #[test]
    fn test_file_record_bloom_ver_default_is_zero() {
        // sqlx::FromRow with #[sqlx(default)] should fall back to 0 for missing column.
        let record = FileRecord {
            id: 0,
            account: String::new(),
            org: String::new(),
            stream: String::new(),
            date: String::new(),
            file: String::new(),
            deleted: false,
            min_ts: 0,
            max_ts: 0,
            records: 0,
            original_size: 0,
            compressed_size: 0,
            index_size: 0,
            mindex_size: 0,
            bloom_ver: 0,
            flattened: false,
            updated_at: 0,
        };
        // Conversion yields meta.bloom_ver == 0 too, which is the "no .bf" sentinel
        // that downstream search code uses to fall back to the original tantivy path.
        let meta = FileMeta::from(&record);
        assert_eq!(meta.bloom_ver, 0);
    }

    // ── From<&StatsRecord> for StreamStats ───────────────────────────────────

    #[test]
    fn test_stream_stats_from_stats_record() {
        let record = StatsRecord {
            stream: "default/logs/test".to_string(),
            file_num: 10,
            min_ts: Some(1000),
            max_ts: 9000,
            records: 5000,
            original_size: 1_048_576,
            compressed_size: 524_288,
            index_size: 8192,
            mindex_size: 0,
        };

        let stats = StreamStats::from(&record);
        assert_eq!(stats.doc_time_min, 1000);
        assert_eq!(stats.doc_time_max, 9000);
        assert_eq!(stats.doc_num, 5000);
        assert_eq!(stats.file_num, 10);
        assert_eq!(stats.storage_size, 1_048_576.0);
        assert_eq!(stats.compressed_size, 524_288.0);
        assert_eq!(stats.index_size, 8192.0);
        assert_eq!(stats.created_at, 0); // always zero from record conversion
    }

    #[test]
    fn test_stream_stats_from_stats_record_min_ts_none() {
        let record = StatsRecord {
            stream: "org/metrics/cpu".to_string(),
            file_num: 1,
            min_ts: None,
            max_ts: 5000,
            records: 100,
            original_size: 256,
            compressed_size: 128,
            index_size: 0,
            mindex_size: 0,
        };

        let stats = StreamStats::from(&record);
        assert_eq!(stats.doc_time_min, 0); // None → default (0)
        assert_eq!(stats.doc_time_max, 5000);
    }

    #[test]
    fn test_stream_stats_from_stats_record_owned() {
        let record = StatsRecord {
            stream: "org/logs/app".to_string(),
            file_num: 3,
            min_ts: Some(111),
            max_ts: 999,
            records: 300,
            original_size: 512,
            compressed_size: 256,
            index_size: 64,
            mindex_size: 0,
        };

        // owned conversion should produce the same result as ref conversion
        let stats_owned = StreamStats::from(record.clone());
        let stats_ref = StreamStats::from(&record);
        assert_eq!(stats_owned.doc_time_min, stats_ref.doc_time_min);
        assert_eq!(stats_owned.doc_num, stats_ref.doc_num);
        assert_eq!(stats_owned.file_num, stats_ref.file_num);
    }

    // ── calculate_files_size ──────────────────────────────────────────────────

    fn create_test_file_key(
        id: i64,
        key: &str,
        records: i64,
        original_size: i64,
        compressed_size: i64,
        index_size: i64,
    ) -> FileKey {
        FileKey {
            id,
            account: "test_account".to_string(),
            key: key.to_string(),
            meta: FileMeta {
                min_ts: 1000,
                max_ts: 2000,
                records,
                original_size,
                compressed_size,
                index_size,
                mindex_size: 0,
                flattened: false,
                bloom_ver: 0,
            },
            deleted: false,
            selection: None,
        }
    }

    #[tokio::test]
    async fn test_calculate_files_size_empty() {
        let files: Vec<FileKey> = vec![];
        let stats = calculate_files_size(&files).await.unwrap();
        assert_eq!(stats.files, 0);
        assert_eq!(stats.records, 0);
        assert_eq!(stats.original_size, 0);
        assert_eq!(stats.compressed_size, 0);
        assert_eq!(stats.idx_scan_size, 0);
    }

    #[tokio::test]
    async fn test_calculate_files_size_single_file() {
        let files = vec![create_test_file_key(
            1,
            "file1.parquet",
            100,
            10000,
            5000,
            500,
        )];
        let stats = calculate_files_size(&files).await.unwrap();
        assert_eq!(stats.files, 1);
        assert_eq!(stats.records, 100);
        assert_eq!(stats.original_size, 10000);
        assert_eq!(stats.compressed_size, 5000);
        assert_eq!(stats.idx_scan_size, 500);
    }

    #[tokio::test]
    async fn test_calculate_files_size_multiple_files() {
        let files = vec![
            create_test_file_key(1, "file1.parquet", 100, 10000, 5000, 500),
            create_test_file_key(2, "file2.parquet", 200, 20000, 10000, 1000),
            create_test_file_key(3, "file3.parquet", 300, 30000, 15000, 1500),
        ];
        let stats = calculate_files_size(&files).await.unwrap();
        assert_eq!(stats.files, 3);
        assert_eq!(stats.records, 600);
        assert_eq!(stats.original_size, 60000);
        assert_eq!(stats.compressed_size, 30000);
        assert_eq!(stats.idx_scan_size, 3000);
    }

    #[tokio::test]
    async fn test_calculate_files_size_with_zero_values() {
        let files = vec![
            create_test_file_key(1, "file1.parquet", 0, 0, 0, 0),
            create_test_file_key(2, "file2.parquet", 100, 10000, 5000, 500),
        ];
        let stats = calculate_files_size(&files).await.unwrap();
        assert_eq!(stats.files, 2);
        assert_eq!(stats.records, 100);
        assert_eq!(stats.original_size, 10000);
        assert_eq!(stats.compressed_size, 5000);
        assert_eq!(stats.idx_scan_size, 500);
    }

    #[tokio::test]
    async fn test_calculate_files_size_large_values() {
        let files = vec![create_test_file_key(
            1,
            "large_file.parquet",
            1000000,
            10000000000,
            5000000000,
            500000000,
        )];
        let stats = calculate_files_size(&files).await.unwrap();
        assert_eq!(stats.files, 1);
        assert_eq!(stats.records, 1000000);
        assert_eq!(stats.original_size, 10000000000);
        assert_eq!(stats.compressed_size, 5000000000);
        assert_eq!(stats.idx_scan_size, 500000000);
    }

    #[test]
    fn test_query_retention_level_defaults() {
        // logs and traces hourly, metrics daily; a dump stream holds files that can span a day
        assert_eq!(
            query_retention_level(StreamType::Logs),
            PartitionTimeLevel::Hourly
        );
        assert_eq!(
            query_retention_level(StreamType::Traces),
            PartitionTimeLevel::Hourly
        );
        assert_eq!(
            query_retention_level(StreamType::Metrics),
            PartitionTimeLevel::Daily
        );
        assert_eq!(
            query_retention_level(StreamType::Filelist),
            PartitionTimeLevel::Daily
        );
        assert_eq!(
            query_retention_level(StreamType::EnrichmentTables),
            PartitionTimeLevel::Hourly
        );
    }

    #[test]
    fn test_day_max_ts_level_follows_the_day_of_the_end() {
        use PartitionTimeLevel::{Daily, Hourly};
        use config::{meta::stream::PartitionTimeLevelChange, utils::time::day_micros};
        const DAY: i64 = 1_790_640_000_000_000; // 2026-09-29T00:00:00Z
        let change = |since, level| PartitionTimeLevelChange { since, level };
        // the stream is daily for the one day from DAY
        let history = StreamPartitionTimeLevel {
            dynamic: None,
            changes: vec![change(DAY, Daily), change(DAY + day_micros(1), Hourly)],
        };
        for (time_end, expected) in [
            (DAY - hour_micros(2), Hourly),
            (DAY - hour_micros(1), Daily), // an hour from the daily day
            (DAY + hour_micros(5), Daily),
            (DAY + day_micros(1) - 1, Daily),
            (DAY + day_micros(1), Hourly), // daily files of the day end before it
            (DAY + day_micros(3), Hourly),
        ] {
            assert_eq!(
                day_max_ts_level(&history, Hourly, time_end),
                expected,
                "{time_end}"
            );
        }
        assert_eq!(
            day_max_ts_level(&StreamPartitionTimeLevel::default(), Hourly, DAY),
            Hourly
        );
    }

    #[test]
    fn test_calculate_max_ts_upper_bound() {
        let end = 1_700_000_000_000_000;
        assert_eq!(
            calculate_max_ts_upper_bound(end, PartitionTimeLevel::Hourly),
            end + second_micros(3600)
        );
        assert_eq!(
            calculate_max_ts_upper_bound(end, PartitionTimeLevel::Daily),
            end + second_micros(86400)
        );
    }

    #[tokio::test]
    async fn test_lenient_removal_keeps_the_rows_of_a_deleting_org() {
        use config::meta::organization::OrganizationType;

        use crate::table::{organizations, testing};
        if !testing::meta_store().await {
            return;
        }
        let org = testing::unique("t_fld");
        organizations::add(&org, &org, OrganizationType::Custom)
            .await
            .unwrap();
        let file = |name: &str| FileListDeleted {
            id: 0,
            account: String::new(),
            file: format!("files/{org}/logs/s/2024/01/01/00/{name}.parquet"),
            index_file: false,
            mindex_file: false,
            flattened: false,
        };
        batch_add_deleted(&org, 1, &[file("a"), file("b")])
            .await
            .unwrap();
        let ids_of_org = || async {
            let rows = list_deleted().await.unwrap();
            rows.into_iter()
                .filter(|f| f.file.starts_with(&format!("files/{org}/")))
                .map(|f| f.id)
                .collect::<Vec<_>>()
        };
        let ids = ids_of_org().await;

        organizations::set_status(&org, "deleting").await.unwrap();
        let while_deleting = remove_deleted_unless_org_deleting(&org, &ids[..1])
            .await
            .unwrap();
        let kept = ids_of_org().await;
        organizations::set_status(&org, "active").await.unwrap();
        let while_active = remove_deleted_unless_org_deleting(&org, &ids[..1])
            .await
            .unwrap();
        let left = ids_of_org().await;
        remove_deleted_unless_org_deleting(&org, &left)
            .await
            .unwrap();
        organizations::remove(&org).await.unwrap();

        assert_eq!(ids.len(), 2);
        assert!(!while_deleting);
        assert_eq!(
            kept, ids,
            "a lenient removal deleted rows of a deleting org"
        );
        assert!(while_active);
        assert_eq!(left, ids[1..]);
    }
}
