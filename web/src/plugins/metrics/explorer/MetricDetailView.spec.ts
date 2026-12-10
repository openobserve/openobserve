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

import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import MetricDetailView from "./MetricDetailView.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { CARD_KIND, baseNameOf } from "@/utils/metrics/metricDefaults";
import { MISC_GROUP_ID } from "@/utils/metrics/prefixGrouping";
import { installFakeIntersectionObserver } from "@/test/unit/helpers/intersectionObserverFake";
import { PreviewCancelledError } from "@/composables/metrics/useMetricsPreviewQueue";
import config from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import { clearAnnouncements } from "@/lib/feedback/RegionStatus/announcer";
import { labelRows } from "@/components/shared/ServiceNameLabel.fixtures";

const drilldownApi = vi.hoisted(() => ({
  getIdentityConfig: vi.fn(),
  getSemanticGroups: vi.fn(),
  correlate: vi.fn(),
}));
vi.mock("@/services/service_streams", () => ({ default: drilldownApi }));

const { getMetricUsage } = vi.hoisted(() => ({ getMetricUsage: vi.fn() }));
vi.mock("@/services/metrics", () => ({ default: { getMetricUsage } }));

const USAGE = {
  dashboards: [{ id: "d1", title: "Board", folder_id: "f1" }],
  alerts: [{ id: "a1", name: "Alert", folder_id: "f2" }],
  slos: [],
  pipelines: [{ id: "p1", name: "Pipe", match: "text" }],
  unparsed: 1,
};
const { openAlertCreation } = vi.hoisted(() => ({ openAlertCreation: vi.fn(() => true) }));
vi.mock("@/composables/alerts/useAlertCreation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/alerts/useAlertCreation")>()),
  useAlertCreation: () => ({ openAlertCreation }),
}));

const card = (name: string, over: Record<string, any> = {}): any => ({
  name,
  familyName: baseNameOf(name),
  cardKind: CARD_KIND.COUNTER_RATE,
  typeFilterBucket: "counter",
  unit: "count-per-sec",
  help: "",
  labels: ["job", "route"],
  ...over,
});

const SELECTED = card("http_server_request_duration_seconds_bucket", {
  cardKind: CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS,
  typeFilterBucket: "histogram",
  unit: "seconds",
});
const ALL = [
  SELECTED,
  card("http_server_request_duration_seconds_sum"),
  card("http_server_request_duration_seconds_count"),
  card("http_server_active_requests", { cardKind: CARD_KIND.GAUGE, typeFilterBucket: "gauge" }),
  ...Array.from({ length: 14 }, (_, i) => card(`http_server_extra_${i}_total`)),
  card("node_load1", { cardKind: CARD_KIND.GAUGE }),
];

const SERIES = { resultType: "matrix", result: [{ metric: {}, values: [[1, "1"]] }] };

const OPageHeaderStub = {
  name: "OPageHeader",
  props: ["title", "subtitle", "back"],
  template: `
    <header>
      <button data-test="detail-back" @click="back.onClick()" />
      <h1>{{ title }}</h1>
      <slot name="title-trail" />
      <slot name="actions" />
    </header>
  `,
};

const runQuery = vi.fn();
/** The exprs whose request the view has abandoned through its signal. */
const cancelled = () =>
  runQuery.mock.calls.filter(([, signal]) => signal?.aborted).map(([expr]) => expr);

/** The grid's default query for a metric, as the explorer resolves it. */
const chartOf = (c: any) => ({
  queries: [{ expr: `rate(${c.name}[4m])` }],
  chartType: "line",
  unit: c.unit,
  bucketUnit: null,
});

const mountView = (
  props: Record<string, any> = {},
  {
    realHeader = false,
    stubs = {} as Record<string, any>,
    attachTo,
  }: { realHeader?: boolean; stubs?: Record<string, any>; attachTo?: HTMLElement } = {},
) =>
  mount(MetricDetailView, {
    attachTo,
    props: {
      card: SELECTED,
      metricName: SELECTED.name,
      loading: false,
      tab: null,
      breakdownLabel: null,
      overview: {
        queries: [{ expr: "sum by (le) (rate(x[4m]))", legendTemplate: "{le}" }],
        chartType: "heatmap",
        unit: "count-per-sec",
        bucketUnit: "seconds",
      },
      isFavorite: false,
      allCards: ALL,
      labelsByStream: {},
      prefixOf: (name: string) => (name.startsWith("http_server") ? "http_server" : MISC_GROUP_ID),
      familyOf: (name: string) => baseNameOf(name),
      filters: [],
      timeRange: { start_time: 1, end_time: 2 },
      rateWindow: "4m",
      panelRateWindow: "$__rate_interval",
      nanGuard: false,
      color: "#000",
      runQuery,
      chartOf,
      colorOf: () => "#000",
      ...props,
    },
    global: {
      plugins: [i18n, store],
      stubs: {
        ...(realHeader ? {} : { OPageHeader: OPageHeaderStub }),
        ...stubs,
        MetricBreakdown: {
          name: "MetricBreakdown",
          props: [
            "variant",
            "panelQueries",
            "runQuery",
            "compare",
            "stepSeconds",
            "forecast",
            "retryToken",
            "announces",
          ],
          template: "<div data-test='breakdown-stub' />",
        },
        MetricCardChart: {
          name: "MetricCardChart",
          props: [
            "results",
            "queries",
            "color",
            "chartType",
            "unit",
            "timeRange",
            "injectedExemplars",
            "allowAlertCreation",
            "shifted",
            "stepSeconds",
            "forecast",
          ],
          template: "<div />",
        },
      },
    },
  });

const tabNames = (wrapper: VueWrapper<any>) =>
  wrapper.findAllComponents({ name: "OTab" }).map((tab) => tab.props("name"));

describe("MetricDetailView", () => {
  let wrapper: VueWrapper<any>;

  beforeEach(() => {
    vi.clearAllMocks();
    runQuery.mockResolvedValue(SERIES);
    getMetricUsage.mockResolvedValue({ data: USAGE });
  });

  afterEach(() => wrapper?.unmount());

  it("shows a loading state until the schemas are in", () => {
    wrapper = mountView({ loading: true });
    expect(wrapper.find('[data-test="metrics-detail-loading"]').exists()).toBe(true);
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("says so when the metric in the URL does not exist", () => {
    wrapper = mountView({ card: null, metricName: "gone_total" });
    expect(wrapper.find('[data-test="metrics-detail-not-found"]').exists()).toBe(true);
  });

  describe("overview", () => {
    it("charts the card's current query, ⚙ override included, at full width", async () => {
      wrapper = mountView();
      await flushPromises();
      expect(runQuery).toHaveBeenCalledWith("sum by (le) (rate(x[4m]))", expect.any(AbortSignal));
      const chart = wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart.props("results")).toEqual([SERIES]);
    });

    it("draws the dashboard panel line on the chart's top edge, not a corner spinner, on first load and refresh", async () => {
      let first!: (value: any) => void;
      runQuery.mockImplementationOnce(() => new Promise((resolve) => (first = resolve)));
      wrapper = mountView();
      await flushPromises();
      const overview = wrapper.find('[data-test="metrics-detail-overview"]');
      const line = () => overview.findComponent({ name: "LoadingProgress" });
      expect(line().element).toBe(overview.element.firstElementChild);
      expect(line().props()).toMatchObject({
        loading: true,
        loadingProgressPercentage: 0,
        indeterminate: false,
      });

      first(SERIES);
      await flushPromises();
      expect(line().props("loading")).toBe(false);

      let answer!: (value: any) => void;
      runQuery.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      await wrapper.setProps({ timeRange: { start_time: 2, end_time: 3 } });
      await flushPromises();
      expect(line().props("loading")).toBe(true);
      expect(wrapper.findComponent({ name: "MetricCardChart" }).props("results")).toEqual([SERIES]);
      expect(wrapper.find('[data-test="metrics-detail-overview-refreshing"]').exists()).toBe(false);

      answer(SERIES);
      await flushPromises();
      expect(line().props("loading")).toBe(false);
    });

    it("queries once per window, not again when the card is rebuilt unchanged", async () => {
      wrapper = mountView();
      await flushPromises();
      expect(runQuery).toHaveBeenCalledTimes(1);

      // A refresh reloads the stream list first, rebuilding every card before the window moves.
      await wrapper.setProps({
        card: { ...SELECTED },
        allCards: [...ALL],
        overview: {
          ...wrapper.props("overview"),
          queries: [{ expr: "sum by (le) (rate(x[4m]))" }],
        },
      });
      await flushPromises();
      expect(runQuery).toHaveBeenCalledTimes(1);

      // Refreshing an absolute window hands over an equal but new range: it still re-queries.
      await wrapper.setProps({ timeRange: { start_time: 1, end_time: 2 } });
      await flushPromises();
      expect(runQuery).toHaveBeenCalledTimes(2);
    });

    it("asks again when something else cancels the overview query, and charts the answer", async () => {
      runQuery.mockRejectedValueOnce(new PreviewCancelledError("k"));
      wrapper = mountView();
      await flushPromises();
      expect(runQuery).toHaveBeenCalledTimes(2);
      expect(wrapper.findComponent({ name: "MetricCardChart" }).props("results")).toEqual([SERIES]);
    });

    it("cancels the overview query when the view closes", async () => {
      runQuery.mockImplementation(() => new Promise(() => {}));
      wrapper = mountView();
      await flushPromises();
      wrapper.unmount();
      expect(cancelled()).toEqual(["sum by (le) (rate(x[4m]))"]);
    });

    it("keeps the overview chart through a refresh, on the range its samples were queried for", async () => {
      const NEXT = { resultType: "matrix", result: [{ metric: {}, values: [[2, "2"]] }] };
      wrapper = mountView();
      await flushPromises();
      let answer!: (value: any) => void;
      runQuery.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));

      await wrapper.setProps({ timeRange: { start_time: 1, end_time: 3 } });
      await flushPromises();
      const chart = () => wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart().props("results")).toEqual([SERIES]);
      expect(chart().props("timeRange")).toEqual({ start_time: 1, end_time: 2 });

      answer(NEXT);
      await flushPromises();
      expect(chart().props("results")).toEqual([NEXT]);
      expect(chart().props("timeRange")).toEqual({ start_time: 1, end_time: 3 });
    });
  });

  describe("compare to", () => {
    const HOUR_US = 3_600_000_000;
    const DAY_US = 24 * HOUR_US;
    const WINDOW = { start_time: 10 * DAY_US, end_time: 10 * DAY_US + HOUR_US };
    const LINE = {
      queries: [{ expr: "sum(rate(x[4m]))" }, { expr: "max(rate(x[4m]))" }],
      chartType: "line",
      unit: "count-per-sec",
      bucketUnit: null,
    };
    const selectStub = {
      OSelect: {
        name: "OSelect",
        props: ["modelValue", "options"],
        emits: ["update:modelValue"],
        template: "<div v-bind='$attrs' />",
      },
    };
    const compareSelect = (wrapper: VueWrapper<any>) =>
      wrapper
        .findAllComponents({ name: "OSelect" })
        .find((c) => c.attributes("data-test") === "metrics-detail-compare");

    it("runs each expression once more over the shifted window and hands the twins to the chart", async () => {
      wrapper = mountView({ overview: LINE, timeRange: WINDOW, compare: "1d", stepSeconds: 30 });
      await flushPromises();

      const shiftedWindow = { start: WINDOW.start_time - DAY_US, end: WINDOW.end_time - DAY_US };
      expect(runQuery.mock.calls.map(([expr, , , opts]) => [expr, opts?.window])).toEqual([
        ["sum(rate(x[4m]))", undefined],
        ["max(rate(x[4m]))", undefined],
        ["sum(rate(x[4m]))", shiftedWindow],
        ["max(rate(x[4m]))", shiftedWindow],
      ]);
      const chart = wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart.props("results")).toEqual([SERIES, SERIES]);
      expect(chart.props("stepSeconds")).toBe(30);
      expect(chart.props("shifted")).toEqual([
        { result: SERIES, gapMs: DAY_US / 1000, periodAsStr: "1 day ago", parentIndex: 0 },
        { result: SERIES, gapMs: DAY_US / 1000, periodAsStr: "1 day ago", parentIndex: 1 },
      ]);
      expect(wrapper.findComponent({ name: "MetricBreakdown" }).props("compare")).toEqual({
        gapMs: DAY_US / 1000,
        periodAsStr: "1 day ago",
      });
    });

    it("keeps the drawn chart's own step through a refresh, until the new results land", async () => {
      wrapper = mountView({ overview: LINE, timeRange: WINDOW, compare: "1d", stepSeconds: 30 });
      await flushPromises();
      const answers: Array<(value: any) => void> = [];
      runQuery.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));

      const wider = { start_time: WINDOW.start_time - HOUR_US, end_time: WINDOW.end_time };
      await wrapper.setProps({ timeRange: wider, stepSeconds: 60 });
      await flushPromises();
      const chart = () => wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart().props("stepSeconds")).toBe(30);

      answers.forEach((answer) => answer(SERIES));
      await flushPromises();
      expect(chart().props("stepSeconds")).toBe(60);
    });

    it("re-queries the overview when only its step is aligned, keeping the drawn chart", async () => {
      wrapper = mountView({ overview: LINE, timeRange: WINDOW, stepSeconds: 72 });
      await flushPromises();
      const calls = runQuery.mock.calls.length;
      runQuery.mockImplementation(() => new Promise(() => {}));
      await wrapper.setProps({ stepSeconds: 120 });
      await flushPromises();
      expect(runQuery.mock.calls.length).toBeGreaterThan(calls);
      expect(wrapper.findComponent({ name: "MetricCardChart" }).props("stepSeconds")).toBe(72);
    });

    it("charts the earlier period when only it has samples", async () => {
      const EMPTY = { resultType: "matrix", result: [] };
      runQuery.mockImplementation((_expr: string, _signal: AbortSignal, _card: any, opts: any) =>
        Promise.resolve(opts?.window ? SERIES : EMPTY),
      );
      wrapper = mountView({ overview: LINE, timeRange: WINDOW, compare: "1d" });
      await flushPromises();
      expect(wrapper.findComponent({ name: "MetricCardChart" }).exists()).toBe(true);
    });

    it("runs each expression once without a comparison", async () => {
      wrapper = mountView({ overview: LINE, timeRange: WINDOW });
      await flushPromises();
      expect(runQuery).toHaveBeenCalledTimes(2);
      expect(wrapper.findComponent({ name: "MetricCardChart" }).props("shifted")).toEqual([]);
      expect(wrapper.findComponent({ name: "MetricBreakdown" }).props("compare")).toBeNull();
    });

    it("offers Off and three offsets, and asks for the chosen one", async () => {
      wrapper = mountView({ overview: LINE, timeRange: WINDOW }, { stubs: selectStub });
      const select = compareSelect(wrapper)!;
      expect(select.props("options").map((o: any) => o.value)).toEqual(["off", "1h", "1d", "1w"]);
      expect(select.props("modelValue")).toBe("off");
      await select.vm.$emit("update:modelValue", "1w");
      await select.vm.$emit("update:modelValue", "off");
      expect(wrapper.emitted("update:compare")).toEqual([["1w"], [null]]);
    });

    it("keeps the chart controls in a row of their own, out of the page header", async () => {
      wrapper = mountView({ overview: LINE, timeRange: WINDOW }, { stubs: selectStub });
      const select = compareSelect(wrapper)!;
      expect(select.element.closest("header")).toBeNull();
      expect(select.element.closest('[data-test="metrics-detail-chart-options"]')).not.toBeNull();
    });

    it.each([
      ["metrics-detail-compare", "Compare to", "1 day ago"],
      ["metrics-detail-forecast", "Forecast", "Smoothed trend"],
    ])("makes %s one trigger holding its label, value and chevron", async (id, label, option) => {
      wrapper = mountView({ overview: LINE, timeRange: WINDOW });
      await flushPromises();
      const trigger = wrapper.find(`[data-test="${id}-trigger"]`);
      expect(trigger.text()).toContain(label);
      expect(trigger.text()).toContain("Off");
      expect(trigger.attributes("aria-label")).toBe(label);
      expect(trigger.element.parentElement!.querySelector("svg")).not.toBeNull();
      await trigger.trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(trigger.attributes("aria-expanded")).toBe("true");
      expect(document.body.textContent).toContain(option);
    });

    it("names the compared period beside the chart, and says when it has no data", async () => {
      const EMPTY = { resultType: "matrix", result: [] };
      runQuery.mockImplementation((_e: string, _s: any, _c: any, opts: any) =>
        Promise.resolve(opts?.window ? EMPTY : SERIES),
      );
      wrapper = mountView({ overview: LINE, timeRange: WINDOW, compare: "1d", stepSeconds: 30 });
      await flushPromises();
      const key = () => wrapper.find('[data-test="metrics-detail-overlay-key"]');
      expect(key().text()).toContain("No data 1 day ago");

      runQuery.mockImplementation(() => Promise.resolve(SERIES));
      await wrapper.setProps({ compare: "1h" });
      await flushPromises();
      expect(key().text()).toContain("1 hour ago");
      expect(key().text()).not.toContain("No data");
    });

    it("hides the control on a heatmap and charts no comparison there", async () => {
      wrapper = mountView({ compare: "1d", timeRange: WINDOW }, { stubs: selectStub });
      await flushPromises();
      expect(compareSelect(wrapper)).toBeUndefined();
      expect(runQuery).toHaveBeenCalledTimes(1);
    });
  });

  describe("forecast", () => {
    const HOUR_US = 3_600_000_000;
    const WINDOW = { start_time: 100 * HOUR_US, end_time: 101 * HOUR_US };
    const T_S = WINDOW.end_time / 1e6;
    const LINE = {
      queries: [{ expr: "sum(rate(x[4m]))" }, { expr: "max(rate(x[4m]))" }],
      chartType: "line",
      unit: "count-per-sec",
      bucketUnit: null,
    };
    const fit = (expr: string) => ({
      resultType: "vector",
      result: [{ metric: { pod: "a" }, value: [T_S, expr.endsWith(", 0)") ? "1" : "2"] }],
    });
    const selectStub = {
      OSelect: {
        name: "OSelect",
        props: ["modelValue", "options"],
        emits: ["update:modelValue"],
        template: "<div v-bind='$attrs' />",
      },
    };
    const selectNamed = (wrapper: VueWrapper<any>, dataTest: string) =>
      wrapper
        .findAllComponents({ name: "OSelect" })
        .find((c) => c.attributes("data-test") === dataTest);

    beforeEach(() => {
      runQuery.mockImplementation((expr: string, _s: any, _c: any, opts: any) =>
        Promise.resolve(opts?.instantAt ? fit(expr) : SERIES),
      );
    });

    it("asks two instant fits at the range end per expression and draws the line between them", async () => {
      wrapper = mountView({
        overview: LINE,
        timeRange: WINDOW,
        forecast: "linear",
        stepSeconds: 30,
      });
      await flushPromises();

      const instant = runQuery.mock.calls
        .filter(([, , , opts]) => opts?.instantAt)
        .map(([expr, , , opts]) => [expr, opts.instantAt]);
      expect(instant).toEqual([
        ["predict_linear((sum(rate(x[4m])))[3600s:30s], 0)", WINDOW.end_time],
        ["predict_linear((sum(rate(x[4m])))[3600s:30s], 900)", WINDOW.end_time],
        ["predict_linear((max(rate(x[4m])))[3600s:30s], 0)", WINDOW.end_time],
        ["predict_linear((max(rate(x[4m])))[3600s:30s], 900)", WINDOW.end_time],
      ]);
      const forecast = wrapper.findComponent({ name: "MetricCardChart" }).props("forecast");
      expect(forecast.until).toBe(WINDOW.end_time + 900e6);
      expect(forecast.label).toBe("forecast");
      expect(forecast.entries.map((e: any) => e.parentIndex)).toEqual([0, 1]);
      const values = forecast.entries[0].result.result[0].values;
      expect(values[0]).toEqual([T_S, "1"]);
      expect(values.at(-1)).toEqual([T_S + 900, "2"]);
    });

    it("hands Breakdown the same method and horizon, and none while it is off", async () => {
      wrapper = mountView({
        overview: LINE,
        timeRange: WINDOW,
        forecast: "smoothed",
        forecastHorizon: "1h",
        stepSeconds: 30,
      });
      await flushPromises();
      const breakdown = () => wrapper.findComponent({ name: "MetricBreakdown" });
      expect(breakdown().props("forecast")).toEqual({
        method: "smoothed",
        horizon: 3600,
        label: "forecast",
      });

      await wrapper.setProps({ forecast: null });
      expect(breakdown().props("forecast")).toBeNull();
    });

    it("uses the chosen horizon preset", async () => {
      wrapper = mountView({
        overview: LINE,
        timeRange: WINDOW,
        forecast: "smoothed",
        forecastHorizon: "1h",
        stepSeconds: 30,
      });
      await flushPromises();
      const exprs = runQuery.mock.calls
        .filter(([, , , opts]) => opts?.instantAt)
        .map(([expr]) => expr);
      expect(exprs[1]).toBe(
        "predict_linear(holt_winters((sum(rate(x[4m])))[300s:30s], 0.3, 0.1)[3600s:30s], 3600)",
      );
    });

    it("keeps the overview when a forecast query fails, and draws no forecast", async () => {
      runQuery.mockImplementation((expr: string, _s: any, _c: any, opts: any) =>
        opts?.instantAt ? Promise.reject(new Error("timeout")) : Promise.resolve(SERIES),
      );
      wrapper = mountView({
        overview: LINE,
        timeRange: WINDOW,
        forecast: "smoothed",
        stepSeconds: 30,
      });
      await flushPromises();
      const chart = wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart.exists()).toBe(true);
      expect(chart.props("results")).toEqual([SERIES, SERIES]);
      expect(chart.props("forecast")).toBeNull();
    });

    it("draws the chart without waiting for the forecast, and adds it when it lands", async () => {
      const fits: Array<() => void> = [];
      runQuery.mockImplementation((expr: string, _s: any, _c: any, opts: any) =>
        opts?.instantAt
          ? new Promise((resolve) => fits.push(() => resolve(fit(expr))))
          : Promise.resolve(SERIES),
      );
      wrapper = mountView({ overview: LINE, timeRange: WINDOW, stepSeconds: 30 });
      await flushPromises();
      const chart = () => wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart().props("forecast")).toBeNull();

      await wrapper.setProps({ forecast: "smoothed" });
      await flushPromises();
      expect(chart().exists()).toBe(true);
      expect(chart().props("results")).toEqual([SERIES, SERIES]);
      expect(chart().props("forecast")).toBeNull();

      fits.forEach((land) => land());
      await flushPromises();
      expect(chart().props("forecast").entries).toHaveLength(2);
    });

    it("drops the drawn forecast at once when the forecast is switched off", async () => {
      wrapper = mountView({
        overview: LINE,
        timeRange: WINDOW,
        forecast: "linear",
        stepSeconds: 30,
      });
      await flushPromises();
      const chart = () => wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart().props("forecast")).not.toBeNull();
      runQuery.mockImplementation(() => new Promise(() => {}));

      await wrapper.setProps({ forecast: null });
      await flushPromises();
      expect(chart().exists()).toBe(true);
      expect(chart().props("forecast")).toBeNull();
    });

    it("queues its fits after the chart's own queries, and still cancels the rest after one fails", async () => {
      const order: string[] = [];
      const fits: Array<{ signal: AbortSignal; fail: () => void }> = [];
      runQuery.mockImplementation((_expr: string, signal: AbortSignal, _c: any, opts: any) => {
        order.push(opts?.instantAt ? "fit" : "primary");
        if (!opts?.instantAt) return Promise.resolve(SERIES);
        return new Promise((_resolve, reject) =>
          fits.push({ signal, fail: () => reject(new Error("timeout")) }),
        );
      });
      wrapper = mountView({
        overview: LINE,
        timeRange: WINDOW,
        forecast: "linear",
        stepSeconds: 30,
      });
      await flushPromises();
      expect(order.slice(0, 2)).toEqual(["primary", "primary"]);

      fits[0].fail();
      await flushPromises();
      wrapper.unmount();
      expect(fits.slice(1).every((f) => f.signal.aborted)).toBe(true);
    });

    it("queries no forecast while it is off", async () => {
      wrapper = mountView({ overview: LINE, timeRange: WINDOW, stepSeconds: 30 });
      await flushPromises();
      expect(runQuery.mock.calls.some(([, , , opts]) => opts?.instantAt)).toBe(false);
      expect(wrapper.findComponent({ name: "MetricCardChart" }).props("forecast")).toBeNull();
    });

    it("offers the method and the presets the range can train, and asks for the choice", async () => {
      wrapper = mountView(
        { overview: LINE, timeRange: WINDOW, forecast: "linear", stepSeconds: 30 },
        { stubs: selectStub },
      );
      const method = selectNamed(wrapper, "metrics-detail-forecast")!;
      expect(method.props("options").map((o: any) => o.value)).toEqual([
        "off",
        "linear",
        "smoothed",
      ]);
      const horizon = selectNamed(wrapper, "metrics-detail-forecast-horizon")!;
      expect(horizon.props("options").map((o: any) => o.value)).toEqual(["auto", "1h"]);

      await method.vm.$emit("update:modelValue", "smoothed");
      await method.vm.$emit("update:modelValue", "off");
      await horizon.vm.$emit("update:modelValue", "1h");
      await horizon.vm.$emit("update:modelValue", "auto");
      expect(wrapper.emitted("update:forecast")).toEqual([["smoothed"], [null]]);
      expect(wrapper.emitted("update:forecastHorizon")).toEqual([["1h"], [null]]);
    });

    it("explains both methods behind one info button beside the Forecast select", async () => {
      wrapper = mountView({
        overview: LINE,
        timeRange: WINDOW,
        forecast: "smoothed",
        stepSeconds: 30,
      });
      const help = wrapper.find(
        '[data-test="metrics-detail-chart-options"] [data-test="metrics-detail-forecast-help"]',
      );
      expect(help.attributes("aria-label")).toContain("linear projection of a smoothed series");
      expect(help.attributes("aria-label")).toContain("straight line fitted to the visible range");
      expect(wrapper.findAll('[data-test="metrics-detail-forecast-help"]')).toHaveLength(1);
    });

    it("shows the computed horizon instead of a select when only the default applies", () => {
      const quarter = { start_time: WINDOW.end_time - HOUR_US / 4, end_time: WINDOW.end_time };
      wrapper = mountView(
        { overview: LINE, timeRange: quarter, forecast: "linear", stepSeconds: 30 },
        { stubs: selectStub },
      );
      expect(selectNamed(wrapper, "metrics-detail-forecast-horizon")).toBeUndefined();
      expect(wrapper.find('[data-test="metrics-detail-forecast-horizon-auto"]').text()).toContain(
        "3m 45s",
      );
    });

    it("names the forecast beside the chart", async () => {
      wrapper = mountView({
        overview: LINE,
        timeRange: WINDOW,
        forecast: "linear",
        stepSeconds: 30,
      });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-overlay-key"]').text()).toContain("Forecast");
    });

    it("leaves the forecast out of the key when no forecast was drawn", async () => {
      runQuery.mockImplementation((_e: string, _s: any, _c: any, opts: any) =>
        opts?.instantAt ? Promise.reject(new Error("timeout")) : Promise.resolve(SERIES),
      );
      wrapper = mountView({
        overview: LINE,
        timeRange: WINDOW,
        forecast: "linear",
        stepSeconds: 30,
      });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-overlay-key"]').exists()).toBe(false);
    });

    it("offers no forecast on a heatmap or on an info metric", async () => {
      wrapper = mountView(
        { forecast: "linear", timeRange: WINDOW, stepSeconds: 30 },
        { stubs: selectStub },
      );
      await flushPromises();
      expect(selectNamed(wrapper, "metrics-detail-forecast")).toBeUndefined();
      expect(runQuery.mock.calls.some(([, , , opts]) => opts?.instantAt)).toBe(false);
      expect(wrapper.findComponent({ name: "MetricBreakdown" }).props("forecast")).toBeNull();
      wrapper.unmount();

      wrapper = mountView(
        {
          card: { ...SELECTED, cardKind: CARD_KIND.INFO },
          overview: LINE,
          forecast: "linear",
          timeRange: WINDOW,
          stepSeconds: 30,
        },
        { stubs: selectStub },
      );
      await flushPromises();
      expect(selectNamed(wrapper, "metrics-detail-forecast")).toBeUndefined();
      expect(runQuery.mock.calls.some(([, , , opts]) => opts?.instantAt)).toBe(false);
    });
  });

  describe("logs & traces drilldown", () => {
    const button = () => wrapper.find('[data-test="metrics-detail-drilldown"]');
    // A menu trigger marks itself, or an ancestor it wraps, with aria-haspopup.
    const isMenuTrigger = () => {
      for (let el: Element | null = button().element; el; el = el.parentElement) {
        if (el.hasAttribute("aria-haspopup")) return true;
      }
      return false;
    };
    const tooltipText = async () => {
      vi.useFakeTimers();
      await button().element.parentElement!.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true }),
      );
      await vi.advanceTimersByTimeAsync(1000);
      vi.useRealTimers();
      await flushPromises();
      return document.body.textContent ?? "";
    };

    beforeEach(() => {
      (config as any).isCloud = "false";
      drilldownApi.getIdentityConfig.mockResolvedValue({
        data: { sets: [], tracked_alias_ids: [] },
      });
      drilldownApi.getSemanticGroups.mockResolvedValue({ data: [] });
      store.state.zoConfig = { ...store.state.zoConfig, service_streams_enabled: true };
    });

    afterEach(() => {
      (config as any).isEnterprise = "false";
    });

    describe("on an OSS build", () => {
      beforeEach(() => {
        (config as any).isEnterprise = "false";
      });

      it("is visible, disabled and locked, inside a span the tooltip hovers on, with no menu around it", () => {
        wrapper = mountView();
        expect(button().exists()).toBe(true);
        expect(button().attributes("disabled")).toBeDefined();
        expect(button().find('[data-test="metrics-detail-drilldown-lock"]').exists()).toBe(true);
        expect(button().element.parentElement!.tagName).toBe("SPAN");
        expect(
          wrapper
            .findAllComponents({ name: "ODropdown" })
            .some((d) => d.find('[data-test="metrics-detail-drilldown"]').exists()),
        ).toBe(false);
      });

      it("shows the Enterprise tooltip on hover over the span", async () => {
        wrapper = mountView({}, { realHeader: false });
        expect(await tooltipText()).toContain(
          "Logs and traces drilldown is an Enterprise feature.",
        );
      });

      it("cannot be activated: natively disabled, no menu trigger, and asks the server nothing", async () => {
        wrapper = mountView();
        await flushPromises();
        expect((button().element as HTMLButtonElement).disabled).toBe(true);
        expect(isMenuTrigger()).toBe(false);
        for (const target of [button().element, button().element.parentElement!]) {
          target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        }
        await flushPromises();
        expect(document.querySelector('[data-test="metrics-detail-drilldown-menu"]')).toBeNull();
        expect(drilldownApi.getIdentityConfig).not.toHaveBeenCalled();
        expect(drilldownApi.correlate).not.toHaveBeenCalled();
      });
    });

    describe("with Enterprise upsells hidden", () => {
      beforeEach(() => {
        localStorage.clear();
        useHideEnterpriseFeatures().setHidden(false);
      });
      afterEach(() => useHideEnterpriseFeatures().setHidden(false));

      it("keeps the locked button on OSS while the switch is off", () => {
        (config as any).isEnterprise = "false";
        wrapper = mountView();
        expect(button().exists()).toBe(true);
      });

      it("drops the button on OSS while the switch is on", () => {
        (config as any).isEnterprise = "false";
        useHideEnterpriseFeatures().setHidden(true);
        wrapper = mountView();
        expect(button().exists()).toBe(false);
      });

      it("leaves the drilldown button on an Enterprise build while the switch is on", () => {
        (config as any).isEnterprise = "true";
        useHideEnterpriseFeatures().setHidden(true);
        wrapper = mountView();
        expect(button().exists()).toBe(true);
      });
    });

    describe("on an Enterprise build", () => {
      beforeEach(() => {
        (config as any).isEnterprise = "true";
      });

      describe("when the license locks correlation", () => {
        beforeEach(() => {
          store.state.zoConfig = { ...store.state.zoConfig, features: { correlation: "locked" } };
        });
        afterEach(() => {
          store.state.zoConfig = { ...store.state.zoConfig, features: {} };
        });

        it("is disabled with the lock, no menu, and reads nothing", async () => {
          wrapper = mountView();
          await flushPromises();
          expect(button().attributes("disabled")).toBeDefined();
          expect(button().find('[data-test="metrics-detail-drilldown-lock"]').exists()).toBe(true);
          expect(isMenuTrigger()).toBe(false);
          expect(drilldownApi.getIdentityConfig).not.toHaveBeenCalled();
          expect(drilldownApi.getSemanticGroups).not.toHaveBeenCalled();
          expect(drilldownApi.correlate).not.toHaveBeenCalled();
        });
      });

      it("locks the stream items of a locked signal only", async () => {
        wrapper = mountView();
        await flushPromises();
        const vm = wrapper.vm as any;
        expect(vm.isSignalLocked("logs")).toBe(false);
        expect(vm.isSignalLocked("traces")).toBe(false);
        store.state.zoConfig = { ...store.state.zoConfig, features: { traces: "locked" } };
        try {
          expect(vm.isSignalLocked("logs")).toBe(false);
          expect(vm.isSignalLocked("traces")).toBe(true);
          expect(vm.signalLockedReason("traces")).toMatch(/needs traces/i);
        } finally {
          store.state.zoConfig = { ...store.state.zoConfig, features: {} };
        }
      });

      it("is an enabled dropdown trigger when service discovery is on", async () => {
        wrapper = mountView();
        await flushPromises();
        expect(button().attributes("disabled")).toBeUndefined();
        expect(isMenuTrigger()).toBe(true);
        expect(button().find('[data-test="metrics-detail-drilldown-lock"]').exists()).toBe(false);
        expect(
          wrapper
            .findAllComponents({ name: "ODropdown" })
            .some((d) => d.find('[data-test="metrics-detail-drilldown"]').exists()),
        ).toBe(true);
      });

      it("heads the streams menu with the service by its trace name", async () => {
        const row = labelRows.differs;
        drilldownApi.getSemanticGroups.mockResolvedValue({
          data: [{ id: "service", display: "Service", fields: ["service_name"] }],
        });
        drilldownApi.correlate.mockResolvedValue({
          data: {
            ...row,
            matched_dimensions: {},
            additional_dimensions: {},
            related_streams: { logs: [], traces: [], metrics: [], profiles: [] },
          },
        });
        wrapper = mountView(
          {
            filters: [{ label: "service_name", value: row.service_name }],
            ensureSchemas: () => Promise.resolve(true),
          },
          {
            stubs: {
              ODropdown: {
                name: "ODropdown",
                template: "<div><slot name='trigger' /><slot /></div>",
              },
              ODropdownGroup: {
                name: "ODropdownGroup",
                props: ["label"],
                template: "<div><span>{{ label }}</span><slot /></div>",
              },
              ODropdownItem: { name: "ODropdownItem", template: "<div><slot /></div>" },
            },
          },
        );
        await flushPromises();
        wrapper.findComponent({ name: "ODropdown" }).vm.$emit("update:open", true);
        await flushPromises();

        const header = wrapper.get('[data-test="metrics-detail-drilldown-service"]');
        expect(header.text()).toContain(row.display_name);
        expect(header.get('[data-test="svcver-service-name-detected"]').text()).toContain(
          row.service_name,
        );
        const menu = wrapper.get('[data-test="metrics-detail-drilldown-menu"]').text();
        expect(menu).toContain("Service");
        expect(menu).toContain(`No logs stream for service ${row.display_name}`);
      });

      it.each([
        {
          name: "names no service",
          answer: { service_name: "" },
          says: ["No logs stream found", "No traces stream found"],
          header: false,
        },
        {
          name: "fits the service in several places",
          answer: {
            service_name: "checkout",
            ambiguous_locations: [{ "k8s-cluster": "c1" }, { "k8s-cluster": "c2" }],
          },
          says: ["Showing checkout in 2 places: c1 and c2."],
          header: true,
        },
      ])("reads like the other views when the answer $name", async ({ answer, says, header }) => {
        drilldownApi.getSemanticGroups.mockResolvedValue({
          data: [{ id: "service", display: "Service", fields: ["service_name"] }],
        });
        drilldownApi.correlate.mockResolvedValue({
          data: {
            ...answer,
            matched_dimensions: {},
            additional_dimensions: {},
            related_streams: { logs: [], traces: [], metrics: [], profiles: [] },
          },
        });
        wrapper = mountView(
          {
            filters: [{ label: "service_name", value: "checkout" }],
            ensureSchemas: () => Promise.resolve(true),
          },
          {
            stubs: {
              ODropdown: {
                name: "ODropdown",
                template: "<div><slot name='trigger' /><slot /></div>",
              },
              ODropdownGroup: {
                name: "ODropdownGroup",
                props: ["label"],
                template: "<div><span>{{ label }}</span><slot /></div>",
              },
              ODropdownItem: { name: "ODropdownItem", template: "<div><slot /></div>" },
            },
          },
        );
        await flushPromises();
        wrapper.findComponent({ name: "ODropdown" }).vm.$emit("update:open", true);
        await flushPromises();

        const menu = wrapper.get('[data-test="metrics-detail-drilldown-menu"]').text();
        for (const text of says) expect(menu).toContain(text);
        expect(wrapper.find('[data-test="metrics-detail-drilldown-service"]').exists()).toBe(
          header,
        );
      });

      it("stays disabled, saying it is checking access, until both reads answer", async () => {
        let answer!: (value: any) => void;
        drilldownApi.getSemanticGroups.mockReturnValueOnce(new Promise((r) => (answer = r)));
        wrapper = mountView({}, { realHeader: false });
        await flushPromises();
        expect((button().element as HTMLButtonElement).disabled).toBe(true);
        expect(isMenuTrigger()).toBe(false);
        expect(button().find('[data-test="metrics-detail-drilldown-lock"]').exists()).toBe(false);
        expect(await tooltipText()).toContain("Checking access…");

        answer({ data: [] });
        await flushPromises();
        expect(button().attributes("disabled")).toBeUndefined();
        expect(isMenuTrigger()).toBe(true);
      });

      it("is disabled, with the discovery tooltip, when service discovery is off", async () => {
        store.state.zoConfig = { ...store.state.zoConfig, service_streams_enabled: false };
        wrapper = mountView();
        await flushPromises();
        expect(button().attributes("disabled")).toBeDefined();
        expect(await tooltipText()).toContain(
          "Service discovery is turned off for this organization.",
        );
      });
    });
  });

  describe("create alert", () => {
    const HOUR_US = 3_600_000_000;
    const dropdownStubs = {
      ODropdown: { name: "ODropdown", template: "<div><slot name='trigger' /><slot /></div>" },
      ODropdownItem: {
        name: "ODropdownItem",
        emits: ["select"],
        template: "<div v-bind='$attrs' @click=\"$emit('select')\"><slot /></div>",
      },
    };

    it("offers the overview chart's right-click alert, on the metric's own stream", async () => {
      wrapper = mountView();
      await flushPromises();
      const chart = wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart.props("allowAlertCreation")).toBe(true);
      expect(chart.props("queries")[0].stream).toBe(SELECTED.name);
    });

    it("says why Create alert is disabled when the metric has no query", async () => {
      wrapper = mountView(
        { overview: { queries: [], chartType: "line", unit: "", bucketUnit: null } },
        { stubs: dropdownStubs },
      );
      await flushPromises();
      expect(wrapper.findComponent({ name: "CreateAlertAction" }).props("disabledReason")).toBe(
        "This metric has no query to alert on",
      );
    });

    it("is a toolbar button, with no single-item overflow menu", async () => {
      wrapper = mountView();
      await flushPromises();
      expect(wrapper.findComponent({ name: "CreateAlertAction" }).props("variant")).toBe("toolbar");
      expect(wrapper.find('[data-test="metrics-detail-more"]').exists()).toBe(false);
    });

    it("prefills the bare metric name and says it came from the Explorer", async () => {
      wrapper = mountView({
        overview: {
          queries: [{ expr: 'sum(rate({__name__="http_requests_total", job="api"}[4m]))' }],
          chartType: "line",
          unit: "",
          bucketUnit: null,
        },
      });
      await flushPromises();
      await wrapper.find('[data-test="metrics-detail-create-alert"]').trigger("click");
      const prefill = (openAlertCreation.mock.calls[0] as any[])[0];
      expect(prefill.source).toBe("explorer");
      expect(prefill.promql).toBe('sum(rate(http_requests_total{job="api"}[4m]))');
    });

    it("opens the alert form on the overview query from the header", async () => {
      wrapper = mountView(
        { timeRange: { start_time: 10 * HOUR_US, end_time: 11 * HOUR_US } },
        { stubs: dropdownStubs },
      );
      await flushPromises();
      await wrapper.find('[data-test="metrics-detail-create-alert"]').trigger("click");

      expect(openAlertCreation).toHaveBeenCalledTimes(1);
      const prefill = (openAlertCreation.mock.calls[0] as any[])[0];
      expect(prefill).toMatchObject({
        source: "explorer",
        queryType: "promql",
        streamName: SELECTED.name,
        streamType: "metrics",
        promql: "sum by (le) (rate(x[4m]))",
        periodMinutes: 60,
      });
      expect(prefill.promqlCondition).toBeUndefined();
    });
  });

  describe("filters this metric cannot apply", () => {
    const JOB = { label: "job", operator: "=", value: "api" };
    const ROUTE = { label: "route", operator: "!=", value: "/health" };
    const NOTICE = '[data-test="metrics-detail-filters-not-applied"]';

    it("names each filter that does not apply, since the chart shows every series", () => {
      wrapper = mountView({ filters: [JOB, ROUTE], inapplicableFilters: [JOB] });
      const notice = wrapper.find(NOTICE);
      expect(notice.exists()).toBe(true);
      expect(notice.text()).toContain('job="api"');
      expect(notice.text()).not.toContain("route");
    });

    it("says nothing when every filter applies", () => {
      wrapper = mountView({ filters: [JOB], inapplicableFilters: [] });
      expect(wrapper.find(NOTICE).exists()).toBe(false);
    });
  });

  describe("tabs", () => {
    it("offers Breakdown, Related and Used in, Breakdown first", () => {
      wrapper = mountView();
      expect(tabNames(wrapper)).toEqual(["breakdown", "related", "used_in"]);
      expect(wrapper.find('[data-test="breakdown-stub"]').exists()).toBe(true);
    });

    it("hands Breakdown the window its dashboard panel rates over", () => {
      wrapper = mountView({ panelRateWindow: "30m" });
      expect(
        wrapper.findComponent({ name: "MetricBreakdown" }).attributes("panel-rate-window"),
      ).toBe("30m");
    });

    it("hides Breakdown for timestamp and other cards", () => {
      for (const cardKind of [CARD_KIND.TIMESTAMP, CARD_KIND.OTHER]) {
        wrapper = mountView({ card: { ...SELECTED, cardKind }, tab: "breakdown" });
        expect(tabNames(wrapper)).toEqual(["related", "used_in"]);
        expect(wrapper.find('[data-test="breakdown-stub"]').exists()).toBe(false);
        expect(wrapper.find('[data-test="metrics-detail-related"]').exists()).toBe(true);
        wrapper.unmount();
      }
    });
  });

  describe("used in", () => {
    const usedInLabel = (w: VueWrapper<any>) =>
      w
        .findAllComponents({ name: "OTab" })
        .find((tab) => tab.props("name") === "used_in")!
        .props("label");

    it("asks where this metric is used, and counts the objects in the tab label", async () => {
      wrapper = mountView();
      expect(getMetricUsage).toHaveBeenCalledWith(
        expect.objectContaining({ org_identifier: "default", metric: SELECTED.name }),
      );
      expect(usedInLabel(wrapper)).toBe("Used in");
      await flushPromises();
      expect(usedInLabel(wrapper)).toBe("Used in (3)");
    });

    it("hands the result to the list on its tab, even for a card without Breakdown", async () => {
      wrapper = mountView({ card: { ...SELECTED, cardKind: CARD_KIND.OTHER }, tab: "used_in" });
      await flushPromises();
      const list = wrapper.findComponent({ name: "MetricUsageList" });
      expect(list.props("usage")).toEqual(USAGE);
      expect(list.props("status")).toBe("done");
      expect(wrapper.find('[data-test="metrics-detail-related"]').exists()).toBe(false);
    });

    it("reports a failed lookup to the list and keeps the tab label uncounted", async () => {
      getMetricUsage.mockRejectedValue(new Error("boom"));
      wrapper = mountView({ tab: "used_in" });
      await flushPromises();
      expect(wrapper.findComponent({ name: "MetricUsageList" }).props("status")).toBe("error");
      expect(usedInLabel(wrapper)).toBe("Used in");
    });

    it("asks again in another organization", async () => {
      wrapper = mountView();
      await flushPromises();
      const org = store.state.selectedOrganization;
      store.state.selectedOrganization = { ...org, identifier: "other-org" };
      await flushPromises();
      expect(getMetricUsage).toHaveBeenLastCalledWith(
        expect.objectContaining({ org_identifier: "other-org", metric: SELECTED.name }),
      );
      store.state.selectedOrganization = org;
    });

    it("asks again for a different metric", async () => {
      wrapper = mountView();
      await flushPromises();
      await wrapper.setProps({ card: card("node_load1"), metricName: "node_load1" });
      expect(getMetricUsage).toHaveBeenLastCalledWith(
        expect.objectContaining({ metric: "node_load1" }),
      );
    });
  });

  describe("related", () => {
    const RELATED_CARD = '[data-test="metrics-detail-related-grid"] > [data-test]';
    const relatedNames = (w: VueWrapper<any>) =>
      w
        .findAll(RELATED_CARD)
        .map((c) => c.attributes("data-test")!.replace("metrics-detail-related-card-", ""));
    const relatedExprs = () =>
      runQuery.mock.calls.map(([expr]) => expr).filter((e) => e !== "sum by (le) (rate(x[4m]))");

    let io: ReturnType<typeof installFakeIntersectionObserver>;
    beforeEach(() => {
      io = installFakeIntersectionObserver({ autoVisible: true });
    });
    afterEach(() => io.restore());

    it("shows a card for each of twelve metrics of the prefix group, never the selected metric's family", async () => {
      wrapper = mountView({ tab: "related" });
      await flushPromises();
      const names = relatedNames(wrapper);

      expect(names).toHaveLength(12);
      expect(names).toContain("http_server_active_requests");
      expect(names).not.toContain("http_server_request_duration_seconds_sum");
      expect(names).not.toContain("http_server_request_duration_seconds_count");
      expect(names).not.toContain("node_load1");
    });

    it("lays the cards out three across, two on a tablet, one on a phone", () => {
      wrapper = mountView({ tab: "related" });
      const grid = wrapper.find('[data-test="metrics-detail-related-grid"]');
      expect(grid.classes()).toEqual(
        expect.arrayContaining(["grid", "grid-cols-3", "max-lg:grid-cols-2", "max-md:grid-cols-1"]),
      );
    });

    it("ranks only metrics the active filters apply to", () => {
      wrapper = mountView({
        tab: "related",
        isLabelEligible: (c: any) => c.name !== "http_server_active_requests",
      });
      const names = relatedNames(wrapper);
      expect(names).toHaveLength(12);
      expect(names).not.toContain("http_server_active_requests");
    });

    it("heads each card with the metric's name, type and the labels it shares", () => {
      wrapper = mountView({
        tab: "related",
        labelsByStream: {
          [SELECTED.name]: ["job", "route"],
          http_server_active_requests: ["job", "route"],
        },
      });
      const cardEl = wrapper.find(
        '[data-test="metrics-detail-related-card-http_server_active_requests"]',
      );
      expect(cardEl.text()).toContain("http_server_active_requests");
      expect(cardEl.findComponent({ name: "OTag" }).props("value")).toBe("gauge");
      const shared = cardEl.find(
        '[data-test="metrics-detail-related-shared-http_server_active_requests"]',
      );
      expect(shared.classes()).toContain("truncate");
      expect(shared.attributes("title")).toBe("job, route");
      expect(shared.text()).toContain("job, route");
    });

    it("charts each related metric with the grid's default query, on its own card's scheduler slot", async () => {
      wrapper = mountView({ tab: "related" });
      await flushPromises();
      expect(relatedExprs()).toContain("rate(http_server_active_requests[4m])");
      const call = runQuery.mock.calls.find(
        ([expr]) => expr === "rate(http_server_active_requests[4m])",
      )!;
      expect(call[2].name).toBe("http_server_active_requests");
    });

    it("says so on a card whose metric has no chartable query", async () => {
      wrapper = mountView({
        tab: "related",
        chartOf: (c: any) => ({ ...chartOf(c), queries: [] }),
      });
      await flushPromises();
      expect(
        wrapper
          .find('[data-test="metrics-detail-related-card-http_server_active_requests-nopreview"]')
          .exists(),
      ).toBe(true);
      expect(relatedExprs()).toEqual([]);
    });

    it("charts a related metric only once its card scrolls into view", async () => {
      const lazy = installFakeIntersectionObserver();
      try {
        wrapper = mountView({ tab: "related" });
        await flushPromises();
        expect(relatedExprs()).toEqual([]);

        const cardEl = wrapper.find(
          '[data-test="metrics-detail-related-card-http_server_active_requests"]',
        );
        lazy.setVisible(cardEl.element, true);
        await flushPromises();
        expect(relatedExprs()).toEqual(["rate(http_server_active_requests[4m])"]);
      } finally {
        lazy.restore();
      }
    });

    it("cancels the related charts still running when the view closes", async () => {
      runQuery.mockImplementation(() => new Promise(() => {}));
      wrapper = mountView({ tab: "related" });
      await flushPromises();
      wrapper.unmount();
      expect(cancelled()).toContain("rate(http_server_active_requests[4m])");
    });

    it("says so when nothing is related", () => {
      wrapper = mountView({ tab: "related", allCards: [SELECTED] });
      expect(wrapper.find('[data-test="metrics-detail-related-empty"]').exists()).toBe(true);
    });

    it("opens a related metric's detail view from its header or its title, never its chart", async () => {
      wrapper = mountView({ tab: "related" });
      await flushPromises();
      const cardEl = wrapper.find(
        '[data-test="metrics-detail-related-card-http_server_active_requests"]',
      );
      // The mouseup ending a drag-to-zoom on the chart arrives as a click.
      await cardEl.findComponent({ name: "MetricCardChart" }).trigger("click");
      expect(wrapper.emitted("open-related")).toBeUndefined();

      await cardEl
        .find('[data-test="metrics-detail-related-shared-http_server_active_requests"]')
        .trigger("click");
      await wrapper
        .find('[data-test="metrics-detail-related-open-http_server_active_requests"]')
        .trigger("click");
      expect(wrapper.emitted("open-related")).toEqual([
        ["http_server_active_requests"],
        ["http_server_active_requests"],
      ]);
    });

    it("colours each related card as the metric's own grid card", () => {
      wrapper = mountView({
        tab: "related",
        colorOf: (name: string) => (name === "http_server_active_requests" ? "#123456" : "#000"),
      });
      const tile = wrapper
        .findAllComponents({ name: "MetricChartTile" })
        .find(
          (c) =>
            c.attributes("data-test") === "metrics-detail-related-card-http_server_active_requests",
        )!;
      expect(tile.props("color")).toBe("#123456");
    });
  });

  describe("header actions", () => {
    it("labels the back button once with Back to, through the real header", async () => {
      wrapper = mountView({}, { realHeader: true });
      const back = wrapper.find('[data-test="metrics-detail-close"]');
      expect(back.attributes("aria-label")).toBe("Back to metrics");
    });

    it("keeps Open in Visualize named when its label is hidden on a phone", () => {
      wrapper = mountView();
      const open = wrapper.find('[data-test="metrics-detail-open-visualize"]');
      expect(open.attributes("aria-label")).toBe("Open in Visualize");
      expect(open.find("span.max-md\\:hidden").text()).toBe("Open in Visualize");
    });

    it("closes, opens Visualize and toggles the favorite", async () => {
      wrapper = mountView();
      await wrapper.find('[data-test="detail-back"]').trigger("click");
      await wrapper.find('[data-test="metrics-detail-open-visualize"]').trigger("click");
      await wrapper.find('[data-test="metrics-detail-favorite"]').trigger("click");
      expect(wrapper.emitted("close")).toHaveLength(1);
      expect(wrapper.emitted("open-visualize")).toHaveLength(1);
      expect(wrapper.emitted("toggle-favorite")).toHaveLength(1);
    });
  });

  describe("the function in effect", () => {
    const OVERVIEW = {
      queries: [{ expr: "avg(rate(x[4m]))" }],
      chartType: "line",
      unit: "count-per-sec",
      bucketUnit: null,
      footerLabel: "avg(rate)",
    };

    it("names it in the header, as the card does, and follows a change", async () => {
      wrapper = mountView({ overview: OVERVIEW });
      const fn = () => wrapper.find('[data-test="metrics-detail-function"]');
      expect(fn().text()).toBe("avg(rate)");
      await wrapper.setProps({ overview: { ...OVERVIEW, footerLabel: "sum(increase)" } });
      expect(fn().text()).toBe("sum(increase)");
    });

    it("hands Breakdown the overview's function and its panel queries", () => {
      const panelQueries = [{ expr: "avg(rate(x[$__rate_interval]))" }];
      wrapper = mountView({ overview: OVERVIEW, panelQueries });
      const breakdown = wrapper.findComponent({ name: "MetricBreakdown" });
      expect(breakdown.props("variant")).toEqual(OVERVIEW);
      expect(breakdown.props("panelQueries")).toEqual(panelQueries);
    });

    it("runs Breakdown's queries for this metric, passing a lifted series cap through", async () => {
      wrapper = mountView({ overview: OVERVIEW });
      const { signal } = new AbortController();
      runQuery.mockClear();
      await wrapper.findComponent({ name: "MetricBreakdown" }).props("runQuery")(
        "sum(le)",
        signal,
        { maxSeries: Infinity },
      );
      expect(runQuery).toHaveBeenCalledWith("sum(le)", signal, undefined, { maxSeries: Infinity });
    });
  });

  describe("actions moved from the grid card", () => {
    const NAME = SELECTED.name;
    const sel = (action: string) => `[data-test="metrics-explorer-card-${action}-${NAME}"]`;
    const HELP = "Time spent serving one request, by bucket.";

    it("shows the metric's full help text from an info button, announced in full", () => {
      wrapper = mountView({ card: { ...SELECTED, help: HELP } });
      const help = wrapper.find(sel("help"));
      expect(help.element.tagName).toBe("BUTTON");
      expect(help.attributes("aria-label")).toContain(HELP);
    });

    it("has no info button for a metric without help text", () => {
      wrapper = mountView();
      expect(wrapper.find(sel("help")).exists()).toBe(false);
    });

    it("offers a labelled Configure function button on a configurable metric", async () => {
      wrapper = mountView({ card: { ...SELECTED, configurable: true } });
      const configure = wrapper.find(sel("fn"));
      expect(configure.text()).toBe("Configure function");
      expect(configure.attributes("aria-label")).toBe(`Configure function for ${NAME}`);
      await configure.trigger("click");
      expect(wrapper.emitted("configure")).toHaveLength(1);
    });

    it("has no Configure function button on a metric that cannot be configured", () => {
      wrapper = mountView({ card: { ...SELECTED, configurable: false } });
      expect(wrapper.find(sel("fn")).exists()).toBe(false);
    });

    it("offers a labelled Exemplars toggle on an eligible metric", async () => {
      wrapper = mountView({ exemplarsEligible: true, exemplarsOn: false });
      const toggle = wrapper.find(sel("exemplars"));
      expect(toggle.text()).toBe("Exemplars");
      expect(toggle.attributes("aria-pressed")).toBe("false");
      await toggle.trigger("click");
      expect(wrapper.emitted("toggle-exemplars")).toHaveLength(1);
    });

    it("has no Exemplars toggle on an ineligible metric", () => {
      wrapper = mountView({ exemplarsEligible: false });
      expect(wrapper.find(sel("exemplars")).exists()).toBe(false);
    });

    it("says a heatmap metric's toggle swaps it to percentiles", () => {
      wrapper = mountView({ exemplarsEligible: true, exemplarsSwapsVariant: true });
      expect(wrapper.find(sel("exemplars")).attributes("data-swaps-variant")).toBe("percentiles");
    });

    it("shows the exemplar status while on: loading, empty, and a failure with Retry", async () => {
      wrapper = mountView({
        exemplarsEligible: true,
        exemplarsOn: true,
        exemplars: { status: "loading", markers: [], errorMessage: "" },
      });
      expect(wrapper.find(sel("exemplars")).attributes("aria-pressed")).toBe("true");
      expect(wrapper.find(sel("exemplars-loading")).exists()).toBe(true);

      await wrapper.setProps({ exemplars: { status: "empty", markers: [], errorMessage: "" } });
      expect(wrapper.find(sel("exemplars-empty")).exists()).toBe(true);

      await wrapper.setProps({ exemplars: { status: "error", markers: [], errorMessage: "boom" } });
      expect(wrapper.find(sel("exemplars-error")).exists()).toBe(true);
    });

    it("retries a failed exemplar fetch from the failure's tooltip", async () => {
      // The tooltip mounts its content only while open, so render it inline.
      wrapper = mountView(
        {
          exemplarsEligible: true,
          exemplarsOn: true,
          exemplars: { status: "error", markers: [], errorMessage: "boom" },
        },
        { stubs: { OTooltip: { template: "<div><slot name='content' /></div>" } } },
      );
      expect(wrapper.find(sel("exemplars-error")).text()).toContain("boom");
      await wrapper.find('[data-test="dashboard-panel-exemplars-retry"]').trigger("click");
      expect(wrapper.emitted("retry-exemplars")).toHaveLength(1);
    });

    it("draws the exemplars on the overview chart only while on", async () => {
      const exemplars = { status: "ready", markers: [], errorMessage: "" };
      wrapper = mountView({ exemplarsEligible: true, exemplarsOn: true, exemplars });
      await flushPromises();
      const chart = () => wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart().props("injectedExemplars")).toEqual(exemplars);

      await wrapper.setProps({ exemplarsOn: false });
      expect(chart().props("injectedExemplars")).toBeUndefined();
    });
  });

  describe("open a metric: header, seeded chart and focus at once (M-5)", () => {
    const seed = {
      results: [SERIES],
      timeRange: { start_time: 1, end_time: 2 },
      lastTriggeredAt: Date.now(),
    };
    const mainChart = (w: VueWrapper<any>) =>
      w.findAllComponents({ name: "MetricCardChart" }).filter((c) => !c.attributes("data-test"));

    it("draws the card's series dimmed with the preview status until the detail query lands", async () => {
      let land!: (value: any) => void;
      runQuery.mockImplementation(() => new Promise((resolve) => (land = resolve)));
      wrapper = mountView({ seed });

      const preview = wrapper.find('[data-test="metrics-detail-preview-chart"]');
      expect(preview.exists()).toBe(true);
      expect(preview.classes()).toContain("opacity-60");
      expect(preview.attributes("aria-busy")).toBe("true");
      const status = wrapper.find('[data-test="metrics-detail-preview-status"]');
      expect(status.attributes("role")).toBe("status");
      expect(status.text()).toBe("Showing list preview · loading full chart");
      expect(wrapper.find('[data-test="metrics-detail-loading"]').exists()).toBe(false);

      land(SERIES);
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-preview-chart"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="metrics-detail-preview-status"]').exists()).toBe(false);
      expect(mainChart(wrapper)).toHaveLength(1);
      expect(wrapper.find('[data-test="metrics-detail-data-age"]').text()).toMatch(
        /Updated \d{2}:\d{2}/,
      );
    });

    it("keeps the seeded chart at full opacity with the failed marker and Retry when the detail query fails", async () => {
      let fail!: (error: any) => void;
      runQuery.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
      wrapper = mountView({ seed });
      expect(wrapper.find('[data-test="metrics-detail-preview-chart"]').exists()).toBe(true);

      fail({ response: { status: 403, data: { message: "Forbidden" } } });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-preview-chart"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="metrics-detail-preview-status"]').exists()).toBe(false);
      expect(wrapper.find(".opacity-60").exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Query failed");
      const kept = mainChart(wrapper);
      expect(kept).toHaveLength(1);
      expect(kept[0].props("results")).toEqual(seed.results);
      expect(kept[0].props("timeRange")).toEqual(seed.timeRange);
      const marker = wrapper.find('[data-test="metrics-detail-refresh-failed"]');
      expect(marker.attributes("data-state")).toBe("failed");

      let land!: (value: any) => void;
      runQuery.mockImplementation(() => new Promise((resolve) => (land = resolve)));
      await wrapper.find('[data-test="metrics-detail-refresh-failed-retry"]').trigger("click");
      await flushPromises();
      // Retry refreshes over the kept seed rather than blanking it.
      expect(mainChart(wrapper)).toHaveLength(1);
      land(SERIES);
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-refresh-failed"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="metrics-detail-data-age"]').exists()).toBe(true);
    });

    it("reserves the header marker's slot before any failure, so the marker moves no badge when it lands (CR2-2)", async () => {
      runQuery.mockResolvedValue(SERIES);
      wrapper = mountView();
      await flushPromises();
      const pageHeader = wrapper.findComponent({ name: "OPageHeader" });
      const slot = () => pageHeader.get('[data-test="metrics-detail-header-failed-slot"]');
      const before = slot().classes();
      expect(before).toEqual(expect.arrayContaining(["inline-grid", "shrink-0"]));
      expect(slot().find('[data-test="data-age-failed-reserve"]').classes()).toContain("invisible");
      expect(slot().element.children).toHaveLength(1);

      wrapper.findComponent({ name: "MetricBreakdown" }).vm.$emit("failures", {
        total: 9,
        kept: { count: 2, failedAt: Date.now(), dataFrom: Date.now() - 300_000 },
        lost: 0,
      });
      await flushPromises();
      expect(slot().classes()).toEqual(before);
      expect(slot().element.children).toHaveLength(2);
      expect(slot().find('[data-test="data-age-failed-reserve"]').exists()).toBe(true);
      const marker = slot().get('[data-test="metrics-detail-header-refresh-failed"]');
      expect(marker.classes()).toContain("[grid-area:1/1]");
      expect(slot().find('[data-test="data-age-failed-reserve"]').classes()).toContain(
        "[grid-area:1/1]",
      );
    });

    it("keeps a short failed marker in the header, which stays in view when the page sentence scrolls away (K1)", async () => {
      runQuery.mockResolvedValue(SERIES);
      wrapper = mountView();
      await flushPromises();
      const header = () => wrapper.find('[data-test="metrics-detail-header-refresh-failed"]');
      expect(header().exists()).toBe(false);

      const breakdown = wrapper.findComponent({ name: "MetricBreakdown" });
      breakdown.vm.$emit("failures", {
        total: 9,
        kept: { count: 2, failedAt: Date.now(), dataFrom: Date.now() - 300_000 },
        lost: 0,
      });
      await flushPromises();
      const pageHeader = wrapper.findComponent({ name: "OPageHeader" });
      expect(pageHeader.find('[data-test="metrics-detail-header-refresh-failed"]').exists()).toBe(
        true,
      );
      expect(header().attributes("data-state")).toBe("failed");
      expect(header().attributes("tabindex")).toBe("0");
      const words = header()
        .findAll('[aria-hidden="true"]')
        .map((w) => w.text());
      expect(words).toContain("Refresh failed");
      expect(header().find(".sr-only").text()).toMatch(
        /^Refresh failed at .* for 2 of 10 charts · showing data from/,
      );
      expect(header().find('[data-test$="-retry"]').exists()).toBe(false);

      breakdown.vm.$emit("failures", { total: 9, kept: null, lost: 0 });
      await flushPromises();
      expect(header().exists()).toBe(false);
    });

    it("labels a seed kept after a failure as the list preview, beside the red marker (CS7)", async () => {
      let fail!: (error: any) => void;
      runQuery.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
      wrapper = mountView({ seed });
      fail({ response: { status: 403, data: { message: "Forbidden" } } });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-preview-kept"]').text()).toBe(
        "Showing list preview",
      );
      expect(wrapper.find('[data-test="metrics-detail-refresh-failed"]').exists()).toBe(true);

      runQuery.mockResolvedValue(SERIES);
      await wrapper.find('[data-test="metrics-detail-refresh-failed-retry"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-preview-kept"]').exists()).toBe(false);
    });

    it("never says Updated while a breakdown chart is still failed, and its Retry retries them too (CS8)", async () => {
      runQuery.mockResolvedValue(SERIES);
      wrapper = mountView();
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-data-age"]').exists()).toBe(true);
      const breakdown = wrapper.findComponent({ name: "MetricBreakdown" });
      breakdown.vm.$emit("failures", { total: 9, kept: null, lost: 9 });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-data-age"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Updated");

      // Kept breakdown charts whose refresh failed join the page's one sentence (j3 "for N of M charts").
      const keptFrom = Date.now() - 300_000;
      breakdown.vm.$emit("failures", {
        total: 9,
        kept: { count: 2, failedAt: Date.now(), dataFrom: keptFrom },
        lost: 0,
      });
      await flushPromises();
      const sentence = wrapper.find('[data-test="metrics-detail-refresh-failed"]');
      expect(sentence.text()).toMatch(/for 2 of 10 charts · showing data from/);
      expect(wrapper.text()).not.toContain("Updated");

      breakdown.vm.$emit("failures", { total: 9, kept: null, lost: 0 });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-data-age"]').exists()).toBe(true);
    });

    it("holds the page's range status while the breakdown still loads, and silences the breakdown during it", async () => {
      runQuery.mockResolvedValue(SERIES);
      wrapper = mountView({ rangeChanging: true });
      await flushPromises();
      const breakdown = wrapper.findComponent({ name: "MetricBreakdown" });
      expect(breakdown.props("announces")).toBe(false);
      breakdown.vm.$emit("busy", true);
      await flushPromises();
      expect(wrapper.emitted("overview-status")!.at(-1)![0]).toMatchObject({ loading: true });
      breakdown.vm.$emit("busy", false);
      await flushPromises();
      expect(wrapper.emitted("overview-status")!.at(-1)![0]).toMatchObject({ loading: false });
    });

    it("stops counting the breakdown's work and failures once another tab unmounts it (CS2)", async () => {
      runQuery.mockResolvedValue(SERIES);
      wrapper = mountView({ rangeChanging: true });
      await flushPromises();
      const breakdown = wrapper.findComponent({ name: "MetricBreakdown" });
      breakdown.vm.$emit("busy", true);
      breakdown.vm.$emit("failures", { total: 9, kept: null, lost: 2 });
      await flushPromises();
      expect(wrapper.emitted("overview-status")!.at(-1)![0]).toMatchObject({ loading: true });

      await wrapper.setProps({ tab: "related" });
      await flushPromises();
      expect(wrapper.findComponent({ name: "MetricBreakdown" }).exists()).toBe(false);
      expect(wrapper.emitted("overview-status")!.at(-1)![0]).toMatchObject({
        loading: false,
        failed: false,
      });
      expect(wrapper.find('[data-test="metrics-detail-data-age"]').exists()).toBe(true);
    });

    it("hands a failed range change's outcome to the page's region and does not alert it itself (F14)", async () => {
      clearAnnouncements();
      runQuery.mockResolvedValue(SERIES);
      wrapper = mountView({ rangeChanging: true });
      await flushPromises();
      const alert = () =>
        document.body.querySelector('[data-test="region-announcer-alert"]')?.textContent ?? "";
      const breakdown = wrapper.findComponent({ name: "MetricBreakdown" });
      breakdown.vm.$emit("busy", true);
      await flushPromises();
      breakdown.vm.$emit("failures", {
        total: 9,
        kept: { count: 1, failedAt: Date.now(), dataFrom: Date.now() - 60_000 },
        lost: 0,
      });
      breakdown.vm.$emit("busy", false);
      await flushPromises();
      const status = wrapper.emitted("overview-status")!.at(-1)![0] as any;
      expect(status.loading).toBe(false);
      expect(status.failed).toBe(true);
      expect(status.failure).toMatch(/^Refresh failed at .* for 1 of 10 chart · showing data from/);
      expect(alert()).toBe("");
    });

    it("reports a failure with nothing kept as failed, with no sentence of its own (F14)", async () => {
      runQuery.mockResolvedValue(SERIES);
      wrapper = mountView({ rangeChanging: true });
      await flushPromises();
      const breakdown = wrapper.findComponent({ name: "MetricBreakdown" });
      breakdown.vm.$emit("failures", { total: 9, kept: null, lost: 3 });
      await flushPromises();
      expect(wrapper.emitted("overview-status")!.at(-1)![0]).toMatchObject({
        failed: true,
        failure: null,
      });
    });

    it("alerts the page's failed-refresh sentence once per failed run, not once per chart", async () => {
      clearAnnouncements();
      runQuery.mockResolvedValue(SERIES);
      wrapper = mountView();
      await flushPromises();
      const alert = () =>
        document.body.querySelector('[data-test="region-announcer-alert"]')?.textContent ?? "";
      const breakdown = wrapper.findComponent({ name: "MetricBreakdown" });
      const kept = (count: number) => ({
        total: 9,
        kept: { count, failedAt: Date.now(), dataFrom: Date.now() - 60_000 },
        lost: 0,
      });
      breakdown.vm.$emit("busy", true);
      await flushPromises();
      breakdown.vm.$emit("failures", kept(1));
      await flushPromises();
      expect(alert()).toBe("");
      breakdown.vm.$emit("busy", false);
      await flushPromises();
      expect(alert()).toMatch(/^Refresh failed at .* for 1 of 10 chart · showing data from/);
      const node = document.body.querySelector('[data-test="region-announcer-alert"]');
      if (node) node.textContent = "";
      breakdown.vm.$emit("failures", kept(3));
      await flushPromises();
      expect(alert()).toBe("");
    });

    it("the page's Retry after a failed refresh also bumps the breakdown's retry", async () => {
      let fail!: (error: any) => void;
      runQuery.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
      wrapper = mountView({ seed });
      fail({ response: { status: 500, data: { message: "boom" } } });
      await flushPromises();
      const breakdown = wrapper.findComponent({ name: "MetricBreakdown" });
      const before = breakdown.props("retryToken");
      runQuery.mockResolvedValue(SERIES);
      await wrapper.find('[data-test="metrics-detail-refresh-failed-retry"]').trigger("click");
      expect(breakdown.props("retryToken")).toBe(before + 1);
    });

    it("without a seed, a failed first load has nothing to keep and says the query failed", async () => {
      let fail!: (error: any) => void;
      runQuery.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
      wrapper = mountView();

      fail({ response: { status: 403, data: { message: "Forbidden" } } });
      await flushPromises();
      expect(wrapper.text()).toContain("Query failed");
      expect(wrapper.find('[data-test="metrics-detail-refresh-failed"]').exists()).toBe(false);
    });

    it("without a seed, shows the static chart placeholder rather than a shimmer", () => {
      runQuery.mockImplementation(() => new Promise(() => {}));
      wrapper = mountView();
      const body = wrapper.find('[data-test="metrics-detail-overview-loading"]');
      expect(body.attributes("aria-label")).toBe("Loading chart");
      expect(body.find(".skeleton-wave").exists()).toBe(false);
    });

    it("moves focus to the detail heading on arrival", async () => {
      const host = document.createElement("div");
      document.body.appendChild(host);
      wrapper = mountView({}, { realHeader: true, attachTo: host });
      await flushPromises();
      expect(document.activeElement?.getAttribute("data-test")).toBe("metrics-detail-title");
      wrapper.unmount();
      host.remove();
    });

    it("asks for the usage once, even when a refresh rebuilds the card object", async () => {
      wrapper = mountView();
      await flushPromises();
      await wrapper.setProps({ card: { ...SELECTED } });
      await flushPromises();
      expect(getMetricUsage).toHaveBeenCalledTimes(1);
    });

    it("asks for the org-wide schemas only when Related is opened", async () => {
      const ensureSchemas = vi.fn().mockResolvedValue(true);
      wrapper = mountView({ ensureSchemas });
      await flushPromises();
      expect(ensureSchemas).not.toHaveBeenCalled();

      await wrapper.setProps({ tab: "related" });
      expect(ensureSchemas).toHaveBeenCalledTimes(1);
    });
  });

  describe("a failed refresh keeps the chart and says so in place (ruling 18)", () => {
    it("keeps the drawn chart, shows the red sentence with Retry, and never advances the age", async () => {
      wrapper = mountView({ timeRange: { start_time: 1, end_time: 2 } });
      await flushPromises();
      const age = wrapper.find('[data-test="metrics-detail-data-age"]').text();

      runQuery.mockRejectedValue({ response: { status: 403, data: { message: "Forbidden" } } });
      await wrapper.setProps({ timeRange: { start_time: 2, end_time: 3 } });
      await flushPromises();

      expect(wrapper.findAllComponents({ name: "MetricCardChart" })).toHaveLength(1);
      const failed = wrapper.find('[data-test="metrics-detail-refresh-failed"]');
      expect(failed.attributes("data-state")).toBe("failed");
      expect(failed.text()).toMatch(
        /Refresh failed at \d{2}:\d{2} · showing data from \d{2}:\d{2}/,
      );
      expect(age).toMatch(/Updated \d{2}:\d{2}/);

      runQuery.mockResolvedValue(SERIES);
      await wrapper.find('[data-test="metrics-detail-refresh-failed-retry"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-refresh-failed"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="metrics-detail-data-age"]').exists()).toBe(true);
    });

    it("drops the old query's failed-refresh sentence when a changed query fails with nothing to keep", async () => {
      wrapper = mountView({ timeRange: { start_time: 1, end_time: 2 } });
      await flushPromises();
      runQuery.mockRejectedValue({ response: { status: 500, data: { message: "boom" } } });
      await wrapper.setProps({ timeRange: { start_time: 2, end_time: 3 } });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-refresh-failed"]').exists()).toBe(true);

      await wrapper.setProps({
        overview: {
          queries: [{ expr: "sum(rate(y[4m]))", legendTemplate: "" }],
          chartType: "line",
          unit: "count-per-sec",
          bucketUnit: null,
        },
      });
      await flushPromises();

      expect(wrapper.text()).toContain("Query failed");
      expect(wrapper.find('[data-test="metrics-detail-refresh-failed"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="metrics-detail-data-age"]').exists()).toBe(false);
    });

    it("drops the old chart's failed-refresh sentence when the new view has no query to chart", async () => {
      wrapper = mountView({ timeRange: { start_time: 1, end_time: 2 } });
      await flushPromises();
      runQuery.mockRejectedValue({ response: { status: 500, data: { message: "boom" } } });
      await wrapper.setProps({ timeRange: { start_time: 2, end_time: 3 } });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-refresh-failed"]').exists()).toBe(true);

      await wrapper.setProps({
        overview: { queries: [], chartType: "line", unit: null, bucketUnit: null },
      });
      await flushPromises();

      expect(wrapper.find('[data-test="metrics-detail-refresh-failed"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="metrics-detail-data-age"]').exists()).toBe(false);
    });

    it("a first load that fails (400) still shows the error state, with nothing to keep", async () => {
      runQuery.mockRejectedValue({ response: { status: 400, data: { message: "bad query" } } });
      wrapper = mountView();
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-refresh-failed"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("Query failed");
    });
  });
});
