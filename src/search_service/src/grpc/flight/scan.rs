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

use ::datafusion::{datasource::TableProvider, prelude::SessionContext};
use arrow_schema::DataType;
use config::{
    ALL_VALUES_COL_NAME,
    cluster::LOCAL_NODE,
    meta::{
        inverted_index::IndexOptimizeMode,
        search::{RawStreams, ScanStats},
        sql::TableReferenceExt,
        stream::{FileKey, StreamSettings, StreamType},
    },
    utils::time::now_micros,
};
use hashbrown::{HashMap, HashSet};
use infra::{
    errors::Error,
    file_list::FileId,
    schema::{
        get_stream_setting_bloom_filter_fields, get_stream_setting_fts_fields,
        get_stream_setting_index_fields, get_stream_setting_index_updated_at_for_fields,
        unwrap_stream_settings,
    },
};
use itertools::Itertools;
use proto::cluster_rpc::SearchInfo;
use rayon::slice::ParallelSliceMut;

use super::{index::IndexPlan, plan::StreamSource, redaction::ScanRedaction};
use crate::{
    datafusion::request::FlightSearchRequest,
    file_match::match_file,
    grpc::{QueryParams, storage, wal},
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    tantivy::aggregate::{IndexAggregate, prepare_aggregate},
};

/// Stream settings narrowed to the fields that exist in the query schema.
#[derive(Default)]
pub(super) struct StreamSearchSettings {
    pub(super) settings: Option<StreamSettings>,
    pub(super) stream_type: StreamType,
    pub(super) fts_fields: Vec<String>,
    pub(super) index_fields: Vec<String>,
    pub(super) bloom_fields: Vec<String>,
    /// The request's `equal_keys` filters, not the stream's partition key settings.
    pub(super) search_partition_keys: Vec<(String, String)>,
    pub(super) redaction: ScanRedaction,
    /// Columns redacted at the scan: their index terms hold raw values.
    pub(super) redacted: HashSet<String>,
    /// An FTS field is redacted, so `_all` holds raw values and cannot answer a filter.
    pub(super) fts_index_disabled: bool,
}

impl StreamSearchSettings {
    /// Keeps the index and partition pruning off every redacted column: both match raw values.
    pub(super) async fn load(
        req: &FlightSearchRequest,
        source: &StreamSource,
    ) -> Result<Self, Error> {
        let org_id = &req.query_identifier.org_id;
        let stream_name = source.stream.stream_name();
        // A missing list, e.g. from an older leader, leaves the stream redacted.
        let raw =
            RawStreams::from(req.raw_streams.clone()).contains(source.stream_type, &stream_name);
        let redaction = ScanRedaction::load(
            org_id,
            source.stream_type,
            &stream_name,
            &source.schema,
            raw,
        )
        .await?;
        let redacted: HashSet<String> = redaction.redacted_columns().into_iter().collect();
        let schema_fields: HashMap<_, _> = source
            .schema
            .fields()
            .iter()
            .map(|field| (field.name(), field))
            .collect();
        let db_schema = infra::schema::get(org_id, &stream_name, source.stream_type)
            .await
            .unwrap_or_else(|_| arrow_schema::Schema::empty());
        let settings = unwrap_stream_settings(&db_schema);
        let fts_fields = get_stream_setting_fts_fields(&settings)
            .into_iter()
            .filter(|v| {
                schema_fields
                    .get(v)
                    .map(|f| {
                        [DataType::Utf8, DataType::Utf8View, DataType::LargeUtf8]
                            .contains(f.data_type())
                    })
                    .unwrap_or_default()
            })
            .collect_vec();
        let index_fields = get_stream_setting_index_fields(&settings, source.stream_type)
            .into_iter()
            .filter(|v| schema_fields.contains_key(v) && !redacted.contains(v))
            .collect_vec();
        let bloom_fields = get_stream_setting_bloom_filter_fields(&settings)
            .into_iter()
            .filter(|v| schema_fields.contains_key(v))
            .collect_vec();
        let search_partition_keys = req
            .index_info
            .equal_keys
            .iter()
            .filter(|v| schema_fields.contains_key(&v.key) && !redacted.contains(&v.key))
            .map(|v| (v.key.to_string(), v.value.to_string()))
            .collect();
        let fts_index_disabled = fts_fields.iter().any(|f| redacted.contains(f));
        Ok(Self {
            settings,
            stream_type: source.stream_type,
            fts_fields,
            index_fields,
            bloom_fields,
            search_partition_keys,
            redaction,
            redacted,
            fts_index_disabled,
        })
    }

    /// An index shortcut returning terms of a redacted field would return raw values.
    pub(super) fn reads_redacted(&self, mode: &IndexOptimizeMode) -> bool {
        mode.referenced_fields()
            .iter()
            .any(|field| self.redacted.contains(field))
    }

    // the index cutoff only depends on the fields the query actually reads from the index
    // and we don't check the FTS fields here on purpose
    pub(super) async fn index_updated_at(&self, mode: &IndexOptimizeMode) -> i64 {
        let distinct_fields_updated_at =
            infra::db::tantivy_index::get_ttv_distinct_fields_updated_at().await;
        let index_updated_at = get_stream_setting_index_updated_at_for_fields(
            &self.settings,
            self.stream_type,
            &mode.referenced_fields(),
            distinct_fields_updated_at,
        );
        let ttv_timestamp_updated_at =
            infra::db::tantivy_index::get_ttv_timestamp_updated_at().await;
        let index_updated_at = index_updated_at.max(ttv_timestamp_updated_at);

        if matches!(
            mode,
            IndexOptimizeMode::SimpleTopN(..) | IndexOptimizeMode::SimpleMultiHistogram(..)
        ) {
            let ttv_secondary_index_updated_at =
                infra::db::tantivy_index::get_ttv_secondary_index_updated_at().await;
            return index_updated_at.max(ttv_secondary_index_updated_at);
        }

        index_updated_at
    }

    /// FTS fields `match_all` searches: `_all_values` alone once it covers `start_time`.
    pub(super) fn match_all_fts_fields(&self, start_time: i64) -> &[String] {
        if !self.fts_index_disabled
            && let Some(field) = self.fts_fields.iter().find(|f| *f == ALL_VALUES_COL_NAME)
            && self.fts_field_indexed_since(field, start_time)
        {
            std::slice::from_ref(field)
        } else {
            &self.fts_fields
        }
    }

    /// FTS fields whose terms are in `_all` for every row at or after `start_time`.
    pub(super) fn fts_fields_indexed_since(&self, start_time: i64) -> HashSet<String> {
        // `_all` built from `_all_values` alone omits long strings, so it cannot prune LIKE
        if self.fts_index_disabled || self.fts_fields.iter().any(|f| f == ALL_VALUES_COL_NAME) {
            return HashSet::new();
        }
        self.fts_fields
            .iter()
            .filter(|field| {
                // a field that is also a secondary index keeps its terms out of `_all`
                !self.index_fields.contains(*field)
                    && self.fts_field_indexed_since(field, start_time)
            })
            .cloned()
            .collect()
    }

    fn fts_field_indexed_since(&self, field: &String, start_time: i64) -> bool {
        get_stream_setting_index_updated_at_for_fields(
            &self.settings,
            self.stream_type,
            std::slice::from_ref(field),
            0,
        ) <= start_time
    }
}

/// Object-storage files whose aggregate is answered without a storage scan.
#[derive(Default)]
pub(super) struct PrecomputedAggregates {
    pub(super) metadata_count_files: Vec<FileKey>,
    pub(super) index_aggregate: Option<IndexAggregate>,
}

/// Also returns the files left for the storage scan, `None` when the request has no file ids, and
/// how many files of the request were not found.
pub(super) async fn split_scan_files(
    query: &Arc<QueryParams>,
    req: &FlightSearchRequest,
    settings: &StreamSearchSettings,
    index: &IndexPlan,
    scan_stats: &mut ScanStats,
) -> Result<(PrecomputedAggregates, Option<Vec<FileKey>>, usize), Error> {
    if req.search_info.file_id_list.is_empty() {
        return Ok((PrecomputedAggregates::default(), None, 0));
    }
    let trace_id = query.trace_id.as_str();
    let (mut scan_files, missing_files, file_list_took) =
        get_file_list_by_ids(query, settings, &file_ids_with_day(&req.search_info)).await?;
    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] flight->search in: part_id: {}, get file_list by ids, files: {}, took: {file_list_took} ms",
                req.query_identifier.partition,
                scan_files.len()
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("flight:do_get::search get file_list by ids".to_string())
                .search_role("follower".to_string())
                .duration(file_list_took)
                .build()
        )
    );

    let mut metadata_count_files = Vec::new();
    if index.use_metadata_count() {
        (metadata_count_files, scan_files) =
            split_metadata_count_files(scan_files, query.time_range);
        if !metadata_count_files.is_empty() {
            log::info!(
                "[trace_id {trace_id}] flight->search: metadata count files: {}, remaining storage files: {}",
                metadata_count_files.len(),
                scan_files.len()
            );
        }
    }

    let mut index_aggregate = None;
    if let Some(mode) = index.aggregate_mode() {
        let start = std::time::Instant::now();
        let index_updated_at = settings.index_updated_at(mode).await;
        // TODO: support IndexOptimizeMode::SimpleDistinct for add timestamp
        // filter to tantivy search
        let distinct_range =
            matches!(mode, IndexOptimizeMode::SimpleDistinct(..)).then_some(query.time_range);
        let index_files;
        (index_files, scan_files) =
            split_file_list_by_time_range(scan_files, index_updated_at, distinct_range);
        log::info!(
            "{}",
            search_inspector_fields(
                format!(
                    "[trace_id {trace_id}] flight->search: handle tantivy optimize, tantivy files: {}, datafusion files: {}",
                    index_files.len(),
                    scan_files.len()
                ),
                SearchInspectorFieldsBuilder::new()
                    .trace_id(trace_id.to_string())
                    .node_name(LOCAL_NODE.name.clone())
                    .component("flight:do_get::search handle tantivy optimize".to_string())
                    .search_role("follower".to_string())
                    .duration(start.elapsed().as_millis() as usize)
                    .build()
            )
        );
        if !index_files.is_empty() {
            let start = std::time::Instant::now();
            let prepared = prepare_aggregate(
                query.clone(),
                index_files,
                index.condition.clone(),
                mode.clone(),
            )
            .await;
            log::info!(
                "[trace_id {trace_id}] flight->search: index aggregate, answered files: {}, fallback files: {}, took: {} ms",
                prepared
                    .answered
                    .as_ref()
                    .map_or(0, |answered| answered.files.len()),
                prepared.fallback_files.len(),
                start.elapsed().as_millis(),
            );
            scan_files.extend(prepared.fallback_files);
            index_aggregate = prepared.answered;
            scan_stats.idx_took += prepared.took as i64;
        }
    }

    let aggregates = PrecomputedAggregates {
        metadata_count_files,
        index_aggregate,
    };
    Ok((aggregates, Some(scan_files), missing_files))
}

pub(super) async fn collect_table_providers(
    query: &Arc<QueryParams>,
    ctx: &SessionContext,
    source: &StreamSource,
    settings: &StreamSearchSettings,
    index: &IndexPlan,
    scan_files: Option<Vec<FileKey>>,
    scan_stats: &mut ScanStats,
) -> Result<Vec<Arc<dyn TableProvider>>, Error> {
    let trace_id = query.trace_id.as_str();
    let file_stats_cache = ctx.runtime_env().cache_manager.get_file_statistic_cache();
    let mut tables = Vec::new();

    if let Some(files) = scan_files {
        let start = std::time::Instant::now();
        let (tbls, stats, _) = storage::search(
            query.clone(),
            source.schema.clone(),
            &files,
            source.sort_order,
            file_stats_cache,
            index.scan_condition(),
            settings.bloom_fields.clone(),
            index.scan_mode(),
        )
        .await
        .inspect_err(|e| {
            log::error!("[trace_id {trace_id}] flight->search: search storage parquet error: {e}")
        })?;
        log::info!(
            "{}",
            search_inspector_fields(
                format!(
                    "[trace_id {trace_id}] flight->search: storage search completed, {} files",
                    files.len()
                ),
                SearchInspectorFieldsBuilder::new()
                    .trace_id(trace_id.to_string())
                    .node_name(LOCAL_NODE.name.clone())
                    .component("flight:do_get::search storage search".to_string())
                    .search_role("follower".to_string())
                    .duration(start.elapsed().as_millis() as usize)
                    .build()
            )
        );
        tables.extend(tbls);
        scan_stats.add(&stats);
    }

    if !LOCAL_NODE.is_ingester() {
        return Ok(tables);
    }

    // search in WAL memory first to capture the snapshot_time
    let (tbls, stats, memtable_ids) = wal::search_memtable(
        query.clone(),
        source.schema.clone(),
        &settings.search_partition_keys,
        source.sort_order,
        index.scan_condition(),
    )
    .await
    .inspect_err(|e| {
        log::error!("[trace_id {trace_id}] flight->search: search wal memtable error: {e:?}")
    })?;
    tables.extend(tbls);
    scan_stats.add(&stats);

    // Now search in WAL parquet with snapshot_time filter
    let (tbls, stats, _) = wal::search_parquet(
        query.clone(),
        source.schema.clone(),
        &settings.search_partition_keys,
        source.sort_order,
        index.scan_condition(),
        memtable_ids,
    )
    .await
    .inspect_err(|e| {
        log::error!("[trace_id {trace_id}] flight->search: search wal parquet error: {e}")
    })?;
    tables.extend(tbls);
    scan_stats.add(&stats);

    Ok(tables)
}

pub(super) fn collect_stats(files: &[FileKey]) -> ScanStats {
    let mut scan_stats = ScanStats::new();
    scan_stats.files = files.len() as i64;
    for file in files.iter() {
        scan_stats.records += file.meta.records;
        scan_stats.original_size += file.meta.original_size;
        scan_stats.compressed_size += file.meta.compressed_size;
        scan_stats.idx_scan_size += file.meta.index_size;
    }
    scan_stats
}

/// Days that do not pair up with the ids, as from an older leader, are left unknown.
fn file_ids_with_day(search_info: &SearchInfo) -> Vec<FileId> {
    let ids = &search_info.file_id_list;
    let days = &search_info.file_day_list;
    let paired = days.len() == ids.len();
    ids.iter()
        .enumerate()
        .map(|(i, &id)| FileId {
            id,
            day: if paired { days[i] } else { 0 },
            ..Default::default()
        })
        .collect()
}

/// The leader lists a joined enrichment table from its start, so its files can be older than the
/// query's range.
async fn lookup_range(query: &QueryParams) -> (i64, i64) {
    let (start, end) = query.time_range;
    if query.stream_type != StreamType::EnrichmentTables {
        return (start, end);
    }
    let table_start =
        infra::table::enrichment_tables::get_start_time(&query.org_id, &query.stream_name).await;
    (start.min(table_start), end.max(now_micros()))
}

#[tracing::instrument(skip_all, fields(org_id = query.org_id, stream_name = query.stream_name))]
async fn get_file_list_by_ids(
    query: &QueryParams,
    settings: &StreamSearchSettings,
    ids: &[FileId],
) -> Result<(Vec<FileKey>, usize, usize), Error> {
    let start = std::time::Instant::now();
    let time_range = Some(lookup_range(query).await);
    let partition_keys = settings
        .settings
        .as_ref()
        .map_or(&[][..], |settings| &settings.partition_keys);
    let (file_list, missing_files) = crate::file_list::query_by_ids(
        &query.trace_id,
        &query.org_id,
        query.stream_type,
        &query.stream_name,
        time_range,
        ids,
    )
    .await?;

    let mut files = Vec::with_capacity(file_list.len());
    for file in file_list {
        if match_file(
            &query.org_id,
            query.stream_type,
            &query.stream_name,
            time_range,
            &file,
            partition_keys,
            &settings.search_partition_keys,
        )
        .await
        {
            files.push(file);
        }
    }
    files.par_sort_unstable_by(|a, b| a.key.cmp(&b.key));
    files.dedup_by(|a, b| a.key == b.key);
    Ok((files, missing_files, start.elapsed().as_millis() as usize))
}

fn split_metadata_count_files(
    file_list: Vec<FileKey>,
    time_range: (i64, i64),
) -> (Vec<FileKey>, Vec<FileKey>) {
    file_list
        .into_iter()
        .partition(|file| file.meta.min_ts >= time_range.0 && file.meta.max_ts < time_range.1)
}

fn split_file_list_by_time_range(
    file_list: Vec<FileKey>,
    index_updated_at: i64,
    time_range: Option<(i64, i64)>,
) -> (Vec<FileKey>, Vec<FileKey>) {
    file_list.into_iter().partition(|file| {
        file.meta.min_ts >= index_updated_at
            && file.meta.index_size > 0
            && time_range
                .is_none_or(|(start, end)| file.meta.min_ts >= start && file.meta.max_ts < end)
    })
}

#[cfg(test)]
mod tests {
    use config::{
        meta::stream::{EnrichmentTableMetaStreamStats, FileMeta},
        utils::time::BASE_TIME,
    };
    use infra::table::enrichment_tables::ENRICHMENT_TABLE_META_STREAM_STATS_KEY;

    use super::*;

    fn make_file(min_ts: i64, max_ts: i64, index_size: i64) -> FileKey {
        FileKey {
            meta: FileMeta {
                min_ts,
                max_ts,
                index_size,
                records: 10,
                original_size: 100,
                compressed_size: 50,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    /// A search of the last minutes joins an enrichment table that was uploaded long before.
    #[tokio::test]
    async fn test_enrichment_files_older_than_the_query_are_found() {
        const TS: i64 = 1_700_000_000_000_000;
        infra::db_init().await.unwrap();
        let mut file = make_file(TS, TS + 1, 0);
        let table = format!("t{}", config::ider::uuid());
        file.key = format!("files/old_upload/enrichment_tables/{table}/2023/11/14/22/a.parquet");
        infra::file_list::batch_add(&[file]).await.unwrap();
        let whole = (BASE_TIME.timestamp_micros(), now_micros());
        let ids =
            infra::file_list::query_ids("old_upload", StreamType::EnrichmentTables, &table, whole)
                .await
                .unwrap();
        assert_eq!(ids.len(), 1);

        let query = QueryParams {
            trace_id: "enrich".to_string(),
            org_id: "old_upload".to_string(),
            stream: table.clone().into(),
            stream_type: StreamType::EnrichmentTables,
            stream_name: table.clone(),
            time_range: (now_micros() - 900_000_000, now_micros()),
            work_group: None,
        };
        // Without stats the lookup starts at the oldest time there is, with them at the table's.
        let stats = EnrichmentTableMetaStreamStats {
            start_time: TS,
            ..Default::default()
        };
        // An older leader sends no day, so only the time range can find the file.
        let ids = [FileId {
            id: ids[0].id,
            ..Default::default()
        }];
        for start in [whole.0, TS] {
            assert_eq!(lookup_range(&query).await.0, start);
            let (files, missing_files, _) = get_file_list_by_ids(&query, &Default::default(), &ids)
                .await
                .unwrap();
            assert_eq!((files.len(), missing_files), (1, 0));
            let key = format!("{ENRICHMENT_TABLE_META_STREAM_STATS_KEY}/old_upload/{table}");
            let value = serde_json::to_vec(&stats).unwrap().into();
            let db = infra::db::get_db().await;
            db.put(&key, value, false, None).await.unwrap();
        }
    }

    #[test]
    fn test_file_ids_with_day_pairs_or_leaves_days_unknown() {
        for (days, expected) in [
            (vec![20453, 0, 20454], [20453, 0, 20454]),
            // an older leader sends no days
            (vec![], [0, 0, 0]),
            (vec![20453, 20454], [0, 0, 0]),
        ] {
            let files = file_ids_with_day(&SearchInfo {
                file_id_list: vec![7, 8, 9],
                file_day_list: days.clone(),
                ..Default::default()
            });
            assert_eq!(files.iter().map(|f| f.id).collect_vec(), [7, 8, 9]);
            assert_eq!(
                files.iter().map(|f| f.day).collect_vec(),
                expected,
                "{days:?}"
            );
        }
    }

    #[test]
    fn test_split_file_list_empty() {
        let (tantivy, datafusion) = split_file_list_by_time_range(vec![], 0, None);
        assert!(tantivy.is_empty());
        assert!(datafusion.is_empty());
    }

    #[test]
    fn test_split_file_list_all_tantivy() {
        let files = vec![make_file(100, 200, 512), make_file(300, 400, 1024)];
        let (tantivy, datafusion) = split_file_list_by_time_range(files, 0, None);
        assert_eq!(tantivy.len(), 2);
        assert!(datafusion.is_empty());
    }

    #[test]
    fn test_split_file_list_no_index_goes_to_datafusion() {
        let files = vec![make_file(100, 200, 0)]; // index_size == 0
        let (tantivy, datafusion) = split_file_list_by_time_range(files, 0, None);
        assert!(tantivy.is_empty());
        assert_eq!(datafusion.len(), 1);
    }

    #[test]
    fn test_split_file_list_before_index_updated_at() {
        let files = vec![make_file(100, 200, 512)];
        let (tantivy, datafusion) = split_file_list_by_time_range(files, 500, None);
        assert!(tantivy.is_empty());
        assert_eq!(datafusion.len(), 1);
    }

    #[test]
    fn test_split_file_list_distinct_range_excludes_end_boundary() {
        let files = vec![
            make_file(100, 199, 512), // fully in [100, 200)
            make_file(100, 200, 512), // has a record at the exclusive end
            make_file(99, 150, 512),  // starts before the range
        ];

        let (tantivy, datafusion) = split_file_list_by_time_range(files, 0, Some((100, 200)));

        assert_eq!(tantivy.len(), 1);
        assert_eq!(tantivy[0].meta.max_ts, 199);
        assert_eq!(datafusion.len(), 2);
    }

    #[test]
    fn test_split_file_list_for_metadata_count_only_full_range_files() {
        let files = vec![
            make_file(100, 199, 0), // fully in [100, 200)
            make_file(99, 150, 0),  // overlaps the start boundary
            make_file(150, 200, 0), // touches the exclusive end boundary
        ];

        let (metadata, scan) = split_metadata_count_files(files, (100, 200));

        assert_eq!(metadata.len(), 1);
        assert_eq!(metadata[0].meta.min_ts, 100);
        assert_eq!(metadata[0].meta.max_ts, 199);
        assert_eq!(scan.len(), 2);
    }

    #[test]
    fn test_collect_stats_empty() {
        let stats = collect_stats(&[]);
        assert_eq!(stats.files, 0);
        assert_eq!(stats.records, 0);
        assert_eq!(stats.original_size, 0);
        assert_eq!(stats.compressed_size, 0);
        assert_eq!(stats.idx_scan_size, 0);
    }

    #[test]
    fn test_collect_stats_aggregates() {
        let files = vec![make_file(0, 100, 10), make_file(100, 200, 20)];
        let stats = collect_stats(&files);
        assert_eq!(stats.files, 2);
        assert_eq!(stats.records, 20); // 10 + 10
        assert_eq!(stats.original_size, 200); // 100 + 100
        assert_eq!(stats.compressed_size, 100); // 50 + 50
        assert_eq!(stats.idx_scan_size, 30); // 10 + 20
    }
}
