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

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::alerts::incident_links::IncidentOverlay;

/// The rollup's bookkeeping gauge: written by the product, read only by the service graph.
pub const PROCESSED_TIMESTAMP_STREAM: &str = "traces_service_graph_processed_timestamp";

/// Graph format for frontend visualization
#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct ServiceGraphData {
    pub nodes: Vec<ServiceNode>,
    pub edges: Vec<ServiceEdge>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<TopologyMeta>,
    /// Only with `incidents=true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incidents: Option<IncidentOverlay>,
}

/// Node in service graph
#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema)]
pub struct ServiceNode {
    pub id: String,
    pub label: String,
    pub requests: u64,
    pub errors: u64,
    pub error_rate: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_name: Option<String>,
    /// Inferred-service category ("database"/"queue"/"rpc"/"external") when this
    /// node is an uninstrumented dependency; `None` for instrumented services.
    /// The UI renders inferred nodes with a dotted style + type icon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_type: Option<String>,
    /// `service|database|queue|rpc|external|agent|tool|model`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p50_server_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p95_server_ns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p99_server_ns: Option<u64>,
    /// Org-scope `requests_server - instrumented inbound`; signed, service nodes only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unattributed_inbound: Option<i64>,
    /// Agent nodes only: upper bound on the distinct instances seen in the range.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instances: Option<u64>,
    #[serde(flatten)]
    pub memory: ItemMemory,
}

/// What the fourteen-day read adds to a node or edge; all omitted unless `remembered=true`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ItemMemory {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<GraphState>,
    /// Missing from the live result; comes only from the fourteen-day read.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub remembered: bool,
    /// Microseconds; end of the last 5-minute slice that carried calls.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected: Option<Expected>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum GraphState {
    Silent,
    Idle,
}

/// The silence window and the calls expected in it.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Expected {
    pub window_minutes: u32,
    pub calls: f64,
}

/// How the remembered read ended; set only when it was asked for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RememberedStatus {
    Ok,
    SkippedLarge,
    Truncated,
    Failed,
}

/// The v4 job's progress and unresolved counts behind a topology response.
#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema, PartialEq)]
pub struct TopologyMeta {
    /// Always "v4"; kept so the response shape does not change.
    pub source: String,
    /// Seconds; max over the org's trace streams.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub processed_up_to: Option<i64>,
    pub unresolved: UnresolvedCounts,
    /// Non-essential queries that failed and were read as empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub degraded: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remembered: Option<RememberedStatus>,
    /// Trace streams with no recent calls while expected to carry some.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub quiet_streams: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema, PartialEq)]
pub struct UnresolvedCounts {
    pub no_peer: u64,
    pub ip_only: u64,
    pub ambiguous: u64,
    pub cardinality: u64,
}

/// Edge in service graph
#[derive(Clone, Debug, Default, Serialize, Deserialize, ToSchema)]
#[serde(into = "ServiceEdgeWire")]
pub struct ServiceEdge {
    /// Source service; None for entry-point services
    pub from: Option<String>,
    pub to: String,
    pub total_requests: u64,
    pub failed_requests: u64,
    pub error_rate: f64,
    /// Omitted on the wire for an edge that only the fourteen-day read holds.
    #[serde(default)]
    pub p50_latency_ns: u64,
    #[serde(default)]
    pub p95_latency_ns: u64,
    #[serde(default)]
    pub p99_latency_ns: u64,
    /// Baseline Pxx from the previous time slot (same duration, one slot older).
    /// None when this edge had no data in the previous slot.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub baseline_p50_latency_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub baseline_p95_latency_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub baseline_p99_latency_ns: Option<u64>,
    /// Inferred-dependency category ("database"/"queue"/"rpc"/"external") when the
    /// target (`to`) is an uninstrumented dependency; `None` for instrumented
    /// service-to-service edges. Presence signals the UI to draw a dotted edge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_type: Option<String>,
    #[serde(flatten)]
    pub memory: ItemMemory,
}

#[derive(Serialize)]
struct ServiceEdgeWire {
    from: Option<String>,
    to: String,
    total_requests: u64,
    failed_requests: u64,
    error_rate: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    p50_latency_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    p95_latency_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    p99_latency_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    baseline_p50_latency_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    baseline_p95_latency_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    baseline_p99_latency_ns: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    connection_type: Option<String>,
    #[serde(flatten)]
    memory: ItemMemory,
}

impl From<ServiceEdge> for ServiceEdgeWire {
    fn from(edge: ServiceEdge) -> Self {
        let remembered = edge.memory.remembered;
        let live = |latency: u64| (!remembered).then_some(latency);
        Self {
            from: edge.from,
            to: edge.to,
            total_requests: edge.total_requests,
            failed_requests: edge.failed_requests,
            error_rate: edge.error_rate,
            p50_latency_ns: live(edge.p50_latency_ns),
            p95_latency_ns: live(edge.p95_latency_ns),
            p99_latency_ns: live(edge.p99_latency_ns),
            baseline_p50_latency_ns: edge.baseline_p50_latency_ns,
            baseline_p95_latency_ns: edge.baseline_p95_latency_ns,
            baseline_p99_latency_ns: edge.baseline_p99_latency_ns,
            connection_type: edge.connection_type,
            memory: edge.memory,
        }
    }
}

/// One edge identity of the v4 metrics, summed over `trace_stream` and `agent_env`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MetricEdge {
    pub client: String,
    /// "" | user | queue | agent
    pub client_type: String,
    pub server: String,
    /// "" | database | queue | rpc | external | agent | tool | model
    pub connection_type: String,
    pub requests: f64,
    pub errors: f64,
    pub p50_ns: Option<u64>,
    pub p95_ns: Option<u64>,
    pub p99_ns: Option<u64>,
    /// trace_stream -> requests, sorted by stream.
    pub streams: Vec<(String, f64)>,
}

impl MetricEdge {
    pub fn identity(&self) -> EdgeIdentity {
        (
            self.client.clone(),
            self.client_type.clone(),
            self.server.clone(),
            self.connection_type.clone(),
        )
    }
}

/// One server of the server-side node histogram (services only), summed over `trace_stream`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MetricNode {
    pub server: String,
    pub requests_server: f64,
    /// `None` when the error-count query failed, so readers fall back instead of showing 0 errors.
    pub errors_server: Option<f64>,
    pub p50_ns: Option<u64>,
    pub p95_ns: Option<u64>,
    pub p99_ns: Option<u64>,
    /// trace_stream -> requests_server, sorted by stream.
    pub streams: Vec<(String, f64)>,
}

/// (client, client_type, server, connection_type)
pub type EdgeIdentity = (String, String, String, String);

#[derive(Clone, Debug, Default, PartialEq)]
pub struct TopologyInput {
    pub edges: Vec<MetricEdge>,
    pub nodes: Vec<MetricNode>,
    /// Previous same-length range, client side: identity -> (p50, p95, p99) ns.
    pub baselines: HashMap<EdgeIdentity, (u64, u64, u64)>,
    /// Org scope, never filtered by trace_stream: server -> sum of instrumented inbound requests.
    pub org_inbound: HashMap<String, f64>,
    /// Org scope: server -> requests_server.
    pub org_requests_server: HashMap<String, f64>,
    /// Agent name -> sum of `max_over_time(agent_instances)` over its series.
    pub instances: HashMap<String, f64>,
    /// False under an `agent_env` filter, where service-only nodes do not belong to the graph.
    pub node_only_services: bool,
}

/// One time-series data point in an edge latency trend
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EdgeTrendDataPoint {
    pub timestamp: i64,
    pub p50_latency_ns: u64,
    pub p95_latency_ns: u64,
    pub p99_latency_ns: u64,
    pub total_requests: u64,
    pub failed_requests: u64,
}

/// Response for the edge latency history endpoint.
#[derive(Clone, Debug, Serialize, Deserialize, ToSchema)]
pub struct EdgeTrendResponse {
    pub data_points: Vec<EdgeTrendDataPoint>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_service_edge_baseline_none_fields_omitted_from_json() {
        let edge = ServiceEdge {
            from: Some("svc_a".to_string()),
            to: "svc_b".to_string(),
            total_requests: 10,
            failed_requests: 1,
            error_rate: 10.0,
            p50_latency_ns: 100,
            p95_latency_ns: 500,
            p99_latency_ns: 900,
            baseline_p50_latency_ns: None,
            baseline_p95_latency_ns: None,
            baseline_p99_latency_ns: None,
            connection_type: None,
            ..Default::default()
        };
        let val = serde_json::to_value(&edge).unwrap();
        // skip_serializing_if = "Option::is_none" → absent from JSON when None
        assert!(val.get("baseline_p50_latency_ns").is_none());
        assert!(val.get("baseline_p95_latency_ns").is_none());
        assert!(val.get("baseline_p99_latency_ns").is_none());
        assert_eq!(val["from"], "svc_a");
    }

    #[test]
    fn test_service_edge_baseline_some_fields_present_in_json() {
        let edge = ServiceEdge {
            from: None,
            to: "svc_b".to_string(),
            total_requests: 5,
            failed_requests: 0,
            error_rate: 0.0,
            p50_latency_ns: 50,
            p95_latency_ns: 200,
            p99_latency_ns: 400,
            baseline_p50_latency_ns: Some(40),
            baseline_p95_latency_ns: Some(180),
            baseline_p99_latency_ns: Some(350),
            connection_type: None,
            ..Default::default()
        };
        let val = serde_json::to_value(&edge).unwrap();
        assert_eq!(val["baseline_p50_latency_ns"], 40_u64);
        assert_eq!(val["baseline_p95_latency_ns"], 180_u64);
        assert_eq!(val["baseline_p99_latency_ns"], 350_u64);
        // from = None → serialized as null
        assert!(val["from"].is_null());
    }

    #[test]
    fn test_service_node_stream_name_none_omitted() {
        let node = ServiceNode {
            id: "svc".to_string(),
            label: "Service".to_string(),
            requests: 100,
            errors: 2,
            error_rate: 2.0,
            stream_name: None,
            service_type: None,
            ..Default::default()
        };
        let val = serde_json::to_value(&node).unwrap();
        // skip_serializing_if = "Option::is_none" → absent when None
        assert!(val.get("stream_name").is_none());
    }

    #[test]
    fn test_service_node_stream_name_some_present() {
        let node = ServiceNode {
            id: "svc".to_string(),
            label: "Service".to_string(),
            requests: 100,
            errors: 2,
            error_rate: 2.0,
            stream_name: Some("my_stream".to_string()),
            service_type: None,
            ..Default::default()
        };
        let val = serde_json::to_value(&node).unwrap();
        assert_eq!(val["stream_name"], "my_stream");
    }

    #[test]
    fn test_edge_trend_data_point_serialization() {
        let pt = EdgeTrendDataPoint {
            timestamp: 1_000_000,
            p50_latency_ns: 100,
            p95_latency_ns: 500,
            p99_latency_ns: 900,
            total_requests: 50,
            failed_requests: 2,
        };
        let val = serde_json::to_value(&pt).unwrap();
        assert_eq!(val["timestamp"], 1_000_000_i64);
        assert_eq!(val["p50_latency_ns"], 100_u64);
        assert_eq!(val["total_requests"], 50_u64);
        assert_eq!(val["failed_requests"], 2_u64);
    }

    #[test]
    fn test_edge_trend_data_point_roundtrip() {
        let pt = EdgeTrendDataPoint {
            timestamp: 42,
            p50_latency_ns: 1,
            p95_latency_ns: 2,
            p99_latency_ns: 3,
            total_requests: 10,
            failed_requests: 0,
        };
        let json = serde_json::to_string(&pt).unwrap();
        let back: EdgeTrendDataPoint = serde_json::from_str(&json).unwrap();
        assert_eq!(back.timestamp, 42);
        assert_eq!(back.p99_latency_ns, 3);
        assert_eq!(back.failed_requests, 0);
    }

    #[test]
    fn test_edge_trend_response_empty() {
        let resp = EdgeTrendResponse {
            data_points: Vec::new(),
        };
        let val = serde_json::to_value(&resp).unwrap();
        assert!(val["data_points"].as_array().unwrap().is_empty());
    }

    #[test]
    fn test_edge_trend_response_with_points() {
        let pt = EdgeTrendDataPoint {
            timestamp: 1,
            p50_latency_ns: 10,
            p95_latency_ns: 20,
            p99_latency_ns: 30,
            total_requests: 5,
            failed_requests: 1,
        };
        let resp = EdgeTrendResponse {
            data_points: vec![pt],
        };
        let val = serde_json::to_value(&resp).unwrap();
        assert_eq!(val["data_points"].as_array().unwrap().len(), 1);
        assert_eq!(val["data_points"][0]["p50_latency_ns"], 10_u64);
    }

    #[test]
    fn test_service_graph_data_nodes_and_edges() {
        let node = ServiceNode {
            id: "n1".to_string(),
            label: "Node1".to_string(),
            requests: 10,
            errors: 0,
            error_rate: 0.0,
            stream_name: None,
            service_type: None,
            ..Default::default()
        };
        let edge = ServiceEdge {
            from: None,
            to: "n1".to_string(),
            total_requests: 10,
            failed_requests: 0,
            error_rate: 0.0,
            p50_latency_ns: 100,
            p95_latency_ns: 200,
            p99_latency_ns: 300,
            baseline_p50_latency_ns: None,
            baseline_p95_latency_ns: None,
            baseline_p99_latency_ns: None,
            connection_type: None,
            ..Default::default()
        };
        let graph = ServiceGraphData {
            nodes: vec![node],
            edges: vec![edge],
            meta: None,
            incidents: None,
        };
        assert_eq!(graph.nodes.len(), 1);
        assert_eq!(graph.edges.len(), 1);
        assert_eq!(graph.nodes[0].id, "n1");
        assert!(graph.edges[0].from.is_none());
    }

    #[test]
    fn test_inferred_node_and_edge_type_serialization() {
        // Instrumented node/edge: type fields omitted from JSON.
        let node = ServiceNode {
            id: "checkout".to_string(),
            label: "checkout".to_string(),
            requests: 10,
            errors: 0,
            error_rate: 0.0,
            stream_name: None,
            service_type: None,
            ..Default::default()
        };
        let val = serde_json::to_value(&node).unwrap();
        assert!(val.get("service_type").is_none());

        // Inferred dependency node: service_type present for dotted rendering.
        let node = ServiceNode {
            id: "redis-master.prod".to_string(),
            label: "redis-master.prod".to_string(),
            requests: 10,
            errors: 0,
            error_rate: 0.0,
            stream_name: None,
            service_type: Some("database".to_string()),
            ..Default::default()
        };
        let val = serde_json::to_value(&node).unwrap();
        assert_eq!(val["service_type"], "database");

        // Inferred edge: connection_type present signals a dotted edge.
        let edge = ServiceEdge {
            from: Some("checkout".to_string()),
            to: "redis-master.prod".to_string(),
            total_requests: 10,
            failed_requests: 0,
            error_rate: 0.0,
            p50_latency_ns: 100,
            p95_latency_ns: 200,
            p99_latency_ns: 300,
            baseline_p50_latency_ns: None,
            baseline_p95_latency_ns: None,
            baseline_p99_latency_ns: None,
            connection_type: Some("database".to_string()),
            ..Default::default()
        };
        let val = serde_json::to_value(&edge).unwrap();
        assert_eq!(val["connection_type"], "database");
        // Roundtrip back through Deserialize keeps the field.
        let back: ServiceEdge = serde_json::from_value(val).unwrap();
        assert_eq!(back.connection_type.as_deref(), Some("database"));
    }

    #[test]
    fn test_service_graph_data_meta_none_omitted() {
        let graph = ServiceGraphData {
            nodes: vec![],
            edges: vec![],
            meta: None,
            incidents: None,
        };
        let val = serde_json::to_value(&graph).unwrap();
        assert!(val.get("meta").is_none());
        let back: ServiceGraphData = serde_json::from_value(val).unwrap();
        assert!(back.meta.is_none());
    }

    #[test]
    fn test_service_graph_data_meta_some_present() {
        let graph = ServiceGraphData {
            nodes: vec![],
            edges: vec![],
            meta: Some(TopologyMeta {
                source: "v4".to_string(),
                processed_up_to: Some(1_700_000_000),
                unresolved: UnresolvedCounts {
                    no_peer: 1,
                    ip_only: 2,
                    ambiguous: 3,
                    cardinality: 4,
                },
                degraded: vec![],
                ..Default::default()
            }),
            incidents: None,
        };
        let val = serde_json::to_value(&graph).unwrap();
        assert_eq!(val["meta"]["source"], "v4");
        assert!(val["meta"].get("degraded").is_none());
        assert_eq!(val["meta"]["processed_up_to"], 1_700_000_000_i64);
        assert_eq!(val["meta"]["unresolved"]["ip_only"], 2_u64);
        let val = serde_json::to_value(TopologyMeta::default()).unwrap();
        assert!(val.get("processed_up_to").is_none());
        assert_eq!(val["unresolved"]["no_peer"], 0_u64);
    }

    #[test]
    fn test_service_node_kind_empty_omitted() {
        let node = ServiceNode {
            id: "svc".to_string(),
            label: "svc".to_string(),
            ..Default::default()
        };
        let val = serde_json::to_value(&node).unwrap();
        assert!(val.get("kind").is_none());
        assert!(val.get("p50_server_ns").is_none());
        assert!(val.get("unattributed_inbound").is_none());
        assert!(val.get("instances").is_none());

        let node = ServiceNode {
            kind: "service".to_string(),
            p50_server_ns: Some(10),
            p95_server_ns: Some(20),
            p99_server_ns: Some(30),
            unattributed_inbound: Some(-5),
            instances: Some(3),
            ..node
        };
        let val = serde_json::to_value(&node).unwrap();
        assert_eq!(val["instances"], 3_u64);
        assert_eq!(val["kind"], "service");
        assert_eq!(val["p99_server_ns"], 30_u64);
        assert_eq!(val["unattributed_inbound"], -5_i64);
    }

    #[test]
    fn test_metric_edge_identity_order() {
        let e = MetricEdge {
            client: "c".to_string(),
            client_type: "queue".to_string(),
            server: "s".to_string(),
            connection_type: "database".to_string(),
            ..Default::default()
        };
        assert_eq!(
            e.identity(),
            (
                "c".to_string(),
                "queue".to_string(),
                "s".to_string(),
                "database".to_string()
            )
        );
    }

    #[test]
    fn test_service_node_without_new_fields_deserializes() {
        let json = r#"{"id":"svc","label":"svc","requests":1,"errors":0,"error_rate":0.0}"#;
        let node: ServiceNode = serde_json::from_str(json).unwrap();
        assert_eq!(node.id, "svc");
        assert!(node.kind.is_empty());
        assert!(node.service_type.is_none());
        assert!(node.p50_server_ns.is_none());
        assert!(node.unattributed_inbound.is_none());
        assert!(node.instances.is_none());
        assert_eq!(node.memory, ItemMemory::default());
    }

    #[test]
    fn test_item_memory_is_flattened_and_omitted_when_empty() {
        let node = ServiceNode::default();
        let val = serde_json::to_value(&node).unwrap();
        for key in ["state", "remembered", "last_seen", "expected", "memory"] {
            assert!(val.get(key).is_none(), "{key} must be omitted");
        }
        let edge = ServiceEdge {
            memory: ItemMemory {
                state: Some(GraphState::Silent),
                remembered: true,
                last_seen: Some(1_700_000_000_000_000),
                expected: Some(Expected {
                    window_minutes: 15,
                    calls: 12.5,
                }),
            },
            ..Default::default()
        };
        let val = serde_json::to_value(&edge).unwrap();
        assert_eq!(val["state"], "silent");
        assert_eq!(val["remembered"], true);
        assert_eq!(val["last_seen"], 1_700_000_000_000_000_i64);
        assert_eq!(val["expected"]["window_minutes"], 15);
        assert_eq!(val["expected"]["calls"], 12.5);
        let back: ServiceEdge = serde_json::from_value(val).unwrap();
        assert_eq!(back.memory, edge.memory);
        let idle = serde_json::to_value(GraphState::Idle).unwrap();
        assert_eq!(idle, "idle");
    }

    #[test]
    fn test_a_remembered_only_edge_carries_no_latency_but_a_live_edge_keeps_its_shape() {
        let edge = |remembered| ServiceEdge {
            from: Some("a".to_string()),
            to: "b".to_string(),
            memory: ItemMemory {
                remembered,
                ..Default::default()
            },
            ..Default::default()
        };
        let live = serde_json::to_value(edge(false)).unwrap();
        for key in ["p50_latency_ns", "p95_latency_ns", "p99_latency_ns"] {
            assert_eq!(live[key], 0, "{key}");
        }
        let kept = serde_json::to_value(edge(true)).unwrap();
        for key in ["p50_latency_ns", "p95_latency_ns", "p99_latency_ns"] {
            assert!(kept.get(key).is_none(), "{key}");
        }
        assert_eq!(kept["total_requests"], 0);
        assert_eq!(kept["remembered"], true);
        let back: ServiceEdge = serde_json::from_value(kept).unwrap();
        assert_eq!(back.p95_latency_ns, 0);
    }

    #[test]
    fn test_topology_meta_remembered_fields() {
        let val = serde_json::to_value(TopologyMeta::default()).unwrap();
        assert!(val.get("remembered").is_none());
        assert!(val.get("quiet_streams").is_none());
        for (status, name) in [
            (RememberedStatus::Ok, "ok"),
            (RememberedStatus::SkippedLarge, "skipped_large"),
            (RememberedStatus::Truncated, "truncated"),
            (RememberedStatus::Failed, "failed"),
        ] {
            let meta = TopologyMeta {
                remembered: Some(status),
                quiet_streams: vec!["default".to_string()],
                ..Default::default()
            };
            let val = serde_json::to_value(&meta).unwrap();
            assert_eq!(val["remembered"], name);
            assert_eq!(val["quiet_streams"][0], "default");
        }
    }
}
