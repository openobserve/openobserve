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
import { convertMultiSQLData } from "./convertSQLData";
import { applyCartesianOptions } from "./cartesianOptions";
import { calculateWidthText } from "./chartDimensionUtils";

const store = {
  state: {
    theme: "light",
    timezone: "UTC",
    zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 100 },
    selectedOrganization: { identifier: "default" },
  },
};

const byService = { label: "Service", alias: "svc", column: "svc", args: [] };

const query = (alias: string) => ({
  query: "SELECT 1",
  customQuery: false,
  fields: {
    stream: "default",
    stream_type: "logs",
    x: [{ label: "Category", alias: "cat", column: "cat", args: [] }],
    y: [{ label: alias, alias, column: alias, aggregationFunction: "avg", args: [] }],
    z: [],
    breakdown: [byService],
    filter: { conditions: [] },
  },
  config: {},
});

interface RunOptions {
  width?: number;
  height?: number;
}

const run = async (
  type: string,
  config: Record<string, unknown>,
  data: Record<string, unknown>[][],
  { width = 800, height = 400 }: RunOptions = {},
) => {
  const aliases = data.map((_, i) => `v${i + 1}`);
  const panel = {
    id: "p",
    type,
    queryType: "sql",
    queries: aliases.map((alias) => query(alias)),
    config,
  };
  const result: any = await convertMultiSQLData(
    panel,
    data,
    store,
    { value: { offsetWidth: width, offsetHeight: height } },
    { value: null },
    { value: data.map(() => []) },
    {
      queries: aliases.map((_, i) => ({
        query: "SELECT 1",
        startTime: 1704067200000000,
        endTime: 1704068400000000,
        timeRangeGap: { seconds: 0, periodAsStr: "" },
        panelQueryIndex: i,
      })),
    },
    { height: `${height}px` },
    { value: [] },
    false,
  );
  applyCartesianOptions(result.options, panel);
  const horizontal = type === "h-bar";
  const valueAxes: any[] = [horizontal ? result.options.xAxis : result.options.yAxis].flat();
  return { options: result.options, valueAxes, width };
};

const rowsFor = (alias: string, peaks: Record<string, number>) =>
  Object.entries(peaks).flatMap(([svc, peak]) => [
    { cat: "a", svc, [alias]: peak / 2 },
    { cat: "b", svc, [alias]: peak },
  ]);

const peaks = { small: 2, big: 200, mid: 40 };
const independent = (extra: Record<string, unknown> = {}) => ({
  layout: "custom",
  num_of_columns: 3,
  y_axis_mode: "independent",
  ...extra,
});

const axisFor = (out: { options: any; valueAxes: any[] }, name: string, horizontal: boolean) => {
  const series = out.options.series.find((s: any) => s.originalSeriesName === name);
  return out.valueAxes[horizontal ? series.xAxisIndex : series.yAxisIndex];
};

const pxOf = (pct: string, total: number) => (parseFloat(pct) * total) / 100;
const gapsPx = (out: { options: any; width: number }) => {
  const grid = out.options.grid;
  return grid.slice(1).map((cell: any, i: number) => {
    const prev = grid[i];
    if (parseFloat(cell.top) !== parseFloat(prev.top)) return Infinity;
    return pxOf(cell.left, out.width) - (pxOf(prev.left, out.width) + pxOf(prev.width, out.width));
  });
};

describe("bar track with an independent trellis (item 1)", () => {
  it.each([
    ["single query", [rowsFor("v1", peaks)]],
    ["multi query", [rowsFor("v1", peaks), rowsFor("v2", { small: 1, big: 100, mid: 20 })]],
  ])("pins each h-bar cell's track to its own max for a %s", async (_name, data) => {
    const out = await run(
      "h-bar",
      { show_bar_track: true, trellis: independent() },
      data as Record<string, unknown>[][],
    );
    expect(axisFor(out, "small", true).max).toBe(2);
    expect(axisFor(out, "big", true).max).toBe(200);
    expect(axisFor(out, "mid", true).max).toBe(40);
  });

  it("pins every cell to y_axis_max when it is set, as the track does today", async () => {
    const out = await run(
      "h-bar",
      { show_bar_track: true, y_axis_max: 50, trellis: independent() },
      [rowsFor("v1", peaks)],
    );
    expect(out.valueAxes.map((axis) => axis.max)).toEqual([50, 50, 50]);
  });

  it.each([
    ["single query", [rowsFor("v1", peaks)]],
    ["multi query", [rowsFor("v1", peaks), rowsFor("v2", { small: 1, big: 100, mid: 20 })]],
  ])("keeps the shared track pinned to the overall max for a %s", async (_name, data) => {
    const out = await run(
      "h-bar",
      { show_bar_track: true, trellis: { layout: "auto" } },
      data as Record<string, unknown>[][],
    );
    expect(out.valueAxes.map((axis) => axis.max)).toEqual([200, 200, 200]);
  });
});

describe("independent label room (items 4, 6, 7, 8, 9)", () => {
  it("does not shrink labels in a single-column layout that has room (item 4)", async () => {
    const out = await run(
      "bar",
      { trellis: { layout: "vertical", y_axis_mode: "independent" } },
      [rowsFor("v1", { a: 123456, b: 234567 })],
      { width: 60 },
    );
    for (const axis of out.valueAxes) {
      expect(axis.axisLabel.width).toBeUndefined();
      expect(axis.axisLabel.fontSize).not.toBe(10);
    }
  });

  it("never truncates labels when the room is capped (item 8)", async () => {
    const out = await run(
      "bar",
      { axis_width: 0, trellis: independent({ num_of_columns: 16 }) },
      [rowsFor("v1", { a: 1234567890, b: 1234567890, c: 1234567890, d: 1, e: 2, f: 3 })],
      { width: 400 },
    );
    for (const axis of out.valueAxes) {
      expect(axis.axisLabel.overflow).toBeUndefined();
      expect(axis.axisLabel.fontSize).toBe(12);
    }
    expect(out.valueAxes[1].axisLabel.formatter(1234567890)).toBe("1.23B");
  });

  it("sizes the gap from the rounded ticks the axis draws, not the raw data (item 6)", async () => {
    const out = await run("bar", { trellis: independent() }, [
      rowsFor("v1", { a: 95, b: 95, c: 95 }),
    ]);
    // Spacing between cells, plus the widest drawn tick and its label margin and slack.
    const needed = 15 + calculateWidthText("100.00") + 8;
    for (const gap of gapsPx(out)) expect(gap).toBeGreaterThanOrEqual(needed);
  });

  it("sizes the multi-query gap from the label text that is drawn (item 7)", async () => {
    const out = await run("bar", { unit: "bytes", trellis: independent() }, [
      rowsFor("v1", { a: 1234567, b: 1, c: 1 }),
      rowsFor("v2", { a: 1, b: 1, c: 1 }),
    ]);
    // Cells carry the unit formatter, as with one query.
    const top = out.valueAxes[0].axisLabel.formatter(1_400_000);
    expect(top).toMatch(/MB$/);
    const needed = 15 + calculateWidthText(top) + 8;
    for (const gap of gapsPx(out)) expect(gap).toBeGreaterThanOrEqual(needed);
  });

  it("honours axis_width between columns the same way as the first column (item 9)", async () => {
    const out = await run("bar", { axis_width: 120, trellis: independent() }, [
      rowsFor("v1", { a: 1, b: 1, c: 1 }),
    ]);
    for (const gap of gapsPx(out)) expect(gap).toBeGreaterThanOrEqual(120);
    expect(pxOf(out.options.grid[0].left, out.width)).toBeGreaterThanOrEqual(120);
  });
});
