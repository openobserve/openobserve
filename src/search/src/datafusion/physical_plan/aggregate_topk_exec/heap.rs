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
    cmp::Ordering,
    collections::{BinaryHeap, HashMap},
    fmt::Debug,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use arrow::{
    array::{Array, ArrayRef, AsArray, PrimitiveArray, RecordBatch},
    compute::{SortOptions, interleave_record_batch},
    datatypes::{ArrowPrimitiveType, DataType, Float64Type, Int64Type, SchemaRef, UInt64Type},
    row::{RowConverter, SortField},
};
use datafusion::{
    common::{Result, internal_err},
    execution::{RecordBatchStream, SendableRecordBatchStream},
};
use futures::{Stream, StreamExt};

pub struct TopKHeapStream {
    schema: SchemaRef,
    stream: SendableRecordBatchStream,
    limit: usize,
    state: TopKState,
    record_batch_registry: RecordBatchRegistry,
    sort_column_index: usize,
    finished: bool,
}

impl TopKHeapStream {
    pub fn new(
        schema: SchemaRef,
        stream: SendableRecordBatchStream,
        sort_field: String,
        options: SortOptions,
        limit: usize,
    ) -> Result<Self> {
        let Some(sort_column_index) = schema.fields().iter().position(|f| {
            f.name() == &sort_field || f.name().split('[').next().unwrap_or("") == sort_field
        }) else {
            return internal_err!("TopKHeapStream: sort field {sort_field} not found in schema");
        };

        let sort_field_ref = &schema.fields()[sort_column_index];
        let state = TopKState::try_new(sort_field_ref.data_type(), options, limit)?;

        Ok(Self {
            schema,
            stream,
            limit,
            state,
            record_batch_registry: RecordBatchRegistry::new(),
            sort_column_index,
            finished: false,
        })
    }

    fn process_batch(&mut self, batch: RecordBatch) -> Result<()> {
        if batch.num_rows() == 0 || self.limit == 0 {
            return Ok(());
        }

        let sort_column = batch.column(self.sort_column_index);
        let mut entry = self.record_batch_registry.register_entry(batch.clone());
        self.state.process_column(
            sort_column,
            self.limit,
            &mut self.record_batch_registry,
            &mut entry,
        )?;
        self.record_batch_registry.submit_entry(entry);
        Ok(())
    }

    fn heap_to_record_batch(&mut self) -> Result<Option<RecordBatch>> {
        let sorted_rows = self.state.drain_sorted_indices();
        if sorted_rows.is_empty() {
            return Ok(None);
        }

        let mut record_batches = Vec::with_capacity(self.record_batch_registry.store.len());
        let mut batch_id_array_pos = HashMap::with_capacity(self.record_batch_registry.store.len());
        for (batch_pos, (batch_id, batch)) in self.record_batch_registry.store.iter().enumerate() {
            record_batches.push(&batch.record_batch);
            batch_id_array_pos.insert(*batch_id, batch_pos);
        }

        let indices: Vec<_> = sorted_rows
            .iter()
            .map(|&(batch_id, row_id)| (batch_id_array_pos[&batch_id], row_id))
            .collect();

        let output = interleave_record_batch(&record_batches, &indices)?;
        self.record_batch_registry.store.clear();
        Ok(Some(output))
    }
}

impl Stream for TopKHeapStream {
    type Item = Result<RecordBatch>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.finished {
            return Poll::Ready(None);
        }
        loop {
            match self.stream.poll_next_unpin(cx) {
                Poll::Ready(Some(Ok(batch))) => {
                    if let Err(e) = self.process_batch(batch) {
                        self.finished = true;
                        return Poll::Ready(Some(Err(e)));
                    }
                }
                Poll::Ready(None) => {
                    self.finished = true;
                    return Poll::Ready(self.heap_to_record_batch().transpose());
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

impl RecordBatchStream for TopKHeapStream {
    fn schema(&self) -> SchemaRef {
        Arc::clone(&self.schema)
    }
}

struct RecordBatchRegistry {
    store: HashMap<u32, RecordBatchEntry>,
    next_id: u32,
}

impl RecordBatchRegistry {
    pub fn new() -> Self {
        Self {
            store: HashMap::new(),
            next_id: 0,
        }
    }

    pub fn register_entry(&mut self, rb: RecordBatch) -> RecordBatchEntry {
        let id = self.next_id;
        let record_batch_entry = RecordBatchEntry::new(id, rb);
        self.next_id += 1;
        record_batch_entry
    }

    pub fn submit_entry(&mut self, entry: RecordBatchEntry) {
        if entry.uses > 0 {
            self.store.insert(entry.id, entry);
        }
    }

    pub fn remove_use_from_entry(&mut self, id: u32) {
        if let Some(entry) = self.store.get_mut(&id) {
            let Some(uses) = entry.uses.checked_sub(1) else {
                panic!("underflow of uses for batch {id}");
            };
            entry.uses = uses;

            if uses == 0 {
                self.store.remove(&id).expect("cannot remove batch {id}");
            }
        } else {
            panic!("entry does not exists batch {id}");
        }
    }
}

struct RecordBatchEntry {
    id: u32,
    record_batch: RecordBatch,
    uses: usize,
}

impl RecordBatchEntry {
    pub fn new(id: u32, record_batch: RecordBatch) -> Self {
        Self {
            id,
            record_batch,
            uses: 0,
        }
    }
}

enum TopKState {
    Primitive(PrimitiveHeap),
    Generic(GenericHeap),
}

impl TopKState {
    fn try_new(data_type: &DataType, options: SortOptions, limit: usize) -> Result<Self> {
        let kind = match data_type {
            DataType::Int64 => Some(PrimitiveKind::Int64),
            DataType::UInt64 => Some(PrimitiveKind::UInt64),
            DataType::Float64 => Some(PrimitiveKind::Float64),
            _ => None,
        };
        if let Some(kind) = kind {
            return Ok(Self::Primitive(PrimitiveHeap {
                kind,
                options,
                heap: BinaryHeap::with_capacity(limit),
            }));
        }
        let sort_field = SortField::new_with_options(data_type.clone(), options);
        let row_converter = RowConverter::new(vec![sort_field])?;
        Ok(Self::Generic(GenericHeap {
            row_converter,
            heap: BinaryHeap::with_capacity(limit),
        }))
    }

    fn process_column(
        &mut self,
        sort_column: &ArrayRef,
        limit: usize,
        registry: &mut RecordBatchRegistry,
        entry: &mut RecordBatchEntry,
    ) -> Result<()> {
        match self {
            Self::Primitive(heap) => heap.process_column(sort_column, limit, registry, entry),
            Self::Generic(heap) => heap.process_column(sort_column, limit, registry, entry),
        }
    }

    fn drain_sorted_indices(&mut self) -> Vec<(u32, usize)> {
        match self {
            Self::Primitive(heap) => std::mem::take(&mut heap.heap)
                .into_sorted_vec()
                .into_iter()
                .map(|row| (row.batch_id, row.row_id))
                .collect(),
            Self::Generic(heap) => std::mem::take(&mut heap.heap)
                .into_sorted_vec()
                .into_iter()
                .map(|row| (row.batch_id, row.row_id))
                .collect(),
        }
    }
}

#[derive(Clone, Copy)]
enum PrimitiveKind {
    Int64,
    UInt64,
    Float64,
}

struct PrimitiveHeap {
    kind: PrimitiveKind,
    options: SortOptions,
    heap: BinaryHeap<PrimitiveHeapRow>,
}

impl PrimitiveHeap {
    fn process_column(
        &mut self,
        sort_column: &ArrayRef,
        limit: usize,
        registry: &mut RecordBatchRegistry,
        entry: &mut RecordBatchEntry,
    ) -> Result<()> {
        let desc = self.options.descending;
        match self.kind {
            PrimitiveKind::Int64 => {
                let Some(array) = sort_column.as_primitive_opt::<Int64Type>() else {
                    return internal_err!(
                        "TopKHeapStream: expected Int64 sort column, got {}",
                        sort_column.data_type()
                    );
                };
                self.push_array(array, |v| encode_i64_key(v, desc), limit, registry, entry);
            }
            PrimitiveKind::UInt64 => {
                let Some(array) = sort_column.as_primitive_opt::<UInt64Type>() else {
                    return internal_err!(
                        "TopKHeapStream: expected UInt64 sort column, got {}",
                        sort_column.data_type()
                    );
                };
                self.push_array(array, |v| encode_u64_key(v, desc), limit, registry, entry);
            }
            PrimitiveKind::Float64 => {
                let Some(array) = sort_column.as_primitive_opt::<Float64Type>() else {
                    return internal_err!(
                        "TopKHeapStream: expected Float64 sort column, got {}",
                        sort_column.data_type()
                    );
                };
                self.push_array(array, |v| encode_f64_key(v, desc), limit, registry, entry);
            }
        }
        Ok(())
    }

    fn push_array<T: ArrowPrimitiveType>(
        &mut self,
        array: &PrimitiveArray<T>,
        encode: impl Fn(T::Native) -> u64,
        limit: usize,
        registry: &mut RecordBatchRegistry,
        entry: &mut RecordBatchEntry,
    ) {
        const VALID_TAG: u8 = 1;
        let null_tag = if self.options.nulls_first { 0 } else { u8::MAX };
        let values = array.values();
        if array.null_count() == 0 {
            for (row_index, &val) in values.iter().enumerate() {
                self.push_row((VALID_TAG, encode(val)), row_index, limit, registry, entry);
            }
        } else {
            for (row_index, &val) in values.iter().enumerate() {
                let key = if array.is_valid(row_index) {
                    (VALID_TAG, encode(val))
                } else {
                    (null_tag, 0)
                };
                self.push_row(key, row_index, limit, registry, entry);
            }
        }
    }

    #[inline]
    fn push_row(
        &mut self,
        key: (u8, u64),
        row_index: usize,
        limit: usize,
        registry: &mut RecordBatchRegistry,
        entry: &mut RecordBatchEntry,
    ) {
        if self.heap.len() < limit {
            entry.uses += 1;
            self.heap.push(PrimitiveHeapRow {
                key,
                row_id: row_index,
                batch_id: entry.id,
            });
        } else if let Some(mut top) = self.heap.peek_mut()
            && key < top.key
        {
            if top.batch_id != entry.id {
                entry.uses += 1;
                registry.remove_use_from_entry(top.batch_id);
            }
            top.key = key;
            top.row_id = row_index;
            top.batch_id = entry.id;
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct PrimitiveHeapRow {
    // `(tag, ordered_key)` mirrors Arrow `RowConverter`: 0=nulls_first, 1=valid, 255=nulls_last.
    key: (u8, u64),
    row_id: usize,
    batch_id: u32,
}

impl PartialEq for PrimitiveHeapRow {
    fn eq(&self, other: &Self) -> bool {
        self.key == other.key
    }
}

impl Eq for PrimitiveHeapRow {}

impl PartialOrd for PrimitiveHeapRow {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for PrimitiveHeapRow {
    fn cmp(&self, other: &Self) -> Ordering {
        self.key.cmp(&other.key)
    }
}

struct GenericHeap {
    row_converter: RowConverter,
    heap: BinaryHeap<HeapRow>,
}

impl GenericHeap {
    fn process_column(
        &mut self,
        sort_column: &ArrayRef,
        limit: usize,
        registry: &mut RecordBatchRegistry,
        entry: &mut RecordBatchEntry,
    ) -> Result<()> {
        let converted_rows = self
            .row_converter
            .convert_columns(std::slice::from_ref(sort_column))?;
        for row_index in 0..sort_column.len() {
            let row = converted_rows.row(row_index);
            let row_bytes = row.as_ref();
            if self.heap.len() < limit {
                entry.uses += 1;
                self.heap.push(HeapRow {
                    sort_value: row_bytes.to_vec(),
                    row_id: row_index,
                    batch_id: entry.id,
                });
            } else if let Some(mut top) = self.heap.peek_mut()
                && row_bytes < top.sort_value.as_slice()
            {
                if top.batch_id != entry.id {
                    entry.uses += 1;
                    registry.remove_use_from_entry(top.batch_id);
                }
                top.sort_value.clear();
                top.sort_value.extend_from_slice(row_bytes);
                top.row_id = row_index;
                top.batch_id = entry.id;
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct HeapRow {
    sort_value: Vec<u8>,
    row_id: usize,
    batch_id: u32,
}

impl PartialEq for HeapRow {
    fn eq(&self, other: &Self) -> bool {
        self.sort_value == other.sort_value
    }
}

impl Eq for HeapRow {}

impl PartialOrd for HeapRow {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for HeapRow {
    fn cmp(&self, other: &Self) -> Ordering {
        self.sort_value.cmp(&other.sort_value)
    }
}

#[inline]
fn encode_i64_key(value: i64, descending: bool) -> u64 {
    let ordered = (value as u64) ^ (1u64 << 63);
    if descending { !ordered } else { ordered }
}

#[inline]
fn encode_u64_key(value: u64, descending: bool) -> u64 {
    if descending { !value } else { value }
}

#[inline]
fn encode_f64_key(value: f64, descending: bool) -> u64 {
    // IEEE 754 totalOrder bit-flip: negative floats invert all bits, non-negative flip sign bit.
    let bits = value.to_bits();
    let mask = if (bits >> 63) != 0 {
        u64::MAX
    } else {
        1u64 << 63
    };
    let ordered = bits ^ mask;
    if descending { !ordered } else { ordered }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::{
        array::{
            Array, BooleanArray, Float32Array, Float64Array, Int32Array, Int64Array, StringArray,
            TimestampMillisecondArray, UInt64Array,
        },
        datatypes::{DataType, Field, Schema, TimeUnit},
        util::pretty::pretty_format_batches,
    };
    use datafusion::{common::DataFusionError, physical_plan::stream::RecordBatchStreamAdapter};

    use super::*;

    struct TestRecordBatchStream {
        schema: SchemaRef,
        batches: Vec<RecordBatch>,
        index: usize,
    }

    impl TestRecordBatchStream {
        fn new(schema: SchemaRef, batches: Vec<RecordBatch>) -> Self {
            Self {
                schema,
                batches,
                index: 0,
            }
        }
    }

    impl Stream for TestRecordBatchStream {
        type Item = Result<RecordBatch>;

        fn poll_next(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            if self.index < self.batches.len() {
                let batch = self.batches[self.index].clone();
                self.index += 1;
                Poll::Ready(Some(Ok(batch)))
            } else {
                Poll::Ready(None)
            }
        }
    }

    impl RecordBatchStream for TestRecordBatchStream {
        fn schema(&self) -> SchemaRef {
            self.schema.clone()
        }
    }

    #[tokio::test]
    async fn test_cache_topk_stream_descending() {
        // Create schema with name and count columns
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("count", DataType::Int64, false),
        ]));

        // Create test data with multiple batches
        let batch1 = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec![
                    "item1", "item7", "item8", "item6", "item2", "item3",
                ])),
                Arc::new(Int64Array::from(vec![10, 12, 13, 24, 25, 15])),
            ],
        )
        .unwrap();

        let batch2 = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["item4", "item5"])),
                Arc::new(Int64Array::from(vec![5, 30])),
            ],
        )
        .unwrap();

        let test_stream = TestRecordBatchStream::new(schema.clone(), vec![batch1, batch2]);
        let stream: SendableRecordBatchStream = Box::pin(test_stream);

        // Create CacheTopkStream for top-3 descending by count
        let mut topk_stream = TopKHeapStream::new(
            schema.clone(),
            stream,
            "count".to_string(),
            SortOptions::default().desc(),
            5, // limit
        )
        .unwrap();

        let mut results = Vec::new();
        while let Some(result) = topk_stream.next().await {
            match result {
                Ok(batch) => {
                    if batch.num_rows() > 0 {
                        results.push(batch);
                    }
                }
                Err(e) => panic!("Stream error: {e}"),
            }
        }

        println!("{}", pretty_format_batches(&results).unwrap());

        // Should have one final result batch with top-3 items
        assert_eq!(results.len(), 1);
        let final_batch = &results[0];
        assert_eq!(final_batch.num_rows(), 5);
        // println!("{}", pretty_format_batches(&[final_batch.clone()]).unwrap());
        // Verify the results are in descending order: item5(30), item2(25), item3(15)
        let names = final_batch
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let counts = final_batch
            .column(1)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();

        assert_eq!(names.value(0), "item5");
        assert_eq!(counts.value(0), 30);
        assert_eq!(names.value(1), "item2");
        assert_eq!(counts.value(1), 25);
        assert_eq!(names.value(2), "item6");
        assert_eq!(counts.value(2), 24);
    }

    #[tokio::test]
    async fn test_cache_topk_stream_ascending() {
        // Create schema
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("value", DataType::Int64, false),
        ]));

        // Create test data
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["a", "b", "c", "d", "e"])),
                Arc::new(Int64Array::from(vec![50, 20, 80, 10, 30])),
            ],
        )
        .unwrap();

        let test_stream = TestRecordBatchStream::new(schema.clone(), vec![batch]);
        let stream: SendableRecordBatchStream = Box::pin(test_stream);

        // Create CacheTopkStream for top-3 ascending by value
        let mut topk_stream = TopKHeapStream::new(
            schema.clone(),
            stream,
            "value".to_string(),
            SortOptions::default().asc(),
            5, // limit
        )
        .unwrap();

        let mut results = Vec::new();
        while let Some(result) = topk_stream.next().await {
            match result {
                Ok(batch) => {
                    if batch.num_rows() > 0 {
                        results.push(batch);
                    }
                }
                Err(e) => panic!("Stream error: {e}"),
            }
        }

        println!("{}", pretty_format_batches(&results).unwrap());
        // Should have one final result batch with top-3 smallest items
        assert_eq!(results.len(), 1);
        let final_batch = &results[0];
        assert_eq!(final_batch.num_rows(), 5);
        // println!("{}", pretty_format_batches(&[final_batch.clone()]).unwrap());

        // Verify the results are in ascending order: d(10), b(20), e(30)
        let names = final_batch
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let values = final_batch
            .column(1)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();

        assert_eq!(names.value(0), "d");
        assert_eq!(values.value(0), 10);
        assert_eq!(names.value(1), "b");
        assert_eq!(values.value(1), 20);
        assert_eq!(names.value(2), "e");
        assert_eq!(values.value(2), 30);
    }

    #[tokio::test]
    async fn test_cache_topk_stream_limit() {
        // Create schema
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Utf8, false),
            Field::new("score", DataType::Int64, false),
        ]));

        // Create test data with more items than limit
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec![
                    "id1", "id2", "id3", "id4", "id5", "id6",
                ])),
                Arc::new(Int64Array::from(vec![100, 200, 50, 300, 150, 75])),
            ],
        )
        .unwrap();

        let test_stream = TestRecordBatchStream::new(schema.clone(), vec![batch]);
        let stream: SendableRecordBatchStream = Box::pin(test_stream);

        // Create CacheTopkStream for top-2 descending by score
        let mut topk_stream = TopKHeapStream::new(
            schema.clone(),
            stream,
            "score".to_string(),
            SortOptions::default().desc(),
            2, // limit to 2
        )
        .unwrap();

        let mut results = Vec::new();
        while let Some(result) = topk_stream.next().await {
            match result {
                Ok(batch) => {
                    if batch.num_rows() > 0 {
                        results.push(batch);
                    }
                }
                Err(e) => panic!("Stream error: {e}"),
            }
        }

        println!("{}", pretty_format_batches(&results).unwrap());
        // println!("{}", pretty_format_batches(&results).unwrap());
        // Should have one final result batch with top-2 items only
        assert_eq!(results.len(), 1);
        let final_batch = &results[0];
        // the final batch rows can never be less than the limit when
        // enough data is present
        assert!(final_batch.num_rows() >= 2);

        // Verify the results are the top-2: id4(300), id2(200)
        let ids = final_batch
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let scores = final_batch
            .column(1)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();

        assert_eq!(ids.value(0), "id4");
        assert_eq!(scores.value(0), 300);
        assert_eq!(ids.value(1), "id2");
        assert_eq!(scores.value(1), 200);
    }

    #[tokio::test]
    async fn test_complex_schema_final_row_construction() {
        // Test with a very complex schema including different data types
        let schema = Arc::new(Schema::new(vec![
            Field::new("user_name", DataType::Utf8, false),
            Field::new("is_premium", DataType::Boolean, false),
            Field::new("score", DataType::Float32, false),
            Field::new("rank", DataType::Int64, false),
            Field::new("session_id", DataType::Int32, false),
            Field::new(
                "timestamp",
                DataType::Timestamp(TimeUnit::Millisecond, None),
                false,
            ),
            Field::new("region", DataType::Utf8, true),
        ]));

        // Create batches with mixed data types
        let batch1 = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["alice", "bob", "carol"])),
                Arc::new(BooleanArray::from(vec![true, false, true])),
                Arc::new(Float32Array::from(vec![75.5, 67.2, 82.1])),
                Arc::new(Int64Array::from(vec![10, 20, 15])),
                Arc::new(Int32Array::from(vec![1001, 1002, 1003])),
                Arc::new(TimestampMillisecondArray::from(vec![
                    1000000, 2000000, 1500000,
                ])),
                Arc::new(StringArray::from(vec![Some("US"), Some("EU"), None])),
            ],
        )
        .unwrap();

        let batch2 = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["diana", "eve"])),
                Arc::new(BooleanArray::from(vec![true, false])),
                Arc::new(Float32Array::from(vec![95.7, 88.3])),
                Arc::new(Int64Array::from(vec![5, 8])),
                Arc::new(Int32Array::from(vec![1004, 1005])),
                Arc::new(TimestampMillisecondArray::from(vec![3000000, 2500000])),
                Arc::new(StringArray::from(vec![Some("APAC"), Some("US")])),
            ],
        )
        .unwrap();

        let test_stream = TestRecordBatchStream::new(schema.clone(), vec![batch1, batch2]);
        let stream: SendableRecordBatchStream = Box::pin(test_stream);

        let mut topk_stream = TopKHeapStream::new(
            schema.clone(),
            stream,
            "score".to_string(),
            SortOptions::default().desc(),
            5, // all 5 rows
        )
        .unwrap();

        let mut results = Vec::new();
        while let Some(result) = topk_stream.next().await {
            match result {
                Ok(batch) => {
                    if batch.num_rows() > 0 {
                        results.push(batch);
                    }
                }
                Err(e) => panic!("Stream error: {e}"),
            }
        }

        assert_eq!(results.len(), 1);
        let final_batch = &results[0];
        assert_eq!(final_batch.num_rows(), 5);
        assert_eq!(final_batch.num_columns(), 7);

        // Verify all data types are preserved correctly
        // Expected order: diana(95.7), eve(88.3), carol(82.1), alice(75.5), bob(67.2)
        let user_names = final_batch
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let is_premium = final_batch
            .column(1)
            .as_any()
            .downcast_ref::<BooleanArray>()
            .unwrap();
        let scores = final_batch
            .column(2)
            .as_any()
            .downcast_ref::<Float32Array>()
            .unwrap();
        let ranks = final_batch
            .column(3)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        let session_ids = final_batch
            .column(4)
            .as_any()
            .downcast_ref::<Int32Array>()
            .unwrap();
        let timestamps = final_batch
            .column(5)
            .as_any()
            .downcast_ref::<TimestampMillisecondArray>()
            .unwrap();
        let regions = final_batch
            .column(6)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();

        // First row: diana (highest score)
        assert_eq!(user_names.value(0), "diana");
        assert!(is_premium.value(0));
        assert!((scores.value(0) - 95.7).abs() < f32::EPSILON);
        assert_eq!(ranks.value(0), 5);
        assert_eq!(session_ids.value(0), 1004);
        assert_eq!(timestamps.value(0), 3000000);
        assert_eq!(regions.value(0), "APAC");

        // Second row: eve
        assert_eq!(user_names.value(1), "eve");
        assert!(!is_premium.value(1));
        assert!((scores.value(1) - 88.3).abs() < f32::EPSILON);
        assert_eq!(ranks.value(1), 8);
        assert_eq!(session_ids.value(1), 1005);
        assert_eq!(timestamps.value(1), 2500000);
        assert_eq!(regions.value(1), "US");

        // Third row: carol
        assert_eq!(user_names.value(2), "carol");
        assert!(is_premium.value(2));
        assert!((scores.value(2) - 82.1).abs() < f32::EPSILON);
        assert_eq!(ranks.value(2), 15);
        assert_eq!(session_ids.value(2), 1003);
        assert_eq!(timestamps.value(2), 1500000);
        assert!(regions.is_null(2));

        println!("{}", pretty_format_batches(&results).unwrap());
    }

    #[tokio::test]
    async fn test_many_batches_force_eviction() {
        // Test with many batches where we have more batches than the limit
        // This forces the registry to manage entries across different batches
        let schema = Arc::new(Schema::new(vec![
            Field::new("batch_name", DataType::Utf8, false),
            Field::new("value", DataType::Int64, false),
        ]));

        // Create 6 batches, each with 1 row, but limit to only 3 results
        let mut batches = Vec::new();
        let values = [10, 50, 20, 80, 30, 90]; // 90, 80, 50 should be top 3
        //
        for (i, &value) in values.iter().enumerate() {
            let batch = RecordBatch::try_new(
                schema.clone(),
                vec![
                    Arc::new(StringArray::from(vec![format!("batch_{}", i)])),
                    Arc::new(Int64Array::from(vec![value])),
                ],
            )
            .unwrap();
            batches.push(batch);
        }

        let test_stream = TestRecordBatchStream::new(schema.clone(), batches);
        let stream: SendableRecordBatchStream = Box::pin(test_stream);

        let mut topk_stream = TopKHeapStream::new(
            schema.clone(),
            stream,
            "value".to_string(),
            SortOptions::default().desc(),
            3, // limit to 3, but we have 6 batches
        )
        .unwrap();

        let mut results = Vec::new();
        while let Some(result) = topk_stream.next().await {
            match result {
                Ok(batch) => {
                    if batch.num_rows() > 0 {
                        results.push(batch);
                    }
                }
                Err(e) => panic!("Stream error: {e}"),
            }
        }

        assert_eq!(results.len(), 1);
        let final_batch = &results[0];
        assert_eq!(final_batch.num_rows(), 3);

        // Should be: batch_5(90), batch_3(80), batch_1(50)
        let names = final_batch
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let values = final_batch
            .column(1)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();

        assert_eq!(names.value(0), "batch_5");
        assert_eq!(values.value(0), 90);
        assert_eq!(names.value(1), "batch_3");
        assert_eq!(values.value(1), 80);
        assert_eq!(names.value(2), "batch_1");
        assert_eq!(values.value(2), 50);

        println!("{}", pretty_format_batches(&results).unwrap());
    }

    #[tokio::test]
    async fn test_input_error_is_propagated() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("count", DataType::Int64, false),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["a", "b"])),
                Arc::new(Int64Array::from(vec![1, 2])),
            ],
        )
        .unwrap();
        let input = futures::stream::iter(vec![
            Ok(batch),
            Err(DataFusionError::Execution("cast failed".to_string())),
        ]);
        let stream: SendableRecordBatchStream =
            Box::pin(RecordBatchStreamAdapter::new(schema.clone(), input));

        let mut topk_stream = TopKHeapStream::new(
            schema,
            stream,
            "count".to_string(),
            SortOptions::default().desc(),
            5,
        )
        .unwrap();

        let mut err = None;
        while let Some(result) = topk_stream.next().await {
            if let Err(e) = result {
                err = Some(e);
                break;
            }
        }
        assert!(err.unwrap().to_string().contains("cast failed"));
    }

    #[tokio::test]
    async fn test_missing_sort_field_is_error() {
        let schema = Arc::new(Schema::new(vec![Field::new(
            "count",
            DataType::Int64,
            false,
        )]));
        let stream: SendableRecordBatchStream =
            Box::pin(TestRecordBatchStream::new(schema.clone(), vec![]));

        let res = TopKHeapStream::new(
            schema,
            stream,
            "missing".to_string(),
            SortOptions::default().desc(),
            5,
        );
        assert!(res.is_err());
    }

    #[test]
    fn test_registry_frees_entry_when_multiple_uses_decrement_to_zero() {
        let schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Int64, false)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int64Array::from(vec![1, 2, 3]))],
        )
        .unwrap();
        let mut registry = RecordBatchRegistry::new();
        let mut entry = registry.register_entry(batch);
        let id = entry.id;
        entry.uses = 3;
        registry.submit_entry(entry);

        registry.remove_use_from_entry(id);
        assert_eq!(registry.store[&id].uses, 2);
        registry.remove_use_from_entry(id);
        assert_eq!(registry.store[&id].uses, 1);
        registry.remove_use_from_entry(id);
        assert!(!registry.store.contains_key(&id));
    }

    #[test]
    fn test_topk_heap_evicts_multi_use_batch_from_registry() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("count", DataType::Int64, false),
        ]));
        let batch1 = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["a", "b", "c"])),
                Arc::new(Int64Array::from(vec![1, 2, 3])),
            ],
        )
        .unwrap();
        let batch2 = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["d", "e", "f"])),
                Arc::new(Int64Array::from(vec![10, 20, 30])),
            ],
        )
        .unwrap();

        let stream: SendableRecordBatchStream =
            Box::pin(TestRecordBatchStream::new(schema.clone(), vec![]));
        let mut topk = TopKHeapStream::new(
            schema,
            stream,
            "count".to_string(),
            SortOptions::default().desc(),
            2,
        )
        .unwrap();

        topk.process_batch(batch1).unwrap();
        assert_eq!(topk.record_batch_registry.store.len(), 1);
        assert_eq!(topk.record_batch_registry.store[&0].uses, 2);

        topk.process_batch(batch2).unwrap();
        assert!(!topk.record_batch_registry.store.contains_key(&0));
        assert_eq!(topk.record_batch_registry.store.len(), 1);
        assert_eq!(topk.record_batch_registry.store[&1].uses, 2);
    }

    #[tokio::test]
    async fn test_primitive_topk_table_driven_i64_u64_f64_with_nulls() {
        let i64_schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Int64, true)]));
        for (descending, expected) in [
            (false, vec![None, Some(i64::MIN), Some(-5), Some(0)]),
            (true, vec![None, Some(i64::MAX), Some(10), Some(0)]),
        ] {
            let batch = RecordBatch::try_new(
                i64_schema.clone(),
                vec![Arc::new(Int64Array::from(vec![
                    Some(10),
                    Some(-5),
                    None,
                    Some(i64::MAX),
                    Some(0),
                    Some(i64::MIN),
                ]))],
            )
            .unwrap();
            let stream: SendableRecordBatchStream =
                Box::pin(TestRecordBatchStream::new(i64_schema.clone(), vec![batch]));
            let mut topk = TopKHeapStream::new(
                i64_schema.clone(),
                stream,
                "v".to_string(),
                SortOptions {
                    descending,
                    nulls_first: true,
                },
                4,
            )
            .unwrap();
            let out = topk.next().await.unwrap().unwrap();
            assert!(topk.next().await.is_none());
            let got: Vec<Option<i64>> = out.column(0).as_primitive::<Int64Type>().iter().collect();
            assert_eq!(got, expected, "i64 descending={descending}");
        }

        let u64_schema = Arc::new(Schema::new(vec![Field::new("v", DataType::UInt64, true)]));
        for (descending, expected) in [
            (false, vec![None, Some(0), Some(5)]),
            (true, vec![None, Some(u64::MAX), Some(100)]),
        ] {
            let batch = RecordBatch::try_new(
                u64_schema.clone(),
                vec![Arc::new(UInt64Array::from(vec![
                    Some(100),
                    Some(5),
                    None,
                    Some(u64::MAX),
                    Some(0),
                ]))],
            )
            .unwrap();
            let stream: SendableRecordBatchStream =
                Box::pin(TestRecordBatchStream::new(u64_schema.clone(), vec![batch]));
            let mut topk = TopKHeapStream::new(
                u64_schema.clone(),
                stream,
                "v".to_string(),
                SortOptions {
                    descending,
                    nulls_first: true,
                },
                3,
            )
            .unwrap();
            let out = topk.next().await.unwrap().unwrap();
            let got: Vec<Option<u64>> = out.column(0).as_primitive::<UInt64Type>().iter().collect();
            assert_eq!(got, expected, "u64 descending={descending}");
        }

        let f64_schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Float64, true)]));
        for (descending, expected) in [
            (
                false,
                vec![None, Some(f64::NEG_INFINITY), Some(-2.5), Some(-0.0)],
            ),
            (true, vec![None, Some(f64::INFINITY), Some(3.5), Some(0.0)]),
        ] {
            let batch = RecordBatch::try_new(
                f64_schema.clone(),
                vec![Arc::new(Float64Array::from(vec![
                    Some(3.5),
                    Some(-2.5),
                    None,
                    Some(f64::INFINITY),
                    Some(f64::NEG_INFINITY),
                    Some(0.0),
                    Some(-0.0),
                ]))],
            )
            .unwrap();
            let stream: SendableRecordBatchStream =
                Box::pin(TestRecordBatchStream::new(f64_schema.clone(), vec![batch]));
            let mut topk = TopKHeapStream::new(
                f64_schema.clone(),
                stream,
                "v".to_string(),
                SortOptions {
                    descending,
                    nulls_first: true,
                },
                4,
            )
            .unwrap();
            let out = topk.next().await.unwrap().unwrap();
            let got: Vec<Option<u64>> = out
                .column(0)
                .as_primitive::<Float64Type>()
                .iter()
                .map(|v| v.map(f64::to_bits))
                .collect();
            let want: Vec<Option<u64>> = expected.iter().map(|v| v.map(f64::to_bits)).collect();
            assert_eq!(got, want, "f64 descending={descending}");
        }
    }

    #[tokio::test]
    async fn test_topk_heap_size_hint_and_column_type_mismatch_errors() {
        let declared = Arc::new(Schema::new(vec![Field::new("v", DataType::Int64, false)]));
        let actual = Arc::new(Schema::new(vec![Field::new("v", DataType::Utf8, false)]));
        let mismatched_batch =
            RecordBatch::try_new(actual, vec![Arc::new(StringArray::from(vec!["oops"]))]).unwrap();
        let stream: SendableRecordBatchStream = Box::pin(RecordBatchStreamAdapter::new(
            declared.clone(),
            futures::stream::iter(vec![Ok(mismatched_batch)]),
        ));
        let mut topk = TopKHeapStream::new(
            declared,
            stream,
            "v".to_string(),
            SortOptions::default().desc(),
            2,
        )
        .unwrap();
        assert_eq!(topk.size_hint(), (0, Some(1)));

        let err = topk.next().await.unwrap().unwrap_err();
        assert!(matches!(err, DataFusionError::Internal(_)), "got {err:?}");
    }

    #[tokio::test]
    async fn test_primitive_heap_matches_row_converter_all_sort_options() {
        let arrays: [(&str, ArrayRef); 3] = [
            (
                "i64",
                Arc::new(Int64Array::from(vec![
                    Some(10),
                    None,
                    Some(i64::MIN),
                    Some(i64::MAX),
                    Some(0),
                    None,
                    Some(-7),
                ])),
            ),
            (
                "u64",
                Arc::new(UInt64Array::from(vec![
                    Some(10),
                    None,
                    Some(0),
                    Some(u64::MAX),
                    Some(5),
                    None,
                ])),
            ),
            (
                "f64",
                Arc::new(Float64Array::from(vec![
                    Some(3.5),
                    None,
                    Some(f64::NEG_INFINITY),
                    Some(f64::INFINITY),
                    Some(-0.0),
                    Some(0.0),
                    Some(f64::NAN),
                    None,
                ])),
            ),
        ];

        for (label, array) in arrays {
            let schema = Arc::new(Schema::new(vec![Field::new(
                "v",
                array.data_type().clone(),
                true,
            )]));
            let batch = RecordBatch::try_new(schema.clone(), vec![Arc::clone(&array)]).unwrap();
            for descending in [false, true] {
                for nulls_first in [false, true] {
                    let options = SortOptions {
                        descending,
                        nulls_first,
                    };
                    let limit = 4;

                    let stream: SendableRecordBatchStream = Box::pin(TestRecordBatchStream::new(
                        schema.clone(),
                        vec![batch.clone()],
                    ));
                    let mut prim = TopKHeapStream::new(
                        schema.clone(),
                        stream,
                        "v".to_string(),
                        options,
                        limit,
                    )
                    .unwrap();
                    let prim_out = prim.next().await.unwrap().unwrap();

                    let row_converter = RowConverter::new(vec![SortField::new_with_options(
                        array.data_type().clone(),
                        options,
                    )])
                    .unwrap();
                    let mut generic = GenericHeap {
                        row_converter,
                        heap: BinaryHeap::with_capacity(limit),
                    };
                    let mut registry = RecordBatchRegistry::new();
                    let mut entry = registry.register_entry(batch.clone());
                    generic
                        .process_column(&array, limit, &mut registry, &mut entry)
                        .unwrap();
                    registry.submit_entry(entry);
                    let generic_indices: Vec<(usize, usize)> = generic
                        .heap
                        .into_sorted_vec()
                        .into_iter()
                        .map(|r| (0, r.row_id))
                        .collect();
                    let generic_out = interleave_record_batch(&[&batch], &generic_indices).unwrap();

                    assert_eq!(
                        pretty_format_batches(&[prim_out]).unwrap().to_string(),
                        pretty_format_batches(&[generic_out]).unwrap().to_string(),
                        "{label} descending={descending} nulls_first={nulls_first}"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn test_desc_nulls_last_with_1000_null_groups_keeps_non_null_winner() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("max_v", DataType::Int64, true),
        ]));
        let mut names: Vec<String> = (0..1000).map(|i| format!("null_g{i}")).collect();
        let mut vals: Vec<Option<i64>> = vec![None; 1000];
        names.push("winner".to_string());
        vals.push(Some(7));

        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(names)),
                Arc::new(Int64Array::from(vals)),
            ],
        )
        .unwrap();

        let options = SortOptions {
            descending: true,
            nulls_first: false,
        };
        for limit in [1usize, 1000usize] {
            let stream: SendableRecordBatchStream = Box::pin(TestRecordBatchStream::new(
                schema.clone(),
                vec![batch.clone()],
            ));
            let mut topk =
                TopKHeapStream::new(schema.clone(), stream, "max_v".to_string(), options, limit)
                    .unwrap();
            let out = topk.next().await.unwrap().unwrap();
            assert_eq!(out.num_rows(), limit);
            assert_eq!(out.column(0).as_string::<i32>().value(0), "winner");
            assert_eq!(out.column(1).as_primitive::<Int64Type>().value(0), 7);
        }
    }
}
