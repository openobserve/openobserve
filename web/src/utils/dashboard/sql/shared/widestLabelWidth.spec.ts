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

import { describe, expect, it, vi } from "vitest";

vi.mock("../../chartDimensionUtils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // Wide capitals measure wider than narrow ones of the same count.
  calculateWidthText: (text: string) =>
    [...(text ?? "")].reduce((sum, ch) => sum + (/[EMWR]/.test(ch) ? 9 : 6), 0),
}));

import { convertMultiSQLData } from "../../convertSQLData";

const store = {
  state: {
    theme: "light",
    timezone: "UTC",
    zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 100 },
    selectedOrganization: { identifier: "default" },
  },
};

// The h-bar category axis, as an h-bar panel of span statuses draws it.
const categoryAxis = async (config: Record<string, unknown>) => {
  const panel = {
    id: "p",
    type: "h-bar",
    queryType: "sql",
    queries: [
      {
        query: "SELECT 1",
        customQuery: false,
        fields: {
          stream: "default",
          stream_type: "logs",
          x: [{ label: "Status", alias: "cat", column: "cat", args: [] }],
          y: [{ label: "v1", alias: "v1", column: "v1", aggregationFunction: "count", args: [] }],
          z: [],
          breakdown: [],
          filter: { conditions: [] },
        },
        config: {},
      },
    ],
    config,
  };
  const data = [
    [
      { cat: "UNSET", v1: 5 },
      { cat: "OK", v1: 3 },
      { cat: "ERROR", v1: 2 },
    ],
  ];
  const result = (await convertMultiSQLData(
    panel,
    data,
    store,
    { value: { offsetWidth: 800, offsetHeight: 400 } },
    { value: null },
    { value: [[]] },
    {
      queries: [
        {
          query: "SELECT 1",
          startTime: 1704067200000000,
          endTime: 1704068400000000,
          timeRangeGap: { seconds: 0, periodAsStr: "" },
          panelQueryIndex: 0,
        },
      ],
    },
    { height: "400px" },
    { value: [] },
    false,
  )) as { options: { yAxis: { axisLabel: { width: number } }[] } };
  return result.options.yAxis[0];
};

describe("h-bar category label width", () => {
  it("sizes labels by the longest string unless the panel passes its own width", async () => {
    expect((await categoryAxis({})).axisLabel.width).toBe(6 * 4 + 9 + 2);
    expect((await categoryAxis({ category_label_width: 44 })).axisLabel.width).toBe(44);
  });

  it("caps a passed width like the measured one", async () => {
    expect((await categoryAxis({ category_label_width: 400 })).axisLabel.width).toBe(120);
  });
});
