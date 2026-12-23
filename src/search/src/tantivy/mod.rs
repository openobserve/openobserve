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

pub mod aggregate;
pub mod cache;
mod partition;
mod pruner;
mod result;
pub mod search;
mod warm;

use std::{ops::Bound, sync::Arc};

use arrow::{
    buffer::{BooleanBuffer, MutableBuffer},
    util::bit_util,
};
use config::{
    INDEX_FIELD_NAME_FOR_ALL, TIMESTAMP_COL_NAME,
    cluster::LOCAL_NODE,
    get_config,
    memory::{MemoryConsumer, memory_budget},
    meta::{
        inverted_index::IndexOptimizeMode,
        search::ScanStats,
        stream::{FileKey, FileSelection, StreamType},
    },
    metrics::{self, QUERY_PARQUET_CACHE_RATIO_NODE},
    tantivy::tokenizer::{CollectType, O2_TOKENIZER, o2_tokenizer_build},
    utils::{inverted_index::to_tantivy_name, size::bytes_to_human_readable},
};
use futures::{StreamExt, stream};
use hashbrown::{HashMap, HashSet};
use infra::{cache::file_data, errors::Error};
use itertools::Itertools;
pub use result::{TantivyMultiResult, TantivyMultiResultBuilder};
pub use search::TantivyResult;
use tantivy::{
    Directory, ReloadPolicy, SegmentReader, Term,
    query::{BooleanQuery, Occur, RangeQuery},
    schema::Schema,
};
use tantivy_utils::puffin_directory::{
    caching_directory::CachingDirectory, footer_cache::FooterCache, reader::PuffinDirReader,
};
use tokio::sync::Semaphore;

use self::{
    cache::{self as tantivy_result_cache, CacheEntry},
    partition::partition_tantivy_files,
    warm::WarmPlan,
};
use crate::{
    file_cache::{cache_files, calc_target_partitions},
    index::IndexCondition,
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    types::QueryParams,
};

/// Filter file list using tantivy index; a file's selection records whether the
/// index decided its rows exactly.
#[tracing::instrument(name = "service:search:grpc:storage:tantivy_search", skip_all)]
pub async fn tantivy_search(
    query: Arc<QueryParams>,
    file_list: &mut Vec<FileKey>,
    index_condition: Option<IndexCondition>,
    idx_optimize_mode: Option<IndexOptimizeMode>,
) -> Result<(usize, TantivyMultiResult), Error> {
    let start = std::time::Instant::now();
    let cfg = get_config();
    let trace_id = &query.trace_id;

    // Cache the corresponding Index files
    let mut scan_stats = ScanStats::new();
    let mut file_list_map = file_list
        .drain(..)
        .map(|f| (f.key.clone(), f))
        .collect::<HashMap<_, _>>();
    let index_file_names = file_list_map
        .iter()
        .filter_map(|(_, f)| {
            scan_stats.compressed_size += f.meta.index_size;
            if f.meta.index_size > 0 {
                to_tantivy_name(&f.key).map(|ttv_file| (ttv_file, f.clone()))
            } else {
                None
            }
        })
        .collect_vec();
    scan_stats.querier_files = index_file_names.len() as i64;
    let (cache_type, cache_hits, cache_misses) = cache_files(
        &query.trace_id,
        &index_file_names
            .iter()
            .map(|(ttv_file, f)| (f.id, &f.account, ttv_file, f.meta.index_size, f.meta.max_ts))
            .collect_vec(),
        &mut scan_stats,
        "index",
    )
    .await;

    // report cache hit and miss metrics
    metrics::QUERY_DISK_CACHE_HIT_COUNT
        .with_label_values(&[query.org_id.as_str(), query.stream_type.as_str(), "index"])
        .inc_by(cache_hits);
    metrics::QUERY_DISK_CACHE_MISS_COUNT
        .with_label_values(&[query.org_id.as_str(), query.stream_type.as_str(), "index"])
        .inc_by(cache_misses);

    let cached_ratio = (scan_stats.querier_memory_cached_files
        + scan_stats.querier_disk_cached_files) as f64
        / scan_stats.querier_files as f64;

    let download_msg = if cache_type == file_data::CacheType::None {
        "".to_string()
    } else {
        format!(" downloading others into {cache_type:?} in background,")
    };
    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] search->tantivy: stream {}/{}/{}, load tantivy index files {}, index size: {}, memory cached {}, disk cached {}, cached ratio {}%,{download_msg} took: {} ms",
                query.org_id,
                query.stream_type,
                query.stream_name,
                scan_stats.querier_files,
                bytes_to_human_readable(scan_stats.compressed_size as f64),
                scan_stats.querier_memory_cached_files,
                scan_stats.querier_disk_cached_files,
                (cached_ratio * 100.0) as usize,
                start.elapsed().as_millis()
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(query.trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("tantivy load files".to_string())
                .search_role("follower".to_string())
                .duration(start.elapsed().as_millis() as usize)
                .desc(format!(
                    "load tantivy index files {}, memory cached {}, disk cached {}",
                    scan_stats.querier_files,
                    scan_stats.querier_memory_cached_files,
                    scan_stats.querier_disk_cached_files,
                ))
                .build()
        )
    );

    if scan_stats.querier_files > 0 {
        QUERY_PARQUET_CACHE_RATIO_NODE
            .with_label_values(&[&query.org_id, &StreamType::Index.to_string()])
            .observe(cached_ratio);
    }

    let target_partitions =
        calc_target_partitions(cfg.limit.cpu_num, cfg.limit.query_thread_num, cached_ratio);

    log::info!(
        "[trace_id {trace_id}] search->tantivy: session target_partitions: {target_partitions}",
    );

    let search_start = std::time::Instant::now();
    if file_list_map.len() != index_file_names.len() {
        log::info!(
            "[trace_id {trace_id}] search->tantivy: {} of {} files have no tantivy index, the filter will be added back to datafusion for them",
            file_list_map.len() - index_file_names.len(),
            file_list_map.len(),
        );
    }
    let time_range = query.time_range;
    let index_parquet_files = index_file_names.into_iter().map(|(_, f)| f).collect_vec();
    let index_parquet_files =
        partition_tantivy_files(index_parquet_files, &idx_optimize_mode, target_partitions);

    let mut no_more_files = false;
    let mut tantivy_result_builder =
        TantivyMultiResultBuilder::new(&idx_optimize_mode, &index_parquet_files);
    let group_num = index_parquet_files.first().unwrap_or(&vec![]).len();
    let max_group_len = index_parquet_files.len();

    log::info!(
        "[trace_id {trace_id}] search->tantivy: target_partitions: {target_partitions}, group_num: {group_num}, max_group_len: {max_group_len}",
    );

    for (group_id, file_group) in index_parquet_files.into_iter().enumerate() {
        if no_more_files {
            // delete the rest of the files
            for file in file_group {
                file_list_map.remove(&file.key);
            }
            continue;
        }

        // Spawn a task for each group of files get row_id from index
        let mut tasks = Vec::new();
        let semaphore = Arc::new(Semaphore::new(target_partitions));
        for file in file_group {
            let trace_id = query.trace_id.to_string();
            let index_condition_clone = index_condition.clone();
            let idx_optimize_rule_clone = idx_optimize_mode.clone();
            let semaphore_clone = semaphore.clone();
            let file_key = file.key.clone();
            let task = tokio::task::spawn(async move {
                let permit = semaphore_clone.acquire_owned().await.unwrap();
                let ret = search_tantivy_index(
                    &trace_id,
                    time_range,
                    index_condition_clone,
                    idx_optimize_rule_clone,
                    &file,
                )
                .await;
                drop(permit);
                match ret {
                    Ok(ret) => Ok(ret),
                    Err(e) => {
                        log::error!(
                            "[trace_id {trace_id}] search->tantivy: error filtering via index: {}, index_size: {}, error: {e:?}",
                            file.key,
                            file.meta.index_size,
                        );
                        Err(e)
                    }
                }
            });
            tasks.push(async move {
                task.await.unwrap_or_else(|e| {
                    Err(anyhow::anyhow!("index task for {file_key} failed: {e}"))
                })
            })
        }

        let mut tasks = stream::iter(tasks).buffer_unordered(target_partitions);
        while let Some(result) = tasks.next().await {
            // Each result corresponds to a file in the file list
            match result {
                Ok((file_name, result, is_superset)) => {
                    match result {
                        TantivyResult::RowIdsSelection(row_ids) => {
                            let matched = row_ids.count_set_bits() as u64;
                            tantivy_result_builder.add_row_nums(matched);
                            let file = file_list_map.get_mut(&file_name).unwrap();
                            file.with_selection(FileSelection::Rows {
                                rows: row_ids,
                                exact: !is_superset,
                            });
                        }
                        TantivyResult::SelectCandidates(candidates) => {
                            tantivy_result_builder.add_select_candidates(file_name, candidates);
                        }
                        TantivyResult::NoMatch => {
                            file_list_map.remove(&file_name);
                        }
                        TantivyResult::Undecided => {}
                        TantivyResult::Count(count) => {
                            tantivy_result_builder.add_count(count as u64);
                            file_list_map.remove(&file_name); // maybe we do not need to remove it?
                        }
                        TantivyResult::Histogram(histogram) => {
                            tantivy_result_builder.add_histogram(histogram);
                            file_list_map.remove(&file_name);
                        }
                        TantivyResult::MultiHistogram(multi_histogram) => {
                            tantivy_result_builder.add_multi_histogram(multi_histogram);
                            file_list_map.remove(&file_name);
                        }
                        TantivyResult::TopN(top_n) => {
                            tantivy_result_builder.add_top_n(top_n);
                            file_list_map.remove(&file_name);
                        }
                        TantivyResult::Distinct(distinct) => {
                            tantivy_result_builder.add_distinct(distinct);
                            file_list_map.remove(&file_name);
                        }
                        TantivyResult::RowIds(_) => {
                            unreachable!("RowIds should not be returned");
                        }
                    }
                }
                Err(e) => {
                    log::error!(
                        "[trace_id {trace_id}] search->tantivy: error filtering via index. Keep file to search, error: {e}"
                    );
                    continue;
                }
            }
        }
        // only for simple select, stop when reach the limit
        if tantivy_result_builder.should_prune_remaining_groups(trace_id, group_id) {
            no_more_files = true;
        }
    }

    // get the result; for simple select finalizes the global top-n
    let tantivy_result = tantivy_result_builder.build(trace_id, &mut file_list_map);

    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] search->tantivy: total hits for index_condition: {index_condition:?} found {tantivy_result}, file_num: {}, took: {} ms",
                file_list_map.len(),
                search_start.elapsed().as_millis()
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(query.trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("tantivy search".to_string())
                .search_role("follower".to_string())
                .duration(search_start.elapsed().as_millis() as usize)
                .desc(format!(
                    "found {tantivy_result}, file_num: {}",
                    file_list_map.len(),
                ))
                .build()
        )
    );

    file_list.extend(file_list_map.into_values());
    Ok((start.elapsed().as_millis() as usize, tantivy_result))
}

pub async fn get_tantivy_directory(
    file_account: &str,
    file_name: &str,
    file_size: i64,
) -> anyhow::Result<PuffinDirReader> {
    let file_account = file_account.to_string();
    let source = object_store::ObjectMeta {
        location: file_name.into(),
        last_modified: *config::utils::time::BASE_TIME,
        size: file_size as u64,
        e_tag: None,
        version: None,
    };
    Ok(PuffinDirReader::from_path(file_account, source).await?)
}

/// Returns (file_key, result, is_superset). When is_superset is true the index also matched rows
/// the filter drops, so the filter has to be added back to datafusion.
async fn search_tantivy_index(
    trace_id: &str,
    time_range: (i64, i64),
    index_condition: Option<IndexCondition>,
    idx_optimize_rule: Option<IndexOptimizeMode>,
    parquet_file: &FileKey,
) -> anyhow::Result<(String, TantivyResult, bool)> {
    let file_account = parquet_file.account.clone();
    let Some(ttv_file_name) = to_tantivy_name(&parquet_file.key) else {
        return Err(anyhow::anyhow!(
            "[trace_id {trace_id}] search->storage: Unable to find tantivy index files for parquet file {}",
            parquet_file.key.clone()
        ));
    };

    // when the file is not fully within the time range, add a timestamp filter
    let (start_time, end_time) = time_range;
    let file_in_range =
        parquet_file.meta.min_ts >= start_time && parquet_file.meta.max_ts < end_time;
    let cfg = get_config();
    let mut cache_key = String::new();
    if memory_budget().is_enabled(MemoryConsumer::IndexResultCache) && file_in_range {
        metrics::TANTIVY_RESULT_CACHE_REQUESTS_TOTAL
            .with_label_values::<&str>(&[])
            .inc();
        cache_key = generate_cache_key(&index_condition, &idx_optimize_rule, parquet_file);
        if let Some(result) = tantivy_result_cache::GLOBAL_CACHE.get(&cache_key) {
            metrics::TANTIVY_RESULT_CACHE_HITS_TOTAL
                .with_label_values::<&str>(&[])
                .inc();
            return Ok((parquet_file.key.to_string(), result, false));
        }
    }

    // open the tantivy index
    log::debug!("[trace_id {trace_id}] init cache for tantivy file: {ttv_file_name}");

    let puffin_dir = Arc::new(
        get_tantivy_directory(&file_account, &ttv_file_name, parquet_file.meta.index_size).await?,
    );
    let footer_cache = FooterCache::from_directory(puffin_dir.clone(), &ttv_file_name).await?;
    let cache_dir = CachingDirectory::new_with_cacher(puffin_dir, Arc::new(footer_cache));
    let reader_directory: Box<dyn Directory> = Box::new(cache_dir);

    let index = tantivy::Index::open(reader_directory)?;
    index
        .tokenizers()
        .register(O2_TOKENIZER, o2_tokenizer_build(CollectType::Search));
    let reader = index
        .reader_builder()
        .reload_policy(ReloadPolicy::Manual)
        .num_warming_threads(0)
        .try_into()?;
    let tantivy_index = Arc::new(index);
    let tantivy_reader = Arc::new(reader);

    let searcher = tantivy_reader.searcher();
    let tantivy_schema = tantivy_index.schema();
    let fts_field = tantivy_schema.get_field(INDEX_FIELD_NAME_FOR_ALL).ok();

    // check if the index has multiple segments
    if tantivy_index.searchable_segment_metas()?.len() > 1 {
        return Err(anyhow::anyhow!(
            "one tantivy file should only have one segment"
        ));
    }

    // generate the tantivy query
    let mut condition: IndexCondition =
        index_condition.ok_or_else(|| anyhow::anyhow!("IndexCondition not found"))?;
    let aggregate_mode = idx_optimize_rule
        .as_ref()
        .filter(|mode| mode.is_aggregate());
    let is_partly_indexed = {
        let mut fields = condition.get_term_fields();
        fields.extend(
            aggregate_mode
                .iter()
                .flat_map(|mode| mode.referenced_fields()),
        );
        let partial = partly_indexed_fields(searcher.segment_reader(0), &tantivy_schema, fields)?;
        condition.remove_conditions_on(&partial);
        !partial.is_empty()
    };
    if is_partly_indexed && (aggregate_mode.is_some() || condition.is_empty()) {
        return Ok((parquet_file.key.clone(), TantivyResult::Undecided, true));
    }
    let (mut query, has_missing_fields) =
        condition.to_tantivy_query(trace_id, tantivy_schema.clone(), fts_field)?;
    let has_skipped_conditions = has_missing_fields || is_partly_indexed;

    if let Some(mode) = aggregate_mode {
        anyhow::ensure!(
            !has_skipped_conditions,
            "aggregate query skipped index conditions"
        );
        for field in mode.referenced_fields() {
            tantivy_schema.get_field(&field)?;
        }
    }

    let null_sensitive_fields = condition.null_sensitive_fields(idx_optimize_rule.as_ref());
    let null_is_ambiguous = has_ambiguous_null(
        searcher.segment_reader(0),
        &tantivy_schema,
        null_sensitive_fields,
    )
    .await?;
    if null_is_ambiguous && aggregate_mode.is_some() {
        return Ok((parquet_file.key.clone(), TantivyResult::Undecided, true));
    }
    let is_superset = has_skipped_conditions || null_is_ambiguous;

    if !file_in_range && let Ok(ts_field) = tantivy_schema.get_field(TIMESTAMP_COL_NAME) {
        let ts_range = RangeQuery::new(
            Bound::Included(Term::from_field_i64(ts_field, start_time)),
            Bound::Excluded(Term::from_field_i64(ts_field, end_time)),
        );
        query = Box::new(BooleanQuery::new(vec![
            (Occur::Must, query),
            (Occur::Must, Box::new(ts_range)),
        ]));
    }

    WarmPlan::build(
        &condition,
        query.as_ref(),
        &idx_optimize_rule,
        &tantivy_schema,
        file_in_range,
        is_superset,
    )
    .execute(searcher.segment_reader(0))
    .await?;

    // search the index
    let file_min_ts = parquet_file.meta.min_ts;
    let file_max_ts = parquet_file.meta.max_ts;
    let res = tokio::task::spawn_blocking(move || match idx_optimize_rule.clone() {
        None => TantivyResult::handle_matched_docs(&searcher, query),
        Some(IndexOptimizeMode::SimpleSelect(limit, ascend)) => {
            if is_superset {
                TantivyResult::handle_matched_docs(&searcher, query)
            } else {
                TantivyResult::handle_simple_select(&searcher, query, limit, ascend)
            }
        }
        Some(IndexOptimizeMode::SimpleCount) => {
            TantivyResult::handle_simple_count(&searcher, query)
        }
        Some(IndexOptimizeMode::SimpleHistogram(..)) => TantivyResult::handle_simple_histogram(
            &searcher,
            query,
            &condition,
            idx_optimize_rule.unwrap(),
            file_in_range,
            file_min_ts,
            file_max_ts,
        ),
        Some(IndexOptimizeMode::SimpleMultiHistogram(
            min_value,
            max_value,
            bucket_width,
            ts_offset,
            breakdown_field,
        )) => TantivyResult::handle_simple_multi_histogram(
            &searcher,
            query,
            min_value,
            max_value,
            bucket_width,
            ts_offset,
            &breakdown_field,
        ),
        Some(IndexOptimizeMode::SimpleTopN(fields, limit, ascend)) => {
            TantivyResult::handle_simple_top_n(&searcher, query, &fields, limit, ascend)
        }
        Some(IndexOptimizeMode::SimpleDistinct(field, limit, ascend)) => {
            TantivyResult::handle_simple_distinct(&searcher, &condition, &field, limit, ascend)
        }
    })
    .await??;

    let key = parquet_file.key.to_string();
    let result = match res {
        TantivyResult::Count(count) => TantivyResult::Count(count),
        TantivyResult::Histogram(histogram) => TantivyResult::Histogram(histogram),
        TantivyResult::MultiHistogram(multi_histogram) => {
            TantivyResult::MultiHistogram(multi_histogram)
        }
        TantivyResult::TopN(top_n) => TantivyResult::TopN(top_n),
        TantivyResult::Distinct(distinct) => TantivyResult::Distinct(distinct),
        TantivyResult::RowIds(row_ids) => {
            let max_doc_id = row_ids.iter().copied().max();
            match guard_matched_rows(parquet_file, row_ids.len(), max_doc_id)? {
                Some(result) => result,
                None => TantivyResult::RowIdsSelection(Arc::new(selection_from_row_ids(
                    parquet_file.meta.records as usize,
                    row_ids.iter().copied(),
                ))),
            }
        }
        TantivyResult::SelectCandidates(candidates) => {
            let max_doc_id = candidates.iter().map(|(_, doc_id)| *doc_id).max();
            match guard_matched_rows(parquet_file, candidates.len(), max_doc_id)? {
                Some(result) => result,
                None => TantivyResult::SelectCandidates(candidates),
            }
        }
        TantivyResult::RowIdsSelection(_) | TantivyResult::NoMatch | TantivyResult::Undecided => {
            unreachable!("unsupported tantivy search result in search_tantivy_index")
        }
    };

    if matches!(result, TantivyResult::NoMatch) {
        return Ok((key, result, false));
    }

    if !cache_key.is_empty()
        && !is_superset
        && result.get_memory_size() < cfg.memory.index.result_cache_max_entry_size
    {
        let entry = get_cache_entry(result.clone());
        tantivy_result_cache::GLOBAL_CACHE.put(cache_key, entry);
    }
    Ok((key, result, is_superset))
}

/// The `fields` with a row missing from their terms: tantivy drops a term over `MAX_TOKEN_LEN`.
/// Every row has one term per field, so the counts differ only when a term was dropped.
fn partly_indexed_fields(
    segment: &SegmentReader,
    schema: &Schema,
    fields: HashSet<String>,
) -> anyhow::Result<HashSet<String>> {
    let mut partial = HashSet::new();
    for name in fields {
        let Ok(field) = schema.get_field(&name) else {
            continue;
        };
        if segment.inverted_index(field)?.total_num_tokens() != u64::from(segment.max_doc()) {
            partial.insert(name);
        }
    }
    Ok(partial)
}

/// Whether the file holds NULL or `""` in one of `fields`. Both are indexed as the term `""`,
/// so a dictionary without that term proves that the file has neither.
async fn has_ambiguous_null(
    segment: &SegmentReader,
    schema: &Schema,
    fields: Option<HashSet<String>>,
) -> anyhow::Result<bool> {
    let Some(fields) = fields else {
        return Ok(true);
    };
    for field in fields {
        // conditions on a field this index lacks are skipped and applied by the scan
        let Ok(field) = schema.get_field(&field) else {
            continue;
        };
        let empty = Term::from_field_text(field, "");
        if segment
            .inverted_index(field)?
            .doc_freq_async(&empty)
            .await?
            > 0
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Returns `Some(NoMatch)` when there is nothing to select, and an error when
/// a doc id is out of range.
fn guard_matched_rows(
    parquet_file: &FileKey,
    matched: usize,
    max_doc_id: Option<u32>,
) -> anyhow::Result<Option<TantivyResult>> {
    if matched == 0 || parquet_file.meta.records == 0 {
        return Ok(Some(TantivyResult::NoMatch));
    }
    if let Some(max_doc_id) = max_doc_id
        && max_doc_id as i64 >= parquet_file.meta.records
    {
        return Err(anyhow::anyhow!(
            "doc_id {max_doc_id} is out of range, records {}",
            parquet_file.meta.records,
        ));
    }
    Ok(None)
}

/// Build a per-row match bitmap of length `num_rows` from matched row ids.
fn selection_from_row_ids(num_rows: usize, row_ids: impl Iterator<Item = u32>) -> BooleanBuffer {
    let mut buffer = MutableBuffer::from_len_zeroed(bit_util::ceil(num_rows, 8));
    let slice = buffer.as_slice_mut();
    for id in row_ids {
        bit_util::set_bit(slice, id as usize);
    }
    BooleanBuffer::new(buffer.into(), 0, num_rows)
}

fn get_cache_entry(tantivy_result: TantivyResult) -> CacheEntry {
    match tantivy_result {
        TantivyResult::RowIdsSelection(row_ids) => CacheEntry::RowIds(row_ids),
        TantivyResult::SelectCandidates(candidates) => CacheEntry::SelectCandidates(candidates),
        TantivyResult::Count(count) => CacheEntry::Count(count),
        TantivyResult::Histogram(histogram) => CacheEntry::Histogram(histogram),
        TantivyResult::MultiHistogram(multi_histogram) => {
            CacheEntry::MultiHistogram(multi_histogram)
        }
        TantivyResult::TopN(top_n) => CacheEntry::TopN(top_n),
        TantivyResult::Distinct(distinct) => CacheEntry::Distinct(distinct),
        TantivyResult::RowIds(_) | TantivyResult::NoMatch | TantivyResult::Undecided => {
            unreachable!("unsupported tantivy search result in search_tantivy_index")
        }
    }
}

/// Debug output escapes quotes inside values, so different conditions can't share a key.
fn generate_cache_key(
    index_condition: &Option<IndexCondition>,
    idx_optimize_rule: &Option<IndexOptimizeMode>,
    parquet_file: &FileKey,
) -> String {
    let condition = match index_condition {
        Some(condition) => &condition.conditions,
        None => return String::new(),
    };
    let rule = match idx_optimize_rule {
        Some(rule) => rule,
        None => return String::new(),
    };
    format!("{condition:?}_{rule:?}_{}", parquet_file.key)
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use arrow::buffer::BooleanBuffer;
    use config::{TIMESTAMP_COL_NAME, meta::stream::FileMeta};
    use tantivy::doc;

    use super::*;
    use crate::index::{Condition, IndexCondition};

    fn create_file_key(min_ts: i64, max_ts: i64) -> FileKey {
        FileKey {
            key: format!("file_{min_ts}_{max_ts}"),
            meta: FileMeta {
                min_ts,
                max_ts,
                records: 1000,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn test_tantivy_search_keeps_unindexed_files_not_exact() {
        let query = Arc::new(QueryParams {
            trace_id: "test-index-exact".to_string(),
            org_id: "org".to_string(),
            stream: "logs".into(),
            stream_type: StreamType::Logs,
            stream_name: "logs".to_string(),
            time_range: (0, 1000),
            work_group: None,
        });
        let mut files = vec![create_file_key(0, 10), create_file_key(10, 20)];
        let condition = IndexCondition {
            conditions: vec![Condition::Equal("service".to_string(), "api".to_string())],
            ..Default::default()
        };
        tantivy_search(query, &mut files, Some(condition), None)
            .await
            .unwrap();
        assert_eq!(files.len(), 2);
        assert!(files.iter().all(|file| !file.index_exact()));
    }

    #[test]
    fn test_histogram_i64() {
        const MARGIN_IN_BYTES: usize = 1_000_000;
        const MEMORY_BUDGET_NUM_BYTES_MIN: usize = ((MARGIN_IN_BYTES as u32) * 15u32) as usize;

        let mut schema_builder = tantivy::schema::SchemaBuilder::new();
        let val_field = schema_builder.add_i64_field(TIMESTAMP_COL_NAME, tantivy::schema::FAST);
        let schema = schema_builder.build();
        let index = tantivy::index::Index::create_in_ram(schema);
        let mut writer = index
            .writer_with_num_threads(1, MEMORY_BUDGET_NUM_BYTES_MIN)
            .unwrap();
        writer
            .add_document(tantivy::doc!(val_field=>12i64))
            .unwrap();
        writer
            .add_document(tantivy::doc!(val_field=>-30i64))
            .unwrap();
        writer
            .add_document(tantivy::doc!(val_field=>-12i64))
            .unwrap();
        writer
            .add_document(tantivy::doc!(val_field=>-10i64))
            .unwrap();
        writer.commit().unwrap();
        let reader = index.reader().unwrap();
        let searcher = reader.searcher();
        let all_query = tantivy::query::AllQuery;
        let histogram_collector = tantivy::collector::HistogramCollector::new(
            TIMESTAMP_COL_NAME.to_string(),
            -20i64,
            10u64,
            4,
        );
        let histogram = searcher.search(&all_query, &histogram_collector).unwrap();
        assert_eq!(histogram, vec![1, 1, 0, 1]);
    }

    #[test]
    fn test_partly_indexed_fields() {
        let mut schema_builder = tantivy::schema::SchemaBuilder::new();
        let short = schema_builder.add_text_field("short", tantivy::schema::STRING);
        let long = schema_builder.add_text_field("long", tantivy::schema::STRING);
        let only_long = schema_builder.add_text_field("only_long", tantivy::schema::STRING);
        let index = tantivy::index::Index::create_in_ram(schema_builder.build());
        let mut writer = index.writer_with_num_threads(1, 15_000_000).unwrap();
        let longest = "l".repeat(tantivy::tokenizer::MAX_TOKEN_LEN);
        let oversized = format!("{longest}l");
        for value in [longest.as_str(), "", oversized.as_str()] {
            writer
                .add_document(doc!(
                    short => value.get(..1).unwrap_or(""),
                    long => value,
                    only_long => oversized.as_str(),
                ))
                .unwrap();
        }
        writer.commit().unwrap();
        let searcher = index.reader().unwrap().searcher();
        let fields = ["short", "long", "only_long", "not_in_this_file"].map(String::from);
        let partial = partly_indexed_fields(
            searcher.segment_reader(0),
            searcher.schema(),
            fields.into_iter().collect(),
        )
        .unwrap();
        assert_eq!(
            partial,
            ["long", "only_long"]
                .map(String::from)
                .into_iter()
                .collect()
        );
    }

    #[test]
    fn test_generate_cache_key_none_condition() {
        let index_condition = None;
        let idx_optimize_rule = Some(config::meta::inverted_index::IndexOptimizeMode::SimpleCount);
        let parquet_file = &create_file_key(1, 10);

        let result = generate_cache_key(&index_condition, &idx_optimize_rule, parquet_file);
        assert_eq!(result, String::new());
    }

    #[test]
    fn test_generate_cache_key_none_rule() {
        let mut index_condition = IndexCondition::new(Vec::new());
        index_condition.add_condition(Condition::Equal("field1".to_string(), "value1".to_string()));
        let idx_optimize_rule = None;
        let parquet_file = &create_file_key(1, 10);

        let result = generate_cache_key(&Some(index_condition), &idx_optimize_rule, parquet_file);
        assert_eq!(result, String::new());
    }

    #[test]
    fn test_generate_cache_key_valid() {
        let mut index_condition = IndexCondition::new(Vec::new());
        index_condition.add_condition(Condition::Equal("field1".to_string(), "value1".to_string()));
        let idx_optimize_rule = Some(config::meta::inverted_index::IndexOptimizeMode::SimpleCount);
        let parquet_file = &create_file_key(1, 10);

        let result = generate_cache_key(&Some(index_condition), &idx_optimize_rule, parquet_file);
        assert!(!result.is_empty());
        assert!(result.contains("file_1_10"));
    }

    #[test]
    fn test_generate_cache_key_separates_conditions_that_display_alike() {
        let equal = |field: &str, value: &str| Condition::Equal(field.into(), value.into());
        let any_of = |values: &[&str]| {
            let values = values.iter().map(|value| value.to_string()).collect();
            Condition::In("agent".into(), values, false)
        };
        let top = |fields: &[&str]| {
            let fields = fields.iter().map(|field| field.to_string()).collect();
            IndexOptimizeMode::SimpleTopN(fields, 10, false)
        };
        let key = |conditions, mode| {
            let condition = IndexCondition {
                conditions,
                ..Default::default()
            };
            generate_cache_key(&Some(condition), &Some(mode), &create_file_key(1, 10))
        };
        let count = || IndexOptimizeMode::SimpleCount;
        let keys = [
            key(vec![equal("agent", "x AND user_id=")], count()),
            key(vec![equal("agent", "x"), equal("user_id", "")], count()),
            key(vec![equal("agent", "x\"), Equal(\"user_id\", \"")], count()),
            key(vec![any_of(&["a,b"])], count()),
            key(vec![any_of(&["a", "b"])], count()),
            key(vec![Condition::All()], top(&["a,b"])),
            key(vec![Condition::All()], top(&["a", "b"])),
        ];
        assert!(keys.iter().all_unique(), "{keys:#?}");
    }

    #[test]
    fn test_get_cache_entry_row_ids_selection() {
        let result = TantivyResult::RowIdsSelection(Arc::new(BooleanBuffer::from_iter(
            (0..4u32).map(|i| [0u32, 2].contains(&i)),
        )));

        let entry = get_cache_entry(result);
        match entry {
            CacheEntry::RowIds(packed) => {
                assert_eq!(packed.count_set_bits(), 2);
                assert_eq!(packed.set_indices().collect::<Vec<_>>(), vec![0, 2]);
            }
            _ => panic!("Expected RowIds cache entry"),
        }
    }

    #[test]
    fn test_get_cache_entry_select_candidates() {
        let candidates = Arc::new(vec![(100i64, 7u32), (99, 3)]);
        let result = TantivyResult::SelectCandidates(candidates.clone());

        let entry = get_cache_entry(result);
        match entry {
            CacheEntry::SelectCandidates(cached) => {
                assert_eq!(*cached, *candidates);
            }
            _ => panic!("Expected SelectCandidates cache entry"),
        }
    }

    #[test]
    fn test_get_cache_entry_count() {
        let result = TantivyResult::Count(42);

        let entry = get_cache_entry(result);
        match entry {
            CacheEntry::Count(count) => {
                assert_eq!(count, 42);
            }
            _ => panic!("Expected Count cache entry"),
        }
    }

    #[test]
    fn test_get_cache_entry_histogram() {
        let histogram_data = vec![1, 2, 3, 4];
        let result = TantivyResult::Histogram(histogram_data.clone());

        let entry = get_cache_entry(result);
        match entry {
            CacheEntry::Histogram(histogram) => {
                assert_eq!(histogram, histogram_data);
            }
            _ => panic!("Expected Histogram cache entry"),
        }
    }

    #[test]
    fn test_get_cache_entry_distinct() {
        let mut distinct_values = HashSet::new();
        distinct_values.insert("value1".to_string());
        distinct_values.insert("value2".to_string());
        let result = TantivyResult::Distinct(distinct_values.clone());

        let entry = get_cache_entry(result);
        match entry {
            CacheEntry::Distinct(distinct) => {
                assert_eq!(distinct, distinct_values);
            }
            _ => panic!("Expected Distinct cache entry"),
        }
    }
}
