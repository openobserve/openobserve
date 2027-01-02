// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

use config::{
    cluster::LOCAL_NODE,
    get_config,
    meta::stream::{FileKey, PartitionTimeLevel, StreamType},
    metrics::{FILE_LIST_CACHE_HIT_COUNT, FILE_LIST_ID_SELECT_COUNT},
};
use hashbrown::HashSet;
use infra::{
    errors::Result,
    file_list::{self as infra_file_list, FileId},
};
use rayon::slice::ParallelSliceMut;

use crate::inspector::{SearchInspectorFieldsBuilder, search_inspector_fields};

#[tracing::instrument(
    name = "search_service::file_list::query",
    skip_all,
    fields(org_id = org_id, stream_name = stream_name)
)]
pub async fn query(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_level: PartitionTimeLevel,
    time_min: i64,
    time_max: i64,
) -> Result<Vec<FileKey>> {
    let mut files = infra_file_list::query(
        org_id,
        stream_type,
        stream_name,
        time_level,
        (time_min, time_max),
        None,
    )
    .await?;
    let dumped_files = crate::file_list_dump::query(
        trace_id,
        org_id,
        stream_type,
        stream_name,
        (time_min, time_max),
        &[],
    )
    .await?;

    files.extend(dumped_files.iter().map(FileKey::from));
    files.par_sort_unstable_by(|left, right| left.key.cmp(&right.key));
    files.dedup_by(|left, right| left.key == right.key);
    Ok(files)
}

/// Query merge candidates from the live file list only.
///
/// Dumped file-list entries have already been compacted and cannot be marked deleted, so
/// re-compaction intentionally ignores them.
#[tracing::instrument(
    name = "search_service::file_list::query_for_merge",
    skip_all,
    fields(org_id = org_id, stream_name = stream_name)
)]
pub async fn query_for_merge(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    date_start: &str,
    date_end: &str,
    max_original_size: i64,
) -> Result<Vec<FileKey>> {
    infra_file_list::query_for_merge(
        org_id,
        stream_type,
        stream_name,
        (date_start.to_string(), date_end.to_string()),
        max_original_size,
    )
    .await
}

/// Also returns how many ids are in no file list anymore, e.g. because the compactor merged the
/// files after the leader listed them.
#[tracing::instrument(name = "search_service::file_list::query_by_ids", skip_all)]
pub async fn query_by_ids(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: Option<(i64, i64)>,
    ids: &[FileId],
) -> Result<(Vec<FileKey>, usize)> {
    let cfg = get_config();
    FILE_LIST_ID_SELECT_COUNT
        .with_label_values::<&str>(&[])
        .set(ids.len() as i64);
    let (mut files, ids) = if cfg.common.local_mode {
        (Vec::with_capacity(ids.len()), ids.to_vec())
    } else {
        let start = std::time::Instant::now();
        let cached_files = match infra_file_list::LOCAL_CACHE
            .query_by_ids(ids, time_range)
            .await
        {
            Ok(files) => files,
            Err(err) => {
                log::error!("[trace_id {trace_id}] file_list query cache failed: {err:?}");
                Vec::new()
            }
        };
        let cached_ids: HashSet<_> = cached_files.iter().map(|file| file.id).collect();
        log::info!(
            "{}",
            search_inspector_fields(
                format!(
                    "[trace_id {trace_id}] file_list get cached_ids: {}, took: {} ms",
                    cached_ids.len(),
                    start.elapsed().as_millis()
                ),
                SearchInspectorFieldsBuilder::new()
                    .trace_id(trace_id.to_string())
                    .node_name(LOCAL_NODE.name.clone())
                    .component("file_list get cached_ids".to_string())
                    .search_role("follower".to_string())
                    .duration(start.elapsed().as_millis() as usize)
                    .desc(format!(
                        "get cached_ids: {}, left ids: {}",
                        cached_ids.len(),
                        ids.len() - cached_ids.len(),
                    ))
                    .build()
            )
        );
        FILE_LIST_CACHE_HIT_COUNT
            .with_label_values::<&str>(&[])
            .set(cached_ids.len() as i64);
        let left_ids = ids
            .iter()
            .filter(|file| !cached_ids.contains(&file.id))
            .cloned()
            .collect();
        (cached_files, left_ids)
    };

    let start = std::time::Instant::now();
    let mut db_files = infra_file_list::query_by_ids(&ids, time_range).await?;
    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] file_list query from db: {}, took: {} ms",
                db_files.len(),
                start.elapsed().as_millis()
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("file_list query from db".to_string())
                .search_role("follower".to_string())
                .duration(start.elapsed().as_millis() as usize)
                .desc(format!("query from db: {}", db_files.len()))
                .build()
        )
    );
    let db_ids: HashSet<_> = db_files.iter().map(|file| file.id).collect();
    let mut ids_set: HashSet<_> = ids
        .iter()
        .map(|file| file.id)
        .filter(|id| !db_ids.contains(id))
        .collect();
    if !ids_set.is_empty() {
        let ids: Vec<_> = ids_set.iter().copied().collect();
        let dumped_files = crate::file_list_dump::query(
            trace_id,
            org_id,
            stream_type,
            stream_name,
            time_range.unwrap_or_default(),
            &ids,
        )
        .await?;
        db_files.extend(
            dumped_files
                .iter()
                .filter(|file| ids_set.remove(&file.id))
                .map(|file| file.into()),
        );
    }

    if !cfg.common.local_mode {
        let cached_files = db_files.clone();
        let trace_id = trace_id.to_string();
        tokio::task::spawn(async move {
            let start = std::time::Instant::now();
            if let Err(err) = infra_file_list::LOCAL_CACHE
                .batch_add_with_id(&cached_files)
                .await
            {
                log::error!("[trace_id {trace_id}] file_list set cache failed for db files: {err}");
            }
            log::info!(
                "{}",
                search_inspector_fields(
                    format!(
                        "[trace_id {trace_id}] file_list set cached_ids: {}, took: {} ms",
                        cached_files.len(),
                        start.elapsed().as_millis()
                    ),
                    SearchInspectorFieldsBuilder::new()
                        .trace_id(trace_id.to_string())
                        .node_name(LOCAL_NODE.name.clone())
                        .component("file_list set cached_ids".to_string())
                        .search_role("follower".to_string())
                        .duration(start.elapsed().as_millis() as usize)
                        .desc(format!("set cached_ids: {}", cached_files.len()))
                        .build()
                )
            );
        });
    }

    if !ids_set.is_empty() {
        log::warn!(
            "[trace_id {trace_id}] file_list {} files of {org_id}/{stream_type}/{stream_name} were not found",
            ids_set.len()
        );
    }

    files.extend(db_files);
    files.par_sort_unstable_by(|left, right| left.key.cmp(&right.key));
    files.dedup_by(|left, right| left.key == right.key);
    Ok((files, ids_set.len()))
}

#[tracing::instrument(
    name = "search_service::file_list::query_ids",
    skip_all,
    fields(org_id = org_id, stream_name = stream_name)
)]
pub async fn query_ids(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: (i64, i64),
) -> Result<Vec<FileId>> {
    let mut files =
        infra_file_list::query_ids(org_id, stream_type, stream_name, time_range).await?;
    files.extend(
        crate::file_list_dump::query_ids(trace_id, org_id, stream_type, stream_name, time_range)
            .await?,
    );
    files.par_sort_unstable_by(|left, right| left.id.cmp(&right.id));
    files.dedup_by(|left, right| left.id == right.id);
    Ok(files)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::array::{ArrayRef, BooleanArray, Int64Array, RecordBatch, StringArray};
    use arrow_schema::DataType;
    use config::{
        ider,
        meta::stream::FileMeta,
        utils::{parquet::write_recordbatch_to_parquet, time::now_micros},
    };

    use super::*;
    use crate::file_list_dump::{FILE_LIST_SCHEMA, generate_dump_stream_name};

    const ORG: &str = "file_list_ids";
    const HOUR: i64 = 1_700_000_000_000_000;
    const WINDOW: (i64, i64) = (HOUR - 1_000_000, HOUR + 2_000_000);

    fn meta(records: i64) -> FileMeta {
        FileMeta {
            min_ts: HOUR,
            max_ts: HOUR + 1_000_000,
            records,
            original_size: records * 100,
            compressed_size: records * 10,
            ..Default::default()
        }
    }

    /// The test database outlives a test run, so every run writes to its own stream.
    async fn new_stream() -> String {
        infra::db_init().await.unwrap();
        format!("s{}", ider::uuid())
    }

    fn file(stream: &str, name: &str, records: i64) -> FileKey {
        let key = format!("files/{ORG}/logs/{stream}/2023/11/14/22/{name}.parquet");
        FileKey::new(0, String::new(), key, meta(records), false)
    }

    /// What the leader does: the ids and the number of records of the stream.
    async fn listed(stream: &str) -> (Vec<FileId>, i64) {
        let files = query_ids("list", ORG, StreamType::Logs, stream, WINDOW)
            .await
            .unwrap();
        let records = files.iter().map(|file| file.records).sum();
        (files, records)
    }

    /// An id without a day, as an older leader sends it.
    fn id(id: i64) -> FileId {
        FileId {
            id,
            ..Default::default()
        }
    }

    /// What a follower does with the ids it got: the number of files found and missing.
    async fn looked_up(stream: &str, ids: &[FileId]) -> (usize, usize) {
        let (files, missing) =
            query_by_ids("find", ORG, StreamType::Logs, stream, Some(WINDOW), ids)
                .await
                .unwrap();
        (files.len(), missing)
    }

    /// Moves the stream's files from the file list into a dump, as the dump job does.
    async fn dump(stream: &str) {
        let files = infra_file_list::query_for_dump(ORG, StreamType::Logs, stream, WINDOW)
            .await
            .unwrap();
        let columns = FILE_LIST_SCHEMA.fields().iter().map(|field| {
            let int = |value: fn(&infra_file_list::FileRecord) -> i64| -> ArrayRef {
                Arc::new(Int64Array::from_iter_values(files.iter().map(value)))
            };
            let text = |value: fn(&infra_file_list::FileRecord) -> &String| -> ArrayRef {
                Arc::new(StringArray::from_iter_values(files.iter().map(value)))
            };
            match field.name().as_str() {
                "id" => int(|f| f.id),
                "min_ts" => int(|f| f.min_ts),
                "max_ts" => int(|f| f.max_ts),
                "records" => int(|f| f.records),
                "account" => text(|f| &f.account),
                "org" => text(|f| &f.org),
                "stream" => text(|f| &f.stream),
                "date" => text(|f| &f.date),
                "file" => text(|f| &f.file),
                _ if field.data_type() == &DataType::Boolean => {
                    Arc::new(BooleanArray::from(vec![false; files.len()]))
                }
                _ => int(|_| 1),
            }
        });
        let batch = RecordBatch::try_new(FILE_LIST_SCHEMA.clone(), columns.collect()).unwrap();
        let mut meta = meta(files.len() as i64);
        let data = write_recordbatch_to_parquet(FILE_LIST_SCHEMA.clone(), &[batch], &[], &meta)
            .await
            .unwrap();
        let name = generate_dump_stream_name(StreamType::Logs, stream);
        let key = format!("files/{ORG}/file_list/{name}/2023/11/14/00/dump.parquet");
        meta.compressed_size = data.len() as i64;
        infra::storage::put("", &key, data.into()).await.unwrap();
        let ids = files
            .iter()
            .map(|file| (file.id, file.date.clone()))
            .collect::<Vec<_>>();
        let dump = FileKey::new(0, String::new(), key, meta, false);
        infra_file_list::update_dump_records(&dump, &ids)
            .await
            .unwrap();
    }

    static CONFIG_TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// Puts the config back when a test ends, also when it fails.
    struct DumpConfig {
        before: Arc<config::Config>,
        _turn: tokio::sync::MutexGuard<'static, ()>,
    }

    impl DumpConfig {
        async fn set(local_mode: bool) -> Self {
            let _turn = CONFIG_TURN.lock().await;
            let before = config::CONFIG.load_full();
            let mut cfg = config::config::init();
            cfg.compact.file_list_dump_enabled = true;
            cfg.common.local_mode = local_mode;
            config::CONFIG.store(Arc::new(cfg));
            Self { before, _turn }
        }
    }

    impl Drop for DumpConfig {
        fn drop(&mut self) {
            config::CONFIG.store(self.before.clone());
        }
    }

    /// The compactor replaces files after the leader listed them and before a follower looks them
    /// up.
    #[tokio::test]
    async fn a_file_replaced_after_the_listing_is_not_lost_silently() {
        let stream = new_stream().await;
        let small = (0..4)
            .map(|i| file(&stream, &format!("small{i}"), 10))
            .collect::<Vec<_>>();
        infra_file_list::batch_add(&small).await.unwrap();
        infra_file_list::batch_add(&[file(&stream, "other", 7)])
            .await
            .unwrap();
        let (ids, records) = listed(&stream).await;
        assert_eq!((ids.len(), records), (5, 47));
        assert_eq!(looked_up(&stream, &ids).await, (5, 0));

        // What `write_file_list` of the compactor does in one transaction.
        let mut swap = small.clone();
        swap.iter_mut().for_each(|file| file.deleted = true);
        swap.push(file(&stream, "merged", 40));
        infra_file_list::batch_process(&swap).await.unwrap();

        assert_eq!(looked_up(&stream, &ids).await, (1, 4));

        // Nothing is lost: a new listing finds every row.
        let (ids, records) = listed(&stream).await;
        assert_eq!((ids.len(), records), (2, 47));
        assert_eq!(looked_up(&stream, &ids).await, (2, 0));
    }

    #[tokio::test]
    async fn duplicate_and_empty_ids_are_not_missing_files() {
        let stream = new_stream().await;
        infra_file_list::batch_add(&[file(&stream, "a", 1), file(&stream, "b", 2)])
            .await
            .unwrap();
        let (ids, _) = listed(&stream).await;
        let twice = [ids.clone(), ids].concat();
        assert_eq!(looked_up(&stream, &twice).await, (2, 0));
        assert_eq!(looked_up(&stream, &[]).await, (0, 0));
    }

    #[tokio::test]
    async fn unknown_ids_are_reported() {
        let stream = new_stream().await;
        for ids in [&[id(i64::MAX - 1)][..], &[id(i64::MAX - 1), id(i64::MAX)]] {
            assert_eq!(looked_up(&stream, ids).await, (0, ids.len()));
        }
    }

    /// More than 1000 ids are looked up in the dump by time range, fewer by id.
    #[tokio::test]
    async fn files_dumped_after_the_listing_are_found() {
        let _config = DumpConfig::set(true).await;
        for count in [3, 1001] {
            let stream = new_stream().await;
            let stream = stream.as_str();
            let files = (0..count)
                .map(|i| file(stream, &format!("f{i}"), 1))
                .collect::<Vec<_>>();
            infra_file_list::batch_add(&files).await.unwrap();
            let (ids, _) = listed(stream).await;
            assert_eq!(ids.len(), count);

            dump(stream).await;
            let live = infra_file_list::query_by_ids(&ids, Some(WINDOW))
                .await
                .unwrap();
            assert!(live.is_empty(), "the dump must be the only source");
            assert_eq!(looked_up(stream, &ids).await, (count, 0));
            assert_eq!(listed(stream).await.0.len(), count);

            // The dump holds the other ids, so only the unknown one is missing.
            let ids = [ids, vec![id(i64::MAX)]].concat();
            assert_eq!(looked_up(stream, &ids).await, (count, 1));
        }
    }

    /// On SQLite the local cache and the file list are one table; on PostgreSQL only the cache
    /// has the file.
    #[tokio::test]
    async fn files_known_to_the_local_cache_only_are_found() {
        let stream = new_stream().await;
        infra_file_list::LOCAL_CACHE.create_table().await.unwrap();
        let mut cached = file(&stream, "a", 5);
        cached.id = now_micros();
        infra_file_list::LOCAL_CACHE
            .batch_add_with_id(&[cached.clone()])
            .await
            .unwrap();

        let _config = DumpConfig::set(false).await;
        let found = looked_up(&stream, &[id(cached.id)]).await;
        let mixed = looked_up(&stream, &[id(cached.id), id(i64::MAX)]).await;
        assert_eq!((found, mixed), ((1, 0), (1, 1)));
    }
}
