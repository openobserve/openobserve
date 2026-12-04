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

use crate::datafusion::physical_plan::streaming_aggs_exec::exec::StreamingAggsExec;

pub fn try_decode(
    node: cluster_rpc::StreamingAggsExecNode,
    inputs: &[Arc<dyn ExecutionPlan>],
    ctx: &TaskContext,
    proto_converter: &dyn PhysicalProtoConverterExtension,
) -> Result<Arc<dyn ExecutionPlan>> {
    if inputs.len() != 1 {
        return internal_err!("StreamingAggsExec expected 1 input, got {}", inputs.len());
    }
    let Some(aggregate_plan) = node.aggregate_plan else {
        return internal_err!("aggregate_plan is required");
    };
    let extension_codec = super::get_physical_extension_codec();
    let aggregate_plan = aggregate_plan.try_into_physical_plan_with_converter(
        ctx,
        &extension_codec,
        proto_converter,
    )?;
    let Some(aggregate_plan) = aggregate_plan.downcast_ref::<AggregateExec>() else {
        return internal_err!("aggregate_plan is not an AggregateExec");
    };
    let aggregate_plan = Arc::new(aggregate_plan.clone());

    let cached_files = node
        .cached_files
        .iter()
        .map(|v| Arc::new(v.clone()))
        .collect();

    Ok(Arc::new(
        StreamingAggsExec::new(
            node.id.clone(),
            node.start_time,
            node.end_time,
            cached_files,
            inputs[0].clone(),
            node.target_partitions as usize,
            node.is_complete_cache_hit,
            aggregate_plan,
            node.overwrite_cache,
        )
        .with_slice_only(node.slice_only),
    ))
}

pub fn try_encode(
    node: Arc<dyn ExecutionPlan>,
    buf: &mut Vec<u8>,
    proto_converter: &dyn PhysicalProtoConverterExtension,
) -> Result<()> {
    let Some(node) = node.downcast_ref::<StreamingAggsExec>() else {
        return internal_err!("Not supported");
    };

    // serialize execution plan to proto
    let extension_codec = super::get_physical_extension_codec();
    let aggregate_plan = PhysicalPlanNode::try_from_physical_plan_with_converter(
        node.aggregate_plan().clone(),
        &extension_codec,
        proto_converter,
    )?;
    let plan_node = cluster_rpc::StreamingAggsExecNode {
        id: node.id().to_string(),
        start_time: node.start_time(),
        end_time: node.end_time(),
        target_partitions: node.target_partitions() as u64,
        is_complete_cache_hit: node.is_complete_cache_hit(),
        cached_files: node
            .cached_files()
            .iter()
            .map(|v| v.as_ref().to_string())
            .collect(),
        aggregate_plan: Some(aggregate_plan),
        overwrite_cache: node.overwrite_cache(),
        slice_only: node.slice_only(),
    };
    let proto = cluster_rpc::PhysicalPlanNode {
        plan: Some(cluster_rpc::physical_plan_node::Plan::StreamingAggs(
            plan_node,
        )),
    };
    proto.encode(buf).map_err(|e| {
        DataFusionError::Internal(format!(
            "failed to encode StreamingAggsExecNode writer execution plan: {e:?}"
        ))
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::{
            array::{Int32Array, RecordBatch},
            datatypes::{DataType, Field, Schema},
            ipc::writer::FileWriter,
        },
        common::config::ConfigOptions,
        functions_aggregate::count::count_udaf,
        physical_expr::{
            ScalarFunctionExpr,
            aggregate::AggregateExprBuilder,
            expressions::{col, lit},
        },
        physical_plan::{
            aggregates::{AggregateExec, AggregateMode, PhysicalGroupBy},
            collect,
            empty::EmptyExec,
            filter::FilterExec,
        },
        prelude::SessionContext,
    };
    use datafusion_proto::bytes::{
        physical_plan_from_bytes_with_extension_codec, physical_plan_to_bytes_with_extension_codec,
    };

    use super::*;
    use crate::datafusion::udf::fulltext::str_match::STR_MATCH_UDF;

    #[tokio::test]
    async fn test_datafusion_codec() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int32, false)]));

        let grouping_set = PhysicalGroupBy::new(
            vec![(col("a", &schema)?, "a".to_string())],
            vec![],
            vec![vec![false]],
            false,
        );

        let aggregates = vec![Arc::new(
            AggregateExprBuilder::new(count_udaf(), vec![lit(1i32)])
                .schema(Arc::clone(&schema))
                .alias("COUNT(1)")
                .build()?,
        )];

        let agg_plan = AggregateExec::try_new(
            AggregateMode::Partial,
            grouping_set.clone(),
            aggregates.clone(),
            vec![None],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            Arc::clone(&schema),
        )?;
        let start_time = config::utils::time::now_micros();
        let end_time = start_time + 1000;
        let plan: Arc<dyn ExecutionPlan> = Arc::new(
            StreamingAggsExec::new(
                "123".to_string(),
                start_time,
                end_time,
                vec![],
                Arc::new(agg_plan.clone()) as Arc<dyn ExecutionPlan>,
                1,
                false,
                Arc::new(agg_plan),
                false,
            )
            .with_slice_only(true),
        );

        // encode
        let proto = super::super::get_physical_extension_codec();
        let plan_bytes = physical_plan_to_bytes_with_extension_codec(plan.clone(), &proto).unwrap();

        // decode
        let ctx = SessionContext::new();
        let plan2 =
            physical_plan_from_bytes_with_extension_codec(&plan_bytes, &ctx.task_ctx(), &proto)?;
        let plan2 = plan2.downcast_ref::<StreamingAggsExec>().unwrap();
        let plan = plan.downcast_ref::<StreamingAggsExec>().unwrap();

        // check
        assert_eq!(plan.id(), plan2.id());
        assert_eq!(plan.start_time(), plan2.start_time());
        assert_eq!(plan.end_time(), plan2.end_time());
        assert_eq!(plan.target_partitions(), plan2.target_partitions());
        assert_eq!(plan.is_complete_cache_hit(), plan2.is_complete_cache_hit());
        assert_eq!(plan.cached_files(), plan2.cached_files());
        assert!(plan2.slice_only());

        Ok(())
    }

    #[tokio::test]
    async fn test_datafusion_codec_with_filter() -> Result<()> {
        // Create schema with string field for str_match UDF
        let schema = Arc::new(Schema::new(vec![
            Field::new("a", DataType::Int32, false),
            Field::new("message", DataType::Utf8, false),
        ]));

        // Create str_match UDF expression: str_match(message, "test")
        let str_match_expr = Arc::new(ScalarFunctionExpr::try_new(
            STR_MATCH_UDF.clone().into(),
            vec![col("message", &schema)?, lit("test")],
            &schema,
            Arc::new(ConfigOptions::default()),
        )?);

        // Create FilterExec with str_match UDF
        let filter_exec = Arc::new(FilterExec::try_new(
            str_match_expr,
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
        )?);

        // Create grouping set for aggregation
        let grouping_set = PhysicalGroupBy::new(
            vec![(col("a", &schema)?, "a".to_string())],
            vec![],
            vec![vec![false]],
            false,
        );

        // Create aggregates
        let aggregates = vec![Arc::new(
            AggregateExprBuilder::new(count_udaf(), vec![lit(1i32)])
                .schema(Arc::clone(&schema))
                .alias("COUNT(1)")
                .build()?,
        )];

        // Create AggregateExec with FilterExec as input
        let agg_plan = AggregateExec::try_new(
            AggregateMode::Partial,
            grouping_set.clone(),
            aggregates.clone(),
            vec![None],
            filter_exec.clone(),
            Arc::clone(&schema),
        )?;

        let start_time = config::utils::time::now_micros();
        let end_time = start_time + 1000;
        let plan: Arc<dyn ExecutionPlan> = Arc::new(StreamingAggsExec::new(
            "456".to_string(),
            start_time,
            end_time,
            vec![],
            Arc::new(agg_plan.clone()) as Arc<dyn ExecutionPlan>,
            1,
            false,
            Arc::new(agg_plan),
            false,
        ));

        // encode
        let proto = super::super::get_physical_extension_codec();
        let plan_bytes = physical_plan_to_bytes_with_extension_codec(plan.clone(), &proto).unwrap();

        // decode
        let ctx = SessionContext::new();
        // Register UDFs in the context
        ctx.register_udf(STR_MATCH_UDF.clone());
        let plan2 =
            physical_plan_from_bytes_with_extension_codec(&plan_bytes, &ctx.task_ctx(), &proto)?;
        let plan2 = plan2.downcast_ref::<StreamingAggsExec>().unwrap();
        let plan = plan.downcast_ref::<StreamingAggsExec>().unwrap();

        // check
        assert_eq!(plan.id(), plan2.id());
        assert_eq!(plan.start_time(), plan2.start_time());
        assert_eq!(plan.end_time(), plan2.end_time());
        assert_eq!(plan.target_partitions(), plan2.target_partitions());
        assert_eq!(plan.is_complete_cache_hit(), plan2.is_complete_cache_hit());
        assert_eq!(plan.cached_files(), plan2.cached_files());

        // Verify that the aggregate plan contains a FilterExec
        let agg_plan_decoded = plan2.aggregate_plan();
        let agg_exec = agg_plan_decoded.as_ref();
        let input_plan = agg_exec.input();

        // The input should be a FilterExec
        assert!(input_plan.downcast_ref::<FilterExec>().is_some());

        Ok(())
    }

    #[tokio::test]
    async fn test_decode_without_input_is_error() -> Result<()> {
        use datafusion_proto::protobuf::physical_plan_node::PhysicalPlanType;

        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int32, false)]));
        let agg_plan = AggregateExec::try_new(
            AggregateMode::Partial,
            PhysicalGroupBy::new(
                vec![(col("a", &schema)?, "a".to_string())],
                vec![],
                vec![vec![false]],
                false,
            ),
            vec![Arc::new(
                AggregateExprBuilder::new(count_udaf(), vec![lit(1i32)])
                    .schema(Arc::clone(&schema))
                    .alias("COUNT(1)")
                    .build()?,
            )],
            vec![None],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            Arc::clone(&schema),
        )?;
        let plan: Arc<dyn ExecutionPlan> = Arc::new(StreamingAggsExec::new(
            "no_input".to_string(),
            0,
            1000,
            vec![],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            1,
            false,
            Arc::new(agg_plan),
            false,
        ));
        let codec = super::super::get_physical_extension_codec();
        let bytes = physical_plan_to_bytes_with_extension_codec(plan, &codec)?;
        let mut proto = PhysicalPlanNode::decode(bytes.as_ref()).unwrap();
        let Some(PhysicalPlanType::Extension(ext)) = proto.physical_plan_type.as_mut() else {
            panic!("expected an extension node");
        };
        ext.inputs.clear();
        let ctx = SessionContext::new();

        let ret = physical_plan_from_bytes_with_extension_codec(
            &proto.encode_to_vec(),
            &ctx.task_ctx(),
            &codec,
        );

        assert!(ret.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn test_decoded_cached_files_traversal_fails_closed() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int32, false)]));
        let outside = tempfile::tempdir().unwrap();
        let planted = outside.path().join("planted.arrow");
        let batch =
            RecordBatch::try_new(schema.clone(), vec![Arc::new(Int32Array::from(vec![42]))])?;
        let mut writer = FileWriter::try_new(std::fs::File::create(&planted)?, &schema)?;
        writer.write(&batch)?;
        writer.finish()?;
        // the OS only resolves `..` through directories that exist, as they do on a live node
        let cache_root = infra::cache::file_data::disk::get_dir().await;
        std::fs::create_dir_all(format!("{cache_root}aggregations"))?;
        let escaping = format!(
            "aggregations/{}{}",
            "../".repeat(64),
            planted.to_str().unwrap().trim_start_matches('/')
        );

        let agg_plan = AggregateExec::try_new(
            AggregateMode::Partial,
            PhysicalGroupBy::new(
                vec![(col("a", &schema)?, "a".to_string())],
                vec![],
                vec![vec![false]],
                false,
            ),
            vec![Arc::new(
                AggregateExprBuilder::new(count_udaf(), vec![lit(1i32)])
                    .schema(Arc::clone(&schema))
                    .alias("COUNT(1)")
                    .build()?,
            )],
            vec![None],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            Arc::clone(&schema),
        )?;
        let plan: Arc<dyn ExecutionPlan> = Arc::new(StreamingAggsExec::new(
            "traversal".to_string(),
            0,
            1000,
            vec![Arc::new(escaping)],
            Arc::new(EmptyExec::new(Arc::clone(&schema))),
            1,
            true,
            Arc::new(agg_plan),
            false,
        ));
        let codec = super::super::get_physical_extension_codec();
        let bytes = physical_plan_to_bytes_with_extension_codec(plan, &codec)?;
        let ctx = SessionContext::new();
        let decoded =
            physical_plan_from_bytes_with_extension_codec(&bytes, &ctx.task_ctx(), &codec)?;

        let ret = collect(decoded, ctx.task_ctx()).await;

        assert!(
            ret.is_err(),
            "file outside the cache root was read: {:?}",
            ret.map(|b| b.iter().map(|b| b.num_rows()).sum::<usize>())
        );
        Ok(())
    }
}
