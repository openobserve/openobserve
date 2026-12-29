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

import { describe, expect, it } from "vitest";
import type { IncidentOverlay, InfraNode } from "@/utils/incidents/incidentMap";
import { mapTopologyResponse } from "./serviceGraphTopology";

const infraNode = (over: Partial<InfraNode> & Pick<InfraNode, "id" | "kind">): InfraNode => ({
  label: over.id,
  suspect: false,
  reasons: [],
  ...over,
});

const overlay = (over: Partial<IncidentOverlay> = {}): IncidentOverlay => ({
  incidents: [],
  more: 0,
  links: [],
  not_on_graph: [],
  ...over,
});

describe("mapTopologyResponse", () => {
  it("keeps the no-traffic mark on nodes and edges, and adds none where the response has none", () => {
    const { nodes, edges } = mapTopologyResponse({
      nodes: [
        { id: "ledger", no_traffic: true },
        { id: "web", requests: 5 },
      ],
      edges: [
        { from: "web", to: "ledger", no_traffic: true },
        { from: null, to: "web" },
      ],
    });
    expect(nodes.find((n) => n.id === "ledger")).toMatchObject({ no_traffic: true, requests: 0 });
    expect(nodes.find((n) => n.id === "web")).not.toHaveProperty("no_traffic");
    expect(edges.find((e) => e.to === "ledger")).toMatchObject({ no_traffic: true });
    expect(edges.find((e) => e.to === "web")).not.toHaveProperty("no_traffic");
  });

  it("fills the numeric fields the graph reads and the node label", () => {
    const { nodes, edges } = mapTopologyResponse({
      nodes: [{ id: "a" }],
      edges: [{ from: null, to: "a" }],
    });
    expect(nodes[0]).toMatchObject({ label: "a", requests: 0, errors: 0, error_rate: 0 });
    expect(edges[0]).toMatchObject({ from: null, total_requests: 0, p99_latency_ns: 0 });
  });

  it("drops edges to or from a node the response lacks", () => {
    const { edges } = mapTopologyResponse({
      nodes: [{ id: "a" }, { id: "b" }],
      edges: [
        { from: "a", to: "b" },
        { from: "a", to: "ghost" },
        { from: "ghost", to: "b" },
        { to: "" },
      ],
    });
    expect(edges.map((e) => `${e.from}>${e.to}`)).toEqual(["a>b"]);
  });

  it("sorts nodes by id and edges by caller then callee", () => {
    const { nodes, edges } = mapTopologyResponse({
      nodes: [{ id: "c" }, { id: "a" }, { id: "b" }],
      edges: [
        { from: "b", to: "c" },
        { from: "a", to: "c" },
        { from: "a", to: "b" },
      ],
    });
    expect(nodes.map((n) => n.id)).toEqual(["a", "b", "c"]);
    expect(edges.map((e) => `${e.from}>${e.to}`)).toEqual(["a>b", "a>c", "b>c"]);
  });

  it("accepts an empty response", () => {
    expect(mapTopologyResponse({})).toEqual({ nodes: [], edges: [] });
  });

  describe("Kubernetes entities from the incidents block", () => {
    const POD = "k8s:pod:c1/shop/orders-7f9-abc";
    const WORKLOAD = "k8s:workload:c1/shop/deployment/orders";
    const NODE = "k8s:node:c1/node-1";
    const incidents = overlay({
      infra: {
        nodes: [
          infraNode({
            id: POD,
            kind: "pod",
            label: "orders-7f9-abc",
            cluster: "c1",
            namespace: "shop",
            state: "failing",
            suspect: true,
            reasons: ["waiting:CrashLoopBackOff"],
          }),
          infraNode({
            id: WORKLOAD,
            kind: "workload",
            label: "orders",
            cluster: "c1",
            namespace: "shop",
            controller: "deployment",
            more: 3,
          }),
          infraNode({ id: NODE, kind: "k8s_node", label: "node-1", cluster: "c1" }),
        ],
        edges: [
          { from: "orders", to: WORKLOAD, kind: "runs_on" },
          { from: WORKLOAD, to: POD, kind: "member" },
          { from: POD, to: NODE, kind: "runs_on" },
          { from: WORKLOAD, to: "k8s:workload:c1/shop/deployment/pay", kind: "flow" },
        ],
        named: {},
      },
    });
    const graph = { nodes: [{ id: "orders" }], edges: [] };

    it("draws a pod, a workload and a Kubernetes node, with their kind as service_type", () => {
      const { nodes } = mapTopologyResponse({ ...graph, incidents });

      expect(nodes.filter((n) => n.entity).map((n) => `${n.id}=${n.service_type}`)).toEqual([
        `${NODE}=k8s_node`,
        `${POD}=pod`,
        `${WORKLOAD}=workload`,
      ]);
    });

    it("carries the cluster, namespace, controller, more and state to the entity", () => {
      const { nodes } = mapTopologyResponse({ ...graph, incidents });
      const entity = (id: string) => nodes.find((n) => n.id === id)!.entity!;

      expect(entity(POD)).toMatchObject({
        cluster: "c1",
        namespace: "shop",
        state: "failing",
        suspect: true,
        reasons: ["waiting:CrashLoopBackOff"],
      });
      expect(entity(WORKLOAD)).toMatchObject({ controller: "deployment", more: 3 });
      expect(entity(NODE)).toMatchObject({ cluster: "c1", reasons: [] });
    });

    it("keeps the member and runs_on edges, and a flow edge only between drawn workloads", () => {
      const { edges } = mapTopologyResponse({ ...graph, incidents });

      expect(edges.map((e) => `${e.from}>${e.to}=${e.edge_kind}`).sort()).toEqual(
        [
          `orders>${WORKLOAD}=runs_on`,
          `${POD}>${NODE}=runs_on`,
          `${WORKLOAD}>${POD}=member`,
        ].sort(),
      );

      const paired = overlay({
        infra: {
          nodes: [
            infraNode({ id: "w1", kind: "workload" }),
            infraNode({ id: "w2", kind: "workload" }),
          ],
          edges: [{ from: "w1", to: "w2", kind: "flow" }],
          named: {},
        },
      });
      expect(mapTopologyResponse({ nodes: [], edges: [], incidents: paired }).edges).toEqual([
        expect.objectContaining({ from: "w1", to: "w2", edge_kind: "flow" }),
      ]);
    });
  });

  describe("infrastructure from the incidents block", () => {
    const incidents = overlay({
      incidents: [
        {
          id: "disk",
          title: "Disk full",
          status: "open",
          severity: "P1",
          anchors: ["host:db-1"],
          first_alert_at: 1,
          last_alert_at: 2,
        },
      ],
      infra: {
        nodes: [
          infraNode({
            id: "host:db-1",
            kind: "host",
            label: "db-1",
            state: "failing",
            suspect: false,
            reasons: ["host:inactive"],
          }),
          infraNode({
            id: "aws-rds:us-east-1/orders",
            kind: "managed_db",
            label: "orders",
            provider: "aws_rds",
            role: "instance",
            region: "us-east-1",
          }),
          infraNode({ id: "gpu:0", kind: "gpu" as InfraNode["kind"], label: "gpu" }),
        ],
        edges: [
          { from: "orders", to: "host:db-1", kind: "runs_on" },
          { from: "pg", to: "aws-rds:us-east-1/orders", kind: "served_by" },
          { from: "orders", to: "gpu:0", kind: "runs_on" },
          { from: "gpu:0", to: "host:db-1", kind: "runs_on" },
        ],
        named: { "host:db-1": ["disk", "gone"] },
      },
    });
    const graph = {
      nodes: [{ id: "orders" }, { id: "pg", service_type: "database" }],
      edges: [{ from: "orders", to: "pg" }],
    };

    it("adds host and managed database nodes with their kind as service_type", () => {
      const { nodes } = mapTopologyResponse({ ...graph, incidents });

      const host = nodes.find((n) => n.id === "host:db-1")!;
      expect(host).toMatchObject({ label: "db-1", service_type: "host", requests: 0, errors: 0 });
      expect(host.entity).toMatchObject({
        state: "failing",
        suspect: false,
        reasons: ["host:inactive"],
      });
      expect(nodes.find((n) => n.id === "aws-rds:us-east-1/orders")).toMatchObject({
        service_type: "managed_db",
        entity: { provider: "aws_rds", role: "instance", region: "us-east-1" },
      });
    });

    it("draws a network device with its chassis id, address, edge flag and left-out count", () => {
      const fabric = overlay({
        infra: {
          nodes: [
            infraNode({
              id: "net:leaf-3",
              kind: "net_device",
              label: "leaf-3",
              chassis_id: "aa:bb",
              address: "10.0.0.3",
              edge: true,
              more: 2,
              state: "failing",
              reasons: ["isolated"],
            }),
          ],
          edges: [],
          named: {},
        },
      });

      const { nodes } = mapTopologyResponse({ ...graph, incidents: fabric });

      expect(nodes.find((n) => n.id === "net:leaf-3")).toMatchObject({
        service_type: "net_device",
        entity: { chassis_id: "aa:bb", address: "10.0.0.3", edge: true, more: 2 },
      });
    });

    it("keeps a cable's cable and down counts, and gives no other edge any", () => {
      const fabric = overlay({
        infra: {
          nodes: [
            infraNode({ id: "net:leaf-3", kind: "net_device", label: "leaf-3" }),
            infraNode({ id: "net:spine-1", kind: "net_device", label: "spine-1" }),
            infraNode({ id: "host:srv-1", kind: "host", label: "srv-1" }),
          ],
          edges: [
            { from: "net:leaf-3", to: "net:spine-1", kind: "cabled", cables: 4, down: 2 },
            { from: "net:leaf-3", to: "host:srv-1", kind: "cabled", cables: 1, down: 0 },
            { from: "orders", to: "host:srv-1", kind: "runs_on" },
          ],
          named: {},
        },
      });

      const { edges } = mapTopologyResponse({ ...graph, incidents: fabric });
      const edgeTo = (to: string) => edges.find((e) => e.to === to && e.edge_kind);

      expect(edgeTo("net:spine-1")).toMatchObject({ edge_kind: "cabled", cables: 4, down: 2 });
      expect(edgeTo("host:srv-1")).toMatchObject({ edge_kind: "cabled", cables: 1, down: 0 });
      const runsOn = edges.find((e) => e.edge_kind === "runs_on")!;
      expect(runsOn).not.toHaveProperty("cables");
      expect(runsOn).not.toHaveProperty("down");
    });

    it("leaves the kinds the map does not draw out, with the edges that touch them", () => {
      const { nodes, edges } = mapTopologyResponse({ ...graph, incidents });

      expect(nodes.map((n) => n.id)).not.toContain("gpu:0");
      expect(edges.map((e) => `${e.from}>${e.to}`).sort()).toEqual([
        "orders>host:db-1",
        "orders>pg",
        "pg>aws-rds:us-east-1/orders",
      ]);
    });

    it("marks infrastructure edges by kind and call edges not at all", () => {
      const { edges } = mapTopologyResponse({ ...graph, incidents });

      expect(edges.find((e) => e.to === "host:db-1")).toMatchObject({ edge_kind: "runs_on" });
      expect(edges.find((e) => e.to === "aws-rds:us-east-1/orders")).toMatchObject({
        edge_kind: "served_by",
        total_requests: 0,
      });
      expect(edges.find((e) => e.to === "pg")).not.toHaveProperty("edge_kind");
    });

    it("resolves the incidents that name an entity, dropping ids it does not list", () => {
      const { nodes } = mapTopologyResponse({ ...graph, incidents });

      expect(nodes.find((n) => n.id === "host:db-1")!.entity!.named.map((i) => i.id)).toEqual([
        "disk",
      ]);
    });

    it("names an entity's incidents from the not-on-graph list too", () => {
      const listed = overlay({
        ...incidents,
        incidents: [],
        not_on_graph: [{ incident: incidents.incidents[0], reason: "no_service" }],
      });

      const { nodes } = mapTopologyResponse({ ...graph, incidents: listed });

      expect(nodes.find((n) => n.id === "host:db-1")!.entity!.named.map((i) => i.id)).toEqual([
        "disk",
      ]);
    });

    it("adds nothing without an infra block, or when an entity shares a service's id", () => {
      expect(mapTopologyResponse({ ...graph, incidents: overlay() }).nodes).toHaveLength(2);
      expect(mapTopologyResponse(graph).nodes).toHaveLength(2);

      const clash = overlay({
        infra: { nodes: [infraNode({ id: "orders", kind: "host" })], edges: [], named: {} },
      });
      const { nodes } = mapTopologyResponse({ ...graph, incidents: clash });
      expect(nodes.find((n) => n.id === "orders")).not.toHaveProperty("entity");
    });

    it("reads an entity with no reasons as having none", () => {
      const bare = overlay({
        infra: {
          nodes: [{ id: "host:h", kind: "host", label: "h", suspect: true } as InfraNode],
          edges: [],
          named: {},
        },
      });

      expect(
        mapTopologyResponse({ nodes: [], edges: [], incidents: bare }).nodes[0].entity,
      ).toMatchObject({
        reasons: [],
        named: [],
      });
    });
  });
});
