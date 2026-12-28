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
  hasHistogramInterval,
  sqlHistogramWidth,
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
          ? [{ alias: "x_axis_1" }]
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
        sqlHistogramTimeZone(`SELECT histogram(_timestamp, '1 hour', '${zone}') AS x FROM t`, "x"),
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
  const zoneOf = (sql: string) => sqlHistogramTimeZone(sql, "x_axis_1");

  it.each([
    [
      `SELECT histogram(_timestamp, '1 day', 'America/New_York') AS x_axis_1 FROM t`,
      "America/New_York",
    ],
    [
      `SELECT HISTOGRAM( _timestamp , '1 hour' , 'Asia/Kolkata' ) "x_axis_1" FROM t`,
      "Asia/Kolkata",
    ],
    [`select count(*) as y, histogram(coalesce(a, b), '1 hour', 'UTC') x_axis_1 from t`, "UTC"],
    [`SELECT histogram(_timestamp, '1 day') AS x_axis_1 FROM t`, null],
    [`SELECT histogram(_timestamp, '1 day', 'Not/AZone') AS x_axis_1 FROM t`, null],
  ])("%s -> %s", (sql, expected) => {
    expect(zoneOf(sql)).toBe(expected);
  });

  it.each([
    [
      "a commented-out zoned histogram",
      `SELECT -- histogram(_timestamp, '1 hour', '+05:30') AS x_axis_1,\n /* histogram(_timestamp, '1 hour', '+05:30') AS x_axis_1, */ histogram(_timestamp, '1 hour') AS x_axis_1 FROM t`,
    ],
    [
      "a zoned histogram inside a CTE under a plain outer one",
      `WITH z AS (SELECT histogram(_timestamp, '1 hour', '+05:30') AS x_axis_1 FROM t) SELECT histogram(_timestamp, '1 hour') AS x_axis_1 FROM z`,
    ],
    [
      "a zoned histogram inside a subquery",
      `SELECT x_axis_1 FROM (SELECT histogram(_timestamp, '1 hour', '+05:30') AS x_axis_1 FROM t)`,
    ],
    [
      "a zoned histogram on a non-x column",
      `SELECT histogram(_timestamp, '1 hour') AS x_axis_1, histogram(_timestamp, '1 hour', '+05:30') AS local_hour FROM t`,
    ],
    [
      "a zoned histogram in a string literal",
      `SELECT 'histogram(_timestamp, ''1 hour'', ''+05:30'') AS x_axis_1' AS note, histogram(_timestamp, '1 hour') AS x_axis_1 FROM t`,
    ],
    [
      "a zoned histogram that is only part of the x expression",
      `SELECT histogram(_timestamp, '1 hour', '+05:30') + INTERVAL '1 hour' AS x_axis_1 FROM t`,
    ],
    [
      "a set operation",
      `SELECT histogram(_timestamp, '1 hour', '+05:30') AS x_axis_1 FROM a UNION ALL SELECT histogram(_timestamp, '1 hour', '+05:30') AS x_axis_1 FROM b`,
    ],
  ])("uses no zone for %s", (_, sql) => {
    expect(zoneOf(sql)).toBeNull();
  });

  it("ignores a missing query or x alias", () => {
    expect(sqlHistogramTimeZone(undefined, "x_axis_1")).toBeNull();
    expect(
      sqlHistogramTimeZone(`SELECT histogram(_timestamp, '1 hour', 'UTC') AS x FROM t`, undefined),
    ).toBeNull();
  });
});

describe("hasHistogramInterval", () => {
  const minute = 60_000;
  const agrees = (x: string) =>
    hasHistogramInterval("x_axis_1", `SELECT ${x} AS x_axis_1 FROM t`, undefined, minute);

  it.each([
    ["an automatic interval", "histogram(_timestamp)"],
    ["the same interval", "histogram(_timestamp, '1 minute')"],
    ["one the backend widened", "histogram(_timestamp, '1 second')"],
  ])("agrees with %s", (_, x) => expect(agrees(x)).toBe(true));

  it.each([
    ["a wider interval", "histogram(_timestamp, '1 week')"],
    ["a month", "histogram(_timestamp, '1 month')"],
    ["an interval it cannot read", "histogram(_timestamp, $interval)"],
    ["an x that is no histogram", "date_trunc('hour', _timestamp)"],
  ])("does not agree with %s", (_, x) => expect(agrees(x)).toBe(false));
});

describe("sqlHistogramWidth", () => {
  const intervalOf = (sql: string) => sqlHistogramWidth(sql, "x_axis_1");

  it.each([
    [`SELECT histogram(_timestamp, '1 day') AS x_axis_1 FROM t`, 86_400_000],
    [`SELECT histogram(_timestamp, '2 hours', 'Asia/Kolkata') AS x_axis_1 FROM t`, 7_200_000],
    [`SELECT histogram(_timestamp, '5m') AS x_axis_1 FROM t`, 300_000],
    [`SELECT histogram(_timestamp, '30 Seconds') AS x_axis_1 FROM t`, 30_000],
    [`SELECT histogram(_timestamp, '10second') AS x_axis_1 FROM t`, 10_000],
    [`SELECT histogram(_timestamp, interval '1 day') AS x_axis_1 FROM t`, 86_400_000],
    [`SELECT histogram(_timestamp, '1 week') AS x_axis_1 FROM t`, 604_800_000],
    [`SELECT histogram(_timestamp, '2w') AS x_axis_1 FROM t`, 1_209_600_000],
    [`SELECT histogram(_timestamp, '1 month') AS x_axis_1 FROM t`, "months"],
    [`SELECT histogram(_timestamp, '3 mons') AS x_axis_1 FROM t`, "months"],
    [`SELECT histogram(_timestamp, '1 Year') AS x_axis_1 FROM t`, "months"],
  ])("%s -> %s", (sql, expected) => {
    expect(intervalOf(sql)).toBe(expected);
  });

  it.each([
    ["an automatic interval", `SELECT histogram(_timestamp) AS x_axis_1 FROM t`],
    ["a zero interval", `SELECT histogram(_timestamp, '0 seconds') AS x_axis_1 FROM t`],
    [
      "a unit arrow's interval cast rejects",
      `SELECT histogram(_timestamp, '1 fortnight') AS x_axis_1 FROM t`,
    ],
    ["an interval from a variable", `SELECT histogram(_timestamp, $interval) AS x_axis_1 FROM t`],
    ["a histogram on a non-x column", `SELECT histogram(_timestamp, '1 day') AS other FROM t`],
  ])("has no interval for %s", (_, sql) => {
    expect(intervalOf(sql)).toBeNull();
  });
});
