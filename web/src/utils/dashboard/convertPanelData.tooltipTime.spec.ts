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
import { convertPanelData } from "./convertPanelData";

const DAILY_SQL = `SELECT histogram(_timestamp, '1 day') AS x_axis_1, count(*) AS y_axis_1 FROM "logs" GROUP BY x_axis_1`;
const DAY_KEYS = ["2026-12-05T00:00:00", "2026-12-06T00:00:00", "2026-12-07T00:00:00"];
const UTC_MIDNIGHTS = ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"];
const MINUTE_MS = 60_000;

const store = (timezone: string) => ({
  state: {
    theme: "light",
    timezone,
    zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 100 },
    selectedOrganization: { identifier: "default" },
  },
});

const panelRef = () => {
  const el = document.createElement("div");
  Object.defineProperty(el, "offsetWidth", { value: 800 });
  Object.defineProperty(el, "offsetHeight", { value: 400 });
  Object.defineProperty(el, "clientWidth", { value: 800 });
  Object.defineProperty(el, "clientHeight", { value: 400 });
  return { value: el };
};

const sqlPanel = (config: any) => ({
  id: "p",
  type: "line",
  queryType: "sql",
  queries: [
    {
      query: DAILY_SQL,
      customQuery: true,
      fields: {
        stream: "default",
        stream_type: "logs",
        x: [{ label: "Time", alias: "x_axis_1", column: "x_axis_1", args: [] }],
        y: [{ label: "count", alias: "y_axis_1", column: "y_axis_1", args: [] }],
        z: [],
        breakdown: [],
        filter: { conditions: [] },
      },
      config: {},
    },
  ],
  config,
});

const promqlPanel = (config: any) => ({
  id: "p",
  type: "line",
  queryType: "promql",
  queries: [{ query: "up", config: {} }],
  config,
});

const convertSql = (timezone: string, config: any, dashboardPanel?: boolean) =>
  convertPanelData(
    sqlPanel(config),
    [DAY_KEYS.map((key, i) => ({ x_axis_1: key, y_axis_1: i + 1 }))],
    store(timezone),
    panelRef(),
    { value: null },
    { value: [[]] },
    {
      queries: [
        {
          query: DAILY_SQL,
          startTime: Date.parse("2026-12-01T00:00:00Z") * 1000,
          endTime: Date.parse("2026-12-08T00:00:00Z") * 1000,
          timeRangeGap: { seconds: 0, periodAsStr: "" },
          panelQueryIndex: 0,
        },
      ],
    },
    { height: "400px" },
    { value: [] },
    false,
    undefined,
    undefined,
    dashboardPanel,
  );

const convertPromql = (timezone: string, config: any, dashboardPanel?: boolean) =>
  convertPanelData(
    promqlPanel(config),
    [
      {
        resultType: "matrix",
        result: [
          {
            metric: { job: "a" },
            values: UTC_MIDNIGHTS.map((iso) => [Date.parse(iso) / 1000, "1"]),
          },
        ],
      },
    ],
    store(timezone),
    panelRef(),
    { value: null },
    { value: [[{ step: 86_400 * 1e6 }]] },
    null,
    { height: "400px" },
    { value: [] },
    false,
    undefined,
    undefined,
    dashboardPanel,
  );

const tooltipHeader = (options: any, index: number) => {
  const point = options.series[0].data[index];
  const row = { data: point, value: point, seriesName: "a", marker: "", seriesIndex: 0 };
  return String(options.tooltip.formatter([row])).split(" <br/>")[0];
};

const crosshairAt = (options: any, valueMs: number) =>
  options.tooltip.axisPointer.label.formatter({ axisDimension: "x", value: valueMs });

const pointMs = (options: any, index: number) =>
  new Date(options.series[0].data[index][0]).getTime();

// Main names every chart time in full; only a dashboard panel names it by its bucket.
describe("an unset tooltip time format outside a dashboard panel", () => {
  it.each([
    ["no flag", undefined],
    ["a false flag", false],
  ])("SQL with %s keeps main's full date and time", async (_, dashboardPanel) => {
    const { options }: any = await convertSql("America/New_York", {}, dashboardPanel);
    expect(tooltipHeader(options, 1)).toBe("2026-12-05 19:00:00");
    expect(crosshairAt(options, pointMs(options, 1))).toBe("2026-12-05 19:00:00");
  });

  it("SQL keeps main's exact time under a single-mode crosshair", async () => {
    const { options }: any = await convertSql("America/New_York", { tooltip_mode: "single" });
    expect(crosshairAt(options, pointMs(options, 1) - MINUTE_MS)).toBe("2026-12-05 18:59:00");
  });

  it("PromQL keeps main's full date and time", async () => {
    const { options }: any = await convertPromql("UTC", {});
    expect(tooltipHeader(options, 1)).toBe("2026-12-02 00:00:00");
    expect(crosshairAt(options, pointMs(options, 1))).toBe("2026-12-02 00:00:00");
  });

  it("PromQL keeps main's exact time under a single-mode crosshair", async () => {
    const { options }: any = await convertPromql("UTC", { tooltip_mode: "single" });
    expect(crosshairAt(options, pointMs(options, 1) - MINUTE_MS)).toBe("2026-12-01 23:59:00");
  });

  it("still follows a chosen format", async () => {
    const config = { tooltip_time_format: "date" };
    const sql: any = await convertSql("America/New_York", config);
    const promql: any = await convertPromql("UTC", config);
    expect(tooltipHeader(sql.options, 1)).toBe("2026-12-06");
    expect(tooltipHeader(promql.options, 1)).toBe("2026-12-02");
  });
});

describe("an unset tooltip time format on a dashboard panel", () => {
  it("SQL names a daily bucket by its date", async () => {
    const { options }: any = await convertSql("America/New_York", {}, true);
    expect(tooltipHeader(options, 1)).toBe("2026-12-06");
    expect(crosshairAt(options, pointMs(options, 1))).toBe("2026-12-06");
  });

  it.each([
    ["UTC", "2026-12-02 00:00:00"],
    ["America/New_York", "2026-12-01 19:00:00"],
  ])("PromQL keeps main's exact date and time of a daily step in %s", async (timezone, exact) => {
    const { options }: any = await convertPromql(timezone, {}, true);
    expect(tooltipHeader(options, 1)).toBe(exact);
    expect(crosshairAt(options, pointMs(options, 1))).toBe(exact);
  });

  it("PromQL keeps main's exact time under a single-mode crosshair", async () => {
    const { options }: any = await convertPromql("UTC", { tooltip_mode: "single" }, true);
    expect(crosshairAt(options, pointMs(options, 1) - MINUTE_MS)).toBe("2026-12-01 23:59:00");
  });

  it("shows main's full date and time once the panel picks Date and time", async () => {
    const config = { tooltip_time_format: "date_time" };
    const sql: any = await convertSql("America/New_York", config, true);
    const promql: any = await convertPromql("UTC", config, true);
    expect(tooltipHeader(sql.options, 1)).toBe("2026-12-05 19:00:00");
    expect(tooltipHeader(promql.options, 1)).toBe("2026-12-02 00:00:00");
  });
});
