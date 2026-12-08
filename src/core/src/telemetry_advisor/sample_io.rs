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
    errors::{ParquetError, Result as ParquetResult},
    file::metadata::{PageIndexPolicy, ParquetMetaData, ParquetMetaDataReader},
};
use futures::{FutureExt, TryStreamExt, future::BoxFuture};

/// Covers most footers in the first read, so a footer costs one or two range requests.
const FOOTER_PREFETCH: usize = 64 * 1024;

/// A stored file read by byte range; `fetched` counts the bytes every read took.
#[derive(Clone)]
pub struct StoredFile {
    pub account: String,
    pub key: String,
    pub size: u64,
    pub fetched: Arc<AtomicU64>,
}

impl StoredFile {
    fn count(&self, bytes: &[Bytes]) {
        let total: usize = bytes.iter().map(Bytes::len).sum();
        self.fetched.fetch_add(total as u64, Ordering::Relaxed);
    }
}

impl AsyncFileReader for StoredFile {
    fn get_bytes(&mut self, range: Range<u64>) -> BoxFuture<'_, ParquetResult<Bytes>> {
        async move {
            let bytes = infra::storage::get_range(&self.account, &self.key, range)
                .await
                .map_err(|e| ParquetError::External(Box::new(e)))?;
            self.count(std::slice::from_ref(&bytes));
            Ok(bytes)
        }
        .boxed()
    }

    fn get_byte_ranges(
        &mut self,
        ranges: Vec<Range<u64>>,
    ) -> BoxFuture<'_, ParquetResult<Vec<Bytes>>> {
        async move {
            let bytes = infra::storage::get_ranges(&self.account, &self.key, &ranges)
                .await
                .map_err(|e| ParquetError::External(Box::new(e)))?;
            self.count(&bytes);
            Ok(bytes)
        }
        .boxed()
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

fn page_index_options() -> ArrowReaderOptions {
    ArrowReaderOptions::new().with_page_index_policy(PageIndexPolicy::Optional)
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use arrow::{
        array::{Int64Array, StringArray},
        datatypes::{DataType, Field, Schema},
    };
    use datafusion::parquet::{arrow::ArrowWriter, file::properties::WriterProperties};

    use super::*;

    struct Counting {
        inner: Cursor<Vec<u8>>,
        fetched: Arc<AtomicU64>,
    }

    impl AsyncFileReader for Counting {
        fn get_bytes(&mut self, range: Range<u64>) -> BoxFuture<'_, ParquetResult<Bytes>> {
            self.fetched
                .fetch_add(range.end - range.start, Ordering::Relaxed);
            self.inner.get_bytes(range)
        }

        fn get_metadata<'a>(
            &'a mut self,
            options: Option<&'a ArrowReaderOptions>,
        ) -> BoxFuture<'a, ParquetResult<Arc<ParquetMetaData>>> {
            self.inner.get_metadata(options)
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

    #[tokio::test]
    async fn a_window_returns_exactly_its_rows_of_the_chosen_row_group() {
        let bytes = file();
        let mut reader = Cursor::new(bytes.clone());
        let metadata = read_footer(&mut reader).await.unwrap();
        assert_eq!(metadata.num_row_groups(), 10);
        assert!(metadata.page_index().is_some());
        let counting = Counting {
            inner: Cursor::new(bytes.clone()),
            fetched: Arc::default(),
        };
        let fetched = counting.fetched.clone();
        let batch = read_window(counting, metadata, 3, 25, 30).await.unwrap();
        let fetched = fetched.load(Ordering::Relaxed) as usize;
        assert!(fetched > 0 && fetched * 10 < bytes.len(), "{fetched}");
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
}
