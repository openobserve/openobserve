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

//! Reads a sampled file's footer and a window of rows of one row group, never the whole file.

use std::{
    ops::Range,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use arrow::{array::RecordBatch, compute::concat_batches};
use bytes::Bytes;
use datafusion::parquet::{
    arrow::{
        ParquetRecordBatchStreamBuilder,
        arrow_reader::{ArrowReaderMetadata, ArrowReaderOptions, RowSelection, RowSelector},
        async_reader::AsyncFileReader,
    },
    basic::Type as PhysicalType,
    errors::{ParquetError, Result as ParquetResult},
    file::metadata::{
        ColumnChunkMetaData, PageIndexPolicy, ParquetMetaData, ParquetMetaDataReader,
    },
};
use futures::{FutureExt, TryStreamExt, future::BoxFuture};

/// Covers most footers in the first read, so a footer costs one or two range requests.
const FOOTER_PREFETCH: usize = 64 * 1024;
/// object_store's default `get_ranges` fetches ranges closer than this as one, gap included.
pub const COALESCE_GAP: u64 = 1024 * 1024;

/// Where a stored file's bytes come from: the object store, or memory in tests.
pub trait RangeSource: Send + Sync + 'static {
    fn get_ranges(&self, ranges: Vec<Range<u64>>) -> BoxFuture<'_, anyhow::Result<Vec<Bytes>>>;
}

/// A file in the org's object store.
pub struct ObjectStore {
    pub account: String,
    pub key: String,
}

impl RangeSource for ObjectStore {
    fn get_ranges(&self, ranges: Vec<Range<u64>>) -> BoxFuture<'_, anyhow::Result<Vec<Bytes>>> {
        async move {
            if let [range] = ranges.as_slice() {
                let bytes = infra::storage::get_range(&self.account, &self.key, range.clone());
                return Ok(vec![bytes.await?]);
            }
            Ok(infra::storage::get_ranges(&self.account, &self.key, &ranges).await?)
        }
        .boxed()
    }
}

/// A stored file read by byte range; `fetched` counts the bytes the store sends, gaps included.
pub struct StoredFile<S = ObjectStore> {
    pub source: S,
    pub size: u64,
    pub fetched: Arc<AtomicU64>,
}

impl<S: RangeSource> StoredFile<S> {
    async fn fetch(&self, ranges: Vec<Range<u64>>) -> ParquetResult<Vec<Bytes>> {
        let sent = coalesced_len(ranges.clone());
        let bytes = self
            .source
            .get_ranges(ranges)
            .await
            .map_err(|e| ParquetError::External(e.into()))?;
        self.fetched.fetch_add(sent, Ordering::Relaxed);
        Ok(bytes)
    }
}

impl<S: RangeSource> AsyncFileReader for StoredFile<S> {
    fn get_bytes(&mut self, range: Range<u64>) -> BoxFuture<'_, ParquetResult<Bytes>> {
        async move {
            let mut bytes = self.fetch(vec![range]).await?;
            bytes
                .pop()
                .ok_or_else(|| ParquetError::General("no bytes for the range".to_string()))
        }
        .boxed()
    }

    fn get_byte_ranges(
        &mut self,
        ranges: Vec<Range<u64>>,
    ) -> BoxFuture<'_, ParquetResult<Vec<Bytes>>> {
        async move { self.fetch(ranges).await }.boxed()
    }

    fn get_metadata<'a>(
        &'a mut self,
        _options: Option<&'a ArrowReaderOptions>,
    ) -> BoxFuture<'a, ParquetResult<Arc<ParquetMetaData>>> {
        async move {
            let size = self.size;
            let metadata = ParquetMetaDataReader::new()
                .with_page_index_policy(PageIndexPolicy::Optional)
                .with_prefetch_hint(Some(FOOTER_PREFETCH))
                .load_and_finish(self, size)
                .await?;
            Ok(Arc::new(metadata))
        }
        .boxed()
    }
}

/// What reading one window costs before it is read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowCost {
    /// Bytes the store sends: the window's pages, or whole column chunks, with the merged gaps.
    pub fetch_bytes: u64,
    /// Fetched bytes stay alive under the decoded rows until the batch is built.
    pub memory_bytes: u64,
}

/// The footer with its page index when the file has one, which lets a window skip pages.
pub async fn read_footer<R: AsyncFileReader>(
    reader: &mut R,
) -> Result<Arc<ParquetMetaData>, anyhow::Error> {
    let options = page_index_options();
    Ok(reader.get_metadata(Some(&options)).await?)
}

/// Rows `offset..offset + len` of one row group; only the pages holding them are fetched.
pub async fn read_window<R: AsyncFileReader + Unpin + Send + 'static>(
    reader: R,
    metadata: Arc<ParquetMetaData>,
    row_group: usize,
    offset: usize,
    len: usize,
) -> Result<RecordBatch, anyhow::Error> {
    let arrow_metadata = ArrowReaderMetadata::try_new(metadata, page_index_options())?;
    let schema = arrow_metadata.schema().clone();
    let selection = RowSelection::from(vec![RowSelector::skip(offset), RowSelector::select(len)]);
    let stream = ParquetRecordBatchStreamBuilder::new_with_metadata(reader, arrow_metadata)
        .with_row_groups(vec![row_group])
        .with_row_selection(selection)
        .with_batch_size(len.max(1))
        .build()?;
    let batches: Vec<RecordBatch> = stream.try_collect().await?;
    Ok(concat_batches(&schema, &batches)?)
}

/// Without an offset index the reader cannot find pages, so it fetches each whole column chunk.
pub fn window_cost(
    metadata: &ParquetMetaData,
    row_group: usize,
    offset: usize,
    len: usize,
) -> WindowCost {
    let group = metadata.row_group(row_group);
    let pages = metadata.page_index_for_row_group(row_group);
    let (start, end) = (offset as u64, (offset + len) as u64);
    let rows = group.num_rows().max(0) as u64;
    let mut ranges = Vec::new();
    let mut decoded = 0;
    for (i, column) in group.columns().iter().enumerate() {
        decoded += decoded_bytes(column, rows, len as u64);
        let Some(locations) = pages.page_locations(i) else {
            let (from, size) = column.byte_range();
            ranges.push(from..from + size);
            continue;
        };
        if let (Some(dictionary), Some(first)) =
            (column.dictionary_page_offset(), locations.first())
        {
            ranges.push(dictionary.max(0) as u64..first.offset.max(0) as u64);
        }
        for (p, page) in locations.iter().enumerate() {
            let next = locations
                .get(p + 1)
                .map_or(rows, |next| next.first_row_index.max(0) as u64);
            if (page.first_row_index.max(0) as u64) < end && next > start {
                let from = page.offset.max(0) as u64;
                ranges.push(from..from + page.compressed_page_size.max(0) as u64);
            }
        }
    }
    let fetch_bytes = coalesced_len(ranges);
    // A quarter more for the capacity Arrow's buffers round up to.
    WindowCost {
        fetch_bytes,
        memory_bytes: fetch_bytes + decoded + decoded / 4,
    }
}

/// Plain Arrow size of `len` rows of one column: fixed widths, or string bytes plus offsets.
fn decoded_bytes(column: &ColumnChunkMetaData, rows: u64, len: u64) -> u64 {
    let rows = rows.max(1);
    let values = match column.column_type() {
        PhysicalType::BOOLEAN => len.div_ceil(8),
        PhysicalType::INT32 | PhysicalType::FLOAT => 4 * len,
        PhysicalType::INT64 | PhysicalType::DOUBLE => 8 * len,
        PhysicalType::INT96 => 12 * len,
        PhysicalType::FIXED_LEN_BYTE_ARRAY => {
            column.column_descr().type_length().max(0) as u64 * len
        }
        PhysicalType::BYTE_ARRAY => {
            // Without size statistics the plain size is unknown; dictionary pages hide it.
            let plain = column
                .unencoded_byte_array_data_bytes()
                .unwrap_or(4 * column.uncompressed_size());
            plain.max(0) as u64 * len / rows + 4 * (len + 1)
        }
    };
    values + len.div_ceil(8)
}

/// Bytes sent for `ranges` once ranges closer than [`COALESCE_GAP`] are fetched as one.
fn coalesced_len(mut ranges: Vec<Range<u64>>) -> u64 {
    ranges.sort_unstable_by_key(|r| r.start);
    let mut total = 0;
    let mut current: Option<Range<u64>> = None;
    for range in ranges.into_iter().filter(|r| r.start < r.end) {
        match current.as_mut() {
            Some(open) if range.start <= open.end + COALESCE_GAP => {
                open.end = open.end.max(range.end);
            }
            _ => {
                total += current.replace(range).map_or(0, |r| r.end - r.start);
            }
        }
    }
    total + current.map_or(0, |r| r.end - r.start)
}

fn page_index_options() -> ArrowReaderOptions {
    ArrowReaderOptions::new().with_page_index_policy(PageIndexPolicy::Optional)
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use arrow::{
        array::{ArrayRef, Int64Array, StringArray},
        datatypes::{DataType, Field, Schema},
    };
    use config::{
        PARQUET_MAX_ROW_GROUP_SIZE, TIMESTAMP_COL_NAME, get_config, get_parquet_compression,
        meta::stream::FileMeta, utils::parquet::write_recordbatch_to_parquet,
    };
    use datafusion::parquet::{
        arrow::ArrowWriter,
        file::properties::{EnabledStatistics, WriterProperties},
    };

    use super::*;

    #[derive(Default)]
    struct Counters {
        requests: AtomicU64,
        transferred: AtomicU64,
    }

    #[derive(Clone)]
    struct Memory {
        bytes: Bytes,
        counters: Arc<Counters>,
    }

    impl Memory {
        fn new(bytes: Vec<u8>) -> Self {
            Self {
                bytes: bytes.into(),
                counters: Arc::default(),
            }
        }

        fn counted(&self) -> (u64, u64) {
            (
                self.counters.requests.load(Ordering::Relaxed),
                self.counters.transferred.load(Ordering::Relaxed),
            )
        }

        fn file(&self) -> StoredFile<Memory> {
            StoredFile {
                source: self.clone(),
                size: self.bytes.len() as u64,
                fetched: Arc::default(),
            }
        }
    }

    impl RangeSource for Memory {
        fn get_ranges(&self, ranges: Vec<Range<u64>>) -> BoxFuture<'_, anyhow::Result<Vec<Bytes>>> {
            let mut sorted = ranges.clone();
            sorted.sort_unstable_by_key(|r| r.start);
            let mut merged: Vec<Range<u64>> = Vec::new();
            for range in sorted {
                match merged.last_mut() {
                    Some(last) if range.start <= last.end + COALESCE_GAP => {
                        last.end = last.end.max(range.end);
                    }
                    _ => merged.push(range),
                }
            }
            let sent: u64 = merged.iter().map(|r| r.end - r.start).sum();
            self.counters
                .requests
                .fetch_add(merged.len() as u64, Ordering::Relaxed);
            self.counters.transferred.fetch_add(sent, Ordering::Relaxed);
            let out = ranges
                .iter()
                .map(|r| self.bytes.slice(r.start as usize..r.end as usize))
                .collect();
            async move { Ok(out) }.boxed()
        }
    }

    /// 10 row groups of 100 rows, pages of 10 rows, so a window touches a few pages.
    fn file() -> Vec<u8> {
        let schema = Arc::new(Schema::new(vec![
            Field::new("n", DataType::Int64, false),
            Field::new("msg", DataType::Utf8, true),
        ]));
        let props = WriterProperties::builder()
            .set_max_row_group_row_count(Some(100))
            .set_data_page_row_count_limit(10)
            .set_write_batch_size(10)
            .build();
        let mut out = Vec::new();
        let mut writer = ArrowWriter::try_new(&mut out, schema.clone(), Some(props)).unwrap();
        let n: Vec<i64> = (0..1_000).collect();
        let msg: Vec<Option<String>> = n
            .iter()
            .map(|i| (i % 7 != 0).then(|| format!("m{i}")))
            .collect();
        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(n)),
                Arc::new(StringArray::from(msg)),
            ],
        )
        .unwrap();
        writer.write(&batch).unwrap();
        writer.close().unwrap();
        out
    }

    /// 500 columns of log-like values with a `row_id` to check which rows came back.
    fn wide_batch(rows: usize) -> RecordBatch {
        let pool: Vec<String> = (0..5_000)
            .map(|i| format!("value-{i:05}-{}", i * 7919))
            .collect();
        let mut fields = vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("row_id", DataType::Int64, false),
        ];
        let mut columns: Vec<ArrayRef> = vec![
            Arc::new(Int64Array::from_iter_values(
                (0..rows as i64).map(|r| 1_700_000_000_000_000 + r * 1_000),
            )),
            Arc::new(Int64Array::from_iter_values(0..rows as i64)),
        ];
        for c in 0..498usize {
            if c % 5 == 0 {
                fields.push(Field::new(format!("num_{c}"), DataType::Int64, true));
                columns.push(Arc::new(Int64Array::from_iter_values(
                    (0..rows).map(|r| ((r * 31 + c * 17) % 100_000) as i64),
                )));
            } else {
                let distinct = [10, 200, 5_000][c % 3];
                fields.push(Field::new(format!("str_{c}"), DataType::Utf8, true));
                columns.push(Arc::new(StringArray::from_iter(
                    (0..rows).map(|r| Some(pool[(r * 13 + c) % distinct].as_str())),
                )));
            }
        }
        RecordBatch::try_new(Arc::new(Schema::new(fields)), columns).unwrap()
    }

    /// OpenObserve's writer, or the same settings without the offset index.
    async fn wide_file(batch: &RecordBatch, offset_index: bool) -> Vec<u8> {
        if offset_index {
            let meta = FileMeta::default();
            return write_recordbatch_to_parquet(
                batch.schema(),
                std::slice::from_ref(batch),
                &[],
                &meta,
            )
            .await
            .unwrap();
        }
        let cfg = get_config();
        let props = WriterProperties::builder()
            .set_write_batch_size(cfg.limit.batch_size)
            .set_max_row_group_row_count(Some(PARQUET_MAX_ROW_GROUP_SIZE))
            .set_compression(get_parquet_compression(&cfg.common.parquet_compression))
            .set_statistics_enabled(EnabledStatistics::Chunk)
            .set_offset_index_disabled(true)
            .build();
        let mut out = Vec::new();
        let mut writer = ArrowWriter::try_new(&mut out, batch.schema(), Some(props)).unwrap();
        writer.write(batch).unwrap();
        writer.close().unwrap();
        out
    }

    #[tokio::test]
    async fn a_window_returns_exactly_its_rows_of_the_chosen_row_group() {
        let bytes = file();
        let mut reader = Cursor::new(bytes.clone());
        let metadata = read_footer(&mut reader).await.unwrap();
        assert_eq!(metadata.num_row_groups(), 10);
        assert!(metadata.page_index().is_some());
        let memory = Memory::new(bytes.clone());
        let file = memory.file();
        let fetched = file.fetched.clone();
        let cost = window_cost(&metadata, 3, 25, 30);
        let batch = read_window(file, metadata, 3, 25, 30).await.unwrap();
        let fetched = fetched.load(Ordering::Relaxed);
        assert_eq!(fetched, cost.fetch_bytes);
        assert!(fetched > 0 && fetched as usize <= bytes.len(), "{fetched}");
        assert_eq!(batch.num_rows(), 30);
        let n = batch
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        assert_eq!((n.value(0), n.value(29)), (325, 354));
    }

    #[tokio::test]
    async fn a_window_past_the_end_of_its_row_group_is_cut_short() {
        let bytes = file();
        let metadata = read_footer(&mut Cursor::new(bytes.clone())).await.unwrap();
        let batch = read_window(Cursor::new(bytes), metadata, 9, 90, 10)
            .await
            .unwrap();
        assert_eq!(batch.num_rows(), 10);
    }

    // HEAD is one more request with no body; the port issues it before the footer read.
    // Pages hold up to 20,000 rows, so a 1,000-row window still fetches a page per column.
    #[tokio::test]
    async fn a_window_of_a_wide_file_costs_what_its_estimate_says_with_or_without_an_offset_index()
    {
        let rows = 45_000;
        let (offset, len) = (21_500, 1_000);
        let batch = wide_batch(rows);
        for offset_index in [true, false] {
            let bytes = wide_file(&batch, offset_index).await;
            let memory = Memory::new(bytes.clone());
            let mut footer_file = memory.file();
            let metadata = read_footer(&mut footer_file).await.unwrap();
            let (footer_requests, footer_bytes) = memory.counted();
            assert_eq!(metadata.num_row_groups(), 1);
            let indexed = metadata
                .page_index()
                .is_some_and(|index| index.has_offset_indexes());
            assert_eq!(indexed, offset_index);
            let cost = window_cost(&metadata, 0, offset, len);
            let window_file = memory.file();
            let fetched = window_file.fetched.clone();
            let window = read_window(window_file, metadata.clone(), 0, offset, len)
                .await
                .unwrap();
            let (requests, transferred) = memory.counted();
            let (window_requests, window_bytes) =
                (requests - footer_requests, transferred - footer_bytes);
            let fetched = fetched.load(Ordering::Relaxed);
            let decoded = window.get_array_memory_size() as u64;
            println!(
                "offset_index={offset_index} file={} footer: {footer_requests} requests {footer_bytes} B; window: {window_requests} requests {window_bytes} B sent, {fetched} B asked, estimate {} B; decoded {decoded} B, reserved {} B",
                bytes.len(),
                cost.fetch_bytes,
                cost.memory_bytes
            );
            let ids = window
                .column_by_name("row_id")
                .unwrap()
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap();
            assert_eq!(window.num_rows(), len);
            assert!(
                ids.iter()
                    .zip(offset as i64..)
                    .all(|(id, want)| id == Some(want))
            );
            assert_eq!(
                (fetched, window_bytes),
                (cost.fetch_bytes, cost.fetch_bytes)
            );
            assert!(cost.memory_bytes >= fetched + decoded);
            assert!(footer_requests <= 3);
            if !offset_index {
                assert!(fetched + footer_bytes >= bytes.len() as u64 * 9 / 10);
            }
        }
    }
}
