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
use infra::file_list::FileId;

use crate::datafusion::{
    physical_optimizer::stream_aggregate::StreamingAggsRule,
    physical_plan::streaming_aggs_exec::state::StreamingAggsSlice,
};

pub enum PhysicalOptimizerContext {
    RemoteScan(RemoteScanContext),
    AggregateTopk,
    StreamingAggregation(Option<StreamingAggsSlice>),
}

pub struct RemoteScanContext {
    pub nodes: Vec<Arc<dyn NodeInfo>>,
    pub partitioned_file_lists: HashMap<TableReference, Vec<Vec<FileId>>>,
    pub context: opentelemetry::Context,
    pub is_leader: bool,
}

pub fn generate_streaming_agg_rules(
    slice: StreamingAggsSlice,
) -> Arc<dyn PhysicalOptimizerRule + Send + Sync> {
    Arc::new(StreamingAggsRule::new(slice)) as _
}

#[cfg(test)]
mod tests {
    use super::*;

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
