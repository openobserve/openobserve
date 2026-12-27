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

mod entry;
pub mod errors;
mod immutable;
mod memory_breaker;
mod memtable;
mod pack;
mod partition;
mod rwmap;
mod stream;
mod wal;
mod writer;

use std::{
    fs::create_dir_all,
    path::PathBuf,
    sync::{
        Arc, LazyLock as Lazy,
        atomic::{AtomicBool, Ordering},
    },
};

use arrow_schema::Schema;
use config::{RwAHashMap, RwAHashSet};
pub use entry::Entry;
pub use immutable::{
    check_persist_done, get_immutables_cache_stats, get_processing_tables_cache_stats, persist_all,
    read_from_immutable,
};
pub use memory_breaker::{
    check_memory_circuit_breaker, memory_circuit_breaker_retry_after, update_memory_circuit_breaker,
};
pub use pack::{
    PackSegment, PackSegmentMeta, PendingStreamStats, collect_pack_metrics,
    get_pending_stream_stats, get_segment_index_stats, get_stream_segments, mark_segments_consumed,
    read_from_pack, read_segment,
};
use snafu::ResultExt;
use tokio::sync::{Mutex, mpsc};
pub use wal::collect_wal_parquet_metrics;
pub use writer::{
    Writer, check_disk_circuit_breaker, check_memtable_size, flush_all, get_max_memtable_id,
    get_writer, read_from_memtable, rotate_all, rotate_non_empty,
};

use crate::errors::OpenDirSnafu;

pub(crate) type ReadRecordBatchEntry = (Arc<Schema>, Vec<Arc<entry::RecordBatchEntry>>);

pub static WAL_PARQUET_METADATA: Lazy<RwAHashMap<String, config::meta::stream::FileMeta>> =
    Lazy::new(Default::default);

/// WAL parquet files an upload worker holds.
pub static PROCESSING_FILES: Lazy<RwAHashSet<String>> = Lazy::new(Default::default);

/// Streams (`org/type/name`) whose pack segments an upload worker holds.
pub static PROCESSING_STREAMS: Lazy<RwAHashSet<String>> = Lazy::new(Default::default);

pub static WAL_DIR_DEFAULT_PREFIX: &str = "logs";

static WAL_REPLAY_DONE: AtomicBool = AtomicBool::new(false);

// writer signal
pub enum WriterSignal {
    Produce,
    Rotate,
    Close,
}

/// Pre-processed write batch ready for IO operations
///
/// This structure contains all data pre-processed and ready for direct IO,
/// moving CPU-intensive work (JSON to Arrow conversion) out of the consume loop.
pub struct ProcessedBatch {
    /// Original entries for metadata
    pub entries: Vec<Entry>,
    /// Serialized bytes for WAL writing
    pub bytes_entries: Vec<Vec<u8>>,
    /// Arrow RecordBatch entries for Memtable writing
    pub batch_entries: Vec<Arc<entry::RecordBatchEntry>>,
    /// Total serialized WAL bytes for rotation check
    pub entries_wal_size: usize,
    /// Total Arrow size for rotation check
    pub entries_arrow_size: usize,
}

impl ProcessedBatch {
    /// Create an empty ProcessedBatch for control signals (Rotate, Close)
    pub fn empty() -> Self {
        Self {
            entries: Vec::new(),
            bytes_entries: Vec::new(),
            batch_entries: Vec::new(),
            entries_wal_size: 0,
            entries_arrow_size: 0,
        }
    }
}

/// Data of this node that is not in object storage yet.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PendingData {
    /// Memtables with rows, immutable ones and a running WAL replay included.
    pub memtables: usize,
    /// WAL files with rows on disk; a live writer without rows owns an empty one.
    pub wal_files: usize,
    pub parquet_files: usize,
    pub pack_files: usize,
}

impl PendingData {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

pub async fn init() -> errors::Result<()> {
    if !config::cluster::LOCAL_NODE.is_ingester() {
        return Ok(());
    }

    log::info!("Start ingester init");

    // replay wal files to create immutable
    let cfg = config::get_config();
    let wal_dir = PathBuf::from(&cfg.common.data_wal_dir).join(WAL_DIR_DEFAULT_PREFIX);
    create_dir_all(&wal_dir).context(OpenDirSnafu {
        path: wal_dir.clone(),
    })?;

    // must run before pack::init and wal replay: a lock-referenced .pack.tmp
    // is finished data, not an orphan
    wal::check_uncompleted_lock_files().await?;

    // clean orphan tmp pack files and rebuild the pack segment index
    pack::init().await?;

    // replay wal files
    let process_start = std::time::SystemTime::now();
    let replay = tokio::task::spawn(async move {
        // wal/files can hold millions of files, clean orphans in the background
        if let Err(e) = wal::clean_orphan_par_files(process_start).await {
            log::error!("Clean orphan par files error: {e}");
        }
        // Wal directory can have millions of files. Hence scanning must happen in async context to
        // avoid blocking ingestion path.
        log::info!("Scanning wal files from {wal_dir:?}");
        let wal_files = wal::wal_scan_files(&wal_dir, "wal")
            .await
            .unwrap_or_default();
        log::info!("Found {} wal files to replay", wal_files.len());
        if let Err(e) = wal::replay_wal_files(wal_dir, wal_files, process_start).await {
            log::error!("replay wal files error: {e}");
        }
        log::info!("Replay wal files done");
    });
    tokio::task::spawn(async move {
        if let Err(e) = replay.await {
            log::error!("replay wal files task failed: {e}");
        }
        WAL_REPLAY_DONE.store(true, Ordering::Release);
    });

    // start a job to flush memtable to immutable
    tokio::task::spawn(async move {
        loop {
            tokio::time::sleep(tokio::time::Duration::from_secs(
                config::get_config().limit.max_file_retention_time,
            ))
            .await;
            // check memtable ttl
            if let Err(e) = writer::check_ttl().await {
                log::error!("memtable check ttl error: {e}");
            }
        }
    });

    // start a job to flush memtable to immutable
    tokio::task::spawn(async move {
        if let Err(e) = run().await {
            log::error!("immutable persist error: {e}");
        }
    });

    log::info!("Ingesters init done");

    Ok(())
}

/// Whether this node's startup WAL replay has ended, with or without error: rows in a WAL file
/// not yet replayed are unsearchable until then. Always true on a node that is not an ingester.
pub fn wal_replay_done() -> bool {
    !config::cluster::LOCAL_NODE.is_ingester() || WAL_REPLAY_DONE.load(Ordering::Acquire)
}

async fn run() -> errors::Result<()> {
    // start persist worker
    let cfg = config::get_config();
    let (tx, rx) = mpsc::channel::<PathBuf>(cfg.limit.mem_dump_thread_num);
    let rx = Arc::new(Mutex::new(rx));
    for thread_id in 0..cfg.limit.mem_dump_thread_num {
        let rx = rx.clone();
        tokio::spawn(async move {
            loop {
                let ret = rx.lock().await.recv().await;
                match ret {
                    None => {
                        log::debug!("[INGESTER:MEM] Receiving memtable channel is closed");
                        break;
                    }
                    Some(path) => {
                        if let Err(e) = immutable::persist_table(thread_id, path).await {
                            log::error!("[INGESTER:MEM:{thread_id}] Error persist memtable: {e}");
                        }
                    }
                }
            }
        });
    }

    // start a job to dump immutable data to disk
    loop {
        if config::cluster::is_offline() {
            break;
        }
        tokio::time::sleep(tokio::time::Duration::from_secs(
            config::get_config().limit.mem_persist_interval,
        ))
        .await;
        // persist immutable data to disk
        if let Err(e) = immutable::persist(tx.clone()).await {
            log::error!("immutable persist error: {e}");
        }
        // shrink metadata cache
        WAL_PARQUET_METADATA.write().await.shrink_to_fit();
    }

    log::info!("[INGESTER:MEM] immutable persist is stopped");
    Ok(())
}

// check if the file is a wal file
// wal file format:
// files/{org}/{stype}/{stream}/{thread_id}/{year}/{month}/{day}/{hour}/{schema_key}/{file_name}
pub fn is_wal_file(file: &str) -> bool {
    let columns = file.split('/').collect::<Vec<_>>();
    !(columns.len() < 11
        // thread_id is impossible over 1000
        || columns[4].len() == 4
        // schema_key is 16 bytes, and not contains "="
        || columns[9].len() != 16
        || columns[9].contains("="))
}

/// Oldest timestamp of a stream's data on this node that is not uploaded yet, from metadata only.
/// Sources are read in data-flow order, so data moving between them during the probe is still seen.
pub async fn wal_min_ts(org_id: &str, stream_type: &str, stream_name: &str) -> Option<i64> {
    let parquet_dir = PathBuf::from(&config::get_config().common.data_wal_dir)
        .join("files")
        .join(org_id)
        .join(stream_type)
        .join(stream_name);
    [
        writer::memtable_min_ts(org_id, stream_type, stream_name).await,
        immutable::immutable_min_ts(org_id, stream_type, stream_name).await,
        wal::parquet_files_min_ts(parquet_dir).await,
        pack::pack_min_ts(org_id, stream_type, stream_name).await,
    ]
    .into_iter()
    .flatten()
    .min()
}

/// Counts what is not uploaded yet. Fails if a WAL directory cannot be read.
/// Sources are read in data-flow order, so data moving between them is still seen.
pub async fn pending_data() -> errors::Result<PendingData> {
    let wal_dir = PathBuf::from(&config::get_config().common.data_wal_dir);
    Ok(PendingData {
        memtables: usize::from(!wal_replay_done())
            + writer::writers_with_rows().await
            + immutable::IMMUTABLES.read().await.len(),
        wal_files: wal::count_wal_files_with_rows(wal_dir.join(WAL_DIR_DEFAULT_PREFIX)).await?,
        parquet_files: wal::list_files(wal_dir.join("files"), "parquet")
            .await?
            .len(),
        pack_files: wal::list_files(wal_dir.join(pack::PACK_DIR_PREFIX), pack::PACK_FILE_EXT)
            .await?
            .len(),
    })
}

/// Counts the files with rows that a remote pipeline destination does not have yet.
/// The saved send positions decide, since a sent file stays on disk until its writer rotates.
pub async fn pending_remote_files() -> errors::Result<usize> {
    let dir = PathBuf::from(&config::get_config().pipeline.remote_stream_wal_dir);
    wal::count_unsent_files(dir).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_wal_file_wal_file() {
        assert!(is_wal_file(
            "files/org/stype/stream/0/2025/03/24/00/2adf99cbc1277d5c/file.parquet"
        ));
        assert!(is_wal_file(
            "files/org/stype/stream/0/2025/03/24/00/2adf99cbc1277d5c/a=b/file.parquet"
        ));
    }

    #[test]
    fn test_is_wal_file_not_local_mode() {
        assert!(is_wal_file(
            "files/org/stype/stream/0/2025/03/24/00/2adf99cbc1277d5c/file.parquet"
        ));
        assert!(!is_wal_file(
            "files/org/stype/stream/2025/03/24/00/file.parquet"
        ));
        assert!(!is_wal_file(
            "files/org/stype/stream/2025/03/24/00/a=b/file.parquet"
        ));
    }
}
