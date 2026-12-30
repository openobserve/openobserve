// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { defineComponent, h, reactive } from "vue";
import { createStore } from "vuex";
import i18n from "@/locales";
import { convertToUtcTimestamp } from "@/utils/timezone";
import { formatAxisTickValue } from "@/utils/dashboard/axisTickFormat";
import { createSeriesOverrideLookup } from "@/utils/dashboard/seriesOverrides";
import { convertMultiSQLData } from "@/utils/dashboard/convertSQLData";
import {
  useFailedRefreshHold,
  type FailedRefreshHoldHooks,
} from "@/composables/dashboard/panelFailedRefreshHold";

// ---------------------------------------------------------------------------
// Heavy async component stubs — must be declared before the component import
// so defineAsyncComponent never fires
// ---------------------------------------------------------------------------
vi.mock("@/views/Dashboards/RenderDashboardCharts.vue", () => ({
  default: { template: '<div data-test="render-dashboard-charts"></div>' },
}));

vi.mock("@/components/dashboards/PanelSchemaRenderer.vue", () => ({
  default: {
    name: "PanelSchemaRenderer",
    template: '<div data-test="panel-schema-renderer-stub"></div>',
    props: [
      "panelSchema",
      "selectedTimeObj",
      "variablesData",
      "forceLoad",
      "searchResponse",
      "searchType",
    ],
    emits: ["updated:data-zoom"],
  },
}));

// The combined RED query goes out here; each call waits for the test to answer it.
const stream = vi.hoisted(() => ({
  calls: [] as { payload: any; handlers: any }[],
  cancel: vi.fn(),
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (payload: any, handlers: any) =>
      stream.calls.push({ payload, handlers }),
    cancelStreamQueryBasedOnRequestId: stream.cancel,
  }),
}));

vi.mock("./TracesLatencyHeatmap.vue", () => ({
  default: {
    name: "TracesLatencyHeatmap",
    template: '<div data-test="traces-latency-heatmap"></div>',
    props: ["request", "selection", "aiEnabled", "sqlMode", "caption"],
    emits: [
      "select",
      "filter",
      "drill-down",
      "clear",
      "ask-ai",
      "create-alert",
      "add-to-dashboard",
      "refresh-failed",
    ],
  },
}));

const createAlertMock = vi.hoisted(() => vi.fn());
vi.mock("@/plugins/traces/composables/useTracesAlertAction", () => ({
  useTracesAlertAction: () => ({ createAlert: createAlertMock }),
}));

vi.mock("./TracesDrillDown.vue", () => ({
  default: {
    name: "TracesDrillDown",
    template: '<div data-test="traces-drill-down-stub"></div>',
    props: [
      "streamName",
      "streams",
      "range",
      "baseFilter",
      "runKey",
      "samples",
      "state",
      "sidebarWidth",
    ],
    emits: ["close", "update:state", "update:analyzing", "sides", "action", "stream-change"],
    methods: { cancel: drillDownCancel },
  },
}));

const drillDownCancel = vi.hoisted(() => vi.fn());
const mockRoute = vi.hoisted(() => ({
  value: { name: "traces", query: {} as Record<string, unknown> },
}));
const mockRouterReplace = vi.hoisted(() => vi.fn());
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({
    currentRoute: mockRoute,
    replace: (to: { query: Record<string, unknown> }) => {
      mockRouterReplace(to);
      mockRoute.value = { ...mockRoute.value, query: to.query };
    },
  }),
}));

// ---------------------------------------------------------------------------
// Shared reactive searchObj — mutated between tests to drive mode changes
// ---------------------------------------------------------------------------
const mockMetricsRangeFilters = new Map();
const mockSearchObj = reactive({
  loading: false,
  data: {
    editorValue: "",
    appliedEditorValue: null as string | null,
    datetime: { startTime: 1_000_000, endTime: 2_000_000 },
    stream: {
      selectedStream: { value: "default" },
      selectedStreamFields: [],
      userDefinedSchema: [],
      streamLists: [] as { value: string }[],
    },
  },
  meta: {
    showHistogram: true,
    metricsRangeFilters: mockMetricsRangeFilters,
    searchMode: "traces" as "traces" | "spans",
    sqlMode: false,
  },
  config: { splitterModel: 20, lastSplitterPosition: 0 },
});

const { mockTracesParser } = vi.hoisted(() => ({ mockTracesParser: { value: null as any } }));

vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    searchObj: mockSearchObj,
    tracesParser: mockTracesParser,
  }),
}));

vi.mock("@/composables/useNotifications", () => ({
  default: () => ({ showErrorNotification: vi.fn() }),
}));

// convertDashboardSchemaVersion: return the object unchanged so SQL is preserved
vi.mock("@/utils/dashboard/convertDashboardSchemaVersion", () => ({
  convertDashboardSchemaVersion: (data: any) => JSON.parse(JSON.stringify(data)),
}));

// parseDurationWhereClause: return the input filter string unchanged by default;
// vi.fn so individual tests can override it to assert decoded output is used.
vi.mock("@/composables/useDurationPercentiles", () => ({
  parseDurationWhereClause: vi.fn((filter: string) => filter),
}));

// useParser: resolve immediately with a no-op parser object by default.
// Individual describe blocks may override sqlParser via mockReturnValue to
// control when the promise resolves (see "onMounted ordering" tests below).
vi.mock("@/composables/useParser", () => ({
  default: vi.fn(() => ({
    sqlParser: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock("@/utils/zincutils", () => ({
  deepCopy: (data: any) => JSON.parse(JSON.stringify(data)),
  formatTimeWithSuffix: (us: number) => `${us}ms`,
  useLocalOrganization: vi.fn().mockReturnValue({
    identifier: "test-org",
    name: "Test Organization",
  }),
  useLocalCurrentUser: vi.fn().mockReturnValue({
    email: "test@example.com",
    name: "Test User",
  }),
  useLocalTimezone: vi.fn().mockReturnValue("UTC"),
  b64EncodeUnicode: vi.fn().mockImplementation((str: string) => btoa(str)),
  generateTraceContext: vi.fn(() => ({ traceId: `trace-${stream.calls.length}` })),
  b64DecodeUnicode: vi.fn().mockImplementation((str: string) => atob(str)),
}));

import useParser from "@/composables/useParser";
import { parseDurationWhereClause } from "@/composables/useDurationPercentiles";
import TracesMetricsDashboard from "./TracesMetricsDashboard.vue";
import { instantToPickerMs } from "./latencyHeatmap";

// ---------------------------------------------------------------------------
// Test store — minimal shape the component queries via useStore()
// ---------------------------------------------------------------------------
const mockStore = createStore({
  state: {
    theme: "light",
    timezone: "UTC",
    selectedOrganization: { identifier: "test-org" },
  },
});

// ---------------------------------------------------------------------------
// Default props
// ---------------------------------------------------------------------------
const defaultProps = {
  streamName: "my_traces_stream",
  show: true,
};

// ---------------------------------------------------------------------------
// Mount factory — eliminates stub duplication across tests
// ---------------------------------------------------------------------------
function mountComponent(props: Record<string, unknown> = {}): VueWrapper<any> {
  return mount(TracesMetricsDashboard, {
    props: { ...defaultProps, ...props },
    global: {
      plugins: [mockStore, i18n],
      stubs: {
        teleport: true,
        RenderDashboardCharts: {
          name: "RenderDashboardCharts",
          template: '<div data-test="render-dashboard-charts"></div>',
          props: ["viewOnly", "exploreActions", "dashboardData", "currentTimeObj"],
          emits: ["updated:dataZoom", "exploreCreateAlert", "exploreAddToDashboard"],
        },
        AddToDashboard: {
          name: "AddToDashboard",
          template: '<div data-test="traces-add-to-dashboard-stub"></div>',
          props: ["open", "dashboardPanelData", "defaultPanelTitle", "notice", "panels"],
        },
        TracesDrillDown: {
          name: "TracesDrillDown",
          template: '<div data-test="traces-drill-down-stub"></div>',
          props: [
            "streamName",
            "streams",
            "range",
            "baseFilter",
            "runKey",
            "samples",
            "state",
            "sidebarWidth",
          ],
          emits: ["close", "update:state", "update:analyzing", "sides", "action", "stream-change"],
          methods: { cancel: drillDownCancel },
        },
      },
    },
  });
}

// The Rate panel's loader hooks and result, mounted where RenderDashboardCharts would load it.
let redPanel: { state: any; hooks: FailedRefreshHoldHooks } | null = null;
const RedPanelProbe = defineComponent({
  props: ["dashboardData"],
  setup(props: any) {
    const state = reactive({
      data: [] as any,
      loading: false,
      errorDetail: { message: "", code: "" as string | number },
      metadata: { queries: [] as any[] },
      resultMetaData: [] as any,
      annotations: [] as any,
    });
    const hooks = useFailedRefreshHold(state, () => props.dashboardData?.tabs?.[0]?.panels?.[0]);
    redPanel = { state, hooks };
    return () => h("div", { "data-test": "render-dashboard-charts" });
  },
});

function mountWithRedPanel(): VueWrapper<any> {
  return mount(TracesMetricsDashboard, {
    props: defaultProps,
    global: {
      plugins: [mockStore, i18n],
      stubs: { teleport: true, RenderDashboardCharts: RedPanelProbe },
    },
  });
}

// ---------------------------------------------------------------------------
// Helper: extract panel query by title from dashboardData
// ---------------------------------------------------------------------------
function getPanelQuery(wrapper: VueWrapper<any>, title: string): string {
  const data: any = wrapper.vm.dashboardData;
  const panels: any[] = data?.tabs?.[0]?.panels ?? [];
  const panel = panels.find((p: any) => p.title === title);
  return panel?.queries?.[0]?.query ?? "";
}

const PANEL_IDS = { Rate: "Panel_ID8254010", Errors: "Panel_ID2185010" } as const;

function getPanel(wrapper: VueWrapper<any>, title: string): any {
  const panels: any[] = wrapper.vm.dashboardData?.tabs?.[0]?.panels ?? [];
  return panels.find((p: any) => p.title === title);
}

const THIRTY_MIN_START = Date.UTC(2026, 9, 6, 10, 0, 0) * 1000;
const THIRTY_MIN_END = THIRTY_MIN_START + 30 * 60 * 1_000_000;

function getHeatmapSql(wrapper: VueWrapper<any>): string {
  return wrapper.vm.heatmapRequest?.sql ?? "";
}

let realParser: unknown;

beforeAll(async () => {
  const mod = await import("@openobserve/node-sql-parser/build/datafusionsql");
  realParser = new mod.default.Parser();
});

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------
describe("TracesMetricsDashboard", () => {
  // VueWrapper<any> — defineExpose'd properties are not in the inferred type;
  // using any avoids dozens of ts(2339) errors without hiding real logic mistakes.
  let wrapper: VueWrapper<any>;

  beforeEach(async () => {
    // Reset all shared state before every test
    mockMetricsRangeFilters.clear();
    mockSearchObj.loading = false;
    mockSearchObj.data.editorValue = "";
    mockSearchObj.data.appliedEditorValue = null;
    mockSearchObj.data.datetime = { startTime: 1_000_000, endTime: 2_000_000 };
    mockStore.state.timezone = "UTC";
    mockSearchObj.meta.showHistogram = true;
    mockSearchObj.meta.searchMode = "traces";
    mockSearchObj.meta.sqlMode = false;
    mockSearchObj.data.stream.selectedStream.value = "default";
    mockSearchObj.data.stream.selectedStreamFields = [];
    mockSearchObj.data.stream.userDefinedSchema = [];
    mockSearchObj.data.stream.streamLists = [];
    mockTracesParser.value = null;
    stream.calls.length = 0;
    mockRoute.value = { name: "traces", query: {} };

    wrapper = mountComponent();
    await flushPromises();
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  describe("rendering", () => {
    it("should not render the charts-wrapper when show is false", async () => {
      await wrapper.setProps({ show: false });
      const charts = wrapper.find('[data-test="render-dashboard-charts"]');
      expect(charts.exists()).toBe(false);
    });

    it("should render the dashboard charts component when show is true and histogram is visible", () => {
      const charts = wrapper.find('[data-test="render-dashboard-charts"]');
      expect(charts.exists()).toBe(true);
    });

    it("should not render Drill down on initial mount", () => {
      expect(wrapper.find('[data-test="traces-drill-down-stub"]').exists()).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // loadDashboard — traces mode (default)
  // -------------------------------------------------------------------------
  describe("loadDashboard — traces mode", () => {
    it("should use approx_distinct(trace_id) in the Rate panel query", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Rate");
      expect(query).toContain("approx_distinct(trace_id)");
    });

    it("plots Rate as traces per second on an explicit interval shared with Errors and the heatmap", async () => {
      mockSearchObj.data.datetime = { startTime: THIRTY_MIN_START, endTime: THIRTY_MIN_END };
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const rate = getPanelQuery(wrapper, "Rate");
      expect(rate).toContain("histogram(_timestamp, '15 second')");
      expect(rate).toContain("approx_distinct(trace_id) / 15.0");
      expect(rate).not.toContain("[INTERVAL");
      expect(getPanelQuery(wrapper, "Errors")).toContain("histogram(_timestamp, '15 second')");
      expect(getHeatmapSql(wrapper)).toContain("histogram(_timestamp, '15 second')");
    });

    it("asks the heatmap for each cell's error count, so both colour modes share one query", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(getHeatmapSql(wrapper)).toContain(
        "sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS error_count",
      );
    });

    it("shows traces/s once in the Rate header and keeps the y ticks plain", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const config = getPanel(wrapper, "Rate").config;
      expect(config.title_meta).toBe("traces/s");
      expect(formatAxisTickValue(10, config.unit, config.unit_custom, config.decimals)).toBe(
        "10.00",
      );
    });

    it("keeps traces/s with two decimals on the Rate tooltip value", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const lookup = createSeriesOverrideLookup(getPanel(wrapper, "Rate").config);
      expect(lookup.formatValue(12.345, "max_rate")).toBe("12.35traces/s");
      expect(lookup.formatValue(0.5, "Rate")).toBe("0.50traces/s");
    });

    it("renders the Rate chart with plain y ticks and crosshair, and the unit on the tooltip", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const rows = [
        { time_bucket: "2024-01-01T00:00:00", max_rate: 4.5 },
        { time_bucket: "2024-01-01T00:00:15", max_rate: 12 },
      ];
      const result: any = await convertMultiSQLData(
        getPanel(wrapper, "Rate"),
        [rows],
        {
          state: {
            theme: "light",
            timezone: "UTC",
            zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 1000 },
            selectedOrganization: { identifier: "default" },
          },
        },
        { value: { offsetWidth: 800, offsetHeight: 400 } },
        { value: null },
        { value: [] },
        {
          queries: [
            {
              query: "SELECT 1",
              startTime: 1704067200000000,
              endTime: 1704067230000000,
              timeRangeGap: { seconds: 0, periodAsStr: "" },
              panelQueryIndex: 0,
            },
          ],
        },
        { height: "400px" },
        { value: [] },
        false,
      );
      const options = result.options;
      const yAxis = Array.isArray(options.yAxis) ? options.yAxis[0] : options.yAxis;
      expect(yAxis.axisLabel.formatter(10)).toBe("10.00");
      expect(options.tooltip.axisPointer.label.formatter({ axisDimension: "y", value: 10 })).toBe(
        "10.00",
      );
      const series = options.series[0];
      const html = options.tooltip.formatter([
        {
          seriesName: series.name,
          marker: "",
          value: series.data[1],
          data: series.data[1],
        },
      ]);
      expect(html).toContain("12.00traces/s");
    });

    it.each([
      ["Rate", "max_rate"],
      ["Errors", "error_rate"],
    ])("draws the %s panel's empty buckets as 0 across the whole range", async (title, column) => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const panel = getPanel(wrapper, title);
      const yColumn = panel.queries[0].fields.y[0].alias;
      expect(yColumn).toBe(column);
      const result: any = await convertMultiSQLData(
        panel,
        [[{ time_bucket: "2024-01-01T00:00:30", [column]: 7 }]],
        {
          state: {
            theme: "light",
            timezone: "UTC",
            zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 1000 },
            selectedOrganization: { identifier: "default" },
          },
        },
        { value: { offsetWidth: 800, offsetHeight: 400 } },
        { value: null },
        { value: [[{ histogram_interval: 15 }]] },
        {
          queries: [
            {
              query: "SELECT 1",
              startTime: 1704067200000000,
              endTime: 1704067260000000,
              timeRangeGap: { seconds: 0, periodAsStr: "" },
              panelQueryIndex: 0,
            },
          ],
        },
        { height: "400px" },
        { value: [] },
        false,
      );
      const series = result.options.series[0];
      expect(series.data.map((point: any[]) => point[1])).toEqual([0, 0, 7, 0, 0]);
      expect(series.connectNulls).toBe(false);
    });

    it("leaves the Errors panel header and units untouched", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const config = getPanel(wrapper, "Errors").config;
      expect(config.title_meta).toBeUndefined();
      expect(config.override_config ?? []).toEqual([]);
    });

    it("should prepend WHERE span_status = 'ERROR' to the Errors panel query", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Errors");
      expect(query).toContain("WHERE");
      expect(query).toContain("span_status = 'ERROR'");
    });
  });

  // -------------------------------------------------------------------------
  // loadDashboard — spans mode
  // -------------------------------------------------------------------------
  describe("loadDashboard — spans mode", () => {
    beforeEach(() => {
      mockSearchObj.meta.searchMode = "spans";
    });

    it("should replace approx_distinct(trace_id) with count(*) in the Rate panel query", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Rate");
      expect(query).toContain("count(*)");
      expect(query).not.toMatch(/approx_distinct\(trace_id\)/i);
    });

    it("plots Rate as spans per second", async () => {
      mockSearchObj.data.datetime = { startTime: THIRTY_MIN_START, endTime: THIRTY_MIN_END };
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(getPanelQuery(wrapper, "Rate")).toContain("count(*) / 15.0");
    });

    it("shows spans/s in the Rate header and on the tooltip, never on the y ticks", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const config = getPanel(wrapper, "Rate").config;
      expect(config.title_meta).toBe("spans/s");
      expect(formatAxisTickValue(250, config.unit, config.unit_custom, config.decimals)).toBe(
        "250.00",
      );
      expect(createSeriesOverrideLookup(config).formatValue(3, "max_rate")).toBe("3.00spans/s");
    });

    it("should replace approx_distinct(trace_id) with count(*) in the Errors panel query", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Errors");
      expect(query).toContain("count(*)");
      expect(query).not.toMatch(/approx_distinct\(trace_id\)/i);
    });

    it("should use count(*) FILTER for Errors panel in spans mode", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Errors");
      expect(query).toContain("count(*) FILTER (WHERE span_status = 'ERROR')");
    });

    it("should NOT add the root-span filter to the heatmap query in spans mode", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(getHeatmapSql(wrapper)).not.toContain("reference_parent_span_id");
    });
    // The WHERE the Errors panel sends, without the GROUP BY that follows it.
    const errorsWhere = () =>
      /FROM\s+"default"\s+WHERE\s+([\s\S]*?)\s+GROUP BY/i.exec(
        getPanelQuery(wrapper, "Errors"),
      )?.[1];

    describe("Errors panel filter", () => {
      const OR_FILTER = "a = 1 or b = 2";
      const ROOT = "(reference_parent_span_id IS NULL OR reference_parent_span_id = '')";
      const ENTRY = `(CAST(span_kind AS VARCHAR) IN ('2','5') OR ${ROOT})`;

      afterEach(() => {
        mockSearchObj.meta.scope = "all";
        mockSearchObj.data.stream.hasParentColumn = false;
      });

      it.each([
        ["all", OR_FILTER, `span_status = 'ERROR' AND (${OR_FILTER})`],
        ["root", OR_FILTER, `span_status = 'ERROR' AND ((${OR_FILTER}) AND ${ROOT})`],
        ["entrypoint", OR_FILTER, `span_status = 'ERROR' AND ((${OR_FILTER}) AND ${ENTRY})`],
        ["all", "", "span_status = 'ERROR'"],
      ])(
        "applies the filter once, bracketed, with scope %s over %j",
        async (scope, text, where) => {
          mockSearchObj.meta.scope = scope;
          mockSearchObj.data.stream.hasParentColumn = true;
          mockSearchObj.data.editorValue = text;
          await wrapper.vm.loadDashboard();
          await flushPromises();
          expect(errorsWhere()).toBe(where);
        },
      );

      it("keeps an OR filter inside the selected duration range on every chart", async () => {
        mockMetricsRangeFilters.set("panel-dur", {
          panelTitle: "Duration",
          start: 100,
          end: 500,
          timeStart: null,
          timeEnd: null,
        });
        mockSearchObj.data.editorValue = OR_FILTER;
        await wrapper.vm.loadDashboard();
        await flushPromises();
        const terms = `(duration >= 100 and duration < 500) AND (${OR_FILTER})`;
        expect(errorsWhere()).toBe(`span_status = 'ERROR' AND ${terms}`);
        expect(getPanelQuery(wrapper, "Rate")).toContain(`WHERE ${terms}`);
        expect(getHeatmapSql(wrapper)).toContain(`WHERE ${terms} GROUP BY`);
      });
    });

    describe("with a scope", () => {
      const ROOT = "(reference_parent_span_id IS NULL OR reference_parent_span_id = '')";

      beforeEach(() => {
        mockSearchObj.meta.scope = "root";
        mockSearchObj.data.stream.hasParentColumn = true;
      });

      afterEach(() => {
        mockSearchObj.meta.scope = "all";
        mockSearchObj.data.stream.hasParentColumn = false;
      });

      it("narrows every RED panel and the heatmap to the scope, after the filter", async () => {
        mockSearchObj.data.editorValue = "a = 1 or b = 2";
        await wrapper.vm.loadDashboard();
        await flushPromises();
        for (const title of ["Rate", "Errors"]) {
          expect(getPanelQuery(wrapper, title)).toContain(`(a = 1 or b = 2) AND ${ROOT}`);
        }
        expect(getHeatmapSql(wrapper)).toContain(`(a = 1 or b = 2) AND ${ROOT}`);
      });

      it("is the scope alone over an empty filter", async () => {
        await wrapper.vm.loadDashboard();
        await flushPromises();
        expect(getPanelQuery(wrapper, "Rate")).toContain(`WHERE ${ROOT}`);
        expect(errorsWhere()).toBe(`span_status = 'ERROR' AND (${ROOT})`);
      });

      it("adds no scope in the Traces view or in SQL mode", async () => {
        mockSearchObj.meta.searchMode = "traces";
        await wrapper.vm.loadDashboard();
        await flushPromises();
        expect(getPanelQuery(wrapper, "Rate")).not.toContain("reference_parent_span_id");
        mockSearchObj.meta.searchMode = "spans";
        mockSearchObj.meta.sqlMode = true;
        mockSearchObj.data.editorValue = `SELECT * FROM "default" WHERE a = 1`;
        mockTracesParser.value = realParser;
        await wrapper.vm.loadDashboard();
        await flushPromises();
        expect(atob(stream.calls.at(-1)!.payload.queryReq.query.sql)).not.toContain(
          "reference_parent_span_id",
        );
      });

      it("gives Drill down the scope the charts ran with", async () => {
        mockSearchObj.data.editorValue = "service_name = 'a'";
        await wrapper.vm.loadDashboard();
        await flushPromises();
        mockSearchObj.meta.scope = "all";
        wrapper.vm.openDrillDown();
        await flushPromises();
        expect(wrapper.findComponent({ name: "TracesDrillDown" }).props("baseFilter")).toBe(
          `(service_name = 'a') AND ${ROOT}`,
        );
      });

      it("shares the Spans field-list width with Drill down so switching tabs keeps the sidebar edge", async () => {
        await wrapper.vm.loadDashboard();
        wrapper.vm.openDrillDown();
        await flushPromises();
        const drillDown = wrapper.findComponent({ name: "TracesDrillDown" });
        expect(drillDown.props("sidebarWidth")).toBe(20);
        drillDown.vm.$emit("update:sidebarWidth", 26);
        expect(mockSearchObj.config.splitterModel).toBe(26);
        mockSearchObj.config.splitterModel = 20;
      });

      it("adds a chart to a dashboard with the scope the charts ran with", async () => {
        mockSearchObj.data.editorValue = "service_name = 'a'";
        await wrapper.vm.loadDashboard();
        await flushPromises();
        mockSearchObj.meta.scope = "all";
        const charts = wrapper.findComponent({ name: "RenderDashboardCharts" });
        charts.vm.$emit("exploreAddToDashboard", getPanel(wrapper, "Rate"));
        await flushPromises();
        const dialog = wrapper.findComponent({ name: "AddToDashboard" });
        expect(dialog.props("dashboardPanelData").data.queries[0].query).toContain(
          `(service_name = 'a') AND ${ROOT}`,
        );
        expect(dialog.props("defaultPanelTitle")).toBe("Rate · service_name = 'a'");
      });
    });
  });

  // -------------------------------------------------------------------------
  // loadDashboard — WHERE clause from filter prop
  // -------------------------------------------------------------------------
  describe("loadDashboard — WHERE clause from filter prop", () => {
    it("should include the filter prop in the Rate panel WHERE clause", async () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "service_name = 'api'";
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Rate");
      expect(query).toContain("service_name = 'api'");
    });

    it("should include the filter prop in the heatmap WHERE clause", async () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "service_name = 'api'";
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(getHeatmapSql(wrapper)).toContain("WHERE service_name = 'api' GROUP BY");
    });

    it("should decode span_kind labels in the heatmap WHERE clause", async () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "span_kind='Server'";
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(getHeatmapSql(wrapper)).toContain("span_kind='2'");
      expect(getHeatmapSql(wrapper)).not.toContain("span_kind='Server'");
    });

    it("should produce no WHERE clause in Rate panel when filter is absent and no range filters exist", async () => {
      // default mount has no filter prop and empty metricsRangeFilters
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Rate");
      // WHERE clause placeholder should be replaced with empty string
      expect(query).not.toContain("[WHERE_CLAUSE]");
      expect(query).not.toMatch(/WHERE\b/);
    });

    it("should convert span_kind='Server' label to '2' in the Rate panel WHERE clause", async () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "span_kind='Server'";
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Rate");
      expect(query).toContain("span_kind='2'");
      expect(query).not.toContain("span_kind='Server'");
    });

    it("should convert span_kind='Client' label to '3' in both Rate and Errors panels", async () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "span_kind='Client'";
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const rateQuery = getPanelQuery(wrapper, "Rate");
      const errorsQuery = getPanelQuery(wrapper, "Errors");
      expect(rateQuery).toContain("span_kind='3'");
      expect(rateQuery).not.toContain("span_kind='Client'");
      expect(errorsQuery).toContain("span_kind='3'");
      expect(errorsQuery).not.toContain("span_kind='Client'");
    });

    it("should convert span_kind label case-insensitively in the Errors panel", async () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "span_kind='CONSUMER'";
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Errors");
      expect(query).toContain("span_kind='5'");
      expect(query).not.toContain("span_kind='CONSUMER'");
    });

    it("should combine duration range filter and filter prop in Rate panel WHERE clause", async () => {
      mockMetricsRangeFilters.set("panel-dur", {
        panelTitle: "Duration",
        start: 1000,
        end: 5000,
        timeStart: null,
        timeEnd: null,
      });
      wrapper.unmount();
      mockSearchObj.data.editorValue = "env = 'prod'";
      wrapper = mountComponent();
      await flushPromises();
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Rate");
      expect(query).toContain("duration >= 1000 and duration < 5000");
      expect(query).toContain("env = 'prod'");
    });
  });

  describe("latency heatmap", () => {
    it("drops the Duration panel and gives Rate and Errors half the strip each", async () => {
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const panels: any[] = wrapper.vm.dashboardData.tabs[0].panels;
      expect(panels.map((p) => p.title)).toEqual(["Rate", "Errors"]);
      expect(panels.map((p) => [p.layout.x, p.layout.w])).toEqual([
        [0, 24],
        [24, 24],
      ]);
    });

    it("passes the heatmap a request over the search range", async () => {
      mockSearchObj.data.datetime = { startTime: 3_000_000, endTime: 4_000_000 };
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const heatmap = wrapper.findComponent({ name: "TracesLatencyHeatmap" });
      expect(heatmap.props("request")).toEqual({
        sql: getHeatmapSql(wrapper),
        startTime: 3_000_000,
        endTime: 4_000_000,
        intervalSec: 1,
        size: -1,
      });
    });

    it("gives Duration the inset box GridStack gives Rate and Errors", () => {
      const box = wrapper.find('[data-test="traces-latency-heatmap"]').element.parentElement!;
      expect([...box.classList]).toEqual(
        expect.arrayContaining(["h-37", "md:h-[9.5625rem]", "md:pt-1.5", "md:pb-0.5"]),
      );
      expect(box.classList).not.toContain("md:h-auto");
    });

    it("marks the page's refresh failed when the heatmap keeps its grid after a failed refresh", async () => {
      const meta = mockSearchObj.meta as any;
      meta.refreshFailedAt = null;
      meta.lastRunAt = 100;
      await wrapper.vm.loadDashboard();
      meta.lastRunAt = 200;

      wrapper.findComponent({ name: "TracesLatencyHeatmap" }).vm.$emit("refresh-failed");

      expect(meta.refreshFailedAt).toEqual(expect.any(Number));
      expect(meta.chartRefreshFailed).toBe(true);
      expect(meta.lastRunAt).toBe(100);
      meta.refreshFailedAt = null;
      meta.chartRefreshFailed = false;
    });

    it("builds a fresh request object on every loadDashboard", async () => {
      await wrapper.vm.loadDashboard();
      const first = wrapper.vm.heatmapRequest;
      await wrapper.vm.loadDashboard();
      expect(wrapper.vm.heatmapRequest).not.toBe(first);
      expect(wrapper.vm.heatmapRequest).toEqual(first);
    });
  });

  describe("a RED panel's failed refresh after the next query was staged with auto-run off", () => {
    // Runs the probe's load the way usePanelDataLoader does, with the editor changed while it waits.
    const runRedPanel = (outcome: { hits?: any[]; fail?: boolean }, stageWhileWaiting = "") => {
      const { state, hooks } = redPanel!;
      hooks.loadScheduled();
      if (stageWhileWaiting) mockSearchObj.data.editorValue = stageWhileWaiting;
      hooks.loadStarted();
      state.loading = true;
      state.errorDetail = { message: "", code: "" };
      if (outcome.hits) state.data = [outcome.hits];
      if (outcome.fail) state.errorDetail = { message: "Search failed", code: 500 };
      state.loading = false;
    };
    let probed: VueWrapper<any>;
    const meta = mockSearchObj.meta as any;

    beforeEach(async () => {
      meta.refreshFailedAt = null;
      meta.chartRefreshFailed = false;
      mockSearchObj.data.editorValue = "service_name = 'a'";
      probed = mountWithRedPanel();
      await flushPromises();
      await probed.vm.loadDashboard();
      await flushPromises();
    });

    afterEach(() => {
      probed.unmount();
      redPanel = null;
      meta.refreshFailedAt = null;
      meta.chartRefreshFailed = false;
      meta.lastRunAt = undefined;
    });

    it("shows the error, not query A's chart, when query B's run fails", async () => {
      runRedPanel({ hits: [{ service: "a" }] }, "service_name = 'b'");

      await probed.vm.loadDashboard();
      await flushPromises();
      runRedPanel({ fail: true });

      expect(redPanel!.state.errorDetail.message).toBe("Search failed");
      expect(meta.refreshFailedAt).toBeNull();
    });

    it("keeps query A's chart when A's own request is refreshed again and fails", () => {
      runRedPanel({ hits: [{ service: "a" }] }, "service_name = 'b'");

      runRedPanel({ fail: true });

      expect(redPanel!.state.errorDetail.message).toBe("");
      expect(redPanel!.state.data).toEqual([[{ service: "a" }]]);
      expect(meta.refreshFailedAt).toEqual(expect.any(Number));
    });
  });

  // -------------------------------------------------------------------------
  // loadDashboard — stream name substitution
  // -------------------------------------------------------------------------
  describe("loadDashboard — stream name substitution", () => {
    it("should replace [STREAM_NAME] placeholder with the selectedStream value in Rate panel", async () => {
      mockSearchObj.data.stream.selectedStream.value = "my_traces_stream";
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Rate");
      expect(query).toContain('"my_traces_stream"');
      expect(query).not.toContain("[STREAM_NAME]");
    });

    it("should query the selected stream in the heatmap", async () => {
      mockSearchObj.data.stream.selectedStream.value = "prod_traces";
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(getHeatmapSql(wrapper)).toContain('FROM "prod_traces"');
    });

    it("should replace [STREAM_NAME] placeholder in Errors panel", async () => {
      mockSearchObj.data.stream.selectedStream.value = "staging_traces";
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Errors");
      expect(query).toContain('"staging_traces"');
      expect(query).not.toContain("[STREAM_NAME]");
    });

    it("should use empty-string stream name when selectedStream value is empty", async () => {
      mockSearchObj.data.stream.selectedStream.value = "";
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const query = getPanelQuery(wrapper, "Rate");
      // Placeholder replaced with quoted empty string
      expect(query).toContain('""');
      expect(query).not.toContain("[STREAM_NAME]");
    });
  });

  // -------------------------------------------------------------------------
  // Props reactivity — timeRange change triggers re-load
  // -------------------------------------------------------------------------
  describe("props reactivity", () => {
    it("should update currentTimeObj when timeRange changes", async () => {
      mockSearchObj.data.datetime = { startTime: 5_000_000, endTime: 6_000_000 };
      // Directly calling loadDashboard (watch triggers it; call explicitly to avoid timing)
      await wrapper.vm.loadDashboard();
      await flushPromises();
      const timeObj: any = wrapper.vm.currentTimeObj;
      expect(timeObj.__global.start_time.getTime()).toBe(5_000_000);
      expect(timeObj.__global.end_time.getTime()).toBe(6_000_000);
    });
  });

  // -------------------------------------------------------------------------
  // Emits
  // -------------------------------------------------------------------------
  describe("emits", () => {
    it("opens Drill down on a brush without moving the picker", async () => {
      wrapper.vm.onDataZoom({
        start: 1_000,
        end: 2_000,
        start1: 500,
        end1: 1500,
        data: { id: "Panel_ID8254010", title: "Rate" },
      });
      await flushPromises();
      expect(wrapper.emitted("time-range-selected")).toBeUndefined();
      expect(wrapper.emitted("drill-down-active")!.at(-1)).toEqual([true]);
    });

    it("moves only the picker on a brush in SQL mode", async () => {
      mockSearchObj.meta.sqlMode = true;
      wrapper.vm.onDataZoom({
        start: 1_000,
        end: 2_000,
        data: { id: "Panel_ID8254010", title: "Rate" },
      });
      await flushPromises();
      expect(wrapper.emitted("time-range-selected")![0][0]).toEqual({ start: 1_000, end: 2_000 });
      expect(wrapper.emitted("drill-down-active")).toBeUndefined();
      mockSearchObj.meta.sqlMode = false;
    });

    it("should NOT emit time-range-selected when onDataZoom is called without start/end", async () => {
      wrapper.vm.onDataZoom({
        start: 0,
        end: 0,
        start1: 0,
        end1: 0,
        data: { id: "Panel_ID8254010", title: "Rate" },
      });
      await flushPromises();
      expect(wrapper.emitted("time-range-selected")).toBeFalsy();
    });
  });

  describe("heatmap selection", () => {
    const S = 1_000_000;
    const T = Date.UTC(2026, 9, 6, 10, 2, 0) * 1000;
    const band = "duration >= '100ms' and duration < '500ms'";
    const selection = (overrides: Record<string, unknown> = {}) => ({
      timeStartUs: T,
      timeEndUs: T + 40 * S,
      durationLoUs: 100_000,
      durationHiUs: 500_000,
      ...overrides,
    });
    const durationEntry = () =>
      [...mockMetricsRangeFilters.values()].find((f: any) => f.panelTitle === "Duration");

    // Stands in for the picker, which applies the emitted range a tick after the emit.
    const mountApplying = (applied: { startTime: number; endTime: number }) => {
      wrapper.unmount();
      wrapper = mountComponent({
        onTimeRangeSelected: () =>
          queueMicrotask(() => {
            mockSearchObj.data.datetime = applied;
          }),
      });
    };

    it("emits instants the picker lands exactly on, whatever the browser zone", async () => {
      const pinnedTz = process.env.TZ;
      process.env.TZ = "America/New_York";
      try {
        mockStore.state.timezone = "Asia/Kolkata";
        await wrapper.vm.onHeatmapFilter(selection());
        const { start, end } = wrapper.emitted("time-range-selected")![0][0] as any;
        // The picker formats with browser-local getters and parses that wall clock in the app zone.
        const picked = (ms: number) => {
          const d = new Date(ms);
          const pad = (n: number) => String(n).padStart(2, "0");
          const text = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
          return convertToUtcTimestamp(text, "Asia/Kolkata");
        };
        expect(new Date(T / 1000).getTimezoneOffset()).not.toBe(0);
        expect(picked(start)).toBe(T);
        expect(picked(end)).toBe(T + 40 * S);
      } finally {
        process.env.TZ = pinnedTz;
      }
    });

    it("never hands the picker an empty range for a final column clamped mid-second", async () => {
      // Final column 10:02:00–10:02:10 with the search ending at 10:02:00.437.
      await wrapper.vm.onHeatmapFilter(selection({ timeEndUs: T + 437_000 }));
      const { start, end } = wrapper.emitted("time-range-selected")![0][0] as any;
      // The picker keeps whole seconds only.
      const appliedStart = Math.floor(start / 1000);
      const appliedEnd = Math.floor(end / 1000);
      expect(appliedEnd).toBeGreaterThan(appliedStart);
      expect(end).toBe(T / 1000 + 1000);
    });

    it("rounds a mid-second clamped start down to the whole second", async () => {
      await wrapper.vm.onHeatmapFilter(selection({ timeStartUs: T + 437_000 }));
      expect((wrapper.emitted("time-range-selected")![0][0] as any).start).toBe(T / 1000);
    });

    it("stores the Duration entry with the range the picker applied", async () => {
      mountApplying({ startTime: T, endTime: T + 40 * S });
      mockSearchObj.data.editorValue = "service_name = 'a'";
      mockSearchObj.meta.searchMode = "spans";
      await wrapper.vm.onHeatmapFilter(selection());
      expect(durationEntry()).toEqual({
        panelTitle: "Duration",
        start: 100_000,
        end: 500_000,
        timeStart: T,
        timeEnd: T + 40 * S,
        appliedStart: T,
        appliedEnd: T + 40 * S,
        baselineFilter: "service_name = 'a'",
        stream: "default",
        searchMode: "spans",
      });
    });

    it("emits exactly one editor-filter-set with the composed filter and no filters-updated", async () => {
      mockSearchObj.data.editorValue = "service_name = 'a'";
      await wrapper.vm.onHeatmapFilter(selection());
      expect(wrapper.emitted("editor-filter-set")).toEqual([[`(service_name = 'a') and ${band}`]]);
      expect(wrapper.emitted("filters-updated")).toBeUndefined();
    });

    it("keeps a user duration condition and intersects the band with it", async () => {
      mockSearchObj.data.editorValue = "duration >= '1ms'";
      await wrapper.vm.onHeatmapFilter(selection());
      expect(wrapper.emitted("editor-filter-set")![0][0]).toBe(`(duration >= '1ms') and ${band}`);
    });

    it("stores a lo of 0 as a null start", async () => {
      await wrapper.vm.onHeatmapFilter(selection({ durationLoUs: 0 }));
      expect(durationEntry()!.start).toBeNull();
      expect(durationEntry()!.end).toBe(500_000);
    });

    it("restores the baseline text exactly for a full-height box", async () => {
      mockSearchObj.data.editorValue = "a = '1'  or b = '2'";
      await wrapper.vm.onHeatmapFilter(selection({ durationLoUs: 0, durationHiUs: null }));
      expect(durationEntry()!.start).toBeNull();
      expect(durationEntry()!.end).toBeNull();
      expect(wrapper.emitted("editor-filter-set")![0][0]).toBe("a = '1'  or b = '2'");
    });

    it("gives Drill down the box's own end when the picker drops its milliseconds", async () => {
      const appliedEnd = T + 30 * S;
      mountApplying({ startTime: T, endTime: appliedEnd });
      await wrapper.vm.onHeatmapFilter(selection({ timeEndUs: appliedEnd + 437_000 }));
      mockSearchObj.data.editorValue = wrapper.emitted("editor-filter-set")![0][0] as string;
      await wrapper.vm.loadDashboard();
      wrapper.vm.openDrillDown();
      await flushPromises();
      expect(wrapper.findComponent({ name: "TracesDrillDown" }).props("state").selection.end).toBe(
        appliedEnd + 437_000,
      );
      expect(durationEntry()!.timeEnd).toBe(appliedEnd + 437_000);
    });

    it("stores the raw editor text, OR and parentheses included, without the band", async () => {
      const raw = "(service_name = 'a' or duration >= '1ms') and span_kind = 'Server'";
      mockSearchObj.data.editorValue = raw;
      await wrapper.vm.onHeatmapFilter(selection());
      expect(durationEntry()!.baselineFilter).toBe(raw);
      expect(durationEntry()!.baselineFilter).not.toContain("100ms");
    });

    it("carries the first box's baseline and original range into a refinement box", async () => {
      mountApplying({ startTime: T, endTime: T + 40 * S });
      mockSearchObj.data.editorValue = "service_name = 'a'";
      await wrapper.vm.onHeatmapFilter(selection());
      mockSearchObj.data.editorValue = wrapper.emitted("editor-filter-set")![0][0] as string;

      await wrapper.vm.onHeatmapFilter(
        selection({ timeStartUs: T + 10 * S, timeEndUs: T + 20 * S, durationLoUs: 200_000 }),
      );

      expect(durationEntry()!.baselineFilter).toBe("service_name = 'a'");
      expect(wrapper.vm.originalTimeRangeBeforeSelection).toEqual({
        startTime: 1_000_000,
        endTime: 2_000_000,
      });
      expect(wrapper.emitted("editor-filter-set")![1][0]).toBe(
        "(service_name = 'a') and duration >= '200ms' and duration < '500ms'",
      );
    });

    it("re-snapshots the baseline and range when the editor was edited after the first box", async () => {
      mountApplying({ startTime: T, endTime: T + 40 * S });
      mockSearchObj.data.editorValue = "service_name = 'a'";
      await wrapper.vm.onHeatmapFilter(selection());
      const edited = `${wrapper.emitted("editor-filter-set")![0][0]} and span_kind = 'Server'`;
      mockSearchObj.data.editorValue = edited;
      // The edit was searched, which reloads the charts over the box's range.
      await wrapper.vm.loadDashboard();

      await wrapper.vm.onHeatmapFilter(
        selection({ timeStartUs: T + 10 * S, timeEndUs: T + 20 * S, durationLoUs: 200_000 }),
      );

      expect(durationEntry()!.baselineFilter).toBe(edited);
      expect(wrapper.vm.originalTimeRangeBeforeSelection).toEqual({
        startTime: T,
        endTime: T + 40 * S,
      });
      expect(wrapper.emitted("editor-filter-set")![1][0]).toBe(
        `(${edited}) and duration >= '200ms' and duration < '500ms'`,
      );
    });

    const brush = (title: "Rate" | "Errors", start = 1_000, end = 2_000) =>
      wrapper.vm.onDataZoom({ start, end, data: { id: PANEL_IDS[title], title } });
    const entryOf = (title: string) =>
      [...mockMetricsRangeFilters.values()].find((f: any) => f.panelTitle === title);

    it.each(["Errors", "Rate"] as const)(
      "keeps the page as it is on a %s brush: no stored selection, no editor write, no picker move",
      async (title) => {
        mockSearchObj.data.editorValue = "service_name = 'a'";
        await brush(title);
        await flushPromises();
        expect(entryOf(title)).toBeUndefined();
        expect(wrapper.emitted("editor-filter-set")).toBeUndefined();
        expect(wrapper.emitted("time-range-selected")).toBeUndefined();
      },
    );

    it("reads a brush's wall-clock values as instants in the app zone", async () => {
      const pinnedTz = process.env.TZ;
      process.env.TZ = "UTC";
      try {
        mockStore.state.timezone = "Asia/Kolkata";
        await brush("Rate", T / 1000, T / 1000 + 40_000);
        await flushPromises();
        expect(wrapper.findComponent({ name: "TracesDrillDown" }).props("state").selection).toEqual(
          {
            start: T - 5.5 * 3600 * S,
            end: T + 40 * S - 5.5 * 3600 * S,
          },
        );
      } finally {
        process.env.TZ = pinnedTz;
      }
    });

    it("leaves an applied box in place when a brush opens Drill down over it", async () => {
      mountApplying({ startTime: T, endTime: T + 40 * S });
      mockSearchObj.data.editorValue = "service_name = 'a'";
      await wrapper.vm.onHeatmapFilter(selection());
      const boxed = wrapper.emitted("editor-filter-set")![0][0] as string;
      mockSearchObj.data.editorValue = boxed;
      await wrapper.vm.loadDashboard();

      await brush("Rate", T / 1000, T / 1000 + 10_000);
      await flushPromises();

      expect(durationEntry()).toBeDefined();
      const page = wrapper.findComponent({ name: "TracesDrillDown" });
      expect(page.props("range")).toEqual({ start: T, end: T + 40 * S });
      expect(page.props("baseFilter")).toBe(boxed);
    });
  });

  describe("openDrillDown", () => {
    const S = 1_000_000;
    const T = Date.UTC(2026, 9, 6, 10, 2, 0) * 1000;
    const R = { startTime: 1_000_000, endTime: 2_000_000 };
    const raw = "(service_name = 'a' or duration >= '1ms') and span_kind = 'Server'";
    const decoded = "(service_name = 'a' or duration >= 1000) and span_kind='2'";
    const stub = () => wrapper.findComponent({ name: "TracesDrillDown" });

    // Stands in for the picker, which applies the emitted range a tick after the emit.
    const mountApplying = (applied: { startTime: number; endTime: number }) => {
      wrapper.unmount();
      wrapper = mountComponent({
        onTimeRangeSelected: () =>
          queueMicrotask(() => {
            mockSearchObj.data.datetime = applied;
          }),
      });
    };
    const box = () =>
      wrapper.vm.onHeatmapFilter({
        timeStartUs: T,
        timeEndUs: T + 40 * S,
        durationLoUs: 100_000,
        durationHiUs: 500_000,
      });
    const brush = (title: "Rate" | "Errors") =>
      wrapper.vm.onDataZoom({ start: 1_000, end: 2_000, data: { id: PANEL_IDS[title], title } });
    const showSelection = () => {
      mockSearchObj.data.editorValue = wrapper.emitted("editor-filter-set")!.at(-1)![0] as string;
    };
    // The search the applied selection triggers reloads the charts with its text.
    const runSelection = async () => {
      showSelection();
      await wrapper.vm.loadDashboard();
      await flushPromises();
    };
    const open = async () => {
      wrapper.vm.openDrillDown();
      await flushPromises();
    };
    const act = async (action: Record<string, unknown>, fields: unknown[] = []) => {
      stub().vm.$emit("action", action, fields);
      for (let i = 0; i < 3; i++) await flushPromises();
    };

    beforeEach(() => {
      vi.mocked(parseDurationWhereClause).mockImplementation((f: string) =>
        f.replace("'1ms'", "1000"),
      );
      mockSearchObj.data.editorValue = raw;
      mountApplying({ startTime: T, endTime: T + 40 * S });
    });

    afterEach(() => {
      vi.mocked(parseDurationWhereClause).mockImplementation((f: string) => f);
    });

    it("passes a current box as a window with its duration band, over the pre-box range and filter", async () => {
      await box();
      await runSelection();
      await open();
      expect(stub().props("state")).toMatchObject({
        selection: { start: T, end: T + 40 * S },
        duration: { lo: 100_000, hi: 500_000 },
        preset: null,
        baselineMode: "rest",
      });
      expect(stub().props("range")).toEqual({ start: R.startTime, end: R.endTime });
      expect(stub().props("baseFilter")).toBe(decoded);
      expect(stub().props("streamName")).toBe("default");
    });

    it("passes an empty filter for a box drawn from an empty editor", async () => {
      mockSearchObj.data.editorValue = "";
      await box();
      await runSelection();
      await open();
      expect(stub().props("baseFilter")).toBe("");
    });

    it("passes no selection without an entry, over the charts' range and filter", async () => {
      await open();
      expect(stub().exists()).toBe(true);
      expect(stub().props("state").selection).toBeNull();
      expect(stub().props("range")).toEqual({ start: R.startTime, end: R.endTime });
      expect(stub().props("baseFilter")).toBe(decoded);
    });

    it("analyses the filter the charts ran, not a staged edit", async () => {
      mockSearchObj.data.editorValue = "service_name = 'staged'";
      await open();
      expect(stub().props("baseFilter")).toBe(decoded);
    });

    it("keeps the selection the charts ran when a staged edit follows it", async () => {
      await box();
      await runSelection();
      mockSearchObj.data.editorValue = `${mockSearchObj.data.editorValue} and http_method = 'GET'`;
      await open();
      expect(stub().props("state").selection).toEqual({ start: T, end: T + 40 * S });
    });

    it("opens on an applied selection the charts have not run yet", async () => {
      await box();
      showSelection();
      await open();
      expect(stub().props("state").selection).toEqual({ start: T, end: T + 40 * S });
    });

    it("passes no selection when an edit follows an applied selection the charts never ran", async () => {
      await box();
      showSelection();
      mockSearchObj.data.editorValue = `${mockSearchObj.data.editorValue} and http_method = 'GET'`;
      await open();
      expect(stub().props("state").selection).toBeNull();
    });

    it("teleports the page into the traces drill-down target", async () => {
      await open();
      expect(stub().exists()).toBe(true);
      expect(wrapper.find("teleport-stub").attributes("to")).toBe("#traces-drill-down-page");
    });

    it("composes an Include onto the current editor text, so a staged edit is kept", async () => {
      await open();
      mockSearchObj.data.editorValue = "service_name = 'staged'";
      await act({ type: "include", field: "a", raw: "1" });
      expect(wrapper.emitted("editor-filter-run")).toEqual([
        ["(service_name = 'staged') and a = '1'"],
      ]);
      expect(wrapper.emitted("time-range-selected")).toBeUndefined();
    });

    it("keeps the page open after an Include, until Run re-analyses it", async () => {
      await open();
      const runKey = stub().props("runKey");
      await act({ type: "exclude", field: "a", raw: null });
      expect(wrapper.emitted("editor-filter-run")).toEqual([[`(${raw}) and a is not null`]]);
      expect(stub().exists()).toBe(true);
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(stub().props("runKey")).toBe(runKey + 1);
    });

    it("stays shown while a search runs, and leaving the tab hides it", async () => {
      await open();
      expect(wrapper.emitted("drill-down-active")!.at(-1)).toEqual([true]);
      mockSearchObj.loading = true;
      await flushPromises();
      expect(stub().exists()).toBe(true);
      wrapper.vm.closeDrillDown();
      await flushPromises();
      expect(stub().exists()).toBe(false);
      expect(wrapper.emitted("drill-down-active")!.at(-1)).toEqual([false]);
      expect(wrapper.emitted("drill-down-analyzing")!.at(-1)).toEqual([false]);
    });

    it("comes back to the same analysis after another tab, without a new run", async () => {
      await box();
      await runSelection();
      await open();
      stub().vm.$emit("update:state", {
        ...stub().props("state"),
        preset: "errors",
        baselineMode: "before",
        pinned: ["service_name"],
      });
      await flushPromises();
      const runKey = stub().props("runKey");
      const state = stub().props("state");

      wrapper.vm.closeDrillDown();
      await flushPromises();
      await open();

      expect(stub().props("state")).toEqual(state);
      expect(stub().props("runKey")).toBe(runKey);
    });

    it("re-analyses a search that ran while the tab was away when it comes back", async () => {
      await open();
      const runKey = stub().props("runKey");
      wrapper.vm.closeDrillDown();
      await wrapper.vm.loadDashboard();
      await open();
      expect(stub().props("runKey")).toBe(runKey + 1);
    });

    it("re-analyses a Spans search once, when its rows land, not on the previous rows", async () => {
      const data = mockSearchObj.data as typeof mockSearchObj.data & {
        queryResults?: { hits: Record<string, unknown>[] };
      };
      mockSearchObj.meta.searchMode = "spans";
      data.queryResults = { hits: [{ span_id: "old" }] };
      try {
        await open();
        const runKey = stub().props("runKey");

        mockSearchObj.loading = true;
        data.queryResults = { hits: [] };
        await wrapper.vm.loadDashboard();
        await flushPromises();
        expect(stub().props("runKey")).toBe(runKey);
        expect(stub().props("samples")).toEqual([{ span_id: "old" }]);

        data.queryResults = { hits: [{ span_id: "new" }] };
        mockSearchObj.loading = false;
        await flushPromises();
        expect(stub().props("runKey")).toBe(runKey + 1);
        expect(stub().props("samples")).toEqual([{ span_id: "new" }]);
      } finally {
        mockSearchObj.loading = false;
        mockSearchObj.meta.searchMode = "traces";
        delete data.queryResults;
      }
    });

    it("re-analyses a Spans search that answers within the same tick", async () => {
      mockSearchObj.meta.searchMode = "spans";
      try {
        await open();
        const runKey = stub().props("runKey");
        mockSearchObj.loading = true;
        const load = wrapper.vm.loadDashboard();
        mockSearchObj.loading = false;
        await load;
        await flushPromises();
        expect(stub().props("runKey")).toBe(runKey + 1);
      } finally {
        mockSearchObj.meta.searchMode = "traces";
      }
    });

    it.each(["Rate", "Errors"] as const)(
      "opens the tab on a %s brush's window, compared with the rest of the page range",
      async (title) => {
        await brush(title);
        await flushPromises();
        expect(wrapper.emitted("drill-down-active")!.at(-1)).toEqual([true]);
        expect(stub().props("state")).toMatchObject({
          selection: { start: 1_000_000, end: 2_000_000 },
          duration: null,
          baselineMode: "rest",
        });
        expect(stub().props("range")).toEqual({ start: R.startTime, end: R.endTime });
        expect(wrapper.emitted("time-range-selected")).toBeUndefined();
      },
    );

    it("restores the pre-selection range, clears the selection and runs the composed filter after the picker applies", async () => {
      const applied = [{ startTime: T, endTime: T + 40 * S }, R];
      let datetimeAtRun: unknown = null;
      wrapper.unmount();
      wrapper = mountComponent({
        onTimeRangeSelected: () => {
          const next = applied.shift()!;
          // The picker applies the range in a watcher before the tick resolves.
          queueMicrotask(() => {
            mockSearchObj.data.datetime = next;
          });
        },
        onEditorFilterRun: () => {
          datetimeAtRun = { ...mockSearchObj.data.datetime };
        },
      });
      await box();
      await runSelection();
      await open();

      await act({ type: "include", field: "http_method", raw: "GET" });

      expect(wrapper.emitted("time-range-selected")!.at(-1)![0]).toEqual({
        start: instantToPickerMs(Math.floor(R.startTime / S) * 1000, "UTC"),
        end: instantToPickerMs(Math.ceil(R.endTime / S) * 1000, "UTC"),
      });
      expect(mockMetricsRangeFilters.size).toBe(0);
      expect(wrapper.vm.originalTimeRangeBeforeSelection).toBeNull();
      expect(wrapper.emitted("editor-filter-run")).toEqual([[`(${raw}) and http_method = 'GET'`]]);
      expect(datetimeAtRun).toEqual(R);
    });

    it("prints a numeric bound as the field's type reads it", async () => {
      await open();
      await act({ type: "greaterThan", field: "duration", value: 742_000.4 }, [
        { name: "duration", type: "Int64" },
      ]);
      expect(wrapper.emitted("editor-filter-run")).toEqual([[`(${raw}) and duration > 742000`]]);
    });

    it("shows the box's spans: its window in the picker and its band and value in the editor", async () => {
      await box();
      await runSelection();
      await open();
      await act({ type: "showLogs", field: "a", raw: "1" });
      expect(stub().exists()).toBe(false);
      expect(wrapper.emitted("time-range-selected")!.at(-1)![0]).toEqual({
        start: instantToPickerMs(T / 1000, "UTC"),
        end: instantToPickerMs((T + 40 * S) / 1000, "UTC"),
      });
      expect(wrapper.emitted("show-spans")).toEqual([
        [`(${raw}) and duration >= '100ms' and duration < '500ms' and a = '1'`],
      ]);
    });

    it("shows an errors preset's spans with the predicate it compared", async () => {
      await open();
      stub().vm.$emit("update:state", { ...stub().props("state"), preset: "errors" });
      stub().vm.$emit("sides", {
        mode: "errors",
        common: "",
        selection: "span_status = 'ERROR'",
        baseline: "",
      });
      await flushPromises();
      await act({ type: "showLogs" });
      expect(wrapper.emitted("show-spans")).toEqual([[`(${raw}) and (span_status = 'ERROR')`]]);
    });

    it("keeps a slow preset's slice for Show spans while a refresh re-analyses", async () => {
      await open();
      stub().vm.$emit("update:state", { ...stub().props("state"), preset: "slow" });
      stub().vm.$emit("sides", {
        mode: "slow",
        common: "",
        selection: "duration > 900",
        baseline: "",
      });
      await flushPromises();
      await wrapper.vm.loadDashboard();
      await flushPromises();
      await act({ type: "showLogs" });
      expect(wrapper.emitted("show-spans")!.at(-1)![0]).toContain("(duration > 900)");
    });

    it("drops a preset's slice once another preset is picked", async () => {
      await open();
      stub().vm.$emit("update:state", { ...stub().props("state"), preset: "slow" });
      stub().vm.$emit("sides", {
        mode: "slow",
        common: "",
        selection: "duration > 900",
        baseline: "",
      });
      stub().vm.$emit("update:state", { ...stub().props("state"), preset: "recent" });
      stub().vm.$emit("update:state", { ...stub().props("state"), preset: "slow" });
      await flushPromises();
      await act({ type: "showLogs" });
      expect(wrapper.emitted("show-spans")!.at(-1)![0]).not.toContain("duration > 900");
    });

    it("hands Group by to the page and closes", async () => {
      await open();
      await act({ type: "groupBy", field: "service_name" });
      expect(wrapper.emitted("group-by")).toEqual([["service_name"]]);
      expect(stub().exists()).toBe(false);
    });

    it("writes its view state into the URL and drops it on close", async () => {
      await box();
      await runSelection();
      await open();
      stub().vm.$emit("update:state", {
        ...stub().props("state"),
        baselineMode: "before",
        pinned: ["http method"],
      });
      await flushPromises();
      expect(mockRoute.value.query).toMatchObject({
        drilldown: "true",
        drilldown_sel: `${T}-${T + 40 * S}`,
        drilldown_dur: "100000-500000",
        drilldown_baseline: "before",
        drilldown_dims: "http%20method",
      });
      wrapper.vm.closeDrillDown();
      await flushPromises();
      expect(mockRoute.value.query.drilldown).toBeUndefined();
    });

    it("reopens from a link with its view state", async () => {
      wrapper.unmount();
      mockRoute.value = {
        name: "traces",
        query: { drilldown: "true", drilldown_preset: "slow", drilldown_baseline: "before" },
      };
      wrapper = mountComponent();
      await flushPromises();
      expect(stub().props("state")).toMatchObject({ preset: "slow", baselineMode: "before" });
    });

    it("cuts a kept window to the range a new search runs over, and drops it once outside", async () => {
      await brush("Rate");
      await flushPromises();
      expect(stub().props("state").selection).toEqual({ start: 1_000_000, end: 2_000_000 });

      mockSearchObj.data.datetime = { startTime: 1_500_000, endTime: 3_000_000 };
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(stub().props("range")).toEqual({ start: 1_500_000, end: 3_000_000 });
      expect(stub().props("state").selection).toEqual({ start: 1_500_000, end: 2_000_000 });
      expect(mockRoute.value.query.drilldown_sel).toBe("1500000-2000000");

      mockSearchObj.data.datetime = { startTime: 3_000_000, endTime: 4_000_000 };
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(stub().props("state").selection).toBeNull();
      expect(mockRoute.value.query.drilldown_sel).toBeUndefined();
    });

    it.each([
      [
        "cuts a linked window to the page range",
        "1500000-2500000",
        { start: 1_500_000, end: 2_000_000 },
        { lo: 100_000, hi: 500_000 },
      ],
      ["drops a linked window outside the page range", "3000000-4000000", null, null],
    ])("%s on mount", async (_title, sel, selection, duration) => {
      wrapper.unmount();
      mockRoute.value = {
        name: "traces",
        query: { drilldown: "true", drilldown_sel: sel, drilldown_dur: "100000-500000" },
      };
      wrapper = mountComponent();
      await flushPromises();
      expect(stub().props("state")).toMatchObject({ selection, duration });
      expect(mockRoute.value.query.drilldown_sel).toBe(
        selection ? `${selection.start}-${selection.end}` : undefined,
      );
    });

    it("forwards the analysis state and the stream pick", async () => {
      await open();
      stub().vm.$emit("update:analyzing", true);
      stub().vm.$emit("stream-change", "other");
      expect(wrapper.emitted("drill-down-analyzing")!.at(-1)).toEqual([true]);
      expect(wrapper.emitted("request:stream-change")).toEqual([["other"]]);
    });

    it("cancels the open analysis", async () => {
      await open();
      wrapper.vm.cancelDrillDown();
      expect(drillDownCancel).toHaveBeenCalledTimes(1);
      expect(wrapper.emitted("drill-down-analyzing")!.at(-1)).toEqual([false]);
    });
  });

  describe("heatmap popover", () => {
    const S = 1_000_000;
    const T = Date.UTC(2026, 9, 6, 10, 2, 0) * 1000;
    const R = { startTime: 1_000_000, endTime: 2_000_000 };
    const raw = "service_name = 'a'";
    const BOX = {
      timeStartUs: T,
      timeEndUs: T + 40 * S,
      durationLoUs: 100_000,
      durationHiUs: 500_000,
    };
    const heatmap = () => wrapper.findComponent({ name: "TracesLatencyHeatmap" });
    const panel = () => wrapper.findComponent({ name: "TracesDrillDown" });
    const include = async () => {
      panel().vm.$emit("action", { type: "include", field: "a", raw: "1" }, []);
      for (let i = 0; i < 3; i++) await flushPromises();
    };
    const draw = async () => {
      heatmap().vm.$emit("select", BOX);
      await flushPromises();
    };
    const filter = async () => {
      heatmap().vm.$emit("filter");
      for (let i = 0; i < 3; i++) await flushPromises();
      mockSearchObj.data.editorValue = wrapper.emitted("editor-filter-set")!.at(-1)![0] as string;
    };

    beforeEach(() => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = raw;
      wrapper = mountComponent({
        onTimeRangeSelected: () =>
          queueMicrotask(() => {
            mockSearchObj.data.datetime = { startTime: T, endTime: T + 40 * S };
          }),
      });
    });

    it("keeps a drawn box as the heatmap's selection without applying it", async () => {
      await flushPromises();
      await draw();
      expect(heatmap().props("selection")).toEqual(BOX);
      expect(wrapper.emitted("time-range-selected")).toBeUndefined();
      expect(wrapper.emitted("editor-filter-set")).toBeUndefined();
      expect(mockMetricsRangeFilters.size).toBe(0);
    });

    it("applies the drawn box on Filter to selection, and keeps it drawn", async () => {
      await flushPromises();
      await draw();
      await filter();
      expect(wrapper.emitted("editor-filter-set")!.at(-1)).toEqual([
        `(${raw}) and duration >= '100ms' and duration < '500ms'`,
      ]);
      expect(mockMetricsRangeFilters.size).toBe(1);
      expect(heatmap().props("selection")).toEqual(BOX);
    });

    it("opens Drill down on the drawn box without applying it", async () => {
      await flushPromises();
      await draw();
      heatmap().vm.$emit("drill-down");
      await flushPromises();
      expect(panel().props("state")).toMatchObject({
        selection: { start: T, end: T + 40 * S },
        duration: { lo: 100_000, hi: 500_000 },
      });
      expect(panel().props("range")).toEqual({ start: R.startTime, end: R.endTime });
      expect(panel().props("baseFilter")).toBe(raw);
      expect(wrapper.emitted("editor-filter-set")).toBeUndefined();
    });

    it("drills down on an applied box with its pre-box filter, not the band", async () => {
      await flushPromises();
      await draw();
      await filter();
      heatmap().vm.$emit("drill-down");
      await flushPromises();
      expect(panel().props("state").duration).toEqual({ lo: 100_000, hi: 500_000 });
      expect(panel().props("baseFilter")).toBe(raw);
    });

    it("erases an unapplied box on Clear selection and changes nothing else", async () => {
      await flushPromises();
      await draw();
      heatmap().vm.$emit("clear");
      await flushPromises();
      expect(heatmap().props("selection")).toBeNull();
      expect(wrapper.emitted("time-range-selected")).toBeUndefined();
      expect(wrapper.emitted("editor-filter-set")).toBeUndefined();
    });

    it("undoes an applied box on Clear selection: the range, the editor text and the stored filter", async () => {
      await flushPromises();
      await draw();
      await filter();
      heatmap().vm.$emit("clear");
      await flushPromises();
      expect(heatmap().props("selection")).toBeNull();
      expect(mockMetricsRangeFilters.size).toBe(0);
      expect(wrapper.vm.originalTimeRangeBeforeSelection).toBeNull();
      expect(wrapper.emitted("editor-filter-set")!.at(-1)).toEqual([raw]);
      expect(wrapper.emitted("time-range-selected")!.at(-1)![0]).toEqual({
        start: instantToPickerMs(Math.floor(R.startTime / S) * 1000, "UTC"),
        end: instantToPickerMs(Math.ceil(R.endTime / S) * 1000, "UTC"),
      });
    });

    it("drills down on a drawn box with the filter the charts ran, not a staged edit", async () => {
      await flushPromises();
      mockSearchObj.data.editorValue = "service_name = 'staged'";
      await draw();
      heatmap().vm.$emit("drill-down");
      await flushPromises();
      expect(panel().props("state").duration).toEqual({ lo: 100_000, hi: 500_000 });
      expect(panel().props("baseFilter")).toBe(raw);
    });

    it("filters a new box's Drill down over an applied box on the range the panel compared", async () => {
      await flushPromises();
      await draw();
      await filter();
      const applied = mockSearchObj.data.editorValue;
      await wrapper.vm.loadDashboard();
      await flushPromises();
      heatmap().vm.$emit("select", { ...BOX, durationLoUs: 200_000, durationHiUs: 300_000 });
      await flushPromises();
      heatmap().vm.$emit("drill-down");
      await flushPromises();
      expect(panel().props("range")).toEqual({ start: T, end: T + 40 * S });
      expect(panel().props("baseFilter")).toBe(applied);
      const moves = wrapper.emitted("time-range-selected")!.length;
      await include();
      // The page already shows the range the panel compared, so the picker stays.
      expect(wrapper.emitted("time-range-selected")).toHaveLength(moves);
      expect(mockMetricsRangeFilters.size).toBe(0);
      expect(wrapper.emitted("editor-filter-run")).toEqual([[`(${applied}) and a = '1'`]]);
    });

    it("opens the Drill down tab on a drawn box once, so a later visit keeps its analysis", async () => {
      await flushPromises();
      await draw();
      wrapper.vm.openDrillDown();
      await flushPromises();
      expect(panel().props("state")).toMatchObject({
        selection: { start: T, end: T + 40 * S },
        duration: { lo: 100_000, hi: 500_000 },
      });
      expect(heatmap().props("selection")).toBeNull();
      panel().vm.$emit("update:state", { ...panel().props("state"), baselineMode: "outside" });
      wrapper.vm.closeDrillDown();
      await flushPromises();
      wrapper.vm.openDrillDown();
      await flushPromises();
      expect(panel().props("state")).toMatchObject({
        selection: { start: T, end: T + 40 * S },
        baselineMode: "outside",
      });
    });

    it("keeps the compared window through Include by pinning a relative range to the one analysed", async () => {
      mockSearchObj.data.datetime = { ...R, type: "relative" };
      await flushPromises();
      await draw();
      heatmap().vm.$emit("drill-down");
      await flushPromises();
      await include();
      expect(wrapper.emitted("time-range-selected")).toHaveLength(1);
      expect(panel().props("state")).toMatchObject({
        selection: { start: T, end: T + 40 * S },
        duration: { lo: 100_000, hi: 500_000 },
      });
      expect(wrapper.emitted("editor-filter-run")).toEqual([[`(${raw}) and a = '1'`]]);
    });

    it("hides the charts' pointer tooltip when Drill down covers them", async () => {
      await flushPromises();
      const chart = document.createElement("div");
      chart.setAttribute("_echarts_instance_", "ec_1");
      const zr = document.createElement("div");
      chart.appendChild(zr);
      wrapper.element.appendChild(chart);
      const left: EventTarget[] = [];
      zr.addEventListener("mouseout", (event) => left.push((event as MouseEvent).relatedTarget!));
      await draw();
      heatmap().vm.$emit("drill-down");
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve));
      expect(left).toEqual([document.body]);
    });

    it("erases the box when a Drill down term is applied", async () => {
      await flushPromises();
      await draw();
      heatmap().vm.$emit("drill-down");
      await flushPromises();
      await include();
      expect(heatmap().props("selection")).toBeNull();
      expect(wrapper.emitted("editor-filter-run")).toEqual([[`(${raw}) and a = '1'`]]);
    });

    it("hands the heatmap the AI gate", async () => {
      expect(heatmap().props("aiEnabled")).toBe(false);
      await wrapper.setProps({ aiEnabled: true });
      expect(heatmap().props("aiEnabled")).toBe(true);
    });

    it("asks AI about the box with the filter the charts ran, not an unrun edit", async () => {
      await flushPromises();
      await draw();
      mockSearchObj.data.editorValue = "unrun = 1";
      heatmap().vm.$emit("ask-ai", {
        selection: BOX,
        count: 40,
        band: "100ms–500ms",
        window: "10:02:00–10:02:40",
      });
      await flushPromises();
      const from = new Date(T / 1000).toISOString();
      const to = new Date((T + 40 * S) / 1000).toISOString();
      expect(wrapper.emitted("send-to-ai-chat")).toEqual([
        [
          {
            query: `I selected a box on the traces latency heatmap. Spans in the box: 40. Duration: 100ms–500ms. Time: ${from} to ${to} (shown as 10:02:00–10:02:40). I am searching traces. Stream: default. The filter expression is: ${raw}. This is a WHERE-clause filter — not a full SQL query. What do these spans have in common, and what explains their duration?`,
            chipName: "Heatmap selection · 40 spans",
            newChat: true,
            autoSend: false,
            context: {
              currentPage: "traces",
              selectedStreams: ["default"],
              streamType: "traces",
              currentQuery: raw,
              searchMode: "traces",
              timeRange: { type: "absolute", startTime: T, endTime: T + 40 * S },
              durationRange: { startUs: 100_000, endUs: 500_000 },
              organization_identifier: "test-org",
            },
          },
        ],
      ]);
      expect(wrapper.emitted("editor-filter-set")).toBeUndefined();
    });

    it("names the charted stream and mode when they changed after the charts loaded", async () => {
      await flushPromises();
      await draw();
      mockSearchObj.data.stream.selectedStream.value = "other_stream";
      mockSearchObj.meta.searchMode = "spans";
      heatmap().vm.$emit("ask-ai", {
        selection: BOX,
        count: 40,
        band: "100ms–500ms",
        window: "10:02:00–10:02:40",
      });
      await flushPromises();
      const payload: any = wrapper.emitted("send-to-ai-chat")![0][0];
      expect(payload.query).toContain("I am searching traces. Stream: default.");
      expect(payload.context.selectedStreams).toEqual(["default"]);
      expect(payload.context.searchMode).toBe("traces");
    });
  });

  // -------------------------------------------------------------------------
  // Exposed API
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // getBaseFilters — detail tests
  // -------------------------------------------------------------------------
  describe("getBaseFilters", () => {
    it("should return an empty array when no filters are active", () => {
      const filters = wrapper.vm.getBaseFilters();
      expect(filters).toEqual([]);
    });

    it("should include a duration range filter expression when a Duration range filter is set", () => {
      mockMetricsRangeFilters.set("panel-3", {
        panelTitle: "Duration",
        start: 100,
        end: 500,
        timeStart: null,
        timeEnd: null,
      });
      const filters = wrapper.vm.getBaseFilters();
      expect(filters).toHaveLength(1);
      expect(filters[0]).toBe("duration >= 100 and duration < 500");
    });

    it("should write only the upper bound for an end-only Duration range", () => {
      mockMetricsRangeFilters.set("panel-3", {
        panelTitle: "Duration",
        start: null,
        end: 1000,
        timeStart: null,
        timeEnd: null,
      });
      expect(wrapper.vm.getBaseFilters()).toEqual(["duration < 1000"]);
    });

    it("should write only the lower bound for a start-only Duration range", () => {
      mockMetricsRangeFilters.set("panel-3", {
        panelTitle: "Duration",
        start: 1000,
        end: null,
        timeStart: null,
        timeEnd: null,
      });
      expect(wrapper.vm.getBaseFilters()).toEqual(["duration >= 1000"]);
    });

    it("should add nothing for a Duration range with both bounds null", () => {
      mockMetricsRangeFilters.set("panel-3", {
        panelTitle: "Duration",
        start: null,
        end: null,
        timeStart: 1,
        timeEnd: 2,
      });
      expect(wrapper.vm.getBaseFilters()).toEqual([]);
    });

    it("should include the filter prop string when filter is a non-empty string", () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "http_method = 'GET'";
      wrapper = mountComponent();
      const filters = wrapper.vm.getBaseFilters();
      expect(filters).toContain("http_method = 'GET'");
    });

    it("should not include a filter entry when filter prop is only whitespace", () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "   ";
      wrapper = mountComponent();
      const filters = wrapper.vm.getBaseFilters();
      expect(filters).toEqual([]);
    });

    it("should convert span_kind='Server' label to numeric key '2' in the base filter", () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "span_kind='Server'";
      wrapper = mountComponent();
      const filters = wrapper.vm.getBaseFilters();
      expect(filters).toContain("span_kind='2'");
      expect(filters.join(" ")).not.toContain("span_kind='Server'");
    });

    it("should convert span_kind label case-insensitively in the base filter", () => {
      wrapper.unmount();
      mockSearchObj.data.editorValue = "span_kind='SERVER'";
      wrapper = mountComponent();
      const filters = wrapper.vm.getBaseFilters();
      expect(filters).toContain("span_kind='2'");
    });

    it("should convert span_kind label when combined with a duration range filter", () => {
      mockMetricsRangeFilters.set("panel-dur", {
        panelTitle: "Duration",
        start: 100,
        end: 500,
        timeStart: null,
        timeEnd: null,
      });
      wrapper.unmount();
      mockSearchObj.data.editorValue = "span_kind='Internal'";
      wrapper = mountComponent();
      const filters = wrapper.vm.getBaseFilters();
      expect(filters).toContain("duration >= 100 and duration < 500");
      expect(filters).toContain("span_kind='1'");
      expect(filters.join(" ")).not.toContain("span_kind='Internal'");
    });
  });

  // -------------------------------------------------------------------------
  // onMounted ordering — loadDashboard fires before sqlParser resolves
  //
  // The fix reordered onMounted so that loadDashboard() is called (and
  // completes synchronously up to its first await-free path) before
  // `await loadSqlParser()` suspends execution. These tests verify that
  // dashboardData is populated while loadSqlParser is still pending, which
  // is what prevents the child GridStack from collapsing to 17px.
  // -------------------------------------------------------------------------
  describe("onMounted ordering", () => {
    // For each test in this group we install a deferred sqlParser so we can
    // inspect component state while the promise is still unresolved.
    let resolveParser!: (value: unknown) => void;
    let parserPromise!: Promise<unknown>;

    beforeEach(() => {
      // Build a fresh deferred promise per test — never shared across tests.
      parserPromise = new Promise((resolve) => {
        resolveParser = resolve;
      });

      vi.mocked(useParser).mockReturnValue({
        sqlParser: vi.fn().mockReturnValue(parserPromise),
      });
    });

    it("should have non-null dashboardData before loadSqlParser resolves", async () => {
      // Mount with a pending parser — onMounted fires but sqlParser never
      // resolves until we call resolveParser() below.
      const localWrapper = mountComponent();

      // Drain the microtask queue up to the point where loadDashboard() has
      // completed but the await loadSqlParser() suspension is still pending.
      // Because loadDashboard() is synchronous (no internal await on this
      // code path), a single nextTick is sufficient.
      await localWrapper.vm.$nextTick();

      // dashboardData must already be populated — the child RenderDashboardCharts
      // receives a real object, not null, so GridStack initialises correctly.
      expect(localWrapper.vm.dashboardData).not.toBeNull();

      // Clean up: resolve the parser so the component finishes mounting
      // without an unhandled rejection.
      resolveParser({});
      await localWrapper.vm.$nextTick();
      localWrapper.unmount();
    });
  });

  // -------------------------------------------------------------------------
  // Chart actions
  // -------------------------------------------------------------------------
  describe("chart actions", () => {
    const charts = () => wrapper.findComponent({ name: "RenderDashboardCharts" });
    const heatmap = () => wrapper.findComponent({ name: "TracesLatencyHeatmap" });
    const dialog = () => wrapper.findComponent({ name: "AddToDashboard" });

    beforeEach(async () => {
      mockSearchObj.data.datetime = { startTime: THIRTY_MIN_START, endTime: THIRTY_MIN_END };
      mockSearchObj.data.editorValue = "service_name = 'checkout'";
      await wrapper.vm.loadDashboard();
      await flushPromises();
    });

    it("turns on the chart ⋮ for the RED panels", () => {
      expect(charts().props("exploreActions")).toBe(true);
      expect(charts().props("viewOnly")).toBe(true);
    });

    it("alerts on rate from Rate and on errors from Errors", async () => {
      charts().vm.$emit("exploreCreateAlert", getPanel(wrapper, "Rate"));
      charts().vm.$emit("exploreCreateAlert", getPanel(wrapper, "Errors"));
      await flushPromises();
      expect(createAlertMock.mock.calls).toEqual([["rate"], ["errors"]]);
    });

    it("shows the Rate and Errors titles in the user's language, and still acts on them", async () => {
      i18n.global.setLocaleMessage("de", {
        traces: { redCharts: { rate: "Durchsatz", errors: "Fehler" } },
      });
      (i18n.global.locale as unknown as { value: string }).value = "de";
      try {
        await wrapper.vm.loadDashboard();
        await flushPromises();
        expect(getPanel(wrapper, "Durchsatz")?.id).toBe("Panel_ID8254010");
        expect(getPanel(wrapper, "Fehler")?.id).toBe("Panel_ID2185010");
        charts().vm.$emit("exploreCreateAlert", getPanel(wrapper, "Fehler"));
        await flushPromises();
        expect(createAlertMock.mock.calls).toEqual([["errors"]]);
        wrapper.vm.onDataZoom({ start: 1_000, end: 2_000, data: getPanel(wrapper, "Durchsatz") });
        await flushPromises();
        expect(wrapper.emitted("drill-down-active")!.at(-1)).toEqual([true]);
      } finally {
        (i18n.global.locale as unknown as { value: string }).value = "en-us";
      }
    });

    it("alerts on duration from the heatmap header", async () => {
      heatmap().vm.$emit("create-alert");
      await flushPromises();
      expect(createAlertMock).toHaveBeenCalledWith("duration");
    });

    it("adds the one chart it came from, with a filled title and the bucket the charts use", async () => {
      expect(dialog().exists()).toBe(false);
      charts().vm.$emit("exploreAddToDashboard", getPanel(wrapper, "Errors"));
      await flushPromises();
      const panel = dialog().props("dashboardPanelData").data;
      expect(dialog().props("defaultPanelTitle")).toBe("Errors · service_name = 'checkout'");
      expect(panel.queries[0].query).toContain("histogram(_timestamp, '15 second')");
      expect(panel.queries[0].query).toContain("span_status = 'ERROR'");
      expect(panel.queries[0].fields.stream_type).toBe("traces");
      expect(dialog().props("notice")).toBe(
        i18n.global.t("traces.redActions.bucketNoticeSingle.seconds", { count: 15 }),
      );
    });

    it("adds a p50/p95/p99 Duration panel from the heatmap header", async () => {
      heatmap().vm.$emit("add-to-dashboard");
      await flushPromises();
      const panel = dialog().props("dashboardPanelData").data;
      expect(panel.type).toBe("line");
      expect(panel.queries[0].query).toContain("approx_percentile_cont(duration, 0.99)");
      expect(dialog().props("defaultPanelTitle")).toBe("Duration · service_name = 'checkout'");
    });
  });

  // -------------------------------------------------------------------------
  // Edge cases
  // -------------------------------------------------------------------------
  describe("edge cases", () => {
    it("should not emit time-range-selected when onDataZoom receives null data", async () => {
      wrapper.vm.onDataZoom({
        start: 0,
        end: 0,
        start1: null,
        end1: null,
        data: null,
      });
      await flushPromises();
      expect(wrapper.emitted("time-range-selected")).toBeFalsy();
    });

    it("should produce a heatmap query with no WHERE clause in spans mode when no filters exist", async () => {
      mockSearchObj.meta.searchMode = "spans";
      await wrapper.vm.loadDashboard();
      await flushPromises();
      expect(getHeatmapSql(wrapper)).toContain("histogram(_timestamp, ");
      expect(getHeatmapSql(wrapper)).not.toMatch(/WHERE\b/);
    });
  });

  describe("SQL mode", () => {
    const START = Date.UTC(2026, 9, 6, 10, 0, 0) * 1000;
    const END = START + 5 * 60 * 1_000_000;
    const typed = `SELECT * FROM "default" WHERE service_name = 'a OR b' AND x IN (SELECT x FROM "default" WHERE y = 1) -- note
ORDER BY start_time DESC`;

    beforeEach(() => {
      mockTracesParser.value = realParser;
    });

    afterEach(() => {
      mockTracesParser.value = null;
    });

    const remountWith = async (sql: string) => {
      wrapper.unmount();
      stream.calls.length = 0;
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.meta.searchMode = "spans";
      mockSearchObj.data.datetime = { startTime: START, endTime: END };
      mockSearchObj.data.editorValue = sql;
      mockSearchObj.data.appliedEditorValue = sql;
      wrapper = mountComponent();
      await flushPromises();
    };

    const sentSql = (index = -1) => atob(stream.calls.at(index)!.payload.queryReq.query.sql);
    // Rate, Errors and Duration share one caption; the stubbed heatmap's prop is the readable copy.
    const captionInfo = (name: "rate" | "errors") =>
      wrapper.find(`[data-test="traces-red-caption-info-${name}"]`);
    const caption = () => {
      const lines: string[] =
        wrapper.findComponent({ name: "TracesLatencyHeatmap" }).props("caption") ?? [];
      const text = lines.join(" · ");
      const shown = captionInfo("rate").exists() && captionInfo("errors").exists();
      expect(shown).toBe(lines.length > 0);
      for (const p of wrapper.findAllComponents({ name: "TracesRedSqlPanel" })) {
        expect(p.props("caption")).toEqual(lines);
      }
      return { text: () => text, exists: () => lines.length > 0 };
    };
    const panel = (name: "rate" | "errors") =>
      wrapper.find(`[data-test="traces-red-sql-panel-${name}"]`);
    const panelHits = (name: "rate" | "errors") =>
      wrapper
        .findAllComponents({ name: "PanelSchemaRenderer" })
        .find((c: any) => c.props("panelSchema").title === (name === "rate" ? "Rate" : "Errors"))!
        .props("searchResponse").hits;
    const answer = async (hits: unknown[], index = -1) => {
      const call = stream.calls.at(index)!;
      call.handlers.data(call.payload, {
        type: "search_response_hits",
        content: { results: { hits } },
      });
      call.handlers.complete(call.payload, {});
      await flushPromises();
    };

    it("sends one combined query on the span set, with the WHERE once and bracketed", async () => {
      await remountWith(typed);
      expect(stream.calls).toHaveLength(1);
      const where = `(service_name = 'a OR b' AND x IN (SELECT x FROM "default" WHERE y = 1))`;
      expect(sentSql()).toContain(`FROM "default" WHERE ${where} GROUP BY time_bucket`);
      expect(sentSql().split(where)).toHaveLength(2);
      expect(sentSql()).toContain("count(*) FILTER (WHERE span_status = 'ERROR') AS errors");
      expect(sentSql()).not.toContain("ORDER BY start_time");
      expect(wrapper.vm.dashboardData).toBeNull();
      expect(getHeatmapSql(wrapper)).toContain(where);
    });

    it("buckets by modulo and sends size -999 while the span set keeps a subquery", async () => {
      await remountWith(typed);
      expect(sentSql()).toContain("_timestamp - (_timestamp % 10000000) AS time_bucket");
      expect(stream.calls[0].payload.queryReq.query.size).toBe(-999);
      expect(wrapper.vm.heatmapRequest).toMatchObject({ size: -999, intervalSec: 10 });
      expect(getHeatmapSql(wrapper)).toContain("_timestamp - (_timestamp % 10000000) AS x_axis");
    });

    it("keeps histogram() and size -1 for a span set with no subquery", async () => {
      await remountWith(`SELECT * FROM "default" WHERE a = 1`);
      expect(sentSql()).toContain("histogram(_timestamp, '10 second') AS time_bucket");
      expect(stream.calls[0].payload.queryReq.query.size).toBe(-1);
      expect(stream.calls[0].payload.pageType).toBe("traces");
    });

    it("keeps the typed FROM alias, so an aliased WHERE resolves", async () => {
      await remountWith(`SELECT * FROM "default" AS d WHERE d.duration > 1`);
      expect(sentSql()).toContain(`FROM "default" AS d WHERE (d.duration > 1)`);
      expect(getHeatmapSql(wrapper)).toContain(`FROM "default" AS d WHERE (d.duration > 1)`);
    });

    it.each([
      `SELECT service_name, count(*) AS n FROM "default" GROUP BY service_name`,
      `SELECT * FROM "default" WHERE a = 1 LIMIT 10`,
      `SELECT a FROM "default" WHERE a = 1 UNION SELECT a FROM "default" WHERE a = 2`,
      `SELECT * FROM "default" p JOIN "default" c ON p.trace_id = c.trace_id WHERE c.a = 1`,
    ])("keeps the strip and runs RED for %s", async (sql) => {
      await remountWith(sql);
      expect(stream.calls).toHaveLength(1);
      expect(panel("rate").exists()).toBe(true);
      expect(panel("errors").exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-latency-heatmap"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-red-frame"]').exists()).toBe(false);
    });

    it.each([
      [
        `SELECT service_name, count(*) AS n FROM "default" WHERE a = 1 GROUP BY service_name HAVING count(*) > 1`,
        "Charts: all 7 matched spans · GROUP BY, HAVING not applied · Scope: all spans (your SQL decides)",
      ],
      [
        `SELECT * FROM "default" WHERE a = 1 ORDER BY duration DESC LIMIT 10`,
        "Charts: all 7 matched spans · ORDER BY, LIMIT not applied · Scope: all spans (your SQL decides)",
      ],
      [
        `SELECT DISTINCT a FROM "default"`,
        "Charts: all 7 matched spans · DISTINCT not applied · Scope: all spans (your SQL decides)",
      ],
      [
        `SELECT * FROM "default" WHERE a = 1`,
        "Charts: all 7 matched spans · Scope: all spans (your SQL decides)",
      ],
      [
        `SELECT a FROM "default" WHERE a = 1 UNION ALL SELECT a FROM "default" WHERE a = 2`,
        "Charts: spans matching any of 2 branches (overlaps counted once) · 7 spans · Scope: all spans (your SQL decides)",
      ],
      [
        `SELECT * FROM "default" p JOIN "default" c ON p.trace_id = c.trace_id WHERE c.a = 1`,
        "Charts: left-side spans in traces where your join matched · 7 spans · Scope: all spans (your SQL decides)",
      ],
      [
        `WITH s AS (SELECT * FROM "default" WHERE duration > 1) SELECT * FROM s`,
        "Charts: spans from CTE s · 7 spans · Scope: all spans (your SQL decides)",
      ],
      [
        `SELECT * FROM (SELECT *, row_number() OVER (ORDER BY duration) AS rn FROM "default") WHERE rn < 3`,
        "Charts: spans from the inner query · 7 spans · window function, outer WHERE not applied · Scope: all spans (your SQL decides)",
      ],
    ])("captions %s", async (sql, text) => {
      await remountWith(sql);
      expect(caption().text()).toContain("Charts:");
      await answer([{ time_bucket: "2026-10-06T10:01:00", spans: 7, errors: 1 }]);
      expect(caption().text()).toBe(text);
    });

    it("says 0 spans matched and draws flat zeros on Rate and Errors for an empty result", async () => {
      await remountWith(`SELECT * FROM "default" WHERE a = 1`);
      await answer([]);
      expect(caption().text()).toBe(
        "Charts: 0 spans matched · Scope: all spans (your SQL decides)",
      );
      const rate = panelHits("rate");
      expect(rate).toHaveLength(30);
      expect(rate.every((h: any) => h.max_rate === 0)).toBe(true);
      expect(panelHits("errors").every((h: any) => h.error_rate === 0)).toBe(true);
    });

    it("zero-fills Rate and Errors to every bucket and keeps the counts it got", async () => {
      await remountWith(`SELECT * FROM "default" WHERE a = 1`);
      await answer([{ time_bucket: "2026-10-06T10:00:20", spans: 4, errors: 3 }]);
      const rate = panelHits("rate");
      expect(rate).toHaveLength(30);
      expect(rate[2]).toEqual({ time_bucket: "2026-10-06T10:00:20", max_rate: 0.4 });
      expect(rate[3]).toEqual({ time_bucket: "2026-10-06T10:00:30", max_rate: 0 });
      expect(panelHits("errors")[2]).toEqual({ time_bucket: "2026-10-06T10:00:20", error_rate: 3 });
    });

    it("keeps only the latest partition's answer when the server streams aggregates, so partitions are not counted twice", async () => {
      await remountWith(`SELECT * FROM "default" WHERE a = 1`);
      const call = stream.calls[0];
      const hitsEvent = (hits: unknown[]) => ({
        type: "search_response_hits",
        content: { results: { hits } },
      });
      const metadata = {
        type: "search_response_metadata",
        content: { results: { hits: [], streaming_aggs: true } },
      };
      call.handlers.data(call.payload, metadata);
      call.handlers.data(
        call.payload,
        hitsEvent([{ time_bucket: "2026-10-06T10:00:20", spans: 4, errors: 1 }]),
      );
      call.handlers.data(call.payload, metadata);
      call.handlers.data(
        call.payload,
        hitsEvent([{ time_bucket: "2026-10-06T10:00:30", spans: 2, errors: 0 }]),
      );
      call.handlers.complete(call.payload, {});
      await flushPromises();
      const rate = panelHits("rate");
      expect(rate[2]).toEqual({ time_bucket: "2026-10-06T10:00:20", max_rate: 0 });
      expect(rate[3]).toEqual({ time_bucket: "2026-10-06T10:00:30", max_rate: 0.2 });
    });

    it("shows the error and Retry on Rate and Errors when their query fails, and Retry runs it again", async () => {
      await remountWith(`SELECT * FROM "default" WHERE a = 1`);
      const call = stream.calls[0];
      call.handlers.error(call.payload, { content: { message: "Resources exhausted" } });
      await flushPromises();
      for (const name of ["rate", "errors"] as const) {
        expect(panel(name).text()).toContain("Resources exhausted");
      }
      expect(wrapper.find('[data-test="traces-latency-heatmap"]').exists()).toBe(true);
      expect(caption().exists()).toBe(true);

      await wrapper.find('[data-test="traces-red-sql-panel-rate-retry"]').trigger("click");
      expect(stream.calls).toHaveLength(2);
      expect(sentSql(1)).toBe(sentSql(0));
    });

    it("cancels a RED run still going when the query runs again", async () => {
      await remountWith(`SELECT * FROM "default" WHERE a = 1`);
      const first = stream.calls[0].payload.traceId;
      await wrapper.vm.loadDashboard();
      expect(stream.cancel).toHaveBeenCalledWith({ trace_id: first, org_id: "test-org" });
      await answer([{ time_bucket: "2026-10-06T10:00:02", spans: 9, errors: 0 }], 0);
      expect(caption().text()).not.toContain("9");
    });

    it("keeps its place with the reason and runs nothing for a stream that is not traces", async () => {
      mockSearchObj.data.stream.streamLists = [{ value: "default" }];
      await remountWith(`SELECT * FROM "k8s_events" WHERE reason = 'Failed'`);
      const frame = wrapper.find('[data-test="traces-red-frame"]');
      expect(frame.text()).toContain("Charts need a traces stream. Your query reads k8s_events.");
      expect(stream.calls).toHaveLength(0);
      expect(wrapper.vm.heatmapRequest).toBeNull();
      expect(panel("rate").exists()).toBe(false);

      await frame.find("button").trigger("click");
      await flushPromises();
      expect(stream.calls).toHaveLength(1);
      expect(sentSql()).toContain(`FROM "default" GROUP BY time_bucket`);
      expect(sentSql()).not.toContain(`FROM "default" WHERE`);
      expect(caption().text()).toBe(
        "Charts: all spans in default · your query's filter not applied",
      );
      expect(wrapper.find('[data-test="traces-red-frame"]').exists()).toBe(false);
    });

    it("names the selected stream on the frame's button and says when the query cannot be read", async () => {
      await remountWith(`SELECT * FROM "default" WHERE (a = `);
      const frame = wrapper.find('[data-test="traces-red-frame"]');
      expect(frame.text()).toContain("Charts can't read which spans your query picks.");
      expect(frame.find("button").text()).toBe("Show all spans in default");
      expect(stream.calls).toHaveLength(0);
    });

    it("moves only the time picker on an Errors brush", async () => {
      await remountWith(typed);
      wrapper.vm.onDataZoom({
        start: 1_000,
        end: 2_000,
        data: { id: "Panel_ID2185010", title: "Errors" },
      });
      await flushPromises();
      expect(wrapper.emitted("time-range-selected")![0][0]).toEqual({ start: 1_000, end: 2_000 });
      expect(wrapper.emitted("editor-filter-set")).toBeFalsy();
      expect(mockMetricsRangeFilters.size).toBe(0);
    });

    it("waits for Run when it mounts over unrun SQL", async () => {
      wrapper.unmount();
      stream.calls.length = 0;
      mockSearchObj.meta.sqlMode = true;
      mockSearchObj.meta.searchMode = "spans";
      mockSearchObj.data.appliedEditorValue = `SELECT trace_id FROM "default"`;
      mockSearchObj.data.editorValue = `SELECT trace_id FROM "default" WHERE duration > 1`;
      wrapper = mountComponent();
      await flushPromises();
      expect(stream.calls).toHaveLength(0);
      expect(wrapper.vm.heatmapRequest).toBeNull();

      wrapper.unmount();
      mockSearchObj.data.appliedEditorValue = `${mockSearchObj.data.editorValue}\n`;
      wrapper = mountComponent();
      await flushPromises();
      expect(stream.calls).toHaveLength(1);
    });

    it("loads on mount in filter mode even with an unrun edit, with no caption", async () => {
      wrapper.unmount();
      mockSearchObj.meta.sqlMode = false;
      mockSearchObj.meta.searchMode = "spans";
      mockSearchObj.data.appliedEditorValue = "duration > 1";
      mockSearchObj.data.editorValue = "duration > 2";
      wrapper = mountComponent();
      await flushPromises();
      expect(getPanelQuery(wrapper, "Rate")).toContain("duration > 2");
      expect(caption().exists()).toBe(false);
      expect(stream.calls).toHaveLength(0);
    });

    it("lets Duration fill the row beside the SQL panels, which are as tall below md", async () => {
      await remountWith(typed);
      const box = wrapper.find('[data-test="traces-latency-heatmap"]').element.parentElement!;
      expect([...box.classList]).toEqual(
        expect.arrayContaining(["h-36.5", "md:h-auto", "md:py-1"]),
      );
      expect(box.classList).not.toContain("md:h-[9.5625rem]");
      const panels = wrapper.findAll('[data-test="traces-red-sql-panels"] > *');
      expect(panels).toHaveLength(2);
      for (const panel of panels) expect(panel.classes()).toContain("flex-[0_0_8.875rem]");
    });

    it("tells the heatmap it is showing typed SQL", async () => {
      await remountWith(typed);
      expect(wrapper.findComponent({ name: "TracesLatencyHeatmap" }).props("sqlMode")).toBe(true);
    });
  });
});
