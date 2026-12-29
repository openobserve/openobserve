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

import MetricBreakdown from "./MetricBreakdown.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { installFakeIntersectionObserver } from "@/test/unit/helpers/intersectionObserverFake";
import { CARD_KIND, toO2Unit } from "@/utils/metrics/metricDefaults";
import { adaptiveDecimals } from "@/utils/metrics/breakdownStats";
import { formatUnitValue, getUnitValue } from "@/utils/dashboard/convertDataIntoUnitValue";

const { search } = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("@/composables/assistant/pure", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  streamSearch: search,
}));

// The focused chart's echarts instance: the table reads series colours from it and highlights on it.
const { fakeChart, makeChart, liveChart, getInstanceByDom } = vi.hoisted(() => {
  const makeChart = () => ({
    dispatchAction: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    isDisposed: vi.fn(() => false),
    getOption: vi.fn((): any => ({ series: [] })),
    getVisual: vi.fn((): any => undefined),
  });
  const fakeChart = makeChart();
  /** The instance on the chart's DOM now: a theme switch rebuilds it. */
  const liveChart = { current: fakeChart as ReturnType<typeof makeChart> };
  return { fakeChart, makeChart, liveChart, getInstanceByDom: vi.fn((): any => liveChart.current) };
});
vi.mock("echarts/core", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getInstanceByDom,
}));

/** `expr` kept to the 10 values of `label` with the most requests over the whole window, ranked at its end. */
const ranked = (expr: string, label: string, window = "4m") =>
  `(${expr}) and on (${label}) topk(10, sum by (${label}) ` +
  `(increase({__name__="http_requests_total",${label}!=""}[${window}] @ end())))`;

const values = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

const VALUES: Record<string, string[]> = {
  instance: values("pod-", 21),
  method: values("m", 3),
  route: values("/r", 6),
  status: ["500"],
};

const CARD: any = {
  name: "http_requests_total",
  cardKind: CARD_KIND.COUNTER_RATE,
  unit: "count-per-sec",
  labels: ["instance", "method", "route", "status", "le", "__name__"],
};

// 20 labels: `service_name` and `tenant_id` sort past the first 15, whose values are counted.
const WIDE_LABELS = [
  ...Array.from({ length: 18 }, (_, i) => `a${String(i).padStart(2, "0")}`),
  "service_name",
  "tenant_id",
];
const WIDE: any = { ...CARD, labels: WIDE_LABELS };

// Only the chart renderer is stubbed; every O2 component is real.
const MetricCardChartStub = {
  name: "MetricCardChart",
  props: {
    results: Array,
    queries: Array,
    chartType: String,
    unit: String,
    unitCustom: String,
    bucketUnit: String,
    visualMapRange: Object,
    decimals: Number,
    color: String,
    timeRange: Object,
    legend: Boolean,
    allowAlertCreation: Boolean,
    shifted: Array,
    stepSeconds: Number,
    forecast: Object,
  },
  template: `<div data-test="breakdown-chart-stub"><div data-test="chart-renderer" /></div>`,
};

// The dialog is the shared metrics one, covered by its own spec; here only what it is handed matters.
const AddToDashboardStub = {
  name: "AddToDashboard",
  props: { open: Boolean, dashboardPanelData: Object, defaultPanelTitle: String },
  template: `<div data-test="add-to-dashboard-stub" />`,
};

const SERIES = { resultType: "matrix", result: [{ metric: {}, values: [[1, "1"]] }] };

/** A `sum by (method)` range response: one series per [value, points]. */
const byMethod = (...series: [string, [number, string | null][]][]) => ({
  resultType: "matrix",
  result: series.map(([method, values]) => ({ metric: { method }, values })),
});

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

const runQuery = vi.fn();
/** The exprs whose request a chart has abandoned through its signal. */
const cancelled = () =>
  runQuery.mock.calls.filter(([, signal]) => signal?.aborted).map(([expr]) => expr);

const mountBreakdown = (props: Record<string, any> = {}) =>
  mount(MetricBreakdown, {
    props: {
      card: CARD,
      labelsByStream: {},
      filters: [],
      timeRange: { start_time: 1_000, end_time: 2_000 },
      selectedLabel: null,
      rateWindow: "4m",
      panelRateWindow: "$__rate_interval",
      nanGuard: false,
      color: "#000",
      runQuery,
      ...props,
    },
    global: {
      plugins: [i18n, store],
      stubs: { MetricCardChart: MetricCardChartStub, AddToDashboard: AddToDashboardStub },
    },
  });

/** The labels whose distinct values a statement counts. */
const countedBy = (sql: string) =>
  [...sql.matchAll(/approx_distinct\("(\w+)"\) AS "\1"/g)].map(([, label]) => label);
/** The one label whose values a statement lists. */
const listedBy = (sql: string) => /^SELECT "(\w+)" AS zo_sql_key/.exec(sql)?.[1];

/** Answers as the server does: every label's count in one row, or one label's values. */
const answering =
  (valuesOf: (label: string) => string[]) =>
  async (_stream: unknown, { sql }: { sql: string }) => {
    const counted = countedBy(sql);
    const hits = counted.length
      ? [Object.fromEntries(counted.map((label) => [label, valuesOf(label).length]))]
      : valuesOf(listedBy(sql)!).map((value) => ({ zo_sql_key: value, zo_sql_num: 1 }));
    return { hits };
  };

const sqls = (): string[] => search.mock.calls.map(([, request]) => request.sql);
const countRequests = () =>
  search.mock.calls.map(([, request]) => request).filter(({ sql }) => countedBy(sql).length);
const lastCount = () => countRequests().at(-1)!;
const exprs = () => runQuery.mock.calls.map(([expr]) => expr);
const cardLabels = (wrapper: VueWrapper<any>) =>
  wrapper
    .findAll('[data-test="metrics-breakdown-grid"] > [data-test]')
    .map((c) => c.attributes("data-test")!.replace("metrics-breakdown-card-", ""));

const threeEach = answering((label) => values(`${label}-`, 3));

describe("MetricBreakdown", () => {
  let wrapper: VueWrapper<any>;
  let io: ReturnType<typeof installFakeIntersectionObserver>;

  beforeEach(() => {
    vi.clearAllMocks();
    search.mockImplementation(answering((label) => VALUES[label] ?? []));
    runQuery.mockResolvedValue(SERIES);
    fakeChart.getOption.mockReturnValue({ series: [] });
    fakeChart.getVisual.mockReturnValue(undefined);
    liveChart.current = fakeChart;
    io = installFakeIntersectionObserver({ autoVisible: true });
  });

  afterEach(() => {
    wrapper?.unmount();
    io.restore();
  });

  describe("value counts", () => {
    it("counts the eligible labels of the stream the query reads in one search", async () => {
      wrapper = mountBreakdown();
      await flushPromises();

      expect(search).toHaveBeenCalledTimes(1);
      // le and internal labels excluded, alphabetical.
      expect(lastCount()).toMatchObject({
        sql:
          'SELECT approx_distinct("instance") AS "instance", approx_distinct("method") AS "method", ' +
          'approx_distinct("route") AS "route", approx_distinct("status") AS "status" FROM "http_requests_total"',
        streamType: "metrics",
        startTime: 1_000,
        endTime: 2_000,
        size: 1,
      });
    });

    it("reads a histogram's _bucket stream and an exponential fallback's _count stream", async () => {
      wrapper = mountBreakdown({
        card: { ...CARD, name: "lat_bucket", cardKind: CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS },
      });
      await flushPromises();
      expect(lastCount().sql).toContain('FROM "lat_bucket"');
      wrapper.unmount();

      wrapper = mountBreakdown({
        card: { ...CARD, name: "size_bucket", cardKind: CARD_KIND.EXP_HISTOGRAM_FALLBACK },
      });
      await flushPromises();
      expect(lastCount().sql).toContain('FROM "size_count"');
    });

    it("offers an exponential fallback the labels of the _count stream it measures", async () => {
      wrapper = mountBreakdown({
        card: {
          ...CARD,
          name: "size_bucket",
          cardKind: CARD_KIND.EXP_HISTOGRAM_FALLBACK,
          labels: ["a", "b", "le"],
        },
        labelsByStream: { size_bucket: ["a", "b", "le"], size_count: ["b", "c"] },
      });
      await flushPromises();
      expect(lastCount().sql).toContain('FROM "size_count"');
      expect(countedBy(lastCount().sql)).toEqual(["b", "c"]);
    });

    it("offers a mean pair only the labels both operands carry", async () => {
      wrapper = mountBreakdown({
        card: { ...CARD, name: "lat_sum", cardKind: CARD_KIND.MEAN_PAIR, labels: ["a", "b"] },
        labelsByStream: { lat_count: ["b", "c"] },
      });
      await flushPromises();
      expect(lastCount().sql).toContain('FROM "lat_sum"');
      expect(countedBy(lastCount().sql)).toEqual(["b"]);
    });

    it("re-queries when the filters change, so the counts follow the chips", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      expect(lastCount().sql).not.toContain("WHERE");

      await wrapper.setProps({ filters: [{ label: "status", operator: "=", value: "500" }] });
      await flushPromises();
      expect(search).toHaveBeenCalledTimes(2);
      expect(lastCount().sql).toMatch(/ FROM "http_requests_total" WHERE "status" = '500'$/);
    });

    it("cancels the superseded count, and every read when the view closes", async () => {
      search.mockImplementation(() => new Promise(() => {}));
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      const aborted = () => search.mock.calls.map(([, { signal }]) => signal.aborted);
      expect(aborted()).toEqual([false, false]);

      await wrapper.setProps({ timeRange: { start_time: 1_000, end_time: 3_000 } });
      expect(aborted()).toEqual([true, true, false, false]);

      wrapper.unmount();
      expect(aborted()).toEqual([true, true, true, true]);
    });

    it("counts only the first 15 labels, in one request, even with every label on screen", async () => {
      search.mockImplementation(threeEach);
      wrapper = mountBreakdown({ card: WIDE });
      await flushPromises();
      expect(sqls().map(countedBy)).toEqual([WIDE_LABELS.slice(0, 15)]);
    });

    it("says when the counts failed, and retries them", async () => {
      search.mockRejectedValueOnce(new Error("values unavailable"));
      wrapper = mountBreakdown();
      await flushPromises();
      const notice = wrapper.find('[data-test="metrics-breakdown-counts-error"]');
      expect(notice.text()).toContain("values unavailable");

      // A stream cut before its end holds only part of the answer.
      search.mockResolvedValueOnce({ hits: [], interrupted: true });
      await notice.find('[data-test="metrics-breakdown-counts-retry"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-counts-error"]').exists()).toBe(true);

      await wrapper.find('[data-test="metrics-breakdown-counts-retry"]').trigger("click");
      await flushPromises();
      expect(search).toHaveBeenCalledTimes(3);
      expect(wrapper.find('[data-test="metrics-breakdown-counts-error"]').exists()).toBe(false);
    });
  });

  describe("grid of label charts", () => {
    it("renders one card per label, every label rather than the first 15", async () => {
      search.mockImplementation(threeEach);
      wrapper = mountBreakdown({ card: WIDE });
      await flushPromises();
      expect(cardLabels(wrapper)).toEqual(WIDE_LABELS);
      expect(wrapper.find('[data-test="metrics-breakdown-chart"]').exists()).toBe(false);
    });

    it("lays the cards out three across, two on a tablet, one on a phone", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      const grid = wrapper.find('[data-test="metrics-breakdown-grid"]');
      expect(grid.classes()).toEqual(
        expect.arrayContaining(["grid", "grid-cols-3", "max-lg:grid-cols-2", "max-md:grid-cols-1"]),
      );
    });

    it("heads each card with its label and distinct-value count, 20+ at the cap", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-card-instance"]').text()).toContain(
        "instance",
      );
      expect(wrapper.find('[data-test="metrics-breakdown-distinct-instance"]').text()).toBe(
        "20+ values",
      );
      expect(wrapper.find('[data-test="metrics-breakdown-distinct-method"]').text()).toBe(
        "3 values",
      );
      expect(wrapper.find('[data-test="metrics-breakdown-distinct-status"]').text()).toBe(
        "1 value",
      );
    });

    it("leaves a label past the count cap without a count", async () => {
      search.mockImplementation(threeEach);
      wrapper = mountBreakdown({ card: WIDE });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-distinct-a00"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="metrics-breakdown-distinct-tenant_id"]').exists()).toBe(
        false,
      );
    });

    it("charts the metric by each label, a per-step topk(10) for a 20+ label", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      // The overview stays cheap: the whole-window rank is only for the focused label.
      expect(exprs()).toEqual([
        'topk(10, sum by (instance) (rate({__name__="http_requests_total"}[4m])))',
        'sum by (method) (rate({__name__="http_requests_total"}[4m]))',
        'sum by (route) (rate({__name__="http_requests_total"}[4m]))',
        'sum by (status) (rate({__name__="http_requests_total"}[4m]))',
      ]);
      expect(wrapper.find('[data-test="metrics-breakdown-topk-instance"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="metrics-breakdown-topk-method"]').exists()).toBe(false);
    });

    it("waits for the counts before charting a counted label: only they know whether to cap", async () => {
      search.mockImplementation(() => new Promise(() => {}));
      wrapper = mountBreakdown();
      await flushPromises();
      expect(runQuery).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="metrics-breakdown-card-method-loading"]').exists()).toBe(
        true,
      );
    });

    it("caps a label of unknown cardinality: past the count cap, or when counts failed", async () => {
      search.mockImplementation(threeEach);
      wrapper = mountBreakdown({ card: WIDE });
      await flushPromises();
      expect(exprs()).toContain(
        'topk(10, sum by (tenant_id) (rate({__name__="http_requests_total"}[4m])))',
      );
      expect(exprs()).toContain('sum by (a00) (rate({__name__="http_requests_total"}[4m]))');
      wrapper.unmount();

      runQuery.mockClear();
      search.mockRejectedValue(new Error("values unavailable"));
      wrapper = mountBreakdown();
      await flushPromises();
      expect(exprs()).toContain(
        'topk(10, sum by (method) (rate({__name__="http_requests_total"}[4m])))',
      );
    });

    it("offers no filter actions on the grid: those live on a selected label", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      expect(wrapper.find('[data-test^="metrics-breakdown-add-"]').exists()).toBe(false);
    });

    it("says so when the metric has no labels to break down by", async () => {
      wrapper = mountBreakdown({ card: { ...CARD, labels: ["le", "__name__"] } });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-no-labels"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="metrics-breakdown-grid"]').exists()).toBe(false);
    });

    it("labels each tile's drill-in Drill down, with an icon, and says so above the grid", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      const drill = wrapper.find('[data-test="metrics-breakdown-select-route"]');
      expect(drill.text()).toBe("Drill down");
      expect(drill.find("svg").exists()).toBe(true);
      expect(drill.attributes("aria-label")).toBe("Drill down into route to see its values");
      expect(wrapper.text()).toContain(
        "Each chart splits this metric by one label. Drill down into a label to see its values and filter by them.",
      );
    });

    it("selects a label from its Drill down action or its header, never from its chart", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      await wrapper.find('[data-test="metrics-breakdown-select-route"]').trigger("click");
      await wrapper.find('[data-test="metrics-breakdown-distinct-method"]').trigger("click");
      // The mouseup ending a drag-to-zoom on the chart arrives as a click.
      await wrapper
        .find('[data-test="metrics-breakdown-card-status"] [data-test="breakdown-chart-stub"]')
        .trigger("click");
      expect(wrapper.emitted("update:selectedLabel")).toEqual([["route"], ["method"]]);
    });

    it("keeps the counts and charts up while a refresh re-counts the new window", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      let answer!: (value: any) => void;
      search.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));

      await wrapper.setProps({ timeRange: { start_time: 1_000, end_time: 3_000 } });
      await flushPromises();
      expect(wrapper.findAll('[data-test="breakdown-chart-stub"]')).toHaveLength(4);
      expect(wrapper.find('[data-test="metrics-breakdown-distinct-method"]').exists()).toBe(true);
      expect(runQuery).toHaveBeenCalledTimes(8);

      answer({ hits: [{ instance: 21, method: 3, route: 6, status: 1 }] });
      await flushPromises();
      expect(search).toHaveBeenCalledTimes(2);
      expect(runQuery).toHaveBeenCalledTimes(8);
      expect(wrapper.findAll('[data-test="breakdown-chart-stub"]')).toHaveLength(4);
    });
  });

  describe("lazy charts", () => {
    let lazy: ReturnType<typeof installFakeIntersectionObserver>;

    beforeEach(() => {
      lazy = installFakeIntersectionObserver();
    });

    afterEach(() => lazy.restore());

    it("charts a label only once its card scrolls into view", async () => {
      search.mockImplementation(threeEach);
      wrapper = mountBreakdown({ card: WIDE });
      await flushPromises();
      expect(runQuery).not.toHaveBeenCalled();

      const card = wrapper.find('[data-test="metrics-breakdown-card-a03"]');
      lazy.setVisible(card.element, true);
      await flushPromises();
      expect(exprs()).toEqual(['sum by (a03) (rate({__name__="http_requests_total"}[4m]))']);
    });

    it("cancels the grid's unfinished charts when a label is selected", async () => {
      search.mockImplementation(threeEach);
      runQuery.mockImplementation(() => new Promise(() => {}));
      wrapper = mountBreakdown({ card: WIDE });
      await flushPromises();
      for (const label of ["a00", "a01"])
        lazy.setVisible(
          wrapper.find(`[data-test="metrics-breakdown-card-${label}"]`).element,
          true,
        );
      await flushPromises();

      await wrapper.setProps({ selectedLabel: "a05" });
      await flushPromises();
      expect(cancelled()).toEqual(
        expect.arrayContaining([
          'sum by (a00) (rate({__name__="http_requests_total"}[4m]))',
          'sum by (a01) (rate({__name__="http_requests_total"}[4m]))',
        ]),
      );
    });

    it("cancels the grid's unfinished charts when the view closes", async () => {
      runQuery.mockImplementation(() => new Promise(() => {}));
      wrapper = mountBreakdown();
      await flushPromises();
      lazy.setVisible(wrapper.find('[data-test="metrics-breakdown-card-method"]').element, true);
      await flushPromises();

      wrapper.unmount();
      expect(cancelled()).toEqual(['sum by (method) (rate({__name__="http_requests_total"}[4m]))']);
    });
  });

  describe("a selected label", () => {
    it("replaces the grid with its large chart, its values and a way back", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-grid"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="metrics-breakdown-chart"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="metrics-breakdown-values"]').exists()).toBe(true);

      await wrapper.find('[data-test="metrics-breakdown-back"]').trigger("click");
      expect(wrapper.emitted("update:selectedLabel")).toEqual([[null]]);
    });

    it("returns to the grid once the label is cleared", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      await wrapper.setProps({ selectedLabel: null });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-grid"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="metrics-breakdown-chart"]').exists()).toBe(false);
    });

    it("lists the label's values in a table, up to 20, without sample counts", async () => {
      wrapper = mountBreakdown({ selectedLabel: "instance" });
      await flushPromises();
      const list = wrapper.find('[data-test="metrics-breakdown-values"]');
      expect(list.find('[data-test="metrics-breakdown-table"]').exists()).toBe(true);
      expect(list.findAll('[data-test^="metrics-breakdown-value-instance-"]')).toHaveLength(20);
      expect(list.text()).not.toMatch(/\d+ samples?\b/);
      expect(list.find('[data-test="metrics-breakdown-distinct-instance"]').text()).toBe(
        "20+ values",
      );
    });

    it("adds a value to the filters, or excludes it", async () => {
      wrapper = mountBreakdown({ selectedLabel: "status" });
      await flushPromises();

      await wrapper.find('[data-test="metrics-breakdown-add-status-500"]').trigger("click");
      await wrapper.find('[data-test="metrics-breakdown-exclude-status-500"]').trigger("click");

      expect(wrapper.emitted("add-filter")).toEqual([
        [{ label: "status", operator: "=", value: "500" }],
        [{ label: "status", operator: "!=", value: "500" }],
      ]);
      expect(wrapper.emitted("update:selectedLabel")).toBeFalsy();
    });

    it("charts a label with few values without topk", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();

      expect(exprs()).toEqual(['sum by (method) (rate({__name__="http_requests_total"}[4m]))']);
      expect(wrapper.find('[data-test="metrics-breakdown-topk"]').exists()).toBe(false);
    });

    it("guards a 20+ label with topk(10) and says so", async () => {
      wrapper = mountBreakdown({ selectedLabel: "instance" });
      await flushPromises();

      expect(runQuery).toHaveBeenCalledWith(
        ranked('sum by (instance) (rate({__name__="http_requests_total"}[4m]))', "instance"),
        expect.any(AbortSignal),
      );
      expect(wrapper.find('[data-test="metrics-breakdown-topk"]').text()).toContain("top 10");
    });

    it("counts a deep-linked label by its values when the count failed, and caps it when both did", async () => {
      const charted = 'sum by (method) (rate({__name__="http_requests_total"}[4m]))';
      search.mockImplementation((stream, request) =>
        listedBy(request.sql)
          ? threeEach(stream, request)
          : Promise.reject(new Error("count unavailable")),
      );
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(exprs()).toEqual([charted]);
      expect(wrapper.find('[data-test="metrics-breakdown-distinct-method"]').text()).toBe(
        "3 values",
      );
      wrapper.unmount();

      runQuery.mockClear();
      search.mockRejectedValue(new Error("values unavailable"));
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(exprs()).toEqual([ranked(charted, "method")]);
    });

    it("ignores a deep-linked label the breakdown does not offer, showing the grid", async () => {
      // `le` is never a breakdown label.
      wrapper = mountBreakdown({ selectedLabel: "le" });
      await flushPromises();

      expect(wrapper.find('[data-test="metrics-breakdown-chart"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="metrics-breakdown-grid"]').exists()).toBe(true);
      expect(exprs().some((e) => e.includes("by (le)"))).toBe(false);
    });

    it("renders exactly one chart", async () => {
      wrapper = mountBreakdown({ selectedLabel: "route" });
      await flushPromises();
      expect(wrapper.findAll('[data-test="breakdown-chart-stub"]')).toHaveLength(1);
    });

    it("cancels the previous chart query when another label is selected", async () => {
      runQuery.mockImplementationOnce(() => new Promise(() => {}));
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      const first = runQuery.mock.calls[0][0];

      await wrapper.setProps({ selectedLabel: "route" });
      await flushPromises();

      expect(cancelled()).toEqual([first]);
      expect(runQuery).toHaveBeenLastCalledWith(
        'sum by (route) (rate({__name__="http_requests_total"}[4m]))',
        expect.any(AbortSignal),
      );
    });

    it("cancels the chart query when the view closes", async () => {
      runQuery.mockImplementation(() => new Promise(() => {}));
      wrapper = mountBreakdown({ selectedLabel: "route" });
      await flushPromises();
      const expr = runQuery.mock.calls[0][0];

      wrapper.unmount();
      expect(cancelled()).toEqual([expr]);
    });

    it("never lands a superseded label's result", async () => {
      let resolveFirst!: (v: any) => void;
      runQuery.mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)));
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();

      await wrapper.setProps({ selectedLabel: "route" });
      await flushPromises();
      resolveFirst({ result: [{ metric: { method: "GET" }, values: [[1, "1"]] }] });
      await flushPromises();

      const chart = wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart.props("queries")[0].expr).toContain("by (route)");
      expect(chart.props("results")).toEqual([SERIES]);
    });

    it("titles the chart with the measure it plots: p90 for a histogram, rate for a counter", async () => {
      wrapper = mountBreakdown({
        card: { ...CARD, name: "lat_bucket", cardKind: CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS },
        selectedLabel: "method",
      });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-chart"]').text()).toContain(
        "p90 by method",
      );
      wrapper.unmount();

      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-chart"]').text()).toContain(
        "Rate by method",
      );
    });

    it("offers the right-click alert on the focused chart, on the metric's own stream", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      const chart = wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart.props("allowAlertCreation")).toBe(true);
      expect(chart.props("queries")[0].stream).toBe(CARD.name);
    });

    it("compares the focused chart, and only it, with the chosen period", async () => {
      const compare = { gapMs: 86_400_000, periodAsStr: "1 day ago" };
      wrapper = mountBreakdown({ compare, stepSeconds: 60 });
      await flushPromises();
      expect(runQuery).toHaveBeenCalled();
      expect(runQuery.mock.calls.some(([, , opts]) => opts?.window)).toBe(false);
      runQuery.mockClear();

      await wrapper.setProps({ selectedLabel: "method" });
      await flushPromises();
      const shiftedCalls = runQuery.mock.calls.filter(([, , opts]) => opts?.window);
      expect(shiftedCalls).toHaveLength(1);
      expect(shiftedCalls[0][0]).toContain("by (method)");
      const chart = wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart.props("shifted")).toHaveLength(1);
      expect(chart.props("stepSeconds")).toBe(60);
    });

    it("forecasts the focused chart per label value, and only it", async () => {
      const forecast = { method: "linear", horizon: 900, label: "forecast" };
      const timeRange = { start_time: 1_000_000_000, end_time: 4_600_000_000 };
      const twoValues = byMethod(["GET", [[4_600, "1"]]], ["POST", [[4_600, "3"]]]);
      runQuery.mockResolvedValue(twoValues);
      wrapper = mountBreakdown({ forecast, stepSeconds: 60, timeRange });
      await flushPromises();
      expect(runQuery).toHaveBeenCalled();
      expect(runQuery.mock.calls.some(([, , opts]) => opts?.instantAt)).toBe(false);
      runQuery.mockClear();

      await wrapper.setProps({ selectedLabel: "method" });
      await flushPromises();
      const fits = runQuery.mock.calls.filter(([, , opts]) => opts?.instantAt);
      expect(fits.map(([, , opts]) => opts.instantAt)).toEqual([4_600_000_000, 4_600_000_000]);
      expect(fits[0][0]).toMatch(/^predict_linear\(\(.*by \(method\).*\)\[3600s:60s\], 0\)$/);
      expect(fits[1][0]).toMatch(/, 900\)$/);
      const chart = wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart.props("forecast").until).toBe(4_600_000_000 + 900e6);
      expect(chart.props("forecast").entries).toHaveLength(1);
      const lines = chart.props("forecast").entries[0].result.result;
      expect(lines.map((line: any) => [line.metric.method, line.values[0][1]])).toEqual([
        ["GET", "1"],
        ["POST", "3"],
      ]);
    });

    it("names the focused chart's overlays, and says when the compared period has no data", async () => {
      const compare = { gapMs: 86_400_000, periodAsStr: "1 day ago" };
      runQuery.mockImplementation((_expr: string, _signal: AbortSignal, opts: any) =>
        Promise.resolve(opts?.window ? { resultType: "matrix", result: [] } : SERIES),
      );
      wrapper = mountBreakdown({ compare, stepSeconds: 60, selectedLabel: "method" });
      await flushPromises();
      const key = wrapper.find('[data-test="metrics-breakdown-overlay-key"]');
      expect(key.text()).toContain("No data 1 day ago");
      expect(key.text()).not.toContain("Forecast");
      // The chart header is one clipped row, so a phone shows the key above the chart instead.
      expect(key.classes()).toContain("max-md:hidden");
      const phoneKey = wrapper.find('[data-test="metrics-breakdown-overlay-key-phone"]');
      expect(phoneKey.classes()).toContain("md:hidden");
      expect(phoneKey.text()).toContain("No data 1 day ago");
    });

    it("names the forecast in the key only once it is drawn", async () => {
      const forecast = { method: "linear", horizon: 900, label: "forecast" };
      const timeRange = { start_time: 1_000_000_000, end_time: 4_600_000_000 };
      runQuery.mockImplementation((_expr: string, _signal: AbortSignal, opts: any) =>
        opts?.instantAt ? Promise.reject(new Error("timeout")) : Promise.resolve(SERIES),
      );
      wrapper = mountBreakdown({ forecast, stepSeconds: 60, timeRange, selectedLabel: "method" });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-overlay-key"]').exists()).toBe(false);
    });

    it("keeps the right-click alert off the small label tiles", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      const charts = wrapper.findAllComponents({ name: "MetricCardChart" });
      expect(charts.length).toBeGreaterThan(0);
      charts.forEach((chart) => expect(chart.props("allowAlertCreation")).toBe(false));
    });

    it("charts the selected window with a legend, like the overview above it", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      const chart = wrapper.findComponent({ name: "MetricCardChart" });
      expect(chart.props("timeRange")).toEqual({ start_time: 1_000, end_time: 2_000 });
      expect(chart.props("legend")).toBe(true);
    });

    it("queries once per window, not again when the card is rebuilt unchanged", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(search).toHaveBeenCalledTimes(2);
      expect(runQuery).toHaveBeenCalledTimes(1);

      // A refresh reloads the stream list first, rebuilding every card before the window moves.
      await wrapper.setProps({ card: { ...CARD }, labelsByStream: {}, filters: [] });
      await flushPromises();
      expect(search).toHaveBeenCalledTimes(2);
      expect(runQuery).toHaveBeenCalledTimes(1);

      await wrapper.setProps({ timeRange: { start_time: 3_000, end_time: 4_000 } });
      await flushPromises();
      expect(search).toHaveBeenCalledTimes(4);
      expect(lastCount().startTime).toBe(3_000);
      expect(runQuery).toHaveBeenCalledTimes(2);
    });

    describe("ranked values table", () => {
      const cell = (kind: string, value: string) =>
        wrapper.find(`[data-test="metrics-breakdown-${kind}-method-${value}"]`);
      const rankedValues = () =>
        wrapper
          .findAll('[data-test^="metrics-breakdown-value-method-"]')
          .map((c) => c.attributes("data-test")!.replace("metrics-breakdown-value-method-", ""));

      it("ranks the values by average, highest first, with chartless values last", async () => {
        runQuery.mockResolvedValue(
          byMethod(
            [
              "m0",
              [
                [1, "1"],
                [2, "1"],
              ],
            ],
            [
              "m1",
              [
                [1, "5"],
                [2, "5"],
              ],
            ],
          ),
        );
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();

        // m2 is counted by `_values` but has no series in the chart.
        expect(rankedValues()).toEqual(["m1", "m0", "m2"]);
        expect(cell("avg", "m2").find('[data-state="none"]').text()).toContain("—");
        expect(cell("latest", "m2").find('[data-state="none"]').text()).toContain("—");
        expect(cell("trend", "m2").find("path").exists()).toBe(false);
        expect(cell("trend", "m1").find("path").exists()).toBe(true);
      });

      it("averages and takes the latest over real points only, skipping null and NaN", async () => {
        runQuery.mockResolvedValue(
          byMethod([
            "m0",
            [
              [1, "2"],
              [2, "NaN"],
              [3, "4"],
              [4, null],
            ],
          ]),
        );
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();

        // Formatted like the chart's y-axis: the card's unit, the chart's decimals.
        expect(cell("avg", "m0").text()).toBe("3.00c/s");
        expect(cell("latest", "m0").text()).toBe("4.00c/s");
      });

      it("leaves its rows display-only: only a heatmap's rows select", async () => {
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();
        const row = wrapper
          .find('[data-test="metrics-breakdown-value-method-m0"]')
          .element.closest("tr")!;
        expect(row.getAttribute("tabindex")).toBeNull();
        expect(row.className).not.toContain("cursor-pointer");
      });

      it("shows each value's share of the window's total for a counter, from sums not averages", async () => {
        // m1 runs hotter but only for one step: by average it would claim 75%, by volume 3 of 7.
        runQuery.mockResolvedValue(
          byMethod(
            [
              "m0",
              [
                [1, "1"],
                [2, "1"],
                [3, "1"],
                [4, "1"],
              ],
            ],
            ["m1", [[1, "3"]]],
          ),
        );
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();

        expect(wrapper.find('[data-test="metrics-breakdown-table"]').text()).toContain("Share");
        expect(cell("share", "m0").text()).toBe("57.1%");
        expect(cell("share", "m1").text()).toBe("42.9%");
        expect(cell("share", "m2").find('[data-state="none"]').text()).toContain("—");
        // Avg stays the mean of real points.
        expect(cell("avg", "m1").text()).toBe("3.00c/s");
      });

      it("has no share column when the chart is capped to the top 10: they always sum to 100%", async () => {
        runQuery.mockResolvedValue({
          resultType: "matrix",
          result: [
            {
              metric: { instance: "pod-0" },
              values: [
                [1, "1"],
                [2, "1"],
              ],
            },
          ],
        });
        wrapper = mountBreakdown({ selectedLabel: "instance" });
        await flushPromises();

        expect(wrapper.find('[data-test="metrics-breakdown-topk"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="metrics-breakdown-avg-instance-pod-0"]').exists()).toBe(
          true,
        );
        expect(wrapper.find('[data-test^="metrics-breakdown-share-"]').exists()).toBe(false);
      });

      it("formats each row at its own magnitude, so a small tail keeps its digits", async () => {
        runQuery.mockResolvedValue(
          byMethod(
            [
              "m0",
              [
                [1, "0.003"],
                [2, "0.003"],
              ],
            ],
            [
              "m1",
              [
                [1, "5"],
                [2, "5"],
              ],
            ],
          ),
        );
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();

        expect(cell("avg", "m0").text()).toBe("0.00300c/s");
        expect(cell("latest", "m0").text()).toBe("0.00300c/s");
        expect(cell("avg", "m1").text()).toBe("5.00c/s");
      });

      it("draws the trend through a gap like the chart does, and a lone point as a dot", async () => {
        runQuery.mockResolvedValue(
          byMethod(
            [
              "m0",
              [
                [1, "1"],
                [2, "2"],
                [3, null],
                [4, "3"],
                [5, "4"],
              ],
            ],
            [
              "m1",
              [
                [1, null],
                [2, "2"],
                [3, "NaN"],
              ],
            ],
          ),
        );
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();

        const d = (value: string) => cell("trend", value).find("path").attributes("d")!;
        // One subpath spanning both sides of the gap, through all four real points.
        expect(d("m0").match(/M/g)).toHaveLength(1);
        expect(d("m0").match(/L/g)).toHaveLength(3);
        // A single real point: a zero-length segment its round cap draws as a dot.
        expect(d("m1")).toMatch(/^M[\d.]+ [\d.]+ l0 0$/);
        expect(cell("trend", "m1").find("path").attributes("stroke-linecap")).toBe("round");
      });

      it("shows a share for every additive measure: an exponential histogram's rate, an info count", async () => {
        runQuery.mockResolvedValue(byMethod(["m0", [[1, "1"]]], ["m1", [[1, "3"]]]));
        for (const cardKind of [CARD_KIND.EXP_HISTOGRAM_FALLBACK, CARD_KIND.INFO]) {
          wrapper = mountBreakdown({ card: { ...CARD, cardKind }, selectedLabel: "method" });
          await flushPromises();
          expect(cell("share", "m1").text()).toBe("75.0%");
          wrapper.unmount();
        }
      });

      it("has no share column when the values do not add up: a gauge, a p90, a mean, a median", async () => {
        runQuery.mockResolvedValue(byMethod(["m0", [[1, "1"]]], ["m1", [[1, "3"]]]));
        const cards = [
          { ...CARD, cardKind: CARD_KIND.GAUGE },
          { ...CARD, cardKind: CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS },
          { ...CARD, name: "lat_sum", cardKind: CARD_KIND.MEAN_PAIR },
          { ...CARD, cardKind: CARD_KIND.SUMMARY_QUANTILES },
        ];
        for (const card of cards) {
          // A mean pair breaks down only by labels its `_count` also carries.
          wrapper = mountBreakdown({
            card,
            labelsByStream: { lat_count: CARD.labels },
            selectedLabel: "method",
          });
          await flushPromises();
          expect(cell("avg", "m1").exists()).toBe(true);
          expect(wrapper.find('[data-test^="metrics-breakdown-share-"]').exists()).toBe(false);
          expect(wrapper.find('[data-test="metrics-breakdown-table"]').text()).not.toContain(
            "Share",
          );
          wrapper.unmount();
        }
      });

      it.each([
        ["a counter on avg(rate)", CARD_KIND.COUNTER_RATE, "avg(rate(x[4m]))", "avg(rate)", false],
        ["a counter on sum(rate)", CARD_KIND.COUNTER_RATE, "sum(rate(x[4m]))", "sum(rate)", true],
        ["a gauge on sum", CARD_KIND.GAUGE, "sum(g)", "sum", true],
        ["a gauge on avg", CARD_KIND.GAUGE, "avg(g)", "avg", false],
        [
          "a histogram on percentiles",
          CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS,
          "histogram_quantile(0.95, sum by (le) (rate(b[4m])))",
          "percentiles",
          false,
        ],
        ["an info metric on count", CARD_KIND.INFO, "count(i)", "", true],
      ])(
        "offers a share only when the function charted adds up: %s",
        async (_, cardKind, expr, footerLabel, share) => {
          runQuery.mockResolvedValue(byMethod(["m0", [[1, "1"]]], ["m1", [[1, "3"]]]));
          wrapper = mountBreakdown({
            card: { ...CARD, cardKind },
            variant: {
              queries: [{ expr, legendTemplate: "x" }],
              chartType: "line",
              unit: "short",
              footerLabel,
            },
            selectedLabel: "method",
          });
          await flushPromises();
          expect(cell("avg", "m1").exists()).toBe(true);
          expect(cell("share", "m1").exists()).toBe(share);
          if (share) expect(cell("share", "m1").text()).toBe("75.0%");
        },
      );

      it("keeps add and exclude on a value without a series", async () => {
        runQuery.mockResolvedValue(byMethod(["m0", [[1, "1"]]]));
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();

        await wrapper.find('[data-test="metrics-breakdown-add-method-m2"]').trigger("click");
        await wrapper.find('[data-test="metrics-breakdown-exclude-method-m2"]').trigger("click");
        expect(wrapper.emitted("add-filter")).toEqual([
          [{ label: "method", operator: "=", value: "m2" }],
          [{ label: "method", operator: "!=", value: "m2" }],
        ]);
      });

      it("shows the rows with a loading state, never zeros, while the chart loads", async () => {
        runQuery.mockImplementation(() => new Promise(() => {}));
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();

        expect(rankedValues()).toEqual(["m0", "m1", "m2"]);
        expect(
          wrapper.findAll('[data-test="metrics-breakdown-stat-loading"]').length,
        ).toBeGreaterThan(0);
        expect(cell("avg", "m0").text()).not.toMatch(/\d/);
      });

      it("draws each trend in its series' chart colour and highlights the series on hover", async () => {
        runQuery.mockResolvedValue(
          byMethod(
            [
              "m0",
              [
                [1, "1"],
                [2, "2"],
              ],
            ],
            [
              "m1",
              [
                [1, "3"],
                [2, "4"],
              ],
            ],
          ),
        );
        // The live chart also carries an unnamed helper series; echarts throws for a name it lacks.
        fakeChart.getOption.mockReturnValue({ series: [{ name: "m1" }, { name: "m0" }, {}] });
        fakeChart.getVisual.mockImplementation(({ seriesName }: any) => {
          if (seriesName === "m1") return "#111111";
          if (seriesName === "m0") return "#222222";
          throw new Error(`no series model ${seriesName}`);
        });
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();
        await nextFrame();
        await flushPromises();

        expect(cell("trend", "m1").find("path").attributes("stroke")).toBe("#111111");
        expect(cell("trend", "m0").find("path").attributes("stroke")).toBe("#222222");

        const row = cell("value", "m1").element.closest("tr")!;
        row.dispatchEvent(new MouseEvent("mouseenter"));
        row.dispatchEvent(new MouseEvent("mouseleave"));
        expect(fakeChart.dispatchAction.mock.calls).toEqual([
          [{ type: "highlight", seriesName: "m1" }],
          [{ type: "downplay", seriesName: "m1" }],
        ]);
      });

      const TWO = byMethod(
        [
          "m0",
          [
            [1, "1"],
            [2, "2"],
          ],
        ],
        [
          "m1",
          [
            [1, "3"],
            [2, "4"],
          ],
        ],
      );
      const settle = async () => {
        await flushPromises();
        await nextFrame();
        await flushPromises();
      };
      const stroke = (value: string) => cell("trend", value).find("path").attributes("stroke");
      /** Queues animation frames until `release`, so "before the chart is read" is not a race. */
      const holdFrames = () => {
        const queued = new Map<number, FrameRequestCallback>();
        let id = 0;
        const raf = vi
          .spyOn(window, "requestAnimationFrame")
          .mockImplementation((cb) => (queued.set(++id, cb), id));
        const caf = vi
          .spyOn(window, "cancelAnimationFrame")
          .mockImplementation((handle) => void queued.delete(handle));
        return async () => {
          raf.mockRestore();
          caf.mockRestore();
          for (const cb of queued.values()) cb(0);
          await flushPromises();
        };
      };

      it("drops the previous result's colours the moment a new result lands", async () => {
        runQuery.mockResolvedValue(TWO);
        fakeChart.getOption.mockReturnValue({ series: [{ name: "m1" }, { name: "m0" }] });
        fakeChart.getVisual.mockReturnValue("#111111");
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await settle();
        expect(stroke("m1")).toBe("#111111");

        fakeChart.getVisual.mockReturnValue("#333333");
        const release = holdFrames();
        await wrapper.setProps({ timeRange: { start_time: 1_000, end_time: 3_000 } });
        await flushPromises();
        // Landed, but its chart not yet read: no colour rather than the old one.
        expect(stroke("m1")).toBe("currentColor");

        await release();
        expect(stroke("m1")).toBe("#333333");
      });

      it("moves to the rebuilt chart on a theme switch: unbinds the old, reads the new", async () => {
        runQuery.mockResolvedValue(TWO);
        fakeChart.getOption.mockReturnValue({ series: [{ name: "m1" }, { name: "m0" }] });
        fakeChart.getVisual.mockReturnValue("#111111");
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await settle();
        expect(stroke("m1")).toBe("#111111");

        const rebuilt = makeChart();
        rebuilt.getOption.mockReturnValue({ series: [{ name: "m1" }, { name: "m0" }] });
        rebuilt.getVisual.mockReturnValue("#444444");
        liveChart.current = rebuilt;
        const theme = store.state.theme;
        const release = holdFrames();
        try {
          store.commit("appTheme", theme === "dark" ? "light" : "dark");
          await flushPromises();
          expect(stroke("m1")).toBe("currentColor");
          await release();

          const handler = fakeChart.on.mock.calls.find(([e]) => e === "finished")![1];
          expect(fakeChart.off).toHaveBeenCalledWith("finished", handler);
          expect(rebuilt.on).toHaveBeenCalledWith("finished", handler);
          expect(stroke("m1")).toBe("#444444");
        } finally {
          store.commit("appTheme", theme);
        }
      });

      it("colours and highlights every row even when one value is the empty string", async () => {
        runQuery.mockResolvedValue({
          ...TWO,
          result: [
            ...TWO.result,
            {
              metric: { method: "" },
              values: [
                [1, "1"],
                [2, "1"],
              ],
            },
          ],
        });
        // The chart leaves an empty value's legend placeholder in place as the series name.
        fakeChart.getOption.mockReturnValue({
          series: [{ name: "m1" }, { name: "m0" }, { name: "{method}" }],
        });
        fakeChart.getVisual.mockImplementation(({ seriesName }: any) => {
          const colors: Record<string, string> = {
            m1: "#111111",
            m0: "#222222",
            "{method}": "#555555",
          };
          if (!(seriesName in colors)) throw new Error(`no series model ${seriesName}`);
          return colors[seriesName];
        });
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await settle();

        expect(stroke("m1")).toBe("#111111");
        expect(stroke("m0")).toBe("#222222");
        expect(stroke("")).toBe("#555555");

        const row = cell("value", "").element.closest("tr")!;
        row.dispatchEvent(new MouseEvent("mouseenter"));
        expect(fakeChart.dispatchAction).toHaveBeenLastCalledWith({
          type: "highlight",
          seriesName: "{method}",
        });
      });

      it("reads the series colours once per result, not on every chart render", async () => {
        runQuery.mockResolvedValue(
          byMethod(
            [
              "m0",
              [
                [1, "1"],
                [2, "2"],
              ],
            ],
            [
              "m1",
              [
                [1, "3"],
                [2, "4"],
              ],
            ],
          ),
        );
        fakeChart.getOption.mockReturnValue({ series: [{ name: "m1" }, { name: "m0" }] });
        fakeChart.getVisual.mockReturnValue("#111111");
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();
        await nextFrame();
        await flushPromises();
        expect(fakeChart.getOption).toHaveBeenCalledTimes(1);

        // A hover highlight re-renders the chart, firing "finished" each time.
        const finished = fakeChart.on.mock.calls.find(([event]) => event === "finished")![1];
        finished();
        finished();
        expect(fakeChart.getOption).toHaveBeenCalledTimes(1);
      });
    });

    describe("past the value-count cap", () => {
      it("asks for its values alone, never re-scanning the first 15", async () => {
        search.mockImplementation(threeEach);
        wrapper = mountBreakdown({ card: WIDE });
        await flushPromises();
        expect(search).toHaveBeenCalledTimes(1);
        runQuery.mockClear();

        await wrapper.setProps({ selectedLabel: "tenant_id" });
        await flushPromises();
        expect(sqls().slice(1)).toEqual([
          'SELECT "tenant_id" AS zo_sql_key, count(*) AS zo_sql_num FROM "http_requests_total"' +
            " GROUP BY zo_sql_key HAVING zo_sql_key IS NOT NULL" +
            " ORDER BY zo_sql_num DESC, zo_sql_key ASC LIMIT 21",
        ]);
        expect(exprs()).toEqual([
          'sum by (tenant_id) (rate({__name__="http_requests_total"}[4m]))',
        ]);
        expect(
          wrapper.find('[data-test="metrics-breakdown-value-tenant_id-tenant_id-0"]').exists(),
        ).toBe(true);

        await wrapper.setProps({ selectedLabel: "a03" });
        await flushPromises();
        expect(sqls().slice(1).map(listedBy)).toEqual(["tenant_id", "a03"]);
        expect(runQuery).toHaveBeenLastCalledWith(
          'sum by (a03) (rate({__name__="http_requests_total"}[4m]))',
          expect.any(AbortSignal),
        );
      });

      it("caps a 20+ label from its own counts, without waiting for the first 15", async () => {
        search.mockImplementation((stream, request) =>
          listedBy(request.sql)
            ? answering(() => values("t", 21))(stream, request)
            : new Promise(() => {}),
        );
        wrapper = mountBreakdown({ card: WIDE, selectedLabel: "tenant_id" });
        await flushPromises();

        expect(exprs()).toEqual([
          ranked('sum by (tenant_id) (rate({__name__="http_requests_total"}[4m]))', "tenant_id"),
        ]);
      });

      it("shows its failed count and retries it alone", async () => {
        search.mockImplementation((stream, request) =>
          listedBy(request.sql)
            ? Promise.reject(new Error("tenant values unavailable"))
            : threeEach(stream, request),
        );
        wrapper = mountBreakdown({ card: WIDE, selectedLabel: "tenant_id" });
        await flushPromises();

        const error = wrapper.find('[data-test="metrics-breakdown-values-error"]');
        expect(error.text()).toContain("tenant values unavailable");

        search.mockImplementation(threeEach);
        await error.find('[data-test="metrics-breakdown-values-retry"]').trigger("click");
        await flushPromises();

        expect(sqls().slice(1).map(listedBy)).toEqual(["tenant_id", "tenant_id"]);
        expect(
          wrapper.find('[data-test="metrics-breakdown-value-tenant_id-tenant_id-0"]').exists(),
        ).toBe(true);
        expect(wrapper.find('[data-test="metrics-breakdown-values-error"]').exists()).toBe(false);
      });
    });
  });

  describe("the configured function", () => {
    const SEL = '{__name__="http_requests_total"}';
    const AVG = {
      queries: [{ expr: `avg(rate(${SEL}[4m]))`, legendTemplate: "http_requests_total" }],
      chartType: "line",
      unit: "count-per-sec",
      footerLabel: "avg(rate)",
    };
    const AVG_PANEL = [{ expr: `avg(rate(${SEL}[$__rate_interval]))` }];
    const INCREASE = {
      queries: [{ expr: `sum(increase(${SEL}[4m]))`, legendTemplate: "http_requests_total" }],
      chartType: "line",
      unit: "short",
      footerLabel: "sum(increase)",
    };
    const tile = (label: string) =>
      wrapper
        .findAllComponents({ name: "MetricChartTile" })
        .find((c) => c.attributes("data-test") === `metrics-breakdown-card-${label}`)!;

    it("charts every tile with the function the overview charts, split by the tile's label", async () => {
      wrapper = mountBreakdown({ variant: AVG, panelQueries: AVG_PANEL });
      await flushPromises();
      expect(exprs()).toEqual([
        `topk(10, avg by (instance) (rate(${SEL}[4m])))`,
        `avg by (method) (rate(${SEL}[4m]))`,
        `avg by (route) (rate(${SEL}[4m]))`,
        `avg by (status) (rate(${SEL}[4m]))`,
      ]);
      expect(wrapper.find('[data-test="metrics-breakdown-card-method"]').text()).toContain(
        "method",
      );
    });

    it("re-queries every tile when the function changes", async () => {
      wrapper = mountBreakdown({ variant: AVG, panelQueries: AVG_PANEL });
      await flushPromises();
      runQuery.mockClear();
      await wrapper.setProps({ variant: INCREASE });
      await flushPromises();
      expect(exprs()).toEqual([
        `topk(10, sum by (instance) (increase(${SEL}[4m])))`,
        `sum by (method) (increase(${SEL}[4m]))`,
        `sum by (route) (increase(${SEL}[4m]))`,
        `sum by (status) (increase(${SEL}[4m]))`,
      ]);
      expect(tile("method").props("unit")).toBe("short");
    });

    it("draws the tiles in the function's chart type and unit", async () => {
      wrapper = mountBreakdown({
        variant: { ...AVG, chartType: "area", unit: "short" },
        panelQueries: AVG_PANEL,
      });
      await flushPromises();
      expect(tile("method").props("chartType")).toBe("area");
      expect(tile("method").props("unit")).toBe("short");
    });

    it("re-queries the focused chart, titled with the function, and its panel follows", async () => {
      wrapper = mountBreakdown({ variant: AVG, panelQueries: AVG_PANEL, selectedLabel: "method" });
      await flushPromises();
      const chart = () => wrapper.find('[data-test="metrics-breakdown-chart"]');
      expect(exprs()).toEqual([`avg by (method) (rate(${SEL}[4m]))`]);
      expect(chart().text()).toContain("avg(rate) by method");

      await wrapper.setProps({
        variant: INCREASE,
        panelQueries: [{ expr: `sum(increase(${SEL}[$__rate_interval]))` }],
      });
      await flushPromises();
      expect(exprs().at(-1)).toBe(`sum by (method) (increase(${SEL}[4m]))`);
      expect(chart().text()).toContain("sum(increase) by method");

      await wrapper.find('[data-test="metrics-breakdown-add-to-dashboard"]').trigger("click");
      const data = wrapper
        .findComponent({ name: "AddToDashboard" })
        .props("dashboardPanelData")!.data;
      expect(data.queries[0].query).toBe(`sum by (method) (increase(${SEL}[$__rate_interval]))`);
      expect(data.config.unit).toBe(toO2Unit("short").unit);
      expect(wrapper.findComponent({ name: "AddToDashboard" }).props("defaultPanelTitle")).toBe(
        "sum(increase) by method · http_requests_total",
      );
    });

    it("names a percentile it charts rather than the function's family", async () => {
      wrapper = mountBreakdown({
        card: { ...CARD, name: "lat_bucket", cardKind: CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS },
        variant: {
          queries: [
            {
              expr: "histogram_quantile(0.95, sum by (le) (rate(lat_bucket[4m])))",
              legendTemplate: "p95",
            },
          ],
          chartType: "line",
          unit: "seconds",
          footerLabel: "percentiles",
        },
        panelQueries: [
          { expr: "histogram_quantile(0.95, sum by (le) (rate(lat_bucket[$__rate_interval])))" },
        ],
        selectedLabel: "method",
      });
      await flushPromises();
      expect(exprs()).toEqual([
        "histogram_quantile(0.95, sum by (le, method) (rate(lat_bucket[4m])))",
      ]);
      expect(wrapper.find('[data-test="metrics-breakdown-chart"]').text()).toContain(
        "p95 by method",
      );
    });

    describe("a heatmap", () => {
      const LAT: any = {
        ...CARD,
        name: "lat_bucket",
        cardKind: CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS,
        unit: "seconds",
      };
      const HEATMAP = {
        queries: [
          { expr: 'sum by (le) (rate({__name__="lat_bucket"}[4m]))', legendTemplate: "{le}" },
        ],
        chartType: "heatmap",
        unit: "count-per-sec",
        bucketUnit: "seconds",
        footerLabel: "heatmap",
      };
      const SPLIT = 'sum by (le, method) (rate({__name__="lat_bucket"}[4m]))';
      // v0..v11 at 1..12 obs/s; 40% ≤ 0.1s, 80% ≤ 0.5s, 95% ≤ 1s, so p50 0.2s, p90 0.83s, p99 1s.
      // The counts list only m0..m2.
      const bucketsOf = (values: string[]) => ({
        resultType: "matrix",
        result: values.flatMap((value, i) =>
          (
            [
              ["0.1", 0.4],
              ["0.5", 0.8],
              ["1", 0.95],
              ["+Inf", 1],
            ] as const
          ).map(([le, share]) => ({
            metric: { method: value, le },
            values: [[1, String(share * (i + 1))]],
          })),
        ),
      });
      const V = Array.from({ length: 12 }, (_, i) => `v${i}`);
      const buckets = bucketsOf(V);
      const mountHeatmap = (props: Record<string, any> = {}) =>
        mountBreakdown({
          card: LAT,
          variant: HEATMAP,
          panelQueries: [{ expr: 'sum by (le) (rate({__name__="lat_bucket"}[$__rate_interval]))' }],
          ...props,
        });
      const heatmaps = (w: VueWrapper<any>) =>
        w.findAll('[data-test^="metrics-breakdown-heatmap-"]');
      const cell = (kind: string, value: string) =>
        wrapper.find(`[data-test="metrics-breakdown-${kind}-method-${value}"]`);

      beforeEach(() => {
        runQuery.mockImplementation((expr: string) =>
          Promise.resolve(expr === SPLIT ? buckets : SERIES),
        );
      });

      it("keeps its tiles as p90 lines, and says so in their titles", async () => {
        wrapper = mountHeatmap();
        await flushPromises();
        expect(exprs()).toContain(
          'histogram_quantile(0.9, sum by (le, method) (rate({__name__="lat_bucket"}[4m])))',
        );
        expect(exprs()).not.toContain(SPLIT);
        expect(wrapper.find('[data-test="metrics-breakdown-card-method"]').text()).toContain(
          "p90 by method",
        );
        expect(wrapper.findComponent({ name: "MetricCardChart" }).props("chartType")).toBe("line");
      });

      it("draws the top 10 values by volume as heatmaps from one query, on one colour scale", async () => {
        wrapper = mountHeatmap({ selectedLabel: "method" });
        await flushPromises();

        expect(exprs()).toEqual([SPLIT]);
        expect(wrapper.find('[data-test="metrics-breakdown-chart"]').text()).toContain(
          "Heatmap by method",
        );
        expect(wrapper.find('[data-test="metrics-breakdown-topk"]').exists()).toBe(true);
        expect(heatmaps(wrapper).map((h) => h.attributes("data-test"))).toEqual(
          [11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map((i) => `metrics-breakdown-heatmap-v${i}`),
        );
        const charts = wrapper.findAllComponents({ name: "MetricCardChart" });
        expect(charts).toHaveLength(10);
        for (const chart of charts) {
          expect(chart.props("chartType")).toBe("heatmap");
          expect(chart.props("bucketUnit")).toBe(toO2Unit("seconds").unit);
          // v11's cells reach 4.8/s; the quietest value shown is scaled by it too.
          expect(chart.props("visualMapRange").min).toBe(0);
          expect(chart.props("visualMapRange").max).toBeCloseTo(4.8);
          // One precision, from the busiest: it also formats the shared bucket labels.
          expect(chart.props("decimals")).toBe(2);
        }
        // Each heatmap holds only its own value's buckets.
        const v2 = charts.at(-1)!.props("results")![0].result;
        expect(v2.map((s: any) => [s.metric.method, s.metric.le])).toEqual([
          ["v2", "0.1"],
          ["v2", "0.5"],
          ["v2", "1"],
          ["v2", "+Inf"],
        ]);
      });

      it("ranks the table by rate and gives each value's p50, p90 and p99, without a share", async () => {
        wrapper = mountHeatmap({ selectedLabel: "method" });
        await flushPromises();

        const table = wrapper.find('[data-test="metrics-breakdown-table"]');
        for (const header of ["Rate", "p50", "p90", "p99"]) expect(table.text()).toContain(header);
        for (const header of ["Share", "Avg", "Latest", "Trend"])
          expect(table.text()).not.toContain(header);
        expect(wrapper.find('[data-test^="metrics-breakdown-share-"]').exists()).toBe(false);

        const values = wrapper
          .findAll('[data-test^="metrics-breakdown-value-method-"]')
          .map((v) => v.text());
        // Values the counts listed but the buckets lack go last, in count order.
        expect(values.slice(0, 3)).toEqual(["v11", "v10", "v9"]);
        expect(values.slice(-3)).toEqual(["m0", "m1", "m2"]);

        const rate = toO2Unit("count-per-sec");
        const seconds = toO2Unit("seconds");
        expect(cell("rate", "v11").text()).toBe(
          formatUnitValue(getUnitValue(12, rate.unit, rate.unitCustom ?? "", 2)),
        );
        // Each percentile at its own precision: under 1s takes 3 decimals, 1s takes 2.
        const inSeconds = (v: number, decimals: number) =>
          formatUnitValue(getUnitValue(v, seconds.unit, seconds.unitCustom ?? "", decimals));
        expect(cell("p50", "v11").text()).toBe(inSeconds(0.2, 3));
        expect(cell("p90", "v11").text()).toBe(inSeconds(0.5 + 0.5 * (0.1 / 0.15), 3));
        expect(cell("p99", "v11").text()).toBe(inSeconds(1, 2));
        const headers = table.findAll("th").map((th) => th.text());
        expect(headers.slice(1, 5)).toEqual(["Rate", "p50", "p90", "p99"]);
        expect(cell("p50", "m0").find('[data-state="none"]').text()).toContain("—");
      });

      it("adds the busiest value's heatmap to a dashboard, or the row picked", async () => {
        wrapper = mountHeatmap({ selectedLabel: "method" });
        await flushPromises();
        const selected = () =>
          heatmaps(wrapper)
            .filter((h) => h.attributes("data-selected") === "true")
            .map((h) => h.attributes("data-test"));
        const row = (value: string) =>
          wrapper
            .find(`[data-test="metrics-breakdown-value-method-${value}"]`)
            .element.closest("tr")!;
        const add = async () => {
          await wrapper.find('[data-test="metrics-breakdown-add-to-dashboard"]').trigger("click");
          return wrapper.findComponent({ name: "AddToDashboard" });
        };

        expect(selected()).toEqual(["metrics-breakdown-heatmap-v11"]);
        expect(row("v11").className).toContain("bg-table-row-selected-bg");
        let dialog = await add();
        expect(dialog.props("dashboardPanelData")!.data.queries[0].query).toBe(
          'sum by (le) (rate({__name__="lat_bucket",method="v11"}[$__rate_interval]))',
        );

        row("v5").dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await flushPromises();
        expect(selected()).toEqual(["metrics-breakdown-heatmap-v5"]);
        expect(row("v5").className).toContain("bg-table-row-selected-bg");
        expect(row("v11").className).not.toContain("bg-table-row-selected-bg");

        dialog = await add();
        const data = dialog.props("dashboardPanelData")!.data;
        expect(data.type).toBe("heatmap");
        expect(data.queries).toHaveLength(1);
        expect(data.queries[0].query).toBe(
          'sum by (le) (rate({__name__="lat_bucket",method="v5"}[$__rate_interval]))',
        );
        expect(data.config.heatmap_mode).toBe("prometheus_histogram");
        expect(data.config.unit).toBe(toO2Unit("count-per-sec").unit);
        expect(data.config.bucket_unit).toBe(toO2Unit("seconds").unit);
        expect(dialog.props("defaultPanelTitle")).toBe("Heatmap of method = v5 · lat_bucket");
      });

      it("lifts the series cap for its heatmaps' query alone", async () => {
        wrapper = mountHeatmap();
        await flushPromises();
        await wrapper.setProps({ selectedLabel: "method" });
        await flushPromises();
        const callFor = (expr: string) => runQuery.mock.calls.find(([e]) => e === expr)!;
        // Ten values' buckets can pass the explorer's 100-series cap, which would cut the +Inf rows.
        expect(callFor(SPLIT)[2]).toEqual({ maxSeries: Infinity });
        const p90 =
          'histogram_quantile(0.9, sum by (le, method) (rate({__name__="lat_bucket"}[4m])))';
        expect(callFor(p90)).toHaveLength(2);
      });

      it("ignores a click on a row it draws no heatmap for", async () => {
        wrapper = mountHeatmap({ selectedLabel: "method" });
        await flushPromises();
        const selected = () =>
          wrapper.find('[data-test^="metrics-breakdown-heatmap-"][data-selected="true"]');
        // v0 is outside the top 10; m0 only has a count.
        for (const value of ["v0", "m0"])
          wrapper
            .find(`[data-test="metrics-breakdown-value-method-${value}"]`)
            .element.closest("tr")!
            .dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await flushPromises();
        expect(selected().attributes("data-test")).toBe("metrics-breakdown-heatmap-v11");
      });

      it("falls back to the busiest value when the picked one leaves the data", async () => {
        wrapper = mountHeatmap({ selectedLabel: "method" });
        await flushPromises();
        wrapper
          .find('[data-test="metrics-breakdown-value-method-v5"]')
          .element.closest("tr")!
          .dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await flushPromises();
        expect(
          wrapper.find('[data-test="metrics-breakdown-heatmap-v5"]').attributes("data-selected"),
        ).toBe("true");

        const without = bucketsOf(V.filter((v) => v !== "v5"));
        runQuery.mockImplementation((expr: string) =>
          Promise.resolve(expr === SPLIT ? without : SERIES),
        );
        await wrapper.setProps({ timeRange: { start_time: 1_000, end_time: 3_000 } });
        await flushPromises();
        expect(wrapper.find('[data-test="metrics-breakdown-heatmap-v5"]').exists()).toBe(false);
        expect(
          wrapper.find('[data-test="metrics-breakdown-heatmap-v11"]').attributes("data-selected"),
        ).toBe("true");
        await wrapper.find('[data-test="metrics-breakdown-add-to-dashboard"]').trigger("click");
        expect(
          wrapper.findComponent({ name: "AddToDashboard" }).props("dashboardPanelData")!.data
            .queries[0].query,
        ).toBe('sum by (le) (rate({__name__="lat_bucket",method="v11"}[$__rate_interval]))');
      });

      it("caps a 20+ label to its 10 busiest values over the window, and draws no more than 10", async () => {
        // A per-step cap can still answer more than 10 values; the client keeps its own top 10.
        runQuery.mockImplementation(() =>
          Promise.resolve({
            resultType: "matrix",
            result: bucketsOf(V).result.map((s: any) => ({
              ...s,
              metric: { instance: s.metric.method, le: s.metric.le },
            })),
          }),
        );
        wrapper = mountHeatmap({
          selectedLabel: "instance",
          timeRange: { start_time: 0, end_time: 3_600_000_000 },
        });
        await flushPromises();
        expect(exprs()).toEqual([
          'sum by (le, instance) (rate({__name__="lat_bucket"}[4m])) and on (instance) ' +
            "topk(10, sum by (instance) " +
            '(increase({__name__="lat_bucket",instance!="",le=~"[+]?[Ii]nf"}[1h] @ end())))',
        ]);
        expect(wrapper.find('[data-test="metrics-breakdown-topk"]').exists()).toBe(true);
        expect(heatmaps(wrapper)).toHaveLength(10);
        expect(heatmaps(wrapper).at(-1)!.attributes("data-test")).toBe(
          "metrics-breakdown-heatmap-v2",
        );
      });

      it("takes the heatmaps' precision from the drawn cells, not the cumulative rates", async () => {
        // Cumulative rates reach 2/s (2 decimals); each drawn cell is 0.5/s (3 decimals).
        const fine = {
          resultType: "matrix",
          result: (
            [
              ["0.1", "0.5"],
              ["0.5", "1"],
              ["1", "1.5"],
              ["+Inf", "2"],
            ] as const
          ).map(([le, v]) => ({ metric: { method: "a", le }, values: [[1, v]] })),
        };
        runQuery.mockImplementation(() => Promise.resolve(fine));
        wrapper = mountHeatmap({ selectedLabel: "method" });
        await flushPromises();
        expect(adaptiveDecimals([fine])).toBe(2);
        expect(wrapper.findComponent({ name: "MetricCardChart" }).props("decimals")).toBe(3);
        await wrapper.find('[data-test="metrics-breakdown-add-to-dashboard"]').trigger("click");
        expect(
          wrapper.findComponent({ name: "AddToDashboard" }).props("dashboardPanelData")!.data.config
            .decimals,
        ).toBe(3);
      });

      it("gives each percentile its own precision", async () => {
        // p50 ≈ 0.00083, p99 = 100: one precision for both would print p50 as 0.00.
        runQuery.mockImplementation(() =>
          Promise.resolve({
            resultType: "matrix",
            result: (
              [
                ["0.001", "0.6"],
                ["100", "0.95"],
                ["+Inf", "1"],
              ] as const
            ).map(([le, v]) => ({ metric: { method: "a", le }, values: [[1, v]] })),
          }),
        );
        wrapper = mountHeatmap({
          selectedLabel: "method",
          variant: { ...HEATMAP, bucketUnit: "short" },
        });
        await flushPromises();
        const short = toO2Unit("short");
        const fmt = (v: number, d: number) =>
          formatUnitValue(getUnitValue(v, short.unit, short.unitCustom ?? "", d));
        expect(cell("p50", "a").text()).toBe(fmt(0.001 * (0.5 / 0.6), 6));
        expect(cell("p50", "a").text()).not.toBe(fmt(0.001 * (0.5 / 0.6), 2));
        expect(cell("p99", "a").text()).toBe(fmt(100, 2));
      });

      it("drops the row affordances when the same table switches to a line function", async () => {
        wrapper = mountHeatmap({ selectedLabel: "method" });
        await flushPromises();
        const row = () =>
          wrapper.find('[data-test="metrics-breakdown-value-method-m0"]').element.closest("tr")!;
        expect(row().getAttribute("tabindex")).toBe("0");

        await wrapper.setProps({
          variant: {
            queries: [
              {
                expr: 'histogram_quantile(0.95, sum by (le) (rate({__name__="lat_bucket"}[4m])))',
                legendTemplate: "p95",
              },
            ],
            chartType: "line",
            unit: "seconds",
            footerLabel: "percentiles",
          },
        });
        await flushPromises();
        expect(row().getAttribute("tabindex")).toBeNull();
        expect(row().className).not.toContain("cursor-pointer");
      });

      it("charts a label under 20 values in full, tagged top 10 only past 10 values", async () => {
        runQuery.mockImplementation(() => Promise.resolve(bucketsOf(["a", "b"])));
        wrapper = mountHeatmap({ selectedLabel: "method" });
        await flushPromises();
        expect(exprs()).toEqual([SPLIT]);
        expect(wrapper.find('[data-test="metrics-breakdown-topk"]').exists()).toBe(false);
      });

      it("starts again from the busiest value on another label", async () => {
        wrapper = mountHeatmap({ selectedLabel: "method" });
        await flushPromises();
        wrapper
          .find('[data-test="metrics-breakdown-value-method-v5"]')
          .element.closest("tr")!
          .dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await wrapper.setProps({ selectedLabel: "route" });
        await wrapper.setProps({ selectedLabel: "method" });
        await flushPromises();
        expect(
          wrapper.find('[data-test="metrics-breakdown-heatmap-v11"]').attributes("data-selected"),
        ).toBe("true");
      });
    });
  });

  describe("add to dashboard", () => {
    const dialog = (w: VueWrapper<any>) => w.findComponent({ name: "AddToDashboard" });
    const button = (w: VueWrapper<any>) =>
      w.find('[data-test="metrics-breakdown-add-to-dashboard"]');

    it("names itself on the button, not only through an icon", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(button(wrapper).text()).toBe("Add to dashboard");
      expect(wrapper.find('[data-test="metrics-breakdown-add-to-dashboard-lock"]').exists()).toBe(
        false,
      );
    });

    it("is disabled with a lock and opens no dialog when the license locks dashboards", async () => {
      store.state.zoConfig = { ...store.state.zoConfig, features: { dashboards: "locked" } };
      try {
        wrapper = mountBreakdown({ selectedLabel: "method" });
        await flushPromises();
        expect(button(wrapper).attributes("disabled")).toBeDefined();
        expect(wrapper.find('[data-test="metrics-breakdown-add-to-dashboard-lock"]').exists()).toBe(
          true,
        );
        await button(wrapper).trigger("click");
        expect(dialog(wrapper).props("open")).toBeFalsy();
      } finally {
        store.state.zoConfig = { ...store.state.zoConfig, features: {} };
      }
    });

    it("hands the dialog a panel that reproduces the focused chart", async () => {
      const results = byMethod(
        [
          "GET",
          [
            [1, "0.004"],
            [2, "0.006"],
          ],
        ],
        [
          "POST",
          [
            [1, "0.002"],
            [2, null],
          ],
        ],
      );
      runQuery.mockResolvedValue(results);
      wrapper = mountBreakdown({
        selectedLabel: "method",
        filters: [{ label: "pod", operator: "=", value: "api-1" }],
      });
      await flushPromises();
      expect(dialog(wrapper).props("open")).toBe(false);

      await button(wrapper).trigger("click");

      const stub = dialog(wrapper);
      expect(stub.props("open")).toBe(true);
      expect(stub.props("defaultPanelTitle")).toBe("Rate by method · http_requests_total");
      const data = stub.props("dashboardPanelData")!.data;
      expect(data.type).toBe("line");
      expect(data.queryType).toBe("promql");
      expect(data.queries).toHaveLength(1);
      // The tile runs its concrete window; the panel gets `$__rate_interval`, so it follows the dashboard's range.
      expect(exprs()[0]).toBe(
        'sum by (method) (rate({__name__="http_requests_total",pod="api-1"}[4m]))',
      );
      expect(data.queries[0].query).toBe(
        'sum by (method) (rate({__name__="http_requests_total",pod="api-1"}[$__rate_interval]))',
      );
      expect(data.queries[0].customQuery).toBe(true);
      expect(data.queries[0].config.promql_legend).toBe("{method}");
      expect(data.config.unit).toBe(toO2Unit("count-per-sec").unit);
      expect(data.config.decimals).toBe(adaptiveDecimals([results]));
      expect(data.config.show_legends).toBe(true);
    });

    it.each([
      [
        "a classic histogram",
        { name: "lat_bucket", cardKind: CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS },
        'histogram_quantile(0.9, sum by (le, method) (rate({__name__="lat_bucket"}[$__rate_interval])))',
      ],
      [
        "an info metric",
        { name: "build_info", cardKind: CARD_KIND.INFO },
        'count by (method) ({__name__="build_info"})',
      ],
      [
        "a gauge",
        { name: "mem_bytes", cardKind: CARD_KIND.GAUGE },
        'avg by (method) ({__name__="mem_bytes"})',
      ],
      [
        "a summary",
        { name: "rpc_seconds", cardKind: CARD_KIND.SUMMARY_QUANTILES },
        'avg by (method) ({__name__="rpc_seconds",quantile="0.5"})',
      ],
      [
        "a mean pair",
        { name: "lat_sum", cardKind: CARD_KIND.MEAN_PAIR },
        'sum by (method) (rate({__name__="lat_sum"}[$__rate_interval])) / sum by (method) (rate({__name__="lat_count"}[$__rate_interval]))',
      ],
      [
        "an exponential histogram fallback",
        { name: "size_bucket", cardKind: CARD_KIND.EXP_HISTOGRAM_FALLBACK },
        'sum by (method) (rate({__name__="size_count"}[$__rate_interval]))',
      ],
    ])(
      "charts %s as the tile does: a line, without the card's own chart contract",
      async (_, card, query) => {
        wrapper = mountBreakdown({
          card: { ...CARD, ...card },
          // A mean pair breaks down only by labels its `_count` also carries.
          labelsByStream: { lat_count: CARD.labels },
          selectedLabel: "method",
        });
        await flushPromises();
        await button(wrapper).trigger("click");

        const data = dialog(wrapper).props("dashboardPanelData")!.data;
        expect(data.type).toBe("line");
        expect(data.config).not.toHaveProperty("heatmap_mode");
        expect(data.config).not.toHaveProperty("promql_table_mode");
        expect(data.queries[0].query).toBe(query);
      },
    );

    it("keeps the topk cap the chart runs with", async () => {
      wrapper = mountBreakdown({ selectedLabel: "instance" });
      await flushPromises();
      await button(wrapper).trigger("click");

      expect(dialog(wrapper).props("dashboardPanelData")!.data.queries[0].query).toBe(
        ranked(
          'sum by (instance) (rate({__name__="http_requests_total"}[$__rate_interval]))',
          "instance",
          "$__range",
        ),
      );
    });

    it("keeps the concrete window of a card that only charted by widening it", async () => {
      // `$__rate_interval` would resolve back to the window that came up empty.
      wrapper = mountBreakdown({ selectedLabel: "method", panelRateWindow: "30m" });
      await flushPromises();
      await button(wrapper).trigger("click");

      expect(dialog(wrapper).props("dashboardPanelData")!.data.queries[0].query).toBe(
        'sum by (method) (rate({__name__="http_requests_total"}[30m]))',
      );
    });

    it("waits until the chart's query is decided", async () => {
      search.mockImplementation(() => new Promise(() => {}));
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();

      expect(button(wrapper).attributes("disabled")).toBeDefined();
    });

    it("waits for the chart's results, whose values set the panel's decimals", async () => {
      let resolve!: (v: any) => void;
      runQuery.mockImplementation(() => new Promise((r) => (resolve = r)));
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(runQuery).toHaveBeenCalled();
      expect(button(wrapper).attributes("disabled")).toBeDefined();

      resolve(SERIES);
      await flushPromises();
      expect(button(wrapper).attributes("disabled")).toBeUndefined();
    });

    it("closes the dialog once the panel is saved", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      await button(wrapper).trigger("click");
      expect(dialog(wrapper).props("open")).toBe(true);

      dialog(wrapper).vm.$emit("save");
      await flushPromises();
      expect(dialog(wrapper).props("open")).toBe(false);
    });

    it("waits again for the chart when another label is focused", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(button(wrapper).attributes("disabled")).toBeUndefined();

      let resolve!: (v: any) => void;
      runQuery.mockImplementation(() => new Promise((r) => (resolve = r)));
      await wrapper.setProps({ selectedLabel: "route" });
      await flushPromises();
      expect(runQuery).toHaveBeenLastCalledWith(
        'sum by (route) (rate({__name__="http_requests_total"}[4m]))',
        expect.any(AbortSignal),
      );
      expect(button(wrapper).attributes("disabled")).toBeDefined();

      resolve(SERIES);
      await flushPromises();
      expect(button(wrapper).attributes("disabled")).toBeUndefined();
    });

    it("is offered on the focused chart only, not on the grid tiles", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      expect(button(wrapper).exists()).toBe(false);
    });
  });

  describe("the Outlying sort", () => {
    const steady = (v: string): [number, string][] => [
      [1, v],
      [2, v],
      [3, v],
      [4, v],
    ];
    const rankedValues = () =>
      wrapper
        .findAll('[data-test^="metrics-breakdown-value-method-"]')
        .map((c) => c.attributes("data-test")!.replace("metrics-breakdown-value-method-", ""));
    const outliers = () =>
      wrapper
        .findAll('[data-test^="metrics-breakdown-outlier-method-"]')
        .map((c) => c.attributes("data-test")!.replace("metrics-breakdown-outlier-method-", ""));

    beforeEach(() => {
      search.mockImplementation(answering(() => values("m", 4)));
      // m0 has the lowest average, from a single dip the others never share.
      runQuery.mockResolvedValue(
        byMethod(
          [
            "m0",
            [
              [1, "39"],
              [2, "39"],
              [3, "0"],
              [4, "39"],
            ],
          ],
          ["m1", steady("39")],
          ["m2", steady("38")],
          ["m3", steady("40")],
        ),
      );
    });

    it("re-ranks the values by how far their series strays, and tags the standout", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(rankedValues()).toEqual(["m3", "m1", "m2", "m0"]);
      expect(outliers()).toEqual([]);

      await wrapper.find('[data-test="metrics-breakdown-sort-outlying"]').trigger("click");
      await flushPromises();
      expect(rankedValues()[0]).toBe("m0");
      expect(outliers()).toEqual(["m0"]);

      await wrapper.find('[data-test="metrics-breakdown-sort-avg"]').trigger("click");
      await flushPromises();
      expect(outliers()).toEqual([]);
    });

    it("tags nothing when every series moves together", async () => {
      runQuery.mockResolvedValue(byMethod(["m0", steady("5")], ["m1", steady("5")]));
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      await wrapper.find('[data-test="metrics-breakdown-sort-outlying"]').trigger("click");
      await flushPromises();
      expect(outliers()).toEqual([]);
    });

    it("is not offered on the label grid", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-sort"]').exists()).toBe(false);
    });
  });

  describe("one failure message for the breakdown area (CS8)", () => {
    const failure = (over: Record<string, any> = {}) => ({
      error: "Forbidden",
      cause: { status: 403 },
      failedAt: Date.UTC(2026, 10, 1, 5, 17),
      keptAt: null,
      ...over,
    });
    const tiles = (w: VueWrapper<any>) => w.findAllComponents({ name: "MetricChartTile" });

    it("reports tiles lost on first load to the page with no line of its own, and hands the page's retry token straight to them", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      const all = tiles(wrapper);
      expect(all.length).toBeGreaterThan(1);
      for (const tile of all) tile.vm.$emit("failed", failure());
      await flushPromises();

      expect(wrapper.findComponent({ name: "MetricsFailedLine" }).exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Couldn't load");
      expect(wrapper.text()).toContain("Each chart splits this metric by one label");
      expect(wrapper.emitted("failures")!.at(-1)).toEqual([
        { total: all.length, kept: null, lost: all.length },
      ]);

      await wrapper.setProps({ retryToken: 7 });
      expect(tiles(wrapper).every((tile) => tile.props("retryToken") === 7)).toBe(true);
    });

    it("leaves a failed refresh over kept charts to the page's one sentence, and says nothing here", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      const all = tiles(wrapper);
      const keptAt = Date.UTC(2026, 10, 1, 5, 12);
      all[0].vm.$emit("failed", failure({ keptAt }));
      await flushPromises();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(wrapper.emitted("failures")!.at(-1)).toEqual([
        {
          total: all.length,
          kept: { count: 1, failedAt: Date.UTC(2026, 10, 1, 5, 17), dataFrom: keptAt },
          lost: 0,
        },
      ]);
    });

    const failFocused = async (w: VueWrapper<any>, over: Record<string, any> = {}) => {
      const focusedTile = w.findComponent({ name: "MetricChartTile" });
      focusedTile.vm.$emit("results", {
        status: over.keptAt ? "done" : "error",
        results: [],
        periodEmpty: false,
        forecastDrawn: false,
      });
      focusedTile.vm.$emit("failed", failure(over));
      await flushPromises();
      return focusedTile;
    };

    it("leaves a failed focused chart to the tile, with no line of its own and no word or dash in any stat cell (N2)", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      const focusedTile = await failFocused(wrapper);
      expect(focusedTile.props("parentReportsFailures")).toBe(true);

      expect(wrapper.findComponent({ name: "MetricsFailedLine" }).exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Couldn't load");
      const table = wrapper.find('[data-test="metrics-breakdown-values"]');
      expect(table.findAllComponents({ name: "OValue" })).toHaveLength(0);
      expect(table.text()).not.toContain("—");

      await wrapper.setProps({ retryToken: 7 });
      expect(focusedTile.props("retryToken")).toBe(7);
    });

    it("reports a failed focused chart to the page, so it never says Updated over it (CS8)", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      await failFocused(wrapper);
      expect(wrapper.emitted("failures")!.at(-1)).toEqual([{ total: 1, kept: null, lost: 1 }]);

      const keptAt = Date.UTC(2026, 10, 1, 5, 12);
      await failFocused(wrapper, { keptAt });
      expect(wrapper.emitted("failures")!.at(-1)).toEqual([
        {
          total: 1,
          kept: { count: 1, failedAt: Date.UTC(2026, 10, 1, 5, 17), dataFrom: keptAt },
          lost: 0,
        },
      ]);
      // A kept chart's failure is the page's one sentence; nothing is said here.
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });

    it("reports the focused chart's loading as busy, so the page's range status waits for it (CS2)", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      const focusedTile = wrapper.findComponent({ name: "MetricChartTile" });
      focusedTile.vm.$emit("busy", true);
      await flushPromises();
      expect(wrapper.emitted("busy")!.at(-1)).toEqual([true]);
      focusedTile.vm.$emit("busy", false);
      await flushPromises();
      expect(wrapper.emitted("busy")!.at(-1)).toEqual([false]);
    });

    it("adds no words of its own while the page announces a range change, but still reports busy", async () => {
      vi.useFakeTimers();
      wrapper = mountBreakdown({ announces: false });
      await flushPromises();
      const tile = tiles(wrapper)[0];
      tile.vm.$emit("busy", true);
      await wrapper.vm.$nextTick();
      vi.advanceTimersByTime(400);
      await wrapper.vm.$nextTick();
      const polite =
        document.body.querySelector('[data-test="region-announcer"]')?.textContent ?? "";
      expect(polite).not.toContain("Loading");
      expect(wrapper.emitted("busy")!.at(-1)).toEqual([true]);
      vi.useRealTimers();
    });

    it("goes back to the hint once every tile has recovered", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      const tile = tiles(wrapper)[0];
      tile.vm.$emit("failed", failure());
      await flushPromises();
      tile.vm.$emit("failed", null);
      await flushPromises();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("Each chart splits this metric by one label");
      expect(wrapper.emitted("failures")!.at(-1)![0]).toMatchObject({ kept: null, lost: 0 });
    });
  });

  describe("one loader for the breakdown area (M-5)", () => {
    it("holds placeholder tiles under one progress line while the metric's labels load", () => {
      wrapper = mountBreakdown({ card: { ...CARD, labels: undefined }, labelsPending: true });
      const pending = wrapper.find('[data-test="metrics-breakdown-pending"]');
      expect(pending.exists()).toBe(true);
      expect(pending.attributes("aria-busy")).toBe("true");
      expect(pending.findAll('[role="img"]').length).toBeGreaterThan(0);
      expect(pending.findAll('[role="progressbar"]')).toHaveLength(1);
      expect(wrapper.find('[data-test="metrics-breakdown-no-labels"]').exists()).toBe(false);
    });

    it("reserves the hint line and each tile's title row while the labels load, so nothing drops when they land (CS9)", () => {
      wrapper = mountBreakdown({ card: { ...CARD, labels: undefined }, labelsPending: true });
      expect(wrapper.text()).toContain("Each chart splits this metric by one label");
      const pending = wrapper.find('[data-test="metrics-breakdown-pending"]');
      const tiles = pending.findAll(".h-56");
      expect(tiles.length).toBe(3);
      for (const tile of tiles) {
        expect(tile.findComponent({ name: "PanelBar" }).exists()).toBe(true);
        expect(tile.find('[role="img"]').exists()).toBe(true);
      }
    });

    it("still says there are no labels once the schema has answered", () => {
      wrapper = mountBreakdown({ card: { ...CARD, labels: [] }, labelsPending: false });
      expect(wrapper.find('[data-test="metrics-breakdown-no-labels"]').exists()).toBe(true);
    });

    it("draws no grid-wide line: each tile draws its own panel line", async () => {
      wrapper = mountBreakdown();
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-detail-progress"]').exists()).toBe(false);
      const tiles = wrapper.findAllComponents({ name: "MetricChartTile" });
      expect(tiles.length).toBeGreaterThan(0);
      expect(wrapper.findAllComponents({ name: "LoadingProgress" })).toHaveLength(tiles.length);
      for (const tile of tiles) {
        expect(tile.props("parentReportsFailures")).toBe(true);
        expect(tile.findComponent({ name: "LoadingProgress" }).props()).toMatchObject({
          loadingProgressPercentage: 0,
          indeterminate: false,
        });
      }
    });

    it("draws the focused chart's own panel line, and no line over it from the breakdown", async () => {
      wrapper = mountBreakdown({ selectedLabel: "method" });
      await flushPromises();
      expect(wrapper.find('[data-test="metrics-breakdown-chart-progress"]').exists()).toBe(false);
      const focusedTile = wrapper.findComponent({ name: "MetricChartTile" });
      expect(wrapper.findAllComponents({ name: "LoadingProgress" })).toHaveLength(1);
      expect(focusedTile.findComponent({ name: "LoadingProgress" }).exists()).toBe(true);
    });
  });

  describe("the add-to-dashboard dialog, which loads on its own", () => {
    const load = { fail: true, loads: 0 };
    const toastSpy = vi.fn();
    const errorHandler = vi.fn();
    const mountFresh = async () => {
      vi.resetModules();
      vi.doMock("@/lib/feedback/Toast/useToast", () => ({
        toast: toastSpy,
        useToast: () => ({ toast: toastSpy }),
      }));
      vi.doMock("../AddToDashboard.vue", async () => {
        load.loads += 1;
        if (load.fail) throw new Error("chunk gone");
        return {
          __esModule: true,
          default: {
            name: "AddToDashboard",
            props: ["open"],
            template: '<div data-test="dlg" :data-open="String(open)" />',
          },
        };
      });
      const { default: C } = await import("./MetricBreakdown.vue");
      const w = mount(C as any, {
        props: {
          card: CARD,
          labelsByStream: {},
          filters: [],
          timeRange: { start_time: 1000, end_time: 2000 },
          selectedLabel: "method",
          rateWindow: "4m",
          panelRateWindow: "$__rate_interval",
          nanGuard: false,
          color: "#000",
          runQuery,
        } as any,
        global: {
          plugins: [i18n, store],
          config: { errorHandler },
          stubs: { MetricCardChart: MetricCardChartStub },
        },
      });
      await vi.waitFor(() => expect(load.loads).toBe(1));
      if (load.fail) await vi.waitFor(() => expect(errorHandler).toHaveBeenCalled());
      await flushPromises();
      return w;
    };
    const click = async (w: any) => {
      await w.find('[data-test="metrics-breakdown-add-to-dashboard"]').trigger("click");
      await flushPromises();
    };
    beforeEach(() => {
      errorHandler.mockClear();
      toastSpy.mockClear();
      load.loads = 0;
    });
    it("loads and opens", async () => {
      load.fail = false;
      const w = await mountFresh();
      await click(w);
      await vi.waitFor(() =>
        expect(w.find('[data-test="dlg"]').attributes("data-open")).toBe("true"),
      );
      w.unmount();
    });
    it("failure is told on the click, not before", async () => {
      load.fail = true;
      const w = await mountFresh();
      expect(toastSpy).not.toHaveBeenCalled();
      await click(w);
      await vi.waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
      w.unmount();
    });
    it("a click after the network is back opens the dialog", async () => {
      load.fail = true;
      const w = await mountFresh();
      await click(w);
      await vi.waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
      load.fail = false;
      await click(w);
      await vi.waitFor(() =>
        expect(w.find('[data-test="dlg"]').attributes("data-open")).toBe("true"),
      );
      expect(toastSpy).toHaveBeenCalledTimes(1);
      w.unmount();
    });
  });
});
