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
    y: [{ label: alias, alias, column: alias, aggregationFunction: "count", args: [] }],
    z: [],
    breakdown: [byService],
    filter: { conditions: [] },
  },
  config: {},
});

const run = async (type: string, config: Record<string, any>, data: any[][]) => {
  const aliases = data.map((_, i) => `v${i + 1}`);
  const panel = {
    id: "p",
    type,
    queryType: "sql",
    queries: aliases.map((alias) => query(alias)),
    config: { trellis: { layout: "custom", num_of_columns: 2 }, ...config },
  };
  const chartPanelStyle: any = { height: "400px" };
  const result: any = await convertMultiSQLData(
    panel,
    data,
    store,
    { value: { offsetWidth: 800, offsetHeight: 400 } },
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
    chartPanelStyle,
    { value: [] },
    false,
  );
  applyCartesianOptions(result.options, panel);
  const horizontal = type === "h-bar";
  const valueAxes = [horizontal ? result.options.xAxis : result.options.yAxis].flat();
  return { options: result.options, valueAxes };
};

// Cells: "small" peaks at 2, "big" at 200, "zero" is flat zero.
const rows = [
  [
    { cat: "a", svc: "small", v1: 1 },
    { cat: "b", svc: "small", v1: 2 },
    { cat: "a", svc: "big", v1: 100 },
    { cat: "b", svc: "big", v1: 200 },
    { cat: "a", svc: "zero", v1: 0 },
    { cat: "b", svc: "zero", v1: 0 },
  ],
];

const cellOf = (options: any, horizontal: boolean, name: string) => {
  const series = options.series.find((s: any) => s.originalSeriesName === name || s.name === name);
  return horizontal ? series.xAxisIndex : series.yAxisIndex;
};

describe("trellis y_axis_mode on SQL panels", () => {
  it("auto and shared pin every cell to the largest value plus 10%", async () => {
    const { valueAxes } = await run("bar", {}, rows);
    for (const mode of [undefined, null, "shared", "not-a-mode"]) {
      const shared = await run(
        "bar",
        { trellis: { layout: "custom", num_of_columns: 2, y_axis_mode: mode } },
        rows,
      );
      expect(shared.valueAxes.map((axis: any) => axis.max)).toEqual(
        valueAxes.map((axis: any) => axis.max),
      );
      expect(shared.valueAxes.every((axis: any) => axis.max === 220)).toBe(true);
      expect(shared.valueAxes.map((axis: any) => axis.axisLabel.show)).toEqual([true, false, true]);
    }
  });

  it("independent leaves each cell's range to its own data and labels every cell", async () => {
    const trellis = { layout: "custom", num_of_columns: 2, y_axis_mode: "independent" };
    const { valueAxes, options } = await run("bar", { trellis }, rows);
    expect(valueAxes).toHaveLength(3);
    for (const axis of valueAxes) {
      expect(axis.max).toBeUndefined();
      expect(axis.min).toBeUndefined();
      expect(axis.axisLabel.show).toBe(true);
      expect(axis.axisLabel.margin).toBe(5);
      expect(axis.axisLabel.hideOverlap).toBe(true);
    }
    // The axis name stays on the first column only.
    expect(valueAxes.map((axis: any) => axis.nameGap > 0)).toEqual([true, false, true]);
    expect(options.series.filter((s: any) => s.name).length).toBe(3);
  });

  it("combines a soft y_axis_max and y_axis_min with each cell's own data", async () => {
    const trellis = { layout: "custom", num_of_columns: 2, y_axis_mode: "independent" };
    const { valueAxes, options } = await run(
      "bar",
      { trellis, y_axis_max: 50, y_axis_min: 1 },
      rows,
    );
    const axisFor = (name: string) => valueAxes[cellOf(options, false, name)];
    expect(axisFor("small").max).toBe(50);
    expect(axisFor("small").min).toBe(1);
    expect(axisFor("big").max).toBe(200);
    expect(axisFor("zero").min).toBe(0);
  });

  it("hard min and max still pin every independent cell", async () => {
    const trellis = { layout: "custom", num_of_columns: 2, y_axis_mode: "independent" };
    const { valueAxes } = await run(
      "bar",
      { trellis, y_axis_hard_min: 0, y_axis_hard_max: 10 },
      rows,
    );
    expect(valueAxes.map((axis: any) => [axis.min, axis.max])).toEqual(
      valueAxes.map(() => [0, 10]),
    );
  });

  it("h-bar independent labels the value axis of every cell", async () => {
    const shared = await run("h-bar", {}, rows);
    expect(shared.valueAxes.map((axis: any) => axis.axisLabel.show)).toEqual([false, true, true]);

    const trellis = { layout: "custom", num_of_columns: 2, y_axis_mode: "independent" };
    const { valueAxes } = await run("h-bar", { trellis }, rows);
    expect(valueAxes.every((axis: any) => axis.axisLabel.show === true)).toBe(true);
    expect(valueAxes.every((axis: any) => axis.max === undefined)).toBe(true);
    for (const axis of valueAxes) {
      expect(axis.axisLabel).toMatchObject({ alignMinLabel: "left", alignMaxLabel: "right" });
    }
  });

  it("independent keeps each vertical cell's top label below its title", async () => {
    const trellis = { layout: "custom", num_of_columns: 2, y_axis_mode: "independent" };
    const { valueAxes } = await run("bar", { trellis }, rows);
    for (const axis of valueAxes) {
      expect(axis.axisLabel.verticalAlignMaxLabel).toBe("top");
    }
    const shared = await run("bar", {}, rows);
    expect(shared.valueAxes[0].axisLabel.verticalAlignMaxLabel).toBeUndefined();
  });

  it("16 custom columns with few cells keep at least half the shared cell width", async () => {
    const trellis = { layout: "custom", num_of_columns: 16 };
    const shared = await run("bar", { trellis }, rows);
    const independent = await run(
      "bar",
      { trellis: { ...trellis, y_axis_mode: "independent" } },
      rows,
    );
    const width = (out: any) => parseFloat(out.options.grid[0].width);
    expect(width(independent)).toBeGreaterThanOrEqual(width(shared) * 0.5);
    for (const title of independent.options.title) {
      expect(title.textStyle.width).toBeGreaterThan(0);
    }
  });

  it("independent leaves room for each column's labels in the grid", async () => {
    const shared = await run("bar", {}, rows);
    const trellis = { layout: "custom", num_of_columns: 2, y_axis_mode: "independent" };
    const independent = await run("bar", { trellis }, rows);
    const gap = (grid: any[]) =>
      parseFloat(grid[1].left) - (parseFloat(grid[0].left) + parseFloat(grid[0].width));
    expect(gap(independent.options.grid)).toBeGreaterThan(gap(shared.options.grid));
  });

  it("multi-query trellis fits each breakdown cell across all its queries", async () => {
    const twoQueries = [
      rows[0],
      [
        { cat: "a", svc: "small", v2: 9 },
        { cat: "a", svc: "big", v2: 50 },
        { cat: "a", svc: "zero", v2: 0 },
      ],
    ];
    const sharedRun = await run("bar", {}, twoQueries);
    expect(sharedRun.valueAxes.map((axis: any) => axis.axisLabel.show)).toEqual([
      true,
      false,
      true,
    ]);

    const trellis = { layout: "custom", num_of_columns: 2, y_axis_mode: "independent" };
    const { valueAxes, options } = await run("bar", { trellis, y_axis_max: 5 }, twoQueries);
    expect(valueAxes).toHaveLength(3);
    expect(valueAxes.every((axis: any) => axis.axisLabel.show === true)).toBe(true);
    const axisFor = (name: string) => valueAxes[cellOf(options, false, name)];
    expect(axisFor("small").max).toBe(9);
    expect(axisFor("big").max).toBe(200);
    expect(axisFor("zero").max).toBe(5);
  });
});
