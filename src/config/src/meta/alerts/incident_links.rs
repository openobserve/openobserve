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

//! Links between incidents on services one call apart, as stored and as the API returns them.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::incidents::{IncidentSeverity, IncidentStatus};

/// The stored `direction` of a link; `a` is the lexically smaller incident id of the pair.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkDirection {
    AToB,
    BToA,
    None,
    Withdrawn,
}

impl LinkDirection {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AToB => "a_to_b",
            Self::BToA => "b_to_a",
            Self::None => "none",
            Self::Withdrawn => "withdrawn",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        [Self::AToB, Self::BToA, Self::None, Self::Withdrawn]
            .into_iter()
            .find(|d| d.as_str() == s)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum LinkKind {
    LikelyCause,
    PossiblyRelated,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceKind {
    Errors,
    PortsDown,
    CutOff,
}

/// What one edge shows; times are microseconds. A flat struct, because serde's tagged enums
/// cannot read numbers once `serde_json` keeps arbitrary precision.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct LinkEvidence {
    #[serde(rename = "type")]
    pub kind: EvidenceKind,
    /// Start of the first slice in the evidence window that showed it.
    pub since: i64,
    pub failed: u64,
    pub total: u64,
    pub ratio: f64,
}

impl LinkEvidence {
    pub fn errors(failed: u64, total: u64, since: i64) -> Self {
        Self {
            kind: EvidenceKind::Errors,
            since,
            failed,
            total,
            ratio: failed as f64 / total.max(1) as f64,
        }
    }

    /// Ports down on the cables between two devices.
    pub fn ports_down(failed: u64, total: u64, since: i64) -> Self {
        Self {
            kind: EvidenceKind::PortsDown,
            ..Self::errors(failed, total, since)
        }
    }

    /// Ports down on the cables of a device that was cut off the network.
    pub fn cut_off(failed: u64, total: u64, since: i64) -> Self {
        Self {
            kind: EvidenceKind::CutOff,
            ..Self::errors(failed, total, since)
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum LinkPathKind {
    #[default]
    Call,
    Cable,
}

impl LinkPathKind {
    fn is_call(&self) -> bool {
        *self == Self::Call
    }
}

/// One hop a link follows, with the scope it was read in and the evidence found on it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct LinkPathEdge {
    #[serde(default, skip_serializing_if = "LinkPathKind::is_call")]
    pub kind: LinkPathKind,
    pub client: String,
    pub server: String,
    pub trace_stream: String,
    /// The metric streams a cable hop read, which a viewer must be able to read.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub metric_streams: Vec<String>,
    /// The node ids of a cable hop's two ends, which the map draws.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_node: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_node: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub agent_env: String,
    /// An end at an incident came from its firing labels or addresses, so only a viewer with
    /// incident GET sees the link.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub anchored: bool,
    pub evidence: Vec<LinkEvidence>,
}

/// A link as the API returns it; a withdrawn link has no view.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct IncidentLinkView {
    /// The cause of a likely-cause link, else the smaller incident id.
    pub from: String,
    pub to: String,
    pub kind: LinkKind,
    pub path: Vec<LinkPathEdge>,
    pub updated_at: i64,
}

impl IncidentLinkView {
    /// `None` for a withdrawn link, an unknown direction or a path that does not parse.
    pub fn from_stored(
        (incident_a, incident_b): (&str, &str),
        direction: &str,
        path: &str,
        updated_at: i64,
    ) -> Option<Self> {
        let (from, to, kind) = match LinkDirection::parse(direction)? {
            LinkDirection::AToB => (incident_a, incident_b, LinkKind::LikelyCause),
            LinkDirection::BToA => (incident_b, incident_a, LinkKind::LikelyCause),
            LinkDirection::None => (incident_a, incident_b, LinkKind::PossiblyRelated),
            LinkDirection::Withdrawn => return None,
        };
        Some(Self {
            from: from.to_string(),
            to: to.to_string(),
            kind,
            path: serde_json::from_str(path).ok()?,
            updated_at,
        })
    }

    /// The trace streams the link's call evidence was read from; a cable hop names none.
    pub fn trace_streams(&self) -> impl Iterator<Item = &str> {
        self.path
            .iter()
            .filter(|edge| edge.kind == LinkPathKind::Call)
            .map(|edge| edge.trace_stream.as_str())
    }

    /// The metric streams the link's cable evidence was read from.
    pub fn metric_streams(&self) -> impl Iterator<Item = &str> {
        self.path
            .iter()
            .flat_map(|edge| edge.metric_streams.iter().map(String::as_str))
    }
}

/// An incident as the map and the detail strip show it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct MapIncident {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub status: IncidentStatus,
    pub severity: IncidentSeverity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    /// Node ids the incident sits on when it has no service: entities, or dependency nodes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub anchors: Vec<String>,
    pub first_alert_at: i64,
    pub last_alert_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum NotOnGraphReason {
    NoService,
    NotInGraph,
    /// Anchored, but every anchor was dropped by the entity cap.
    NotDrawn,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct NotOnGraph {
    pub incident: MapIncident,
    pub reason: NotOnGraphReason,
}

/// The `incidents` block of a topology response.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct IncidentOverlay {
    /// Placed on a node, newest first by `first_alert_at`.
    pub incidents: Vec<MapIncident>,
    /// Placed incidents beyond those listed.
    pub more: u64,
    pub links: Vec<IncidentLinkView>,
    pub not_on_graph: Vec<NotOnGraph>,
    /// Present when any entity is drawn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub infra: Option<Infra>,
    /// The graph nodes the impact walk added on an incident's tab.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub walk: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum InfraKind {
    Host,
    ManagedDb,
    Pod,
    Workload,
    K8sNode,
    NetDevice,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum InfraState {
    Failing,
    Warning,
    Ok,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum InfraEdgeKind {
    RunsOn,
    ServedBy,
    Member,
    /// Undirected: UDP flows have no direction.
    Flow,
    /// Undirected: a cable between two network devices, or a device and a host.
    Cabled,
}

/// An infrastructure entity drawn beside the graph nodes.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct InfraNode {
    pub id: String,
    pub kind: InfraKind,
    pub label: String,
    /// Pods, workloads and Kubernetes nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cluster: Option<String>,
    /// Pods and workloads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    /// Workloads: `deployment`, `statefulset`, `daemonset` or `job`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub controller: Option<String>,
    /// Managed databases: `aws_rds`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// Managed databases: `instance` or `cluster`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<InfraState>,
    pub suspect: bool,
    pub reasons: Vec<String>,
    /// Left out by the cap: a workload's pods, a device's neighbours or hosts, a host's
    /// unhealthy devices.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub more: Option<u32>,
    /// Network devices: the LLDP chassis id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chassis_id: Option<String>,
    /// Network devices: the address the collector reads them at.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    /// Network devices: whether a server is attached to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InfraEdge {
    pub from: String,
    pub to: String,
    pub kind: InfraEdgeKind,
    /// `cabled` edges: the ports between the two ends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cables: Option<u32>,
    /// `cabled` edges: the cables that were down at some step.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub down: Option<u32>,
}

impl InfraEdge {
    pub fn new(from: String, to: String, kind: InfraEdgeKind) -> Self {
        Self {
            from,
            to,
            kind,
            cables: None,
            down: None,
        }
    }
}

/// The `infra` block of a topology response.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct Infra {
    pub nodes: Vec<InfraNode>,
    pub edges: Vec<InfraEdge>,
    /// Node id to the incidents whose labels name it.
    pub named: BTreeMap<String, Vec<String>>,
}

/// How the other incident of a link relates to the one whose detail lists it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum LinkRelation {
    /// The other incident is the likely cause of this one.
    CausedBy,
    /// This incident is the likely cause of the other.
    Causing,
    Related,
}

/// One entry of an incident detail's `links`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct DetailLink {
    pub incident: MapIncident,
    pub relation: LinkRelation,
    pub link: IncidentLinkView,
}

impl DetailLink {
    /// How `link` reads from `own_id`'s side.
    pub fn relation_of(link: &IncidentLinkView, own_id: &str) -> LinkRelation {
        match (link.kind, link.from == own_id) {
            (LinkKind::PossiblyRelated, _) => LinkRelation::Related,
            (LinkKind::LikelyCause, true) => LinkRelation::Causing,
            (LinkKind::LikelyCause, false) => LinkRelation::CausedBy,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path() -> String {
        serde_json::json!([{
            "client": "checkout", "server": "payments", "trace_stream": "default",
            "evidence": [
                {"type": "errors", "failed": 40, "total": 100, "ratio": 0.4, "since": 7}
            ]
        }])
        .to_string()
    }

    #[test]
    fn a_stored_likely_cause_reads_from_the_cause_to_the_effect() {
        let a_to_b = IncidentLinkView::from_stored(("a", "b"), "a_to_b", &path(), 5).unwrap();
        assert_eq!((a_to_b.from.as_str(), a_to_b.to.as_str()), ("a", "b"));
        assert_eq!(a_to_b.kind, LinkKind::LikelyCause);
        let b_to_a = IncidentLinkView::from_stored(("a", "b"), "b_to_a", &path(), 5).unwrap();
        assert_eq!((b_to_a.from.as_str(), b_to_a.to.as_str()), ("b", "a"));
        let none = IncidentLinkView::from_stored(("a", "b"), "none", &path(), 5).unwrap();
        assert_eq!(
            (none.from.as_str(), none.kind),
            ("a", LinkKind::PossiblyRelated)
        );
    }

    #[test]
    fn a_withdrawn_or_unreadable_link_has_no_view() {
        assert!(IncidentLinkView::from_stored(("a", "b"), "withdrawn", &path(), 5).is_none());
        assert!(IncidentLinkView::from_stored(("a", "b"), "sideways", &path(), 5).is_none());
        assert!(IncidentLinkView::from_stored(("a", "b"), "none", "not json", 5).is_none());
    }

    #[test]
    fn the_path_serializes_in_the_contract_shape() {
        let view = IncidentLinkView::from_stored(("a", "b"), "a_to_b", &path(), 5).unwrap();
        let json = serde_json::to_value(&view).unwrap();
        let edge = &json["path"][0];
        assert!(edge.get("agent_env").is_none());
        assert_eq!(edge["evidence"][0]["type"], "errors");
        assert_eq!(edge["evidence"][0]["failed"], 40);
        assert_eq!(json["kind"], "likely_cause");
    }

    #[test]
    fn a_detail_link_reads_from_the_viewed_incidents_side() {
        let view =
            |direction| IncidentLinkView::from_stored(("a", "b"), direction, "[]", 1).unwrap();
        let caused_by = DetailLink::relation_of(&view("a_to_b"), "b");
        let causing = DetailLink::relation_of(&view("a_to_b"), "a");
        assert_eq!(
            (caused_by, causing),
            (LinkRelation::CausedBy, LinkRelation::Causing)
        );
        assert_eq!(
            DetailLink::relation_of(&view("none"), "b"),
            LinkRelation::Related
        );
    }

    fn full_incident(id: &str, service: Option<&str>) -> MapIncident {
        MapIncident {
            id: id.to_string(),
            title: Some("High 5xx rate".to_string()),
            status: IncidentStatus::Acknowledged,
            severity: IncidentSeverity::P1,
            service: service.map(str::to_string),
            anchors: vec![],
            first_alert_at: 1_700_000_000_000_000,
            last_alert_at: 1_700_000_300_000_000,
            resolved_at: Some(1_700_000_600_000_000),
        }
    }

    fn full_link() -> IncidentLinkView {
        IncidentLinkView::from_stored(("a", "b"), "a_to_b", &path(), 1_700_000_900_000_000).unwrap()
    }

    fn expected_incident(id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id, "title": "High 5xx rate", "status": "acknowledged", "severity": "P1",
            "service": "payments", "first_alert_at": 1_700_000_000_000_000_i64,
            "last_alert_at": 1_700_000_300_000_000_i64, "resolved_at": 1_700_000_600_000_000_i64
        })
    }

    fn expected_link() -> serde_json::Value {
        serde_json::json!({
            "from": "a", "to": "b", "kind": "likely_cause", "updated_at": 1_700_000_900_000_000_i64,
            "path": [{
                "client": "checkout", "server": "payments", "trace_stream": "default",
                "evidence": [
                    {"type": "errors", "failed": 40, "total": 100, "ratio": 0.4, "since": 7}
                ]
            }]
        })
    }

    #[test]
    fn the_incidents_block_serializes_in_the_contract_shape() {
        let mut unplaced = full_incident("c", None);
        unplaced.title = None;
        unplaced.resolved_at = None;
        let overlay = IncidentOverlay {
            incidents: vec![full_incident("a", Some("payments"))],
            more: 3,
            links: vec![full_link()],
            not_on_graph: vec![NotOnGraph {
                incident: unplaced,
                reason: NotOnGraphReason::NoService,
            }],
            infra: None,
            walk: vec![],
        };
        let expected = serde_json::json!({
            "incidents": [expected_incident("a")],
            "more": 3,
            "links": [expected_link()],
            "not_on_graph": [{
                "incident": {
                    "id": "c", "status": "acknowledged", "severity": "P1",
                    "first_alert_at": 1_700_000_000_000_000_i64,
                    "last_alert_at": 1_700_000_300_000_000_i64
                },
                "reason": "no_service"
            }]
        });
        assert_eq!(serde_json::to_value(&overlay).unwrap(), expected);
    }

    #[test]
    fn a_detail_link_serializes_in_the_contract_shape() {
        let detail = DetailLink {
            incident: full_incident("a", Some("payments")),
            relation: LinkRelation::CausedBy,
            link: full_link(),
        };
        let expected = serde_json::json!({
            "incident": expected_incident("a"),
            "relation": "caused_by",
            "link": expected_link()
        });
        assert_eq!(serde_json::to_value(&detail).unwrap(), expected);
        let relations = [LinkRelation::Causing, LinkRelation::Related]
            .map(|r| serde_json::to_value(r).unwrap());
        assert_eq!(
            relations,
            ["causing", "related"].map(serde_json::Value::from)
        );
    }

    #[test]
    fn a_map_incident_omits_what_it_lacks() {
        let incident = MapIncident {
            id: "i".to_string(),
            title: None,
            status: IncidentStatus::Open,
            severity: IncidentSeverity::P2,
            service: None,
            anchors: vec![],
            first_alert_at: 1,
            last_alert_at: 2,
            resolved_at: None,
        };
        let json = serde_json::to_value(&incident).unwrap();
        for key in ["title", "service", "resolved_at"] {
            assert!(json.get(key).is_none(), "{key}");
        }
        assert_eq!(
            (&json["status"], &json["severity"]),
            (&"open".into(), &"P2".into())
        );
    }

    #[test]
    fn the_infrastructure_block_serializes_in_the_contract_shape() {
        let mut incident = full_incident("a", None);
        incident.anchors = vec!["aws-rds:us-east-1/orders-db".to_string()];
        let overlay = IncidentOverlay {
            incidents: vec![incident],
            infra: Some(Infra {
                nodes: vec![InfraNode {
                    id: "aws-rds:us-east-1/orders-db".to_string(),
                    kind: InfraKind::ManagedDb,
                    label: "orders-db".to_string(),
                    cluster: None,
                    namespace: None,
                    controller: None,
                    provider: Some("aws_rds".to_string()),
                    role: Some("instance".to_string()),
                    region: Some("us-east-1".to_string()),
                    state: None,
                    suspect: false,
                    reasons: vec![],
                    more: None,
                    chassis_id: None,
                    address: None,
                    edge: None,
                }],
                edges: vec![InfraEdge::new(
                    "orders".to_string(),
                    "aws-rds:us-east-1/orders-db".to_string(),
                    InfraEdgeKind::ServedBy,
                )],
                named: BTreeMap::from([(
                    "aws-rds:us-east-1/orders-db".to_string(),
                    vec!["a".to_string()],
                )]),
            }),
            walk: vec!["c0".to_string()],
            ..Default::default()
        };
        let json = serde_json::to_value(&overlay).unwrap();
        assert_eq!(
            json["incidents"][0]["anchors"],
            serde_json::json!(["aws-rds:us-east-1/orders-db"])
        );
        let drawn: Vec<&str> = json["infra"]["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n["id"].as_str().unwrap())
            .collect();
        for anchor in json["incidents"][0]["anchors"].as_array().unwrap() {
            assert!(
                drawn.contains(&anchor.as_str().unwrap()),
                "{anchor} is not drawn"
            );
        }
        assert_eq!(json["walk"], serde_json::json!(["c0"]));
        assert_eq!(
            json["infra"],
            serde_json::json!({
                "nodes": [{
                    "id": "aws-rds:us-east-1/orders-db", "kind": "managed_db",
                    "label": "orders-db", "provider": "aws_rds", "role": "instance",
                    "region": "us-east-1", "suspect": false, "reasons": []
                }],
                "edges": [{
                    "from": "orders", "to": "aws-rds:us-east-1/orders-db", "kind": "served_by"
                }],
                "named": {"aws-rds:us-east-1/orders-db": ["a"]}
            })
        );
        let reason = serde_json::to_value(NotOnGraphReason::NotDrawn).unwrap();
        assert_eq!(reason, "not_drawn");
    }

    #[test]
    fn a_stored_edge_without_anchored_reads_false_and_an_unanchored_one_stores_without_it() {
        let view = IncidentLinkView::from_stored(("a", "b"), "a_to_b", &path(), 5).unwrap();
        assert!(!view.path[0].anchored);
        let json = serde_json::to_value(&view.path[0]).unwrap();
        assert!(json.get("anchored").is_none());
        let anchored = LinkPathEdge {
            anchored: true,
            ..view.path[0].clone()
        };
        assert_eq!(serde_json::to_value(anchored).unwrap()["anchored"], true);
    }

    fn cable_path() -> String {
        serde_json::json!([{
            "kind": "cable", "client": "leaf-1", "server": "spine-2", "trace_stream": "",
            "metric_streams": ["gnmi_interface_oper_status", "gnmi_interface_admin_status"],
            "client_node": "net:aa:01", "server_node": "net:aa:02", "anchored": true,
            "evidence": [{"type": "ports_down", "failed": 1, "total": 4, "ratio": 0.25, "since": 9}]
        }])
        .to_string()
    }

    #[test]
    fn an_old_path_without_kind_parses_as_a_call_and_stores_without_the_new_fields() {
        let view = IncidentLinkView::from_stored(("a", "b"), "a_to_b", &path(), 5).unwrap();
        let hop = &view.path[0];
        assert_eq!(hop.kind, LinkPathKind::Call);
        assert!(hop.metric_streams.is_empty());
        assert_eq!((&hop.client_node, &hop.server_node), (&None, &None));
        let json = serde_json::to_value(hop).unwrap();
        for absent in ["kind", "metric_streams", "client_node", "server_node"] {
            assert!(json.get(absent).is_none(), "{absent}");
        }
    }

    #[test]
    fn a_cable_hop_keeps_its_ends_streams_and_evidence_and_names_no_trace_stream() {
        let view = IncidentLinkView::from_stored(("a", "b"), "a_to_b", &cable_path(), 5).unwrap();
        let hop = &view.path[0];
        assert_eq!(hop.kind, LinkPathKind::Cable);
        assert_eq!(hop.client_node.as_deref(), Some("net:aa:01"));
        assert_eq!(hop.evidence[0].kind, EvidenceKind::PortsDown);
        assert_eq!(view.trace_streams().count(), 0);
        let json = serde_json::to_value(&view).unwrap();
        assert_eq!(json["path"][0]["kind"], "cable");
        assert_eq!(json["path"][0]["evidence"][0]["type"], "ports_down");
        let mixed = format!(
            "[{}, {}]",
            &path()[1..path().len() - 1],
            &cable_path()[1..cable_path().len() - 1]
        );
        let both = IncidentLinkView::from_stored(("a", "b"), "none", &mixed, 5).unwrap();
        assert_eq!(both.trace_streams().collect::<Vec<_>>(), ["default"]);
        let cut = LinkEvidence::cut_off(2, 4, 11);
        assert_eq!(
            (cut.kind, cut.failed, cut.total, cut.since),
            (EvidenceKind::CutOff, 2, 4, 11)
        );
        assert_eq!(serde_json::to_value(cut.kind).unwrap(), "cut_off");
    }

    #[test]
    fn kubernetes_kinds_edges_and_fields_serialize_in_snake_case() {
        let kinds = [
            (InfraKind::Pod, "pod"),
            (InfraKind::Workload, "workload"),
            (InfraKind::K8sNode, "k8s_node"),
        ];
        for (kind, name) in kinds {
            assert_eq!(serde_json::to_value(kind).unwrap(), name);
        }
        let edges = [
            (InfraEdgeKind::Member, "member"),
            (InfraEdgeKind::Flow, "flow"),
        ];
        for (kind, name) in edges {
            assert_eq!(serde_json::to_value(kind).unwrap(), name);
        }
        let node = InfraNode {
            id: "k8s:workload:c1/shop/deployment/orders".to_string(),
            kind: InfraKind::Workload,
            label: "orders".to_string(),
            cluster: Some("c1".to_string()),
            namespace: Some("shop".to_string()),
            controller: Some("deployment".to_string()),
            provider: None,
            role: None,
            region: None,
            state: Some(InfraState::Warning),
            suspect: false,
            reasons: vec!["restarts:3".to_string()],
            more: Some(4),
            chassis_id: None,
            address: None,
            edge: None,
        };
        assert_eq!(
            serde_json::to_value(&node).unwrap(),
            serde_json::json!({
                "id": "k8s:workload:c1/shop/deployment/orders", "kind": "workload",
                "label": "orders", "cluster": "c1", "namespace": "shop",
                "controller": "deployment", "state": "warning", "suspect": false,
                "reasons": ["restarts:3"], "more": 4
            })
        );
        let plain = InfraNode {
            cluster: None,
            namespace: None,
            controller: None,
            more: None,
            ..node
        };
        let json = serde_json::to_value(&plain).unwrap();
        for key in ["cluster", "namespace", "controller", "more"] {
            assert!(json.get(key).is_none(), "{key}");
        }
    }

    #[test]
    fn a_net_device_and_a_cable_serialize_in_the_contract_shape() {
        assert_eq!(
            serde_json::to_value(InfraKind::NetDevice).unwrap(),
            "net_device"
        );
        assert_eq!(
            serde_json::to_value(InfraEdgeKind::Cabled).unwrap(),
            "cabled"
        );
        let node = InfraNode {
            id: "net:00:aa".to_string(),
            kind: InfraKind::NetDevice,
            label: "leaf-3".to_string(),
            cluster: None,
            namespace: None,
            controller: None,
            provider: None,
            role: None,
            region: None,
            state: Some(InfraState::Failing),
            suspect: false,
            reasons: vec!["isolated".to_string(), "seen_down_by:4".to_string()],
            more: Some(2),
            chassis_id: Some("00:aa".to_string()),
            address: Some("10.0.0.3".to_string()),
            edge: Some(true),
        };
        assert_eq!(
            serde_json::to_value(&node).unwrap(),
            serde_json::json!({
                "id": "net:00:aa", "kind": "net_device", "label": "leaf-3",
                "state": "failing", "suspect": false,
                "reasons": ["isolated", "seen_down_by:4"], "more": 2,
                "chassis_id": "00:aa", "address": "10.0.0.3", "edge": true
            })
        );
        let cable = InfraEdge {
            cables: Some(4),
            down: Some(2),
            ..InfraEdge::new("net:a".into(), "net:b".into(), InfraEdgeKind::Cabled)
        };
        assert_eq!(
            serde_json::to_value(&cable).unwrap(),
            serde_json::json!({
                "from": "net:a", "to": "net:b", "kind": "cabled", "cables": 4, "down": 2
            })
        );
        let plain = InfraEdge::new("a".into(), "b".into(), InfraEdgeKind::RunsOn);
        let json = serde_json::to_value(&plain).unwrap();
        assert!(json.get("cables").is_none() && json.get("down").is_none());
    }
}
