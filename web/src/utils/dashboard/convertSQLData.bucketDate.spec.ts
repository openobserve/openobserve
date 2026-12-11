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

const histogramSql = (args: string) =>
  `SELECT histogram(_timestamp${args}) AS x_axis_1, count(*) AS y_axis_1 FROM "logs" GROUP BY x_axis_1`;

const query = (sql: string, label: string) => ({
  query: sql,
  customQuery: true,
  fields: {
    stream: "default",
    stream_type: "logs",
    x: [{ label: "Time", alias: "x_axis_1", column: "x_axis_1", args: [] }],
    y: [{ label, alias: "y_axis_1", column: "y_axis_1", aggregationFunction: "count", args: [] }],
    z: [],
    breakdown: [],
    filter: { conditions: [] },
  },
  config: {},
});

// Each entry is one panel query: its SQL, its series label and the bucket keys it returns.
const convert = async (entries: [string, string, string[]][], timezone = "UTC") => {
  const result: any = await convertMultiSQLData(
    {
      id: "p",
      type: "line",
      queryType: "sql",
      queries: entries.map(([sql, label]) => query(sql, label)),
      config: {},
    },
    entries.map(([, , keys]) => keys.map((key, i) => ({ x_axis_1: key, y_axis_1: i + 1 }))),
    {
      state: {
        theme: "light",
        timezone,
        zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 100 },
        selectedOrganization: { identifier: "default" },
      },
    },
    { value: { offsetWidth: 800, offsetHeight: 400 } },
    { value: null },
    { value: entries.map(() => []) },
    {
      queries: entries.map(([sql], panelQueryIndex) => ({
        query: sql,
        startTime: Date.parse("2026-12-01T00:00:00Z") * 1000,
        endTime: Date.parse("2026-12-08T00:00:00Z") * 1000,
        timeRangeGap: { seconds: 0, periodAsStr: "" },
        panelQueryIndex,
      })),
    },
    { height: "400px" },
    { value: [] },
    false,
    undefined,
    true,
  );
  return result.options;
};

const pointOf = (options: any, seriesName: string, index: number) =>
  options.series.find((series: any) => series.name === seriesName).data[index];

const tooltipHeader = (options: any, seriesName: string, index: number) => {
  const point = pointOf(options, seriesName, index);
  const row = { data: point, value: point, seriesName, marker: "", seriesIndex: 0 };
  return String(options.tooltip.formatter([row])).split(" <br/>")[0];
};

const crosshairLabel = (options: any, seriesName: string, index: number) =>
  options.tooltip.axisPointer.label.formatter({
    axisDimension: "x",
    value: new Date(pointOf(options, seriesName, index)[0]).getTime(),
  });

const DAYS = ["2026-12-05T00:00:00", "2026-12-06T00:00:00", "2026-12-07T00:00:00"];
const HOURS = ["2026-12-07T12:00:00", "2026-12-07T13:00:00", "2026-12-07T14:00:00"];

describe("multi-query time tooltip and crosshair label", () => {
  it("names every point in full when one query is daily and another hourly", async () => {
    const options = await convert([
      [histogramSql(", '1 day'"), "daily", DAYS],
      [histogramSql(", '1 hour'"), "hourly", HOURS],
    ]);
    expect(tooltipHeader(options, "hourly", 1)).toBe("2026-12-07 13:00:00");
    expect(crosshairLabel(options, "hourly", 1)).toBe("2026-12-07 13:00:00");
    expect(tooltipHeader(options, "daily", 1)).toBe("2026-12-06 00:00:00");
  });

  it.each([
    ["UTC", "2026-12-06 18:30:00"],
    ["Asia/Kolkata", "2026-12-07 00:00:00"],
    ["America/New_York", "2026-12-06 13:30:00"],
  ])(
    "names every point in full in %s when two daily queries bucket in different zones",
    async (timezone, kolkataDec7) => {
      const options = await convert(
        [
          [histogramSql(", '1 day'"), "utc", DAYS],
          [histogramSql(", '1 day', 'Asia/Kolkata'"), "kolkata", DAYS],
        ],
        timezone,
      );
      expect(tooltipHeader(options, "kolkata", 2)).toBe(kolkataDec7);
      expect(crosshairLabel(options, "kolkata", 2)).toBe(kolkataDec7);
    },
  );

  it("keeps the date alone when every query buckets by the same day", async () => {
    const options = await convert([
      [histogramSql(", '1 day'"), "errors", DAYS],
      [histogramSql(", '1 day'"), "warnings", DAYS],
    ]);
    expect(tooltipHeader(options, "warnings", 2)).toBe("2026-12-07");
    expect(crosshairLabel(options, "warnings", 2)).toBe("2026-12-07");
  });
});
