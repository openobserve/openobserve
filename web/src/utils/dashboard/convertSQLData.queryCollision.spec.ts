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
import { tooltipText } from "@/test/unit/helpers/tooltipText";
import { convertMultiSQLData } from "./convertSQLData";
import { toSeriesOverrideEntry } from "./seriesOverrides";

const store = {
  state: {
    theme: "light",
    timezone: "UTC",
    zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 100 },
    selectedOrganization: { identifier: "default" },
  },
};

const query = (alias: string, label: string, queryLabel = "") => ({
  query: "SELECT 1",
  customQuery: false,
  fields: {
    stream: "default",
    stream_type: "logs",
    x: [{ label: "Category", alias: "cat", column: "cat", args: [] }],
    y: [{ label, alias, column: alias, aggregationFunction: "count", args: [] }],
    z: [],
    breakdown: [],
    filter: { conditions: [] },
  },
  config: { query_label: queryLabel },
});

// One result per entry: [panel query index, time-shift label].
const convert = async (
  queries: any[],
  results: [number, string][],
  type = "line",
  panelExtra: Record<string, unknown> = {},
) => {
  const panel = { id: "p", type, queryType: "sql", queries, config: {}, ...panelExtra };
  const data = results.map(([index]) => [
    { cat: "a", [queries[index].fields.y[0].alias]: 1 + index },
    { cat: "b", [queries[index].fields.y[0].alias]: 2 + index },
  ]);
  const result: any = await convertMultiSQLData(
    panel,
    data,
    store,
    { value: { offsetWidth: 800, offsetHeight: 400 } },
    { value: null },
    { value: results.map(() => []) },
    {
      queries: results.map(([panelQueryIndex, periodAsStr]) => ({
        query: "SELECT 1",
        startTime: 1704067200000000,
        endTime: 1704068400000000,
        timeRangeGap: { seconds: periodAsStr ? 3600 : 0, periodAsStr },
        panelQueryIndex,
      })),
    },
    { height: "400px" },
    { value: [] },
    false,
  );
  return result.options;
};

const run = async (...args: Parameters<typeof convert>) =>
  (await convert(...args)).series.filter((s: any) => s.name);

const overrides = (...list: any[]) => ({
  override_config: list.map((override) => toSeriesOverrideEntry(override)),
});

const twoCounts = [query("v1", "count"), query("v2", "count")];
const twoResults: [number, string][] = [
  [0, ""],
  [1, ""],
];

describe("two queries whose series get the same name", () => {
  it.each(["line", "bar", "area"])(
    "%s: the later query's series is named after its query and drawn in its own colour",
    async (type) => {
      const series = await run(
        [query("v1", "count"), query("v2", "count")],
        [
          [0, ""],
          [1, ""],
        ],
        type,
      );
      expect(series.map((s: any) => s.name)).toEqual(["count", "count (Query 2)"]);
      expect(series[1].color).not.toBe(series[0].color);
    },
  );

  it("area: the renamed series' fill follows its own colour", async () => {
    const series = await run(
      [query("v1", "count"), query("v2", "count")],
      [
        [0, ""],
        [1, ""],
      ],
      "area",
    );
    expect(series[1].areaStyle.color).not.toEqual(series[0].areaStyle.color);
  });

  it("leaves names and colours alone when nothing collides", async () => {
    const series = await run(
      [query("v1", "count"), query("v2", "errors")],
      [
        [0, ""],
        [1, ""],
      ],
    );
    const alone = await run([query("v2", "errors")], [[0, ""]]);
    expect(series.map((s: any) => s.name)).toEqual(["count", "errors"]);
    expect(series[1].color).toBe(alone[0].color);
  });

  it("keeps a query label as the name", async () => {
    const series = await run(
      [query("v1", "count"), query("v2", "count", "Errors")],
      [
        [0, ""],
        [1, ""],
      ],
    );
    expect(series.map((s: any) => s.name)).toEqual(["count", "Errors"]);
  });

  it("still separates a query whose label is the bare template the label field fills in on focus", async () => {
    const series = await run(
      [query("v1", "count"), query("v2", "count", "{field_name}")],
      twoResults,
    );
    expect(series.map((s: any) => s.name)).toEqual(["count", "count (Query 2)"]);
  });

  it("gives the later query's time-shifted series the same name suffix and its primary's colour", async () => {
    const series = await run(
      [query("v1", "count"), query("v2", "count")],
      [
        [0, ""],
        [1, ""],
        [1, "1 Hour ago"],
      ],
    );
    expect(series.map((s: any) => s.name)).toEqual([
      "count",
      "count (Query 2)",
      "count (Query 2) (1 Hour ago)",
    ]);
    expect(series[2].color).toBe(series[1].color);
    expect(series[1].color).not.toBe(series[0].color);
  });

  it("numbers a series by the panel's own query when an earlier query is hidden", async () => {
    // The renderer drops hidden query 2, so the second shown query is the panel's query 3.
    const series = await run(twoCounts, twoResults, "line", { panelQueryIndexes: [0, 2] });
    expect(series.map((s: any) => s.name)).toEqual(["count", "count (Query 3)"]);
  });

  it("keeps a colour mapping saved for the original name on both series", async () => {
    const color = {
      mode: "palette-classic-by-series",
      colorBySeries: [{ value: "count", color: "#ff0000" }],
    };
    const series = await run(twoCounts, twoResults, "line", { config: { color } });
    expect(series.map((s: any) => s.name)).toEqual(["count", "count (Query 2)"]);
    expect(series.map((s: any) => s.color)).toEqual(["#ff0000", "#ff0000"]);
  });

  it("applies a series override saved for the original name to both series, tooltips included", async () => {
    const config = {
      override_config: [
        {
          field: { matchBy: "series", value: "count" },
          config: [
            { type: "series_color", value: "#00aa00" },
            { type: "unit", value: { unit: "percent" } },
          ],
        },
      ],
    };
    const panel = { id: "p", type: "bar", queryType: "sql", queries: twoCounts, config };
    const result: any = await convertMultiSQLData(
      panel,
      [[{ cat: "a", v1: 7 }], [{ cat: "a", v2: 7 }]],
      store,
      { value: { offsetWidth: 800, offsetHeight: 400 } },
      { value: null },
      { value: [[], []] },
      { queries: [{ panelQueryIndex: 0 }, { panelQueryIndex: 1 }] },
      { height: "400px" },
      { value: [] },
      false,
    );
    const series = result.options.series.filter((s: any) => s.name);
    expect(series.map((s: any) => s.color)).toEqual(["#00aa00", "#00aa00"]);
    const html = result.options.tooltip.formatter(
      series.map((s: any, seriesIndex: number) => ({
        seriesName: s.name,
        seriesIndex,
        name: "a",
        marker: "",
        value: 7,
        data: 7,
      })),
    );
    expect(tooltipText(html)).toContain("count : 7.00%");
    expect(tooltipText(html)).toContain("count (Query 2) : 7.00%");
  });

  it("applies a colour mapping saved for the numbered name to that series only", async () => {
    const plain = await run(twoCounts, twoResults);
    const color = {
      mode: "palette-classic-by-series",
      colorBySeries: [{ value: "count (Query 2)", color: "#00ff00" }],
    };
    const series = await run(twoCounts, twoResults, "line", { config: { color } });
    expect(series.map((s: any) => s.color)).toEqual([plain[0].color, "#00ff00"]);
  });

  it.each([
    ["name", "count (Query 2)"],
    ["regex", "Query 2"],
  ])("applies a %s override on the numbered name to that series only", async (matchBy, value) => {
    const plain = await run(twoCounts, twoResults);
    const options = await convert(twoCounts, twoResults, "line", {
      config: overrides({
        matchBy,
        value,
        displayName: "Errors",
        color: "#123456",
        style: { lineWidth: 4 },
      }),
    });
    const series = options.series.filter((s: any) => s.name);
    expect(series.map((s: any) => s.color)).toEqual([plain[0].color, "#123456"]);
    expect(series.map((s: any) => s.lineStyle?.width)).toEqual([plain[0].lineStyle?.width, 4]);
    expect(String(options.legend.formatter("count (Query 2)"))).toContain("Errors");
    expect(String(options.legend.formatter("count"))).not.toContain("Errors");
  });

  it("draws a threshold saved for the original name on both series", async () => {
    const thresholds = {
      mode: "absolute",
      showAs: "color",
      baseColor: null,
      steps: [{ value: 1, color: "#ff0000" }],
    };
    const options = await convert(twoCounts, twoResults, "line", {
      config: overrides({ matchBy: "name", value: "count", thresholds }),
    });
    const drawn = options.series.flatMap((s: any, index: number) => (s.name ? [index] : []));
    const covered = [options.visualMap ?? []].flat().map((map: any) => map.seriesIndex);
    expect(covered).toEqual(drawn);
  });
});

describe("an empty first query", () => {
  it("still applies a unit override saved for the original name in a numbered series' tooltip", async () => {
    const queries = [query("v1", "count"), query("v2", "count"), query("v3", "count")];
    const panel = {
      id: "p",
      type: "bar",
      queryType: "sql",
      queries,
      config: overrides({ matchBy: "name", value: "count", unit: "percent" }),
    };
    const result: any = await convertMultiSQLData(
      panel,
      [[], [{ cat: "a", v2: 7 }], [{ cat: "a", v3: 7 }]],
      store,
      { value: { offsetWidth: 800, offsetHeight: 400 } },
      { value: null },
      { value: [[], [], []] },
      { queries: [{ panelQueryIndex: 0 }, { panelQueryIndex: 1 }, { panelQueryIndex: 2 }] },
      { height: "400px" },
      { value: [] },
      false,
    );
    const params = result.options.series
      .map((s: any, seriesIndex: number) => ({
        seriesName: s.name,
        seriesIndex,
        name: "a",
        marker: "",
        value: 7,
        data: 7,
      }))
      .filter((p: any) => p.seriesName);
    const html = result.options.tooltip.formatter(params);
    expect(tooltipText(html)).toContain("count (Query 3) : 7.00%");
  });
});
