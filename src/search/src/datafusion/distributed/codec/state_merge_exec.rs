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
    common::{Result, internal_err},
    error::DataFusionError,
    execution::TaskContext,
    physical_plan::{ExecutionPlan, aggregates::AggregateExec},
};
use datafusion_proto::{
    physical_plan::{PhysicalPlanNodeExt, PhysicalProtoConverterExtension},
    protobuf::PhysicalPlanNode,
};
use prost::Message;
use proto::cluster_rpc;

use crate::datafusion::physical_plan::streaming_aggs_exec::merge::state_merge_exec::StateMergeExec;

pub fn try_decode(
    node: cluster_rpc::StateMergeExecNode,
    inputs: &[Arc<dyn ExecutionPlan>],
    ctx: &TaskContext,
    proto_converter: &dyn PhysicalProtoConverterExtension,
) -> Result<Arc<dyn ExecutionPlan>> {
    let [input] = inputs else {
        return internal_err!("StateMergeExec expected 1 input, got {}", inputs.len());
    };
    let Some(aggregate_plan) = node.aggregate_plan else {
        return internal_err!("aggregate_plan is required");
    };
    let extension_codec = super::get_physical_extension_codec();
    let aggregate_plan = aggregate_plan.try_into_physical_plan_with_converter(
        ctx,
        &extension_codec,
        proto_converter,
    )?;
    let Some(aggregate) = aggregate_plan.downcast_ref::<AggregateExec>() else {
        return internal_err!("aggregate_plan is not an AggregateExec");
    };
    Ok(Arc::new(StateMergeExec::new(
        Arc::clone(input),
        Arc::new(aggregate.clone()),
    )))
}

pub fn try_encode(
    node: Arc<dyn ExecutionPlan>,
    buf: &mut Vec<u8>,
    proto_converter: &dyn PhysicalProtoConverterExtension,
) -> Result<()> {
    let Some(node) = node.downcast_ref::<StateMergeExec>() else {
        return internal_err!("Not supported");
    };
    let extension_codec = super::get_physical_extension_codec();
    let aggregate_plan = PhysicalPlanNode::try_from_physical_plan_with_converter(
        node.aggregate().clone(),
        &extension_codec,
        proto_converter,
    )?;
    let proto = cluster_rpc::PhysicalPlanNode {
        plan: Some(cluster_rpc::physical_plan_node::Plan::StateMerge(
            cluster_rpc::StateMergeExecNode {
                aggregate_plan: Some(aggregate_plan),
            },
        )),
    };
    proto.encode(buf).map_err(|e| {
        DataFusionError::Internal(format!("failed to encode StateMergeExecNode: {e:?}"))
    })
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::datatypes::{DataType, Field, Schema},
        functions_aggregate::count::count_udaf,
        physical_expr::{aggregate::AggregateExprBuilder, expressions::col},
        physical_plan::{
            aggregates::{AggregateMode, PhysicalGroupBy},
            displayable,
            empty::EmptyExec,
        },
        prelude::SessionContext,
    };
    use datafusion_proto::bytes::{
        physical_plan_from_bytes_with_extension_codec, physical_plan_to_bytes_with_extension_codec,
    };

    use super::*;
    use crate::datafusion::physical_plan::streaming_aggs_exec::merge::state_merge_exec::merge_states;

    #[test]
    fn test_state_merge_exec_round_trips() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int32, false)]));
        let group_by = PhysicalGroupBy::new_single(vec![(col("a", &schema)?, "a".to_string())]);
        let count = Arc::new(
            AggregateExprBuilder::new(count_udaf(), vec![col("a", &schema)?])
                .schema(Arc::clone(&schema))
                .alias("count(a)")
                .build()?,
        );
        let partial = Arc::new(AggregateExec::try_new(
            AggregateMode::Partial,
            group_by.clone(),
            vec![Arc::clone(&count)],
            vec![None],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            Arc::clone(&schema),
        )?);
        let final_agg = Arc::new(AggregateExec::try_new(
            AggregateMode::Final,
            group_by.as_final(),
            vec![count],
            vec![None],
            Arc::clone(&partial) as _,
            partial.schema(),
        )?);
        let plan = merge_states(partial, final_agg, 3)?;

        let codec = super::super::get_physical_extension_codec();
        let bytes = physical_plan_to_bytes_with_extension_codec(Arc::clone(&plan), &codec)?;
        let decoded = physical_plan_from_bytes_with_extension_codec(
            &bytes,
            &SessionContext::new().task_ctx(),
            &codec,
        )?;

        assert_eq!(
            displayable(decoded.as_ref()).indent(true).to_string(),
            displayable(plan.as_ref()).indent(true).to_string()
        );
        let decoded = decoded.downcast_ref::<StateMergeExec>().unwrap();
        assert_eq!(decoded.aggregate().mode(), &AggregateMode::Final);
        Ok(())
    }
}
