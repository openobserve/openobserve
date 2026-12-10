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
    transitionDuration?: number;
    axisPointer: { type?: string; label?: { show?: boolean } };
  };
  return tooltip;
};

const size = {
  contentSize: [200, 60] as [number, number],
  viewSize: [400, 300] as [number, number],
};
const at = (index: number) => [{ dataIndex: index }];

// Wraps like the real tooltip: capped below its natural width, it grows one line per extra width.
const tooltipDom = (natural: [number, number]) => {
  const el = document.createElement("div");
  const width = () => Math.min(natural[0], parseFloat(el.style.maxWidth) || Infinity);
  Object.defineProperties(el, {
    offsetWidth: { get: width },
    offsetHeight: { get: () => natural[1] * Math.ceil(natural[0] / width()) },
  });
  return el;
};

// The box the tooltip covers, at the size it has once positioned.
const place = (
  type: "h-bar" | "bar",
  point: [number, number],
  natural: [number, number] = [250, 60],
) => {
  const dom = tooltipDom(natural);
  const [x, y] = tooltipOf(type).position(point, at(0), dom, null, {
    contentSize: natural,
    viewSize: size.viewSize,
  });
  return { left: x, top: y, right: x + dom.offsetWidth, bottom: y + dom.offsetHeight, dom };
};

describe("drill down tooltip", () => {
  it("holds still on one category so the pointer can move into it, and moves on the next", () => {
    const position = tooltipOf("h-bar").position;
    expect(position([50, 100], at(0), null, null, size)).toEqual([62, 88]);
    expect(position([55, 110], at(0), null, null, size)).toEqual([62, 88]);
    expect(position([50, 150], at(1), null, null, size)).toEqual([62, 138]);
  });

  it("keeps a horizontal chart's tooltip on the hovered row and out of the pointer's column, so another row is reached without crossing it", () => {
    for (const x of [130, 170, 210, 250, 290, 330, 370, 390]) {
      for (const y of [20, 150, 280]) {
        const box = place("h-bar", [x, y]);
        expect(box.left > x || box.right < x).toBe(true);
        expect(box.top <= y && y <= box.bottom).toBe(true);
        expect(box.left >= 0 && box.right <= size.viewSize[0]).toBe(true);
        expect(box.top >= 0 && box.bottom <= size.viewSize[1]).toBe(true);
      }
    }
  });

  it("opens a horizontal chart's tooltip right of the pointer, else on the wider side wrapped to its room", () => {
    const right = place("h-bar", [100, 100]);
    expect([right.left, right.top]).toEqual([112, 88]);
    expect(right.dom.style.maxWidth).toBe("");
    const left = place("h-bar", [250, 100]);
    expect([left.left, left.right]).toEqual([0, 238]);
    expect(left.dom.style.whiteSpace).toBe("normal");
    const wrappedRight = place("h-bar", [180, 100]);
    expect([wrappedRight.left, wrappedRight.right]).toEqual([192, 400]);
  });

  it("keeps a horizontal chart's tooltip right of the pointer, off the label column, while the room there fits a share line", () => {
    const box = place("h-bar", [220, 100]);
    expect([box.left, box.right]).toEqual([232, 400]);
  });

  it("places the held tooltip afresh when the pointer comes back under it, since a shown tooltip takes the mouse itself", () => {
    const position = tooltipOf("h-bar").position;
    const dom = tooltipDom([250, 60]);
    const natural = { contentSize: [250, 60] as [number, number], viewSize: size.viewSize };
    expect(position([100, 100], at(0), dom, null, natural)).toEqual([112, 88]);
    expect(position([90, 110], at(0), dom, null, natural)).toEqual([112, 88]);
    const [x] = position([200, 120], at(0), dom, null, natural);
    expect(x).toBeGreaterThan(200);
  });

  it("places the held tooltip afresh after the chart is resized, so it stays inside the new size", () => {
    const position = tooltipOf("h-bar").position;
    const dom = tooltipDom([250, 60]);
    expect(
      position([100, 100], at(0), dom, null, { contentSize: [250, 60], viewSize: [400, 300] }),
    ).toEqual([112, 88]);
    const [x] = position([90, 110], at(0), dom, null, {
      contentSize: [250, 60],
      viewSize: [300, 300],
    });
    expect(x + dom.offsetWidth).toBeLessThanOrEqual(300);
  });

  it("caps a vertical chart's tooltip at the chart's width, wrapping a long bin name", () => {
    const box = place("bar", [100, 200], [500, 60]);
    expect(box.right - box.left).toBe(size.viewSize[0]);
    expect(box.dom.style.whiteSpace).toBe("normal");
  });

  it("caps the held tooltip again after ECharts rewrites its style for the next show", () => {
    const position = tooltipOf("h-bar").position;
    const dom = tooltipDom([250, 60]);
    const natural = { contentSize: [250, 60] as [number, number], viewSize: size.viewSize };
    const first = position([250, 100], at(0), dom, null, natural);
    dom.style.cssText = "";
    expect(position([260, 110], at(0), dom, null, natural)).toEqual(first);
    expect(dom.offsetWidth).toBe(238);
  });

  it("opens a vertical chart's tooltip above the pointer, away from the bin labels, and below only without room", () => {
    const position = (point: [number, number]) =>
      tooltipOf("bar").position(point, at(0), null, null, size);
    expect(position([100, 200])).toEqual([88, 128]);
    expect(position([100, 280])).toEqual([88, 208]);
    expect(position([100, 50])).toEqual([88, 62]);
  });

  it("clamps the tooltip into the chart, so the held box is where it really shows", () => {
    expect(place("bar", [380, 200], [100, 60]).left).toBe(300);
    expect(place("h-bar", [100, 290]).top).toBe(240);
  });

  it("turns off the tooltip transition, whose throttled placement would drop the width cap between moves", () => {
    for (const type of ["h-bar", "bar"] as const)
      expect(tooltipOf(type).transitionDuration).toBe(0);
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
