// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, it, expect } from "vitest";
import {
  convertTraceData,
  convertTimelineData,
  convertTraceServiceMapData,
  convertServiceGraphToNetwork,
  computeForceLayout,
  forceLabelBelow,
  getServiceIconDataUrl,
  iconSvgForType,
  NETWORK_EDGE_WIDTH,
} from "./convertTraceData";
import { buildSyntheticServiceGraph } from "./__fixtures__/syntheticServiceGraph";
import { TREE_EDGE, TREE_LOOP_REACH, treeEdgeRenderer } from "./treeEdgeSeries";

describe("convertTraceData", () => {
  describe("convertTraceData", () => {
    it("should convert trace data with UTC timezone", () => {
      const props = {
        data: [
          {
            x: [1609459200000, 1609459260000, 1609459320000], // timestamps
            y: [100, 150, 200], // duration values in ms
          },
        ],
      };
      const timezone = "UTC";

      const result = convertTraceData(props, timezone);

      expect(result).toHaveProperty("options");
      expect(result.options).toHaveProperty("series");
      expect(result.options.series).toHaveLength(1);
      expect(result.options.series[0].data).toHaveLength(3);
      expect(result.options.series[0].data[0]).toEqual([1609459200000, 100]);
      expect(result.options.series[0].data[1]).toEqual([1609459260000, 150]);
      expect(result.options.series[0].data[2]).toEqual([1609459320000, 200]);
    });

    it("should convert trace data with non-UTC timezone", () => {
      const props = {
        data: [
          {
            x: [1609459200000],
            y: [100],
          },
        ],
      };
      const timezone = "America/New_York";

      const result = convertTraceData(props, timezone);

      expect(result).toHaveProperty("options");
      expect(result.options.series[0].data).toHaveLength(1);
      // The timestamp should be converted to the specified timezone
      expect(result.options.series[0].data[0][1]).toBe(100);
    });

    it("should handle empty data arrays", () => {
      const props = {
        data: [
          {
            x: [],
            y: [],
          },
        ],
      };
      const timezone = "UTC";

      const result = convertTraceData(props, timezone);

      expect(result.options.series[0].data).toHaveLength(0);
    });

    it("should handle missing y values with default 0", () => {
      const props = {
        data: [
          {
            x: [1609459200000, 1609459260000],
            y: [100], // Only one y value
          },
        ],
      };
      const timezone = "UTC";

      const result = convertTraceData(props, timezone);

      expect(result.options.series[0].data).toHaveLength(2);
      expect(result.options.series[0].data[0]).toEqual([1609459200000, 100]);
      expect(result.options.series[0].data[1]).toEqual([1609459260000, 0]); // Default to 0
    });

    it("should have correct chart configuration", () => {
      const props = {
        data: [{ x: [1609459200000], y: [100] }],
      };
      const timezone = "UTC";

      const result = convertTraceData(props, timezone);

      expect(result.options.backgroundColor).toBe("transparent");
      expect(result.options.xAxis.type).toBe("time");
      expect(result.options.yAxis.type).toBe("value");
      expect(result.options.series[0].type).toBe("scatter");
      expect(result.options.series[0].symbolSize).toBe(5);
      expect(result.options.series[0].itemStyle.color).toBe("#7A80C2");
    });

    it("should have tooltip configuration", () => {
      const props = {
        data: [{ x: [1609459200000], y: [100] }],
      };
      const timezone = "UTC";

      const result = convertTraceData(props, timezone);

      expect(result.options.tooltip.show).toBe(true);
      expect(result.options.tooltip.trigger).toBe("axis");
      expect(result.options.tooltip).toHaveProperty("formatter");
    });

    it("should handle undefined data array", () => {
      const props = {
        data: [
          {
            x: undefined,
            y: undefined,
          },
        ],
      };
      const timezone = "UTC";

      const result = convertTraceData(props, timezone);

      expect(result.options.series[0].data).toHaveLength(0);
    });
  });

  describe("convertTimelineData", () => {
    it("should convert timeline data correctly", () => {
      const props = {
        value: {
          data: [
            { x0: 0, x1: 100, fillcolor: "#ff0000" },
            { x0: 100, x1: 250, fillcolor: "#00ff00" },
            { x0: 250, x1: 300, fillcolor: "#0000ff" },
          ],
        },
      };

      const result = convertTimelineData(props);

      expect(result).toHaveProperty("options");
      expect(result.options.series).toHaveLength(2);

      // First series (transparent baseline)
      expect(result.options.series[0].data).toEqual([0, 100, 250]);
      expect(result.options.series[0].itemStyle.color).toBe("transparent");

      // Second series (colored bars)
      expect(result.options.series[1].data).toHaveLength(3);
      expect(result.options.series[1].data[0].value).toBe(100); // x1 - x0
      expect(result.options.series[1].data[0].itemStyle.color).toBe("#ff0000");
      expect(result.options.series[1].data[1].value).toBe(150); // 250 - 100
      expect(result.options.series[1].data[1].itemStyle.color).toBe("#00ff00");
      expect(result.options.series[1].data[2].value).toBe(50); // 300 - 250
      expect(result.options.series[1].data[2].itemStyle.color).toBe("#0000ff");
    });

    it("should have correct timeline chart configuration", () => {
      const props = {
        value: {
          data: [{ x0: 0, x1: 100, fillcolor: "#ff0000" }],
        },
      };

      const result = convertTimelineData(props);

      expect(result.options.yAxis.type).toBe("category");
      expect(result.options.xAxis.type).toBe("value");
      expect(result.options.series[0].type).toBe("bar");
      expect(result.options.series[0].stack).toBe("Total");
      expect(result.options.series[1].type).toBe("bar");
      expect(result.options.series[1].stack).toBe("Total");
      expect(result.options.series[1].barWidth).toBe("100%");
    });

    it("should have dataZoom configuration", () => {
      const props = {
        value: {
          data: [{ x0: 0, x1: 100, fillcolor: "#ff0000" }],
        },
      };

      const result = convertTimelineData(props);

      expect(result.options.dataZoom).toHaveLength(1);
      expect(result.options.dataZoom[0].type).toBe("slider");
      expect(result.options.dataZoom[0].height).toBe(20);
      expect(result.options.dataZoom[0].bottom).toBe(20);
    });

    it("should handle empty timeline data", () => {
      const props = {
        value: {
          data: [],
        },
      };

      const result = convertTimelineData(props);

      expect(result.options.series[0].data).toHaveLength(0);
      expect(result.options.series[1].data).toHaveLength(0);
    });

    it("should calculate bar widths correctly", () => {
      const props = {
        value: {
          data: [
            { x0: 10, x1: 50, fillcolor: "#aabbcc" },
            { x0: 50, x1: 75, fillcolor: "#ddeeff" },
          ],
        },
      };

      const result = convertTimelineData(props);

      expect(result.options.series[1].data[0].value).toBe(40); // 50 - 10
      expect(result.options.series[1].data[1].value).toBe(25); // 75 - 50
    });
  });

  describe("convertTraceServiceMapData", () => {
    it("should convert service map data with default tree depth", () => {
      const data = [
        {
          name: "Service A",
          children: [{ name: "Service B" }, { name: "Service C" }],
        },
      ];

      const result = convertTraceServiceMapData(data);

      expect(result).toHaveProperty("options");
      expect(result.options.series).toHaveLength(1);
      expect(result.options.series[0].type).toBe("tree");
      expect(result.options.series[0].data).toEqual(data);
      expect(result.options.series[0].initialTreeDepth).toBe(3); // default
    });

    it("should convert service map data with custom tree depth", () => {
      const data = [
        {
          name: "Root",
          children: [{ name: "Child" }],
        },
      ];
      const treeDepth = 5;

      const result = convertTraceServiceMapData(data, treeDepth);

      expect(result.options.series[0].initialTreeDepth).toBe(5);
    });

    it("should have correct tree chart configuration", () => {
      const data = [{ name: "Service" }];

      const result = convertTraceServiceMapData(data);

      expect(result.options.tooltip.show).toBe(false);
      expect(result.options.series[0].symbolSize).toBe(30);
      expect(result.options.series[0].label.position).toBe("bottom");
      expect(result.options.series[0].label.verticalAlign).toBe("bottom");
      expect(result.options.series[0].label.distance).toBe(26);
      expect(result.options.series[0].label.fontSize).toBe(12);
    });

    it("should handle empty service map data", () => {
      const data: any[] = [];

      const result = convertTraceServiceMapData(data);

      expect(result.options.series[0].data).toEqual([]);
    });

    it("should handle tree depth of 0", () => {
      const data = [{ name: "Service" }];
      const treeDepth = 0;

      const result = convertTraceServiceMapData(data, treeDepth);

      expect(result.options.series[0].initialTreeDepth).toBe(0);
    });
  });

  describe("convertServiceGraphToNetwork", () => {
    // Layered layout must preserve the agent hierarchy's DEPTH:
    // service(0) → agent(1) → model/tool(2). The old code pinned every node with
    // a service_type to the max rank, collapsing agent→model so a model (gpt-4o)
    // jumped up to the agent's column and its edge looked like it came from the
    // parent app. GenAI kinds must keep their BFS depth. (agent-graph regression)
    it("keeps model/tool one rank deeper than their agent in layered layout", () => {
      const graphData = {
        nodes: [
          { id: "crewai-app", label: "crewai-app", service_type: "service", requests: 13 },
          { id: "ResearchCrew", label: "ResearchCrew", service_type: "agent", requests: 4 },
          { id: "gpt-4o", label: "gpt-4o", service_type: "model", requests: 6 },
          { id: "web_scraper", label: "web_scraper", service_type: "tool", requests: 1 },
        ],
        edges: [
          { from: null, to: "crewai-app", total_requests: 13 },
          { from: "crewai-app", to: "ResearchCrew", total_requests: 4, connection_type: "agent" },
          { from: "ResearchCrew", to: "gpt-4o", total_requests: 6, connection_type: "model" },
          { from: "ResearchCrew", to: "web_scraper", total_requests: 1, connection_type: "tool" },
        ],
      };
      const res = convertServiceGraphToNetwork(
        graphData as any,
        "layered",
        new Map(),
        true,
        undefined,
        1200,
        700,
        true,
      );
      const data = res.options.series[0].data;
      const x = (id: string) => data.find((n: any) => n.id === id)!.x;
      // Strictly increasing depth: app < agent < model, app < agent < tool.
      expect(x("crewai-app")).toBeLessThan(x("ResearchCrew"));
      expect(x("ResearchCrew")).toBeLessThan(x("gpt-4o"));
      expect(x("ResearchCrew")).toBeLessThan(x("web_scraper"));
      // Model and tool share the same (deepest) rank → same column.
      expect(x("gpt-4o")).toBe(x("web_scraper"));
      // The gpt-4o link originates at the agent, never the parent app.
      const links = res.options.series[0].links || [];
      expect(links.find((l: any) => l.target === "gpt-4o")?.source).toBe("ResearchCrew");
    });

    it("escapes service names in the node tooltip", () => {
      const name = "<img src=x onerror=alert(1)>";
      const res = convertServiceGraphToNetwork(
        { nodes: [{ id: name, label: name, requests: 1, errors: 0 }], edges: [] },
        "force",
      );
      const formatter = res.options.series[0].data[0].tooltip.formatter;
      expect(formatter).toContain("&lt;img src=x onerror=alert(1)&gt;");
      expect(formatter).not.toContain("<img");
    });

    it("should convert service graph to network format", () => {
      const graphData = {
        nodes: [
          { id: "service-a", name: "Service A", value: 100 },
          { id: "service-b", name: "Service B", value: 50 },
        ],
        edges: [{ from: "service-a", to: "service-b", total_requests: 75 }],
      };

      const result = convertServiceGraphToNetwork(graphData);

      expect(result).toHaveProperty("options");
      expect(result.options.series).toHaveLength(1);
      expect(result.options.series[0].type).toBe("graph");
      expect(result.options.series[0].layout).toBe("none");
    });

    it("should have correct network graph configuration", () => {
      const graphData = {
        nodes: [{ id: "service-a", name: "Service A", value: 100 }],
        edges: [],
      };

      const result = convertServiceGraphToNetwork(graphData);

      // Pan + wheel-zoom, bounded by scaleLimit so it can't run away.
      expect(result.options.series[0].roam).toBe(true);
      expect(result.options.series[0].scaleLimit).toBeTruthy();
      expect(result.options.series[0].label.show).toBe(true);
      expect(result.options.series[0].draggable).toBe(false);
      expect(result.options.series[0].focusNodeAdjacency).toBe(true);
    });

    it("should handle empty network data", () => {
      const graphData = {
        nodes: [],
        edges: [],
      };

      const result = convertServiceGraphToNetwork(graphData);

      expect(result.options.series[0].data).toBeDefined();
      expect(result.options.series[0].links).toBeDefined();
    });

    it("should configure tooltip for network graph", () => {
      const graphData = {
        nodes: [{ id: "service-a", name: "Service A", value: 100 }],
        edges: [],
      };

      const result = convertServiceGraphToNetwork(graphData);

      expect(result.options.tooltip).toBeDefined();
      expect(result.options.tooltip.trigger).toBe("item");
      expect(result.options.tooltip.triggerOn).toBe("mousemove");
    });

    it("should handle nodes with complex metrics", () => {
      const graphData = {
        nodes: [
          {
            id: "service-a",
            name: "Service A",
            value: 100,
            errors: 5,
          },
        ],
        edges: [],
      };

      const result = convertServiceGraphToNetwork(graphData);

      expect(result.options.series[0].data).toBeDefined();
      expect(result.options.series[0].data.length).toBeGreaterThanOrEqual(0);
    });

    it("should handle edges with metrics", () => {
      const graphData = {
        nodes: [
          { id: "service-a", name: "Service A", value: 100 },
          { id: "service-b", name: "Service B", value: 50 },
        ],
        edges: [
          {
            from: "service-a",
            to: "service-b",
            total_requests: 100,
            failed_requests: 2,
          },
        ],
      };

      const result = convertServiceGraphToNetwork(graphData);

      expect(result.options.series[0].links).toBeDefined();
      expect(result.options.series[0].links.length).toBeGreaterThan(0);
    });
  });

  describe("convertServiceGraphToNetwork", () => {
    it("should validate node IDs", () => {
      const graphData = {
        nodes: [
          { id: "valid", label: "valid", requests: 100, errors: 0 },
          { id: null, label: "invalid", requests: 50, errors: 0 },
        ],
        edges: [],
      };

      const result = convertServiceGraphToNetwork(graphData, "force", new Map());

      expect(result.options).toBeDefined();
    });

    it("should handle force layout", () => {
      const graphData = {
        nodes: [
          { id: "a", label: "a", requests: 100, errors: 0, error_rate: 0 },
          { id: "b", label: "b", requests: 50, errors: 0, error_rate: 0 },
        ],
        edges: [{ from: "a", to: "b", total_requests: 50, failed_requests: 0 }],
      };

      const result = convertServiceGraphToNetwork(graphData, "force", new Map());

      expect(result.options).toBeDefined();
      expect(result.options.series[0].type).toBe("graph");
      expect(result.options.series[0].layout).toBe("none");
    });

    it("does not throw on a force layout when an edge references a node not in the node list", () => {
      // A dangling edge endpoint (e.g. from collapse/filtering leaving an edge to
      // a removed node) must not crash computeForceLayout — the force loops read
      // pos.get(endpoint) and a missing endpoint would throw on `.x`.
      const graphData = {
        nodes: [
          { id: "a", label: "a", requests: 100, errors: 0, error_rate: 0 },
          { id: "b", label: "b", requests: 50, errors: 0, error_rate: 0 },
          { id: "c", label: "c", requests: 20, errors: 0, error_rate: 0 },
        ],
        edges: [
          { from: "a", to: "b", total_requests: 50, failed_requests: 0 },
          // 'ghost' is NOT in nodes — this edge's endpoint is missing from pos.
          { from: "a", to: "ghost", total_requests: 10, failed_requests: 0 },
        ],
      };

      expect(() => convertServiceGraphToNetwork(graphData, "force", new Map())).not.toThrow();
    });

    it("should handle circular layout", () => {
      const graphData = {
        nodes: [{ id: "a", label: "a", requests: 100, errors: 0, error_rate: 0 }],
        edges: [],
      };

      const result = convertServiceGraphToNetwork(graphData, "circular", new Map());

      expect(result.options).toBeDefined();
      // Circular uses 'none' layout with manually computed positions
      expect(result.options.series[0].layout).toBe("none");
      expect(result.options.series[0].data[0].x).toBeDefined();
      expect(result.options.series[0].data[0].y).toBeDefined();
    });
  });

  describe("getServiceIconDataUrl", () => {
    function decodeDataUrl(dataUrl: string): string {
      const b64 = dataUrl.replace("data:image/svg+xml;base64,", "");
      return atob(b64);
    }

    it("should return a data URL string", () => {
      const result = getServiceIconDataUrl("my-service", false, "#ff0000");
      expect(result.startsWith("data:image/svg+xml;base64,")).toBe(true);
    });

    it("should produce different output for dark vs light mode", () => {
      const light = getServiceIconDataUrl("my-service", false, "#aaaaaa");
      const dark = getServiceIconDataUrl("my-service", true, "#aaaaaa");
      expect(light).not.toBe(dark);
    });

    it("should embed the borderColor in the SVG", () => {
      const result = getServiceIconDataUrl("svc", false, "#abcdef");
      const svg = decodeDataUrl(result);
      expect(svg).toContain('stroke="#abcdef"');
    });

    it("should use light background color in light mode", () => {
      const result = getServiceIconDataUrl("svc", false, "#000000");
      const svg = decodeDataUrl(result);
      expect(svg).toContain('fill="#ffffff"');
    });

    it("should use dark background color in dark mode", () => {
      const result = getServiceIconDataUrl("svc", true, "#000000");
      const svg = decodeDataUrl(result);
      expect(svg).toContain('fill="#1a1f2e"');
    });

    it("should normalize hyphens to spaces before matching", () => {
      const hyphen = getServiceIconDataUrl("load-generator", false, "#000000");
      const space = getServiceIconDataUrl("load generator", false, "#000000");
      expect(hyphen).toBe(space);
    });

    it("should normalize underscores to spaces before matching", () => {
      const underscore = getServiceIconDataUrl("load_generator", false, "#000000");
      const space = getServiceIconDataUrl("load generator", false, "#000000");
      expect(underscore).toBe(space);
    });

    it("should handle empty string name without throwing", () => {
      const result = getServiceIconDataUrl("", false, "#000000");
      expect(result.startsWith("data:image/svg+xml;base64,")).toBe(true);
    });

    it("should handle undefined-like name without throwing", () => {
      const result = getServiceIconDataUrl(null as any, false, "#000000");
      expect(result.startsWith("data:image/svg+xml;base64,")).toBe(true);
    });

    // Agent nodes carry an animated "radar ping" halo baked INTO their symbol
    // SVG (SMIL <animate> rings), so the effect stays centred on the node and
    // pans/zooms with it. These assertions lock that in — the halo drifting or
    // disappearing is a regression, not a cosmetic tweak.
    it("bakes animated radar-ping rings into the agent symbol", () => {
      const svg = decodeDataUrl(getServiceIconDataUrl("planner", false, "#22c55e", "agent"));
      // Two staggered rings, each with r / opacity / stroke-width animations.
      expect((svg.match(/<circle[^>]*opacity="0"/g) || []).length).toBe(2);
      expect((svg.match(/<animate /g) || []).length).toBe(6);
      expect(svg).toContain('attributeName="r"');
      expect(svg).toContain('repeatCount="indefinite"');
      // Indigo accent, outside the health palette.
      expect(svg).toContain("#6366f1");
    });

    it("centres the agent disc + rings in the padded viewBox (no clip)", () => {
      const svg = decodeDataUrl(getServiceIconDataUrl("planner", true, "#22c55e", "agent"));
      // Padded box so the ring can expand without clipping; disc at its centre.
      expect(svg).toContain('viewBox="0 0 104 104"');
      expect(svg).toContain('cx="52" cy="52"');
      // Max animated radius (46) must stay inside the half-box (52).
      const maxR = Math.max(...[...svg.matchAll(/values="24;(\d+)"/g)].map((m) => Number(m[1])));
      expect(maxR).toBeLessThanOrEqual(52);
    });

    it("does NOT add ping rings or padding to non-agent nodes", () => {
      const svg = decodeDataUrl(getServiceIconDataUrl("payment", false, "#22c55e", "service"));
      expect(svg).toContain('viewBox="0 0 56 56"');
      expect(svg).not.toContain("<animate ");
    });
  });
});

describe("iconSvgForType (authoritative kind icons)", () => {
  it("returns a distinct icon for each inferred kind", () => {
    const db = iconSvgForType("database");
    const queue = iconSvgForType("queue");
    const rpc = iconSvgForType("rpc");
    const external = iconSvgForType("external");
    expect(db).toBeTruthy();
    expect(queue).toBeTruthy();
    expect(rpc).toBeTruthy();
    expect(external).toBeTruthy();
    // Kinds must not all map to the same glyph.
    expect(new Set([db, queue, rpc, external]).size).toBe(4);
  });

  it("returns null for a real service (no inferred type) so regex fallback runs", () => {
    expect(iconSvgForType(undefined)).toBeNull();
    expect(iconSvgForType(null)).toBeNull();
    expect(iconSvgForType("")).toBeNull();
    expect(iconSvgForType("service")).toBeNull();
  });
});

// A tree curve sampled along its cubic, then its arrowhead as drawn at the renderer's identity view.
const curvePoints = (value: number[], withHead = true) => {
  const at = (t: number) =>
    [0, 1].map(
      (k) =>
        (1 - t) ** 3 * value[k] +
        3 * (1 - t) ** 2 * t * value[2 + k] +
        3 * (1 - t) * t ** 2 * value[4 + k] +
        t ** 3 * value[6 + k],
    );
  const head = treeEdgeRenderer("#000")({ context: {} }, { value: (i: number) => value[i] })
    .children[1];
  const curve = Array.from({ length: 41 }, (_, i) => at(i / 40));
  return withHead ? [...curve, ...(head?.shape.points ?? [])] : curve;
};
// How far a curve strays from the straight line between its ends.
const bowDepth = (value: number[]) => {
  const [x0, y0, , , , , x3, y3] = value;
  const length = Math.hypot(x3 - x0, y3 - y0);
  return (
    Math.max(
      ...curvePoints(value, false).map(([x, y]) =>
        Math.abs((x - x0) * (y3 - y0) - (y - y0) * (x3 - x0)),
      ),
    ) / length
  );
};

const isolated = (count: number) => ({
  nodes: Array.from({ length: count }, (_, i) => ({ id: `s${i}`, label: `s${i}`, requests: 1 })),
  edges: [] as { from: string; to: string; total_requests: number }[],
});
// A many-component graph: one star, a chain, a cluster with a two-way pair, pairs and lone nodes.
const defaultLike = () => {
  const graph = isolated(0);
  const add = (id: string) => graph.nodes.push({ id, label: id, requests: 1 });
  const link = (from: string, to: string) => graph.edges.push({ from, to, total_requests: 1 });
  add("api-gateway");
  ["search-api", "notifier", "merge-worker", "ingest-api", "warehouse", "contracts_svc"]
    .concat(["pipeline", "sql-db", "queue", "object-store", "collector"])
    .forEach((id) => (add(id), link("api-gateway", id)));
  ["edge-proxy", "ci-runner", "probe-agent", "mesh-proxy"].forEach((id, i, all) => {
    add(id);
    if (i) link(all[i - 1], id);
  });
  ["auth-service", "billing-worker", "identity", "policy-store"].forEach(add);
  link("auth-service", "identity");
  link("identity", "auth-service");
  link("auth-service", "policy-store");
  link("billing-worker", "auth-service");
  ["dns", "dns-autoscaler", "metrics-agent", "cert-issuer"]
    .concat(["host-exporter", "node-scaler", "log-shipper", "telemetry-agent"])
    .forEach(add);
  [
    ["web-frontend", "cdn-edge"],
    ["mail-relay", "smtp"],
    ["scheduler", "job-runner"],
  ].forEach(([from, to]) => (add(from), add(to), link(from, to)));
  return graph;
};
describe("convertServiceGraphToNetwork layered layout", () => {
  const graph = {
    nodes: [
      { id: "frontend", label: "frontend", requests: 100, errors: 0 },
      { id: "checkout", label: "checkout", requests: 80, errors: 0 },
      {
        id: "redis",
        label: "redis",
        requests: 50,
        errors: 0,
        service_type: "database",
      },
    ],
    edges: [
      { from: "frontend", to: "checkout", total_requests: 80 },
      {
        from: "checkout",
        to: "redis",
        total_requests: 50,
        connection_type: "database",
      },
    ],
  };

  it("places the inferred dependency to the right of the services that call it", () => {
    const opt: any = convertServiceGraphToNetwork(graph, "layered", undefined, true);
    const series = opt.options.series[0];
    const byId: Record<string, any> = {};
    series.data.forEach((n: any) => (byId[n.id] = n));
    // redis (inferred) must be the rightmost.
    expect(byId["redis"].x).toBeGreaterThan(byId["checkout"].x);
    expect(byId["checkout"].x).toBeGreaterThan(byId["frontend"].x);
    expect(byId["redis"].fixed).toBe(true);
  });

  it("keeps the existing directional arrow on edges", () => {
    // edgeSymbol is already set unconditionally by the function; assert we did
    // not regress it while adding the layered branch.
    const opt: any = convertServiceGraphToNetwork(graph, "layered", undefined, true);
    expect(opt.options.series[0].edgeSymbol).toEqual(["none", "arrow"]);
  });

  // Tree View through the converter's positional arguments; the second series holds its curves.
  const drawTree = (
    graph: { nodes: any[]; edges: any[] },
    orientation: "horizontal" | "vertical",
    [width, height, bottomInset] = [1200, 700, 0],
    zoomControls?: { left: number; top: number },
  ) =>
    convertServiceGraphToNetwork(
      graph,
      "layered",
      undefined,
      false,
      undefined,
      width,
      height,
      false,
      {},
      width,
      { orientation, bottomInset, zoomControls },
    ).options.series as any[];
  // Self calls, and a call back along its caller's row.
  const loopedDefault = () => {
    const graph = defaultLike();
    graph.nodes.push({ id: "wal", label: "wal", requests: 1 });
    [
      ["ingest-api", "wal"],
      ["wal", "ingest-api"],
      ["search-api", "search-api"],
      ["api-gateway", "api-gateway"],
    ].forEach(([from, to]) => graph.edges.push({ from, to, total_requests: 1 }));
    return graph;
  };
  const agentCalls = [
    ["o2-ai", "autoresolve"],
    ["o2-ai", "sre-agent"],
    ["autoresolve", "deepseek"],
    ["sre-agent", "deepseek"],
    ["sre-agent", "sre-agent"],
    ["deepseek", "autoresolve"],
  ];
  const agentTree = {
    nodes: ["o2-ai", "autoresolve", "sre-agent", "deepseek"].map((id) => ({
      id,
      label: id,
      requests: 255,
    })),
    edges: agentCalls.map(([from, to]) => ({ from, to, total_requests: 1 })),
  };

  it.each([
    ["horizontal", "x"],
    ["vertical", "y"],
  ] as const)(
    "draws each call of a %s tree once, arrowing only those against the ranks along %s",
    (orientation, rankAxis) => {
      const [series, { data: curves }] = drawTree(agentTree, orientation);
      const rankOf = (id: string) => series.data.find((n: any) => n.id === id)[rankAxis];

      expect(curves.map((c: any) => [c.source, c.target])).toEqual(agentCalls);
      // With no incident to quieten them, the curves rest at full strength.
      expect(curves.map((c: any) => c.value[TREE_EDGE.OPACITY])).toEqual(agentCalls.map(() => 1));
      const arrowed = curves.map((c: any) => c.value[TREE_EDGE.TIP] > 0);
      expect(arrowed).toEqual(agentCalls.map(([from, to]) => rankOf(to) <= rankOf(from)));
      expect(arrowed.filter(Boolean)).toHaveLength(2);
      // The back half of a two-way pair bows off the chord its forward half runs along.
      const [there, back] = [2, 5].map((i) => curves[i].value);
      expect(back.slice(2, 6)).not.toEqual([there[4], there[5], there[2], there[3]]);
      curves.forEach(({ value }: any) =>
        curvePoints(value).forEach(([x, y]) => {
          expect(Math.min(x, y)).toBeGreaterThanOrEqual(-1e-9);
          expect(x).toBeLessThanOrEqual(1200);
          expect(y).toBeLessThanOrEqual(700);
        }),
      );
    },
  );

  it.each(["horizontal", "vertical"] as const)(
    "keeps every node and call of a %s tree, whatever its shape",
    (orientation) => {
      [loopedDefault(), buildSyntheticServiceGraph(20)].forEach((graph) => {
        const [placed, { data }] = drawTree(graph, orientation);
        expect(placed.data.map((n: any) => n.id).sort()).toEqual(
          graph.nodes.map((n) => n.id).sort(),
        );
        // The synthetic graph's one call to a missing node is no call to draw.
        const ids = new Set(graph.nodes.map((n) => n.id));
        const calls = graph.edges.filter((e) => e.from && ids.has(e.from) && ids.has(e.to));
        const pairs = new Set(calls.map((e) => `${e.from}>${e.to}`));
        expect(data.map((c: any) => `${c.source}>${c.target}`).sort()).toEqual([...pairs].sort());
        // A canvas too small for the tree still keeps its forward calls forward.
        const [, { data: cramped }] = drawTree(graph, orientation, [24, 24, 0]);
        const arrowed = (curves: any[]) => curves.map((c: any) => c.value[TREE_EDGE.TIP] > 0);
        expect(arrowed(cramped)).toEqual(arrowed(data));
      });
    },
  );

  it.each([
    ["horizontal", 1],
    ["vertical", 0],
  ] as const)(
    "bows a %s tree's back calls between rows and loops its self calls across the ranks",
    (orientation, across) => {
      const [placed, { data }] = drawTree(loopedDefault(), orientation);
      const at = (id: string) => {
        const { x, y } = placed.data.find((n: any) => n.id === id);
        return [x, y];
      };
      // Leaves take a slot each, so neighbouring leaves sit one pitch apart.
      const callers = new Set(
        data.filter((c: any) => !c.value[TREE_EDGE.TIP]).map((c: any) => c.source),
      );
      const leaves = placed.data.filter((n: any) => !callers.has(n.id));
      const slots = [...new Set(leaves.map((n: any) => at(n.id)[across]))].sort(
        (a: any, b: any) => a - b,
      ) as number[];
      const pitch = Math.min(...slots.slice(1).map((slot, i) => slot - slots[i]));
      data
        .filter(({ value }: any) => value[TREE_EDGE.TIP] > 0)
        .forEach(({ source, target, value }: any) => {
          if (source !== target) {
            expect(bowDepth(value)).toBeLessThanOrEqual(pitch / 2 + 1e-9);
            return;
          }
          // Above its node or left of it, away from the calls along the ranks, within half a pitch.
          curvePoints(value).forEach((p) => {
            const rise = at(source)[across] - p[across];
            expect(rise).toBeGreaterThanOrEqual(-1e-9);
            expect(rise).toBeLessThanOrEqual(pitch / 2 + 1e-9);
          });
        });
      // The back call still parts visibly from its partner, which runs straight along the row.
      expect(at("wal")[across]).toBe(at("ingest-api")[across]);
      const back = data.find((c: any) => c.source === "wal" && c.target === "ingest-api");
      // Every node keeps room for a self loop from each canvas edge.
      placed.data.forEach(({ x, y, symbolSize }: any) => {
        const pad = symbolSize / 2 + TREE_LOOP_REACH;
        expect(Math.min(x, y, 1200 - x, 700 - y)).toBeGreaterThanOrEqual(pad);
      });
      expect(bowDepth(back.value)).toBeGreaterThan(pitch / 4);
    },
  );

  it("bows the two directions of a pair to opposite sides", () => {
    const pair = {
      nodes: ["a", "b"].map((id) => ({ id, label: id })),
      edges: [
        { from: "a", to: "b", total_requests: 1 },
        { from: "b", to: "a", total_requests: 1 },
      ],
    };
    const series: any = convertServiceGraphToNetwork(pair, "layered").options.series[0];
    const at = (id: string) => series.data.find((n: any) => n.id === id);
    // ECharts' control point for a curved link, and the side of a→b it falls on.
    const side = ({ source, target, lineStyle: { curveness: c } }: any) => {
      const [p, q, a, b] = [at(source), at(target), at("a"), at("b")];
      const ctrl = [(p.x + q.x) / 2 + (q.y - p.y) * c, (p.y + q.y) / 2 + (p.x - q.x) * c];
      return Math.sign((b.x - a.x) * (ctrl[1] - a.y) - (b.y - a.y) * (ctrl[0] - a.x));
    };
    expect(series.links.map(side).sort()).toEqual([-1, 1]);
  });

  it("keeps an entry that calls itself in the first column", () => {
    const xs = (selfCall: boolean) => {
      const edges = [
        { from: null, to: "a" },
        { from: "a", to: "b" },
        { from: "b", to: "c" },
        ...(selfCall ? [{ from: "a", to: "a" }] : []),
      ].map((e) => ({ ...e, total_requests: 1 }));
      const graph = { nodes: ["a", "b", "c"].map((id) => ({ id, label: id })), edges };
      const series: any = convertServiceGraphToNetwork(graph, "layered").options.series[0];
      return ["a", "b", "c"].map((id) => series.data.find((n: any) => n.id === id).x);
    };
    expect(xs(true)).toEqual(xs(false));
  });

  describe("tree view over a rank-skipping call and a crossing", () => {
    const drawn = (tree?: { orientation: "horizontal" }) =>
      convertServiceGraphToNetwork(
        {
          nodes: ["a", "b", "x", "y", "z"].map((id) => ({ id, label: id })),
          edges: [
            { from: "a", to: "y", total_requests: 1 },
            { from: "b", to: "x", total_requests: 1 },
            { from: "x", to: "z", total_requests: 1 },
            { from: "a", to: "z", total_requests: 1 },
          ],
        },
        "layered",
        undefined,
        false,
        undefined,
        1200,
        700,
        false,
        {},
        1200,
        tree,
      ).options.series[0] as any;

    it.each([
      [undefined, ["x", "y"]],
      [{ orientation: "horizontal" }, ["y", "x"]],
    ] as const)("orders a rank under its parents only in tree view (%j)", (tree, order) => {
      const height = (id: string) => drawn(tree).data.find((n: any) => n.id === id).y;
      expect(height(order[0])).toBeLessThan(height(order[1]));
    });
  });

  it.each([
    [undefined, "redis"],
    [{ orientation: "horizontal" }, "checkout"],
  ] as const)("pins a shallow leaf to the last rank only outside tree view (%j)", (tree, peer) => {
    const fanOut = {
      nodes: [
        { id: "frontend", label: "frontend" },
        { id: "checkout", label: "checkout" },
        { id: "redis", label: "redis", service_type: "database" },
        { id: "postgres", label: "postgres", service_type: "database" },
      ],
      edges: [
        { from: "frontend", to: "checkout", total_requests: 1 },
        { from: "checkout", to: "redis", total_requests: 1 },
        { from: "frontend", to: "postgres", total_requests: 1 },
      ],
    };
    const series: any = convertServiceGraphToNetwork(
      fanOut,
      "layered",
      undefined,
      false,
      undefined,
      1200,
      700,
      false,
      {},
      1200,
      tree,
    ).options.series[0];
    const x = (id: string) => series.data.find((n: any) => n.id === id).x;
    expect(x("postgres")).toBe(x(peer));
  });

  // `roots` clients call one gateway, which calls `leaves` backends; the first client and the gateway call themselves.
  const fanTree = (roots: number, leaves: number, skip: boolean) => {
    const rootIds = Array.from({ length: roots }, (_, i) => `client-${i}`);
    const leafIds = Array.from({ length: leaves }, (_, i) => `storage-backend-${i}`);
    return {
      leafIds,
      nodes: [...rootIds, "gateway", ...leafIds].map((id) => ({ id, label: id, requests: 1 })),
      edges: [
        ...rootIds.map((from) => ({ from, to: "gateway", total_requests: 1 })),
        ...leafIds.map((to) => ({ from: "gateway", to, total_requests: 1 })),
        ...(skip ? [{ from: rootIds[0], to: leafIds[0], total_requests: 1 }] : []),
        { from: rootIds[0], to: rootIds[0], total_requests: 1 },
        { from: "gateway", to: "gateway", total_requests: 1 },
      ],
    };
  };
  // The legend covers the canvas bottom up to this height; the zoom controls sit at its bottom right.
  const FAN_INSET = 60;
  const FAN_ZOOM = { left: 1350, top: 700 };
  const drawFan = (roots: number, leaves: number, skip: boolean) => {
    const fan = fanTree(roots, leaves, skip);
    const canvas = [1400, 800 + FAN_INSET, FAN_INSET];
    const [series, curves] = drawTree(fan, "horizontal", canvas, FAN_ZOOM);
    const lines = (n: any) => series.label.formatter({ data: n }).split("\n");
    // A node and its side label, each line 0.6 em per character.
    const box = (n: any) => {
      const half = n.symbolSize / 2;
      const [name, count = ""] = lines(n);
      const estimate = Math.max(
        name.length * n.label.fontSize,
        count.replace(/[{}|]|requests/g, "").length * n.label.rich.requests.fontSize,
      );
      const width = Math.min(n.label.width, estimate * 0.6);
      const rise = Math.max(half, ((n.label.fontSize + n.label.rich.requests.fontSize) * 1.35) / 2);
      const right = n.x + half + n.label.distance + width;
      return { left: n.x - half, right, top: n.y - rise, bottom: n.y + rise };
    };
    return { fan, series, curves: curves.data, boxes: series.data.map(box) };
  };
  const apart = (a: any, b: any) =>
    a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;

  it.each([
    ["roots and leaves", 6, 8, false],
    ["a call that skips the middle rank", 6, 8, true],
    ["more rows than fit at full size", 16, 20, false],
  ])("lays a horizontal tree out tidy, labelled on the right: %s", (_name, roots, leaves, skip) => {
    const { fan, series, boxes } = drawFan(roots, leaves, skip);
    const y = (id: string) => series.data.find((n: any) => n.id === id).y;
    const ends = series.data.filter((n: any) => n.id !== "gateway");

    expect(series.data.every((n: any) => n.label.position === "right")).toBe(true);
    // The gateway hangs under one caller and sits midway along its leaves; the other callers stack.
    const leafYs = fan.leafIds.map(y);
    expect(y("gateway")).toBeCloseTo((Math.min(...leafYs) + Math.max(...leafYs)) / 2);
    expect(new Set(ends.map((n: any) => n.y)).size).toBe(ends.length);
    // However many rows, the tree fits above the legend, shrinking its nodes and labels.
    expect(Math.max(...boxes.map((b: any) => b.bottom))).toBeLessThanOrEqual(800);
    // A label with no node after it runs to the canvas edge, or to the zoom controls where its row reaches them.
    const limit = (n: any, i: number) => (boxes[i].bottom > FAN_ZOOM.top ? FAN_ZOOM.left : 1400);
    const leafRooms = series.data.flatMap((n: any, i: number) => {
      if (n.id === "gateway" || n.id === "client-0") return [];
      const room = limit(n, i) - (n.x + n.symbolSize / 2 + n.label.distance + n.label.width);
      expect(room).toBeGreaterThanOrEqual(0);
      expect(room).toBeLessThanOrEqual(10);
      return [limit(n, i)];
    });
    expect(new Set(leafRooms)).toEqual(new Set([FAN_ZOOM.left, 1400]));
    boxes.forEach((a: any, i: number) => {
      expect(Math.min(a.left, a.top)).toBeGreaterThanOrEqual(0);
      expect(a.right).toBeLessThanOrEqual(limit(series.data[i], i));
      boxes.slice(i + 1).forEach((b: any) => expect(apart(a, b)).toBe(true));
    });
  });

  it("loops a horizontal tree's self calls clear of every other node and label, its other calls flat", () => {
    const { series, curves, boxes } = drawFan(16, 20, true);
    const loops = curves.filter((c: any) => c.source === c.target);
    expect(loops).toHaveLength(2);
    loops.forEach(({ source, value }: any) => {
      const [xs, ys] = [0, 1].map((k) => curvePoints(value).map((p) => p[k]));
      const loop = {
        left: Math.min(...xs),
        right: Math.max(...xs),
        top: Math.min(...ys),
        bottom: Math.max(...ys),
      };
      series.data.forEach((n: any, i: number) => {
        if (n.id !== source) expect(apart(loop, boxes[i]), n.id).toBe(true);
      });
    });
    // A forward curve leaves and enters flat along the rank axis, turning at the ranks' midpoint.
    const forward = curves.filter((c: any) => c.source !== c.target);
    forward.forEach(({ value: [x0, y0, x1, y1, x2, y2, x3, y3, tip] }: any) => {
      expect([x1, x2]).toEqual([(x0 + x3) / 2, (x0 + x3) / 2]);
      expect([y1, y2]).toEqual([y0, y3]);
      expect(tip).toBe(0);
    });
  });

  it.each([4, 12])(
    "keeps every two-line label of a %i-rank vertical tree clear of the next rank, on the canvas",
    (ranks) => {
      const ids = Array.from({ length: ranks }, (_, i) => `s${i}`);
      const chain = {
        nodes: ids.map((id) => ({ id, label: id, requests: 1 })),
        edges: ids.slice(1).map((to, i) => ({ from: ids[i], to, total_requests: 1 })),
      };
      const [series] = drawTree(chain, "vertical");
      const labelBottom = (n: any) =>
        n.y +
        n.symbolSize / 2 +
        n.label.distance +
        (n.label.fontSize + n.label.rich.requests.fontSize) * 1.35;

      expect(series.data[0].y - series.data[0].symbolSize / 2).toBeGreaterThanOrEqual(0);
      series.data.forEach((n: any, i: number) => {
        const next = series.data[i + 1];
        expect(series.label.formatter({ data: n }).split("\n")).toHaveLength(2);
        if (next) expect(labelBottom(n)).toBeLessThanOrEqual(next.y - next.symbolSize / 2);
      });
      expect(labelBottom(series.data[ranks - 1])).toBeLessThanOrEqual(700);
    },
  );

  // How a drawn name was cut from its full name.
  const cutKind = (text: string, name: string) => {
    if (text === name) return "whole";
    const [head, middle, tail] = text.split("…");
    if (tail !== undefined) return !head && !tail && name.includes(middle) ? "window" : "wrong";
    if (!middle) return name.startsWith(head) ? "end" : "wrong";
    return name.startsWith(head) && name.endsWith(middle) && head ? "middle" : "wrong";
  };
  const opus = ["claude-opus-5-5", "claude-opus-5-6", "mcp__ccd_turn__update_plan", "redis"];
  const families = ["claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5"];
  it.each([
    [
      500,
      opus,
      {
        "alertmanager-main": "whole",
        mcp__ccd_turn__update_plan: "end",
        "claude-opus-5-5": "middle",
        "claude-opus-5-6": "middle",
      },
    ],
    [250, opus, { "claude-opus-5-5": "middle", "claude-opus-5-6": "middle" }],
    // Siblings sharing both ends keep the part between them that differs.
    [280, families, Object.fromEntries(families.map((id) => [id, "window"]))],
  ] as const)(
    "gives a %ipx vertical tree's labels the free room on their rank and cuts them at the end unless alike",
    (width, callees, kinds) => {
      const graph = {
        nodes: ["claude-code", ...callees, "alertmanager-main"].map((id) => ({ id, label: id })),
        edges: callees.map((to) => ({ from: "claude-code", to, total_requests: 1 })),
      };
      const [series] = drawTree(graph, "vertical", [width, 700, 0]);
      const text = (n: any) => series.label.formatter({ data: n }).split("\n")[0];
      Object.entries(kinds).forEach(([id, kind]) => {
        expect(cutKind(text(series.data.find((n: any) => n.id === id)), id), id).toBe(kind);
      });
      // No two names on a rank read the same.
      const rows = Map.groupBy(series.data, (n: any) => n.y);
      rows.forEach((row: any[]) => expect(new Set(row.map(text)).size).toBe(row.length));
      // A label box, shifted in from an edge where it must, stays on the canvas and clear of its rank's others.
      const span = (n: any) => {
        const centre = n.x + (n.label.offset?.[0] ?? 0);
        return [centre - n.label.width / 2, centre + n.label.width / 2];
      };
      const spans = series.data.map(span).sort((a: number[], b: number[]) => a[0] - b[0]);
      spans.forEach(([lo, hi]: number[]) => {
        expect(lo).toBeGreaterThanOrEqual(0);
        expect(hi).toBeLessThanOrEqual(width);
      });
      series.data.forEach((a: any) =>
        series.data.forEach((b: any) => {
          if (a.x < b.x && a.y === b.y) expect(span(a)[1]).toBeLessThanOrEqual(span(b)[0]);
        }),
      );
    },
  );
});

describe("force layout spacing", () => {
  const weaklyTied = () => {
    const graph = isolated(12);
    for (let i = 0; i < 6; i++) {
      graph.nodes.push({ id: `db${i}`, label: `db${i}`, requests: 1 });
      graph.edges.push({ from: "s0", to: `db${i}`, total_requests: 1 });
    }
    graph.edges.push({ from: "s1", to: "s2", total_requests: 1 });
    return graph;
  };

  // A label is 0.6 em per character, beside its node or centred below it.
  const labelBox = (node: any) => {
    const half = node.symbolSize / 2;
    const width = String(node.name).length * node.label.fontSize * 0.6;
    const line = Math.round(node.label.fontSize * 1.35);
    if (node.label.position === "right") {
      const rise = Math.max(half, line / 2);
      const right = node.x + half + node.label.distance + width;
      return { left: node.x - half, right, top: node.y - rise, bottom: node.y + rise };
    }
    const side = Math.max(half, width / 2);
    const bottom = node.y + half + node.label.distance + line;
    return { left: node.x - side, right: node.x + side, top: node.y - half, bottom };
  };

  const meets = (a: any, b: any, gap = 0) =>
    a.right + gap > b.left &&
    b.right + gap > a.left &&
    a.bottom + gap > b.top &&
    b.bottom + gap > a.top;

  // Unlinked nodes feel only repulsion, which drives them into the corners of the canvas, stacked.
  it.each([
    ["unlinked nodes stacked in the corners", isolated(30), 900, 600, "stacked"],
    ["weakly tied nodes", weaklyTied(), 900, 600, null],
    ["many small components", defaultLike(), 1500, 850, null],
    ["a few crowded nodes", buildSyntheticServiceGraph(20), 1200, 700, "untouched"],
  ])("keeps %s apart and inside the canvas", (_name, graph, width, height, check) => {
    const data: any[] = convertServiceGraphToNetwork(
      graph,
      "force",
      undefined,
      true,
      undefined,
      width,
      height,
    ).options.series[0].data;
    const boxes = data.map(labelBox);

    boxes.forEach((a, i) => {
      expect(data[i].x).toBeGreaterThanOrEqual(0);
      expect(data[i].x).toBeLessThanOrEqual(width);
      expect(data[i].y).toBeGreaterThanOrEqual(0);
      expect(data[i].y).toBeLessThanOrEqual(height);
      boxes.slice(i + 1).forEach((b, j) => {
        expect(meets(a, b), `${data[i].name} / ${data[i + 1 + j].name}`).toBe(false);
      });
    });
    // The simulation's own positions, before the overlap pass: the pass is the only difference.
    const laidOut = computeForceLayout(data, graph.edges, width, height, false);
    const before = data.map((n) => {
      const { x, y } = laidOut.get(n.id)!;
      const position = forceLabelBelow(x, y, width, height) ? "bottom" : "right";
      return { ...n, x, y, label: { ...n.label, position } };
    });
    if (check === "stacked") {
      expect(new Set(before.map((n) => `${n.x},${n.y}`)).size).toBeLessThan(before.length);
    }
    if (check === "untouched") {
      // A node whose box, with the 6 gap the pass keeps, met no other box stays exactly put.
      const near = before.map(labelBox);
      const crowded = near.map((a, i) => near.some((b, j) => i !== j && meets(a, b, 6)));
      expect(crowded).toContain(true);
      before.forEach((n, i) => {
        if (!crowded[i]) expect([data[i].x, data[i].y], n.name).toEqual([n.x, n.y]);
      });
    }
  });
});

describe("inferred dependency nodes draw a dashed ring", () => {
  const decodeSymbol = (symbol: string): string =>
    atob(symbol.replace("image://", "").replace("data:image/svg+xml;base64,", ""));
  const DASH = "stroke-dasharray";

  const graph = {
    nodes: [
      { id: "frontend", label: "frontend", requests: 100, errors: 0 },
      { id: "grouped-services", label: "grouped-services", service_type: "service" },
      { id: "redis", label: "redis", service_type: "database" },
      { id: "kafka", label: "kafka", service_type: "queue" },
      { id: "grpc-backend", label: "grpc-backend", service_type: "rpc" },
      { id: "stripe", label: "stripe", service_type: "external" },
      { id: "mystery", label: "mystery", service_type: "something-new" },
      { id: "planner", label: "planner", service_type: "agent" },
      { id: "run_query", label: "run_query", service_type: "tool" },
      { id: "custom-llm", label: "custom-llm", service_type: "model" },
    ],
    edges: [
      { from: "frontend", to: "grouped-services", total_requests: 1 },
      { from: "frontend", to: "redis", total_requests: 1 },
      { from: "frontend", to: "kafka", total_requests: 1 },
      { from: "frontend", to: "grpc-backend", total_requests: 1 },
      { from: "frontend", to: "stripe", total_requests: 1 },
      { from: "frontend", to: "mystery", total_requests: 1 },
      { from: "frontend", to: "planner", total_requests: 1 },
      { from: "planner", to: "run_query", total_requests: 1 },
      { from: "planner", to: "custom-llm", total_requests: 1 },
    ],
  };
  const dashedIds = ["redis", "kafka", "grpc-backend", "stripe", "mystery"];
  const solidIds = ["frontend", "grouped-services", "planner", "run_query", "custom-llm"];

  it.each([false, true])("network layout (agentHighlight=%s)", (agentHighlight) => {
    const opt: any = convertServiceGraphToNetwork(
      graph,
      "force",
      undefined,
      false,
      undefined,
      1200,
      700,
      agentHighlight,
    );
    const byId: Record<string, any> = {};
    opt.options.series[0].data.forEach((n: any) => (byId[n.id] = n));
    for (const id of dashedIds) expect(decodeSymbol(byId[id].symbol), id).toContain(DASH);
    for (const id of solidIds) expect(decodeSymbol(byId[id].symbol), id).not.toContain(DASH);
  });

  it("keeps the traces-list icon solid even for an inferred type", () => {
    for (const t of ["database", "queue", "rpc", "external"]) {
      const svg = decodeSymbol(getServiceIconDataUrl("redis", false, "#22c55e", t));
      expect(svg, t).not.toContain(DASH);
    }
  });
});

describe("graph view nodes at the tree view's size", () => {
  const svc = (id: string, requests: number, extra: Record<string, unknown> = {}) => ({
    id,
    label: id,
    requests,
    errors: 0,
    ...extra,
  });
  const graph = {
    nodes: [
      svc("gateway", 1),
      svc("orders", 1_000_000),
      svc("planner", 500, { service_type: "agent" }),
      svc("postgres", 20, { service_type: "database" }),
    ],
    edges: [
      { from: "gateway", to: "orders", total_requests: 1_000_000 },
      { from: "orders", to: "planner", total_requests: 500 },
      { from: "planner", to: "postgres", total_requests: 20 },
    ],
  };
  const series = (layout: string, agentHighlight = false, overlay = {}) =>
    convertServiceGraphToNetwork(
      graph,
      layout,
      undefined,
      false,
      undefined,
      1200,
      700,
      agentHighlight,
      overlay,
    ).options.series[0] as any;
  const sizeOf = (s: any, id: string) => s.data.find((n: any) => n.id === id).symbolSize;

  it.each(["layered", "force"])(
    "draws every %s node at one size, whatever its traffic",
    (layout) => {
      const s = series(layout);
      expect(s.data.map((n: any) => n.symbolSize)).toEqual(Array(4).fill(30));
    },
  );

  it.each(["layered", "force"])("scales a highlighted agent on top of that size (%s)", (layout) => {
    expect(sizeOf(series(layout, true), "planner")).toBe(72);
    expect(sizeOf(series(layout, true), "orders")).toBe(30);
  });

  it.each(["layered", "force"])("gives a badged node room for a legible badge (%s)", (layout) => {
    const badges = new Map([["orders", { count: 3, severity: "P1" as const }]]);
    expect(sizeOf(series(layout, false, { badges }), "orders")).toBe(Math.round(48 * (84 / 56)));
    expect(sizeOf(series(layout, false, { badges }), "gateway")).toBe(30);
  });

  it("labels nodes in the tree view's font and draws thin call edges", () => {
    const s = series("layered");
    for (const n of s.data) {
      expect(n.label).toMatchObject({ fontSize: 12, fontWeight: 600 });
    }
    for (const l of s.links) {
      expect(l.lineStyle.width).toBe(NETWORK_EDGE_WIDTH);
      expect(l.emphasis.lineStyle.width).toBe(NETWORK_EDGE_WIDTH);
      expect(l.lineStyle.width).toBeLessThanOrEqual(3);
    }
  });

  describe("layered rows", () => {
    const H = 700;
    const column = (count: number, badged: string[] = []) => {
      const leaves = Array.from({ length: count }, (_, i) =>
        svc(`leaf${String(i).padStart(2, "0")}`, 5),
      );
      const g = {
        nodes: [svc("root", 100), ...leaves],
        edges: leaves.map((l) => ({ from: "root", to: l.id, total_requests: 5 })),
      };
      const badges = new Map(badged.map((id) => [id, { count: 1, severity: "P2" as const }]));
      return convertServiceGraphToNetwork(
        g,
        "layered",
        undefined,
        false,
        undefined,
        1200,
        H,
        false,
        {
          badges,
        },
      ).options.series[0] as any;
    };
    const leaves = (s: any) => s.data.filter((n: any) => n.id !== "root");
    const gaps = (s: any) => {
      const ys = leaves(s)
        .map((n: any) => n.y)
        .sort((a: number, b: number) => a - b);
      return ys.slice(1).map((y: number, i: number) => y - ys[i]);
    };
    // ECharts maps the nodes' extent onto the series box, keeping the aspect: the smaller axis scale.
    const pixelScale = (s: any) => {
      const span = (axis: "x" | "y") => {
        const v = s.data.map((n: any) => n[axis]);
        return Math.max(...v) - Math.min(...v) || 2;
      };
      const box = (start: string, end: string, size: number) =>
        size * (1 - parseFloat(start) / 100 - parseFloat(end) / 100);
      return Math.min(box(s.left, s.right, 1200) / span("x"), box(s.top, s.bottom, H) / span("y"));
    };
    const pixelPitch = (s: any) => gaps(s)[0] * pixelScale(s);
    const labelLine = (n: any) => Math.ceil(n.label.fontSize * 1.35);
    const labelBelow = (n: any) => n.label.distance + labelLine(n);

    it("spreads a short column over the canvas as before", () => {
      expect(gaps(column(3))).toEqual([175, 175]);
    });

    it("draws the layered layout 1:1, so a row gap is the pitch on screen", () => {
      for (const count of [3, 20]) expect(pixelScale(column(count))).toBeCloseTo(1);
    });

    it("keeps the comfortable node and label size while a column has room", () => {
      const s = column(8);
      for (const n of s.data) {
        expect(n.symbolSize).toBe(30);
        expect(n.label.fontSize).toBe(12);
        expect(n.emphasis.label.fontSize).toBe(13);
      }
      expect(pixelPitch(s)).toBeGreaterThanOrEqual(30 + labelBelow(s.data[0]));
    });

    it.each([12, 20, 30])("fits a node and its label line into the pitch of %i rows", (count) => {
      const s = column(count);
      const pitch = pixelPitch(s);
      expect(pitch).toBeCloseTo(H / (count + 1));
      for (const n of leaves(s)) {
        expect(n.symbolSize).toBeLessThan(30);
        expect(n.symbolSize + labelBelow(n)).toBeLessThanOrEqual(pitch);
        expect(n.emphasis.label.fontSize).toBe(n.label.fontSize);
      }
    });

    it("shrinks a badged node by the same factor, so its symbol fits the row too", () => {
      const s = column(14, ["leaf05"]);
      const badged = leaves(s).find((n: any) => n.id === "leaf05");
      const plain = leaves(s).find((n: any) => n.id === "leaf06");
      expect(badged.symbolSize + labelBelow(badged)).toBeLessThanOrEqual(pixelPitch(s));
      expect(badged.symbolSize / (84 / 56) / 48).toBeCloseTo(plain.symbolSize / 30, 1);
    });
  });

  it("cuts a long name short of the next column on a narrow canvas", () => {
    const names = ["checkout-frontend-gateway", "payment-authorisation", "ledger-reconciliation"];
    const g = {
      nodes: names.map((n) => svc(n, 5)),
      edges: [
        { from: names[0], to: names[1], total_requests: 5 },
        { from: names[1], to: names[2], total_requests: 5 },
      ],
    };
    const s = convertServiceGraphToNetwork(g, "layered", undefined, false, undefined, 360, 700)
      .options.series[0] as any;
    const xs = s.data.map((n: any) => n.x).sort((a: number, b: number) => a - b);
    const column = xs[1] - xs[0];
    expect(new Set(s.data.map((n: any) => n.label.position))).toEqual(new Set(["right", "bottom"]));
    for (const n of s.data) {
      expect(n.label.overflow).toBe("truncate");
      // Beside: from this disc's edge to the next column's disc; below: centred in the column.
      const reach =
        n.label.position === "right"
          ? n.symbolSize / 2 + n.label.distance + n.label.width + n.symbolSize / 2
          : n.label.width;
      expect(reach).toBeLessThan(column);
    }
  });

  it("moves a label below its node when a badged disc next door leaves too little room beside it", () => {
    const names = ["gateway", "orders", "billing", "ledger"];
    const g = {
      nodes: names.map((n) => svc(n, 5)),
      edges: names.slice(1).map((to, i) => ({ from: names[i], to, total_requests: 5 })),
    };
    const position = (badged: string[]) => {
      const badges = new Map(badged.map((id) => [id, { count: 1, severity: "P2" as const }]));
      const s = convertServiceGraphToNetwork(
        g,
        "layered",
        undefined,
        false,
        undefined,
        343,
        590,
        false,
        {
          badges,
        },
      ).options.series[0] as any;
      return s.data.find((n: any) => n.id === "gateway").label.position;
    };
    expect(position([])).toBe("right");
    expect(position(["orders"])).toBe("bottom");
  });
});
