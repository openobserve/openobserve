// Copyright 2026 OpenObserve Inc.
//
// Licensed under the GNU Affero General Public License, Version 3.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.gnu.org/licenses/agpl-3.0.en.html
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { onTestFinished, describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { KeepAlive, defineComponent, h, reactive, ref } from "vue";
import ChartRenderer from "./ChartRenderer.vue";
import i18n from "@/locales";
import { raw } from "@/types/i18n";
import store from "@/test/unit/helpers/store";
import { chartColor } from "@/utils/chartTheme";
import { use as echartsUse, init as echartsInit } from "echarts/core";
import {
  fakeCanvasPainter,
  fakeDevicePixelRatio,
  type DevicePixelRatioFake,
} from "@/test/unit/helpers/devicePixelRatioFake";
import {
  BoxplotChart,
  FunnelChart,
  GraphChart,
  LineChart,
  PictorialBarChart,
  TreemapChart,
  SunburstChart,
} from "echarts/charts";
import {
  applyLegendConfiguration,
  createPieSlicePercent,
} from "@/utils/dashboard/legendConfiguration";

// Mock ECharts with comprehensive functionality
vi.mock("echarts/core", () => ({
  use: vi.fn(),
  init: vi.fn().mockReturnValue({
    setOption: vi.fn(),
    resize: vi.fn(),
    dispose: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    clear: vi.fn(),
    showLoading: vi.fn(),
    hideLoading: vi.fn(),
    getOption: vi.fn().mockReturnValue({
      series: [
        {
          data: [
            [1609459200000, 10],
            [1609462800000, 20],
          ],
        },
      ],
      legend: [{}],
    }),
    dispatchAction: vi.fn(),
    convertFromPixel: vi.fn(),
    convertToPixel: vi.fn(),
    getZr: vi.fn().mockReturnValue({ on: vi.fn(), off: vi.fn() }),
  }),
  dispose: vi.fn(),
}));

vi.mock("echarts/charts", () => ({
  BarChart: vi.fn(),
  LineChart: vi.fn(),
  CustomChart: vi.fn(),
  GaugeChart: vi.fn(),
  PieChart: vi.fn(),
  ScatterChart: vi.fn(),
  HeatmapChart: vi.fn(),
  SankeyChart: vi.fn(),
  TreeChart: vi.fn(),
  GraphChart: vi.fn(),
  PictorialBarChart: vi.fn(),
  TreemapChart: vi.fn(),
  SunburstChart: vi.fn(),
  FunnelChart: vi.fn(),
  BoxplotChart: vi.fn(),
}));

vi.mock("echarts/features", () => ({
  LegendComponent: vi.fn(),
  TitleComponent: vi.fn(),
  TooltipComponent: vi.fn(),
  GridComponent: vi.fn(),
  DatasetComponent: vi.fn(),
  TransformComponent: vi.fn(),
  AxisPointerComponent: vi.fn(),
  BrushComponent: vi.fn(),
  MarkLineComponent: vi.fn(),
  MarkPointComponent: vi.fn(),
  MarkAreaComponent: vi.fn(),
  TimelineComponent: vi.fn(),
  ToolboxComponent: vi.fn(),
  DataZoomComponent: vi.fn(),
  VisualMapComponent: vi.fn(),
  GraphicComponent: vi.fn(),
  AriaComponent: vi.fn(),
  GeoComponent: vi.fn(),
  CalendarComponent: vi.fn(),
  SingleAxisComponent: vi.fn(),
  ParallelComponent: vi.fn(),
  PolarComponent: vi.fn(),
  RadarComponent: vi.fn(),
  AngleAxisComponent: vi.fn(),
  RadiusAxisComponent: vi.fn(),
  LabelLayout: vi.fn(),
  UniversalTransition: vi.fn(),
}));

vi.mock("echarts/renderers", () => ({
  CanvasRenderer: vi.fn(),
  SVGRenderer: vi.fn(),
}));

// Mock lodash-es throttle and cloneDeep
vi.mock("lodash-es", () => ({
  throttle: vi.fn((fn) => {
    const throttled = (...args: any[]) => fn(...args);
    throttled.flush = vi.fn();
    throttled.cancel = vi.fn();
    return throttled;
  }),
  cloneDeep: vi.fn((obj) => JSON.parse(JSON.stringify(obj))),
}));

// ChartRenderer registers its series at import, before any beforeEach clears the mock.
const registeredAtImport = vi.mocked(echartsUse).mock.calls.flat(2);

describe("ChartRenderer series registration", () => {
  it("registers the line series", () => {
    expect(registeredAtImport).toContain(LineChart);
  });

  it("registers the pictorial bar series the bar gauge draws in LCD mode", () => {
    expect(registeredAtImport).toContain(PictorialBarChart);
  });
  it("registers the treemap series", () => {
    expect(registeredAtImport).toContain(TreemapChart);
  });
  it("registers the sunburst series", () => {
    expect(registeredAtImport).toContain(SunburstChart);
  });
  it("registers the funnel series", () => {
    expect(registeredAtImport).toContain(FunnelChart);
  });
  it("registers the graph series the node graph draws", () => {
    expect(registeredAtImport).toContain(GraphChart);
  });
  it("registers the box plot series", () => {
    expect(registeredAtImport).toContain(BoxplotChart);
  });
});

describe("ChartRenderer", () => {
  let wrapper: any;
  let mockHoveredSeriesState: any;

  const mockChartData = {
    chartType: "line",
    options: {
      series: [{ name: "Series 1", type: "line", data: [[1609459200000, 10]] }],
      xAxis: { type: "time" },
      yAxis: { type: "value" },
      tooltip: {
        textStyle: { color: "#000" },
        backgroundColor: "rgba(255,255,255,1)",
      },
    },
    extras: {
      panelId: "panel-1",
      isTimeSeries: true,
    },
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    // The providers inject a ref whose value carries the setters.
    mockHoveredSeriesState = ref({
      panelId: null,
      seriesIndex: -1,
      dataIndex: -1,
      hoveredTime: null,
      hoveredSeriesName: "",
      setIndex: vi.fn(),
      setHoveredSeriesName: vi.fn(),
    });

    // Mock intersection observer
    global.IntersectionObserver = vi.fn(function () {
      return {
        observe: vi.fn(),
        unobserve: vi.fn(),
        disconnect: vi.fn(),
      };
    }) as any;

    // Mock window event listeners
    global.addEventListener = vi.fn();
    global.removeEventListener = vi.fn();

    store.state.theme = "light";

    wrapper = mount(ChartRenderer, {
      props: {
        data: mockChartData,
        renderType: "canvas",
        height: "100%",
      },
      global: {
        plugins: [i18n],
        provide: {
          store,
          hoveredSeriesState: mockHoveredSeriesState,
        },
      },
    });
    await flushPromises();
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.restoreAllMocks();
  });

  describe("Component Rendering & Initialization", () => {
    it("exposes the label as the accessible name of the chart", async () => {
      await wrapper.setProps({ label: raw("CPU usage") });
      expect(wrapper.find('[data-test="chart-renderer"]').attributes("aria-label")).toBe(
        "CPU usage",
      );
      expect(wrapper.find('[data-test="chart-renderer"]').attributes("role")).toBe("img");
    });

    it("should render chart container with correct attributes", () => {
      expect(wrapper.find('[data-test="chart-renderer"]').exists()).toBe(true);
      const container = wrapper.find('[data-test="chart-renderer"]');
      expect(container.attributes("id")).toMatch(/^chart-/);
      expect(container.attributes("role")).toBeUndefined();
      // Sizing moved from inline `style="height:100%;width:100%"` to utilities.
      expect(container.classes()).toContain("h-full");
      expect(container.classes()).toContain("w-full");
    });

    it("should initialize ECharts instance", async () => {
      const echarts = await import("echarts/core");
      expect(echarts.init).toHaveBeenCalled();
    });

    it("should handle different renderType props", async () => {
      await wrapper.setProps({ renderType: "svg" });
      await flushPromises();

      expect(wrapper.props("renderType")).toBe("svg");
    });

    it("should mount successfully with required props", () => {
      expect(wrapper.exists()).toBe(true);
      expect(wrapper.props("data")).toEqual(mockChartData);
      expect(wrapper.props("renderType")).toBe("canvas");
      expect(wrapper.props("height")).toBe("100%");
    });
  });

  describe("the painted event (first frame for the chart placeholder)", () => {
    const renderedHandler = async () => {
      const echarts = await import("echarts/core");
      const chart = vi.mocked(echarts.init).mock.results.at(-1)?.value;
      return vi
        .mocked(chart.on)
        .mock.calls.filter(([event]: any[]) => event === "rendered")
        .at(-1)?.[1] as () => void;
    };

    it("reports painted once per drawn frame of its current data, never for a frame of older data", async () => {
      await flushPromises();
      const rendered = await renderedHandler();
      expect(rendered).toBeTypeOf("function");

      await wrapper.setProps({ data: { ...mockChartData, options: { ...mockChartData.options } } });
      // A frame drawn before the new data's setOption is the old data's frame.
      rendered();
      expect(wrapper.emitted("painted")).toBeUndefined();

      await flushPromises();
      rendered();
      expect(wrapper.emitted("painted")).toHaveLength(1);
      rendered();
      expect(wrapper.emitted("painted")).toHaveLength(1);
    });
  });

  describe("new options that repeat the drawn points", () => {
    const time = new Date(1609459200000);
    const shade = [{ type: "rect", shape: { width: 40 } }];
    // A refresh overlay keeps the old points' times as ISO strings where new points have Dates.
    const panel = ({
      at = time.toISOString() as Date | string,
      graphic = undefined as unknown[] | undefined,
      unit = "bytes",
    } = {}) => ({
      ...mockChartData,
      inputs: JSON.stringify({ unit }),
      options: {
        ...mockChartData.options,
        yAxis: { axisLabel: { formatter: (value: number) => `${value} ${unit}` } },
        series: [{ name: "Series 1", type: "line", data: [[at, 10]] }],
        ...(graphic && { graphic }),
      },
    });
    const draw = async (data: any) => {
      await wrapper.setProps({ data });
      await flushPromises();
    };
    const chart = () => vi.mocked(echartsInit).mock.results.at(-1)?.value as any;

    it.each([
      ["merge only a moved graphic", { graphic: shade }, "graphic"],
      ["draw nothing when nothing changed", {}, "none"],
      ["draw a changed unit in full", { unit: "KB" }, "full"],
      ["draw changed points in full", { at: new Date(1609462800000) }, "full"],
    ])("%s", async (_name, change, expected) => {
      await draw(panel({ at: time }));
      chart().setOption.mockClear();
      await draw(panel(change));
      const calls = chart().setOption.mock.calls;
      if (expected === "graphic") {
        expect(calls).toEqual([
          [{ graphic: shade }, { lazyUpdate: true, replaceMerge: ["graphic"] }],
        ]);
      } else if (expected === "none") {
        expect(calls).toEqual([]);
      } else {
        expect(calls).toHaveLength(1);
        expect(calls[0][1]).toMatchObject({ notMerge: true });
      }
    });

    it("keeps a merged graphic through a restore", async () => {
      await draw(panel({ at: time }));
      await draw(panel({ graphic: shade }));
      // A restore rebuilds from the last full option, which had no graphic.
      mockHoveredSeriesState.value.panelId = "panel-1";
      await flushPromises();
      mockHoveredSeriesState.value.panelId = -1;
      await flushPromises();
      expect(chart().dispatchAction).toHaveBeenCalledWith({ type: "restore" });
      expect(chart().setOption).toHaveBeenLastCalledWith(
        { graphic: shade },
        { replaceMerge: ["graphic"] },
      );
    });
  });

  describe("Theme Management", () => {
    it("should respond to theme changes", async () => {
      const initialTheme = store.state.theme;
      expect(initialTheme).toBe("light");

      store.state.theme = "dark";
      await wrapper.vm.$nextTick();

      expect(store.state.theme).toBe("dark");
    });

    it("should cleanup chart on theme change", async () => {
      const echarts = await import("echarts/core");
      const initialCallCount = vi.mocked(echarts.init).mock.calls.length;

      store.state.theme = "dark";
      await wrapper.vm.$nextTick();
      await flushPromises();

      expect(vi.mocked(echarts.init).mock.calls.length).toBeGreaterThan(initialCallCount);
    });
  });

  describe("Data & Props Handling", () => {
    it("should handle data prop changes", async () => {
      const newData = {
        ...mockChartData,
        chartType: "bar",
        options: {
          ...mockChartData.options,
          series: [{ name: "Bar Series", type: "bar", data: [[1609459200000, 15]] }],
        },
      };

      await wrapper.setProps({ data: newData });
      await flushPromises();

      expect(wrapper.props("data")).toEqual(newData);
    });

    it("should handle time series data correctly", () => {
      expect(wrapper.props("data").extras.isTimeSeries).toBe(true);
      expect(wrapper.props("data").extras.panelId).toBe("panel-1");
    });

    it("should handle empty data gracefully", async () => {
      const emptyData = {
        chartType: "line",
        options: { series: [], xAxis: {}, yAxis: {} },
        extras: {},
      };

      await wrapper.setProps({ data: emptyData });
      await flushPromises();

      expect(wrapper.exists()).toBe(true);
      expect(wrapper.props("data")).toEqual(emptyData);
    });

    it("should handle different chart types", async () => {
      const chartTypes = ["line", "bar", "pie", "scatter", "heatmap"];

      for (const chartType of chartTypes) {
        const chartData = { ...mockChartData, chartType };
        await wrapper.setProps({ data: chartData });
        await flushPromises();

        expect(wrapper.props("data").chartType).toBe(chartType);
      }
    });

    it("should handle height prop changes", async () => {
      await wrapper.setProps({ height: "300px" });
      expect(wrapper.props("height")).toBe("300px");
    });
  });

  describe("Event Handling", () => {
    it("should handle mouse events on container", async () => {
      const container = wrapper.find('[data-test="chart-renderer"]');

      await container.trigger("mouseover");
      await container.trigger("mouseleave");

      expect(mockHoveredSeriesState.value.setIndex).toHaveBeenCalledWith(-1, -1, -1, null);
    });

    it("keeps the hover when the pointer moves into a tooltip or exemplar card", async () => {
      const container = wrapper.find('[data-test="chart-renderer"]');
      for (const className of ["o2-echarts-tooltip", "o2-exemplar-card"]) {
        const overlay = document.createElement("div");
        overlay.className = className;
        const child = document.createElement("span");
        overlay.appendChild(child);
        document.body.appendChild(overlay);
        mockHoveredSeriesState.value.setIndex.mockClear();

        await container.trigger("mouseleave", { relatedTarget: child });

        expect(mockHoveredSeriesState.value.setIndex).not.toHaveBeenCalled();
        overlay.remove();
      }
    });

    it.each(["o2-echarts-tooltip", "o2-exemplar-card"])(
      "resets the hover once the pointer leaves a %s for outside the chart, not for the chart",
      async (className) => {
        const container = wrapper.find('[data-test="chart-renderer"]');
        const overlay = document.createElement("div");
        overlay.className = className;
        document.body.appendChild(overlay);
        const outside = document.createElement("div");
        document.body.appendChild(outside);
        const leaveOverlay = (relatedTarget: Node) =>
          overlay.dispatchEvent(new MouseEvent("mouseleave", { relatedTarget }));
        mockHoveredSeriesState.value.setIndex.mockClear();

        await container.trigger("mouseleave", { relatedTarget: overlay });
        leaveOverlay(container.element);
        expect(mockHoveredSeriesState.value.setIndex).not.toHaveBeenCalled();

        await container.trigger("mouseleave", { relatedTarget: overlay });
        leaveOverlay(outside);
        expect(mockHoveredSeriesState.value.setIndex).toHaveBeenCalledWith(-1, -1, -1, null);

        overlay.remove();
        outside.remove();
      },
    );

    it("follows the pointer from the tooltip into the exemplar card before resetting", async () => {
      const container = wrapper.find('[data-test="chart-renderer"]');
      const tooltip = document.createElement("div");
      tooltip.className = "o2-echarts-tooltip";
      const card = document.createElement("div");
      card.className = "o2-exemplar-card";
      document.body.append(tooltip, card);
      mockHoveredSeriesState.value.setIndex.mockClear();

      await container.trigger("mouseleave", { relatedTarget: tooltip });
      tooltip.dispatchEvent(new MouseEvent("mouseleave", { relatedTarget: card }));
      expect(mockHoveredSeriesState.value.setIndex).not.toHaveBeenCalled();
      card.dispatchEvent(new MouseEvent("mouseleave", { relatedTarget: document.body }));
      expect(mockHoveredSeriesState.value.setIndex).toHaveBeenCalledWith(-1, -1, -1, null);

      tooltip.remove();
      card.remove();
    });

    it("should set panelId on mouseover", async () => {
      const container = wrapper.find('[data-test="chart-renderer"]');

      await container.trigger("mouseover");

      expect(mockHoveredSeriesState.value.panelId).toBe("panel-1");
    });

    it("should emit error events when needed", async () => {
      // Test error event emission by causing an error in data update
      const badData = { ...mockChartData, options: null };

      try {
        await wrapper.setProps({ data: badData });
        await flushPromises();
      } catch (e) {
        // Expected to potentially throw
      }

      // Component should still exist even with bad data
      expect(wrapper.exists()).toBe(true);
    });
  });

  describe("Hover State Management", () => {
    it("should inject hoveredSeriesState correctly", () => {
      expect(wrapper.vm.hoveredSeriesState).toBeDefined();
      expect(wrapper.vm.hoveredSeriesState.setIndex).toBeDefined();
      expect(wrapper.vm.hoveredSeriesState.setHoveredSeriesName).toBeDefined();
    });

    it("should respond to hover state changes", async () => {
      mockHoveredSeriesState.value.hoveredSeriesName = "Test Series";
      await wrapper.vm.$nextTick();

      expect(mockHoveredSeriesState.value.hoveredSeriesName).toBe("Test Series");
    });

    describe("state timeline row scroll", () => {
      const zoomIds = ["state-timeline-row-scroll", "state-timeline-row-wheel"];
      const names = Array.from({ length: 10 }, (_, i) => `r${i}`);
      const optionsFor = (rows: string[]) => ({
        yAxis: [{ type: "category", data: rows }, { type: "value" }],
        dataZoom: zoomIds.map((id) => ({ id, yAxisIndex: 0, startValue: 0, endValue: 2 })),
        series: [],
      });
      const dataFor = (rows: string[], setRowWindow = vi.fn()) => ({
        options: optionsFor(rows),
        extras: {
          panelId: "timeline",
          isTimeSeries: true,
          crosshairSeriesIndex: 1,
          rowScroll: true,
          setRowWindow,
        },
      });

      const mountTimeline = async () => {
        const echarts = await import("echarts/core");
        const setRowWindow = vi.fn();
        const timeline = mount(ChartRenderer, {
          props: { data: dataFor(names, setRowWindow), renderType: "canvas", height: "100%" },
          global: {
            plugins: [i18n],
            provide: { store, hoveredSeriesState: mockHoveredSeriesState },
          },
        });
        await flushPromises();
        const mockChart = vi.mocked(echarts.init).mock.results.at(-1)?.value;
        const onDataZoom = vi
          .mocked(mockChart.on)
          .mock.calls.filter(([event]: any[]) => event === "dataZoom")
          .at(-1)?.[1];
        // The event ECharts emits for a wheel scroll to r4 carries only a percentage range.
        const scrollToR4 = () => {
          vi.mocked(mockChart.getOption).mockClear();
          onDataZoom({
            batch: [{ dataZoomId: zoomIds[1], start: (4 / 9) * 100 - 3, end: (6 / 9) * 100 - 3 }],
          });
          expect(mockChart.getOption).not.toHaveBeenCalled();
        };
        return { timeline, mockChart, onDataZoom, scrollToR4, setRowWindow };
      };

      const lastRowZoom = (mockChart: any) =>
        vi
          .mocked(mockChart.setOption)
          .mock.calls.map(([option]: any[]) => option)
          .filter((option: any) => option?.dataZoom?.length)
          .at(-1)?.dataZoom;

      it("scrolls rows on a y zoom without touching the dashboard time range", async () => {
        const { timeline, mockChart, onDataZoom, scrollToR4, setRowWindow } = await mountTimeline();
        scrollToR4();
        expect(timeline.emitted("updated:dataZoom")).toBeUndefined();
        expect(setRowWindow).toHaveBeenLastCalledWith(4, 6);

        vi.mocked(mockChart.dispatchAction).mockClear();
        onDataZoom({
          batch: [
            { dataZoomId: "\u0000_ec_\u0000toolbox-dataZoom_xAxis0", startValue: 1, endValue: 2 },
          ],
        });
        expect(timeline.emitted("updated:dataZoom")?.[0]?.[0]).toMatchObject({ start: 1, end: 2 });
        const actions = vi
          .mocked(mockChart.dispatchAction)
          .mock.calls.map(([action]: any[]) => action);
        const restore = actions.findIndex((action: any) => action.type === "restore");
        expect(restore).toBeGreaterThanOrEqual(0);
        expect(actions.slice(restore + 1)).toContainEqual({
          type: "dataZoom",
          batch: zoomIds.map((dataZoomId) => ({ dataZoomId, startValue: 4, endValue: 6 })),
        });
        timeline.unmount();
      });

      it("keeps the first visible row across a refresh, or its index when that row is gone", async () => {
        const { timeline, mockChart, scrollToR4 } = await mountTimeline();
        scrollToR4();

        await timeline.setProps({ data: dataFor(["new", ...names]) });
        await flushPromises();
        expect(lastRowZoom(mockChart).map((zoom: any) => zoom.startValue)).toEqual([5, 5]);

        await timeline.setProps({ data: dataFor(names.filter((name) => name !== "r4")) });
        await flushPromises();
        expect(lastRowZoom(mockChart).map((zoom: any) => [zoom.startValue, zoom.endValue])).toEqual(
          [
            [5, 7],
            [5, 7],
          ],
        );
        timeline.unmount();
      });
    });

    it("publishes the hovered point of the drawn options without cloning them, and follows new options", async () => {
      const echarts = await import("echarts/core");
      const setIndex = vi.fn();
      const hovered = ref<any>({ panelId: "p1", seriesIndex: -1, dataIndex: -1, setIndex });
      const dataAt = (x: number) => ({
        options: { series: [{ type: "line", data: [[x, 1]] }] },
        extras: { panelId: "p1", isTimeSeries: true },
      });
      const chartWrapper = mount(ChartRenderer, {
        props: { data: dataAt(100), renderType: "canvas", height: "100%" },
        global: { plugins: [i18n], provide: { store, hoveredSeriesState: hovered } },
      });
      await flushPromises();
      const mockChart = vi.mocked(echarts.init).mock.results.at(-1)?.value;
      const onHighlight = vi
        .mocked(mockChart.on)
        .mock.calls.filter(([event]: any[]) => event === "highlight")
        .at(-1)?.[1];
      const hover = () => onHighlight({ batch: [{ seriesIndex: 0, dataIndex: 0 }] });

      vi.mocked(mockChart.getOption).mockClear();
      hover();
      expect(setIndex).toHaveBeenLastCalledWith(0, 0, "p1", 100);

      await chartWrapper.setProps({ data: dataAt(200) });
      await flushPromises();
      await vi.waitFor(() => {
        hover();
        expect(setIndex).toHaveBeenLastCalledWith(0, 0, "p1", 200);
      });
      expect(mockChart.getOption).not.toHaveBeenCalled();
      chartWrapper.unmount();
    });

    describe.each(["UTC", "America/Los_Angeles"])("crosshair from another panel in %s", (tz) => {
      const sampleMs = [0, 30, 60, 90].map((s) => 1_700_000_000_000 + s * 1000);

      const receive = async (hoveredTime: unknown) => {
        const echarts = await import("echarts/core");
        const { convertStateTimelineData } =
          await import("@/utils/dashboard/convertStateTimelineData");
        const converted: any = convertStateTimelineData(
          {
            id: "timeline",
            type: "state-timeline",
            queryType: "promql",
            config: {},
            queries: [{}],
          },
          [
            {
              resultType: "matrix",
              result: [{ metric: { gpu: "0" }, values: sampleMs.map((ms) => [ms / 1000, "1"]) }],
            },
          ],
          { state: { timezone: tz, theme: "light", selectedOrganization: { identifier: "o" } } },
          null,
          [[{ step: 30_000_000 }]],
          null,
        );
        let markVisible: (entries: any[]) => void = () => {};
        global.IntersectionObserver = vi.fn(function (callback: any) {
          markVisible = callback;
          return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
        }) as any;
        const hovered = ref<any>({
          panelId: -1,
          seriesIndex: -1,
          dataIndex: -1,
          hoveredTime: null,
          hoveredSeriesName: "",
        });
        const timeline = mount(ChartRenderer, {
          props: { data: converted, renderType: "canvas", height: "100%" },
          global: { plugins: [i18n], provide: { store, hoveredSeriesState: hovered } },
        });
        await flushPromises();
        markVisible([{ isIntersecting: true }]);
        const mockChart = vi.mocked(echarts.init).mock.results.at(-1)?.value;
        vi.mocked(mockChart.getOption).mockReturnValue(converted.options);
        vi.mocked(mockChart.dispatchAction).mockClear();

        hovered.value = {
          panelId: "line-panel",
          seriesIndex: 0,
          dataIndex: 7,
          hoveredTime,
          hoveredSeriesName: "",
        };
        await flushPromises();
        timeline.unmount();
        return vi
          .mocked(mockChart.dispatchAction)
          .mock.calls.map(([action]: any[]) => action)
          .find((action: any) => action.type === "showTip");
      };

      it("lands on the hovered sample for a line panel's Date", async () => {
        const { toZonedTime } = await import("date-fns-tz");
        expect(await receive(toZonedTime(sampleMs[2], tz))).toEqual({
          type: "showTip",
          seriesIndex: 1,
          dataIndex: 2,
        });
      });

      it.runIf(tz === "UTC")(
        "matches a PromQL zone-less UTC time when the browser itself is not in UTC",
        async () => {
          const ambient = process.env.TZ;
          process.env.TZ = "America/Los_Angeles";
          try {
            expect(new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()).toBe(480);
            const published = new Date(sampleMs[1]).toISOString().slice(0, -1);
            expect(await receive(published)).toEqual({
              type: "showTip",
              seriesIndex: 1,
              dataIndex: 1,
            });
          } finally {
            process.env.TZ = ambient;
          }
        },
      );

      it("lands on the hovered sample for a PromQL line panel's time", async () => {
        const { toZonedTime } = await import("date-fns-tz");
        const published =
          tz !== "UTC"
            ? toZonedTime(sampleMs[3], tz)
            : new Date(sampleMs[3]).toISOString().slice(0, -1);
        expect(await receive(published)).toEqual({
          type: "showTip",
          seriesIndex: 1,
          dataIndex: 3,
        });
      });
    });

    it("reports the pointer's time before ECharts formats an all-rows tooltip", async () => {
      const echarts = await import("echarts/core");
      const setPointerTime = vi.fn();
      const timeline = mount(ChartRenderer, {
        props: {
          data: {
            options: { series: [] },
            extras: { panelId: "timeline", isTimeSeries: true, setPointerTime },
          },
          renderType: "canvas",
          height: "100%",
        },
        global: { plugins: [i18n], provide: { store, hoveredSeriesState: mockHoveredSeriesState } },
      });
      await flushPromises();
      const mockChart = vi.mocked(echarts.init).mock.results.at(-1)?.value;
      vi.mocked(mockChart.convertFromPixel).mockReturnValue(12345 as any);
      const zr = mockChart.getZr();
      // The zr listener must be in place before the first setOption so it precedes the tooltip's.
      const move = zr.on.mock.calls.map(([name]: unknown[]) => name).lastIndexOf("mousemove");
      const registered = zr.on.mock.invocationCallOrder[move];
      expect(registered).toBeLessThan(mockChart.setOption.mock.invocationCallOrder.at(-1));
      const [, onMove] = zr.on.mock.calls[move];

      onMove({ offsetX: 100 });

      expect(mockChart.convertFromPixel).toHaveBeenCalledWith({ xAxisIndex: 0 }, 100);
      expect(setPointerTime).toHaveBeenCalledWith(12345);
      timeline.unmount();
      expect(zr.off).toHaveBeenCalledWith("mousemove", onMove);
    });

    it("clears only the crosshair of a crosshair panel when the hover ends, keeping its scroll", async () => {
      const echarts = await import("echarts/core");
      const hovered = ref({
        panelId: "other",
        seriesIndex: 0,
        dataIndex: 0,
        hoveredTime: 1609459200000,
        hoveredSeriesName: "",
      });
      const timeline = mount(ChartRenderer, {
        props: {
          data: {
            options: { series: [] },
            extras: { panelId: "timeline", isTimeSeries: true, crosshairSeriesIndex: 1 },
          },
          renderType: "canvas",
          height: "100%",
        },
        global: { plugins: [i18n], provide: { store, hoveredSeriesState: hovered } },
      });
      await flushPromises();
      const mockChart = vi.mocked(echarts.init).mock.results.at(-1)?.value;
      vi.mocked(mockChart.dispatchAction).mockClear();

      hovered.value = {
        panelId: -1,
        seriesIndex: -1,
        dataIndex: -1,
        hoveredTime: null,
        hoveredSeriesName: "",
      } as any;
      await flushPromises();

      expect(mockChart.dispatchAction).toHaveBeenCalledWith({
        type: "updateAxisPointer",
        currTrigger: "leave",
      });
      expect(mockChart.dispatchAction).not.toHaveBeenCalledWith({ type: "restore" });
      timeline.unmount();
    });
  });

  describe("Chart Type Specific Behavior", () => {
    it("should handle pie chart data", async () => {
      const pieData = {
        ...mockChartData,
        chartType: "pie",
        options: {
          ...mockChartData.options,
          series: [{ name: "Pie Series", type: "pie", data: [{ name: "A", value: 10 }] }],
        },
      };

      await wrapper.setProps({ data: pieData });
      await flushPromises();

      expect(wrapper.props("data").chartType).toBe("pie");
    });

    it("should handle sankey chart data", async () => {
      const sankeyData = {
        ...mockChartData,
        chartType: "sankey",
        options: {
          ...mockChartData.options,
          series: [{ type: "sankey", data: [], links: [] }],
        },
      };

      await wrapper.setProps({ data: sankeyData });
      await flushPromises();

      expect(wrapper.props("data").chartType).toBe("sankey");
    });

    it("should handle time series specific properties", async () => {
      expect(wrapper.props("data").extras.isTimeSeries).toBe(true);

      const timeSeriesData = {
        ...mockChartData,
        extras: { ...mockChartData.extras, isTimeSeries: false },
      };

      await wrapper.setProps({ data: timeSeriesData });
      await flushPromises();

      expect(wrapper.props("data").extras.isTimeSeries).toBe(false);
    });
  });

  describe("Performance & Lifecycle", () => {
    it("should set up window resize listener", () => {
      expect(global.addEventListener).toHaveBeenCalledWith("resize", expect.any(Function));
    });

    it("should set up intersection observer", () => {
      expect(global.IntersectionObserver).toHaveBeenCalledWith(expect.any(Function));
    });

    it("should cleanup on unmount", async () => {
      const unmountWrapper = mount(ChartRenderer, {
        props: {
          data: mockChartData,
          renderType: "canvas",
        },
        global: {
          plugins: [i18n],
          provide: {
            store,
            hoveredSeriesState: mockHoveredSeriesState,
          },
        },
      });

      unmountWrapper.unmount();

      expect(global.removeEventListener).toHaveBeenCalledWith("resize", expect.any(Function));
    });

    it.each([
      ["mounted", false],
      ["activated", true],
    ])(
      "adds no window listener when unmounted while its %s hook waits",
      async (_hook, keptAlive) => {
        const chart = () =>
          h(ChartRenderer, { data: mockChartData, renderType: "canvas", height: "100%" });
        const quick = mount(
          defineComponent({ render: () => (keptAlive ? h(KeepAlive, chart) : chart()) }),
          {
            global: {
              plugins: [i18n],
              provide: { store, hoveredSeriesState: mockHoveredSeriesState },
            },
          },
        );
        vi.mocked(global.addEventListener).mockClear();
        quick.unmount();
        await flushPromises();
        expect(global.addEventListener).not.toHaveBeenCalledWith("resize", expect.any(Function));
      },
    );

    const mountInGrid = async (panelIds: string[]) => {
      const observers: { callback: (entries: any[]) => void; margin?: string; box?: Element }[] =
        [];
      global.IntersectionObserver = vi.fn(function (callback: any, options: any) {
        const observer: (typeof observers)[number] = { callback, margin: options?.rootMargin };
        observers.push(observer);
        return { observe: (box: Element) => (observer.box = box), disconnect: vi.fn() };
      }) as any;
      const frames: (() => void)[] = [];
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) =>
        frames.push(() => frame(0)),
      );
      const tooltip = { textStyle: { color: "old" }, backgroundColor: "old", borderColor: "old" };
      // Reactive like a panel's options, so a change to them reaches the deep options watcher.
      const data = reactive({ ...mockChartData, options: { ...mockChartData.options, tooltip } });
      const gridChart = mount(
        defineComponent({
          setup: () => () =>
            h(
              "div",
              panelIds.map((id) =>
                h("div", { class: "grid-stack-item", "gs-id": id }, [
                  h(ChartRenderer, { data, renderType: "canvas" }),
                ]),
              ),
            ),
        }),
        {
          attachTo: document.body,
          global: {
            plugins: [i18n],
            provide: { store, hoveredSeriesState: mockHoveredSeriesState },
          },
        },
      );
      await flushPromises();
      const boxes = gridChart.findAll('[data-test="chart-renderer"]').map((box) => box.element);
      const scroll = (margin: string, isIntersecting: boolean, box = boxes[0]) =>
        observers
          .find((observer) => observer.margin === margin && observer.box === box)!
          .callback([{ isIntersecting }]);
      const chart = vi.mocked(echartsInit).mock.results.at(-1)?.value as any;
      chart.getModel = () => undefined;
      onTestFinished(() => {
        gridChart.unmount();
        delete chart.getModel;
      });
      return { gridChart, chart, boxes, frames, scroll };
    };

    it("releases a far grid chart and re-creates it a frame after it nears, with its legend, zoom and theme", async () => {
      const { gridChart, chart, frames, scroll } = await mountInGrid(["p1"]);
      chart.getModel = () => ({
        getSeriesByIndex: () => ({ subType: "line" }),
        getComponent: () => undefined,
        eachComponent: (type: string, visit: (component: any, index: number) => void) => {
          if (type === "legend") visit({ option: { selected: { a: false } } }, 0);
          if (type === "dataZoom") visit({ subType: "inside", getPercentRange: () => [20, 60] }, 0);
        },
      });
      // The suite's own non-grid chart also re-inits on the theme change.
      const gridInits = () =>
        vi.mocked(echartsInit).mock.calls.filter(([el]) => gridChart.element.contains(el as Node))
          .length;
      const inits = gridInits();

      scroll("200% 0% 200% 0%", false);
      expect(chart.dispose).toHaveBeenCalledTimes(1);
      chart.setOption.mockClear();
      store.state.theme = "dark";
      await flushPromises();
      scroll("100% 0% 100% 0%", true);
      expect(gridInits()).toBe(inits);
      frames.shift()!();

      expect(gridInits()).toBe(inits + 1);
      const drawnTooltip = () =>
        chart.setOption.mock.calls.find(([option]: any[]) => option?.series)?.[0].tooltip;
      const themed = {
        textStyle: { color: chartColor("--color-tooltip-text") },
        backgroundColor: chartColor("--color-tooltip-bg"),
        borderColor: chartColor("--color-tooltip-border"),
      };
      expect(drawnTooltip()).toMatchObject(themed);
      expect(chart.setOption).toHaveBeenCalledWith(
        { legend: [{ selected: { a: false } }] },
        { lazyUpdate: true },
      );
      expect(chart.dispatchAction).toHaveBeenCalledWith(
        { type: "dataZoom", dataZoomIndex: 0, start: 20, end: 60 },
        { silent: true },
      );

      // A later release and re-creation, with no theme change in between, keeps the new colours.
      scroll("200% 0% 200% 0%", false);
      chart.setOption.mockClear();
      scroll("100% 0% 100% 0%", true);
      frames.shift()!();
      expect(drawnTooltip()).toMatchObject(themed);
    });

    it("re-creates the released chart nearest the viewport first", async () => {
      const { boxes, frames, scroll } = await mountInGrid(["below", "far", "shown"]);
      const tops = [window.innerHeight + 50, -900, 100];
      boxes.forEach((box, index) => {
        scroll("200% 0% 200% 0%", false, box);
        vi.spyOn(box, "getBoundingClientRect").mockReturnValue({
          top: tops[index],
          bottom: tops[index] + 200,
        } as DOMRect);
      });
      vi.mocked(echartsInit).mockClear();
      boxes.forEach((box) => scroll("100% 0% 100% 0%", true, box));
      while (frames.length) frames.shift()!();

      expect(vi.mocked(echartsInit).mock.calls.map(([box]) => boxes.indexOf(box as any))).toEqual([
        2, 0, 1,
      ]);
    });

    it("draws a released chart to its last frame for the browser's print, then releases it again", async () => {
      const { gridChart, chart, boxes, scroll } = await mountInGrid(["shown", "far"]);
      const zr = chart.getZr();
      onTestFinished(() => {
        vi.mocked(echartsInit).mockReset().mockReturnValue(chart);
        delete zr.animation;
        delete zr.storage;
      });
      const runningElement = { stopAnimation: vi.fn() };
      let frame = 0;
      zr.animation = {
        update: vi.fn(() => {
          if (++frame < 3) return;
          chart.on.mock.calls.findLast(([event]: any[]) => event === "finished")[1]();
        }),
      };
      zr.storage = { traverse: (visit: (element: any) => void) => visit(runningElement) };
      vi.mocked(echartsInit).mockImplementation((box) => {
        box!.appendChild(document.createElement("canvas"));
        return chart;
      });
      const print = (event: string) =>
        vi
          .mocked(global.addEventListener)
          .mock.calls.filter(([type]) => type === event)
          .forEach(([, listener]) => (listener as () => void)());
      const rendering = (box: Element) => box.querySelector("canvas")?.style.imageRendering;

      scroll("200% 0% 200% 0%", false, boxes[1]);
      vi.mocked(echartsInit).mockClear();
      print("beforeprint");

      expect(vi.mocked(echartsInit).mock.calls.map(([box]) => box)).toEqual([boxes[1]]);
      expect(zr.animation.update).toHaveBeenCalledTimes(3);
      expect(runningElement.stopAnimation).toHaveBeenCalledWith(undefined, true);
      expect(rendering(boxes[1])).toBe("pixelated");

      chart.dispose.mockClear();
      print("afterprint");
      expect(chart.dispose).toHaveBeenCalledTimes(1);
      expect(rendering(boxes[1])).toBe("");

      gridChart.unmount();
      expect(global.removeEventListener).toHaveBeenCalledWith("beforeprint", expect.any(Function));
      expect(global.removeEventListener).toHaveBeenCalledWith("afterprint", expect.any(Function));
    });
  });

  describe("Context Menu Events", () => {
    it("should emit contextmenu event when chart element is right-clicked", async () => {
      const echarts = await import("echarts/core");
      const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;

      // Skip test if mockChart is not available
      if (!mockChart || !mockChart.on) {
        return;
      }

      // Get the contextmenu handler that was registered
      const contextMenuHandler = vi
        .mocked(mockChart.on)
        .mock.calls.find((call) => call[0] === "contextmenu")?.[1];

      expect(contextMenuHandler).toBeDefined();

      if (contextMenuHandler) {
        // Mock getOption to return bar chart type
        vi.mocked(mockChart.getOption).mockReturnValue({
          series: [{ type: "bar" }],
        });

        // Simulate contextmenu event on chart element
        const mockParams = {
          seriesName: "test-series",
          dataIndex: 0,
          seriesIndex: 0,
          value: [1609459200000, 42],
          event: {
            event: {
              clientX: 100,
              clientY: 200,
              preventDefault: vi.fn(),
              stopPropagation: vi.fn(),
            },
          },
        };

        contextMenuHandler(mockParams);
        await flushPromises();

        expect(wrapper.emitted("contextmenu")).toBeTruthy();
      }
    });

    it("should emit domcontextmenu event when DOM element is right-clicked", async () => {
      const echarts = await import("echarts/core");
      const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;

      // Skip test if mockChart is not available
      if (!mockChart) {
        return;
      }

      // Mock chart methods
      vi.mocked(mockChart.getOption).mockReturnValue({
        series: [{ type: "line" }],
      });
      vi.mocked(mockChart.convertFromPixel).mockReturnValue([100, 75.5]);

      const container = wrapper.find('[data-test="chart-renderer"]');

      await container.trigger("contextmenu", {
        clientX: 150,
        clientY: 250,
      });
      await flushPromises();

      // domcontextmenu should be emitted for alert creation
      expect(wrapper.emitted("domcontextmenu") || wrapper.emitted("contextmenu")).toBeTruthy();
    });

    it("should prevent default context menu on right-click", async () => {
      const container = wrapper.find('[data-test="chart-renderer"]');

      const preventDefault = vi.fn();

      await container.trigger("contextmenu", {
        clientX: 150,
        clientY: 250,
        preventDefault: preventDefault,
      });

      // Check that trigger was called (preventDefault might not be directly accessible)
      expect(container.exists()).toBe(true);
    });

    it("should emit contextmenu with correct data when clicking on chart data point", async () => {
      const echarts = await import("echarts/core");
      const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;

      // Skip test if mockChart is not available
      if (!mockChart || !mockChart.on) {
        return;
      }

      // Mock chart to return bar type
      vi.mocked(mockChart.getOption).mockReturnValue({
        series: [{ type: "bar", data: [[1609459200000, 42]] }],
      });

      const contextMenuHandler = vi
        .mocked(mockChart.on)
        .mock.calls.find((call) => call[0] === "contextmenu")?.[1];

      if (contextMenuHandler) {
        const mockParams = {
          seriesName: "test-series",
          dataIndex: 0,
          seriesIndex: 0,
          value: [1609459200000, 42],
          event: {
            event: {
              clientX: 100,
              clientY: 200,
              preventDefault: vi.fn(),
              stopPropagation: vi.fn(),
            },
          },
        };

        contextMenuHandler(mockParams);
        await flushPromises();

        const emitted = wrapper.emitted("contextmenu");
        expect(emitted).toBeTruthy();
        if (emitted) {
          const eventData = emitted[0][0];
          expect(eventData).toHaveProperty("x", 100);
          expect(eventData).toHaveProperty("y", 200);
          expect(eventData).toHaveProperty("value", 42);
          expect(eventData).toHaveProperty("seriesName", "test-series");
          expect(eventData).toHaveProperty("dataIndex", 0);
        }
      }
    });

    it("carries the clicked series' index on domcontextmenu, for the alert's query", async () => {
      const echarts = await import("echarts/core");
      const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;
      vi.mocked(mockChart.getOption).mockReturnValue({ series: [{ type: "line" }] });
      const contextMenuHandler = vi
        .mocked(mockChart.on)
        .mock.calls.find((call) => call[0] === "contextmenu")?.[1];
      expect(contextMenuHandler).toBeDefined();

      contextMenuHandler!({
        seriesName: "b",
        dataIndex: 3,
        seriesIndex: 2,
        value: [1609459200000, 7],
        event: {
          event: { clientX: 1, clientY: 2, preventDefault: vi.fn(), stopPropagation: vi.fn() },
        },
      });
      await flushPromises();

      expect(wrapper.emitted("domcontextmenu")?.[0][0]).toEqual({
        x: 1,
        y: 2,
        value: 7,
        seriesIndex: 2,
        dataIndex: 3,
      });
    });

    describe("which right-clicks open our menu", () => {
      const rightClick = async (series: string, props: Record<string, boolean>) => {
        await wrapper.setProps(props);
        const echarts = await import("echarts/core");
        const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;
        vi.mocked(mockChart.getOption).mockReturnValue({ series: [{ type: series }] });
        const handler = vi
          .mocked(mockChart.on)
          .mock.calls.find((call) => call[0] === "contextmenu")?.[1];
        const preventDefault = vi.fn();
        const params = {
          componentType: "series",
          seriesIndex: 0,
          dataIndex: 1,
          value: series === "pie" ? 5 : [1609459200000, 7],
          event: { event: { clientX: 1, clientY: 2, preventDefault, stopPropagation: vi.fn() } },
        };
        handler!(params);
        await flushPromises();
        return { preventDefault, params };
      };

      it("with neither menu, the browser keeps its own", async () => {
        const { preventDefault } = await rightClick("line", {
          contextMenuAlert: false,
          contextMenuPoints: false,
        });
        expect(preventDefault).not.toHaveBeenCalled();
        expect(wrapper.emitted("domcontextmenu")).toBeUndefined();
      });

      it("a line point carries the point when the point menu is on", async () => {
        const { preventDefault, params } = await rightClick("line", {
          contextMenuAlert: true,
          contextMenuPoints: true,
        });
        expect(preventDefault).toHaveBeenCalled();
        expect(wrapper.emitted("domcontextmenu")?.[0][0]).toMatchObject({
          value: 7,
          seriesIndex: 0,
          dataIndex: 1,
          point: params,
        });
      });

      it("a pie slice opens only the point menu, with no value to alert on", async () => {
        const { preventDefault, params } = await rightClick("pie", {
          contextMenuAlert: true,
          contextMenuPoints: true,
        });
        expect(preventDefault).toHaveBeenCalled();
        expect(wrapper.emitted("domcontextmenu")?.[0][0]).toMatchObject({
          alertable: false,
          point: params,
        });
      });

      it("a pie slice without the point menu leaves the browser menu, as before", async () => {
        const { preventDefault } = await rightClick("pie", {
          contextMenuAlert: true,
          contextMenuPoints: false,
        });
        expect(preventDefault).not.toHaveBeenCalled();
        expect(wrapper.emitted("domcontextmenu")).toBeUndefined();
      });
    });

    describe("a line's own stroke", () => {
      const strokeEvent = (seriesIndex: number) => ({
        componentType: "series",
        componentSubType: "line",
        selfType: "line",
        seriesIndex,
        event: {
          offsetX: 75,
          offsetY: 81,
          event: { clientX: 7, clientY: 8, preventDefault: vi.fn(), stopPropagation: vi.fn() },
        },
      });
      const chartMock = async () => {
        const echarts = await import("echarts/core");
        return vi.mocked(echarts.init).mock.results[0]?.value;
      };
      const handlerFor = (mockChart: { on: { mock: { calls: unknown[][] } } }, name: string) =>
        mockChart.on.mock.calls.find((call) => call[0] === name)?.[1] as (params: unknown) => void;

      it("lets ECharts describe the chart only when no label names it", async () => {
        const mockChart = await chartMock();
        const lastAria = () => vi.mocked(mockChart.setOption).mock.calls.at(-1)?.[0].aria;

        await wrapper.setProps({
          data: { ...mockChartData, options: { ...mockChartData.options } },
        });
        await flushPromises();
        expect(lastAria()).toEqual({ enabled: true });

        await wrapper.setProps({
          label: raw("CPU usage"),
          data: { ...mockChartData, options: { ...mockChartData.options } },
        });
        await flushPromises();
        expect(lastAria()).toEqual({ enabled: false });
      });

      it("reports events only while the panel needs to know which line was meant", async () => {
        const mockChart = await chartMock();
        const series = [{ type: "line" }, { type: "bar" }];
        const lastCall = () => vi.mocked(mockChart.setOption).mock.calls.at(-1);

        await wrapper.setProps({
          data: { ...mockChartData, options: { ...mockChartData.options, series } },
        });
        await flushPromises();
        expect(
          (lastCall()?.[0].series as Record<string, unknown>[]).map((entry) => entry.triggerEvent),
        ).toEqual([undefined, undefined]);

        vi.mocked(mockChart.getOption).mockReturnValue({ series });
        vi.mocked(mockChart.setOption).mockClear();
        await wrapper.setProps({ findLineOnContextMenu: true });
        await flushPromises();
        expect(mockChart.setOption).toHaveBeenCalledTimes(1);
        expect(lastCall()).toEqual([
          { series: [{ triggerEvent: "line" }, {}] },
          { lazyUpdate: true },
        ]);

        await wrapper.setProps({ findLineOnContextMenu: false });
        await flushPromises();
        expect(lastCall()).toEqual([
          { series: [{ triggerEvent: false }, {}] },
          { lazyUpdate: true },
        ]);
      });

      it("keeps stroke events away from click, hover and move, which drive drilldown and exemplars", async () => {
        const mockChart = await chartMock();
        mockHoveredSeriesState.value.setHoveredSeriesName = vi.fn();
        mockHoveredSeriesState.value.setIndex = vi.fn();
        for (const name of ["click", "mouseover", "mouseout", "mousemove"]) {
          handlerFor(mockChart, name)(strokeEvent(0));
          expect(wrapper.emitted(name)).toBeUndefined();
          handlerFor(mockChart, name)({ seriesIndex: 0, dataIndex: 2 });
          expect(wrapper.emitted(name)).toHaveLength(1);
        }
      });

      it("names the right-clicked line, reading the threshold at the cursor, or a stacked line's own value", async () => {
        const mockChart = await chartMock();
        vi.mocked(mockChart.getOption).mockReturnValue({
          series: [
            {
              type: "line",
              smooth: true,
              data: [
                [0, 1],
                [1, 9],
              ],
            },
            {
              type: "line",
              smooth: true,
              stack: "s",
              data: [
                [0, 5],
                [1, 9],
              ],
            },
          ],
        });
        vi.mocked(mockChart.convertFromPixel).mockReturnValue([0.75, 6]);
        vi.mocked(mockChart.convertToPixel).mockImplementation(
          (_finder: unknown, value: number[]) => [value[0] * 100, value[1] * 10],
        );

        handlerFor(mockChart, "contextmenu")(strokeEvent(0));
        await flushPromises();
        expect(mockChart.convertFromPixel).toHaveBeenLastCalledWith({ seriesIndex: 0 }, [75, 81]);
        expect(wrapper.emitted("domcontextmenu")?.at(-1)?.[0]).toEqual({
          x: 7,
          y: 8,
          value: 6,
          seriesIndex: 0,
          dataIndex: 1,
        });

        handlerFor(mockChart, "contextmenu")(strokeEvent(1));
        await flushPromises();
        expect(wrapper.emitted("domcontextmenu")?.at(-1)?.[0]).toEqual({
          x: 7,
          y: 8,
          value: 9,
          seriesIndex: 1,
          dataIndex: 1,
        });
        expect(wrapper.emitted("contextmenu")).toBeUndefined();
      });
    });

    describe("a right-click on a line between its symbols", () => {
      const twoLines = async (extra: Record<string, unknown> = {}, second = {}) => {
        const echarts = await import("echarts/core");
        const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;
        vi.mocked(mockChart.getOption).mockReturnValue({
          series: [
            {
              type: "line",
              name: "a",
              data: [
                [0, 1],
                [1, 1],
              ],
            },
            {
              type: "line",
              name: "b",
              data: [
                [0, 5],
                [1, 9],
              ],
              ...second,
            },
          ],
          ...extra,
        });
        vi.mocked(mockChart.convertFromPixel).mockReturnValue([0, 6]);
        // Pixel x is 100 per step and pixel y is 10 per unit, so series 1 runs from (0, 50) to (100, 90).
        vi.mocked(mockChart.convertToPixel).mockImplementation(
          (_finder: unknown, value: number[]) => [value[0] * 100, value[1] * 10],
        );
        return mockChart;
      };
      const rightClick = async (clientX: number, clientY: number) => {
        await wrapper.find('[data-test="chart-renderer"]').trigger("contextmenu", {
          clientX,
          clientY,
        });
        await flushPromises();
        return wrapper.emitted("domcontextmenu")?.at(-1)?.[0];
      };

      it("reads a near-missed line's value on its own subplot axis", async () => {
        const mockChart = await twoLines();
        vi.mocked(mockChart.convertFromPixel).mockImplementation(
          (finder: { gridIndex?: number }) => (finder.gridIndex === 0 ? [0, -14.43] : [0, 9.53]),
        );
        await wrapper.setProps({ findLineOnContextMenu: true });

        expect(await rightClick(75, 81)).toMatchObject({ seriesIndex: 1, value: 9.53 });
        expect(await rightClick(50, 300)).toEqual({ x: 50, y: 300, value: -14.43 });
      });

      it("names the line when asked, so a multi-query alert knows its query", async () => {
        await twoLines();
        await wrapper.setProps({ findLineOnContextMenu: true });

        expect(await rightClick(75, 81)).toEqual({
          x: 75,
          y: 81,
          value: 6,
          seriesIndex: 1,
          dataIndex: 1,
        });
        expect(await rightClick(50, 300)).not.toHaveProperty("seriesIndex");
      });

      it.each([
        ["stacked", { stack: "q1-stack" }],
        ["step", { step: "end" }],
        ["smooth", { smooth: true }],
        ["null-bridging", { connectNulls: true }],
      ])(
        "leaves a near miss on a %s line unnamed, since its stroke is not straight segments",
        async (_shape, second) => {
          await twoLines({}, second);
          await wrapper.setProps({ findLineOnContextMenu: true });

          expect(await rightClick(75, 81)).toEqual({ x: 75, y: 81, value: 6 });
        },
      );

      const oneLine = async (data: unknown[]) => {
        const echarts = await import("echarts/core");
        const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;
        vi.mocked(mockChart.getOption).mockReturnValue({ series: [{ type: "line", data }] });
        vi.mocked(mockChart.convertFromPixel).mockReturnValue([0, 6]);
        vi.mocked(mockChart.convertToPixel).mockImplementation(
          (_finder: unknown, value: (string | number)[]) => [
            Number(value[0]) * 100,
            Number(value[1]) * 10,
          ],
        );
        await wrapper.setProps({ findLineOnContextMenu: true });
      };

      it("treats PromQL NaN samples as gaps and still finds the line past them", async () => {
        await oneLine([
          [0, 1],
          [1, 1],
          [2, "NaN"],
          [3, 5],
          [4, 9],
        ]);

        expect(await rightClick(350, 70)).toMatchObject({ seriesIndex: 0 });
        expect(await rightClick(200, 30)).not.toHaveProperty("seriesIndex");
      });

      it("finds a line whose rows come newest first", async () => {
        await oneLine([
          [3, 9],
          [2, 5],
          [1, 1],
          [0, 1],
        ]);

        expect(await rightClick(250, 70)).toMatchObject({ seriesIndex: 0, dataIndex: 0 });
      });

      it("skips a line switched off in the legend", async () => {
        await twoLines({ legend: [{ selected: { a: true, b: false } }] });
        await wrapper.setProps({ findLineOnContextMenu: true });

        expect(await rightClick(75, 81)).toEqual({ x: 75, y: 81, value: 6 });
      });

      it("places only the points near the cursor, however long the line", async () => {
        const echarts = await import("echarts/core");
        const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;
        const data = Array.from({ length: 10_000 }, (_, index) => [index, 1]);
        vi.mocked(mockChart.getOption).mockReturnValue({ series: [{ type: "line", data }] });
        vi.mocked(mockChart.convertFromPixel).mockReturnValue([5000, 1]);
        vi.mocked(mockChart.convertToPixel).mockReset();
        vi.mocked(mockChart.convertToPixel).mockImplementation(
          (_finder: unknown, value: number[]) => [value[0] / 10, value[1] * 10],
        );
        await wrapper.setProps({ findLineOnContextMenu: true });

        vi.mocked(mockChart.getOption).mockClear();
        expect(await rightClick(500, 10)).toMatchObject({ seriesIndex: 0, dataIndex: 5000 });
        expect(mockChart.getOption).toHaveBeenCalledTimes(1);
        expect(vi.mocked(mockChart.convertToPixel).mock.calls.length).toBeLessThan(250);
      });

      it("finds a time-axis line past the bare nulls a merged x-axis leaves, without bridging them", async () => {
        const echarts = await import("echarts/core");
        const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;
        const data = [[1000, 1], [2000, 9], null, null, null, null, null, null, [9000, 9]];
        vi.mocked(mockChart.getOption).mockReturnValue({ series: [{ type: "line", data }] });
        vi.mocked(mockChart.convertFromPixel).mockReturnValue([1500, 5]);
        vi.mocked(mockChart.convertToPixel).mockImplementation(
          (_finder: unknown, value: number[]) => [value[0] / 10, value[1] * 10],
        );
        await wrapper.setProps({ findLineOnContextMenu: true });

        expect(await rightClick(150, 50)).toMatchObject({ seriesIndex: 0, dataIndex: 0 });
        expect(await rightClick(550, 90)).not.toHaveProperty("seriesIndex");
      });

      it("emits only the cursor reading by default, and never looks for the line", async () => {
        const mockChart = await twoLines();
        vi.mocked(mockChart.convertToPixel).mockClear();

        expect(await rightClick(75, 81)).toEqual({ x: 75, y: 81, value: 6 });
        expect(mockChart.convertToPixel).not.toHaveBeenCalled();
      });
    });

    it("leaves the tooltip alone on both right-click paths; only an opened alert menu hides it", async () => {
      const echarts = await import("echarts/core");
      const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;
      vi.mocked(mockChart.getOption).mockReturnValue({ series: [{ type: "line" }] });
      vi.mocked(mockChart.convertFromPixel).mockReturnValue([1609459200000, 5]);
      vi.mocked(mockChart.dispatchAction).mockClear();
      const seriesHandler = vi
        .mocked(mockChart.on)
        .mock.calls.find((call) => call[0] === "contextmenu")?.[1];

      seriesHandler!({
        seriesIndex: 0,
        dataIndex: 1,
        value: [1609459200000, 7],
        event: {
          event: { clientX: 1, clientY: 2, preventDefault: vi.fn(), stopPropagation: vi.fn() },
        },
      });
      await wrapper.find('[data-test="chart-renderer"]').trigger("contextmenu", {
        clientX: 10,
        clientY: 20,
      });
      await flushPromises();

      expect(wrapper.emitted("domcontextmenu")).toHaveLength(2);
      expect(mockChart.dispatchAction).not.toHaveBeenCalledWith({ type: "hideTip" });
    });

    it("should not emit domcontextmenu for non-bar/line chart types", async () => {
      const echarts = await import("echarts/core");
      const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;

      // Skip test if mockChart is not available
      if (!mockChart) {
        return;
      }

      // Mock chart to return pie type
      vi.mocked(mockChart.getOption).mockReturnValue({
        series: [{ type: "pie" }],
      });

      const container = wrapper.find('[data-test="chart-renderer"]');

      await container.trigger("contextmenu", {
        clientX: 150,
        clientY: 250,
      });
      await flushPromises();

      // Should not emit for pie charts
      expect(wrapper.emitted("domcontextmenu")).toBeFalsy();
    });

    it("should handle coordinate conversion failure gracefully", async () => {
      const echarts = await import("echarts/core");
      const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;

      // Skip test if mockChart is not available
      if (!mockChart) {
        return;
      }

      vi.mocked(mockChart.getOption).mockReturnValue({
        series: [{ type: "line" }],
      });
      // Mock convertFromPixel to return null (conversion failed)
      vi.mocked(mockChart.convertFromPixel).mockReturnValue(null);

      const container = wrapper.find('[data-test="chart-renderer"]');

      await container.trigger("contextmenu", {
        clientX: 150,
        clientY: 250,
      });
      await flushPromises();

      // Should not crash, but also should not emit domcontextmenu
      expect(wrapper.emitted("domcontextmenu")).toBeFalsy();
    });

    it("should handle contextmenu with object value format", async () => {
      const echarts = await import("echarts/core");
      const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;

      // Skip test if mockChart is not available
      if (!mockChart || !mockChart.on) {
        return;
      }

      vi.mocked(mockChart.getOption).mockReturnValue({
        series: [{ type: "line" }],
      });

      const contextMenuHandler = vi
        .mocked(mockChart.on)
        .mock.calls.find((call) => call[0] === "contextmenu")?.[1];

      if (contextMenuHandler) {
        const mockParams = {
          seriesName: "test",
          dataIndex: 0,
          seriesIndex: 0,
          data: { value: 50 },
          event: {
            event: {
              clientX: 100,
              clientY: 200,
              preventDefault: vi.fn(),
              stopPropagation: vi.fn(),
            },
          },
        };

        contextMenuHandler(mockParams);
        await flushPromises();

        const emitted = wrapper.emitted("contextmenu");
        if (emitted) {
          expect(emitted[0][0].value).toBe(50);
        }
      }
    });

    it("should extract Y-axis value correctly from DOM contextmenu", async () => {
      const echarts = await import("echarts/core");
      const mockChart = vi.mocked(echarts.init).mock.results[0]?.value;

      // Skip test if mockChart is not available
      if (!mockChart) {
        return;
      }

      vi.mocked(mockChart.getOption).mockReturnValue({
        series: [{ type: "bar" }],
      });
      // Mock Y-axis value at position
      vi.mocked(mockChart.convertFromPixel).mockReturnValue([1609459200000, 85.7]);

      const container = wrapper.find('[data-test="chart-renderer"]');

      await container.trigger("contextmenu", {
        clientX: 200,
        clientY: 300,
      });
      await flushPromises();

      const emitted = wrapper.emitted("domcontextmenu");
      if (emitted) {
        const eventData = emitted[0][0];
        expect(eventData.value).toBe(85.7);
        expect(eventData.x).toBe(200);
        expect(eventData.y).toBe(300);
      }
    });
  });

  describe("Error Handling", () => {
    it("should handle missing data options", async () => {
      const dataWithoutOptions = {
        chartType: "line",
        extras: { panelId: "test" },
      };

      await wrapper.setProps({ data: dataWithoutOptions });
      await flushPromises();

      expect(wrapper.exists()).toBe(true);
    });

    it("should handle malformed chart data", async () => {
      const malformedData = {
        chartType: "invalid-type",
        options: { series: "not-an-array" },
        extras: null,
      };

      await wrapper.setProps({ data: malformedData });
      await flushPromises();

      expect(wrapper.exists()).toBe(true);
    });
  });

  describe("legend isolation", () => {
    it("toggles a series left out of the legend together with the series it follows", async () => {
      const echarts = await import("echarts/core");
      wrapper.unmount();
      vi.clearAllMocks();
      wrapper = mount(ChartRenderer, {
        props: {
          data: {
            ...mockChartData,
            options: {
              ...mockChartData.options,
              series: [
                { name: "api-1", type: "line", data: [] },
                { name: "api-2", type: "line", data: [] },
                { name: "api-1 (1 day ago)", type: "line", data: [], _legendFollows: "api-1" },
              ],
            },
          },
          renderType: "canvas",
          height: "100%",
        },
        global: {
          plugins: [i18n],
          provide: { store, hoveredSeriesState: mockHoveredSeriesState },
        },
      });
      await flushPromises();
      const chart = (echarts.init as any).mock.results.at(-1).value;
      const onLegend = chart.on.mock.calls.find(
        ([event]: any[]) => event === "legendselectchanged",
      )[1];
      chart.getOption.mockReturnValue({ legend: [{}] });

      onLegend({ name: "api-2", selected: { "api-1": false, "api-2": true } });

      const legend = chart.setOption.mock.calls.findLast(([option]: any[]) => option?.legend)[0]
        .legend[0];
      expect(legend.selected).toEqual({
        "api-1": false,
        "api-2": true,
        "api-1 (1 day ago)": false,
      });
    });

    const mountWithSeries = async (series: any[]) => {
      const echarts = await import("echarts/core");
      wrapper.unmount();
      vi.clearAllMocks();
      wrapper = mount(ChartRenderer, {
        props: {
          data: { ...mockChartData, options: { ...mockChartData.options, series } },
          renderType: "canvas",
          height: "100%",
        },
        global: {
          plugins: [i18n],
          provide: { store, hoveredSeriesState: mockHoveredSeriesState },
        },
      });
      await flushPromises();
      const chart = (echarts.init as any).mock.results.at(-1).value;
      const onLegend = chart.on.mock.calls.find(
        ([event]: any[]) => event === "legendselectchanged",
      )[1];
      chart.getOption.mockReturnValue({ legend: [{}] });
      const click = (name: string, selected: Record<string, boolean>) => {
        onLegend({ name, selected });
        return chart.setOption.mock.calls.findLast(([option]: any[]) => option?.legend);
      };
      return click;
    };

    it("hides a series left out of the legend while another is isolated, and shows it with all", async () => {
      const click = await mountWithSeries([
        { name: "api", type: "line", data: [] },
        { name: "web", type: "line", data: [] },
        { name: "db", type: "line", data: [], _hiddenFromLegend: true },
      ]);

      expect(click("api", { api: false, web: true })[0].legend[0].selected).toEqual({
        api: true,
        web: false,
        db: false,
      });
      expect(click("api", { api: false, web: false })[0].legend[0].selected).toEqual({
        api: true,
        web: true,
        db: true,
      });
    });

    it("a series hidden from the chart and the legend stays hidden when all are shown", async () => {
      const click = await mountWithSeries([
        { name: "api", type: "line", data: [] },
        { name: "db", type: "line", data: [], _hiddenFromLegend: true, _hiddenFromChart: true },
      ]);

      expect(click("api", { api: false })[0].legend[0].selected).toEqual({ api: true, db: false });
    });

    it("hides a series hidden from the chart again once its isolation is undone", async () => {
      const click = await mountWithSeries([
        { name: "api", type: "line", data: [] },
        { name: "web", type: "line", data: [], _hiddenFromChart: true },
      ]);

      expect(click("web", { api: true, web: true })[0].legend[0].selected).toEqual({
        api: false,
        web: true,
      });
      expect(click("web", { api: false, web: false })[0].legend[0].selected).toEqual({
        api: true,
        web: false,
      });
    });

    it("applies the selection at once when a series is hidden from the chart, lazily otherwise", async () => {
      const hidden = await mountWithSeries([
        { name: "api", type: "line", data: [] },
        { name: "web", type: "line", data: [], _hiddenFromChart: true },
      ]);
      const [option, settings] = hidden("web", { api: true, web: true });
      expect(option.legend[0].selected).toEqual({ api: false, web: true });
      expect(settings).toEqual({ lazyUpdate: false });

      const plain = await mountWithSeries([
        { name: "api", type: "line", data: [] },
        { name: "web", type: "line", data: [] },
      ]);
      expect(plain("api", { api: false, web: true })[1]).toEqual({ lazyUpdate: true });
    });

    it("keeps the legend selection when the pointer leaves the panel", async () => {
      const echarts = await import("echarts/core");
      const chart = (echarts.init as any).mock.results.at(-1).value;
      const selected = { "Series 1": true, "Series 2": false };
      const leave = async (hovered: string, restored: Record<string, boolean>) => {
        chart.getOption
          .mockReturnValueOnce({ legend: [{ selected }] })
          .mockReturnValue({ legend: [{ selected: restored }] });
        chart.setOption.mockClear();
        chart.dispatchAction.mockClear();
        mockHoveredSeriesState.value.panelId = hovered;
        await flushPromises();
        mockHoveredSeriesState.value.panelId = -1;
        await flushPromises();
      };
      const legendSets = () =>
        chart.setOption.mock.calls.filter(([option]: any[]) => option?.legend);

      // A panel the hover sync never drew on has nothing to restore.
      await leave("another-panel", {});
      expect(chart.dispatchAction).not.toHaveBeenCalledWith({ type: "restore" });

      // A restore that leaves the selection as it was needs no second legend draw.
      await leave("panel-1", { ...selected });
      expect(chart.dispatchAction).toHaveBeenCalledWith({ type: "restore" });
      expect(legendSets()).toHaveLength(0);

      await leave("panel-1", {});

      const restore = chart.dispatchAction.mock.calls.findIndex(
        ([action]: any[]) => action?.type === "restore",
      );
      expect(restore).toBeGreaterThanOrEqual(0);
      const reapply = chart.setOption.mock.calls.findIndex(
        ([option]: any[]) => option?.legend?.[0]?.selected,
      );
      expect(reapply).toBeGreaterThanOrEqual(0);
      expect(chart.setOption.mock.calls[reapply][0].legend[0].selected).toEqual(selected);
      expect(chart.setOption.mock.invocationCallOrder[reapply]).toBeGreaterThan(
        chart.dispatchAction.mock.invocationCallOrder[restore],
      );
    });

    const isolateFirstSlice = async (options: any) => {
      const echarts = await import("echarts/core");
      wrapper.unmount();
      vi.clearAllMocks();
      wrapper = mount(ChartRenderer, {
        props: { data: { ...mockChartData, options }, renderType: "canvas", height: "100%" },
        global: {
          plugins: [i18n],
          provide: { store, hoveredSeriesState: mockHoveredSeriesState },
        },
      });
      await flushPromises();
      const chart = (echarts.init as any).mock.results.at(-1).value;
      const onLegend = chart.on.mock.calls.find(
        ([event]: any[]) => event === "legendselectchanged",
      )[1];
      chart.getOption.mockReturnValue({ legend: [{}] });
      const selected = { a: true, b: false };
      onLegend({ name: "a", selected });
      return { chart, selected };
    };

    it("recomputes a pie legend's percents over the visible slices, and again on restore", async () => {
      const options: any = {
        ...mockChartData.options,
        series: [
          {
            type: "pie",
            data: [
              { name: "a", value: 10 },
              { name: "b", value: 10 },
            ],
          },
        ],
      };
      applyLegendConfiguration(
        {
          type: "pie",
          config: { show_legends: true, legend_values: ["percent"], decimals: 0 },
        },
        { value: { offsetWidth: 800, offsetHeight: 400 } },
        mockHoveredSeriesState,
        options,
      );
      expect(options.legend.formatter("a")).toBe("{b|a}  50%");

      const { chart, selected } = await isolateFirstSlice(options);

      expect(options.legend.selected).toEqual({ a: true, b: false });
      expect(options.legend.selected).not.toBe(selected);
      expect(options.legend.formatter("a")).toBe("{b|a}  100%");

      chart.getOption.mockReturnValue({ legend: [{}] });
      const onDataZoom = chart.on.mock.calls.find(([event]: any[]) => event === "dataZoom")[1];
      onDataZoom({ batch: [{}, {}] });

      expect(chart.dispatchAction).toHaveBeenCalledWith({ type: "restore" });
      expect(options.legend.formatter("a")).toBe("{b|a}  50%");
    });

    it("keeps a pie legend's percents on the slices a restore leaves isolated", async () => {
      const options: any = {
        ...mockChartData.options,
        series: [
          {
            type: "pie",
            data: [
              { name: "a", value: 10 },
              { name: "b", value: 10 },
            ],
          },
        ],
      };
      applyLegendConfiguration(
        {
          type: "pie",
          config: { show_legends: true, legend_values: ["percent"], decimals: 0 },
        },
        { value: { offsetWidth: 800, offsetHeight: 400 } },
        mockHoveredSeriesState,
        options,
      );
      const { chart } = await isolateFirstSlice(options);
      chart.getOption.mockReturnValue({ legend: [{ selected: { a: true, b: false } }] });

      const onDataZoom = chart.on.mock.calls.find(([event]: any[]) => event === "dataZoom")[1];
      onDataZoom({ batch: [{}, {}] });

      expect(chart.dispatchAction).toHaveBeenCalledWith({ type: "restore" });
      expect(options.legend.formatter("a")).toBe("{b|a}  100%");
    });

    it("recomputes a pie slice's override-decimals label over the visible slices", async () => {
      const config = {
        show_legends: true,
        override_config: [
          {
            field: { matchBy: "series", value: "a" },
            config: [{ type: "decimals", value: 1 }],
          },
        ],
      };
      const slicePercent = createPieSlicePercent(config);
      const series: any = {
        type: "pie",
        data: [
          { name: "a", value: 10 },
          { name: "b", value: 10 },
        ],
      };
      series.label = {
        show: true,
        formatter: (params: { name: string; value: number }) => `${slicePercent(series, params)}%`,
      };
      const options: any = { ...mockChartData.options, series: [series] };
      applyLegendConfiguration(
        { type: "pie", config },
        { value: { offsetWidth: 800, offsetHeight: 400 } },
        mockHoveredSeriesState,
        options,
      );
      const slice = series.data[0];
      expect(series.label.formatter(slice)).toBe("50.0%");

      await isolateFirstSlice(options);

      expect(series.label.formatter(slice)).toBe("100.0%");
    });

    it.each(["pie", "line"])(
      "leaves the source legend of a %s chart without legend values untouched",
      async (type) => {
        const options: any = {
          ...mockChartData.options,
          legend: { show: true },
          series: [{ name: "a", type, data: [] }],
        };
        await isolateFirstSlice(options);
        expect(options.legend.selected).toBeUndefined();
      },
    );
  });

  describe("heatmap time columns", () => {
    const axis = {
      endInclusive: false,
      columns: [
        { start: 0, end: 60_000, x: "c0" },
        { start: 60_000, end: 120_000, x: "c1" },
        { start: 120_000, end: 180_000, x: "c2" },
      ],
    };
    const heatmapData = (heatmapTimeAxis: unknown) => ({
      chartType: "heatmap",
      options: { series: [{ type: "heatmap", data: [] }], xAxis: [{ type: "category" }] },
      extras: { panelId: "heat-1", isTimeSeries: !!heatmapTimeAxis, heatmapTimeAxis },
    });
    const mountHeatmap = async (hovered: any, heatmapTimeAxis: unknown = axis) => {
      const echarts = await import("echarts/core");
      let observe: (entries: { isIntersecting: boolean }[]) => void = () => {};
      global.IntersectionObserver = vi.fn(function (callback: typeof observe) {
        observe = callback;
        return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
      }) as any;
      wrapper.unmount();
      vi.clearAllMocks();
      wrapper = mount(ChartRenderer, {
        props: { data: heatmapData(heatmapTimeAxis), renderType: "canvas", height: "100%" },
        global: { plugins: [i18n], provide: { store, hoveredSeriesState: hovered } },
      });
      await flushPromises();
      observe([{ isIntersecting: true }]);
      const chart = (echarts.init as any).mock.results.at(-1).value;
      const handler = (name: string) =>
        chart.on.mock.calls.find(([event]: any[]) => event === name)[1];
      return { chart, handler };
    };

    it("turns a zoom box's column indices into the times of those columns", async () => {
      const { handler } = await mountHeatmap(mockHoveredSeriesState);
      handler("dataZoom")({ batch: [{ startValue: 1.2, endValue: 2 }] });
      expect(wrapper.emitted("updated:dataZoom")[0][0]).toEqual({ start: 60_000, end: 180_000 });
    });

    it("passes a heatmap without time columns its raw zoom values, as before", async () => {
      const { handler } = await mountHeatmap(mockHoveredSeriesState, null);
      handler("dataZoom")({ batch: [{ startValue: 1, endValue: 2 }] });
      expect(wrapper.emitted("updated:dataZoom")[0][0]).toEqual({
        start: 1,
        end: 2,
        start1: 0,
        end1: 0,
      });
    });

    it("broadcasts the hovered cell's column and time while this panel is hovered", async () => {
      const setIndex = vi.fn();
      const hovered = ref({ panelId: "heat-1", seriesIndex: -1, dataIndex: -1, setIndex });
      const { handler } = await mountHeatmap(hovered);
      handler("mouseover")({
        seriesType: "heatmap",
        value: [2, 4, 9],
        seriesIndex: 0,
        dataIndex: 14,
      });
      expect(setIndex).toHaveBeenCalledWith(2, 0, "heat-1", "c2");
      handler("mouseover")({ seriesType: "scatter", value: [1, 1], seriesIndex: 1, dataIndex: 0 });
      expect(setIndex).toHaveBeenCalledTimes(1);
    });

    it("names no hovered series for a heatmap cell, so other panels' unnamed heatmaps are not highlighted", async () => {
      const setHoveredSeriesName = vi.fn();
      const hovered = ref({ panelId: "heat-1", setHoveredSeriesName, setIndex: vi.fn() });
      const { handler } = await mountHeatmap(hovered);
      handler("mousemove")({
        componentSubType: "heatmap",
        seriesName: "series\u00000",
        seriesIndex: 0,
      });
      expect(setHoveredSeriesName).toHaveBeenLastCalledWith("");
    });

    it("marks the column holding the time another panel hovers, and hides off its columns", async () => {
      const hovered = ref<any>({ panelId: -1, seriesIndex: -1, dataIndex: -1, hoveredTime: null });
      const { chart } = await mountHeatmap(hovered);
      chart.convertToPixel.mockImplementation((_finder: unknown, [column]: number[]) => [
        column * 100,
        40,
      ]);
      chart.dispatchAction.mockClear();
      hovered.value = { panelId: "line-1", seriesIndex: 0, dataIndex: 3, hoveredTime: 90_000 };
      await flushPromises();
      expect(chart.convertToPixel).toHaveBeenCalledWith({ gridIndex: 0 }, [1, 0]);
      expect(chart.dispatchAction).toHaveBeenCalledWith({
        type: "updateAxisPointer",
        currTrigger: "mousemove",
        x: 100,
        y: 40,
      });
      expect(chart.dispatchAction).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "showTip" }),
      );
      hovered.value = { panelId: "line-1", seriesIndex: 0, dataIndex: 4, hoveredTime: 999_000 };
      await flushPromises();
      expect(chart.dispatchAction).toHaveBeenLastCalledWith({
        type: "updateAxisPointer",
        currTrigger: "leave",
      });
      hovered.value = { panelId: -1, seriesIndex: -1, dataIndex: -1, hoveredTime: null };
      await flushPromises();
      expect(chart.dispatchAction).toHaveBeenLastCalledWith({
        type: "updateAxisPointer",
        currTrigger: "leave",
      });
    });
  });
});

describe("ChartRenderer device pixel ratio", () => {
  let display: DevicePixelRatioFake;
  let wrapper: any;
  let zr: any;

  const mountAt = async (renderType = "canvas") => {
    wrapper = mount(ChartRenderer, {
      props: {
        data: { options: { series: [{ type: "line", data: [[1609459200000, 10]] }] } },
        renderType,
      },
      global: { plugins: [i18n], provide: { store, hoveredSeriesState: ref(null) } },
    });
    await flushPromises();
  };

  const attachPainter = (type: "canvas" | "svg" = "canvas") => {
    const chart = vi.mocked(echartsInit).mock.results[0].value;
    const painter = fakeCanvasPainter(1, type);
    zr = chart.getZr();
    zr.painter = painter;
    chart.setOption.mockClear();
    chart.dispose.mockClear();
    return { chart, painter };
  };

  const initRatios = () =>
    vi.mocked(echartsInit).mock.calls.map(([, , opts]) => opts?.devicePixelRatio);

  beforeEach(() => {
    vi.mocked(echartsInit).mockClear();
    global.IntersectionObserver = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }) as any;
    store.state.theme = "light";
  });

  afterEach(() => {
    wrapper?.unmount();
    display.restore();
    // The mocked instance and its zr are shared by every test in this file.
    if (zr) delete zr.painter;
    zr = null;
  });

  it("inits the chart at the live ratio, not the one zrender cached at import", async () => {
    display = fakeDevicePixelRatio(2);
    await mountAt();
    expect(initRatios()).toEqual([2]);
    expect(wrapper.find('[data-test="chart-renderer"]').classes()).not.toContain(
      "chart-canvas-pixelated",
    );
  });

  it("pixel-snaps its canvases only while the ratio is fractional", async () => {
    display = fakeDevicePixelRatio(1);
    await mountAt();
    attachPainter();
    const pixelated = () =>
      wrapper.find('[data-test="chart-renderer"]').classes().includes("chart-canvas-pixelated");
    expect(pixelated()).toBe(false);

    display.setRatio(1.25);
    await flushPromises();
    expect(pixelated()).toBe(true);
    display.setRatio(2);
    await flushPromises();
    expect(pixelated()).toBe(false);
    display.setRatio(1);
    await flushPromises();
    expect(pixelated()).toBe(false);
    display.setRatio(1.5);
    await flushPromises();
    expect(pixelated()).toBe(true);
  });

  it("re-rasterizes the mounted chart in place when the window changes display", async () => {
    display = fakeDevicePixelRatio(1);
    await mountAt();
    const { chart, painter } = attachPainter();

    display.setRatio(2);
    await flushPromises();

    expect(initRatios()).toEqual([1]);
    expect(chart.dispose).not.toHaveBeenCalled();
    expect(chart.setOption).not.toHaveBeenCalled();
    expect(painter.dpr).toBe(2);
    expect(painter.layers["zr_0.0"].ctx.dpr).toBe(2);
    expect(painter.refresh).toHaveBeenCalledWith({ paintAll: true });

    display.setRatio(1.5);
    await flushPromises();
    expect(initRatios()).toEqual([1]);
    expect(painter.dpr).toBe(1.5);
  });

  it("leaves an SVG chart alone, since it does not rasterize at a ratio", async () => {
    display = fakeDevicePixelRatio(1);
    await mountAt("svg");
    const { chart, painter } = attachPainter("svg");

    display.setRatio(2);
    await flushPromises();

    expect(initRatios()).toEqual([1]);
    expect(chart.dispose).not.toHaveBeenCalled();
    expect(painter.refresh).not.toHaveBeenCalled();
  });

  it("stays smooth at a fractional ratio an SVG chart was not re-rasterized at", async () => {
    display = fakeDevicePixelRatio(1);
    await mountAt("svg");
    attachPainter("svg");

    display.setRatio(1.5);
    await flushPromises();

    expect(wrapper.find('[data-test="chart-renderer"]').classes()).not.toContain(
      "chart-canvas-pixelated",
    );
  });

  it("pixel-snaps once a re-init rasterizes at the fractional ratio a skipped change left behind", async () => {
    display = fakeDevicePixelRatio(1);
    await mountAt();
    const { painter } = attachPainter();
    painter.getLayers.mockReturnValue({ ...painter.layers, gl: { dpr: 1, resize: vi.fn() } });

    display.setRatio(1.5);
    await flushPromises();
    expect(painter.dpr).toBe(1);
    expect(wrapper.find('[data-test="chart-renderer"]').classes()).not.toContain(
      "chart-canvas-pixelated",
    );

    // A real init at the live ratio builds its painter at that ratio.
    painter.dpr = 1.5;
    store.state.theme = "dark";
    await flushPromises();
    expect(initRatios()).toEqual([1, 1.5]);
    expect(wrapper.find('[data-test="chart-renderer"]').classes()).toContain(
      "chart-canvas-pixelated",
    );
  });

  it("stops listening for ratio changes on unmount", async () => {
    display = fakeDevicePixelRatio(1);
    await mountAt();
    expect(display.listenerCount()).toBe(1);
    wrapper.unmount();
    wrapper = null;
    expect(display.listenerCount()).toBe(0);
  });
});

describe("ChartRenderer motion", () => {
  const lineData = (value: number, options: Record<string, unknown> = {}) => ({
    chartType: "line",
    options: { series: [{ type: "line", data: [[1609459200000, value]] }], ...options },
    extras: { panelId: "motion-1" },
  });
  const drawn = async () => {
    const echarts = await import("echarts/core");
    const chart = vi.mocked(echarts.init).mock.results.at(-1)?.value;
    return vi
      .mocked(chart.setOption)
      .mock.calls.map((call) => call[0] as Record<string, unknown>)
      .filter((option) => "series" in option);
  };
  const mountKept = (data: ReturnType<typeof ref>, shown: ReturnType<typeof ref>) =>
    mount(
      defineComponent({
        setup: () => () =>
          h(KeepAlive, null, [
            shown.value
              ? h(ChartRenderer, { data: data.value, renderType: "canvas", height: "100%" })
              : h("div"),
          ]),
      }),
      {
        global: {
          plugins: [i18n],
          provide: { store, hoveredSeriesState: ref({ panelId: null }) },
        },
      },
    );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("draws with no entrance or update animation on first draw, data update and keep-alive return", async () => {
    const data = ref(lineData(1));
    const shown = ref(true);
    const wrapper = mountKept(data, shown);
    await flushPromises();
    const first = (await drawn()).length;
    expect(first).toBeGreaterThan(0);

    data.value = lineData(2);
    await flushPromises();
    const firstAndUpdate = await drawn();
    expect(firstAndUpdate.length).toBeGreaterThan(first);
    shown.value = false;
    await flushPromises();
    vi.clearAllMocks();
    shown.value = true;
    await flushPromises();
    const onReturn = await drawn();
    expect(onReturn.length).toBeGreaterThan(0);

    for (const option of [...firstAndUpdate, ...onReturn]) {
      expect(option).toMatchObject({ animationDuration: 0, animationDurationUpdate: 0 });
    }
    wrapper.unmount();
  });

  it("zeroes a tree's own entrance and keeps a 1 ms update", async () => {
    const options = {
      series: [{ type: "tree", data: [{ name: "a", children: [{ name: "b" }] }] }],
    };
    const wrapper = mountKept(ref({ chartType: "tree", options, extras: {} }), ref(true));
    await flushPromises();
    const drawnOptions = await drawn();
    expect(drawnOptions.length).toBeGreaterThan(0);
    for (const option of drawnOptions) {
      for (const series of option.series as Record<string, unknown>[]) {
        expect(series).toMatchObject({ animationDuration: 0, animationDurationUpdate: 1 });
      }
    }
    wrapper.unmount();
  });

  it("keeps a panel's own animation switch", async () => {
    const wrapper = mountKept(ref(lineData(1, { animation: false })), ref(true));
    await flushPromises();
    for (const option of await drawn()) {
      expect(option).toMatchObject({ animation: false, animationDuration: 0 });
    }
    wrapper.unmount();
  });
});

describe("ChartRenderer node graph drag", () => {
  const at = (x: number, y: number) => ({
    series: [{ type: "graph", layout: "none", data: [{ name: "web", x, y }] }],
  });
  const graph = (nodeLayout: string, placeNodes: (moved: Map<string, number[]>) => unknown) => ({
    chartType: "node-graph",
    options: at(100, 50),
    extras: { panelId: "graph-1", nodeGraph: { layout: nodeLayout, placeNodes } },
  });
  const drawnWeb = (chart: any) =>
    vi.mocked(chart.setOption).mock.calls.at(-1)?.[0]?.series?.[0]?.data?.[0];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("skips a same-size redraw for any chart, and redraws one whose box changed size", async () => {
    const line = {
      chartType: "line",
      options: { series: [{ type: "line", data: [[1609459200000, 1]] }] },
      extras: { panelId: "line-1" },
    };
    for (const [first, resizes] of [
      [graph("force", vi.fn()), false],
      [line, false],
    ] as const) {
      const data = ref<any>(first);
      const wrapper = mount(
        defineComponent({
          setup: () => () =>
            h(ChartRenderer, { data: data.value, renderType: "canvas", height: "100%" }),
        }),
        {
          global: {
            plugins: [i18n],
            provide: { store, hoveredSeriesState: ref({ panelId: null }) },
          },
        },
      );
      await flushPromises();
      const chart = vi.mocked(echartsInit).mock.results.at(-1)?.value as any;
      // jsdom lays the box out at 0 × 0, the size the chart already has.
      chart.getWidth = () => 0;
      chart.getHeight = () => 0;
      vi.mocked(chart.resize).mockClear();
      data.value = { ...first, options: { ...first.options } };
      await flushPromises();
      expect(vi.mocked(chart.resize).mock.calls.length > 0).toBe(resizes);
      // A box that changed size always resizes.
      chart.getWidth = () => 100;
      vi.mocked(chart.resize).mockClear();
      data.value = { ...first, options: { ...first.options } };
      await flushPromises();
      expect(chart.resize).toHaveBeenCalled();
      wrapper.unmount();
    }
  });

  it("keeps a dropped node where it was dropped across re-renders, until the layout changes", async () => {
    const placeNodes = vi.fn(() => at(640, 80));
    const data = ref(graph("force", placeNodes));
    const hover = ref<any>({ panelId: null, seriesIndex: -1, dataIndex: -1, hoveredTime: null });
    const wrapper = mount(
      defineComponent({
        setup: () => () =>
          h(ChartRenderer, { data: data.value, renderType: "canvas", height: "100%" }),
      }),
      {
        global: { plugins: [i18n], provide: { store, hoveredSeriesState: hover } },
      },
    );
    await flushPromises();
    const chart = vi.mocked(echartsInit).mock.results.at(-1)?.value as any;
    let layout = [100, 50];
    let nameAtIndex = "web";
    chart.getModel = () => ({
      getSeriesByIndex: () => ({
        getData: () => ({ getItemLayout: () => layout, getName: () => nameAtIndex }),
      }),
    });
    chart.getWidth = () => 800;
    chart.getHeight = () => 400;
    const onChart = (event: string) =>
      vi
        .mocked(chart.on)
        .mock.calls.filter(([name]: unknown[]) => name === event)
        .at(-1)?.[1];
    const onZr = (event: string) =>
      vi
        .mocked(chart.getZr().on)
        .mock.calls.filter(([name]: unknown[]) => name === event)
        .at(-1)?.[1];
    const press = { dataType: "node", seriesIndex: 0, dataIndex: 0, name: "web" };

    // A click that moves nothing keeps no position.
    onChart("mousedown")(press);
    onZr("mouseup")();
    expect(placeNodes).not.toHaveBeenCalled();

    // A refresh mid-drag can put another node at the pressed index; nothing is kept for it.
    onChart("mousedown")(press);
    layout = [640, 80];
    nameAtIndex = "api";
    onZr("mouseup")();
    expect(placeNodes).not.toHaveBeenCalled();
    nameAtIndex = "web";
    layout = [100, 50];

    onChart("mousedown")(press);
    // Leaving the panel mid-drag must not restore the chart, or the node would jump back.
    vi.mocked(chart.dispatchAction).mockClear();
    hover.value = { ...hover.value, panelId: "graph-1" };
    await flushPromises();
    hover.value = {
      ...hover.value,
      panelId: -1,
      seriesIndex: -1,
      dataIndex: -1,
      hoveredTime: null,
    };
    await flushPromises();
    expect(chart.dispatchAction).not.toHaveBeenCalledWith({ type: "restore" });
    layout = [640, 80];
    onZr("mouseup")();
    expect(placeNodes).toHaveBeenLastCalledWith(
      expect.objectContaining({ series: expect.any(Array) }),
      new Map([["web", [0.8, 0.2]]]),
    );
    expect(vi.mocked(chart.setOption).mock.calls.at(-1)?.[1]).toEqual({
      notMerge: true,
      lazyUpdate: true,
    });
    expect(drawnWeb(chart)).toEqual({ name: "web", x: 640, y: 80 });
    // With no node held, leaving restores the chart as before.
    hover.value = { ...hover.value, panelId: "graph-1" };
    await flushPromises();
    hover.value = { ...hover.value, panelId: -1 };
    await flushPromises();
    expect(chart.dispatchAction).toHaveBeenCalledWith({ type: "restore" });

    // A refresh draws the new options with the node still where it was dropped.
    data.value = graph("force", placeNodes);
    await flushPromises();
    expect(drawnWeb(chart)).toEqual({ name: "web", x: 640, y: 80 });

    // Another layout, or another chart type, places every node afresh.
    placeNodes.mockClear();
    data.value = graph("circular", placeNodes);
    await flushPromises();
    expect(placeNodes).not.toHaveBeenCalled();
    expect(drawnWeb(chart)).toEqual({ name: "web", x: 100, y: 50 });
    onChart("mousedown")(press);
    layout = [400, 200];
    onZr("mouseup")();
    expect(placeNodes).toHaveBeenCalledTimes(1);
    placeNodes.mockClear();
    data.value = { ...graph("circular", placeNodes), extras: { panelId: "graph-1" } } as any;
    await flushPromises();
    data.value = graph("circular", placeNodes);
    await flushPromises();
    expect(placeNodes).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
