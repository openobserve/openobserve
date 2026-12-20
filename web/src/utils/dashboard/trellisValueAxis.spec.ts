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
import {
  compactTrellisTickLabel,
  fitTrellisCellAxis,
  isIndependentTrellisYAxis,
  seriesValueExtent,
  isTrellisValueAxisEdge,
  trellisCellExtent,
  trellisCellSplitNumber,
  trellisIndependentAxisLabel,
  echartsDefaultAxisLabel,
  trellisCellLabelRoom,
  trellisTickLabelWidth,
  trellisTitleShift,
  sharedTrellisMin,
  trellisAxisTickStep,
} from "./trellisValueAxis";
import { calculateWidthText } from "./chartDimensionUtils";
import { formatAxisTickValue } from "./axisTickFormat";

describe("isIndependentTrellisYAxis", () => {
  it("is true only for the independent mode", () => {
    expect(isIndependentTrellisYAxis({ trellis: { y_axis_mode: "independent" } })).toBe(true);
    for (const mode of [undefined, null, "shared", "Independent", "auto", 1]) {
      expect(isIndependentTrellisYAxis({ trellis: { y_axis_mode: mode } })).toBe(false);
    }
    expect(isIndependentTrellisYAxis({})).toBe(false);
    expect(isIndependentTrellisYAxis(undefined)).toBe(false);
  });
});

describe("isTrellisValueAxisEdge", () => {
  it("is the first column of vertical charts and the last row of h-bar charts", () => {
    const vertical = [0, 1, 2, 3, 4].map((i) => isTrellisValueAxisEdge(i, 5, 2, false));
    expect(vertical).toEqual([true, false, true, false, true]);
    const horizontal = [0, 1, 2, 3, 4].map((i) => isTrellisValueAxisEdge(i, 5, 2, true));
    expect(horizontal).toEqual([false, false, false, true, true]);
  });
});

describe("trellisCellExtent", () => {
  const series = [
    { yAxisIndex: 0, data: [1, "2", null, "-"] },
    { yAxisIndex: 0, data: [[1704067200000, 7]] },
    { yAxisIndex: 1, data: [{ value: -3 }, 40] },
    { yAxisIndex: 1, zlevel: 1, data: [["2024-01-01", null]] },
  ];

  it("covers every series of a cell and skips other cells and empty points", () => {
    expect(trellisCellExtent(series, "yAxisIndex", 0)).toEqual({ min: 1, max: 7 });
    expect(trellisCellExtent(series, "yAxisIndex", 1)).toEqual({ min: -3, max: 40 });
  });

  it("is null for a cell with no numbers", () => {
    expect(trellisCellExtent(series, "yAxisIndex", 5)).toBeNull();
    expect(seriesValueExtent([{ data: [null, ""] }])).toBeNull();
  });

  it("reads a series without an axis index as the first cell", () => {
    expect(trellisCellExtent([{ data: [4] }], "xAxisIndex", 0)).toEqual({ min: 4, max: 4 });
  });
});

describe("fitTrellisCellAxis", () => {
  it("drops a global bound when no soft min or max is set", () => {
    const axis: any = { min: -100, max: 1000 };
    fitTrellisCellAxis(axis, {}, { min: 1, max: 5 });
    expect(axis.min).toBeUndefined();
    expect(axis.max).toBeUndefined();
  });

  it("widens a soft bound only by the cell's own data", () => {
    const axis: any = {};
    fitTrellisCellAxis(axis, { y_axis_min: 0, y_axis_max: 50 }, { min: 2, max: 80 });
    expect(axis).toEqual({ min: 0, max: 80 });
    fitTrellisCellAxis(axis, { y_axis_min: 10, y_axis_max: 50 }, { min: 2, max: 8 });
    expect(axis).toEqual({ min: 2, max: 50 });
  });

  it("keeps the soft bound for a cell with no data", () => {
    const axis: any = {};
    fitTrellisCellAxis(axis, { y_axis_max: 50 }, null);
    expect(axis).toEqual({ min: undefined, max: 50 });
  });
});

describe("trellisIndependentAxisLabel", () => {
  it("keeps the end labels of an h-bar cell inside it", () => {
    const label = trellisIndependentAxisLabel(true, 40, 10);
    expect(label).toMatchObject({ show: true, alignMinLabel: "left", alignMaxLabel: "right" });
    expect(label.width).toBeUndefined();
  });

  it("keeps the top label of a vertical cell below the cell's top edge", () => {
    expect(trellisIndependentAxisLabel(false, 40, 40)).toMatchObject({
      show: true,
      margin: 5,
      hideOverlap: true,
      verticalAlignMinLabel: "bottom",
      verticalAlignMaxLabel: "top",
    });
  });

  it("shrinks and truncates labels when the grid capped their room", () => {
    expect(trellisIndependentAxisLabel(false, 60, 30)).toMatchObject({
      fontSize: 10,
      width: 25,
      overflow: "truncate",
    });
    expect(trellisIndependentAxisLabel(false, 60, undefined).width).toBeUndefined();
  });

  it("draws labels inside the plot when asked, cut only when even that room is short", () => {
    expect(trellisIndependentAxisLabel(false, 40, 60, true)).toMatchObject({ inside: true });
    expect(trellisIndependentAxisLabel(false, 40, 60, true).width).toBeUndefined();
    expect(trellisIndependentAxisLabel(false, 60, 30, true)).toMatchObject({
      inside: true,
      overflow: "truncate",
    });
    expect(trellisIndependentAxisLabel(false, 40, 60).inside).toBeUndefined();
  });
});

describe("trellisCellSplitNumber", () => {
  it("shrinks the tick hint for small cells within 2..5", () => {
    expect(trellisCellSplitNumber(30, 30)).toBe(2);
    expect(trellisCellSplitNumber(100, 30)).toBe(3);
    expect(trellisCellSplitNumber(1000, 30)).toBe(5);
    expect(trellisCellSplitNumber(NaN, 30)).toBe(5);
  });
});

describe("trellisTickLabelWidth", () => {
  const plain = (v: number) => String(v);

  it("measures the rounded ticks the axis draws, not the raw data", () => {
    // Data peaking at 95 is drawn up to a 100 tick.
    expect(trellisTickLabelWidth([{ min: 0, max: 95 }], {}, plain)).toBeGreaterThanOrEqual(
      calculateWidthText("100") + 8,
    );
    expect(trellisTickLabelWidth([null], {}, plain)).toBe(8);
  });

  it("includes soft and hard bounds the axis will print", () => {
    const soft = trellisTickLabelWidth([{ min: 0, max: 1 }], { y_axis_max: 123456 }, plain);
    expect(soft).toBeGreaterThanOrEqual(calculateWidthText("123456") + 8);
    const hard = trellisTickLabelWidth([{ min: 0, max: 1 }], { y_axis_hard_max: 99999 }, plain);
    expect(hard).toBeGreaterThanOrEqual(calculateWidthText("99999") + 8);
  });

  it("measures log ticks as powers of the base", () => {
    const width = trellisTickLabelWidth([{ min: 3, max: 4000 }], { y_axis_scale: "log" }, plain);
    expect(width).toBe(calculateWidthText("10000") + 8);
  });

  it("passes each tick's step, so float noise is measured as the zero it is drawn as", () => {
    const format = (value: number, step?: number) =>
      String(formatAxisTickValue(value, "", "", 2, step));
    const noisy = trellisTickLabelWidth(
      [{ min: -2.7755575615628914e-17, max: 1 }],
      { y_axis_min: 0 },
      format,
    );
    expect(noisy).toBe(trellisTickLabelWidth([{ min: 0, max: 1 }], { y_axis_min: 0 }, format));
  });
});

describe("trellisAxisTickStep", () => {
  it("is the interval of the nice ticks between the cell's bounds and zero", () => {
    expect(trellisAxisTickStep({}, {}, { min: 5e-10, max: 1.5e-9 }, 5)).toBeCloseTo(3e-10, 20);
    expect(trellisAxisTickStep({}, {}, { min: 5e-10, max: 1.5e-9 }, 3)).toBeCloseTo(5e-10, 20);
    expect(trellisAxisTickStep({ min: -2.7755575615628914e-17 }, {}, { min: 0, max: 1.1 }, 5)).toBe(
      0.2,
    );
  });

  it("lets hard bounds win, as the chart applies them last", () => {
    const config = { y_axis_hard_max: 100 };
    expect(trellisAxisTickStep({}, config, { min: 0, max: 1_000_000 }, 5)).toBe(20);
  });

  it("is undefined for a log axis or a cell with no numbers", () => {
    expect(
      trellisAxisTickStep({}, { y_axis_scale: "log" }, { min: 1, max: 10 }, 5),
    ).toBeUndefined();
    expect(trellisAxisTickStep({}, {}, null, 5)).toBeUndefined();
  });
});

describe("echartsDefaultAxisLabel", () => {
  it("groups thousands like ECharts and keeps decimals", () => {
    expect(echartsDefaultAxisLabel(1400000)).toBe("1,400,000");
    expect(echartsDefaultAxisLabel(-12345.5)).toBe("-12,345.5");
    expect(echartsDefaultAxisLabel(950)).toBe("950");
  });
});

describe("compactTrellisTickLabel", () => {
  it("steps a plain number through K, M and B and keeps the digits a tick needs", () => {
    const labels = [15_000_000, 2500, -1000, 0.008, 0].map((value) =>
      compactTrellisTickLabel(value, null, null),
    );
    expect(labels).toEqual(["15M", "2.5K", "-1K", "0.008", "0"]);
    expect(compactTrellisTickLabel(1.5e-9, null, null, 5e-10)).toBe("1.5e-9");
    expect(compactTrellisTickLabel(4000, "default", "")).toBe("4K");
  });

  it("keeps the panel's own unit", () => {
    expect(compactTrellisTickLabel(1536, "bytes", "")).toBe("1.5KB");
    expect(compactTrellisTickLabel(1500, "milliseconds", "")).toBe("1.5s");
    expect(compactTrellisTickLabel(20, "custom", " req")).toBe("20 req");
  });

  it("steps the number of units with no ladder of their own and keeps their prefix or suffix", () => {
    const cases: [number, string, string, string][] = [
      [15_000_000, "custom", " req", "15M req"],
      [-1000, "custom", " req", "-1K req"],
      [15_000_000, "currency-dollar", "", "$15M"],
      [2_500_000, "currency-euro", "", "€2,5M"],
      [2.5, "currency-euro", "", "€2,5"],
      [15_000_000, "percent", "", "15M%"],
      [150_000, "percent-1", "", "15M%"],
      [12_000, "celsius", "", "12K°C"],
      [2_500_000, "locale:de-DE", "", "2,5M"],
    ];
    for (const [value, unit, customUnit, label] of cases) {
      expect(compactTrellisTickLabel(value, unit, customUnit), unit).toBe(label);
    }
  });

  it("rounds a raw bound to the fewest decimals within half a percent", () => {
    expect(compactTrellisTickLabel(-1234, null, null)).toBe("-1.23K");
    expect(compactTrellisTickLabel(-1234, "custom", " req")).toBe("-1.23K req");
  });

  it("leaves text units to their own formatter", () => {
    expect(compactTrellisTickLabel(1, "boolean", "")).toBe(
      String(formatAxisTickValue(1, "boolean", "", 0)),
    );
  });

  it("reads float noise far below the axis step as zero", () => {
    expect(compactTrellisTickLabel(-2.7755575615628914e-17, null, null, 0.2)).toBe("0");
    expect(compactTrellisTickLabel(-2.7755575615628914e-17, "custom", " req", 0.2)).toBe("0 req");
  });
});

describe("trellisTitleShift", () => {
  it("covers the label column but stops short of the cell on the left", () => {
    expect(trellisTitleShift(40, 55)).toBe(40);
    expect(trellisTitleShift(60, 45)).toBe(37);
    expect(trellisTitleShift(40, undefined)).toBe(0);
  });
});

describe("sharedTrellisMin", () => {
  it("pads the most negative value like the shared max", () => {
    expect(sharedTrellisMin([5, -50, 3])).toBe(-55);
    expect(sharedTrellisMin([-0.3, 2])).toBe(-1.1);
  });

  it("is undefined when no value is negative", () => {
    expect(sharedTrellisMin([0, 4])).toBeUndefined();
    expect(sharedTrellisMin([])).toBeUndefined();
  });
});

describe("trellisCellLabelRoom", () => {
  const grid = {
    gridArray: [],
    gridNoOfCol: 3,
    valueLabelRoom: { firstColumn: 60, otherColumns: 40 },
  };

  it("gives the first column the panel padding and other columns the gap", () => {
    expect([0, 1, 2, 3].map((i) => trellisCellLabelRoom(grid, i))).toEqual([60, 40, 40, 60]);
    expect(trellisCellLabelRoom({ gridArray: [] }, 1)).toBeUndefined();
  });
});
