// Copyright 2025 OpenObserve Inc.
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

use std::{fmt::Debug, sync::Arc};

use arrow::array::RecordBatch;
use datafusion::{
    common::{Result, internal_err, tree_node::TreeNodeRecursion},
    execution::{SendableRecordBatchStream, TaskContext},
    physical_expr::{PhysicalExpr, expressions::Column},
    physical_plan::{
        DisplayAs, DisplayFormatType, ExecutionPlan, ExecutionPlanProperties, Partitioning,
        PlanProperties,
        aggregates::AggregateExec,
        coalesce_partitions::CoalescePartitionsExec,
        execution_plan::{Boundedness, EmissionType},
        metrics::{
            BaselineMetrics, Count, ExecutionPlanMetricsSet, MetricBuilder, MetricsSet,
            RecordOutput,
        },
        repartition::RepartitionExec,
        stream::RecordBatchStreamAdapter,
    },
};
use futures::{StreamExt, TryStreamExt, stream};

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
    metrics: ExecutionPlanMetricsSet,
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
        Self {
            streaming_id,
            input,
            cache,
            aggregate,
            metrics: ExecutionPlanMetricsSet::new(),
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
        let metrics = MergeMetrics {
            baseline: BaselineMetrics::new(&self.metrics, partition),
            input_rows: MetricBuilder::new(&self.metrics).counter("input_rows", partition),
        };
        let merged = stream::once(merge_partition(
            self.streaming_id.clone(),
            Arc::clone(&self.aggregate),
            input,
            metrics,
        ))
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

    fn metrics(&self) -> Option<MetricsSet> {
        Some(self.metrics.clone_inner())
    }
}

/// `elapsed_compute` times only the merge, not the wait for input batches.
struct MergeMetrics {
    baseline: BaselineMetrics,
    input_rows: Count,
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
    streaming_id: String,
    aggregate: Arc<AggregateExec>,
    mut input: SendableRecordBatchStream,
    metrics: MergeMetrics,
) -> Result<Vec<RecordBatch>> {
    let elapsed_compute = metrics.baseline.elapsed_compute().clone();
    let merged = if aggregate.group_expr().is_empty() {
        let mut merger = AggregateStream::new(&aggregate)?;
        while let Some(batch) = input.next().await.transpose()? {
            metrics.input_rows.add(batch.num_rows());
            let _timer = elapsed_compute.timer();
            merger.aggregate_batch(batch)?;
        }

        // An empty input merges to nothing, not to one row of initial states.
        if metrics.input_rows.value() == 0 {
            return Ok(Vec::new());
        }
        let _timer = elapsed_compute.timer();
        merger.finalize_aggregation()?
    } else {
        let mut merger = GroupedHashAggregateStream::new(&aggregate)?;
        while let Some(batch) = input.next().await.transpose()? {
            metrics.input_rows.add(batch.num_rows());
            if batch.num_rows() > 0 {
                let _timer = elapsed_compute.timer();
                merger.group_aggregate_batch(batch)?;
            }
        }
        let _timer = elapsed_compute.timer();
        merger.get_final_result()?
    };

    for batch in &merged {
        batch.record_output(&metrics.baseline);
    }
    log::info!(
        "[streaming_id {streaming_id}] AggregateStateMergeExec merged {} rows into {} groups in {} ms",
        metrics.input_rows.value(),
        metrics.baseline.output_rows().value(),
        elapsed_compute.value() / 1_000_000,
    );
    Ok(merged)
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
    async fn merge_with_plan(
        ctx: &SessionContext,
        final_agg: &Arc<AggregateExec>,
        states: Vec<RecordBatch>,
    ) -> Result<(Vec<RecordBatch>, Arc<dyn ExecutionPlan>)> {
        let (left, right) = states.split_at(states.len() / 2);
        let input = MemorySourceConfig::try_new_exec(
            &[left.to_vec(), right.to_vec()],
            final_agg.input().schema(),
            None,
        )?;
        let plan = merge_states("test", input, Arc::clone(final_agg), 3)?;
        Ok((collect(Arc::clone(&plan), ctx.task_ctx()).await?, plan))
    }

    async fn merge(
        ctx: &SessionContext,
        final_agg: &Arc<AggregateExec>,
        states: Vec<RecordBatch>,
    ) -> Result<Vec<RecordBatch>> {
        Ok(merge_with_plan(ctx, final_agg, states).await?.0)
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
        let input_rows = num_rows(&states);
        let (merged, plan) = merge_with_plan(&ctx, &final_agg, states).await?;
        assert_eq!(num_rows(&merged), expected.len());
        let metrics = plan.metrics().unwrap();
        assert_eq!(metrics.output_rows(), Some(expected.len()));
        assert_eq!(
            metrics.sum_by_name("input_rows").map(|v| v.as_usize()),
            Some(input_rows)
        );
        assert!(metrics.elapsed_compute().unwrap() > 0);
        let sum = |name: &str| {
            metrics
                .sum(|m| m.value().name() == name)
                .map(|v| v.as_usize())
        };
        assert!(sum("output_bytes").unwrap() > 0);
        assert_eq!(sum("output_batches"), Some(merged.len()));
        assert_eq!(finalize(&ctx, &final_agg, merged).await?, expected);
        Ok(())
    }
}
