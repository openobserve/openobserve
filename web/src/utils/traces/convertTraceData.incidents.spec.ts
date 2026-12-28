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
  QUIET_EDGE_OPACITY,
  STILL_EDGE_CAP,
} from "./convertTraceData";
import * as echarts from "echarts";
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

describe("the rate and health of a call", () => {
  const failing = {
    ...graph,
    edges: [
      edge("web", "payments", { total_requests: 720, failed_requests: 295 }),
      edge("payments", "ledger", { total_requests: 40 }),
    ],
  };
  const links = (overlay = {}) =>
    convertServiceGraphToNetwork(
      failing,
      "layered",
      undefined,
      false,
      undefined,
      1200,
      700,
      false,
      overlay,
    ).options.series[0].links;
  const colour = (link: any) => link.lineStyle.color;

  it("labels each line with its rate and colours the failing one", () => {
    const [bad, good] = links({ windowMinutes: 10 });
    expect(bad.label).toMatchObject({ show: true, formatter: "72/min" });
    expect(good.label.formatter).toBe("4.0/min");
    expect(colour(bad)).not.toBe(colour(good));
    expect(bad.emphasis.lineStyle.color).toBe(colour(bad));
  });

  it("leaves the lines as they were without a window, as on the Traces page", () => {
    const [bad, good] = links();
    expect(bad.label).toEqual({ show: false });
    expect(colour(bad)).toBe(colour(good));
  });
});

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
    const rendered = () => {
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
        const host = document.createElement("div");
        host.innerHTML = chart.renderToSVGString();
        return host;
      } finally {
        chart.dispose();
      }
    };

    it("leaves the drawn dashed incident link still, by its cap alone", () => {
      const host = rendered();
      const dashed = host.querySelectorAll(
        'path[stroke-dasharray], path[style*="stroke-dasharray"]',
      );
      expect(dashed).toHaveLength(1);
      expect(host.querySelectorAll(rule)).toHaveLength(0);

      dashed[0].removeAttribute("stroke-linecap");
      expect(host.querySelectorAll(rule)).toHaveLength(1);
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

describe("call edges in an incident view", () => {
  const chain = {
    nodes: [node("web"), node("payments"), node("ledger"), node("audit")],
    edges: [edge("web", "payments"), edge("payments", "ledger"), edge("ledger", "audit")],
  };
  const opacities = (overlay = {}) =>
    convertServiceGraphToNetwork(
      chain,
      "layered",
      undefined,
      false,
      undefined,
      1200,
      700,
      false,
      overlay,
    )
      .options.series[0].links.filter((l: any) => !l.is_incident_link)
      .map((l: any) => `${l.source}>${l.target} ${l.lineStyle.opacity}`);

  it("fades edges that touch no incident, and keeps every edge as is without one", () => {
    const badges = new Map([["payments", { count: 1, severity: "P1" as const }]]);
    expect(opacities({ badges })).toEqual([
      "web>payments 0.6",
      "payments>ledger 0.6",
      `ledger>audit ${QUIET_EDGE_OPACITY}`,
    ]);
    expect(opacities()).toEqual(["web>payments 0.6", "payments>ledger 0.6", "ledger>audit 0.6"]);
  });
});

describe("a fold node", () => {
  const fold = {
    id: '__group_fold__shared__["a","b"]',
    label: "12 shared services ▸",
    requests: 120,
    errors: 9,
    is_group: true,
    member_count: 12,
    member_health: { critical: 0, warning: 7, degraded: 5, healthy: 0, no_traffic: 0 },
    fold_tooltip: {
      title: "12 shared services",
      tiers: ["7 warning", "5 degraded"],
      connects: "Connected to a, b",
      hint: "Click to show them",
    },
  };
  const drawn = (isDark: boolean, member_health = fold.member_health) =>
    convertServiceGraphToNetwork(
      { nodes: [{ ...fold, member_health }], edges: [] },
      "layered",
      undefined,
      isDark,
    ).options.series[0].data[0] as any;

  it("draws one arc per tier its members are in, in the ring colours, with the count inside", () => {
    const svg = svgOf(drawn(false).symbol);
    const arcs = svg.match(/<circle[^>]*stroke-dasharray[^>]*>/g)!;
    expect(arcs).toHaveLength(2);
    expect(arcs[0]).toContain('stroke="#fa8c16"');
    expect(arcs[1]).toContain('stroke="#faad14"');
    expect(arcs[0]).toContain('stroke-dasharray="54.33 45.67"');
    expect(arcs[1]).toContain('stroke-dashoffset="-58.33"');
    expect(svg).toContain(">12<");
    expect(svg).not.toContain("<g transform");
  });

  it("closes the ring when every member shares a tier, and greys members with no traffic", () => {
    const svg = svgOf(
      drawn(false, { critical: 0, warning: 0, degraded: 0, healthy: 0, no_traffic: 12 }).symbol,
    );
    const arcs = svg.match(/<circle[^>]*stroke-dasharray[^>]*>/g)!;
    expect(arcs).toHaveLength(1);
    expect(arcs[0]).toContain('stroke-dasharray="100 0"');
    expect(arcs[0]).not.toContain('stroke="#52c41a"');
  });

  it("draws on the node disc of each theme", () => {
    expect(svgOf(drawn(false).symbol)).toContain('fill="#ffffff"');
    expect(svgOf(drawn(true).symbol)).toContain('fill="#1a1f2e"');
  });

  it("explains itself in the tooltip instead of request numbers", () => {
    const tip = drawn(false).tooltip.formatter;
    expect(tip).toBe(
      "<strong>12 shared services</strong><br/>7 warning · 5 degraded<br/>Connected to a, b<br/>Click to show them",
    );
  });
});
