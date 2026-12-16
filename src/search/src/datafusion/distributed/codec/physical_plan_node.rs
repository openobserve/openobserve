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
    physical_plan::ExecutionPlan,
};
use datafusion_proto::physical_plan::{PhysicalExtensionCodec, PhysicalProtoConverterExtension};
use prost::Message;
use proto::cluster_rpc;

use crate::datafusion::physical_plan::{
    aggregate_topk_exec::AggregateTopkExec,
    broadcast_join::tmp_exec::TmpExec,
    deduplication_exec::DeduplicationExec,
    empty_exec::NewEmptyExec,
    enrichment_exec::EnrichmentExec,
    streaming_aggs_exec::{exec::StreamingAggsExec, merge::state_merge_exec::StateMergeExec},
};

/// A PhysicalExtensionCodec that can serialize and deserialize ChildExec
#[derive(Debug)]
pub struct PhysicalPlanNodePhysicalExtensionCodec {}

impl PhysicalExtensionCodec for PhysicalPlanNodePhysicalExtensionCodec {
    fn try_decode(
        &self,
        buf: &[u8],
        inputs: &[Arc<dyn ExecutionPlan>],
        ctx: &TaskContext,
        proto_converter: &dyn PhysicalProtoConverterExtension,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let proto = cluster_rpc::PhysicalPlanNode::decode(buf).map_err(|e| {
            DataFusionError::Internal(format!(
                "failed to decode PhysicalPlanNode writer execution plan: {e:?}"
            ))
        })?;
        match proto.plan {
            Some(cluster_rpc::physical_plan_node::Plan::EmptyExec(node)) => {
                super::empty_exec::try_decode(node, inputs, ctx)
            }
            Some(cluster_rpc::physical_plan_node::Plan::DeduplicationExec(node)) => {
                super::deduplication_exec::try_decode(node, inputs, ctx)
            }
            Some(cluster_rpc::physical_plan_node::Plan::AggregateTopk(node)) => {
                super::aggregate_topk_exec::try_decode(node, inputs, ctx)
            }
            Some(cluster_rpc::physical_plan_node::Plan::StreamingAggs(node)) => {
                super::streaming_aggs_exec::try_decode(node, inputs, ctx, proto_converter)
            }
            Some(cluster_rpc::physical_plan_node::Plan::StateMerge(node)) => {
                super::state_merge_exec::try_decode(node, inputs, ctx, proto_converter)
            }
            Some(cluster_rpc::physical_plan_node::Plan::TmpExec(node)) => {
                super::tmp_exec::try_decode(node, inputs, ctx)
            }
            Some(cluster_rpc::physical_plan_node::Plan::EnrichmentExec(node)) => {
                super::enrichment_exec::try_decode(node, inputs, ctx)
            }
            None => {
                internal_err!("PhysicalPlanNode is required")
            }
        }
    }

    fn try_encode(
        &self,
        node: Arc<dyn ExecutionPlan>,
        buf: &mut Vec<u8>,
        proto_converter: &dyn PhysicalProtoConverterExtension,
    ) -> Result<()> {
        if node.downcast_ref::<NewEmptyExec>().is_some() {
            super::empty_exec::try_encode(node, buf)
        } else if node.downcast_ref::<DeduplicationExec>().is_some() {
            super::deduplication_exec::try_encode(node, buf)
        } else if node.downcast_ref::<AggregateTopkExec>().is_some() {
            super::aggregate_topk_exec::try_encode(node, buf)
        } else if node.downcast_ref::<StreamingAggsExec>().is_some() {
            super::streaming_aggs_exec::try_encode(node, buf, proto_converter)
        } else if node.downcast_ref::<StateMergeExec>().is_some() {
            super::state_merge_exec::try_encode(node, buf, proto_converter)
        } else if node.downcast_ref::<TmpExec>().is_some() {
            super::tmp_exec::try_encode(node, buf)
        } else if node.downcast_ref::<EnrichmentExec>().is_some() {
            super::enrichment_exec::try_encode(node, buf)
        } else {
            internal_err!("Not supported")
        }
    }
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::datatypes::{DataType, Field, Schema},
        logical_expr::JoinType,
        physical_expr::expressions::Column,
        physical_plan::{
            empty::EmptyExec,
            joins::{HashJoinExecBuilder, NestedLoopJoinExec},
        },
        prelude::SessionContext,
    };
    use datafusion_proto::bytes::{
        physical_plan_from_bytes_with_extension_codec, physical_plan_to_bytes_with_extension_codec,
    };

    use super::*;
    use crate::datafusion::sort_order::FileSortOrder;

    #[test]
    fn join_projection_presence_survives_roundtrip() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int32, false)]));
        let input: Arc<dyn ExecutionPlan> = Arc::new(EmptyExec::new(schema));
        let ctx = SessionContext::new();
        let codec = super::super::get_physical_extension_codec();
        // COUNT(*) needs an empty projection to remain distinct from an absent projection.
        for projection in [None, Some(vec![]), Some(vec![0])] {
            let hash_join = HashJoinExecBuilder::new(
                input.clone(),
                input.clone(),
                vec![(Arc::new(Column::new("a", 0)), Arc::new(Column::new("a", 0)))],
                JoinType::Inner,
            )
            .with_projection(projection.clone())
            .build()?;
            let nested_loop = NestedLoopJoinExec::try_new(
                input.clone(),
                input.clone(),
                None,
                &JoinType::Inner,
                projection,
            )?;
            for plan in [
                Arc::new(hash_join) as Arc<dyn ExecutionPlan>,
                Arc::new(nested_loop),
            ] {
                let bytes = physical_plan_to_bytes_with_extension_codec(plan.clone(), &codec)?;
                let decoded =
                    physical_plan_from_bytes_with_extension_codec(&bytes, &ctx.task_ctx(), &codec)?;
                assert_eq!(decoded.schema(), plan.schema());
                assert_eq!(decoded.name(), plan.name());
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn test_datafusion_codec() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int32, false)]));
        let plan: Arc<dyn ExecutionPlan> = Arc::new(NewEmptyExec::new(
            "test",
            Arc::clone(&schema),
            Some(&[0]),
            &[],
            Some(10),
            FileSortOrder::None,
            Arc::clone(&schema),
        ));

        // encode
        let proto = super::super::get_physical_extension_codec();
        let plan_bytes = physical_plan_to_bytes_with_extension_codec(plan.clone(), &proto).unwrap();

        // decode
        let ctx = SessionContext::new();
        let plan2 =
            physical_plan_from_bytes_with_extension_codec(&plan_bytes, &ctx.task_ctx(), &proto)?;
        let plan2 = plan2.downcast_ref::<NewEmptyExec>().unwrap();
        let plan = plan.downcast_ref::<NewEmptyExec>().unwrap();

        // check
        assert_eq!(plan.name(), plan2.name());
        assert_eq!(plan.schema(), plan2.schema());
        assert_eq!(plan.projection(), plan2.projection());
        assert_eq!(plan.filters(), plan2.filters());
        assert_eq!(plan.limit(), plan2.limit());
        assert_eq!(plan.full_schema(), plan2.full_schema());

        Ok(())
    }
}
