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
    borrow::Cow,
    collections::{HashMap as StdHashMap, HashSet as StdHashSet},
    sync::Arc,
};

use arrow::datatypes::{DataType, Schema};
use config::{
    TIMESTAMP_COL_NAME, get_config,
    meta::{
        promql::{
            HASH_LABEL, MetricsBlockScan, NAME_LABEL, VALUE_LABEL, is_metrics_hash_excluded_label,
        },
        search::{ScanStats, Session as SearchSession, StorageType},
        stream::{FileKey, PartitionTimeLevel, StreamParams, StreamPartition, StreamType},
    },
    metrics::{self, QUERY_PARQUET_CACHE_RATIO_NODE},
};
use datafusion::{
    arrow::datatypes::Metadata,
    error::{DataFusionError, Result},
    logical_expr::ScalarUDF,
};
use hashbrown::{HashMap, HashSet};
use infra::{
    cache::file_data,
    schema::{get_partition_time_level, unwrap_stream_settings},
};
use itertools::Itertools;
use metrics_index::MetricsFileLayout;
use promql::{LabelRedaction, ScanContext, ScanSource};
use promql_parser::label::{Matcher, Matchers};
use search::{
    datafusion::{
        exec::{metrics_session_context, register_metrics_table},
        physical_optimizer::sdr_redact,
        sort_order::FileSortOrder,
    },
    file_cache::{cache_files, calc_target_partitions, inspect_file_cache},
};
use search_service::{file_match::match_source, redaction::ScanRedaction};

use super::ScanDigests;

#[derive(Debug)]
pub(super) struct SourcePreference<'a> {
    pub streaming: bool,
    pub output_labels: &'a HashSet<String>,
}

/// A stream's files once the scan source is picked; each source prepares them its own way.
struct StorageScan<'a> {
    trace_id: &'a str,
    org_id: &'a str,
    stream_name: &'a str,
    schema: Arc<Schema>,
    files: Vec<FileKey>,
    scan_stats: ScanStats,
    sort_order: FileSortOrder,
    /// The redact function of each protected string column; `None` for an unprotected stream.
    redaction: Option<StdHashMap<String, Arc<ScalarUDF>>>,
    label_redaction: LabelRedaction,
}

impl StorageScan<'_> {
    /// Blocks read the sidecars by range: the parquet files are neither downloaded nor selected.
    async fn blocks(mut self) -> Result<ScanContext> {
        let trace_id = self.trace_id;
        let cache_start = std::time::Instant::now();
        let (_, hits, misses) =
            inspect_file_cache(trace_id, &cache_inputs(&self.files), &mut self.scan_stats).await;
        let target_partitions =
            self.report_cache(file_data::CacheType::None, hits, misses, cache_start);
        log::info!(
            "[trace_id {trace_id}] promql->search->storage: MIDX block candidate across {} files; row selection deferred to block preflight",
            self.files.len()
        );
        cache_metrics_index_files(trace_id, self.org_id, &self.files).await;

        let ctx =
            metrics_session_context(&self.session(target_partitions), self.sort_order).await?;
        Ok(ScanContext {
            ctx,
            schema: self.schema,
            scan_stats: self.scan_stats,
            keep_filters: true,
            source: ScanSource::Blocks(Arc::new(MetricsBlockScan { files: self.files })),
            warnings: vec![],
            label_redaction: self.label_redaction,
        })
    }

    async fn table(
        mut self,
        matchers: &Matchers,
        source: ScanSource,
    ) -> Result<Option<ScanContext>> {
        let trace_id = self.trace_id;
        let cache_start = std::time::Instant::now();
        let (cache_type, hits, misses) = cache_files(
            trace_id,
            &cache_inputs(&self.files),
            &mut self.scan_stats,
            "parquet",
        )
        .await;
        let target_partitions = self.report_cache(cache_type, hits, misses, cache_start);
        cache_metrics_index_files(trace_id, self.org_id, &self.files).await;

        let index_matchers = index_matchers(matchers, &self.redacted_columns());
        let index_exact = match metrics_index::search(
            trace_id,
            &mut self.files,
            self.schema.as_ref(),
            index_matchers.as_ref().unwrap_or(matchers),
            target_partitions,
        )
        .await
        {
            Ok(Some((took_ms, exact))) => {
                self.scan_stats.idx_took = took_ms as i64;
                exact
            }
            Ok(None) => false,
            Err(error) => {
                log::warn!(
                    "[trace_id {trace_id}] promql->search->storage: metrics-index row selection failed; continuing the source scan: {error}"
                );
                false
            }
        };
        let keep_filters = keeps_filters(index_exact, index_matchers.is_some());

        if self.files.is_empty() {
            return Ok(None);
        }

        log::info!(
            "[trace_id {trace_id}] promql->search->storage: after metrics-index path selection, files {}, scan_size {}, compressed_size {}, index took: {} ms",
            self.scan_stats.files,
            self.scan_stats.original_size,
            self.scan_stats.compressed_size,
            self.scan_stats.idx_took
        );

        let session = self.session(target_partitions);
        let ctx = metrics_session_context(&session, self.sort_order).await?;
        register_metrics_table(
            &ctx,
            &session,
            self.schema.clone(),
            self.stream_name,
            self.files,
            self.sort_order,
            self.redaction.as_ref(),
        )
        .await?;
        Ok(Some(ScanContext {
            ctx,
            schema: self.schema,
            scan_stats: self.scan_stats,
            keep_filters,
            source,
            warnings: vec![],
            label_redaction: self.label_redaction,
        }))
    }

    /// Reports the parquet cache and sizes the session's partitions by how much of it is cached.
    fn report_cache(
        &mut self,
        cache_type: file_data::CacheType,
        cache_hits: u64,
        cache_misses: u64,
        cache_start: std::time::Instant,
    ) -> usize {
        let (trace_id, org_id) = (self.trace_id, self.org_id);
        let stream_type = StreamType::Metrics.to_string();
        metrics::QUERY_DISK_CACHE_HIT_COUNT
            .with_label_values(&[org_id, &stream_type, "parquet"])
            .inc_by(cache_hits);
        metrics::QUERY_DISK_CACHE_MISS_COUNT
            .with_label_values(&[org_id, &stream_type, "parquet"])
            .inc_by(cache_misses);

        let scan_stats = &mut self.scan_stats;
        scan_stats.querier_files = scan_stats.files;
        let cached_ratio = (scan_stats.querier_memory_cached_files
            + scan_stats.querier_disk_cached_files) as f64
            / scan_stats.querier_files as f64;
        let download_msg = if cache_type == file_data::CacheType::None {
            "".to_string()
        } else {
            format!(" downloading others into {cache_type:?} in background,")
        };
        log::info!(
            "[trace_id {trace_id}] promql->search->storage: load files {}, memory cached {}, disk cached {}, cached ratio {}%,{download_msg} took: {} ms",
            scan_stats.querier_files,
            scan_stats.querier_memory_cached_files,
            scan_stats.querier_disk_cached_files,
            (cached_ratio * 100.0) as usize,
            cache_start.elapsed().as_millis()
        );
        if scan_stats.querier_files > 0 {
            QUERY_PARQUET_CACHE_RATIO_NODE
                .with_label_values(&[org_id, &stream_type])
                .observe(cached_ratio);
        }

        let cfg = get_config();
        let target_partitions =
            calc_target_partitions(cfg.limit.cpu_num, cfg.limit.query_thread_num, cached_ratio);
        log::info!(
            "[trace_id {trace_id}] promql->search->storage: session target_partitions: {target_partitions}"
        );
        target_partitions
    }

    fn session(&self, target_partitions: usize) -> SearchSession {
        SearchSession {
            id: self.trace_id.to_string(),
            storage_type: StorageType::Memory,
            work_group: None,
            target_partitions,
        }
    }

    fn redacted_columns(&self) -> StdHashSet<String> {
        self.redaction
            .as_ref()
            .map(sdr_redact::redacted_columns)
            .unwrap_or_default()
    }
}

/// What a storage scan takes from the stream's redaction state, all read from one load of it.
struct RedactionWiring<'a> {
    partition_filters: Cow<'a, [(String, Vec<String>)]>,
    protected: bool,
    udfs: Option<StdHashMap<String, Arc<ScalarUDF>>>,
    label_redaction: LabelRedaction,
}

enum StorageScanSource {
    Table,
    HashSorted,
    Blocks,
}

#[tracing::instrument(
    name = "promql:search:grpc:storage:create_context",
    skip(trace_id, scan_digests)
)]
pub(crate) async fn create_context(
    trace_id: &str,
    org_id: &str,
    stream_name: &str,
    time_range: (i64, i64),
    matchers: Matchers,
    filters: &mut [(String, Vec<String>)],
    preference: SourcePreference<'_>,
    scan_digests: &ScanDigests,
) -> Result<Option<ScanContext>> {
    // check if we are allowed to search
    if db::compact::retention::is_deleting_stream(org_id, StreamType::Metrics, stream_name, None) {
        log::error!("stream [{stream_name}] is being deleted");
        record_unscanned(org_id, stream_name, scan_digests).await;
        return Ok(None);
    }

    // get latest schema
    let stream_type = StreamType::Metrics;
    let schema = match infra::schema::get(org_id, stream_name, stream_type).await {
        Ok(schema) => schema,
        Err(err) => {
            log::error!("[trace_id {trace_id}] get schema error: {err}");
            return Err(DataFusionError::Execution(err.to_string()));
        }
    };
    if schema.fields().is_empty() {
        // stream not found
        record_unscanned(org_id, stream_name, scan_digests).await;
        return Ok(None);
    }
    // PromQL resolves no raw streams, so every reader, root included, reads redacted values.
    let redaction = ScanRedaction::load(org_id, stream_type, stream_name, &schema, false)
        .await
        .map_err(|err| DataFusionError::Execution(err.to_string()))?;
    scan_digests.record(stream_name, redaction.digest());

    // get partition time level
    let stream_settings = unwrap_stream_settings(&schema).unwrap_or_default();
    let partition_time_level = get_partition_time_level(stream_type);

    // rewrite partition filters
    let partition_keys: HashMap<&String, &StreamPartition> = stream_settings
        .partition_keys
        .iter()
        .map(|v| (&v.field, v))
        .collect();
    for entry in filters.iter_mut() {
        if let Some(partition_key) = partition_keys.get(&entry.0) {
            for val in entry.1.iter_mut() {
                *val = partition_key.get_partition_value(val);
            }
        }
    }

    let wiring = redaction_wiring(&redaction, filters);

    // get file list
    let file_list_start = std::time::Instant::now();
    let files = get_file_list(
        trace_id,
        org_id,
        stream_name,
        partition_time_level,
        time_range,
        &wiring.partition_filters,
    )
    .await?;
    if files.is_empty() {
        return Ok(None);
    }

    // calculate scan size
    let scan_stats = match infra::file_list::calculate_files_size(&files).await {
        Ok(size) => size,
        Err(err) => {
            log::error!("[trace_id {trace_id}] calculate files size error: {err}");
            return Err(DataFusionError::Execution(
                "calculate files size error".to_string(),
            ));
        }
    };
    log::info!(
        "[trace_id {trace_id}] promql->search->storage: load files {}, scan_size {}, compressed_size {}, took: {} ms",
        scan_stats.files,
        scan_stats.original_size,
        scan_stats.compressed_size,
        file_list_start.elapsed().as_millis()
    );

    let source = scan_source(&schema, &files, &matchers, &preference, wiring.protected);
    // a materialized table reads its files unordered: declaring the order would regroup them
    let sort_order = match source {
        StorageScanSource::Table => FileSortOrder::None,
        _ => FileSortOrder::HashTimestampAsc,
    };
    let scan = StorageScan {
        trace_id,
        org_id,
        stream_name,
        schema: Arc::new(schema.with_metadata(Metadata::default())),
        files,
        scan_stats,
        sort_order,
        redaction: wiring.udfs,
        label_redaction: wiring.label_redaction,
    };
    match source {
        StorageScanSource::Blocks => scan.blocks().await.map(Some),
        StorageScanSource::HashSorted => scan.table(&matchers, ScanSource::HashSorted).await,
        StorageScanSource::Table => scan.table(&matchers, ScanSource::Table).await,
    }
}

/// Records the state of a stream the request scans nothing from, so its query can still cache.
/// The digest does not depend on the schema; an unreadable state never matches a key.
pub(crate) async fn record_unscanned(org_id: &str, stream_name: &str, scan_digests: &ScanDigests) {
    let empty = Schema::empty();
    match ScanRedaction::load(org_id, StreamType::Metrics, stream_name, &empty, false).await {
        Ok(redaction) => scan_digests.record(stream_name, redaction.digest()),
        Err(_) => scan_digests.record_unknown(stream_name),
    }
}

/// Picks the source the evaluator reads, before any file is cached or index-selected. A
/// `protected` stream never reads blocks: the block reader cannot apply the redaction.
fn scan_source(
    schema: &Schema,
    files: &[FileKey],
    matchers: &Matchers,
    preference: &SourcePreference<'_>,
    protected: bool,
) -> StorageScanSource {
    if !preference.streaming
        || !MetricsFileLayout::all_hash_ordered(files)
        || !hash_column_streams(schema)
    {
        return StorageScanSource::Table;
    }
    if !protected
        && files.iter().all(block_parent_eligible)
        && block_output_labels_supported(schema, preference.output_labels)
        && block_matchers_supported(schema, matchers)
    {
        StorageScanSource::Blocks
    } else {
        StorageScanSource::HashSorted
    }
}

fn block_parent_eligible(file: &FileKey) -> bool {
    !file.deleted
        && config::FileFormat::from_extension(&file.key).is_some()
        && MetricsFileLayout::of(&file.key) == Some(MetricsFileLayout::Indexed)
        && file.meta.records > 0
        && file.meta.compressed_size > 0
        && file.meta.mindex_size > 0
}

fn block_output_labels_supported(schema: &Schema, label_selector: &HashSet<String>) -> bool {
    !schema.fields().iter().any(|field| {
        (label_selector.is_empty() || label_selector.contains(field.name()))
            && is_metrics_hash_excluded_label(field.name())
            && matches!(
                field.data_type(),
                DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
            )
    })
}

fn block_matchers_supported(schema: &Schema, matchers: &Matchers) -> bool {
    matchers.or_matchers.is_empty()
        && matchers.matchers.iter().all(|matcher| {
            if [NAME_LABEL, VALUE_LABEL, TIMESTAMP_COL_NAME].contains(&matcher.name.as_str()) {
                return true;
            }
            let Ok(field) = schema.field_with_name(&matcher.name) else {
                return false;
            };
            !is_metrics_hash_excluded_label(&matcher.name)
                && matches!(
                    field.data_type(),
                    DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
                )
        })
}

/// The scan decisions a stream's redaction state drives, from the state the scan itself loaded.
fn redaction_wiring<'a>(
    redaction: &ScanRedaction,
    filters: &'a [(String, Vec<String>)],
) -> RedactionWiring<'a> {
    let label_redaction = match redaction.digest() {
        Some(digest) => LabelRedaction::Protected(digest.to_string()),
        None => LabelRedaction::Unprotected,
    };
    RedactionWiring {
        partition_filters: partition_filters(filters, &redaction.redacted_columns()),
        protected: redaction.is_protected(),
        udfs: redaction.is_protected().then(|| redaction.udfs().clone()),
        label_redaction,
    }
}

/// The matchers the metrics index may answer, `None` when that is all of them. The index reads
/// raw values, so a matcher on a redacted label is dropped; dropping one only widens the selection.
fn index_matchers(matchers: &Matchers, redacted: &StdHashSet<String>) -> Option<Matchers> {
    let is_redacted = |matcher: &Matcher| redacted.contains(&matcher.name);
    let or_redacted = matchers.or_matchers.iter().flatten().any(is_redacted);
    if !or_redacted && !matchers.matchers.iter().any(is_redacted) {
        return None;
    }
    Some(Matchers {
        matchers: matchers
            .matchers
            .iter()
            .filter(|matcher| !is_redacted(*matcher))
            .cloned()
            .collect(),
        or_matchers: if or_redacted {
            Vec::new()
        } else {
            matchers.or_matchers.clone()
        },
    })
}

/// The evaluator may drop the matchers only when the index answered every one of them exactly.
fn keeps_filters(index_exact: bool, matchers_held_back: bool) -> bool {
    !index_exact || matchers_held_back
}

/// Partition values hold raw label values, so a redacted label never prunes the file list.
fn partition_filters<'a>(
    filters: &'a [(String, Vec<String>)],
    redacted: &StdHashSet<String>,
) -> Cow<'a, [(String, Vec<String>)]> {
    if redacted.is_empty() {
        return Cow::Borrowed(filters);
    }
    Cow::Owned(
        filters
            .iter()
            .filter(|(field, _)| !redacted.contains(field))
            .cloned()
            .collect(),
    )
}

/// The series streams key on a `u64` hash; a stream without the column has nothing to key.
fn hash_column_streams(schema: &Schema) -> bool {
    schema
        .field_with_name(HASH_LABEL)
        .is_ok_and(|field| field.data_type() == &DataType::UInt64)
}

/// Prefetch the `.midx` sidecars like the Tantivy path prefetches `.ttv` files:
/// misses download in the background, this query reads them from storage.
async fn cache_metrics_index_files(trace_id: &str, org_id: &str, files: &[FileKey]) {
    let sidecars = files
        .iter()
        .filter(|f| f.meta.mindex_size > 0)
        .filter_map(|f| MetricsFileLayout::metrics_index_path(&f.key).map(|path| (f, path)))
        .collect_vec();
    if sidecars.is_empty() {
        return;
    }
    let start = std::time::Instant::now();
    let mut sidecar_stats = ScanStats {
        compressed_size: sidecars.iter().fold(0i64, |size, (file, _)| {
            size.saturating_add(file.meta.mindex_size)
        }),
        ..Default::default()
    };
    let (cache_type, cache_hits, cache_misses) = cache_files(
        trace_id,
        &sidecars
            .iter()
            .map(|(f, path)| {
                (
                    f.id,
                    &f.account,
                    path,
                    f.meta.mindex_size.max(0),
                    f.meta.max_ts,
                )
            })
            .collect_vec(),
        &mut sidecar_stats,
        "midx",
    )
    .await;
    metrics::QUERY_DISK_CACHE_HIT_COUNT
        .with_label_values(&[org_id, &StreamType::Metrics.to_string(), "midx"])
        .inc_by(cache_hits);
    metrics::QUERY_DISK_CACHE_MISS_COUNT
        .with_label_values(&[org_id, &StreamType::Metrics.to_string(), "midx"])
        .inc_by(cache_misses);
    log::info!(
        "[trace_id {trace_id}] promql->search->storage: metrics index files {}, compressed_size {}, memory cached {}, disk cached {}, downloading others into {cache_type:?} in background, took: {} ms",
        sidecars.len(),
        sidecar_stats.compressed_size,
        sidecar_stats.querier_memory_cached_files,
        sidecar_stats.querier_disk_cached_files,
        start.elapsed().as_millis()
    );
}

#[tracing::instrument(name = "promql:search:grpc:storage:get_file_list", skip(trace_id))]
async fn get_file_list(
    trace_id: &str,
    org_id: &str,
    stream_name: &str,
    time_level: PartitionTimeLevel,
    time_range: (i64, i64),
    filters: &[(String, Vec<String>)],
) -> Result<Vec<FileKey>> {
    let (time_min, time_max) = time_range;
    let results = match search_service::file_list::query(
        trace_id,
        org_id,
        StreamType::Metrics,
        stream_name,
        time_level,
        time_min,
        time_max,
    )
    .await
    {
        Ok(results) => results,
        Err(err) => {
            log::error!("[trace_id {trace_id}] get file list error: {err}");
            return Err(DataFusionError::Execution(
                "get file list error".to_string(),
            ));
        }
    };

    let stream_params = Arc::new(StreamParams::new(org_id, stream_name, StreamType::Metrics));
    let mut files = Vec::with_capacity(results.len());
    for file in results {
        if match_source(stream_params.clone(), Some(time_range), filters, &file).await {
            files.push(file);
        }
    }
    Ok(files)
}

fn cache_inputs(files: &[FileKey]) -> Vec<(i64, &String, &String, i64, i64)> {
    files
        .iter()
        .map(|f| {
            (
                f.id,
                &f.account,
                &f.key,
                f.meta.compressed_size,
                f.meta.max_ts,
            )
        })
        .collect_vec()
}

#[cfg(test)]
mod tests {
    use config::meta::{search::SDR_REDACT_UDF_NAME, stream::FileMeta};
    use datafusion::{
        arrow::{
            array::{ArrayRef, Float64Array, Int64Array, RecordBatch, StringArray, UInt64Array},
            datatypes::{DataType, Field, Schema},
            util::pretty::pretty_format_batches,
        },
        common::cast::as_string_array,
        logical_expr::{ColumnarValue, Volatility, create_udf},
        object_store::{ObjectStore, PutOptions, memory::InMemory},
        parquet::arrow::ArrowWriter,
        physical_plan::displayable,
        prelude::col,
    };
    use metrics_index::block::{BlockWriter, ParentMetadata};
    use promql::utils::apply_matchers;
    use promql_parser::label::MatchOp;

    use super::*;

    const STREAM: &str = "login_total";

    fn file(records: i64) -> FileKey {
        FileKey::new(
            1,
            String::new(),
            "files/org/metrics/m/2026/09/23/00/indexed-v1-id.parquet".into(),
            FileMeta {
                records,
                compressed_size: 100,
                mindex_size: 50,
                ..Default::default()
            },
            false,
        )
    }

    fn source(files: &[FileKey], streaming: bool, hash: DataType) -> StorageScanSource {
        let schema = Schema::new(vec![
            Field::new(HASH_LABEL, hash, false),
            Field::new("path", DataType::Utf8, true),
        ]);
        let output_labels = HashSet::new();
        let preference = SourcePreference {
            streaming,
            output_labels: &output_labels,
        };
        scan_source(&schema, files, &Matchers::empty(), &preference, false)
    }

    #[test]
    fn unfiltered_scan_uses_all_rows_without_source_selection() {
        let files = vec![file(100)];
        let StorageScanSource::Blocks = source(&files, true, DataType::UInt64) else {
            panic!("indexed files with sidecars read blocks");
        };
        assert!(files[0].selection.is_none());
    }

    #[test]
    fn scan_source_needs_every_block_condition() {
        let files = vec![file(100)];
        let is = |source: StorageScanSource| match source {
            StorageScanSource::Table => "table",
            StorageScanSource::HashSorted => "hash_sorted",
            StorageScanSource::Blocks => "blocks",
        };
        assert_eq!(is(source(&files, true, DataType::UInt64)), "blocks");
        assert_eq!(is(source(&files, false, DataType::UInt64)), "table");
        assert_eq!(is(source(&files, true, DataType::Utf8)), "table");
        let mut legacy = files.clone();
        legacy.push(FileKey {
            key: "files/org/metrics/m/2026/09/23/00/id.parquet".into(),
            ..file(100)
        });
        assert_eq!(is(source(&legacy, true, DataType::UInt64)), "table");
        let mut missing = files;
        missing[0].meta.mindex_size = 0;
        assert_eq!(is(source(&missing, true, DataType::UInt64)), "hash_sorted");
    }

    #[tokio::test]
    async fn empty_storage_scan_returns_no_context() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![
            Field::new(HASH_LABEL, DataType::UInt64, false),
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new(VALUE_LABEL, DataType::Float64, false),
            Field::new("trace_id", DataType::Utf8, true),
        ]));
        for source in [ScanSource::Table, ScanSource::HashSorted] {
            let scan = StorageScan {
                trace_id: "empty-storage-scan",
                org_id: "org",
                stream_name: "m",
                schema: Arc::clone(&schema),
                files: Vec::new(),
                scan_stats: ScanStats {
                    files: 1,
                    ..Default::default()
                },
                sort_order: match source {
                    ScanSource::Table => FileSortOrder::None,
                    _ => FileSortOrder::HashTimestampAsc,
                },
                redaction: None,
                label_redaction: LabelRedaction::Unprotected,
            };
            assert!(scan.table(&Matchers::empty(), source).await?.is_none());
        }
        Ok(())
    }

    #[test]
    fn block_matchers_require_identity_labels() {
        let schema = Schema::new(vec![
            Field::new("path", DataType::Utf8, true),
            Field::new("start_time", DataType::Utf8, true),
        ]);
        let path = Matchers::new(vec![Matcher::new(MatchOp::Equal, "path", "/api/bar")]);
        let point = Matchers::new(vec![Matcher::new(MatchOp::Equal, "start_time", "x")]);
        assert!(block_matchers_supported(&schema, &path));
        assert!(!block_matchers_supported(&schema, &point));
    }

    #[test]
    fn block_output_labels_require_identity_metadata() {
        let schema = Schema::new(vec![
            Field::new("path", DataType::Utf8, true),
            Field::new("start_time", DataType::Utf8, true),
            Field::new("flag", DataType::Utf8View, true),
            Field::new("trace_id", DataType::LargeUtf8, true),
            Field::new("is_monotonic", DataType::Boolean, true),
        ]);
        assert!(!block_output_labels_supported(&schema, &HashSet::new()));
        for name in ["start_time", "flag", "trace_id"] {
            assert!(!block_output_labels_supported(
                &schema,
                &HashSet::from([name.to_string()]),
            ));
        }
        assert!(block_output_labels_supported(
            &schema,
            &HashSet::from(["path".to_string()]),
        ));
        assert!(block_output_labels_supported(
            &schema,
            &HashSet::from(["is_monotonic".to_string()]),
        ));
    }

    /// Stands in for the enterprise redact function: same name, rewrites every address.
    fn redact_email_udf() -> Arc<ScalarUDF> {
        Arc::new(create_udf(
            SDR_REDACT_UDF_NAME,
            vec![DataType::Utf8],
            DataType::Utf8,
            Volatility::Immutable,
            Arc::new(|args: &[ColumnarValue]| {
                let arrays = ColumnarValue::values_to_arrays(args)?;
                let out: StringArray = as_string_array(&arrays[0])?
                    .iter()
                    .map(|v| v.map(|v| if v.contains('@') { "[REDACTED]" } else { v }))
                    .collect();
                Ok(ColumnarValue::Array(Arc::new(out) as ArrayRef))
            }),
        ))
    }

    /// One indexed parquet file of `login_total` in its own storage account, read as a protected
    /// stream.
    async fn protected_scan(trace_id: &'static str, hash_sorted: bool) -> StorageScan<'static> {
        let schema = Arc::new(Schema::new(vec![
            Field::new(HASH_LABEL, DataType::UInt64, false),
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new(VALUE_LABEL, DataType::Float64, false),
            Field::new("job", DataType::Utf8, true),
            Field::new("user_email", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(UInt64Array::from(vec![1, 1, 2])),
                Arc::new(Int64Array::from(vec![10, 20, 10])),
                Arc::new(Float64Array::from(vec![1.0, 2.0, 3.0])),
                Arc::new(StringArray::from(vec!["api", "api", "web"])),
                Arc::new(StringArray::from(vec![
                    "alice@example.com",
                    "alice@example.com",
                    "bob@example.com",
                ])),
            ],
        )
        .unwrap();
        let mut bytes = Vec::new();
        let mut writer = ArrowWriter::try_new(&mut bytes, Arc::clone(&schema), None).unwrap();
        writer.write(&batch).unwrap();
        let metadata = writer.close().unwrap();
        let mut index = BlockWriter::new(Vec::new(), Arc::clone(&schema), 2).unwrap();
        index.write(&batch).unwrap();
        let parent = ParentMetadata {
            rows: 3,
            compressed_size: bytes.len() as u64,
        };
        let sidecar = index.finish_for_parquet(parent, metadata).unwrap();

        let id = config::ider::ksuid();
        let key = format!("files/{id}/metrics/{STREAM}/2026/12/13/00/indexed-v1-{id}.parquet");
        let store = InMemory::new();
        let sidecar_key = config::meta::promql::index::metrics_index_path(&key).unwrap();
        for (path, data) in [(key.clone(), bytes.clone()), (sidecar_key, sidecar.clone())] {
            store
                .put_opts(&path.as_str().into(), data.into(), PutOptions::default())
                .await
                .unwrap();
        }
        infra::storage::add_account(&id, Box::new(store)).await;
        let meta = FileMeta {
            min_ts: 10,
            max_ts: 20,
            records: 3,
            original_size: bytes.len() as i64,
            compressed_size: bytes.len() as i64,
            mindex_size: sidecar.len() as i64,
            ..Default::default()
        };
        StorageScan {
            trace_id,
            org_id: "sdr_promql",
            stream_name: STREAM,
            schema,
            files: vec![FileKey::new(1, format!("{id}:default"), key, meta, false)],
            scan_stats: ScanStats {
                files: 1,
                ..Default::default()
            },
            sort_order: if hash_sorted {
                FileSortOrder::HashTimestampAsc
            } else {
                FileSortOrder::None
            },
            redaction: Some(StdHashMap::from([(
                "user_email".to_string(),
                redact_email_udf(),
            )])),
            label_redaction: LabelRedaction::Protected("d1".to_string()),
        }
    }

    fn rows(batches: &[RecordBatch]) -> usize {
        batches.iter().map(RecordBatch::num_rows).sum()
    }

    #[tokio::test]
    async fn storage_scan_returns_and_matches_only_redacted_labels() -> Result<()> {
        let email = Matchers::new(vec![Matcher::new(
            MatchOp::Equal,
            "user_email",
            "alice@example.com",
        )]);
        let job = Matchers::new(vec![Matcher::new(MatchOp::Equal, "job", "api")]);
        let job_and_email = Matchers::new(vec![
            Matcher::new(MatchOp::Equal, "job", "api"),
            Matcher::new(MatchOp::Equal, "user_email", "alice@example.com"),
        ]);
        for (trace_id, source) in [
            ("sdr-promql-table", ScanSource::Table),
            ("sdr-promql-hash-sorted", ScanSource::HashSorted),
        ] {
            let hash_sorted = matches!(source, ScanSource::HashSorted);
            let exact = protected_scan(trace_id, hash_sorted).await;
            let exact = exact.table(&job, source.clone()).await?.expect("api rows");
            assert!(
                !exact.keep_filters,
                "{trace_id}: the index answers job exactly"
            );

            let scan = protected_scan(trace_id, hash_sorted).await;
            let scan_ctx = scan.table(&job_and_email, source).await?.expect("api rows");
            assert!(
                scan_ctx.keep_filters,
                "{trace_id}: the email matcher is held back"
            );
            assert_eq!(
                scan_ctx.label_redaction,
                LabelRedaction::Protected("d1".into())
            );

            let all = scan_ctx.ctx.table(STREAM).await?.collect().await?;
            let output = pretty_format_batches(&all)?.to_string();
            assert!(!output.contains("@example.com"), "{trace_id}: {output}");
            assert!(output.contains("[REDACTED]"), "{trace_id}: {output}");

            let by_email = apply_matchers(scan_ctx.ctx.table(STREAM).await?, &email)?;
            assert_eq!(rows(&by_email.collect().await?), 0, "{trace_id}");
            let by_job = apply_matchers(scan_ctx.ctx.table(STREAM).await?, &job)?;
            let by_job = by_job.collect().await?;
            assert_eq!(rows(&by_job), 2, "{trace_id}");
            let output = pretty_format_batches(&by_job)?.to_string();
            assert!(!output.contains("alice"), "{trace_id}: {output}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn redacted_hash_sorted_scan_keeps_its_order() -> Result<()> {
        let scan = protected_scan("sdr-promql-order", true).await;
        let scan_ctx = scan
            .table(&Matchers::empty(), ScanSource::HashSorted)
            .await?
            .expect("one file to read");
        let plan = scan_ctx
            .ctx
            .table(STREAM)
            .await?
            .sort(vec![
                col(HASH_LABEL).sort(true, false),
                col(TIMESTAMP_COL_NAME).sort(true, false),
            ])?
            .create_physical_plan()
            .await?;
        let plan = displayable(plan.as_ref()).indent(false).to_string();
        assert!(plan.contains(SDR_REDACT_UDF_NAME), "{plan}");
        assert!(!plan.contains("SortExec"), "{plan}");
        Ok(())
    }

    #[test]
    fn protected_stream_never_reads_blocks() {
        let files = vec![file(100)];
        let schema = Schema::new(vec![
            Field::new(HASH_LABEL, DataType::UInt64, false),
            Field::new("path", DataType::Utf8, true),
        ]);
        let output_labels = HashSet::new();
        let preference = SourcePreference {
            streaming: true,
            output_labels: &output_labels,
        };
        let pick =
            |protected| scan_source(&schema, &files, &Matchers::empty(), &preference, protected);
        assert!(matches!(pick(false), StorageScanSource::Blocks));
        assert!(matches!(pick(true), StorageScanSource::HashSorted));
    }

    #[test]
    fn wiring_follows_the_redaction_state_the_scan_loaded() {
        let filters = vec![
            (
                "user_email".to_string(),
                vec!["alice@example.com".to_string()],
            ),
            ("job".to_string(), vec!["api".to_string()]),
        ];
        let protected = ScanRedaction::new(
            StdHashMap::from([("user_email".to_string(), redact_email_udf())]),
            "d1".to_string(),
        );
        let wiring = redaction_wiring(&protected, &filters);
        assert_eq!(wiring.partition_filters.as_ref(), &filters[1..]);
        assert!(wiring.protected);
        assert!(
            wiring
                .udfs
                .is_some_and(|udfs| udfs.contains_key("user_email"))
        );
        assert_eq!(
            wiring.label_redaction,
            LabelRedaction::Protected("d1".into())
        );

        let wiring = redaction_wiring(&ScanRedaction::default(), &filters);
        assert!(matches!(wiring.partition_filters, Cow::Borrowed(_)));
        assert!(!wiring.protected);
        assert!(wiring.udfs.is_none());
        assert_eq!(wiring.label_redaction, LabelRedaction::Unprotected);
    }

    #[test]
    fn index_and_partition_pruning_skip_redacted_labels() {
        let redacted = StdHashSet::from(["user_email".to_string()]);
        let email = Matcher::new(MatchOp::Equal, "user_email", "alice@example.com");
        let job = Matcher::new(MatchOp::Equal, "job", "api");
        let both = Matchers::new(vec![email.clone(), job.clone()]);
        let held = index_matchers(&both, &redacted).expect("the email matcher is held back");
        assert_eq!(held.matchers, vec![job.clone()]);
        assert!(index_matchers(&both, &StdHashSet::new()).is_none());
        assert!(index_matchers(&Matchers::new(vec![job.clone()]), &redacted).is_none());
        let mut either = Matchers::empty();
        either.or_matchers = vec![vec![email], vec![job]];
        let held = index_matchers(&either, &redacted).expect("the email matcher is held back");
        assert!(held.or_matchers.is_empty());

        assert!(!keeps_filters(true, false));
        assert!(
            keeps_filters(true, true),
            "an exact index over held-back matchers"
        );
        assert!(keeps_filters(false, false));

        let filters = vec![
            (
                "user_email".to_string(),
                vec!["alice@example.com".to_string()],
            ),
            ("job".to_string(), vec!["api".to_string()]),
        ];
        assert_eq!(
            partition_filters(&filters, &redacted).as_ref(),
            &filters[1..]
        );
        assert!(matches!(
            partition_filters(&filters, &StdHashSet::new()),
            Cow::Borrowed(_)
        ));
    }
}
