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

use config::meta::streaming_aggs::{SliceSource, StreamingAggsSlice};
use datafusion::{
    common::{
        Result, internal_err,
        tree_node::{TreeNode, TreeNodeRecursion},
    },
    execution::{SendableRecordBatchStream, TaskContext},
    physical_expr::PhysicalExpr,
    physical_plan::{
        DisplayAs, DisplayFormatType, EmptyRecordBatchStream, ExecutionPlan,
        ExecutionPlanProperties, Partitioning, PlanProperties,
        execution_plan::{Boundedness, EmissionType},
    },
};
use parking_lot::Mutex;

use super::{
    merge::cache_buf::CacheBuf,
    stream::{cached_file_stream::CachedFileStream, monitor_stream::MonitorStream},
};
use crate::datafusion::distributed::remote_scan::remote_scan_exec::RemoteScanExec;

#[derive(Debug)]
pub struct StreamingAggsExec {
    slice: StreamingAggsSlice,
    start_time: i64,
    end_time: i64,
    input: Arc<dyn ExecutionPlan>,
    /// Cache holding plan properties like equivalences, output partitioning etc.
    cache: Arc<PlanProperties>,
    cached_files: Vec<String>,
    cache_buf: Arc<Mutex<CacheBuf>>,
    overwrite_cache: bool,
}

impl StreamingAggsExec {
    pub fn new(
        slice: StreamingAggsSlice,
        start_time: i64,
        end_time: i64,
        cached_files: Vec<String>,
        input: Arc<dyn ExecutionPlan>,
        overwrite_cache: bool,
    ) -> Self {
        let input_partitions = if slice.is_complete_hit() {
            0
        } else {
            input.output_partitioning().partition_count()
        };
        let cached_partitions = usize::from(!cached_files.is_empty());
        // A hit with no file still exposes one empty partition, so the plan above stays valid.
        let cache = Self::compute_properties(&input, (cached_partitions + input_partitions).max(1));

        Self {
            slice,
            start_time,
            end_time,
            input,
            cache,
            cached_files,
            cache_buf: Arc::new(Mutex::new(CacheBuf::new(input_partitions))),
            overwrite_cache,
        }
    }

    pub fn cached_files(&self) -> &[String] {
        &self.cached_files
    }

    fn cached_partitions(&self) -> usize {
        usize::from(!self.cached_files.is_empty())
    }

    fn strategy(&self) -> &'static str {
        if self.slice.is_complete_hit() {
            "complete_hit"
        } else {
            "miss"
        }
    }

    fn compute_properties(
        input: &Arc<dyn ExecutionPlan>,
        n_partitions: usize,
    ) -> Arc<PlanProperties> {
        // Cached partitions come from the same query, so the input's constants hold for them too
        let mut eq_properties = input.equivalence_properties().clone();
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
                self.cached_partitions(),
            ),
            DisplayFormatType::TreeRender => {
                _ = writeln!(f, "streaming_id={}", self.slice.state.id);
                _ = writeln!(f, "cache_strategy={}", self.strategy());
                _ = writeln!(f, "slice_only={}", self.slice.slice_only);
                _ = writeln!(f, "cached_partitions={}", self.cached_partitions());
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
            self.start_time,
            self.end_time,
            self.cached_files.clone(),
            Arc::clone(input),
            self.overwrite_cache,
        )))
    }

    fn execute(
        &self,
        partition: usize,
        context: Arc<TaskContext>,
    ) -> Result<SendableRecordBatchStream> {
        let cached_partitions = self.cached_partitions();
        if partition < cached_partitions {
            return Ok(Box::pin(CachedFileStream::new(
                self.slice.state.id.clone(),
                self.cached_files.clone(),
                self.input.schema(),
            )));
        }

        // A complete hit never runs the input; without a file its one partition is empty.
        let SliceSource::Run(window) = self.slice.source else {
            return Ok(Box::pin(EmptyRecordBatchStream::new(self.input.schema())));
        };

        Ok(Box::pin(MonitorStream::new(
            Arc::clone(&self.slice.state),
            window,
            self.start_time,
            self.end_time,
            self.cache_buf.clone(),
            self.input.execute(partition - cached_partitions, context)?,
            self.overwrite_cache,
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
    use arrow::datatypes::{DataType, Field, Schema};
    use config::meta::streaming_aggs::{StreamingAggsState, WindowFile};
    use datafusion::physical_plan::{
        ChildrenPropertiesMode, ReplaceChildrenOptions, empty::EmptyExec,
    };
    use futures::StreamExt;

    use super::*;

    fn exec(files: usize, complete_hit: bool) -> StreamingAggsExec {
        let schema = Arc::new(Schema::new(vec![Field::new("c", DataType::Int64, false)]));
        let input = Arc::new(EmptyExec::new(schema).with_partitions(3));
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
                |_| {},
            )),
            source,
            slice_only: false,
        };
        StreamingAggsExec::new(slice, 0, 1, files, input, false)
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
}
