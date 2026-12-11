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

vi.mock("@/utils/dashboard/chartDimensionUtils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // Wide capitals measure wider than narrow ones of the same count.
  calculateWidthText: (text: string) =>
    [...text].reduce((sum, ch) => sum + (/[EMWR]/.test(ch) ? 9 : 6), 0),
}));

import {
  sidesInjectedData,
  sidesPanelSchema,
  X_ALIAS,
  TOOLTIP_INDEX_ATTR,
  TOOLTIP_PANEL_ATTR,
  widestLabelWidth,
} from "./drilldownPanelSchema";

type Position = (
  point: [number, number],
  params: unknown,
  dom: unknown,
  rect: unknown,
  size: { contentSize: [number, number]; viewSize: [number, number] },
) => [number, number];

const tooltipOf = (
  type: "h-bar" | "bar",
  counts?: { baseline: (string | null)[]; selection: (string | null)[] },
) => {
  const schema = sidesPanelSchema({
    id: "p",
    type,
    comparing: true,
    counts,
    formatShare: (percent) => `${percent}%`,
    sides: { baseline: "B", selection: "S", baselineColor: "#00f", selectionColor: "#0f0" },
  });
  const tooltip = schema.config.custom_chart_options.tooltip as {
    position: Position;
    formatter: (params: unknown) => string;
    axisPointer: { type?: string; label?: { show?: boolean } };
  };
  return tooltip;
};

const size = {
  contentSize: [200, 60] as [number, number],
  viewSize: [400, 300] as [number, number],
};
const at = (index: number) => [{ dataIndex: index }];

describe("drill down tooltip", () => {
  it("holds still on one category so the pointer can move into it, and moves on the next", () => {
    const position = tooltipOf("h-bar").position;
    expect(position([50, 100], at(0), null, null, size)).toEqual([62, 88]);
    expect(position([120, 110], at(0), null, null, size)).toEqual([62, 88]);
    expect(position([50, 150], at(1), null, null, size)).toEqual([62, 138]);
  });

  it("opens on the free side: left of the pointer for a horizontal chart, above it for a vertical one", () => {
    expect(tooltipOf("h-bar").position([300, 100], at(0), null, null, size)).toEqual([88, 88]);
    expect(tooltipOf("bar").position([100, 50], at(0), null, null, size)).toEqual([88, 62]);
    expect(tooltipOf("bar").position([100, 280], at(0), null, null, size)).toEqual([88, 208]);
  });

  it("tags its content with the panel and category, so a click on it can stand for the bar", () => {
    const html = tooltipOf("h-bar").formatter([
      { name: "<a>", seriesName: "S", value: 5, dataIndex: 3, marker: "" },
    ]);
    const el = document.createElement("div");
    el.innerHTML = html;
    const tag = el.querySelector(`[${TOOLTIP_PANEL_ATTR}]`)!;
    expect(tag.getAttribute(TOOLTIP_PANEL_ATTR)).toBe("p");
    expect(tag.getAttribute(TOOLTIP_INDEX_ATTR)).toBe("3");
    expect(tag.textContent).toContain("<a>");
  });

  it("follows each side's share with that side's count for the hovered category", () => {
    const html = tooltipOf("h-bar", { baseline: ["10", "20"], selection: ["1", null] }).formatter([
      { name: "x", seriesName: "B", value: 4, dataIndex: 1, marker: "" },
      { name: "x", seriesName: "S", value: 2, dataIndex: 1, marker: "" },
    ]);
    expect(html).toContain("B: <b>4%</b> (20)");
    expect(html).toContain("S: <b>2%</b><");
  });

  it("shows shares alone when no counts are given", () => {
    const html = tooltipOf("h-bar").formatter([
      { name: "x", seriesName: "S", value: 2, dataIndex: 0, marker: "" },
    ]);
    expect(html).not.toContain("(");
  });

  it("hides the category axis pointer chip, which covered the tick labels, and keeps the shadow", () => {
    for (const type of ["h-bar", "bar"] as const) {
      const pointer = tooltipOf(type).axisPointer;
      expect(pointer.type).toBe("shadow");
      expect(pointer.label?.show).not.toBe(true);
    }
  });
});

describe("drill down category labels", () => {
  const sides = { baseline: "B", selection: "S", baselineColor: "#00f", selectionColor: "#0f0" };
  const schema = (type: "h-bar" | "bar", labels?: string[]) =>
    sidesPanelSchema({ id: "p", type, comparing: true, sides, labels }).config as {
      category_label_width?: number;
    };

  it("measures every label, so an equal-length but wider one sets the width", () => {
    expect(widestLabelWidth(["UNSET", "OK", "ERROR"])).toBe(9 * 4 + 6);
    expect(widestLabelWidth([])).toBe(0);
  });

  it("hands a horizontal chart the widest label's width, and leaves a vertical one to the converter", () => {
    expect(schema("h-bar", ["UNSET", "OK", "ERROR"]).category_label_width).toBe(9 * 4 + 6 + 2);
    expect(schema("h-bar", []).category_label_width).toBeUndefined();
    expect(schema("bar", ["UNSET", "ERROR"]).category_label_width).toBeUndefined();
  });

  it("asks the converter to draw every category label of a horizontal chart", () => {
    const flag = (type: "h-bar" | "bar") =>
      (
        sidesPanelSchema({ id: "p", type, comparing: true, sides, labels: ["a"] }).config as {
          axis_label_show_all?: boolean;
        }
      ).axis_label_show_all;
    expect(flag("h-bar")).toBe(true);
    expect(flag("bar")).toBeUndefined();
  });

  it("keeps a multi-line value on one line so its label cannot overlap the next one", () => {
    const range = { start: 0, end: 1 } as Parameters<typeof sidesInjectedData>[1];
    const rows = [{ label: "first line\n  second line\r\nthird", baseline: 0.5, selection: 0.25 }];
    const [[row]] = sidesInjectedData(rows, range).data as Record<string, string>[][];
    expect(row[X_ALIAS]).toBe("first line second line third");
  });
});
