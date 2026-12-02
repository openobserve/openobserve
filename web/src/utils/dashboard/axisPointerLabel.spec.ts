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
import * as echarts from "echarts";
import { convertPanelData } from "./convertPanelData";
import { convertLogData, convertStackedLogData } from "@/utils/logs/convertLogData";

const store = {
  state: {
    theme: "light",
    timezone: "UTC",
    zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 1000 },
    selectedOrganization: { identifier: "default" },
  },
};
const panelRef = () => ({ value: { offsetWidth: 800, offsetHeight: 400 } });
const metadata = {
  queries: [
    {
      query: "SELECT 1",
      startTime: 1704067200000000,
      endTime: 1704069000000000,
      timeRangeGap: { seconds: 0, periodAsStr: "" },
      panelQueryIndex: 0,
    },
  ],
};

const TIMES = ["2024-01-01T00:00:00", "2024-01-01T00:10:00", "2024-01-01T00:20:00"];
const MS = TIMES.map((t) => Date.parse(`${t}Z`));
const timeX = {
  label: "Timestamp",
  alias: "x_axis_1",
  column: "_timestamp",
  functionName: "histogram",
  args: [{ type: "field", value: { field: "_timestamp" } }],
};
const categoryX = { label: "Endpoint", alias: "x_axis_1", column: "endpoint", args: [] };
const secondCategoryX = { label: "Method", alias: "x_axis_2", column: "method", args: [] };
const breakdown = { label: "Service", alias: "breakdown_1", column: "service", args: [] };
const yField = { label: "Value", alias: "y_axis_1", column: "value", functionName: "avg" };

const sqlPanel = (type: string, x: any[], breakdownFields: any[] = []) => ({
  id: "p",
  type,
  queryType: "sql",
  queries: [
    {
      query: "SELECT 1",
      customQuery: false,
      fields: { x, y: [yField], z: [], breakdown: breakdownFields },
      config: {},
    },
  ],
  config: { decimals: 2, unit: "milliseconds" },
});
const promPanel = (type: string) => ({
  id: "pq",
  type,
  queryType: "promql",
  queries: [{ query: "up", customQuery: true, fields: {}, config: { promql_legend: "{job}" } }],
  config: { decimals: 2 },
});
const promMatrix = [
  {
    resultType: "matrix",
    result: ["api", "web"].map((job, j) => ({
      metric: { job },
      values: MS.map((ms, i) => [ms / 1000, String(10 + i + j * 5)]),
    })),
  },
];

const timeRows = TIMES.map((t, i) => ({ x_axis_1: t, y_axis_1: 10 + i }));
const timeBreakdownRows = TIMES.flatMap((t, i) => [
  { x_axis_1: t, breakdown_1: "api", y_axis_1: 10 + i },
  { x_axis_1: t, breakdown_1: "web", y_axis_1: 20 + i },
]);
const categoryRows = [
  { x_axis_1: "payment", y_axis_1: 5 },
  { x_axis_1: "charge", y_axis_1: 3 },
];
const categoryBreakdownRows = categoryRows.flatMap((row) => [
  { ...row, breakdown_1: "api" },
  { ...row, breakdown_1: "web" },
]);
const twoCategoryRows = categoryRows.flatMap((row) => [
  { ...row, x_axis_2: "GET" },
  { ...row, x_axis_2: "POST" },
]);

const viaPanel = async (panel: any, data: any[]) =>
  (
    (await convertPanelData(
      panel,
      data,
      store,
      panelRef(),
      { value: null },
      { value: [] },
      panel.queryType === "promql" ? null : metadata,
      { height: "400px" },
      { value: [] },
      false,
    )) as any
  ).options;

/** Whether ECharts draws the hover pointer label, per axis, resolved through its own axisPointer model. */
const pointerLabels = (options: any) => {
  const chart = echarts.init(null as any, null, {
    renderer: "svg",
    ssr: true,
    width: 800,
    height: 400,
  });
  chart.setOption({ ...options, animation: false });
  chart.dispatchAction({ type: "updateAxisPointer", currTrigger: "mousemove", x: 400, y: 150 });
  const model = (chart as any).getModel();
  const axesInfo = model.getComponent("axisPointer").coordSysAxesInfo.axesInfo;
  const labels = Object.fromEntries(
    Object.values(axesInfo).map((info: any) => [
      `${info.axis.dim}${info.axis.index}:${info.axis.type}`,
      info.axisPointerModel.get(["label", "show"]),
    ]),
  );
  chart.dispose();
  return labels;
};

describe("hover pointer label", () => {
  const cases: Array<[string, () => Promise<any>, Record<string, boolean>]> = [
    [
      "logs histogram",
      async () =>
        convertLogData(MS, [4, 9, 2], { title: "", unparsed_x_data: [], timezone: "UTC" }).options,
      { "x0:time": false, "y0:value": true },
    ],
    [
      "logs histogram with breakdown",
      async () =>
        convertStackedLogData(
          MS,
          new Map([
            ["error", [1, 2, 3]],
            ["info", [3, 2, 1]],
          ]),
          { title: "", timezone: "UTC", breakdownField: "level" },
          false,
        ).options,
      { "x0:time": false, "y0:value": true },
    ],
    [
      "SQL time-series line",
      () => viaPanel(sqlPanel("line", [timeX]), [timeRows]),
      { "x0:time": false, "y0:value": true },
    ],
    [
      "SQL stacked over time",
      () => viaPanel(sqlPanel("stacked", [timeX], [breakdown]), [timeBreakdownRows]),
      { "x0:time": false, "y0:value": true },
    ],
    [
      "SQL category bar",
      () => viaPanel(sqlPanel("bar", [categoryX]), [categoryRows]),
      { "x0:category": false, "y0:value": true },
    ],
    [
      "SQL bar with two category axes",
      () => viaPanel(sqlPanel("bar", [categoryX, secondCategoryX]), [twoCategoryRows]),
      { "x0:category": false, "x1:category": false, "y0:value": true },
    ],
    [
      "SQL h-bar",
      () => viaPanel(sqlPanel("h-bar", [categoryX]), [categoryRows]),
      { "y0:category": false, "x0:value": true },
    ],
    [
      "SQL h-stacked",
      () => viaPanel(sqlPanel("h-stacked", [categoryX], [breakdown]), [categoryBreakdownRows]),
      { "y0:category": false, "x0:value": true },
    ],
    [
      "PromQL matrix line",
      () => viaPanel(promPanel("line"), promMatrix),
      { "x0:time": false, "y0:value": true },
    ],
    [
      "PromQL stacked",
      () => viaPanel(promPanel("stacked"), promMatrix),
      { "x0:category": false, "y0:value": true },
    ],
    [
      "PromQL h-bar",
      () => viaPanel(promPanel("h-bar"), promMatrix),
      { "y0:category": false, "x0:value": true },
    ],
  ];

  it.each(cases)(
    "%s: only the value axis labels the pointer; the tooltip names the hovered x",
    async (_name, build, expected) => {
      expect(pointerLabels(await build())).toEqual(expected);
    },
  );
});
