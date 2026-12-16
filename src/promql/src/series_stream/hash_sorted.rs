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

//! The hash-sorted stream: one partition's hash-ordered chains read one series at a time, the
//! minimum head hash across chains being the next series.

use std::{hash::Hasher, sync::Arc};

use config::{
    TIMESTAMP_COL_NAME,
    meta::promql::{
        HASH_LABEL, VALUE_LABEL,
        value::{Labels, Sample},
    },
    utils::hash::gxhash,
};
use datafusion::{
    arrow::{
        array::{
            Array, AsArray, Float64Array, Int64Array, RecordBatch, StringArray, StringViewArray,
            UInt64Array,
        },
        datatypes::{DataType, Float64Type, Int64Type, Schema, UInt64Type},
    },
    error::{DataFusionError, Result},
    execution::SendableRecordBatchStream,
};
use futures::TryStreamExt;

use super::{SeriesStream, plan::LabelColumns};
use crate::{
    series_loader::label_interner::LabelInterner,
    utils::{batch_run_len, extend_samples},
};

/// One partition's series stream; every chain holds one run per series, so the minimum head hash is
/// the next series.
pub(crate) struct HashSortedSeriesStream {
    cursors: Vec<ChainCursor>,
    cols: Arc<LabelColumns>,
    label_names: Vec<String>,
    group_slots: Vec<usize>,
    series_slots: Vec<usize>,
    /// One interner per series label column, so the emitted series share label allocations.
    interners: Vec<LabelInterner>,
    offset: i64,
    /// Hash of the series `advance` yielded, until `consume` takes it.
    current: Option<u64>,
    /// The head batch and row of that series, kept past `consume` so its labels can still be read.
    head: Option<(Arc<CursorBatch>, usize)>,
    stale_markers: bool,
}

impl HashSortedSeriesStream {
    pub(super) async fn start(
        streams: Vec<SendableRecordBatchStream>,
        cols: Arc<LabelColumns>,
        offset: i64,
    ) -> Result<Self> {
        let (label_names, group_slots, series_slots) = resolve_label_slots(&cols);
        let mut cursors = Vec::with_capacity(streams.len());
        for stream in streams {
            cursors.push(ChainCursor::start(stream, &label_names).await?);
        }
        let interners = cols
            .series
            .iter()
            .map(|name| LabelInterner::new(name.clone()))
            .collect();
        Ok(Self {
            cursors,
            cols,
            label_names,
            group_slots,
            series_slots,
            interners,
            offset,
            current: None,
            head: None,
            stale_markers: config::get_config().prom.staleness_markers_enabled,
        })
    }
}

impl SeriesStream for HashSortedSeriesStream {
    async fn advance(&mut self) -> Result<Option<u64>> {
        let Some((cursor_idx, hash)) = self
            .cursors
            .iter()
            .enumerate()
            .filter_map(|(i, cursor)| cursor.head_hash().map(|hash| (i, hash)))
            .min_by_key(|&(_, hash)| hash)
        else {
            self.current = None;
            self.head = None;
            return Ok(None);
        };
        self.current = Some(hash);
        let cursor = &self.cursors[cursor_idx];
        let batch = cursor.current.as_ref().expect("head_hash implies a batch");
        let row = cursor.row;
        let mut hasher = gxhash::new_hasher();
        for (&slot, name) in self.group_slots.iter().zip(self.cols.group.iter()) {
            let values = &batch.labels[slot];
            if !values.is_null(row) {
                hasher.write(name.as_bytes());
                hasher.write(values.value(row).as_bytes());
            }
        }
        self.head = Some((Arc::clone(batch), row));
        Ok(Some(hasher.finish()))
    }

    fn labels(&mut self) -> Labels {
        let (batch, row) = self.head.as_ref().expect("a series is current");
        let row = *row;
        self.series_slots
            .iter()
            .zip(self.interners.iter_mut())
            .filter_map(|(&slot, interner)| {
                let values = &batch.labels[slot];
                (!values.is_null(row)).then(|| interner.intern(values.value(row)))
            })
            .collect()
    }

    async fn consume(&mut self, samples: &mut Vec<Sample>) -> Result<()> {
        let hash = self.current.take().expect("advance yielded a series");
        samples.clear();
        for cursor in &mut self.cursors {
            if cursor.head_hash() == Some(hash) {
                cursor
                    .consume_run(
                        hash,
                        self.offset,
                        self.stale_markers,
                        &self.label_names,
                        samples,
                    )
                    .await?;
            }
        }
        // Skip sorting when samples are already ordered (e.g. a single sorted chain).
        if samples.len() > 1 && !samples.is_sorted_by_key(|sample| sample.timestamp) {
            samples.sort_unstable_by_key(|sample| sample.timestamp);
        }
        Ok(())
    }
}

/// One hash-ordered chain of non-overlapping files; a series is a single run per chain.
struct ChainCursor {
    stream: SendableRecordBatchStream,
    schema: Option<ChainSchema>,
    current: Option<Arc<CursorBatch>>,
    row: usize,
    head_hash: Option<u64>,
}

impl ChainCursor {
    async fn start(stream: SendableRecordBatchStream, label_names: &[String]) -> Result<Self> {
        let mut cursor = Self {
            stream,
            schema: None,
            current: None,
            row: 0,
            head_hash: None,
        };
        cursor.next_batch(label_names).await?;
        Ok(cursor)
    }

    #[inline]
    fn head_hash(&self) -> Option<u64> {
        self.head_hash
    }

    async fn next_batch(&mut self, label_names: &[String]) -> Result<()> {
        self.row = 0;
        loop {
            match self.stream.try_next().await? {
                Some(batch) if batch.num_rows() == 0 => continue,
                Some(batch) => {
                    let schema = match &self.schema {
                        Some(schema) => schema,
                        None => self
                            .schema
                            .insert(ChainSchema::resolve(batch.schema_ref(), label_names)?),
                    };
                    let loaded = CursorBatch::try_new(&batch, schema, label_names)?;
                    self.head_hash = Some(loaded.hashes.value(0));
                    self.current = Some(Arc::new(loaded));
                    return Ok(());
                }
                None => {
                    self.current = None;
                    self.head_hash = None;
                    return Ok(());
                }
            }
        }
    }

    /// Appends this chain's samples of series `hash`, following the run across
    /// batch boundaries until the hash changes or the chain ends.
    async fn consume_run(
        &mut self,
        hash: u64,
        offset: i64,
        stale_markers: bool,
        label_names: &[String],
        samples: &mut Vec<Sample>,
    ) -> Result<()> {
        while let Some(current) = &self.current {
            let hashes = current.hashes.values();
            if hashes[self.row] != hash {
                return Ok(());
            }
            let run_len = batch_run_len(hashes, self.row);
            extend_samples(
                samples,
                current.timestamps.values(),
                &current.values,
                self.row..self.row + run_len,
                offset,
                stale_markers,
            );
            self.row += run_len;
            if self.row < hashes.len() {
                self.head_hash = Some(hashes[self.row]);
                return Ok(());
            }
            self.next_batch(label_names).await?;
        }
        Ok(())
    }
}

struct ChainSchema {
    hash_idx: usize,
    ts_idx: usize,
    val_idx: usize,
    label_indices: Vec<usize>,
}

impl ChainSchema {
    fn resolve(schema: &Schema, label_names: &[String]) -> Result<Self> {
        let hash_idx = schema.index_of(HASH_LABEL)?;
        let ts_idx = schema.index_of(TIMESTAMP_COL_NAME)?;
        let val_idx = schema.index_of(VALUE_LABEL)?;
        let label_indices = label_names
            .iter()
            .map(|name| schema.index_of(name))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(Self {
            hash_idx,
            ts_idx,
            val_idx,
            label_indices,
        })
    }
}

struct CursorBatch {
    hashes: UInt64Array,
    timestamps: Int64Array,
    values: Float64Array,
    labels: Vec<CachedLabelColumn>,
}

impl CursorBatch {
    fn try_new(batch: &RecordBatch, schema: &ChainSchema, label_names: &[String]) -> Result<Self> {
        let hashes = batch
            .column(schema.hash_idx)
            .as_primitive_opt::<UInt64Type>()
            .ok_or_else(|| {
                DataFusionError::Execution(format!("{HASH_LABEL} column is not UInt64"))
            })?
            .clone();
        let timestamps = batch
            .column(schema.ts_idx)
            .as_primitive_opt::<Int64Type>()
            .ok_or_else(|| {
                DataFusionError::Execution(format!("{TIMESTAMP_COL_NAME} column is not Int64"))
            })?
            .clone();
        let values = batch
            .column(schema.val_idx)
            .as_primitive_opt::<Float64Type>()
            .ok_or_else(|| {
                DataFusionError::Execution(format!("{VALUE_LABEL} column is not Float64"))
            })?
            .clone();
        let labels = schema
            .label_indices
            .iter()
            .zip(label_names.iter())
            .map(|(&idx, name)| CachedLabelColumn::try_from_array(batch.column(idx).as_ref(), name))
            .collect::<Result<Vec<_>>>()?;
        Ok(Self {
            hashes,
            timestamps,
            values,
            labels,
        })
    }
}

enum CachedLabelColumn {
    Utf8(StringArray),
    Utf8View(StringViewArray),
}

impl CachedLabelColumn {
    fn try_from_array(column: &dyn Array, name: &str) -> Result<Self> {
        match column.data_type() {
            DataType::Utf8 => column
                .as_any()
                .downcast_ref::<StringArray>()
                .cloned()
                .map(Self::Utf8),
            DataType::Utf8View => column
                .as_any()
                .downcast_ref::<StringViewArray>()
                .cloned()
                .map(Self::Utf8View),
            _ => None,
        }
        .ok_or_else(|| {
            DataFusionError::Execution(format!("label column {name} is not Utf8 or Utf8View"))
        })
    }

    #[inline]
    fn is_null(&self, row: usize) -> bool {
        match self {
            Self::Utf8(values) => values.is_null(row),
            Self::Utf8View(values) => values.is_null(row),
        }
    }

    #[inline]
    fn value(&self, row: usize) -> &str {
        match self {
            Self::Utf8(values) => values.value(row),
            Self::Utf8View(values) => values.value(row),
        }
    }
}

fn resolve_label_slots(cols: &LabelColumns) -> (Vec<String>, Vec<usize>, Vec<usize>) {
    let mut names: Vec<String> = Vec::with_capacity(cols.group.len() + cols.series.len());
    let mut intern_slot = |name: &str| -> usize {
        if let Some(idx) = names.iter().position(|existing| existing == name) {
            idx
        } else {
            names.push(name.to_owned());
            names.len() - 1
        }
    };
    let group_slots = cols.group.iter().map(|name| intern_slot(name)).collect();
    let series_slots = cols.series.iter().map(|name| intern_slot(name)).collect();
    (names, group_slots, series_slots)
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use config::meta::promql::value::Value;
    use datafusion::{
        arrow::{
            array::{Float64Array, Int64Array, RecordBatch, UInt64Array},
            datatypes::{DataType, Field, Schema},
        },
        physical_plan::memory::MemoryStream,
    };
    use hashbrown::HashSet;

    use super::super::{
        matrix::group_sources,
        plan::{LabelColumns, series_label_columns},
        tests::*,
    };
    use crate::{
        aggregations::AggOp,
        functions::{self, RangeFunc},
        scalar_param::ScalarParam,
        streaming_eval::{RangeExpr, aggregate, eval_range, tests::*},
    };

    #[tokio::test]
    async fn test_streaming_matches_fused_for_all_pairs() {
        let ctx = session_ctx();
        register_sorted_table(&ctx);
        let range = Duration::from_secs(60);

        let agg_cases = [
            AggOp::Avg,
            AggOp::Bottomk(ScalarParam::Const(1.0)),
            AggOp::Bottomk(ScalarParam::Const(2.0)),
            AggOp::Count,
            AggOp::Group,
            AggOp::Max,
            AggOp::Min,
            AggOp::Stddev,
            AggOp::Stdvar,
            AggOp::Sum,
            AggOp::Topk(ScalarParam::Const(2.0)),
            AggOp::Topk(ScalarParam::Const(10.0)),
        ];
        let func_cases = ["rate", "increase", "sum_over_time", "last_over_time"];
        let modifiers = [
            None,
            by(&["path"]),
            by(&["instance", "path"]),
            by(&["nope"]),
        ];

        for op in agg_cases {
            for func_name in func_cases {
                for modifier in &modifiers {
                    let func: Arc<dyn RangeFunc> =
                        Arc::from(functions::fusable_range_func(func_name).unwrap());
                    let (sources, range) = group_sources(
                        Value::Matrix(reference_matrix(range)),
                        modifier,
                        func_name,
                        op.needs_series_labels(),
                    )
                    .unwrap()
                    .unwrap();
                    let eval = Arc::new(RangeExpr::new(func, range, &eval_ctx()));
                    let expected = aggregate(sources, op.clone(), eval).await.unwrap().0;

                    let actual = run_streaming(&ctx, modifier, func_name, op.clone(), range)
                        .await
                        .expect("the sorted table streams");

                    assert_matrix_close(
                        canonical_matrix(expected),
                        canonical_matrix(actual),
                        &format!("streaming {op:?}({func_name}) (modifier: {modifier:?})"),
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn test_null_value_is_a_stale_marker_unless_markers_are_off() {
        use config::{
            TIMESTAMP_COL_NAME,
            meta::promql::{HASH_LABEL, VALUE_LABEL, is_stale_marker},
        };

        use super::{super::SeriesStream, HashSortedSeriesStream};

        let schema = Arc::new(Schema::new(vec![
            Field::new(HASH_LABEL, DataType::UInt64, false),
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new(VALUE_LABEL, DataType::Float64, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(UInt64Array::from(vec![1, 1])),
                Arc::new(Int64Array::from(vec![10, 20])),
                Arc::new(Float64Array::from(vec![Some(1.0), None])),
            ],
        )
        .unwrap();
        for stale_markers in [true, false] {
            let stream = MemoryStream::try_new(vec![batch.clone()], schema.clone(), None).unwrap();
            let mut series = HashSortedSeriesStream::start(
                vec![Box::pin(stream)],
                Arc::new(LabelColumns::grouped(vec![])),
                0,
            )
            .await
            .unwrap();
            series.stale_markers = stale_markers;
            assert!(series.advance().await.unwrap().is_some());
            let mut samples = vec![];
            series.consume(&mut samples).await.unwrap();
            assert_eq!(samples[0].value, 1.0);
            if stale_markers {
                assert_eq!(samples.len(), 2);
                assert!(is_stale_marker(samples[1].value));
            } else {
                assert_eq!(samples.len(), 1);
            }
        }
    }

    #[tokio::test]
    async fn test_range_series_matches_eval_range_for_all_funcs() {
        let ctx = session_ctx();
        register_sorted_table(&ctx);
        let range = Duration::from_secs(60);
        let eval_ctx = eval_ctx();
        let all_labels = HashSet::new();
        let func_cases = [
            "avg_over_time",
            "changes",
            "count_over_time",
            "delta",
            "deriv",
            "idelta",
            "increase",
            "irate",
            "last_over_time",
            "max_over_time",
            "min_over_time",
            "present_over_time",
            "rate",
            "resets",
            "stddev_over_time",
            "stdvar_over_time",
            "sum_over_time",
            "first_over_time",
            "mad_over_time",
            "ts_of_first_over_time",
            "ts_of_last_over_time",
            "ts_of_max_over_time",
            "ts_of_min_over_time",
        ];
        for func_name in func_cases {
            let func: Arc<dyn RangeFunc> =
                Arc::from(functions::fusable_range_func(func_name).unwrap());
            let expected = functions::eval_range(
                Value::Matrix(reference_matrix(range)),
                func.clone(),
                &eval_ctx,
            )
            .unwrap();
            let label_cols = series_label_columns(&arrow_schema(), &all_labels, func_name);
            let sources = sorted_table_sources(&ctx, LabelColumns::grouped(label_cols), range)
                .await
                .expect("the sorted table streams");
            let eval = Arc::new(RangeExpr::new(func, range, &eval_ctx));
            let (actual, _) = eval_range(sources, eval).await.unwrap();
            assert_matrix_close(
                canonical_matrix(expected),
                canonical_matrix(Value::Matrix(actual)),
                &format!("streaming {func_name}()"),
            );
        }
    }

    #[tokio::test]
    async fn test_single_chain_and_multi_chain_emit_identical_series_and_sample_order() {
        use config::{
            TIMESTAMP_COL_NAME,
            meta::promql::{HASH_LABEL, VALUE_LABEL, value::Sample},
        };
        use datafusion::arrow::array::{StringArray, StringViewArray};

        use super::{super::SeriesStream, HashSortedSeriesStream};

        type Row = (u64, i64, f64, Option<&'static str>, Option<&'static str>);

        let schema = Arc::new(Schema::new(vec![
            Field::new(HASH_LABEL, DataType::UInt64, false),
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new(VALUE_LABEL, DataType::Float64, false),
            Field::new("instance", DataType::Utf8, true),
            Field::new("path", DataType::Utf8View, true),
        ]));
        let make_batch = |rows: &[Row]| {
            RecordBatch::try_new(
                Arc::clone(&schema),
                vec![
                    Arc::new(UInt64Array::from_iter_values(rows.iter().map(|r| r.0))),
                    Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.1))),
                    Arc::new(Float64Array::from_iter_values(rows.iter().map(|r| r.2))),
                    Arc::new(StringArray::from(
                        rows.iter().map(|r| r.3).collect::<Vec<_>>(),
                    )),
                    Arc::new(StringViewArray::from(
                        rows.iter().map(|r| r.4).collect::<Vec<_>>(),
                    )),
                ],
            )
            .unwrap()
        };
        let drain = |chains: Vec<Vec<RecordBatch>>| {
            let schema = Arc::clone(&schema);
            async move {
                let streams = chains
                    .into_iter()
                    .map(|batches| {
                        Box::pin(MemoryStream::try_new(batches, Arc::clone(&schema), None).unwrap())
                            as datafusion::execution::SendableRecordBatchStream
                    })
                    .collect();
                let cols = Arc::new(LabelColumns {
                    group: vec!["path".to_string()],
                    series: vec!["instance".to_string(), "path".to_string()],
                });
                let mut stream = HashSortedSeriesStream::start(streams, cols, 0)
                    .await
                    .unwrap();
                let mut out = Vec::new();
                let mut samples: Vec<Sample> = Vec::new();
                while let Some(group) = stream.advance().await.unwrap() {
                    // Call consume() before labels() to verify head batch survives batch rollover.
                    stream.consume(&mut samples).await.unwrap();
                    let labels: Vec<(String, String)> = stream
                        .labels()
                        .into_iter()
                        .map(|l| (l.name.clone(), l.value.clone()))
                        .collect();
                    let pts: Vec<(i64, f64)> =
                        samples.iter().map(|s| (s.timestamp, s.value)).collect();
                    out.push((group, labels, pts));
                }
                out
            }
        };

        // 1-chain sorted across multiple batches with an empty intermediate batch.
        let one_chain = drain(vec![vec![
            make_batch(&[
                (10, 100, 1.0, Some("a"), Some("/p")),
                (10, 200, 2.0, Some("a"), Some("/p")),
            ]),
            make_batch(&[]),
            make_batch(&[
                (10, 300, 3.0, Some("a"), Some("/p")),
                (20, 150, 4.0, None, Some("/q")),
                (20, 250, 5.0, None, Some("/q")),
            ]),
        ]])
        .await;

        // 2-chain interleaved timestamps for both series.
        let two_chains = drain(vec![
            vec![make_batch(&[
                (10, 200, 2.0, Some("a"), Some("/p")),
                (20, 250, 5.0, None, Some("/q")),
            ])],
            vec![make_batch(&[
                (10, 100, 1.0, Some("a"), Some("/p")),
                (10, 300, 3.0, Some("a"), Some("/p")),
                (20, 150, 4.0, None, Some("/q")),
            ])],
        ])
        .await;

        // 1-chain whose batches arrive out of timestamp order (coalesced constant-hash case).
        let coalesced_one_chain = drain(vec![vec![
            make_batch(&[(10, 300, 3.0, Some("a"), Some("/p"))]),
            make_batch(&[
                (10, 100, 1.0, Some("a"), Some("/p")),
                (10, 200, 2.0, Some("a"), Some("/p")),
                (20, 250, 5.0, None, Some("/q")),
            ]),
            make_batch(&[(20, 150, 4.0, None, Some("/q"))]),
        ]])
        .await;

        assert_eq!(one_chain, two_chains);
        assert_eq!(one_chain, coalesced_one_chain);
        assert_eq!(one_chain.len(), 2);
        assert_eq!(one_chain[0].2, vec![(100, 1.0), (200, 2.0), (300, 3.0)]);
        assert_eq!(one_chain[1].2, vec![(150, 4.0), (250, 5.0)]);
    }
}
