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

import * as echarts from "echarts";
import { describe, expect, it } from "vitest";
import { ref } from "vue";

import { boundedChartSeries } from "@/composables/assistant/evidence";
import { MAX_CHART_POINTS } from "@/composables/assistant/pure";
import { getUnitValue } from "@/utils/dashboard/convertDataIntoUnitValue";
import { convertPanelData } from "@/utils/dashboard/convertPanelData";

import {
  CHART_X_FIELD,
  chartDecimals,
  chartInjectedData,
  chartPanelSchema,
  chartSummary,
} from "./chartPanelSchema";
import type { ChartSeries } from "./chartSeries";

const T0 = 1_765_000_000_000_000;
const STEP = 60_000_000;

// The wire `chart_series` a PromQL range query sends: one line per label set, aligned steps.
const promqlWire = {
  x_unit: "us",
  series: [
    {
      name: 'p95{service="checkout"}',
      points: [
        [T0, 310],
        [T0 + STEP, 1240],
        [T0 + 2 * STEP, 980],
      ],
    },
    {
      name: 'p95{service="inventory"}',
      points: [
        [T0, 400],
        [T0 + STEP, 412],
        [T0 + 2 * STEP, 405],
      ],
    },
  ],
};

// The wire `chart_series` a SQL histogram query sends: one line per measure column, ragged buckets.
const sqlWire = {
  x_unit: "us",
  series: [
    {
      name: "errors",
      points: [
        [T0, 3],
        [T0 + STEP, 7],
      ],
    },
    {
      name: "requests",
      points: [
        [T0 + STEP, 120],
        [T0 + 2 * STEP, 140],
      ],
    },
  ],
};

const fromWire = (wire: unknown): ChartSeries => {
  const chart = boundedChartSeries(wire);
  if (!chart) throw new Error("the wire payload was dropped");
  return chart;
};

const store = { state: { timezone: "UTC", theme: "light", zoConfig: {} } };

async function convert(chart: ChartSeries) {
  const injected = chartInjectedData(chart);
  const result: any = await convertPanelData(
    chartPanelSchema(chart),
    injected.data,
    store,
    ref(null),
    ref(null),
    ref(injected.resultMetaData),
    injected.metadata,
    { height: "200px", width: "400px" },
    ref([]),
  );
  return result.options.series.filter((line: any) => line.type === "line" && line.name);
}

const named = (...names: string[]): ChartSeries =>
  fromWire({
    x_unit: "us",
    series: names.map((name, i) => ({
      name,
      points: [
        [T0, i + 1],
        [T0 + STEP, i + 2],
      ],
    })),
  });

describe("chartPanelSchema", () => {
  it("names each PromQL series the way a reader does, one y field per series", () => {
    const schema = chartPanelSchema(fromWire(promqlWire)) as any;
    expect(schema.type).toBe("line");
    expect(schema.queryType).toBe("sql");
    expect(schema.queries[0].customQuery).toBe(true);
    expect(schema.queries[0].query).toBe("");
    expect(schema.queries[0].fields.x[0].alias).toBe(CHART_X_FIELD);
    expect(schema.queries[0].fields.y.map((y: any) => y.label)).toEqual(["checkout", "inventory"]);
    expect(schema.config.color.mode).toBe("palette-classic-by-series");
  });

  it("keeps two series with the same reader name apart", () => {
    const chart = fromWire({
      x_unit: "us",
      series: [
        { name: 'a{service="x"}', points: promqlWire.series[0].points },
        { name: 'b{service="x"}', points: promqlWire.series[1].points },
      ],
    });
    const labels = (chartPanelSchema(chart) as any).queries[0].fields.y.map((y: any) => y.label);
    expect(labels).toEqual(["x", "x (2)"]);
  });

  it("never gives a repeated label the name another series really carries", () => {
    const labels = (chartPanelSchema(named("x", "x", "x (2)")) as any).queries[0].fields.y.map(
      (y: any) => y.label,
    );
    expect(labels).toEqual(["x", "x (3)", "x (2)"]);
  });

  it.each([[["404", "503"]], [["GET", "POST", "PUT", "DELETE"]]])(
    "draws %j in colours set apart, even when their name hashes collide",
    async (names) => {
      const colors = (await convert(named(...names))).map((line: any) => line.color);
      expect(colors.every(Boolean)).toBe(true);
      expect(new Set(colors).size).toBe(names.length);
    },
  );

  it("names the chart for screen readers without a visible title by default", () => {
    expect((chartPanelSchema(fromWire(promqlWire)) as any).title).toBe("");
    expect((chartPanelSchema(fromWire(promqlWire), "p95, 2 series") as any).title).toBe(
      "p95, 2 series",
    );
  });

  it("turns off the zoom toolbox, whose drag would snap back", () => {
    const schema = chartPanelSchema(fromWire(promqlWire)) as any;
    expect(schema.config.custom_chart_options).toEqual({ toolbox: { show: false } });
  });
});

describe("chartDecimals", () => {
  const withValues = (...ys: (number | null)[]): ChartSeries =>
    fromWire({
      x_unit: "us",
      series: [{ name: "v", points: ys.map((y, i) => [T0 + i * STEP, y]) }],
    });

  it("shows counts without decimals", () => {
    expect(chartDecimals(fromWire(promqlWire))).toBe(0);
    expect(chartDecimals(withValues(0, 12, null))).toBe(0);
  });

  it("keeps two decimals for ordinary fractions", () => {
    expect(chartDecimals(withValues(3.5, 10))).toBe(2);
  });

  it("adds digits until the smallest non-zero value stays visible", () => {
    expect(chartDecimals(withValues(0, 0.0034, 1.5))).toBe(4);
    const tiny = withValues(0.0000001, 0.0000002);
    const shown = [1e-7, 2e-7].map(
      (y) => getUnitValue(y, "default", "", chartDecimals(tiny)).value,
    );
    expect(shown).toEqual(["0.00000010", "0.00000020"]);
  });
});

describe("chartSummary", () => {
  it("lists each legend label with its newest value as text", () => {
    const chart: ChartSeries = {
      xUnit: "us",
      series: [
        {
          name: 'p95{service="checkout"}',
          points: [
            [T0, 310],
            [T0 + STEP, 1240],
          ],
        },
        { name: 'p95{service="checkout"}', points: [[T0, 0.0034]] },
      ],
    };
    expect(chartSummary(chart)).toEqual([
      { label: "checkout", value: "1,240" },
      { label: "checkout (2)", value: "0.0034" },
    ]);
  });
});

describe("chartInjectedData", () => {
  it("carries timeRangeGap and a 2D resultMetaData, or the SQL converter draws a blank panel", () => {
    const injected = chartInjectedData(fromWire(promqlWire));
    expect(injected.metadata.queries).toEqual([
      {
        startTime: T0,
        endTime: T0 + 2 * STEP,
        timeRangeGap: { seconds: 0, periodAsStr: "" },
        panelQueryIndex: 0,
      },
    ]);
    expect(injected.resultMetaData).toEqual([[]]);
    expect(injected.data).toHaveLength(1);
  });

  it("turns PromQL lines into one microsecond row per step", () => {
    const [rows] = chartInjectedData(fromWire(promqlWire)).data;
    expect(rows).toEqual([
      { ts: T0, s0: 310, s1: 400 },
      { ts: T0 + STEP, s0: 1240, s1: 412 },
      { ts: T0 + 2 * STEP, s0: 980, s1: 405 },
    ]);
  });

  it("fills a SQL series' missing bucket with null, never zero", () => {
    const [rows] = chartInjectedData(fromWire(sqlWire)).data;
    expect(rows).toEqual([
      { ts: T0, s0: 3, s1: null },
      { ts: T0 + STEP, s0: 7, s1: 120 },
      { ts: T0 + 2 * STEP, s0: null, s1: 140 },
    ]);
  });

  it("keeps a second sample at the same time in its own row, so a spike survives", () => {
    const [rows] = chartInjectedData(
      fromWire({
        x_unit: "us",
        series: [
          {
            name: "v",
            points: [
              [T0, 100],
              [T0, 1],
              [T0 + STEP, 2],
            ],
          },
        ],
      }),
    ).data;
    expect(rows).toEqual([
      { ts: T0, s0: 100 },
      { ts: T0, s0: 1 },
      { ts: T0 + STEP, s0: 2 },
    ]);
  });

  it("draws every point of series on different timestamps as one unbroken line", async () => {
    const lines = await convert(
      fromWire({
        x_unit: "us",
        series: ["a", "b", "c"].map((name, i) => ({
          name,
          points: Array.from({ length: 5 }, (_, k) => [T0 + (k * 3 + i) * STEP, k + 1]),
        })),
      }),
    );
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.connectNulls).toBe(true);
      expect(line.data.filter((point: [number, number | null]) => point[1] !== null)).toHaveLength(
        5,
      );
    }
  });

  it("starts a capped series' axis at its data, since the server kept only the newest points", () => {
    const end = T0 + DAY * 1e6;
    const points = Array.from({ length: MAX_CHART_POINTS }, (_, i) => [
      end - (MAX_CHART_POINTS - 1 - i) * STEP,
      i,
    ]);
    const chart = fromWire({ x_unit: "us", series: [{ name: "v", points }] });
    const [query] = chartInjectedData(chart, { from: T0 / 1000, to: end / 1000 }).metadata.queries;
    expect([query.startTime, query.endTime]).toEqual([points[0][0], end]);
  });

  it("converts through the dashboard engine into a time axis with every series", async () => {
    const chart = fromWire(promqlWire);
    const injected = chartInjectedData(chart);
    const result: any = await convertPanelData(
      chartPanelSchema(chart),
      injected.data,
      store,
      ref(null),
      ref(null),
      ref(injected.resultMetaData),
      injected.metadata,
      { height: "200px", width: "400px" },
      ref([]),
    );
    expect(result.options.xAxis[0]?.type ?? result.options.xAxis.type).toBe("time");
    const lines = result.options.series.filter((line: any) => line.type === "line" && line.name);
    expect(lines.map((line: any) => line.name)).toEqual(["checkout", "inventory"]);
    expect(lines[0].data).toHaveLength(3);
    expect(result.options.toolbox.show).toBe(false);
  });
});

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const AXIS_T0 = Date.UTC(2026, 11, 8, 13, 0) * 1000;

// 60 evenly spaced points over the span, in microseconds like the wire sends.
const spanChart = (seconds: number, start = AXIS_T0): ChartSeries =>
  fromWire({
    x_unit: "us",
    series: [
      {
        name: "p95",
        points: Array.from({ length: 61 }, (_, i) => [start + (i * seconds * 1e6) / 60, i % 7]),
      },
    ],
  });

// Draws the converted options in ECharts at the card's plot size and reads the x ticks it picked.
async function drawnTimeAxis(chart: ChartSeries, range?: { from: number; to: number }) {
  const injected = chartInjectedData(chart, range);
  const result: any = await convertPanelData(
    chartPanelSchema(chart),
    injected.data,
    store,
    ref(null),
    ref(null),
    ref(injected.resultMetaData),
    injected.metadata,
    { height: "208px", width: "560px" },
    ref([]),
  );
  const instance = echarts.init(null as any, null, {
    renderer: "svg",
    ssr: true,
    width: 560,
    height: 208,
  });
  instance.setOption({ animation: false, ...result.options, tooltip: undefined });
  const axis = (instance as any).getModel().getComponent("xAxis", 0).axis;
  const labels: { value: number; text: string }[] = axis
    .getViewLabels()
    .map((label: any) => ({ value: Number(label.tick.value), text: String(label.formattedLabel) }));
  const [min, max] = axis.scale.getExtent();
  instance.dispose();
  const inner = labels.slice(1, -1);
  const steps = new Set(inner.slice(1).map((label, i) => (label.value - inner[i].value) / 1000));
  return { labels, inner: inner.map((label) => label.text), steps, min, max };
}

describe("chart time axis", () => {
  it.each([
    ["5 minutes", 5 * MINUTE, MINUTE, /^\d{2}:\d{2}$/],
    ["1 hour", HOUR, 5 * MINUTE, /^(\{primary\|)?\d{2}:\d{2}\}?$/],
    ["24 hours", DAY, 4 * HOUR, /^(\d{2}:\d{2}|\{primary\|\d{1,2}\})$/],
    ["7 days", 7 * DAY, DAY, /^\d{1,2}$/],
  ])(
    "over %s, steps the ticks and formats the labels for the span",
    async (_, span, step, label) => {
      const axis = await drawnTimeAxis(spanChart(span));
      expect([...axis.steps]).toEqual([step]);
      expect(axis.inner.length).toBeGreaterThan(2);
      for (const text of axis.inner) expect(text).toMatch(label);
    },
  );

  it("shows the date at midnight once a span crosses days, and only dates over a week", async () => {
    expect((await drawnTimeAxis(spanChart(DAY))).inner).toContain("{primary|9}");
    expect((await drawnTimeAxis(spanChart(7 * DAY))).inner).toEqual([
      "9",
      "10",
      "11",
      "12",
      "13",
      "14",
      "15",
    ]);
  });

  it("spans the query window like a dashboard, so a short burst inside a day still reads in hours", async () => {
    const from = AXIS_T0 / 1000;
    const axis = await drawnTimeAxis(spanChart(5 * MINUTE, AXIS_T0 + 6 * HOUR * 1e6), {
      from,
      to: from + DAY * 1000,
    });
    expect([axis.min, axis.max]).toEqual([from, from + DAY * 1000]);
    expect([...axis.steps]).toEqual([4 * HOUR]);
  });
});
