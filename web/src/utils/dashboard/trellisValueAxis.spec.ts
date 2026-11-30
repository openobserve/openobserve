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
  fitTrellisCellAxis,
  isIndependentTrellisYAxis,
  seriesValueExtent,
  isTrellisValueAxisEdge,
  trellisCellExtent,
  trellisCellSplitNumber,
  trellisIndependentAxisLabel,
  trellisValueLabelWidth,
} from "./trellisValueAxis";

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
});

describe("trellisCellSplitNumber", () => {
  it("shrinks the tick hint for small cells within 2..5", () => {
    expect(trellisCellSplitNumber(30, 30)).toBe(2);
    expect(trellisCellSplitNumber(100, 30)).toBe(3);
    expect(trellisCellSplitNumber(1000, 30)).toBe(5);
    expect(trellisCellSplitNumber(NaN, 30)).toBe(5);
  });
});

describe("trellisValueLabelWidth", () => {
  it("measures the widest formatted bound and adds the label margin", () => {
    const narrow = trellisValueLabelWidth([{ min: 0, max: 1 }], (v: number) => String(v));
    const wide = trellisValueLabelWidth(
      [{ min: 0, max: 1 }, null, { min: 0, max: 123456 }],
      (v: number) => String(v),
    );
    expect(narrow).toBeGreaterThanOrEqual(8);
    expect(wide).toBeGreaterThan(narrow);
  });
});
