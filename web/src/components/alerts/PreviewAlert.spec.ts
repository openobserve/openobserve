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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import PreviewAlert from "./PreviewAlert.vue";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import { previewVerdictSentence } from "@/utils/alerts/alertReadBack";
import store from "@/test/unit/helpers/store";

vi.mock("../dashboards/PanelSchemaRenderer.vue", () => ({
  default: {
    name: "PanelSchemaRenderer",
    template: "<div data-test='panel-schema-renderer'></div>",
    props: [
      "height",
      "width",
      "panelSchema",
      "selectedTimeObj",
      "variablesData",
      "searchType",
      "is_ui_histogram",
    ],
    emits: ["result-metadata-update", "series-data-update", "error", "loading-state-change"],
    data: () => ({ noData: "", errorDetail: { message: "" } }),
  },
}));

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      result_schema: vi.fn().mockResolvedValue({
        data: { group_by: [], projections: [], timeseries_field: null },
      }),
      metrics_query: vi.fn().mockResolvedValue({
        data: { status: "success", data: { resultType: "vector", result: [] } },
      }),
      search: vi.fn().mockResolvedValue({ data: { hits: [], total: 0 } }),
    },
  });
});

const streaming = vi.hoisted(() => ({ calls: [] as any[], cancel: vi.fn() }));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (data: any, handlers: any) =>
      streaming.calls.push({ data, handlers }),
    cancelStreamQueryBasedOnRequestId: streaming.cancel,
  }),
}));

const metricsApi = vi.hoisted(() => ({
  parsePromqlQuery: vi.fn().mockResolvedValue({ data: { data: null } }),
  get_promql_series: vi.fn().mockResolvedValue({ data: { data: [] } }),
}));
vi.mock("@/services/metrics", () => ({ default: metricsApi }));

const streamMeta = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const getStreamMock = vi.hoisted(() => vi.fn());
beforeEach(() => {
  getStreamMock.mockReset();
  getStreamMock.mockImplementation(async () => ({ metrics_meta: streamMeta.value }));
});
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStream: getStreamMock }),
}));

// Imported after the mock above so it resolves to the mocked module.
import searchService from "@/services/search";
import { compareFunction } from "@/utils/alerts/alertIntents";
import alertsService from "@/services/alerts";
import { queryClient } from "@/composables/query/queryClient";
import { ALERT_FORM_CONTEXT_KEY } from "./alertFormContext";

const t = i18n.global.t as unknown as TranslateFn;

const baseFormData = () => ({
  stream_name: "test-stream",
  stream_type: "logs",
  trigger_condition: {
    period: 10,
    threshold: 5,
    operator: ">=",
  },
  query_condition: {
    aggregation: {
      function: "count",
      group_by: [],
      having: { column: "", operator: ">=", value: 1 },
    },
  },
});

async function mountComp(props: Record<string, any> = {}) {
  return mount(PreviewAlert, {
    global: {
      plugins: [i18n, store],
    },
    props: {
      query: "",
      formData: baseFormData(),
      isAggregationEnabled: false,
      selectedTab: "custom",
      isUsingBackendSql: false,
      isEditorOpen: false,
      ...props,
    },
  });
}

// ---------------------------------------------------------------------------
// Shared verdict harness
//
// Used by the PromQL and the SQL verdict blocks, so both assert the sentence the
// user reads the same way.
// ---------------------------------------------------------------------------

/** The sentence the rail shows for the current verdict, read from the form the way AddAlert does. */
const sentenceOf = (w: VueWrapper<any>): string => {
  const fd = w.props("formData") as any;
  const type = (w.props("selectedTab") as string) || "custom";
  return previewVerdictSentence(
    w.vm.evaluationStatus,
    {
      ...fd,
      is_real_time: String(fd.is_real_time ?? "false"),
      query_condition: { ...fd.query_condition, type },
    },
    t,
    { countsEvents: type === "custom" && !w.props("isAggregationEnabled") },
  );
};

/** How each kind of count reads in the sentence; PromQL words a quiet zero as "no series". */
const COUNTED = {
  series: (n: number, trigger: boolean) =>
    !trigger && n === 0 ? "no series" : `${n} ${t("alerts.verdict.series", n)}`,
  events: (n: number) => `${n} ${t("alerts.verdict.events", n)}`,
  rows: (n: number) => `${n} ${t("alerts.verdict.rows", n)}`,
  groups: (n: number) => `${n} ${t("alerts.verdict.groups", n)}`,
} as const;

/**
 * Assert a verdict by the sentence the user reads: whether it fires, what it counted and the noun.
 *
 * `level` names the severity the sentence must report. Only a fired warning says its name: a
 * critical one reads with the critical limit, and a single band has nothing to disambiguate.
 */
const expectVerdict = (
  w: VueWrapper<any>,
  opts: {
    matched: number;
    trigger: boolean;
    label?: keyof typeof COUNTED;
    level?: "critical" | "warning" | null;
  },
) => {
  expect(w.vm.evaluationStatus).toBeTruthy();
  expect(w.vm.evaluationStatus?.wouldTrigger).toBe(opts.trigger);
  expect(w.vm.evaluationStatus?.count).toBe(opts.matched);
  expect(w.vm.evaluationStatus?.level ?? null).toBe(opts.level ?? null);

  const sentence = sentenceOf(w);
  expect(sentence).toMatch(opts.trigger ? /^Would (alert|fire)/ : /^(Quiet now|Would not fire)/);
  // The space before keeps "4 rows" from passing on "14 rows".
  expect(sentence).toContain(` ${COUNTED[opts.label ?? "series"](opts.matched, opts.trigger)}`);
  const warning = t("alerts.previewEvaluation.levelWarning");
  if (opts.level === "warning") expect(sentence).toContain(warning);
  else expect(sentence).not.toContain(warning);
};

/** Drive the real template wiring, not the handler directly. */
const emitResultMetadata = async (w: VueWrapper<any>, payload: any) => {
  w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("result-metadata-update", payload);
  await nextTick();
};

/** Answer the latest verdict search: a builder alert is judged from its own window, not the chart. */
const answerVerdict = async (frames: Record<string, any>[]) => {
  const call = streaming.calls[streaming.calls.length - 1];
  for (const { hits, total, ...flags } of frames) {
    call.handlers.data(call.data, {
      type: "search_response_metadata",
      content: { ...flags, results: { total } },
    });
    if (hits)
      call.handlers.data(call.data, {
        type: "search_response_hits",
        content: { results: { hits } },
      });
  }
  call.handlers.complete(call.data, {});
  await nextTick();
};

describe("PreviewAlert - rendering", () => {
  let wrapper: VueWrapper<any>;

  beforeEach(async () => {
    wrapper = await mountComp();
  });

  afterEach(() => wrapper?.unmount());

  it("renders without errors", () => {
    expect(wrapper.exists()).toBe(true);
  });

  it("renders the preview chart container", () => {
    expect(wrapper.find('[data-test="alert-preview-chart"]').exists()).toBe(true);
  });

  it("shows placeholder when query is empty and selectedTab is sql", async () => {
    await wrapper.setProps({ query: "", selectedTab: "sql" });

    await nextTick();
    // There should be some element visible (the empty-query placeholder)
    expect(wrapper.html()).not.toBe("");
  });

  it("shows placeholder when query is empty and selectedTab is promql", async () => {
    await wrapper.setProps({ query: "", selectedTab: "promql" });
    await nextTick();
    expect(wrapper.html()).not.toBe("");
  });

  it("does NOT show PanelSchemaRenderer when chartData has no type (empty object)", async () => {
    const w = await mountComp({ query: "", selectedTab: "custom" });
    // chartData = {} → truthy but v-else-if="chartData" is true for a non-empty-ish ref
    // The component renders PanelSchemaRenderer based on chartData being set;
    // when query is empty we just verify the chart container exists without error.
    expect(w.find('[data-test="alert-preview-chart"]').exists()).toBe(true);
    w.unmount();
  });
});

describe("PreviewAlert - props", () => {
  afterEach(() => vi.clearAllMocks());

  it("accepts all props with defaults", async () => {
    const w = await mountComp();
    expect(w.props().query).toBe("");
    expect(w.props().isAggregationEnabled).toBe(false);
    expect(w.props().selectedTab).toBe("custom");
    expect(w.props().isUsingBackendSql).toBe(false);
    w.unmount();
  });

  it("accepts explicit prop values", async () => {
    const w = await mountComp({
      query: "SELECT count(*) FROM logs",
      isAggregationEnabled: true,
      selectedTab: "sql",
      isUsingBackendSql: true,
    });
    expect(w.props().query).toBe("SELECT count(*) FROM logs");
    expect(w.props().isAggregationEnabled).toBe(true);
    expect(w.props().selectedTab).toBe("sql");
    expect(w.props().isUsingBackendSql).toBe(true);
    w.unmount();
  });

  it("isEditorOpen defaults to false", async () => {
    const w = await mountComp();
    expect(w.props().isEditorOpen).toBe(false);
    w.unmount();
  });
});

describe("PreviewAlert - PanelSchemaRenderer integration", () => {
  afterEach(() => vi.clearAllMocks());

  it("renders PanelSchemaRenderer when chartData is set", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs" });
    w.vm.chartData = { type: "line", queries: [] };
    await nextTick();
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });
    expect(renderer.exists()).toBe(true);
    w.unmount();
  });

  it("reports after each load whether the chart came back empty", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs" });
    w.vm.chartData = { type: "line", queries: [] };
    await nextTick();
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });

    renderer.vm.$emit("loading-state-change", true);
    (renderer.vm as unknown as { noData: string }).noData = "No Data";
    renderer.vm.$emit("loading-state-change", false);
    await flushPromises();
    (renderer.vm as unknown as { noData: string }).noData = "";
    renderer.vm.$emit("loading-state-change", false);
    await flushPromises();

    expect(w.emitted("data-state")).toEqual([[true], [false]]);
    w.unmount();
  });

  it("emits no data state for a failed load", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs" });
    w.vm.chartData = { type: "line", queries: [] };
    await nextTick();
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });
    const state = renderer.vm as unknown as { noData: string; errorDetail: { message: string } };

    state.noData = "No Data";
    state.errorDetail = { message: "column not found" };
    renderer.vm.$emit("loading-state-change", false);
    await flushPromises();

    expect(w.emitted("data-state")).toBeUndefined();
    w.unmount();
  });

  it("reports a failed query to its host, and not a cleared error", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs" });
    w.vm.chartData = { type: "line", queries: [] };
    await nextTick();
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });

    renderer.vm.$emit("error", { message: "column zo_x not found" });
    renderer.vm.$emit("error", { message: "" });
    renderer.vm.$emit("error", null);

    expect(w.emitted("query-error")).toEqual([["column zo_x not found"]]);
    w.unmount();
  });

  it("passes panelSchema prop to PanelSchemaRenderer", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs" });
    const mockData = { type: "line", queries: [] };
    w.vm.chartData = mockData;
    await nextTick();
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });
    expect(renderer.props("panelSchema")).toEqual(mockData);
    w.unmount();
  });

  it("passes empty variablesData to PanelSchemaRenderer", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs" });
    w.vm.chartData = { type: "line" };
    await nextTick();
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });
    expect(renderer.props("variablesData")).toEqual({});
    w.unmount();
  });

  it("passes is_ui_histogram=false when custom mode with aggregation", async () => {
    const w = await mountComp({
      query: "SELECT count(*) FROM logs",
      isUsingBackendSql: true,
      selectedTab: "custom",
      isAggregationEnabled: true,
    });
    w.vm.chartData = { type: "line" };
    await nextTick();
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });
    // shouldUseHistogram = false when custom+aggregation
    expect(renderer.props("is_ui_histogram")).toBe(false);
    w.unmount();
  });
});

describe("PreviewAlert - refreshData method", () => {
  afterEach(() => vi.clearAllMocks());

  it("exposes refreshData method", async () => {
    const w = await mountComp();
    expect(typeof w.vm.refreshData).toBe("function");
    w.unmount();
  });

  it("returns early when query is empty", async () => {
    const w = await mountComp({ query: "" });
    // chartData should remain {} when no query
    expect(w.vm.chartData).toEqual({});
    w.unmount();
  });

  it("does not throw when trigger_condition is missing", async () => {
    const w = await mountComp({
      query: "SELECT * FROM logs",
      formData: { stream_name: "test", stream_type: "logs" },
    });
    expect(() => w.vm.refreshData()).not.toThrow();
    w.unmount();
  });

  it("sets chartData after refreshData in custom mode", async () => {
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "custom",
      formData: baseFormData(),
    });

    w.vm.refreshData();
    await nextTick();

    expect(w.vm.chartData).toBeDefined();
    w.unmount();
  });

  it("sets chartData after refreshData in promql mode", async () => {
    const w = await mountComp({
      query: "up",
      selectedTab: "promql",
      formData: baseFormData(),
    });

    w.vm.refreshData();
    await nextTick();

    expect(w.vm.chartData).toBeDefined();
    w.unmount();
  });

  // A binary operator or an aggregation strips every label, so the series comes
  // back with an empty label set that the legend would otherwise render as "{}".
  it('names a label-less promql series after the stream, not "{}"', async () => {
    const w = await mountComp({
      query: "a / on(instance, job) b",
      selectedTab: "promql",
      formData: baseFormData(),
    });

    w.vm.refreshData();
    await nextTick();

    expect(w.vm.dashboardPanelData?.data?.queries?.[0]?.config?.promql_legend_fallback).toBe(
      "test-stream",
    );
    w.unmount();
  });

  it("sets queryType to sql in custom mode", async () => {
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "custom",
      formData: baseFormData(),
    });

    w.vm.refreshData();
    await nextTick();

    expect(w.vm.dashboardPanelData?.data?.queryType).toBe("sql");
    w.unmount();
  });

  // A chart auto-scales to its DATA. Drawing a threshold line without widening
  // the axis to hold it is how the line goes missing in the case that matters
  // most — an alert that is NOT currently firing, where every value sits below
  // the threshold. `thresholdAxisBounds` only ever widens, so this cannot clip
  // data that already crosses the line.
  it("widens the y-axis to keep the threshold line on screen (custom mode)", async () => {
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "custom",
      formData: baseFormData(), // threshold: 5
    });

    w.vm.refreshData();
    await nextTick();

    const config = w.vm.chartData.config;
    expect(config.mark_line).toEqual([expect.objectContaining({ value: "5" })]);
    expect(config.y_axis_max).toBeGreaterThan(5);
    w.unmount();
  });

  it("draws the opened marker in the app timezone the series use, and ends at the given window", async () => {
    const savedZone = store.state.timezone;
    store.state.timezone = "Etc/GMT-14";
    const base = baseFormData();
    const formData = {
      ...base,
      query_condition: {
        ...base.query_condition,
        promql_condition: { column: "value", operator: "=", value: 2 },
      },
    };
    const openedMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const endMicros = Date.UTC(2026, 11, 1, 12, 0, 0) * 1000;
    const w = await mountComp({
      query: "up",
      selectedTab: "promql",
      formData,
      eventAtMicros: openedMs * 1000,
      windowEndMicros: endMicros,
    });

    w.vm.refreshData();
    await nextTick();

    const opened = w.vm.chartData.config.mark_line.find(
      (m: { type: string }) => m.type === "xAxis",
    );
    expect(opened.value).toBe(
      openedMs + 14 * 3_600_000 + new Date(openedMs).getTimezoneOffset() * 60_000,
    );
    expect(w.vm.dashboardPanelData.meta.dateTime.end_time.getTime()).toBe(endMicros);
    store.state.timezone = savedZone;
    w.unmount();
  });

  it("leaves the editor's preview without a marker and ending now", async () => {
    const before = Date.now();
    const w = await mountComp({ query: "up", selectedTab: "promql", formData: baseFormData() });

    w.vm.refreshData();
    await nextTick();

    expect(w.vm.chartData.config.mark_line.some((m: { type: string }) => m.type === "xAxis")).toBe(
      false,
    );
    expect(w.vm.dashboardPanelData.meta.dateTime.end_time.getTime()).toBeGreaterThanOrEqual(
      before * 1000,
    );
    w.unmount();
  });

  it.each([
    ["a new limit", { threshold: 8 }, {}, [expect.objectContaining({ value: "8" })]],
    ["a limit that needs fixing", { threshold: 2.5 }, {}, []],
    ["a real-time alert", {}, { is_real_time: "true" }, []],
  ])("redraws the limit line at once for %s", async (_, tc, top, lines) => {
    const w = await mountComp({ query: "SELECT * FROM logs", selectedTab: "custom" });
    await flushPromises();
    const next = baseFormData();
    await w.setProps({
      formData: { ...next, ...top, trigger_condition: { ...next.trigger_condition, ...tc } },
    });
    await nextTick();
    expect(w.vm.chartData.config.mark_line).toEqual(lines);
    w.unmount();
  });

  it("withdraws the verdict while the limit needs fixing", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs", selectedTab: "custom" });
    (w.vm as any).evaluateAndSetStatus(3);
    const next = baseFormData();
    await w.setProps({
      formData: { ...next, trigger_condition: { ...next.trigger_condition, threshold: 2.5 } },
    });
    expect((w.vm.$.exposed as any).evaluationStatus.value).toBeNull();
    w.unmount();
  });

  // The renderer takes min(y_axis_min, data min), so a floor above 0 would start the axis at the data.
  it.each([
    [2, undefined],
    [-2, -2.2],
  ])("keeps a PromQL limit of %s on screen with the axis floor at %s", async (limit, floor) => {
    const formData = baseFormData() as any;
    formData.query_condition.promql_condition = { column: "value", operator: "=", value: limit };
    const w = await mountComp({ query: "up", selectedTab: "promql", formData });

    w.vm.refreshData();
    await nextTick();

    const config = w.vm.chartData.config;
    expect(config.mark_line).toEqual([expect.objectContaining({ value: String(limit) })]);
    expect(config.y_axis_max).toBeGreaterThan(limit);
    expect(config.y_axis_min).toBe(floor);
    w.unmount();
  });

  it("drops the headroom when the threshold goes away, rather than leaving it stale", async () => {
    const formData = baseFormData() as any;
    formData.query_condition.promql_condition = { column: "value", operator: "=", value: 2 };
    const w = await mountComp({ query: "up", selectedTab: "promql", formData });

    w.vm.refreshData();
    await nextTick();
    expect(w.vm.chartData.config.y_axis_max).toBeDefined();

    const cleared = baseFormData() as any;
    cleared.query_condition.promql_condition = null;
    await w.setProps({ formData: cleared });
    w.vm.refreshData();
    await nextTick();

    expect(w.vm.chartData.config.mark_line).toEqual([]);
    expect(w.vm.chartData.config.y_axis_min).toBeUndefined();
    expect(w.vm.chartData.config.y_axis_max).toBeUndefined();
    w.unmount();
  });

  it("clones chartData (not same reference as dashboardPanelData.data)", async () => {
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "custom",
      formData: baseFormData(),
    });

    w.vm.refreshData();
    await nextTick();

    expect(w.vm.chartData).not.toBe(w.vm.dashboardPanelData?.data);
    w.unmount();
  });
});

describe("PreviewAlert - fetchQuerySchema stream guard", () => {
  afterEach(() => vi.clearAllMocks());

  // Reproduces the production 400: the alert editor can mount (and this
  // watcher fire) before the user has picked a stream, firing result_schema
  // with no real stream/stream_type behind the query.
  it("does not call result_schema when stream_name is missing", async () => {
    const formData = baseFormData() as any;
    formData.stream_name = "";
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "sql",
      formData,
    });

    w.vm.refreshData();
    await flushPromises();

    expect(searchService.result_schema).not.toHaveBeenCalled();
    w.unmount();
  });

  it("runs no builder preview while a stream-type switch has cleared the stream", async () => {
    const formData = baseFormData() as any;
    formData.stream_name = "";
    formData.stream_type = "metrics";
    const w = await mountComp({
      query: 'SELECT count(*) FROM "old_logs"',
      selectedTab: "custom",
      isAggregationEnabled: false,
      formData,
    });

    w.vm.refreshData();
    await flushPromises();

    expect(w.vm.chartData).toEqual({});
    w.unmount();
  });

  it("does not call result_schema when stream_type is missing", async () => {
    const formData = baseFormData() as any;
    formData.stream_type = "";
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "sql",
      formData,
    });

    w.vm.refreshData();
    await flushPromises();

    expect(searchService.result_schema).not.toHaveBeenCalled();
    w.unmount();
  });

  it("calls result_schema once the form has a real stream", async () => {
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "sql",
      formData: baseFormData(),
    });

    await flushPromises();

    expect(searchService.result_schema).toHaveBeenCalled();
    w.unmount();
  });

  it("applies the same guard to the custom+aggregation path", async () => {
    const formData = baseFormData() as any;
    formData.stream_name = "";
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "custom",
      isAggregationEnabled: true,
      formData,
    });

    expect(() => w.vm.refreshData()).not.toThrow();
    await flushPromises();

    // The aggregation branch builds the chart locally and never reaches
    // result_schema regardless, but it must not throw or leave stale state.
    expect(searchService.result_schema).not.toHaveBeenCalled();
    w.unmount();
  });
});

describe("PreviewAlert - SQL series names", () => {
  afterEach(() => vi.clearAllMocks());

  const schema = () =>
    vi.mocked(searchService.result_schema).mockResolvedValueOnce({
      data: {
        group_by: ["zo_sql_key"],
        projections: ["zo_sql_key", "value"],
        timeseries_field: "zo_sql_key",
      },
    } as never);

  it("leaves every series unnamed by default, as before", async () => {
    schema();
    const w = await mountComp({ query: "SELECT 1", selectedTab: "sql" });
    await flushPromises();

    expect(w.vm.chartData.config.axis_label_mode).toBeUndefined();
    expect(w.vm.chartData.queries[0].fields.y.map((f: { label: string }) => f.label)).toEqual([""]);
    w.unmount();
  });

  it("names a series from the host's labels and hides the axis names", async () => {
    schema();
    const w = await mountComp({
      query: "SELECT 1",
      selectedTab: "sql",
      seriesLabels: { value: "Matching rows" },
    });
    await flushPromises();

    expect(w.vm.chartData.config.axis_label_mode).toBe("hide");
    expect(w.vm.chartData.queries[0].fields.y.map((f: { label: string }) => f.label)).toEqual([
      "Matching rows",
    ]);
    expect(w.vm.chartData.queries[0].fields.x.every((f: { label: string }) => !f.label)).toBe(true);
    w.unmount();
  });
});

describe("PreviewAlert - exposeRefresh and resizeChart", () => {
  afterEach(() => vi.clearAllMocks());

  it("exposes resizeChart method", async () => {
    const w = await mountComp();
    expect(typeof w.vm.resizeChart).toBe("function");
    w.unmount();
  });

  it("exposes evaluationStatus", async () => {
    const w = await mountComp();
    expect("evaluationStatus" in w.vm).toBe(true);
    w.unmount();
  });
});

describe("PreviewAlert - evaluateAndSetStatus", () => {
  afterEach(() => vi.clearAllMocks());

  it("sets evaluationStatus to wouldTrigger=true when resultCount >= threshold", async () => {
    const w = await mountComp({
      formData: {
        ...baseFormData(),
        trigger_condition: { period: 10, threshold: 3, operator: ">=" },
        is_real_time: false,
      },
    });

    (w.vm as any).evaluateAndSetStatus(5);

    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);
    w.unmount();
  });

  it("sets evaluationStatus to wouldTrigger=false when resultCount < threshold", async () => {
    const w = await mountComp({
      formData: {
        ...baseFormData(),
        trigger_condition: { period: 10, threshold: 10, operator: ">=" },
        is_real_time: false,
      },
    });

    (w.vm as any).evaluateAndSetStatus(2);

    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(false);
    w.unmount();
  });

  it("always returns wouldTrigger=true for real-time alerts", async () => {
    const w = await mountComp({
      formData: {
        ...baseFormData(),
        trigger_condition: { period: 10, threshold: 100, operator: ">=" },
        is_real_time: true,
      },
    });

    (w.vm as any).evaluateAndSetStatus(0);

    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);
    w.unmount();
  });

  it("handles != operator", async () => {
    const w = await mountComp({
      formData: {
        ...baseFormData(),
        trigger_condition: { period: 10, threshold: 5, operator: "!=" },
        is_real_time: false,
      },
    });

    (w.vm as any).evaluateAndSetStatus(3);
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);

    (w.vm as any).evaluateAndSetStatus(5);
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(false);
    w.unmount();
  });
});

describe("PreviewAlert - watcher behavior", () => {
  afterEach(() => vi.clearAllMocks());

  it("does not refresh when query is empty in watch", async () => {
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "custom",
    });
    await w.setProps({ query: "" });
    await flushPromises();

    // With empty query, watch won't call refreshData
    expect(w.vm.chartData).toBeDefined();
    w.unmount();
  });

  it("drops the verdict when the SQL changes until the new query returns a result", async () => {
    const w = await mountComp({
      query: `SELECT count(*) AS zo_sql_num FROM "logs"`,
      selectedTab: "sql",
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 5, operator: ">=" },
      },
    });
    await flushPromises();
    await emitResultMetadata(w, [[{ total: 4001 }]]);
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);

    await w.setProps({ query: "SELECT FROM WHERE oops" });
    expect(w.vm.evaluationStatus).toBeNull();

    await w.setProps({ query: `SELECT count(*) AS zo_sql_num FROM "logs" WHERE a=1` });
    w.vm.refreshData();
    await flushPromises();
    await emitResultMetadata(w, [[{ total: 2 }]]);
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(false);
    w.unmount();
  });

  it("shows no verdict while the query fails, even a stale one emitted after the error", async () => {
    const w = await mountComp({
      query: `SELECT count(*) AS zo_sql_num FROM "logs"`,
      selectedTab: "sql",
      formData: { ...baseFormData(), is_real_time: false },
    });
    await flushPromises();
    const exposed = w.vm.$.exposed as any;
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });
    await emitResultMetadata(w, [[{ total: 1000 }]]);
    expect(exposed.evaluationStatus.value?.wouldTrigger).toBe(true);

    renderer.vm.$emit("error", { message: "Search field not found", code: 400 });
    await nextTick();
    await emitResultMetadata(w, [[{ total: 1000 }]]);
    expect(exposed.evaluationStatus.value).toBeNull();
    expect(exposed.queryFailed.value).toBe(true);

    // The next run clears the error as it starts; the summary keeps it until that run answers.
    renderer.vm.$emit("loading-state-change", true);
    renderer.vm.$emit("error", { message: "", code: "" });
    await nextTick();
    expect(exposed.evaluationStatus.value).toBeNull();
    expect(exposed.queryFailed.value).toBe(true);
    await emitResultMetadata(w, [[{ total: 2 }]]);
    renderer.vm.$emit("loading-state-change", false);
    await nextTick();
    expect(exposed.evaluationStatus.value?.wouldTrigger).toBe(false);
    expect(exposed.queryFailed.value).toBe(false);
    w.unmount();
  });

  it("blames the query only for a 4xx, not for a server or network failure", async () => {
    const w = await mountComp({ query: "up", selectedTab: "promql" });
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });
    for (const code of [503, 429, 401, "403", 408]) {
      renderer.vm.$emit("error", { message: "boom", code });
      await nextTick();
      expect((w.vm.$.exposed as any).queryFailed.value, String(code)).toBe(false);
    }
    renderer.vm.$emit("error", { message: "parse error", code: "400" });
    await nextTick();
    expect((w.vm.$.exposed as any).queryFailed.value).toBe(true);
    w.unmount();
  });

  it.each([
    [400, "Search field not found: nosuchcol", true],
    [503, "upstream connect error", false],
  ])(
    "a %s from the chart shows the error state, naming the server message only for a 4xx",
    async (code, message, named) => {
      const w = await mountComp({ query: "SELECT nosuchcol FROM logs", selectedTab: "sql" });
      await flushPromises();
      const renderer = w.findComponent({ name: "PanelSchemaRenderer" });
      expect(renderer.props("panelSchema").error_config?.custom_error_handeling).toBe(true);
      expect(w.find('[data-test="query-error-state"]').exists()).toBe(false);

      renderer.vm.$emit("error", { message, code });
      await nextTick();
      const shown = w.find('[data-test="query-error-state"]');
      expect(shown.exists()).toBe(true);
      expect(shown.text().includes("nosuchcol") || shown.text().includes(message)).toBe(named);
      w.unmount();
    },
  );

  it("chartData is defined after prop update", async () => {
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "custom",
    });

    await w.setProps({ formData: { ...baseFormData(), stream_name: "new-stream" } });
    await flushPromises();

    expect(w.vm.chartData).toBeDefined();
    w.unmount();
  });
});

describe("PreviewAlert - cleanAggregationQuery", () => {
  afterEach(() => vi.clearAllMocks());

  it("exposes cleanAggregationQuery internally (internal test via refreshData)", async () => {
    const w = await mountComp({
      query:
        "SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_val FROM stream GROUP BY zo_sql_key HAVING zo_sql_val >= 10",
      selectedTab: "custom",
      isAggregationEnabled: true,
      formData: {
        ...baseFormData(),
        query_condition: {
          aggregation: {
            function: "count",
            group_by: [],
            having: { column: "count", operator: ">=", value: 10 },
          },
        },
        trigger_condition: { period: 10, threshold: 5, operator: ">=" },
      },
    });

    // Just verify component doesn't throw
    w.vm.refreshData();
    await nextTick();
    expect(w.vm.chartData).toBeDefined();
    w.unmount();
  });
});

describe("PreviewAlert - onMounted behavior", () => {
  afterEach(() => vi.clearAllMocks());

  it("does not call refreshData on mount when query is empty", async () => {
    const w = await mountComp({ query: "", selectedTab: "custom" });
    await nextTick();
    await flushPromises();

    // chartData stays empty object when no query on mount
    expect(w.vm.chartData).toEqual({});
    w.unmount();
  });

  it("does not call refreshData on mount for promql (skipped by design)", async () => {
    const w = await mountComp({ query: "up", selectedTab: "promql" });
    await nextTick();
    await flushPromises();

    // promql skips onMounted refresh intentionally
    expect(w.vm.chartData).toBeDefined();
    w.unmount();
  });
});

// ---------------------------------------------------------------------------
// PromQL verdict
//
// The backend evaluates a PromQL alert on TWO axes (src/core/src/alerts/mod.rs:272
// calling config/src/meta/alerts/aggregation_level.rs `evaluate_level_over_items`):
// the LAST sample of each returned series is classified against
// `query_condition.promql_condition` (critical) and, when set,
// `promql_warning_value` (warning); only THEN is a series COUNT gated by
// `trigger_condition` ("having series >= 1").
//
// The preview must answer that same question. Counting the series the query
// returned and comparing that to the count gate answers "did the metric return any
// data at all?", which is a tautology — such a preview says WOULD TRIGGER for a
// fleet sitting at 20%.
//
// Fixtures use STRING sample values and interleaved `null` points because that is
// what production sends: the HTTP metrics-query response serialises each sample as
// [ts, value.to_string()] (the `impl Serialize for Sample`,
// src/config/src/meta/promql/value.rs:176-186) and the streaming overlay pushes
// [Date, null] anchors onto every series (overlayNewDataOnOldOptions.ts:80).
// That serializer is a property of the HTTP RESPONSE, which is what the frontend
// consumes — it is NOT on the alert-evaluation path. The engine destructures an
// in-process `Value::Matrix` (mod.rs:251), where `last_sample.value` is a raw f64
// and never round-trips through a string.
// ---------------------------------------------------------------------------
describe("PreviewAlert - PromQL verdict", () => {
  // The degenerate-shape tests spy on console.error; setupTests.ts already wraps
  // it, so a leaked spy would silently swallow warnings for the rest of the file.
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const T0 = 1700000000000;
  const EN = "en-us";
  /** One PromQL series as convertPromQLData emits it: [time, "value"] pairs. */
  const series = (name: string, values: Array<string | number | null>) => ({
    name,
    data: values.map((v, i) => [T0 + i * 15000, v]),
  });

  /** The `series-data-update` payload: the converted ECharts option. */
  const seriesPayload = (...s: any[]) => ({ options: { series: s } });

  /** Three nodes: one at 85%, the rest healthy. */
  const threeNodes = () =>
    seriesPayload(
      series("node-a", ["18", "20"]),
      series("node-b", ["82", "85"]),
      series("node-c", ["12", "10"]),
    );

  async function mountPromql(
    opts: {
      condition?: any;
      // Not `number`: the point of several tests below is that the form hands the
      // preview whatever the user typed, including "" the moment a box is cleared.
      warningValue?: unknown;
      threshold?: unknown;
      operator?: string;
      isRealTime?: boolean;
      multiAlert?: boolean;
    } = {},
  ) {
    const formData: any = {
      stream_name: "k8s_node_memory_usage",
      stream_type: "metrics",
      is_real_time: opts.isRealTime ? "true" : false,
      trigger_condition: {
        period: 10,
        threshold: opts.threshold ?? 1,
        operator: opts.operator ?? ">=",
      },
      query_condition: {
        promql_condition:
          opts.condition === undefined
            ? { column: "value", operator: ">=", value: 80 }
            : opts.condition,
        promql_warning_value: opts.warningValue,
        // One per series classifies the last sample, which is what most cases below pin.
        promql_multi_alert: opts.multiAlert ?? true,
      },
    };
    return mountComp({ query: "k8s_node_memory_usage", selectedTab: "promql", formData });
  }

  /** Drive the real template wiring, not the handler directly. */
  const emitSeries = async (w: VueWrapper<any>, payload: any) => {
    w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", payload);
    await nextTick();
  };

  // ── the value filter ──────────────────────────────────────────────────────

  it("counts only the series whose latest value satisfies promql_condition", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    await emitSeries(w, threeNodes());

    // One of three nodes is over 80, and the count gate wants >= 1.
    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("writes the verdict once, from the settled part of a streamed result", async () => {
    const w = await mountPromql();
    const renderer = w.findComponent({ name: "PanelSchemaRenderer" });
    renderer.vm.$emit("loading-state-change", true);
    await emitSeries(w, seriesPayload(series("node-a", ["90"]), series("node-b", ["95"])));
    await emitSeries(w, threeNodes());
    expect(w.vm.evaluationStatus).toBeNull();
    renderer.vm.$emit("loading-state-change", false);
    await nextTick();
    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  /** Edits the form the way the parent does: a new formData object, then the watchers. */
  const editCondition = async (w: VueWrapper<any>, change: (qc: any) => void) => {
    const formData = JSON.parse(JSON.stringify(w.props("formData")));
    change(formData.query_condition);
    await w.setProps({ formData });
    await nextTick();
  };

  it("judges the drawn series again when only the comparison sign changes", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });
    await emitSeries(w, threeNodes());
    expectVerdict(w, { matched: 1, trigger: true });

    await editCondition(w, (qc) => (qc.promql_condition.operator = "<"));

    expectVerdict(w, { matched: 2, trigger: true });
    w.unmount();
  });

  it("judges the drawn series again when one per series becomes one alert", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });
    // node-a crossed and came back: only one alert, which reads the whole look-back, counts it.
    await emitSeries(w, seriesPayload(series("node-a", ["95", "20"]), series("node-b", ["85"])));
    expectVerdict(w, { matched: 1, trigger: true });

    await editCondition(w, (qc) => (qc.promql_multi_alert = false));

    expectVerdict(w, { matched: 2, trigger: true });
    w.unmount();
  });

  it("does not judge the last query's series when the sign changes with the query", async () => {
    const w = await mountPromql();
    await emitSeries(w, threeNodes());
    await w.setProps({ query: "another_metric" });

    await editCondition(w, (qc) => (qc.promql_condition.operator = "<"));

    expect(w.vm.evaluationStatus).toBeNull();
    w.unmount();
  });

  it("renders WOULD NOT TRIGGER when no series meets the condition", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 90 } });

    await emitSeries(w, threeNodes());

    // Zero matches is the common, informative case — it must be REPORTED, not
    // dropped on the floor leaving the badge blank (or stale from the last run).
    expectVerdict(w, { matched: 0, trigger: false });
    w.unmount();
  });

  it("applies the count gate AFTER the value filter, not instead of it", async () => {
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      threshold: 2,
    });

    await emitSeries(w, threeNodes());

    // Three series came back, but only one is over 80, and the alert wants two.
    expectVerdict(w, { matched: 1, trigger: false });
    w.unmount();
  });

  // One per series reads the last sample; one alert filters at the threshold over the 10-minute look-back.
  it.each([
    [
      "one per series, by its last sample",
      true,
      [
        [0, "85"],
        [1, "40"],
      ],
      0,
    ],
    [
      "one alert, by a crossing inside the look-back",
      false,
      [
        [0, "85"],
        [1, "40"],
      ],
      1,
    ],
    [
      "one alert, not by a crossing before the look-back",
      false,
      [
        [0, "85"],
        [44, "40"],
      ],
      0,
    ],
  ])("judges a spike that came back down: %s", async (_case, multiAlert, points, matched) => {
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      multiAlert: multiAlert as boolean,
    });
    const data = (points as [number, string][]).map(([step, v]) => [T0 + step * 15000, v]);

    await emitSeries(w, seriesPayload({ name: "node-a", data }));

    expectVerdict(w, { matched: matched as number, trigger: !!matched });
    w.unmount();
  });

  // ── sample hygiene: nulls, non-finite values, floats ──────────────────────

  it("skips the overlay's trailing null anchors when reading the last sample", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    // Faithful production shape: the overlay unshifts and pushes real Date anchors
    // onto number-timestamped data, so the last POINT of a series is routinely not
    // its last SAMPLE.
    await emitSeries(w, {
      options: {
        series: [
          {
            name: "node-a",
            data: [
              [new Date(T0), null],
              [T0 + 15000, "85"],
              [new Date(T0 + 30000), null],
            ],
          },
          {
            name: "node-b",
            data: [
              [new Date(T0), null],
              [T0 + 15000, "40"],
              [new Date(T0 + 30000), null],
            ],
          },
        ],
      },
    });

    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("counts an all-null series as no match, without logging an error", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });
    // handleSeriesDataUpdate swallows its own exceptions into console.error, so a
    // TypeError on a degenerate series would otherwise be invisible here.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await emitSeries(
        w,
        seriesPayload(series("node-a", [null, "85", null]), series("node-b", [null, null, null])),
      );

      // node-b contributes nothing; node-a is the only match.
      expectVerdict(w, { matched: 1, trigger: true });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      w.unmount();
    }
  });

  it("treats a null sample as absent, not as the number zero", async () => {
    // `Number(null)` is 0, and 0 is finite — so a "last finite sample" scan that
    // does not check for null explicitly reads an empty series as a hard zero and
    // counts it against every downward condition.
    const w = await mountPromql({ condition: { column: "value", operator: "<=", value: 30 } });

    await emitSeries(w, seriesPayload(series("node-a", [null, null, null])));

    expectVerdict(w, { matched: 0, trigger: false });
    w.unmount();
  });

  it("drops a series whose last sample is not finite, rather than walking back", async () => {
    // Rust's f64::to_string emits "NaN" and "inf". The backend takes
    // `samples.last()` UNCONDITIONALLY (mod.rs:265) and then drops the whole
    // SERIES when that value is not a JSON number (`filter_map(as_f64)`, :274 —
    // `serde_json::Value::from(f64::NAN)` is `Null`). It does not fall back to an
    // earlier sample, so neither may the preview: walking back would report
    // WOULD TRIGGER off a stale 85 for a series the backend never even counts.
    // A `null` GAP is a different thing entirely and is still skipped — that is a
    // UI artifact the backend never sees (see the overlay-anchor test above).
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    await emitSeries(
      w,
      seriesPayload(
        series("nan-tail", ["85", "NaN"]),
        series("inf-tail", ["20", "inf"]),
        // Synthetic: a numeric Infinity cannot survive JSON, but it pins that the
        // scan tests for FINITE, not merely for not-NaN.
        series("infinity", ["85", Infinity]),
        // Non-vacuous: the scan must still find a real tail when there is one.
        series("healthy-tail", ["10", "85"]),
      ),
    );

    // Only the series whose LAST sample is a real number counts.
    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("compares fractional values, not just integers", async () => {
    // PromQL values are floats; parseInt would read "85.5" as 85.
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 85.2 } });

    await emitSeries(w, seriesPayload(series("node-a", ["10.5", "85.5"])));

    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  // ── thresholds: zero, negative, string, boundary ──────────────────────────

  it("treats a threshold of 0 as a real threshold, not as unset", async () => {
    // `if (!pc.value) return true` would read `value: 0` as "no condition set" and
    // wave every series through. Zero is the whole point of alerts like
    // "up == 0" or "available replicas <= 0".
    const w = await mountPromql({ condition: { column: "value", operator: "<=", value: 0 } });

    await emitSeries(w, seriesPayload(series("down", ["1", "0"]), series("up", ["5", "5"])));

    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("handles a negative threshold", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: -1 } });

    await emitSeries(w, seriesPayload(series("a", ["-2", "-5"]), series("b", ["-1", "0"])));

    // 0 >= -1 counts; -5 does not.
    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("compares numerically when the form holds the threshold as a string", async () => {
    // The alert form carries the raw input value; it is only coerced to a number
    // when the payload is built (see alertPayload.spec.ts), so the preview sees "80".
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: "80" } });

    await emitSeries(w, seriesPayload(series("node-a", ["9", "9"])));

    // A string compare would make "9" >= "80" true.
    expectVerdict(w, { matched: 0, trigger: false });
    w.unmount();
  });

  it("counts a series sitting exactly on the threshold for >=", async () => {
    // The operator from the original bug report, at its boundary: >= weakened to >
    // is invisible unless a fixture lands exactly on the line.
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    await emitSeries(
      w,
      seriesPayload(series("exact", ["70", "80"]), series("under", ["70", "79"])),
    );

    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  // ── operators ─────────────────────────────────────────────────────────────

  it("honours the > operator, excluding a series exactly on the line", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">", value: 80 } });

    await emitSeries(w, seriesPayload(series("over", ["70", "85"]), series("exact", ["70", "80"])));

    // Strictly greater: 80 does not count. Falling through to a `>=` default would.
    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("honours the <= operator", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: "<=", value: 30 } });
    await emitSeries(w, threeNodes());
    // 20 and 10 are at or under 30; 85 is not.
    expectVerdict(w, { matched: 2, trigger: true });
    w.unmount();
  });

  it("honours the < operator", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: "<", value: 20 } });
    await emitSeries(w, threeNodes());
    // Strictly under 20: only node-c at 10 (node-a sits exactly on 20).
    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("honours the = operator", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: "=", value: 85 } });

    // "hotter" is above the equality value: equality must not degrade into >=.
    await emitSeries(
      w,
      seriesPayload(
        series("equal", ["80", "85"]),
        series("hotter", ["80", "90"]),
        series("cooler", ["10", "20"]),
      ),
    );

    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("honours the == spelling of equality (the backend's PromQL form)", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: "==", value: 85 } });
    await emitSeries(
      w,
      seriesPayload(series("equal", ["80", "85"]), series("hotter", ["80", "90"])),
    );
    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("honours the != operator", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: "!=", value: 85 } });
    await emitSeries(w, threeNodes());
    // node-a (20) and node-c (10) differ from 85; node-b does not.
    expectVerdict(w, { matched: 2, trigger: true });
    w.unmount();
  });

  it("classifies nothing when it does not recognise the operator", async () => {
    // Mirrors `compare`'s `_ => false` (level.rs:217): an operator with no
    // numeric meaning classifies NO series. Reachable without an API bug —
    // nothing rejects a non-comparison PromQL operator at save time: the
    // direction check runs only when a warning value is set (alert.rs:720-727)
    // and the rest of PromQL validation is presence-only (alert.rs:770-776), so
    // an alert carrying e.g. `Contains` saves cleanly.
    //
    // It does NOT then "never fire", which is what an earlier version of this
    // comment claimed. Single-alert mode bakes the operator into the query
    // (`(expr) contains 500`, mod.rs:198-210) — invalid PromQL, so the search
    // errors and mod.rs:242-249 propagates that error deliberately rather than
    // clearing the prior level. The alert ERRORS every evaluation. And zero
    // classified series still reaches the count gate; see the `<= 0` test below.
    //
    // Defaulting to >= would invent a classification the backend never makes;
    // defaulting to `true` would restore the original tautology. Neither: it is
    // not a match.
    const w = await mountPromql({ condition: { column: "value", operator: "", value: 80 } });

    await emitSeries(w, threeNodes());

    expectVerdict(w, { matched: 0, trigger: false });
    w.unmount();
  });

  it("still fires the count gate on ZERO classified series when the gate is `<= 0`", async () => {
    // COUNTER-INTUITIVE AND CORRECT — do not "fix" this into a no-trigger.
    //
    // The two axes are independent fields. `promql_condition.operator` decides
    // which series are classified; `trigger_condition.operator` decides whether
    // the resulting COUNT fires. `evaluate_level_over_items` runs the second one
    // unconditionally — with an empty `item_values` it still evaluates
    // `compare(0.0, tc.operator, tc.threshold as f64)` (aggregation_level.rs:167)
    // — so `<= 0` (equally `< 1`, or `!= N` for any N != 0) returns
    // Some(AlertLevel::Critical) with nothing matching anything.
    //
    // Here BOTH halves are exercised at once: the promql operator is
    // unrecognised, so every series classifies false and the count is 0, and the
    // gate is `<= 0`, so 0 passes it. A short-circuit anywhere on this path —
    // an early `if (criticalCount === 0) return` in evaluatePromqlSeries, or a
    // `count === 0` guard inside evaluateCountGate — would make the preview say
    // WOULD NOT TRIGGER for an alert the engine fires.
    const w = await mountPromql({
      condition: { column: "value", operator: "", value: 80 },
      operator: "<=",
      threshold: 0,
    });

    await emitSeries(w, threeNodes());

    expectVerdict(w, { matched: 0, trigger: true });
    w.unmount();
  });

  it("fires the `<= 0` count gate on zero series with a recognised operator too", async () => {
    // The companion to the case above, isolating the count axis: `>= 80` is a
    // perfectly ordinary operator and every series is healthy, so the count is a
    // legitimately-computed 0 — and `0 <= 0` still fires. This is the shape a
    // reader is most likely to mistake for a bug, since nothing about the alert
    // looks malformed.
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 500 },
      operator: "<=",
      threshold: 0,
    });

    await emitSeries(w, threeNodes());

    expectVerdict(w, { matched: 0, trigger: true });
    w.unmount();
  });

  // ── severity: critical and warning bands ──────────────────────────────────
  //
  // Mirrors `evaluate_level_over_items` (aggregation_level.rs:146-177):
  //   * each series is classified critical-first, then warning
  //   * criticalCount is gated; if it passes, the alert fires CRITICAL
  //   * otherwise the warning-or-worse count is gated, and a pass fires WARNING
  //   * the reported count is the one whose gate was consulted last
  // For PromQL there is exactly ONE count gate: a `trigger_condition
  // .warning_threshold` is rejected at save time (alert.rs:680-696, the
  // WarningOnCoverageGate block; :689-696 is its PromQL arm).

  it("reports the CRITICAL level and count when the critical gate passes", async () => {
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      warningValue: 50,
    });

    await emitSeries(
      w,
      seriesPayload(
        series("critical", ["82", "85"]),
        series("warning", ["55", "60"]),
        series("healthy", ["22", "20"]),
      ),
    );

    // criticalCount = 1 clears `1 >= 1`, so critical wins outright — the
    // warning-or-worse count of 2 is never consulted (critical is checked first).
    expectVerdict(w, { matched: 1, trigger: true, level: "critical" });
    w.unmount();
  });

  it("fires at WARNING when only the warning band is met", async () => {
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      warningValue: 50,
    });

    await emitSeries(
      w,
      seriesPayload(series("warning", ["55", "60"]), series("healthy", ["22", "20"])),
    );

    // Nothing is critical, so `0 >= 1` fails and the warning-or-worse count (1) is
    // gated instead. Reporting WOULD NOT TRIGGER here is the same class of wrong
    // answer as the original defect: the backend does fire this alert.
    expectVerdict(w, { matched: 1, trigger: true, level: "warning" });
    w.unmount();
  });

  it("names the warning level and the warning limit when only the warning limit is crossed", async () => {
    const w = await mountPromql({
      condition: { column: "value", operator: ">", value: 90 },
      warningValue: 70,
    });
    await emitSeries(w, seriesPayload(series("a", ["80", "80"]), series("b", ["80", "80"])));
    expect(w.vm.evaluationStatus?.level).toBe("warning");
    w.unmount();
  });

  it("keeps its own window when the form saved a 24h range", async () => {
    sessionStorage.setItem("o2_alert_preview_range", "24h");
    const base = await mountComp({ query: "SELECT 1", selectedTab: "sql" });
    expect((base.vm as any).shownRange).toBe("24h");
    base.unmount();
    const w = await mountComp({
      query: "SELECT 1",
      selectedTab: "sql",
      windowStartMicros: 1_700_000_000_000_000,
    });
    expect((w.vm as any).shownRange).toBe("checks");
    w.unmount();
    sessionStorage.removeItem("o2_alert_preview_range");
  });

  it("falls back to the warning band when the critical count misses the gate", async () => {
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      warningValue: 50,
      threshold: 2,
    });

    await emitSeries(
      w,
      seriesPayload(
        series("critical", ["82", "85"]),
        series("warn-1", ["55", "60"]),
        series("warn-2", ["51", "52"]),
        series("healthy", ["22", "20"]),
      ),
    );

    // criticalCount 1 fails `1 >= 2`; warning-or-worse is 3 and clears `3 >= 2`.
    // The critical series is INCLUDED in that count — warning means "or worse".
    expectVerdict(w, { matched: 3, trigger: true, level: "warning" });
    w.unmount();
  });

  it("does not trigger when neither band clears the gate", async () => {
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      warningValue: 50,
      threshold: 3,
    });

    await emitSeries(
      w,
      seriesPayload(
        series("critical", ["82", "85"]),
        series("warning", ["55", "60"]),
        series("healthy", ["22", "20"]),
      ),
    );

    // criticalCount 1 fails `1 >= 3`, warning-or-worse 2 fails `2 >= 3`. The count
    // shown is the widest one actually gated, so the badge explains the near-miss
    // rather than reporting a critical count the chart does not visibly support.
    // No level FIRED, so no severity is named — naming one would imply it did.
    expectVerdict(w, { matched: 2, trigger: false, level: null });
    w.unmount();
  });

  it("names no severity when the alert has only one band", async () => {
    // Without a warning value there is nothing to disambiguate, and the sentence
    // must stay exactly as it was.
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    await emitSeries(w, threeNodes());

    expectVerdict(w, { matched: 1, trigger: true, level: null });
    w.unmount();
  });

  it("ignores a warning value on the wrong side of critical", async () => {
    // widened_threshold takes the LESS severe of the two; a warning value more
    // severe than critical widens to nothing new. Every series that meets the
    // warning value here already meets critical, so the count is unchanged.
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      warningValue: 90,
    });

    await emitSeries(
      w,
      seriesPayload(series("very-hot", ["88", "95"]), series("healthy", ["22", "20"])),
    );

    expectVerdict(w, { matched: 1, trigger: true, level: "critical" });
    w.unmount();
  });

  // ── payload shapes ────────────────────────────────────────────────────────

  it("evaluates single-point series (the PromQL vector shape)", async () => {
    // An instant `vector` result yields exactly one point per series
    // (convertPromQLData.ts:743-745, `const values = [metric.value]`) and clears
    // the renderer's pre-filter only because it carries a name.
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    await emitSeries(
      w,
      seriesPayload({ name: "hot", data: [[T0, "85"]] }, { name: "cold", data: [[T0, "20"]] }),
    );

    expectVerdict(w, { matched: 1, trigger: true });
    w.unmount();
  });

  it("survives degenerate series shapes in the same payload", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      // Both the renderer's pre-filter and the last-sample scan reach into
      // `s.data`; `broken` has none at all.
      await emitSeries(
        w,
        seriesPayload(
          series("node-a", ["82", "85"]),
          { name: "empty", data: [] },
          { name: "broken" },
        ),
      );

      expectVerdict(w, { matched: 1, trigger: true });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      w.unmount();
    }
  });

  it("never writes an UNFILTERED verdict from an alternative payload shape", async () => {
    // PanelSchemaRenderer only ever emits panelData, i.e. `{ options: { series } }`
    // (PanelSchemaRenderer.vue:1336). The handler's other branches — a bare array,
    // `.series`, `.data` — are speculative, and with the `resultCount > 0` guard
    // gone each becomes an unfiltered writer of the verdict: exactly the tautology
    // being fixed, reachable by a payload shape nobody audits. Deleting them is the
    // cleaner fix; this test only forbids the wrong answer, either way.
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    await emitSeries(w, {
      series: [series("a", ["20"]), series("b", ["85"]), series("c", ["10"])],
    });

    expect(w.vm.evaluationStatus?.count).not.toBe(3);
    w.unmount();
  });

  it("never writes an unfiltered verdict from any of the DELETED payload shapes", async () => {
    // The handler used to accept a bare array, `.data`, and
    // `options.dataset.source` as well, each counting its length with no value
    // filter at all. PanelSchemaRenderer emits none of them
    // (PanelSchemaRenderer.vue:1338), so they are gone — and this test is what
    // stops them coming back: with the `resultCount > 0` guard also gone, any
    // one of them would resurrect the tautology behind a payload shape nobody
    // audits. Three healthy series that must never be reported as three matches.
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });
    const healthy = [
      series("a", ["20", "22"]),
      series("b", ["18", "19"]),
      series("c", ["10", "11"]),
    ];

    const shapes: Array<[string, any]> = [
      ["bare array", healthy],
      [".data", { data: healthy }],
      [
        "options.dataset.source",
        { options: { dataset: { source: [["x"], ["a"], ["b"], ["c"]] } } },
      ],
    ];

    for (const [name, payload] of shapes) {
      await emitSeries(w, payload);
      expect(sentenceOf(w), name).not.toContain("3 series");
      expect(w.vm.evaluationStatus?.wouldTrigger, name).toBe(false);
    }
    w.unmount();
  });

  // ── the label ─────────────────────────────────────────────────────────────

  it("labels the PromQL count as series, not data points", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    await emitSeries(
      w,
      seriesPayload(
        series("node-a", ["18", "20"]),
        series("node-b", ["82", "85"]),
        series("node-c", ["90", "91"]),
      ),
    );

    // The preview hardcodes chart type "line" for PromQL, which is what made the
    // series count come out labelled "data points".
    expectVerdict(w, { matched: 2, trigger: true });
    expect(sentenceOf(w)).not.toContain(t("alerts.previewEvaluation.dataPoints"));

    // ...and the singular form too, which is the one the commonest alert produces.
    await emitSeries(w, seriesPayload(series("node-b", ["82", "85"])));
    expectVerdict(w, { matched: 1, trigger: true });
    expect(sentenceOf(w)).not.toContain(t("alerts.previewEvaluation.dataPoint"));
    w.unmount();
  });

  it("resolves the label through i18n instead of hardcoding the word", async () => {
    // A label hardcoded in the component renders identically to a translated one
    // in en-US, so the only way to tell them apart is to change what the key says
    // and watch the sentence follow. Same trick pins the singular/plural pair,
    // which is otherwise untestable in a language where both forms are "series".
    const original = JSON.parse(JSON.stringify(i18n.global.getLocaleMessage(EN)));
    i18n.global.mergeLocaleMessage(EN, {
      alerts: {
        verdict: { series: "SERIES_ONE | SERIES_MANY" },
      },
    });

    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });
    try {
      await emitSeries(w, seriesPayload(series("node-b", ["82", "85"])));
      expect(sentenceOf(w)).toContain("SERIES_ONE");
      expect(sentenceOf(w)).not.toContain("SERIES_MANY");

      await emitSeries(
        w,
        seriesPayload(series("node-b", ["82", "85"]), series("node-c", ["90", "91"])),
      );
      expect(sentenceOf(w)).toContain("SERIES_MANY");
      expect(sentenceOf(w)).not.toContain("SERIES_ONE");
    } finally {
      i18n.global.setLocaleMessage(EN, original);
      w.unmount();
    }
  });

  it("still says events for a builder-mode line chart", async () => {
    // The label must key off PROMQL MODE, not off the chart type (every builder
    // preview is a line chart) and not off the presence of a promql_condition
    // (the form keeps one around after the user switches tabs).
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "custom",
      isAggregationEnabled: false,
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 5, operator: ">=" },
        query_condition: {
          ...baseFormData().query_condition,
          promql_condition: { column: "value", operator: ">=", value: 80 },
        },
      },
    });
    await flushPromises();

    await answerVerdict([{ hits: [{ zo_sql_num: 7 }] }]);

    expectVerdict(w, { matched: 7, trigger: true, label: "events" });
    w.unmount();
  });

  // ── one writer, one mode ──────────────────────────────────────────────────

  it("does not let result-metadata-update overwrite the PromQL verdict", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    await emitSeries(w, threeNodes());
    const verdict = { ...w.vm.evaluationStatus };
    const sentence = sentenceOf(w);
    expect(verdict.wouldTrigger).toBe(true);

    // PromQL resultMetaData carries query metadata only — no results at all — so
    // evaluating from it writes a bogus "0 >= 1" over the real verdict. Exactly one
    // handler may own the PromQL verdict, and it has to be the one that sees values.
    await emitResultMetadata(w, [[{ step: 15000000, trace_id: "x" }]]);

    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(verdict.wouldTrigger);
    expect(sentenceOf(w)).toBe(sentence);
    w.unmount();
  });

  it("replaces a stale verdict when a refresh comes back with no series", async () => {
    const w = await mountPromql({ condition: { column: "value", operator: ">=", value: 80 } });

    await emitSeries(w, threeNodes());
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);

    // The renderer's "No Data" path emits an empty option. No data is a real
    // answer — WOULD NOT TRIGGER — not a reason to keep showing the last one.
    await emitSeries(w, seriesPayload());

    expectVerdict(w, { matched: 0, trigger: false });
    w.unmount();
  });

  it("gives the same verdict whether or not promql_multi_alert is set", async () => {
    // Series that stay on one side of the line get the same answer from both queries.
    const payload = () =>
      seriesPayload(series("node-b", ["82", "85"]), series("node-c", ["12", "10"]));

    const single = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      multiAlert: false,
    });
    await emitSeries(single, payload());
    const singleSentence = sentenceOf(single);
    expectVerdict(single, { matched: 1, trigger: true });
    single.unmount();

    const multi = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      multiAlert: true,
    });
    await emitSeries(multi, payload());
    expectVerdict(multi, { matched: 1, trigger: true });
    expect(sentenceOf(multi)).toBe(singleSentence);
    multi.unmount();
  });

  // ── behaviour that must NOT change ────────────────────────────────────────

  /**
   * Swap in a new promql_condition on a live wrapper, so the assertions below
   * watch a verdict being WITHDRAWN rather than reading the ref's initial null
   * and passing vacuously.
   */
  const setCondition = async (w: VueWrapper<any>, condition: any) => {
    await w.setProps({
      formData: {
        ...w.props("formData"),
        query_condition: {
          ...(w.props("formData") as any).query_condition,
          promql_condition: condition,
        },
      },
    });
  };

  /** The same, for the warning value — the second band rather than the first. */
  const setWarningValue = async (w: VueWrapper<any>, promql_warning_value: unknown) => {
    await w.setProps({
      formData: {
        ...w.props("formData"),
        query_condition: {
          ...(w.props("formData") as any).query_condition,
          promql_warning_value,
        },
      },
    });
  };

  it("withdraws the verdict when there is no promql_condition to judge by", async () => {
    // With nothing to classify against there is no question to answer, and
    // counting the series instead IS the tautology this fix removes — worse,
    // dressed as "3 series match (3 >= 3)" it reads as more authoritative than
    // the original bug did. No badge is the honest state for an alert that is
    // not configured yet; the backend rejects one saved this way.
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      threshold: 1,
    });

    await emitSeries(w, threeNodes());
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);

    await setCondition(w, null);
    await emitSeries(w, threeNodes());

    expect(w.vm.evaluationStatus).toBeNull();
    w.unmount();
  });

  it("withdraws the verdict while the threshold field sits empty mid-edit", async () => {
    // A number input emits "" the moment the user clears the box, so this is an
    // ordinary keystroke rather than a corner case, and the badge must not
    // answer over a half-typed condition. Not to be confused with `value: 0`,
    // which is a real threshold — see the zero-threshold test above.
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      threshold: 1,
    });

    await emitSeries(w, threeNodes());
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);

    await setCondition(w, { column: "value", operator: ">=", value: "" });
    await emitSeries(w, threeNodes());

    expect(w.vm.evaluationStatus).toBeNull();
    w.unmount();
  });

  it("withdraws the verdict for every unusable spelling of the critical value", async () => {
    // Whatever the policy is, it has to hold for all of them: `Number(" ")` is 0,
    // `Number(true)` is 1 and `Number([5])` is 5, so a value that merely LOOKS
    // unusable would otherwise be evaluated against a threshold nobody typed.
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      threshold: 1,
    });

    for (const value of [
      " ",
      "  \t ",
      "abc",
      true,
      false,
      [5],
      {},
      null,
      undefined,
      NaN,
      Infinity,
    ]) {
      await setCondition(w, { column: "value", operator: ">=", value: 80 });
      await emitSeries(w, threeNodes());
      expect(w.vm.evaluationStatus?.wouldTrigger, JSON.stringify(value)).toBe(true);

      await setCondition(w, { column: "value", operator: ">=", value });
      await emitSeries(w, threeNodes());
      expect(w.vm.evaluationStatus, JSON.stringify(value)).toBeNull();
    }
    w.unmount();
  });

  it("ignores an unusable warning value instead of firing every series at WARNING", async () => {
    // The THIRD threshold on this path, and the one the two suites above do not
    // reach. `finiteThreshold` is the whole reason an emptied warning box means
    // "no second band": pass `promql_warning_value` through raw and `warning` is
    // "", which is not null, so a warning band opens and `promqlSampleMatches`
    // evaluates `value >= ""` — JS coerces that to `value >= 0` and EVERY series
    // classifies as warning. The badge then reads WOULD TRIGGER, with a severity
    // word on it, over three healthy nodes. An ordinary keystroke, not a corner
    // case: a number input emits "" the moment the field is cleared.
    //
    // The critical band is 90 so nothing fires on its own, which makes the
    // correct answer the PLAIN single-band sentence — `level: null` asserts that
    // exactly (whole-string equality), so a stray severity word fails too.
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 90 },
      warningValue: "",
    });

    await emitSeries(w, threeNodes());

    expectVerdict(w, { matched: 0, trigger: false, level: null });

    // Same answer for every other spelling that cannot be a threshold: `" "`
    // trims to empty, `Number(true)` is 1 and `Number([5])` is 5, so a value that
    // merely LOOKS unusable would otherwise open a band nobody typed.
    for (const warningValue of [" ", "  \t ", "abc", true, false, [5], {}, null, NaN, Infinity]) {
      await setWarningValue(w, warningValue);
      await emitSeries(w, threeNodes());
      expectVerdict(w, { matched: 0, trigger: false, level: null });
    }

    // Non-vacuous: a USABLE warning value on the same fixture does open the band,
    // so the assertions above are pinning the guard, not an inert code path.
    await setWarningValue(w, 50);
    await emitSeries(w, threeNodes());
    expectVerdict(w, { matched: 1, trigger: true, level: "warning" });
    w.unmount();
  });

  it("withdraws the verdict while the COUNT threshold sits empty mid-edit", async () => {
    // The other threshold, the same gesture, the same wrong answer: `"" || 0` is
    // 0, so the badge would read "WOULD TRIGGER - 0 series match (0 >= 0)" with
    // nothing matching at all.
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      threshold: 1,
    });

    await emitSeries(w, threeNodes());
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);

    for (const threshold of ["", " ", "abc", null, undefined, true, [2]]) {
      await w.setProps({
        formData: {
          ...w.props("formData"),
          trigger_condition: { ...(w.props("formData") as any).trigger_condition, threshold },
        },
      });
      await emitSeries(w, threeNodes());
      expect(w.vm.evaluationStatus, JSON.stringify(threshold)).toBeNull();
    }
    w.unmount();
  });

  it("keeps a count threshold of 0 as a real gate, not a cleared field", async () => {
    // The boundary the test above is drawn against: an explicit 0 is a gate the
    // backend honours (`compare(0, >=, 0)` is true), so it is evaluated, not
    // withdrawn. Only an UNUSABLE value withdraws.
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 90 },
      threshold: 0,
    });

    await emitSeries(w, threeNodes());

    expectVerdict(w, { matched: 0, trigger: true });
    w.unmount();
  });

  it("compares the COUNT gate numerically when the form holds the threshold as a string", async () => {
    // The form carries the raw input, so the gate routinely sees "1" rather than
    // 1. Every other operator survives that by accident — `1 >= "1"` coerces —
    // but `===`/`!==` do not, and without the `Number()` in `evaluateCountGate`
    // the badge contradicts itself in its own sentence: it prints the comparison
    // as "1 == 1" (template interpolation stringifies both sides identically)
    // and then reports NO match. `!=` is the same bug facing the other way, and
    // is the louder of the two: it announces WOULD TRIGGER on "1 != 1".
    const eq = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      threshold: "1",
      operator: "=",
    });
    await emitSeries(eq, threeNodes());
    // One series is over 80 and the gate wants exactly one.
    expectVerdict(eq, { matched: 1, trigger: true });
    eq.unmount();

    const ne = await mountPromql({
      condition: { column: "value", operator: ">=", value: 80 },
      threshold: "1",
      operator: "!=",
    });
    await emitSeries(ne, threeNodes());
    // The count IS one, so "not equal to one" is false and the alert must not fire.
    expectVerdict(ne, { matched: 1, trigger: false });
    ne.unmount();
  });

  it("keeps the neutral real-time message regardless of the series values", async () => {
    const w = await mountPromql({
      condition: { column: "value", operator: ">=", value: 90 },
      isRealTime: true,
    });

    await emitSeries(w, threeNodes());

    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);
    expect(sentenceOf(w)).toBe("Fires on each matching event.");
    w.unmount();
  });

  it("leaves the aggregation path evaluating from partition hits", async () => {
    const w = await mountComp({
      query: "SELECT k8s_node, sum(val) FROM m GROUP BY k8s_node",
      selectedTab: "custom",
      isAggregationEnabled: true,
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 1, operator: ">=" },
        query_condition: {
          aggregation: {
            function: "sum",
            group_by: ["k8s_node"],
            having: { column: "val", operator: ">=", value: 10 },
          },
        },
      },
    });
    await flushPromises();

    await answerVerdict([
      {
        hits: [
          { k8s_node: "a", zo_sql_num: 12 },
          { k8s_node: "b", zo_sql_num: 3 },
        ],
      },
    ]);

    // Only group "a" clears HAVING >= 10, and the count gate wants >= 1.
    expectVerdict(w, { matched: 1, trigger: true, label: "groups" });
    w.unmount();
  });

  it("still evaluates SQL mode from result-metadata-update", async () => {
    // Silencing the PromQL branch of handleChartDataUpdate must not silence the
    // function: a return placed a line too high, or keyed on the wrong prop, would
    // take SQL down with it and no other test would notice.
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "sql",
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 5, operator: ">=" },
      },
    });
    await flushPromises();

    await emitResultMetadata(w, [[{ total: 7 }]]);

    expectVerdict(w, { matched: 7, trigger: true, label: "rows" });
    w.unmount();
  });

  it("counts a grouped SQL query in rows, as the SQL limit does", async () => {
    vi.mocked(searchService.result_schema).mockResolvedValueOnce({
      data: { group_by: ["service_name"], projections: [], timeseries_field: null },
    } as any);
    const w = await mountComp({
      query: "SELECT service_name, count(*) AS errors FROM logs GROUP BY service_name",
      selectedTab: "sql",
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 5, operator: ">=" },
      },
    });
    await flushPromises();

    await emitResultMetadata(w, [[{ total: 0 }]]);

    expectVerdict(w, { matched: 0, trigger: false, label: "rows" });
    w.unmount();
  });

  it.each([
    { name: "a group without a time axis", group_by: ["svc"], time: null, shown: true },
    { name: "a group over time", group_by: ["zo_sql_key", "svc"], time: "zo_sql_key", shown: true },
    { name: "one series over time", group_by: ["zo_sql_key"], time: "zo_sql_key", shown: false },
  ])("shows the points of $name: $shown", async ({ group_by, time, shown }) => {
    vi.mocked(searchService.result_schema).mockResolvedValueOnce({
      data: { group_by, projections: [...group_by, "errors"], timeseries_field: time },
    } as any);
    const w = await mountComp({
      query: "SELECT svc, count(*) AS errors FROM logs GROUP BY svc",
      selectedTab: "sql",
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 5, operator: ">=" },
      },
    });
    await flushPromises();

    expect(w.vm.chartData.type).toBe("line");
    expect(!!w.vm.chartData.config.show_symbol).toBe(shown);
    w.unmount();
  });

  it("ignores series-data-update outside PromQL mode", async () => {
    // The mirror of the two-writers test. The only thing keeping a stray series
    // emit from stamping a bogus verdict over a SQL result is the mode check at the
    // top of handleSeriesDataUpdate — and the fix edits that same function.
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "sql",
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 5, operator: ">=" },
      },
    });
    await flushPromises();

    await emitResultMetadata(w, [[{ total: 7 }]]);
    const verdict = { ...w.vm.evaluationStatus };
    const sentence = sentenceOf(w);
    // Without this the comparison below would hold vacuously on two nulls.
    expect(verdict.wouldTrigger).toBe(true);

    await emitSeries(w, threeNodes());

    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(verdict.wouldTrigger);
    expect(sentenceOf(w)).toBe(sentence);
    w.unmount();
  });
});

// ---------------------------------------------------------------------------
// SQL verdict — frame arithmetic under streaming aggregates
//
// `handleChartDataUpdate`'s `sql` branch reduces `resultMetaData[0]` to one row
// count. Which reduction is correct depends on a flag it currently never reads:
//
//   - PLAIN partitions are DISJOINT time slices (the request is narrowed per
//     partition, streaming/execution.rs:194-197), so each frame's `total` is its
//     own slice's row count and SUMMING is right. This is the common case and
//     must not change.
//   - STREAMING-AGGREGATE frames each carry the PROGRESSIVELY MERGED aggregation
//     over everything scanned so far (streaming/collect.rs:152-175, which
//     *replaces* hits and recomputes `total`; execution.rs:289-292 "Only
//     accumulate the results of the last partition"). One frame already is the
//     whole answer, so summing multiplies it by the frame count.
//
// The UI's own hit handler already encodes this split
// (usePanelSearchHandlers.ts:69-74 — "streaming_aggs mode: data is replaced, use
// only the last batch"); the verdict path is the one consumer that does not. The
// backend meanwhile runs the alert as a SINGLE non-streaming search
// (`streaming_output: false`, src/core/src/alerts/mod.rs:584) and counts
// `records.len()` once (:831) — so an over-counting preview says WOULD TRIGGER
// for an alert that will never fire.
//
// `records.len()` is the common path, not the only one, and neither alternative
// weakens the point: when the hybrid `COUNT(*)` pre-query runs (gated at
// mod.rs:384-397) `actual_value` is that exact count instead (:826-831), and
// when it does not, `records.len()` is clamped by `size` and flagged
// `value_is_lower_bound` (:838-839, rendered "≥ N"). Both are counts of ONE
// search's rows; neither is an accumulation across frames, which is what the
// preview was doing.
//
// Four rules are deliberately NOT what the fix picks, and several fixtures below
// exist only to discriminate against them:
//
//   - `Math.max` of the frame totals is wrong because the merged count is NOT
//     monotone: `HAVING count(*) < N`, `HAVING … != N` and LIMIT/top-k shapes
//     SHRINK the passing set as more data merges, so max reports the largest
//     intermediate rather than the final answer. Hence the DESCENDING fixtures.
//   - Naive "last frame" is wrong because `send_partial_search_resp` emits a
//     default-constructed Response (`total = 0`, execution.rs:1053) still tagged
//     `streaming_aggs` when the max query range is exceeded, and that frame is
//     genuinely last. Hence the `is_partial` fixtures.
//   - Skipping frames on FALSINESS rather than on absence is wrong, because the
//     shrink-to-zero case above has a real endpoint: a merged result of exactly
//     zero rows is an ANSWER, not a missing field. Hence the `total: 0`
//     fixtures — without them `filter(p => p?.total)` reads as a harmless tidy-up
//     of `filter(p => p?.total !== undefined)` and silently reports a stale
//     earlier count as WOULD TRIGGER.
//   - Reading the picked frame's `hits.length` in preference to its `total` is
//     wrong even though the two agree in the tidy case, because `to_chunks`
//     splits hits into size-capped chunks and `handleStreamingHistogramHits`
//     ASSIGNS rather than appends (`.hits = hits`,
//     usePanelSearchHandlers.ts:247-249) — so a frame streamed over several hit
//     chunks ends up holding only its last chunk beside a `total` that counts
//     them all.
//
// A note on what one frame can and cannot prove. Over a single frame
// `sum == last == max == first`, so no one-frame fixture can separate any
// REDUCTION RULE from any other — which is exactly why the defect is invisible
// in deployments whose queries never partition (conditions 6-9 of the writeup).
// That theorem is about reductions only, and the fix is more than a reduction:
// it also chooses WHICH FIELD to read and may branch on the frame count. Those
// dimensions are constrained at one frame, so the one-frame cases below are
// pulling weight rather than decorating.
//
// The frames themselves are built to match the wire. `streaming_aggs` and
// `is_partial` are both `#[serde(default)]` with no `skip_serializing_if`, so a
// settled frame arrives carrying an explicit `is_partial: false` rather than
// omitting the key — `agg()` and `plain()` therefore emit it, and exactly one
// test drops it on purpose. `handleStreamingHistogramMetadata` spreads `content`
// before `content.results` (usePanelSearchHandlers.ts:216-220), then
// `handleStreamingHistogramHits` assigns `hits` onto the LAST frame — the one
// that already carries `total` — which is why the production fixtures carry both.
// ---------------------------------------------------------------------------
describe("PreviewAlert - SQL verdict under streaming aggregates", () => {
  let w!: VueWrapper<any>;

  afterEach(() => {
    // Unmounting here rather than at the end of each `it` matters for a suite
    // that is expected to ship RED: a failing assertion aborts the test body, so
    // an inline `w.unmount()` never runs and every red test leaks its wrapper.
    w?.unmount();
    w = undefined as any;
    // NOT vi.restoreAllMocks(): this block installs no spies, and restoring
    // would reach the module-level `searchService.result_schema` mock that every
    // test here depends on for its chart type.
    vi.clearAllMocks();
  });

  /**
   * The noun a SQL verdict counts in for every test in this block.
   *
   * `expectVerdict` checks the count and its noun in the sentence, and that is
   * load-bearing: several fixtures below reach the right VERDICT off the wrong COUNT.
   */
  const LABEL = "rows" as const;

  /** One plain partition frame — a disjoint time slice. */
  const plain = (total: number, extra: Record<string, unknown> = {}) => ({
    total,
    is_partial: false,
    ...extra,
  });

  /** One streaming-aggregate frame — the cumulative merged result so far. */
  const agg = (total: number, extra: Record<string, unknown> = {}) => ({
    streaming_aggs: true,
    is_partial: false,
    total,
    ...extra,
  });

  /** n distinct hit rows, as an accumulated hits chunk delivers them. */
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ k8s_namespace_name: `ns-${i}` }));

  /**
   * A SQL-tab preview, settled.
   *
   * The query is the writeup's worst-case shape — `SELECT count(*)`, one row
   * however much data it scans — and it is deliberately the shape whose
   * `result_schema` genuinely yields `group_by: []`, so the mocked schema and the
   * fixture query agree. A `GROUP BY` query here would contradict the mock and
   * make every label assertion in this block unreachable in production.
   *
   * The `await flushPromises()` matters: the chart type is resolved
   * asynchronously from that mock, and asserting before it settles reads
   * whatever the previous mount left behind.
   */
  async function mountSql(opts: { threshold?: number; operator?: string } = {}) {
    const mounted = await mountComp({
      query: "SELECT count(*) AS c FROM \"default\" WHERE level = 'error'",
      selectedTab: "sql",
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: {
          period: 10,
          threshold: opts.threshold ?? 5,
          operator: opts.operator ?? ">=",
        },
      },
    });
    await flushPromises();
    return mounted;
  }

  // ── plain partitions: the sum must survive ────────────────────────────────

  it("sums plain partitions, which are disjoint slices of the window", async () => {
    // The behaviour dd8d3ffa14 introduced deliberately, and the one thing the fix
    // must not touch. The first fixture is the same three totals as the
    // streaming-aggs test below, so the contrast is exactly the flag.
    w = await mountSql({ threshold: 10 });

    await emitResultMetadata(w, [[plain(4), plain(3), plain(3)]]);
    expectVerdict(w, { matched: 10, trigger: true, label: LABEL });

    // The minimal two-frame shape, at the gate boundary.
    await w.setProps({
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 7, operator: ">=" },
      },
    });
    await emitResultMetadata(w, [[plain(3), plain(4)]]);
    expectVerdict(w, { matched: 7, trigger: true, label: LABEL });
  });

  it("keeps summing plain partitions even when one is flagged is_partial", async () => {
    // `is_partial` is only a reason to SKIP a frame under streaming aggs, where
    // the frames are cumulative and a range-capped `total: 0` would be taken as
    // the whole answer. Plain frames are disjoint: skipping one loses its rows.
    w = await mountSql({ threshold: 7 });

    await emitResultMetadata(w, [[plain(3), plain(4, { is_partial: true })]]);

    expectVerdict(w, { matched: 7, trigger: true, label: LABEL });
  });

  it("keeps summing when every frame explicitly reports streaming_aggs: false", async () => {
    // The cached-response frame (streaming/cache.rs:438-440) and the merged
    // non-ts-ORDER BY frame (execution.rs:447-449) both hardcode the flag to
    // false. An explicit false must read the same as an absent flag.
    w = await mountSql({ threshold: 7 });

    await emitResultMetadata(w, [
      [plain(3, { streaming_aggs: false }), plain(4, { streaming_aggs: false })],
    ]);

    expectVerdict(w, { matched: 7, trigger: true, label: LABEL });
  });

  it("adds string totals instead of concatenating them", async () => {
    // DEFENSIVE, and knowingly so — like the hits fallback at the bottom of this
    // block: `Response.total` is a `usize` with no custom serializer
    // (config/meta/search.rs:261), so a quoted total cannot arrive from this
    // endpoint today. It is pinned because the failure mode is silent and absurd:
    // `+` on a string CONCATENATES, so an uncoerced accumulator turns
    // [10, 2] into the string "0102" (the seed 0, then "10", then "2") and the
    // badge announces a hundred-odd rows. The streaming-aggs arm beside it
    // already coerces both the settled and the max total; this pins that the
    // plain arm agrees, so the two cannot drift apart in a later rewrite.
    //
    // The gate is set ABOVE the true sum and BELOW the concatenation, so the
    // verdict flips as well as the count — a wrong answer, not just a wrong word.
    w = await mountSql({ threshold: 50 });

    await emitResultMetadata(w, [[plain("10" as any), plain("2" as any)]]);

    expectVerdict(w, { matched: 12, trigger: false, label: LABEL });
  });

  it("leaves the aggregation branch's own total fallback summing", async () => {
    // A DIFFERENT branch (PreviewAlert.vue:661-671): when the custom+aggregation
    // path has no hits to re-aggregate it falls back to the same Σ total over the
    // same frames. That branch's query always carries a histogram(_timestamp)
    // alias (aggregationPreviewQuery.ts:50-56), so `ts_column` is always Some and
    // it can never see a streaming-aggregate frame — its sum is correct and must
    // stay. Nothing else in the file would fail if an implementer, having just
    // internalised "these frames are cumulative", applied last-wins here too.
    w = await mountComp({
      query: "SELECT k8s_node, sum(val) FROM m GROUP BY k8s_node",
      selectedTab: "custom",
      isAggregationEnabled: true,
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 7, operator: ">=" },
        query_condition: {
          aggregation: {
            function: "sum",
            group_by: ["k8s_node"],
            having: { column: "val", operator: ">=", value: 10 },
          },
        },
      },
    });
    await flushPromises();

    // No hits anywhere, so the branch reaches its Σ total fallback.
    await answerVerdict([plain(4), plain(3)]);

    expectVerdict(w, { matched: 7, trigger: true, label: "groups" });
  });

  it("sums plain frames on the generic fallback branch too", async () => {
    // `selectedTab` has no runtime value outside custom/sql/promql today, but the
    // prop's own default is "" (PreviewAlert.vue:78-81) and `QueryType` has a
    // fourth variant, Slo (config/meta/alerts/mod.rs:836), that
    // `query_condition.type` can already carry. The generic `else` at :717 is an
    // uncorrected copy of the same Σ total.
    //
    // This asserts ONLY the plain-frame behaviour, which is correct today and
    // stays correct whether or not that branch is ever taught about the flag.
    // Pinning its streaming-aggs behaviour either way would be a trap: assert
    // today's sum and the test cements the latent bug; assert last-wins and it
    // demands a fix to a branch this change is scoped out of.
    w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "",
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 7, operator: ">=" },
      },
    });
    await flushPromises();

    await emitResultMetadata(w, [[plain(3), plain(4)]]);

    // Not LABEL: with no recognised tab the sentence counts events, as the builder's does.
    expectVerdict(w, { matched: 7, trigger: true, label: "events" });
  });

  // ── streaming-aggregate frames: last-wins ─────────────────────────────────

  it("takes the last streaming-aggregate frame instead of summing them", async () => {
    // THE regression test for the defect. Two cumulative frames reporting 3 then
    // 4 mean the query returned 4 rows, not 7.
    w = await mountSql({ threshold: 7 });

    await emitResultMetadata(w, [[agg(3), agg(4)]]);

    expectVerdict(w, { matched: 4, trigger: false, label: LABEL });
  });

  it("still triggers when the last streaming-aggregate frame alone clears the gate", async () => {
    // Not independent discrimination — no wrong rule survives this that does not
    // also survive the test above. Its one job is to exercise the COUNT for this
    // fixture: the test above fails on `wouldTrigger` and short-circuits before
    // the number is ever compared. Here the verdict is right today and the number
    // is not — the badge says 7 rows where 4 is the truth.
    w = await mountSql({ threshold: 4 });

    await emitResultMetadata(w, [[agg(3), agg(4)]]);

    expectVerdict(w, { matched: 4, trigger: true, label: LABEL });
  });

  it("prefers the LAST settled frame over the LARGEST one", async () => {
    // The fixture DESCENDS (4, 3, 3) on purpose, which no monotone-merge argument
    // permits — see the `HAVING <` / LIMIT note in the block comment. Three rules
    // give three different answers here, and only one is right:
    //   sum       -> 10 -> "10 >= 4" -> WOULD TRIGGER
    //   Math.max  ->  4 -> "4 >= 4"  -> WOULD TRIGGER
    //   last      ->  3 -> "3 >= 4"  -> would NOT trigger   <- the fix
    w = await mountSql({ threshold: 4 });

    await emitResultMetadata(w, [[agg(4), agg(3), agg(3)]]);

    expectVerdict(w, { matched: 3, trigger: false, label: LABEL });
  });

  it("reports one row for a bare count(*), not one row per frame", async () => {
    // The degenerate shape, and the worst relative error. This IS `mountSql`'s
    // query: `SELECT count(*) AS c` returns exactly one row however many frames
    // it is streamed over, so six cumulative frames of 1 are six reports of the
    // same single row.
    w = await mountSql({ threshold: 5 });

    await emitResultMetadata(w, [[agg(1), agg(1), agg(1), agg(1), agg(1), agg(1)]]);

    // Singular "row", not "rows" — 1, not 6.
    expectVerdict(w, { matched: 1, trigger: false, label: LABEL });
  });

  it("reads a single settled streaming-aggregate frame as the whole answer", async () => {
    // One frame cannot separate sum from last from max — see the theorem in the
    // block comment. What it CAN separate is a fix that branches on how many
    // frames it has: "use the last settled frame when there are several,
    // otherwise fall through" is a natural-looking shape that reports zero rows
    // for the single-frame case, which per conditions 6-9 of the writeup is the
    // NORMAL case for most deployments. Nothing else in this block has exactly
    // one settled aggregate frame.
    w = await mountSql({ threshold: 5 });

    await emitResultMetadata(w, [[agg(7)]]);

    expectVerdict(w, { matched: 7, trigger: true, label: LABEL });
  });

  // ── zero is an answer, not a missing field ────────────────────────────────

  it("reports zero rows when the merged result shrinks to nothing", async () => {
    // The endpoint of the very case the block comment cites as the reason for
    // last-wins. `HAVING count(*) < 10` passes a group at 4 rows and fails it at
    // 12, so the merged passing set can descend all the way to empty — and the
    // final frame then legitimately reports `total: 0` with no `is_partial`.
    //
    // A `total: 0` frame is an ANSWER. Skipping it as falsy resurrects the stale
    // 5 from the frame before and fires an alert on a query that matched nothing:
    //   sum                     -> 5 -> "5 >= 1" -> WOULD TRIGGER (today)
    //   last frame with a TRUTHY total -> 5 -> "5 >= 1" -> WOULD TRIGGER
    //   last frame that HAS a total    -> 0 -> "0 >= 1" -> no   <- the fix
    w = await mountSql({ threshold: 1 });

    await emitResultMetadata(w, [[agg(5), agg(0)]]);

    expectVerdict(w, { matched: 0, trigger: false, label: LABEL });
  });

  // ── is_partial: the range-capped frame ────────────────────────────────────

  it("ignores a trailing range-capped frame reporting zero rows", async () => {
    // Green today (0 adds nothing to a sum), red against a naive "take the last
    // frame" fix, which would report 0 rows for a query that returned 12.
    w = await mountSql({ threshold: 5 });

    await emitResultMetadata(w, [[agg(12), agg(0, { is_partial: true })]]);

    expectVerdict(w, { matched: 12, trigger: true, label: LABEL });
  });

  it("reads through a trailing range-capped frame to the last settled one", async () => {
    // The discriminating version of the test above — descending, so all four
    // candidate rules separate:
    //   sum        -> 21 -> "21 >= 10" -> WOULD TRIGGER
    //   Math.max   -> 12 -> "12 >= 10" -> WOULD TRIGGER
    //   last frame ->  0 -> "0 >= 10"  -> would not trigger, but reports 0 rows
    //   last settled frame -> 9 -> "9 >= 10" -> would not trigger   <- the fix
    w = await mountSql({ threshold: 10 });

    await emitResultMetadata(w, [[agg(12), agg(9), agg(0, { is_partial: true })]]);

    expectVerdict(w, { matched: 9, trigger: false, label: LABEL });
  });

  it("skips a partial frame in the MIDDLE and keeps reading forward", async () => {
    // `process_delta` recomputes per delta and a partial can land anywhere, not
    // only last. A fix that truncates the list at the first partial passes every
    // other `is_partial` test in this block and fails here. Three frames, not two:
    // with only [partial, settled] a truncating fix lands on 8 anyway via its max
    // fallback, and the test would be green for the wrong reason.
    //   sum                        -> 23 -> "23 >= 10" -> WOULD TRIGGER (today)
    //   Math.max                   -> 12 -> "12 >= 10" -> WOULD TRIGGER
    //   truncate at first partial  -> 12 -> "12 >= 10" -> WOULD TRIGGER
    //   last settled frame overall ->  8 -> "8 >= 10"  -> no   <- the fix
    w = await mountSql({ threshold: 10 });

    await emitResultMetadata(w, [[agg(12), agg(3, { is_partial: true }), agg(8)]]);

    expectVerdict(w, { matched: 8, trigger: false, label: LABEL });
  });

  it("treats a frame with no is_partial key at all as settled", async () => {
    // The one fixture in this block that DROPS the key. Every real frame carries
    // an explicit `is_partial: false`, so a fix written `p?.is_partial === false`
    // instead of `p?.is_partial !== true` is green against every other test here
    // and silently reads a key-less frame as unsettled — falling through to the
    // max, which is the wrong end of a descending sequence.
    //   sum                          -> 12 -> "12 >= 4" -> WOULD TRIGGER (today)
    //   `=== false` -> nothing settled -> max -> 9 -> "9 >= 4" -> WOULD TRIGGER
    //   `!== true`                   ->  3 -> "3 >= 4"  -> no   <- the fix
    w = await mountSql({ threshold: 4 });

    await emitResultMetadata(w, [
      [
        { streaming_aggs: true, total: 9 },
        { streaming_aggs: true, total: 3 },
      ],
    ]);

    expectVerdict(w, { matched: 3, trigger: false, label: LABEL });
  });

  it("falls back to the largest total when every frame is partial", async () => {
    // Pathological: nothing settled, so every total is suspect. `max` is the
    // documented fallback and it cannot be worse than today's sum. Chosen so the
    // fallback rule is pinned rather than merely tolerated:
    //   sum      -> 16 -> "16 >= 6" -> WOULD TRIGGER (today)
    //   last     ->  5 -> "5 >= 6"  -> would not trigger
    //   max      ->  8 -> "8 >= 6"  -> WOULD TRIGGER, reporting 8   <- the fix
    w = await mountSql({ threshold: 6 });

    await emitResultMetadata(w, [
      [agg(3, { is_partial: true }), agg(8, { is_partial: true }), agg(5, { is_partial: true })],
    ]);

    expectVerdict(w, { matched: 8, trigger: true, label: LABEL });
  });

  it("falls back to the max when the only frame there is is partial", async () => {
    // The one-frame corner of the fallback. A fix that returns 0, or leaves
    // `resultCount` at its initial 0, whenever nothing is settled reports "no
    // rows" for a query that returned five of them.
    w = await mountSql({ threshold: 3 });

    await emitResultMetadata(w, [[agg(5, { is_partial: true })]]);

    expectVerdict(w, { matched: 5, trigger: true, label: LABEL });
  });

  // ── mixed and absent flags ────────────────────────────────────────────────

  it("detects the flag on a LATE frame, not only on the first one", async () => {
    // Detection is `.some(...)`. This fixture is what kills reading the flag off
    // frame 0 — the shape usePanelSQLExecutor.ts:552 uses elsewhere — because
    // here frame 0 has no flag at all (the legacy `search_response` push drops it,
    // usePanelSearchHandlers.ts:177) and the run is nonetheless cumulative.
    //   sum -> 14 -> "14 >= 10" -> WOULD TRIGGER (today, and under first-frame
    //                              detection)
    //   last ->  7 -> "7 >= 10" -> would not trigger   <- the fix
    w = await mountSql({ threshold: 10 });

    await emitResultMetadata(w, [[plain(7), agg(7)]]);

    expectVerdict(w, { matched: 7, trigger: false, label: LABEL });
  });

  it("detects the flag on an EARLY frame, not only on the last one", async () => {
    // The mirror, and the fixture that kills reading the flag off the LAST frame
    // (the shape usePanelSearchHandlers.ts:236-239 uses). `process_delta`
    // recomputes the flag per delta (execution.rs:770-771), so a trailing frame
    // can arrive without it while the run was cumulative throughout.
    //
    // It also pins the second half of the rule: the flag decides WHICH RULE, and
    // the rule then reads the LAST frame — whether or not that frame carries the
    // flag itself.
    //   sum      -> 13 -> "13 >= 5" -> WOULD TRIGGER (today, and under last-frame
    //                                  detection)
    //   Math.max ->  9 -> "9 >= 5"  -> WOULD TRIGGER
    //   last     ->  4 -> "4 >= 5"  -> would not trigger   <- the fix
    w = await mountSql({ threshold: 5 });

    await emitResultMetadata(w, [[agg(9), plain(4)]]);

    expectVerdict(w, { matched: 4, trigger: false, label: LABEL });
  });

  it("never picks a frame that carries no total at all", async () => {
    // "Last frame" must mean "last frame that reported a count". A trailing frame
    // with no `total` is not an answer of zero rows.
    //   sum                     -> 15 -> "15 >= 7" -> WOULD TRIGGER
    //   Math.max                ->  9 -> "9 >= 7"  -> WOULD TRIGGER
    //   last frame, coerced     ->  0 -> "0 >= 7"  -> reports 0 rows
    //   last frame WITH a total ->  6 -> "6 >= 7"  -> would not trigger  <- the fix
    w = await mountSql({ threshold: 7 });

    await emitResultMetadata(w, [
      [agg(9), agg(6), { streaming_aggs: true, is_partial: false, hits: [] }],
    ]);

    expectVerdict(w, { matched: 6, trigger: false, label: LABEL });
  });

  it("survives a null or undefined frame in the array", async () => {
    // `handleChartDataUpdate` runs inside a try/catch that only console.errors, so
    // a fix written `p.total` instead of `p?.total` does not surface as a crash —
    // it leaves the badge silently showing the PREVIOUS verdict, which is the
    // worst failure mode available here. `expectVerdict` asserts the status is
    // truthy first, so a swallowed throw fails rather than passing vacuously.
    w = await mountSql({ threshold: 5 });

    await emitResultMetadata(w, [[agg(9), null, undefined, agg(4)]]);

    // 4, not 13 (today's sum, which coerces the holes to 0) and not a stale null.
    expectVerdict(w, { matched: 4, trigger: false, label: LABEL });
  });

  // ── total and hits together: the real production shape ────────────────────

  it("counts the last frame's total when that frame also carries hits", async () => {
    // The shape the browser actually assembles: metadata frames arrive with hits
    // emptied by the chunk iterator, then `handleStreamingHistogramHits` assigns
    // the accumulated hits onto the last frame — the one that already has a
    // `total` (usePanelSearchHandlers.ts:247-249). Here the two AGREE, which is
    // the tidy single-chunk case.
    //   sum -> 6 -> "6 >= 3" -> WOULD TRIGGER (today)
    //   last frame's total -> 2 -> "2 >= 3" -> would not trigger   <- the fix
    w = await mountSql({ threshold: 3 });

    await emitResultMetadata(w, [[agg(4, { hits: [] }), agg(2, { hits: rows(2) })]]);

    expectVerdict(w, { matched: 2, trigger: false, label: LABEL });
  });

  it("counts the picked frame's total, not its hits, when the two disagree", async () => {
    // And here they DISAGREE, which is the common case rather than a corner:
    // `to_chunks` splits a frame's hits into size-capped chunks
    // (config/meta/search.rs:1899-1972) and `handleStreamingHistogramHits`
    // ASSIGNS the arriving chunk (`.hits = hits`, not push), so a frame streamed
    // over several hit chunks ends up holding only its last chunk. `total` counts
    // all 12; `hits.length` sees the trailing 3.
    //   sum                        -> 16 -> "16 >= 10" -> WOULD TRIGGER (today)
    //   picked frame's hits.length ->  3 -> "3 >= 10"  -> would not trigger
    //   picked frame's total       -> 12 -> "12 >= 10" -> TRIGGER   <- the fix
    w = await mountSql({ threshold: 10 });

    await emitResultMetadata(w, [[agg(4, { hits: [] }), agg(12, { hits: rows(3) })]]);

    expectVerdict(w, { matched: 12, trigger: true, label: LABEL });
  });

  it("prefers total over an empty hits array on the same frame", async () => {
    // `result-metadata-update` fires on a deep watch (usePanelDrilldown.ts:104),
    // so the verdict is computed as soon as the METADATA chunk lands — before the
    // separate hits chunk arrives. Every frame then legitimately has `total: N`
    // alongside `hits: []`. Reordering the branch to check `hits` first (a
    // tempting tidy-up, since the hits fallback is the one that is correct under
    // streaming aggs) reports 0 rows for a query that returned 12.
    w = await mountSql({ threshold: 10 });

    await emitResultMetadata(w, [[agg(4, { hits: [] }), agg(12, { hits: [] })]]);

    expectVerdict(w, { matched: 12, trigger: true, label: LABEL });
  });

  // ── arrival dynamics: the handler is re-entered, on a live array ───────────

  it("re-derives the count on every frame, and never mutates the caller's array", async () => {
    // Every other test here emits one final-state array once. Production does not:
    // `handleChartDataUpdate` receives the composable's LIVE reactive array BY
    // REFERENCE (usePanelDrilldown.ts:105 emits `newVal` from a deep watcher) and
    // is re-entered on every metadata chunk and every hits assignment.
    //
    // Two consequences no single-shot fixture can see. First, the count must be
    // re-derived from scratch each time rather than accumulated. Second — and this
    // is the one that bites — an in-place reducer (`frames.reverse().find(...)`,
    // `while (frames.pop())`) returns the RIGHT NUMBER every time while scrambling
    // `state.resultMetaData[0]` underneath the composable, which breaks
    // `handleStreamingHistogramHits`'s `lastPartitionIndex` arithmetic
    // (usePanelSearchHandlers.ts:238) and re-fires the deep watch.
    w = await mountSql({ threshold: 5 });

    const live: any[] = [agg(4)];
    const payload = [live];

    await emitResultMetadata(w, payload);
    expectVerdict(w, { matched: 4, trigger: false, label: LABEL });

    live.push(agg(9));
    await emitResultMetadata(w, payload);
    expectVerdict(w, { matched: 9, trigger: true, label: LABEL });

    // Same objects, same order, same length — the handler is a reader.
    expect(live).toEqual([
      { streaming_aggs: true, is_partial: false, total: 4 },
      { streaming_aggs: true, is_partial: false, total: 9 },
    ]);
  });

  it("re-decides plain vs cumulative per run, and does not latch the flag", async () => {
    // The same component instance previews again after the user edits the query
    // from an aggregate to a row-match. A fix that remembers "this preview is
    // streaming-aggs" in a ref keeps applying last-wins to disjoint partitions
    // for the rest of the instance's life and under-counts every later preview.
    w = await mountSql({ threshold: 5 });

    await emitResultMetadata(w, [[agg(3), agg(9)]]);
    expectVerdict(w, { matched: 9, trigger: true, label: LABEL });

    // Second run, plain partitions: back to summing.
    await emitResultMetadata(w, [[plain(3), plain(4)]]);
    expectVerdict(w, { matched: 7, trigger: true, label: LABEL });
  });

  // ── degenerate payloads ───────────────────────────────────────────────────

  it("leaves an existing verdict alone when resultMetaData is empty", async () => {
    // `evaluateAndSetStatus` sits inside the outer `Array.isArray(...) && length`
    // guard, so a top-level empty array writes nothing. That is the right
    // behaviour — a cleared payload is not a verdict of zero — and it is worth
    // pinning because the fix restructures the block that guard wraps.
    w = await mountSql({ threshold: 5 });

    await emitResultMetadata(w, [[agg(9)]]);
    expectVerdict(w, { matched: 9, trigger: true, label: LABEL });

    await emitResultMetadata(w, []);

    expectVerdict(w, { matched: 9, trigger: true, label: LABEL });
  });

  it.each([
    ["an empty per-query array", [[]]],
    ["a null per-query entry", [null]],
    ["the legacy object writer's shape", [{ total: 5, hits: [] }]],
  ])("leaves the previous verdict standing for %s", async (_label, payload) => {
    // Was CHARACTERISATION pinning the opposite behaviour; the decision it existed
    // to force has now been taken. `evaluateAndSetStatus` used to sit OUTSIDE the
    // inner `Array.isArray(firstQueryMetadata) && length` guard, so all three of
    // these fell through every branch with `resultCount` at its initial 0 and
    // stamped "0 rows — WOULD NOT TRIGGER" over a correct verdict.
    //
    // That is reachable on every single run, not in a corner: both producers
    // assign `state.resultMetaData[qi] = []` before the first frame arrives
    // (usePanelSearchHandlers.ts:132-133, usePanelSQLExecutor.ts:497-498) and the
    // deep watcher emits on that assignment (usePanelDrilldown.ts:103-109), so the
    // badge flashed a false negative at the start of every refresh. The third
    // shape is real too: the legacy writer assigns a plain OBJECT to
    // `state.resultMetaData[0]` (usePanelSQLExecutor.ts:592-596), whose `total: 5`
    // is then not read at all.
    //
    // An underivable payload means the data has not arrived yet — not that the
    // query returned nothing — so the last known verdict is the best answer
    // available. Note this is deliberately NOT the PromQL policy of withdrawing to
    // null: there an unusable THRESHOLD means the alert is not configured, so no
    // verdict is meaningful. Withdrawing here would flash a blank badge instead of
    // a wrong one.
    //
    // Establishing a real verdict FIRST is what stops this passing vacuously:
    // without it both sides of the comparison would be the ref's initial null.
    w = await mountSql({ threshold: 5 });

    await emitResultMetadata(w, [[agg(9)]]);
    expectVerdict(w, { matched: 9, trigger: true, label: LABEL });
    const verdict = { ...w.vm.evaluationStatus };
    const sentence = sentenceOf(w);

    await emitResultMetadata(w, payload);

    // Unchanged: not merely non-null, and not withdrawn to null either.
    expectVerdict(w, { matched: 9, trigger: true, label: LABEL });
    expect(sentenceOf(w)).toBe(sentence);
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(verdict.wouldTrigger);
  });

  it("CHARACTERISATION: stamps 0 rows for a null FRAME inside a non-empty array", async () => {
    // Pinning today's behaviour, NOT endorsing it. The guard above rescued the
    // three payloads that actually arrive on every refresh, but it only inspects
    // the OUTER array: `[[null]]` clears both `Array.isArray` checks and lands in
    // the sql branch with a `null` frame, where no frame reports a `total` and
    // `latestPartition?.hits` is not an array — so `resultCount` stays at its
    // initial 0 and "0 rows — WOULD NOT TRIGGER" is written over a correct
    // verdict. That is the SAME BUG CLASS the guard was added to remove, one
    // level further in.
    //
    // It is left alone because neither producer can emit it: both push whole
    // metadata objects onto the per-query array
    // (usePanelSearchHandlers.ts:216-220, usePanelSQLExecutor.ts:497-499) and
    // neither ever pushes a null. Unreachable code is not worth a behaviour
    // change on a bug-fix branch — but if a future producer makes it reachable,
    // this test fails and the decision gets taken deliberately rather than by
    // accident. Skipping the frame (and so leaving the verdict standing) is the
    // change it would want.
    w = await mountSql({ threshold: 5 });

    await emitResultMetadata(w, [[agg(9)]]);
    expectVerdict(w, { matched: 9, trigger: true, label: LABEL });

    await emitResultMetadata(w, [[null]]);

    expectVerdict(w, { matched: 0, trigger: false, label: LABEL });
  });

  // ── the hits.length fallback ──────────────────────────────────────────────

  it("falls back to the latest frame's hits when no frame reports a total", async () => {
    // DEFENSIVE, and knowingly so: `Response.total` has no `skip_serializing_if`
    // (config/meta/search.rs:261), so a frame with `hits` and no `total` cannot
    // arrive from this endpoint. The clause is nonetheless the branch's only
    // remaining escape, and it is the easiest thing to lose while rewriting the
    // block around it — these two tests are all that would notice.
    w = await mountSql({ threshold: 2 });

    await emitResultMetadata(w, [
      [
        { streaming_aggs: true, is_partial: false, hits: rows(1) },
        { streaming_aggs: true, is_partial: false, hits: rows(2) },
      ],
    ]);

    expectVerdict(w, { matched: 2, trigger: true, label: LABEL });
  });

  it("falls back to the latest frame's hits with no flag present either", async () => {
    w = await mountSql({ threshold: 2 });

    await emitResultMetadata(w, [[{ hits: rows(2) }]]);

    expectVerdict(w, { matched: 2, trigger: true, label: LABEL });
  });

  // ── the server's row cap ──────────────────────────────────────────────────

  it.each([
    // [frames, operator, limit, verdict: true fires / false quiet / null none, count]
    [[1000, 1000], ">=", 1, true, 2000],
    [[1000], "<", 1000, false, 1000],
    [[1000], "==", 999, false, 1000],
    [[1000], ">=", 5000, null, 0],
    [[1000], "<=", 1000, null, 0],
  ])(
    "a partition stopped at the server's row cap makes %j a lower bound (%s %s)",
    async (totals, operator, threshold, fires, count) => {
      store.state.zoConfig.query_default_limit = 1000;
      try {
        w = await mountSql({ threshold, operator });
        await emitResultMetadata(w, [totals.map((total) => plain(total))]);
        if (fires === null) {
          expect(w.vm.evaluationStatus).toBeNull();
        } else {
          expect(w.vm.evaluationStatus).toMatchObject({
            wouldTrigger: fires,
            count,
            atLeast: true,
          });
        }
      } finally {
        delete store.state.zoConfig.query_default_limit;
      }
    },
  );

  it("counts a partition under the row cap exactly", async () => {
    store.state.zoConfig.query_default_limit = 1000;
    try {
      w = await mountSql({ threshold: 5 });
      await emitResultMetadata(w, [[plain(999), plain(3)]]);
      expect(w.vm.evaluationStatus).toMatchObject({ wouldTrigger: true, count: 1002 });
      expect(w.vm.evaluationStatus.atLeast).toBeFalsy();
    } finally {
      delete store.state.zoConfig.query_default_limit;
    }
  });
});

describe("PreviewAlert - Forecast mode", () => {
  const T0 = 1700000000000;
  const series = (name: string, values: string[]) => ({
    name,
    data: values.map((v, i) => [T0 + i * 15000, v]),
  });

  const mountForecast = (H = 7) =>
    mountComp({
      query: "forecast_query",
      selectedTab: "promql",
      formData: {
        stream_name: "disk_used",
        stream_type: "metrics",
        is_real_time: "false",
        trigger_condition: { period: 5, threshold: 1, operator: ">=" },
        query_condition: {
          promql_condition: { column: "value", operator: "<=", value: H },
          promql_multi_alert: true,
        },
        _ui: { forecast: { U: "sum(disk_used)", T: 1500, direction: "rises", W: "2d", H } },
      },
    });

  const emitSeries = async (w: VueWrapper<any>, ...s: any[]) => {
    w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", {
      options: { series: s },
    });
    await nextTick();
  };

  it("states the forecast verdict, not a threshold-mode count gate", async () => {
    const w = await mountForecast();
    await emitSeries(w, series("a", ["9", "3"]), series("b", ["36500", "36500"]));

    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);
    expect(w.vm.evaluationStatus?.reason).toBe(
      i18n.global.t("alerts.forecast.previewReason", {
        count: 1,
        threshold: 1500,
        horizon: i18n.global.t("alerts.forecast.dayCount", { n: 7 }, 7),
      }),
    );
    expect(w.vm.evaluationStatus?.reason).not.toContain(">=");
    w.unmount();
  });

  it("reports no series in time without a count comparison", async () => {
    const w = await mountForecast(1);
    await emitSeries(w, series("a", ["36500", "36500"]));

    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(false);
    expect(w.vm.evaluationStatus?.reason).toBe("0 series forecast to reach 1500 within 1 day");
    w.unmount();
  });

  it("gives no verdict while the horizon is out of range, as the summary does", async () => {
    for (const H of [0, 31, 2.5]) {
      const w = await mountForecast(H);
      await emitSeries(w, series("a", ["0", "0"]));
      expect(w.vm.evaluationStatus).toBeNull();
      w.unmount();
    }
  });

  it("labels the charted series as days until the threshold", async () => {
    const w = await mountForecast();
    w.vm.refreshData();
    await nextTick();

    expect(w.vm.dashboardPanelData?.data?.queries?.[0]?.config?.promql_legend_fallback).toBe(
      "days until 1500",
    );
    w.unmount();
  });
});

describe("PromQL rule preview", () => {
  it("uses an instant reply and never classifies chart NaN/Inf as missing", async () => {
    vi.mocked(searchService.metrics_query).mockResolvedValue({
      data: {
        status: "success",
        data: {
          resultType: "vector",
          result: [
            { metric: { host: "a" }, value: [600, "NaN"] },
            { metric: { host: "b" }, value: [600, "+Inf"] },
          ],
        },
      },
    } as any);
    const w = await mountComp({
      selectedTab: "promql",
      query: "foo > 0",
      formData: {
        stream_name: "",
        stream_type: "metrics",
        pending_period_sec: 10,
        trigger_condition: { period: 5, threshold: 1, operator: ">=" },
        query_condition: {
          promql_rule_mode: true,
          promql_multi_alert: true,
          promql_condition: null,
        },
      },
    });
    await flushPromises();
    expect(searchService.metrics_query).toHaveBeenCalled();
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);
    expect(w.vm.evaluationStatus?.reason).toBe(
      i18n.global.t("alerts.form.preview.ruleMatch", { count: 2, duration: "10 minutes" }, 2),
    );
    await w.setProps({ formData: { ...(w.props("formData") as any), pending_period_sec: 60 } });
    await flushPromises();
    expect(w.vm.evaluationStatus?.reason).toBe(
      i18n.global.t("alerts.form.preview.ruleMatch", { count: 2, duration: "1 hour" }, 2),
    );
    w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", {
      options: { series: [] },
    });
    await nextTick();
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);
    w.unmount();
  });
});

describe("PreviewAlert - debounced props refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  const mountSqlSettled = async () => {
    const w = await mountComp({ query: "SELECT * FROM logs", selectedTab: "sql" });
    await vi.advanceTimersByTimeAsync(2000);
    vi.mocked(searchService.result_schema).mockClear();
    return w;
  };

  it("fetches the schema once after typing pauses, not on every keystroke", async () => {
    const w = await mountSqlSettled();

    for (const query of ["SELECT a", "SELECT ab", "SELECT abc"]) {
      await w.setProps({ query });
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(searchService.result_schema).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(800);
    expect(searchService.result_schema).toHaveBeenCalledTimes(1);
    w.unmount();
  });

  it("still refreshes when only the threshold changes", async () => {
    const w = await mountSqlSettled();

    await w.setProps({
      formData: {
        ...baseFormData(),
        trigger_condition: { period: 10, threshold: 9, operator: ">=" },
      },
    });
    await vi.advanceTimersByTimeAsync(800);

    expect(searchService.result_schema).toHaveBeenCalledTimes(1);
    w.unmount();
  });

  it("refreshes once for two setting changes inside the 200 ms guard", async () => {
    const w = await mountSqlSettled();

    await w.setProps({
      formData: {
        ...baseFormData(),
        trigger_condition: { period: 10, threshold: 9, operator: ">=" },
      },
    });
    await vi.advanceTimersByTimeAsync(50);
    await w.setProps({
      formData: {
        ...baseFormData(),
        trigger_condition: { period: 15, threshold: 9, operator: ">=" },
      },
    });
    await vi.advanceTimersByTimeAsync(1000);

    expect(searchService.result_schema).toHaveBeenCalledTimes(1);
    w.unmount();
  });

  it("refreshes once for a limit typed digit by digit, after the pause", async () => {
    const w = await mountSqlSettled();

    for (const threshold of [2, 25, 250]) {
      await w.setProps({
        formData: {
          ...baseFormData(),
          trigger_condition: { period: 10, threshold, operator: ">=" },
        },
      });
      await vi.advanceTimersByTimeAsync(300);
    }
    await w.setProps({
      formData: {
        ...baseFormData(),
        name: "cpu",
        trigger_condition: { period: 10, threshold: 250, operator: ">=" },
      },
    });
    expect(searchService.result_schema).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(800);
    expect(searchService.result_schema).toHaveBeenCalledTimes(1);
    w.unmount();
  });

  it("refreshes a stream switch at once instead of waiting for the debounce", async () => {
    const w = await mountSqlSettled();

    await w.setProps({ formData: { ...baseFormData(), stream_name: "other-stream" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(searchService.result_schema).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(800);
    expect(searchService.result_schema).toHaveBeenCalledTimes(1);
    w.unmount();
  });

  it("drops the pending debounced refresh when the parent refreshes explicitly", async () => {
    const w = await mountSqlSettled();

    await w.setProps({ query: "SELECT a" });
    (w.vm as any).refreshData();
    await vi.advanceTimersByTimeAsync(1000);

    expect(searchService.result_schema).toHaveBeenCalledTimes(1);
    w.unmount();
  });

  it("skips the pending refresh when the editor opened meanwhile", async () => {
    const w = await mountSqlSettled();

    await w.setProps({ query: "SELECT a" });
    await w.setProps({ isEditorOpen: true });
    await vi.advanceTimersByTimeAsync(800);

    expect(searchService.result_schema).not.toHaveBeenCalled();
    w.unmount();
  });

  it("draws a first query typed into an empty editor once, never the last mode's chart", async () => {
    const builder =
      'SELECT histogram(_timestamp) AS zo_sql_key, count(*) AS zo_sql_num FROM "logs"';
    const w = await mountComp({ query: builder });
    await vi.advanceTimersByTimeAsync(2000);
    await w.setProps({ selectedTab: "sql", query: "" });
    await w.setProps({ query: "SELECT a FROM logs" });
    const drawn = () =>
      w.findComponent({ name: "PanelSchemaRenderer" }).exists()
        ? w.findComponent({ name: "PanelSchemaRenderer" }).props("panelSchema")?.queries?.[0]?.query
        : null;
    expect(drawn()).toBeNull();

    await vi.advanceTimersByTimeAsync(800);
    await flushPromises();
    expect(drawn()).toBe("SELECT a FROM logs");
    w.unmount();
  });

  it("drops a pending refresh on unmount", async () => {
    const w = await mountSqlSettled();

    await w.setProps({ query: "SELECT a" });
    w.unmount();
    await vi.advanceTimersByTimeAsync(800);

    expect(searchService.result_schema).not.toHaveBeenCalled();
  });
});

describe("PreviewAlert - schema fetch failure logging", () => {
  afterEach(() => vi.restoreAllMocks());

  const failSchema = async (error: unknown) => {
    vi.mocked(searchService.result_schema).mockRejectedValueOnce(error);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await mountComp({ query: "SELECT * FROM logs", selectedTab: "sql" });
    await flushPromises();
    w.unmount();
    return { warn, err };
  };

  it("warns on a 4xx because the user's query is still being edited", async () => {
    const { warn, err } = await failSchema({ response: { status: 400 } });
    expect(warn).toHaveBeenCalledWith("Failed to fetch query schema:", expect.anything());
    expect(err).not.toHaveBeenCalledWith("Failed to fetch query schema:", expect.anything());
  });

  it("keeps logging a 5xx as an error", async () => {
    const { warn, err } = await failSchema({ response: { status: 500 } });
    expect(err).toHaveBeenCalledWith("Failed to fetch query schema:", expect.anything());
    expect(warn).not.toHaveBeenCalledWith("Failed to fetch query schema:", expect.anything());
  });
});

describe("PreviewAlert - one run per real change, over a chosen range", () => {
  const timeOf = (w: VueWrapper<any>) =>
    w.findComponent({ name: "PanelSchemaRenderer" }).props("selectedTimeObj");
  const spanMinutes = (w: VueWrapper<any>) => {
    const { start_time, end_time } = timeOf(w);
    // The dashboard time object carries microseconds in its Date fields.
    return Math.round((end_time.getTime() - start_time.getTime()) / 60_000_000);
  };
  afterEach(() => sessionStorage.clear());

  it("asks again only when an input changed, never for a repeat request", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs", formData: baseFormData() });
    w.vm.refreshData();
    await flushPromises();
    const first = timeOf(w);
    w.vm.refreshData();
    await flushPromises();
    expect(timeOf(w)).toBe(first);
    await w.setProps({ query: "SELECT * FROM logs WHERE level = 'error'" });
    w.vm.refreshData();
    await flushPromises();
    expect(timeOf(w)).not.toBe(first);
    w.unmount();
  });

  it.each([
    ["custom", 10, "checks", 120],
    ["custom", 1, "checks", 12],
    ["custom", 240, "checks", 1440],
    ["sql", 10, "checks", 10],
    ["custom", 10, "12h", 720],
    ["custom", 10, "24h", 1440],
  ])("a %s alert checking %s min over %s previews %s min", async (tab, period, range, minutes) => {
    const formData = baseFormData();
    formData.trigger_condition.period = period;
    const w = await mountComp({ query: "SELECT * FROM logs", selectedTab: tab, formData });
    w.vm.previewRange = range;
    w.vm.refreshData();
    await flushPromises();
    expect(spanMinutes(w)).toBe(minutes);
    w.unmount();
  });

  it("counts every matching event a real-time chart shows, over its whole range", async () => {
    const formData = { ...baseFormData(), is_real_time: "true" };
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "custom",
      isAggregationEnabled: false,
      formData,
    });
    w.vm.refreshData();
    await flushPromises();
    const at = (minutesAgo: number) => (Date.now() - minutesAgo * 60_000) * 1000;
    await emitResultMetadata(w, [
      [
        {
          hits: [
            { zo_sql_key: at(25), zo_sql_num: 90 },
            { zo_sql_key: at(4), zo_sql_num: 3 },
          ],
        },
      ],
    ]);
    expect(w.vm.evaluationStatus).toMatchObject({ count: 93, windowMinutes: 30 });
    w.unmount();
  });

  it("keeps a group count stopped at the row cap as a lower bound", async () => {
    store.state.zoConfig.query_default_limit = 2;
    try {
      const formData = baseFormData();
      formData.query_condition.aggregation.group_by = ["host"];
      formData.trigger_condition.threshold = 1;
      const w = await mountComp({
        query: "SELECT * FROM logs",
        selectedTab: "custom",
        isAggregationEnabled: true,
        formData,
      });
      await answerVerdict([
        {
          hits: [
            { host: "a", zo_sql_num: 3 },
            { host: "b", zo_sql_num: 4 },
          ],
        },
      ]);
      expect(w.vm.evaluationStatus).toMatchObject({ grouped: true, count: 2, atLeast: true });
      w.unmount();
    } finally {
      delete store.state.zoConfig.query_default_limit;
    }
  });

  it.each([
    ["custom", 10, "2 h"],
    ["custom", 60, "12 h"],
    ["custom", 1, "12 min"],
    ["sql", 10, "10 min"],
  ])("names a %s alert's default range from its %s min window", async (tab, period, label) => {
    const formData = baseFormData();
    formData.trigger_condition.period = period;
    const w = await mountComp({ query: "SELECT * FROM logs", selectedTab: tab, formData });
    expect(w.find('[data-test="alert-preview-range-checks"]').text()).toBe(label);
    w.unmount();
  });

  it.each([
    ["checks back to back", { period: 10, frequency: 10 }, "false", "Last 12 checks (120 minutes)"],
    ["checks with gaps", { period: 5, frequency: 30 }, "false", "Last 60 minutes"],
    [
      "a cron schedule",
      { period: 10, frequency: 10, frequency_type: "cron" },
      "false",
      "Last 120 minutes",
    ],
    ["a real-time alert", { period: 10, frequency: 10 }, "true", "Last 30 minutes"],
  ])("names the default range of %s by what it covers", async (_, trigger, realTime, tooltip) => {
    const formData = { ...baseFormData(), is_real_time: realTime };
    formData.trigger_condition = { ...formData.trigger_condition, ...trigger };
    const w = await mountComp({ query: "SELECT * FROM logs", formData });
    expect(w.vm.previewRangeOptions[0].tooltip).toBe(tooltip);
    w.unmount();
  });

  it("asks a forecast for its threshold before it can draw", async () => {
    const formData = { ...baseFormData(), _ui: { forecast: { U: "up", T: "", H: 7, W: "1d" } } };
    const w = await mountComp({ query: "", selectedTab: "promql", formData });
    expect(w.find('[data-test="alert-preview-chart"]').text()).toBe(
      "Enter a threshold to see the forecast.",
    );
    w.unmount();
  });

  it("remembers the range for the session, not in the alert", async () => {
    const formData = baseFormData();
    const w = await mountComp({ query: "SELECT * FROM logs", formData });
    w.vm.previewRange = "24h";
    await flushPromises();
    w.unmount();
    const again = await mountComp({ query: "SELECT * FROM logs", formData });
    expect(again.vm.previewRange).toBe("24h");
    expect(formData).toEqual(baseFormData());
    again.unmount();
  });
});

describe("PreviewAlert - a wide range asks the latest window alone for the verdict", () => {
  beforeEach(() => {
    streaming.calls.length = 0;
    streaming.cancel.mockClear();
  });
  afterEach(() => sessionStorage.clear());

  const mountRange = async (tab: string, range: string) => {
    const w = await mountComp({ query: "SELECT * FROM logs", selectedTab: tab });
    w.vm.previewRange = range;
    w.vm.refreshData();
    await flushPromises();
    return w;
  };
  const answer = (call: any, frames: { total?: number; hits?: any[] }[]) => {
    for (const { total, hits } of frames) {
      call.handlers.data(call.data, {
        type: "search_response_metadata",
        content: { results: { total }, streaming_aggs: false },
      });
      if (hits)
        call.handlers.data(call.data, {
          type: "search_response_hits",
          content: { results: { hits } },
        });
    }
    call.handlers.complete(call.data, {});
  };

  it.each([
    ["builder", "custom", "checks", 1],
    ["SQL", "sql", "checks", 0],
    ["builder", "custom", "24h", 2],
    ["SQL", "sql", "12h", 1],
  ])("a %s alert (%s tab) shown over %s has run %s verdict searches", async (_, tab, range, n) => {
    const w = await mountRange(tab, range);
    expect(streaming.calls).toHaveLength(n);
    w.unmount();
  });

  const AGG_SQL =
    "SELECT histogram(_timestamp) AS zo_sql_key, avg(x) AS zo_sql_val FROM logs GROUP BY zo_sql_key";
  it.each([
    ["an aggregation", "checks", true, AGG_SQL, "10 minute"],
    ["an aggregation", "24h", true, AGG_SQL, "10 minute"],
    ["a count", "24h", false, "SELECT * FROM logs WHERE level = 'error'", "10 minute"],
  ])(
    "a builder chart of %s over %s draws one point per alert window",
    async (_, range, aggregated, query, bucket) => {
      const w = await mountComp({ query, selectedTab: "custom", isAggregationEnabled: aggregated });
      w.vm.previewRange = range;
      w.vm.refreshData();
      await flushPromises();
      const panel = w.findComponent({ name: "PanelSchemaRenderer" });
      expect(panel.props("panelSchema").queries[0].query.includes(`'${bucket}'`)).toBe(!!bucket);
      if (bucket) expect(panel.props("is_ui_histogram")).toBe(false);
      w.unmount();
    },
  );

  it("a click on 12h draws 12 hours and adds the one verdict search", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs", selectedTab: "custom" });
    await flushPromises();
    streaming.calls.length = 0;
    await w.find('[data-test="alert-preview-range-12h"]').trigger("click");
    await flushPromises();
    const { start_time, end_time } = w
      .findComponent({ name: "PanelSchemaRenderer" })
      .props("selectedTimeObj");
    expect((end_time.getTime() - start_time.getTime()) / 60_000_000).toBe(720);
    expect(streaming.calls).toHaveLength(1);
    w.unmount();
  });

  it.each([
    ["builder", "custom", "checks", [{ hits: [{ zo_sql_num: 4 }, { zo_sql_num: 3 }] }], 7, true],
    ["builder", "custom", "24h", [{ hits: [{ zo_sql_num: 4 }, { zo_sql_num: 3 }] }], 7, true],
    ["SQL", "sql", "24h", [{ total: 2 }], 2, false],
  ])(
    "judges a %s alert (%s tab, %s) from that window, not the chart",
    async (_, tab, range, frames, count, fires) => {
      const w = await mountRange(tab, range);
      const call = streaming.calls[streaming.calls.length - 1];
      const { start_time, end_time, sql } = call.data.queryReq.query;
      expect(end_time - start_time).toBe(10 * 60_000_000);
      // One row per group over the whole window, as the check computes it.
      expect(atob(sql)).not.toMatch(/histogram/i);
      await emitResultMetadata(w, [[{ total: 99, hits: [{ zo_sql_num: 99 }] }]]);
      expect(w.vm.evaluationStatus).toBeNull();

      answer(call, frames);
      expect(w.vm.evaluationStatus).toMatchObject({ count, wouldTrigger: fires });
      w.unmount();
    },
  );

  it("judges a new threshold against the window already fetched, before any new search", async () => {
    const formData: any = baseFormData();
    formData.trigger_condition.threshold = 1;
    formData.query_condition.aggregation = {
      function: "count",
      group_by: ["svc"],
      having: { column: "svc", operator: ">", value: 50 },
    };
    const w = await mountComp({
      query: 'SELECT count(svc) AS zo_sql_val, svc FROM "a" GROUP BY svc',
      selectedTab: "custom",
      isAggregationEnabled: true,
      formData,
    });
    await flushPromises();
    answer(streaming.calls[streaming.calls.length - 1], [
      {
        hits: [
          { svc: "a", zo_sql_num: 60 },
          { svc: "b", zo_sql_num: 3 },
        ],
      },
    ]);
    expect(w.vm.evaluationStatus).toMatchObject({ count: 1, wouldTrigger: true });
    const calls = streaming.calls.length;
    await w.setProps({
      formData: {
        ...formData,
        query_condition: {
          aggregation: {
            ...formData.query_condition.aggregation,
            having: { column: "svc", operator: ">", value: 1 },
          },
        },
      },
    });
    expect(w.vm.evaluationStatus).toMatchObject({ count: 2, wouldTrigger: true });
    expect(streaming.calls).toHaveLength(calls);
    w.unmount();
  });

  it.each([
    ["has no data", [], "#ResultArray#\n.", "warn"],
    ["has data", [{ zo_sql_num: 3 }], "#ResultArray#\n.", "note"],
    ["has no data, and the alert waits for it", [], compareFunction(2, true), "note"],
  ])(
    "a compare alert whose past window %s says so instead of judging this window alone",
    async (_, hits, vrl, note) => {
      const formData: any = baseFormData();
      formData.query_condition.multi_time_range = [{ offSet: "1w" }];
      formData.query_condition.vrl_function = btoa(vrl);
      const w = await mountComp({
        query: "SELECT count(*) AS events FROM logs WHERE level = 'error'",
        selectedTab: "sql",
        formData,
      });
      w.vm.refreshData();
      await flushPromises();
      const [call] = streaming.calls;
      const { start_time, end_time } = call.data.queryReq.query;
      const weekMicros = 7 * 24 * 60 * 60_000_000;
      expect(Date.now() * 1000 - end_time).toBeGreaterThanOrEqual(weekMicros);
      expect(end_time - start_time).toBe(10 * 60_000_000);
      await emitResultMetadata(w, [[{ total: 0, hits: [] }]]);
      answer(call, [{ hits }]);
      await flushPromises();
      expect(w.vm.evaluationStatus).toMatchObject({ note });
      if (!hits.length) {
        const calls = streaming.calls.length;
        const other = btoa(
          vrl === compareFunction(2, true) ? compareFunction(2) : compareFunction(2, true),
        );
        await w.setProps({
          formData: {
            ...formData,
            query_condition: { ...formData.query_condition, vrl_function: other },
          },
        });
        expect(w.vm.evaluationStatus).toMatchObject({ note: note === "warn" ? "note" : "warn" });
        expect(streaming.calls).toHaveLength(calls);
      }
      // Its function reads rows of the past windows, which the chart's one search has not got.
      const panel = w.findComponent({ name: "PanelSchemaRenderer" });
      expect(panel.props("panelSchema").queries[0].vrlFunctionQuery).toBeNull();
      w.unmount();
    },
  );

  it("drops a superseded answer, and the verdict when the search fails", async () => {
    const w = await mountRange("sql", "24h");
    const [stale] = streaming.calls;
    await w.setProps({ query: "SELECT nosuchcol FROM logs" });
    expect(streaming.cancel).toHaveBeenCalled();
    answer(stale, [{ total: 50 }]);
    expect(w.vm.evaluationStatus).toBeNull();

    w.vm.refreshData();
    await flushPromises();
    const call = streaming.calls[1];
    call.handlers.error(call.data, { content: { message: "no field nosuchcol", code: 400 } });
    await nextTick();
    expect(w.vm.evaluationStatus).toBeNull();
    expect((w.vm.$.exposed as any).queryFailed.value).toBe(true);
    w.unmount();
  });
});

describe("PreviewAlert - a chart with many series", () => {
  const series = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      name: `pod-${i}`,
      data: [
        [1, i],
        [2, i],
      ],
    }));

  it.each([
    [1, undefined, null],
    [3, undefined, "3"],
    [100, { shown: 100, total: 1064 }, "1,064"],
  ])("%s series (cap %o) draw no legend and count line %s", async (n, seriesLimit, note) => {
    const w = await mountComp({ query: "SELECT * FROM logs" });
    w.vm.refreshData();
    await flushPromises();
    w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", {
      options: { series: [...series(n), { data: [[1, null]] }] },
      extras: { seriesLimit },
    });
    await nextTick();
    expect(w.vm.chartData.config.show_legends).toBe(false);
    const line = w.find('[data-test="alert-preview-series-count"]');
    expect(line.exists() ? line.text() : null).toEqual(note ? expect.stringContaining(note) : null);
    w.unmount();
  });

  it("falls back to the sample's floor when the full count fails", async () => {
    vi.mocked(searchService.metrics_query).mockRejectedValue(new Error("boom"));
    const formData: any = {
      stream_name: "mem",
      stream_type: "metrics",
      trigger_condition: { period: 10, threshold: 1, operator: ">=" },
      query_condition: { promql_condition: { column: "value", operator: ">", value: 0.85 } },
    };
    const w = await mountComp({ query: "mem", selectedTab: "promql", formData });
    w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", {
      options: { series: [{ name: "a", data: [[1, "0.9"]] }] },
      extras: { seriesLimit: { shown: 1, total: 574 } },
    });
    await flushPromises();
    expect(w.vm.evaluationStatus).toMatchObject({ count: 1, atLeast: true });
    vi.mocked(searchService.metrics_query).mockReset();
    w.unmount();
  });

  it("counts every series past the threshold on the server when the chart draws only some", async () => {
    vi.mocked(searchService.metrics_query).mockImplementation(async ({ query }: any) => ({
      data: {
        status: "success",
        data: {
          resultType: "vector",
          result: Array.from({ length: decodeURIComponent(query).includes("> 0.85") ? 85 : 0 }),
        },
      },
    }));
    const formData: any = {
      stream_name: "mem",
      stream_type: "metrics",
      trigger_condition: { period: 10, threshold: 1, operator: ">=" },
      query_condition: { promql_condition: { column: "value", operator: ">", value: 0.85 } },
    };
    const w = await mountComp({ query: "mem", selectedTab: "promql", formData });
    w.vm.refreshData();
    await flushPromises();
    w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", {
      options: {
        series: [
          { name: "a", data: [[1, "0.9"]] },
          { name: "b", data: [[1, "0.1"]] },
        ],
      },
      extras: { seriesLimit: { shown: 2, total: 574 } },
    });
    await nextTick();
    // The sample's floor is not shown on the way to the full count, so the verdict changes once.
    expect(w.vm.evaluationStatus).toBeNull();
    await flushPromises();
    expect(w.vm.evaluationStatus).toMatchObject({ count: 85, wouldTrigger: true });
    expect(w.vm.evaluationStatus.atLeast).toBeFalsy();
    // One alert counts the series that crossed anywhere in the look-back, like its filtered query.
    const sent = vi.mocked(searchService.metrics_query).mock.calls.map((c: any) => c[0].query);
    expect(decodeURIComponent(sent.at(-1))).toBe("last_over_time(((mem) > 0.85)[10m:]) > 0.85");
    vi.mocked(searchService.metrics_query).mockReset();
    w.unmount();
  });

  it.each([
    ["a day checked every minute", "24h", 1, "60s"],
    ["a day checked every 10 minutes", "24h", 10, "600s"],
    ["the default range", "checks", 1, "0"],
  ])(
    "samples a PromQL chart of %s once per check in the 12 and 24 hour views",
    async (_, range, frequency, step) => {
      const formData: any = {
        stream_name: "cpu",
        stream_type: "metrics",
        trigger_condition: { period: 5, threshold: 1, operator: ">=", frequency },
        query_condition: { promql_condition: { column: "value", operator: ">", value: 90 } },
      };
      const w = await mountComp({ query: "cpu", selectedTab: "promql", formData });
      w.vm.previewRange = range;
      w.vm.refreshData();
      await flushPromises();
      const panel = w.findComponent({ name: "PanelSchemaRenderer" });
      expect(panel.props("panelSchema").config.step_value ?? "0").toBe(step);
      if (step !== "0")
        expect(panel.props("selectedTimeObj").end_time.getTime() % (60 * 1_000_000)).toBe(0);
      w.unmount();
    },
  );

  it("names the limit under the chart instead of on its line", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs", labelledLimit: true });
    w.vm.refreshData();
    await flushPromises();
    expect(w.vm.chartData.config.mark_line.map((l: any) => l.show_label)).toEqual([false]);
    expect(w.find('[data-test="alert-preview-limit-key"]').text()).toContain("5");
    w.unmount();
  });
});

describe("PreviewAlert - a PromQL chart says why it is empty and what unit it is in", () => {
  const MEM = "container_memory_working_set_bytes";
  const mountMetric = (query: string) =>
    mountComp({
      query,
      selectedTab: "promql",
      labelledLimit: true,
      formData: {
        stream_name: MEM,
        stream_type: "metrics",
        trigger_condition: { period: 10, threshold: 1, operator: ">=" },
        query_condition: { promql_condition: { column: "value", operator: ">=", value: 80 } },
      },
    });
  const emitSeries = async (w: VueWrapper<any>, series: any[]) => {
    w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", {
      options: { series },
    });
    await flushPromises();
  };

  beforeEach(() => {
    queryClient.clear();
    streamMeta.value = { metric_type: "gauge", unit: "By" };
  });

  it("names the filter value no series carried in 24 hours", async () => {
    metricsApi.parsePromqlQuery.mockResolvedValueOnce({
      data: {
        data: {
          type: "aggregate",
          expr: {
            type: "selector",
            name: MEM,
            matchers: [{ label: "pod", op: "=", value: "oom" }],
          },
        },
      },
    });
    metricsApi.get_promql_series.mockResolvedValueOnce({
      data: {
        data: [
          { __name__: MEM, pod: "api" },
          { __name__: MEM, pod: "web" },
        ],
      },
    });
    const w = await mountMetric(`max(${MEM}{pod="oom"})`);
    w.vm.refreshData();
    await emitSeries(w, []);
    expect(w.find('[data-test="alert-preview-no-series"]').text()).toContain(
      'pod="oom" hasn\'t appeared in the last 24 hours. Seen: api (1) and web (1).',
    );

    await emitSeries(w, [
      {
        name: "api",
        data: [
          [1, "10"],
          [2, "20"],
        ],
      },
    ]);
    expect(w.find('[data-test="alert-preview-no-series"]').exists()).toBe(false);
    expect(w.find('[data-test="alert-preview-series-count"]').text()).toBe(
      i18n.global.t("alerts.form.preview.seriesNoneCross", { count: "1" }, 1),
    );
    w.unmount();
  });

  it("draws the axis and the limit in the metric's unit", async () => {
    const w = await mountMetric(`avg(${MEM})`);
    await flushPromises();
    w.vm.refreshData();
    await flushPromises();
    expect(w.vm.chartData.config).toMatchObject({ unit: "bytes", decimals: undefined });
    expect(w.find('[data-test="alert-preview-limit-key"]').text()).toContain("80 B");
    w.unmount();
  });

  it.each([
    ["counted events", false, "count", 0],
    ["a count per group", true, "count", 0],
    ["an average per group", true, "avg", undefined],
  ])("draws %s on the right axis", async (_, aggregated, fn, decimals) => {
    const formData = baseFormData() as any;
    formData.query_condition.aggregation.function = fn;
    formData.query_condition.aggregation.having = { column: "x", operator: ">=", value: 5 };
    const w = await mountComp({
      query:
        "SELECT histogram(_timestamp) AS zo_sql_key, count(x) AS zo_sql_val FROM logs GROUP BY zo_sql_key",
      isAggregationEnabled: aggregated,
      formData,
    });
    w.vm.refreshData();
    await flushPromises();
    expect(w.vm.chartData.config.decimals).toBe(decimals);
    w.unmount();
  });
});

describe("PreviewAlert - value alerts without a value, span durations and Test it", () => {
  const valueAlert = (having: Record<string, unknown>, streamType = "logs") => {
    const formData = baseFormData() as any;
    formData.stream_type = streamType;
    formData.query_condition.aggregation = {
      function: "p95",
      group_by: [],
      having: { column: "duration", operator: ">=", ...having },
    };
    return formData;
  };

  it("draws no line and gives no verdict while the value threshold is blank", async () => {
    const w = await mountComp({
      query: "SELECT 1",
      isAggregationEnabled: true,
      formData: valueAlert({ value: "" }),
    });
    w.vm.refreshData();
    await flushPromises();
    await emitResultMetadata(w, [[{ hits: [{ zo_sql_num: 900 }], total: 1 }]]);
    expect(w.vm.chartData.config.mark_line).toEqual([]);
    expect(w.vm.evaluationStatus).toBeNull();
    w.unmount();
  });

  it("draws a typed PromQL query with one run while the builder's value threshold is blank", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const w = await mountComp({
      query: "",
      selectedTab: "promql",
      isAggregationEnabled: true,
      formData: valueAlert({ value: "" }),
    });
    await vi.advanceTimersByTimeAsync(2000);
    const runs: string[] = [];
    w.vm.$watch(
      () => w.vm.chartData,
      (data: any) => data?.queries?.[0]?.query && runs.push(data.queries[0].query),
      { flush: "sync" },
    );
    for (const query of ["s", "sum(", "sum(up)"]) {
      await w.setProps({ query });
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(runs).toEqual(["sum(up)"]);
    w.unmount();
    vi.useRealTimers();
  });

  it("reads a span duration threshold in ms and draws the axis from microseconds", async () => {
    const w = await mountComp({
      query: "SELECT 1",
      isAggregationEnabled: true,
      labelledLimit: true,
      formData: valueAlert({ value: 500000 }, "traces"),
    });
    w.vm.refreshData();
    await flushPromises();
    expect(w.vm.chartData.config.unit).toBe("microseconds");
    expect(w.find('[data-test="alert-preview-limit-key"]').text()).toContain("500 ms");
    w.unmount();
  });

  it.each([
    ["custom", true],
    ["sql", true],
    ["slo", false],
  ])("offers Test it on the %s tab: %s", async (selectedTab, offered) => {
    const w = await mountComp({ query: "SELECT * FROM logs", selectedTab });
    w.vm.refreshData();
    await flushPromises();
    expect(w.find('[data-test="alert-preview-test-it"]').exists()).toBe(offered);
    w.unmount();
  });

  it.each([
    ["", true],
    [90, false],
  ])("holds Test it with its reason while the value threshold is %j: %s", async (value, held) => {
    const w = await mountComp({
      query: "SELECT 1",
      isAggregationEnabled: true,
      formData: valueAlert({ value }),
    });
    await flushPromises();
    const button = w.find('[data-test="alert-preview-test-it"]');
    expect(button.attributes("aria-disabled") === "true").toBe(held);
    expect(w.find('[data-test="alert-preview-test-it-reason"]').exists()).toBe(held);
    w.unmount();
  });

  it("standalone: offers no Test it, ignores the form's context and leaves its dry run alone", async () => {
    const { ref } = await import("vue");
    const { createAlertTestRun, ALERT_TEST_RUN_KEY } =
      await import("@/composables/alerts/useAlertTestRun");
    const shared = createAlertTestRun();
    shared.currentKey.value = "form-key";
    const conditionWaits = ref<string | null>("Pick a field and value in Where first");
    const w = mount(PreviewAlert, {
      global: {
        plugins: [i18n, store],
        provide: {
          [ALERT_FORM_CONTEXT_KEY as symbol]: { conditionWaits },
          [ALERT_TEST_RUN_KEY as symbol]: shared,
        },
      },
      props: {
        query: "SELECT 1",
        formData: baseFormData(),
        isAggregationEnabled: false,
        selectedTab: "custom",
        isUsingBackendSql: false,
        isEditorOpen: false,
        standalone: true,
      },
    });
    await flushPromises();
    expect(w.find('[data-test="alert-preview-test-it"]').exists()).toBe(false);
    expect(w.find('[data-test="alert-preview-test-it-reason"]').exists()).toBe(false);
    w.unmount();
    expect(shared.currentKey.value).toBe("form-key");
  });

  it("holds Test it with Needs a threshold when the count threshold box is empty", async () => {
    const formData = baseFormData() as any;
    formData.trigger_condition.threshold = "";
    const w = await mountComp({ query: "SELECT 1", formData });
    await flushPromises();
    expect(w.find('[data-test="alert-preview-test-it"]').attributes("aria-disabled")).toBe("true");
    expect(w.find('[data-test="alert-preview-test-it-reason"]').text()).toBe("Needs a threshold");
    w.unmount();
  });

  it("holds Test it while the starter sentence waits for a missing pick", async () => {
    const { ref } = await import("vue");
    const conditionWaits = ref<string | null>("Pick a field and value in Where first");
    const w = mount(PreviewAlert, {
      global: {
        plugins: [i18n, store],
        provide: { [ALERT_FORM_CONTEXT_KEY as symbol]: { conditionWaits } },
      },
      props: {
        query: "SELECT 1",
        formData: baseFormData(),
        isAggregationEnabled: false,
        selectedTab: "custom",
        isUsingBackendSql: false,
        isEditorOpen: false,
      },
    });
    await flushPromises();
    const button = () => w.find('[data-test="alert-preview-test-it"]');
    expect(button().attributes("aria-disabled")).toBe("true");
    expect(w.find('[data-test="alert-preview-test-it-reason"]').text()).toBe(
      "Pick a field and value in Where first",
    );
    conditionWaits.value = null;
    await flushPromises();
    expect(button().attributes("aria-disabled")).toBeUndefined();
    w.unmount();
  });

  it("draws no threshold line while the condition still waits for a pick", async () => {
    const { ref } = await import("vue");
    const conditionWaits = ref<string | null>("Pick a field and value in Where first");
    const w = mount(PreviewAlert, {
      global: {
        plugins: [i18n, store],
        provide: { [ALERT_FORM_CONTEXT_KEY as symbol]: { conditionWaits } },
      },
      props: {
        query: "SELECT 1",
        formData: baseFormData(),
        isAggregationEnabled: false,
        selectedTab: "custom",
        isUsingBackendSql: false,
        isEditorOpen: false,
      },
    });
    await flushPromises();
    const vm = w.vm as any;
    vm.applyThresholds();
    expect(vm.dashboardPanelData.data.config.mark_line ?? []).toHaveLength(0);
    conditionWaits.value = null;
    vm.applyThresholds();
    expect(vm.dashboardPanelData.data.config.mark_line.length).toBeGreaterThan(0);
    w.unmount();
  });

  it("covers Test it with its panel and hands focus back to it on close", async () => {
    vi.spyOn(alertsService, "evaluate").mockReturnValue(new Promise(() => {}));
    const w = mount(PreviewAlert, {
      attachTo: document.body,
      global: { plugins: [i18n, store] },
      props: {
        query: "SELECT * FROM logs",
        formData: baseFormData(),
        isAggregationEnabled: false,
        selectedTab: "sql",
        isUsingBackendSql: false,
        isEditorOpen: false,
      },
    });
    await flushPromises();
    expect(
      w.find('[data-test="alert-preview-range"]').element.parentElement?.classList,
    ).not.toContain("invisible");
    await w.find('[data-test="alert-preview-test-it"]').trigger("click");
    expect(w.find('[data-test="alert-test-run"]').exists()).toBe(true);
    expect(w.find('[data-test="alert-preview-test-it"]').exists()).toBe(false);
    expect(document.activeElement).toBe(w.find('[data-test="alert-test-run-title"]').element);
    // The answer covers 24 h whatever the range, so the range hides but keeps its room.
    expect(w.find('[data-test="alert-preview-range"]').element.parentElement?.classList).toContain(
      "invisible",
    );

    await w.find('[data-test="alert-test-run-close"]').trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(w.find('[data-test="alert-preview-test-it"]').element);

    await w.find('[data-test="alert-preview-test-it"]').trigger("click");
    await w.find('[data-test="alert-test-run"]').trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(w.find('[data-test="alert-test-run"]').exists()).toBe(false);
    expect(document.activeElement).toBe(w.find('[data-test="alert-preview-test-it"]').element);
    w.unmount();
    vi.restoreAllMocks();
  });
});

// A verdict describes one query: the old one's must not sit next to an edited or failing query.
describe("PreviewAlert - verdict belongs to the current query", () => {
  const QUERY = "SELECT count(*) AS c FROM \"default\" WHERE level = 'error'";
  const mountSql = async () => {
    const w = await mountComp({
      query: QUERY,
      selectedTab: "sql",
      formData: {
        ...baseFormData(),
        is_real_time: false,
        trigger_condition: { period: 10, threshold: 3, operator: ">=" },
      },
    });
    await flushPromises();
    await emitResultMetadata(w, [[{ total: 12, is_partial: false }]]);
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(true);
    return w;
  };
  const emitPanelError = async (w: VueWrapper<any>, message: string) => {
    w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("error", { message, code: "400" });
    await nextTick();
  };

  afterEach(() => vi.clearAllMocks());

  it("withdraws the verdict as soon as the query text changes", async () => {
    const w = await mountSql();

    await w.setProps({ query: "SELECT FROM WHERE oops" });

    expect(w.vm.evaluationStatus).toBeNull();
    w.unmount();
  });

  it("ignores a result the chart still produces for the old query", async () => {
    const w = await mountSql();
    await w.setProps({ query: "SELECT FROM WHERE oops" });

    await emitResultMetadata(w, [[{ total: 12, is_partial: false }]]);
    expect(w.vm.evaluationStatus).toBeNull();

    w.vm.refreshData();
    await flushPromises();
    await emitResultMetadata(w, [[{ total: 1, is_partial: false }]]);
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(false);
    w.unmount();
  });

  it("ignores an old-query result that lands while the new chart is still being built", async () => {
    const w = await mountSql();
    let resolveSchema!: (value: unknown) => void;
    vi.mocked(searchService.result_schema).mockImplementationOnce(
      () => new Promise((resolve) => (resolveSchema = resolve)) as any,
    );
    await w.setProps({ query: "SELECT count(*) AS c FROM \"default\" WHERE level = 'warn'" });

    w.vm.refreshData();
    await flushPromises();
    await emitResultMetadata(w, [[{ total: 12, is_partial: false }]]);
    expect(w.vm.evaluationStatus).toBeNull();

    resolveSchema({ data: { group_by: [], projections: [], timeseries_field: null } });
    await flushPromises();
    await emitResultMetadata(w, [[{ total: 1, is_partial: false }]]);
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(false);
    w.unmount();
  });

  it("reports a failed query instead of a verdict, until a query runs cleanly", async () => {
    const w = await mountSql();

    await emitPanelError(w, "Search stream not found: where");
    expect(w.vm.evaluationStatus).toBeNull();
    expect(w.vm.queryFailed).toBe(true);

    await emitPanelError(w, "");
    expect(w.vm.queryFailed).toBe(false);
    w.unmount();
  });

  it("ignores a failure the old query reports after the text changed", async () => {
    const w = await mountSql();
    await w.setProps({ query: "SELECT count(*) AS c FROM \"default\" WHERE level = 'warn'" });

    await emitPanelError(w, "Search stream not found: where");
    expect(w.vm.queryFailed).toBe(false);
    expect(w.emitted("query-error")).toEqual([["Search stream not found: where"]]);

    w.vm.refreshData();
    await flushPromises();
    await emitResultMetadata(w, [[{ total: 1, is_partial: false }]]);
    expect(w.vm.queryFailed).toBe(false);
    expect(w.vm.evaluationStatus?.wouldTrigger).toBe(false);
    w.unmount();
  });
});

describe("PreviewAlert metric unit", () => {
  // The unit follows the query, so each query reads the stream's own metric.
  const mountMetric = async (name: string, selectedTab = "promql", query = name) => {
    const w = await mountComp({
      selectedTab,
      query,
      formData: { ...baseFormData(), stream_name: name, stream_type: "metrics" },
    });
    // The chart is cloned before the stream lookup resolves; the unit must still reach it.
    w.vm.refreshData();
    await flushPromises();
    await nextTick();
    return w;
  };
  const rendered = (w: VueWrapper<any>) =>
    w.findComponent({ name: "PanelSchemaRenderer" }).props("panelSchema").config;

  it("charts a gauge in its declared unit", async () => {
    getStreamMock.mockResolvedValue({ metrics_meta: { unit: "By", metric_type: "gauge" } });
    const cfg = rendered(await mountMetric("mem_used"));
    expect(cfg.unit).toBe("bytes");
  });

  it("charts a counter as a rate, not the raw unit", async () => {
    getStreamMock.mockResolvedValue({ metrics_meta: { unit: "By", metric_type: "counter" } });
    const cfg = rendered(await mountMetric("net_sent_total", "promql", "rate(net_sent_total[5m])"));
    expect(cfg.unit).toBe("bps");
  });

  it("passes an unknown declared unit through as a custom unit", async () => {
    getStreamMock.mockResolvedValue({ metrics_meta: { unit: "{request}", metric_type: "gauge" } });
    const cfg = rendered(await mountMetric("queue_depth"));
    expect(cfg.unit).toBe("custom");
    // An annotation unit is shown without its braces.
    expect(cfg.unit_custom).toBe("request");
  });

  it("keeps numbers outside a PromQL metrics preview", async () => {
    getStreamMock.mockResolvedValue({ metrics_meta: { unit: "By", metric_type: "gauge" } });
    expect(rendered(await mountMetric("mem_used", "custom")).unit).toBe("numbers");
    getStreamMock.mockClear();
    const logs = await mountComp({ query: "up" });
    logs.vm.refreshData();
    await flushPromises();
    expect(rendered(logs).unit).toBe("numbers");
    expect(getStreamMock).not.toHaveBeenCalled();
  });

  it("updates the chart when the stream changes", async () => {
    getStreamMock.mockResolvedValue({ metrics_meta: { unit: "By", metric_type: "gauge" } });
    const w = await mountMetric("mem_used");
    getStreamMock.mockResolvedValue({ metrics_meta: { unit: "s", metric_type: "gauge" } });
    await w.setProps({
      query: "latency",
      formData: { ...baseFormData(), stream_name: "latency", stream_type: "metrics" },
    });
    await flushPromises();
    expect(rendered(w).unit).toBe("seconds");
  });
});

describe("PreviewAlert - SQL one alert or one per group", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["limit", { operator: ">=", value: 2 }],
    ["sign", { operator: "<", value: 5 }],
  ])(
    "judges the same rows again when only the %s changes on a query with a function",
    async (_, edit) => {
      const formData = (condition: object) => ({
        ...baseFormData(),
        query_condition: {
          vrl_function: btoa(".x = 1"),
          aggregation: {
            function: "count",
            group_by: [],
            multi_alert: true,
            having: { column: "n", ...condition },
          },
        },
      });
      const w = await mountComp({
        query: "SELECT host, count(*) AS n FROM logs GROUP BY host",
        selectedTab: "sql",
        formData: formData({ operator: ">=", value: 5 }),
      });
      await flushPromises();
      const hits = [
        { host: "a", n: 9 },
        { host: "b", n: 2 },
        { host: "c", n: 1 },
      ];
      await emitResultMetadata(w, [[{ total: 3, hits }]]);
      expect(w.vm.evaluationStatus?.count).toBe(1);

      await w.setProps({ formData: formData(edit) });

      expect(w.vm.evaluationStatus?.count).toBe(2);
      w.unmount();
    },
  );

  it("draws the chart again when the switch leaves the query text as it was", async () => {
    vi.useFakeTimers();
    const query = "SELECT host, count(*) AS n FROM logs GROUP BY host";
    const formData = (multi_alert: boolean) => ({
      ...baseFormData(),
      query_condition: {
        aggregation: {
          function: "count",
          group_by: [],
          multi_alert,
          having: { column: "n", operator: ">=", value: 5 },
        },
      },
    });
    const w = await mountComp({ query, selectedTab: "sql", formData: formData(false) });
    await flushPromises();
    const drawn = () =>
      (w.findComponent({ name: "PanelSchemaRenderer" }).props("panelSchema") as any).queries[0]
        .query;
    expect(drawn()).toBe(query);

    await w.setProps({ formData: formData(true) });
    await vi.advanceTimersByTimeAsync(800);
    await flushPromises();
    expect(drawn()).toContain("histogram(");

    await w.setProps({ formData: formData(false) });
    await vi.advanceTimersByTimeAsync(800);
    await flushPromises();
    expect(drawn()).toBe(query);
    w.unmount();
  });
});

describe("PreviewAlert - what the verdict reads from an answer", () => {
  beforeEach(() => {
    streaming.calls.length = 0;
  });
  afterEach(() => {
    sessionStorage.clear();
    delete store.state.zoConfig.query_default_limit;
  });

  const form = (query_condition: object, trigger_condition: object = {}) => ({
    ...baseFormData(),
    trigger_condition: { period: 10, threshold: 1, operator: ">=", ...trigger_condition },
    query_condition,
  });
  const perGroup = (having: object, rest: object = {}) =>
    form({ aggregation: { multi_alert: true, having: { column: "n", ...having }, ...rest } });
  const GROUP_SQL = "SELECT host, count(*) AS n FROM logs GROUP BY host";
  const hosts = (...values: number[]) => values.map((n, i) => ({ host: `h${i}`, n }));
  const cumulative = (hits: object[]) => ({ streaming_aggs: true, total: hits.length, hits });

  it("counts a per-group SQL answer sent in cumulative parts once", async () => {
    const w = await mountComp({
      query: GROUP_SQL,
      selectedTab: "sql",
      formData: perGroup({ operator: ">=", value: 5 }),
    });
    await flushPromises();
    await answerVerdict([cumulative(hosts(9, 1)), cumulative(hosts(9, 1, 2))]);
    expect(w.vm.evaluationStatus).toMatchObject({ count: 1, total: 3, wouldTrigger: true });
    w.unmount();
  });

  it("counts a real-time chart sent in cumulative parts once", async () => {
    const w = await mountComp({
      query: "SELECT * FROM logs",
      formData: { ...baseFormData(), is_real_time: "true" },
    });
    await flushPromises();
    await emitResultMetadata(w, [
      [cumulative([{ zo_sql_num: 4 }]), cumulative([{ zo_sql_num: 6 }])],
    ]);
    expect(w.vm.evaluationStatus?.count).toBe(6);
    w.unmount();
  });

  it("reads the last cumulative SQL part when the row cap flagged it partial", async () => {
    store.state.zoConfig.query_default_limit = 8;
    const w = await mountComp({
      query: "SELECT host FROM logs GROUP BY host",
      selectedTab: "sql",
      formData: form({}, { threshold: 7 }),
    });
    await flushPromises();
    await emitResultMetadata(w, [
      [
        { streaming_aggs: true, is_partial: false, total: 3 },
        { streaming_aggs: true, is_partial: true, total: 8 },
      ],
    ]);
    expect(w.vm.evaluationStatus).toMatchObject({ count: 8, atLeast: true, wouldTrigger: true });
    w.unmount();
  });

  const value = (agg: object) => ({
    query: "SELECT avg(cpu) AS zo_sql_val, host FROM logs GROUP BY host",
    isAggregationEnabled: true,
    formData: form({ type: "custom", aggregation: { function: "avg", group_by: [], ...agg } }),
  });
  const cpu = { column: "cpu", operator: ">", value: 90 };
  it.each([
    [
      "a count",
      {
        query: "SELECT * FROM logs",
        formData: form({}, { threshold: 100, warning_threshold: 50 }),
      },
      [{ zo_sql_num: 70 }],
      { count: 70, level: "warning" },
      "Would alert now: 70 events in the last 10 minutes (threshold 50, Warning).",
    ],
    [
      "a count past both limits",
      {
        query: "SELECT * FROM logs",
        formData: form({}, { threshold: 100, warning_threshold: 50 }),
      },
      [{ zo_sql_num: 170 }],
      { count: 170, level: "critical" },
      "Would alert now: 170 events in the last 10 minutes (threshold 100).",
    ],
    [
      "a value",
      value({ having: cpu, warning_value: "70" }),
      [{ zo_sql_num: 80 }],
      { value: 80, level: "warning" },
      "Would alert now: avg of cpu is 80 in the last 10 minutes (threshold > 70, Warning).",
    ],
    [
      "one alert over groups",
      value({ having: cpu, warning_value: 70, group_by: ["host"] }),
      [
        { host: "a", zo_sql_num: 80 },
        { host: "b", zo_sql_num: 10 },
      ],
      { count: 1, level: "warning" },
      "Would fire one alert now: 1 group is over the threshold (needs at least 1, Warning).",
    ],
    [
      "one alert per group",
      value({ having: cpu, warning_value: 70, group_by: ["host"], multi_alert: true }),
      [
        { host: "a", zo_sql_num: 95 },
        { host: "b", zo_sql_num: 80 },
        { host: "c", zo_sql_num: 10 },
      ],
      { count: 2, total: 3, level: "critical" },
      "Would fire for 2 of 3 host groups now.",
    ],
    [
      "one alert per SQL group",
      {
        query: GROUP_SQL,
        selectedTab: "sql",
        formData: perGroup({ operator: ">=", value: 90 }, { warning_value: 70 }),
      },
      hosts(80, 10),
      { count: 1, total: 2, level: "warning" },
      "Would fire for 1 of 2 groups now.",
    ],
  ])("judges the Warning limit of %s", async (_, props, hits, status, sentence) => {
    const w = await mountComp(props);
    await flushPromises();
    await answerVerdict([{ hits }]);
    expect(w.vm.evaluationStatus).toMatchObject({ wouldTrigger: true, ...status });
    expect(sentenceOf(w)).toBe(sentence);
    w.unmount();
  });

  it("judges a typed Warning limit at once, with no new search", async () => {
    const formData = form({}, { threshold: 100 });
    const w = await mountComp({ query: "SELECT * FROM logs", formData });
    await flushPromises();
    await answerVerdict([{ hits: [{ zo_sql_num: 70 }] }]);
    expect(w.vm.evaluationStatus).toMatchObject({ wouldTrigger: false });
    const calls = streaming.calls.length;
    await w.setProps({ formData: form({}, { threshold: 100, warning_threshold: 50 }) });
    expect(w.vm.evaluationStatus).toMatchObject({ wouldTrigger: true, level: "warning" });
    expect(streaming.calls).toHaveLength(calls);
    w.unmount();
  });

  it.each([
    ["past the Warning limit", 5, { count: 8, atLeast: true, level: "warning" }],
    ["short of both limits", 50, null],
  ])("a SQL count stopped at the row cap %s", async (_, warning_threshold, status) => {
    store.state.zoConfig.query_default_limit = 8;
    const w = await mountComp({
      query: "SELECT * FROM logs",
      selectedTab: "sql",
      formData: form({}, { threshold: 100, warning_threshold }),
    });
    await flushPromises();
    await emitResultMetadata(w, [[{ total: 8 }]]);
    if (status) expect(w.vm.evaluationStatus).toMatchObject(status);
    else expect(w.vm.evaluationStatus).toBeNull();
    w.unmount();
  });

  it("makes no claim when a capped list of SQL groups has none past the limit", async () => {
    store.state.zoConfig.query_default_limit = 2;
    const w = await mountComp({
      query: GROUP_SQL,
      selectedTab: "sql",
      formData: perGroup({ operator: ">=", value: 5 }),
    });
    await flushPromises();
    await answerVerdict([{ hits: hosts(1, 2) }]);
    expect(w.vm.evaluationStatus).toBeNull();
    w.unmount();
  });
});

describe("PreviewAlert - the range, the look back, the key and the folder", () => {
  afterEach(() => sessionStorage.clear());

  it.each(["UTC", "Asia/Kolkata"])(
    "leaves half-filled end windows out of the value range in %s",
    async (timezone) => {
      const { toZonedTime } = await import("date-fns-tz");
      const before = store.state.timezone;
      store.state.timezone = timezone;
      try {
        const w = await mountComp({ query: "SELECT * FROM logs" });
        w.vm.refreshData();
        await flushPromises();
        const end = w.vm.selectedTimeObj.end_time.getTime() / 1000;
        const at = (minutesAgo: number) => toZonedTime(end - minutesAgo * 60_000, timezone);
        // 12 windows of 10 minutes, cut 5 minutes in at both ends.
        const data = Array.from({ length: 13 }, (_, i) => [
          at(125 - i * 10),
          i === 0 ? 40 : i === 12 ? 30 : 108 + (i % 5),
        ]);
        const emitSeries = async (drawn: unknown[]) => {
          w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", {
            options: { series: [{ name: "count", data: drawn }] },
          });
          await nextTick();
          return w.emitted("value-range")?.at(-1)?.[0];
        };
        expect(await emitSeries(data)).toEqual({ min: 108, max: 112, fractional: false });
        expect(await emitSeries(data.filter((_, i) => i !== 6))).toMatchObject({ gaps: true });
        w.unmount();
      } finally {
        store.state.timezone = before;
      }
    },
  );

  it("keeps the drawn peak's true time in an app time zone that is not the browser's", async () => {
    const { toZonedTime } = await import("date-fns-tz");
    const before = store.state.timezone;
    store.state.timezone = "Asia/Kolkata";
    try {
      const w = await mountComp({
        query: "up",
        selectedTab: "promql",
        formData: {
          ...baseFormData(),
          query_condition: { type: "promql", promql_condition: { operator: ">", value: 90 } },
        },
      });
      const atMs = Date.UTC(2026, 10, 5, 9, 12);
      w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", {
        options: { series: [{ name: "up", data: [[toZonedTime(atMs, "Asia/Kolkata"), 95]] }] },
      });
      await nextTick();
      expect(w.vm.previewPeak).toEqual({ value: 95, atMs });
      w.unmount();
    } finally {
      store.state.timezone = before;
    }
  });

  it.each([
    ["covered by the chart", 60, { count: 1, wouldTrigger: true }],
    ["longer than the chart", 1500, { count: 1, wouldTrigger: true, atLeast: true }],
  ])("judges the drawn series again for a look back %s", async (_, period, status) => {
    sessionStorage.setItem("o2_alert_preview_range", "24h");
    const formData = (minutes: number) =>
      ({
        ...baseFormData(),
        stream_type: "metrics",
        trigger_condition: { period: minutes, threshold: 1, operator: ">=" },
        query_condition: { promql_condition: { column: "value", operator: ">", value: 80 } },
      }) as any;
    const w = await mountComp({ query: "cpu", selectedTab: "promql", formData: formData(10) });
    w.vm.refreshData();
    await flushPromises();
    const drawn = w.vm.chartData;
    const now = Date.now();
    w.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("series-data-update", {
      options: {
        series: [
          {
            name: "a",
            data: [
              [now - 40 * 60_000, "95"],
              [now, "10"],
            ],
          },
        ],
      },
    });
    await nextTick();
    expect(w.vm.evaluationStatus).toMatchObject({ count: 0, wouldTrigger: false });
    await w.setProps({ formData: formData(period) });
    w.vm.refreshData();
    await nextTick();
    expect(w.vm.evaluationStatus).toMatchObject(status);
    expect(w.vm.chartData).toBe(drawn);
    w.unmount();
  });

  it("shows a small threshold in full under the chart", async () => {
    const formData = baseFormData() as any;
    formData.query_condition.promql_condition = { column: "value", operator: ">", value: 0.0004 };
    const w = await mountComp({
      query: "errors / total",
      selectedTab: "promql",
      labelledLimit: true,
      formData,
    });
    w.vm.refreshData();
    await flushPromises();
    expect(w.find('[data-test="alert-preview-limit-key"]').text()).toContain("0.0004");
    w.unmount();
  });

  it("tests the alert in the folder the form saves to", async () => {
    const w = await mountComp({ query: "SELECT * FROM logs", folder: "payments" });
    w.vm.refreshData();
    await flushPromises();
    await w.find('[data-test="alert-preview-test-it"]').trigger("click");
    expect(w.findComponent({ name: "AlertTestRun" }).props("folder")).toBe("payments");
    w.unmount();
  });
});
