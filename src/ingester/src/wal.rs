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
    fs::{File, create_dir_all},
    io::{BufRead, BufReader, ErrorKind},
    path::{Path, PathBuf},
    sync::Arc,
};

use config::{
    get_config, metrics,
    utils::{
        async_walkdir::WalkDir, record_batch_ext::RecordBatchExt,
        schema::infer_json_schema_from_values, schema_ext::SchemaExt,
    },
};
use futures::StreamExt;
use hashbrown::HashMap;
use snafu::ResultExt;

use crate::{entry::RecordBatchEntry, errors::*, immutable, memtable, writer::WriterKey};

/// Maps each file of the remote stream WAL to the position up to which it is sent.
const REMOTE_OFFSET_FILE: &str = "offset.json";

// check uncompleted parquet files
// the wal file process have 4 steps:
// 1. write the memory file into disk with .par file extension
// 2. create a lock file with those file names
// 3. delete the wal file
// 4. rename the .par files to .parquet
// 5. delete the lock file
//
// so, there are some cases that the process is not completed:
// 1. the process is killed before step 2, so there are some .par files and have no lock file, need
//    delete those files
// 2. the process is killed before step 3, so there are some .par files and have lock file, the
//    files actually wrote to disk completely, need to continue step 3, 4 and 5
// 3. the process is killed before step 4, so there are some .par files and have lock file, the
//    files actually wrote to disk completely, need to continue step 4 and 5
// 4. the process is killed before step 5, so there are some .parquet files and have lock file, the
//    files actually wrote to disk completely, need to continue step 5
//
// only scans the small wal/logs dir, must run synchronously before the pack
// index rebuild and wal replay; the expensive orphan .par sweep is in
// clean_orphan_par_files
pub(crate) async fn check_uncompleted_lock_files() -> Result<()> {
    let cfg = config::get_config();
    // 1. get all .lock files
    let wal_dir = PathBuf::from(&cfg.common.data_wal_dir).join(crate::WAL_DIR_DEFAULT_PREFIX);
    // create wal dir if not exists
    create_dir_all(&wal_dir).context(OpenDirSnafu {
        path: wal_dir.clone(),
    })?;
    log::info!("Scanning lock files from {wal_dir:?}");
    let lock_files = wal_scan_files(wal_dir, "lock").await.unwrap_or_default();
    log::info!("Found {} lock files", lock_files.len());

    // 2. check if there is a .wal file with same name, delete it and rename the .par to .parquet
    for lock_file in lock_files.iter() {
        log::warn!("found uncompleted wal file: {lock_file:?}");
        let wal_file = lock_file.with_extension("wal");
        if wal_file.exists() {
            // delete the .wal file
            log::warn!("delete processed wal file: {wal_file:?}");
            std::fs::remove_file(&wal_file).context(DeleteFileSnafu { path: wal_file })?;
        }
        // read all the .par files
        let mut file = File::open(lock_file).context(OpenFileSnafu { path: lock_file })?;
        let mut par_files = Vec::new();
        for line in BufReader::new(&mut file).lines() {
            let line = line.context(ReadFileSnafu { path: lock_file })?;
            par_files.push(line);
        }
        // rename the .par file to .parquet, and the .pack.tmp file to .pack
        for par_file in par_files.iter() {
            let par_file = PathBuf::from(par_file);
            let target_file = if par_file.to_string_lossy().ends_with(".pack.tmp") {
                // strip the .tmp suffix to finalize the pack file
                par_file.with_extension("")
            } else {
                par_file.with_extension("parquet")
            };
            log::warn!("rename uncompleted file: {par_file:?} to {target_file:?}");
            if par_file.exists() {
                std::fs::rename(&par_file, &target_file)
                    .context(RenameFileSnafu { path: par_file })?;
            }
        }
        // delete the .lock file
        log::warn!("delete lock file: {lock_file:?}");
        std::fs::remove_file(lock_file).context(DeleteFileSnafu {
            path: lock_file.clone(),
        })?;
    }

    log::info!("Check uncompleted lock files done");

    Ok(())
}

// delete orphan .par files (crash before the lock file was written); walks
// the whole wal/files tree, only call from a background task. only files
// older than `process_start` are deleted: ingestion is already running while
// this scans, and a fresh .par may belong to an in-flight persist
pub(crate) async fn clean_orphan_par_files(process_start: std::time::SystemTime) -> Result<()> {
    let cfg = config::get_config();
    let parquet_dir = PathBuf::from(&cfg.common.data_wal_dir).join("files");
    // create wal dir if not exists
    create_dir_all(&parquet_dir).context(OpenDirSnafu {
        path: parquet_dir.clone(),
    })?;
    let par_files = wal_scan_files(parquet_dir, "par").await.unwrap_or_default();
    for par_file in par_files.iter() {
        let created_by_this_process = std::fs::metadata(par_file)
            .and_then(|m| m.modified())
            .map(|mtime| mtime >= process_start)
            .unwrap_or(true);
        if created_by_this_process {
            continue;
        }
        log::warn!("delete uncompleted par file: {par_file:?}");
        std::fs::remove_file(par_file).context(DeleteFileSnafu { path: par_file })?;
    }

    log::info!("Clean orphan par files done");

    Ok(())
}

// replay wal files to create immutable
pub(crate) async fn replay_wal_files(
    wal_dir: PathBuf,
    wal_files: Vec<PathBuf>,
    process_start: std::time::SystemTime,
) -> Result<()> {
    if wal_files.is_empty() {
        return Ok(());
    }
    let process_start_micros = process_start
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64;
    for wal_file in wal_files.iter() {
        let wal_id = wal_file
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|s| s.parse::<u64>().ok());
        if wal_id.is_some_and(|id| id >= process_start_micros) {
            log::warn!("skip replay of wal file created by this process: {wal_file:?}");
            continue;
        }
        log::warn!("replay wal file: {wal_file:?} starting...");
        let file_str = wal_file
            .strip_prefix(&wal_dir)
            .unwrap()
            .to_str()
            .unwrap()
            .replace('\\', "/")
            .to_string();
        let file_columns = file_str.split('/').collect::<Vec<_>>();
        let stream_type = file_columns[file_columns.len() - 2];
        let org_id = file_columns[file_columns.len() - 3];
        let idx: usize = file_columns[file_columns.len() - 4]
            .parse()
            .unwrap_or_default();
        let key = WriterKey::new_replay(org_id, stream_type);
        let mut memtable = memtable::MemTable::new();
        let mut reader = match wal::Reader::from_path(wal_file) {
            Ok(v) => v,
            Err(e) => {
                log::error!("Unable to open the wal file err: {e}, skip");
                continue;
            }
        };
        let mut total = 0;
        let mut i = 0;
        loop {
            if i > 0 && i % 1000 == 0 {
                log::warn!("replay wal file: {wal_file:?}, entries: {i}, records: {total}");
            }
            let entry = match reader.read_entry() {
                Ok(entry) => entry,
                Err(wal::Error::UnableToReadData { source }) => {
                    log::error!("Unable to read entry from: {source}, skip the entry");
                    continue;
                }
                Err(wal::Error::LengthMismatch { expected, actual }) => {
                    log::error!(
                        "Unable to read entry: Length mismatch: expected {expected}, actual {actual}, skip the entry"
                    );
                    continue;
                }
                Err(wal::Error::ChecksumMismatch { expected, actual }) => {
                    log::error!(
                        "Unable to read entry: Checksum mismatch: expected {expected}, actual {actual}, skip the entry"
                    );
                    continue;
                }
                Err(e) => {
                    return Err(Error::WalError { source: e });
                }
            };
            let Some(entry_bytes) = entry else {
                break;
            };
            let mut entry = match super::Entry::from_bytes(&entry_bytes) {
                Ok(v) => v,
                Err(Error::ReadDataError { source }) => {
                    log::error!("Unable to read entry from: {source}, skip the entry");
                    continue;
                }
                Err(e) => {
                    return Err(e);
                }
            };
            i += 1;

            // entries in Arrow IPC format carry the RecordBatch (with schema),
            // so they can be written to the memtable directly
            if let Some(batch) = entry.batch.take() {
                total += batch.num_rows();
                let schema = batch.schema();
                let arrow_size = batch.size();
                let batch_entry = RecordBatchEntry::new(
                    key.stream_type.clone(),
                    batch,
                    entry.data_size,
                    arrow_size,
                );
                memtable.write(schema, entry, batch_entry)?;
                continue;
            }

            total += entry.data.len();

            // Use Entry org_id if available, otherwise fall back to file path
            let org_id = if !entry.org_id.is_empty() {
                entry.org_id.as_ref()
            } else {
                org_id
            };

            let stream_name = entry.stream.as_ref();
            let infer_schema =
                infer_json_schema_from_values(stream_name, stream_type, entry.data.iter().cloned())
                    .context(InferJsonSchemaSnafu)?;
            let latest_schema = infra::schema::get_cache(org_id, &entry.stream, stream_type.into())
                .await
                .map_err(|e| Error::ExternalError {
                    source: Box::new(e),
                })?;
            entry.schema_key = latest_schema.hash_key().into();
            let infer_schema = Arc::new(infer_schema.cloned_from(latest_schema.schema()));
            let batch = entry.into_batch(key.stream_type.clone(), infer_schema.clone())?;
            memtable.write(infer_schema, entry, batch)?;
        }

        // directly dump the memtable to disk
        let start = std::time::Instant::now();
        let wal_path = wal_file.to_owned();
        let immutable = immutable::Immutable::new(idx, key, memtable);
        let stat = match immutable.persist(&wal_path).await {
            Ok(v) => v,
            Err(e) => {
                log::error!("persist wal file: {wal_file:?} to disk error: {e}");
                continue;
            }
        };

        // update metrics
        metrics::INGEST_MEMTABLE_BYTES
            .with_label_values::<&str>(&[])
            .sub(stat.json_size);
        metrics::INGEST_MEMTABLE_ARROW_BYTES
            .with_label_values::<&str>(&[])
            .sub(stat.arrow_size as i64);
        metrics::INGEST_MEMTABLE_FILES
            .with_label_values::<&str>(&[])
            .dec();

        log::warn!(
            "replay wal file: {:?} done, json_size: {}, arrow_size: {}, file_num: {} batch_num: {}, took: {} ms",
            wal_path.to_string_lossy(),
            stat.json_size,
            stat.arrow_size,
            stat.file_num,
            stat.batch_num,
            start.elapsed().as_millis(),
        );
    }

    Ok(())
}

pub(crate) async fn wal_scan_files(
    root_dir: impl Into<PathBuf>,
    ext: &str,
) -> Result<Vec<PathBuf>> {
    Ok(WalkDir::new(root_dir.into())
        .filter_map(|entry| async move {
            let entry = entry.ok()?;
            let path = entry.path();
            if path.is_file() {
                let path_ext = path
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or_default();
                if path_ext == ext { Some(path) } else { None }
            } else {
                None
            }
        })
        .collect()
        .await)
}

/// Like [wal_scan_files], but a directory that cannot be read is an error instead of no files.
pub(crate) async fn list_files(root_dir: PathBuf, ext: &str) -> Result<Vec<PathBuf>> {
    let mut entries = WalkDir::new(&root_dir);
    let mut files = Vec::new();
    while let Some(entry) = entries.next().await {
        match entry {
            Ok(entry) => {
                let path = entry.path();
                // a partition directory can be named like `file=a.parquet`
                if path.extension().is_some_and(|e| e == ext) && path.is_file() {
                    files.push(path);
                }
            }
            // uploads delete files and directories during the walk
            Err(e) if e.io().is_some_and(|e| e.kind() == ErrorKind::NotFound) => {}
            Err(e) => {
                return Err(Error::ReadFileError {
                    path: e.path().unwrap_or(&root_dir).to_path_buf(),
                    source: e.into(),
                });
            }
        }
    }
    Ok(files)
}

pub(crate) async fn count_wal_files_with_rows(wal_dir: PathBuf) -> Result<usize> {
    let files = list_files(wal_dir, "wal").await?;
    // one read per file, which must not block the async workers that still upload
    let count = move || files.iter().filter(|f| wal_file_has_rows(f)).count();
    tokio::task::spawn_blocking(count)
        .await
        .context(TokioJoinSnafu)
}

/// Counts the files of a remote stream WAL with an entry after the position they are sent up to.
pub(crate) async fn count_unsent_files(dir: PathBuf) -> Result<usize> {
    // read before the files, so that a position is never newer than the file it is compared with
    let sent = read_sent_positions(dir.join(REMOTE_OFFSET_FILE))?;
    let files = list_files(dir, "wal").await?;
    let count = move || {
        let position = |f: &PathBuf| sent.get(f).copied().unwrap_or_default();
        files
            .iter()
            .filter(|f| wal_file_has_rows_after(f, position(f)))
            .count()
    };
    tokio::task::spawn_blocking(count)
        .await
        .context(TokioJoinSnafu)
}

fn read_sent_positions(path: PathBuf) -> Result<HashMap<PathBuf, wal::FilePosition>> {
    let read = std::fs::read(&path).and_then(|json| Ok(serde_json::from_slice(&json)?));
    match read {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(HashMap::new()),
        read => read.context(ReadFileSnafu { path }),
    }
}

/// Whether a WAL file holds an entry; one that cannot be read may hold rows and counts too.
fn wal_file_has_rows(path: &Path) -> bool {
    wal_file_has_rows_after(path, 0)
}

fn wal_file_has_rows_after(path: &Path, position: wal::FilePosition) -> bool {
    let reader = wal::Reader::from_path_position(path, wal::ReadFrom::Checkpoint(position));
    match reader.and_then(|mut r| r.read_entry()) {
        Ok(entry) => entry.is_some(),
        Err(wal::Error::FileOpen { source, .. }) => source.kind() != ErrorKind::NotFound,
        Err(_) => true,
    }
}

/// Oldest min_ts parsed from the `.parquet` file names under `dir`; the files are never opened.
pub(crate) async fn parquet_files_min_ts(dir: PathBuf) -> Option<i64> {
    // a .par file stays in IMMUTABLES until its rename, so only a .parquet can be the sole copy
    wal_scan_files(dir, "parquet")
        .await
        .ok()?
        .iter()
        .filter_map(|f| {
            let name = f.file_name()?.to_str()?;
            let (min_ts, _) = config::utils::parquet::parse_time_range_from_filename(name);
            (min_ts > 0).then_some(min_ts)
        })
        .min()
}

/// Collect parquet file metrics from the files directory
/// Counts parquet files that are pending upload to object store
pub async fn collect_wal_parquet_metrics() -> Result<()> {
    let cfg = get_config();
    let parquet_dir = PathBuf::from(&cfg.common.data_wal_dir).join("files");

    // Get all parquet files
    let parquet_files = match wal_scan_files(parquet_dir, "parquet").await {
        Ok(files) => files,
        Err(_) => return Ok(()), // Directory doesn't exist or no files
    };

    // Count parquet files by org_id and stream_type
    let mut parquet_counts: HashMap<(String, String), i64> = HashMap::new();

    for file_path in parquet_files {
        // Parse the file path to extract org_id and stream_type
        // Path format: files/org_id/stream_type/stream_name/...
        let path_str = file_path.to_string_lossy();
        let parts: Vec<&str> = path_str.split('/').collect();

        // Find the "files" directory and extract org_id and stream_type from there
        if let Some(files_idx) = parts.iter().position(|&p| p == "files")
            && parts.len() > files_idx + 2
        {
            let org_id = parts[files_idx + 1];
            let stream_type = parts[files_idx + 2];

            if !org_id.is_empty() && !stream_type.is_empty() {
                let key = (org_id.to_string(), stream_type.to_string());
                *parquet_counts.entry(key).or_insert(0) += 1;
            }
        }
    }

    // Update metrics with current counts
    for ((org_id, stream_type), count) in parquet_counts {
        metrics::INGEST_PARQUET_FILES
            .with_label_values(&[&org_id, &stream_type])
            .set(count);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_parquet_files_min_ts_reads_file_names() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(parquet_files_min_ts(dir.path().join("missing")).await, None);

        let hour_dir = dir.path().join("0/2026/10/15/00/2adf99cbc1277d5c");
        std::fs::create_dir_all(&hour_dir).unwrap();
        let other_hour = dir.path().join("1/2026/10/15/03/2adf99cbc1277d5c");
        std::fs::create_dir_all(&other_hour).unwrap();
        assert_eq!(parquet_files_min_ts(dir.path().to_path_buf()).await, None);

        for (dir, name) in [
            (
                &hour_dir,
                "1760500000000000.1760500100000000.7abc_1.parquet",
            ),
            (
                &other_hour,
                "1760510000000000.1760510100000000.7abd_2.parquet",
            ),
            (&hour_dir, "1760400000000000.1760400100000000.7abe_3.par"),
            (&hour_dir, "not_a_time_range.parquet"),
            (&hour_dir, "abc.def.ghi.parquet"),
        ] {
            std::fs::write(dir.join(name), b"not parquet").unwrap();
        }
        assert_eq!(
            parquet_files_min_ts(dir.path().to_path_buf()).await,
            Some(1760500000000000)
        );
    }

    #[tokio::test]
    async fn test_list_files_counts_files_only_and_fails_on_an_unreadable_dir() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("files");
        assert!(
            list_files(root.clone(), "parquet")
                .await
                .unwrap()
                .is_empty()
        );

        let partition = root.join("default/logs/app/0/2026/12/26/08/hash/file=a.parquet");
        std::fs::create_dir_all(&partition).unwrap();
        for name in ["1.parquet", "2.parquet", "3.par"] {
            std::fs::write(partition.join(name), b"data").unwrap();
        }
        let files = list_files(root.clone(), "parquet").await.unwrap();
        assert_eq!(files.len(), 2);

        let not_a_dir = partition.join("1.parquet");
        assert!(list_files(not_a_dir, "parquet").await.is_err());
    }

    #[tokio::test]
    async fn test_count_wal_files_with_rows_skips_files_without_entries() {
        let dir = tempfile::tempdir().unwrap();
        let new_wal = |id: &str| {
            let path = wal::build_file_path(dir.path(), "default", "logs", id.to_string());
            wal::Writer::new(path, 1024, 1024, None).unwrap().0
        };
        let count = || count_wal_files_with_rows(dir.path().to_path_buf());

        let _empty = new_wal("1");
        assert_eq!(count().await.unwrap(), 0);

        let mut with_rows = new_wal("2");
        with_rows.write(b"row").unwrap();
        with_rows.sync().unwrap();
        assert_eq!(count().await.unwrap(), 1);

        // a file that is no WAL cannot be proven empty
        std::fs::write(dir.path().join("3.wal"), b"not a wal file, but data").unwrap();
        assert_eq!(count().await.unwrap(), 2);
    }

    #[tokio::test]
    async fn test_count_unsent_files_compares_files_with_the_sent_positions() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("remote_stream_wal");
        let count = || count_unsent_files(root.clone());
        assert_eq!(count().await.unwrap(), 0, "no pipeline has written yet");

        let path = wal::build_file_path(root.join("logs"), "default", "pipeline", "1_1".into());
        let header = wal::FileHeader::from([("pipeline_id".into(), "p".into())]);
        let (mut writer, _) = wal::Writer::new(path.clone(), 0, 1024, Some(header)).unwrap();
        assert_eq!(count().await.unwrap(), 0, "a header is no row");
        writer.write(b"row").unwrap();
        writer.sync().unwrap();
        assert_eq!(count().await.unwrap(), 1, "no position is saved yet");

        let sent = serde_json::json!({ path.to_str().unwrap(): path.metadata().unwrap().len() });
        std::fs::write(root.join(REMOTE_OFFSET_FILE), sent.to_string()).unwrap();
        assert_eq!(count().await.unwrap(), 0, "a sent file stays on disk");
        writer.write(b"row").unwrap();
        writer.sync().unwrap();
        assert_eq!(count().await.unwrap(), 1, "a row after the position");

        std::fs::write(root.join(REMOTE_OFFSET_FILE), "{").unwrap();
        assert!(
            count().await.is_err(),
            "unknown positions are not zero files"
        );
    }

    #[tokio::test]
    async fn startup_replay_does_not_delete_a_live_writer_wal() {
        let dir = tempfile::tempdir().unwrap();
        let wal_dir = dir.path().join("logs");
        let stream_dir = wal_dir.join("0");
        let new_wal = |id: u64| {
            wal::Writer::new(
                wal::build_file_path(&stream_dir, "default", "logs", id.to_string()),
                1024,
                1024,
                None,
            )
            .unwrap()
            .0
        };

        // leftover wal of the previous process
        drop(new_wal(1));
        let process_start = std::time::SystemTime::now();
        // live writer of this process, named by its creation time in micros
        let live_id = chrono::Utc::now().timestamp_micros() as u64;
        let _live = new_wal(live_id);

        // the scan runs in the background after ingestion starts, so it sees
        // the live wal too
        let wal_files = wal_scan_files(&wal_dir, "wal").await.unwrap();
        assert_eq!(wal_files.len(), 2);
        replay_wal_files(wal_dir, wal_files, process_start)
            .await
            .unwrap();

        let old = wal::build_file_path(&stream_dir, "default", "logs", "1".to_string());
        let live = wal::build_file_path(&stream_dir, "default", "logs", live_id.to_string());
        assert!(!old.exists(), "the previous process's wal must be replayed");
        assert!(
            live.exists(),
            "startup replay must not unlink a live writer's WAL"
        );
    }
}
