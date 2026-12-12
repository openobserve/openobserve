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

import * as echarts from "echarts";
import { describe, expect, it } from "vitest";
import { withoutEntrance } from "./chartMotion";
import { convertServiceGraphToTree } from "@/utils/traces/convertTraceData";

describe("withoutEntrance", () => {
  it("zeroes the service graph tree's entrance and keeps a 1 ms update", () => {
    const graph = {
      nodes: [
        { id: "a", label: "a", requests: 1, errors: 0, errorRate: 0 },
        { id: "b", label: "b", requests: 1, errors: 0, errorRate: 0 },
      ],
      edges: [{ from: "a", to: "b", total_requests: 1, failed_requests: 0 }],
    };
    const { options } = convertServiceGraphToTree(graph as any, "horizontal");
    const tree = (options.series as Record<string, unknown>[])[0];
    expect(tree).toMatchObject({ animationDuration: 550, animationDurationUpdate: 750 });

    const still = withoutEntrance(options);
    expect(still).toMatchObject({ animationDuration: 0, animationDurationUpdate: 0 });
    for (const entry of still.series as Record<string, unknown>[]) {
      expect(entry).toMatchObject({ animationDuration: 0, animationDurationUpdate: 1 });
    }
    expect(tree.animationDuration).toBe(550);
  });

  it("redraws a tree that drops a parent with children, leaving no old node or line behind", async () => {
    const node = (id: string) => ({ id, label: id, requests: 1, errors: 0, error_rate: 0 });
    const edge = (from: string, to: string) => ({
      from,
      to,
      total_requests: 1,
      failed_requests: 0,
    });
    const full = {
      nodes: ["lg", "fp", "fe", "co", "pay", "orders", "acc"].map(node),
      edges: [
        edge("lg", "fp"),
        edge("fp", "fe"),
        edge("fe", "co"),
        edge("co", "pay"),
        edge("orders", "acc"),
      ],
    };
    const filtered = { nodes: [node("co"), node("pay")], edges: [edge("co", "pay")] };
    const chart = echarts.init(null as any, null, {
      renderer: "svg",
      ssr: true,
      width: 800,
      height: 600,
    });
    const render = (graph: typeof full) =>
      chart.setOption(withoutEntrance(convertServiceGraphToTree(graph, "horizontal").options), {
        notMerge: true,
      });

    render(full);
    expect(() => render(filtered)).not.toThrow();
    // SSR runs no frame loop, so the 1 ms removals are stepped by hand until they land.
    for (let frame = 0; frame < 10; frame++) {
      chart.getZr().animation.update();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const curves = chart
      .getZr()
      .storage.getDisplayList(true)
      .filter((el) => el.type === "bezier-curve");
    expect(curves.map((el) => el.style.opacity)).toEqual([1]);
    chart.dispose();
  });

  it("overrides root durations and keeps the animation switch and hover state animation", () => {
    const still = withoutEntrance({
      animation: false,
      animationDuration: 1000,
      animationDurationUpdate: 300,
      stateAnimation: { duration: 300 },
      series: { type: "line", animationDuration: 400, data: [1] },
    });
    expect(still).toMatchObject({
      animation: false,
      animationDuration: 0,
      animationDurationUpdate: 0,
      stateAnimation: { duration: 300 },
      series: { type: "line", animationDuration: 0, animationDurationUpdate: 0, data: [1] },
    });
  });

  it("switches a treemap's animation off, so a data re-render cannot morph its tiles", () => {
    const still = withoutEntrance({
      series: [{ type: "treemap", animationDuration: 400 }, { type: "pie" }],
    });
    const [treemap, pie] = still.series as Record<string, unknown>[];
    expect(treemap).toMatchObject({
      animation: false,
      animationDuration: 0,
      animationDurationUpdate: 0,
    });
    expect(pie).toMatchObject({ animationDuration: 0, animationDurationUpdate: 0 });
    expect(pie).not.toHaveProperty("animation");
  });

  it("adds no series to options that have none and leaves empty entries", () => {
    expect(withoutEntrance({ title: { text: "x" } })).not.toHaveProperty("series");
    expect(withoutEntrance({ series: [null] }).series).toEqual([null]);
  });
});
