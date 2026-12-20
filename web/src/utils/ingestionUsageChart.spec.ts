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

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildIngestionUsageChart } from "./ingestionUsageChart";

const t = ((key: string, params?: Record<string, unknown>) =>
  `${key}:${JSON.stringify(params ?? {})}`) as any;

describe("buildIngestionUsageChart west of UTC", () => {
  const originalTz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "America/New_York";
  });
  afterAll(() => {
    process.env.TZ = originalTz;
  });

  it.each([["2026-05-01T00:00:00+00:00"], ["2026-05-01T00:00:00Z"], ["2026-05-01T00:00:00"]])(
    "labels the UTC day %s as day 1 of May",
    (ts) => {
      const chart = buildIngestionUsageChart([{ ts, value: 10 }], null, t)!;

      expect(chart.options.xAxis.data).toEqual(["1"]);
      const tooltip = chart.options.tooltip.formatter([{ name: "1", value: 10 }]);
      expect(tooltip).toContain('"month":"May"');
    },
  );

  it("drops days the server sent without a timestamp", () => {
    const chart = buildIngestionUsageChart(
      [
        { ts: "", value: 5 },
        { ts: "2026-05-02T00:00:00Z", value: 20 },
      ],
      null,
      t,
    )!;

    expect(chart.options.xAxis.data).toEqual(["2"]);
  });

  it("shows no chart when every entry lacks a timestamp", () => {
    expect(buildIngestionUsageChart([{ ts: "", value: 5 }], null, t)).toBeNull();
  });
});
