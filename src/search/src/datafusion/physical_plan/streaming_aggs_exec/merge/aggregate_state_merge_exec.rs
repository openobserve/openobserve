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
    fmt::Debug,
    sync::Arc,
    time::{Duration, Instant},
};

use arrow::array::RecordBatch;
use datafusion::{
    common::{DataFusionError, Result, internal_err, tree_node::TreeNodeRecursion},
    execution::{SendableRecordBatchStream, TaskContext},
    physical_expr::{PhysicalExpr, expressions::Column},
    physical_plan::{
        DisplayAs, DisplayFormatType, ExecutionPlan, ExecutionPlanProperties, Partitioning,
        PlanProperties,
        aggregates::AggregateExec,
        coalesce_partitions::CoalescePartitionsExec,
        execution_plan::{Boundedness, EmissionType},
        repartition::RepartitionExec,
        stream::RecordBatchStreamAdapter,
    },
};
use futures::{StreamExt, TryStreamExt, stream};
use parking_lot::Mutex;

use super::{merge_phase::GroupedHashAggregateStream, no_grouping_merge_phase::AggregateStream};

/// Merges each input partition's aggregate states into one row per group. Unlike a PartialReduce
/// it ignores the DataFusion memory pool, so it never emits a group twice.
#[derive(Debug)]
pub struct AggregateStateMergeExec {
    streaming_id: String,
    input: Arc<dyn ExecutionPlan>,
    /// Cache holding plan properties like equivalences, output partitioning etc.
    cache: Arc<PlanProperties>,
    aggregate: Arc<AggregateExec>,
    merge_log: Arc<Mutex<MergeLog>>,
}

impl AggregateStateMergeExec {
    /// `aggregate` is the Final aggregate whose input schema `input` emits.
    pub fn new(
        streaming_id: String,
        input: Arc<dyn ExecutionPlan>,
        aggregate: Arc<AggregateExec>,
    ) -> Self {
        // Merging keeps every group in its input partition, so the partitioning still holds.
        let mut eq_properties = input.equivalence_properties().clone();
        eq_properties.clear_orderings();
        let cache = Arc::new(PlanProperties::new(
            eq_properties,
            input.output_partitioning().clone(),
            EmissionType::Final,
            Boundedness::Bounded,
        ));
        let merge_log = Arc::new(Mutex::new(MergeLog::new(
            cache.output_partitioning().partition_count(),
        )));
        Self {
            streaming_id,
            input,
            cache,
            aggregate,
            merge_log,
        }
    }
}

impl DisplayAs for AggregateStateMergeExec {
    fn fmt_as(&self, t: DisplayFormatType, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let partitions = self.cache.output_partitioning().partition_count();
        match t {
            DisplayFormatType::Default | DisplayFormatType::Verbose => {
                write!(f, "AggregateStateMergeExec: partitions={partitions}")
            }
            DisplayFormatType::TreeRender => {
                _ = writeln!(f, "partitions={partitions}");
                Ok(())
            }
        }
    }
}

impl ExecutionPlan for AggregateStateMergeExec {
    fn apply_expressions(
        &self,
        _f: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> Result<TreeNodeRecursion>,
    ) -> Result<TreeNodeRecursion> {
        // aggregate columns index the Final's input schema, not this node's own expressions.
        Ok(TreeNodeRecursion::Continue)
    }

    fn name(&self) -> &'static str {
        "AggregateStateMergeExec"
    }

    fn properties(&self) -> &Arc<PlanProperties> {
        &self.cache
    }

    fn children(&self) -> Vec<&Arc<dyn ExecutionPlan>> {
        vec![&self.input]
    }

    fn with_new_children(
        self: Arc<Self>,
        children: Vec<Arc<dyn ExecutionPlan>>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let [input] = children.as_slice() else {
            return internal_err!(
                "AggregateStateMergeExec expected 1 child, got {}",
                children.len()
            );
        };
        Ok(Arc::new(Self::new(
            self.streaming_id.clone(),
            Arc::clone(input),
            Arc::clone(&self.aggregate),
        )))
    }

    fn execute(
        &self,
        partition: usize,
        context: Arc<TaskContext>,
    ) -> Result<SendableRecordBatchStream> {
        let input = self.input.execute(partition, context)?;
        let streaming_id = self.streaming_id.clone();
        let aggregate = Arc::clone(&self.aggregate);
        let merge_log = Arc::clone(&self.merge_log);
        let merged = stream::once(async move {
            let merged = merge_partition(aggregate, input).await?;
            merge_log.lock().finish_partition(&streaming_id, &merged);
            Ok::<_, DataFusionError>(merged.batches)
        })
        .map_ok(|batches| stream::iter(batches.into_iter().map(Ok)))
        .try_flatten();
        Ok(Box::pin(RecordBatchStreamAdapter::new(
            self.input.schema(),
            merged,
        )))
    }

    fn benefits_from_input_partitioning(&self) -> Vec<bool> {
        vec![false]
    }
}

/// Totals of a window's merge across partitions; the last partition logs them as one line.
#[derive(Debug)]
struct MergeLog {
    pending_partitions: usize,
    input_rows: usize,
    groups: usize,
    slowest: Duration,
}

impl MergeLog {
    fn new(partitions: usize) -> Self {
        Self {
            pending_partitions: partitions,
            input_rows: 0,
            groups: 0,
            slowest: Duration::ZERO,
        }
    }

    fn finish_partition(&mut self, streaming_id: &str, merged: &MergedPartition) {
        self.pending_partitions = self.pending_partitions.saturating_sub(1);
        self.input_rows += merged.input_rows;
        self.groups += merged.batches.iter().map(|b| b.num_rows()).sum::<usize>();
        self.slowest = self.slowest.max(merged.merge_time);
        if self.pending_partitions == 0 {
            log::info!(
                "[streaming_id: {streaming_id}] AggregateStateMergeExec merged {} rows into {} groups, slowest partition {} ms",
                self.input_rows,
                self.groups,
                self.slowest.as_millis(),
            );
        }
    }
}

struct MergedPartition {
    batches: Vec<RecordBatch>,
    input_rows: usize,
    /// Only the merge, not the wait for input batches.
    merge_time: Duration,
}

/// Puts `input`'s states into one row per group across `partitions` hash partitions.
pub fn merge_states(
    streaming_id: &str,
    input: Arc<dyn ExecutionPlan>,
    aggregate: Arc<AggregateExec>,
    partitions: usize,
) -> Result<Arc<dyn ExecutionPlan>> {
    let schema = input.schema();
    let keys = aggregate
        .group_expr()
        .expr()
        .iter()
        .map(|(_, name)| {
            Ok(Arc::new(Column::new(name, schema.index_of(name)?)) as Arc<dyn PhysicalExpr>)
        })
        .collect::<Result<Vec<_>>>()?;
    let input: Arc<dyn ExecutionPlan> = if keys.is_empty() {
        Arc::new(CoalescePartitionsExec::new(input))
    } else {
        Arc::new(RepartitionExec::try_new(
            input,
            Partitioning::Hash(keys, partitions),
        )?)
    };
    Ok(Arc::new(AggregateStateMergeExec::new(
        streaming_id.to_string(),
        input,
        aggregate,
    )))
}

async fn merge_partition(
    aggregate: Arc<AggregateExec>,
    mut input: SendableRecordBatchStream,
) -> Result<MergedPartition> {
    let mut merge_time = Duration::ZERO;
    let mut input_rows = 0;
    let batches = if aggregate.group_expr().is_empty() {
        let mut merger = AggregateStream::new(&aggregate)?;
        while let Some(batch) = input.next().await.transpose()? {
            input_rows += batch.num_rows();
            let start = Instant::now();
            merger.aggregate_batch(batch)?;
            merge_time += start.elapsed();
        }

        // An empty input merges to nothing, not to one row of initial states.
        if input_rows == 0 {
            Vec::new()
        } else {
            let start = Instant::now();
            let batches = merger.finalize_aggregation()?;
            merge_time += start.elapsed();
            batches
        }
    } else {
        let mut merger = GroupedHashAggregateStream::new(&aggregate)?;
        while let Some(batch) = input.next().await.transpose()? {
            input_rows += batch.num_rows();
            if batch.num_rows() > 0 {
                let start = Instant::now();
                merger.group_aggregate_batch(batch)?;
                merge_time += start.elapsed();
            }
        }
        let start = Instant::now();
        let batches = merger.get_final_result()?;
        merge_time += start.elapsed();
        batches
    };

    Ok(MergedPartition {
        batches,
        input_rows,
        merge_time,
    })
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use arrow::{
        array::{Int64Array, StringArray},
        datatypes::{DataType, Field, Schema},
        ipc::{reader::FileReader, writer::FileWriter},
    };
    use datafusion::{
        common::{ScalarValue, tree_node::TreeNode},
        datasource::{MemTable, memory::MemorySourceConfig},
        physical_plan::{
            ChildrenPropertiesMode, ReplaceChildrenOptions, aggregates::AggregateMode, collect,
        },
        prelude::{SessionConfig, SessionContext},
    };

    use super::*;
    use crate::datafusion::physical_optimizer::remote_scan::wrap_partial_reduce_for_aggregate;

    fn find_aggregate(plan: &Arc<dyn ExecutionPlan>, partial: bool) -> Arc<AggregateExec> {
        if let Some(agg) = plan.downcast_ref::<AggregateExec>()
            && (*agg.mode() == AggregateMode::Partial) == partial
        {
            return Arc::new(agg.clone());
        }
        for child in plan.children() {
            if child
                .exists(|node| Ok(node.downcast_ref::<AggregateExec>().is_some()))
                .unwrap()
            {
                return find_aggregate(child, partial);
            }
        }
        panic!("expected aggregate in {plan:?}");
    }

    fn sorted_result(batches: &[RecordBatch]) -> Vec<String> {
        let mut rows = batches
            .iter()
            .flat_map(|batch| {
                (0..batch.num_rows()).map(|row| {
                    let values = batch
                        .columns()
                        .iter()
                        .map(|column| ScalarValue::try_from_array(column, row).unwrap())
                        .collect::<Vec<_>>();
                    format!("{values:?}")
                })
            })
            .collect::<Vec<_>>();
        rows.sort();
        rows
    }

    fn num_rows(batches: &[RecordBatch]) -> usize {
        batches.iter().map(|batch| batch.num_rows()).sum()
    }

    /// Runs `states` spread over two input partitions through the merge the cache point uses.
    async fn merge(
        ctx: &SessionContext,
        final_agg: &Arc<AggregateExec>,
        states: Vec<RecordBatch>,
    ) -> Result<Vec<RecordBatch>> {
        let (left, right) = states.split_at(states.len() / 2);
        let input = MemorySourceConfig::try_new_exec(
            &[left.to_vec(), right.to_vec()],
            final_agg.input().schema(),
            None,
        )?;
        collect(
            merge_states("test", input, Arc::clone(final_agg), 3)?,
            ctx.task_ctx(),
        )
        .await
    }

    async fn finalize(
        ctx: &SessionContext,
        final_agg: &Arc<AggregateExec>,
        states: Vec<RecordBatch>,
    ) -> Result<Vec<String>> {
        let input = MemorySourceConfig::try_new_exec(&[states], final_agg.input().schema(), None)?;
        let plan = Arc::clone(final_agg).replace_children(
            vec![input],
            ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
        )?;
        Ok(sorted_result(&collect(plan, ctx.task_ctx()).await?))
    }

    fn ipc_round_trip(schema: &Arc<Schema>, batches: &[RecordBatch]) -> Result<Vec<RecordBatch>> {
        let mut bytes = Vec::new();
        let mut writer = FileWriter::try_new(&mut bytes, schema)?;
        for batch in batches {
            writer.write(batch)?;
        }
        writer.finish()?;
        drop(writer);
        Ok(FileReader::try_new(Cursor::new(bytes), None)?
            .collect::<std::result::Result<Vec<_>, _>>()?)
    }

    #[tokio::test]
    async fn test_merged_states_replay_to_the_uncached_result() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![
            Field::new("g", DataType::Utf8, true),
            Field::new("v", DataType::Int64, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec![
                    Some("a"),
                    Some("b"),
                    Some("a"),
                    None,
                    Some("b"),
                    None,
                    Some("a"),
                    Some("b"),
                ])),
                Arc::new(Int64Array::from(vec![
                    Some(2),
                    Some(4),
                    None,
                    Some(8),
                    Some(4),
                    Some(12),
                    Some(10),
                    None,
                ])),
            ],
        )?;
        let config = SessionConfig::new()
            .with_target_partitions(2)
            .set_bool("datafusion.execution.enable_migration_aggregate", false);
        let ctx = SessionContext::new_with_config(config);
        ctx.register_table(
            "t",
            Arc::new(MemTable::try_new(
                schema,
                vec![vec![batch.slice(0, 3)], vec![batch.slice(3, 5)]],
            )?),
        )?;
        for grouped in [false, true] {
            let query = if grouped {
                "SELECT g, COUNT(*), COUNT(v), SUM(v), AVG(v), MIN(v), MAX(v), COUNT(DISTINCT v), SUM(v) FILTER (WHERE v > 4) FROM t GROUP BY g"
            } else {
                "SELECT COUNT(*), COUNT(v), SUM(v), AVG(v), MIN(v), MAX(v), COUNT(DISTINCT v), SUM(v) FILTER (WHERE v > 4) FROM t"
            };
            let plan = ctx.sql(query).await?.create_physical_plan().await?;
            let expected = sorted_result(&collect(plan.clone(), ctx.task_ctx()).await?);
            let final_agg = find_aggregate(&plan, false);
            let partial = find_aggregate(final_agg.input(), true);
            let state_schema = final_agg.input().schema();
            for reduced in [false, true] {
                let input: Arc<dyn ExecutionPlan> = if reduced {
                    wrap_partial_reduce_for_aggregate(&partial, partial.clone())?
                } else {
                    partial.clone()
                };
                let states = collect(input, ctx.task_ctx()).await?;
                for cached_prefix in [0, 1, states.len()] {
                    let label =
                        format!("grouped={grouped}, reduced={reduced}, prefix={cached_prefix}");
                    let window = merge(&ctx, &final_agg, states[..cached_prefix].to_vec()).await?;
                    let mut replay = ipc_round_trip(&state_schema, &window)?;
                    replay.extend(states[cached_prefix..].iter().cloned());

                    let merged = merge(&ctx, &final_agg, replay).await?;
                    assert_eq!(num_rows(&merged), expected.len(), "{label}");
                    assert_eq!(
                        finalize(&ctx, &final_agg, merged).await?,
                        expected,
                        "{label}"
                    );
                }
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn test_merge_states_keeps_one_row_per_group() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![
            Field::new("g", DataType::Utf8, true),
            Field::new("h", DataType::Int64, true),
            Field::new("v", DataType::Int64, true),
        ]));
        let rows = 3000;
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from_iter(
                    (0..rows).map(|i| (i % 17 != 0).then(|| format!("k{}", i % 97))),
                )),
                Arc::new(Int64Array::from_iter((0..rows).map(|i| Some(i % 3)))),
                Arc::new(Int64Array::from_iter(
                    (0..rows).map(|i| (i % 5 != 0).then_some(i % 41)),
                )),
            ],
        )?;
        let ctx = SessionContext::new_with_config(SessionConfig::new().with_target_partitions(4));
        let parts = (0..4)
            .map(|p| vec![batch.slice(p * 750, 750)])
            .collect::<Vec<_>>();
        ctx.register_table("t", Arc::new(MemTable::try_new(schema, parts)?))?;
        let plan = ctx
            .sql("SELECT g, h, COUNT(*), SUM(v), AVG(v), MIN(v), COUNT(DISTINCT v) FROM t GROUP BY g, h")
            .await?
            .create_physical_plan()
            .await?;
        let expected = sorted_result(&collect(plan.clone(), ctx.task_ctx()).await?);
        assert_eq!(expected.len(), 97 * 3 + 3);

        let final_agg = find_aggregate(&plan, false);
        let states = collect(find_aggregate(final_agg.input(), true), ctx.task_ctx()).await?;
        let states = states
            .iter()
            .flat_map(|batch| {
                (0..batch.num_rows())
                    .step_by(4)
                    .map(|row| batch.slice(row, 4.min(batch.num_rows() - row)))
            })
            .collect::<Vec<_>>();
        let merged = merge(&ctx, &final_agg, states).await?;
        assert_eq!(num_rows(&merged), expected.len());
        assert_eq!(finalize(&ctx, &final_agg, merged).await?, expected);
        Ok(())
    }

    #[test]
    fn test_merge_log_sums_every_partition() {
        let schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Int64, false)]));
        let batch =
            RecordBatch::try_new(schema, vec![Arc::new(Int64Array::from(vec![1, 2]))]).unwrap();
        let partition = |millis| MergedPartition {
            batches: vec![batch.clone()],
            input_rows: 5,
            merge_time: Duration::from_millis(millis),
        };
        let mut log = MergeLog::new(2);

        log.finish_partition("log", &partition(3));
        log.finish_partition("log", &partition(7));

        assert_eq!(log.pending_partitions, 0);
        assert_eq!((log.input_rows, log.groups), (10, 4));
        assert_eq!(log.slowest, Duration::from_millis(7));
    }
}
