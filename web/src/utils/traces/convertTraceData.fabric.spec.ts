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
import { gt } from "@/types/i18n";
import { cssToken } from "@/utils/theme";
import {
  cableLinksText,
  convertServiceGraphToNetwork,
  INFRA_CURVENESS,
  INFRA_EDGE_WIDTH,
} from "./convertTraceData";
import { mapTopologyResponse } from "./serviceGraphTopology";
import { drawnLineStyles, hoverLinks } from "@/plugins/traces/composables/useGraphEdgeHover";
import type { IncidentOverlay, InfraEdge, InfraNode } from "@/utils/incidents/incidentMap";

const svgOf = (symbol: string) =>
  atob(symbol.replace(/^image:\/\/data:image\/svg\+xml;base64,/, ""));

const infra = (over: Partial<InfraNode> & Pick<InfraNode, "id" | "kind">): InfraNode => ({
  label: over.id,
  suspect: false,
  reasons: [],
  ...over,
});

const SPINE = infra({ id: "net:spine-1", kind: "net_device", label: "spine-1", edge: false });
const LEAF = infra({ id: "net:leaf-3", kind: "net_device", label: "leaf-3", edge: true });
const SERVER = infra({ id: "host:srv-1", kind: "host", label: "srv-1" });
const HOST_ONLY_GRAPH = { nodes: [{ id: "orders", requests: 10 }], edges: [] };

const response = (nodes: InfraNode[], edges: InfraEdge[] = []) => {
  const incidents: IncidentOverlay = {
    incidents: [],
    more: 0,
    links: [],
    not_on_graph: [],
    infra: { nodes, edges, named: {} },
  };
  return mapTopologyResponse({ ...HOST_ONLY_GRAPH, incidents });
};

const draw = (nodes: InfraNode[], edges: InfraEdge[] = []) =>
  convertServiceGraphToNetwork(response(nodes, edges), "layered", undefined, false).options
    .series[0];
const dataOf = (series: any, id: string) => series.data.find((n: any) => n.id === id);
const ringOf = (series: any, id: string) =>
  svgOf(dataOf(series, id).symbol).match(/stroke="(#[0-9a-f]+)" stroke-width="4"/)![1];

describe("a network device", () => {
  it("is a rounded square with a switch glyph, not the host's server glyph", () => {
    const series = draw([LEAF, SERVER]);

    expect(svgOf(dataOf(series, "net:leaf-3").symbol)).toContain(
      '<rect x="2" y="7" width="20" height="10"',
    );
    expect(svgOf(dataOf(series, "net:leaf-3").symbol)).not.toContain('r="24"');
    expect(svgOf(dataOf(series, "host:srv-1").symbol)).not.toContain('<rect x="2" y="7"');
  });

  it("takes its ring from the state and the dashed amber ring from a suspect", () => {
    const rings = (["failing", "warning", "ok", "unknown"] as const).map((state) =>
      ringOf(draw([{ ...LEAF, state }]), "net:leaf-3"),
    );
    const suspect = svgOf(dataOf(draw([{ ...LEAF, suspect: true }]), "net:leaf-3").symbol);

    expect(rings[0]).toBe("#f5222d");
    expect(rings[2]).toBe("#52c41a");
    expect(new Set(rings.slice(0, 3)).size).toBe(3);
    expect(suspect).toContain('stroke-dasharray="5 3"');
    expect(suspect).toContain(`stroke="${cssToken("--color-amber-400", "#fbbf24")}"`);
  });

  it("renders its reasons as sentences, with chassis id, address and the neighbours left out", () => {
    const tooltip = dataOf(
      draw([
        {
          ...SPINE,
          state: "failing",
          chassis_id: "aa:bb:cc",
          address: "10.0.0.1",
          reasons: ["seen_down_by:8", "isolated", "cables_down:1/4"],
          more: 3,
        },
      ]),
      "net:spine-1",
    ).tooltip.formatter;

    expect(tooltip).toContain("<strong>spine-1</strong>");
    expect(tooltip).toContain("Network device");
    expect(tooltip).toContain("Seen down by 8 neighbors");
    expect(tooltip).toContain("Isolated");
    expect(tooltip).toContain("1 of 4 links down");
    expect(tooltip).toContain("aa:bb:cc");
    expect(tooltip).toContain("10.0.0.1");
    expect(tooltip).toContain("3 more");
    expect(tooltip).not.toContain("seen_down_by");
    expect(tooltip).not.toContain("cables_down");
  });

  it("says 'neighbor' for one, and keeps an unknown reason as sent, escaped", () => {
    const tooltip = dataOf(
      draw([{ ...SPINE, reasons: ["seen_down_by:1", "<b>odd</b>"] }]),
      "net:spine-1",
    ).tooltip.formatter;

    expect(tooltip).toContain("Seen down by 1 neighbor<");
    expect(tooltip).toContain("&lt;b&gt;odd&lt;/b&gt;");
  });

  it("leaves chassis id, address and the left-out count off when it has none", () => {
    const tooltip = dataOf(draw([SPINE]), "net:spine-1").tooltip.formatter;

    expect(tooltip).not.toContain("Chassis");
    expect(tooltip).not.toContain("Address");
    expect(tooltip).not.toContain("more");
  });
});

describe("a host's left-out count", () => {
  it("counts unhealthy neighbors and attached hosts, not pods", () => {
    const tooltip = dataOf(draw([{ ...SERVER, more: 1 }]), "host:srv-1").tooltip.formatter;

    expect(tooltip).toContain("1 more unhealthy neighbor or attached host not shown");
    expect(tooltip).not.toContain("pod");
  });
});

describe("the layered layout with network devices", () => {
  it("puts hosts, then edge devices, then the other devices, in columns after the graph", () => {
    const series = draw([SPINE, LEAF, SERVER]);
    const x = (id: string) => dataOf(series, id).x;

    expect(x("orders")).toBeLessThan(x("host:srv-1"));
    expect(x("host:srv-1")).toBeLessThan(x("net:leaf-3"));
    expect(x("net:leaf-3")).toBeLessThan(x("net:spine-1"));
  });

  it("puts every edge device in one column and every other device in another", () => {
    const leaf2 = { ...LEAF, id: "net:leaf-2", label: "leaf-2" };
    const spine2 = { ...SPINE, id: "net:spine-2", label: "spine-2" };
    const series = draw([SPINE, spine2, LEAF, leaf2, SERVER]);
    const x = (id: string) => dataOf(series, id).x;

    expect(x("net:leaf-3")).toBe(x("net:leaf-2"));
    expect(x("net:spine-1")).toBe(x("net:spine-2"));
    expect(x("net:leaf-3")).not.toBe(x("net:spine-1"));
  });

  it("leaves no empty column when the response draws no edge device", () => {
    const series = draw([SPINE, SERVER]);
    const x = (id: string) => dataOf(series, id).x;

    expect(x("net:spine-1") - x("host:srv-1")).toBeCloseTo(x("host:srv-1") - x("orders"));
  });
});

const CABLE_DOWN: InfraEdge = {
  from: "net:leaf-3",
  to: "net:spine-1",
  kind: "cabled",
  cables: 4,
  down: 1,
};

describe("a cable", () => {
  const CABLE = (over: Partial<InfraEdge> = {}): InfraEdge => ({
    from: "net:leaf-3",
    to: "net:spine-1",
    kind: "cabled",
    cables: 4,
    down: 0,
    ...over,
  });
  const cableOf = (edge: InfraEdge) =>
    draw([SPINE, LEAF], [edge]).links.find((l: any) => l.source === "net:leaf-3");

  it("is a solid line with no arrow", () => {
    const link = cableOf(CABLE());

    expect(link.symbol).toEqual(["none", "none"]);
    expect(link.lineStyle).toMatchObject({ width: INFRA_EDGE_WIDTH, type: "solid" });
    expect(link.emphasis.lineStyle.type).toBe("solid");
  });

  it("keeps its cable and down counts into the chart data", () => {
    expect(cableOf(CABLE({ cables: 4, down: 2 }))).toMatchObject({ cables: 4, down: 2 });
  });

  it("takes the failing colour only while a cable is down", () => {
    const up = cableOf(CABLE({ down: 0 })).lineStyle.color;
    const down = cableOf(CABLE({ down: 1 })).lineStyle.color;

    expect(down).not.toBe(up);
    expect(cableOf(CABLE({ down: 1 })).emphasis.lineStyle.color).toBe(down);
    expect(down).toBe("#f5222d");
  });

  it("bends a cable between two devices of one column, so it misses the ones between", () => {
    const spine = (n: number) => ({ ...SPINE, id: `net:spine-${n}`, label: `spine-${n}` });
    const cable = (from: string, to: string): InfraEdge => ({
      from,
      to,
      kind: "cabled",
      cables: 1,
      down: 0,
    });
    const series = draw(
      [spine(1), spine(2), spine(3), LEAF],
      [cable("net:spine-1", "net:spine-3"), cable("net:leaf-3", "net:spine-2")],
    );
    const curveOf = (source: string, target: string) =>
      series.links.find((l: any) => l.source === source && l.target === target).lineStyle.curveness;

    expect(curveOf("net:spine-1", "net:spine-3")).toBe(INFRA_CURVENESS);
    expect(curveOf("net:leaf-3", "net:spine-2")).toBe(0);
  });

  it("stays solid, arrowless and red on hover, and only while a cable is down", () => {
    const edge = (down: number) => ({
      from: "net:leaf-3",
      to: "net:spine-1",
      edge_kind: "cabled",
      down,
    });
    const colorOf = (down: number, hovered: string | null) =>
      hoverLinks(
        [edge(down)],
        hovered,
        drawnLineStyles(draw([SPINE, LEAF], [CABLE({ down })]).links),
      )[0];

    for (const hovered of ["net:leaf-3", "net:host-9", null]) {
      expect(colorOf(2, hovered).lineStyle.color).toBe("#f5222d");
    }
    expect(colorOf(2, "net:leaf-3").symbol).toEqual(["none", "none"]);
    expect(colorOf(2, "net:leaf-3").lineStyle.type).toBe("solid");
    expect(colorOf(0, "net:leaf-3").lineStyle.color).not.toBe("#f5222d");
  });

  it("uses the same failing colour in the chart data and on hover, dark mode included", () => {
    for (const dark of [false, true]) {
      const links = convertServiceGraphToNetwork(
        response([SPINE, LEAF], [CABLE_DOWN]),
        "layered",
        undefined,
        dark,
      ).options.series[0].links;
      const drawn = links.find((l: any) => l.source === "net:leaf-3").lineStyle.color;
      const hover = { from: "net:leaf-3", to: "net:spine-1", edge_kind: "cabled", down: 1 };

      expect(hoverLinks([hover], "net:leaf-3", drawnLineStyles(links))[0].lineStyle.color).toBe(
        drawn,
      );
    }
  });

  it("says how many of its links are down", () => {
    expect(cableLinksText(gt, 4, 2)).toBe("2 of 4 links down");
    expect(cableLinksText(gt, 1, 1)).toBe("1 of 1 link down");
    expect(cableLinksText(gt, 4, 0)).toBe("0 of 4 links down");
  });
});
