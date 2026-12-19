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

import { describe, expect, it, vi, beforeEach } from "vitest";
import { createTrellisHelpers } from "@/utils/dashboard/sql/shared/trellisConfig";
import { getTrellisGrid } from "@/utils/dashboard/calculateGridForSubPlot";
import { NULL_BREAKDOWN_VALUE } from "@/utils/dashboard/sqlProcessData";

vi.mock("@/utils/dashboard/chartDimensionUtils", async () => ({
  ...(await vi.importActual<object>("@/utils/dashboard/chartDimensionUtils")),
  calculateWidthText: vi.fn(() => 60),
  calculateDynamicNameGap: vi.fn(() => 25),
}));

vi.mock("@/utils/dashboard/convertDataIntoUnitValue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/dashboard/convertDataIntoUnitValue")>()),
  formatUnitValue: vi.fn((v) => String(v ?? "")),
  getUnitValue: vi.fn((v) => ({ value: String(v ?? ""), unit: "" })),
}));

vi.mock("@/utils/dashboard/calculateGridForSubPlot", () => ({
  getTrellisGrid: vi.fn(() => ({
    gridArray: [{ left: "5%", top: "5%", width: "90%", height: "40%" }],
    gridWidth: 800,
    gridHeight: 200,
    gridNoOfCol: 1,
    panelHeight: 400,
  })),
}));

vi.mock("@/utils/zincutils", () => ({
  deepCopy: vi.fn((v) => JSON.parse(JSON.stringify(v))),
}));

function makeDeps(overrides: Partial<any> = {}): any {
  return {
    options: {
      xAxis: [
        {
          data: ["Jan", "Feb"],
          axisLabel: { rotate: 0, width: 120 },
          axisTick: { length: 5 },
          nameGap: 25,
          name: "",
          nameTextStyle: { fontSize: 12 },
        },
      ],
      // yAxis is a single object (not array) before trellis is applied;
      // updateTrellisConfig wraps it: options.yAxis = [options.yAxis]
      yAxis: {
        data: [],
        axisLabel: { width: 80 },
        nameGap: 25,
        name: "",
        nameTextStyle: { fontSize: 12 },
      },
      series: [{ name: "s1", data: [1, 2] }],
      grid: {},
      legend: { show: true },
    },
    panelSchema: {
      type: "bar",
      config: {
        unit: "default",
        unit_custom: "",
        decimals: 2,
        trellis: { layout: null },
      },
    },
    chartPanelRef: { value: { offsetWidth: 800, offsetHeight: 400 } },
    chartPanelStyle: {},
    yAxisKeys: ["y1"],
    xAxisKeys: ["x1"],
    isHorizontalChart: false,
    convertedTimeStampToDataFormat: "",
    defaultGrid: { containLabel: true },
    getAxisDataFromKey: vi.fn((key: string) => {
      if (key === "y1") return [10, 20, 30];
      return ["Jan", "Feb"];
    }),
    getAnnotationMarkLine: vi.fn(() => null),
    getSeriesMarkArea: vi.fn(() => null),
    largestLabel: vi.fn((data: any) => data?.[0] ?? ""),
    ...overrides,
  };
}

describe("createTrellisHelpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset getTrellisGrid to default mock
    vi.mocked(getTrellisGrid).mockReturnValue({
      gridArray: [{ left: "5%", top: "5%", width: "90%", height: "40%" }],
      gridWidth: 800,
      gridHeight: 200,
      gridNoOfCol: 1,
      panelHeight: 400,
    } as any);
  });

  it("createTrellisHelpers returns updateTrellisConfig function", () => {
    const deps = makeDeps();
    const helpers = createTrellisHelpers(deps);
    expect(typeof helpers.updateTrellisConfig).toBe("function");
  });

  it("updateTrellisConfig does nothing when series array is empty", () => {
    const deps = makeDeps({
      options: {
        xAxis: [
          {
            data: ["Jan", "Feb"],
            axisLabel: { rotate: 0, width: 120 },
            axisTick: { length: 5 },
            nameGap: 25,
            name: "",
            nameTextStyle: { fontSize: 12 },
          },
        ],
        yAxis: {
          data: [],
          axisLabel: { width: 80 },
          nameGap: 25,
          name: "",
          nameTextStyle: { fontSize: 12 },
        },
        series: [],
        grid: {},
        legend: { show: true },
      },
    });
    const { updateTrellisConfig } = createTrellisHelpers(deps);
    // Should return early without modifying grid when series is empty
    const originalGrid = deps.options.grid;
    updateTrellisConfig();
    expect(deps.options.grid).toBe(originalGrid);
    expect(getTrellisGrid).not.toHaveBeenCalled();
  });

  it("updateTrellisConfig does not throw when series is populated", () => {
    const deps = makeDeps();
    const { updateTrellisConfig } = createTrellisHelpers(deps);
    expect(() => updateTrellisConfig()).not.toThrow();
  });

  it("updateTrellisConfig sets options.grid to gridArray from getTrellisGrid", () => {
    const expectedGridArray = [{ left: "5%", top: "5%", width: "90%", height: "40%" }];
    vi.mocked(getTrellisGrid).mockReturnValue({
      gridArray: expectedGridArray,
      gridWidth: 800,
      gridHeight: 200,
      gridNoOfCol: 1,
      panelHeight: 400,
    } as any);

    const deps = makeDeps();
    const { updateTrellisConfig } = createTrellisHelpers(deps);
    updateTrellisConfig();
    expect(deps.options.grid).toBe(expectedGridArray);
  });

  it("updateTrellisConfig calls getTrellisGrid with panel dimensions", () => {
    const deps = makeDeps();
    const { updateTrellisConfig } = createTrellisHelpers(deps);
    updateTrellisConfig();
    expect(getTrellisGrid).toHaveBeenCalledWith(
      800, // offsetWidth
      400, // offsetHeight
      expect.any(Number), // series count
      expect.any(Number), // yAxisNameGap
      expect.any(Number), // customCols
      undefined, // axis_width
      {}, // no per-cell label room outside independent mode
    );
  });

  it("updateTrellisConfig uses vertical layout (1 column) when trellis.layout is vertical", () => {
    const deps = makeDeps({
      panelSchema: {
        type: "bar",
        config: {
          unit: "default",
          unit_custom: "",
          decimals: 2,
          trellis: { layout: "vertical" },
        },
      },
    });
    const { updateTrellisConfig } = createTrellisHelpers(deps);
    updateTrellisConfig();
    // customCols should be 1 for vertical layout
    expect(getTrellisGrid).toHaveBeenCalledWith(
      800,
      400,
      expect.any(Number),
      expect.any(Number),
      1, // customCols = 1 for vertical
      undefined,
      {},
    );
  });

  it("updateTrellisConfig uses custom columns when layout is custom and num_of_columns is set", () => {
    const deps = makeDeps({
      panelSchema: {
        type: "bar",
        config: {
          unit: "default",
          unit_custom: "",
          decimals: 2,
          trellis: { layout: "custom", num_of_columns: 3 },
        },
      },
    });
    const { updateTrellisConfig } = createTrellisHelpers(deps);
    updateTrellisConfig();
    expect(getTrellisGrid).toHaveBeenCalledWith(
      800,
      400,
      expect.any(Number),
      expect.any(Number),
      3, // customCols = 3
      undefined,
      {},
    );
  });

  it("updateTrellisConfig throws when chartPanelRef.value is null", () => {
    const deps = makeDeps({
      chartPanelRef: { value: null },
    });
    const { updateTrellisConfig } = createTrellisHelpers(deps);
    // The function catches internally and falls back - chartPanelRef.value being null
    // triggers a throw inside the try block, which is caught internally.
    // The catch block tries to access chartPanelRef.value.offsetHeight which will throw again.
    // So this should not throw to the caller if caught, but fallback grid is set.
    // From reading the source: catch block does: chartPanelStyle.height = chartPanelRef.value.offsetHeight + "px"
    // which will throw again when chartPanelRef.value is null.
    // That secondary throw is NOT caught, so it propagates to the caller.
    expect(() => updateTrellisConfig()).toThrow();
  });

  it.each([
    ["the empty", "", "(empty)"],
    ["the NULL", NULL_BREAKDOWN_VALUE, "(null)"],
  ])("titles %s breakdown subplot by its label when grouped by y-axis", (_name, value, title) => {
    const deps = makeDeps({ yAxisKeys: ["y1", "y2"] });
    deps.panelSchema.config.trellis = { layout: "auto", group_by_y_axis: true };
    deps.options.series = [
      { name: `${title} (Y1)`, originalSeriesName: value, data: [1, 2] },
      { name: `${title} (Y2)`, originalSeriesName: value, data: [3, 4] },
    ];
    createTrellisHelpers(deps).updateTrellisConfig();
    expect(deps.options.title.map((it: { text: string }) => it.text)).toEqual([title]);
  });

  describe("trellis y_axis_mode", () => {
    const withMode = (mode: unknown, isHorizontalChart = false) => {
      const deps = makeDeps({ isHorizontalChart });
      deps.panelSchema.config.trellis = { layout: "auto", y_axis_mode: mode };
      deps.options.yAxis.min = -50;
      deps.options.yAxis.max = 999;
      return deps;
    };

    it.each([undefined, null, "shared", "bogus"])(
      "keeps the shared max and edge-only labels for mode %s",
      (mode) => {
        const deps = withMode(mode);
        createTrellisHelpers(deps).updateTrellisConfig();
        expect(deps.options.yAxis[0].max).toBe(33);
        expect(deps.options.yAxis[0].splitNumber).toBeUndefined();
        expect(vi.mocked(getTrellisGrid).mock.calls[0][6]).toEqual({});
      },
    );

    it("independent drops the global bounds and reserves left room per column", () => {
      const deps = withMode("independent");
      const { updateTrellisConfig, getYAxisNameGap } = createTrellisHelpers(deps);
      updateTrellisConfig();
      const axis = deps.options.yAxis[0];
      expect(axis.max).toBeUndefined();
      expect(axis.min).toBeUndefined();
      expect(axis.axisLabel.show).toBe(true);
      expect(axis.axisLabel.hideOverlap).toBe(true);
      expect(vi.mocked(getTrellisGrid).mock.calls[0][6]).toEqual({
        left: getYAxisNameGap(),
        minPlotWidth: 60,
      });
    });

    it("independent fits a soft max to the cell's own data", () => {
      const above = withMode("independent");
      above.panelSchema.config.y_axis_max = 5;
      createTrellisHelpers(above).updateTrellisConfig();
      expect(above.options.yAxis[0].max).toBe(5);

      const below = withMode("independent");
      below.panelSchema.config.y_axis_max = 1;
      createTrellisHelpers(below).updateTrellisConfig();
      expect(below.options.yAxis[0].max).toBe(2);
    });

    it("independent h-bar reserves bottom room per row", () => {
      const deps = withMode("independent", true);
      createTrellisHelpers(deps).updateTrellisConfig();
      expect(vi.mocked(getTrellisGrid).mock.calls[0][6]).toEqual({ bottom: 20 });
      expect(deps.options.yAxis[0].axisLabel.show).toBe(true);
    });
  });

  describe("cells built from per-cell data", () => {
    const cells = [
      { left: "10%", top: "10%", width: "40%", height: "30%" },
      { left: "55%", top: "10%", width: "40%", height: "30%" },
      { left: "10%", top: "50%", width: "40%", height: "30%" },
    ];
    const withCells = (
      data: (number | null)[][],
      mode: unknown,
      isHorizontalChart = false,
      config: Record<string, unknown> = {},
      baseMin?: number,
      type = "bar",
    ) => {
      const values = data.flat();
      const deps = makeDeps({
        isHorizontalChart,
        getAxisDataFromKey: vi.fn((key: string) => (key === "y1" ? values : ["Jan", "Feb"])),
      });
      deps.panelSchema.type = type;
      Object.assign(deps.panelSchema.config, config);
      deps.panelSchema.config.trellis = { layout: "auto", y_axis_mode: mode };
      deps.options.yAxis.min = baseMin;
      deps.options.series = data.map((points, index) => ({ name: `s${index}`, data: points }));
      vi.mocked(getTrellisGrid).mockReturnValue({
        gridArray: cells.slice(0, data.length),
        gridNoOfCol: 2,
        panelHeight: 400,
      } as any);
      createTrellisHelpers(deps).updateTrellisConfig();
      return deps.options;
    };
    const bounds = (options: any) => options.yAxis.map((axis: any) => [axis.min, axis.max]);

    it("shared: every cell gets one rounded min when any value is negative", () => {
      const options = withCells(
        [
          [-50, 50],
          [0, 10_000_000],
        ],
        "shared",
      );
      expect(bounds(options)).toEqual([
        [-55, 11_000_000],
        [-55, 11_000_000],
      ]);
    });

    it("shared: min stays with ECharts when no value is negative, as before", () => {
      const options = withCells(
        [
          [5, 50],
          [0, 100],
        ],
        "shared",
      );
      expect(bounds(options)).toEqual([
        [undefined, 110],
        [undefined, 110],
      ]);
    });

    it("shared: a configured soft min already spans every cell and is kept", () => {
      // The base axis min is min(y_axis_min, data min), as contextBuilder sets it.
      const options = withCells(
        [
          [-50, 50],
          [5, 10],
        ],
        "shared",
        false,
        { y_axis_min: -10 },
        -50,
      );
      expect(options.yAxis.map((axis: any) => axis.min)).toEqual([-50, -50]);
    });

    it("shared: the max+10% bound is not labelled on vertical cells", () => {
      const options = withCells(
        [
          [1, 2],
          [3, 30],
        ],
        "shared",
      );
      expect(options.yAxis.map((axis: any) => axis.axisLabel.showMaxLabel)).toEqual([false, false]);
    });

    it("shared: a hard max or a percent stack's 100 replaces the bound and keeps its label", () => {
      const data = [
        [1, 2],
        [3, 30],
      ];
      const hardMax = withCells(data, "shared", false, { y_axis_hard_max: 20 });
      expect(hardMax.yAxis.map((axis: any) => axis.axisLabel.showMaxLabel)).toEqual([
        undefined,
        undefined,
      ]);
      const percent = withCells(
        data,
        "shared",
        false,
        { stack_mode: "percent" },
        undefined,
        "area-stacked",
      );
      expect(percent.yAxis.map((axis: any) => axis.axisLabel.showMaxLabel)).toEqual([
        undefined,
        undefined,
      ]);
      const logBelowZero = withCells(data, "shared", false, {
        y_axis_scale: "log",
        y_axis_hard_max: -5,
      });
      expect(logBelowZero.yAxis[0].axisLabel.showMaxLabel).toBe(false);
    });

    it("shared h-bar and independent cells keep their max label", () => {
      const hbar = withCells(
        [
          [1, 2],
          [3, 30],
        ],
        "shared",
        true,
      );
      expect(hbar.yAxis.map((axis: any) => axis.axisLabel.showMaxLabel)).toEqual([
        undefined,
        undefined,
      ]);
      const independent = withCells(
        [
          [1, 2],
          [3, 30],
        ],
        "independent",
      );
      expect(independent.yAxis[0].axisLabel.showMaxLabel).toBeUndefined();
    });

    it.each(["shared", "independent"])(
      "%s: a cell with no numbers shows No Data at its centre and keeps an unset min",
      (mode) => {
        const options = withCells(
          [
            [-5, 5],
            [null, null],
            [1, 2],
          ],
          mode,
        );
        const messages = options.title.filter((title: any) => title.text === "No Data");
        expect(messages).toEqual([
          expect.objectContaining({
            left: "75%",
            top: "25%",
            textAlign: "center",
            textVerticalAlign: "middle",
          }),
        ]);
        expect(options.yAxis[1].min).toBeUndefined();
      },
    );

    it.each([
      ["shared", { y_axis_min: 0 }],
      ["shared", { y_axis_hard_min: 0, y_axis_hard_max: 10 }],
      ["independent", { y_axis_min: 0, y_axis_max: 10 }],
    ])("%s with %o: an empty cell draws no value labels or gridlines", (mode, config) => {
      const options = withCells(
        [
          [-5, 5],
          [null, null],
          [1, 2],
        ],
        mode,
        false,
        config,
        -5,
      );
      expect(options.yAxis[1].axisLabel.show).toBe(false);
      expect(options.yAxis[1].splitLine).toEqual({ show: false });
      expect(options.yAxis[0].axisLabel.show).toBe(true);
      expect(options.yAxis[0].splitLine).toBeUndefined();
    });

    it.each([
      ["no bounds", {}, [1, 2], undefined, [0, 33]],
      ["a negative value", {}, [-5, 2], undefined, [-5.5, 33]],
      ["a soft min", { y_axis_min: 0 }, [1, 2], 0, [0, 33]],
    ] as const)(
      "shared with %s: an empty label-column cell keeps the row's labels on the row's scale",
      (_name, config, first, baseMin, scale) => {
        const options = withCells(
          [[...first], [3, 30], [null, null]],
          "shared",
          false,
          { ...config },
          baseMin,
        );
        expect(options.yAxis[2].axisLabel.show).toBe(true);
        expect(options.yAxis[2].splitLine).toEqual({ show: false });
        expect([options.yAxis[2].min, options.yAxis[2].max]).toEqual(scale);
        expect(options.yAxis[0].max).toBe(scale[1]);
      },
    );

    it("shared log scale: an empty label-column cell gets no zero floor", () => {
      const options = withCells(
        [
          [1, 2],
          [3, 30],
          [null, null],
        ],
        "shared",
        false,
        {
          y_axis_scale: "log",
        },
      );
      expect(options.yAxis[2].min).toBeUndefined();
    });

    it.each([
      ["  Nothing to show  ", "Nothing to show"],
      ["   ", "No Data"],
    ])("the panel's empty text %j reads %j in an empty cell", (noDataText, message) => {
      const options = withCells(
        [
          [1, 2],
          [null, null],
        ],
        "shared",
        false,
        {
          no_data_text: noDataText,
        },
      );
      expect(options.title.map((title: any) => title.text)).toEqual(["s0", "s1", message]);
    });

    it("cells that all have numbers get no message", () => {
      const options = withCells([[1], [2]], "shared");
      expect(options.title.map((title: any) => title.text)).toEqual(["s0", "s1"]);
    });
  });
});
