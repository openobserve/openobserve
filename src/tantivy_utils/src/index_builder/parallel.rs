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

use anyhow::{Context, Error};
use bytes::Bytes;
use config::{
    FileFormat, PARQUET_MAX_ROW_GROUP_SIZE, TIMESTAMP_COL_NAME,
    tantivy::tokenizer::{CollectType, O2_TOKENIZER, o2_tokenizer_build},
};
use futures::future::join_all;
use infra::runtime::TANTIVY_BUILD_RUNTIME;
use parquet::{
    arrow::arrow_reader::ParquetRecordBatchReaderBuilder, file::metadata::ParquetMetaData,
};
use tantivy::indexer::merge_indices;
use tokio::task::JoinHandle;
use vortex::{
    VortexSessionDefault,
    file::OpenOptionsSessionExt,
    io::{
        runtime::{BlockingRuntime, single::SingleThreadRuntime},
        session::RuntimeSessionExt,
    },
    session::VortexSession,
};

use super::{TantivyIndexSchema, convert_batch_to_docs_sync};
use crate::{
    index_builder::reader::{ChunkSelector, chunk_iter},
    scratch_directory::ScratchDirectory,
};

pub(super) async fn build_index<D: tantivy::Directory + Send + Sync + 'static>(
    tantivy_dir: D,
    file_format: FileFormat,
    buf: Bytes,
    mut index_schema: TantivyIndexSchema,
    thread_num: usize,
) -> Result<Option<tantivy::Index>, Error> {
    match file_format {
        FileFormat::Parquet => {
            let buf_meta = buf.clone();
            let (num_row_groups, all_values_complete) =
                tokio::task::spawn_blocking(move || -> Result<(usize, bool), Error> {
                    let builder = ParquetRecordBatchReaderBuilder::try_new(buf_meta)
                        .context("failed to open parquet for metadata")?;
                    let metadata = builder.metadata();
                    Ok((
                        metadata.num_row_groups(),
                        parquet_all_values_complete(metadata),
                    ))
                })
                .await??;
            if all_values_complete {
                index_schema.prefer_all_values();
            }

            build_parallel_index(
                tantivy_dir,
                buf,
                index_schema,
                thread_num,
                num_row_groups,
                ChunkSelector::Parquet,
            )
            .await
        }
        FileFormat::Vortex => {
            let buf_meta = buf.clone();
            let row_count: u64 = tokio::task::spawn_blocking(move || -> Result<u64, Error> {
                let runtime = SingleThreadRuntime::default();
                let session = VortexSession::default().with_handle(runtime.handle());
                session
                    .open_options()
                    .open_buffer(buf_meta)
                    .context("failed to open vortex file for row_count")
                    .map(|vxf| vxf.row_count())
            })
            .await??;

            let chunk_size = PARQUET_MAX_ROW_GROUP_SIZE as u64;
            let num_chunks = row_count.div_ceil(chunk_size) as usize;
            build_parallel_index(
                tantivy_dir,
                buf,
                index_schema,
                thread_num,
                num_chunks,
                move |chunk_idx| {
                    let chunk_start = chunk_idx as u64 * chunk_size;
                    let chunk_end = std::cmp::min(chunk_start + chunk_size, row_count);
                    ChunkSelector::Vortex(chunk_start..chunk_end)
                },
            )
            .await
        }
    }
}

struct SegmentOutput {
    chunk_idx: usize,
    index: tantivy::Index,
    row_count: usize,
}

/// Chunk-parallel tantivy index builder shared by the Parquet and Vortex paths.
///
/// ```text
///   Bytes  (reference-counted — each worker gets one cheap clone)
///     │
///     │  build_index dispatches by format:
///     │  ┌─ Parquet ── read metadata ─── num_row_groups → chunks
///     │  └─ Vortex  ── read row_count ── ÷ PARQUET_MAX_ROW_GROUP_SIZE → chunks
///     │
///     ▼  TANTIVY_BUILD_RUNTIME blocking pool (concurrency = workers)
///   ┌──────────────────────┬──────────────────────┬─────────────────────┐
///   │ chunk_0              │ chunk_1              │ ...                 │
///   │ make_selector(0)     │ make_selector(1)     │                     │
///   │ → ChunkSelector      │ → ChunkSelector      │                     │
///   │ → chunk_iter         │ → chunk_iter         │                     │
///   │ → SingleSegmentIdx   │ → SingleSegmentIdx   │                     │
///   │ → finalize → Index   │ → finalize → Index   │                     │
///   └──────────────────────┴──────────────────────┴─────────────────────┘
///     │
///     ▼  sort by chunk_idx ASC
///   merge_indices([Index_0, Index_1, ...], PuffinDirWriter)
///     │
///     ▼
///   single segment, doc_id == global_row_index
/// ```
async fn build_parallel_index<D, F>(
    tantivy_dir: D,
    buf: Bytes,
    index_schema: TantivyIndexSchema,
    thread_num: usize,
    num_chunks: usize,
    make_selector: F,
) -> Result<Option<tantivy::Index>, Error>
where
    D: tantivy::Directory + Send + Sync + 'static,
    F: Fn(usize) -> ChunkSelector,
{
    if num_chunks == 0 {
        return Ok(None);
    }

    // single chunk fast path — write directly into the caller-supplied dir, no merge
    if num_chunks == 1 {
        let start = std::time::Instant::now();
        let selector = make_selector(0);
        let SegmentOutput {
            index, row_count, ..
        } = TANTIVY_BUILD_RUNTIME
            .spawn_blocking(move || build_segment(0, buf, selector, index_schema, tantivy_dir))
            .await??;
        log::info!(
            "parallel::build_index: single chunk, rows={row_count}, elapsed={} ms",
            start.elapsed().as_millis()
        );
        return Ok(Some(index));
    }

    let thread_num = thread_num.max(1).min(num_chunks);
    let semaphore = Arc::new(tokio::sync::Semaphore::new(thread_num));

    let start = std::time::Instant::now();
    let mut tasks: Vec<JoinHandle<Result<SegmentOutput, Error>>> = Vec::with_capacity(num_chunks);
    for chunk_idx in 0..num_chunks {
        let permit = semaphore.clone().acquire_owned().await?;
        let buf_c = buf.clone();
        let index_schema_c = index_schema.clone();
        let selector = make_selector(chunk_idx);
        tasks.push(TANTIVY_BUILD_RUNTIME.spawn_blocking(move || {
            let _permit = permit;
            let dir = ScratchDirectory::new()?;
            build_segment(chunk_idx, buf_c, selector, index_schema_c, dir)
        }));
    }

    // await all tasks concurrently, then sort to restore chunk order.
    let mut indexed: Vec<SegmentOutput> = join_all(tasks)
        .await
        .into_iter()
        .map(|r| -> Result<SegmentOutput, Error> { r? })
        .collect::<Result<_, _>>()?;
    indexed.sort_by_key(|s| s.chunk_idx);
    let total_rows: usize = indexed.iter().map(|s| s.row_count).sum();
    let indices: Vec<tantivy::Index> = indexed.into_iter().map(|s| s.index).collect();

    log::info!(
        "parallel::build_index: built {num_chunks} chunks, rows={total_rows}, thread_num={thread_num}, elapsed={} ms",
        start.elapsed().as_millis()
    );

    let start = std::time::Instant::now();
    let merged = TANTIVY_BUILD_RUNTIME
        .spawn_blocking(move || {
            merge_indices(&indices, tantivy_dir)
                .map_err(|e| anyhow::anyhow!("merge_indices failed: {e}"))
        })
        .await??;

    log::info!(
        "parallel::build_index: merged {num_chunks} segments, elapsed={} ms",
        start.elapsed().as_millis()
    );

    let merged_segs = merged.searchable_segments()?;
    if merged_segs.len() != 1 {
        return Err(anyhow::anyhow!(
            "merged tantivy index produced {} segments (expected 1)",
            merged_segs.len()
        ));
    }
    let merged_rows = merged_segs[0].meta().max_doc() as usize;
    if merged_rows != total_rows {
        return Err(anyhow::anyhow!(
            "merged tantivy index row count mismatch: tantivy={merged_rows}, chunks={total_rows}",
        ));
    }

    Ok(Some(merged))
}

/// Merged files can omit `_all_values` or carry NULL rows that still need regular FTS.
fn parquet_all_values_complete(metadata: &ParquetMetaData) -> bool {
    let Some(col_idx) = metadata
        .file_metadata()
        .schema_descr()
        .columns()
        .iter()
        .position(|col| col.path().parts() == [config::ALL_VALUES_COL_NAME])
    else {
        return false;
    };
    !metadata.row_groups().is_empty()
        && metadata.row_groups().iter().all(|rg| {
            rg.column(col_idx)
                .statistics()
                .and_then(|s| s.null_count_opt())
                == Some(0)
        })
}

/// Synchronously builds one tantivy segment from the rows described by
/// `selector`. Used by both the parquet and vortex parallel paths.
fn build_segment<D: tantivy::Directory>(
    chunk_idx: usize,
    buf: Bytes,
    selector: ChunkSelector,
    index_schema: TantivyIndexSchema,
    dir: D,
) -> Result<SegmentOutput, Error> {
    let mut projection: Vec<String> = index_schema.fields.iter().cloned().collect();
    projection.push(TIMESTAMP_COL_NAME.to_string());

    let iter = chunk_iter(selector, buf, Some(&projection))
        .with_context(|| format!("chunk {chunk_idx}: reader build failed"))?;

    let tokenizer_manager = tantivy::tokenizer::TokenizerManager::default();
    tokenizer_manager.register(O2_TOKENIZER, o2_tokenizer_build(CollectType::Ingest));
    let mut writer = tantivy::IndexBuilder::new()
        .schema(index_schema.schema.clone())
        .tokenizers(tokenizer_manager)
        .single_segment_index_writer::<tantivy::TantivyDocument>(dir, 50_000_000)?;

    let mut row_count: usize = 0;
    for batch_res in iter {
        let batch = batch_res?;
        if batch.num_rows() == 0 {
            continue;
        }
        row_count += batch.num_rows();
        let docs = convert_batch_to_docs_sync(&batch, &index_schema);
        for doc in docs {
            writer.add_document(doc)?;
        }
    }

    let index = writer
        .finalize()
        .map_err(|e| anyhow::anyhow!("chunk {chunk_idx}: finalize failed: {e}"))?;

    Ok(SegmentOutput {
        chunk_idx,
        index,
        row_count,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::{
        array::{Int64Array, StringArray},
        datatypes::{DataType, Field, Schema},
        record_batch::RecordBatch,
    };
    use config::{FileFormat, INDEX_FIELD_NAME_FOR_ALL, TIMESTAMP_COL_NAME};
    use parquet::{
        arrow::{AsyncArrowWriter, arrow_reader::ParquetRecordBatchReaderBuilder},
        file::properties::WriterProperties,
    };
    use tantivy::directory::RamDirectory;

    use crate::index_builder::tests::{create_test_parquet_bytes, make_index_schema};

    /// Build a record batch where every row has a globally-unique marker token
    /// in the `marker` column. The marker is what we search to recover the
    /// doc_id, so we can assert `doc_id == global_row_index`.
    fn create_marker_batch(start: usize, num_rows: usize) -> RecordBatch {
        let fields = vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("marker", DataType::Utf8, false),
        ];
        let timestamps: Vec<i64> = (0..num_rows).map(|i| (start + i) as i64).collect();
        let markers: Vec<String> = (0..num_rows)
            .map(|i| format!("row{:09}", start + i))
            .collect();
        let schema = Arc::new(Schema::new(fields));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(timestamps)),
                Arc::new(StringArray::from(markers)),
            ],
        )
        .unwrap()
    }

    /// Writes batches to an in-memory parquet file with a caller-specified
    /// fixed row_group row count. We deliberately bypass
    /// `config::utils::parquet::new_parquet_writer` because it hard-codes the
    /// row_group cap to `PARQUET_MAX_ROW_GROUP_SIZE` (128k). The parallel
    /// builder's `doc_id == i * row_group_size + k` invariant only holds when
    /// every non-tail row_group has the same row count, so the test needs to
    /// drive that exact splitting boundary at a size small enough to keep the
    /// test fast.
    async fn create_test_parquet_bytes_fixed_rg(
        batches: Vec<RecordBatch>,
        row_group_row_count: usize,
    ) -> bytes::Bytes {
        let schema = batches[0].schema();
        let mut buffer = Vec::new();
        let writer_props = WriterProperties::builder()
            .set_max_row_group_row_count(Some(row_group_row_count))
            .build();
        let mut writer =
            AsyncArrowWriter::try_new(&mut buffer, schema, Some(writer_props)).unwrap();
        for batch in batches {
            writer.write(&batch).await.unwrap();
        }
        writer.close().await.unwrap();
        bytes::Bytes::from(buffer)
    }

    /// The core invariant test: with multiple row_groups parsed by
    /// per-row_group workers (potentially out of order), every marker's
    /// `doc_id` must equal its original global row index after merge.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_row_group_parallel_preserves_row_order() {
        // Fixed row_group size of 500 + 2137 total rows ⇒ 5 row_groups of
        // exactly 500 rows and a 137-row partial tail. This matches the
        // production layout where every non-tail row_group has the same size.
        let row_group_size = 500usize;
        let total_rows = 2137usize;
        let buf = create_test_parquet_bytes_fixed_rg(
            vec![create_marker_batch(0, total_rows)],
            row_group_size,
        )
        .await;

        // Verify the parquet split into the expected fixed-size row_groups.
        let expected_num_rg = total_rows.div_ceil(row_group_size);
        let metadata_num_rg = {
            let buf = buf.clone();
            tokio::task::spawn_blocking(move || {
                ParquetRecordBatchReaderBuilder::try_new(buf)
                    .unwrap()
                    .metadata()
                    .num_row_groups()
            })
            .await
            .unwrap()
        };
        assert_eq!(
            metadata_num_rg, expected_num_rg,
            "test setup must yield {expected_num_rg} fixed-size row_groups"
        );

        let stream_schema = Arc::new(Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("marker", DataType::Utf8, false),
        ]));

        let index = super::build_index(
            RamDirectory::create(),
            FileFormat::Parquet,
            buf,
            make_index_schema(&[], &["marker".to_string()], &stream_schema),
            3, // force out-of-order completion
        )
        .await
        .expect("parallel build must succeed")
        .expect("parallel build must return Some(index)");

        let segs = index.searchable_segments().unwrap();
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].meta().max_doc() as usize, total_rows);

        let reader = index.reader().unwrap();
        let searcher = reader.searcher();
        let marker_field = index.schema().get_field("marker").unwrap();

        for row in 0..total_rows {
            let m = format!("row{:09}", row);
            let q = tantivy::query::TermQuery::new(
                tantivy::Term::from_field_text(marker_field, &m),
                tantivy::schema::IndexRecordOption::Basic,
            );
            let hits = searcher
                .search(&q, &tantivy::collector::DocSetCollector)
                .unwrap();
            assert_eq!(
                hits.len(),
                1,
                "marker for row {row} must match exactly 1 doc"
            );
            let addr = *hits.iter().next().unwrap();
            assert_eq!(addr.segment_ord, 0);
            assert_eq!(
                addr.doc_id as usize, row,
                "INVARIANT VIOLATION: doc_id != row_index at row {row}"
            );
        }
    }

    /// A search trusts a field's terms only while they number one per row, so a merge must keep the
    /// exact count, and a value too long to index must lower it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_merged_field_counts_one_token_per_indexed_row() {
        let schema = Arc::new(Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("full", DataType::Utf8, true),
            Field::new("dropped", DataType::Utf8, true),
        ]));
        let oversized = "l".repeat(tantivy::tokenizer::MAX_TOKEN_LEN + 1);
        let values = [Some("a"), None, Some(""), Some("b"), Some("a")];
        let mut with_oversized = values;
        with_oversized[3] = Some(oversized.as_str());
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from_iter_values(0..5)),
                Arc::new(StringArray::from_iter(values)),
                Arc::new(StringArray::from_iter(with_oversized)),
            ],
        )
        .unwrap();
        for row_group_size in [2, 5] {
            let index = super::build_index(
                RamDirectory::create(),
                FileFormat::Parquet,
                create_test_parquet_bytes_fixed_rg(vec![batch.clone()], row_group_size).await,
                make_index_schema(&[], &["full".to_string(), "dropped".to_string()], &schema),
                2,
            )
            .await
            .unwrap()
            .unwrap();
            let searcher = index.reader().unwrap().searcher();
            let segment = searcher.segment_reader(0);
            let tokens = |field: &str| {
                let field = index.schema().get_field(field).unwrap();
                segment.inverted_index(field).unwrap().total_num_tokens()
            };
            assert_eq!(segment.max_doc(), 5);
            assert_eq!((tokens("full"), tokens("dropped")), (5, 4));
        }
    }

    /// Single row_group hits the fast path that bypasses `merge_indices` and
    /// writes the segment straight into the caller-supplied directory.
    /// Validates that the resulting index lands in `tantivy_dir` and that
    /// `doc_id == row_index` is preserved.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_row_group_parallel_single_row_group_fast_path() {
        // 321 rows with a 500-row max row_group ⇒ exactly 1 row_group, so the
        // builder takes the single-row_group fast path.
        let total_rows = 321usize;
        let buf =
            create_test_parquet_bytes_fixed_rg(vec![create_marker_batch(0, total_rows)], 500).await;

        let stream_schema = Arc::new(Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("marker", DataType::Utf8, false),
        ]));

        let index = super::build_index(
            RamDirectory::create(),
            FileFormat::Parquet,
            buf,
            make_index_schema(&[], &["marker".to_string()], &stream_schema),
            4,
        )
        .await
        .expect("single row_group build must succeed")
        .expect("single row_group build must return Some(index)");

        let segs = index.searchable_segments().unwrap();
        assert_eq!(segs.len(), 1);
        assert_eq!(segs[0].meta().max_doc() as usize, total_rows);

        let reader = index.reader().unwrap();
        let searcher = reader.searcher();
        let marker_field = index.schema().get_field("marker").unwrap();
        for row in 0..total_rows {
            let m = format!("row{:09}", row);
            let q = tantivy::query::TermQuery::new(
                tantivy::Term::from_field_text(marker_field, &m),
                tantivy::schema::IndexRecordOption::Basic,
            );
            let hits = searcher
                .search(&q, &tantivy::collector::DocSetCollector)
                .unwrap();
            assert_eq!(hits.len(), 1);
            let addr = *hits.iter().next().unwrap();
            assert_eq!(addr.segment_ord, 0);
            assert_eq!(addr.doc_id as usize, row);
        }
    }

    /// Fields configured in the stream schema but absent from the data file
    /// must still be part of the tantivy schema.
    #[tokio::test]
    async fn test_stream_schema_fields_missing_from_data() {
        let parquet_schema = Arc::new(Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("name", DataType::Utf8, false),
        ]));
        let parquet_batch = RecordBatch::try_new(
            parquet_schema,
            vec![
                Arc::new(Int64Array::from(
                    (0..10).map(|i| 1000 + i).collect::<Vec<i64>>(),
                )),
                Arc::new(StringArray::from(
                    (0..10).map(|i| format!("Name {i}")).collect::<Vec<_>>(),
                )),
            ],
        )
        .unwrap();
        let stream_schema = Arc::new(Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("continent", DataType::Utf8, false),
            Field::new("name", DataType::Utf8, false),
        ]));
        let buf = create_test_parquet_bytes(vec![parquet_batch]).await;

        let index = super::build_index(
            RamDirectory::create(),
            FileFormat::Parquet,
            buf,
            make_index_schema(
                &[],
                &["continent".to_string(), "name".to_string()],
                &stream_schema,
            ),
            2,
        )
        .await
        .unwrap()
        .unwrap();

        let schema = index.schema();
        assert!(schema.get_field("continent").is_ok());
        assert!(schema.get_field("name").is_ok());
        assert!(matches!(
            schema
                .get_field_entry(schema.get_field(TIMESTAMP_COL_NAME).unwrap())
                .field_type(),
            tantivy::schema::FieldType::I64(_)
        ));
        assert_eq!(index.reader().unwrap().searcher().num_docs(), 10);
    }

    /// FTS columns land in `_all` and numeric index fields are indexed as raw
    /// text, with doc_ids preserved across a multi-row_group merge.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_fts_and_numeric_index_fields() {
        let total_rows = 10usize;
        let schema = Arc::new(Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("content", DataType::Utf8, false),
            Field::new("code", DataType::Int64, false),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(
                    (0..total_rows as i64).map(|i| 1000 + i).collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(
                    (0..total_rows)
                        .map(|i| {
                            if i % 2 == 1 {
                                "request failed"
                            } else {
                                "request served"
                            }
                        })
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Int64Array::from(
                    (0..total_rows)
                        .map(|i| if i % 2 == 1 { 500 } else { 200 })
                        .collect::<Vec<i64>>(),
                )),
            ],
        )
        .unwrap();
        let buf = create_test_parquet_bytes_fixed_rg(vec![batch], 4).await;

        let index = super::build_index(
            RamDirectory::create(),
            FileFormat::Parquet,
            buf,
            make_index_schema(&["content".to_string()], &["code".to_string()], &schema),
            2,
        )
        .await
        .unwrap()
        .unwrap();

        let tantivy_schema = index.schema();
        let all_field = tantivy_schema.get_field(INDEX_FIELD_NAME_FOR_ALL).unwrap();
        let code_field = tantivy_schema.get_field("code").unwrap();
        assert!(tantivy_schema.get_field("content").is_err());

        let reader = index.reader().unwrap();
        let searcher = reader.searcher();
        assert_eq!(searcher.num_docs() as usize, total_rows);
        let search = |term: tantivy::Term| -> Vec<usize> {
            let q = tantivy::query::TermQuery::new(term, tantivy::schema::IndexRecordOption::Basic);
            let mut ids: Vec<usize> = searcher
                .search(&q, &tantivy::collector::DocSetCollector)
                .unwrap()
                .into_iter()
                .map(|addr| addr.doc_id as usize)
                .collect();
            ids.sort_unstable();
            ids
        };

        let odd_rows: Vec<usize> = (0..total_rows).filter(|i| i % 2 == 1).collect();
        assert_eq!(
            search(tantivy::Term::from_field_text(all_field, "failed")),
            odd_rows
        );
        assert_eq!(
            search(tantivy::Term::from_field_text(all_field, "request")),
            (0..total_rows).collect::<Vec<_>>()
        );
        assert_eq!(
            search(tantivy::Term::from_field_text(code_field, "500")),
            odd_rows
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_all_values_falls_back_when_file_column_missing_or_null() {
        let latest_schema = Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("message", DataType::Utf8, true),
            Field::new(config::ALL_VALUES_COL_NAME, DataType::Utf8, true),
        ]);
        let fts = ["message".to_string(), config::ALL_VALUES_COL_NAME.into()];

        let search_all = |index: &tantivy::Index, word: &str| -> Vec<usize> {
            let all_field = index
                .schema()
                .get_field(INDEX_FIELD_NAME_FOR_ALL)
                .expect("_all field");
            let reader = index.reader().unwrap();
            let searcher = reader.searcher();
            let q = tantivy::query::TermQuery::new(
                tantivy::Term::from_field_text(all_field, word),
                tantivy::schema::IndexRecordOption::Basic,
            );
            let mut ids: Vec<usize> = searcher
                .search(&q, &tantivy::collector::DocSetCollector)
                .unwrap()
                .into_iter()
                .map(|addr| addr.doc_id as usize)
                .collect();
            ids.sort_unstable();
            ids
        };

        let complete_batch = RecordBatch::try_new(
            Arc::new(latest_schema.clone()),
            vec![
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(StringArray::from(vec!["onlyinmessage", "onlyinmessage"])),
                Arc::new(StringArray::from(vec!["coveredone", "coveredtwo"])),
            ],
        )
        .unwrap();
        let complete_idx = super::build_index(
            RamDirectory::create(),
            FileFormat::Parquet,
            create_test_parquet_bytes(vec![complete_batch]).await,
            make_index_schema(&fts, &[], &latest_schema),
            2,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(search_all(&complete_idx, "coveredone"), vec![0]);
        assert!(search_all(&complete_idx, "onlyinmessage").is_empty());

        let legacy_schema = Arc::new(latest_schema.project(&[0, 1]).unwrap());
        let legacy_batch = RecordBatch::try_new(
            legacy_schema,
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(StringArray::from(vec!["legacytimeout"])),
            ],
        )
        .unwrap();
        let legacy_idx = super::build_index(
            RamDirectory::create(),
            FileFormat::Parquet,
            create_test_parquet_bytes(vec![legacy_batch]).await,
            make_index_schema(&fts, &[], &latest_schema),
            2,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(search_all(&legacy_idx, "legacytimeout"), vec![0]);

        let mixed_batch = RecordBatch::try_new(
            Arc::new(latest_schema.clone()),
            vec![
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(StringArray::from(vec![Some("preswitchhit"), Some("post")])),
                Arc::new(StringArray::from(vec![None, Some("postswitchhit")])),
            ],
        )
        .unwrap();
        let mixed_idx = super::build_index(
            RamDirectory::create(),
            FileFormat::Parquet,
            create_test_parquet_bytes(vec![mixed_batch]).await,
            make_index_schema(&fts, &[], &latest_schema),
            2,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(search_all(&mixed_idx, "preswitchhit"), vec![0]);
        assert_eq!(search_all(&mixed_idx, "postswitchhit"), vec![1]);
    }

    mod vortex_tests {
        use std::sync::Arc;

        use arrow::{
            array::{Int64Array, StringArray},
            datatypes::{DataType, Field, Schema},
            record_batch::RecordBatch,
        };
        use bytes::Bytes;
        use config::{FileFormat, PARQUET_MAX_ROW_GROUP_SIZE, TIMESTAMP_COL_NAME};
        use tantivy::directory::RamDirectory;
        use vortex::{
            VortexSessionDefault, array::ArrayRef, arrow::ArrowSessionExt,
            file::VortexWriteOptions, io::session::RuntimeSessionExt, session::VortexSession,
        };

        const CHUNK_ROWS: u64 = PARQUET_MAX_ROW_GROUP_SIZE as u64;

        use crate::index_builder::tests::make_index_schema;

        /// One row per marker, marker text is globally unique → search-by-marker
        /// recovers the row's doc_id so we can assert it equals the global row index.
        fn create_marker_batch(start: usize, num_rows: usize) -> RecordBatch {
            let fields = vec![
                Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
                Field::new("marker", DataType::Utf8, false),
            ];
            let timestamps: Vec<i64> = (0..num_rows).map(|i| (start + i) as i64).collect();
            let markers: Vec<String> = (0..num_rows)
                .map(|i| format!("row{:09}", start + i))
                .collect();
            let schema = Arc::new(Schema::new(fields));
            RecordBatch::try_new(
                schema,
                vec![
                    Arc::new(Int64Array::from(timestamps)),
                    Arc::new(StringArray::from(markers)),
                ],
            )
            .unwrap()
        }

        /// Writes batches into an in-memory vortex file using the default write
        /// strategy. Test helper — production writes go through `write_vortex` in
        /// the enterprise crate.
        async fn create_test_vortex_bytes(batches: Vec<RecordBatch>) -> Bytes {
            let schema = batches[0].schema();
            let session = VortexSession::default().with_tokio();
            let dtype = session.arrow().from_arrow_schema(schema.as_ref()).unwrap();
            // Let the file writer select a strategy for the session's enabled editions.
            let write_options = VortexWriteOptions::new(session.clone());
            let mut buf = Vec::new();
            let mut writer = write_options.writer(&mut buf, dtype);
            for batch in batches {
                let array: ArrayRef = session
                    .arrow()
                    .from_arrow_record_batch(batch, schema.as_ref())
                    .unwrap();
                writer.push(array).await.unwrap();
            }
            writer.finish().await.unwrap();
            Bytes::from(buf)
        }

        /// Core invariant test: parallel chunks (possibly out of order) must yield
        /// `doc_id == global_row_index` after merge.
        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        async fn test_vortex_parallel_preserves_row_order() {
            // Total rows that span ≥ 2 chunks so the merge path runs. CHUNK_ROWS
            // is PARQUET_MAX_ROW_GROUP_SIZE (128k) — using a small multiple keeps
            // the test fast while still exercising multi-chunk merge.
            let total_rows = (CHUNK_ROWS as usize) * 2 + 137;
            let buf = create_test_vortex_bytes(vec![create_marker_batch(0, total_rows)]).await;

            let stream_schema = Arc::new(Schema::new(vec![
                Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
                Field::new("marker", DataType::Utf8, false),
            ]));

            let index = super::super::build_index(
                RamDirectory::create(),
                FileFormat::Vortex,
                buf,
                make_index_schema(&[], &["marker".to_string()], &stream_schema),
                3, // force out-of-order chunk completion
            )
            .await
            .expect("vortex parallel build must succeed")
            .expect("vortex parallel build must return Some(index)");

            let segs = index.searchable_segments().unwrap();
            assert_eq!(segs.len(), 1);
            assert_eq!(segs[0].meta().max_doc() as usize, total_rows);

            let reader = index.reader().unwrap();
            let searcher = reader.searcher();
            let marker_field = index.schema().get_field("marker").unwrap();

            // Spot-check evenly along the range — full scan of 256k+ rows is too
            // slow for a unit test.
            let probes = [
                0,
                1,
                CHUNK_ROWS as usize - 1,
                CHUNK_ROWS as usize,
                CHUNK_ROWS as usize * 2 - 1,
                CHUNK_ROWS as usize * 2,
                total_rows - 1,
            ];
            for row in probes {
                let m = format!("row{:09}", row);
                let q = tantivy::query::TermQuery::new(
                    tantivy::Term::from_field_text(marker_field, &m),
                    tantivy::schema::IndexRecordOption::Basic,
                );
                let hits = searcher
                    .search(&q, &tantivy::collector::DocSetCollector)
                    .unwrap();
                assert_eq!(
                    hits.len(),
                    1,
                    "marker for row {row} must match exactly 1 doc"
                );
                let addr = *hits.iter().next().unwrap();
                assert_eq!(addr.segment_ord, 0);
                assert_eq!(
                    addr.doc_id as usize, row,
                    "INVARIANT VIOLATION: doc_id != row_index at row {row}"
                );
            }
        }

        /// Total rows < CHUNK_ROWS ⇒ single-chunk fast path that bypasses
        /// `merge_indices` and writes the segment straight into the caller-supplied
        /// directory.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_vortex_parallel_single_chunk_fast_path() {
            let total_rows = 1234usize;
            let buf = create_test_vortex_bytes(vec![create_marker_batch(0, total_rows)]).await;

            let stream_schema = Arc::new(Schema::new(vec![
                Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
                Field::new("marker", DataType::Utf8, false),
            ]));

            let index = super::super::build_index(
                RamDirectory::create(),
                FileFormat::Vortex,
                buf,
                make_index_schema(&[], &["marker".to_string()], &stream_schema),
                4,
            )
            .await
            .expect("single chunk build must succeed")
            .expect("single chunk build must return Some(index)");

            let segs = index.searchable_segments().unwrap();
            assert_eq!(segs.len(), 1);
            assert_eq!(segs[0].meta().max_doc() as usize, total_rows);

            let reader = index.reader().unwrap();
            let searcher = reader.searcher();
            let marker_field = index.schema().get_field("marker").unwrap();
            for row in 0..total_rows {
                let m = format!("row{:09}", row);
                let q = tantivy::query::TermQuery::new(
                    tantivy::Term::from_field_text(marker_field, &m),
                    tantivy::schema::IndexRecordOption::Basic,
                );
                let hits = searcher
                    .search(&q, &tantivy::collector::DocSetCollector)
                    .unwrap();
                assert_eq!(hits.len(), 1);
                let addr = *hits.iter().next().unwrap();
                assert_eq!(addr.segment_ord, 0);
                assert_eq!(addr.doc_id as usize, row);
            }
        }

        /// Zero-row file ⇒ Ok(None), no panic.
        #[tokio::test]
        async fn test_vortex_parallel_empty_file() {
            let empty = create_marker_batch(0, 0);
            let buf = create_test_vortex_bytes(vec![empty.clone()]).await;
            let stream_schema = Arc::new(Schema::new(vec![
                Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
                Field::new("marker", DataType::Utf8, false),
            ]));
            let result = super::super::build_index(
                RamDirectory::create(),
                FileFormat::Vortex,
                buf,
                make_index_schema(&[], &["marker".to_string()], &stream_schema),
                2,
            )
            .await
            .expect("empty build must succeed");
            assert!(result.is_none());
        }
    }
}
