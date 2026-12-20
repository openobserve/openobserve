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

import { GPU_STATES } from "@/services/ai_factory";
import {
  gridColumns,
  rackGridOption,
  stateSeries,
  timeSeriesOption,
  toPercentPoints,
  type AiFactoryChartTheme,
} from "./charts";

const theme: AiFactoryChartTheme = {
  states: { fault: "#f00", throttled: "#f80", idle: "#fc0", productive: "#0a0" },
  series: ["#111", "#222", "#333"],
  axisLabel: "#999",
  splitLine: "#eee",
  tooltipBg: "#fff",
  tooltipBorder: "#ddd",
  tooltipText: "#000",
  cell: "#fff",
};

describe("aiFactory charts", () => {
  it("lays racks out on a roughly 2:1 grid", () => {
    expect(gridColumns(0)).toBe(2);
    expect(gridColumns(8)).toBe(4);
    expect(gridColumns(550)).toBeGreaterThan(30);
  });

  it("escapes the rack name in the HTML tooltip but keeps the raw name for clicks", () => {
    const rack = '<img src=x onerror="alert(1)">';
    const option = rackGridOption(
      [{ rack, state: "fault", gpuCount: 1 }],
      theme,
      (cell) => `${cell.rack}<br/>fault`,
    );
    const datum = option.series[0].data[0];
    const html = option.tooltip.formatter({ data: datum });
    expect(html).toBe("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;<br/>fault");
    expect(html).not.toContain("<img");
    expect(datum.name).toBe(rack);
  });

  it("colours each rack cell by its worst state and keeps the rack name for clicks", () => {
    const option = rackGridOption(
      [
        { rack: "r01", state: "fault", gpuCount: 72 },
        { rack: "r02", state: "productive", gpuCount: 72 },
      ],
      theme,
      (cell) => cell.rack,
    );
    const series = option.series[0];
    expect(series.type).toBe("custom");
    const data = series.data;
    expect(data.map((d) => d.name)).toEqual(["r01", "r02"]);
    expect(data[0].itemStyle.color).toBe("#f00");
    expect(data[1].itemStyle.color).toBe("#0a0");
  });

  it("keeps null as a gap and converts microseconds to milliseconds", () => {
    const option = timeSeriesOption(
      [
        {
          name: "a",
          color: "#111",
          points: [
            [2_000_000, null],
            [3_000_000, 5],
          ],
        },
      ],
      theme,
    );
    expect(option.series[0].data).toEqual([
      [2000, null],
      [3000, 5],
    ]);
    expect(option.series[0].connectNulls).toBe(false);
  });

  it("draws a symbol only when a series has a single point", () => {
    const one = timeSeriesOption([{ name: "a", color: "#111", points: [[1_000_000, 5]] }], theme);
    const two = timeSeriesOption(
      [
        {
          name: "a",
          color: "#111",
          points: [
            [1_000_000, 5],
            [2_000_000, 6],
          ],
        },
      ],
      theme,
    );
    expect(one.series[0].showSymbol).toBe(true);
    expect(two.series[0].showSymbol).toBe(false);
  });

  it("stacks one series per state, productive at the bottom", () => {
    const series = stateSeries(
      [{ ts: 1, by_state_gpus: { fault: 1, throttled: 2, idle: 3, productive: 4 } }],
      GPU_STATES,
      { fault: "F", throttled: "T", idle: "I", productive: "P" },
      theme,
    );
    expect(series.map((s) => s.name)).toEqual(["P", "I", "T", "F"]);
    expect(series.every((s) => s.stack === "gpus")).toBe(true);
    expect(series[3].points).toEqual([[1, 1]]);
  });

  it("puts a series in a different unit on its own right axis", () => {
    const option = timeSeriesOption(
      [
        { name: "a", color: "#111", points: [] },
        { name: "b", color: "#222", points: [], axis: "right" },
      ],
      theme,
      (v) => `${v} %`,
      (v) => `${v} kW`,
    );
    expect(Array.isArray(option.yAxis)).toBe(true);
    expect(option.series.map((s) => s.yAxisIndex)).toEqual([0, 1]);
    const single = timeSeriesOption([{ name: "a", color: "#111", points: [] }], theme);
    expect(Array.isArray(single.yAxis)).toBe(false);
  });

  it("scales activity ratios to percent and keeps gaps", () => {
    expect(
      toPercentPoints([
        [1, 0.5],
        [2, null],
        [3, 0],
      ]),
    ).toEqual([
      [1, 50],
      [2, null],
      [3, 0],
    ]);
  });
});
