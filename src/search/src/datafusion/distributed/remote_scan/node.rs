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

use config::meta::{cluster::NodeInfo, sql::TableReferenceExt};
use datafusion::common::TableReference;
use hashbrown::HashMap;
use infra::file_list::FileId;
use proto::cluster_rpc::{IndexInfo, KvItem, QueryIdentifier, SearchInfo, SuperClusterInfo};

use crate::datafusion::request::{FlightSearchRequest, PartitionRequest};

#[derive(Debug, Clone)]
pub struct RemoteScanNodes {
    pub req: PartitionRequest,
    pub nodes: Vec<Arc<dyn NodeInfo>>,
    pub file_id_lists: HashMap<TableReference, Vec<Vec<FileId>>>,
    pub equal_keys: HashMap<TableReference, Vec<KvItem>>,
    pub is_leader: bool, // for super cluster
    pub opentelemetry_context: opentelemetry::Context,
}

impl RemoteScanNodes {
    pub fn new(
        req: PartitionRequest,
        nodes: Vec<Arc<dyn NodeInfo>>,
        file_id_lists: HashMap<TableReference, Vec<Vec<FileId>>>,
        equal_keys: HashMap<TableReference, Vec<KvItem>>,
        is_leader: bool,
        opentelemetry_context: opentelemetry::Context,
    ) -> Self {
        Self {
            req,
            nodes,
            file_id_lists,
            equal_keys,
            is_leader,
            opentelemetry_context,
        }
    }

    pub fn get_remote_node(&self, table_name: &TableReference) -> RemoteScanNode {
        let query_identifier = QueryIdentifier {
            trace_id: self.req.trace_id.clone(),
            org_id: self.req.org_id.clone(),
            stream_type: table_name.get_stream_type(self.req.stream_type).to_string(),
            partition: 0,           // set in FlightSearchRequest
            job_id: "".to_string(), // set in FlightSearchRequest
            enrich_mode: false,     // set in RemoteScanExec
        };

        let search_infos = SearchInfos {
            plan: vec![], // set in RemoteScanNode
            file_id_list: self
                .file_id_lists
                .get(table_name)
                .cloned()
                .unwrap_or_default()
                .into(),
            // never widen this to a histogram bucket boundary: the scan window must
            // equal the requested range or bucket sums exceed count(*) (#13946)
            start_time: self.req.time_range.as_ref().map(|x| x.0).unwrap_or(0),
            end_time: self.req.time_range.as_ref().map(|x| x.1).unwrap_or(0),
            timeout: self.req.timeout as u64,
            use_cache: self.req.use_cache,
            histogram_interval: self.req.histogram_interval,
            is_analyze: false, // set in distribute Analyze
            clear_cache: self.req.overwrite_cache,
        };

        let index_info = IndexInfo {
            equal_keys: self.equal_keys.get(table_name).unwrap_or(&vec![]).clone(),
            index_optimize_mode: None, // set in LeaderIndexOptimizerule
            use_index: self.req.use_index,
        };

        let super_cluster_info = SuperClusterInfo {
            is_super_cluster: self.is_leader,
            user_id: self.req.user_id.clone(),
            work_group: self.req.work_group.clone(),
            search_event_type: self.req.search_event_type.clone(),
            local_mode: self.req.local_mode,
        };

        RemoteScanNode {
            nodes: self.nodes.clone(),
            opentelemetry_context: self.opentelemetry_context.clone(),
            query_identifier,
            search_infos,
            index_info,
            super_cluster_info,
            raw_streams: self.req.raw_streams.to_vec(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RemoteScanNode {
    pub nodes: Vec<Arc<dyn NodeInfo>>,
    pub opentelemetry_context: opentelemetry::Context,
    pub query_identifier: QueryIdentifier,
    pub search_infos: SearchInfos,
    pub index_info: IndexInfo,
    pub super_cluster_info: SuperClusterInfo,
    pub raw_streams: Vec<String>,
}

impl RemoteScanNode {
    pub fn get_flight_search_request(&self, partition: usize) -> FlightSearchRequest {
        FlightSearchRequest {
            query_identifier: self.query_identifier.clone(),
            search_info: self.search_infos.get_search_info(partition), // add is_querier
            index_info: self.index_info.clone(),
            super_cluster_info: self.super_cluster_info.clone(),
            raw_streams: self.raw_streams.clone(),
        }
    }

    pub fn is_file_list_empty(&self, partition: usize) -> bool {
        self.search_infos.files(partition).is_empty()
    }

    // used in RemoteScanExec
    // need to set plan before send to follow
    pub fn set_plan(&mut self, plan: Vec<u8>) {
        self.search_infos.plan = plan;
    }

    // need to set to true when from super cluster leader to super cluster follower
    // otherwise set to false
    // used in super cluster follower.rs
    #[cfg(feature = "enterprise")]
    pub fn set_is_super_cluster(&mut self, is_leader: bool) {
        self.super_cluster_info.is_super_cluster = is_leader;
    }

    #[cfg(feature = "enterprise")]
    pub fn from_flight_search_request(
        request: &FlightSearchRequest,
        search_infos: SearchInfos,
        nodes: Vec<Arc<dyn NodeInfo>>,
        opentelemetry_context: opentelemetry::Context,
    ) -> Self {
        Self {
            nodes,
            opentelemetry_context,
            query_identifier: request.query_identifier.clone(),
            search_infos,
            index_info: request.index_info.clone(),
            super_cluster_info: request.super_cluster_info.clone(),
            raw_streams: request.raw_streams.clone(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct SearchInfos {
    pub plan: Vec<u8>,
    // shared, every remote partition clones this struct
    pub file_id_list: Arc<Vec<Vec<FileId>>>,
    pub start_time: i64,
    pub end_time: i64,
    pub timeout: u64,
    pub use_cache: bool,
    pub histogram_interval: i64,
    pub is_analyze: bool,
    pub clear_cache: bool,
}

impl SearchInfos {
    pub fn get_search_info(&self, partition: usize) -> SearchInfo {
        let files = self.files(partition);
        SearchInfo {
            plan: self.plan.clone(),
            file_id_list: files.iter().map(|f| f.id).collect(),
            file_day_list: files.iter().map(|f| f.day).collect(),
            start_time: self.start_time,
            end_time: self.end_time,
            timeout: self.timeout as i64,
            use_cache: self.use_cache,
            histogram_interval: self.histogram_interval,
            is_analyze: self.is_analyze,
            clear_cache: self.clear_cache,
        }
    }

    fn files(&self, partition: usize) -> &[FileId] {
        if self.file_id_list.is_empty() {
            return &[];
        }
        &self.file_id_list[partition]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(id: i64, day: i32) -> FileId {
        FileId {
            id,
            day,
            ..Default::default()
        }
    }

    #[test]
    fn test_is_file_list_empty_when_search_infos_empty() {
        let node = RemoteScanNode::default();
        assert!(node.is_file_list_empty(0));
    }

    #[test]
    fn test_is_file_list_empty_false_when_partition_has_files() {
        let mut node = RemoteScanNode::default();
        node.search_infos.file_id_list = vec![vec![file(1, 0)]].into();
        assert!(!node.is_file_list_empty(0));
    }

    #[test]
    fn test_is_file_list_empty_partition_with_empty_list() {
        let mut node = RemoteScanNode::default();
        node.search_infos.file_id_list = vec![vec![file(1, 0)], vec![]].into();
        assert!(!node.is_file_list_empty(0));
        assert!(node.is_file_list_empty(1));
    }

    #[test]
    fn test_get_remote_node_keeps_raw_start_time_for_histogram() {
        // the scan window must match the requested range exactly; widening it
        // to a bucket boundary makes bucket sums exceed count(*) (#13946)
        let req = PartitionRequest {
            time_range: Some((1_700_000_017_000_000, 1_700_000_900_000_000)),
            histogram_interval: 30,
            ..Default::default()
        };
        let nodes = RemoteScanNodes::new(
            req,
            vec![],
            HashMap::new(),
            HashMap::new(),
            false,
            opentelemetry::Context::new(),
        );
        let info = nodes.get_remote_node(&TableReference::from("logs"));
        assert_eq!(info.search_infos.start_time, 1_700_000_017_000_000);
        assert_eq!(info.search_infos.end_time, 1_700_000_900_000_000);
    }

    #[test]
    fn test_get_remote_node_carries_use_index() {
        for use_index in [true, false] {
            let req = PartitionRequest {
                use_index,
                ..Default::default()
            };
            let nodes = RemoteScanNodes::new(
                req,
                vec![],
                HashMap::new(),
                HashMap::new(),
                false,
                opentelemetry::Context::new(),
            );
            let info = nodes.get_remote_node(&TableReference::from("logs"));
            assert_eq!(info.index_info.use_index, use_index);
            let flight = PartitionRequest::from(info.get_flight_search_request(0));
            assert_eq!(flight.use_index, use_index);
        }
    }

    #[test]
    fn test_search_infos_get_search_info_empty_file_list() {
        let infos = SearchInfos {
            file_id_list: Default::default(),
            start_time: 100,
            end_time: 200,
            ..Default::default()
        };
        let info = infos.get_search_info(0);
        assert!(info.file_id_list.is_empty());
        assert_eq!(info.start_time, 100);
        assert_eq!(info.end_time, 200);
    }

    #[test]
    fn test_remote_scan_node_set_plan() {
        let mut node = RemoteScanNode::default();
        assert!(node.search_infos.plan.is_empty());
        node.set_plan(vec![1, 2, 3]);
        assert_eq!(node.search_infos.plan, vec![1u8, 2, 3]);
    }

    #[test]
    fn test_get_flight_search_request_uses_query_identifier() {
        let mut node = RemoteScanNode::default();
        node.query_identifier.trace_id = "trace-abc".to_string();
        node.search_infos.start_time = 100;
        node.search_infos.end_time = 200;
        let req = node.get_flight_search_request(0);
        assert_eq!(req.query_identifier.trace_id, "trace-abc");
    }

    #[test]
    fn test_get_flight_search_request_search_info_times() {
        let mut node = RemoteScanNode::default();
        node.search_infos.start_time = 500;
        node.search_infos.end_time = 1000;
        let req = node.get_flight_search_request(0);
        assert_eq!(req.search_info.start_time, 500);
        assert_eq!(req.search_info.end_time, 1000);
    }

    #[test]
    fn test_search_infos_get_search_info_with_files() {
        let infos = SearchInfos {
            plan: vec![1, 2, 3],
            file_id_list: vec![vec![], vec![file(10, 20454), file(20, 0), file(30, 20453)]].into(),
            start_time: 1000,
            end_time: 2000,
            timeout: 30,
            use_cache: true,
            histogram_interval: 60,
            is_analyze: false,
            ..Default::default()
        };
        let info = infos.get_search_info(1);
        assert_eq!(info.plan, vec![1u8, 2, 3]);
        assert_eq!(info.file_id_list, vec![10i64, 20, 30]);
        assert_eq!(info.file_day_list, vec![20454, 0, 20453]);
        assert_eq!(info.start_time, 1000);
        assert_eq!(info.end_time, 2000);
        assert_eq!(info.timeout, 30);
        assert!(info.use_cache);
        assert_eq!(info.histogram_interval, 60);
    }

    #[test]
    fn raw_streams_reach_every_follower_request() {
        let mut req = PartitionRequest::default();
        req.raw_streams
            .insert(config::meta::stream::StreamType::Logs, "app");
        let nodes = RemoteScanNodes::new(
            req,
            vec![],
            HashMap::new(),
            HashMap::new(),
            false,
            opentelemetry::Context::new(),
        );
        let node = nodes.get_remote_node(&TableReference::from("app"));
        assert_eq!(node.get_flight_search_request(0).raw_streams, ["logs/app"]);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_follower_region_leader_passes_raw_streams_on_unchanged() {
        let mut node = RemoteScanNode {
            raw_streams: vec!["logs/app".to_string()],
            ..Default::default()
        };
        node.search_infos.file_id_list = vec![vec![]].into();
        let request = node.get_flight_search_request(0);
        let region = RemoteScanNode::from_flight_search_request(
            &request,
            SearchInfos::default(),
            vec![],
            opentelemetry::Context::new(),
        );
        assert_eq!(
            region.get_flight_search_request(0).raw_streams,
            ["logs/app"]
        );
    }
}
