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
  INFRA_EDGE_WIDTH,
  NETWORK_EDGE_WIDTH,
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
