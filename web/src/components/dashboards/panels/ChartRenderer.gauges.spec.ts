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

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import * as echarts from "echarts/core";
import ChartRenderer from "./ChartRenderer.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { convertPanelData } from "@/utils/dashboard/convertPanelData";

vi.mock("@/utils/dashboard/convertCustomChartData", () => ({
  prepareCustomChartRun: vi.fn(),
  validateUserCode: vi.fn(() => null),
}));

const WIDTH = 800;
const HEIGHT = 400;

const zoStore = {
  state: {
    theme: "light",
    timezone: "UTC",
    zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 1000 },
    selectedOrganization: { identifier: "default" },
  },
};

const panel = (type: string, config: Record<string, unknown> = {}) => ({
  id: "p",
  type,
  queryType: "sql",
  queries: [
    {
      query: "SELECT 1",
      customQuery: false,
      fields: {
        stream: "default",
        stream_type: "logs",
        x: [{ label: "Service", alias: "x_axis_1", column: "service", args: [] }],
        y: [
          {
            label: "Count",
            alias: "y_axis_1",
            column: "_timestamp",
            functionName: "count",
            aggregationFunction: "count",
            args: [{ type: "field", value: { field: "_timestamp" } }],
          },
        ],
        z: [],
        breakdown: [],
      },
      config: { min: 0, max: 200, range_mode: "fixed" },
    },
  ],
  config: { show_legends: true, unit: "default", decimals: 0, ...config },
});

// Rows come back in name order, so the 3rd row (index 2) is billing at 150 of 200.
const rows = [
  { x_axis_1: "api", y_axis_1: 50 },
  { x_axis_1: "auth", y_axis_1: 100 },
  { x_axis_1: "billing", y_axis_1: 150 },
  { x_axis_1: "cart", y_axis_1: 175 },
];

const sqlMetadata = {
  queries: [
    {
      query: "SELECT 1",
      startTime: 1704067200000000,
      endTime: 1704070800000000,
      timeRangeGap: { seconds: 0, periodAsStr: "" },
      panelQueryIndex: 0,
    },
  ],
};

const convertPanel = async (schema: any, data: any[], metadata: any) =>
  (await convertPanelData(
    schema,
    data,
    zoStore,
    { value: { offsetWidth: WIDTH, offsetHeight: HEIGHT } },
    { value: null },
    { value: [] },
    metadata,
    { height: `${HEIGHT}px` },
    { value: [] },
    false,
  )) as any;

const convert = (type: string, config: Record<string, unknown> = {}, data = rows) =>
  convertPanel(panel(type, config), [data], sqlMetadata);

// PromQL keeps the series in response order: api 70, web 25, db 3.
const promqlBarGauge = () =>
  convertPanel(
    {
      id: "pq",
      type: "bar-gauge",
      queryType: "promql",
      queries: [
        {
          query: "sum by (job) (up)",
          customQuery: true,
          fields: { stream: "up", stream_type: "metrics", x: [], y: [], z: [], breakdown: [] },
          config: { promql_legend: "{job}", min: 0, max: 100, range_mode: "fixed" },
        },
      ],
      config: { show_legends: true, unit: "default", decimals: 0 },
    },
    [
      {
        resultType: "matrix",
        result: [
          { metric: { job: "api" }, values: [[1704067200, "70"]] },
          { metric: { job: "web" }, values: [[1704067200, "25"]] },
          { metric: { job: "db" }, values: [[1704067200, "3"]] },
        ],
      },
    ],
    null,
  );

describe("ChartRenderer right-click on gauges and bar gauges", () => {
  let wrapper: any;

  beforeAll(() => {
    // jsdom lays nothing out, so the chart box is given a real size.
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => WIDTH,
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => HEIGHT,
    });
    global.IntersectionObserver = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }) as any;
  });

  afterEach(() => wrapper?.unmount());

  const mountChart = async (data: any, props: Record<string, unknown> = {}) => {
    wrapper = mount(ChartRenderer, {
      props: { data, renderType: "svg", height: "100%", ...props },
      attachTo: document.body,
      global: {
        plugins: [i18n],
        provide: {
          store,
          hoveredSeriesState: { value: { panelId: -1 }, setIndex: vi.fn() },
        },
      },
    });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const el = wrapper.find('[data-test="chart-renderer"]').element as HTMLElement;
    return echarts.getInstanceByDom(el) as any;
  };

  // A real right-click reaches zrender's layer first, then bubbles to the chart's own listener.
  const rightClick = async (chart: any, [x, y]: number[], target?: Element) => {
    const event = new MouseEvent("contextmenu", {
      clientX: x,
      clientY: y,
      bubbles: true,
      cancelable: true,
    });
    const before = wrapper.emitted("domcontextmenu")?.length ?? 0;
    (target ?? chart.getZr().painter.getViewportRoot()).dispatchEvent(event);
    // jsdom honours a preventDefault made after dispatch, so this reading is the in-listener one.
    const preventedInListener = event.defaultPrevented;
    await flushPromises();
    const emitted = (wrapper.emitted("domcontextmenu") ?? []).slice(before).map((e: any) => e[0]);
    return { prevented: event.defaultPrevented, preventedInListener, emitted };
  };

  describe("a bar gauge row", () => {
    // A horizontal bar gauge plots fill (0-1) on x against the row on y.
    const rowPixel = (chart: any, row: number, fill: number) =>
      chart.convertToPixel({ gridIndex: 0 }, [fill, row]);

    it("offers the row's own value from its grey track, not the row's position", async () => {
      const chart = await mountChart(await convert("bar-gauge"));

      const { prevented, emitted } = await rightClick(chart, rowPixel(chart, 2, 0.9));

      expect(prevented).toBe(true);
      expect(emitted).toEqual([expect.objectContaining({ value: 150 })]);
    });

    it("offers the row's own value from its value text past the track", async () => {
      const chart = await mountChart(await convert("bar-gauge"));
      const [, y] = rowPixel(chart, 3, 0);

      const { emitted } = await rightClick(chart, [WIDTH - 10, y]);

      expect(emitted).toEqual([expect.objectContaining({ value: 175 })]);
    });

    it("offers the row's own value from its coloured bar, not the 0-1 fill it is drawn at", async () => {
      const chart = await mountChart(await convert("bar-gauge"));

      const { emitted } = await rightClick(chart, rowPixel(chart, 2, 0.3));

      expect(emitted).toEqual([expect.objectContaining({ value: 150, dataIndex: 2 })]);
    });

    it("offers a vertical bar's own value from its track, not a 0-1 fill", async () => {
      const chart = await mountChart(
        await convert("bar-gauge", { bar_gauge_orientation: "vertical" }),
      );

      const { emitted } = await rightClick(chart, chart.convertToPixel({ gridIndex: 0 }, [2, 0.9]));

      expect(emitted).toEqual([expect.objectContaining({ value: 150 })]);
    });

    it("offers a PromQL row's own value from its grey track", async () => {
      const data = await promqlBarGauge();
      expect(data.chartType).toBe("bar-gauge");
      const chart = await mountChart(data);

      const { emitted } = await rightClick(chart, rowPixel(chart, 1, 0.9));

      expect(emitted).toEqual([expect.objectContaining({ value: 25 })]);
    });

    it("offers no threshold past the last row, and the browser keeps its own menu", async () => {
      const chart = await mountChart(await convert("bar-gauge"));

      const { prevented, emitted } = await rightClick(chart, [WIDTH / 2, HEIGHT - 2]);

      expect(emitted).toEqual([]);
      expect(prevented).toBe(false);
    });
  });

  describe("a gauge dial", () => {
    // The 2nd dial (auth) sits in the top-right cell of the 2x2 grid.
    const dial = (chart: any, index = 1) => {
      const series = chart.getOption().series[index];
      return {
        cx: (parseFloat(series.center[0]) / 100) * WIDTH,
        cy: (parseFloat(series.center[1]) / 100) * HEIGHT,
        r: parseFloat(series.radius),
        arc: Number(series.progress.width),
      };
    };
    const withoutEvent = (point: any) => ({ ...point, event: undefined });

    it("opens the dial's point menu from its centre number, as its arc does", async () => {
      const chart = await mountChart(await convert("gauge"), { contextMenuPoints: true });
      const { cx, cy, r, arc } = dial(chart);

      // 100 of 0-200 fills the arc from its start (205 degrees) to 12 o'clock, so 9 o'clock is well inside it.
      const fromArc = await rightClick(chart, [cx - r + arc / 2, cy]);
      const fromCentre = await rightClick(chart, [cx, cy]);

      expect(fromArc.emitted).toHaveLength(1);
      expect(fromCentre.preventedInListener).toBe(true);
      expect(fromCentre.emitted).toHaveLength(1);
      const [arcEvent] = fromArc.emitted;
      const [centreEvent] = fromCentre.emitted;
      // Only ECharts' own event names the shape it hit, so the arc event is not the stand-in.
      expect(arcEvent.point.event.target).toBeTruthy();
      expect(centreEvent.point.event.target).toBeUndefined();
      expect(centreEvent).toMatchObject({
        x: cx,
        y: cy,
        seriesIndex: 1,
        dataIndex: 0,
        alertable: false,
      });
      expect(withoutEvent(centreEvent.point)).toEqual(withoutEvent(arcEvent.point));
      expect(centreEvent.point).toMatchObject({ seriesIndex: 1, name: "auth" });
    });

    it("opens the dial's point menu from its title under the value", async () => {
      const chart = await mountChart(await convert("gauge"), { contextMenuPoints: true });
      const { cx, cy, r } = dial(chart, 3);

      const { emitted } = await rightClick(chart, [cx, cy + 0.7 * r]);

      expect(emitted).toEqual([
        expect.objectContaining({
          seriesIndex: 3,
          point: expect.objectContaining({ name: "cart" }),
        }),
      ]);
    });

    it("opens the dial's point menu from the ends of a title wider than the dial", async () => {
      const long = rows.map((row, index) =>
        index === 1 ? { ...row, x_axis_1: "payment-service-eu-west" } : row,
      );
      const chart = await mountChart(await convert("gauge", {}, long), {
        contextMenuPoints: true,
      });
      const { cx, cy, r } = dial(chart);
      const titleY = cy + 0.7 * r;
      // At the title's height the disc is only 2 * 0.71 * r wide, so these clicks miss the disc.
      const ends = [cx - 0.9 * r, cx + 0.9 * r];
      expect(Math.hypot(ends[0] - cx, titleY - cy)).toBeGreaterThan(r);

      for (const x of ends) {
        const { emitted } = await rightClick(chart, [x, titleY]);
        expect(emitted).toEqual([
          expect.objectContaining({
            seriesIndex: 1,
            point: expect.objectContaining({ name: "payment-service-eu-west" }),
          }),
        ]);
      }
    });

    it("leaves the browser's menu on the dial's tooltip, so its text can be copied", async () => {
      const chart = await mountChart(await convert("gauge"), { contextMenuPoints: true });
      const { cx, cy, r, arc } = dial(chart);
      chart.dispatchAction({ type: "showTip", x: cx - r + arc / 2, y: cy });
      await flushPromises();
      const root = chart.getZr().painter.getViewportRoot();
      const tooltip = [...chart.getDom().children].find((el: Element) => el !== root);
      expect(tooltip?.textContent).toContain("auth");

      const { prevented, emitted } = await rightClick(chart, [cx, cy], tooltip);

      expect(emitted).toEqual([]);
      expect(prevented).toBe(false);
    });

    it("leaves the browser's menu between dials", async () => {
      const chart = await mountChart(await convert("gauge"), { contextMenuPoints: true });

      const { prevented, emitted } = await rightClick(chart, [WIDTH / 2, HEIGHT / 2]);

      expect(emitted).toEqual([]);
      expect(prevented).toBe(false);
    });

    it("leaves the browser's menu at the centre where the point menu is off", async () => {
      const chart = await mountChart(await convert("gauge"));
      const { cx, cy } = dial(chart);

      const { prevented, emitted } = await rightClick(chart, [cx, cy]);

      expect(emitted).toEqual([]);
      expect(prevented).toBe(false);
    });

    it("names the dial, not a silent overlay drawn over it", async () => {
      // No needle, so only the arc is a hit target, as on the panel's own dials.
      const ring = { center: ["50%", "50%"], radius: "40%", pointer: { show: false } };
      const chart = await mountChart(
        {
          options: {
            series: [
              {
                ...ring,
                type: "gauge",
                silent: true,
                progress: { show: false },
                data: [{ value: 1 }],
              },
              {
                ...ring,
                type: "gauge",
                progress: { show: true },
                data: [{ name: "api", value: 50 }],
              },
            ],
          },
        },
        { contextMenuPoints: true },
      );

      const { emitted } = await rightClick(chart, [WIDTH / 2, HEIGHT / 2]);

      expect(emitted).toEqual([
        expect.objectContaining({
          seriesIndex: 1,
          point: expect.objectContaining({ name: "api" }),
        }),
      ]);
    });
  });

  it("keeps a line's empty-space alert at the cursor with the point menu on", async () => {
    const chart = await mountChart(
      {
        options: {
          xAxis: { type: "value", min: 0, max: 10 },
          yAxis: { type: "value", min: 0, max: 100 },
          series: [{ type: "line", data: [[0, 0]] }],
        },
      },
      { contextMenuPoints: true },
    );
    const at = chart.convertToPixel({ gridIndex: 0 }, [5, 40]);

    const { prevented, emitted } = await rightClick(chart, at);

    expect(prevented).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].value).toBeCloseTo(40);
    expect(emitted[0]).not.toHaveProperty("point");
  });

  it("keeps a horizontal bar chart's empty-space reading, which only a bar gauge replaces", async () => {
    const chart = await mountChart({
      chartType: "h-bar",
      options: {
        xAxis: { type: "value", min: 0, max: 200 },
        yAxis: { type: "category", data: ["api", "auth", "billing"] },
        series: [{ type: "bar", data: [50, 100, 150] }],
      },
    });
    const at = chart.convertToPixel({ gridIndex: 0 }, [190, 2]);

    const { emitted } = await rightClick(chart, at);

    expect(emitted).toEqual([
      { x: at[0], y: at[1], value: chart.convertFromPixel({ gridIndex: 0 }, at)[1] },
    ]);
  });

  it("keeps the browser's menu on a pie's empty space with the point menu on", async () => {
    const chart = await mountChart(
      { options: { series: [{ type: "pie", radius: "30%", data: [{ name: "api", value: 1 }] }] } },
      { contextMenuPoints: true },
    );

    const { prevented, emitted } = await rightClick(chart, [10, 10]);

    expect(emitted).toEqual([]);
    expect(prevented).toBe(false);
  });
});
