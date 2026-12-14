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
import { createTrellisHelpers } from "./trellisConfig";
import { largestLabel } from "./contextBuilder";
import { calculateNiceTickValues, calculateWidthText } from "../../chartDimensionUtils";

// The canvas mock measures one unit per character; widths here use the module's own 0.6em estimate.
vi.mock("../../chartDimensionUtils", async () => ({
  ...(await vi.importActual<object>("../../chartDimensionUtils")),
  calculateWidthText: (text: string, fontSize = "12px", weight?: string) =>
    Math.ceil(String(text ?? "").length * parseFloat(fontSize) * (weight === "bold" ? 0.65 : 0.6)),
}));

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

const render = (
  panelWidth: number,
  trellis: Record<string, unknown>,
  config: Record<string, unknown> = {},
  series: [string, (number | null)[]][] = SERIES,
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
  createTrellisHelpers({
    options,
    panelSchema: {
      type: "line",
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
  }).updateTrellisConfig();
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
