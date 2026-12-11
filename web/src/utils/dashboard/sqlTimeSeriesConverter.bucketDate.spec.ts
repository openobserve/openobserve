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
import {
  applyAutoSQLTimeSeries,
  applyCustomSQLTimeSeries,
} from "@/utils/dashboard/sqlTimeSeriesConverter";
import { applyCartesianOptions } from "@/utils/dashboard/cartesianOptions";
import { overlayNewDataOnOldOptions } from "@/utils/dashboard/streaming";

const micros = (iso: string) => Date.parse(iso) * 1000;
const HOUR_MS = 3_600_000;

const DAILY_MICROS = ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"].map(
  micros,
);
const DAILY_KEYS = ["2026-12-06T00:00:00", "2026-12-07T00:00:00", "2026-12-08T00:00:00"];
const HOURLY_KEYS = ["2026-12-07T10:00:00", "2026-12-07T11:00:00", "2026-12-07T12:00:00"];
const HALF_MINUTE_KEYS = ["2026-12-07T10:00:00", "2026-12-07T10:00:30", "2026-12-07T10:01:00"];
const RAW_EVENT_MICROS = [
  "2026-12-01T13:47:23.120Z",
  "2026-12-02T09:05:51.004Z",
  "2026-12-04T22:18:09.777Z",
].map(micros);

const histogramSql = (args: string) =>
  `SELECT histogram(_timestamp${args}) AS x_axis_1, count(*) AS y_axis_1 FROM "logs" GROUP BY x_axis_1`;
const DAILY_SQL = histogramSql(", '1 day'");
const HOURLY_SQL = histogramSql(", '1 hour'");
const HALF_MINUTE_SQL = histogramSql(", '30 seconds'");
const ROLLUP_SQL = `SELECT day_us AS x_axis_1, sum(events) AS y_axis_1 FROM "daily" GROUP BY x_axis_1`;
const RAW_SQL = `SELECT _timestamp AS x_axis_1, value AS y_axis_1 FROM "logs"`;

const store = (timezone: string) => ({
  state: { theme: "light", timezone, zoConfig: { timestamp_column: "_timestamp" } },
});

const histogramField = {
  alias: "x_axis_1",
  functionName: "histogram",
  args: [{ type: "field", value: { field: "_timestamp" } }],
};
const rawTimestampField = {
  alias: "x_axis_1",
  functionName: null,
  args: [{ type: "field", value: { field: "_timestamp" } }],
};
const customField = { alias: "x_axis_1" };

const panel = (customQuery: boolean, x: any, query: string, config: any = {}) => ({
  type: "bar",
  id: "p",
  config: { unit: "default", decimals: 2, trellis: { layout: null }, ...config },
  queries: [{ customQuery, query, fields: { x: [x], y: [{ label: "Count" }] } }],
});

const metadata = { queries: [{ timeRangeGap: { seconds: 0 } }] };

const convert = (
  apply: typeof applyAutoSQLTimeSeries,
  schema: any,
  xKeys: (string | number)[],
  timezone: string,
  meta: any = metadata,
) => {
  const options: any = {
    xAxis: [{ data: [...xKeys], type: "category", axisLabel: {}, name: "" }],
    series: [{ name: "count", type: "bar", data: xKeys.map((_, i) => 10 + i) }],
    tooltip: {},
  };
  apply(options, schema, store(timezone), meta, { value: null }, undefined, true);
  return options;
};

const hoverRow = (point: any) => ({
  data: point,
  value: point,
  seriesName: "count",
  marker: "",
  seriesIndex: 0,
});

const tooltipHeader = (options: any, index: number) =>
  String(options.tooltip.formatter([hoverRow(options.series[0].data[index])])).split(" <br/>")[0];

const crosshairAt = (options: any, valueMs: number) =>
  options.tooltip.axisPointer.label.formatter({ axisDimension: "x", value: valueMs });

const crosshairLabel = (options: any, index: number) =>
  crosshairAt(options, options.series[0].data[index][0].getTime());

describe("time tooltip and crosshair label follow the bucket size", () => {
  it("shows only the UTC date for a daily rollup viewed in Kolkata", () => {
    const options = convert(
      applyCustomSQLTimeSeries,
      panel(true, customField, ROLLUP_SQL),
      DAILY_MICROS,
      "Asia/Kolkata",
    );
    expect(tooltipHeader(options, 1)).toBe("2026-12-02");
    expect(crosshairLabel(options, 1)).toBe("2026-12-02");
  });

  it.each([
    ["builder", applyAutoSQLTimeSeries, panel(false, histogramField, DAILY_SQL)],
    ["custom SQL", applyCustomSQLTimeSeries, panel(true, customField, DAILY_SQL)],
  ] as const)(
    "%s: names a UTC day bucket by its own date in New York, not the evening before",
    (_, apply, schema) => {
      const options = convert(apply, schema, DAILY_KEYS, "America/New_York");
      expect(tooltipHeader(options, 1)).toBe("2026-12-07");
      expect(crosshairLabel(options, 1)).toBe("2026-12-07");
    },
  );

  it.each([
    ["builder", "Asia/Kolkata", applyAutoSQLTimeSeries, false, histogramField],
    ["builder", "America/New_York", applyAutoSQLTimeSeries, false, histogramField],
    ["custom SQL", "Asia/Kolkata", applyCustomSQLTimeSeries, true, customField],
    ["custom SQL", "America/New_York", applyCustomSQLTimeSeries, true, customField],
  ] as const)(
    "%s: names a lone bucket of a '1 day' query by its date in %s",
    (_, timezone, apply, customQuery, x) => {
      const options = convert(
        apply,
        panel(customQuery, x, DAILY_SQL),
        ["2026-12-07T00:00:00"],
        timezone,
      );
      expect(tooltipHeader(options, 0)).toBe("2026-12-07");
      expect(crosshairLabel(options, 0)).toBe("2026-12-07");
    },
  );

  it("names a New York day bucket by its New York date in the UTC view", () => {
    const schema = panel(true, customField, histogramSql(", '1 day', 'America/New_York'"));
    const options = convert(applyCustomSQLTimeSeries, schema, DAILY_KEYS, "UTC");
    expect(tooltipHeader(options, 1)).toBe("2026-12-07");
    expect(crosshairLabel(options, 1)).toBe("2026-12-07");
  });

  it.each([
    ["builder", "date_time", applyAutoSQLTimeSeries, false, histogramField, "2026-12-06 19:00:00"],
    ["builder", "time", applyAutoSQLTimeSeries, false, histogramField, "19:00:00"],
    ["custom SQL", "date", applyCustomSQLTimeSeries, true, customField, "2026-12-07"],
    ["custom SQL", "date_time", applyCustomSQLTimeSeries, true, customField, "2026-12-06 19:00:00"],
  ] as const)(
    "%s: the panel's tooltip time format %s replaces the bucket's own label",
    (_, choice, apply, customQuery, x, expected) => {
      const schema = panel(customQuery, x, DAILY_SQL, { tooltip_time_format: choice });
      const options = convert(apply, schema, DAILY_KEYS, "America/New_York");
      expect(tooltipHeader(options, 1)).toBe(expected);
      expect(crosshairLabel(options, 1)).toBe(expected);
    },
  );

  it("drops the seconds from hourly buckets", () => {
    const options = convert(
      applyAutoSQLTimeSeries,
      panel(false, histogramField, HOURLY_SQL),
      HOURLY_KEYS,
      "UTC",
    );
    expect(tooltipHeader(options, 1)).toBe("2026-12-07 11:00");
    expect(crosshairLabel(options, 1)).toBe("2026-12-07 11:00");
  });

  it("keeps the time on hourly buckets that only land on midnights", () => {
    const options = convert(
      applyCustomSQLTimeSeries,
      panel(true, customField, HOURLY_SQL),
      ["2026-12-07T00:00:00", "2026-12-08T00:00:00"],
      "UTC",
    );
    expect(tooltipHeader(options, 1)).toBe("2026-12-08 00:00");
  });

  it("keeps the date alone in the single-series tooltip", () => {
    const schema = panel(true, customField, ROLLUP_SQL, { tooltip_mode: "single" });
    const options = convert(applyCustomSQLTimeSeries, schema, DAILY_MICROS, "Asia/Kolkata");
    applyCartesianOptions(options, schema);
    const header = String(options.tooltip.formatter(hoverRow(options.series[0].data[1]))).split(
      " <br/>",
    )[0];
    expect(header).toBe("2026-12-02");
  });

  // A bar is drawn centred on its bucket start, so half of it lies before that start.
  it.each([
    ["just left of", -60_000],
    ["far left of", -11 * HOUR_MS],
    ["right of", (8 * 3600 + 13 * 60 + 21) * 1000],
    ["far right of", 11 * HOUR_MS],
  ])("names the bar under a single-mode crosshair %s its centre", (_, offsetMs) => {
    const schema = panel(true, customField, DAILY_SQL, { tooltip_mode: "single" });
    for (const timezone of ["UTC", "America/New_York", "Asia/Kolkata"]) {
      const options = convert(applyCustomSQLTimeSeries, schema, DAILY_KEYS, timezone);
      const centreMs = options.series[0].data[1][0].getTime();
      expect(crosshairAt(options, centreMs + offsetMs)).toBe("2026-12-07");
    }
  });

  it("keeps the exact time under a single-mode crosshair when the bucket width is unknown", () => {
    const options = convert(
      applyCustomSQLTimeSeries,
      panel(true, customField, ROLLUP_SQL, { tooltip_mode: "single" }),
      DAILY_MICROS,
      "Asia/Kolkata",
    );
    const centreMs = options.series[0].data[1][0].getTime();
    expect(crosshairAt(options, centreMs - 60_000)).toBe("2026-12-02 05:29:00");
  });

  it.each([
    ["'1 week'", "2026-12-07T00:00:00", "2026-12-07"],
    ["'1 month'", "2026-12-01T00:00:00", "2026-12-01"],
    ["'1 year'", "2026-01-01T00:00:00", "2026-01-01"],
  ])("names a lone bucket of a %s query by its date in New York", (interval, key, date) => {
    const schema = panel(true, customField, histogramSql(`, ${interval}`));
    const options = convert(applyCustomSQLTimeSeries, schema, [key], "America/New_York");
    expect(tooltipHeader(options, 0)).toBe(date);
    expect(crosshairLabel(options, 0)).toBe(date);
  });

  it("names stale and placeholder bars by date while a query streams", () => {
    const startUs = micros("2026-12-01T00:00:00Z");
    const endUs = micros("2026-12-08T00:00:00Z");
    const meta = {
      queries: [{ timeRangeGap: { seconds: 0 }, startTime: startUs, endTime: endUs }],
    };
    const days = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => `2026-12-0${from + i}T00:00:00`);
    const build = (keys: string[]) =>
      convert(
        applyAutoSQLTimeSeries,
        panel(false, histogramField, DAILY_SQL),
        keys,
        "Asia/Kolkata",
        meta,
      );
    const merged = overlayNewDataOnOldOptions(
      JSON.parse(JSON.stringify(build(days(1, 7)))),
      build(days(5, 7)),
      { width: 500, height: 300 },
      micros("2026-12-05T00:00:00Z"),
      startUs,
      endUs,
      false,
      "#5156BE",
      86_400_000,
    );
    const headers = merged.series[0].data.map(
      (point: any) => String(merged.tooltip.formatter([hoverRow(point)])).split(" <br/>")[0],
    );
    expect(headers.length).toBeGreaterThan(3);
    headers.forEach((header: string) => expect(header).toMatch(/^\d{4}-\d{2}-\d{2}$/));
  });

  it("keeps the full time for half-minute buckets", () => {
    const options = convert(
      applyCustomSQLTimeSeries,
      panel(true, customField, HALF_MINUTE_SQL),
      HALF_MINUTE_KEYS,
      "UTC",
    );
    expect(tooltipHeader(options, 1)).toBe("2026-12-07 10:00:30");
    expect(crosshairLabel(options, 1)).toBe("2026-12-07 10:00:30");
  });

  it("keeps the full time for raw events a day or more apart", () => {
    const options = convert(
      applyAutoSQLTimeSeries,
      panel(false, rawTimestampField, RAW_SQL),
      RAW_EVENT_MICROS,
      "UTC",
    );
    expect(tooltipHeader(options, 1)).toBe("2026-12-02 09:05:51");
    expect(crosshairLabel(options, 1)).toBe("2026-12-02 09:05:51");
  });

  it.each([
    ["builder", applyAutoSQLTimeSeries, panel(false, rawTimestampField, RAW_SQL)],
    ["custom SQL", applyCustomSQLTimeSeries, panel(true, customField, RAW_SQL)],
  ] as const)("%s: places a time-shifted raw timestamp where main does", (_, apply, schema) => {
    const gap = 3_600_000;
    const options = convert(apply, schema, RAW_EVENT_MICROS, "UTC", {
      queries: [{ timeRangeGap: { seconds: gap } }],
    });
    expect(options.series[0].data[1][0].getTime()).toBe((RAW_EVENT_MICROS[1] + gap) / 1000);
  });

  it.each([
    ["builder", applyAutoSQLTimeSeries, panel(false, histogramField, DAILY_SQL)],
    ["custom SQL", applyCustomSQLTimeSeries, panel(true, customField, DAILY_SQL)],
  ] as const)("%s: converts when the query metadata has no time-shift gap", (_, apply, schema) => {
    const options = convert(apply, schema, DAILY_KEYS, "UTC", { queries: [{}] });
    expect(tooltipHeader(options, 1)).toBe("2026-12-07");
  });
});
