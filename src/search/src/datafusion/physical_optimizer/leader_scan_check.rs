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

use std::sync::Arc;

use datafusion::{
    common::{
        Result, internal_err,
        tree_node::{TreeNode, TreeNodeRecursion},
    },
    config::ConfigOptions,
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{ExecutionPlan, displayable},
};

use crate::datafusion::{
    distributed::remote_scan::remote_scan_exec::RemoteScanExec,
    physical_optimizer::utils::is_place_holder_or_empty, physical_plan::empty_exec::NewEmptyExec,
};

/// Fails a leader plan that still has a scan outside every `RemoteScanExec`.
#[derive(Debug)]
pub struct LeaderScanCheckRule {
    trace_id: String,
}

impl LeaderScanCheckRule {
    pub fn new(trace_id: String) -> Self {
        Self { trace_id }
    }
}

impl PhysicalOptimizerRule for LeaderScanCheckRule {
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        _config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        // RemoteScanRule skips these plans, so their scans are never sent to the followers.
        if is_place_holder_or_empty(&plan) {
            return Ok(plan);
        }

        let leader_scans = count_leader_scans(&plan)?;
        if leader_scans == 0 {
            return Ok(plan);
        }

        // A NewEmptyExec left on the leader reads no files and silently returns no rows.
        log::error!(
            "[trace_id {}] {leader_scans} scan(s) left on the leader:\n{}",
            self.trace_id,
            displayable(plan.as_ref()).indent(false)
        );
        internal_err!("{leader_scans} scan(s) left on the leader instead of the followers")
    }

    fn name(&self) -> &str {
        "LeaderScanCheckRule"
    }

    fn schema_check(&self) -> bool {
        true
    }
}

/// Counts the scans that run on the leader: those not under any `RemoteScanExec`.
pub(crate) fn count_leader_scans(plan: &Arc<dyn ExecutionPlan>) -> Result<usize> {
    let mut count = 0;
    plan.apply(|node| {
        if node.is::<RemoteScanExec>() {
            return Ok(TreeNodeRecursion::Jump);
        }
        count += usize::from(node.is::<NewEmptyExec>());
        Ok(TreeNodeRecursion::Continue)
    })?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::{
            compute::SortOptions,
            datatypes::{DataType, Field, Schema},
        },
        common::{JoinType, NullEquality},
        physical_plan::{
            coalesce_partitions::CoalescePartitionsExec, expressions::col, joins::SortMergeJoinExec,
        },
    };
    use hashbrown::HashMap;

    use super::*;
    use crate::datafusion::{
        physical_optimizer::remote_scan::RemoteScanRule, sort_order::FileSortOrder,
    };

    fn scan_t(schema: &Arc<Schema>) -> Arc<dyn ExecutionPlan> {
        let scan = NewEmptyExec::new(
            "t",
            Arc::clone(schema),
            None,
            &[],
            None,
            FileSortOrder::None,
            Arc::clone(schema),
        );
        Arc::new(scan.with_partitions(2))
    }

    #[test]
    fn test_scan_left_on_leader_is_an_error() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        // RemoteScanRule has no arm for SortMergeJoinExec: it scans the coalesced side only.
        let join: Arc<dyn ExecutionPlan> = Arc::new(SortMergeJoinExec::try_new(
            scan_t(&schema),
            Arc::new(CoalescePartitionsExec::new(scan_t(&schema))),
            vec![(col("a", &schema)?, col("a", &schema)?)],
            None,
            JoinType::Inner,
            vec![SortOptions::default()],
            NullEquality::NullEqualsNothing,
        )?);
        let mut file_id_lists = HashMap::new();
        file_id_lists.insert("t".into(), vec![]);
        let config = ConfigOptions::new();
        let plan = RemoteScanRule::new_test(file_id_lists, false).optimize(join, &config)?;
        assert_eq!(count_leader_scans(&plan)?, 1);

        let err = LeaderScanCheckRule::new(String::new())
            .optimize(plan, &config)
            .unwrap_err();
        assert!(
            err.to_string().contains("1 scan(s) left on the leader"),
            "{err}"
        );
        Ok(())
    }

    #[test]
    fn test_remote_scanned_plan_passes() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let mut file_id_lists = HashMap::new();
        file_id_lists.insert("t".into(), vec![]);
        let config = ConfigOptions::new();
        let plan =
            RemoteScanRule::new_test(file_id_lists, false).optimize(scan_t(&schema), &config)?;

        let checked =
            LeaderScanCheckRule::new(String::new()).optimize(Arc::clone(&plan), &config)?;
        assert!(Arc::ptr_eq(&checked, &plan));
        Ok(())
    }
}
