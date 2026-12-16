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

use config::meta::cluster::NodeInfo;
use datafusion::{common::TableReference, physical_optimizer::PhysicalOptimizerRule};
use hashbrown::HashMap;

use crate::datafusion::{
    physical_optimizer::stream_aggregate::StreamingAggsRule,
    physical_plan::streaming_aggs_exec::state::StreamingAggsSlice, request::Request,
};

pub enum PhysicalOptimizerContext {
    RemoteScan(RemoteScanContext),
    AggregateTopk,
    StreamingAggregation(Option<StreamingAggregationContext>),
}

pub struct RemoteScanContext {
    pub nodes: Vec<Arc<dyn NodeInfo>>,
    pub partitioned_file_lists: HashMap<TableReference, Vec<Vec<i64>>>,
    pub context: opentelemetry::Context,
    pub is_leader: bool,
}

#[derive(Debug)]
pub struct StreamingAggregationContext {
    pub slice: StreamingAggsSlice,
    pub start_time: i64,
    pub end_time: i64,
    pub overwrite_cache: bool,
}

impl StreamingAggregationContext {
    pub fn enabled(request: &Request) -> bool {
        request.streaming_aggs.is_some()
    }

    pub fn new(request: &Request) -> Option<Self> {
        let slice = request.streaming_aggs.clone()?;
        let (start_time, end_time) = request.time_range.unwrap_or_default();
        Some(Self {
            slice,
            start_time,
            end_time,
            overwrite_cache: request.overwrite_cache,
        })
    }
}

pub fn generate_streaming_agg_rules(
    context: StreamingAggregationContext,
) -> Arc<dyn PhysicalOptimizerRule + Send + Sync> {
    Arc::new(StreamingAggsRule::new(context)) as _
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_streaming_aggregation_context_new_returns_none() {
        assert!(StreamingAggregationContext::new(&Request::default()).is_none());
    }

    #[test]
    fn test_physical_optimizer_context_aggregate_topk_variant() {
        let ctx = PhysicalOptimizerContext::AggregateTopk;
        assert!(matches!(ctx, PhysicalOptimizerContext::AggregateTopk));
    }

    #[test]
    fn test_physical_optimizer_context_streaming_aggregation_none() {
        let ctx = PhysicalOptimizerContext::StreamingAggregation(None);
        assert!(matches!(
            ctx,
            PhysicalOptimizerContext::StreamingAggregation(None)
        ));
    }
}
