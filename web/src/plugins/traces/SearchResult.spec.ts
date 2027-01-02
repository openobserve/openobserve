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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, h, KeepAlive, reactive, ref } from "vue";
import { clearAnnouncements } from "@/lib/feedback/RegionStatus/announcer";
import SearchResult from "@/plugins/traces/SearchResult.vue";
import i18n from "@/locales";
import router from "@/test/unit/helpers/router";
import { createStore } from "vuex";

const mockStore = createStore({
  state: {
    theme: "light",
    API_ENDPOINT: "http://localhost:8080",
    timezone: "UTC",
    selectedOrganization: {
      identifier: "test-org",
    },
  },
});

const mockSearchObj = reactive({
  data: {
    queryResults: {
      hits: [
        {
          trace_id: "trace-1",
          trace_start_time: 1000000000,
          trace_end_time: 1000000100,
          service_name: "test-service-1",
          operation_name: "test-operation-1",
          duration: 100,
          spans: 5,
          errors: 0,
        },
        {
          trace_id: "trace-2",
          trace_start_time: 1000000200,
          trace_end_time: 1000000250,
          service_name: "test-service-2",
          operation_name: "test-operation-2",
          duration: 50,
          spans: 3,
          errors: 1,
        },
      ],
      from: 0,
      total: 2,
    },
    histogram: {
      data: [
        {
          x: [1000000000, 1000000100, 1000000200],
          y: [1, 1, 1],
          type: "scatter",
          mode: "markers",
        },
      ],
      layout: {
        title: "Trace Distribution",
        xaxis: { title: "Time" },
        yaxis: { title: "Count" },
      },
    },
    resultGrid: {
      columns: [
        { name: "service_name", label: "Service Name" },
        { name: "operation_name", label: "Operation Name" },
      ],
      currentPage: 1,
    },
    stream: {
      selectedFields: ["service_name", "operation_name"],
      addToFilter: "",
      selectedStream: {
        label: "default",
        value: "default",
      },
    },
    datetime: {
      startTime: 1000000000,
      endTime: 1000000200,
      relativeTimePeriod: "15m",
      type: "relative",
    },
    searchAround: {
      indexTimestamp: null,
    },
    traceDetails: {
      showSpanDetails: false,
      selectedSpanId: null,
    },
    errorMsg: "",
    functionError: "",
    editorValue: "",
  },
  meta: {
    showDetailTab: false,
    showTraceDetails: false,
    showHistogram: true,
    resultGrid: {
      rowsPerPage: 10,
      // Mirrors `useTraces`, which seeds this false. Omitting it made the
      // wrap binding start `undefined` and hid the reactivity problem below.
      wrapCells: false,
      navigation: {
        currentRowIndex: 0 as number | null,
        selectionActive: false,
        pendingPageSelection: null as any,
        lastOpenedId: null as string | null,
      },
    },
  },
  loading: false,
  searchApplied: true,
  organizationIdentifier: "test-org",
});

const { mockPatchUrlViewState, mockTracesParser, mockTraceTimeRanges } = vi.hoisted(() => ({
  mockPatchUrlViewState: vi.fn(() => Promise.resolve()),
  mockTracesParser: { value: null as unknown },
  mockTraceTimeRanges: vi.fn(),
}));

vi.mock("@/services/search", () => ({
  default: { get_trace_time_ranges: mockTraceTimeRanges },
}));

vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    searchObj: mockSearchObj,
    updatedLocalLogFilterField: vi.fn(),
    patchUrlViewState: mockPatchUrlViewState,
    tracesParser: mockTracesParser,
  }),
}));

vi.mock("./metrics/TracesMetricsDashboard.vue", () => ({
  default: {
    name: "TracesMetricsDashboard",
    template: '<div data-test="red-dashboard-loaded"></div>',
  },
}));

const globalOptions = {
  plugins: [i18n, router],
  provide: {
    store: mockStore,
  },
  stubs: {
    TracesSearchResultList: {
      name: "TracesSearchResultList",
      template: '<div data-test="traces-search-result-list" class="search-list w-full"></div>',
      props: [
        "hits",
        "loading",
        "searchPerformed",
        "showHeader",
        "wrap",
        "showPagination",
        "pageCount",
      ],
      emits: ["row-click", "load-more"],
    },
    TracesGroupsTable: {
      name: "TracesGroupsTable",
      template: '<div data-test="traces-groups-stub"></div>',
      props: ["request", "sort", "columns", "wrap"],
      emits: ["update:sort", "update:count"],
    },
    TracesScopeSelect: {
      name: "TracesScopeSelect",
      template: '<div data-test="traces-scope-stub"></div>',
      props: ["modelValue", "hasParentColumn"],
      emits: ["update:modelValue"],
    },
    TracesGroupBySelect: {
      name: "TracesGroupBySelect",
      template: '<div data-test="traces-group-by-stub"></div>',
      props: ["modelValue", "fields", "count"],
      emits: ["update:modelValue"],
    },
    TracesSqlResultTable: {
      name: "TracesSqlResultTable",
      template: '<div data-test="traces-sql-result"></div>',
      props: [
        "hits",
        "columns",
        "shape",
        "loading",
        "wrap",
        "offerAddTraceId",
        "traceHref",
        "capNote",
        "openingTraceId",
      ],
      emits: ["open-trace", "add-trace-id", "locate-trace"],
    },
    TracesMetricsDashboard: {
      template: '<div data-test="traces-metrics-dashboard"></div>',
      props: ["streamName", "timeRange", "filter", "show", "aiEnabled"],
      methods: {
        loadDashboard: vi.fn(),
      },
    },
  },
};

describe("SearchResult", () => {
  let wrapper: any;

  beforeEach(async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
  });

  // A long operation name is often the widest thing on a trace or span row,
  // and clipping it hides exactly the part that tells two entries apart. The
  // logs table has this affordance; traces and spans need it too.
  describe("wrap toggle", () => {
    it("renders a wrap button", () => {
      expect(wrapper.find('[data-test="traces-search-result-wrap-btn"]').exists()).toBe(true);
    });

    it("toggles the shared wrap flag and passes it to the list", async () => {
      const before = mockSearchObj.meta.resultGrid.wrapCells;

      await wrapper.find('[data-test="traces-search-result-wrap-btn"]').trigger("click");
      expect(mockSearchObj.meta.resultGrid.wrapCells).toBe(!before);

      const list = wrapper.findComponent({ name: "TracesSearchResultList" });
      expect(list.props("wrap")).toBe(!before);

      await wrapper.find('[data-test="traces-search-result-wrap-btn"]').trigger("click");
      expect(mockSearchObj.meta.resultGrid.wrapCells).toBe(before);
    });
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.clearAllMocks();
  });

  describe("Column visibility", () => {
    const seedVisibility = (tableId: string, visibility: Record<string, boolean>) =>
      localStorage.setItem(
        "o2-tables-column-state-v1",
        JSON.stringify({ [tableId]: { visibility } }),
      );

    beforeEach(() => {
      localStorage.clear();
      mockSearchObj.meta.searchMode = "spans";
    });

    afterEach(() => {
      mockSearchObj.meta.searchMode = undefined;
      localStorage.clear();
    });

    it("has no Columns button in the results toolbar", async () => {
      wrapper.unmount();
      wrapper = mount(SearchResult, { global: globalOptions });
      await flushPromises();
      expect(wrapper.findComponent({ name: "OTableColumnToggle" }).exists()).toBe(false);
      expect(wrapper.find('[data-test="o2-table-column-toggle-btn"]').exists()).toBe(false);
    });

    it("shows every column, ignoring hidden columns saved before, and leaves them saved", async () => {
      seedVisibility("traces-spans-list", { service_name: false });
      wrapper.unmount();
      wrapper = mount(SearchResult, { global: globalOptions });
      await flushPromises();
      expect(
        wrapper.findComponent({ name: "TracesSearchResultList" }).attributes("column-visibility"),
      ).toBeUndefined();
      expect(localStorage.getItem("o2-tables-column-state-v1")).toContain("service_name");
    });
  });

  describe("Groups view", () => {
    const request = {
      stream: "default",
      key: "service_name",
      filter: "",
      scope: "",
      startTime: 1,
      endTime: 2,
      runId: 1,
    };
    const groups = () => wrapper.findComponent({ name: "TracesGroupsTable" });

    beforeEach(async () => {
      localStorage.clear();
      mockSearchObj.meta.searchMode = "spans";
      (mockSearchObj.meta as any).groupsSort = { by: "errors", order: "desc" };
      (mockSearchObj.meta.resultGrid as any).showPagination = true;
      (mockSearchObj.data as any).groupsRequest = request;
      wrapper.unmount();
      wrapper = mount(SearchResult, { global: globalOptions });
      await flushPromises();
    });

    afterEach(() => {
      mockSearchObj.meta.searchMode = undefined;
      (mockSearchObj.data as any).groupsRequest = null;
      delete (mockSearchObj.meta.resultGrid as any).showPagination;
      localStorage.clear();
    });

    it("shows the Groups table in place of the span list, below the RED charts", () => {
      expect(groups().exists()).toBe(true);
      expect(groups().props("request")).toEqual(request);
      expect(wrapper.findComponent({ name: "TracesSearchResultList" }).exists()).toBe(false);
      expect(wrapper.find('[data-test="traces-metrics-dashboard"]').exists()).toBe(true);
    });

    it("hides the page-size select and the pager", () => {
      expect(wrapper.find('[data-test="traces-search-result-records-per-page"]').exists()).toBe(
        false,
      );
      expect(wrapper.findComponent({ name: "OPagination" }).exists()).toBe(false);
    });

    it("passes the Groups columns with every one shown, even with hidden columns saved before", async () => {
      localStorage.setItem(
        "o2-tables-column-state-v1",
        JSON.stringify({ "traces-groups-list": { visibility: { p50: false, rate: false } } }),
      );
      wrapper.unmount();
      wrapper = mount(SearchResult, { global: globalOptions });
      await flushPromises();
      expect(
        groups()
          .props("columns")
          .map((c: any) => c.id),
      ).toEqual(["value", "spans", "errors", "error_pct", "p50", "p95", "p99", "rate"]);
      expect(groups().attributes("column-visibility")).toBeUndefined();
    });

    it("lets the last Groups column take the leftover width, as the span list does", () => {
      const fill = groups()
        .props("columns")
        .filter((c: any) => c.meta?.autoWidth && c.meta?.fillRemaining)
        .map((c: any) => c.id);
      expect(fill).toEqual(["rate"]);
    });

    it("keeps the picked sort for the next run and the URL", async () => {
      groups().vm.$emit("update:sort", { by: "p95", order: "asc" });
      await flushPromises();
      expect((mockSearchObj.meta as any).groupsSort).toEqual({ by: "p95", order: "asc" });
      expect(groups().props("sort")).toEqual({ by: "p95", order: "asc" });
    });

    it("shows the span list in SQL mode even before the next run", async () => {
      (mockSearchObj.meta as any).sqlMode = true;
      await flushPromises();
      expect(groups().exists()).toBe(false);
      (mockSearchObj.meta as any).sqlMode = false;
    });
  });

  describe("Scope and Group by in the results bar", () => {
    const scope = () => wrapper.findComponent({ name: "TracesScopeSelect" });
    const groupBy = () => wrapper.findComponent({ name: "TracesGroupBySelect" });
    const remount = async () => {
      wrapper.unmount();
      wrapper = mount(SearchResult, { global: globalOptions });
      await flushPromises();
    };

    beforeEach(async () => {
      mockSearchObj.meta.searchMode = "spans";
      (mockSearchObj.meta as any).scope = "root";
      (mockSearchObj.meta as any).groupBy = "";
      (mockSearchObj.data.stream as any).hasParentColumn = true;
      (mockSearchObj.data.stream as any).selectedStreamFields = [
        { name: "Common", label: true },
        { name: "service_name" },
        { name: "http_method" },
        { name: "service_name" },
      ];
      await remount();
    });

    afterEach(() => {
      mockSearchObj.meta.searchMode = undefined;
      (mockSearchObj.meta as any).sqlMode = false;
      delete (mockSearchObj.meta as any).scope;
      delete (mockSearchObj.meta as any).groupBy;
      delete (mockSearchObj.data.stream as any).hasParentColumn;
      delete (mockSearchObj.data.stream as any).selectedStreamFields;
      delete (mockSearchObj.data.stream as any).fieldsInAll;
      (mockSearchObj.data as any).groupsRequest = null;
    });

    it("sit after the count chips in the Spans view, with the scope and the stream's fields", () => {
      const header = wrapper.get('[data-test="traces-section-header"]');
      const controls = wrapper.get('[data-test="traces-search-result-span-controls"]');
      expect(header.element.contains(controls.element)).toBe(true);
      const count = wrapper.get('[data-test="traces-count-badge"]').element;
      expect(
        count.compareDocumentPosition(controls.element) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(scope().props()).toMatchObject({ modelValue: "root", hasParentColumn: true });
      expect(groupBy().props()).toMatchObject({
        modelValue: "",
        fields: ["service_name", "http_method"],
        count: null,
      });
    });

    it("offers no internal field to group by, and keeps one already grouped", async () => {
      (mockSearchObj.data.stream as any).selectedStreamFields = [
        { name: "_timestamp" },
        { name: "_all" },
        { name: "_o2_ingest_ts" },
        { name: "service_name" },
        { name: "trace_id" },
        { name: "start_time" },
      ];
      (mockSearchObj.meta as any).groupBy = "_o2_ingest_ts";
      await remount();
      expect(groupBy().props()).toMatchObject({
        modelValue: "_o2_ingest_ts",
        fields: ["service_name", "trace_id", "start_time"],
      });
    });

    it("offers no field stored only in the _all column to group by", async () => {
      (mockSearchObj.data.stream as any).selectedStreamFields = [
        { name: "service_name" },
        { name: "folder_type" },
      ];
      (mockSearchObj.data.stream as any).fieldsInAll = { folder_type: "Utf8" };
      await remount();
      expect(groupBy().props("fields")).toEqual(["service_name"]);
    });

    it("are hidden in SQL mode and in the Traces view", async () => {
      (mockSearchObj.meta as any).sqlMode = true;
      await flushPromises();
      expect(scope().exists()).toBe(false);
      expect(groupBy().exists()).toBe(false);
      (mockSearchObj.meta as any).sqlMode = false;
      mockSearchObj.meta.searchMode = "traces";
      await flushPromises();
      expect(wrapper.find('[data-test="traces-search-result-span-controls"]').exists()).toBe(false);
    });

    it("split the header into two rows from a wider results pane while they show", async () => {
      const header = () => wrapper.get('[data-test="traces-section-header"]');
      const rowBreak = () => wrapper.get('[data-test="traces-search-result-header-break"]');
      expect(header().classes()).toContain("flex-wrap");
      expect(rowBreak().classes()).toContain("@max-[64rem]/results:block");
      (mockSearchObj.meta as any).sqlMode = true;
      await flushPromises();
      expect(rowBreak().classes()).toContain("@max-[58rem]/results:block");
      expect(rowBreak().classes()).not.toContain("@max-[64rem]/results:block");
    });

    it("ask the page to apply a picked scope or Group by", () => {
      scope().vm.$emit("update:modelValue", "entrypoint");
      groupBy().vm.$emit("update:modelValue", "http_method");
      groupBy().vm.$emit("update:modelValue", "");
      expect(wrapper.emitted("update:scope")).toEqual([["entrypoint"]]);
      expect(wrapper.emitted("update:groupBy")).toEqual([["http_method"], [""]]);
    });

    it("announces the Groups table's count as groups", async () => {
      (mockSearchObj.data as any).groupsRequest = { key: "service_name", runId: 1 };
      await flushPromises();
      wrapper.findComponent({ name: "TracesGroupsTable" }).vm.$emit("update:count", 7);
      await flushPromises();
      expect(wrapper.vm.regionNoun).toBe("groups");
      expect(wrapper.vm.regionCount).toBe(7);
      (mockSearchObj.data as any).groupsRequest = null;
      await flushPromises();
      expect(wrapper.vm.regionNoun).toBe("spans");
    });

    it("announces the groups found only once the Groups table has its count", async () => {
      const spoken = () =>
        document.querySelector('[data-test="region-announcer"]')?.textContent ?? "";
      const groups = () => wrapper.findComponent({ name: "TracesGroupsTable" });
      const results = mockSearchObj.data.queryResults as any;
      results.countPending = true;
      (mockSearchObj.data as any).groupsRequest = { key: "service_name", runId: 1 };
      await flushPromises();
      groups().vm.$emit("update:loading", true);
      results.countPending = false;
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(spoken()).not.toContain("groups found");

      groups().vm.$emit("update:count", 5);
      groups().vm.$emit("update:loading", false);
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(spoken()).toBe("5 groups found");
      (mockSearchObj.data as any).groupsRequest = null;
      delete results.countPending;
      clearAnnouncements();
    });

    it("tells the page when the groups rows start and stop loading", async () => {
      (mockSearchObj.data as any).groupsRequest = { key: "service_name", runId: 1 };
      await flushPromises();
      const groups = wrapper.findComponent({ name: "TracesGroupsTable" });
      groups.vm.$emit("update:fetching", true);
      groups.vm.$emit("update:fetching", false);
      expect(wrapper.emitted("groups-fetching")).toEqual([[true], [false]]);
    });

    it("pass the Groups table's count to the chip while the groups are shown", async () => {
      (mockSearchObj.meta as any).groupBy = "service_name";
      (mockSearchObj.data as any).groupsRequest = { key: "service_name", runId: 1 };
      await flushPromises();
      wrapper.findComponent({ name: "TracesGroupsTable" }).vm.$emit("update:count", 7);
      await flushPromises();
      expect(groupBy().props("count")).toBe(7);
      (mockSearchObj.data as any).groupsRequest = null;
      await flushPromises();
      expect(groupBy().props("count")).toBe(null);
    });
  });

  describe("result count header", () => {
    const countText = () => wrapper.find('[data-test="traces-count-badge"]').text();

    afterEach(() => {
      mockSearchObj.data.queryResults.total = 2;
      (mockSearchObj.meta as any).searchMode = undefined;
    });

    it("names the unit as traces with a matching span", () => {
      expect(countText()).toBe("2 traces with a matching span");
    });

    it("uses the singular for one trace", async () => {
      mockSearchObj.data.queryResults.total = 1;
      await flushPromises();
      expect(countText()).toBe("1 trace with a matching span");
    });

    it("keeps the spans wording in the Spans view", async () => {
      (mockSearchObj.meta as any).searchMode = "spans";
      await flushPromises();
      expect(countText()).toContain("Spans Found");
    });
  });

  it("should render the main container with correct data-test attribute", () => {
    const container = wrapper.find('[data-test="traces-search-result"]');
    expect(container.exists()).toBe(true);
    expect(container.classes()).toContain("overflow-hidden");
  });

  it("should render the search list container", () => {
    const searchList = wrapper.find('[data-test="traces-search-result-list"]');
    expect(searchList.exists()).toBe(true);
    expect(searchList.classes()).toContain("search-list");
    expect(searchList.classes()).toContain("w-full");
  });

  it("should render TracesMetricsDashboard component", () => {
    const metricsDashboard = wrapper.find('[data-test="traces-metrics-dashboard"]');
    expect(metricsDashboard.exists()).toBe(true);
  });

  it("pins the RED charts to the scroller's start edge so a sideways table scroll keeps them in view", () => {
    const metricsDashboard = wrapper.find('[data-test="traces-metrics-dashboard"]');
    expect(metricsDashboard.classes()).toEqual(expect.arrayContaining(["sticky", "start-0"]));
  });

  it("should pass hits as a prop to TracesSearchResultList", () => {
    const list = wrapper.findComponent({ name: "TracesSearchResultList" });
    expect(list.exists()).toBe(true);
    expect(list.props("hits")).toHaveLength(2);
  });

  describe("Metrics Dashboard functionality", () => {
    it("should handle time range selection through onMetricsTimeRangeSelected method", () => {
      const start = 1000000000;
      const end = 1000000200;

      wrapper.vm.onMetricsTimeRangeSelected({ start, end });

      expect(wrapper.emitted("update:datetime")).toBeTruthy();
      expect(wrapper.emitted("update:datetime")[0]).toEqual([{ start, end }]);
    });

    it("should relay the heatmap's editor-filter-set as metrics:editor-filter-set", async () => {
      const dashboard = wrapper.findComponent('[data-test="traces-metrics-dashboard"]');
      await dashboard.vm.$emit("editor-filter-set", "(a = '1') and duration < '1ms'");

      expect(wrapper.emitted("metrics:editor-filter-set")).toEqual([
        ["(a = '1') and duration < '1ms'"],
      ]);
    });
  });

  describe("heatmap Ask AI relay", () => {
    it("hands the AI gate to the metrics dashboard", async () => {
      const dashboard = () => wrapper.findComponent('[data-test="traces-metrics-dashboard"]');
      expect(dashboard().props("aiEnabled")).toBe(false);
      await wrapper.setProps({ aiEnabled: true });
      expect(dashboard().props("aiEnabled")).toBe(true);
    });

    it("relays the dashboard's send-to-ai-chat payload unchanged", async () => {
      const payload = { query: "q", chipName: "c", newChat: true, autoSend: false, context: {} };
      const dashboard = wrapper.findComponent('[data-test="traces-metrics-dashboard"]');
      await dashboard.vm.$emit("send-to-ai-chat", payload);
      expect(wrapper.emitted("send-to-ai-chat")).toEqual([[payload]]);
    });
  });

  describe("Drill down relays", () => {
    it("should relay Drill down's editor-filter-run as metrics:editor-filter-run", async () => {
      const dashboard = wrapper.findComponent('[data-test="traces-metrics-dashboard"]');
      await dashboard.vm.$emit("editor-filter-run", "(a = '1') and b = '2'");
      expect(wrapper.emitted("metrics:editor-filter-run")).toEqual([["(a = '1') and b = '2'"]]);
    });

    it("should relay Show spans, Group by, the stream pick and the analysis state", async () => {
      const dashboard = wrapper.findComponent('[data-test="traces-metrics-dashboard"]');
      await dashboard.vm.$emit("show-spans", "a = '1'");
      await dashboard.vm.$emit("group-by", "service_name");
      await dashboard.vm.$emit("request:stream-change", "other");
      await dashboard.vm.$emit("drill-down-analyzing", true);
      expect(wrapper.emitted("metrics:show-spans")).toEqual([["a = '1'"]]);
      expect(wrapper.emitted("metrics:group-by")).toEqual([["service_name"]]);
      expect(wrapper.emitted("request:stream-change")).toEqual([["other"]]);
      expect(wrapper.emitted("drill-down-analyzing")).toEqual([[true]]);
    });

    it("should open and cancel Drill down through the metrics dashboard", () => {
      const openDrillDown = vi.fn();
      const cancelDrillDown = vi.fn();
      wrapper.vm.metricsDashboardRef = { openDrillDown, cancelDrillDown };
      wrapper.vm.openDrillDown();
      wrapper.vm.cancelDrillDown();
      expect(openDrillDown).toHaveBeenCalledTimes(1);
      expect(cancelDrillDown).toHaveBeenCalledTimes(1);
    });

    it("should not throw when the metrics dashboard has not loaded its methods yet", () => {
      // While the async chunk loads, the ref holds a placeholder with no exposed methods.
      wrapper.vm.metricsDashboardRef = {};
      expect(() => wrapper.vm.getDashboardData()).not.toThrow();
      expect(() => wrapper.vm.openDrillDown()).not.toThrow();
      expect(() => wrapper.vm.cancelDrillDown()).not.toThrow();
      expect(() => wrapper.vm.closeDrillDown()).not.toThrow();
    });

    it("should load the metrics dashboard once its methods are available", () => {
      const loadDashboard = vi.fn();
      wrapper.vm.metricsDashboardRef = { loadDashboard };
      wrapper.vm.getDashboardData();
      expect(loadDashboard).toHaveBeenCalledTimes(1);
    });
  });

  describe("loadMore / infinite scroll", () => {
    beforeEach(() => {
      // Reset page and total to known state before each test
      mockSearchObj.data.resultGrid.currentPage = 1;
      mockSearchObj.data.queryResults.total = 2;
      mockSearchObj.meta.resultGrid.rowsPerPage = 1; // page 1 * 1 < 2 → should fire
      mockSearchObj.loading = false;
    });

    afterEach(() => {
      // Restore defaults used by other tests
      mockSearchObj.data.resultGrid.currentPage = 1;
      mockSearchObj.data.queryResults.total = 2;
      mockSearchObj.meta.resultGrid.rowsPerPage = 10;
      mockSearchObj.loading = false;
    });

    it("should emit update:scroll and increment page when more records exist", async () => {
      // currentPage(1) * rowsPerPage(1) = 1 < total(2) → fires
      const list = wrapper.findComponent({ name: "TracesSearchResultList" });
      await list.vm.$emit("page-change", 3);

      expect(wrapper.emitted("update:scroll")).toBeTruthy();

      expect(mockSearchObj.data.resultGrid.currentPage).toBe(2);
    });

    it("should not emit update:scroll when loading is true", async () => {
      mockSearchObj.loading = true;

      const list = wrapper.findComponent({ name: "TracesSearchResultList" });
      await list.vm.$emit("load-more");

      expect(wrapper.emitted("update:scroll")).toBeFalsy();

      mockSearchObj.loading = false;
    });
  });

  describe("Trace block interactions", () => {
    it("should have expandRowDetail method for handling trace clicks", () => {
      expect(wrapper.vm.expandRowDetail).toBeDefined();
      expect(typeof wrapper.vm.expandRowDetail).toBe("function");
    });

    it("writes the list's pending URL state before opening a trace, so Back returns to it", async () => {
      const order: string[] = [];
      mockPatchUrlViewState.mockImplementationOnce(() => {
        order.push("patch");
        return Promise.resolve();
      });
      const push = vi.spyOn(router, "push").mockImplementation(async () => {
        order.push("push");
        return undefined as any;
      });

      await wrapper.vm.expandRowDetail(mockSearchObj.data.queryResults.hits[0]);

      expect(order).toEqual(["patch", "push"]);
      push.mockRestore();
    });

    it("uses the exact aggregated trace range without padding", async () => {
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      const trace = mockSearchObj.data.queryResults.hits[0];

      await wrapper.vm.expandRowDetail(trace);

      expect(push).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({
            from: trace.trace_start_time,
            to: trace.trace_end_time,
          }),
        }),
      );
      push.mockRestore();
    });
  });

  describe("Open trace in a new tab", () => {
    const openFrom = async (row: any) => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const list = wrapper.findComponent({ name: "TracesSearchResultList" });
      await list.vm.$emit("open-in-new-tab", row);
      const call = open.mock.calls[0];
      open.mockRestore();
      return call;
    };

    afterEach(() => {
      mockSearchObj.meta.searchMode = "traces";
    });

    it("opens the trace details with the row window and org in a noopener tab", async () => {
      mockSearchObj.meta.searchMode = "traces";
      const trace = { trace_id: "t-1", trace_start_time: 111, trace_end_time: 222 };
      const [href, target, features] = await openFrom(trace);
      const url = new URL(href as string, "http://localhost");
      expect(url.searchParams.get("trace_id")).toBe("t-1");
      expect(url.searchParams.get("from")).toBe("111");
      expect(url.searchParams.get("to")).toBe("222");
      expect(url.searchParams.get("org_identifier")).toBe("test-org");
      expect(url.searchParams.has("span_id")).toBe(false);
      expect(target).toBe("_blank");
      expect(features).toBe("noopener");
    });

    it("includes span_id and the padded span window in spans mode", async () => {
      mockSearchObj.meta.searchMode = "spans";
      const span = { trace_id: "t-2", span_id: "s-9", start_time: 5_000_000, end_time: 6_000_000 };
      const [href] = await openFrom(span);
      const url = new URL(href as string, "http://localhost");
      expect(url.searchParams.get("span_id")).toBe("s-9");
      expect(url.searchParams.get("from")).toBe(String(5_000 - 60_000_000));
      expect(url.searchParams.get("to")).toBe(String(6_000 + 3_600_000_000));
    });
  });

  describe("Time boxed search", () => {
    it("should handle time boxed search", async () => {
      const timeBoxData = { key: 1000000000 };
      await wrapper.vm.onTimeBoxed(timeBoxData);

      expect(wrapper.emitted("search:timeboxed")).toBeTruthy();
      expect(wrapper.emitted("search:timeboxed")[0]).toEqual([timeBoxData]);
    });
  });

  describe("Component setup", () => {
    it("should have access to i18n", () => {
      expect(wrapper.vm.t).toBeDefined();
    });

    it("should have access to store", () => {
      expect(wrapper.vm.store).toBeDefined();
    });

    it("should have access to router", () => {
      expect(wrapper.vm.$router).toBeDefined();
    });

    it("should have metricsDashboardRef reference", () => {
      expect(wrapper.vm.metricsDashboardRef).toBeDefined();
    });

    it("should have searchObj from composable", () => {
      expect(wrapper.vm.searchObj).toBeDefined();
      expect(wrapper.vm.searchObj.data.queryResults.hits).toHaveLength(2);
    });

    it("should have updatedLocalLogFilterField from composable", () => {
      expect(wrapper.vm.updatedLocalLogFilterField).toBeDefined();
    });
  });

  describe("Metrics Dashboard rendering", () => {
    it("should have getDashboardData method", () => {
      expect(wrapper.vm.getDashboardData).toBeDefined();
      expect(typeof wrapper.vm.getDashboardData).toBe("function");
    });
  });

  describe("Column management", () => {
    it("should handle closeColumn method", () => {
      const column = { name: "service_name" };
      const initialColumnsLength = mockSearchObj.data.resultGrid.columns.length;
      const initialFieldsLength = mockSearchObj.data.stream.selectedFields.length;

      wrapper.vm.closeColumn(column);

      expect(mockSearchObj.data.resultGrid.columns.length).toBe(initialColumnsLength - 1);
      expect(mockSearchObj.data.stream.selectedFields.length).toBe(initialFieldsLength - 1);
    });
  });

  describe("Component emits", () => {
    it("should declare all required emits", () => {
      const expectedEmits = [
        "update:scroll",
        "update:datetime",
        "update:sort",
        "remove:searchTerm",
        "search:timeboxed",
        "get:traceDetails",
        "metrics:editor-filter-set",
        "metrics:editor-filter-run",
        "run-query",
        "remove-filter",
        "jump-to-stream-data",
        "error-only-toggled",
        "send-to-ai-chat",
        "open-mobile-fields",
        "add-trace-id",
        "run-sql",
        "open-group",
        "update:scope",
        "update:groupBy",
        "drill-down-analyzing",
        "drill-down-active",
        "metrics:show-spans",
        "metrics:group-by",
        "request:stream-change",
        "groups-fetching",
      ];

      expect(wrapper.vm.$options.emits).toEqual(expectedEmits);
    });
  });

  describe("Component components", () => {
    it("should include TracesMetricsDashboard component", () => {
      expect(wrapper.vm.$options.components).toHaveProperty("TracesMetricsDashboard");
    });

    it("should include TracesSearchResultList component", () => {
      expect(wrapper.vm.$options.components).toHaveProperty("TracesSearchResultList");
    });
  });

  describe("J/K selection across pages (4a §3.4)", () => {
    const navigation = () => mockSearchObj.meta.resultGrid.navigation;
    const select = (index: number) => {
      navigation().selectionActive = true;
      navigation().currentRowIndex = index;
    };

    beforeEach(() => {
      mockSearchObj.loading = false;
      navigation().pendingPageSelection = null;
    });

    it("a paginator change clears the selection, so page 2 row 7 never inherits page 1's (AC6.4)", () => {
      select(7);
      wrapper.vm.changePage(2);
      expect(navigation().selectionActive).toBe(false);
      expect(navigation().currentRowIndex).toBeNull();
      expect(mockSearchObj.data.resultGrid.currentPage).toBe(1);
      expect(wrapper.emitted("update:scroll")).toBeTruthy();
    });

    it("a J/K crossing keeps its pending selection", () => {
      select(9);
      navigation().pendingPageSelection = { page: 2, position: "first", requestId: null };
      wrapper.findComponent({ name: "TracesSearchResultList" }).vm.$emit("cross-page", 2);
      expect(navigation().pendingPageSelection?.page).toBe(2);
      expect(navigation().selectionActive).toBe(true);
      expect(mockSearchObj.data.resultGrid.currentPage).toBe(1);
    });

    it("rows-per-page and sort changes clear the selection", () => {
      select(3);
      wrapper.vm.changeRowsPerPage(25);
      expect(navigation().selectionActive).toBe(false);
      select(3);
      wrapper.vm.changeSortBy("duration", "asc");
      expect(navigation().currentRowIndex).toBeNull();
    });

    it("remembers the opened trace for the Back restore", () => {
      mockSearchObj.meta.searchMode = "traces";
      wrapper.vm.expandRowDetail({ trace_id: "abc", trace_start_time: 1, trace_end_time: 2 });
      expect(navigation().lastOpenedId).toBe("abc");
    });
  });
});

describe("SearchResult count chip", () => {
  let wrapper: any;
  const badge = () => wrapper.find('[data-test="traces-count-badge"]');

  afterEach(() => {
    wrapper?.unmount();
    mockSearchObj.data.queryResults.total = 2;
    delete (mockSearchObj.data.queryResults as any).countPending;
  });

  it("shows a static skeleton, not 0 or a spinner, while the first count runs", async () => {
    Object.assign(mockSearchObj.data.queryResults, { total: null, countPending: true });
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();

    expect(badge().find('[data-test="traces-count-pending"]').exists()).toBe(false);
    expect(badge().find('[data-test="traces-count-skeleton"]').exists()).toBe(true);
    expect(badge().attributes("aria-busy")).toBe("true");
    expect(badge().find(".sr-only").text()).toBe("Loading...");
    expect(badge().text()).not.toMatch(/\d/);
    expect(badge().text()).not.toContain("—");
    expect(badge().text()).toContain("traces with a matching span");
  });

  it("shows the counted total once the count settles", async () => {
    Object.assign(mockSearchObj.data.queryResults, { total: 662900, countPending: false });
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();

    expect(badge().find('[data-test="traces-count-pending"]').exists()).toBe(false);
    expect(badge().text()).toContain("662.9K");
  });

  it("falls back to the rows on the page when the count gave no total", async () => {
    Object.assign(mockSearchObj.data.queryResults, { total: null, countPending: false });
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();

    expect(badge().text()).toMatch(/^2\s/);
  });
});

describe("SearchResult when the count failed", () => {
  let wrapper: any;
  const note = () => wrapper.find('[data-test="traces-count-unavailable-note"]');
  const pager = () => wrapper.findComponent({ name: "OPagination" });
  const list = () => wrapper.findComponent({ name: "TracesSearchResultList" });
  const fullPage = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ trace_id: `t${i}`, span_id: `s${i}` }));
  const savedHits = mockSearchObj.data.queryResults.hits;

  const mountFailed = async (hits: any[], page = 0) => {
    Object.assign(mockSearchObj.data.queryResults, {
      hits,
      total: null,
      countPending: false,
      countFailed: true,
    });
    mockSearchObj.data.resultGrid.currentPage = page;
    mockSearchObj.meta.resultGrid.rowsPerPage = 10;
    (mockSearchObj.meta.resultGrid as any).showPagination = false;
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
  };

  afterEach(() => {
    wrapper?.unmount();
    Object.assign(mockSearchObj.data.queryResults, { hits: savedHits, total: 2 });
    delete (mockSearchObj.data.queryResults as any).countFailed;
    delete (mockSearchObj.data.queryResults as any).countPending;
    mockSearchObj.data.resultGrid.currentPage = 1;
  });

  it("shows the count note in place of the chip", async () => {
    await mountFailed(fullPage(10));
    expect(note().exists()).toBe(true);
    expect(note().text()).toBe(i18n.global.t("traces.results.countUnavailable"));
    expect(note().attributes("role")).toBe("status");
    expect(wrapper.find('[data-test="traces-count-badge"]').exists()).toBe(false);
  });

  it("keeps the pager, one page past a full page, and hands the list the same count", async () => {
    await mountFailed(fullPage(10), 1);
    expect(wrapper.find('[data-test="traces-search-result-pagination"]').exists()).toBe(true);
    expect(pager().props("max")).toBe(3);
    expect(list().props("showPagination")).toBe(true);
    expect(list().props("pageCount")).toBe(3);
  });

  it("stops the pager at the current page once a page comes back short", async () => {
    await mountFailed(fullPage(4), 1);
    expect(pager().props("max")).toBe(2);
  });

  it("hides the pager when the first page comes back short", async () => {
    await mountFailed(fullPage(4), 0);
    expect(wrapper.find('[data-test="traces-search-result-pagination"]').exists()).toBe(false);
    expect(list().props("showPagination")).toBe(false);
  });

  it("shows the chip again while a new count runs", async () => {
    await mountFailed(fullPage(10));
    mockSearchObj.data.queryResults.countPending = true;
    await flushPromises();
    expect(note().exists()).toBe(false);
    expect(wrapper.find('[data-test="traces-count-badge"]').exists()).toBe(true);
  });
});

describe("SearchResult toolbar controls while a query runs", () => {
  let wrapper: any;

  const mountWith = async (results: Record<string, unknown>) => {
    Object.assign(mockSearchObj.data.queryResults, results);
    (mockSearchObj.meta.resultGrid as any).showPagination = true;
    mockSearchObj.meta.resultGrid.rowsPerPage = 10;
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
  };

  afterEach(() => {
    wrapper?.unmount();
    mockSearchObj.loading = false;
    mockSearchObj.data.queryResults.total = 2;
    delete (mockSearchObj.data.queryResults as any).countPending;
    delete (mockSearchObj.data.queryResults as any).errorCount;
    delete (mockSearchObj.meta.resultGrid as any).showPagination;
  });

  it("stops keyboard row navigation crossing pages while the new count is pending", async () => {
    const list = () => wrapper.findComponent({ name: "TracesSearchResultList" });
    await mountWith({ total: 50, countPending: false });
    expect(list().props("showPagination")).toBe(true);

    Object.assign(mockSearchObj.data.queryResults, { total: null, countPending: true });
    await flushPromises();
    expect(list().props("showPagination")).toBe(false);
  });
});

describe("SearchResult in a kept-alive page", () => {
  it("restores the results scroll position when the page returns from the cache", async () => {
    const show = ref(true);
    const Parent = defineComponent({
      setup: () => () =>
        h(KeepAlive, null, { default: () => (show.value ? h(SearchResult) : h("div")) }),
    });
    // Spied before mount: the first activation queues a restore frame too, and a real one can land after re-attach.
    const frames: FrameRequestCallback[] = [];
    const raf = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => frames.push(callback));
    const parent = mount(Parent, { global: globalOptions, attachTo: document.body });
    await flushPromises();
    frames.splice(0).forEach((callback) => callback(0));
    const scroller = parent.find('[data-test="traces-search-result"] .overflow-auto')
      .element as HTMLElement;
    // Like a browser: a detached element reads 0 and comes back scrolled to the top.
    let offset = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => (scroller.isConnected ? offset : (offset = 0)),
      set: (value: number) => {
        if (scroller.isConnected) offset = value;
      },
    });
    scroller.scrollTop = 480;
    scroller.dispatchEvent(new Event("scroll"));

    show.value = false;
    await flushPromises();
    expect(scroller.scrollTop).toBe(0);
    show.value = true;
    await flushPromises();
    expect(scroller.scrollTop).toBe(0);
    frames.splice(0).forEach((callback) => callback(0));

    expect(scroller.scrollTop).toBe(480);
    raf.mockRestore();
    parent.unmount();
  });

  describe("SQL mode results", () => {
    let wrapper: any;
    const original = mockSearchObj.data.queryResults;

    beforeEach(async () => {
      const mod = await import("@openobserve/node-sql-parser/build/datafusionsql");
      mockTracesParser.value = new mod.default.Parser();
      wrapper = mount(SearchResult, { global: globalOptions });
      await flushPromises();
    });
    const sqlTable = () => wrapper.findComponent({ name: "TracesSqlResultTable" });
    const redIcon = () => wrapper.find('[data-test="traces-red-unavailable-icon"]');
    const lossWarning = () => wrapper.find('[data-test="traces-sql-histogram-loss-warning"]');
    const dashboard = () => wrapper.find('[data-test="traces-metrics-dashboard"]');
    const showResults = async (sql: string, hits: any[], extra: Record<string, unknown> = {}) => {
      (mockSearchObj.meta as any).sqlMode = true;
      (mockSearchObj.meta as any).searchMode = "spans";
      (mockSearchObj.data as any).queryResults = {
        hits,
        total: hits.length,
        from: 0,
        sql,
        ...extra,
      };
      await flushPromises();
    };

    afterEach(() => {
      wrapper.unmount();
      (mockSearchObj.meta as any).sqlMode = false;
      (mockSearchObj.meta as any).searchMode = undefined;
      (mockSearchObj.data as any).queryResults = original;
    });

    it("shows the skeleton, not the GROUP BY's row count, while a SELECT * loads", async () => {
      await showResults(
        `SELECT service_name, count(*) AS n FROM "default" GROUP BY service_name`,
        [1, 2, 3, 4, 5].map((n) => ({ service_name: `s${n}`, n })),
      );
      mockSearchObj.loading = true;
      (mockSearchObj.data as any).queryResults = { hits: [], sql: `SELECT * FROM "default"` };
      await flushPromises();
      const badge = wrapper.find('[data-test="traces-count-badge"]');
      expect(badge.find('[data-test="traces-count-skeleton"]').exists()).toBe(true);
      expect(badge.text()).not.toContain("5");
      mockSearchObj.loading = false;
    });

    it("shows the skeleton, not the last GROUP BY's row count, while another GROUP BY loads", async () => {
      await showResults(
        `SELECT service_name, count(*) AS n FROM "default" GROUP BY service_name`,
        [1, 2, 3, 4, 5].map((n) => ({ service_name: `s${n}`, n })),
      );
      mockSearchObj.loading = true;
      (mockSearchObj.data as any).queryResults = {
        hits: [],
        sql: `SELECT operation_name, count(*) AS n FROM "default" GROUP BY operation_name`,
      };
      await flushPromises();
      const chip = wrapper.find('[data-test="traces-sql-rows-count"]');
      expect(chip.find('[data-test="traces-sql-rows-count-skeleton"]').exists()).toBe(true);
      expect(chip.text()).not.toContain("5");
      mockSearchObj.loading = false;
    });

    it("offers no Columns button over a SQL result table", async () => {
      await showResults(`SELECT service_name, count(*) AS n FROM "default" GROUP BY service_name`, [
        { service_name: "a", n: 1 },
      ]);
      expect(sqlTable().exists()).toBe(true);
      expect(wrapper.find('[data-test="o2-table-column-toggle-btn"]').exists()).toBe(false);
    });

    it("keeps the RED charts and counts the rows for a GROUP BY", async () => {
      await showResults(`SELECT service_name, count(*) AS n FROM "default" GROUP BY service_name`, [
        { n: 4, service_name: "api" },
        { n: 2, service_name: "db" },
      ]);
      expect(dashboard().exists()).toBe(true);
      expect(redIcon().exists()).toBe(false);
      expect(wrapper.find('[data-test="traces-sql-rows-count"]').text()).toBe("2 rows");
      expect(wrapper.find('[data-test="traces-count-badge"]').exists()).toBe(false);
      expect(sqlTable().props("shape")).toBe("rows");
      expect(
        sqlTable()
          .props("columns")
          .map((c: any) => c.id),
      ).toEqual(["service_name", "n"]);
      expect(sqlTable().props("offerAddTraceId")).toBe(false);
    });

    it("announces a GROUP BY result as rows counted from its hits", async () => {
      await showResults(
        `SELECT service_name, count(*) AS n FROM "default" GROUP BY service_name`,
        Array.from({ length: 5 }, (_, i) => ({ service_name: `s${i}`, n: i })),
        { total: 812 },
      );
      expect(wrapper.vm.regionNoun).toBe("rows");
      expect(wrapper.vm.regionCount).toBe(5);
    });

    it("keeps the spans noun and total for a span-row SELECT", async () => {
      await showResults(`SELECT * FROM "default"`, [{ trace_id: "t", span_id: "s" }], {
        total: 40,
      });
      expect(wrapper.vm.regionNoun).toBe("spans");
      expect(wrapper.vm.regionCount).toBe(40);
    });

    it("does not mark a count aliased duration as a time column", async () => {
      await showResults(
        `SELECT service_name, count(*) AS duration FROM "default" GROUP BY service_name`,
        [{ service_name: "a", duration: 6000 }],
      );
      const duration = sqlTable()
        .props("columns")
        .find((c: any) => c.id === "duration");
      expect(duration.meta.notDuration).toBe(true);
    });

    describe("while a rows-only query loads", () => {
      const groupBy = `SELECT service_name, count(*) AS n FROM "default" GROUP BY service_name`;
      afterEach(() => {
        mockSearchObj.loading = false;
        delete (mockSearchObj.meta.resultGrid as any).showPagination;
      });

      it("shows a loading placeholder in the rows chip, not 0 rows", async () => {
        mockSearchObj.loading = true;
        await showResults(groupBy, []);
        const chip = wrapper.find('[data-test="traces-sql-rows-count"]');
        expect(chip.find('[data-test="traces-sql-rows-count-skeleton"]').exists()).toBe(true);
        expect(chip.text()).not.toContain("0 rows");
      });

      it("renders the query's own columns, not the span table", async () => {
        mockSearchObj.loading = true;
        await showResults(groupBy, []);
        expect(wrapper.findComponent({ name: "TracesSearchResultList" }).exists()).toBe(false);
        expect(sqlTable().props("shape")).toBe("rows");
      });

      it("keeps the span table while a SELECT * loads", async () => {
        mockSearchObj.loading = true;
        await showResults(`SELECT * FROM "default"`, []);
        expect(wrapper.findComponent({ name: "TracesSearchResultList" }).exists()).toBe(true);
      });

      it("shows no pager for a query that is never paged", async () => {
        (mockSearchObj.meta.resultGrid as any).showPagination = true;
        await showResults(groupBy, [{ service_name: "a", n: 1 }]);
        expect(wrapper.find('[data-test="traces-search-result-pager-group"]').exists()).toBe(false);
      });

      it("keeps the pager for a paged row query", async () => {
        (mockSearchObj.meta.resultGrid as any).showPagination = true;
        await showResults(`SELECT * FROM "default"`, [{ trace_id: "t", span_id: "s" }]);
        expect(wrapper.find('[data-test="traces-search-result-pager-group"]').exists()).toBe(true);
      });
    });

    it("keeps the RED charts and the span table for a plain query", async () => {
      await showResults(`SELECT * FROM "default" WHERE a = 1`, [{ trace_id: "t", span_id: "s" }]);
      expect(dashboard().exists()).toBe(true);
      expect(sqlTable().exists()).toBe(false);
      expect(wrapper.findComponent({ name: "TracesSearchResultList" }).exists()).toBe(true);
    });

    it("shows the selected columns, not the span table, for a non-* query with both ids", async () => {
      await showResults(
        `SELECT trace_id, span_id, count(*) AS n FROM "default" GROUP BY trace_id, span_id`,
        [{ trace_id: "t", span_id: "s", n: 2 }],
      );
      expect(wrapper.findComponent({ name: "TracesSearchResultList" }).exists()).toBe(false);
      expect(sqlTable().props("shape")).toBe("traces");
      expect(
        sqlTable()
          .props("columns")
          .map((c: any) => c.id),
      ).toEqual(["trace_id", "span_id", "n"]);
    });

    it.each([
      `SELECT * FROM "default" LIMIT 10`,
      `SELECT a FROM "default" UNION SELECT a FROM "default"`,
      `SELECT * FROM "default" p JOIN "default" c ON p.trace_id = c.trace_id`,
      `WITH t AS (SELECT * FROM "default") SELECT * FROM t`,
      `SELECT DISTINCT a FROM "default"`,
    ])("never unmounts the RED charts for %s", async (sql) => {
      await showResults(sql, [{ a: 1 }]);
      expect(dashboard().exists()).toBe(true);
    });

    it("keeps the RED charts when the server says the query is not histogram eligible", async () => {
      await showResults(`SELECT * FROM "default"`, [{ trace_id: "t", span_id: "s" }], {
        is_histogram_eligible: false,
      });
      expect(dashboard().exists()).toBe(true);
    });

    it("warns that histogram() over a subquery or CTE can lose spans", async () => {
      await showResults(
        `SELECT histogram(_timestamp) AS t, count(*) AS n FROM "default" WHERE trace_id IN (SELECT trace_id FROM "default") GROUP BY t`,
        [{ t: "2026-01-01T00:00:00", n: 1 }],
      );
      expect(lossWarning().exists()).toBe(true);
      expect(lossWarning().text()).toBe("This query shape can lose spans across time partitions");
    });

    it("does not warn for histogram() over a JOIN", async () => {
      await showResults(
        `SELECT histogram(p._timestamp) AS t, count(*) AS n FROM "default" p JOIN "default" c ON p.trace_id = c.trace_id GROUP BY t`,
        [{ t: "2026-01-01T00:00:00", n: 1 }],
      );
      expect(lossWarning().exists()).toBe(false);
    });

    const BIG_TRACES = `SELECT trace_id, min(_timestamp) AS first_seen, count(*) AS spans FROM "default" GROUP BY trace_id ORDER BY spans DESC LIMIT 2`;

    it("opens a trace row where the trace ran, located from first_seen, after saving the list state", async () => {
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      mockPatchUrlViewState.mockClear();
      mockTraceTimeRanges.mockResolvedValue({
        data: {
          results: [
            {
              trace_id: "t-1",
              status: "found",
              stream: "default",
              range: { start_time: 1_700_000_000_000_000, end_time: 1_700_000_005_000_000 },
            },
          ],
          partial_coverage: false,
        },
      });
      await showResults(BIG_TRACES, [
        { trace_id: "t-1", first_seen: 1_700_000_000_123_000, spans: 9 },
      ]);
      expect(sqlTable().props("shape")).toBe("traces");

      await sqlTable().vm.$emit("open-trace", {
        trace_id: "t-1",
        first_seen: 1_700_000_000_123_000,
      });
      await flushPromises();

      expect(mockTraceTimeRanges).toHaveBeenCalledWith(
        expect.objectContaining({ trace_ids: ["t-1"], hint_ts: 1_700_000_000_123_000 }),
      );
      expect(push).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "traceDetails",
          query: expect.objectContaining({
            trace_id: "t-1",
            from: 1_700_000_000_000_000 - 60_000_000,
            to: 1_700_000_005_000_000 + 60_000_000,
          }),
        }),
      );
      expect(push.mock.calls[0][0]).not.toHaveProperty("query.span_id");
      expect(mockPatchUrlViewState.mock.invocationCallOrder[0]).toBeLessThan(
        push.mock.invocationCallOrder[0],
      );
      push.mockRestore();
      mockTraceTimeRanges.mockReset();
    });

    it.each([
      ["the lookup finds nothing", () => ({ data: { results: [], partial_coverage: false } })],
      [
        "the trace sits in another stream",
        () => ({
          data: {
            results: [
              {
                trace_id: "t-2",
                status: "found",
                stream: "other",
                range: { start_time: 5, end_time: 6 },
              },
            ],
            partial_coverage: false,
          },
        }),
      ],
    ])("falls back to the page range when %s", async (_, answer) => {
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      mockTraceTimeRanges.mockResolvedValue(answer());
      await showResults(BIG_TRACES, [{ trace_id: "t-2", first_seen: 1_000_000_100, spans: 1 }]);
      await sqlTable().vm.$emit("open-trace", { trace_id: "t-2", first_seen: 1_000_000_100 });
      await flushPromises();
      expect(push.mock.calls[0][0]).toMatchObject({
        query: {
          trace_id: "t-2",
          from: mockSearchObj.data.datetime.startTime,
          to: mockSearchObj.data.datetime.endTime,
        },
      });
      push.mockRestore();
      mockTraceTimeRanges.mockReset();
    });

    it("locates a trace when its link is hovered, so a new-tab open lands where the trace ran", async () => {
      mockTraceTimeRanges.mockResolvedValue({
        data: {
          results: [
            {
              trace_id: "t-1",
              status: "found",
              stream: "default",
              range: { start_time: 1_700_000_000_000_000, end_time: 1_700_000_005_000_000 },
            },
          ],
          partial_coverage: false,
        },
      });
      const row = { trace_id: "t-1", first_seen: 1_700_000_000_123_000, spans: 9 };
      await showResults(BIG_TRACES, [row]);
      const hrefFrom = () =>
        new URL(sqlTable().props("traceHref")(row), "http://o2.test").searchParams.get("from");
      expect(hrefFrom()).toBe(String(mockSearchObj.data.datetime.startTime));

      await sqlTable().vm.$emit("locate-trace", row);
      await flushPromises();

      expect(mockTraceTimeRanges).toHaveBeenCalledWith(
        expect.objectContaining({ trace_ids: ["t-1"], hint_ts: 1_700_000_000_123_000 }),
      );
      expect(hrefFrom()).toBe(String(1_700_000_000_000_000 - 60_000_000));
      mockTraceTimeRanges.mockReset();
    });

    it("marks the trace row as opening while its lookup runs", async () => {
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      let answer: (value: unknown) => void = () => {};
      mockTraceTimeRanges.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const row = { trace_id: "t-1", first_seen: 1_700_000_000_123_000, spans: 9 };
      await showResults(BIG_TRACES, [row]);

      await sqlTable().vm.$emit("open-trace", row);
      await flushPromises();
      expect(sqlTable().props("openingTraceId")).toBe("t-1");
      expect(push).not.toHaveBeenCalled();

      answer({ data: { results: [], partial_coverage: false } });
      await flushPromises();
      expect(push).toHaveBeenCalledTimes(1);
      expect(sqlTable().props("openingTraceId")).toBe("");
      push.mockRestore();
      mockTraceTimeRanges.mockReset();
    });

    it("opens in the page range without a lookup when the row has no first_seen", async () => {
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      await showResults(`SELECT trace_id, max(duration) AS d FROM "default" GROUP BY trace_id`, [
        { trace_id: "t-1", d: 3 },
      ]);
      await sqlTable().vm.$emit("open-trace", { trace_id: "t-1", d: 3 });
      await flushPromises();
      expect(mockTraceTimeRanges).not.toHaveBeenCalled();
      expect(push.mock.calls[0][0]).toMatchObject({
        query: {
          trace_id: "t-1",
          from: mockSearchObj.data.datetime.startTime,
          to: mockSearchObj.data.datetime.endTime,
        },
      });
      push.mockRestore();
    });

    it("says First N traces when a per-trace query reaches its LIMIT", async () => {
      await showResults(BIG_TRACES, [
        { trace_id: "a", first_seen: 1, spans: 2 },
        { trace_id: "b", first_seen: 1, spans: 1 },
      ]);
      expect(sqlTable().props("capNote")).toBe("First 2 traces");
    });

    it("says First N rows when the rows are per parent, as in N+1", async () => {
      await showResults(
        `SELECT trace_id, count(*) AS spans FROM "default" WHERE span_kind = '3' GROUP BY trace_id, reference_parent_span_id LIMIT 1`,
        [{ trace_id: "a", spans: 60 }],
      );
      expect(sqlTable().props("capNote")).toBe("First 1 row");
    });

    it("states no cap for EXPLAIN, whose plan rows are not the LIMIT's rows", async () => {
      await showResults(`EXPLAIN SELECT service_name FROM "default" LIMIT 1`, [
        { plan_type: "logical_plan", plan: "Limit: fetch=1" },
        { plan_type: "physical_plan", plan: "GlobalLimitExec: fetch=1" },
      ]);
      expect(sqlTable().props("capNote")).toBe("");
    });

    it("states no cap below the LIMIT, without one, or while loading", async () => {
      await showResults(BIG_TRACES, [{ trace_id: "a", first_seen: 1, spans: 2 }]);
      expect(sqlTable().props("capNote")).toBe("");
      await showResults(`SELECT trace_id, count(*) AS n FROM "default" GROUP BY trace_id`, [
        { trace_id: "a", n: 1 },
      ]);
      expect(sqlTable().props("capNote")).toBe("");
    });

    it("offers Add trace_id for plain rows without GROUP BY and relays it", async () => {
      await showResults(`SELECT service_name FROM "default"`, [{ service_name: "api" }]);
      expect(sqlTable().props("offerAddTraceId")).toBe(true);
      await sqlTable().vm.$emit("add-trace-id");
      expect(wrapper.emitted("add-trace-id")).toHaveLength(1);
    });

    it("warns next to the count when the server cut the result", async () => {
      await showResults(`SELECT span_id, count(*) AS n FROM "default" GROUP BY span_id`, [
        { span_id: "a", n: 1 },
      ]);
      expect(wrapper.find('[data-test="traces-sql-partial-icon"]').exists()).toBe(false);
      mockSearchObj.data.queryResults.rowLimitCut = true;
      await flushPromises();
      expect(wrapper.find('[data-test="traces-sql-partial-icon"]').exists()).toBe(true);
    });

    it("shows no row-limit icon for a partial answer that is not a row-limit cut", async () => {
      await showResults(
        `SELECT span_id, count(*) AS n FROM "default" GROUP BY span_id`,
        [{ span_id: "a", n: 1 }],
        { is_partial: true, rowLimitCut: false },
      );
      expect(wrapper.find('[data-test="traces-sql-partial-icon"]').exists()).toBe(false);
    });

    it("offers str_match after a match_all query returns no rows, and runs the rewrite", async () => {
      (mockSearchObj.data as any).editorValue =
        `SELECT * FROM "default"\nWHERE match_all('PlaceOrder')`;
      await wrapper.setProps({ hasFullTextFields: false });
      await showResults(`SELECT * FROM "default"\nWHERE match_all('PlaceOrder')`, []);
      const empty = wrapper.find('[data-test="traces-sql-match-all-empty"]');
      expect(empty.exists()).toBe(true);
      expect(empty.text()).toContain("no populated full-text fields");
      const card = wrapper.find('[data-test="traces-sql-match-all-fix-card"]');
      expect(card.text()).toContain("Runs str_match(operation_name, 'PlaceOrder')");
      await card.trigger("click");
      expect(wrapper.emitted("run-sql")?.[0]).toEqual([
        `SELECT * FROM "default"\nWHERE str_match(operation_name, 'PlaceOrder')`,
      ]);
    });

    it("rewrites the editor text, so text typed after the match_all run is kept", async () => {
      const ran = `SELECT * FROM "default" WHERE match_all('zzz')`;
      (mockSearchObj.data as any).editorValue = `${ran} LIMIT 3`;
      await showResults(ran, []);
      await wrapper.find('[data-test="traces-sql-match-all-fix-card"]').trigger("click");
      expect(wrapper.emitted("run-sql")?.[0]?.[0]).toBe(
        `SELECT * FROM "default" WHERE str_match(operation_name, 'zzz') LIMIT 3`,
      );
    });

    it("does not blame full-text fields when the stream has some", async () => {
      (mockSearchObj.data as any).editorValue = `SELECT * FROM "default" WHERE match_all('zzz')`;
      await wrapper.setProps({ hasFullTextFields: true });
      await showResults(`SELECT * FROM "default" WHERE match_all('zzz')`, []);
      const empty = wrapper.find('[data-test="traces-sql-match-all-empty"]');
      expect(empty.text()).not.toContain("no populated full-text fields");
      expect(empty.text()).toContain("Nothing matched this query in the selected window.");
    });

    it("names no cause while the stream's full-text fields are unknown", async () => {
      (mockSearchObj.data as any).editorValue = `SELECT * FROM "default" WHERE match_all('zzz')`;
      await wrapper.setProps({ hasFullTextFields: null });
      await showResults(`SELECT * FROM "default" WHERE match_all('zzz')`, []);
      const empty = wrapper.find('[data-test="traces-sql-match-all-empty"]');
      expect(empty.text()).not.toContain("no populated full-text fields");
    });

    it("keeps the usual empty state for a query without match_all", async () => {
      await showResults(`SELECT * FROM "default" WHERE a = 1`, []);
      expect(wrapper.find('[data-test="traces-sql-match-all-empty"]').exists()).toBe(false);
    });

    it("marks a result column that is null in every row as maybe stored in _all", async () => {
      await showResults(
        `SELECT service_name, http_status_code, count(*) AS n FROM "default" GROUP BY 1, 2`,
        [
          { service_name: "api", http_status_code: null, n: 2 },
          { service_name: "db", n: 1 },
        ],
      );
      const columns = sqlTable().props("columns");
      const hinted = columns.filter((c: any) => c.meta?.headerTooltip);
      expect(hinted.map((c: any) => c.id)).toEqual(["http_status_code"]);
      expect(String(hinted[0].meta.headerTooltip)).toBe("This field may be stored in _all");
    });

    it("shows a selected column the server left out of every row, and not its added _timestamp", async () => {
      await showResults(
        `SELECT service_name, http_status_code FROM "default" WHERE service_name = 'redis' LIMIT 20`,
        [
          { _timestamp: 1, service_name: "redis" },
          { _timestamp: 2, service_name: "redis" },
        ],
      );
      const columns = sqlTable().props("columns");
      expect(columns.map((c: any) => c.id)).toEqual(["service_name", "http_status_code"]);
      expect(columns.find((c: any) => c.id === "http_status_code").meta.headerTooltip).toBe(
        "This field may be stored in _all",
      );
    });

    it("opens a span row without span times inside the page time range", async () => {
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      await showResults(`SELECT * FROM (SELECT trace_id, span_id FROM "default")`, [
        { trace_id: "t", span_id: "s" },
      ]);
      await wrapper.vm.expandRowDetail({ trace_id: "t", span_id: "s" });
      expect(push).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({
            from: mockSearchObj.data.datetime.startTime,
            to: mockSearchObj.data.datetime.endTime,
          }),
        }),
      );
      push.mockRestore();
    });

    describe("trace links read the stream the SQL reads", () => {
      const CTE_SQL = `WITH t AS (SELECT trace_id, service_name FROM "many_groups") SELECT trace_id, service_name FROM t LIMIT 5`;
      const routeStream = (stream: string) =>
        vi
          .spyOn(router, "currentRoute", "get")
          .mockReturnValue({ value: { query: { stream } } } as any);

      afterEach(() => {
        vi.restoreAllMocks();
        mockTraceTimeRanges.mockReset();
      });

      it("opens a clicked row from the CTE's stream, not the stream box", async () => {
        routeStream("shop_traces");
        const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
        await showResults(CTE_SQL, [{ trace_id: "t", service_name: "a" }]);
        await wrapper.vm.expandRowDetail({ trace_id: "t", span_id: "s" });
        expect(push.mock.calls[0][0]).toMatchObject({
          name: "traceDetails",
          query: { stream: "many_groups", trace_id: "t" },
        });
      });

      it("opens a new tab from the stream a FROM subquery reads", async () => {
        routeStream("shop_traces");
        const sql = `SELECT trace_id FROM (SELECT * FROM "many_groups" WHERE a = 1)`;
        await showResults(sql, [{ trace_id: "t" }]);
        const href = wrapper.vm.traceDetailsHref({ trace_id: "t", span_id: "s" });
        expect(new URL(href, "http://o2.test").searchParams.get("stream")).toBe("many_groups");
      });

      it("opens a trace-id row from the stream the SQL reads", async () => {
        routeStream("shop_traces");
        const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
        const found = { start_time: 1_700_000_000_000_000, end_time: 1_700_000_005_000_000 };
        mockTraceTimeRanges.mockResolvedValue({
          data: {
            results: [{ trace_id: "t-1", status: "found", stream: "many_groups", range: found }],
            partial_coverage: false,
          },
        });
        const sql = `SELECT trace_id, min(_timestamp) AS first_seen FROM "many_groups" GROUP BY trace_id`;
        await showResults(sql, [{ trace_id: "t-1", first_seen: found.start_time }]);
        await sqlTable().vm.$emit("open-trace", { trace_id: "t-1", first_seen: found.start_time });
        await flushPromises();
        expect(push.mock.calls[0][0]).toMatchObject({
          query: {
            stream: "many_groups",
            from: found.start_time - 60_000_000,
            to: found.end_time + 60_000_000,
          },
        });
      });

      it("keeps the stream box stream for rows no SQL made", async () => {
        routeStream("shop_traces");
        const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
        await showResults(null as any, [{ trace_id: "t" }]);
        await wrapper.vm.expandRowDetail({ trace_id: "t", span_id: "s" });
        expect(push.mock.calls[0][0]).toMatchObject({ query: { stream: "shop_traces" } });
      });
    });
  });
});

describe("SearchResult announcements from a kept-alive page", () => {
  afterEach(() => {
    clearAnnouncements();
    mockSearchObj.loading = false;
  });

  it("says nothing when leaving the page ends its search", async () => {
    const show = ref(true);
    const Parent = defineComponent({
      setup: () => () =>
        h(KeepAlive, null, { default: () => (show.value ? h(SearchResult) : h("div")) }),
    });
    mockSearchObj.loading = true;
    const parent = mount(Parent, { global: globalOptions, attachTo: document.body });
    await flushPromises();

    show.value = false;
    await flushPromises();
    mockSearchObj.loading = false;
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(document.querySelector('[data-test="region-announcer"]')?.textContent ?? "").toBe("");
    parent.unmount();
  });
});

describe("SearchResult header through a re-run (T-3)", () => {
  let wrapper: any;
  const badge = () => wrapper.find('[data-test="traces-count-badge"]');
  const errorChip = () => wrapper.find('[data-test="traces-error-count-badge"]');
  const pagerGroup = () => wrapper.find('[data-test="traces-search-result-pager-group"]');

  const settle = (total: number, errorCount: number) =>
    Object.assign(mockSearchObj.data.queryResults, { total, errorCount, countPending: false });

  beforeEach(() => {
    vi.useFakeTimers();
    (mockSearchObj.meta as any).searchMode = "spans";
    (mockSearchObj.meta.resultGrid as any).showPagination = true;
    mockSearchObj.meta.resultGrid.rowsPerPage = 10;
    settle(1284, 38);
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.useRealTimers();
    mockSearchObj.loading = false;
    (mockSearchObj.meta as any).searchMode = undefined;
    (mockSearchObj.meta.resultGrid as any).showPagination = false;
    mockSearchObj.data.stream.selectedStream.value = "default";
    Object.assign(mockSearchObj.data.queryResults, { total: 2, errorCount: 0 });
    delete (mockSearchObj.data.queryResults as any).countPending;
  });

  const startRerun = async () => {
    mockSearchObj.loading = true;
    Object.assign(mockSearchObj.data.queryResults, { total: null, countPending: true });
    await wrapper.vm.$nextTick();
  };

  it("keeps the count, error chip and pager mounted with the previous values", async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    await startRerun();

    expect(badge().text()).toBe("1.3K Spans Found");
    expect(errorChip().exists()).toBe(true);
    expect(errorChip().text()).toContain("38");
    expect(pagerGroup().exists()).toBe(true);
    expect(wrapper.vm.totalPages).toBe(129);
  });

  it("dims the kept values only after 150 ms, and marks the stale actions aria-disabled", async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    await startRerun();

    expect(badge().find(".opacity-60").exists()).toBe(false);
    vi.advanceTimersByTime(149);
    await wrapper.vm.$nextTick();
    expect(badge().find(".opacity-60").exists()).toBe(false);
    vi.advanceTimersByTime(1);
    await wrapper.vm.$nextTick();
    expect(badge().find(".opacity-60").exists()).toBe(true);
    expect(errorChip().classes()).toContain("opacity-60");
    expect(errorChip().attributes("aria-disabled")).toBe("true");
    expect(pagerGroup().classes()).toContain("opacity-60");
    expect(pagerGroup().attributes("aria-disabled")).toBe("true");
  });

  it("writes the new values once, at full opacity, when the count settles", async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    await startRerun();
    vi.advanceTimersByTime(200);
    mockSearchObj.loading = false;
    await wrapper.vm.$nextTick();
    expect(badge().text()).toBe("1.3K Spans Found");

    settle(2500, 41);
    await wrapper.vm.$nextTick();
    expect(badge().text()).toBe("2.5K Spans Found");
    expect(badge().find(".opacity-60").exists()).toBe(false);
    expect(errorChip().text()).toContain("41");
  });

  it("shows the skeleton, not the other mode's count, after Spans to Traces", async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    (mockSearchObj.meta as any).searchMode = "traces";
    await startRerun();

    expect(badge().find('[data-test="traces-count-skeleton"]').exists()).toBe(true);
    expect(badge().text()).not.toContain("1.3K");
    expect(errorChip().exists()).toBe(false);
  });

  it("shows the skeleton, not the other stream's count, after a stream change", async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    mockSearchObj.data.stream.selectedStream.value = "checkout";
    await startRerun();

    expect(badge().find('[data-test="traces-count-skeleton"]').exists()).toBe(true);
    expect(badge().text()).not.toContain("1.3K");
    expect(errorChip().exists()).toBe(false);
  });

  it("wraps the refresh control's data age in its own test id, keeping the control's id", async () => {
    (mockSearchObj.meta as any).lastRunAt = Date.UTC(2026, 10, 1, 10, 42);
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();

    const dataAge = wrapper.find('[data-test="traces-search-result-data-age"]');
    expect(dataAge.exists()).toBe(true);
    expect(dataAge.find('[data-test="traces-search-result-refresh"]').exists()).toBe(true);
    expect(dataAge.text()).toMatch(/ago$/);
  });

  it("shows refresh as the Logs page does: a bordered pill with the status dot and relative age", async () => {
    (mockSearchObj.meta as any).lastRunAt = Date.UTC(2026, 10, 1, 10, 42);
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();

    const refresh = wrapper.findComponent({ name: "ORefreshButton" });
    expect(refresh.props()).toMatchObject({
      size: "inset",
      layout: "split",
      ageFormat: "relative",
    });
    const pill = wrapper.find('[data-test="traces-search-result-data-age"] > div');
    expect(pill.find('[data-test="traces-search-result-refresh"]').exists()).toBe(true);
    expect(pill.classes()).toEqual(
      expect.arrayContaining([
        "border",
        "border-card-glass-border",
        "rounded-default",
        "h-6",
        "px-1",
      ]),
    );
    expect(pill.find(".rounded-full").exists()).toBe(true);
  });

  it("keeps the data age readable and the control focusable through a run, with no spinner of its own", async () => {
    (mockSearchObj.meta as any).lastRunAt = Date.UTC(2026, 10, 1, 10, 42);
    wrapper = mount(SearchResult, { global: globalOptions, attachTo: document.body });
    await flushPromises();
    const control = () => wrapper.find('[data-test="traces-search-result-refresh"]');
    (control().element as HTMLElement).focus();
    await startRerun();
    vi.advanceTimersByTime(1000);
    await wrapper.vm.$nextTick();

    expect(control().attributes("aria-busy")).toBe("true");
    expect(control().attributes("disabled")).toBeUndefined();
    expect(document.activeElement).toBe(control().element);
    expect(control().find(".animate-spin").exists()).toBe(false);
    expect(control().find(".text-transparent").exists()).toBe(false);
    expect(wrapper.find('[data-test="traces-search-result-data-age"]').text()).toMatch(/ago$/);
  });

  it("dims the kept values with the auto-run toggle on, as the rows do", async () => {
    (mockSearchObj.meta as any).liveMode = true;
    try {
      wrapper = mount(SearchResult, { global: globalOptions });
      await flushPromises();
      await startRerun();
      vi.advanceTimersByTime(150);
      await wrapper.vm.$nextTick();

      expect(badge().find(".opacity-60").exists()).toBe(true);
      expect(errorChip().classes()).toContain("opacity-60");
      expect(pagerGroup().classes()).toContain("opacity-60");
    } finally {
      (mockSearchObj.meta as any).liveMode = false;
    }
  });

  it("moves the data age, failure and pager to a second header row by the results' width, not by state", async () => {
    (mockSearchObj.meta as any).lastRunAt = Date.UTC(2026, 10, 1, 10, 42);
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    const header = wrapper.find('[data-test="traces-section-header"]');
    const rowBreak = wrapper.find('[data-test="traces-search-result-header-break"]');
    const dataAge = wrapper.find('[data-test="traces-search-result-data-age"]');

    expect(header.element.parentElement?.classList).toContain("@container/results");
    expect(header.classes()).toContain("flex-wrap");
    expect(rowBreak.classes()).toEqual(
      expect.arrayContaining(["hidden", "basis-full", "@max-[64rem]/results:block"]),
    );
    expect(rowBreak.element.nextElementSibling?.classList).toContain(
      "@max-[64rem]/results:flex-none",
    );
    expect(dataAge.classes()).toEqual(
      expect.arrayContaining(["min-w-0", "@max-[64rem]/results:flex-1"]),
    );

    (mockSearchObj.meta as any).refreshFailedAt = Date.UTC(2026, 10, 1, 10, 47);
    await flushPromises();
    expect(wrapper.find('[data-test="traces-search-result-header-break"]').element).toBe(
      rowBreak.element,
    );
    (mockSearchObj.meta as any).refreshFailedAt = null;
  });

  it("returns the kept values and actions to full opacity once a refresh fails", async () => {
    (mockSearchObj.meta as any).lastRunAt = Date.UTC(2026, 10, 1, 10, 42);
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    await startRerun();
    vi.advanceTimersByTime(200);
    await wrapper.vm.$nextTick();
    expect(pagerGroup().classes()).toContain("opacity-60");

    (mockSearchObj.meta as any).refreshFailedAt = Date.UTC(2026, 10, 1, 10, 47);
    settle(1284, 38);
    mockSearchObj.loading = false;
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-test="traces-search-result-refresh-failed"]').exists()).toBe(true);
    expect(badge().find(".opacity-60").exists()).toBe(false);
    expect(badge().text()).toBe("1.3K Spans Found");
    expect(errorChip().classes()).not.toContain("opacity-60");
    expect(errorChip().attributes("aria-disabled")).toBeUndefined();
    expect(pagerGroup().classes()).not.toContain("opacity-60");
    expect(pagerGroup().attributes("aria-disabled")).toBeUndefined();
    await errorChip().trigger("click");
    expect(wrapper.emitted("error-only-toggled")).toHaveLength(1);
    (mockSearchObj.meta as any).refreshFailedAt = null;
  });

  it("refuses the pager, rows-per-page and error chip after the rows land until the count settles", async () => {
    mockSearchObj.data.resultGrid.currentPage = 0;
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    await startRerun();
    mockSearchObj.loading = false;
    await wrapper.vm.$nextTick();

    expect(pagerGroup().attributes("aria-disabled")).toBe("true");
    expect(errorChip().attributes("aria-disabled")).toBe("true");
    wrapper.findComponent({ name: "OPagination" }).vm.$emit("update:modelValue", 129);
    wrapper
      .find('[data-test="traces-search-result-records-per-page"]')
      .findComponent({ name: "OSelect" })
      .vm.$emit("update:modelValue", 100);
    await errorChip().trigger("click");
    expect(mockSearchObj.data.resultGrid.currentPage).toBe(0);
    expect(mockSearchObj.meta.resultGrid.rowsPerPage).toBe(10);
    expect(wrapper.emitted("update:scroll")).toBeUndefined();
    expect(wrapper.emitted("error-only-toggled")).toBeUndefined();

    settle(30, 2);
    await wrapper.vm.$nextTick();
    expect(pagerGroup().attributes("aria-disabled")).toBeUndefined();
    wrapper.findComponent({ name: "OPagination" }).vm.$emit("update:modelValue", 2);
    expect(mockSearchObj.data.resultGrid.currentPage).toBe(1);
    expect(wrapper.emitted("update:scroll")).toHaveLength(1);
    mockSearchObj.data.resultGrid.currentPage = 1;
  });

  it("marks the stale actions aria-disabled as the run starts, before the dim", async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    await startRerun();

    expect(pagerGroup().classes()).not.toContain("opacity-60");
    expect(pagerGroup().attributes("aria-disabled")).toBe("true");
    expect(errorChip().attributes("aria-disabled")).toBe("true");
  });

  it("ignores the error chip while the values are stale", async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    await startRerun();
    await errorChip().trigger("click");
    expect(wrapper.emitted("error-only-toggled")).toBeUndefined();
  });

  it("swaps the data age for the red failed-refresh sentence and keeps the old age", async () => {
    (mockSearchObj.meta as any).lastRunAt = Date.UTC(2026, 10, 1, 10, 42);
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    mockSearchObj.loading = true;
    await wrapper.vm.$nextTick();
    (mockSearchObj.meta as any).refreshFailedAt = Date.UTC(2026, 10, 1, 10, 47);
    mockSearchObj.loading = false;
    await wrapper.vm.$nextTick();

    const dataAge = wrapper.find('[data-test="traces-search-result-data-age"]');
    expect(dataAge.find('[data-test="traces-search-result-refresh-failed"]').text()).toContain(
      "Refresh failed at",
    );
    expect((mockSearchObj.meta as any).lastRunAt).toBe(Date.UTC(2026, 10, 1, 10, 42));
    (mockSearchObj.meta as any).refreshFailedAt = null;
  });
});

describe("SearchResult pending first load (T-1)", () => {
  let wrapper: any;

  afterEach(() => {
    wrapper?.unmount();
    mockSearchObj.searchApplied = true;
    mockSearchObj.data.stream.selectedStream.value = "default";
  });

  it("draws the header, a count skeleton and reserved chart placeholders before any stream is known", async () => {
    mockSearchObj.searchApplied = false;
    mockSearchObj.data.stream.selectedStream.value = "";
    wrapper = mount(SearchResult, { global: globalOptions, props: { pending: true } });
    await flushPromises();

    expect(wrapper.find('[data-test="traces-section-header"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="traces-count-skeleton"]').exists()).toBe(true);
    const placeholder = wrapper.find('[data-test="traces-metrics-placeholder"]');
    expect(placeholder.exists()).toBe(true);
    expect(placeholder.classes()).toContain("md:h-40");
    expect(placeholder.findAll('[role="img"]')).toHaveLength(3);
    expect(placeholder.find('[role="img"]').attributes("aria-label")).toBe("Loading chart");
    expect(wrapper.findComponent({ name: "TracesSearchResultList" }).props("loading")).toBe(true);
    expect(wrapper.find('[data-test="traces-search-loading"]').exists()).toBe(true);
    const pager = wrapper.find('[data-test="traces-search-result-pager-group"]');
    expect(pager.exists()).toBe(true);
    expect(pager.classes()).toContain("opacity-60");
    expect(pager.attributes("aria-disabled")).toBe("true");
  });

  it("paints the three panel titles, the rate unit and the Duration panel's Color by chrome at once", async () => {
    (mockSearchObj.meta as any).searchMode = "spans";
    mockSearchObj.searchApplied = false;
    wrapper = mount(SearchResult, { global: globalOptions, props: { pending: true } });
    await flushPromises();

    const titles = wrapper
      .find('[data-test="traces-metrics-placeholder"]')
      .findAll('[data-test="traces-metrics-placeholder-title"]')
      .map((title: any) =>
        title
          .findAll(":scope > span:not([inert])")
          .map((part: any) => part.text())
          .join(" "),
      );
    expect(titles).toEqual(["Rate spans/s", "Errors", "Duration"]);
    const colorBy = wrapper.find('[data-test="traces-metrics-placeholder-color-toggle"]');
    expect(colorBy.exists()).toBe(true);
    expect(colorBy.text()).toContain("Spans");
    expect(colorBy.text()).toContain("Errors");
    expect(colorBy.element.closest("[inert]")).not.toBeNull();
    expect(wrapper.find('[data-test="traces-latency-heatmap-color-toggle"]').exists()).toBe(false);
    (mockSearchObj.meta as any).searchMode = undefined;
  });

  it("draws the chart placeholder while the charts' own chunk loads, so the table never moves up and back", () => {
    const { TracesMetricsDashboard: _stubbed, ...stubs } = globalOptions.stubs;
    wrapper = mount(SearchResult, {
      global: { ...globalOptions, stubs },
      props: { pending: false },
    });

    const placeholder = wrapper.find('[data-test="traces-metrics-placeholder"]');
    expect(placeholder.exists()).toBe(true);
    expect(placeholder.classes()).toContain("md:h-40");
    expect(wrapper.find('[data-test="traces-search-loading"]').exists()).toBe(false);
  });
});

describe("SearchResult header holds still as the first data lands", () => {
  let wrapper: any;

  afterEach(() => {
    wrapper?.unmount();
  });

  it("reserves the widest pager from first paint, so the count landing moves nothing to its left", async () => {
    (mockSearchObj.meta.resultGrid as any).showPagination = true;
    mockSearchObj.meta.resultGrid.rowsPerPage = 25;
    Object.assign(mockSearchObj.data.queryResults, { total: 0 });
    wrapper = mount(SearchResult, { global: globalOptions });
    const pager = () => wrapper.findComponent({ name: "OPagination" });
    expect(pager().props("maxPages")).toBe(5);
    expect(wrapper.find('[data-test="traces-search-result-data-age"]').classes()).toContain(
      "@min-[58rem]/results:min-w-33",
    );
    expect(pager().classes()).toEqual(expect.arrayContaining(["min-w-54", "justify-end"]));
    Object.assign(mockSearchObj.data.queryResults, { total: 1284 });
    await flushPromises();
    expect(pager().classes()).toEqual(expect.arrayContaining(["min-w-54", "justify-end"]));
  });

  it("draws no results progress line, even through a run", async () => {
    wrapper = mount(SearchResult, { global: globalOptions, props: { pending: true } });
    await flushPromises();
    expect(wrapper.find('[data-test="traces-search-result-progress"]').exists()).toBe(false);
    expect(wrapper.findComponent({ name: "LoadingProgress" }).exists()).toBe(false);
  });
});

describe("SearchResult query execution warning strip", () => {
  let wrapper: any;
  const strip = () => wrapper.find('[data-test="traces-search-result-function-error"]');

  beforeEach(async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
  });

  afterEach(() => {
    mockSearchObj.data.functionError = "";
    wrapper?.unmount();
  });

  it("sits collapsed above the rows and keeps the header and charts", async () => {
    mockSearchObj.data.functionError = "Arrow error: Divide by zero error";
    await flushPromises();
    expect(strip().exists()).toBe(true);
    expect(strip().attributes("role")).toBe("alert");
    expect(strip().text()).toContain(i18n.global.t("search.functionErrorLabel"));
    expect(strip().text()).not.toContain("Divide by zero");
    expect(wrapper.find('[data-test="traces-section-header"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="traces-metrics-dashboard"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="traces-search-result-list"]').exists()).toBe(true);
  });

  it("shows the full text after one click on the toggle", async () => {
    mockSearchObj.data.functionError = "Arrow error: Divide by zero error";
    await flushPromises();
    await wrapper.find('[data-test="traces-function-error-toggle"] button').trigger("click");
    await flushPromises();
    expect(strip().text()).toContain("Divide by zero");
  });

  it("keeps the strip and the pager on a later page that answered no rows", async () => {
    const hits = mockSearchObj.data.queryResults.hits;
    const showPagination = mockSearchObj.meta.resultGrid.showPagination;
    mockSearchObj.data.queryResults.hits = [];
    mockSearchObj.meta.resultGrid.showPagination = true;
    mockSearchObj.data.functionError = "Arrow error: Divide by zero error";
    await flushPromises();
    expect(strip().exists()).toBe(true);
    expect(wrapper.find('[data-test="traces-search-result-pager-group"]').exists()).toBe(true);
    mockSearchObj.data.queryResults.hits = hits;
    mockSearchObj.meta.resultGrid.showPagination = showPagination;
  });

  it("shows no strip without a function error or while loading", async () => {
    expect(strip().exists()).toBe(false);
    mockSearchObj.data.functionError = "x";
    mockSearchObj.loading = true;
    await flushPromises();
    expect(strip().exists()).toBe(false);
    mockSearchObj.loading = false;
  });
});

describe("SearchResult when the span list finds nothing", () => {
  let wrapper: any;
  let savedHits: any[];
  let savedPage: number;
  let savedRangeFilters: unknown;
  // v-show keeps the dashboard mounted, so visibility is its inline display style.
  const dashboard = () => wrapper.find('[data-test="traces-metrics-dashboard"]');
  const dashboardShown = () =>
    dashboard().exists() && (dashboard().element as HTMLElement).style.display !== "none";

  beforeEach(() => {
    savedHits = mockSearchObj.data.queryResults.hits;
    savedPage = mockSearchObj.data.resultGrid.currentPage;
    savedRangeFilters = (mockSearchObj.meta as any).metricsRangeFilters;
    mockSearchObj.data.resultGrid.currentPage = 0;
    (mockSearchObj.meta as any).searchMode = "spans";
  });

  afterEach(() => {
    wrapper?.unmount();
    mockSearchObj.data.queryResults.hits = savedHits;
    mockSearchObj.data.resultGrid.currentPage = savedPage;
    (mockSearchObj.meta as any).searchMode = undefined;
    (mockSearchObj.data as any).groupsRequest = null;
    if (savedRangeFilters === undefined) delete (mockSearchObj.meta as any).metricsRangeFilters;
    else (mockSearchObj.meta as any).metricsRangeFilters = savedRangeFilters;
    mockSearchObj.loading = false;
  });

  const mountEmpty = async (props: Record<string, unknown> = {}) => {
    mockSearchObj.data.queryResults.hits = [];
    wrapper = mount(SearchResult, { global: globalOptions, props });
    await flushPromises();
  };

  it("hides the RED charts once a finished search answered no spans, as Logs hides its histogram", async () => {
    await mountEmpty();
    expect(dashboard().exists()).toBe(true);
    expect(dashboardShown()).toBe(false);
    expect(wrapper.find('[data-test="traces-metrics-placeholder"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="traces-search-result-list"]').exists()).toBe(true);
  });

  it("hides the RED charts in the Traces view when a finished search found no traces", async () => {
    (mockSearchObj.meta as any).searchMode = "traces";
    await mountEmpty();
    expect(dashboard().exists()).toBe(true);
    expect(dashboardShown()).toBe(false);
  });

  it("hides and shows the RED charts as runs on a mounted page settle", async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    expect(dashboardShown()).toBe(true);

    mockSearchObj.loading = true;
    mockSearchObj.data.queryResults.hits = [];
    await flushPromises();
    expect(dashboardShown()).toBe(true);

    mockSearchObj.loading = false;
    await flushPromises();
    expect(dashboardShown()).toBe(false);

    mockSearchObj.data.queryResults.hits = savedHits;
    await flushPromises();
    expect(dashboardShown()).toBe(true);
  });

  it("keeps the RED charts when the search found spans", async () => {
    wrapper = mount(SearchResult, { global: globalOptions });
    await flushPromises();
    expect(mockSearchObj.data.queryResults.hits.length).toBeGreaterThan(0);
    expect(dashboardShown()).toBe(true);
  });

  it("keeps the RED charts through a run that has no spans yet, so they never flicker away mid-search", async () => {
    mockSearchObj.loading = true;
    await mountEmpty();
    expect(dashboardShown()).toBe(true);

    mockSearchObj.loading = false;
    await wrapper.setProps({ pending: true });
    await flushPromises();
    expect(dashboardShown()).toBe(true);
  });

  it("keeps the RED charts before any search has run", async () => {
    const savedResults = mockSearchObj.data.queryResults;
    mockSearchObj.data.queryResults = { hits: [] } as any;
    try {
      wrapper = mount(SearchResult, { global: globalOptions });
      await flushPromises();
      expect(dashboardShown()).toBe(true);
    } finally {
      mockSearchObj.data.queryResults = savedResults;
      savedHits = savedResults.hits;
    }
  });

  it("keeps the RED charts when a later page runs out, since the query itself has data", async () => {
    mockSearchObj.data.resultGrid.currentPage = 1;
    await mountEmpty();
    expect(dashboardShown()).toBe(true);
  });

  it("keeps the RED charts while Groups are shown", async () => {
    (mockSearchObj.data as any).groupsRequest = { key: "service_name", runId: 1 };
    await mountEmpty();
    expect(dashboardShown()).toBe(true);
  });

  it("keeps the RED charts under a chart selection, so it can be undone from them", async () => {
    (mockSearchObj.meta as any).metricsRangeFilters = new Map([["duration", { start: 1, end: 2 }]]);
    await mountEmpty();
    expect(dashboardShown()).toBe(true);
  });
});
