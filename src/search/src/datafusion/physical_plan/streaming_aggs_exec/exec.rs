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

use datafusion::{
    common::{
        Result, internal_err,
        tree_node::{TreeNode, TreeNodeRecursion},
    },
    execution::{SendableRecordBatchStream, TaskContext},
    physical_expr::{EquivalenceProperties, PhysicalExpr},
    physical_plan::{
        DisplayAs, DisplayFormatType, ExecutionPlan, ExecutionPlanProperties, Partitioning,
        PlanProperties,
        execution_plan::{Boundedness, EmissionType},
    },
};
use parking_lot::Mutex;

use super::{
    merge::cache_buf::CacheBuf,
    stream::{cached_file_stream::CachedFileStream, monitor_stream::MonitorStream},
};
use crate::datafusion::{
    distributed::remote_scan::remote_scan_exec::RemoteScanExec,
    physical_plan::streaming_aggs_exec::state::{SliceSource, StreamingAggsSlice, WindowFile},
};

#[derive(Debug)]
pub struct StreamingAggsExec {
    slice: StreamingAggsSlice,
    input: Arc<dyn ExecutionPlan>,
    /// Cache holding plan properties like equivalences, output partitioning etc.
    cache: Arc<PlanProperties>,
    cached_files: Vec<String>,
    /// One partition streams the window files; a complete hit has it even when it reads none.
    cached_partitions: usize,
    cache_buf: Arc<Mutex<CacheBuf>>,
}

impl StreamingAggsExec {
    /// `eq_properties` are those of the cache point this node replaces.
    pub fn new(
        slice: StreamingAggsSlice,
        cached_files: Vec<String>,
        input: Arc<dyn ExecutionPlan>,
        eq_properties: EquivalenceProperties,
    ) -> Self {
        debug_assert_eq!(eq_properties.schema(), &input.schema());
        let input_partitions = input.output_partitioning().partition_count();
        let cached_partitions = usize::from(slice.is_complete_hit() || !cached_files.is_empty());
        let cache = Self::compute_properties(eq_properties, cached_partitions + input_partitions);

        Self {
            slice,
            input,
            cache,
            cached_files,
            cached_partitions,
            cache_buf: Arc::new(Mutex::new(CacheBuf::new(input_partitions))),
        }
    }

    pub fn cached_files(&self) -> &[String] {
        &self.cached_files
    }

    fn strategy(&self) -> &'static str {
        if self.slice.is_complete_hit() {
            "complete_hit"
        } else {
            "miss"
        }
    }

    fn compute_properties(
        mut eq_properties: EquivalenceProperties,
        n_partitions: usize,
    ) -> Arc<PlanProperties> {
        // A complete hit has no input to read them from, and window files share the query's SQL.
        eq_properties.clear_orderings();
        eq_properties.clear_per_partition_constants();
        Arc::new(PlanProperties::new(
            eq_properties,
            Partitioning::UnknownPartitioning(n_partitions),
            EmissionType::Incremental,
            Boundedness::Bounded,
        ))
    }
}

impl DisplayAs for StreamingAggsExec {
    fn fmt_as(&self, t: DisplayFormatType, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        let total_partitions = self.properties().output_partitioning().partition_count();
        match t {
            DisplayFormatType::Default | DisplayFormatType::Verbose => write!(
                f,
                "StreamingAggsExec: streaming_id={}, cache_strategy={}, slice_only={}, cached_partitions={}, total_partitions={total_partitions}",
                self.slice.state.id,
                self.strategy(),
                self.slice.slice_only,
                self.cached_partitions,
            ),
            DisplayFormatType::TreeRender => {
                _ = writeln!(f, "streaming_id={}", self.slice.state.id);
                _ = writeln!(f, "cache_strategy={}", self.strategy());
                _ = writeln!(f, "slice_only={}", self.slice.slice_only);
                _ = writeln!(f, "cached_partitions={}", self.cached_partitions);
                _ = writeln!(f, "total_partitions={total_partitions}");
                Ok(())
            }
        }
    }
}

impl ExecutionPlan for StreamingAggsExec {
    fn apply_expressions(
        &self,
        _f: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> Result<TreeNodeRecursion>,
    ) -> Result<TreeNodeRecursion> {
        Ok(TreeNodeRecursion::Continue)
    }

    fn name(&self) -> &'static str {
        "StreamingAggsExec"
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
            return internal_err!("StreamingAggsExec expected 1 child, got {}", children.len());
        };
        Ok(Arc::new(StreamingAggsExec::new(
            self.slice.clone(),
            self.cached_files.clone(),
            Arc::clone(input),
            self.cache.eq_properties.clone(),
        )))
    }

    fn execute(
        &self,
        partition: usize,
        context: Arc<TaskContext>,
    ) -> Result<SendableRecordBatchStream> {
        let cached_partitions = self.cached_partitions;
        if partition < cached_partitions {
            return Ok(Box::pin(CachedFileStream::new(
                self.slice.state.id.clone(),
                self.cached_files.clone(),
                self.input.schema(),
            )));
        }

        let SliceSource::Run(window) = self.slice.source else {
            return internal_err!("StreamingAggsExec: a complete hit has no input partition");
        };
        let input_partition = partition - cached_partitions;
        // No window is written, so there is nothing to buffer.
        if window == WindowFile::Skip {
            return self.input.execute(input_partition, context);
        }

        Ok(Box::pin(MonitorStream::new(
            Arc::clone(&self.slice.state),
            window,
            self.slice.range,
            self.cache_buf.clone(),
            self.input.execute(input_partition, context)?,
            collect_remote_partial_errs(&self.input)?,
        )))
    }

    fn benefits_from_input_partitioning(&self) -> Vec<bool> {
        vec![false; self.children().len()]
    }
}

fn collect_remote_partial_errs(plan: &Arc<dyn ExecutionPlan>) -> Result<Vec<Arc<Mutex<String>>>> {
    let mut errs = Vec::new();
    plan.apply(|node| {
        let Some(remote) = node.downcast_ref::<RemoteScanExec>() else {
            return Ok(TreeNodeRecursion::Continue);
        };
        errs.push(remote.state.partial_err.clone());
        // The subtree below runs on the remote nodes; its errors surface through this handle.
        Ok(TreeNodeRecursion::Jump)
    })?;
    Ok(errs)
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{Int64Array, RecordBatch},
        datatypes::{DataType, Field, Schema},
    };
    use datafusion::{
        datasource::memory::MemorySourceConfig,
        physical_expr::{AcrossPartitions, ConstExpr, expressions::Column},
        physical_plan::{ChildrenPropertiesMode, ReplaceChildrenOptions, empty::EmptyExec},
    };
    use futures::StreamExt;

    use super::*;
    use crate::datafusion::physical_plan::streaming_aggs_exec::state::StreamingAggsState;

    fn schema() -> Arc<Schema> {
        Arc::new(Schema::new(vec![Field::new("c", DataType::Int64, false)]))
    }

    fn exec(files: usize, complete_hit: bool) -> StreamingAggsExec {
        exec_with(files, complete_hit, EquivalenceProperties::new(schema()))
    }

    fn exec_with(
        files: usize,
        complete_hit: bool,
        eq_properties: EquivalenceProperties,
    ) -> StreamingAggsExec {
        let input_partitions = if complete_hit { 0 } else { 3 };
        let input = Arc::new(EmptyExec::new(schema()).with_partitions(input_partitions));
        let files = (0..files).map(|i| format!("{i}.arrow")).collect::<Vec<_>>();
        let source = if complete_hit {
            SliceSource::Cached(files.clone())
        } else {
            SliceSource::Run(WindowFile::Skip)
        };
        let slice = StreamingAggsSlice {
            state: Arc::new(StreamingAggsState::new(
                "exec".into(),
                String::new(),
                None,
                false,
            )),
            range: [0, 1],
            source,
            slice_only: false,
        };
        StreamingAggsExec::new(slice, files, input, eq_properties)
    }

    #[test]
    fn test_partitions_follow_the_cache_state() {
        let partitions =
            |e: StreamingAggsExec| e.properties().output_partitioning().partition_count();

        assert_eq!(partitions(exec(0, false)), 3);
        assert_eq!(partitions(exec(2, false)), 4);
        assert_eq!(partitions(exec(2, true)), 1);
        assert_eq!(partitions(exec(0, true)), 1);
    }

    #[test]
    fn test_complete_hit_keeps_its_constants_when_the_child_is_replaced() {
        let column: Arc<dyn PhysicalExpr> = Arc::new(Column::new("c", 0));
        let mut eq_properties = EquivalenceProperties::new(schema());
        eq_properties
            .add_constants([ConstExpr::new(column, AcrossPartitions::Uniform(None))])
            .unwrap();
        let complete_hit: Arc<dyn ExecutionPlan> = Arc::new(exec_with(0, true, eq_properties));
        assert_eq!(complete_hit.equivalence_properties().constants().len(), 1);

        let child = Arc::new(EmptyExec::new(schema()).with_partitions(0));
        let options = ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute);
        let replaced = complete_hit.replace_children(vec![child], options).unwrap();

        let constants = replaced.equivalence_properties().constants();
        assert_eq!(constants.len(), 1);
        assert_eq!(
            constants[0].across_partitions,
            AcrossPartitions::Uniform(None)
        );
    }

    #[tokio::test]
    async fn test_complete_hit_without_files_is_empty() {
        let stream = exec(0, true)
            .execute(0, Arc::new(TaskContext::default()))
            .unwrap();

        assert!(stream.collect::<Vec<_>>().await.is_empty());
    }

    #[test]
    fn test_with_new_children_rejects_a_wrong_child_count() {
        let exec: Arc<dyn ExecutionPlan> = Arc::new(exec(0, false));

        let options = ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute);

        let err = exec.replace_children(vec![], options).unwrap_err();
        assert!(err.to_string().contains("expected 1 child"), "{err}");
    }

    #[tokio::test]
    async fn test_skipped_window_is_not_buffered() {
        let schema = Arc::new(Schema::new(vec![Field::new("c", DataType::Int64, false)]));
        let batch = RecordBatch::try_new(schema.clone(), vec![Arc::new(Int64Array::from(vec![1]))])
            .unwrap();
        let input = MemorySourceConfig::try_new_exec(&[vec![batch]], schema, None).unwrap();
        let mut exec = exec(0, false);
        exec.input = input;

        let stream = exec.execute(0, Arc::new(TaskContext::default())).unwrap();

        assert_eq!(stream.collect::<Vec<_>>().await.len(), 1);
        assert!(exec.cache_buf.lock().take_data().is_empty());
    }
}
