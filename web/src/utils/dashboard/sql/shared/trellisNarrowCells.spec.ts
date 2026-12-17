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
import { createTrellisHelpers } from "./trellisConfig";
import { largestLabel } from "./contextBuilder";
import { calculateNiceTickValues, calculateWidthText } from "../../chartDimensionUtils";
import { getTrellisGrid } from "../../calculateGridForSubPlot";
import { convertMultiSQLData } from "../../convertSQLData";
import { applyCartesianOptions } from "../../cartesianOptions";
import { chartBg } from "@/utils/chartTheme";

// The canvas mock measures one unit per character; widths here use the module's own 0.6em estimate.
vi.mock("../../chartDimensionUtils", async () => ({
  ...(await vi.importActual<object>("../../chartDimensionUtils")),
  calculateWidthText: (text: string, fontSize = "12px", weight?: string) =>
    Math.ceil(String(text ?? "").length * parseFloat(fontSize) * (weight === "bold" ? 0.65 : 0.6)),
}));

// ECharts measures with the same canvas mock, so it gets the same estimate.
echarts.setPlatformAPI({
  measureText: (text: string, font?: string) => ({
    width: String(text).length * parseFloat(/([\d.]+)px/.exec(font ?? "")?.[1] ?? "12") * 0.6,
  }),
} as any);

// The services of the issue's seeded stream, two points each.
const SERIES: [string, (number | null)[]][] = [
  ["api", [4000, 6000]],
  ["cache", [20000, 40000]],
  ["db", [-50, 50]],
  ["huge", [8_000_000, 12_000_000]],
  ["micro", [5e-10, 1.5e-9]],
  ["neg_only", [-1000, -100]],
  ["nullval", [null, null]],
  ["tiny", [0.003, 0.007]],
  ["web", [100, 300]],
];

// As SQL returns them: the longest raw value is a tiny float, which formats far narrower than 12M.
const RAW_SERIES: [string, (number | null)[]][] = SERIES.map(([name, data]) =>
  name === "tiny" ? [name, [0.0031234567, 0.0071234567]] : [name, data],
);

const render = (
  panelWidth: number,
  trellis: Record<string, unknown>,
  config: Record<string, unknown> = {},
  series: [string, (number | null)[]][] = SERIES,
  type = "line",
  asTime = false,
) => {
  const values = series.flatMap(([, data]) => data);
  const options: any = {
    xAxis: [
      {
        data: ["a", "b"],
        axisLabel: {},
        axisTick: { length: 5 },
        nameGap: 25,
        name: "",
        nameTextStyle: {},
      },
    ],
    yAxis: { name: "Value", axisLabel: {}, nameGap: 25, nameTextStyle: {} },
    series: series.map(([name, data]) => ({ name, data })),
    legend: { show: true },
  };
  const helpers = createTrellisHelpers({
    options,
    panelSchema: {
      type,
      config: { unit: null, decimals: 2, axis_width: null, ...config, trellis },
    },
    chartPanelRef: { value: { offsetWidth: panelWidth, offsetHeight: 130 } },
    chartPanelStyle: {},
    yAxisKeys: ["y"],
    xAxisKeys: ["x"],
    isHorizontalChart: false,
    convertedTimeStampToDataFormat: "",
    defaultGrid: {},
    getAxisDataFromKey: (key: string) => (key === "y" ? values : ["a", "b"]),
    getAnnotationMarkLine: () => null,
    getSeriesMarkArea: () => null,
    largestLabel,
  });
  helpers.updateTrellisConfig();
  if (asTime) {
    // As the time converter leaves them: time axes and points keyed by time.
    options.xAxis.forEach((axis: any) => Object.assign(axis, { type: "time" }));
    options.series.forEach((item: any) => {
      item.data = item.data.map((value: unknown, i: number) => [
        Date.UTC(2026, 11, 15, 17, i),
        value,
      ]);
    });
    helpers.fitTimeAxisLabels();
  }
  return options;
};

const cellTitles = (options: any) =>
  options.title.filter((title: any) => SERIES.some(([name]) => name === title.text));

// Every tick a cell can draw, as trellisTickLabelWidth predicts them for split counts 2..5.
const cellTicks = (data: (number | null)[]) => {
  const numbers = data.filter((value): value is number => value !== null);
  if (!numbers.length) return [];
  const lo = Math.min(0, ...numbers);
  const hi = Math.max(0, ...numbers);
  return [2, 3, 4, 5].flatMap((split) => calculateNiceTickValues(lo, hi, split));
};

const narrow = [
  ["16 columns on a full-width panel", 1300, 16],
  ["8 columns on a half-width panel", 650, 8],
] as const;

const UNITS: [string, Record<string, unknown>][] = [
  ["no unit", {}],
  ["custom", { unit: "custom", unit_custom: " req" }],
  ["percent", { unit: "percent" }],
  ["currency", { unit: "currency-dollar" }],
  ["bytes", { unit: "bytes" }],
];

const px = (percent: string, panelWidth: number) => (parseFloat(percent) * panelWidth) / 100;

// The issue's panel: Past 15 minutes from an off-tick start, one-minute buckets, 7 services.
const QUERY_START = Date.UTC(2026, 11, 15, 17, 0, 7, 123);
const SERVICES = SERIES.filter(([name]) => !["nullval", "web"].includes(name));

const timePanel = async (
  type: string,
  {
    custom = false,
    rotate = 0,
    x = "time",
    width = 650,
    columns = 8,
    mode = "independent",
    config = {},
    queries = 1,
  }: {
    custom?: boolean;
    rotate?: number;
    x?: string;
    width?: number;
    columns?: number;
    mode?: string;
    config?: Record<string, unknown>;
    queries?: number;
  } = {},
) => {
  const keys = Array.from({ length: 15 }, (_, i) =>
    x === "time"
      ? new Date(QUERY_START - 7_123 + (i + 1) * 60_000).toISOString().slice(0, 19)
      : `GET /${i}`,
  );
  // Each further query reads the same services at half the size of the one before.
  const rows = Array.from({ length: queries }, (_, q) =>
    SERVICES.flatMap(([svc, [lo, hi]]) =>
      keys.map((key, i) => ({
        x_axis_1: key,
        svc,
        [`v${q + 1}`]: ((lo ?? 0) + (((hi ?? 0) - (lo ?? 0)) * i) / 14) / 2 ** q,
      })),
    ),
  );
  const timestamp = !custom && x === "time";
  const query = (q: number) => ({
    query: "SELECT 1",
    customQuery: custom,
    fields: {
      stream: "default",
      stream_type: "logs",
      x: [
        {
          label: "Time",
          alias: "x_axis_1",
          column: "x_axis_1",
          ...(timestamp ? { functionName: "histogram", aggregationFunction: "histogram" } : {}),
          args: timestamp ? [{ value: { field: "_timestamp" } }] : [],
        },
      ],
      y: [
        {
          label: "Requests",
          alias: `v${q + 1}`,
          column: `v${q + 1}`,
          aggregationFunction: "avg",
          args: [],
        },
      ],
      z: [],
      breakdown: [{ label: "Service", alias: "svc", column: "svc", args: [] }],
      filter: { conditions: [] },
    },
    config: {},
  });
  const panel = {
    id: "p",
    type,
    queryType: "sql",
    queries: rows.map((_, q) => query(q)),
    config: {
      axis_label_rotate: rotate,
      trellis: { layout: "custom", num_of_columns: columns, y_axis_mode: mode },
      ...config,
    },
  };
  const style = { height: "130px" };
  const result: any = await convertMultiSQLData(
    panel,
    rows,
    {
      state: {
        theme: "light",
        timezone: "UTC",
        zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 100 },
        selectedOrganization: { identifier: "default" },
      },
    },
    { value: { offsetWidth: width, offsetHeight: 130 } },
    { value: null },
    { value: rows.map(() => []) },
    {
      queries: rows.map((_, q) => ({
        query: "SELECT 1",
        startTime: QUERY_START * 1000,
        endTime: (QUERY_START + 15 * 60_000) * 1000,
        timeRangeGap: { seconds: 0, periodAsStr: "" },
        panelQueryIndex: q,
      })),
    },
    style,
    { value: [] },
    false,
  );
  applyCartesianOptions(result.options, panel);
  return { options: result.options, width, height: parseFloat(style.height) };
};

// Every text ECharts draws for the panel, and each cell's plot.
const drawPanel = ({ options, width, height }: { options: any; width: number; height: number }) => {
  const chart = echarts.init(null as any, null, { renderer: "svg", ssr: true, width, height });
  chart.setOption(options);
  const model = (chart as any).getModel();
  const plots = options.grid.map((_: unknown, i: number) => {
    const rect = model.getComponent("grid", i).coordinateSystem.getRect();
    return { left: rect.x, right: rect.x + rect.width, bottom: rect.y + rect.height };
  });
  const texts = (chart as any)
    .getZr()
    .storage.getDisplayList(true)
    .filter((el: any) => el.type === "tspan" && el.style.text)
    .map((el: any) => {
      const rect = el.getBoundingRect().clone();
      rect.applyTransform(el.getComputedTransform());
      return { text: el.style.text, rect };
    });
  chart.dispose();
  return { plots, texts };
};

// Per cell, in paint order: the lines across its plot, its bars and the labels inside it, and the y of
// each tick its own value axis draws.
const paintOrder = ({
  options,
  width,
  height,
}: {
  options: any;
  width: number;
  height: number;
}) => {
  const chart = echarts.init(null as any, null, { renderer: "svg", ssr: true, width, height });
  chart.setOption(options);
  const model = (chart as any).getModel();
  const cells = options.grid.map((_: unknown, i: number) => {
    const axis = model.getComponent("yAxis", i).axis;
    return {
      cell: i,
      plot: model.getComponent("grid", i).coordinateSystem.getRect(),
      ticks: axis.getTicksCoords().map((tick: any) => axis.toGlobalCoord(tick.coord)),
      gridlines: [] as { order: number; y: number }[],
      bars: [] as number[],
      labels: [] as number[],
    };
  });
  const list = (chart as any).getZr().storage.getDisplayList(true);
  list.forEach((el: any, order: number) => {
    const rect = el.getBoundingRect().clone();
    rect.applyTransform(el.getComputedTransform());
    const [x, y] = [rect.x + rect.width / 2, rect.y + rect.height / 2];
    const cell = cells.find(({ plot }: any) => x >= plot.x && x <= plot.x + plot.width);
    if (!cell || y < cell.plot.y - 0.5 || y > cell.plot.y + cell.plot.height + 0.5) return;
    if (el.type === "line" && el.shape.y1 === el.shape.y2 && rect.width >= cell.plot.width - 1) {
      cell.gridlines.push({ order, y: el.shape.y1 });
    } else if (el.type === "rect") cell.bars.push(order);
    else if (el.type === "tspan" && el.style.text) cell.labels.push(order);
  });
  chart.dispose();
  return cells;
};

// The x labels under the cells, each with the cell whose plot holds its centre.
const drawnTimeLabels = (panel: { options: any; width: number; height: number }) => {
  const { plots, texts } = drawPanel(panel);
  const labels = texts
    .map(({ text, rect }: any) => ({ text, left: rect.x, right: rect.x + rect.width, top: rect.y }))
    .filter((label: any) => plots.some((plot: any) => label.top >= plot.bottom))
    .map((label: any) => {
      const centre = (label.left + label.right) / 2;
      return { ...label, cell: plots.findIndex((p: any) => centre >= p.left && centre <= p.right) };
    })
    .sort((a: any, b: any) => a.left - b.left);
  return { labels, plots };
};

// Half the gap to the plot on each side in the row; the row's outer edges have no neighbour.
const halfGaps = (plots: any[], cell: number) => ({
  left: cell > 0 ? (plots[cell].left - plots[cell - 1].right) / 2 : Infinity,
  right: cell < plots.length - 1 ? (plots[cell + 1].left - plots[cell].right) / 2 : Infinity,
});

const overlap = (a: any, b: any) =>
  a.x < b.x + b.width - 0.5 &&
  b.x < a.x + a.width - 0.5 &&
  a.y < b.y + b.height - 0.5 &&
  b.y < a.y + a.height - 0.5;

// Room for a cell's labels: its plot and the gap after it when they sit inside, else the gap before it.
const labelRoom = (options: any, index: number, panelWidth: number, columns: number) => {
  const cell = options.grid[index];
  const left = px(cell.left, panelWidth);
  if (options.yAxis[index].axisLabel.inside) {
    const next = index % columns < columns - 1 ? options.grid[index + 1] : undefined;
    return (next ? px(next.left, panelWidth) : panelWidth) - left;
  }
  if (index % columns === 0) return left;
  const before = options.grid[index - 1];
  return left - px(before.left, panelWidth) - px(before.width, panelWidth);
};

describe("independent trellis cells too narrow for full value labels", () => {
  it.each(narrow)("%s: labels are compact and never cut", (_name, panelWidth, columns) => {
    const options = render(panelWidth, {
      layout: "custom",
      num_of_columns: columns,
      y_axis_mode: "independent",
    });
    const micro = SERIES.findIndex(([name]) => name === "micro");
    expect(options.yAxis[micro].axisLabel.formatter(1.5e-9)).toBe("1.5e-9");
    options.yAxis.forEach((axis: any, index: number) => {
      const { formatter, fontSize, width } = axis.axisLabel;
      expect(formatter(15_000_000)).toBe("15M");
      expect(formatter(-1000)).toBe("-1K");
      if (width === undefined) return;
      for (const tick of cellTicks(SERIES[index][1])) {
        const text = formatter(tick);
        expect(calculateWidthText(text, `${fontSize}px`), text).toBeLessThanOrEqual(width);
      }
    });
  });

  describe.each(narrow)("%s", (_name, panelWidth, columns) => {
    const trellis = { layout: "custom", num_of_columns: columns, y_axis_mode: "independent" };

    it.each(UNITS)("%s: no label is cut and every label fits its room", (_unit, config) => {
      const options = render(panelWidth, trellis, config);
      options.yAxis.forEach((axis: any, index: number) => {
        expect(axis.axisLabel.overflow, SERIES[index][0]).toBeUndefined();
        const room = labelRoom(options, index, panelWidth, columns);
        for (const tick of cellTicks(SERIES[index][1])) {
          const text = axis.axisLabel.formatter(tick);
          expect(calculateWidthText(text) + 5, text).toBeLessThanOrEqual(room);
        }
      });
    });

    it.each(UNITS)("%s: every plot keeps at least 60 px", (_unit, config) => {
      const options = render(panelWidth, trellis, config);
      for (const cell of options.grid) {
        expect(px(cell.width, panelWidth)).toBeGreaterThanOrEqual(60);
      }
    });

    it("every plot keeps at least 60 px when the panel config has no axis width", () => {
      const options = render(panelWidth, trellis, { axis_width: undefined });
      for (const cell of options.grid) {
        expect(px(cell.width, panelWidth)).toBeGreaterThanOrEqual(60);
      }
    });
  });

  it.each(narrow)(
    "%s: titles get at least the shared layout's room",
    (_name, panelWidth, columns) => {
      const trellis = { layout: "custom", num_of_columns: columns };
      const independent = cellTitles(
        render(panelWidth, { ...trellis, y_axis_mode: "independent" }),
      );
      const shared = cellTitles(render(panelWidth, { ...trellis, y_axis_mode: "shared" }));
      expect(independent).toHaveLength(SERIES.length);
      independent.forEach((title: any, index: number) => {
        expect(title.textStyle.width, title.text).toBeGreaterThanOrEqual(
          shared[index].textStyle.width,
        );
      });
    },
  );

  it.each(
    narrow.flatMap(([name, width, columns]) =>
      [{}, { y_axis_scale: "log" }, { y_axis_hard_min: 5 }].map(
        (config) => [`${name}, ${JSON.stringify(config)}`, width, columns, config] as const,
      ),
    ),
  )(
    "%s: bar value labels inside the plot draw above the bars, their gridlines below them",
    async (_n, width, columns, config) => {
      const barPanel = await timePanel("bar", { width, columns, config });
      // A log scale drops the negative-only cell's bars.
      const drawn = paintOrder(barPanel).filter(({ bars }: any) => bars.length);
      expect(drawn.length).toBeGreaterThan(barPanel.options.grid.length / 2);
      drawn.forEach(({ cell, gridlines, bars, labels, ticks }: any) => {
        expect(labels.length, `cell ${cell}`).toBeGreaterThan(0);
        const lastGridline = Math.max(...gridlines.map(({ order }: any) => order));
        expect(lastGridline, `cell ${cell}`).toBeLessThan(Math.min(...bars));
        expect(Math.max(...bars), `cell ${cell}`).toBeLessThan(Math.min(...labels));
        for (const tick of ticks) {
          const nearest = Math.min(...gridlines.map(({ y }: any) => Math.abs(y - tick)));
          expect(nearest, `cell ${cell}, tick at ${tick}`).toBeLessThanOrEqual(1);
        }
      });
      barPanel.options.yAxis
        .slice(0, barPanel.options.grid.length)
        .forEach((axis: any) => expect(axis.axisLabel.textBorderColor).toBe(chartBg()));
      const lines = (await timePanel("line", { width, columns })).options;
      expect(lines.yAxis).toHaveLength(lines.grid.length);
      lines.yAxis.forEach((axis: any) => {
        expect(axis.zlevel).toBeUndefined();
        expect(axis.axisLabel.textBorderColor).toBeUndefined();
      });
    },
  );

  it.each(narrow)("%s: the empty cell's message spans its title's width", (_n, width, columns) => {
    const options = render(width, {
      layout: "custom",
      num_of_columns: columns,
      y_axis_mode: "independent",
    });
    const message = options.title.find((title: any) => title.text === "No Data");
    const title = options.title.find((item: any) => item.text === "nullval");
    expect(message.textStyle.width).toBeGreaterThanOrEqual(calculateWidthText("No Data"));
    expect(px(message.left, width) - message.textStyle.width / 2).toBeCloseTo(
      px(title.left, width),
      5,
    );
  });

  it("wide independent cells keep full labels and titles over the plot, as before", () => {
    const options = render(1300, { layout: "auto", y_axis_mode: "independent" });
    expect(options.yAxis[0].axisLabel.formatter(15_000_000)).toBe("15000000.00");
    cellTitles(options).forEach((title: any, index: number) => {
      expect(title.left).toBe(options.grid[index].left);
    });
  });

  it("each cell uses one notation and reads float noise as zero", () => {
    const series: [string, (number | null)[]][] = [
      ["small", [0, 1.2e-6]],
      ["noise", [-2.7755575615628914e-17, 1]],
    ];
    const options = render(
      1300,
      { layout: "auto", y_axis_mode: "independent" },
      { y_axis_min: 0 },
      series,
    );
    const [small, noise] = options.yAxis.map((axis: any) => axis.axisLabel.formatter);
    const labels: string[] = [2e-7, 4e-7, 6e-7, 8e-7, 1e-6, 1.2e-6].map(small);
    expect(new Set(labels.map((label) => label.includes("e"))), labels.join(" | ")).toHaveProperty(
      "size",
      1,
    );
    expect(noise(-2.7755575615628914e-17)).toBe("0.00");
    const shared = render(1300, { layout: "auto" }, { y_axis_min: 0 }, series);
    expect(shared.yAxis[1].axisLabel.formatter(-2.7755575615628914e-17)).toBe("0.00");
  });

  it("an empty shared cell in the label column labels its row as the cells beside it do", () => {
    const options = render(
      1300,
      { layout: "custom", num_of_columns: 2, y_axis_mode: "shared" },
      {},
      [
        ["nullval", [null, null]],
        ["micro", [5e-10, 1.5e-9]],
      ],
    );
    const [empty, beside] = options.yAxis;
    expect(empty.axisLabel.show).toBe(true);
    for (const tick of [5e-10, 1e-9, 1.5e-9]) {
      expect(empty.axisLabel.formatter(tick)).toBe(beside.axisLabel.formatter(tick));
    }
  });

  it("shared cells keep full labels and titles over the plot, as before", () => {
    const options = render(1300, { layout: "custom", num_of_columns: 16, y_axis_mode: "shared" });
    expect(options.yAxis[0].axisLabel.formatter(15_000_000)).toBe("15000000.00");
    cellTitles(options).forEach((title: any, index: number) => {
      expect(title.left).toBe(options.grid[index].left);
    });
  });
});

// ECharts moves a plot right when its labels would leave the panel; titles and messages stay put.
describe("shared trellis label column", () => {
  const trellis = { layout: "custom", num_of_columns: 8, y_axis_mode: "shared" };
  const drawnTicks = (axis: any) =>
    calculateNiceTickValues(axis.min ?? 0, axis.max, 5).filter(
      (tick) => tick >= (axis.min ?? 0) && tick <= axis.max,
    );

  it("a hard max label fits left of the first column, so the title over the plot stays clear", () => {
    const options = render(650, trellis, { y_axis_hard_max: 20_000_000 }, RAW_SERIES);
    const room = px(options.grid[0].left, 650);
    const label = options.yAxis[0].axisLabel.formatter(20_000_000);
    expect(calculateWidthText(label) + 5, label).toBeLessThanOrEqual(room);
    expect(cellTitles(options)[0].left).toBe(options.grid[0].left);
  });

  it("an empty first-column cell keeps its labels left of the plot and its message on it", () => {
    const series = RAW_SERIES.filter(([name]) => name !== "nullval");
    const options = render(650, trellis, {}, [["nullval", [null, null]], ...series]);
    const room = px(options.grid[0].left, 650);
    const axis = options.yAxis[0];
    expect(axis.axisLabel.show).toBe(true);
    for (const tick of [axis.min, ...drawnTicks(axis)]) {
      const label = axis.axisLabel.formatter(tick);
      expect(calculateWidthText(label) + 5, label).toBeLessThanOrEqual(room);
    }
    const message = options.title.find((title: any) => title.text === "No Data");
    expect(px(message.left, 650) - message.textStyle.width / 2).toBeCloseTo(room, 5);
  });
});

describe("time labels under narrow independent cells", () => {
  it.each([
    ["line", "line", {}],
    ["bar", "bar", {}],
    ["custom SQL line with a saved rotation", "line", { custom: true, rotate: 45 }],
  ] as const)(
    "%s: each cell shows minute ticks inside its own plot, a gap from the next cell's",
    async (_name, type, panel) => {
      const drawn = await timePanel(type, panel);
      expect(drawn.options.yAxis[0].axisLabel.inside).toBe(true);
      expect(drawn.options.xAxis[0].min.getTime()).toBe(QUERY_START);
      const { labels, plots } = drawnTimeLabels(drawn);
      plots.forEach((_plot: unknown, cell: number) => {
        expect(
          labels.filter((label: any) => label.cell === cell).length,
          `cell ${cell}`,
        ).toBeGreaterThan(0);
      });
      labels.forEach((label: any, i: number) => {
        expect(label.text).toMatch(/^\d\d:\d\d$/);
        const plot = plots[label.cell];
        expect(label.left, label.text).toBeGreaterThanOrEqual(plot.left - 0.5);
        expect(label.right, label.text).toBeLessThanOrEqual(plot.right + 0.5);
        if (i > 0) expect(label.left - labels[i - 1].right, label.text).toBeGreaterThan(0);
      });
    },
  );

  it.each([
    ["16 columns on a full-width panel", 1300, 16],
    ["8 columns on a half-width panel", 650, 8],
    ["8 columns on a full-width panel", 1300, 8],
    ["4 columns on a half-width panel", 650, 4],
  ] as const)(
    "%s: the value axis name stays in the panel, clear of all text",
    async (_n, width, columns) => {
      const { texts } = drawPanel(await timePanel("line", { width, columns }));
      const names = texts.filter((box: any) => box.text === "Requests");
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        expect(name.rect.x).toBeGreaterThanOrEqual(0);
        for (const other of texts) {
          if (other !== name) expect(overlap(name.rect, other.rect), other.text).toBe(false);
        }
      }
    },
  );

  it("category x labels are left as on main", async () => {
    const { options } = await timePanel("bar", { x: "category" });
    expect(options.yAxis[0].axisLabel.inside).toBe(true);
    options.xAxis.forEach((axis: any) => {
      expect(axis.type).toBe("category");
      for (const key of ["formatter", "showMinLabel", "showMaxLabel", "alignMinLabel"]) {
        expect(axis.axisLabel[key], key).toBeUndefined();
      }
    });
  });
});

describe("time labels under a widened shared label column", () => {
  it.each([606, 620, 650, 711, 811, 1300])(
    "%i px: each time label stays within its plot and half the gap, clear of the next cell's",
    async (width) => {
      const { labels, plots } = drawnTimeLabels(await timePanel("line", { width, mode: "shared" }));
      plots.forEach((_plot: unknown, cell: number) => {
        expect(
          labels.some((label: any) => label.cell === cell),
          `cell ${cell}`,
        ).toBe(true);
      });
      labels.forEach((label: any, i: number) => {
        const plot = plots[label.cell];
        const gaps = halfGaps(plots, label.cell);
        expect(label.left, label.text).toBeGreaterThanOrEqual(plot.left - gaps.left - 0.5);
        expect(label.right, label.text).toBeLessThanOrEqual(plot.right + gaps.right + 0.5);
        if (i > 0) expect(label.left - labels[i - 1].right, label.text).toBeGreaterThan(0);
      });
    },
  );

  it.each([411, 474, 536, 600, 1000])(
    "%i px: where no labels meet, each cell keeps as many as without the fit",
    async (width) => {
      const drawn = await timePanel("line", { width, mode: "shared" });
      const perCell = () => {
        const { labels, plots } = drawnTimeLabels(drawn);
        return plots.map(
          (_plot: unknown, cell: number) =>
            labels.filter((label: any) => label.cell === cell).length,
        );
      };
      const fitted = perCell();
      drawn.options.xAxis.forEach((axis: any) => delete axis.axisLabel.formatter);
      expect(fitted).toEqual(perCell());
    },
  );

  it.each([
    [650, 8],
    [1300, 16],
  ])("%i px, %i columns: a label column that fits leaves time labels as on main", (width, n) => {
    const trellis = { layout: "custom", num_of_columns: n, y_axis_mode: "shared" };
    const options = render(width, trellis, {}, SERIES, "line", true);
    options.xAxis.forEach((axis: any) => expect(axis.axisLabel.formatter).toBeUndefined());
  });
});

// Every query's series of one breakdown value share its cell, laid out as one query's Trellis.
describe("two-query Trellis panels", () => {
  it.each(narrow)(
    "%s: bar value labels inside the plot draw above both queries' bars, gridlines below them",
    async (_n, width, columns) => {
      const panel = await timePanel("bar", { width, columns, queries: 2 });
      const { grid, series } = panel.options;
      expect(grid).toHaveLength(SERVICES.length);
      grid.forEach((cell: any, index: number) => {
        expect(px(cell.width, width)).toBeGreaterThanOrEqual(60);
        expect(series.filter((s: any) => s.name && s.yAxisIndex === index)).toHaveLength(2);
      });
      paintOrder(panel).forEach(({ cell, gridlines, bars, labels }: any) => {
        expect(bars.length * labels.length, `cell ${cell}`).toBeGreaterThan(0);
        const lastGridline = Math.max(...gridlines.map(({ order }: any) => order));
        expect(lastGridline, `cell ${cell}`).toBeLessThan(Math.min(...bars));
        expect(Math.max(...bars), `cell ${cell}`).toBeLessThan(Math.min(...labels));
      });
    },
  );

  it("shared with a hard max: the max label sits left of the first plot, clear of its title", async () => {
    const config = { y_axis_hard_max: 20_000_000 };
    const panel = await timePanel("bar", { mode: "shared", queries: 2, config });
    const { plots, texts } = drawPanel(panel);
    const label = texts.find(({ text }: any) => /^20[,0]+(\.00)?$/.test(text));
    const title = texts.find(({ text }: any) => text === panel.options.title[0].text);
    expect(label.rect.x + label.rect.width, label.text).toBeLessThanOrEqual(plots[0].left);
    expect(title.rect.x, label.text).toBeGreaterThanOrEqual(label.rect.x + label.rect.width);
  });

  it.each(["independent", "shared"])(
    "%s: each cell's time labels stay within its plot and half the gap, clear of the next cell's",
    async (mode) => {
      const { labels, plots } = drawnTimeLabels(await timePanel("line", { mode, queries: 2 }));
      plots.forEach((_plot: unknown, cell: number) => {
        expect(
          labels.some((label: any) => label.cell === cell),
          `cell ${cell}`,
        ).toBe(true);
      });
      labels.forEach((label: any, i: number) => {
        const plot = plots[label.cell];
        const gaps = halfGaps(plots, label.cell);
        expect(label.left, label.text).toBeGreaterThanOrEqual(plot.left - gaps.left - 0.5);
        expect(label.right, label.text).toBeLessThanOrEqual(plot.right + gaps.right + 0.5);
        if (i > 0) expect(label.left - labels[i - 1].right, label.text).toBeGreaterThan(0);
      });
    },
  );
});

describe("1 to 4 columns and Auto, as on main", () => {
  const layouts: [string, Record<string, unknown>, number, number][] = [
    500, 650, 900, 1300, 1900,
  ].flatMap((width): [string, Record<string, unknown>, number, number][] => [
    [`auto at ${width} px`, { layout: "auto" }, -1, width],
    ...[1, 2, 3, 4].map((n): [string, Record<string, unknown>, number, number] => [
      `${n} columns at ${width} px`,
      { layout: "custom", num_of_columns: n },
      n,
      width,
    ]),
  ]);

  describe.each(layouts)("%s", (_name, layout, columns, width) => {
    it.each(["line", "bar"])("%s: no value axis is raised and no time label is hidden", (type) => {
      for (const mode of ["shared", "independent"]) {
        const options = render(width, { ...layout, y_axis_mode: mode }, {}, SERIES, type, true);
        options.yAxis.forEach((axis: any) => expect(axis.zlevel).toBeUndefined());
        options.xAxis.forEach((axis: any) => expect(axis.axisLabel.formatter).toBeUndefined());
      }
    });

    it("shared: labels that fit keep the label column of the widest raw value", () => {
      const options = render(width, { ...layout, y_axis_mode: "shared" });
      const nameGap = calculateWidthText("12000000.00") + 8;
      expect(options.grid).toEqual(
        getTrellisGrid(width, 130, SERIES.length, nameGap, columns, null).gridArray,
      );
    });
  });
});
