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

pub mod cache_point;

use std::sync::Arc;

use config::meta::streaming_aggs::SliceSource;
use datafusion::{
    common::{
        DataFusionError, Result,
        tree_node::{Transformed, TreeNode, TreeNodeRecursion, TreeNodeRewriter},
    },
    config::ConfigOptions,
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::ExecutionPlan,
};

use self::cache_point::{CachePoint, find_cache_point};
use crate::datafusion::{
    physical_optimizer::context::StreamingAggregationContext,
    physical_plan::streaming_aggs_exec::{
        exec::StreamingAggsExec, merge::aggregate_state_merge_exec::merge_states,
    },
};

#[derive(Debug)]
pub struct StreamingAggsRule {
    context: StreamingAggregationContext,
}

impl StreamingAggsRule {
    pub fn new(context: StreamingAggregationContext) -> Self {
        Self { context }
    }
}

impl PhysicalOptimizerRule for StreamingAggsRule {
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        // Unwrapped, each slice reports only its own rows and the client keeps just the last slice.
        let id = &self.context.slice.state.id;
        let Some(cache_point) = find_cache_point(&plan) else {
            return Err(DataFusionError::Plan(format!(
                "[streaming_id {id}] streaming aggregation has no cache point in the plan"
            )));
        };
        let mut rewriter = StreamingAggsRewriter {
            context: &self.context,
            target_partitions: config.execution.target_partitions,
            cache_point,
        };
        Ok(plan.rewrite(&mut rewriter)?.data)
    }

    fn name(&self) -> &str {
        "StreamAggregateRule"
    }

    fn schema_check(&self) -> bool {
        true
    }
}

struct StreamingAggsRewriter<'a> {
    context: &'a StreamingAggregationContext,
    target_partitions: usize,
    cache_point: CachePoint,
}

impl TreeNodeRewriter for StreamingAggsRewriter<'_> {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_up(&mut self, node: Arc<dyn ExecutionPlan>) -> Result<Transformed<Self::Node>> {
        if !Arc::ptr_eq(&node, &self.cache_point.node) {
            return Ok(Transformed::no(node));
        }

        let context = self.context;
        let slice = &context.slice;
        let id = &slice.state.id;
        if let SliceSource::Cached(files) = &slice.source {
            for file in files {
                slice.state.add_file(file, false);
            }
        }

        // The output of a slice-only slice is dropped, so it reads no earlier window.
        let cached_files = if slice.slice_only {
            vec![]
        } else {
            slice.state.files()
        };
        log::info!(
            "[streaming_id {id}] StreamingAggsRewriter: time_range=[{}, {}], complete_hit={}, cached_files={}",
            context.start_time,
            context.end_time,
            slice.is_complete_hit(),
            cached_files.len()
        );

        // A window is cached as one row per group, so the merge must not stop at memory limits.
        let input = merge_states(
            id,
            node,
            Arc::clone(&self.cache_point.final_aggregate),
            self.target_partitions,
        )?;
        let plan = Arc::new(StreamingAggsExec::new(
            slice.clone(),
            context.start_time,
            context.end_time,
            cached_files,
            input,
            context.overwrite_cache,
        )) as _;
        Ok(Transformed::new(plan, true, TreeNodeRecursion::Stop))
    }
}

#[cfg(test)]
mod tests {
    use config::meta::streaming_aggs::{StreamingAggsSlice, StreamingAggsState, WindowFile};
    use datafusion::physical_plan::{collect, displayable};

    use super::{
        cache_point::tests::{admission_ctx, physical_plan},
        *,
    };
    use crate::datafusion::physical_optimizer::remote_scan::RemoteScanRule;

    fn state(id: &str) -> Arc<StreamingAggsState> {
        Arc::new(StreamingAggsState::new(
            id.to_string(),
            String::new(),
            None,
            |_| {},
        ))
    }

    fn rule(
        state: &Arc<StreamingAggsState>,
        source: SliceSource,
        slice_only: bool,
    ) -> StreamingAggsRule {
        StreamingAggsRule::new(StreamingAggregationContext {
            slice: StreamingAggsSlice {
                state: Arc::clone(state),
                source,
                slice_only,
            },
            start_time: 1,
            end_time: 2,
            overwrite_cache: false,
        })
    }

    fn exec_files(plan: &Arc<dyn ExecutionPlan>) -> Option<usize> {
        let mut files = None;
        plan.apply(|node| {
            if let Some(exec) = node.downcast_ref::<StreamingAggsExec>() {
                files = Some(exec.cached_files().len());
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        files
    }

    #[tokio::test]
    async fn test_rule_fails_closed_without_a_cache_point() {
        let ctx = admission_ctx().await;
        let plan = physical_plan(&ctx, "SELECT * FROM events").await;
        let rule = rule(
            &state("no_cache_point"),
            SliceSource::Run(WindowFile::Skip),
            false,
        );
        let err = rule.optimize(plan, &ConfigOptions::default()).unwrap_err();
        assert!(err.to_string().contains("no cache point"), "{err}");
    }

    #[tokio::test]
    async fn test_rule_wraps_the_remote_scan_of_a_leader_plan() {
        let ctx = admission_ctx().await;
        let plan = physical_plan(&ctx, "SELECT x, count(*) FROM t GROUP BY x").await;
        let mut file_lists = hashbrown::HashMap::new();
        file_lists.insert(datafusion::common::TableReference::from("t"), vec![]);
        let config = ConfigOptions::default();
        let plan = RemoteScanRule::new_test(file_lists, false)
            .optimize(plan, &config)
            .unwrap();
        let point = find_cache_point(&plan).unwrap();
        assert_eq!(point.node.name(), "RemoteScanExec");

        let rule = rule(
            &state("wraps_remote_scan"),
            SliceSource::Run(WindowFile::Skip),
            false,
        );
        let plan = rule.optimize(plan, &config).unwrap();
        let mut wrapped = vec![];
        plan.apply(|node| {
            if node.name() == "StreamingAggsExec" {
                let mut below = node.children()[0];
                while below.name() != "RemoteScanExec" {
                    wrapped.push(below.name().to_string());
                    below = below.children()[0];
                }
                wrapped.push(below.name().to_string());
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        assert_eq!(
            wrapped,
            vec![
                "AggregateStateMergeExec",
                "RepartitionExec",
                "RemoteScanExec"
            ]
        );
    }

    #[tokio::test]
    async fn test_slice_only_rule_reads_no_earlier_slice() {
        let ctx = admission_ctx().await;
        let plan = physical_plan(&ctx, "SELECT x, count(*) FROM t GROUP BY x").await;
        let state = state("slice_only_rule");
        state.add_file("earlier_slice.arrow", false);
        let cached_files = |slice_only| {
            let rule = rule(&state, SliceSource::Run(WindowFile::QueryLocal), slice_only);
            let plan = rule
                .optimize(plan.clone(), &ConfigOptions::default())
                .unwrap();
            exec_files(&plan).unwrap()
        };
        assert_eq!((cached_files(false), cached_files(true)), (1, 0));
    }

    #[tokio::test]
    async fn test_slice_only_complete_hit_reads_nothing() {
        let ctx = admission_ctx().await;
        let plan = physical_plan(&ctx, "SELECT x, count(*) FROM t GROUP BY x").await;
        let state = state("slice_only_complete_hit");
        let source = SliceSource::Cached(vec!["missing.arrow".to_string()]);
        let plan = rule(&state, source, true)
            .optimize(plan, &ConfigOptions::default())
            .unwrap();
        let text = displayable(plan.as_ref()).indent(false).to_string();
        assert!(text.contains("cache_strategy=complete_hit"), "{text}");
        assert!(text.contains("slice_only=true"), "{text}");
        // The last slice still finds the hit's file in the search state.
        assert_eq!((exec_files(&plan), state.files().len()), (Some(0), 1));

        let batches = collect(plan, ctx.task_ctx()).await.unwrap();
        assert_eq!(batches.iter().map(|b| b.num_rows()).sum::<usize>(), 0);
    }
}
