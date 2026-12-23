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
import { convertServiceGraphToNetwork } from "@/utils/traces/convertTraceData";
import {
  createHoverScheduler,
  dedupeHoverEdges,
  graphHoverPlan,
  hoverPath,
  treeBackEdges,
  treeHoverPlan,
  type HoverLookPlan,
} from "./useGraphEdgeHover";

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

describe("hover look", () => {
  it("fades what is off a hovered node's Tree View path and dashes its own calls", () => {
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
    const symbols = graph.data.map(() => ({}));
    const curves = drawn.map(() => [{}, {}]);
    const nodeData = {
      count: () => graph.data.length,
      getId: (i: number) => graph.data[i].id,
      getItemGraphicEl: (i: number) => ({ childAt: () => symbols[i] }),
    };
    const edgeData = {
      getItemGraphicEl: (i: number) => ({ childAt: (k: number) => curves[i][k] }),
    };
    const plan: HoverLookPlan = new Map();

    treeHoverPlan(
      plan,
      nodeData,
      edgeData,
      drawn,
      "a",
      hoverPath(calls, "a", treeBackEdges(drawn)),
    );

    const look = (el: object) => plan.get(el as any)?.[1].style ?? null;
    expect(curves.map(([curve]: object[]) => look(curve))).toEqual([
      { opacity: 1, lineDash: "dashed" },
      { opacity: 1, lineDash: "dashed" },
      { opacity: 1, lineDash: "dashed" },
      null,
      { opacity: 0.15 },
      { opacity: 0.15 },
    ]);
    const faded = graph.data.flatMap((n: any, i: number) =>
      plan.has(symbols[i] as any) ? [[n.id, look(symbols[i])]] : [],
    );
    expect(faded).toEqual([["s", { opacity: 0.1 }]]);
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

  it("dashes a Graph View node's own calls under the series arrowhead and fades the rest", () => {
    const links = [
      ["a", "b", {}],
      ["b", "c", {}],
      ["a", "k", {}],
      ["a", "c", { is_incident_link: true }],
    ] as const;
    const els = links.map(() => ({
      line: {},
      arrow: { shape: { x: -5, y: -5, width: 10, height: 10 } },
    }));
    const graphSeries = {
      getEdgeData: () => ({ getRawDataItem: (i: number) => links[i][2] }),
      getGraph: () => ({
        eachEdge: (fn: (edge: unknown) => void) =>
          links.forEach(([from, to], i) =>
            fn({
              node1: { id: from },
              node2: { id: to },
              dataIndex: i,
              getGraphicEl: () => ({
                childOfName: (name: string) =>
                  name === "line" ? els[i].line : name === "toSymbol" ? els[i].arrow : undefined,
              }),
            }),
          ),
      }),
    };
    const plan: HoverLookPlan = new Map();

    graphHoverPlan(plan, graphSeries, "a", new Map([["a|||k", "runs_on"]]), 15);

    const look = (el: object) => plan.get(el as any)?.[1] ?? null;
    expect(els.map(({ line }) => look(line))).toEqual([
      { style: { opacity: 1, lineDash: "dashed" } },
      { style: { opacity: 0.15 } },
      { style: { opacity: 1 } },
      null,
    ]);
    expect(look(els[0].arrow)).toEqual({
      style: { opacity: 1 },
      shape: { x: -7.5, y: -7.5, width: 15, height: 15 },
    });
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

  it("applies again after the chart's links were replaced, dropping a hover still waiting", () => {
    vi.useFakeTimers();
    const frames = manualFrames();
    const apply = vi.fn(() => true);
    const hover = createHoverScheduler(apply, frames.schedule, frames.cancel);

    hover.request(null);
    frames.run();
    hover.request("old", 200);
    hover.reset();
    vi.advanceTimersByTime(300);
    frames.run();
    hover.request(null);
    frames.run();
    vi.useRealTimers();

    expect(apply.mock.calls).toEqual([[null], [null]]);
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

  it("shows a hover once the pointer rests, keeps it while another waits, and clears it after leaving", () => {
    vi.useFakeTimers();
    const frames = manualFrames();
    const apply = vi.fn(() => true);
    const hover = createHoverScheduler(apply, frames.schedule, frames.cancel);

    hover.request("a", 200);
    vi.advanceTimersByTime(150);
    hover.nudge();
    vi.advanceTimersByTime(150);
    frames.run();
    expect(apply).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    frames.run();
    hover.request(null, 200);
    hover.request("b", 200);
    vi.advanceTimersByTime(199);
    hover.request("a", 200);
    vi.advanceTimersByTime(300);
    frames.run();
    hover.request(null, 200);
    hover.nudge();
    vi.advanceTimersByTime(200);
    frames.run();
    vi.useRealTimers();

    expect(apply.mock.calls).toEqual([["a"], [null]]);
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
