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
  INFRA_ARROW_SIZE,
  INFRA_EDGE_WIDTH,
  STILL_EDGE_CAP,
} from "@/utils/traces/convertTraceData";
import { createHoverScheduler, dedupeHoverEdges, hoverLinks } from "./useGraphEdgeHover";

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

    const bend = (edge: { edge_kind?: string }) => (edge.edge_kind === "flow" ? 0.3 : 0.2);
    for (const hovered of [null, "w1", "w2", "a"]) {
      const [call, flow, member] = hoverLinks(mixed, hovered, undefined, bend) as Array<
        Record<string, any>
      >;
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

  it("keeps each edge's own opacity at rest, and fades or lifts it the same on hover", () => {
    const quiet = (edge: { to: string }) => (edge.to === "c" ? 0.25 : 0.6);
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
