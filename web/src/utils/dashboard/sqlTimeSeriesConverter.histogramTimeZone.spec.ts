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
import { sqlHistogramHasTimeZone } from "@/utils/dashboard/histogramTimeZone";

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

  it("labels the zoned bucket the same in the UTC view", () => {
    expect(labels(apply, customQuery, ZONED_SQL, "UTC")).toEqual(["10-29 00:00", "10-30 00:00"]);
  });

  it("still converts a histogram without a time zone into the viewer's zone", () => {
    expect(labels(apply, customQuery, PLAIN_SQL, "America/New_York")).toEqual([
      "10-28 20:00",
      "10-29 20:00",
    ]);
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
