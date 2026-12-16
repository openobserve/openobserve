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

use std::{fmt::Debug, sync::Arc};

use arrow::compute::SortOptions;
use datafusion::{
    common::{Result, internal_err, tree_node::TreeNodeRecursion},
    execution::{SendableRecordBatchStream, TaskContext},
    physical_expr::PhysicalExpr,
    physical_plan::{
        DisplayAs, DisplayFormatType, ExecutionPlan, ExecutionPlanProperties, LimitBehavior,
        Partitioning, PlanProperties,
        execution_plan::{Boundedness, EmissionType},
    },
};

pub mod heap;
pub mod sort;

#[derive(Debug)]
pub struct AggregateTopkExec {
    input: Arc<dyn ExecutionPlan>,
    /// Cache holding plan properties like equivalences, output partitioning etc.
    cache: Arc<PlanProperties>,
    target_partitions: usize,
    sort_field: String,
    descending: bool,
    nulls_first: bool,
    limit: u64,
}

impl AggregateTopkExec {
    /// Create a new AggregateTopkExec; errors when the input has no field for `sort_field`.
    pub fn try_new(
        input: Arc<dyn ExecutionPlan>,
        sort_field: &str,
        descending: bool,
        nulls_first: bool,
        limit: u64,
    ) -> Result<Self> {
        // Partial or no cache: cached partitions + input partitions
        let target_partitions = input.output_partitioning().partition_count();
        let cache = Self::compute_properties(&input, target_partitions);
        let schema = input.schema();
        let Some(field) = schema.fields().iter().find(|f| {
            // State fields are `<name>[count]`; the name itself may hold `[`, e.g. an IN list.
            f.name() == sort_field
                || f.name()
                    .rsplit_once('[')
                    .is_some_and(|(name, _)| name == sort_field)
        }) else {
            return internal_err!("AggregateTopkExec: no input field for {sort_field}");
        };
        let sort_field = field.name().to_string();

        Ok(Self {
            input,
            cache,
            target_partitions,
            sort_field,
            descending,
            nulls_first,
            limit,
        })
    }

    fn output_partitioning_helper(n_partitions: usize) -> Partitioning {
        Partitioning::UnknownPartitioning(n_partitions)
    }

    /// This function creates the cache object that stores the plan properties such as schema,
    /// equivalence properties, ordering, partitioning, etc.
    fn compute_properties(
        input: &Arc<dyn ExecutionPlan>,
        n_partitions: usize,
    ) -> Arc<PlanProperties> {
        // Each partition only drops rows and re-sorts, so a sort above may rely on its constants
        let mut eq_properties = input.equivalence_properties().clone();
        eq_properties.clear_orderings();
        let output_partitioning = Self::output_partitioning_helper(n_partitions);
        Arc::new(PlanProperties::new(
            eq_properties,
            // Output Partitioning
            output_partitioning,
            // Execution Mode
            EmissionType::Incremental,
            Boundedness::Bounded,
        ))
    }

    pub fn sort_field(&self) -> &str {
        &self.sort_field
    }

    pub fn descending(&self) -> bool {
        self.descending
    }

    pub fn nulls_first(&self) -> bool {
        self.nulls_first
    }

    pub fn limit(&self) -> u64 {
        self.limit
    }
}

impl DisplayAs for AggregateTopkExec {
    fn fmt_as(&self, t: DisplayFormatType, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match t {
            DisplayFormatType::Default | DisplayFormatType::Verbose => {
                write!(
                    f,
                    "AggregateTopkExec: target_partitions={}, limit={}, descending={}, nulls_first={}",
                    self.target_partitions, self.limit, self.descending, self.nulls_first
                )
            }
            DisplayFormatType::TreeRender => {
                _ = writeln!(f, "target_partitions={}", self.target_partitions);
                _ = writeln!(f, "limit={}", self.limit);
                _ = writeln!(f, "descending={}", self.descending);
                _ = writeln!(f, "nulls_first={}", self.nulls_first);
                Ok(())
            }
        }
    }
}

impl ExecutionPlan for AggregateTopkExec {
    fn apply_expressions(
        &self,
        _f: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> Result<TreeNodeRecursion>,
    ) -> Result<TreeNodeRecursion> {
        Ok(TreeNodeRecursion::Continue)
    }

    fn name(&self) -> &'static str {
        "AggregateTopkExec"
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
        if children.is_empty() {
            return Ok(self);
        }
        Ok(Arc::new(Self::try_new(
            children[0].clone(),
            &self.sort_field,
            self.descending,
            self.nulls_first,
            self.limit,
        )?))
    }

    fn execute(
        &self,
        partition: usize,
        context: Arc<TaskContext>,
    ) -> Result<SendableRecordBatchStream> {
        let cfg = config::get_config();

        // We need to dynamically choose operator to use based on K (limit) because
        // heap is more memory effecient and performant when the K <= 200 range, but as the range
        // increases the performance takes a hit. In such cases, giving up on memory and
        // prioritizing performance make more sense.
        let can_use_top_k_heap = cfg.search.aggregation_topk_heap_enabled
            && self.limit <= cfg.search.aggregation_topk_heap_max_limit;

        let options = SortOptions {
            descending: self.descending,
            nulls_first: self.nulls_first,
        };
        let pinned_stream: SendableRecordBatchStream = if can_use_top_k_heap {
            // we use inflated limit here to calculate topK values on partial aggregation results
            // such that we mimize the risk of losing counts. Having a large limit ensures we take
            // more keys into consideration when sending out the final record batch to leader.
            let inflated_limit = (self.limit * 4).max(1000) as usize;
            Box::pin(heap::TopKHeapStream::new(
                self.input.schema(),
                self.input.execute(partition, Arc::clone(&context))?,
                self.sort_field.clone(),
                options,
                inflated_limit,
            )?)
        } else {
            Box::pin(sort::TopKSortStream::new(
                self.input.schema(),
                self.input.execute(partition, context)?,
                self.sort_field.clone(),
                options,
                self.limit,
            ))
        };
        Ok(pinned_stream)
    }

    fn benefits_from_input_partitioning(&self) -> Vec<bool> {
        vec![false; self.children().len()]
    }

    fn limit_behavior(&self) -> LimitBehavior {
        LimitBehavior::CopyToChildren
    }
}
