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
        array::{ArrayRef, AsArray, Float64Array, Int64Array, RecordBatch, UInt64Array},
        datatypes::{Float64Type, Int64Type, UInt64Type},
    },
    error::{DataFusionError, Result},
    execution::SendableRecordBatchStream,
};
use futures::TryStreamExt;

use super::{SeriesStream, plan::LabelColumns};
use crate::{
    series_loader::label_interner::{LabelColumn, LabelInterner},
    utils::{batch_run_len, extend_samples},
};

/// One partition's series stream; every chain holds one run per series, so the minimum head hash is
/// the next series.
pub(crate) struct HashSortedSeriesStream {
    cursors: Vec<ChainCursor>,
    cols: Arc<LabelColumns>,
    /// One interner per series label column, so the emitted series share label allocations.
    interners: Vec<LabelInterner>,
    offset: i64,
    /// Hash of the series `advance` yielded, until `consume` takes it.
    current: Option<u64>,
    /// The head row of that series, kept past `consume` so its labels can still be read.
    head: Option<(Arc<CursorBatch>, usize)>,
    stale_markers: bool,
}

impl HashSortedSeriesStream {
    pub(super) async fn start(
        streams: Vec<SendableRecordBatchStream>,
        cols: Arc<LabelColumns>,
        offset: i64,
    ) -> Result<Self> {
        let mut cursors = Vec::with_capacity(streams.len());
        for stream in streams {
            cursors.push(ChainCursor::start(stream, Arc::clone(&cols)).await?);
        }
        let interners = cols
            .series
            .iter()
            .map(|name| LabelInterner::new(name.clone()))
            .collect();
        Ok(Self {
            cursors,
            cols,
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
        let next = self
            .cursors
            .iter()
            .filter_map(|cursor| Some((cursor.head_hash()?, cursor)))
            .min_by_key(|(hash, _)| *hash);
        let Some((hash, cursor)) = next else {
            self.current = None;
            self.head = None;
            return Ok(None);
        };
        self.current = Some(hash);
        let batch = cursor.batch.as_ref().expect("head_hash implies a batch");
        let (batch, row) = (Arc::clone(batch), cursor.row);
        let mut hasher = gxhash::new_hasher();
        for (values, name) in label_columns(&batch.group).zip(self.cols.group.iter()) {
            if !values.is_null(row) {
                hasher.write(name.as_bytes());
                hasher.write(values.value(row).as_bytes());
            }
        }
        self.head = Some((batch, row));
        Ok(Some(hasher.finish()))
    }

    fn labels(&mut self) -> Labels {
        let (batch, row) = self.head.as_ref().expect("a series is current");
        let row = *row;
        label_columns(&batch.series)
            .zip(self.interners.iter_mut())
            .filter(|(values, _)| !values.is_null(row))
            .map(|(values, interner)| interner.intern(values.value(row)))
            .collect()
    }

    async fn consume(&mut self, samples: &mut Vec<Sample>) -> Result<()> {
        let hash = self.current.take().expect("advance yielded a series");
        samples.clear();
        for cursor in &mut self.cursors {
            if cursor.head_hash() == Some(hash) {
                cursor
                    .consume_run(hash, self.offset, self.stale_markers, samples)
                    .await?;
            }
        }
        // classic parity: chains interleave in time, so restore per-series order
        samples.sort_unstable_by_key(|sample| sample.timestamp);
        Ok(())
    }
}

/// One hash-ordered chain of non-overlapping files; a series is a single run per chain.
struct ChainCursor {
    stream: SendableRecordBatchStream,
    cols: Arc<LabelColumns>,
    batch: Option<Arc<CursorBatch>>,
    row: usize,
}

impl ChainCursor {
    async fn start(stream: SendableRecordBatchStream, cols: Arc<LabelColumns>) -> Result<Self> {
        let mut cursor = Self {
            stream,
            cols,
            batch: None,
            row: 0,
        };
        cursor.next_batch().await?;
        Ok(cursor)
    }

    fn head_hash(&self) -> Option<u64> {
        Some(self.batch.as_ref()?.hashes.value(self.row))
    }

    async fn next_batch(&mut self) -> Result<()> {
        self.row = 0;
        loop {
            match self.stream.try_next().await? {
                Some(batch) if batch.num_rows() == 0 => continue,
                batch => {
                    self.batch = batch
                        .map(|batch| CursorBatch::try_new(&batch, &self.cols).map(Arc::new))
                        .transpose()?;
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
        samples: &mut Vec<Sample>,
    ) -> Result<()> {
        while let Some(batch) = &self.batch {
            let hashes = batch.hashes.values();
            if hashes[self.row] != hash {
                return Ok(());
            }
            let run_len = batch_run_len(hashes, self.row);
            extend_samples(
                samples,
                batch.times.values(),
                &batch.values,
                self.row..self.row + run_len,
                offset,
                stale_markers,
            );
            self.row += run_len;
            if self.row < hashes.len() {
                return Ok(());
            }
            self.next_batch().await?;
        }
        Ok(())
    }
}

/// The columns of one batch, looked up by name once because a batch holds many short series.
struct CursorBatch {
    hashes: UInt64Array,
    times: Int64Array,
    values: Float64Array,
    group: Vec<ArrayRef>,
    series: Vec<ArrayRef>,
}

impl CursorBatch {
    fn try_new(batch: &RecordBatch, cols: &LabelColumns) -> Result<Self> {
        let labels = |names: &[String]| {
            names
                .iter()
                .map(|name| {
                    let column = &batch[name.as_str()];
                    if LabelColumn::try_from_array(column.as_ref()).is_none() {
                        return Err(DataFusionError::Execution(format!(
                            "label column {name} is not Utf8 or Utf8View"
                        )));
                    }
                    Ok(Arc::clone(column))
                })
                .collect::<Result<Vec<_>>>()
        };
        Ok(Self {
            hashes: batch[HASH_LABEL].as_primitive::<UInt64Type>().clone(),
            times: batch[TIMESTAMP_COL_NAME]
                .as_primitive::<Int64Type>()
                .clone(),
            values: batch[VALUE_LABEL].as_primitive::<Float64Type>().clone(),
            group: labels(&cols.group)?,
            series: labels(&cols.series)?,
        })
    }
}

fn label_columns(columns: &[ArrayRef]) -> impl Iterator<Item = LabelColumn<'_>> {
    columns.iter().map(|column| {
        LabelColumn::try_from_array(column.as_ref()).expect("try_new checked the label columns")
    })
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
    async fn test_chains_merge_series_across_batches_and_empty_batches() {
        use config::{
            TIMESTAMP_COL_NAME,
            meta::promql::{HASH_LABEL, VALUE_LABEL},
        };

        use super::{super::SeriesStream, HashSortedSeriesStream};

        let schema = Arc::new(Schema::new(vec![
            Field::new(HASH_LABEL, DataType::UInt64, false),
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new(VALUE_LABEL, DataType::Float64, false),
        ]));
        let batch = |rows: &[(u64, i64)]| {
            RecordBatch::try_new(
                schema.clone(),
                vec![
                    Arc::new(UInt64Array::from_iter_values(rows.iter().map(|r| r.0))),
                    Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.1))),
                    Arc::new(Float64Array::from_iter_values(
                        rows.iter().map(|r| r.1 as f64),
                    )),
                ],
            )
            .unwrap()
        };
        let chains = [
            // series 2 runs over a batch end and an empty batch
            vec![
                batch(&[(1, 10), (2, 10)]),
                batch(&[]),
                batch(&[(2, 30), (2, 50), (5, 10)]),
            ],
            vec![batch(&[]), batch(&[(2, 20), (2, 40), (3, 10)])],
            vec![batch(&[])],
            vec![batch(&[(5, 20)]), batch(&[(7, 10)])],
        ];
        let streams = chains
            .into_iter()
            .map(|batches| {
                Box::pin(MemoryStream::try_new(batches, schema.clone(), None).unwrap()) as _
            })
            .collect();
        let cols = Arc::new(LabelColumns::grouped(vec![]));
        let mut series = HashSortedSeriesStream::start(streams, cols, 0)
            .await
            .unwrap();
        let mut seen = vec![];
        let mut samples = vec![];
        while series.advance().await.unwrap().is_some() {
            let hash = series.current.unwrap();
            series.consume(&mut samples).await.unwrap();
            seen.push((
                hash,
                samples.iter().map(|s| s.timestamp).collect::<Vec<_>>(),
            ));
        }
        assert_eq!(
            seen,
            [
                (1, vec![10]),
                (2, vec![10, 20, 30, 40, 50]),
                (3, vec![10]),
                (5, vec![10, 20]),
                (7, vec![10]),
            ]
        );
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
}
