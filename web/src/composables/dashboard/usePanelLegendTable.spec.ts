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
import { ref } from "vue";
import { usePanelLegendTable } from "./usePanelLegendTable";

const setup = ({ config = {}, colors = true, names = ["a", "b"] } = {}) => {
  const hasData = ref(true);
  const selected = ref<Record<string, boolean>>({});
  const chart = {
    dispatchAction: vi.fn(),
    getVisual: vi.fn(({ seriesName }: any) => (seriesName === "a" ? "#aaaaaa" : "#bbbbbb")),
    getModel: () => ({ getComponent: () => ({ option: { selected: selected.value } }) }),
  };
  const table = usePanelLegendTable({
    panelSchema: ref({
      type: "line",
      config: { show_legends: true, legend_values: ["max"], ...config },
    }),
    panelData: ref({
      options: {
        series: names.map((name, index) => ({
          name,
          itemStyle: { color: colors ? "#123456" : null },
          data: [[0, index + 1]],
        })),
      },
    }),
    hasData: () => hasData.value,
    chart: () => chart,
    hoveredSeriesState: ref(null),
  });
  return { table, chart, hasData, selected };
};

describe("usePanelLegendTable", () => {
  it("shows the table only with a value picked and something drawn", () => {
    expect(setup({ config: { legend_values: [] } }).table.visible.value).toBe(false);
    const { table, hasData } = setup();
    expect(table.visible.value).toBe(true);
    hasData.value = false;
    expect(table.visible.value).toBe(false);
  });

  it.each([
    ["the default position", {}, 1000, false],
    ["the right, with room", { legends_position: "right" }, 1000, true],
    ["the right of a narrow panel", { legends_position: "right" }, 150, false],
    [
      "the right, at a width the user set",
      { legends_position: "right", legend_width: { value: 40, unit: "%" } },
      150,
      true,
    ],
  ])("places the table for %s", (_name, config, width, beside) => {
    const { table } = setup({ config });
    table.panelWidth.value = width;
    expect(table.beside.value).toBe(beside);
  });

  it("toggles a series through the chart's legend and dims what the chart has off", () => {
    const { table, chart, selected } = setup();
    chart.dispatchAction.mockImplementation(() => (selected.value = { a: true, b: false }));
    table.toggle("a");
    expect(chart.dispatchAction).toHaveBeenCalledWith({ type: "legendToggleSelect", name: "a" });
    expect([...table.hiddenNames.value]).toEqual(["b"]);
  });

  it("highlights the hovered row's series and lets go of the one before", () => {
    const { table, chart } = setup();
    table.hover("a");
    table.hover("b");
    table.hover(null);
    expect(chart.dispatchAction.mock.calls.map(([action]) => action)).toEqual([
      { type: "highlight", seriesName: "a" },
      { type: "downplay", seriesName: "a" },
      { type: "highlight", seriesName: "b" },
      { type: "downplay", seriesName: "b" },
    ]);
  });

  it("leaves the chart alone while the pointer is on a hidden series' row", () => {
    const { table, chart, selected } = setup();
    selected.value = { a: true, b: false };
    table.syncWithChart();
    table.hover("a");
    table.hover("b");
    table.hover(null);
    expect(chart.dispatchAction.mock.calls.map(([action]) => action)).toEqual([
      { type: "highlight", seriesName: "a" },
      { type: "downplay", seriesName: "a" },
    ]);
  });

  it("asks for room for the names, but never more than they need", () => {
    const widthFor = (name: string) => setup({ names: [name] }).table.nameMinWidth.value;
    expect(widthFor("a")).toBeLessThan(widthFor("x".repeat(200)));
    expect(widthFor("x".repeat(200))).toBe(widthFor("x".repeat(300)));
  });

  it.each([
    ["a roomy legend", { value: 400, unit: "px" }, 1000, true, 140],
    ["a legend with room once the names give way", { value: 200, unit: "px" }, 1000, true, 124],
    ["a legend too narrow for both", { value: 120, unit: "px" }, 1000, false, 96],
    ["a small share of a narrow panel", { value: 30, unit: "%" }, 320, false, 96],
    ["a width the panel cuts down", { value: 400, unit: "px" }, 180, false, 96],
  ])("keeps one whole value in reach beside the names in %s", (_n, size, width, pinned, name) => {
    const { table } = setup({
      names: ["x".repeat(200)],
      config: { legends_position: "right", legend_width: size },
    });
    table.panelWidth.value = width;
    expect(table.valueWidth.value).toBe(76);
    expect(table.pinNames.value).toBe(pinned);
    expect(table.nameMinWidth.value).toBe(name);
  });

  it("pins the names by the panel's width when the table is under the chart", () => {
    const { table } = setup({ names: ["x".repeat(200)] });
    table.panelWidth.value = 300;
    expect(table.pinNames.value).toBe(true);
    table.panelWidth.value = 150;
    expect(table.pinNames.value).toBe(false);
  });

  it("takes the colour the chart painted when the panel leaves it to the chart", () => {
    const { table } = setup({ colors: false });
    expect(table.rows.value.map((row) => row.color)).toEqual([undefined, undefined]);
    table.syncWithChart();
    expect(table.rows.value.map((row) => row.color)).toEqual(["#aaaaaa", "#bbbbbb"]);

    const early = setup({ colors: false });
    early.chart.getVisual.mockImplementation(() => {
      throw new TypeError("no series drawn yet");
    });
    expect(() => early.table.syncWithChart()).not.toThrow();

    const own = setup();
    own.table.syncWithChart();
    expect(own.chart.getVisual).not.toHaveBeenCalled();
    expect(own.table.rows.value[0].color).toBe("#123456");
  });
});
