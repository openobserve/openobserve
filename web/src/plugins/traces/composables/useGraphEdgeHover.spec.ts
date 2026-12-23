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
import {
  convertServiceGraphToNetwork,
  INFRA_ARROW_SIZE,
  INFRA_EDGE_WIDTH,
  STILL_EDGE_CAP,
} from "@/utils/traces/convertTraceData";
import {
  createHoverScheduler,
  dedupeHoverEdges,
  drawnLineStyles,
  hoverLinks,
  hoverPath,
  hoverTreeEdges,
  hoverTreeNodes,
  treeBackEdges,
} from "./useGraphEdgeHover";
import { TREE_EDGE, type TreeEdgeDatum } from "@/utils/traces/treeEdgeSeries";

const edges = [
  { from: "a", to: "b", total_requests: 5 },
  { from: null, to: "a", total_requests: 1 },
  { from: "a", to: "b", total_requests: 9 },
  { from: "b", to: "c", total_requests: 2 },
];

const manualFrames = () => {
  const queue: Array<() => void> = [];
  return {
    schedule: (cb: () => void) => queue.push(cb),
    cancel: vi.fn(),
    run: () => queue.splice(0).forEach((cb) => cb()),
  };
};

describe("dedupeHoverEdges", () => {
  it("keeps the busiest edge per pair in first-seen order", () => {
    expect(dedupeHoverEdges(edges)).toEqual([edges[2], edges[1], edges[3]]);
  });
});

describe("hoverLinks", () => {
  it("writes dashed links next to the hovered node and faded ones elsewhere, at the edge width", () => {
    expect(hoverLinks(dedupeHoverEdges(edges), "b")).toEqual([
      {
        source: "a",
        target: "b",
        tooltip: { show: false },
        lineStyle: { width: 2, type: "dashed", opacity: 1 },
      },
      {
        source: null,
        target: "a",
        tooltip: { show: false },
        lineStyle: { width: 2, type: "solid", opacity: 0.15 },
      },
      {
        source: "b",
        target: "c",
        tooltip: { show: false },
        lineStyle: { width: 2, type: "dashed", opacity: 1 },
      },
    ]);
    expect(hoverLinks([edges[0]], null)[0].lineStyle).toEqual({
      width: 2,
      type: "solid",
      opacity: 0.6,
    });
  });

  it("keeps an entity edge thinner than a call, hovered or not", () => {
    const mixed = [
      { from: "a", to: "b", total_requests: 5 },
      { from: "a", to: "host:h", total_requests: 0, edge_kind: "runs_on" },
    ];

    for (const hovered of ["a", null]) {
      expect(hoverLinks(mixed, hovered).map((l) => l.lineStyle.width)).toEqual([2, 1]);
    }
  });

  it("draws an entity edge solid before, during and after a hover", () => {
    const mixed = [
      { from: "a", to: "b", total_requests: 5 },
      { from: "a", to: "host:h", total_requests: 0, edge_kind: "runs_on" },
    ];

    expect(hoverLinks(mixed, null).map((l) => l.lineStyle.type)).toEqual(["solid", "solid"]);
    expect(hoverLinks(mixed, "a").map((l) => l.lineStyle.type)).toEqual(["dashed", "solid"]);
    expect(hoverLinks(mixed, "host:h").map((l) => l.lineStyle.type)).toEqual(["solid", "solid"]);
    expect(hoverLinks(mixed, null).map((l) => l.lineStyle.type)).toEqual(["solid", "solid"]);
  });

  it("keeps an entity edge's small arrowhead, and leaves a call edge's to the series", () => {
    const mixed = [
      { from: "a", to: "b", total_requests: 5 },
      { from: "a", to: "host:h", total_requests: 0, edge_kind: "runs_on" },
    ];

    for (const hovered of ["a", null]) {
      const [call, entity] = hoverLinks(mixed, hovered) as Array<Record<string, unknown>>;
      expect(entity.symbolSize).toEqual([0, INFRA_ARROW_SIZE]);
      expect(call).not.toHaveProperty("symbolSize");
    }
  });

  it("keeps a flow edge dashed and arrowless before, during and after a hover", () => {
    const mixed = [
      { from: "a", to: "b", total_requests: 5 },
      { from: "w1", to: "w2", total_requests: 0, edge_kind: "flow" },
      { from: "w1", to: "p", total_requests: 0, edge_kind: "member" },
    ];

    const bends = new Map([
      ["w1|||w2", { curveness: 0.3 }],
      ["w1|||p", { curveness: 0.2 }],
    ]);
    for (const hovered of [null, "w1", "w2", "a"]) {
      const [call, flow, member] = hoverLinks(mixed, hovered, bends) as Array<Record<string, any>>;
      expect(flow.lineStyle).toMatchObject({
        width: INFRA_EDGE_WIDTH,
        type: "dashed",
        cap: STILL_EDGE_CAP,
        curveness: 0.3,
      });
      expect(member.lineStyle).not.toHaveProperty("cap");
      expect(member.lineStyle.curveness).toBe(0.2);
      expect(call.lineStyle).not.toHaveProperty("curveness");
      expect(flow.symbol).toEqual(["none", "none"]);
      expect(member.lineStyle.type).toBe("solid");
      expect(member.symbolSize).toEqual([0, INFRA_ARROW_SIZE]);
      expect(member).not.toHaveProperty("symbol");
    }
  });

  it("carries each drawn link's colour, width and bend through a hover and back", () => {
    const calls = [
      { from: "r", to: "a", total_requests: 5 },
      { from: "a", to: "b", total_requests: 3 },
      { from: "b", to: "a", total_requests: 3 },
      { from: "r", to: "c", total_requests: 2 },
      { from: "b", to: "c", total_requests: 2 },
    ];
    const nodes = ["r", "a", "b", "c"].map((id) => ({ id, label: id }));
    const { links } = convertServiceGraphToNetwork(
      { nodes, edges: calls },
      "layered",
      undefined,
      true,
    ).options.series[0] as any;
    const styles = drawnLineStyles(links);

    expect(hoverLinks(calls, null, styles).map((l) => l.lineStyle)).toEqual(
      links.map((l: any) => l.lineStyle),
    );
    hoverLinks(calls, "a", styles).forEach((l, i) => {
      const { color, width, curveness } = links[i].lineStyle;
      expect(l.lineStyle).toMatchObject({ color, width, curveness });
    });
  });

  it("dashes Tree View's own calls of a hovered node, shows the rest of its path still, and restores them", () => {
    const calls = [
      { from: "r", to: "a", total_requests: 5 },
      { from: "a", to: "b", total_requests: 3 },
      { from: "b", to: "a", total_requests: 3 },
      { from: "w", to: "r", total_requests: 1 },
      { from: "r", to: "s", total_requests: 1 },
      // Bypasses the hovered node: b calls back up to it, but sits downstream of it.
      { from: "w", to: "b", total_requests: 1 },
    ];
    const nodes = ["r", "a", "b", "w", "s"].map((id) => ({ id, label: id }));
    const tree = { orientation: "horizontal" as const };
    const [graph, { data: drawn }] = convertServiceGraphToNetwork(
      { nodes, edges: calls },
      "layered",
      undefined,
      true,
      undefined,
      1200,
      700,
      false,
      {},
      1200,
      tree,
    ).options.series as any[];
    const look = (data: TreeEdgeDatum[]) =>
      data.map(({ value }) => [value[TREE_EDGE.DASHED], value[TREE_EDGE.OPACITY]]);
    const path = hoverPath(calls, "a", treeBackEdges(drawn));

    const hovered = hoverTreeEdges(drawn, "a", path);
    expect(hovered.map(({ value }) => value.slice(0, 8))).toEqual(
      drawn.map(({ value }: TreeEdgeDatum) => value.slice(0, 8)),
    );
    expect(look(hovered)).toEqual([
      [1, 1],
      [1, 1],
      [1, 1],
      [0, 1],
      [0, 0.15],
      [0, 0.15],
    ]);
    // Graph View's hover reaches only the hovered node's own calls.
    expect(look(hoverTreeEdges(drawn, "a")).slice(3)).toEqual([
      [0, 0.15],
      [0, 0.15],
      [0, 0.15],
    ]);
    const faded = hoverTreeNodes(graph.data, path).filter((n: any) => n.itemStyle.opacity < 1);
    expect(faded.map((n: any) => n.id)).toEqual(["s"]);
    expect(hoverTreeEdges(drawn, null)).toEqual(drawn);
    expect(hoverTreeNodes(graph.data, null)).toEqual(graph.data);
  });

  it.each([
    [
      "a diamond, both branches",
      [
        ["a", "b"],
        ["a", "c"],
        ["b", "d"],
        ["c", "d"],
      ],
      "d",
      "abcd",
      4,
    ],
    [
      "a cycle",
      [
        ["x", "y"],
        ["y", "z"],
        ["z", "x"],
      ],
      "y",
      "xyz",
      3,
    ],
    [
      "a sibling",
      [
        ["p", "q"],
        ["p", "r"],
        [null, "p"],
      ],
      "q",
      "pq",
      1,
    ],
    // r→a→h with a back call a→r: it lights only for a node it touches.
    [
      "a back call it does not touch",
      [
        ["r", "a"],
        ["a", "h"],
        ["a", "r"],
      ],
      "h",
      "ahr",
      2,
    ],
    [
      "a back call it touches",
      [
        ["r", "a"],
        ["a", "h"],
        ["a", "r"],
      ],
      "a",
      "ahr",
      3,
    ],
  ] as const)(
    "walks a hovered node's whole path through %s",
    (_name, pairs, hovered, on, count) => {
      const path = hoverPath(
        pairs.map(([from, to]) => ({ from, to })),
        hovered,
        new Set(["a|||r"]),
      );
      expect([...path.nodes].sort().join("")).toBe(on);
      expect(path.edges.size).toBe(count);
    },
  );

  it("keeps each edge's own opacity at rest, and fades or lifts it the same on hover", () => {
    const quiet = new Map([["b|||c", { opacity: 0.25 }]]);
    const atRest = hoverLinks(dedupeHoverEdges(edges), null, quiet);
    expect(atRest.map((l) => l.lineStyle.opacity)).toEqual([0.6, 0.6, 0.25]);
    const hovered = hoverLinks(dedupeHoverEdges(edges), "a", quiet);
    expect(hovered.map((l) => l.lineStyle.opacity)).toEqual([1, 1, 0.15]);
  });
});

describe("createHoverScheduler", () => {
  it("applies only the last state requested within a frame", () => {
    const frames = manualFrames();
    const apply = vi.fn(() => true);
    const hover = createHoverScheduler(apply, frames.schedule, frames.cancel);

    hover.request("a");
    frames.run();
    hover.request(null);
    hover.request("b");
    frames.run();

    expect(apply.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("skips a state the chart already shows", () => {
    const frames = manualFrames();
    const apply = vi.fn(() => true);
    const hover = createHoverScheduler(apply, frames.schedule, frames.cancel);

    hover.request("a");
    frames.run();
    hover.request(null);
    hover.request("a");
    frames.run();

    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("applies again after the chart's links were replaced", () => {
    const frames = manualFrames();
    const apply = vi.fn(() => true);
    const hover = createHoverScheduler(apply, frames.schedule, frames.cancel);

    hover.request(null);
    frames.run();
    hover.reset();
    hover.request(null);
    frames.run();

    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("retries a state it could not write", () => {
    const frames = manualFrames();
    const apply = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const hover = createHoverScheduler(apply, frames.schedule, frames.cancel);

    hover.request("a");
    frames.run();
    hover.request("a");
    frames.run();

    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("drops a pending state on dispose", () => {
    const frames = manualFrames();
    const apply = vi.fn(() => true);
    const hover = createHoverScheduler(apply, frames.schedule, frames.cancel);

    hover.request("a");
    hover.dispose();
    frames.run();

    expect(apply).not.toHaveBeenCalled();
    expect(frames.cancel).toHaveBeenCalled();
  });
});

describe("createHoverScheduler default timing", () => {
  it("applies the last state of one dispatch on a microtask, before any animation frame", async () => {
    const raf = vi.spyOn(globalThis, "requestAnimationFrame");
    const apply = vi.fn(() => true);
    const hover = createHoverScheduler(apply);

    hover.request(null);
    hover.request("b");
    expect(apply).not.toHaveBeenCalled();
    await Promise.resolve();

    expect(apply.mock.calls).toEqual([["b"]]);
    expect(raf).not.toHaveBeenCalled();
    raf.mockRestore();
  });
});
