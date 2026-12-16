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
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use arrow::{
    array::RecordBatch,
    compute::{SortOptions, concat_batches, sort_to_indices, take},
    datatypes::SchemaRef,
};
use datafusion::{
    common::{DataFusionError, Result},
    execution::{RecordBatchStream, SendableRecordBatchStream},
};
use futures::{Stream, StreamExt};

const MAX_BUFFERED_BYTES: usize = 32 * 1024 * 1024;
const MAX_CONCAT_BYTES: usize = (i32::MAX / 2) as usize;

pub struct TopKSortStream {
    schema: SchemaRef,
    stream: SendableRecordBatchStream,
    sort_field: String,
    options: SortOptions,
    limit: u64,
    max_buffered_bytes: usize,
    max_concat_bytes: usize,
    cache_buf: Vec<RecordBatch>,
    buffered_rows: usize,
    buffered_bytes: usize,
    saw_batch: bool,
    finished: bool,
}

impl TopKSortStream {
    pub fn new(
        schema: SchemaRef,
        stream: SendableRecordBatchStream,
        sort_field: String,
        options: SortOptions,
        limit: u64,
    ) -> Self {
        Self {
            schema,
            stream,
            sort_field,
            options,
            limit,
            max_buffered_bytes: MAX_BUFFERED_BYTES,
            max_concat_bytes: MAX_CONCAT_BYTES,
            cache_buf: Vec::new(),
            buffered_rows: 0,
            buffered_bytes: 0,
            saw_batch: false,
            finished: false,
        }
    }

    fn truncation_limit(&self) -> usize {
        (self.limit as usize).saturating_mul(4).max(1000)
    }

    fn sort_and_truncate(&self, batch: RecordBatch, limit: usize) -> Result<RecordBatch> {
        if batch.num_rows() == 0 {
            return Ok(batch);
        }
        let col = batch.column_by_name(&self.sort_field).ok_or_else(|| {
            DataFusionError::Execution(format!(
                "No {} column found in sort record batch",
                self.sort_field
            ))
        })?;
        let indices = sort_to_indices(col, Some(self.options), Some(limit))?;
        let sorted_columns: Result<Vec<_>, _> = batch
            .columns()
            .iter()
            .map(|c| take(c, &indices, None))
            .collect();
        RecordBatch::try_new(batch.schema(), sorted_columns?).map_err(Into::into)
    }

    fn push_batch(&mut self, batch: RecordBatch) -> Result<()> {
        self.saw_batch = true;
        let mut batch = self.sort_and_truncate(batch, self.truncation_limit())?;
        if batch.num_rows() == 0 {
            return Ok(());
        }
        let mut batch_bytes = batch.get_array_memory_size();
        // Compact existing buffer before pushing so large batches never stack past the byte cap.
        if self.cache_buf.len() > 1
            && (self.buffered_bytes.saturating_add(batch_bytes) > self.max_buffered_bytes
                || self.buffered_rows.saturating_add(batch.num_rows()) > self.truncation_limit())
        {
            self.compact_buf(self.truncation_limit())?;
        }
        if !self.cache_buf.is_empty()
            && self.buffered_bytes.saturating_add(batch_bytes) > self.max_concat_bytes
        {
            let tight_limit = self.limit as usize;
            batch = self.sort_and_truncate(batch, tight_limit)?;
            batch_bytes = batch.get_array_memory_size();
            self.compact_buf(tight_limit)?;
            if batch.num_rows() == 0 {
                return Ok(());
            }
        }
        self.buffered_rows += batch.num_rows();
        self.buffered_bytes += batch_bytes;
        self.cache_buf.push(batch);
        if self.cache_buf.len() > 1
            && (self.buffered_rows > self.truncation_limit()
                || self.buffered_bytes > self.max_buffered_bytes)
        {
            self.compact_buf(self.truncation_limit())?;
        }
        Ok(())
    }

    fn compact_buf(&mut self, limit: usize) -> Result<()> {
        let batches = std::mem::take(&mut self.cache_buf);
        self.buffered_rows = 0;
        self.buffered_bytes = 0;
        if let Some(merged) = self.topk_batch(batches, limit)?
            && merged.num_rows() > 0
        {
            self.buffered_rows = merged.num_rows();
            self.buffered_bytes = merged.get_array_memory_size();
            self.cache_buf.push(merged);
        }
        Ok(())
    }

    fn topk_batch(&self, batches: Vec<RecordBatch>, limit: usize) -> Result<Option<RecordBatch>> {
        if batches.is_empty() {
            return Ok(None);
        }
        let schema = batches[0].schema();
        let non_empty: Vec<RecordBatch> = batches
            .into_iter()
            .filter(|batch| batch.num_rows() > 0)
            .collect();
        if non_empty.is_empty() {
            return Ok(Some(RecordBatch::new_empty(schema)));
        }
        if non_empty.len() == 1 {
            let only = non_empty.into_iter().next().unwrap();
            return if only.num_rows() > limit {
                Ok(Some(self.sort_and_truncate(only, limit)?))
            } else {
                Ok(Some(only))
            };
        }
        let combined = concat_batches(&schema, &non_empty)?;
        Ok(Some(self.sort_and_truncate(combined, limit)?))
    }
}

impl Stream for TopKSortStream {
    type Item = Result<RecordBatch>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.finished {
            return Poll::Ready(None);
        }
        loop {
            match self.stream.poll_next_unpin(cx) {
                Poll::Ready(Some(Ok(batch))) => {
                    if let Err(e) = self.push_batch(batch) {
                        self.finished = true;
                        return Poll::Ready(Some(Err(e)));
                    }
                }
                Poll::Ready(None) => {
                    self.finished = true;
                    if !self.saw_batch {
                        return Poll::Ready(None);
                    }
                    if self.cache_buf.is_empty() {
                        return Poll::Ready(Some(Ok(RecordBatch::new_empty(Arc::clone(
                            &self.schema,
                        )))));
                    }
                    let batches = std::mem::take(&mut self.cache_buf);
                    self.buffered_rows = 0;
                    self.buffered_bytes = 0;
                    return Poll::Ready(
                        self.topk_batch(batches, self.truncation_limit())
                            .transpose(),
                    );
                }
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Some(Err(e))) => {
                    self.finished = true;
                    return Poll::Ready(Some(Err(e)));
                }
            }
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        (0, Some(1))
    }
}

impl RecordBatchStream for TopKSortStream {
    /// Get the schema
    fn schema(&self) -> SchemaRef {
        Arc::clone(&self.schema)
    }
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{Int64Array, StringArray},
        datatypes::{DataType, Field, Schema},
    };
    use datafusion::physical_plan::stream::RecordBatchStreamAdapter;

    use super::*;

    fn test_batch(schema: SchemaRef) -> RecordBatch {
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec!["a", "b", "c"])),
                Arc::new(Int64Array::from(vec![3, 1, 2])),
            ],
        )
        .unwrap()
    }

    fn topk_stream(
        schema: SchemaRef,
        input: Vec<Result<RecordBatch>>,
        sort_field: &str,
    ) -> TopKSortStream {
        let stream: SendableRecordBatchStream = Box::pin(RecordBatchStreamAdapter::new(
            schema.clone(),
            futures::stream::iter(input),
        ));
        TopKSortStream::new(
            schema,
            stream,
            sort_field.to_string(),
            SortOptions {
                descending: true,
                nulls_first: false,
            },
            2,
        )
    }

    async fn first_error(mut stream: TopKSortStream) -> Option<DataFusionError> {
        while let Some(result) = stream.next().await {
            if let Err(e) = result {
                return Some(e);
            }
        }
        None
    }

    fn test_schema() -> SchemaRef {
        Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("count", DataType::Int64, false),
        ]))
    }

    #[tokio::test]
    async fn test_topk_sort_returns_sorted_rows() {
        let schema = test_schema();
        let batches = vec![
            Ok(test_batch(schema.clone())),
            Ok(test_batch(schema.clone())),
        ];
        let mut stream = topk_stream(schema, batches, "count");

        let mut rows = Vec::new();
        while let Some(result) = stream.next().await {
            let batch = result.unwrap();
            let counts = batch
                .column(1)
                .as_any()
                .downcast_ref::<Int64Array>()
                .unwrap();
            rows.extend(counts.iter().flatten());
        }
        assert_eq!(rows, vec![3, 3, 2, 2, 1, 1]);
    }

    #[tokio::test]
    async fn test_input_error_is_propagated() {
        let schema = test_schema();
        let input = vec![
            Ok(test_batch(schema.clone())),
            Err(DataFusionError::Execution("cast failed".to_string())),
        ];
        let err = first_error(topk_stream(schema, input, "count")).await;
        assert!(err.unwrap().to_string().contains("cast failed"));
    }

    #[tokio::test]
    async fn test_sort_failure_is_propagated() {
        let schema = test_schema();
        let input = vec![Ok(test_batch(schema.clone()))];
        let err = first_error(topk_stream(schema, input, "missing")).await;
        assert!(err.is_some());
    }

    #[tokio::test]
    async fn test_topk_sort_skips_empty_batches_and_yields_once() {
        let schema = test_schema();
        let input = vec![
            Ok(RecordBatch::new_empty(schema.clone())),
            Ok(test_batch(schema.clone())),
            Ok(RecordBatch::new_empty(schema.clone())),
            Ok(test_batch(schema.clone())),
        ];
        let mut stream = topk_stream(schema, input, "count");
        let mut batches = Vec::new();
        while let Some(batch) = stream.next().await {
            batches.push(batch.unwrap());
        }
        assert_eq!(batches.len(), 1);
        let counts: Vec<i64> = batches[0]
            .column(1)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap()
            .values()
            .to_vec();
        assert_eq!(counts, vec![3, 3, 2, 2, 1, 1]);
    }

    #[tokio::test]
    async fn test_topk_sort_size_hint_and_bounded_compaction() {
        let schema = test_schema();
        let batch_n = |start: i64, len: usize| {
            let names: Vec<String> = (0..len).map(|i| format!("n{}", start + i as i64)).collect();
            let counts: Vec<i64> = (0..len).map(|i| start + i as i64).collect();
            RecordBatch::try_new(
                schema.clone(),
                vec![
                    Arc::new(StringArray::from(names)),
                    Arc::new(Int64Array::from(counts)),
                ],
            )
            .unwrap()
        };
        let input = vec![
            Ok(batch_n(0, 600)),
            Ok(batch_n(600, 600)),
            Ok(batch_n(1200, 600)),
        ];
        let mut stream = topk_stream(schema, input, "count");
        assert_eq!(stream.size_hint(), (0, Some(1)));

        let out = stream.next().await.unwrap().unwrap();
        assert_eq!(out.num_rows(), 1000);
        let counts = out.column(1).as_any().downcast_ref::<Int64Array>().unwrap();
        assert_eq!(counts.value(0), 1799);
        assert_eq!(counts.value(999), 800);
        assert!(stream.next().await.is_none());
    }

    #[tokio::test]
    async fn test_topk_sort_pre_push_compaction_and_concat_overflow_guard() {
        let schema = test_schema();
        let make_batch = |vals: &[i64]| {
            let names: Vec<String> = vals
                .iter()
                .map(|v| format!("row_{v}_{}", "x".repeat(200)))
                .collect();
            RecordBatch::try_new(
                schema.clone(),
                vec![
                    Arc::new(StringArray::from(names)),
                    Arc::new(Int64Array::from(vals.to_vec())),
                ],
            )
            .unwrap()
        };

        let b1 = make_batch(&[1, 2, 3, 4, 5, 6]);
        let b2 = make_batch(&[10, 20, 30, 40, 50, 60]);
        let one_batch_bytes = b1.get_array_memory_size();

        let stream_in: SendableRecordBatchStream = Box::pin(RecordBatchStreamAdapter::new(
            schema.clone(),
            futures::stream::iter(vec![Ok(b1), Ok(b2)]),
        ));
        let mut topk = TopKSortStream::new(
            schema,
            stream_in,
            "count".to_string(),
            SortOptions {
                descending: true,
                nulls_first: false,
            },
            2,
        );
        // Trigger both pre-push byte compaction and tight `limit` truncation before concat.
        topk.max_buffered_bytes = one_batch_bytes;
        topk.max_concat_bytes = one_batch_bytes;

        let out = topk.next().await.unwrap().unwrap();
        assert!(out.num_rows() <= 4);
        let counts = out.column(1).as_any().downcast_ref::<Int64Array>().unwrap();
        assert_eq!(counts.value(0), 60);
        assert_eq!(counts.value(1), 50);
    }
}
