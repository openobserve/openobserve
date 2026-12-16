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
use datafusion::{common::Result, physical_plan::aggregates::AggregateExec};

use super::{merge_phase::GroupedHashAggregateStream, no_grouping_merge_phase::AggregateStream};

pub(crate) struct CacheStream {
    mode: CacheStreamMode,
    aggregate_plan: Arc<AggregateExec>,
    data: Vec<Arc<RecordBatch>>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum CacheStreamMode {
    Group,
    NoGroup,
}

impl CacheStream {
    fn is_empty(&self) -> bool {
        self.data.is_empty()
    }

    pub(crate) fn new(has_group_by: bool, aggregate_plan: Arc<AggregateExec>) -> Self {
        Self {
            mode: if has_group_by {
                CacheStreamMode::Group
            } else {
                CacheStreamMode::NoGroup
            },
            aggregate_plan,
            data: Vec::new(),
        }
    }
}

pub(crate) struct CacheBuf {
    pub(crate) total_partition_num: usize,
    pub(crate) cached_partition_num: usize,
    pub(crate) cached_buf: CacheStream,
}

impl Debug for CacheBuf {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "CacheBuf")
    }
}

impl CacheBuf {
    pub(crate) fn append_data(&mut self, record_batch: Arc<RecordBatch>) {
        self.cached_buf.data.push(record_batch);
    }

    pub(crate) fn check_and_add_partition(&mut self) -> bool {
        self.cached_partition_num += 1;
        self.cached_partition_num >= self.total_partition_num
    }

    pub(crate) fn get_final_result(&mut self, stream_id: &str) -> Result<Vec<RecordBatch>> {
        if self.cached_buf.is_empty() {
            return Ok(Vec::new());
        }

        let start = std::time::Instant::now();
        let batches: Vec<RecordBatch> = std::mem::take(&mut self.cached_buf.data)
            .into_iter()
            .filter(|batch| batch.num_rows() != 0)
            .map(|batch| batch.as_ref().clone())
            .collect();
        let total_batch_len = batches.len();

        let merged_batches = match self.cached_buf.mode {
            CacheStreamMode::Group => {
                let mut stream = GroupedHashAggregateStream::new(&self.cached_buf.aggregate_plan)?;
                for batch in batches {
                    stream.group_aggregate_batch(batch)?;
                }
                stream.get_final_result()?
            }
            CacheStreamMode::NoGroup => {
                let mut stream = AggregateStream::new(&self.cached_buf.aggregate_plan)?;
                for batch in batches {
                    stream.aggregate_batch(batch)?;
                }
                stream.finalize_aggregation()?
            }
        };

        log::info!(
            "[StreamingAggs streaming_id: {stream_id}] merge_agg_batches from {total_batch_len} to {}, unique_numbers: {}, total_merge_times: {} ms",
            merged_batches.len(),
            merged_batches.iter().map(|b| b.num_rows()).sum::<usize>(),
            start.elapsed().as_millis(),
        );

        Ok(merged_batches)
    }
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
            ChildrenPropertiesMode, ExecutionPlan, ReplaceChildrenOptions,
            aggregates::AggregateMode, collect,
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

    #[tokio::test]
    async fn test_streaming_cache_state_merge_matches_uncached_aggregation() -> Result<()> {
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
            let expected = collect(plan.clone(), ctx.task_ctx()).await?;
            let final_agg = find_aggregate(&plan, false);
            let partial = find_aggregate(final_agg.input(), true);
            for reduced in [false, true] {
                let input: Arc<dyn ExecutionPlan> = if reduced {
                    wrap_partial_reduce_for_aggregate(&partial, partial.clone())?
                } else {
                    partial.clone()
                };
                let states = collect(input, ctx.task_ctx()).await?;
                for cached_prefix in [0, 1, states.len()] {
                    let mut cache = CacheBuf {
                        total_partition_num: 2,
                        cached_partition_num: 0,
                        cached_buf: CacheStream::new(grouped, final_agg.clone()),
                    };
                    for state in &states[..cached_prefix] {
                        cache.append_data(Arc::new(state.clone()));
                    }
                    let merged = cache.get_final_result("state-compatibility")?;
                    let mut bytes = Vec::new();
                    {
                        let mut writer =
                            FileWriter::try_new(&mut bytes, &final_agg.input().schema())?;
                        for batch in &merged {
                            writer.write(batch)?;
                        }
                        writer.finish()?;
                    }
                    let replay = FileReader::try_new(Cursor::new(bytes), None)?
                        .collect::<std::result::Result<Vec<_>, _>>()?;
                    for state in replay
                        .into_iter()
                        .chain(states[cached_prefix..].iter().cloned())
                    {
                        cache.append_data(Arc::new(state));
                    }
                    let replay = cache.get_final_result("state-compatibility")?;
                    let input = MemorySourceConfig::try_new_exec(
                        &[replay],
                        final_agg.input().schema(),
                        None,
                    )?;
                    let final_plan = final_agg.clone().replace_children(
                        vec![input],
                        ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
                    )?;
                    let actual = collect(final_plan, ctx.task_ctx()).await?;
                    assert_eq!(
                        sorted_result(&actual),
                        sorted_result(&expected),
                        "grouped={grouped}, reduced={reduced}, cached_prefix={cached_prefix}"
                    );
                }
            }
        }
        Ok(())
    }
}
