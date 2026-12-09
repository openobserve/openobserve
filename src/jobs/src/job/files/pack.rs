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

//! Pack mover: uploads wal pack segments (see `ingester::pack`) to object
//! storage. Counterpart of the legacy mover in `parquet.rs`, but sourced from
//! the in-memory segment index instead of directory scans. A single segment
//! is uploaded as-is (already a complete parquet file), multiple segments are
//! merged in memory; consumed packs are deleted.

use std::{collections::BTreeMap, sync::Arc};

use arrow_schema::Schema;
use bytes::Bytes;
use chrono::Duration;
use config::{
    FileFormat, cluster, get_config,
    meta::stream::{FileMeta, StreamType},
    metrics,
    utils::{parquet::generate_filename_with_time_range, time::now_micros},
};
use datafusion::{
    arrow::{array::new_null_array, compute::cast, record_batch::RecordBatch},
    datasource::{MemTable, TableProvider},
};
use db;
use hashbrown::HashSet;
use infra::{
    schema::{
        get_stream_setting_bloom_filter_fields, get_stream_setting_fts_fields,
        get_stream_setting_index_fields,
    },
    storage,
};
use ingester::{PackSegment, PendingStreamStats};
use schema::generate_schema_for_defined_schema_fields;
use search::merge::{self, MergeMode, MergeOutput, MergedFile};
use tantivy_utils::index_builder::{TantivyIndexOptions, create_tantivy_index};
use tokio::sync::{Mutex, RwLock};
#[cfg(feature = "enterprise")]
use {
    datafusion::parquet::arrow::{ProjectionMask, arrow_reader::ParquetRecordBatchReaderBuilder},
    openobserve_core::service_identity::signals::ingest::{self as ingest_counts, FileCounts},
};

static PROCESSING_STREAMS: std::sync::LazyLock<RwLock<HashSet<String>>> =
    std::sync::LazyLock::new(|| RwLock::new(HashSet::new()));

/// Called with a merged chunk's segment that does not decode, and its error.
type DecodeFailure<'a> = &'a (dyn Fn(&PackSegment, &anyhow::Error) + Sync);
/// Each segment's schema, then all their batches.
type Decoded = (
    Vec<Arc<Schema>>,
    Vec<datafusion::arrow::record_batch::RecordBatch>,
);

pub async fn run() -> Result<(), anyhow::Error> {
    let cfg = get_config();
    let (tx, rx) = tokio::sync::mpsc::channel::<PendingStreamStats>(1);
    let rx = Arc::new(Mutex::new(rx));
    for thread_id in 0..cfg.limit.file_move_thread_num {
        let rx = rx.clone();
        tokio::spawn(async move {
            loop {
                let ret = rx.lock().await.recv().await;
                match ret {
                    None => {
                        log::debug!("[INGESTER:PACK:JOB] receiving streams channel is closed");
                        break;
                    }
                    Some(ps) => {
                        let stream_key =
                            format!("{}/{}/{}", ps.org_id, ps.stream_type, ps.stream_name);
                        if let Err(e) = move_stream_segments(thread_id, ps).await {
                            log::error!(
                                "[INGESTER:PACK:JOB:{thread_id}] error moving stream {stream_key}: {e}"
                            );
                        }
                        PROCESSING_STREAMS.write().await.remove(&stream_key);
                    }
                }
            }
        });
    }

    #[cfg(feature = "enterprise")]
    let mut drain_backoff_ms = 50u64; // Start with 50ms backoff
    loop {
        #[cfg(feature = "enterprise")]
        let is_draining = o2_enterprise::enterprise::drain::is_draining();
        #[cfg(not(feature = "enterprise"))]
        let is_draining = false;

        if !is_draining {
            // Normal operation: sleep between snapshots
            if cluster::is_offline() {
                break;
            }
            tokio::time::sleep(tokio::time::Duration::from_secs(
                get_config().limit.file_push_interval,
            ))
            .await;
        } else {
            log::info!("[INGESTER:PACK:JOB] Draining mode active, processing segments immediately");
        }

        // check if db is available, skip this iteration to avoid generating
        // orphaned files in object store when db is down
        if let Err(e) = infra::file_list::health_check().await {
            log::error!(
                "[INGESTER:PACK:JOB] DB health check failed, skip uploading to avoid orphaned files in object store: {e}"
            );
            continue;
        }

        let pending = ingester::get_pending_stream_stats().await;
        let cfg = get_config();
        for ps in pending.into_iter() {
            // when draining, flush everything regardless of the thresholds
            if !is_draining && !should_flush(&ps, &cfg) {
                continue;
            }
            let stream_key = format!("{}/{}/{}", ps.org_id, ps.stream_type, ps.stream_name);
            {
                let mut w = PROCESSING_STREAMS.write().await;
                if w.contains(&stream_key) {
                    continue;
                }
                w.insert(stream_key);
            }
            if let Err(e) = tx.send(ps).await {
                log::error!("[INGESTER:PACK:JOB] error sending stream to move: {e}");
            }
        }

        #[cfg(feature = "enterprise")]
        if is_draining {
            // If draining and no more segments to process, we can exit
            let (pending_streams, _) = ingester::get_segment_index_stats().await;
            let processing_count = PROCESSING_STREAMS.read().await.len();
            if pending_streams == 0 && processing_count == 0 {
                log::info!(
                    "[INGESTER:PACK:JOB] Draining complete, all pack segments uploaded to S3"
                );
                break;
            }
            // Backoff to avoid tight loop while draining
            tokio::time::sleep(tokio::time::Duration::from_millis(drain_backoff_ms)).await;
            // Exponential backoff up to 1 second
            drain_backoff_ms = (drain_backoff_ms * 2).min(1000);
        }
    }
    log::info!("[INGESTER:PACK:JOB] job::files::pack is stopped");
    Ok(())
}

/// Flush when pending segments are big enough or the oldest exceeded the
/// retention time (same thresholds as the legacy mover).
fn should_flush(ps: &PendingStreamStats, cfg: &config::Config) -> bool {
    let max_file_size = std::cmp::min(
        cfg.limit.max_file_size_on_disk as i64,
        cfg.compact.max_file_size as i64,
    );
    if ps.total_original_size >= max_file_size || ps.total_compressed_size >= max_file_size {
        return true;
    }
    let expired_at = now_micros()
        - Duration::try_seconds(cfg.limit.max_file_retention_time as i64)
            .unwrap()
            .num_microseconds()
            .unwrap();
    ps.oldest_registered_at <= expired_at
}

async fn move_stream_segments(
    thread_id: usize,
    ps: PendingStreamStats,
) -> Result<(), anyhow::Error> {
    let cfg = get_config();
    let org_id = ps.org_id.clone();
    let stream_type = StreamType::from(ps.stream_type.as_str());
    let stream_name = ps.stream_name.clone();

    // fetch the segments here instead of carrying them in the snapshot, so
    // the snapshot stays cheap and the list is fresh at upload time
    let segments =
        ingester::get_stream_segments(&ps.org_id, &ps.stream_type, &ps.stream_name).await;
    if segments.is_empty() {
        return Ok(());
    }

    // check if we are allowed to ingest or just delete the segments
    if db::compact::retention::is_deleting_stream(&org_id, stream_type, &stream_name, None) {
        log::warn!(
            "[INGESTER:PACK:JOB:{thread_id}] the stream [{org_id}/{stream_type}/{stream_name}] is deleting, drop {} segments",
            segments.len()
        );
        consume_segments(&org_id, stream_type, &stream_name, &segments).await?;
        return Ok(());
    }

    // get latest schema
    let latest_schema = Arc::new(infra::schema::get(&org_id, &stream_name, stream_type).await?);

    // check stream is existing
    if latest_schema.fields().is_empty() {
        log::warn!(
            "[INGESTER:PACK:JOB:{thread_id}] the stream [{org_id}/{stream_type}/{stream_name}] was deleted, drop {} segments",
            segments.len()
        );
        consume_segments(&org_id, stream_type, &stream_name, &segments).await?;
        return Ok(());
    }

    // check data retention
    let stream_settings = infra::schema::unwrap_stream_settings(&latest_schema);
    let stream_data_retention_days = db::organization::stream_retention_days(
        &org_id,
        stream_type,
        &stream_name,
        stream_settings.as_ref().map_or(0, |s| s.data_retention),
    )
    .await?;
    let mut segments = segments;
    if stream_data_retention_days > 0 {
        let date =
            config::utils::time::now() - Duration::try_days(stream_data_retention_days).unwrap();
        let retention_end = date.format("%Y/%m/%d").to_string();
        let (expired, retained): (Vec<_>, Vec<_>) = segments
            .into_iter()
            .partition(|s| s.meta.partition_key.as_str() < retention_end.as_str());
        if !expired.is_empty() {
            log::warn!(
                "[INGESTER:PACK:JOB:{thread_id}] the stream [{org_id}/{stream_type}/{stream_name}] has {} segments exceeding the data retention, drop them",
                expired.len()
            );
            consume_segments(&org_id, stream_type, &stream_name, &expired).await?;
        }
        segments = retained;
    }
    if segments.is_empty() {
        return Ok(());
    }

    let num_uds_fields = stream_settings
        .as_ref()
        .map(|s| s.defined_schema_fields.len())
        .unwrap_or(0);
    let stream_fields_num = if num_uds_fields > 0 {
        num_uds_fields
    } else {
        latest_schema.fields().len()
    };
    let max_file_size = std::cmp::min(
        cfg.limit.max_file_size_on_disk as i64,
        cfg.compact.max_file_size as i64,
    );

    // group by partition path, same granularity as the legacy per-prefix grouping
    let mut groups: BTreeMap<String, Vec<PackSegment>> = BTreeMap::new();
    for seg in segments {
        groups
            .entry(seg.meta.partition_key.clone())
            .or_default()
            .push(seg);
    }

    let one_per_chunk = cfg.limit.file_move_fields_limit > 0
        && stream_fields_num >= cfg.limit.file_move_fields_limit;
    #[cfg(feature = "enterprise")]
    let alone = |seg: &PackSegment| ingest_counts::counting_waits(&count_key(seg));
    #[cfg(not(feature = "enterprise"))]
    let alone = |_: &PackSegment| false;
    for (_partition_key, mut group) in groups {
        group.sort_by_key(|s| s.meta.min_ts);
        // upload in chunks bounded by the max file size, like the legacy merge
        let mut remaining = group.as_slice();
        while !remaining.is_empty() {
            let chunk_len = next_chunk_len(remaining, max_file_size, one_per_chunk, alone);
            let (chunk, rest) = remaining.split_at(chunk_len);
            remaining = rest;

            let total_records: i64 = chunk.iter().map(|s| s.meta.records).sum();
            if total_records == 0 {
                log::warn!(
                    "[INGESTER:PACK:JOB:{thread_id}] skip empty chunk for stream [{org_id}/{stream_type}/{stream_name}]"
                );
                consume_segments(&org_id, stream_type, &stream_name, chunk).await?;
                continue;
            }

            #[cfg(feature = "enterprise")]
            let counts =
                ingest_counts::for_merge(&org_id, stream_type, &stream_name, &latest_schema);
            let Some((account, new_file_key, new_file_meta)) = upload_chunk(
                thread_id,
                (&org_id, stream_type, &stream_name),
                latest_schema.clone(),
                &stream_settings,
                chunk,
                #[cfg(feature = "enterprise")]
                counts.as_ref(),
            )
            .await?
            else {
                // Counting failed within its retry budget: this segment waits, the others go up.
                continue;
            };

            // write file list to storage
            let new_file_min_ts = new_file_meta.min_ts;
            db::file_list::set(&account, &new_file_key, Some(new_file_meta), false).await?;
            #[cfg(feature = "enterprise")]
            if let Some(counts) = counts {
                counts.commit();
            }

            // trigger an incremental merge of the current hour once enough
            // files have piled up
            compaction::incremental::incr_pending_file(
                &org_id,
                stream_type,
                &stream_name,
                new_file_min_ts,
            )
            .await;

            // remove the segments from the index, delete fully consumed packs
            consume_segments(&org_id, stream_type, &stream_name, chunk).await?;

            // metrics
            for seg in chunk.iter() {
                metrics::INGEST_WAL_READ_BYTES
                    .with_label_values(&[org_id.as_str(), stream_type.as_str()])
                    .inc_by(seg.meta.length);
            }
        }
    }

    Ok(())
}

/// Segments the next chunk takes, up to the max file size. A segment still retrying its count goes
/// alone, so the multi-segment decode never meets it and its budget never blocks its neighbours.
fn next_chunk_len(
    remaining: &[PackSegment],
    max_file_size: i64,
    one_per_chunk: bool,
    alone: impl Fn(&PackSegment) -> bool,
) -> usize {
    let (mut len, mut original_size, mut compressed_size) = (0, 0, 0);
    for seg in remaining {
        let waits = alone(seg);
        if len > 0
            && (waits
                || one_per_chunk
                || original_size + seg.meta.original_size > max_file_size
                || compressed_size + seg.meta.length as i64 > max_file_size)
        {
            break;
        }
        len += 1;
        original_size += seg.meta.original_size;
        compressed_size += seg.meta.length as i64;
        if waits {
            break;
        }
    }
    len
}

/// Upload one chunk of segments as a single object storage file.
async fn upload_chunk(
    thread_id: usize,
    (org_id, stream_type, stream_name): (&str, StreamType, &str),
    latest_schema: Arc<Schema>,
    stream_settings: &Option<config::meta::stream::StreamSettings>,
    chunk: &[PackSegment],
    #[cfg(feature = "enterprise")] counts: Option<&FileCounts>,
) -> Result<Option<(String, String, FileMeta)>, anyhow::Error> {
    let cfg = get_config();
    let start = std::time::Instant::now();

    let min_ts = chunk.iter().map(|s| s.meta.min_ts).min().unwrap();
    let max_ts = chunk.iter().map(|s| s.meta.max_ts).max().unwrap();
    let total_records: i64 = chunk.iter().map(|s| s.meta.records).sum();
    let total_original_size: i64 = chunk.iter().map(|s| s.meta.original_size).sum();

    let bloom_filter_fields = get_stream_setting_bloom_filter_fields(stream_settings);
    let full_text_search_fields = get_stream_setting_fts_fields(stream_settings);
    let index_fields = get_stream_setting_index_fields(stream_settings, stream_type);
    let (defined_schema_fields, need_original, index_original_data, index_all_values) =
        match stream_settings {
            Some(s) => (
                s.defined_schema_fields.clone(),
                s.store_original_data,
                s.index_original_data,
                s.index_all_values,
            ),
            None => (Vec::new(), false, false, false),
        };
    let index_schema = if !defined_schema_fields.is_empty() {
        let schema_cache = infra::schema::SchemaCache::new(latest_schema.as_ref().clone());
        generate_schema_for_defined_schema_fields(
            stream_type,
            &schema_cache,
            &defined_schema_fields,
            need_original,
            index_original_data,
            index_all_values,
        )
        .schema()
        .clone()
    } else {
        latest_schema.clone()
    };

    // read all segment bytes
    let mut bufs = Vec::with_capacity(chunk.len());
    for seg in chunk.iter() {
        let data =
            ingester::read_segment(seg.pack_path.as_path(), seg.meta.offset, seg.meta.length)
                .await?;
        bufs.push(data);
    }

    // Segments are persisted in arrival order. A hash-sorted layout must be
    // produced by the merge, so it never takes the as-is fast path.
    let mode = MergeMode::for_ingester(stream_type, stream_name, &latest_schema);
    let single_segment_as_is = chunk.len() == 1 && mode.metrics_file_layout().is_none();
    let (merged_file, file_format) = if single_segment_as_is {
        // fast path: upload the parquet bytes as-is, no decode/re-encode
        let data = bufs.pop().unwrap();
        #[cfg(feature = "enterprise")]
        if let Some(counts) = counts
            && !count_segment(thread_id, counts, &chunk[0], &data)
        {
            return Ok(None);
        }
        let file_meta = FileMeta {
            min_ts,
            max_ts,
            records: total_records,
            original_size: total_original_size,
            compressed_size: data.len() as i64,
            ..Default::default()
        };
        (
            MergedFile::Standard {
                data,
                meta: file_meta,
            },
            FileFormat::Parquet,
        )
    } else {
        // merge multiple segments in memory
        #[cfg(feature = "enterprise")]
        let stuck = counts.filter(|_| mode.metrics_file_layout().is_some());
        #[cfg(feature = "enterprise")]
        let wait =
            |seg: &PackSegment, e: &anyhow::Error| note_decode_failure(thread_id, stuck, seg, e);
        #[cfg(feature = "enterprise")]
        let on_failure = counts.map(|_| &wait as DecodeFailure<'_>);
        #[cfg(not(feature = "enterprise"))]
        let on_failure = None;
        let Some((segment_schemas, raw_batches)) = decode_segments(chunk, bufs, on_failure).await?
        else {
            return Ok(None);
        };
        #[cfg(feature = "enterprise")]
        if let Some(counts) = counts {
            raw_batches.iter().for_each(|batch| counts.observe(batch));
        }
        let union_schema = build_union_schema(&segment_schemas);

        // align every batch to the union schema: segments can differ in
        // fields and field order (schema evolution), and the union plan
        // rejects inputs whose schemas are not identical
        let mut batches = Vec::with_capacity(raw_batches.len());
        for batch in raw_batches {
            batches.push(adapt_batch_to_schema(&batch, &union_schema)?);
        }
        let tables: Vec<Arc<dyn TableProvider>> =
            vec![Arc::new(MemTable::try_new(union_schema.clone(), vec![batches])?) as _];

        let new_file_meta = FileMeta {
            min_ts,
            max_ts,
            records: total_records,
            original_size: total_original_size,
            ..Default::default()
        };
        let merge_result = merge::merge_parquet_files(
            union_schema,
            tables,
            &bloom_filter_fields,
            new_file_meta,
            &mode,
            MergeOutput::for_ingester(stream_type),
        )
        .await?;
        // the ingester always merges into exactly one file
        merge_result.into_single()?
    };

    let new_file_key = merged_file.mark_file_key(&super::generate_ingester_storage_file_key(
        org_id,
        stream_type,
        stream_name,
        &format!(
            "0/{}/{}",
            chunk[0].meta.partition_key,
            generate_filename_with_time_range(min_ts, max_ts, 0)
        ),
        file_format,
    ));
    let (data, mut new_file_meta) = merged_file.into_buffered()?;
    let buf = Bytes::from(data);

    if new_file_meta.compressed_size == 0 {
        return Err(anyhow::anyhow!(
            "upload_chunk error: compressed_size is 0 for stream [{org_id}/{stream_type}/{stream_name}]"
        ));
    }

    log::info!(
        "[INGESTER:PACK:JOB:{thread_id}] uploading {} segments into a new file: {new_file_key}, original_size: {}, compressed_size: {}, took: {} ms",
        chunk.len(),
        new_file_meta.original_size,
        new_file_meta.compressed_size,
        start.elapsed().as_millis(),
    );

    // upload file
    if cfg.cache_latest_files.enabled
        && cfg.cache_latest_files.cache_parquet
        && cfg.cache_latest_files.download_from_node
    {
        infra::cache::file_data::disk::set(&new_file_key, buf.clone()).await?;
    }
    let account = storage::get_account(org_id, &new_file_key).unwrap_or_default();
    storage::put(&account, &new_file_key, buf.clone()).await?;

    // Enterprise: extract service metadata during data processing
    #[cfg(feature = "enterprise")]
    super::parquet::queue_service_streams_if_needed(
        org_id,
        stream_type,
        stream_name,
        file_format,
        &new_file_key,
        &buf,
    )
    .await;

    // generate the inverted index if enabled and supported by the stream type
    if cfg.search.inverted_index_enabled && stream_type.support_index() {
        let index_schema_fields = index_schema
            .fields()
            .iter()
            .map(|f| f.name())
            .collect::<HashSet<_>>();
        let need_index = full_text_search_fields
            .iter()
            .chain(index_fields.iter())
            .any(|f| index_schema_fields.contains(f));
        if need_index {
            let index_size = create_tantivy_index(
                TantivyIndexOptions {
                    caller: "INGESTER:PACK",
                    org_id,
                    data_file_name: &new_file_key,
                    storage_tier: storage::StorageTier::Default,
                },
                &full_text_search_fields,
                &index_fields,
                index_schema.clone(),
                buf,
            )
            .await
            .map_err(|e| anyhow::anyhow!("generate_tantivy_index_on_ingester error: {e}"))?;
            new_file_meta.index_size = index_size as i64;
        }
    }

    Ok(Some((account, new_file_key, new_file_meta)))
}

/// Decodes a merged chunk's segments. With `on_failure` (a counted stream), an undecodable
/// segment is noted so later passes take it alone, and the chunk waits (`None`); else it errors.
async fn decode_segments(
    chunk: &[PackSegment],
    bufs: Vec<Vec<u8>>,
    on_failure: Option<DecodeFailure<'_>>,
) -> Result<Option<Decoded>, anyhow::Error> {
    let mut segment_schemas = Vec::with_capacity(bufs.len());
    let mut raw_batches = Vec::new();
    for (seg, data) in chunk.iter().zip(bufs) {
        match config::utils::parquet::read_recordbatch_from_bytes(
            FileFormat::Parquet,
            Bytes::from(data),
        )
        .await
        {
            Ok((schema, batches)) => {
                segment_schemas.push(schema);
                raw_batches.extend(batches);
            }
            Err(e) => {
                let Some(note) = on_failure else {
                    return Err(e);
                };
                note(seg, &e);
                return Ok(None);
            }
        }
    }
    Ok(Some((segment_schemas, raw_batches)))
}

/// An undecodable segment waits alone in the WAL so the stream's other segments go on. With
/// `stuck` (no as-is upload: hash-sorted) its counts are discarded once past the retry budget.
#[cfg(feature = "enterprise")]
fn note_decode_failure(
    thread_id: usize,
    stuck: Option<&FileCounts>,
    segment: &PackSegment,
    e: &anyhow::Error,
) {
    let key = count_key(segment);
    let failing = ingest_counts::count_failed(&key);
    if stuck.is_some_and(|counts| counts.discard_once_past_budget(&key, retry_budget())) {
        log::error!(
            "[INGESTER:PACK:JOB:{thread_id}] segment {key} does not decode past its retry budget; its counts are discarded and it stays alone in the WAL: {e}"
        );
        return;
    }
    let msg = format!(
        "[INGESTER:PACK:JOB:{thread_id}] segment {key} does not decode; it waits alone and the stream's other segments go on: {e}"
    );
    if failing == 0 {
        log::warn!("{msg}");
    } else {
        log::debug!("{msg}");
    }
}

/// Counts a segment uploaded as-is; `false` leaves it for a later pass. Failures retry for one
/// WAL retention, then it goes up with its counts discarded, so it cannot stall the stream.
#[cfg(feature = "enterprise")]
fn count_segment(
    thread_id: usize,
    counts: &FileCounts,
    segment: &PackSegment,
    data: &[u8],
) -> bool {
    let key = count_key(segment);
    let Err(e) = observe_segment(counts, data) else {
        return true;
    };
    // Draining too: shutdown waits at most this budget, and only for this segment.
    let budget = retry_budget();
    let failing = ingest_counts::count_failed(&key);
    if failing < budget {
        let msg = format!(
            "[INGESTER:PACK:JOB:{thread_id}] service signals counting failed for segment {key}, retried on a later pass: {e}"
        );
        if failing == 0 {
            log::warn!("{msg}");
        } else {
            log::debug!("{msg}");
        }
        return false;
    }
    counts.discard();
    log::error!(
        "[INGESTER:PACK:JOB:{thread_id}] service signals counting failed for segment {key} past its retry budget, uploaded uncounted: {e}"
    );
    true
}

#[cfg(feature = "enterprise")]
fn count_key(segment: &PackSegment) -> String {
    format!("{}@{}", segment.pack_path.display(), segment.meta.offset)
}

/// How long a failing segment's count is retried, in µs: one WAL retention.
#[cfg(feature = "enterprise")]
fn retry_budget() -> i64 {
    get_config().limit.max_file_retention_time as i64 * 1_000_000
}

/// Counts a segment uploaded as-is, decoding only the columns counting reads.
#[cfg(feature = "enterprise")]
fn observe_segment(counts: &FileCounts, data: &[u8]) -> Result<(), anyhow::Error> {
    let builder = ParquetRecordBatchReaderBuilder::try_new(Bytes::copy_from_slice(data))?;
    let columns = counts.columns();
    let mask =
        ProjectionMask::columns(builder.parquet_schema(), columns.iter().map(String::as_str));
    for batch in builder.with_projection(mask).build()? {
        counts.observe(&batch?);
    }
    Ok(())
}

/// Build the union schema of the segments' schemas, fields sorted by name.
/// Type conflicts of same-named fields are resolved deterministically with
/// the same widening rules as the ingestion schema evolution
/// (`is_widening_conversion`), folding the schemas in segment (min_ts) order;
/// a field is nullable when it is nullable in - or missing from - any segment.
fn build_union_schema(schemas: &[Arc<Schema>]) -> Arc<Schema> {
    let mut merged: BTreeMap<String, arrow_schema::FieldRef> = BTreeMap::new();
    for schema in schemas {
        for field in schema.fields() {
            match merged.get(field.name()) {
                None => {
                    merged.insert(field.name().clone(), field.clone());
                }
                Some(existing) => {
                    let widened = if existing.data_type() != field.data_type()
                        && infra::schema::is_widening_conversion(
                            existing.data_type(),
                            field.data_type(),
                        ) {
                        field.data_type().clone()
                    } else {
                        existing.data_type().clone()
                    };
                    let nullable = existing.is_nullable() || field.is_nullable();
                    if widened != *existing.data_type() || nullable != existing.is_nullable() {
                        merged.insert(
                            field.name().clone(),
                            Arc::new(arrow_schema::Field::new(field.name(), widened, nullable)),
                        );
                    }
                }
            }
        }
    }
    // a field missing from some segment is filled with nulls when adapting
    let field_in_all = |name: &str| schemas.iter().all(|s| s.index_of(name).is_ok());
    let fields = merged
        .into_values()
        .map(|f| {
            if !f.is_nullable() && f.name() != config::TIMESTAMP_COL_NAME && !field_in_all(f.name())
            {
                Arc::new(arrow_schema::Field::new(
                    f.name(),
                    f.data_type().clone(),
                    true,
                ))
            } else {
                f
            }
        })
        .collect::<Vec<_>>();
    Arc::new(Schema::new(fields))
}

/// Align a record batch to the target schema: reorder columns, fill missing
/// fields with nulls, cast mismatched types.
fn adapt_batch_to_schema(
    batch: &RecordBatch,
    schema: &Arc<Schema>,
) -> Result<RecordBatch, anyhow::Error> {
    let batch_schema = batch.schema();
    let mut cols = Vec::with_capacity(schema.fields().len());
    for field in schema.fields() {
        match batch_schema.index_of(field.name()) {
            Ok(idx) => {
                let col = batch.column(idx);
                if col.data_type() == field.data_type() {
                    cols.push(col.clone());
                } else {
                    cols.push(cast(col, field.data_type())?);
                }
            }
            Err(_) => cols.push(new_null_array(field.data_type(), batch.num_rows())),
        }
    }
    Ok(RecordBatch::try_new(schema.clone(), cols)?)
}

/// Remove segments from the index and release their wal usage bytes.
async fn consume_segments(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    segments: &[PackSegment],
) -> Result<(), anyhow::Error> {
    if segments.is_empty() {
        return Ok(());
    }
    #[cfg(feature = "enterprise")]
    ingest_counts::forget_count_failures(segments.iter().map(count_key));
    let consumed = segments
        .iter()
        .map(|s| (s.pack_path.clone(), s.meta.offset))
        .collect::<Vec<_>>();
    let ret =
        ingester::mark_segments_consumed(org_id, stream_type.as_str(), stream_name, &consumed)
            .await;
    let total_bytes: i64 = segments.iter().map(|s| s.meta.length as i64).sum();
    metrics::INGEST_WAL_USED_BYTES
        .with_label_values(&[org_id, stream_type.as_str()])
        .sub(total_bytes);
    ret.map_err(|e| anyhow::anyhow!("record segment consumption failed: {e}"))
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field};
    use datafusion::arrow::array::{Int64Array, StringArray};

    use super::*;

    fn pending_stream(
        total_original_size: i64,
        total_compressed_size: i64,
        oldest_registered_at: i64,
    ) -> PendingStreamStats {
        PendingStreamStats {
            org_id: "org".to_string(),
            stream_type: "metrics".to_string(),
            stream_name: "s1".to_string(),
            total_original_size,
            total_compressed_size,
            oldest_registered_at,
        }
    }

    #[test]
    fn test_build_union_schema_widens_type_conflicts_deterministically() {
        let s1 = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("value", DataType::Int64, true),
            Field::new("code", DataType::Utf8, true),
        ]));
        // evolved segment: value widened to Float64, code narrowed to Int64
        let s2 = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("value", DataType::Float64, true),
            Field::new("code", DataType::Int64, true),
            Field::new("extra", DataType::Utf8, false),
        ]));

        // widening rule applies regardless of segment order
        for schemas in [vec![s1.clone(), s2.clone()], vec![s2.clone(), s1.clone()]] {
            let union = build_union_schema(&schemas);
            // Int64 -> Float64 is widening, Float64 wins
            assert_eq!(
                union.field_with_name("value").unwrap().data_type(),
                &DataType::Float64
            );
            // Utf8 -> Int64 is not widening, Utf8 wins
            assert_eq!(
                union.field_with_name("code").unwrap().data_type(),
                &DataType::Utf8
            );
            // a field missing from one segment becomes nullable
            assert!(union.field_with_name("extra").unwrap().is_nullable());
            // fields sorted by name
            let names: Vec<&str> = union.fields().iter().map(|f| f.name().as_str()).collect();
            assert_eq!(names, vec!["_timestamp", "code", "extra", "value"]);
        }
    }

    #[test]
    fn test_adapt_batch_to_schema_aligns_order_and_fills_missing() {
        // batch 1: fields in one order, no "scan_files"
        let schema1 = Arc::new(Schema::new(vec![
            arrow_schema::Field::new("_timestamp", arrow_schema::DataType::Int64, false),
            arrow_schema::Field::new("event", arrow_schema::DataType::Utf8, true),
        ]));
        let batch1 = RecordBatch::try_new(
            schema1,
            vec![
                Arc::new(Int64Array::from(vec![1i64, 2])),
                Arc::new(StringArray::from(vec!["a", "b"])),
            ],
        )
        .unwrap();
        // batch 2: evolved schema, new field appended at the end
        let schema2 = Arc::new(Schema::new(vec![
            arrow_schema::Field::new("_timestamp", arrow_schema::DataType::Int64, false),
            arrow_schema::Field::new("event", arrow_schema::DataType::Utf8, true),
            arrow_schema::Field::new("scan_files", arrow_schema::DataType::Int64, true),
        ]));
        let batch2 = RecordBatch::try_new(
            schema2,
            vec![
                Arc::new(Int64Array::from(vec![3i64])),
                Arc::new(StringArray::from(vec!["c"])),
                Arc::new(Int64Array::from(vec![7i64])),
            ],
        )
        .unwrap();

        // union schema sorted by name, like upload_chunk builds it
        let union_schema = Arc::new(Schema::new(vec![
            arrow_schema::Field::new("_timestamp", arrow_schema::DataType::Int64, false),
            arrow_schema::Field::new("event", arrow_schema::DataType::Utf8, true),
            arrow_schema::Field::new("scan_files", arrow_schema::DataType::Int64, true),
        ]));

        let a1 = adapt_batch_to_schema(&batch1, &union_schema).unwrap();
        let a2 = adapt_batch_to_schema(&batch2, &union_schema).unwrap();
        // both batches now share the exact same schema (fields and order)
        assert_eq!(a1.schema(), union_schema);
        assert_eq!(a2.schema(), union_schema);
        // the missing column is null-filled
        assert_eq!(a1.column(2).null_count(), 2);
        assert_eq!(a2.column(2).null_count(), 0);
        assert_eq!(a1.num_rows(), 2);
        assert_eq!(a2.num_rows(), 1);
    }

    #[test]
    fn test_should_flush_by_size() {
        let cfg = get_config();
        let max_file_size = std::cmp::min(
            cfg.limit.max_file_size_on_disk as i64,
            cfg.compact.max_file_size as i64,
        );
        // big enough by original size
        let ps = pending_stream(max_file_size, 0, now_micros());
        assert!(should_flush(&ps, &cfg));
        // big enough by compressed size
        let ps = pending_stream(0, max_file_size, now_micros());
        assert!(should_flush(&ps, &cfg));
        // small and fresh -> keep accumulating
        let ps = pending_stream(1024, 512, now_micros());
        assert!(!should_flush(&ps, &cfg));
    }

    #[test]
    fn test_should_flush_by_age() {
        let cfg = get_config();
        let expired = now_micros()
            - Duration::try_seconds(cfg.limit.max_file_retention_time as i64 + 10)
                .unwrap()
                .num_microseconds()
                .unwrap();
        let ps = pending_stream(1024, 512, expired);
        assert!(should_flush(&ps, &cfg));
    }

    #[tokio::test]
    async fn test_next_chunk_len_keeps_a_segment_retrying_its_count_alone() {
        let seg = |offset: u64| PackSegment {
            pack_path: Arc::new(std::path::PathBuf::from("pack")),
            memtable_id: 0,
            registered_at: 0,
            meta: Arc::new(ingester::PackSegmentMeta {
                org_id: "org".to_string(),
                stream_name: "kube_pod_container_info".to_string(),
                partition_key: "p".to_string(),
                offset,
                length: 10,
                min_ts: 0,
                max_ts: 0,
                records: 1,
                original_size: 10,
            }),
        };
        let group: Vec<PackSegment> = (0..5).map(seg).collect();
        let chunks = |waiting: &[u64]| {
            let mut remaining = group.as_slice();
            let mut lens = Vec::new();
            while !remaining.is_empty() {
                let len = next_chunk_len(remaining, 1_000, false, |s: &PackSegment| {
                    waiting.contains(&s.meta.offset)
                });
                lens.push(len);
                remaining = &remaining[len..];
            }
            lens
        };
        // (segments still retrying their count, chunk sizes): a retrying one is never regrouped.
        let cases: [(&[u64], Vec<usize>); 4] = [
            (&[], vec![5]),
            (&[0], vec![1, 4]),
            (&[2], vec![2, 1, 2]),
            (&[3, 4], vec![3, 1, 1]),
        ];
        for (waiting, expected) in cases {
            assert_eq!(chunks(waiting), expected, "{waiting:?}");
        }
        assert_eq!(next_chunk_len(&group, 25, false, |_| false), 2);
        assert_eq!(next_chunk_len(&group, 1_000, true, |_| false), 1);
        // A counted stream's merged chunk notes its undecodable segment and waits; else it errors.
        let batch = datafusion::arrow::record_batch::RecordBatch::try_from_iter([(
            "v",
            Arc::new(datafusion::arrow::array::Int64Array::from(vec![1]))
                as datafusion::arrow::array::ArrayRef,
        )])
        .unwrap();
        let mut good = Vec::new();
        let mut writer =
            datafusion::parquet::arrow::ArrowWriter::try_new(&mut good, batch.schema(), None)
                .unwrap();
        writer.write(&batch).unwrap();
        writer.close().unwrap();
        let bufs = vec![good, b"not parquet".to_vec()];
        let noted = std::sync::Mutex::new(Vec::new());
        let note = |s: &PackSegment, _: &anyhow::Error| noted.lock().unwrap().push(s.meta.offset);
        let waited = decode_segments(&group[..2], bufs.clone(), Some(&note)).await;
        assert!(waited.unwrap().is_none());
        assert_eq!(*noted.lock().unwrap(), [1]);
        assert!(
            decode_segments(&group[..2], bufs.clone(), None)
                .await
                .is_err()
        );
        let decoded = decode_segments(&group[..1], bufs, None).await.unwrap();
        assert_eq!(decoded.map(|(_, batches)| batches.len()), Some(1));
    }
}
