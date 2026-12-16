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
    path::PathBuf,
    sync::{
        Arc, LazyLock as Lazy,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
};

use arrow_schema::Schema;
use chrono::{Duration, Utc};
use config::{
    MEM_TABLE_INDIVIDUAL_STREAMS, get_config,
    memory::{MemoryConsumer, memory_budget},
    meta::stream::StreamType,
    metrics,
    stats::MemorySize,
    utils::hash::key_sum64,
};
use hashbrown::HashSet;
use infra::runtime::WAL_RUNTIME;
use snafu::ResultExt;
use tokio::sync::{RwLock, RwLockWriteGuard, mpsc};
use wal::{Writer as WalWriter, build_file_path};

use crate::{
    ReadRecordBatchEntry, WriterSignal,
    entry::Entry,
    errors::*,
    immutable::{IMMUTABLES, Immutable},
    memtable::MemTable,
    rwmap::RwMap,
};

static WRITERS: Lazy<Vec<RwMap<WriterKey, Arc<Writer>>>> = Lazy::new(|| {
    let cfg = get_config();
    let writer_num = cfg.memory.memtable.bucket_num + MEM_TABLE_INDIVIDUAL_STREAMS.len();
    let mut writers = Vec::with_capacity(writer_num);
    for _ in 0..writer_num {
        writers.push(RwMap::default());
    }
    writers
});

pub struct Writer {
    idx: usize,
    key: WriterKey,
    wal: Arc<RwLock<WalWriter>>,
    memtable: Arc<RwLock<MemTable>>,
    next_seq: AtomicU64,
    created_at: AtomicI64,
    write_queue: Arc<mpsc::Sender<(WriterSignal, crate::ProcessedBatch, bool)>>,
}

// check total memtable size
pub fn check_memtable_size() -> Result<()> {
    let cur_mem = metrics::INGEST_MEMTABLE_ARROW_BYTES
        .with_label_values::<&str>(&[])
        .get();
    if cur_mem >= memory_budget().quota(MemoryConsumer::MemTable) as i64 {
        Err(Error::MemoryTableOverflowError {})
    } else {
        Ok(())
    }
}

// check disk space availability
// Threshold interpretation (similar to memory circuit breaker):
// - Values < 100: treated as percentage of disk used (e.g., 90 = trigger when 90% full)
// - Values >= 100: treated as absolute MB remaining (e.g., 500 = trigger when < 500MB free)
// Reads from atomic metrics updated every 60 seconds to avoid expensive syscalls
pub fn check_disk_circuit_breaker() -> Result<()> {
    let cfg = get_config();
    if !cfg.common.disk_circuit_breaker_enabled {
        return Ok(());
    }

    let threshold = cfg.common.disk_circuit_breaker_threshold;
    let total_space = metrics::NODE_DISK_TOTAL
        .with_label_values::<&str>(&[])
        .get() as u64;
    let used_space = metrics::NODE_DISK_USAGE
        .with_label_values::<&str>(&[])
        .get() as u64;

    let triggered = if threshold < 100 {
        // Percentage mode: trigger when disk usage exceeds threshold%
        // e.g., threshold=90 means trigger when disk is >90% full
        used_space > total_space / 100 * threshold as u64
    } else {
        // Absolute MB mode: trigger when free space is less than threshold MB
        let available_space = total_space.saturating_sub(used_space);
        available_space < (threshold as u64) * 1024 * 1024
    };

    if triggered {
        Err(Error::DiskCircuitBreakerError {})
    } else {
        Ok(())
    }
}

fn get_table_idx(thread_id: usize, org_id: &str, stream_name: &str) -> usize {
    if let Some(idx) = MEM_TABLE_INDIVIDUAL_STREAMS.get(stream_name) {
        *idx
    } else if get_config().common.feature_shared_memtable_enabled {
        // When shared memtable is enabled, hash by org_id and stream_name
        let hash_key = format!("{org_id}_{stream_name}");
        let hash_id = key_sum64(&hash_key);
        hash_id as usize % (WRITERS.len() - MEM_TABLE_INDIVIDUAL_STREAMS.len())
    } else {
        // Original behavior: hash by thread_id and stream_name
        let hash_key = format!("{thread_id}_{stream_name}");
        let hash_id = key_sum64(&hash_key);
        hash_id as usize % (WRITERS.len() - MEM_TABLE_INDIVIDUAL_STREAMS.len())
    }
}

fn stream_bucket_indices(org_id: &str, stream_name: &str) -> Vec<usize> {
    let cfg = get_config();
    if cfg.memory.memtable.bucket_num <= 1 {
        return vec![get_table_idx(0, org_id, stream_name)];
    }
    let mut indices = Vec::with_capacity(cfg.memory.memtable.bucket_num);
    for thread_id in 0..cfg.limit.http_worker_num {
        let idx = get_table_idx(thread_id, org_id, stream_name);
        if !indices.contains(&idx) {
            indices.push(idx);
        }
    }
    indices
}

async fn send_rotate_to_bucket(bucket: &RwMap<WriterKey, Arc<Writer>>) {
    // Drop the map read guard before awaiting `.send()` so channel backpressure cannot stall
    // WRITERS.
    let queues: Vec<_> = {
        let guard = bucket.read().await;
        guard
            .values()
            .map(|r| (r.idx, Arc::clone(&r.write_queue)))
            .collect()
    };
    for (idx, queue) in queues {
        if let Err(e) = queue
            .send((WriterSignal::Rotate, crate::ProcessedBatch::empty(), false))
            .await
        {
            log::error!("[INGESTER:MEM:{idx}] writer queue rotate error: {e}");
        }
    }
}

/// Get a writer for a given org_id and stream_type
pub async fn get_writer(
    thread_id: usize,
    org_id: &str,
    stream_type: &str,
    stream_name: &str,
) -> Arc<Writer> {
    let idx = get_table_idx(thread_id, org_id, stream_name);
    let key = WriterKey::new(idx, org_id, stream_type);
    let r = WRITERS[idx].read().await;
    let data = r.get(&key);
    let mut is_existing_writer_channel_closed = false;
    if let Some(w) = data {
        if !w.is_channel_closed() {
            return w.clone();
        }
        is_existing_writer_channel_closed = true;
    }
    drop(r);

    if is_existing_writer_channel_closed {
        log::warn!(
            "[INGESTER:MEM:{idx}] Writer channel closed for {org_id}/{stream_type}, removing from cache",
        );
        let mut w = WRITERS[idx].write().await;
        w.remove(&key);
        drop(w);
    }

    // slow path
    let start = std::time::Instant::now();
    let mut rw = WRITERS[idx].write().await;
    let w = rw
        .entry(key.clone())
        .or_insert_with(|| Writer::new(idx, key));
    if start.elapsed().as_millis() > 500 {
        log::warn!(
            "get_writer from write cache took: {} ms",
            start.elapsed().as_millis()
        );
    }
    w.clone()
}

pub async fn read_from_memtable(
    org_id: &str,
    stream_type: &str,
    stream_name: &str,
    time_range: Option<(i64, i64)>,
    partition_filters: &[(String, Vec<String>)],
) -> Result<(HashSet<u64>, Vec<ReadRecordBatchEntry>)> {
    let cfg = get_config();
    // fast past
    if cfg.memory.memtable.bucket_num <= 1 {
        let idx = get_table_idx(0, org_id, stream_name);
        let key = WriterKey::new(idx, org_id, stream_type);
        let w = WRITERS[idx].read().await;
        return match w.get(&key) {
            Some(r) => {
                let (id, batches) = r
                    .read(org_id, stream_name, time_range, partition_filters)
                    .await?;
                Ok((HashSet::from([id]), batches))
            }
            None => Ok((HashSet::new(), Vec::new())),
        };
    }

    // slow path
    let mut ids = HashSet::new();
    let mut batches = Vec::new();
    for idx in stream_bucket_indices(org_id, stream_name) {
        let key = WriterKey::new(idx, org_id, stream_type);
        let w = WRITERS[idx].read().await;
        if let Some(r) = w.get(&key)
            && let Ok((id, data)) = r
                .read(org_id, stream_name, time_range, partition_filters)
                .await
        {
            ids.insert(id);
            batches.extend(data);
        }
    }
    Ok((ids, batches))
}

/// Oldest timestamp held by the current memtables of a stream, across all its writer buckets.
pub(crate) async fn memtable_min_ts(
    org_id: &str,
    stream_type: &str,
    stream_name: &str,
) -> Option<i64> {
    let mut min_ts = None;
    for idx in stream_bucket_indices(org_id, stream_name) {
        let key = WriterKey::new(idx, org_id, stream_type);
        let w = WRITERS[idx].read().await;
        if let Some(r) = w.get(&key)
            && let Some(ts) = r.memtable.read().await.min_ts(org_id, stream_name)
        {
            min_ts = Some(min_ts.map_or(ts, |m: i64| m.min(ts)));
        }
    }
    min_ts
}

pub async fn check_ttl() -> Result<()> {
    for w in WRITERS.iter() {
        send_rotate_to_bucket(w).await;
    }
    Ok(())
}

/// Rotates every registered writer without closing its queue or removing it.
pub async fn rotate_all() -> Result<()> {
    for w in WRITERS.iter() {
        let w = w.read().await;
        for r in w.values() {
            r.rotate_locked(r.wal.write().await).await?;
        }
    }
    Ok(())
}

pub async fn flush_all() -> Result<()> {
    log::info!("[INGESTER:MEM] start flush all writers");
    for w in WRITERS.iter() {
        let mut w = w.write().await;
        let keys = w.keys().cloned().collect::<Vec<_>>();
        for key in keys {
            if let Some(r) = w.remove(&key) {
                r.flush().await?; // close writer
                metrics::INGEST_MEMTABLE_FILES
                    .with_label_values::<&str>(&[])
                    .dec();
            }
        }
    }
    log::info!("[INGESTER:MEM] flush all writers done");
    Ok(())
}

/// Max id of the writers' active memtables, comparable with `check_persist_done`.
pub async fn get_max_memtable_id() -> u64 {
    let mut max_id = 0;
    for w in WRITERS.iter() {
        let w = w.read().await;
        for r in w.values() {
            max_id = max_id.max(r.memtable.read().await.id());
        }
    }
    max_id
}

impl Writer {
    pub(crate) fn new(idx: usize, key: WriterKey) -> Arc<Writer> {
        let now = Utc::now().timestamp_micros();
        let cfg = get_config();
        let next_seq = AtomicU64::new(now as u64);
        let wal_id = next_seq.fetch_add(1, Ordering::SeqCst);
        let wal_dir = PathBuf::from(&cfg.common.data_wal_dir)
            .join("logs")
            .join(idx.to_string());
        log::info!(
            "[INGESTER:MEM:{idx}] create file: {}/{}/{}/{}.wal",
            wal_dir.display(),
            key.org_id,
            key.stream_type,
            wal_id
        );

        let (tx, rx) = mpsc::channel(cfg.limit.wal_write_queue_size);

        let writer = Self {
            idx,
            key: key.clone(),
            wal: Arc::new(RwLock::new(
                WalWriter::new(
                    build_file_path(wal_dir, &key.org_id, &key.stream_type, wal_id.to_string()),
                    cfg.limit.max_file_size_on_disk as u64,
                    cfg.limit.wal_write_buffer_size,
                    None,
                )
                .expect("wal file create error")
                .0,
            )),
            memtable: Arc::new(RwLock::new(MemTable::new())),
            next_seq,
            created_at: AtomicI64::new(now),
            write_queue: Arc::new(tx),
        };
        let writer = Arc::new(writer);
        let writer_clone = writer.clone();

        log::info!("[INGESTER:MEM:{idx}] writer queue start consuming");

        // Spawn consumer tasks on the shared WAL runtime, or use the default runtime
        if let Some(rt) = WAL_RUNTIME.as_ref() {
            rt.spawn(Self::consume_loop(writer, rx, idx));
        } else {
            tokio::spawn(Self::consume_loop(writer, rx, idx));
        }

        writer_clone
    }

    async fn consume_loop(
        writer: Arc<Writer>,
        mut rx: mpsc::Receiver<(WriterSignal, crate::ProcessedBatch, bool)>,
        idx: usize,
    ) {
        let mut total: usize = 0;
        loop {
            match rx.recv().await {
                None => break,
                Some((sign, batch, fsync)) => match sign {
                    WriterSignal::Close => break,
                    WriterSignal::Rotate => {
                        if let Err(e) = writer.rotate(0, 0).await {
                            log::error!("[INGESTER:MEM:{idx}] writer rotate error: {e}");
                        }
                    }
                    WriterSignal::Produce => {
                        if let Err(e) = writer.consume_processed(batch, fsync).await {
                            log::error!("[INGESTER:MEM:{idx}] writer consume batch error: {e}");
                        }
                    }
                },
            }
            total += 1;
            if total.is_multiple_of(1000) {
                log::info!(
                    "[INGESTER:MEM:{idx}] writer queue consuming, total: {}, in queue: {}",
                    total,
                    rx.len()
                );
            }
        }
        log::info!("[INGESTER:MEM:{idx}] writer queue closed");
    }

    pub fn get_key_str(&self) -> String {
        format!("{}/{}", self.key.org_id, self.key.stream_type)
    }

    pub fn idx(&self) -> usize {
        self.idx
    }

    pub fn is_channel_closed(&self) -> bool {
        self.write_queue.is_closed()
    }

    // check_ttl is used to check if the memtable has expired
    pub async fn write(&self, schema: Arc<Schema>, mut entry: Entry, fsync: bool) -> Result<()> {
        if entry.data.is_empty() {
            return Ok(());
        }

        entry.schema = Some(schema);
        self.write_batch(vec![entry], fsync).await
    }

    pub async fn write_batch(&self, entries: Vec<Entry>, fsync: bool) -> Result<()> {
        if entries.is_empty() {
            return Ok(());
        }

        // Pre-process data BEFORE sending to queue
        // This moves CPU-intensive work (JSON to Arrow conversion) out of the consume loop,
        // allowing consume to focus purely on IO operations
        let processed_batch = self.preprocess_batch(entries)?;

        let cfg = get_config();
        if self.key.stream_type.as_ref() == StreamType::Metadata.as_str()
            || !cfg.common.wal_write_queue_enabled
        {
            return self.consume_processed(processed_batch, fsync).await;
        }

        if cfg.common.wal_write_queue_full_reject {
            if let Err(e) =
                self.write_queue
                    .try_send((WriterSignal::Produce, processed_batch, fsync))
            {
                log::error!(
                    "[INGESTER:MEM:{}] write queue full, reject write: {}",
                    self.idx,
                    e
                );
                return Err(Error::WalError {
                    source: wal::Error::WriteQueueFull { idx: self.idx },
                });
            }
        } else {
            self.write_queue
                .send((WriterSignal::Produce, processed_batch, fsync))
                .await
                .context(TokioMpscSendEntriesSnafu)?;
        }

        Ok(())
    }

    /// [Self::write_batch] that skips the write queue and flushes the WAL to the OS before it
    /// returns (and fsyncs it when fsync is on), so the caller may treat the ack as durable
    /// against a process kill.
    pub async fn write_batch_synced(&self, entries: Vec<Entry>) -> Result<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let processed_batch = self.preprocess_batch(entries)?;
        self.consume_processed(processed_batch, true).await
    }

    fn preprocess_batch(&self, mut entries: Vec<Entry>) -> Result<crate::ProcessedBatch> {
        // data_size == 0 is treated as an empty entry downstream
        for entry in entries.iter_mut() {
            entry.normalize_data_size();
        }

        // Bulk convert to Arrow RecordBatch
        let batch_entries = entries
            .iter()
            .map(|entry| {
                entry.into_batch(self.key.stream_type.clone(), entry.schema.clone().unwrap())
            })
            .collect::<Result<Vec<_>>>()?;

        // Serialize entries to bytes for WAL writing, reusing the RecordBatch
        // in Arrow IPC format instead of serializing the data back to JSON
        let bytes_entries = entries
            .iter()
            .zip(batch_entries.iter())
            .map(|(entry, batch)| entry.into_bytes_arrow(&batch.data))
            .collect::<Result<Vec<_>>>()?;

        // Calculate total sizes for rotation check: the WAL grows by the
        // serialized bytes, the memtable by the Arrow in-memory size
        let entries_wal_size = bytes_entries.iter().map(Vec::len).sum();
        let entries_arrow_size = batch_entries
            .iter()
            .map(|entry| entry.data_arrow_size)
            .sum();

        // Move entries into ProcessedBatch
        // Clear the heavy data field after conversion to avoid memory duplication
        // The JSON data is already in bytes_entries and Arrow format in batch_entries
        for entry in entries.iter_mut() {
            let _ = std::mem::take(&mut entry.data);
            let _ = entry.batch.take();
        }

        Ok(crate::ProcessedBatch {
            entries,
            bytes_entries,
            batch_entries,
            entries_wal_size,
            entries_arrow_size,
        })
    }

    async fn consume_processed(&self, batch: crate::ProcessedBatch, fsync: bool) -> Result<()> {
        if batch.entries.is_empty() {
            return Ok(());
        }
        // Check rotation
        self.rotate(batch.entries_wal_size, batch.entries_arrow_size)
            .await?;

        // Write into WAL - pure IO, no CPU-intensive processing
        let start = std::time::Instant::now();
        let mut wal = self.wal.write().await;
        let wal_lock_time = start.elapsed().as_millis() as f64;
        metrics::INGEST_WAL_LOCK_TIME
            .with_label_values(&[&self.key.org_id])
            .observe(wal_lock_time);
        for entry in batch.bytes_entries {
            if entry.is_empty() {
                continue;
            }
            wal.write(&entry).context(WalSnafu)?;
            tokio::task::coop::consume_budget().await;
        }
        drop(wal);

        // Write into Memtable - pure IO, no CPU-intensive processing
        let start = std::time::Instant::now();
        let mut mem = self.memtable.write().await;
        let mem_lock_time = start.elapsed().as_millis() as f64;
        metrics::INGEST_MEMTABLE_LOCK_TIME
            .with_label_values(&[&self.key.org_id])
            .observe(mem_lock_time);
        for (entry, batch_entry) in batch.entries.into_iter().zip(batch.batch_entries) {
            if batch_entry.data.num_rows() == 0 {
                continue;
            }
            mem.write(entry.schema.clone().unwrap(), entry, batch_entry)?;
            tokio::task::coop::consume_budget().await;
        }
        drop(mem);

        // Check fsync
        if fsync {
            let mut wal = self.wal.write().await;
            wal.sync().context(WalSnafu)?;
            drop(wal);
        }

        Ok(())
    }

    // rotate is used to rotate the wal and memtable if the size exceeds the threshold
    async fn rotate(&self, entry_bytes_size: usize, entry_batch_size: usize) -> Result<()> {
        let wal_size = self.wal.read().await.size();
        if !self
            .should_rotate(wal_size, entry_bytes_size, entry_batch_size)
            .await
        {
            return Ok(());
        }

        // rotation wal
        let start = std::time::Instant::now();
        let wal = self.wal.write().await;
        let wal_lock_time = start.elapsed().as_millis() as f64;
        metrics::INGEST_WAL_LOCK_TIME
            .with_label_values(&[&self.key.org_id])
            .observe(wal_lock_time);
        // check again to avoid race condition
        if !self
            .should_rotate(wal.size(), entry_bytes_size, entry_batch_size)
            .await
        {
            return Ok(());
        }
        self.rotate_locked(wal).await
    }

    async fn rotate_locked(&self, mut wal: RwLockWriteGuard<'_, WalWriter>) -> Result<()> {
        let cfg = get_config();
        let wal_id = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let wal_dir = PathBuf::from(&cfg.common.data_wal_dir)
            .join("logs")
            .join(self.idx.to_string());
        log::info!(
            "[INGESTER:MEM] create file: {}/{}/{}/{}.wal",
            wal_dir.display(),
            self.key.org_id,
            self.key.stream_type,
            wal_id
        );
        let (new_wal, _header_size) = WalWriter::new(
            build_file_path(
                wal_dir,
                &self.key.org_id,
                &self.key.stream_type,
                wal_id.to_string(),
            ),
            cfg.limit.max_file_size_on_disk as u64,
            cfg.limit.wal_write_buffer_size,
            None,
        )
        .context(WalSnafu)?;
        wal.sync().context(WalSnafu)?; // sync wal before rotation
        let old_wal = std::mem::replace(&mut *wal, new_wal);
        drop(wal);

        self.freeze_memtable(old_wal.path().clone()).await;

        // update created_at
        self.created_at
            .store(Utc::now().timestamp_micros(), Ordering::Release);

        Ok(())
    }

    async fn freeze_memtable(&self, wal_path: PathBuf) {
        let path_str = wal_path.display().to_string();
        let start = std::time::Instant::now();
        let mut mem = self.memtable.write().await;
        let mem_lock_time = start.elapsed().as_millis() as f64;
        metrics::INGEST_MEMTABLE_LOCK_TIME
            .with_label_values(&[&self.key.org_id])
            .observe(mem_lock_time);
        let old_mem = std::mem::replace(&mut *mem, MemTable::new());
        let table = Arc::new(Immutable::new(self.idx, self.key.clone(), old_mem));
        log::info!("[INGESTER:MEM] start add to IMMUTABLES, file: {path_str}");
        // the memtable lock is held across the insert so no reader sees the rows in neither place
        IMMUTABLES.write().await.insert(wal_path, table);
        drop(mem);
        log::info!("[INGESTER:MEM] dones add to IMMUTABLES, file: {path_str}");
    }

    pub async fn flush(&self) -> Result<()> {
        // wait for all messages to be processed
        if let Err(e) = self
            .write_queue
            .send((WriterSignal::Close, crate::ProcessedBatch::empty(), true))
            .await
        {
            log::error!("[INGESTER:MEM:{}] close writer error: {}", self.idx, e);
        }
        self.write_queue.closed().await;
        log::info!("[INGESTER:MEM:{}] writer queue closed", self.idx);

        // rotation wal
        let mut wal = self.wal.write().await;
        wal.sync().context(WalSnafu)?;
        let path = wal.path().clone();
        drop(wal);

        self.freeze_memtable(path).await;
        Ok(())
    }

    pub async fn read(
        &self,
        org_id: &str,
        stream_name: &str,
        time_range: Option<(i64, i64)>,
        partition_filters: &[(String, Vec<String>)],
    ) -> Result<(u64, Vec<ReadRecordBatchEntry>)> {
        let memtable = self.memtable.read().await;
        memtable.read(org_id, stream_name, time_range, partition_filters)
    }

    /// Check if the wal file or memtable is over its threshold, or the wal file is too old.
    ///
    /// `rotate()` calls this twice - before and after taking the wal write lock - and both
    /// calls must check the same thresholds, otherwise memtable-triggered rotations would
    /// be dropped by the re-check.
    async fn should_rotate(
        &self,
        wal_size: (usize, usize),
        entry_bytes_size: usize,
        entry_batch_size: usize,
    ) -> bool {
        self.check_wal_threshold(wal_size, entry_bytes_size)
            || self.check_mem_threshold(self.memtable.read().await.size(), entry_batch_size)
    }

    /// Check if the wal file size is over the threshold or the file is too old
    fn check_wal_threshold(&self, written_size: (usize, usize), data_size: usize) -> bool {
        let cfg = get_config();
        let (compressed_size, uncompressed_size) = written_size;
        compressed_size > wal::FILE_TYPE_IDENTIFIER_LEN
            && (compressed_size + data_size > cfg.limit.max_file_size_on_disk
                || uncompressed_size + data_size > cfg.limit.max_file_size_on_disk
                || self.created_at.load(Ordering::Relaxed)
                    + Duration::try_seconds(cfg.limit.max_file_retention_time as i64)
                        .unwrap()
                        .num_microseconds()
                        .unwrap()
                    <= Utc::now().timestamp_micros())
    }

    /// Check if the memtable size is over the threshold
    fn check_mem_threshold(&self, written_size: (usize, usize), data_size: usize) -> bool {
        let cfg = get_config();
        let (json_size, arrow_size) = written_size;
        json_size > 0
            && (json_size + data_size > cfg.limit.max_file_size_in_memory
                || arrow_size + data_size > cfg.limit.max_file_size_in_memory)
    }
}

#[derive(Debug, Clone, Hash, Eq, PartialEq)]
pub(crate) struct WriterKey {
    pub(crate) org_id: Arc<str>,
    pub(crate) stream_type: Arc<str>,
}

impl WriterKey {
    pub(crate) fn new<T>(bucket_idx: usize, org_id: T, stream_type: T) -> Self
    where
        T: AsRef<str>,
    {
        let org_id = if get_config().common.feature_shared_memtable_enabled {
            Arc::from(format!("shared_org_{bucket_idx}"))
        } else {
            Arc::from(org_id.as_ref())
        };
        Self {
            org_id,
            stream_type: Arc::from(stream_type.as_ref()),
        }
    }

    pub(crate) fn new_replay(org_id: &str, stream_type: &str) -> Self {
        Self {
            org_id: Arc::from(org_id),
            stream_type: Arc::from(stream_type),
        }
    }
}

impl MemorySize for WriterKey {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<WriterKey>() + self.org_id.len() + self.stream_type.len()
    }
}

#[cfg(test)]
mod tests {
    use arrow::{array::Int64Array, record_batch::RecordBatch};
    use arrow_schema::{DataType, Field};

    use super::*;

    #[test]
    fn test_writer_key_new_replay_sets_fields() {
        let key = WriterKey::new_replay("myorg", "logs");
        assert_eq!(key.org_id.as_ref(), "myorg");
        assert_eq!(key.stream_type.as_ref(), "logs");
    }

    #[test]
    fn test_writer_key_mem_size_at_least_struct_size() {
        let key = WriterKey::new_replay("org", "metrics");
        assert!(key.mem_size() >= std::mem::size_of::<WriterKey>());
    }

    #[test]
    fn test_writer_key_mem_size_includes_string_lengths() {
        let key = WriterKey::new_replay("abc", "xyz");
        let min_expected = std::mem::size_of::<WriterKey>() + "abc".len() + "xyz".len();
        assert_eq!(key.mem_size(), min_expected);
    }

    #[tokio::test]
    async fn test_rotate_publishes_immutable_before_new_memtable() {
        let writer = Writer::new(0, WriterKey::new_replay("rotate_gap_org", "logs"));
        let old_id = writer.memtable.read().await.id();
        let old_wal = writer.wal.read().await.path().clone();

        let immutables = IMMUTABLES.read().await;
        let w = writer.clone();
        let rotation = tokio::spawn(async move { w.rotate_locked(w.wal.write().await).await });
        loop {
            tokio::task::yield_now().await;
            assert!(!rotation.is_finished(), "rotation ended before the insert");
            match writer.memtable.try_read() {
                Ok(mem) if mem.id() == old_id => continue,
                Ok(_) => panic!("new memtable is readable while the old one is in neither place"),
                Err(_) => break,
            }
        }
        assert!(!immutables.contains_key(&old_wal));
        drop(immutables);
        rotation.await.unwrap().unwrap();

        assert_ne!(writer.memtable.read().await.id(), old_id);
        assert!(IMMUTABLES.write().await.swap_remove(&old_wal).is_some());
        let new_wal = writer.wal.read().await.path().clone();
        let _ = std::fs::remove_file(old_wal);
        let _ = std::fs::remove_file(new_wal);
    }

    async fn write_ts(writer: &Writer, org_id: &str, stream: &str, ts: Vec<i64>) {
        let schema = Arc::new(Schema::new(vec![Field::new(
            config::TIMESTAMP_COL_NAME,
            DataType::Int64,
            false,
        )]));
        let batch =
            RecordBatch::try_new(schema.clone(), vec![Arc::new(Int64Array::from(ts))]).unwrap();
        let batch = crate::entry::RecordBatchEntry::new("metrics".into(), batch, 10, 10);
        let entry = Entry {
            org_id: org_id.into(),
            stream: stream.into(),
            schema_key: "hash_a".into(),
            partition_key: "2026/10/15/00".into(),
            ..Entry::new()
        };
        writer
            .memtable
            .write()
            .await
            .write(schema, entry, batch)
            .unwrap();
    }

    #[tokio::test]
    async fn test_wal_min_ts_covers_memtable_and_immutable() {
        let (org, stream) = ("wal_min_ts_org", "wal_min_ts_stream");
        assert_eq!(crate::wal_min_ts(org, "metrics", stream).await, None);

        let writer = get_writer(0, org, "metrics", stream).await;
        write_ts(&writer, org, stream, vec![900, 400]).await;
        assert_eq!(memtable_min_ts(org, "metrics", stream).await, Some(400));
        assert_eq!(memtable_min_ts(org, "metrics", "other").await, None);

        let old_wal = writer.wal.read().await.path().clone();
        writer
            .rotate_locked(writer.wal.write().await)
            .await
            .unwrap();
        assert_eq!(memtable_min_ts(org, "metrics", stream).await, None);
        assert_eq!(crate::wal_min_ts(org, "metrics", stream).await, Some(400));

        write_ts(&writer, org, stream, vec![500, 200]).await;
        assert_eq!(crate::wal_min_ts(org, "metrics", stream).await, Some(200));
        assert_eq!(crate::wal_min_ts(org, "logs", stream).await, None);

        assert!(IMMUTABLES.write().await.swap_remove(&old_wal).is_some());
        assert_eq!(crate::wal_min_ts(org, "metrics", stream).await, Some(200));
        WRITERS[writer.idx].write().await.remove(&writer.key);
        let new_wal = writer.wal.read().await.path().clone();
        let _ = std::fs::remove_file(old_wal);
        let _ = std::fs::remove_file(new_wal);
    }

    #[tokio::test]
    async fn test_check_ttl_drops_writers_lock_before_send_backpressure() {
        let dir = tempfile::tempdir().unwrap();
        let wal_path = dir.path().join("ttl_backpressure.wal");
        let (wal_writer, _) = WalWriter::new(wal_path.as_path(), 0, 4096, None).unwrap();
        let (tx, mut rx) = mpsc::channel(1);
        tx.try_send((WriterSignal::Produce, crate::ProcessedBatch::empty(), false))
            .unwrap();

        let key = WriterKey::new_replay("ttl_lock_org", "logs");
        let writer = Arc::new(Writer {
            idx: 0,
            key: key.clone(),
            wal: Arc::new(RwLock::new(wal_writer)),
            memtable: Arc::new(RwLock::new(MemTable::new())),
            next_seq: AtomicU64::new(1),
            created_at: AtomicI64::new(0),
            write_queue: Arc::new(tx),
        });

        let bucket = Arc::new(RwMap::default());
        bucket.write().await.insert(key, Arc::clone(&writer));

        let bucket_for_task = Arc::clone(&bucket);
        let rotate_task = tokio::spawn(async move {
            send_rotate_to_bucket(&bucket_for_task).await;
        });

        for _ in 0..1000 {
            if Arc::strong_count(&writer.write_queue) >= 2 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(
            Arc::strong_count(&writer.write_queue) >= 2,
            "send_rotate_to_bucket did not clone sender"
        );
        assert!(
            !rotate_task.is_finished(),
            "send_rotate_to_bucket should be blocked on full channel"
        );
        assert!(
            bucket.try_write().is_ok(),
            "WRITERS bucket read lock must be released before awaiting send()"
        );

        let (first_sig, ..) = rx.recv().await.unwrap();
        assert!(matches!(first_sig, WriterSignal::Produce));
        let (second_sig, ..) = rx.recv().await.unwrap();
        assert!(matches!(second_sig, WriterSignal::Rotate));
        rotate_task.await.unwrap();
    }
}
