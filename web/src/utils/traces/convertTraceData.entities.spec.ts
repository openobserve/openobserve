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
import "@/locales";
import { cssToken } from "@/utils/theme";
import {
  convertServiceGraphToNetwork,
  INFRA_CURVENESS,
  INFRA_EDGE_WIDTH,
  NETWORK_EDGE_WIDTH,
  STILL_EDGE_CAP,
} from "./convertTraceData";
import { mapTopologyResponse } from "./serviceGraphTopology";
import type { IncidentOverlay, InfraNode } from "@/utils/incidents/incidentMap";

const svgOf = (symbol: string) =>
  atob(symbol.replace(/^image:\/\/data:image\/svg\+xml;base64,/, ""));

const infra = (over: Partial<InfraNode> & Pick<InfraNode, "id" | "kind">): InfraNode => ({
  label: over.id,
  suspect: false,
  reasons: [],
  ...over,
});

const response = (nodes: InfraNode[], named: Record<string, string[]> = {}) => {
  const incidents: IncidentOverlay = {
    incidents: [
      {
        id: "disk",
        title: "Disk <full>",
        status: "open",
        severity: "P1",
        anchors: ["host:db-1"],
        first_alert_at: 1,
        last_alert_at: 2,
      },
    ],
    more: 0,
    links: [],
    not_on_graph: [],
    infra: {
      nodes,
      edges: [
        { from: "orders", to: "host:db-1", kind: "runs_on" },
        { from: "pg", to: "aws-rds:us-east-1/orders", kind: "served_by" },
      ],
      named,
    },
  };
  return mapTopologyResponse({
    nodes: [
      { id: "web", requests: 10 },
      { id: "orders", requests: 10 },
      { id: "pg", requests: 10, service_type: "database" },
    ],
    edges: [
      { from: "web", to: "orders", total_requests: 10 },
      { from: "orders", to: "pg", total_requests: 10 },
    ],
    incidents,
  });
};

const HOST = infra({ id: "host:db-1", kind: "host", label: "db-1", state: "failing" });
const RDS = infra({
  id: "aws-rds:us-east-1/orders",
  kind: "managed_db",
  label: "orders-db",
  provider: "aws_rds",
  role: "cluster",
  region: "us-east-1",
});

const draw = (nodes: InfraNode[], named: Record<string, string[]> = {}) =>
  convertServiceGraphToNetwork(
    response(nodes, named),
    "layered",
    undefined,
    false,
    undefined,
    1200,
    700,
  ).options.series[0];
const dataOf = (series: any, id: string) => series.data.find((n: any) => n.id === id);

describe("an infrastructure entity's symbol", () => {
  it("is a rounded square that no graph node uses", () => {
    const series = draw([HOST]);

    expect(svgOf(dataOf(series, "host:db-1").symbol)).toContain('<rect x="6" y="6" width="44"');
    expect(svgOf(dataOf(series, "host:db-1").symbol)).not.toContain('r="24"');
    expect(svgOf(dataOf(series, "orders").symbol)).toContain('r="24"');
  });

  it("carries the server glyph for a host and the database glyph for a managed database", () => {
    const series = draw([HOST, RDS]);

    expect(svgOf(dataOf(series, "host:db-1").symbol)).toContain('<rect x="2" y="2" width="20"');
    expect(svgOf(dataOf(series, "aws-rds:us-east-1/orders").symbol)).toContain("<ellipse");
  });

  it("takes its ring from the state, each state apart", () => {
    const ring = (state: InfraNode["state"]) =>
      svgOf(dataOf(draw([{ ...HOST, state }]), "host:db-1").symbol).match(
        /stroke="(#[0-9a-f]+)" stroke-width="4"/,
      )![1];

    const rings = (["failing", "warning", "ok", undefined] as const).map(ring);

    expect(new Set(rings).size).toBe(4);
    expect(rings[0]).toBe("#f5222d");
    expect(rings[2]).toBe("#52c41a");
  });

  it("gives a managed database and a host of unknown state the no-tier ring", () => {
    const ringOf = (node: InfraNode) =>
      svgOf(dataOf(draw([node]), node.id).symbol).match(
        /stroke="(#[0-9a-f]+)" stroke-width="4"/,
      )![1];
    const tiers = (["failing", "warning", "ok"] as const).map((state) =>
      ringOf({ ...HOST, state }),
    );

    const managed = ringOf(RDS);
    const unknown = ringOf({ ...HOST, state: "unknown" });

    expect(managed).toBe(unknown);
    expect(tiers).not.toContain(managed);
  });

  it("gets a dashed amber outer ring only while it is a suspect", () => {
    const suspect = svgOf(dataOf(draw([{ ...HOST, suspect: true }]), "host:db-1").symbol);
    const plain = svgOf(dataOf(draw([HOST]), "host:db-1").symbol);

    expect(suspect).toContain('stroke-dasharray="5 3"');
    const outer = suspect.match(/<rect x="1"[^>]*>/)![0];
    expect(outer).toContain(`stroke="${cssToken("--color-amber-400", "#fbbf24")}"`);
    expect(plain).not.toContain("stroke-dasharray");
  });
});

describe("an infrastructure entity's tooltip", () => {
  it("names its kind, state and reasons, and the incidents that name it, escaped", () => {
    const tooltip = dataOf(
      draw([{ ...HOST, suspect: true, reasons: ["host:inactive", "restarts:14"] }], {
        "host:db-1": ["disk"],
      }),
      "host:db-1",
    ).tooltip.formatter;

    expect(tooltip).toContain("<strong>db-1</strong>");
    expect(tooltip).toContain("Host");
    expect(tooltip).toContain("Failing");
    expect(tooltip).toContain("Suspect: unhealthy, with no alert of its own");
    expect(tooltip).toContain("host:inactive<br/>restarts:14");
    expect(tooltip).toContain("Named by<br/>• Disk &lt;full&gt;");
  });

  it("escapes HTML in the label, a reason, the provider and the region", () => {
    const tooltip = dataOf(
      draw([
        infra({
          id: "aws-rds:us-east-1/orders",
          kind: "managed_db",
          label: "<img src=x>",
          provider: "<i>p</i>",
          role: "instance",
          region: "<s>r</s>",
          reasons: ["<b>r</b>"],
        }),
      ]),
      "aws-rds:us-east-1/orders",
    ).tooltip.formatter;

    for (const tag of ["<img", "<b>", "<i>", "<s>"]) expect(tooltip).not.toContain(tag);
    expect(tooltip).toContain("&lt;img src=x&gt;");
    expect(tooltip).toContain("&lt;b&gt;r&lt;/b&gt;");
    expect(tooltip).toContain("&lt;i&gt;p&lt;/i&gt;");
    expect(tooltip).toContain("&lt;s&gt;r&lt;/s&gt;");
  });

  it("gives a managed database its provider, role and region", () => {
    const tooltip = dataOf(draw([RDS]), "aws-rds:us-east-1/orders").tooltip.formatter;

    expect(tooltip).toContain("Managed database");
    expect(tooltip).toContain("AWS RDS · Cluster · us-east-1");
  });

  it("has no request numbers and no suspect or naming lines when there is nothing to say", () => {
    const tooltip = dataOf(draw([{ ...HOST, state: undefined }]), "host:db-1").tooltip.formatter;

    expect(tooltip).not.toContain("Requests");
    expect(tooltip).not.toContain("Suspect");
    expect(tooltip).not.toContain("Named by");
  });
});

describe("the layered layout with entities", () => {
  it("puts every entity in a column after the last graph node", () => {
    const series = draw([HOST, RDS]);
    const x = (id: string) => dataOf(series, id).x;

    for (const graphNode of ["web", "orders", "pg"]) {
      expect(x("host:db-1")).toBeGreaterThan(x(graphNode));
      expect(x("aws-rds:us-east-1/orders")).toBeGreaterThan(x(graphNode));
    }
    expect(x("host:db-1")).toBe(x("aws-rds:us-east-1/orders"));
  });

  it("keeps a dependency served by an entity in the terminal column, beside deeper chains", () => {
    const base = response([HOST]);
    const graphData = {
      nodes: [
        ...base.nodes,
        { id: "mid", label: "mid", requests: 1, errors: 0 },
        { id: "deep", label: "deep", requests: 1, errors: 0 },
        { id: "cache", label: "cache", requests: 1, errors: 0, service_type: "database" },
      ],
      edges: [
        ...base.edges,
        { from: "web", to: "mid", total_requests: 1 },
        { from: "mid", to: "deep", total_requests: 1 },
        { from: "deep", to: "orders", total_requests: 1 },
        { from: "web", to: "cache", total_requests: 1 },
        { from: "cache", to: "host:db-1", total_requests: 0, edge_kind: "served_by" },
      ],
    };

    const series = convertServiceGraphToNetwork(
      graphData,
      "layered",
      undefined,
      false,
      undefined,
      1200,
      700,
    ).options.series[0];
    const x = (id: string) => dataOf(series, id).x;

    expect(x("cache")).toBe(x("pg"));
    expect(x("cache")).toBeGreaterThan(x("orders"));
    expect(x("host:db-1")).toBeGreaterThan(x("cache"));
  });
});

describe("entity edges", () => {
  it("are thin lines with a small arrowhead, beside full-width call edges", () => {
    const { links } = draw([HOST, RDS]);
    const to = (target: string) => links.find((l: any) => l.target === target);

    expect(to("host:db-1").lineStyle).toMatchObject({ width: INFRA_EDGE_WIDTH, type: "solid" });
    expect(to("aws-rds:us-east-1/orders").lineStyle.width).toBe(INFRA_EDGE_WIDTH);
    expect(to("pg").lineStyle.width).toBe(NETWORK_EDGE_WIDTH);
    expect(to("host:db-1").symbolSize[1]).toBeLessThan(to("pg").symbolSize[1]);
  });
});

describe("Kubernetes entities", () => {
  const POD = "k8s:pod:c1/shop/orders-abc";
  const WORKLOAD = "k8s:workload:c1/shop/deployment/orders";
  const PEER = "k8s:workload:c1/shop/deployment/payments";
  const NODE = "k8s:node:c1/node-1";
  const podNode = infra({
    id: POD,
    kind: "pod",
    label: "orders-abc",
    cluster: "c1",
    namespace: "shop",
    state: "failing",
    reasons: ["waiting:CrashLoopBackOff"],
  });
  const workloadNode = infra({
    id: WORKLOAD,
    kind: "workload",
    label: "orders",
    cluster: "c1",
    namespace: "shop",
    controller: "statefulset",
    more: 4,
  });
  const peerNode = infra({ id: PEER, kind: "workload", label: "payments" });
  const k8sNode = infra({ id: NODE, kind: "k8s_node", label: "node-1", cluster: "c1" });
  const k8s = [podNode, workloadNode, peerNode, k8sNode];
  type Edges = NonNullable<IncidentOverlay["infra"]>["edges"];
  const EDGES: Edges = [
    { from: "orders", to: WORKLOAD, kind: "runs_on" },
    { from: WORKLOAD, to: POD, kind: "member" },
    { from: POD, to: NODE, kind: "runs_on" },
    { from: WORKLOAD, to: PEER, kind: "flow" },
  ];

  const drawK8s = (nodes: InfraNode[], edges: Edges = []) => {
    const overlay: IncidentOverlay = {
      incidents: [],
      more: 0,
      links: [],
      not_on_graph: [],
      infra: { nodes, edges, named: {} },
    };
    const graph = mapTopologyResponse({
      nodes: [
        { id: "web", requests: 10 },
        { id: "orders", requests: 10 },
        { id: "pg", requests: 10, service_type: "database" },
      ],
      edges: [
        { from: "web", to: "orders", total_requests: 10 },
        { from: "orders", to: "pg", total_requests: 10 },
      ],
      incidents: overlay,
    });
    return convertServiceGraphToNetwork(graph, "layered", undefined, false, undefined, 1200, 700)
      .options;
  };

  it("draws each kind as a rounded square with a glyph of its own", () => {
    const series = drawK8s([...k8s, HOST]).series[0];
    const glyph = (id: string) =>
      svgOf(dataOf(series, id).symbol).match(/<g transform[^>]*>(.*)<\/g>/)![1];

    const glyphs = [POD, WORKLOAD, NODE, "host:db-1"].map(glyph);

    expect(new Set(glyphs).size).toBe(4);
    for (const id of [POD, WORKLOAD, NODE]) {
      expect(svgOf(dataOf(series, id).symbol)).toContain('<rect x="6" y="6" width="44"');
    }
  });

  it("takes the ring from the state and the dashed amber ring from a suspect", () => {
    const series = drawK8s([podNode, { ...workloadNode, suspect: true }, k8sNode]).series[0];
    const symbol = (id: string) => svgOf(dataOf(series, id).symbol);

    expect(symbol(POD)).toContain('stroke="#f5222d" stroke-width="4"');
    expect(symbol(POD)).not.toContain("stroke-dasharray");
    expect(symbol(WORKLOAD)).toContain('stroke-dasharray="5 3"');
    expect(symbol(NODE)).not.toContain('stroke="#f5222d"');
  });

  it("lists a pod's kind, cluster, namespace and reasons in its tooltip", () => {
    const tooltip = dataOf(drawK8s([podNode]).series[0], POD).tooltip.formatter;

    expect(tooltip).toContain("<strong>orders-abc</strong>");
    expect(tooltip).toContain("Pod");
    expect(tooltip).toContain("Cluster: c1");
    expect(tooltip).toContain("Namespace: shop");
    expect(tooltip).toContain("Failing");
    expect(tooltip).toContain("waiting:CrashLoopBackOff");
  });

  it("gives a workload its controller and the pods the cap left out", () => {
    const tooltip = dataOf(drawK8s([workloadNode]).series[0], WORKLOAD).tooltip.formatter;

    expect(tooltip).toContain("Workload");
    expect(tooltip).toContain("Controller: StatefulSet");
    expect(tooltip).toContain("4 more unhealthy or anchored pods not shown");
  });

  it("says nothing of namespace, controller or a left-out count it does not have", () => {
    const series = drawK8s([k8sNode, peerNode]).series[0];
    const node = dataOf(series, NODE).tooltip.formatter;
    const bare = dataOf(series, PEER).tooltip.formatter;

    expect(node).toContain("Kubernetes node");
    expect(node).toContain("Cluster: c1");
    for (const text of [node, bare]) {
      expect(text).not.toContain("Namespace");
      expect(text).not.toContain("Controller");
      expect(text).not.toContain("more unhealthy");
    }
  });

  it("escapes HTML in the cluster, namespace and an unknown controller", () => {
    const tooltip = dataOf(
      drawK8s([
        infra({
          id: WORKLOAD,
          kind: "workload",
          label: "w",
          cluster: "<b>c</b>",
          namespace: "<i>n</i>",
          controller: "<u>x</u>",
        }),
      ]).series[0],
      WORKLOAD,
    ).tooltip.formatter;

    for (const tag of ["<b>", "<i>", "<u>"]) expect(tooltip).not.toContain(tag);
    expect(tooltip).toContain("&lt;b&gt;c&lt;/b&gt;");
    expect(tooltip).toContain("&lt;u&gt;x&lt;/u&gt;");
  });

  it("orders the columns: graph nodes, workloads, pods, then Kubernetes nodes, hosts and managed databases", () => {
    const series = drawK8s([...k8s, HOST, RDS]).series[0];
    const x = (id: string) => dataOf(series, id).x;

    expect(x("pg")).toBeLessThan(x(WORKLOAD));
    expect(x(WORKLOAD)).toBe(x(PEER));
    expect(x(WORKLOAD)).toBeLessThan(x(POD));
    expect(x(POD)).toBeLessThan(x(NODE));
    expect(x(NODE)).toBe(x("host:db-1"));
    expect(x(NODE)).toBe(x("aws-rds:us-east-1/orders"));
  });

  it("leaves no empty column for a kind the response does not draw", () => {
    const series = drawK8s([podNode, HOST]).series[0];
    const x = (id: string) => dataOf(series, id).x;

    expect(x("host:db-1") - x(POD)).toBeCloseTo(x(POD) - x("pg"));
  });

  it("draws member and runs_on as thin solid lines with an arrow", () => {
    const { links } = drawK8s(k8s, EDGES).series[0];
    const to = (source: string, target: string) =>
      links.find((l: any) => l.source === source && l.target === target);

    for (const link of [to("orders", WORKLOAD), to(WORKLOAD, POD), to(POD, NODE)]) {
      expect(link.lineStyle).toMatchObject({ width: INFRA_EDGE_WIDTH, type: "solid" });
      expect(link.symbol).toEqual(["none", "arrow"]);
      expect(link.symbolSize[1]).toBeGreaterThan(0);
    }
  });

  it("draws flow as the one dashed edge, with no arrow, dashed on hover too", () => {
    const { links } = drawK8s(k8s, EDGES).series[0];
    const flow = links.find((l: any) => l.source === WORKLOAD && l.target === PEER);

    expect(flow.lineStyle).toMatchObject({ width: INFRA_EDGE_WIDTH, type: "dashed" });
    expect(flow.symbol).toEqual(["none", "none"]);
    expect(flow.emphasis.lineStyle.type).toBe("dashed");
    expect(flow.lineStyle).toMatchObject({ cap: STILL_EDGE_CAP, curveness: INFRA_CURVENESS });
    expect(flow.emphasis.lineStyle.cap).toBe(STILL_EDGE_CAP);
    const member = links.find((l: any) => l.source === WORKLOAD && l.target === POD);
    expect(member.lineStyle).not.toHaveProperty("cap");
    expect(links.filter((l: any) => l.lineStyle?.type === "dashed")).toHaveLength(1);
  });

  it("bends an edge that skips a column, so it never runs through an unrelated workload", () => {
    const series = drawK8s(
      [podNode, peerNode, k8sNode],
      [
        { from: "orders", to: POD, kind: "runs_on" },
        { from: POD, to: NODE, kind: "runs_on" },
      ],
    ).series[0];
    const x = (id: string) => dataOf(series, id).x;
    const to = (source: string, target: string) =>
      series.links.find((l: any) => l.source === source && l.target === target);

    expect(x("orders")).toBeLessThan(x(PEER));
    expect(x(PEER)).toBeLessThan(x(POD));
    expect(to("orders", POD).lineStyle.curveness).toBe(INFRA_CURVENESS);
    expect(to(POD, NODE).lineStyle.curveness).toBe(0);
  });
});
