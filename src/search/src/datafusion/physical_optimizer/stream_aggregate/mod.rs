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

use datafusion::{
    common::{
        DataFusionError, Result,
        tree_node::{Transformed, TreeNode, TreeNodeRecursion, TreeNodeRewriter},
    },
    config::ConfigOptions,
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{ExecutionPlan, empty::EmptyExec},
};

use self::cache_point::{CachePoint, find_cache_point};
use crate::datafusion::physical_plan::streaming_aggs_exec::{
    drain::DrainExec, exec::StreamingAggsExec, merge::aggregate_state_merge_exec::merge_states,
    state::StreamingAggsSlice,
};

#[derive(Debug)]
pub struct StreamingAggsRule {
    slice: StreamingAggsSlice,
}

impl StreamingAggsRule {
    pub fn new(slice: StreamingAggsSlice) -> Self {
        Self { slice }
    }
}

impl PhysicalOptimizerRule for StreamingAggsRule {
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        // Unwrapped, each slice reports only its own rows and the client keeps just the last slice.
        let id = &self.slice.state.id;
        let Some(cache_point) = find_cache_point(&plan) else {
            return Err(DataFusionError::Plan(format!(
                "[streaming_id {id}] streaming aggregation has no cache point in the plan"
            )));
        };
        let mut rewriter = StreamingAggsRewriter {
            slice: &self.slice,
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

/// Cuts a slice-only plan down to its streaming aggregation. Its answer is dropped, so the plan
/// above it, which can fail on the slice's own rows (`count(*) = 0`), never runs.
#[derive(Debug)]
pub struct SliceOnlyDrainRule;

impl PhysicalOptimizerRule for SliceOnlyDrainRule {
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        _config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let mut exec = None;
        plan.apply(|node| {
            if node.downcast_ref::<StreamingAggsExec>().is_none() {
                return Ok(TreeNodeRecursion::Continue);
            }
            exec = Some(Arc::clone(node));
            Ok(TreeNodeRecursion::Stop)
        })?;
        let Some(exec) = exec else {
            return Err(DataFusionError::Plan(
                "a slice-only plan has no StreamingAggsExec".to_string(),
            ));
        };
        Ok(Arc::new(DrainExec::new(exec, plan.schema())))
    }

    fn name(&self) -> &str {
        "SliceOnlyDrainRule"
    }

    fn schema_check(&self) -> bool {
        true
    }
}

struct StreamingAggsRewriter<'a> {
    slice: &'a StreamingAggsSlice,
    target_partitions: usize,
    cache_point: CachePoint,
}

impl TreeNodeRewriter for StreamingAggsRewriter<'_> {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_up(&mut self, node: Arc<dyn ExecutionPlan>) -> Result<Transformed<Self::Node>> {
        if !Arc::ptr_eq(&node, &self.cache_point.node) {
            return Ok(Transformed::no(node));
        }

        let slice = self.slice;
        let id = &slice.state.id;
        // The output of a slice-only slice is dropped, so it reads no earlier window.
        let cached_files = if slice.slice_only {
            vec![]
        } else {
            slice.state.files()
        };
        log::info!(
            "[streaming_id {id}] StreamingAggsRewriter: time_range=[{}, {}], complete_hit={}, cached_files={}",
            slice.range[0],
            slice.range[1],
            slice.is_complete_hit(),
            cached_files.len()
        );

        let eq_properties = node.properties().eq_properties.clone();
        // A complete hit reads only window files, so nothing is planned below it. A window is
        // cached as one row per group, so the merge must not stop at memory limits.
        let input = if slice.is_complete_hit() {
            Arc::new(EmptyExec::new(node.schema()).with_partitions(0)) as _
        } else {
            merge_states(
                id,
                node,
                Arc::clone(&self.cache_point.final_aggregate),
                self.target_partitions,
            )?
        };
        let plan = Arc::new(StreamingAggsExec::new(
            slice.clone(),
            cached_files,
            input,
            eq_properties,
        )) as _;
        Ok(Transformed::new(plan, true, TreeNodeRecursion::Stop))
    }
}

#[cfg(test)]
mod tests {
    use datafusion::{
        physical_expr::ConstExpr,
        physical_optimizer::sanity_checker::check_plan_tree_sanity,
        physical_plan::{ExecutionPlanProperties, collect, displayable},
    };

    use super::{
        cache_point::tests::{admission_ctx, physical_plan, segment_ctx, sorted_rows},
        *,
    };
    use crate::datafusion::{
        physical_optimizer::remote_scan::RemoteScanRule,
        physical_plan::streaming_aggs_exec::state::{SliceSource, StreamingAggsState, WindowFile},
    };

    fn state(id: &str) -> Arc<StreamingAggsState> {
        Arc::new(StreamingAggsState::new(
            id.to_string(),
            String::new(),
            None,
            false,
        ))
    }

    fn rule(
        state: &Arc<StreamingAggsState>,
        source: SliceSource,
        slice_only: bool,
    ) -> StreamingAggsRule {
        StreamingAggsRule::new(StreamingAggsSlice {
            state: Arc::clone(state),
            range: [1, 2],
            source,
            slice_only,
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
        state.add_file("missing.arrow", false);
        let source = SliceSource::Cached(vec!["missing.arrow".to_string()]);
        let plan = rule(&state, source, true)
            .optimize(plan, &ConfigOptions::default())
            .unwrap();
        let text = displayable(plan.as_ref()).indent(false).to_string();
        assert!(text.contains("cache_strategy=complete_hit"), "{text}");
        assert!(text.contains("slice_only=true"), "{text}");
        assert!(!text.contains("AggregateStateMergeExec"), "{text}");
        // Planning leaves the search state as the slice loop registered it.
        assert_eq!((exec_files(&plan), state.files().len()), (Some(0), 1));

        let batches = collect(plan, ctx.task_ctx()).await.unwrap();
        assert_eq!(batches.iter().map(|b| b.num_rows()).sum::<usize>(), 0);

        let config = ConfigOptions::default();
        let plan = physical_plan(&ctx, "SELECT count(*) * 100 / count(*) AS pct FROM t").await;
        let plan = rule(&state, SliceSource::Cached(vec![]), true)
            .optimize(plan, &config)
            .unwrap();
        let err = collect(Arc::clone(&plan), ctx.task_ctx())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("Divide by zero"), "{err}");
        let plan = SliceOnlyDrainRule.optimize(plan, &config).unwrap();
        assert_eq!(plan.name(), "DrainExec");
        let batches = collect(plan, ctx.task_ctx()).await.unwrap();
        assert_eq!(batches.iter().map(|b| b.num_rows()).sum::<usize>(), 0);
    }

    #[tokio::test]
    async fn test_a_mixed_search_matches_one_unsplit_run() {
        const HOUR: i64 = 3_600_000_000;
        const SQL: &str = "SELECT userid, count(*) AS c, max(_timestamp) AS last \
            FROM segment GROUP BY userid";

        async fn run(
            state: &Arc<StreamingAggsState>,
            rows: &[(i64, &str, &str)],
            source: SliceSource,
            slice_only: bool,
        ) -> Vec<String> {
            let ctx = segment_ctx(rows).await;
            let plan = physical_plan(&ctx, SQL).await;
            let start = rows[0].0 / HOUR * HOUR;
            let slice = StreamingAggsSlice {
                state: Arc::clone(state),
                range: [start, start + HOUR],
                source,
                slice_only,
            };
            let plan = StreamingAggsRule::new(slice)
                .optimize(plan, ctx.state().config_options())
                .unwrap();
            sorted_rows(&collect(plan, ctx.task_ctx()).await.unwrap())
        }

        async fn unsplit(rows: &[(i64, &str, &str)]) -> Vec<String> {
            let ctx = segment_ctx(rows).await;
            let plan = physical_plan(&ctx, SQL).await;
            sorted_rows(&collect(plan, ctx.task_ctx()).await.unwrap())
        }

        let slices = (0..3)
            .map(|hour| {
                (0..20)
                    .map(|i| (hour * HOUR + i, if i % 3 == 0 { "u2" } else { "u1" }, "x"))
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        let id = config::ider::generate();
        let state = |name: &str| {
            let dir = format!("org_t/logs/mixed_{id}/1");
            Arc::new(StreamingAggsState::new(
                format!("{name}_{id}"),
                dir,
                None,
                false,
            ))
        };

        // An earlier search left the middle slice's window in the cache.
        let earlier = state("earlier");
        let persistent = WindowFile::Persistent {
            read_by_later_slices: false,
        };
        run(&earlier, &slices[1], SliceSource::Run(persistent), false).await;
        let cached = earlier.files();
        assert_eq!(cached.len(), 1);

        for folded in [false, true] {
            let state = state(if folded { "folded" } else { "stream" });
            run(
                &state,
                &slices[0],
                SliceSource::Run(WindowFile::QueryLocal),
                folded,
            )
            .await;
            state.add_file(&cached[0], false);
            let second = run(
                &state,
                &slices[1],
                SliceSource::Cached(cached.clone()),
                folded,
            )
            .await;
            if !folded {
                assert_eq!(second, unsplit(&slices[..2].concat()).await);
            }
            let last = run(
                &state,
                &slices[2],
                SliceSource::Run(WindowFile::Skip),
                false,
            )
            .await;
            assert_eq!(last, unsplit(&slices.concat()).await, "folded={folded}");
        }

        let _ =
            std::fs::remove_file(infra::cache::file_data::disk::get_file_path(&cached[0]).unwrap());
    }

    #[tokio::test]
    async fn test_complete_hit_keeps_the_cache_point_constants() {
        let ctx = admission_ctx().await;
        let sql = "SELECT region, sum(amount) AS total FROM sales WHERE region = 'eu' \
            GROUP BY region ORDER BY total DESC, region";
        let plan = physical_plan(&ctx, sql).await;
        let session = ctx.state();
        let config = session.config_options();
        check_plan_tree_sanity(&plan, &config.optimizer).unwrap();

        let constants = |source: SliceSource| -> Vec<ConstExpr> {
            let plan = rule(&state("keeps_constants"), source.clone(), false)
                .optimize(plan.clone(), config)
                .unwrap();
            if let Err(e) = check_plan_tree_sanity(&plan, &config.optimizer) {
                panic!("{source:?}: {e}");
            }
            let mut constants = None;
            plan.apply(|node| {
                if node.downcast_ref::<StreamingAggsExec>().is_some() {
                    constants = Some(node.equivalence_properties().constants());
                }
                Ok(TreeNodeRecursion::Continue)
            })
            .unwrap();
            constants.unwrap()
        };
        let miss = constants(SliceSource::Run(WindowFile::Skip));
        let complete_hit = constants(SliceSource::Cached(vec![]));
        assert!(!miss.is_empty());
        assert_eq!(complete_hit, miss);
    }
}
