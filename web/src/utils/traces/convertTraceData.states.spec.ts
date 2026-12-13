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
import { convertServiceGraphToNetwork, convertServiceGraphToTree } from "./convertTraceData";
import { hoverLinks } from "@/plugins/traces/composables/useGraphEdgeHover";
import { SILENT_EDGE_DASH, SILENT_EDGE_WIDTH, STILL_EDGE_CAP } from "./serviceGraphStates";
import serviceGraphSource from "@/plugins/traces/ServiceGraph.vue?raw";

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
    node("payments", { state: "silent", error_rate: 40, requests: 10, errors: 4 }),
    node("batch", { state: "silent", remembered: true, requests: 0 }),
    node("nightly", { state: "idle", remembered: true, requests: 0 }),
    node("cron", { state: "idle", remembered: false }),
  ],
  edges: [
    edge("web", "payments", { state: "silent" }),
    edge("web", "batch", { state: "silent", remembered: true, total_requests: 0 }),
    edge("web", "nightly", { state: "idle", remembered: true, total_requests: 0 }),
    edge("web", "cron", { state: "idle", remembered: false }),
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

describe("silent and idle marks in graph view", () => {
  it("draws a silent edge thin and dotted, and a normal edge as before", () => {
    expect(linkTo("payments").lineStyle).toMatchObject({
      width: SILENT_EDGE_WIDTH,
      type: SILENT_EDGE_DASH,
    });
    expect(linkTo("payments").emphasis.lineStyle).toMatchObject({ type: SILENT_EDGE_DASH });
    expect(linkTo("cron").lineStyle).toMatchObject({ width: 4, type: "solid", opacity: 0.6 });
  });

  it("fades a silent node's icon and writes 'silent' under its name", () => {
    const silent = dataOf("payments");
    expect(svgOf(silent.symbol)).toContain('opacity="0.3"');
    expect(svgOf(dataOf("web").symbol)).not.toContain('opacity="0.3"');
    expect(network().label.formatter).toBeTypeOf("function");
    expect(silent.label.formatter({ data: silent })).toBe("{name|payments}\n{silent|silent}");
    expect(dataOf("web").label.formatter).toBeUndefined();
  });

  it("keeps a silent node's tier colour, and greys the ring when it has no calls", () => {
    expect(svgOf(dataOf("payments").symbol)).not.toContain('stroke="#9ca3af"');
    expect(svgOf(dataOf("batch").symbol)).toContain('stroke="#9ca3af"');
    expect(svgOf(dataOf("web").symbol)).not.toContain('stroke="#9ca3af"');
  });

  it("fades a remembered idle item, and draws a live idle one as today", () => {
    expect(dataOf("nightly").itemStyle.opacity).toBe(0.35);
    expect(linkTo("nightly").lineStyle.opacity).toBe(0.25);
    expect(dataOf("cron").itemStyle.opacity).toBe(1);
    expect(linkTo("cron").lineStyle.opacity).toBe(0.6);
  });

  it("says silent in the node tooltip", () => {
    expect(dataOf("payments").tooltip.formatter).toContain("Silent");
    expect(dataOf("web").tooltip.formatter).not.toContain("Silent");
  });
});

describe("silent and idle marks in tree view", () => {
  const roots = () => convertServiceGraphToTree(graph, "horizontal", false).options.series[0].data;
  const flatten = (items: any[]): any[] => items.flatMap((i) => [i, ...flatten(i.children ?? [])]);
  const find = (items: any[], name: string): any => flatten(items).find((i) => i.name === name);

  it("marks a silent node, and leaves its edge as every other tree edge", () => {
    const payments = find(roots(), "payments");
    expect(payments.label.formatter({ name: "payments" })).toBe("{name|payments}\n{silent|silent}");
    expect(svgOf(payments.symbol)).toContain('opacity="0.3"');
    expect(payments.lineStyle).toEqual(find(roots(), "cron").lineStyle);
    expect(payments.lineStyle.width).toBe(2);
  });

  it("fades a remembered idle node", () => {
    expect(find(roots(), "nightly").itemStyle.opacity).toBe(0.35);
    expect(find(roots(), "cron").itemStyle.opacity).toBeUndefined();
  });
});

describe("hover on silent edges", () => {
  const edges = graph.edges.map((e) => ({ ...e }));

  it("leaves a silent edge dotted while a node is hovered", () => {
    const [silent] = hoverLinks(edges, "payments");
    expect(silent.lineStyle).toMatchObject({ width: SILENT_EDGE_WIDTH, type: SILENT_EDGE_DASH });
    const rest = hoverLinks(edges, null)[0];
    expect(rest.lineStyle.type).toEqual(SILENT_EDGE_DASH);
  });

  it("still dashes the live edges next to the hovered node", () => {
    const links = hoverLinks(edges, "cron");
    expect(links[3].lineStyle).toMatchObject({ width: 4, type: "dashed", opacity: 1 });
    expect(links[1].lineStyle.type).toEqual(SILENT_EDGE_DASH);
  });
});

describe("edges that never animate", () => {
  const overlay = {
    incidentLinks: [
      { source: "payments", target: "web", kind: "likely_cause" as const },
      { source: "web", target: "payments", kind: "possibly_related" as const },
    ],
  };

  it("marks a silent edge, and no live one, with the round cap", () => {
    expect(linkTo("payments").lineStyle.cap).toBe(STILL_EDGE_CAP);
    expect(linkTo("payments").emphasis.lineStyle.cap).toBe(STILL_EDGE_CAP);
    expect(linkTo("cron").lineStyle.cap).toBeUndefined();
    expect(linkTo("cron").emphasis.lineStyle.cap).toBeUndefined();
  });

  it("marks both kinds of incident link", () => {
    const links = network(overlay).links.filter((l: any) => l.is_incident_link);
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.lineStyle.cap).toBe(STILL_EDGE_CAP);
      expect(link.emphasis.lineStyle.cap).toBe(STILL_EDGE_CAP);
    }
  });

  it("keeps the mark on a silent edge while a node is hovered, and off a live one", () => {
    const edges = graph.edges.map((e) => ({ ...e }));
    const links = hoverLinks(edges, "cron");
    expect(links[0].lineStyle.cap).toBe(STILL_EDGE_CAP);
    expect(links[3].lineStyle.cap).toBeUndefined();
  });

  describe("the flow animation rule", () => {
    const rule = serviceGraphSource.match(
      /\.graph-container :deep\((svg path\[stroke-dasharray\]:not\(\[[^\]]+\]\))\)/,
    );
    const animated = (markup: string) => {
      const host = document.createElement("div");
      host.innerHTML = `<svg>${markup}</svg>`;
      return host.querySelectorAll(rule![1]).length;
    };

    it("skips a marked path whatever its dash became under zoom", () => {
      expect(rule).not.toBeNull();
      expect(animated('<path stroke-dasharray="2,4" stroke-linecap="round" />')).toBe(0);
      expect(animated('<path stroke-dasharray="1.6,3.2" stroke-linecap="round" />')).toBe(0);
      expect(animated('<path stroke-dasharray="9,7.5" stroke-linecap="round" />')).toBe(0);
    });

    it("still animates a dashed hover edge, at any scale", () => {
      expect(animated('<path stroke-dasharray="14,8" />')).toBe(1);
      expect(animated('<path stroke-dasharray="28,16" />')).toBe(1);
    });

    it("no longer reads the dash values", () => {
      expect(serviceGraphSource).not.toContain('stroke-dasharray="2,4"');
      expect(serviceGraphSource).not.toContain('stroke-dasharray="6,5"');
    });
  });
});

describe("the ring of a node with no calls", () => {
  it("reads the semantic border token, not a grey ramp step", () => {
    const root = document.documentElement.style;
    root.setProperty("--color-border-strong", "#112233");
    root.setProperty("--color-grey-400", "#445566");
    try {
      expect(svgOf(dataOf("batch").symbol)).toContain('stroke="#112233"');
      expect(svgOf(dataOf("batch").symbol)).not.toContain("#445566");
      const tree = convertServiceGraphToTree(graph, "horizontal", false).options.series[0].data;
      const flatten = (items: any[]): any[] =>
        items.flatMap((i) => [i, ...flatten(i.children ?? [])]);
      const batch = flatten(tree).find((i) => i.name === "batch");
      expect(svgOf(batch.symbol)).toContain('stroke="#112233"');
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
      nodes: [node("gpt-4o", { service_type: "model", state: "silent" })],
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

    it("draws the badge on the logo, and fades the logo when silent", () => {
      const svg = svgOf(modelSymbol(3));
      expect(svg).toContain("<image");
      expect(svg).toContain(">P2<");
      expect(svg).toContain(">3<");
      expect(svg).toContain('opacity="0.3"');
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

  it("reads the badge text and silent word colours from semantic tokens", () => {
    const root = document.documentElement.style;
    root.setProperty("--color-text-inverse", "#abcdef");
    root.setProperty("--color-text-muted", "#123456");
    try {
      const withBadge = network({
        badges: new Map([["payments", { count: 1, severity: "P1" as const }]]),
      }).data.find((n: any) => n.id === "payments");
      expect(svgOf(withBadge.symbol)).toContain('fill="#abcdef"');
      expect(dataOf("payments").label.rich.silent.color).toBe("#123456");
    } finally {
      root.removeProperty("--color-text-inverse");
      root.removeProperty("--color-text-muted");
    }
  });

  it("draws no incident mark when the overlay is empty", () => {
    expect(network().links.some((l: any) => l.is_incident_link)).toBe(false);
  });
});
