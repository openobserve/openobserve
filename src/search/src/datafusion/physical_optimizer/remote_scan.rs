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

use config::{datafusion::request::Request, meta::cluster::NodeInfo};
use datafusion::{
    common::{
        Result, TableReference,
        tree_node::{Transformed, TreeNode, TreeNodeRecursion, TreeNodeRewriter, TreeNodeVisitor},
    },
    config::ConfigOptions,
    physical_expr::{PhysicalExpr, expressions::Column as PhysicalColumn},
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{
        ChildrenPropertiesMode, Distribution, ExecutionPlan, ExecutionPlanProperties, Partitioning,
        ReplaceChildrenOptions,
        aggregates::{AggregateExec, AggregateMode, PhysicalGroupBy},
        coalesce_partitions::CoalescePartitionsExec,
        repartition::RepartitionExec,
        sorts::sort_preserving_merge::SortPreservingMergeExec,
    },
};
use datafusion_proto::protobuf::PhysicalPlanNode;
use hashbrown::HashMap;
use prost::Message;
use proto::cluster_rpc::{self, KvItem};

use crate::{
    datafusion::{
        distributed::remote_scan::{node::RemoteScanNodes, remote_scan_exec::RemoteScanExec},
        physical_optimizer::{
            broadcast_join::{broadcast_join_rewrite, should_use_broadcast_join},
            context::RemoteScanContext,
            enrichment::{enrichment_broadcast_join_rewrite, should_use_enrichment_broadcast_join},
            utils::is_place_holder_or_empty,
        },
        physical_plan::empty_exec::NewEmptyExec,
    },
    sql::Sql,
};

pub fn generate_remote_scan_rules(
    req: &Request,
    sql: &Sql,
    context: RemoteScanContext,
) -> Arc<dyn PhysicalOptimizerRule + Send + Sync> {
    let RemoteScanContext {
        nodes,
        partitioned_file_lists,
        context,
        is_leader,
    } = context;

    let equal_keys = sql
        .equal_items
        .iter()
        .map(|(stream_name, fields)| {
            (
                stream_name.clone(),
                fields
                    .iter()
                    .map(|(k, v)| cluster_rpc::KvItem::new(k, v))
                    .collect::<Vec<_>>(),
            )
        })
        .collect::<HashMap<_, _>>();

    // rewrite physical plan
    Arc::new(RemoteScanRule::new(
        req.clone(),
        nodes,
        partitioned_file_lists,
        equal_keys,
        is_leader,
        context,
    ))
}

// add remote scan to physical plan
#[derive(Debug)]
pub struct RemoteScanRule {
    remote_scan_nodes: Arc<RemoteScanNodes>,
    single_node_optimizer_enable: bool,
}

impl RemoteScanRule {
    pub fn new(
        req: Request,
        nodes: Vec<Arc<dyn NodeInfo>>,
        file_id_lists: HashMap<TableReference, Vec<Vec<i64>>>,
        equal_keys: HashMap<TableReference, Vec<KvItem>>,
        is_leader: bool,
        opentelemetry_context: opentelemetry::Context,
    ) -> Self {
        let remote_scan_nodes = RemoteScanNodes::new(
            req,
            nodes,
            file_id_lists,
            equal_keys,
            is_leader,
            opentelemetry_context,
        );
        let remote_scan_nodes = Arc::new(remote_scan_nodes);
        let cfg = config::get_config();
        Self {
            remote_scan_nodes,
            single_node_optimizer_enable: cfg.search.feature_single_node_optimize_enabled,
        }
    }

    #[cfg(test)]
    pub fn new_test(
        file_id_lists: HashMap<TableReference, Vec<Vec<i64>>>,
        single_node_optimizer_enable: bool,
    ) -> Self {
        use tracing_opentelemetry::OpenTelemetrySpanExt;
        let remote_scan_nodes = RemoteScanNodes::new(
            Request::default(),
            vec![],
            file_id_lists,
            HashMap::new(),
            false,
            tracing::Span::current().context(),
        );
        let remote_scan_nodes = Arc::new(remote_scan_nodes);
        Self {
            remote_scan_nodes,
            single_node_optimizer_enable,
        }
    }
}

impl PhysicalOptimizerRule for RemoteScanRule {
    /// Rewrite `plan` to an optimized form
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        _config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        // should not add remote scan for placeholder or emptyplan
        if is_place_holder_or_empty(&plan) {
            return Ok(plan);
        }

        if config::get_config()
            .search
            .feature_enrichment_broadcast_join_enabled
            && should_use_enrichment_broadcast_join(&plan)
        {
            return enrichment_broadcast_join_rewrite(plan, self.remote_scan_nodes.clone());
        }

        if config::get_config().search.feature_broadcast_join_enabled
            && should_use_broadcast_join(&plan)
        {
            return broadcast_join_rewrite(plan, self.remote_scan_nodes.clone());
        }

        // if single node and can optimize, add remote scan to top
        if self.single_node_optimizer_enable && is_single_node_optimize(&plan) {
            let whole =
                remote_scan_to_top_if_needed(Arc::clone(&plan), self.remote_scan_nodes.clone())?;
            if follower_can_decode(&whole) {
                return Ok(whole);
            }
            log::info!(
                "[trace_id {}] RemoteScanRule: plan too deep to send whole, splitting it like a cluster plan",
                self.remote_scan_nodes.req.trace_id
            );
        }

        // if not single node, rewrite physical plan to add remote scan
        let mut rewrite = RemoteScanRewriter::new(self.remote_scan_nodes.clone());
        let mut plan = plan.rewrite(&mut rewrite)?.data;
        if !rewrite.is_changed {
            plan = remote_scan_to_top_if_needed(plan, self.remote_scan_nodes.clone())?;
        }
        Ok(plan)
    }

    fn name(&self) -> &str {
        "RemoteScanRule"
    }

    fn schema_check(&self) -> bool {
        true
    }
}

#[derive(Debug, Clone)]
pub struct RemoteScanRewriter {
    pub remote_scan_nodes: Arc<RemoteScanNodes>,
    pub is_changed: bool,
    pub partial_reduce_enabled: bool,
}

impl RemoteScanRewriter {
    pub fn new(remote_scan_nodes: Arc<RemoteScanNodes>) -> Self {
        let cfg = config::get_config();
        Self {
            remote_scan_nodes,
            is_changed: false,
            partial_reduce_enabled: cfg.search.feature_partial_reduce_enabled,
        }
    }

    // Joins and unions run on the leader, so each child without a remote scan is sent on its own.
    fn rewrite_children(
        &mut self,
        node: Arc<dyn ExecutionPlan>,
    ) -> Result<Transformed<Arc<dyn ExecutionPlan>>> {
        let children = node.children();
        let distributions = node.input_distribution_requirements().into_per_child();
        let mut new_children = Vec::with_capacity(children.len());
        for (child, distribution) in children.iter().zip(distributions) {
            let new_child = self.remote_scan_child(child, distribution)?;
            new_children.push(new_child.unwrap_or_else(|| Arc::clone(child)));
        }

        if new_children
            .iter()
            .zip(&children)
            .all(|(new, old)| Arc::ptr_eq(new, old))
        {
            return Ok(Transformed::no(node));
        }

        self.is_changed = true;
        let new_node = node.replace_children(
            new_children,
            ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
        )?;
        Ok(Transformed::yes(new_node))
    }

    // Wraps `child` in a RemoteScanExec and restores the partitioning and ordering the parent
    // needs.
    fn remote_scan_child(
        &self,
        child: &Arc<dyn ExecutionPlan>,
        distribution: Distribution,
    ) -> Result<Option<Arc<dyn ExecutionPlan>>> {
        let mut visitor = TableNameVisitor::new();
        child.visit(&mut visitor)?;
        let Some(table_name) = visitor.table_name.filter(|_| !visitor.has_remote_scan) else {
            return Ok(None);
        };
        let partitions = child.output_partitioning().partition_count();
        let ordering = child.output_ordering().cloned();

        // RemoteScanExec keeps an ordering only from a single-partition input.
        let input: Arc<dyn ExecutionPlan> = match &ordering {
            Some(ordering) if partitions > 1 => Arc::new(
                SortPreservingMergeExec::new(ordering.clone(), Arc::clone(child))
                    .with_fetch(child.fetch()),
            ),
            _ => Arc::clone(child),
        };
        let scan: Arc<dyn ExecutionPlan> = Arc::new(RemoteScanExec::new(
            input,
            self.remote_scan_nodes.get_remote_node(&table_name),
        )?);

        // RemoteScanExec yields one partition per node; give the parent what it planned with.
        let restored: Arc<dyn ExecutionPlan> = match (distribution, ordering) {
            (Distribution::KeyPartitioned(exprs), _) => Arc::new(RepartitionExec::try_new(
                scan,
                Partitioning::Hash(exprs, partitions),
            )?),
            (_, Some(ordering)) if partitions == 1 => {
                Arc::new(SortPreservingMergeExec::new(ordering, scan))
            }
            (_, None) if partitions == 1 => Arc::new(CoalescePartitionsExec::new(scan)),
            (_, Some(_)) => scan,
            (_, None) => Arc::new(RepartitionExec::try_new(
                scan,
                Partitioning::RoundRobinBatch(partitions),
            )?),
        };
        Ok(Some(restored))
    }
}

impl TreeNodeRewriter for RemoteScanRewriter {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_up(&mut self, node: Arc<dyn ExecutionPlan>) -> Result<Transformed<Self::Node>> {
        if node.name() == "RepartitionExec" || node.name() == "CoalescePartitionsExec" {
            let mut visitor = TableNameVisitor::new();
            node.visit(&mut visitor)?;
            if !visitor.has_remote_scan {
                let table_name = visitor.table_name.clone().unwrap();
                let input = node.children()[0];
                let remote_scan_input =
                    wrap_partial_reduce(self.partial_reduce_enabled, input.clone())?;
                let remote_scan_or_partial_reduce: Arc<dyn ExecutionPlan> =
                    Arc::new(RemoteScanExec::new(
                        remote_scan_input,
                        self.remote_scan_nodes.get_remote_node(&table_name),
                    )?);
                let new_child = match node.downcast_ref::<RepartitionExec>() {
                    Some(repart) => match repart.partitioning() {
                        Partitioning::Hash(_, target)
                            if remote_scan_or_partial_reduce
                                .output_partitioning()
                                .partition_count()
                                < *target =>
                        {
                            Arc::new(RepartitionExec::try_new(
                                remote_scan_or_partial_reduce,
                                Partitioning::RoundRobinBatch(
                                    input.output_partitioning().partition_count(),
                                ),
                            )?)
                        }
                        _ => remote_scan_or_partial_reduce,
                    },
                    // CoalescePartitionsExec collapses all partitions to 1; fanning out first is
                    // wasted.
                    None => remote_scan_or_partial_reduce,
                };
                let new_node = node.replace_children(
                    vec![new_child],
                    ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
                )?;
                self.is_changed = true;
                return Ok(Transformed::yes(new_node));
            }
        } else if node.name() == "SortPreservingMergeExec" {
            let mut visitor = TableNameVisitor::new();
            node.visit(&mut visitor)?;
            if !visitor.has_remote_scan {
                let table_name = visitor.table_name.clone().unwrap();
                let follow_merge_node = node.clone();
                let new_input = follow_merge_node.replace_children(
                    vec![node.children()[0].clone()],
                    ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
                )?;

                let remote_scan = Arc::new(RemoteScanExec::new(
                    new_input,
                    self.remote_scan_nodes.get_remote_node(&table_name),
                )?);
                let new_node = node.replace_children(
                    vec![remote_scan],
                    ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
                )?;
                self.is_changed = true;
                return Ok(Transformed::yes(new_node));
            }
        } else if node.children().len() > 1 {
            return self.rewrite_children(node);
        }
        Ok(Transformed::no(node))
    }
}

// If partial reduce is enabled and the input is a partial aggregate, wrap it
// with a PartialReduce AggregateExec.
fn wrap_partial_reduce(
    partial_reduce_enabled: bool,
    input: Arc<dyn ExecutionPlan>,
) -> Result<Arc<dyn ExecutionPlan>> {
    let Some(agg) = input.downcast_ref::<AggregateExec>() else {
        return Ok(input);
    };
    wrap_partial_reduce_for_aggregate(partial_reduce_enabled, agg, input.clone())
}

// If partial reduce is enabled and `agg` is a partial aggregate, wrap `input`
// with a PartialReduce AggregateExec. `input` can be either the original partial
// aggregate itself or another plan producing that aggregate's partial-output
// schema, such as a RemoteScanExec on a super-cluster region leader.
pub fn wrap_partial_reduce_for_aggregate(
    partial_reduce_enabled: bool,
    agg: &AggregateExec,
    input: Arc<dyn ExecutionPlan>,
) -> Result<Arc<dyn ExecutionPlan>> {
    if !partial_reduce_enabled {
        return Ok(input);
    }
    if !matches!(
        *agg.mode(),
        AggregateMode::Partial | AggregateMode::PartialReduce
    ) {
        return Ok(input);
    }

    // PartialReduce receives Partial's output, so group expressions must be
    // simple Column refs into that schema rather than the original scan-level exprs.
    let partial_schema = input.schema();
    let group_exprs: Vec<(Arc<dyn PhysicalExpr>, String)> = agg
        .group_expr()
        .expr()
        .iter()
        .map(|(_, name)| {
            let idx = partial_schema.index_of(name)?;
            Ok((
                Arc::new(PhysicalColumn::new(name, idx)) as Arc<dyn PhysicalExpr>,
                name.clone(),
            ))
        })
        .collect::<Result<_>>()?;
    // null_expr entries are schema-independent NULL literals used by GROUPING SETS
    let null_exprs: Vec<(Arc<dyn PhysicalExpr>, String)> = agg.group_expr().null_expr().to_vec();
    // Reuse the group-key Column refs as the hash-partition keys.
    let hash_exprs: Vec<Arc<dyn PhysicalExpr>> = group_exprs
        .iter()
        .map(|(expr, _)| Arc::clone(expr))
        .collect();
    let new_group_by = PhysicalGroupBy::new(
        group_exprs,
        null_exprs,
        agg.group_expr().groups().to_vec(),
        !agg.group_expr().is_single(),
    );
    let reduce_input: Arc<dyn ExecutionPlan> = if !hash_exprs.is_empty() {
        let num_partitions = input.output_partitioning().partition_count();
        Arc::new(RepartitionExec::try_new(
            input.clone(),
            Partitioning::Hash(hash_exprs, num_partitions),
        )?)
    } else {
        Arc::new(CoalescePartitionsExec::new(input.clone()))
    };
    Ok(Arc::new(AggregateExec::try_new(
        AggregateMode::PartialReduce,
        new_group_by,
        agg.aggr_expr().to_vec(),
        vec![None; agg.aggr_expr().len()],
        reduce_input,
        agg.input_schema(),
    )?) as Arc<dyn ExecutionPlan>)
}

fn is_single_node_optimize(plan: &Arc<dyn ExecutionPlan>) -> bool {
    let mut visitor = NewEmptyExecCountVisitor::default();
    plan.visit(&mut visitor)
        .expect("visit physical plan failed in is_single_node_optimize");
    let empty_exec_count = visitor.get_count();
    empty_exec_count <= 1 && config::cluster::LOCAL_NODE.is_single_node()
}

// prost caps decode nesting at a fixed depth, so the follower rejects any deeper plan.
fn follower_can_decode(plan: &Arc<dyn ExecutionPlan>) -> bool {
    plan.downcast_ref::<RemoteScanExec>()
        .is_none_or(|scan| PhysicalPlanNode::decode(scan.encoded_plan()).is_ok())
}

pub fn remote_scan_to_top_if_needed(
    plan: Arc<dyn ExecutionPlan>,
    remote_scan_nodes: Arc<RemoteScanNodes>,
) -> Result<Arc<dyn ExecutionPlan>> {
    let mut visitor = TableNameVisitor::new();
    plan.visit(&mut visitor)?;
    if !visitor.has_remote_scan {
        let table_name = visitor.table_name.clone().unwrap();
        let remote_scan = Arc::new(RemoteScanExec::new(
            plan,
            remote_scan_nodes.get_remote_node(&table_name),
        )?);
        return Ok(remote_scan);
    }
    Ok(plan)
}

// visit physical plan to get underlying table name and check is add a remote scan after current
// physical plan
struct TableNameVisitor {
    table_name: Option<TableReference>,
    // if RemoteScanExec appear in the physical plan
    has_remote_scan: bool,
}

impl TableNameVisitor {
    pub fn new() -> Self {
        Self {
            table_name: None,
            has_remote_scan: false,
        }
    }
}

impl<'n> TreeNodeVisitor<'n> for TableNameVisitor {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_up(&mut self, node: &'n Self::Node) -> Result<TreeNodeRecursion> {
        let name = node.name();
        if name == "RemoteScanExec" {
            self.has_remote_scan = true;
            Ok(TreeNodeRecursion::Stop)
        } else if name == "NewEmptyExec" {
            let table = node.downcast_ref::<NewEmptyExec>().unwrap();
            self.table_name = Some(TableReference::from(table.name()));
            Ok(TreeNodeRecursion::Continue)
        } else {
            Ok(TreeNodeRecursion::Continue)
        }
    }
}

pub struct NewEmptyExecCountVisitor {
    count: usize,
}

impl NewEmptyExecCountVisitor {
    pub fn new() -> Self {
        Self { count: 0 }
    }

    pub fn get_count(&self) -> usize {
        self.count
    }
}

impl Default for NewEmptyExecCountVisitor {
    fn default() -> Self {
        Self::new()
    }
}

impl<'n> TreeNodeVisitor<'n> for NewEmptyExecCountVisitor {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_up(&mut self, node: &'n Self::Node) -> Result<TreeNodeRecursion> {
        if node.name() == "NewEmptyExec" {
            self.count += 1;
        }
        Ok(TreeNodeRecursion::Continue)
    }
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::datatypes::{DataType, Field, Schema},
        common::{JoinType, ScalarValue},
        execution::{SessionStateBuilder, runtime_env::RuntimeEnvBuilder},
        functions_aggregate::count::count_udaf,
        physical_expr::{
            aggregate::{AggregateExprBuilder, AggregateFunctionExpr},
            expressions::Literal,
        },
        physical_optimizer::{PhysicalOptimizerRule, sanity_checker::check_plan_tree_sanity},
        physical_plan::{
            displayable,
            empty::EmptyExec,
            expressions::{col, lit},
            sorts::sort::SortExec,
            windows::BoundedWindowAggExec,
        },
        prelude::{SessionConfig, SessionContext},
    };
    use datafusion_proto::bytes::physical_plan_from_bytes_with_extension_codec;

    use super::*;
    use crate::datafusion::{
        datasource::empty_table::NewEmptyTable, distributed::codec::get_physical_extension_codec,
        physical_optimizer::leader_scan_check::has_empty_exec,
    };

    // DataFusion rejects an AggregateExec with neither grouping nor aggregates.
    fn count_one(schema: &Arc<Schema>) -> Result<Vec<Arc<AggregateFunctionExpr>>> {
        let count = AggregateExprBuilder::new(count_udaf(), vec![lit(1i32)])
            .schema(Arc::clone(schema))
            .alias("COUNT(1)")
            .build()?;
        Ok(vec![Arc::new(count)])
    }

    #[test]
    fn test_remote_scan_rule_name() {
        let rule = RemoteScanRule::new_test(HashMap::new(), false);
        assert_eq!(rule.name(), "RemoteScanRule");
    }

    #[test]
    fn test_remote_scan_rule_schema_check() {
        let rule = RemoteScanRule::new_test(HashMap::new(), false);
        assert!(rule.schema_check());
    }

    #[test]
    fn test_table_name_visitor_new_initial_state() {
        let v = TableNameVisitor::new();
        assert!(v.table_name.is_none());
        assert!(!v.has_remote_scan);
    }

    #[test]
    fn test_new_empty_exec_count_visitor_new_starts_at_zero() {
        let v = NewEmptyExecCountVisitor::new();
        assert_eq!(v.get_count(), 0);
    }

    #[test]
    fn test_new_empty_exec_count_visitor_default_starts_at_zero() {
        let v = NewEmptyExecCountVisitor::default();
        assert_eq!(v.get_count(), 0);
    }

    #[test]
    fn test_wrap_partial_reduce_disabled_returns_input_unchanged() {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let input: Arc<dyn ExecutionPlan> = Arc::new(EmptyExec::new(Arc::clone(&schema)));
        let result = wrap_partial_reduce(false, input).unwrap();
        assert_eq!(result.name(), "EmptyExec");
    }

    #[test]
    fn test_wrap_partial_reduce_non_agg_input_returns_input_unchanged() {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let input: Arc<dyn ExecutionPlan> = Arc::new(EmptyExec::new(Arc::clone(&schema)));
        let result = wrap_partial_reduce(true, input).unwrap();
        assert_eq!(result.name(), "EmptyExec");
    }

    #[test]
    fn test_wrap_partial_reduce_single_mode_returns_input_unchanged() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let group_by = PhysicalGroupBy::new(
            vec![(col("a", &schema)?, "a".to_string())],
            vec![],
            vec![vec![false]],
            false,
        );
        let agg = AggregateExec::try_new(
            AggregateMode::Single,
            group_by,
            vec![],
            vec![],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            Arc::clone(&schema),
        )?;
        let input: Arc<dyn ExecutionPlan> = Arc::new(agg);
        let result = wrap_partial_reduce(true, input)?;
        let result_agg = result.downcast_ref::<AggregateExec>().unwrap();
        assert_eq!(*result_agg.mode(), AggregateMode::Single);
        Ok(())
    }

    #[test]
    fn test_wrap_partial_reduce_partial_no_group_by_produces_partial_reduce() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let group_by = PhysicalGroupBy::new(vec![], vec![], vec![vec![]], false);
        let agg = AggregateExec::try_new(
            AggregateMode::Partial,
            group_by,
            count_one(&schema)?,
            vec![None],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            Arc::clone(&schema),
        )?;
        let input: Arc<dyn ExecutionPlan> = Arc::new(agg);
        let result = wrap_partial_reduce(true, input)?;
        let result_agg = result.downcast_ref::<AggregateExec>().unwrap();
        assert_eq!(*result_agg.mode(), AggregateMode::PartialReduce);
        assert!(result_agg.group_expr().expr().is_empty());
        Ok(())
    }

    #[test]
    fn test_wrap_partial_reduce_partial_with_group_by_produces_partial_reduce_with_column_refs()
    -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let group_by = PhysicalGroupBy::new(
            vec![(col("a", &schema)?, "a".to_string())],
            vec![],
            vec![vec![false]],
            false,
        );
        let agg = AggregateExec::try_new(
            AggregateMode::Partial,
            group_by,
            vec![],
            vec![],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            Arc::clone(&schema),
        )?;
        let input: Arc<dyn ExecutionPlan> = Arc::new(agg);
        let result = wrap_partial_reduce(true, input)?;
        let result_agg = result.downcast_ref::<AggregateExec>().unwrap();
        assert_eq!(*result_agg.mode(), AggregateMode::PartialReduce);
        assert_eq!(result_agg.group_expr().expr().len(), 1);
        let (expr, name) = &result_agg.group_expr().expr()[0];
        assert_eq!(name, "a");
        let col_expr = expr
            .downcast_ref::<PhysicalColumn>()
            .expect("group expr should be a Column reference into partial output schema");
        assert_eq!(col_expr.name(), "a");
        assert_eq!(col_expr.index(), 0);
        Ok(())
    }

    #[test]
    fn test_wrap_partial_reduce_multi_partition_group_by_hash_repartitions() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let group_by = PhysicalGroupBy::new(
            vec![(col("a", &schema)?, "a".to_string())],
            vec![],
            vec![vec![false]],
            false,
        );
        // Partial agg over a 4-partition input -> 4 output partitions.
        let agg = AggregateExec::try_new(
            AggregateMode::Partial,
            group_by,
            vec![],
            vec![],
            Arc::new(EmptyExec::new(Arc::clone(&schema)).with_partitions(4)),
            Arc::clone(&schema),
        )?;
        let input: Arc<dyn ExecutionPlan> = Arc::new(agg);
        let result = wrap_partial_reduce(true, input)?;
        let result_agg = result.downcast_ref::<AggregateExec>().unwrap();
        assert_eq!(*result_agg.mode(), AggregateMode::PartialReduce);
        // PartialReduce preserves the partial agg's partition count (partition-local reduce).
        assert_eq!(result.output_partitioning().partition_count(), 4);
        // Its child must be a Hash RepartitionExec on the group key into 4 partitions,
        // so each group key lands in exactly one bucket (no duplication across buckets).
        let child = result.children()[0].clone();
        let repartition = child
            .downcast_ref::<RepartitionExec>()
            .expect("a multi-partition GROUP BY should hash-partition the partial output");
        match repartition.partitioning() {
            Partitioning::Hash(exprs, n) => {
                assert_eq!(*n, 4);
                assert_eq!(exprs.len(), 1, "should hash on the single group key");
            }
            other => panic!("expected Hash partitioning, got {other:?}"),
        }
        Ok(())
    }

    #[test]
    fn test_wrap_partial_reduce_multi_partition_no_group_by_falls_back_to_coalesce() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let group_by = PhysicalGroupBy::new(vec![], vec![], vec![vec![]], false);
        // Partial agg over a 4-partition input but with no GROUP BY.
        let agg = AggregateExec::try_new(
            AggregateMode::Partial,
            group_by,
            count_one(&schema)?,
            vec![None],
            Arc::new(EmptyExec::new(Arc::clone(&schema)).with_partitions(4)),
            Arc::clone(&schema),
        )?;
        let input: Arc<dyn ExecutionPlan> = Arc::new(agg);
        // No GROUP BY: can't hash-partition even with multiple input partitions -> coalesce to one.
        let result = wrap_partial_reduce(true, input)?;
        assert_eq!(result.children()[0].name(), "CoalescePartitionsExec");
        assert_eq!(result.output_partitioning().partition_count(), 1);
        Ok(())
    }

    #[test]
    fn test_wrap_partial_reduce_for_partial_reduce_source_accepts_remote_output() -> Result<()> {
        let scan_schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let group_by = PhysicalGroupBy::new(
            vec![(col("a", &scan_schema)?, "a".to_string())],
            vec![],
            vec![vec![false]],
            false,
        );
        let partial = AggregateExec::try_new(
            AggregateMode::Partial,
            group_by,
            vec![],
            vec![],
            Arc::new(EmptyExec::new(Arc::clone(&scan_schema)).with_partitions(4)),
            Arc::clone(&scan_schema),
        )?;
        let partial_plan: Arc<dyn ExecutionPlan> = Arc::new(partial);
        let source_plan = wrap_partial_reduce(true, partial_plan)?;
        let source_agg = source_plan
            .downcast_ref::<AggregateExec>()
            .expect("source plan should be a PartialReduce aggregate");
        assert_eq!(*source_agg.mode(), AggregateMode::PartialReduce);

        // Simulate a super-cluster region leader: the local RemoteScanExec is not
        // itself an AggregateExec, but it emits the source aggregate's partial schema.
        let remote_output: Arc<dyn ExecutionPlan> =
            Arc::new(EmptyExec::new(source_plan.schema().clone()).with_partitions(4));
        let result = wrap_partial_reduce_for_aggregate(true, source_agg, remote_output)?;
        let result_agg = result.downcast_ref::<AggregateExec>().unwrap();
        assert_eq!(*result_agg.mode(), AggregateMode::PartialReduce);
        assert_eq!(result_agg.group_expr().expr().len(), 1);

        let child = result.children()[0].clone();
        let repartition = child
            .downcast_ref::<RepartitionExec>()
            .expect("region-level grouped reduce should hash-partition remote output");
        assert!(matches!(
            repartition.partitioning(),
            Partitioning::Hash(_, 4)
        ));
        Ok(())
    }

    // Regression test: PartialReduce must carry the SCAN schema as input_schema, not the
    // partial-aggregate output schema.  DataFusion uses input_schema during plan
    // serialisation/deserialisation to reconstruct aggregate-expression argument types.
    // If we used the partial output schema instead, a `max(_timestamp:Int64)` expression
    // (column index 0 in the scan) would be resolved against index 0 of the partial output
    // (which is the group-by key `client_ip:Utf8`), causing MinMaxBytesAccumulator(Utf8) to
    // be created and then panic when fed Int64 state data.
    #[test]
    fn test_wrap_partial_reduce_input_schema_is_scan_schema() -> Result<()> {
        // Scan schema: [_timestamp:Int64 @ 0, client_ip:Utf8 @ 1]
        // Group by client_ip (index 1), so partial output is [client_ip:Utf8, ...].
        // After wrapping, result_agg.input_schema() must still be the SCAN schema.
        let scan_schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("client_ip", DataType::Utf8, false),
        ]));
        let group_by = PhysicalGroupBy::new(
            vec![(col("client_ip", &scan_schema)?, "client_ip".to_string())],
            vec![],
            vec![vec![false]],
            false,
        );
        let agg = AggregateExec::try_new(
            AggregateMode::Partial,
            group_by,
            vec![],
            vec![],
            Arc::new(EmptyExec::new(Arc::clone(&scan_schema))),
            Arc::clone(&scan_schema),
        )?;
        let input: Arc<dyn ExecutionPlan> = Arc::new(agg);
        let result = wrap_partial_reduce(true, input)?;
        let result_agg = result.downcast_ref::<AggregateExec>().unwrap();
        assert_eq!(*result_agg.mode(), AggregateMode::PartialReduce);
        // The critical invariant: input_schema must be the original scan schema so that
        // aggregate expression argument types (e.g. _timestamp:Int64) are reconstructed
        // correctly during plan serde on querier nodes.
        assert_eq!(
            result_agg.input_schema().as_ref(),
            scan_schema.as_ref(),
            "PartialReduce input_schema must be the scan schema, not the partial output schema"
        );
        Ok(())
    }

    // Regression test: null_exprs (GROUPING SETS placeholders) must be carried over
    // unchanged.  The original code remapped them to Column refs, which would replace
    // the NULL sentinel with the actual column value during ROLLUP/CUBE aggregation.
    #[test]
    fn test_wrap_partial_reduce_null_exprs_preserved_for_grouping_sets() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![
            Field::new("a", DataType::Int64, false),
            Field::new("b", DataType::Utf8, false),
        ]));
        // Simulate ROLLUP(a, b): null_expr entries are NULL literals (schema-independent).
        let null_a: Arc<dyn PhysicalExpr> = Arc::new(Literal::new(ScalarValue::Int64(None)));
        let null_b: Arc<dyn PhysicalExpr> = Arc::new(Literal::new(ScalarValue::Utf8(None)));
        let group_by = PhysicalGroupBy::new(
            vec![
                (col("a", &schema)?, "a".to_string()),
                (col("b", &schema)?, "b".to_string()),
            ],
            vec![
                (Arc::clone(&null_a), "a".to_string()),
                (Arc::clone(&null_b), "b".to_string()),
            ],
            vec![
                vec![false, false], // (a, b)
                vec![false, true],  // (a)
                vec![true, false],  // (b)
            ],
            true,
        );
        let agg = AggregateExec::try_new(
            AggregateMode::Partial,
            group_by,
            vec![],
            vec![],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            Arc::clone(&schema),
        )?;
        let input: Arc<dyn ExecutionPlan> = Arc::new(agg);
        let result = wrap_partial_reduce(true, input)?;
        let result_agg = result.downcast_ref::<AggregateExec>().unwrap();
        assert_eq!(*result_agg.mode(), AggregateMode::PartialReduce);

        let null_exprs = result_agg.group_expr().null_expr();
        assert_eq!(null_exprs.len(), 2);
        // Both must still be Literal(NULL), NOT remapped to Column refs.
        for (expr, _) in null_exprs {
            assert!(
                expr.is::<Literal>(),
                "null_expr must remain a Literal, not be replaced with a Column ref"
            );
        }
        Ok(())
    }

    fn window_chain_sql(stages: usize) -> String {
        let key = (0..20).fold("name".to_string(), |x, _| {
            format!("regexp_replace({x}, 'a', 'b')")
        });
        let mut ctes = vec![format!(
            "c1 AS (SELECT name, {key} AS k, _timestamp AS t, _timestamp AS a1 FROM t)"
        )];
        for i in 2..=stages {
            let p = i - 1;
            ctes.push(format!(
                "c{i} AS (SELECT *, MAX(a{p}) OVER (PARTITION BY k ORDER BY t RANGE BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS a{i} FROM c{p})"
            ));
        }
        format!(
            "WITH {} SELECT k, a{stages} FROM c{stages}",
            ctes.join(", ")
        )
    }

    async fn single_node_plan(sql: &str) -> (SessionContext, Arc<dyn ExecutionPlan>) {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("name", DataType::Utf8, false),
        ]));
        let mut file_id_lists = HashMap::new();
        file_id_lists.insert(TableReference::from("t"), vec![]);
        let state = SessionStateBuilder::new()
            .with_config(SessionConfig::new().with_target_partitions(4))
            .with_runtime_env(Arc::new(RuntimeEnvBuilder::new().build().unwrap()))
            .with_physical_optimizer_rule(Arc::new(RemoteScanRule::new_test(file_id_lists, true)))
            .with_default_features()
            .build();
        let ctx = SessionContext::new_with_state(state);
        let table = NewEmptyTable::new("t", schema).with_partitions(4);
        ctx.register_table("t", Arc::new(table)).unwrap();
        let logical = ctx.state().create_logical_plan(sql).await.unwrap();
        let plan = ctx.state().create_physical_plan(&logical).await.unwrap();
        (ctx, plan)
    }

    fn decode_every_remote_scan(ctx: &SessionContext, plan: &Arc<dyn ExecutionPlan>) -> usize {
        let mut sent = vec![];
        plan.apply(|node| {
            if let Some(scan) = node.downcast_ref::<RemoteScanExec>() {
                sent.push(scan.encoded_plan().to_vec());
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        let codec = get_physical_extension_codec();
        for bytes in &sent {
            physical_plan_from_bytes_with_extension_codec(bytes, &ctx.task_ctx(), &codec)
                .expect("the follower must decode the plan it is sent");
        }
        sent.len()
    }

    // Server planning runs on 16 MiB threads; this plan overflows the 2 MiB test thread.
    fn on_server_stack(test: impl Future<Output = ()> + Send + 'static) {
        std::thread::Builder::new()
            .stack_size(16 * 1024 * 1024)
            .spawn(move || {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap()
                    .block_on(test)
            })
            .unwrap()
            .join()
            .unwrap();
    }

    #[test]
    fn test_single_node_keeps_whole_plan_in_one_remote_scan_when_it_decodes() {
        on_server_stack(async {
            let (ctx, plan) = single_node_plan(&window_chain_sql(3)).await;
            assert_eq!(plan.name(), "RemoteScanExec");
            assert_eq!(decode_every_remote_scan(&ctx, &plan), 1);
        });
    }

    #[test]
    fn test_single_node_splits_plan_too_deep_for_the_follower_to_decode() {
        on_server_stack(async {
            let (ctx, plan) = single_node_plan(&window_chain_sql(30)).await;
            assert!(decode_every_remote_scan(&ctx, &plan) >= 1);
            assert_ne!(plan.name(), "RemoteScanExec");
        });
    }

    // Follows Sql::resolve, which declares the files' order only for plain scans.
    fn sort_order_for(sql: &str) -> crate::datafusion::sort_order::FileSortOrder {
        crate::datafusion::sort_order::FileSortOrder::from_sorted_by_time(
            !config::utils::sql::is_complex_query(sql).unwrap(),
        )
    }

    async fn cluster_plan(sql: &str) -> (SessionContext, Arc<dyn ExecutionPlan>) {
        cluster_plan_with(sql, SessionConfig::new().with_target_partitions(4)).await
    }

    async fn cluster_plan_with(
        sql: &str,
        session_config: SessionConfig,
    ) -> (SessionContext, Arc<dyn ExecutionPlan>) {
        use tracing_opentelemetry::OpenTelemetrySpanExt;
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("k8s_cluster", DataType::Utf8, true),
            Field::new("k8s_resource_name", DataType::Utf8, true),
            Field::new("k8s_namespace_name", DataType::Utf8, true),
            Field::new("event_name", DataType::Utf8, true),
            Field::new("value", DataType::Int64, true),
        ]));
        let mut file_id_lists = HashMap::new();
        file_id_lists.insert(TableReference::from("t"), vec![]);
        let nodes = (0..3)
            .map(|_| Arc::new(config::meta::cluster::Node::default()) as Arc<dyn NodeInfo>)
            .collect();
        let remote_scan_nodes = Arc::new(RemoteScanNodes::new(
            Request::default(),
            nodes,
            file_id_lists,
            HashMap::new(),
            false,
            tracing::Span::current().context(),
        ));
        let rule = RemoteScanRule {
            remote_scan_nodes,
            single_node_optimizer_enable: false,
        };
        let state = SessionStateBuilder::new()
            .with_config(session_config)
            .with_runtime_env(Arc::new(RuntimeEnvBuilder::new().build().unwrap()))
            .with_physical_optimizer_rule(Arc::new(rule))
            .with_default_features()
            .build();
        let ctx = SessionContext::new_with_state(state);
        let partitions = ctx.state().config().target_partitions();
        let table = NewEmptyTable::new("t", schema)
            .with_partitions(partitions)
            .with_sort_order(sort_order_for(sql));
        ctx.register_table("t", Arc::new(table)).unwrap();
        let logical = ctx.state().create_logical_plan(sql).await.unwrap();
        let plan = ctx.state().create_physical_plan(&logical).await.unwrap();
        (ctx, plan)
    }

    #[tokio::test]
    async fn test_cluster_window_partitioned_by_filtered_constants_executes() {
        let latest = "SELECT event_name, _timestamp FROM (SELECT event_name, _timestamp, \
            ROW_NUMBER() OVER (PARTITION BY k8s_cluster, k8s_resource_name, \
            COALESCE(k8s_namespace_name, ''), event_name ORDER BY _timestamp DESC) AS rn \
            FROM t WHERE k8s_resource_name = 'nodes' AND k8s_cluster = 'c1'{terms}) \
            WHERE rn = 1 ORDER BY _timestamp DESC LIMIT {limit}";
        for (terms, limit) in [
            ("", "5000"),
            (" AND event_name = 'n1' AND k8s_namespace_name = 'ns1'", "1"),
        ] {
            let sql = latest.replace("{terms}", terms).replace("{limit}", limit);
            let (ctx, plan) = cluster_plan(&sql).await;
            let mut windows = vec![];
            plan.apply(|node| {
                if node.downcast_ref::<BoundedWindowAggExec>().is_some() {
                    windows.push(Arc::clone(node));
                }
                Ok(TreeNodeRecursion::Continue)
            })
            .unwrap();
            assert_eq!(windows.len(), 1, "{sql}");
            assert!(decode_every_remote_scan(&ctx, &plan) >= 1, "{sql}");
            if let Err(e) = windows[0].execute(0, ctx.task_ctx()) {
                panic!("{sql}: {e}");
            }
        }
    }

    #[tokio::test]
    async fn test_cluster_union_literal_column_keeps_sort_requirement() {
        let sql = "SELECT event_name, value, 'a' AS origin FROM t WHERE value > 1 \
            UNION ALL SELECT event_name, value, 'b' AS origin FROM t WHERE value < 0 \
            ORDER BY origin, value DESC LIMIT 15";
        let (ctx, plan) = cluster_plan(sql).await;
        assert!(decode_every_remote_scan(&ctx, &plan) >= 2);
        plan.apply(|node| {
            for (child, required) in node
                .children()
                .into_iter()
                .zip(node.required_input_ordering())
            {
                let Some(required) = required else {
                    continue;
                };
                let (alternatives, _) = required.into_alternatives();
                let eq = child.equivalence_properties();
                let satisfied = alternatives
                    .iter()
                    .any(|r| eq.ordering_satisfy_requirement(r.iter().cloned()).unwrap());
                assert!(satisfied, "{} <- {}", node.name(), child.name());
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
    }

    async fn assert_cluster_plan_is_sane(sql: &str) {
        let (ctx, plan) = cluster_plan(sql).await;
        if let Err(e) = check_plan_tree_sanity(&plan, &ctx.state().config_options().optimizer) {
            panic!("{sql}: {e}\n{}", displayable(plan.as_ref()).indent(false));
        }
    }

    #[tokio::test]
    async fn test_cluster_order_by_limit_plans_are_sane() {
        for sql in [
            "SELECT _timestamp, value FROM t ORDER BY value DESC LIMIT 10",
            "SELECT _timestamp, event_name FROM t ORDER BY _timestamp ASC LIMIT 10",
            "SELECT _timestamp, event_name FROM t ORDER BY _timestamp ASC, event_name LIMIT 15",
            "SELECT _timestamp, event_name FROM t WHERE value IS NOT NULL ORDER BY value DESC",
            "SELECT event_name, _timestamp FROM t WHERE substr(event_name, 0, 2) = 'ap' \
                ORDER BY _timestamp DESC LIMIT 50000",
            "SELECT event_name, count(*) AS c FROM t GROUP BY event_name ORDER BY c DESC LIMIT 10",
        ] {
            assert_cluster_plan_is_sane(sql).await;
        }
    }

    #[tokio::test]
    async fn test_cluster_window_on_computed_key_keeps_equivalences() {
        // DataFusion drops the outer sort through `scan_type ≡ COALESCE(..)`, which only
        // holds above RemoteScanExec if it keeps the input's equivalence classes.
        assert_cluster_plan_is_sane(
            "SELECT _timestamp, COALESCE(k8s_cluster, 'unknown') AS scan_type, value, \
                ROW_NUMBER() OVER (PARTITION BY COALESCE(k8s_cluster, 'unknown') ORDER BY value) \
                AS rn_by_scan, \
                AVG(value) OVER (PARTITION BY COALESCE(k8s_cluster, 'unknown')) AS avg_by_scan \
                FROM t WHERE value IS NOT NULL ORDER BY scan_type, rn_by_scan LIMIT 10",
        )
        .await;
    }

    #[tokio::test]
    async fn test_cluster_union_and_join_plans_sort_on_the_leader() {
        for sql in [
            "SELECT _timestamp, event_name FROM t WHERE value >= 30 \
                UNION ALL SELECT _timestamp, event_name FROM t WHERE value < 0 \
                ORDER BY _timestamp DESC LIMIT 10",
            "SELECT event_name, _timestamp FROM t WHERE event_name IN \
                (SELECT event_name FROM t) ORDER BY _timestamp DESC LIMIT 100",
            "SELECT a.event_name, _timestamp FROM t a JOIN \
                (SELECT k8s_cluster FROM t WHERE value > 1) b \
                ON a.k8s_cluster = b.k8s_cluster ORDER BY _timestamp DESC LIMIT 100",
            // Broadcast join: an aggregate with a limit on the build side
            "SELECT a.event_name, _timestamp FROM t a WHERE a.k8s_cluster IN \
                (SELECT k8s_cluster FROM t GROUP BY k8s_cluster ORDER BY count(*) DESC LIMIT 10) \
                ORDER BY _timestamp DESC LIMIT 21",
        ] {
            assert_cluster_plan_is_sane(sql).await;
            let (_, plan) = cluster_plan(sql).await;
            let mut sorted_below_merge = false;
            plan.apply(|node| {
                sorted_below_merge |= node.downcast_ref::<SortExec>().is_some_and(|sort| {
                    sort.expr().iter().any(|e| {
                        e.expr
                            .downcast_ref::<PhysicalColumn>()
                            .is_some_and(|c| c.name() == "_timestamp")
                    })
                });
                Ok(TreeNodeRecursion::Continue)
            })
            .unwrap();
            assert!(sorted_below_merge, "{sql}");
        }
    }

    // RightSemi/RightAnti/RightMark only come from swapping the left-side join, so they share its
    // SQL.
    fn join_type_queries(join_type: JoinType) -> Vec<String> {
        const CONDITIONS: [&str; 4] = [
            "a.event_name = b.event_name",
            "a.value < b.value",
            "a.event_name = b.event_name AND a.value < b.value",
            "1 = 1",
        ];
        let join = |kind: &str| -> Vec<String> {
            CONDITIONS
                .iter()
                .map(|on| format!("SELECT a.event_name, b.value FROM t a {kind} JOIN t b ON {on}"))
                .collect()
        };
        let exists = |negate: &str, or: &str| -> Vec<String> {
            CONDITIONS
                .iter()
                .map(|on| {
                    format!(
                        "SELECT a.event_name FROM t a \
                        WHERE {negate}EXISTS (SELECT 1 FROM t b WHERE {on}){or}"
                    )
                })
                .collect()
        };
        let mut queries = match join_type {
            JoinType::Inner => join("INNER"),
            JoinType::Left => join("LEFT"),
            JoinType::Right => join("RIGHT"),
            JoinType::Full => join("FULL"),
            JoinType::LeftSemi | JoinType::RightSemi => exists("", ""),
            JoinType::LeftAnti | JoinType::RightAnti => exists("NOT ", ""),
            JoinType::LeftMark | JoinType::RightMark => exists("", " OR a.value > 1"),
        };
        match join_type {
            JoinType::Inner => queries.extend([
                "SELECT a.event_name, b.value FROM t a CROSS JOIN t b".to_string(),
                "SELECT a.event_name, b.value FROM t a, t b".to_string(),
                "SELECT a.event_name, c.value FROM t a JOIN t b ON a.value < b.value \
                    JOIN t c ON b.event_name = c.event_name"
                    .to_string(),
            ]),
            JoinType::LeftSemi => queries.push(
                "SELECT a.event_name FROM t a WHERE a.event_name IN \
                    (SELECT b.event_name FROM t b WHERE b.value > 1)"
                    .to_string(),
            ),
            JoinType::LeftAnti => queries.push(
                "SELECT a.event_name FROM t a WHERE a.event_name NOT IN \
                    (SELECT b.event_name FROM t b WHERE b.value > 1)"
                    .to_string(),
            ),
            _ => {}
        }
        let counts: Vec<String> = queries
            .iter()
            .map(|sql| format!("SELECT count(*) AS c FROM ({sql})"))
            .collect();
        queries.extend(counts);
        queries
    }

    fn join_session_config(target_partitions: usize) -> SessionConfig {
        crate::datafusion::exec::create_session_config(
            crate::datafusion::sort_order::FileSortOrder::None,
            target_partitions,
        )
        .unwrap()
    }

    async fn assert_every_join_side_is_scanned(sql: &str, target_partitions: usize) {
        assert_join_sides_scanned(sql, join_session_config(target_partitions)).await;
    }

    // Returns the names of the joins planned, so callers can check which operator was exercised.
    async fn assert_join_sides_scanned(sql: &str, session_config: SessionConfig) -> Vec<String> {
        let target_partitions = session_config.target_partitions();
        let (ctx, plan) = cluster_plan_with(sql, session_config).await;
        let display = displayable(plan.as_ref()).indent(false);
        let context = format!("{sql} (target_partitions={target_partitions})\n{display}");
        let mut joins = vec![];
        plan.apply(|node| {
            if node.name().ends_with("JoinExec") {
                joins.push(node.name().to_string());
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        assert!(!joins.is_empty(), "no join planned: {context}");
        assert!(!has_empty_exec(&plan).unwrap(), "{context}");
        assert!(decode_every_remote_scan(&ctx, &plan) >= 2, "{context}");
        if let Err(e) = check_plan_tree_sanity(&plan, &ctx.state().config_options().optimizer) {
            panic!("{e}: {context}");
        }
        joins
    }

    #[tokio::test]
    async fn test_cluster_join_matrix_scans_every_side() {
        let join_types = [
            JoinType::Inner,
            JoinType::Left,
            JoinType::Right,
            JoinType::Full,
            JoinType::LeftSemi,
            JoinType::RightSemi,
            JoinType::LeftAnti,
            JoinType::RightAnti,
            JoinType::LeftMark,
            JoinType::RightMark,
        ];
        for join_type in join_types {
            for sql in join_type_queries(join_type) {
                for target_partitions in [2, 8] {
                    assert_every_join_side_is_scanned(&sql, target_partitions).await;
                }
            }
        }
    }

    fn asof_join_queries() -> Vec<String> {
        const CONDITIONS: [(&str, &str); 4] = [
            (">=", " ON a.event_name = b.event_name"),
            ("<=", " ON a.event_name = b.event_name"),
            (">", " ON a.event_name = b.event_name AND a.value = b.value"),
            ("<", ""),
        ];
        let queries: Vec<String> = CONDITIONS
            .iter()
            .map(|(op, on)| {
                format!(
                    "SELECT a.event_name, b.value FROM t a ASOF JOIN t b \
                    MATCH_CONDITION (a._timestamp {op} b._timestamp){on}"
                )
            })
            .collect();
        let counts = queries
            .iter()
            .map(|sql| format!("SELECT count(*) AS c FROM ({sql})"));
        queries.iter().cloned().chain(counts).collect()
    }

    #[tokio::test]
    async fn test_cluster_asof_join_scans_every_side() {
        for sql in asof_join_queries() {
            for target_partitions in [1, 2, 8] {
                let joins =
                    assert_join_sides_scanned(&sql, join_session_config(target_partitions)).await;
                assert!(
                    joins.iter().any(|j| j == "AsOfJoinExec"),
                    "{sql}: {joins:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn test_cluster_sort_merge_join_scans_every_side() {
        for join_type in [JoinType::Inner, JoinType::Left, JoinType::Full] {
            for sql in join_type_queries(join_type).into_iter().take(1) {
                // DataFusion plans a hash join at one partition even when it prefers sort-merge.
                for target_partitions in [2, 8] {
                    let mut session_config = join_session_config(target_partitions);
                    session_config.options_mut().optimizer.prefer_hash_join = false;
                    let joins = assert_join_sides_scanned(&sql, session_config).await;
                    assert!(
                        joins.iter().any(|j| j == "SortMergeJoinExec"),
                        "{sql}: {joins:?}"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn test_coalesce_partitions_attaches_remote_scan_directly() {
        let (ctx, plan) = cluster_plan("SELECT count(*) FROM t").await;
        let display = displayable(plan.as_ref()).indent(false).to_string();
        if let Err(e) = check_plan_tree_sanity(&plan, &ctx.state().config_options().optimizer) {
            panic!("{e}\n{display}");
        }
        let mut saw_coalesce_over_remote = false;
        plan.apply(|node| {
            if node.name() == "CoalescePartitionsExec" {
                let child = node.children()[0];
                assert_ne!(
                    child.name(),
                    "RepartitionExec",
                    "redundant RepartitionExec under CoalescePartitionsExec:\n{display}"
                );
                if child.name() == "RemoteScanExec" {
                    saw_coalesce_over_remote = true;
                }
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        assert!(
            saw_coalesce_over_remote,
            "expected CoalescePartitionsExec directly over RemoteScanExec:\n{display}"
        );
    }

    #[tokio::test]
    async fn test_hash_repartition_skips_round_robin_when_nodes_cover_target() {
        // cluster_plan has 3 nodes; target_partitions = 2 means nodes >= target.
        let (ctx, plan) = cluster_plan_with(
            "SELECT event_name, count(*) FROM t GROUP BY event_name",
            SessionConfig::new().with_target_partitions(2),
        )
        .await;
        let display = displayable(plan.as_ref()).indent(false).to_string();
        if let Err(e) = check_plan_tree_sanity(&plan, &ctx.state().config_options().optimizer) {
            panic!("{e}\n{display}");
        }
        let mut saw_hash_over_remote = false;
        plan.apply(|node| {
            if node.name() == "RemoteScanExec" {
                return Ok(TreeNodeRecursion::Jump);
            }
            if let Some(repart) = node.downcast_ref::<RepartitionExec>() {
                assert!(
                    !matches!(repart.partitioning(), Partitioning::RoundRobinBatch(_)),
                    "unexpected RoundRobinBatch RepartitionExec in leader plan:\n{display}"
                );
                if matches!(repart.partitioning(), Partitioning::Hash(_, 2)) {
                    let child = node.children()[0];
                    assert_eq!(
                        child.name(),
                        "RemoteScanExec",
                        "expected Hash RepartitionExec directly over RemoteScanExec:\n{display}"
                    );
                    saw_hash_over_remote = true;
                }
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        assert!(
            saw_hash_over_remote,
            "expected Hash RepartitionExec over RemoteScanExec:\n{display}"
        );
    }
}
