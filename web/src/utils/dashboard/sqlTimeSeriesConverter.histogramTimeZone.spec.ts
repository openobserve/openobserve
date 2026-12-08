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
import { format } from "date-fns";
import {
  applyAutoSQLTimeSeries,
  applyCustomSQLTimeSeries,
} from "@/utils/dashboard/sqlTimeSeriesConverter";
import {
  histogramKeyToChartDate,
  sqlHistogramHasTimeZone,
  sqlHistogramTimeZone,
} from "@/utils/dashboard/histogramTimeZone";

const DAY_KEYS = ["2025-10-29T00:00:00", "2025-10-30T00:00:00"];

const options = () => ({
  xAxis: [{ data: [...DAY_KEYS], type: "category", axisLabel: {}, name: "" }],
  series: [{ name: "count", data: [5, 7] }],
  tooltip: {},
});

const store = (timezone: string) => ({
  state: { theme: "light", timezone, zoConfig: { timestamp_column: "_timestamp" } },
});

const panel = (customQuery: boolean, query: string) => ({
  type: "bar",
  id: "p",
  config: { unit: "default", decimals: 2, trellis: { layout: null } },
  queries: [
    {
      customQuery,
      query,
      fields: {
        x: customQuery
          ? []
          : [
              {
                alias: "x_axis_1",
                functionName: "histogram",
                args: [{ type: "field", value: { field: "_timestamp" } }],
              },
            ],
        y: [{ label: "Count" }],
      },
    },
  ],
});

const metadata = { queries: [{ timeRangeGap: { seconds: 0 } }] };

const UTC_HOUR_SQL =
  "SELECT histogram(_timestamp, '1 hour', 'UTC') AS x_axis_1, count(*) FROM \"logs\" GROUP BY x_axis_1";

const labels = (
  apply: typeof applyAutoSQLTimeSeries,
  customQuery: boolean,
  sql: string,
  timezone: string,
) => {
  const opts = options();
  apply(opts, panel(customQuery, sql), store(timezone), metadata, { value: null });
  return opts.series[0].data.map((point: unknown) =>
    format((point as [Date, number])[0], "MM-dd HH:mm"),
  );
};

const ZONED_SQL =
  "SELECT histogram(_timestamp, '1 day', 'America/New_York') AS x_axis_1, count(*) FROM \"logs\" GROUP BY x_axis_1";
const PLAIN_SQL =
  "SELECT histogram(_timestamp, '1 day') AS x_axis_1, count(*) FROM \"logs\" GROUP BY x_axis_1";

describe.each([
  ["builder", applyAutoSQLTimeSeries, false],
  ["custom SQL", applyCustomSQLTimeSeries, true],
] as const)("%s histogram time zone", (_, apply, customQuery) => {
  it("labels a New York day bucket at its own midnight in the New York view", () => {
    expect(labels(apply, customQuery, ZONED_SQL, "America/New_York")).toEqual([
      "10-29 00:00",
      "10-30 00:00",
    ]);
  });

  it("shows a New York day bucket at its UTC instant in the UTC view", () => {
    expect(labels(apply, customQuery, ZONED_SQL, "UTC")).toEqual(["10-29 04:00", "10-30 04:00"]);
  });

  it("places a UTC-zoned bucket inside the New York axis range", () => {
    const opts = options();
    const startUs = Date.UTC(2025, 9, 29) * 1000;
    const endUs = Date.UTC(2025, 9, 31) * 1000;
    apply(
      opts,
      panel(customQuery, UTC_HOUR_SQL),
      store("America/New_York"),
      { queries: [{ timeRangeGap: { seconds: 0 }, startTime: startUs, endTime: endUs }] },
      { value: null },
    );
    const xs = opts.series[0].data.map((point: unknown) => (point as [Date, number])[0].getTime());
    const axis = opts.xAxis[0] as unknown as { min: Date; max: Date };
    expect(xs.every((x: number) => x >= axis.min.getTime() && x <= axis.max.getTime())).toBe(true);
    expect(format(new Date(xs[0]), "MM-dd HH:mm")).toBe("10-28 20:00");
  });

  it("still converts a histogram without a time zone into the viewer's zone", () => {
    expect(labels(apply, customQuery, PLAIN_SQL, "America/New_York")).toEqual([
      "10-28 20:00",
      "10-29 20:00",
    ]);
  });
});

describe("a histogram zone named by a dashboard variable", () => {
  it.each([
    ["builder", applyAutoSQLTimeSeries, false],
    ["custom SQL", applyCustomSQLTimeSeries, true],
  ] as const)("%s: reads the zone from the executed SQL", (_, apply, customQuery) => {
    const opts = options();
    apply(
      opts,
      panel(customQuery, ZONED_SQL.replace("'America/New_York'", "'$tz'")),
      store("UTC"),
      {
        queries: [
          {
            timeRangeGap: { seconds: 0 },
            query: ZONED_SQL.replace("'America/New_York'", "'Asia/Kolkata'"),
          },
        ],
      },
      { value: null },
    );
    expect(
      opts.series[0].data.map((point: unknown) =>
        format((point as [Date, number])[0], "MM-dd HH:mm"),
      ),
    ).toEqual(["10-28 18:30", "10-29 18:30"]);
  });
});

describe("builder histogram time zone argument", () => {
  it("reads the zone from the field's third argument", () => {
    const opts = options();
    const schema = panel(false, PLAIN_SQL);
    schema.queries[0].fields.x[0].args.push(
      { type: "histogramInterval", value: "1 day" } as never,
      { type: "string", value: "America/New_York" } as never,
    );
    applyAutoSQLTimeSeries(opts, schema, store("UTC"), metadata, { value: null });
    expect(
      opts.series[0].data.map((point: unknown) =>
        format((point as [Date, number])[0], "MM-dd HH:mm"),
      ),
    ).toEqual(["10-29 04:00", "10-30 04:00"]);
  });
});

describe("a zoned histogram across a DST change", () => {
  it.each([
    ["builder", applyAutoSQLTimeSeries, false],
    ["custom SQL", applyCustomSQLTimeSeries, true],
  ] as const)(
    "%s: shifts every bucket back by the zone's offset at the query end, as the backend does",
    (_, apply, customQuery) => {
      const opts = options();
      opts.xAxis[0].data = ["2026-10-30T00:00:00", "2026-11-02T00:00:00"];
      apply(
        opts,
        panel(customQuery, ZONED_SQL),
        store("UTC"),
        {
          queries: [
            {
              timeRangeGap: { seconds: 0 },
              startTime: Date.UTC(2026, 9, 30) * 1000,
              endTime: Date.UTC(2026, 10, 2) * 1000,
            },
          ],
        },
        { value: null },
      );
      expect(
        opts.series[0].data.map((point: unknown) =>
          format((point as [Date, number])[0], "MM-dd HH:mm"),
        ),
      ).toEqual(["10-30 05:00", "11-02 05:00"]);
    },
  );
});

describe("histogram zone names resolve like the backend", () => {
  const at = (zone: string, key: string) =>
    format(
      histogramKeyToChartDate(
        key,
        sqlHistogramTimeZone(`histogram(_timestamp, '1 hour', '${zone}')`),
        "UTC",
        0,
        0,
      ),
      "MM-dd HH:mm",
    );

  it.each([
    ["CST", "2026-10-30T08:00:00", "10-30 00:00"],
    ["cst", "2026-10-30T08:00:00", "10-30 00:00"],
    ["+05:30", "2026-10-30T05:30:00", "10-30 00:00"],
    ["-07:00", "2026-10-29T17:00:00", "10-30 00:00"],
    ["UTC", "2026-10-30T00:00:00", "10-30 00:00"],
    ["Asia/Kolkata", "2026-10-30T05:30:00", "10-30 00:00"],
  ])("%s", (zone, key, expected) => {
    expect(at(zone, key)).toBe(expected);
  });
});

describe("sqlHistogramTimeZone", () => {
  it.each([
    ["histogram(_timestamp, '1 day', 'America/New_York')", "America/New_York"],
    ["histogram(coalesce(a, b), '1 hour', 'UTC')", "UTC"],
    ["histogram(_timestamp, '1 day')", null],
    ["histogram(_timestamp, '1 day', 'Not/AZone')", null],
  ])("%s -> %s", (sql, expected) => {
    expect(sqlHistogramTimeZone(sql)).toBe(expected);
  });
});

describe("sqlHistogramHasTimeZone", () => {
  it.each([
    ["histogram(_timestamp, '1 day', 'America/New_York')", true],
    ["HISTOGRAM( _timestamp , '1 hour' , 'Asia/Kolkata' )", true],
    ["histogram(coalesce(a, b), '1 day', 'UTC')", true],
    ["histogram(_timestamp, '1 day')", false],
    ["histogram(_timestamp)", false],
    ["histogram(coalesce(a, b, c), 'a,b')", false],
    ["SELECT count(*) FROM t", false],
  ])("%s -> %s", (sql, expected) => {
    expect(sqlHistogramHasTimeZone(sql)).toBe(expected);
  });

  it("ignores a missing query", () => {
    expect(sqlHistogramHasTimeZone(undefined)).toBe(false);
  });
});
