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
import * as echarts from "echarts";
import { convertPanelData } from "./convertPanelData";
import { buildSQLChartQuery } from "./dashboardAutoQueryBuilder";
import { buildFunnelStages, ZRENDER_TRUNCATE_PX } from "./convertFunnelData";
import { calculateWidthText } from "./chartDimensionUtils";

vi.mock("./convertCustomChartData", () => ({
  prepareCustomChartRun: vi.fn(),
  validateUserCode: vi.fn(() => null),
}));

// The canvas mock measures 1 px per character, so labels are measured in a 7 px fixed-width stand-in.
const { fixedWidth } = vi.hoisted(() => ({
  fixedWidth: (text: unknown) => String(text).length * 7,
}));
vi.mock("./chartDimensionUtils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chartDimensionUtils")>()),
  calculateWidthText: vi.fn(fixedWidth),
}));

const store = {
  state: {
    theme: "light",
    timezone: "UTC",
    zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 1000 },
    selectedOrganization: { identifier: "default" },
  },
};

const field = (alias: string, column: string, functionName: string | null = null) => ({
  label: "",
  alias,
  column,
  functionName,
  args: [{ type: "field", value: { field: column } }],
  isDerived: false,
  havingConditions: [],
});

const panel = (config: Record<string, any> = {}, x = [field("x_axis_1", "stage")]) => ({
  id: "p",
  type: "funnel",
  queryType: "sql",
  queries: [
    {
      query: "",
      customQuery: false,
      fields: {
        stream: "demo_app",
        stream_type: "logs",
        x,
        y: [field("y_axis_1", "_timestamp", "count")],
        z: [],
        breakdown: [],
        filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
      },
      config: { limit: 0 },
      joins: [],
    },
  ],
  config: { show_legends: true, unit: "default", decimals: 0, ...config },
});

const convert = async (schema: any, data: any[], size = { width: 800, height: 400 }) =>
  (await convertPanelData(
    schema,
    data,
    store,
    { value: { offsetWidth: size.width, offsetHeight: size.height } },
    { value: null },
    { value: [] },
    { queries: [] },
    { height: "400px" },
    { value: [] },
    false,
  )) as any;

// Query order: search arrives before visit, as an unordered GROUP BY may return it.
const rows = [
  { x_axis_1: "search", y_axis_1: 50 },
  { x_axis_1: "visit", y_axis_1: 200 },
  { x_axis_1: "paid", y_axis_1: 10 },
  { x_axis_1: "visit", y_axis_1: "bad" },
];

describe("crowded funnels", () => {
  // Values that fall evenly, the shape where every stage is about as wide as its neighbours.
  const stageRows = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      x_axis_1: `stage ${i}`,
      y_axis_1: 10 * (count - i),
    }));

  // Reads a chart's drawing, one value per stage; ECharts internals, so an ECharts upgrade may break it.
  const readChart = <T>(chart: any, read: (data: any, index: number) => T) => {
    const data = chart.getModel().getSeriesByIndex(0).getData();
    return Array.from({ length: data.count() }, (_, index) => read(data, index));
  };

  const drawn = <T>(
    options: any,
    size: { width: number; height: number },
    read: (data: any, index: number) => T,
  ) => {
    const chart = echarts.init(null, null, { renderer: "svg", ssr: true, ...size });
    chart.setOption(options);
    const values = readChart(chart, read);
    chart.dispose();
    return values;
  };

  // A stage's label and leader line as drawn, or null where ECharts shows no label.
  const readLabel = (data: any, index: number) => {
    const piece = data.getItemGraphicEl(index);
    const label = piece.getTextContent();
    if (!label || label.ignore) return null;
    const box = label.getBoundingRect().clone();
    box.applyTransform(label.getComputedTransform());
    const line = piece.getTextGuideLine();
    return {
      name: data.getName(index),
      value: data.get("value", index),
      rect: { x: box.x, y: box.y, width: box.width, height: box.height },
      line: line && !line.ignore ? line.shape.points.map((point: number[]) => [...point]) : null,
    };
  };

  const labelsDrawn = (options: any, size: { width: number; height: number }) =>
    drawn(options, size, readLabel);

  // The options as they would be with ECharts' plain overlap hiding and no label moved.
  const withPlainLabelLayout = (options: any) => ({
    ...options,
    series: [{ ...options.series[0], labelLayout: { hideOverlap: true } }],
  });

  it.each(["vertical", "horizontal"])(
    "keeps every %s stage visible when many stages crowd a short panel",
    async (orient) => {
      const size = { width: 400, height: 264 };
      const out = await convert(panel({ funnel_orient: orient }), [stageRows(120)], size);
      const series = out.options.series[0];
      const separators = series.gap + series.itemStyle.borderWidth;
      const axis = orient === "horizontal" ? 0 : 1;
      const lengths = drawn(out.options, size, (data, index) => {
        const points = data.getItemLayout(index).points;
        return points[2][axis] - points[0][axis];
      });
      lengths.forEach((length) =>
        expect(separators).toBeLessThanOrEqual((length + series.gap) / 2),
      );
    },
  );

  it.each([
    { width: 800, height: 400 },
    { width: 300, height: 200 },
  ])(
    "draws a funnel with room as before at $width×$height: across the whole plot, with a 2 px gap and 1 px border",
    async (size) => {
      const series = (await convert(panel(), [rows], size)).options.series[0];
      expect(series).toMatchObject({ left: "4%", width: "92%", gap: 2 });
      expect(series.itemStyle.borderWidth).toBe(1);
    },
  );

  it("leaves the labels of a funnel with room where ECharts puts them", async () => {
    const size = { width: 800, height: 400 };
    const out = await convert(panel(), [rows], size);
    expect(out.options.series[0].data.some((stage: any) => stage.labelInside === false)).toBe(true);
    expect(labelsDrawn(out.options, size)).toEqual(
      labelsDrawn(withPlainLabelLayout(out.options), size),
    );
  });

  // One dominant stage and 40 smaller ones, in a query order that is not their value order.
  const crowded = [
    ...Array.from({ length: 40 }, (_, i) => ({
      x_axis_1: `stage ${i}`,
      y_axis_1: 500 + ((i * 17) % 40) * 90,
    })),
    { x_axis_1: "top", y_axis_1: 100000 },
  ];

  it.each(["descending", "none"])(
    "keeps only as many outside labels as the panel has lines, the largest first, sorted %s",
    async (sort) => {
      const series = (
        await convert(panel({ funnel_sort: sort }), [crowded], { width: 800, height: 264 })
      ).options.series[0];
      const outside = series.data.filter((stage: any) => stage.labelInside === false);
      const shown = outside.filter((stage: any) => stage.label.show !== false);
      const hidden = outside.filter((stage: any) => stage.label.show === false);
      expect(shown.length).toBeLessThanOrEqual(Math.floor(264 / 16));
      expect(hidden.length).toBeGreaterThan(0);
      hidden.forEach((stage: any) => expect(stage.labelLine.show).toBe(false));
      const value = (stage: any) => stage.value;
      expect(Math.min(...shown.map(value))).toBeGreaterThan(Math.max(...hidden.map(value)));
      const ranked = [...series.data].sort((a: any, b: any) => b.value - a.value);
      // The issue's case: the 2nd to 4th largest stages had lost their labels.
      ranked.slice(1, 4).forEach((stage: any) => expect(stage.label.show).not.toBe(false));
    },
  );

  // The shape of the k8s_events reasons over a week: a few large stages and a long falling tail.
  const k8sEvents = [
    ...Object.entries({ Scheduled: 4000, Pulling: 1866, Pulled: 1194, Killing: 870 }),
    ...Object.entries({ DisruptionBlocked: 681, Created: 557, Started: 470, NodeShutdown: 406 }),
    ...Object.entries({ NetworkNotReady: 356, BackOff: 317 }),
    ...Array.from({ length: 110 }, (_, i) => [
      `Reason${String(i).padStart(3, "0")}`,
      Math.round(300 / (1 + i * 0.12)),
    ]),
  ].map(([name, value]) => ({ x_axis_1: name, y_axis_1: value }));

  // Equal values give every kept label exactly the column's room, so zrender's one-pixel cut decides.
  const equal = stageRows(120).map((row) => ({ ...row, y_axis_1: 500 }));
  const crowdedShapes = [
    ["steeply falling", crowded, { width: 800, height: 264 }],
    ["evenly falling", stageRows(120), { width: 800, height: 400 }],
    ["equal", equal, { width: 800, height: 400 }],
    ["k8s_events-shaped", k8sEvents, { width: 359, height: 263 }],
  ] as const;

  it.each(crowdedShapes)(
    "gives every kept label of a crowded vertical funnel room for its whole text, with %s values",
    async (_shape, data, size) => {
      const { options } = await convert(panel(), [data], size);
      const series = options.series[0];
      const kept = series.data.filter((stage: any) => stage.label.show !== false);
      expect(kept).toHaveLength(Math.floor(size.height / 16));
      kept.forEach((stage: any) => {
        const params = { name: stage.name, value: stage.value, data: stage };
        // Built from the name and the tooltip's value, so a label shortened to its width cannot pass.
        const whole = `${stage.name}  ${options.tooltip.formatter(params).match(/<strong>(.*)<\/strong>/)[1]}`;
        expect(series.label.formatter(params)).toBe(whole);
        expect(stage.label.width).toBeGreaterThanOrEqual(
          calculateWidthText(whole) + ZRENDER_TRUNCATE_PX,
        );
      });
    },
  );

  it("keeps half the plot for a crowded funnel however long its kept labels are", async () => {
    const longNames = stageRows(120).map((row) => ({
      ...row,
      x_axis_1: row.x_axis_1.padEnd(100, "x"),
    }));
    const series = (await convert(panel(), [longNames], { width: 800, height: 400 })).options
      .series[0];
    expect(parseFloat(series.width)).toBeCloseTo(46);
  });

  it.each(crowdedShapes)(
    "stacks the largest stages' labels down a crowded vertical funnel, each joined to its stage, with %s values",
    async (_shape, data, size) => {
      const out = await convert(panel(), [data], size);
      const largest = [...out.options.series[0].data]
        .sort((a: any, b: any) => b.value - a.value)
        .slice(0, Math.floor(size.height / 16))
        .map((stage: any) => stage.name);
      const labels = labelsDrawn(out.options, size).filter((label) => label !== null);
      expect(labels.map((label) => label.name).sort()).toEqual([...largest].sort());
      labels.forEach(({ rect, line }, i) => {
        expect(line?.at(-1)?.[1]).toBeGreaterThanOrEqual(rect.y - 1);
        expect(line?.at(-1)?.[1]).toBeLessThanOrEqual(rect.y + rect.height + 1);
        labels.slice(i + 1).forEach((other) => {
          const apart =
            other.rect.y >= rect.y + rect.height - 0.5 ||
            rect.y >= other.rect.y + other.rect.height - 0.5;
          expect(apart).toBe(true);
        });
      });
    },
  );

  it.each([
    ["a resize", (chart: any, _options: any, size: any) => chart.resize(size)],
    ["a refresh", (chart: any, options: any) => chart.setOption(options, { notMerge: true })],
  ])(
    "keeps the stacked labels where they were after %s redraws the funnel",
    async (_event, redraw) => {
      const size = { width: 800, height: 264 };
      const { options } = await convert(panel(), [crowded], size);
      const chart = echarts.init(null, null, { renderer: "svg", ssr: true, ...size });
      chart.setOption(options);
      const first = readChart(chart, readLabel);
      redraw(chart, options, size);
      expect(readChart(chart, readLabel)).toEqual(first);
      chart.dispose();
    },
  );

  it("leaves the labels of a crowded horizontal funnel where ECharts puts them", async () => {
    // 41 stages across 400 px are about 9 px apart, closer than a label line; two-digit values fit
    // even the narrowest outside label.
    const short = [
      ...Array.from({ length: 40 }, (_, i) => ({
        x_axis_1: `s${i}`,
        y_axis_1: 10 + ((i * 17) % 40) * 2,
      })),
      { x_axis_1: "top", y_axis_1: 99 },
    ];
    const size = { width: 400, height: 264 };
    const out = await convert(panel({ funnel_orient: "horizontal" }), [short], size);
    out.options.series[0].data.forEach((stage: any) => expect(stage.label.show).not.toBe(false));
    expect(labelsDrawn(out.options, size)).toEqual(
      labelsDrawn(withPlainLabelLayout(out.options), size),
    );
  });
});

describe("funnel", () => {
  it("builds the grouped builder SQL, one row per stage", () => {
    const schema = panel();
    expect(
      buildSQLChartQuery({
        queryData: schema.queries[0],
        chartType: "funnel",
        dashboardPanelData: { data: schema, meta: {} },
      }),
    ).toBe(
      'SELECT stage as "x_axis_1", count(_timestamp) as "y_axis_1" FROM "demo_app"  GROUP BY x_axis_1',
    );
  });

  it("sums each stage and measures percent against the widest stage when sorted", () => {
    const { stages } = buildFunnelStages(panel(), [rows]);
    expect(stages.map((stage) => [stage.name, stage.value, stage.percent])).toEqual([
      ["search", 50, 25],
      ["visit", 200, 100],
      ["paid", 10, 5],
    ]);
  });

  it("measures percent against the largest stage in query order too, so no stage passes 100%", () => {
    const { stages } = buildFunnelStages(panel({ funnel_sort: "none" }), [rows]);
    expect(stages.map((stage) => stage.percent)).toEqual([25, 100, 5]);
  });

  it("defaults to a descending vertical funnel without percent", async () => {
    const out = await convert(panel(), [rows]);
    const series = out.options.series[0];
    expect(out.chartType).toBe("funnel");
    expect(series).toMatchObject({ type: "funnel", sort: "descending", orient: "vertical" });
    expect(series.label.formatter({ name: "visit", value: 200, data: series.data[1] })).toBe(
      "visit  200",
    );
  });

  it("applies sort, orientation and percent labels", async () => {
    const out = await convert(
      panel({ funnel_sort: "ascending", funnel_orient: "horizontal", funnel_show_percent: true }),
      [rows],
    );
    const series = out.options.series[0];
    expect(series).toMatchObject({ sort: "ascending", orient: "horizontal" });
    const search = series.data[0];
    expect(search.labelInside).toBe(true);
    expect(series.label.formatter({ name: "search", value: 50, data: search })).toBe(
      "search\n50 (25%)",
    );
    expect(out.options.tooltip.formatter({ name: "paid", value: 10, data: series.data[2] })).toBe(
      "paid: <strong>10 (5%)</strong>",
    );
  });

  // The shape of T2's demo_app funnel: one wide stage and a long thin tail.
  const tail = [
    { x_axis_1: "visit", y_axis_1: 6316 },
    { x_axis_1: "search", y_axis_1: 3309 },
    { x_axis_1: "product", y_axis_1: 1816 },
    { x_axis_1: "cart", y_axis_1: 939 },
    { x_axis_1: "paid", y_axis_1: 594 },
    { x_axis_1: "checkout", y_axis_1: 506 },
  ];
  const byName = (series: any) =>
    Object.fromEntries(series.data.map((stage: any) => [stage.name, stage]));

  it("moves the labels of thin horizontal stages outside, alternating sides, at small and large sizes", async () => {
    const schema = panel({ funnel_orient: "horizontal", funnel_show_percent: true });
    const large = (await convert(schema, [tail], { width: 1200, height: 500 })).options.series[0];
    const big = byName(large);
    expect(big.visit.labelInside).toBe(true);
    expect(big.visit.label.position).toBe("inside");
    expect(big.checkout.labelInside).toBe(false);
    expect(big.checkout.labelLine.show).toBe(true);
    expect(large.label.formatter({ name: "checkout", value: 506, data: big.checkout })).toBe(
      "checkout  506 (8%)",
    );

    // At 400 wide no slot holds a label, so every stage labels outside and the plot makes room.
    const small = (await convert(schema, [tail], { width: 400, height: 250 })).options.series[0];
    small.data.forEach((stage: any) => {
      expect(stage.labelInside).toBe(false);
      expect(["top", "bottom"]).toContain(stage.label.position);
      expect(stage.label.width).toBeLessThanOrEqual(2 * 60);
    });
    const sides = small.data.map((stage: any) => stage.label.position);
    sides.slice(1).forEach((side: string, i: number) => expect(side).not.toBe(sides[i]));
    // visit spans the full height and labels on top, so only the top inset grows.
    expect(small.top).toBeGreaterThan(16);
    expect(small.bottom).toBe(16);
  });

  it("labels the tapering smallest stage of an ascending funnel outside, in the body text colour", async () => {
    const schema = panel({
      funnel_orient: "horizontal",
      funnel_sort: "ascending",
      funnel_show_percent: true,
    });
    const data = [
      { x_axis_1: "2026-10-27T12:00:00", y_axis_1: 3120 },
      { x_axis_1: "2026-10-26T12:00:00", y_axis_1: 17440 },
      { x_axis_1: "2026-10-27T00:00:00", y_axis_1: 24720 },
    ];
    const series = (await convert(schema, [data], { width: 910, height: 330 })).options.series[0];
    const stages = byName(series);
    const smallest = stages["2026-10-27T12:00:00"];
    expect(smallest.labelInside).toBe(false);
    expect(smallest.labelLine.show).toBe(true);
    expect(smallest.label.color).not.toBe(stages["2026-10-27T00:00:00"].label.color);
    expect(stages["2026-10-27T00:00:00"].labelInside).toBe(true);
  });

  it("keeps an inside label only where the stage is thick enough under the whole label", async () => {
    const schema = panel({ funnel_orient: "horizontal", funnel_show_percent: true });
    const data = [
      { x_axis_1: "wide", y_axis_1: 1000 },
      { x_axis_1: "a stage with a long name", y_axis_1: 250 },
    ];
    const series = (await convert(schema, [data], { width: 900, height: 400 })).options.series[0];
    // The last stage tapers to nothing, so its centre is thick but the label's far end is not.
    expect(byName(series)["a stage with a long name"].labelInside).toBe(false);
  });

  it("bounds every outside vertical label to the room beside the funnel", async () => {
    for (const size of [
      { width: 400, height: 250 },
      { width: 1200, height: 500 },
    ]) {
      const series = (await convert(panel({ funnel_show_percent: true }), [tail], size)).options
        .series[0];
      series.data
        .filter((stage: any) => !stage.labelInside)
        .forEach((stage: any) => {
          expect(stage.label.position).toBe("right");
          expect(stage.label.width).toBeLessThan(size.width / 2);
        });
      expect(series.label.overflow).toBe("truncate");
      expect(series.left).toBe("4%");
    }
  });

  it("picks white or black inside-label text by stage colour, with no halo", async () => {
    const series = (await convert(panel(), [tail])).options.series[0];
    const inside = series.data.filter((stage: any) => stage.labelInside);
    expect(inside.length).toBeGreaterThan(0);
    inside.forEach((stage: any) => expect(["#ffffff", "#000000"]).toContain(stage.label.color));
    expect(series.label.textBorderWidth).toBe(0);
  });

  describe("label text", () => {
    const longName = `NodeShutdown - ${"extremely long stage label ".repeat(4)}`.slice(0, 100);
    const longTail = `Pulled - ${"x".repeat(91)}`;
    const named = [
      { x_axis_1: longName, y_axis_1: 200 },
      { x_axis_1: longTail, y_axis_1: 120 },
      { x_axis_1: "Created", y_axis_1: 40 },
    ];
    // Made-up counts shaped like the issue's reasons: one large stage, then a falling tail.
    const counts = [4000, 1866, 1194, 870, 681, 557, 420, 300, 200, 120];
    const reasons = (names: string[]) =>
      names.map((name, i) => ({ x_axis_1: name, y_axis_1: counts[i] }));
    const top6 = reasons([
      "Scheduled",
      "Pulling",
      "Pulled",
      "Killing",
      "DisruptionBlocked",
      "Created",
    ]);
    const draw = async (rows: any[], size: any, config: Record<string, any> = {}) =>
      (await convert(panel({ funnel_show_percent: true, ...config }), [rows], size)).options;
    const shown = (options: any, stage: any) =>
      options.series[0].label.formatter({ name: stage.name, value: stage.value, data: stage });
    const tooltipValue = (options: any, stage: any) =>
      options.tooltip
        .formatter({ name: stage.name, value: stage.value, data: stage })
        .match(/<strong>(.*)<\/strong>/)[1];
    // Bold, as a hovered label is drawn; the stand-in font ignores the weight unless a test gives one.
    const measured = (text: string) =>
      Math.max(...text.split("\n").map((line) => calculateWidthText(line, undefined, "bold")));
    const drawnLabels = (options: any) =>
      options.series[0].data.filter((stage: any) => stage.label.show !== false);
    const hidden = (options: any) =>
      options.series[0].data.filter((stage: any) => stage.label.show === false);
    // Some label is drawn, and each ends with its tooltip's value and is whole or fits what zrender keeps.
    const expectReadable = (options: any) => {
      const labels = drawnLabels(options);
      expect(labels.length).toBeGreaterThan(0);
      labels.forEach((stage: any) => {
        const text = shown(options, stage);
        expect(text.endsWith(tooltipValue(options, stage))).toBe(true);
        if (stage.label.width === undefined) expect(text.startsWith(stage.name)).toBe(true);
        else expect(measured(text)).toBeLessThanOrEqual(stage.label.width - ZRENDER_TRUNCATE_PX);
      });
    };
    // Each stage's layout as ECharts draws the funnel; ECharts internals, so an upgrade may break it.
    const itemLayouts = (options: any, size: { width: number; height: number }) => {
      const chart = echarts.init(null, null, { renderer: "svg", ssr: true, ...size });
      chart.setOption(options);
      const data = chart.getModel().getSeriesByIndex(0).getData();
      const layouts = Array.from({ length: data.count() }, (_, i) => data.getItemLayout(i));
      chart.dispose();
      return layouts;
    };
    const labelLayouts = (options: any, size: { width: number; height: number }) =>
      itemLayouts(options, size).map((layout) => layout.label as { x: number; y: number });
    // A horizontal stage's first two points span its drawn height.
    const stageHeights = (options: any, size: { width: number; height: number }) =>
      itemLayouts(options, size).map(({ points }) => points[1][1] - points[0][1]);
    const labelStarts = (options: any, size: { width: number; height: number }) =>
      labelLayouts(options, size).map((anchor) => anchor.x);
    const withMeasure = async (
      measure: (text: string, weight?: string) => number,
      run: () => any,
    ) => {
      vi.mocked(calculateWidthText).mockImplementation((text, _size, weight) =>
        measure(String(text), weight),
      );
      try {
        return await run();
      } finally {
        vi.mocked(calculateWidthText).mockImplementation(fixedWidth);
      }
    };

    it.each(["vertical", "horizontal"])(
      "shortens a long stage name, never its value: %s",
      async (funnel_orient) => {
        const options = await draw(named, { width: 300, height: 400 }, { funnel_orient });
        expectReadable(options);
        const long = byName(options.series[0])[longName];
        expect(long.label.show).not.toBe(false);
        expect(shown(options, long)).toMatch(/^No.*…\s+200 \(100%\)$/);
      },
    );

    it("labels a wide stage inside with a shortened name rather than outside in no room", async () => {
      const options = await draw(named, { width: 300, height: 400 });
      const stages = byName(options.series[0]);
      expect(stages[longName].labelInside).toBe(true);
      expect(stages[longName].label.position).toBe("inside");
      expect(stages[longName].labelLine.show).toBe(false);
      expect(shown(options, stages[longName])).toMatch(/^NodeShutdown -.+… {2}200 \(100%\)$/);
      // The thin last stage has more room beside the funnel than inside it.
      expect(stages.Created.labelInside).toBe(false);
    });

    it.each([800, 1200, 1600])(
      "ends every label beside a long-named stage inside a %s px panel",
      async (width) => {
        const size = { width, height: 400 };
        const names = top6.map(
          (row) => `${row.x_axis_1} - ${"extremely long stage label ".repeat(8)}`,
        );
        const options = await draw(reasons(names), size, { decimals: 2 });
        const starts = labelStarts(options, size);
        const outside = options.series[0].data
          .map((stage: any, i: number) => ({ stage, start: starts[i] }))
          .filter(({ stage }: any) => stage.label.show !== false && stage.labelInside === false);
        expect(outside.length).toBeGreaterThan(0);
        outside.forEach(({ stage, start }: any) =>
          expect(start + stage.label.width).toBeLessThanOrEqual(width),
        );
      },
    );

    it("never labels a stage thinner than a line inside", async () => {
      // Three stages 16 px apart do not stack, yet each is under a line tall once the gaps are taken.
      const rows = [100000, 50000, 20000].map((value, i) => ({
        x_axis_1: `stage ${i}`,
        y_axis_1: value,
      }));
      const options = await draw(rows, { width: 800, height: 80 });
      expect(options.series[0].width).toBe("92%");
      options.series[0].data.forEach((stage: any) => expect(stage.labelInside).toBe(false));
    });

    it("shortens a name whose label would fill its width to the last pixel", async () => {
      const rows = [
        { x_axis_1: "visit", y_axis_1: 1000 },
        { x_axis_1: "abcdefghijkl", y_axis_1: 500 },
      ];
      const options = await draw(rows, { width: 500, height: 400 });
      const stage = byName(options.series[0]).abcdefghijkl;
      const whole = `abcdefghijkl  ${tooltipValue(options, stage)}`;
      expect(measured(whole)).toBeLessThanOrEqual(stage.label.width);
      expect(measured(whole)).toBeGreaterThan(stage.label.width - ZRENDER_TRUNCATE_PX);
      expect(shown(options, stage)).not.toBe(whole);
      expectReadable(options);
    });

    it("shows only the value when not one letter of the name fits beside it", async () => {
      const options = await draw(top6, { width: 327, height: 263 }, { decimals: 2 });
      const stages = byName(options.series[0]);
      expect(shown(options, stages.Killing)).toBe("870.00 (21.8%)");
      expect(shown(options, stages.Created)).toBe("557.00 (13.9%)");
    });

    it.each([
      // Stages 37 px apart get no label column, so a narrow tile leaves no room for some values.
      ["vertical, 240x263", top6, { width: 240, height: 263 }, {}],
      [
        "horizontal, 10 stages, 600x300",
        reasons(counts.map((_, i) => `stage ${i}`)),
        { width: 600, height: 300 },
        { funnel_orient: "horizontal" },
      ],
    ])(
      "hides a label whose value alone does not fit its room: %s",
      async (_, rows, size, config) => {
        const options = await draw(rows, size, { decimals: 2, ...config });
        expect(hidden(options).length).toBeGreaterThan(0);
        hidden(options).forEach((stage: any) => expect(stage.labelLine.show).toBe(false));
        expectReadable(options);
      },
    );

    it("keeps the labels of a crowded funnel's largest stages, hiding the smaller ones after one with no room for its value", async () => {
      // Lower down a percent gains a digit, so the second stage's value no longer fits where the first one's does.
      const rows = Array.from({ length: 17 }, (_, i) => ({
        x_axis_1: `stage ${i}`,
        y_axis_1: 1170 - i * 10,
      }));
      const options = await draw(rows, { width: 220, height: 263 });
      const values = (stages: any[]) => stages.map((stage: any) => stage.value);
      expect(drawnLabels(options).length).toBeGreaterThan(0);
      expect(values(hidden(options))).toContain(1160);
      expect(Math.min(...values(drawnLabels(options)))).toBeGreaterThan(
        Math.max(...values(hidden(options))),
      );
    });

    it("gives a crowded funnel its full width back when no stage has room for its value", async () => {
      const rows = Array.from({ length: 120 }, (_, i) => ({
        x_axis_1: `stage ${i}`,
        y_axis_1: i === 0 ? 1000000 : 90000 - i * 700,
      }));
      const options = await draw(rows, { width: 200, height: 263 });
      expect(drawnLabels(options)).toHaveLength(0);
      expect(options.series[0].width).toBe("92%");
    });

    it.each([
      ["steep, 600x120", [100000, 30000, 9000, 2700, 800, 240], { width: 600, height: 120 }],
      ["steep, 800x100", [100000, 30000, 9000, 2700, 800, 240], { width: 800, height: 100 }],
      ["shuffled, 800x100", [30, 100, 5], { width: 800, height: 100 }],
      ["linear, 800x100", [600, 500, 400, 300, 200, 100], { width: 800, height: 100 }],
      ["linear, 800x120", [600, 500, 400, 300, 200, 100], { width: 800, height: 120 }],
    ])(
      "keeps every label above or below a short horizontal funnel on the panel: %s",
      async (_, counts, size) => {
        const rows = counts.map((value, i) => ({ x_axis_1: `stage ${i}`, y_axis_1: value }));
        const options = await draw(rows, size, {
          funnel_orient: "horizontal",
          funnel_show_percent: false,
          decimals: 2,
        });
        const anchors = labelLayouts(options, size);
        const outside = options.series[0].data
          .map((stage: any, i: number) => ({ stage, y: anchors[i].y }))
          .filter(({ stage }: any) => stage.label.show !== false && stage.labelInside === false);
        expect(outside.length).toBeGreaterThan(0);
        // An outside label is one line, centred on its anchor.
        outside.forEach(({ y }: any) => {
          expect(y - 8).toBeGreaterThanOrEqual(0);
          expect(y + 8).toBeLessThanOrEqual(size.height);
        });
      },
    );

    const horizontal = { funnel_orient: "horizontal", funnel_show_percent: false, decimals: 2 };
    const linear = [600, 500, 400, 300, 200, 100].map((value, i) => ({
      x_axis_1: `stage ${i}`,
      y_axis_1: value,
    }));

    it.each([100, 120])(
      "keeps the whole plot for a horizontal funnel in an 800x%i tile rather than squeeze it for its labels",
      async (height) => {
        const size = { width: 800, height };
        const options = await draw(linear, size, horizontal);
        expect(stageHeights(options, size)[0]).toBeCloseTo(height - 32, 1);
        expect(options.series[0]).toMatchObject({ top: 16, bottom: 16 });
      },
    );

    it.each([
      ["no room", linear, { top: 16, bottom: 16 }, 108],
      // Both stages span the whole plot, so each label reaches its farthest past the funnel.
      [
        "the most room",
        [longName, longTail].map((name) => ({ x_axis_1: name, y_axis_1: 1000 })),
        { top: 51, bottom: 51 },
        38,
      ],
    ])(
      "keeps the layout of an 800x140 horizontal funnel whose labels need %s above and below",
      async (_, rows, inset, tallest) => {
        const size = { width: 800, height: 140 };
        const options = await draw(rows, size, horizontal);
        expect(options.series[0]).toMatchObject(inset);
        expect(stageHeights(options, size)[0]).toBeCloseTo(tallest, 1);
      },
    );

    it("reserves the room below a horizontal funnel from the stage as ECharts draws it", async () => {
      const size = { width: 200, height: 150 };
      const rows = [100, 50, 1].map((value, i) => ({
        x_axis_1: i ? `stage number ${i}` : "s",
        y_axis_1: value,
      }));
      const options = await draw(rows, size, {
        funnel_orient: "horizontal",
        funnel_show_percent: false,
      });
      const series = options.series[0];
      expect(series.data[1].label.position).toBe("bottom");
      const chart = echarts.init(null, null, { renderer: "svg", ssr: true, ...size });
      chart.setOption(options);
      // ECharts internals: a horizontal stage's first two points span its drawn height.
      const [start, end] = chart.getModel().getSeriesByIndex(0).getData().getItemLayout(1).points;
      chart.dispose();
      const plotHeight = size.height - series.top - series.bottom;
      // A label's reach past its stage: leader line 20, gap 5, half a line 8 and 2 px clear of the edge.
      const reach = 20 + 5 + 8 + 2;
      expect(series.bottom - 16).toBeGreaterThanOrEqual(
        reach - (plotHeight - (end[1] - start[1])) / 2,
      );
    });

    it("gives a label beside a vertical stage no more width than the panel has left", async () => {
      // Beside the wide top stage there are 4 px; a minimum width would run its value past the panel.
      const rows = [9, 9, 8].map((value, i) => ({ x_axis_1: `stage ${i}`, y_axis_1: value }));
      const size = { width: 800, height: 80 };
      const options = await draw(rows, size, { funnel_show_percent: false });
      const starts = labelStarts(options, size);
      expect(options.series[0].data[0].labelInside).toBe(false);
      options.series[0].data.forEach((stage: any, i: number) => {
        if (stage.label.show !== false)
          expect(starts[i] + stage.label.width).toBeLessThanOrEqual(size.width);
      });
    });

    it("draws a label whole inside its stage only when it fits there in bold", async () => {
      // Its 30 characters fit the top stage's 218 px at the regular 7 px, not at the bold 8 px.
      const rows = [1000, 1000].map((value, i) => ({
        x_axis_1: `abcdefghijklmnop${i}`,
        y_axis_1: value,
      }));
      const boldWider = (text: string, weight?: string) =>
        text.length * (weight === "bold" ? 8 : 7);
      await withMeasure(boldWider, async () => {
        const options = await draw(rows, { width: 250, height: 400 });
        const top = options.series[0].data[0];
        expect(top.labelInside).toBe(true);
        expect(top.label.width).toBeDefined();
        expect(shown(options, top)).toMatch(/^abc.*… {2}1000 \(100%\)$/);
      });
    });

    it("reserves no room above or below a horizontal funnel whose labels are all hidden", async () => {
      const rows = Array.from({ length: 120 }, (_, i) => ({
        x_axis_1: `stage ${i}`,
        y_axis_1: 900000 - i * 6000,
      }));
      const options = await draw(
        rows,
        { width: 400, height: 264 },
        { funnel_orient: "horizontal" },
      );
      expect(drawnLabels(options)).toHaveLength(0);
      expect([options.series[0].top, options.series[0].bottom]).toEqual([16, 16]);
    });

    it("keeps the value whole when a hovered label turns bold", async () => {
      const boldWider = (text: string, weight?: string) =>
        text.length * (weight === "bold" ? 8 : 7);
      await withMeasure(boldWider, async () => {
        expectReadable(await draw(named, { width: 300, height: 400 }));
        expectReadable(await draw(top6, { width: 327, height: 263 }, { decimals: 2 }));
      });
    });

    // Close to 12 px Geist: CJK takes a full em, capitals are wider than the rest.
    const glyphs = (text: string) =>
      Array.from(text).reduce(
        (width, ch) => width + (ch >= "⺀" ? 12 : /[A-Z]/.test(ch) ? 9 : 6),
        0,
      );
    const cjk = [
      "支付已完成并且订单已经发货给客户了",
      "用户已访问首页并浏览商品",
      "加入购物车的用户数量统计",
      "已提交订单等待付款的用户",
      "搜索结果页面浏览用户",
      "注册",
    ];
    const upper = [
      "WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW",
      "MMMMMMMMMMMMMMMMMMMMMMMMMMMMMM",
      "HOMEPAGE_VISITED_BY_CUSTOMER_SEGMENT",
      "ADD_TO_CART_COMPLETED_EVENT",
      "CHECKOUT_STARTED",
      "PAID",
    ];

    it.each([
      ["CJK, vertical, 327x263", cjk, { width: 327, height: 263 }, {}],
      ["CJK, vertical, 500x400", cjk, { width: 500, height: 400 }, {}],
      ["upper case, vertical, 800x400", upper, { width: 800, height: 400 }, {}],
      [
        "upper case, horizontal, 800x400",
        upper,
        { width: 800, height: 400 },
        { funnel_orient: "horizontal" },
      ],
    ])("fits names of wide glyphs by their measured width: %s", async (_, names, size, config) => {
      await withMeasure(glyphs, async () =>
        expectReadable(await draw(reasons(names), size, config)),
      );
    });

    it("cuts a name only between whole graphemes", async () => {
      const graphemes = (text: string) =>
        Array.from(
          new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text),
          (s) => s.segment,
        );
      const names = ["👨‍👩‍👧‍👦".repeat(6), "🇮🇳".repeat(12), "é".repeat(40), "ok", "🚀".repeat(20), "y"];
      const options = await draw(reasons(names), { width: 800, height: 400 });
      const cut = drawnLabels(options).filter((stage: any) => shown(options, stage).includes("…"));
      expect(cut.length).toBeGreaterThan(0);
      cut.forEach((stage: any) => {
        const kept = shown(options, stage).split("…")[0];
        const whole = graphemes(stage.name);
        expect(whole.slice(0, graphemes(kept).length).join("")).toBe(kept);
      });
    });

    it("keeps each stage's full name and raw name in its data, and the full name in its tooltip", async () => {
      const rows = [...named, { x_axis_1: null, y_axis_1: 10 }];
      const options = await draw(rows, { width: 300, height: 400 });
      const series = options.series[0];
      expect(series.data.map((stage: any) => [stage.name, stage.rawName])).toEqual([
        [longName, undefined],
        [longTail, undefined],
        ["Created", undefined],
        ["(null)", null],
      ]);
      const first = series.data[0];
      expect(options.tooltip.formatter({ name: first.name, value: 200, data: first })).toBe(
        `${longName}: <strong>200 (100%)</strong>`,
      );
    });
  });

  const twoQueries = (hideFirst = false) => {
    const schema: any = panel();
    const [query] = schema.queries;
    schema.queries = [
      { ...query, config: { limit: 0, hide: hideFirst } },
      { ...query, config: { limit: 0 } },
    ];
    return schema;
  };

  it("draws only the first visible query, so a second query never adds to its stages", async () => {
    const first = [
      { x_axis_1: "visit", y_axis_1: 200 },
      { x_axis_1: "paid", y_axis_1: 10 },
    ];
    const second = [
      { x_axis_1: "visit", y_axis_1: 200 },
      { x_axis_1: "refund", y_axis_1: -3 },
    ];
    const drawn = (schema: any) => {
      const { stages, skippedRows } = buildFunnelStages(schema, [first, second]);
      return [stages.map((stage) => [stage.name, stage.value]), skippedRows];
    };
    expect(drawn(twoQueries())).toEqual([
      [
        ["visit", 200],
        ["paid", 10],
      ],
      0,
    ]);
    expect(drawn(twoQueries(true))).toEqual([[["visit", 200]], 1]);
    const notice = async (schema: any) =>
      (await convert(schema, [first, second])).extras.funnelNotice.ignoredQueries;
    expect(await notice(twoQueries())).toBe(1);
    expect(await notice(twoQueries(true))).toBe(0);
  });

  it('names a missing stage "(null)" and an empty one "(empty)", apart from a real "(null)"', async () => {
    const data = [
      { x_axis_1: null, y_axis_1: 40 },
      { y_axis_1: 2 },
      { x_axis_1: "", y_axis_1: 30 },
      { x_axis_1: "(null)", y_axis_1: 20 },
    ];
    const { stages } = buildFunnelStages(panel(), [data]);
    expect(stages.map(({ name, value, rawName }) => [name, value, rawName])).toEqual([
      ["(null)", 42, null],
      ["(empty)", 30, ""],
      ["(null)", 20, undefined],
    ]);
    const out = await convert(panel(), [data]);
    const series = out.options.series[0];
    expect(series.data.map((item: any) => [item.name, item.rawName])).toEqual([
      ["(null)", null],
      ["(empty)", ""],
      ["(null)", undefined],
    ]);
    const missing = series.data[0];
    expect(series.label.formatter({ name: missing.name, value: 42, data: missing })).toBe(
      "(null)  42",
    );
    expect(out.options.tooltip.formatter({ name: missing.name, value: 42, data: missing })).toBe(
      "(null): <strong>42</strong>",
    );
  });

  it("draws an all-zero funnel as slivers, the same as a zero stage beside real ones", async () => {
    const topWidths = async (data: any[]) => {
      const chart = echarts.init(null, null, {
        renderer: "svg",
        ssr: true,
        width: 800,
        height: 400,
      });
      chart.setOption((await convert(panel(), [data])).options);
      const drawn = (chart as any).getModel().getSeriesByIndex(0).getData();
      const widths = data.map((_, index) => {
        const [left, right] = drawn.getItemLayout(index).points;
        return right[0] - left[0];
      });
      chart.dispose();
      return widths;
    };
    const [, sliver] = await topWidths([
      { x_axis_1: "visit", y_axis_1: 100 },
      { x_axis_1: "paid", y_axis_1: 0 },
    ]);
    expect(sliver).toBeLessThan(800 * 0.05);
    const zeros = await topWidths([
      { x_axis_1: "visit", y_axis_1: 0 },
      { x_axis_1: "search", y_axis_1: 0 },
      { x_axis_1: "paid", y_axis_1: 0 },
    ]);
    zeros.forEach((width) => expect(width).toBeCloseTo(sliver));
  });

  it("reports the rows it leaves out for a value that is missing, not a number or negative, even when none are left", async () => {
    expect((await convert(panel(), [rows])).extras.funnelNotice).toEqual({
      skippedRows: 1,
      ignoredQueries: 0,
    });
    const negative = [
      { x_axis_1: "visit", y_axis_1: -98 },
      { x_axis_1: "paid", y_axis_1: -99 },
      { x_axis_1: "cart", y_axis_1: null },
    ];
    const out = await convert(panel(), [negative]);
    expect(out.options.series).toEqual([]);
    expect(out.extras.funnelNotice).toEqual({ skippedRows: 3, ignoredQueries: 0 });
    expect((await convert(panel(), [tail])).extras.funnelNotice.skippedRows).toBe(0);
  });

  it("falls back to the defaults for values it does not know", async () => {
    const series = (
      await convert(panel({ funnel_sort: "random", funnel_orient: "diagonal" }), [rows])
    ).options.series[0];
    expect(series).toMatchObject({ sort: "descending", orient: "vertical" });
  });

  it("draws nothing without a stage field or rows", async () => {
    expect((await convert(panel({}, []), [rows])).options.series).toEqual([]);
    expect((await convert(panel(), [[]])).options.series).toEqual([]);
  });
});
