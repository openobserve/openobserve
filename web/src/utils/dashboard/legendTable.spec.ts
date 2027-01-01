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
import { buildLegendTableRows, legendTableKeys, withoutChartLegend } from "./legendTable";
import { TOOLTIP_SCROLL_STYLE } from "./promql/shared/types";
import { toSeriesOverrideEntry } from "./seriesOverrides";

const panel = (config: Record<string, unknown> = {}, type = "line") => ({
  type,
  config: { show_legends: true, legend_values: ["mean", "max"], decimals: 1, ...config },
});
const line = (name: string, values: unknown[], extra = {}) => ({
  name,
  type: "line",
  itemStyle: { color: "#123456" },
  data: values.map((value, index) => [index, value]),
  ...extra,
});

describe("legendTableKeys", () => {
  it("lists the chosen values in display order", () => {
    expect(legendTableKeys(panel())).toEqual(["max", "mean"]);
  });

  it.each([
    ["legends off", panel({ show_legends: false })],
    ["nothing chosen", panel({ legend_values: null })],
    ["a pie's values", panel({ legend_values: ["value", "percent"] })],
    ["a pie panel", panel({}, "pie")],
    [
      "a trellis panel",
      {
        ...panel({ trellis: { layout: "auto" } }),
        queries: [{ fields: { breakdown: [{ alias: "host" }] } }],
      },
    ],
  ])("is empty with %s", (_name, schema) => {
    expect(legendTableKeys(schema)).toEqual([]);
    expect(withoutChartLegend(schema)).toBe(schema);
  });

  it("turns the chart's own legend off without touching the saved panel", () => {
    const schema = panel();
    expect(withoutChartLegend(schema).config.show_legends).toBe(false);
    expect(schema.config.show_legends).toBe(true);
  });
});

describe("buildLegendTableRows", () => {
  const rows = (series: unknown[], config = {}, options = {}) =>
    buildLegendTableRows({ series, ...options }, panel(config));

  it("reads the values from the drawn points, skipping gaps", () => {
    const [row] = rows([line("a", ["1", null, 4, 2.5, null])]);
    expect(row).toMatchObject({
      name: "a",
      color: "#123456",
      min: 1,
      max: 4,
      mean: 2.5,
      last: 2.5,
    });
    expect(row.text).toEqual({ min: "1.0", max: "4.0", mean: "2.5", last: "2.5" });
  });

  it("shows a dash, not zero, for a series with no value", () => {
    const [row] = rows([line("a", [null, null])]);
    expect(row.max).toBeUndefined();
    expect(row.text.max).toBe("-");
  });

  it("merges series that share a legend entry", () => {
    expect(rows([line("a", [1]), line("a", [3])])).toMatchObject([{ name: "a", max: 3, mean: 2 }]);
  });

  it("lists the shares of a 100% stack as percents, not in the panel unit", () => {
    const schema = panel({ stack_mode: "percent", unit: "bytes" }, "stacked");
    const [row] = buildLegendTableRows({ series: [line("a", [25, 75])] }, schema);
    expect(row.text).toMatchObject({ min: "25.0%", max: "75.0%", mean: "50.0%" });
  });

  it("orders a mirrored series by the magnitudes it shows", () => {
    const override_config = [
      toSeriesOverrideEntry({ matchBy: "name", value: "a", style: { transform: "negative_y" } }),
    ];
    const [row] = rows([line("a", [-10, -50, -30])], { override_config });
    expect(row).toMatchObject({ min: 10, max: 50, mean: 30, last: 30 });
    expect(row.text).toMatchObject({ min: "10.0", max: "50.0" });
  });

  it("leaves out what the legend leaves out", () => {
    const series = [
      line("a", [1]),
      line("hidden", [1], { _hiddenFromLegend: true }),
      line("twin", [1], { _legendFollows: "a" }),
      line("", [1]),
      line("unlisted", [1]),
    ];
    const names = rows(series, {}, { legend: { data: ["a"] } }).map((row) => row.name);
    expect(names).toEqual(["a"]);
  });
});

it("tooltips wrap long names instead of cutting the value off", () => {
  expect(TOOLTIP_SCROLL_STYLE).toContain("white-space: normal");
  expect(TOOLTIP_SCROLL_STYLE).toContain("overflow-wrap: anywhere");
});
