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

import { convertStateTimelineData } from "@/utils/dashboard/convertStateTimelineData";
import { describe, expect, it } from "vitest";
import {
  drawsSeriesLine,
  emptySeriesOverrideDraft,
  getLegendSeriesNames,
  getSeriesMatchNames,
  getSeriesOverrideEntries,
  isDecimalsOutOfRange,
  isSeriesOverrideEntry,
  parseDecimals,
  readOriginalNames,
  serializeSeriesOverride,
  serializeSeriesOverrides,
  seriesPatternError,
  seriesStyleErrors,
  toSeriesOverrideDraft,
  withoutHiddenQueries,
  withSeriesOverrideEntries,
} from "./useSeriesFormatting";

const steps = { mode: "absolute", steps: [{ value: 500, color: "#f59e0b" }] } as const;

const entry = (value: string, config: any[], matchBy = "series") => ({
  field: { matchBy, value },
  config,
});

describe("toSeriesOverrideDraft / serializeSeriesOverride", () => {
  it("round-trips a full stored entry in the override_config shape", () => {
    const stored = entry(
      "^api-",
      [
        { type: "unit", value: { unit: "custom", customUnit: "req" } },
        { type: "decimals", value: 0 },
        { type: "display_name", value: "API" },
        { type: "series_color", value: "#ef4444" },
        { type: "thresholds", value: steps },
      ],
      "series_regex",
    );
    expect(serializeSeriesOverride(toSeriesOverrideDraft(stored))).toEqual(stored);
  });

  it("copies thresholds so editing the draft leaves the stored entry alone", () => {
    const stored = entry("a", [
      { type: "thresholds", value: { steps: [{ value: 1, color: "#000" }] } },
    ]);
    const draft = toSeriesOverrideDraft(stored);
    draft.thresholds!.steps![0].value = 99;
    expect((stored.config[0].value as any).steps[0].value).toBe(1);
  });

  it("writes only the settings that are set", () => {
    const draft = {
      ...emptySeriesOverrideDraft("name", "cart"),
      displayName: "   ",
      unit: "bytes",
      unitCustom: "ignored unless custom",
      decimals: "",
      thresholds: { mode: "absolute" as const, steps: [] },
    };
    expect(serializeSeriesOverride(draft)).toEqual(
      entry("cart", [{ type: "unit", value: { unit: "bytes", customUnit: "" } }]),
    );
  });

  it("drops an override that matches nothing or sets nothing", () => {
    expect(serializeSeriesOverride(emptySeriesOverrideDraft("regex"))).toBeNull();
    expect(serializeSeriesOverride(emptySeriesOverrideDraft("name", "a"))).toBeNull();
    expect(
      serializeSeriesOverrides([
        emptySeriesOverrideDraft("regex", "  "),
        emptySeriesOverrideDraft("name", "a"),
        { ...emptySeriesOverrideDraft("name", "b"), color: "#000000" },
      ]),
    ).toEqual([entry("b", [{ type: "series_color", value: "#000000" }])]);
  });

  it("reads an unknown or missing matchBy as an exact series match", () => {
    expect(toSeriesOverrideDraft({ field: { value: "x" }, config: [] }).matchBy).toBe("name");
  });
});

describe("series entries inside override_config", () => {
  const table = { field: { matchBy: "name", value: "latency" }, config: [] };
  const legacy = { field: { value: "service" }, config: [] };
  const a = entry("a", [{ type: "series_color", value: "#111111" }]);
  const b = entry("^b", [{ type: "decimals", value: 1 }], "series_regex");

  it("tells series entries from table entries, old table entries included", () => {
    expect([table, legacy, a, b].map(isSeriesOverrideEntry)).toEqual([false, false, true, true]);
    expect(getSeriesOverrideEntries([table, a, legacy, b])).toEqual([a, b]);
    expect(getSeriesOverrideEntries(undefined)).toEqual([]);
  });

  it("replaces only the series entries and keeps the table entries in their order", () => {
    expect(withSeriesOverrideEntries([table, a, legacy, b], [b])).toEqual([table, legacy, b]);
    expect(withSeriesOverrideEntries([table, a], [])).toEqual([table]);
    expect(withSeriesOverrideEntries(undefined, [a])).toEqual([a]);
  });
});

describe("parseDecimals", () => {
  it.each([
    ["", null],
    [null, null],
    ["abc", null],
    ["-1", null],
    ["2", 2],
    ["2.7", 2],
    [0, 0],
    ["100", 100],
    ["500", 100],
  ])("parses %j as %j", (input, expected) => {
    expect(parseDecimals(input as any)).toBe(expected);
  });
});

describe("isDecimalsOutOfRange", () => {
  it.each([
    ["", false],
    [null, false],
    [undefined, false],
    ["0", false],
    [2, false],
    ["100", false],
    ["101", true],
    [500, true],
    ["-1", true],
    ["abc", true],
  ])("flags %j as %j", (input, expected) => {
    expect(isDecimalsOutOfRange(input as any)).toBe(expected);
  });
});

describe("seriesPatternError", () => {
  it("flags a pattern the linear-time engine rejects", () => {
    expect(seriesPatternError(emptySeriesOverrideDraft("regex", "(?=a)b"))).toBe("unsupported");
    expect(seriesPatternError(emptySeriesOverrideDraft("regex", "x".repeat(300)))).toBe("tooLong");
  });

  it("passes valid patterns, empty patterns and exact names", () => {
    expect(seriesPatternError(emptySeriesOverrideDraft("regex", "/^c/i"))).toBeNull();
    expect(seriesPatternError(emptySeriesOverrideDraft("regex", ""))).toBeNull();
    expect(seriesPatternError(emptySeriesOverrideDraft("name", "(?=a)b"))).toBeNull();
  });
});

describe("getLegendSeriesNames", () => {
  it("reads series names on axis charts, once each", () => {
    const options = { series: [{ name: "a" }, { name: "b" }, { name: "a" }, { markArea: {} }] };
    expect(getLegendSeriesNames(options, "line")).toEqual(["a", "b"]);
  });

  it("reads slice names on pie and donut", () => {
    const options = { series: [{ data: [{ name: "x" }, { name: "y" }] }] };
    expect(getLegendSeriesNames(options, "donut")).toEqual(["x", "y"]);
  });

  it("reads each gauge's data name", () => {
    const options = { series: [{ data: [{ name: "p95" }] }, { data: [{ name: "p99" }] }] };
    expect(getLegendSeriesNames(options, "gauge")).toEqual(["p95", "p99"]);
  });

  it("reads the metric label", () => {
    const options = { series: [{ _metricLabel: "Requests" }, { type: "line" }] };
    expect(getLegendSeriesNames(options, "metric")).toEqual(["Requests"]);
  });

  it("reads the categories of a plain bar whose one series has no name", () => {
    const options = {
      series: [{ type: "bar", data: [{ value: 1 }, { value: 2 }] }],
      xAxis: { type: "value" },
      yAxis: { type: "category", data: ["api", "web"] },
    };
    expect(getLegendSeriesNames(options, "h-bar")).toEqual(["api", "web"]);
    expect(getLegendSeriesNames({ ...options, series: [{ name: "count" }] }, "h-bar")).toEqual([
      "count",
    ]);
  });

  it("returns an empty list without options", () => {
    expect(getLegendSeriesNames(undefined, "line")).toEqual([]);
  });
});

describe("getSeriesMatchNames", () => {
  it("maps each query-numbered series to the name it had before its number", () => {
    const options = {
      series: [{ name: "count" }, { name: "count (Query 2)", _matchName: "count" }],
    };
    expect(getSeriesMatchNames(options)).toEqual({ "count (Query 2)": "count" });
    expect(getSeriesMatchNames(undefined)).toEqual({});
  });
});

describe("withoutHiddenQueries", () => {
  it("returns the source untouched when nothing is hidden", () => {
    const source = { panelSchema: { queries: [{}, {}] }, data: [[1], [2]], hiddenQueries: [] };
    expect(withoutHiddenQueries(source)).toBe(source);
  });

  it("drops a hidden SQL query from data, schema and metadata past a time-shifted one, like the panel does", () => {
    const source = {
      panelSchema: { queryType: "sql", queries: [{ q: "A" }, { q: "B" }, { q: "C" }] },
      data: [["a"], ["a 1h ago"], ["b"], ["c"]],
      metadata: {
        queries: [
          { panelQueryIndex: 0 },
          { panelQueryIndex: 0, shift: "1h" },
          { panelQueryIndex: 1 },
          { panelQueryIndex: 2 },
        ],
      },
      resultMetaData: [["ma"], ["ma2"], ["mb"], ["mc"]],
      hiddenQueries: [1],
    };
    const visible = withoutHiddenQueries(source);
    expect(visible.data).toEqual([["a"], ["a 1h ago"], ["c"]]);
    expect(visible.panelSchema.queries).toEqual([{ q: "A" }, { q: "C" }]);
    expect(visible.panelSchema.panelQueryIndexes).toEqual([0, 2]);
    expect(visible.metadata.queries).toEqual([
      { panelQueryIndex: 0 },
      { panelQueryIndex: 0, shift: "1h" },
      { panelQueryIndex: 1 },
    ]);
    expect(visible.resultMetaData).toEqual([["ma"], ["ma2"], ["mc"]]);
  });

  it("drops a hidden PromQL query with its shifted twin, by panel query index", () => {
    const source = {
      panelSchema: { queryType: "promql", queries: [{ q: "A" }, { q: "B" }] },
      data: ["A", "B", "A 1d ago", "B 1d ago"],
      metadata: {
        queries: [
          { panelQueryIndex: 0 },
          { panelQueryIndex: 1 },
          { panelQueryIndex: 0 },
          { panelQueryIndex: 1 },
        ],
      },
      resultMetaData: ["mA", "mB", "mA2", "mB2"],
      hiddenQueries: [1],
    };
    const visible = withoutHiddenQueries(source);
    expect(visible.data).toEqual(["A", "A 1d ago"]);
    expect(visible.metadata.queries).toEqual([{ panelQueryIndex: 0 }, { panelQueryIndex: 0 }]);
    expect(visible.resultMetaData).toEqual(["mA", "mA2"]);
    expect(visible.panelSchema.queries).toHaveLength(2);
  });

  it("numbers a same-named series by its panel query, as the chart does, when an earlier query is hidden", async () => {
    const aliases = ["v1", "v2", "v3"];
    const query = (alias: string) => ({
      query: "SELECT 1",
      customQuery: false,
      fields: {
        stream: "default",
        stream_type: "logs",
        x: [{ label: "Category", alias: "cat", column: "cat", args: [] }],
        y: [{ label: "count", alias, column: alias, aggregationFunction: "count", args: [] }],
        z: [],
        breakdown: [],
        filter: { conditions: [] },
      },
      config: {},
    });
    const source = {
      panelSchema: { id: "p", type: "line", queryType: "sql", queries: aliases.map(query) },
      data: aliases.map((alias) => [{ cat: "a", [alias]: 1 }]),
      metadata: {
        queries: aliases.map((_, panelQueryIndex) => ({
          query: "SELECT 1",
          startTime: 1704067200000000,
          endTime: 1704068400000000,
          timeRangeGap: { seconds: 0, periodAsStr: "" },
          panelQueryIndex,
        })),
      },
      resultMetaData: [[], [], []],
      hiddenQueries: [1],
    };
    const store = {
      state: {
        theme: "light",
        timezone: "UTC",
        zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 100 },
        selectedOrganization: { identifier: "default" },
      },
    };
    const original = await readOriginalNames(withoutHiddenQueries(source), "line", store);
    expect(original.names).toEqual(["count", "count (Query 3)"]);
    expect(original.matchNames).toEqual({ "count (Query 3)": "count" });
  });
});

describe("value mappings in a series override draft", () => {
  it("round-trips the stored value_mappings through a draft", () => {
    const stored = {
      field: { matchBy: "series_regex", value: "^gpu" },
      config: [
        { type: "display_name", value: "GPU" },
        { type: "value_mappings", value: [{ type: "regex", pattern: "^power", color: "#ffaa00" }] },
      ],
    };
    const draft = toSeriesOverrideDraft(stored);
    expect(draft.valueMappings).toEqual(stored.config[1].value);
    expect(serializeSeriesOverride(draft)).toEqual(stored);
  });

  it("lists every rendered state timeline row by its raw entity, even one with only no data", () => {
    const converted = convertStateTimelineData(
      {
        id: "p",
        type: "state-timeline",
        queryType: "sql",
        config: {},
        queries: [
          {
            fields: {
              x: [{ alias: "x" }],
              y: [{ alias: "y", label: "state" }],
              breakdown: [{ alias: "b" }],
            },
          },
        ],
      },
      [
        [
          { x: "1970-01-01T00:00:00", b: "host-1", y: "up" },
          { x: "1970-01-01T00:00:00", b: "host-2", y: null },
        ],
      ],
      { state: { timezone: "UTC", theme: "light", selectedOrganization: { identifier: "o" } } },
      null,
      [[{ histogram_interval: 10 }]],
      null,
    );
    expect(getLegendSeriesNames(converted.options, "state-timeline", converted.extras)).toEqual([
      "host-1",
      "host-2",
    ]);
    expect(getLegendSeriesNames(converted.options, "state-timeline")).toEqual([]);
  });
});

describe("series style drafts", () => {
  it("reads and writes the hidden axis and transform next to main's styles", () => {
    const stored = {
      field: { matchBy: "series", value: "api" },
      config: [
        { type: "line_style", value: "dotted" },
        { type: "draw_style", value: "points" },
        { type: "y_axis", value: "hidden" },
        { type: "transform", value: "negative_y" },
      ],
    };
    const draft = toSeriesOverrideDraft(stored);
    expect(draft.style).toMatchObject({
      yAxis: "hidden",
      transform: "negative_y",
      drawStyle: "points",
      lineStyle: "dotted",
    });
    expect(serializeSeriesOverride(draft)).toEqual(stored);
  });

  it("a draft with no style keeps today's entry shape", () => {
    const draft = { ...emptySeriesOverrideDraft("name", "api"), displayName: "API" };
    expect(serializeSeriesOverride(draft)).toEqual({
      field: { matchBy: "series", value: "api" },
      config: [{ type: "display_name", value: "API" }],
    });
    expect(serializeSeriesOverride({ ...draft, displayName: "", drawStyle: null })).toBeNull();
  });

  it("drops an unknown stored style", () => {
    const draft = toSeriesOverrideDraft({
      field: { matchBy: "series", value: "api" },
      config: [{ type: "draw_style", value: "area" }],
    });
    expect(serializeSeriesOverride(draft)).toBeNull();
  });
});

describe("seriesStyleErrors", () => {
  const draftWith = (style: Record<string, unknown>) => {
    const draft = emptySeriesOverrideDraft("name", "api");
    return { ...draft, style: { ...draft.style, ...style } };
  };

  it.each([
    ["", false],
    ["  ", false],
    ["0", false],
    ["2.5", false],
    ["20", false],
    ["20.5", true],
    ["-5", true],
    ["abc", true],
  ])("line width %j out of range: %s", (lineWidth, expected) => {
    expect(seriesStyleErrors(draftWith({ lineWidth }), "line").lineWidth).toBe(expected);
  });

  it.each([
    ["", false],
    ["0", false],
    ["100", false],
    ["250", true],
    ["-1", true],
    ["1e3", true],
  ])("fill opacity %j out of range: %s", (fillOpacity, expected) => {
    expect(seriesStyleErrors(draftWith({ fillOpacity }), "area").fillOpacity).toBe(expected);
  });

  it("checks only the fields the dialog shows for the chart type", () => {
    const bad = draftWith({ lineWidth: "-5", fillOpacity: "250" });
    expect(seriesStyleErrors(bad, "bar")).toEqual({ lineWidth: false, fillOpacity: true });
    expect(
      seriesStyleErrors({ ...bad, style: { ...bad.style, drawStyle: "line" } }, "bar"),
    ).toEqual({ lineWidth: true, fillOpacity: true });
    expect(seriesStyleErrors(bad, "pie")).toEqual({ lineWidth: false, fillOpacity: false });
  });
});

describe("drawsSeriesLine", () => {
  it.each([
    ["line", null, true],
    ["area-stacked", null, true],
    ["bar", null, false],
    ["h-stacked", null, false],
    ["bar", "line", true],
    ["line", "bars", false],
    ["line", "points", false],
  ])("%s drawn as %s draws a line: %s", (chartType, drawStyle, expected) => {
    expect(drawsSeriesLine(chartType, drawStyle as any)).toBe(expected);
  });
});
