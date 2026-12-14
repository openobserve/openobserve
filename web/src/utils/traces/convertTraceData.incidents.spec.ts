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

import { describe, expect, it, vi } from "vitest";
import "@/locales";
import {
  convertServiceGraphToNetwork,
  convertServiceGraphToTree,
  STILL_EDGE_CAP,
} from "./convertTraceData";
import * as echarts from "echarts";
import serviceGraphSource from "@/plugins/traces/ServiceGraph.vue?raw";
import { dedupeHoverEdges, hoverLinks } from "@/plugins/traces/composables/useGraphEdgeHover";

// The vendor logos are fetched assets, absent from a clean checkout.
vi.mock("./modelVendorLogo", () => ({
  resolveModelVendorLogo: () => "data:image/png;base64,AAAA",
}));

const svgOf = (symbol: string) =>
  atob(symbol.replace(/^image:\/\/data:image\/svg\+xml;base64,/, ""));

const node = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  label: id,
  requests: 100,
  errors: 0,
  error_rate: 0,
  ...extra,
});
const edge = (from: string | null, to: string, extra: Record<string, unknown> = {}) => ({
  from,
  to,
  total_requests: 100,
  failed_requests: 0,
  ...extra,
});

const graph = {
  nodes: [
    node("web"),
    node("payments", { error_rate: 40, requests: 10, errors: 4 }),
    node("ledger", { no_traffic: true, requests: 0 }),
  ],
  edges: [
    edge("web", "payments"),
    edge("payments", "ledger", { no_traffic: true, total_requests: 0 }),
  ],
};

const network = (overlay = {}) =>
  convertServiceGraphToNetwork(
    graph,
    "layered",
    undefined,
    false,
    undefined,
    1200,
    700,
    false,
    overlay,
  ).options.series[0];
const dataOf = (id: string) => network().data.find((n: any) => n.id === id);
const linkTo = (target: string) => network().links.find((l: any) => l.target === target);

describe("a node with no traffic in the window", () => {
  it("shows the reason in its tooltip, and none of its zero numbers", () => {
    const tooltip = dataOf("ledger").tooltip.formatter;
    expect(tooltip).toContain("No traffic in the window");
    expect(tooltip).not.toContain("Requests");
    expect(dataOf("web").tooltip.formatter).toContain("Requests");
    expect(dataOf("web").tooltip.formatter).not.toContain("No traffic");
  });

  it("draws its call like every other call edge", () => {
    expect(linkTo("ledger").lineStyle).toEqual(linkTo("payments").lineStyle);
  });
});

describe("edges that never animate", () => {
  const overlay = {
    incidentLinks: [
      { source: "payments", target: "web", kind: "likely_cause" as const },
      { source: "web", target: "payments", kind: "possibly_related" as const },
    ],
  };

  it("marks both kinds of incident link, and no call edge", () => {
    const links = network(overlay).links.filter((l: any) => l.is_incident_link);
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.lineStyle.cap).toBe(STILL_EDGE_CAP);
      expect(link.emphasis.lineStyle.cap).toBe(STILL_EDGE_CAP);
    }
    expect(linkTo("payments").lineStyle.cap).toBeUndefined();
  });

  describe("the flow animation rule", () => {
    const rule = [
      ...serviceGraphSource.matchAll(
        /\.graph-container :deep\((svg path\[[^\]]+\]:not\(\[[^\]]+\]\))\)/g,
      ),
    ]
      .map((m) => m[1])
      .join(", ");
    const rendered = (hovered?: string) => {
      const { options } = convertServiceGraphToNetwork(
        graph,
        "layered",
        undefined,
        false,
        undefined,
        1200,
        700,
        false,
        overlay,
      );
      const chart = echarts.init(null as any, null, {
        renderer: "svg",
        ssr: true,
        width: 1200,
        height: 700,
      });
      try {
        chart.setOption(options);
        if (hovered) {
          // A hover replaces the links the way ServiceGraph does, incident links last.
          const incidentLinks = options.series[0].links.filter((l: any) => l.is_incident_link);
          const callLinks = hoverLinks(dedupeHoverEdges(graph.edges), hovered);
          chart.setOption({ series: [{ links: [...callLinks, ...incidentLinks] }] });
        }
        const host = document.createElement("div");
        host.innerHTML = chart.renderToSVGString();
        return {
          dashed: host.querySelectorAll('path[stroke-dasharray], path[style*="stroke-dasharray"]')
            .length,
          animated: host.querySelectorAll(rule).length,
        };
      } finally {
        chart.dispose();
      }
    };

    it("leaves the drawn dashed incident link still", () => {
      expect(rule).toContain("svg path[stroke-dasharray]");
      expect(rendered()).toEqual({ dashed: 1, animated: 0 });
    });

    it("still animates the dashed call edges of a hovered node", () => {
      expect(rendered("payments")).toEqual({ dashed: 3, animated: 2 });
    });
  });
});

describe("the ring of a node with no traffic", () => {
  it("reads the semantic border token, not a grey ramp step", () => {
    const root = document.documentElement.style;
    root.setProperty("--color-border-strong", "#112233");
    root.setProperty("--color-grey-400", "#445566");
    try {
      expect(svgOf(dataOf("ledger").symbol)).toContain('stroke="#112233"');
      expect(svgOf(dataOf("ledger").symbol)).not.toContain("#445566");
      expect(svgOf(dataOf("web").symbol)).not.toContain('stroke="#112233"');
      const tree = convertServiceGraphToTree(graph, "horizontal", false).options.series[0].data;
      const flatten = (items: any[]): any[] =>
        items.flatMap((i) => [i, ...flatten(i.children ?? [])]);
      const ledger = flatten(tree).find((i) => i.name === "ledger");
      expect(svgOf(ledger.symbol)).toContain('stroke="#112233"');
    } finally {
      root.removeProperty("--color-border-strong");
      root.removeProperty("--color-grey-400");
    }
  });
});

describe("incident badges and links in graph view", () => {
  const overlay = {
    badges: new Map([["payments", { count: 2, severity: "P1" as const }]]),
    incidentLinks: [
      { source: "payments", target: "web", kind: "likely_cause" as const },
      { source: "web", target: "payments", kind: "possibly_related" as const },
      { source: "payments", target: "missing", kind: "likely_cause" as const },
    ],
  };

  it("draws a count and the highest severity on the node, and widens the symbol for it", () => {
    const plain = dataOf("payments");
    const badged = network(overlay).data.find((n: any) => n.id === "payments");
    expect(svgOf(badged.symbol)).toContain(">P1<");
    expect(svgOf(badged.symbol)).toContain(">2<");
    expect(svgOf(plain.symbol)).not.toContain(">P1<");
    expect(badged.symbolSize).toBeGreaterThan(plain.symbolSize);
    expect(badged.tooltip.formatter).toContain("2 incidents, highest P1");
  });

  it("draws a likely cause as a curved arrow and a possibly related link dashed without one", () => {
    const links = network(overlay).links.filter((l: any) => l.is_incident_link);
    expect(links).toHaveLength(2);
    const [cause, related] = links;
    expect(cause).toMatchObject({ source: "payments", target: "web", symbol: ["none", "arrow"] });
    expect(cause.lineStyle.type).toBe("solid");
    expect(cause.lineStyle.curveness).toBeGreaterThan(0);
    expect(related).toMatchObject({ source: "web", target: "payments", symbol: ["none", "none"] });
    expect(related.lineStyle.type).toEqual([6, 5]);
  });

  describe("on a node drawn with a branded model symbol", () => {
    const modelGraph = {
      nodes: [node("gpt-4o", { service_type: "model" })],
      edges: [],
    };
    const modelSymbol = (count: number) =>
      (
        convertServiceGraphToNetwork(
          modelGraph,
          "layered",
          undefined,
          false,
          undefined,
          1200,
          700,
          false,
          { badges: new Map([["gpt-4o", { count, severity: "P2" as const }]]) },
        ).options.series[0].data[0] as any
      ).symbol as string;

    it("draws the badge on the logo", () => {
      const svg = svgOf(modelSymbol(3));
      expect(svg).toContain("<image");
      expect(svg).toContain(">P2<");
      expect(svg).toContain(">3<");
    });
  });

  it("writes a count past the cap as a cap marker, never a smaller number", () => {
    const badge = (count: number) =>
      svgOf(
        network({ badges: new Map([["payments", { count, severity: "P1" as const }]]) }).data.find(
          (n: any) => n.id === "payments",
        ).symbol,
      );
    expect(badge(99)).toContain(">99<");
    expect(badge(100)).toContain(">99+<");
    expect(badge(100)).not.toContain(">99<");
  });

  it("reads the badge text colour from a semantic token", () => {
    const root = document.documentElement.style;
    root.setProperty("--color-text-inverse", "#abcdef");
    try {
      const withBadge = network({
        badges: new Map([["payments", { count: 1, severity: "P1" as const }]]),
      }).data.find((n: any) => n.id === "payments");
      expect(svgOf(withBadge.symbol)).toContain('fill="#abcdef"');
    } finally {
      root.removeProperty("--color-text-inverse");
    }
  });

  it("draws no incident mark when the overlay is empty", () => {
    expect(network().links.some((l: any) => l.is_incident_link)).toBe(false);
  });
});
