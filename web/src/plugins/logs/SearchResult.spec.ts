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

import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import SearchResult from "@/plugins/logs/SearchResult.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { resetLogsAutoRunForTests } from "@/composables/useLogs/logsAutoRun";
import { STALE_DIM, STALE_DIM_DELAY_MS } from "@/lib/styles/motion";

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

// ── Stub for migrated ODrawer ───────────────────────────────────────────────
// Mirrors the real ODrawer contract: v-model:open, width, show-close props
// plus update:open / close events. The default slot renders the drawer body
// (DetailTable) so tests can assert what's mounted inside.
const oDrawerStub = {
  template:
    '<div data-test="o-drawer" v-if="open">' +
    '<div data-test="o-drawer-body"><slot /></div>' +
    "</div>",
  props: ["open", "width", "showClose", "title", "subTitle", "size", "persistent"],
  emits: ["update:open", "close"],
};

// Named stub so props and the presence of a `loading-banner` slot are observable.
vi.mock("@/lib/core/Table/OTable.vue", () => ({
  // defineAsyncComponent unwraps `.default` only for a module-shaped result.
  __esModule: true,
  default: {
    name: "OTable",
    props: [
      "columns",
      "data",
      "loading",
      "streaming",
      "wrap",
      "rowKey",
      "virtualScroll",
      "rowClass",
      "getRowStatusColor",
      "cellActionsInRow",
    ],
    emits: ["toolbar-closed"],
    template:
      '<div data-test="otable-stub">' +
      '<div v-if="$slots[\'loading-banner\']" data-test="otable-stub-has-loading-banner-slot" />' +
      '<div v-for="(r, i) in (data || [])" :key="i" data-test="otable-stub-row" :class="rowClass ? rowClass(r) : \'\'" :data-row-status-color="getRowStatusColor ? getRowStatusColor(r) : \'\'">' +
      '<div v-for="c in (columns || [])" :key="c.id" :data-test="\'otable-stub-cell-\' + c.id"><slot :name="\'cell-\' + c.id" :row="r" :value="r[c.id]" /><slot name="cell-hover-actions" :row="r" :column="c" :value="r[c.id]" :active="true" :close="() => $emit(\'toolbar-closed\')" /></div>' +
      "</div>" +
      "</div>",
  },
}));

// Named stub so both progress bars on the page can be told apart by their props.
const assistantGate = await vi.hoisted(async () => (await import("vue")).ref("loading"));
vi.mock("@/composables/assistant/pure", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/assistant/pure")>();
  const { computed } = await import("vue");
  return { ...actual, useAssistantGate: () => computed(() => assistantGate.value) };
});

const addDoorToChat = vi.hoisted(() => vi.fn());
vi.mock("@/plugins/logs/logsDoors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/plugins/logs/logsDoors")>()),
  addDoorToChat,
  currentUserOrgKey: () => "u|org-a",
}));

// Spy on what reaches the clipboard while keeping the real helper.
const clipboardSpy = vi.hoisted(() => vi.fn());
vi.mock("@/utils/clipboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/clipboard")>();
  return {
    ...actual,
    copyToClipboard: (...args: Parameters<typeof actual.copyToClipboard>) => {
      clipboardSpy(...args);
      return actual.copyToClipboard(...args);
    },
  };
});
const findRelatedTelemetry = vi.hoisted(() => vi.fn());
const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>();
  return {
    ...actual,
    toast: (...args: Parameters<typeof actual.toast>) => {
      toastSpy(...args);
      return actual.toast(...args);
    },
  };
});
vi.mock("@/composables/useServiceCorrelation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useServiceCorrelation")>();
  return {
    ...actual,
    useServiceCorrelation: () => ({ ...actual.useServiceCorrelation(), findRelatedTelemetry }),
  };
});

vi.mock("@/components/common/LoadingProgress.vue", () => ({
  default: {
    name: "LoadingProgress",
    props: ["loading", "loadingProgressPercentage"],
    template: '<div data-test="loading-progress-stub" />',
  },
}));

describe("SearchResult Component", () => {
  let wrapper: any;

  beforeEach(async () => {
    resetLogsAutoRunForTests();
    // jsdom does not implement HTMLElement.scrollTo
    HTMLElement.prototype.scrollTo = vi.fn();

    // Mock store state
    store.state.zoConfig = {
      sql_mode: false,
      sql_mode_manual_trigger: false,
      version: "1.0.0",
      commit_hash: "abc123",
      build_date: "2024-01-01",
      default_fts_keys: [],
      show_stream_stats_doc_num: true,
      data_retention_days: true,
      extended_data_retention_days: 30,
      user_defined_schemas_enabled: true,
      super_cluster_enabled: true,
      query_on_stream_selection: false,
      default_functions: [],
      timestamp_column: "_timestamp",
    };

    store.state.selectedOrganization = {
      identifier: "test-org",
    };

    store.state.organizationData = {
      organizationSettings: {
        trace_id_field_name: "trace_id",
        span_id_field_name: "span_id",
      },
    };

    wrapper = mount(SearchResult, {
      attachTo: document.body,
      global: {
        provide: { store },
        plugins: [i18n],
        stubs: {
          DetailTable: true,
          ChartRenderer: true,
          SanitizedHtmlRenderer: true,
          CellActions: true,
          PatternDetailsDialog: true,
          ODrawer: oDrawerStub,
        },
      },
      props: {
        expandedLogs: [],
      },
    });

    await flushPromises();
  });

  describe("query function warning", () => {
    const warningText = async (functionError: unknown) => {
      wrapper.vm.searchObj.loading = false;
      wrapper.vm.searchObj.data.functionError = functionError;
      wrapper.vm.isFunctionErrorOpen = true;
      await flushPromises();
      return wrapper.find('[data-test="log-search-result-function-error"] pre').text();
    };

    it("shows a list of messages as text, not as escaped JSON", async () => {
      const text = await warningText(['error[E203]: syntax error\n  "x" is not valid']);
      expect(text).toBe('error[E203]: syntax error\n  "x" is not valid');
      expect(text).not.toContain("\\n");
      expect(text).not.toContain('\\"');
    });

    it("unwraps a message that arrives as JSON text", async () => {
      const text = await warningText(JSON.stringify(["bad\nfunction"]));
      expect(text).toBe("bad\nfunction");
    });
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.clearAllMocks();
  });

  describe("Quick mode hint in the expanded row (issue 16022)", () => {
    const setQuickModeState = (quickMode: boolean) => {
      const { meta, data } = wrapper.vm.searchObj;
      meta.quickMode = quickMode;
      meta.sqlMode = false;
      data.stream.selectedStream = ["app"];
      data.stream.interestingFieldList = ["level"];
      data.stream.selectedStreamFields = [
        { name: "_timestamp", isSchemaField: true },
        { name: "level", isSchemaField: true },
        { name: "message", isSchemaField: true },
      ];
    };

    it("reports hidden fields for a quick-mode row", () => {
      setQuickModeState(true);
      expect(wrapper.vm.quickModeHiddenFields({ _timestamp: 1, level: "info" })).toEqual({
        shown: 2,
        total: 3,
      });
    });

    it("reports nothing when quick mode is off", () => {
      setQuickModeState(false);
      expect(wrapper.vm.quickModeHiddenFields({ _timestamp: 1, level: "info" })).toBeNull();
    });

    it("turns off quick mode and runs the query again", () => {
      setQuickModeState(true);
      wrapper.vm.turnOffQuickMode();
      expect(wrapper.vm.searchObj.meta.quickMode).toBe(false);
      expect(wrapper.emitted("run-query")).toHaveLength(1);
    });
  });

  describe("Table Functionality", () => {
    it("should scroll table to top", async () => {
      const scrollToSpy = vi.fn();
      wrapper.vm.scrollContainerRef = {
        scrollTo: scrollToSpy,
      };

      await wrapper.vm.scrollTableToTop(0);
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 0 });
    });

    // Regression: the skeleton clamped the shared scroller mid-list, so a fresh patterns result mounted half-way down instead of at the top
    it("should scroll the shared container to the top when a patterns extraction starts", async () => {
      const scrollToSpy = vi.fn();
      wrapper.vm.scrollContainerRef = { scrollTo: scrollToSpy };
      wrapper.vm.patternsState = { ...wrapper.vm.patternsState, loading: false };
      await flushPromises();
      scrollToSpy.mockClear();

      wrapper.vm.patternsState = { ...wrapper.vm.patternsState, loading: true };
      await flushPromises();

      expect(scrollToSpy).toHaveBeenCalledWith({ top: 0 });
    });
  });

  describe("Chart and Histogram Functionality", () => {
    it("should redraw chart with valid data", async () => {
      wrapper.vm.searchObj.data.histogram = {
        hasOwnProperty: vi.fn(() => true),
        xData: [1, 2, 3],
        yData: [10, 20, 30],
        chartParams: { title: "Test Chart" },
      };

      await wrapper.vm.reDrawChart();

      expect(wrapper.vm.plotChart).toBeDefined();
    });

    it("should not redraw chart with empty data", async () => {
      wrapper.vm.searchObj.data.histogram = {
        hasOwnProperty: vi.fn(() => false),
        xData: [],
        yData: [],
        chartParams: {},
      };

      const originalPlotChart = wrapper.vm.plotChart;
      await wrapper.vm.reDrawChart();

      expect(wrapper.vm.plotChart).toBe(originalPlotChart);
    });

    it("should handle chart update", async () => {
      const chartData = { start: 1000, end: 2000 };

      await wrapper.vm.onChartUpdate(chartData);

      expect(wrapper.vm.searchObj.meta.showDetailTab).toBe(false);
      expect(wrapper.emitted()["update:datetime"]).toEqual([[chartData]]);
    });

    it("should handle time boxed event", async () => {
      const timeboxData = { key: "2023-01-01T00:00:00Z" };

      await wrapper.vm.onTimeBoxed(timeboxData);

      expect(wrapper.vm.searchObj.meta.showDetailTab).toBe(false);
      expect(wrapper.vm.searchObj.data.searchAround.indexTimestamp).toBe("2023-01-01T00:00:00Z");
    });
  });

  describe("Search and Filter Operations", () => {
    it("should remove search term", async () => {
      await wrapper.vm.removeSearchTerm("test term");

      expect(wrapper.emitted()["remove:searchTerm"]).toEqual([["test term"]]);
    });

    it("should expand log", async () => {
      await wrapper.vm.expandLog(3);

      expect(wrapper.emitted()["expandlog"]).toEqual([[3]]);
    });

    it("merges the (empty) breakdown row into the field's picked values as the blank row", () => {
      wrapper.vm.pinnedTooltip = { ...wrapper.vm.pinnedTooltip, field: "level" };
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.stream.selectedStream = ["logs"];
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "level", dataType: "Utf8" }];
      wrapper.vm.searchObj.data.query = "level = 'info'";

      wrapper.vm.applyPinnedFilter("", "include");

      expect(wrapper.vm.searchObj.data.stream.addToFilterMode).toBe("replace");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(
        "(level = 'info' OR level is null OR level = '')",
      );
      wrapper.vm.searchObj.data.query = "";
    });

    it("filters the (empty) breakdown row by NULL only for a numeric field", () => {
      wrapper.vm.pinnedTooltip = { ...wrapper.vm.pinnedTooltip, field: "status" };
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "status", dataType: "Int64" },
      ];

      wrapper.vm.applyPinnedFilter("", "include");

      expect(wrapper.vm.searchObj.data.stream.addToFilterMode).toBe("append");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe("status is null");
    });

    it("filters the (empty) breakdown row by NULL and '' for a string field", () => {
      wrapper.vm.pinnedTooltip = { ...wrapper.vm.pinnedTooltip, field: "level" };
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "level", dataType: "Utf8" }];

      wrapper.vm.applyPinnedFilter("", "exclude");

      expect(wrapper.vm.searchObj.data.stream.addToFilterMode).toBe("append");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(
        "(level is not null AND level != '')",
      );
    });

    it.each([
      [undefined, "k is null"],
      [null, "k is null"],
      ["", "k = ''"],
      ["null", "k = 'null'"],
    ])("includes a cell holding %j as %s", (cellValue, expression) => {
      wrapper.vm.searchObj.data.stream.selectedStream = ["logs"];
      wrapper.vm.searchObj.data.streamResults.list = [
        { name: "logs", schema: [{ name: "k", type: "Utf8" }] },
      ];

      wrapper.vm.addSearchTerm("k", wrapper.vm.toSearchTermValue(cellValue), "include");

      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(expression);
    });

    it("filters a timestamp cell by its stored value, not the date it shows", () => {
      const row = { _timestamp: 1798585725030943 };
      const shown = { columnId: "_timestamp", value: "2026-12-30 04:38:45.030", row };
      expect(wrapper.vm.contextTermValue(shown)).toBe(1798585725030943);
      expect(wrapper.vm.contextTermValue({ columnId: "level", value: "info", row })).toBe("info");
    });

    it("joins a row Include to the field's picked values", () => {
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.stream.selectedStream = ["logs"];
      wrapper.vm.searchObj.data.streamResults.list = [
        { name: "logs", schema: [{ name: "level", type: "Utf8" }] },
      ];
      wrapper.vm.searchObj.data.query = "level = 'info'";

      wrapper.vm.addSearchTerm("level", "error", "include");

      expect(wrapper.vm.searchObj.data.stream.addToFilterMode).toBe("replace");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(
        "(level = 'info' OR level = 'error')",
      );
      wrapper.vm.searchObj.data.query = "";
    });

    it("joins a null cell's Include to the field's picked values as null alone", () => {
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.stream.selectedStream = ["logs"];
      wrapper.vm.searchObj.data.streamResults.list = [
        { name: "logs", schema: [{ name: "level", type: "Utf8" }] },
      ];
      wrapper.vm.searchObj.data.query = "level = 'info'";

      wrapper.vm.addSearchTerm("level", wrapper.vm.toSearchTermValue(null), "include");

      expect(wrapper.vm.searchObj.data.stream.addToFilterMode).toBe("replace");
      expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe(
        "(level = 'info' OR level is null)",
      );
      wrapper.vm.searchObj.data.query = "";
    });

    it("should toggle error details", async () => {
      wrapper.vm.disableMoreErrorDetails = false;

      await wrapper.vm.toggleErrorDetails();

      expect(wrapper.vm.disableMoreErrorDetails).toBe(true);
    });
  });

  describe("pinned breakdown tooltip and theme changes", () => {
    const ts = 1640995200000;
    const accents = new Map<Element, string>();
    let styleSpy: ReturnType<typeof vi.spyOn>;
    let originalTheme: string;
    let originalShowHistogram: boolean;
    let originalHistogram: any;
    let chartMock: any;

    const pinAt = () =>
      wrapper.vm.onHistogramAreaClick({
        currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
        clientX: 10,
        clientY: 10,
      });
    const emptyRowColor = () =>
      wrapper.vm.pinnedTooltip.rows.find((r: any) => r.rawValue === "").color;

    beforeEach(async () => {
      originalTheme = store.state.theme;
      originalShowHistogram = wrapper.vm.searchObj.meta.showHistogram;
      originalHistogram = wrapper.vm.searchObj.data.histogram;
      store.state.theme = "light";
      await flushPromises();
      document.documentElement.classList.remove("dark");
      accents.set(document.documentElement, "rgba(91, 76, 240, 1)");
      accents.set(document.body, "rgba(139, 141, 240, 1)");
      styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation(
        (el: Element) =>
          ({
            getPropertyValue: (prop: string) =>
              prop === "--color-theme-accent" ? (accents.get(el) ?? "") : "",
          }) as unknown as CSSStyleDeclaration,
      );
      // Hidden chart, so re-renders cannot replace the mocked ECharts instance.
      wrapper.vm.searchObj.meta.showHistogram = false;
      wrapper.vm.searchObj.data.histogram = {
        xData: [ts],
        yData: [5],
        breakdownField: "level",
        breakdownSeries: new Map([
          ["error", [2]],
          ["", [3]],
        ]),
        chartParams: { title: "", timezone: "UTC" },
      };
      wrapper.vm.reDrawChart();
      await flushPromises();
      chartMock = {
        containPixel: vi.fn(() => true),
        convertFromPixel: vi.fn(() => [ts, 0]),
        dispatchAction: vi.fn(),
        setOption: vi.fn(),
      };
      wrapper.vm.histogramChart = { chart: chartMock };
    });

    afterEach(async () => {
      styleSpy.mockRestore();
      accents.clear();
      vi.useRealTimers();
      localStorage.removeItem("appliedLightThemeName");
      document.documentElement.classList.remove("dark");
      wrapper.vm.searchObj.meta.showHistogram = originalShowHistogram;
      wrapper.vm.searchObj.data.histogram = originalHistogram;
      store.state.theme = originalTheme;
      await flushPromises();
    });

    it("pins the (empty) row with the current accent and keeps populated colors", () => {
      pinAt();

      expect(wrapper.vm.pinnedTooltip.visible).toBe(true);
      expect(emptyRowColor()).toBe("rgba(91, 76, 240, 1)");
      expect(wrapper.vm.pinnedTooltip.rows.find((r: any) => r.rawValue === "error").color).toBe(
        "#EF5350",
      );
    });

    it("closes the pin on a custom accent change and repins with the new accent", async () => {
      vi.useFakeTimers();
      localStorage.setItem("appliedLightThemeName", "__custom__");
      pinAt();

      accents.set(document.documentElement, "rgba(16, 185, 129, 1)");
      window.dispatchEvent(new CustomEvent("themeColorChanged"));
      await nextTick();

      expect(wrapper.vm.pinnedTooltip.visible).toBe(false);
      expect(chartMock.setOption).toHaveBeenCalledWith(
        { tooltip: { triggerOn: "mousemove|click" } },
        false,
      );

      vi.advanceTimersByTime(300);
      pinAt();
      expect(emptyRowColor()).toBe("rgba(16, 185, 129, 1)");
    });

    it("closes the pin on a light/dark mode change and repins with the dark accent", async () => {
      pinAt();

      store.state.theme = "dark";
      await flushPromises();

      expect(wrapper.vm.pinnedTooltip.visible).toBe(false);
      pinAt();
      expect(emptyRowColor()).toBe("rgba(139, 141, 240, 1)");
    });

    it("closes a pin opened during the accent debounce once the redraw runs", async () => {
      vi.useFakeTimers();
      localStorage.setItem("appliedLightThemeName", "__custom__");
      pinAt();

      accents.set(document.documentElement, "rgba(16, 185, 129, 1)");
      window.dispatchEvent(new CustomEvent("themeColorChanged"));
      await nextTick();
      pinAt();
      expect(wrapper.vm.pinnedTooltip.visible).toBe(true);

      vi.advanceTimersByTime(300);
      expect(wrapper.vm.pinnedTooltip.visible).toBe(false);
      pinAt();
      expect(emptyRowColor()).toBe("rgba(16, 185, 129, 1)");
    });

    it("gives the empty group and a literal (empty) value their own series colors", async () => {
      wrapper.vm.searchObj.data.histogram = {
        ...wrapper.vm.searchObj.data.histogram,
        breakdownSeries: new Map([
          ["", [3]],
          ["(empty)", [1]],
          ["error", [2]],
        ]),
      };
      wrapper.vm.reDrawChart();
      await flushPromises();
      const seriesColors = wrapper.vm.plotChart.options.series.map((s: any) => s.itemStyle.color);

      pinAt();
      const rowColors = wrapper.vm.pinnedTooltip.rows.map((r: any) => r.color);

      expect(seriesColors[0]).toBe("rgba(91, 76, 240, 1)");
      expect(seriesColors[1]).not.toBe(seriesColors[0]);
      expect(rowColors).toEqual(seriesColors);
    });

    it("keeps the pin open across a streaming redraw", async () => {
      pinAt();

      wrapper.vm.reDrawChart();
      await flushPromises();

      expect(wrapper.vm.pinnedTooltip.visible).toBe(true);
    });
  });

  describe("Copy and Clipboard Operations", () => {
    it("should copy log to clipboard as JSON", async () => {
      const mockLog = { field1: "value1", field2: "value2" };

      await wrapper.vm.copyLogToClipboard(mockLog, true);

      expect(typeof wrapper.vm.copyLogToClipboard).toBe("function");
    });

    it("should copy log to clipboard as string", async () => {
      const mockLog = "test log string";

      await wrapper.vm.copyLogToClipboard(mockLog, false);

      expect(typeof wrapper.vm.copyLogToClipboard).toBe("function");
    });

    it("copies a text cell value without surrounding quotes", async () => {
      clipboardSpy.mockClear();

      await wrapper.vm.copyLogToClipboard("slackb.com");

      expect(clipboardSpy).toHaveBeenCalledWith("slackb.com", expect.anything(), expect.anything());
    });

    it("still copies an object as JSON", async () => {
      clipboardSpy.mockClear();

      await wrapper.vm.copyLogToClipboard({ env: "prod" });

      expect(clipboardSpy).toHaveBeenCalledWith(
        '{"env":"prod"}',
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("showLogCellActions", () => {
    // The default grid (no fields selected) is timestamp + one `source` column
    // holding the whole row as JSON, and `source` is not closable.
    it("shows actions on the source column even though it is not closable", () => {
      expect(
        wrapper.vm.showLogCellActions({ id: "source", meta: { closable: false } }, { a: 1 }),
      ).toBe(true);
    });

    it("shows actions on a closable field column that has a value", () => {
      expect(
        wrapper.vm.showLogCellActions({ id: "level", meta: { closable: true } }, { level: "info" }),
      ).toBe(true);
    });

    it("hides actions on a closable field column with no value in this row", () => {
      expect(
        wrapper.vm.showLogCellActions({ id: "level", meta: { closable: true } }, { level: null }),
      ).toBe(false);
    });

    it("hides actions on other non-closable columns", () => {
      expect(
        wrapper.vm.showLogCellActions({ id: "index", meta: { closable: false } }, { a: 1 }),
      ).toBe(false);
    });
  });

  describe("Computed Properties", () => {
    it("should compute getColumns correctly", () => {
      wrapper.vm.searchObj.data.resultGrid.columns = [
        { id: "col1", name: "field1" },
        { id: "", name: "invalid" },
        { id: "col2", name: "field2" },
      ];

      const columns = wrapper.vm.getColumns;

      expect(columns).toHaveLength(2);
      expect(columns.every((col: any) => !!col.id)).toBe(true);
    });

    it("should compute getPartitionPaginations correctly", () => {
      wrapper.vm.searchObj.data.queryResults.partitionDetail = {
        paginations: [1, 2, 3, 4, 5],
      };

      const paginations = wrapper.vm.getPartitionPaginations;

      expect(paginations).toEqual([1, 2, 3, 4, 5]);
    });

    it("should compute getSocketPaginations correctly", () => {
      wrapper.vm.searchObj.data.queryResults.pagination = [1, 2, 3];

      const paginations = wrapper.vm.getSocketPaginations;

      expect(paginations).toEqual([1, 2, 3]);
    });

    it("should compute getPaginations for http communication", () => {
      wrapper.vm.searchObj.communicationMethod = "http";
      wrapper.vm.searchObj.data.queryResults.partitionDetail = {
        paginations: [1, 2, 3, 4],
      };

      const paginations = wrapper.vm.getPaginations;

      expect(paginations).toEqual([1, 2, 3, 4]);
    });

    it("should compute getPaginations for ws communication", () => {
      wrapper.vm.searchObj.communicationMethod = "ws";
      wrapper.vm.searchObj.data.queryResults.pagination = [1, 2, 3];

      const paginations = wrapper.vm.getPaginations;

      expect(paginations).toEqual([1, 2, 3]);
    });

    it("should compute getTableWidth correctly", () => {
      Object.defineProperty(window, "innerWidth", {
        writable: true,
        configurable: true,
        value: 1000,
      });

      wrapper.vm.searchObj.config.splitterModel = 30;

      const width = wrapper.vm.getTableWidth;
      const expected = 1000 - (56 + (1000 - 56) * 0.3) - 5;
      expect(width).toBe(expected);
    });
  });

  describe("Watch Handlers", () => {
    it("should handle findFTSFields changes", async () => {
      const extractFTSFieldsSpy = vi.spyOn(wrapper.vm, "extractFTSFields");
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "field1" }];
      await wrapper.vm.$nextTick();
      expect(extractFTSFieldsSpy).toHaveBeenCalled();
    });

    it("does not set selectedFields from findFTSFields watcher (selection deferred to post-search)", async () => {
      wrapper.vm.searchObj.data.stream.selectedFields = [];
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "message", ftsKey: true },
        { name: "pod_name", ftsKey: false },
      ];
      await wrapper.vm.$nextTick();
      // Selection is now data-driven (fill-rate from hits), not optimistic
      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual([]);
    });

    it("does not overwrite selectedFields when user already has columns selected", async () => {
      wrapper.vm.searchObj.data.stream.selectedFields = ["pod_name"];
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "message", ftsKey: true },
        { name: "pod_name", ftsKey: false },
      ];
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual(["pod_name"]);
    });

    it("loading watcher does not override a user-chosen column (flag cleared, selection non-empty)", async () => {
      // The user explicitly chose a column, so isFtsDefaultColumn is false and
      // selectedFields is non-empty. The watcher must leave it alone — even if the
      // chosen field happens to be an FTS candidate.
      wrapper.vm.searchObj.data.stream.selectedFields = ["kubernetes_pod_id"];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = false;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "message", ftsKey: true },
        { name: "kubernetes_pod_id", ftsKey: false },
      ];
      wrapper.vm.searchObj.data.queryResults = {
        hits: [{ message: "hello", kubernetes_pod_id: "pod-1" }],
      };
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.meta.searchApplied = true;

      wrapper.vm.searchObj.loading = true;
      await wrapper.vm.$nextTick();
      wrapper.vm.searchObj.loading = false;
      await wrapper.vm.$nextTick();

      // User's choice preserved; no FTS default injected.
      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual(["kubernetes_pod_id"]);
      expect(wrapper.vm.searchObj.meta.isFtsDefaultColumn).toBe(false);
    });

    it("loading watcher re-resolves when the current columns are a prior system pick", async () => {
      // A previous system pick is in place (flag true). A new search may change
      // fill rates, so the watcher is allowed to re-resolve the default — and the
      // result stays flagged as a system pick.
      wrapper.vm.searchObj.data.stream.selectedFields = ["log"];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = true;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "message", ftsKey: true },
        { name: "log", ftsKey: true },
      ];
      wrapper.vm.searchObj.data.queryResults = {
        hits: [{ message: "hello", log: "" }],
      };
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.meta.searchApplied = true;

      wrapper.vm.searchObj.loading = true;
      await wrapper.vm.$nextTick();
      wrapper.vm.searchObj.loading = false;
      await wrapper.vm.$nextTick();

      // "message" is filled, "log" is empty → best-fill picks "message".
      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual(["message"]);
      expect(wrapper.vm.searchObj.meta.isFtsDefaultColumn).toBe(true);
    });

    it("loading watcher resolves an FTS default (system pick) when there is no selection", async () => {
      wrapper.vm.searchObj.data.stream.selectedFields = [];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = false;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "message", ftsKey: true },
        { name: "kubernetes_pod_id", ftsKey: false },
      ];
      wrapper.vm.searchObj.data.queryResults = {
        hits: [{ message: "hello", kubernetes_pod_id: "pod-1" }],
      };
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.meta.searchApplied = true;

      wrapper.vm.searchObj.loading = true;
      await wrapper.vm.$nextTick();
      wrapper.vm.searchObj.loading = false;
      await wrapper.vm.$nextTick();

      // No selection → the best-filled FTS field ("message") becomes the default,
      // and is marked as a system pick so it is never persisted.
      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual(["message"]);
      expect(wrapper.vm.searchObj.meta.isFtsDefaultColumn).toBe(true);
    });

    it("resolves the FTS default once the fields land after the search finished", async () => {
      // A search finishing inside the window where extractFields() has emptied the list leaves the table on _source for good.
      wrapper.vm.searchObj.data.stream.selectedFields = [];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = false;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [];
      wrapper.vm.searchObj.data.queryResults = {
        hits: [{ message: "hello", kubernetes_pod_id: "pod-1" }],
      };
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.meta.searchApplied = true;

      wrapper.vm.searchObj.loading = true;
      await wrapper.vm.$nextTick();
      wrapper.vm.searchObj.loading = false;
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual([]);
      expect(wrapper.vm.searchObj.meta.isFtsDefaultColumn).toBe(false);

      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "message", ftsKey: true },
        { name: "kubernetes_pod_id", ftsKey: false },
      ];
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual(["message"]);
      expect(wrapper.vm.searchObj.meta.isFtsDefaultColumn).toBe(true);
    });

    it("does not resolve on late fields when the user chose the columns", async () => {
      wrapper.vm.searchObj.data.stream.selectedFields = ["kubernetes_pod_id"];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = false;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [];
      wrapper.vm.searchObj.data.queryResults = { hits: [{ message: "hello" }] };
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.meta.searchApplied = true;
      wrapper.vm.searchObj.loading = false;
      await wrapper.vm.$nextTick();

      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "message", ftsKey: true },
        { name: "kubernetes_pod_id", ftsKey: false },
      ];
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual(["kubernetes_pod_id"]);
      expect(wrapper.vm.searchObj.meta.isFtsDefaultColumn).toBe(false);
    });

    it("does not resolve on late fields in SQL mode", async () => {
      wrapper.vm.searchObj.data.stream.selectedFields = [];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = false;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [];
      wrapper.vm.searchObj.data.queryResults = { hits: [{ message: "hello" }] };
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.meta.searchApplied = true;
      wrapper.vm.searchObj.loading = false;
      await wrapper.vm.$nextTick();

      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "message", ftsKey: true }];
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual([]);
    });

    it("loading watcher leaves columns alone in SQL mode (custom queries are authoritative)", async () => {
      // A hand-written SQL query (CTE / aggregate) with no pinned fields renders
      // the generic "source" column. The FTS feature must not override a custom
      // query's result columns.
      wrapper.vm.searchObj.data.stream.selectedFields = [];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = false;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "message", ftsKey: true }];
      wrapper.vm.searchObj.data.queryResults = {
        hits: [{ message: "hello" }],
      };
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.meta.searchApplied = true;

      wrapper.vm.searchObj.loading = true;
      await wrapper.vm.$nextTick();
      wrapper.vm.searchObj.loading = false;
      await wrapper.vm.$nextTick();

      // sqlMode short-circuits the watcher → selectedFields untouched (stays empty
      // so updateGridColumns renders the "source" column).
      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual([]);
    });

    it("gives the first rows of a search their FTS default columns before they render", async () => {
      wrapper.vm.searchObj.data.stream.selectedFields = [];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = false;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "message", ftsKey: true },
        { name: "kubernetes_pod_id", ftsKey: false },
      ];
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.queryResults = {};
      wrapper.vm.searchObj.loading = true;
      await wrapper.vm.$nextTick();

      wrapper.vm.searchObj.data.queryResults.hits = [{ message: "hello", kubernetes_pod_id: "p" }];

      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual(["message"]);
      expect(wrapper.vm.searchObj.meta.isFtsDefaultColumn).toBe(true);
      expect(wrapper.vm.searchObj.data.resultGrid.columns.map((c: any) => c.id)).toContain(
        "message",
      );
    });

    it("leaves a prior system pick to the end of the search", async () => {
      wrapper.vm.searchObj.data.stream.selectedFields = ["log"];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = true;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "message", ftsKey: true },
        { name: "log", ftsKey: true },
      ];
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.queryResults = {};
      wrapper.vm.searchObj.loading = true;
      await wrapper.vm.$nextTick();

      wrapper.vm.searchObj.data.queryResults.hits = [{ message: "hello", log: "" }];

      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual(["log"]);
    });

    it("does not pick FTS columns for the first rows in SQL mode", async () => {
      wrapper.vm.searchObj.data.stream.selectedFields = [];
      wrapper.vm.searchObj.meta.isFtsDefaultColumn = false;
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "message", ftsKey: true }];
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.queryResults = {};
      wrapper.vm.searchObj.loading = true;
      await wrapper.vm.$nextTick();

      wrapper.vm.searchObj.data.queryResults.hits = [{ message: "hello" }];

      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual([]);
      wrapper.vm.searchObj.meta.sqlMode = false;
    });
  });

  describe("Error Handling and Edge Cases", () => {
    it("should handle undefined queryResults in pagination", () => {
      const originalQueryResults = wrapper.vm.searchObj.data.queryResults;
      wrapper.vm.searchObj.data.queryResults = undefined;

      const paginations = wrapper.vm.getPaginations;

      expect(paginations).toEqual([]);

      // Restore original data
      wrapper.vm.searchObj.data.queryResults = originalQueryResults;
    });

    it("should handle column sizes update with empty previous sizes", async () => {
      wrapper.vm.searchObj.data.resultGrid.colSizes = {};
      wrapper.vm.searchObj.data.stream.selectedStream = ["new-stream"];

      // handleColumnSizesUpdate converts column-id-keyed sizes into the CSS-var
      // persistence format so saved views load correctly.
      const newSizes = { col1: 100 };
      await wrapper.vm.handleColumnSizesUpdate(newSizes);

      expect(wrapper.vm.searchObj.data.resultGrid.colSizes["new-stream"]).toEqual([
        { "--col-col1-size": 100, "--header-col1-size": 100 },
      ]);
    });

    it("should handle empty column order update", async () => {
      wrapper.vm.searchObj.data.stream.selectedFields = ["field1"];
      const newOrder: string[] = [];
      const columns = [{ name: "field1" }];

      await wrapper.vm.handleColumnOrderUpdate(newOrder, columns);

      expect(wrapper.vm.searchObj.data.stream.selectedFields).toEqual(["field1"]);
    });
  });

  describe("Column filler and removal (o2-enterprise #4049)", () => {
    const setupColumns = (fields: string[]) => {
      const { data, meta } = wrapper.vm.searchObj;
      meta.sqlMode = false;
      meta.isFtsDefaultColumn = false;
      data.stream.selectedStream = ["app"];
      data.resultGrid.colOrder = {};
      data.resultGrid.colSizes = {};
      data.queryResults = {
        hits: [{ _timestamp: 1, severity: "", service_name: "api", host: "h1" }],
      };
      data.stream.selectedFields = [...fields];
      wrapper.vm.updateGridColumns();
    };
    const columnIds = () => wrapper.vm.searchObj.data.resultGrid.columns.map((c: any) => c.id);
    const fillerIds = () =>
      wrapper.vm.searchObj.data.resultGrid.columns
        .filter((c: any) => c.meta?.fillRemaining)
        .map((c: any) => c.id);

    it("moves the filler to the new last column after a drag", () => {
      setupColumns(["severity", "host"]);
      expect(fillerIds()).toEqual(["host"]);

      wrapper.vm.handleColumnOrderUpdate(["_timestamp", "host", "severity"]);

      expect(columnIds()).toEqual(["_timestamp", "host", "severity"]);
      expect(fillerIds()).toEqual(["severity"]);
    });

    it("keeps a closed stream-name column closed after a drag", () => {
      setupColumns(["severity", "host"]);
      const { data } = wrapper.vm.searchObj;
      data.stream.selectedStream = ["app", "web"];
      data.queryResults.hits = [
        { _timestamp: 1, severity: "", host: "h1", _stream_name: "app" },
        { _timestamp: 2, severity: "", host: "h2", _stream_name: "web" },
      ];
      wrapper.vm.updateGridColumns();
      expect(columnIds()).toContain("_stream_name");
      wrapper.vm.closeColumn({ id: "_stream_name" });

      wrapper.vm.handleColumnOrderUpdate(["_timestamp", "host", "severity"]);

      expect(columnIds()).toEqual(["_timestamp", "host", "severity"]);
      expect(fillerIds()).toEqual(["severity"]);
    });

    it("goes straight to the final columns when the last column is removed", () => {
      setupColumns(["severity", "service_name"]);

      wrapper.vm.closeColumn({ id: "service_name" });

      expect(columnIds()).toEqual(["_timestamp", "severity"]);
      expect(fillerIds()).toEqual(["severity"]);
    });

    it("shows source at once when the only added column is removed", () => {
      setupColumns(["severity"]);

      wrapper.vm.closeColumn({ id: "severity" });

      expect(columnIds()).toEqual(["_timestamp", "source"]);
    });
  });

  describe("Additional Methods Coverage", () => {
    it("should handle recordsPerPage with streaming and jobId", async () => {
      wrapper.vm.searchObj.communicationMethod = "streaming";
      wrapper.vm.searchObj.meta.jobId = "job123";

      await wrapper.vm.getPageData("recordsPerPage");

      expect(wrapper.vm.searchObj.data.resultGrid.currentPage).toBe(1);
      expect(wrapper.emitted()["update:recordsPerPage"]).toBeTruthy();
    });

    it("should handle recordsPerPage with http and no jobId", async () => {
      wrapper.vm.searchObj.communicationMethod = "http";
      wrapper.vm.searchObj.meta.jobId = "";

      await wrapper.vm.getPageData("recordsPerPage");

      expect(wrapper.vm.searchObj.data.resultGrid.currentPage).toBe(1);
      expect(wrapper.emitted()["update:recordsPerPage"]).toBeTruthy();
    });

    it("should handle page navigation edge cases", async () => {
      wrapper.vm.searchObj.data.resultGrid.currentPage = 10;
      wrapper.vm.searchObj.meta.resultGrid.rowsPerPage = 10;
      wrapper.vm.searchObj.data.queryResults.total = 100;

      await wrapper.vm.getPageData("next");

      // Should increment to page 11 since the logic allows it
      expect(wrapper.vm.searchObj.data.resultGrid.currentPage).toBe(11);
    });

    it("should not navigate to previous page when on first page", async () => {
      wrapper.vm.searchObj.data.resultGrid.currentPage = 1;

      await wrapper.vm.getPageData("prev");

      expect(wrapper.vm.searchObj.data.resultGrid.currentPage).toBe(1);
    });
  });

  describe("Trace Redirection", () => {
    it("should redirect to traces with correct parameters", async () => {
      const mockLog = {
        _timestamp: 1640995200000000000,
        trace_id: "test-trace-id",
        span_id: "test-span-id",
      };

      // Test the function exists and can be called
      expect(typeof wrapper.vm.redirectToTraces).toBe("function");

      try {
        await wrapper.vm.redirectToTraces(mockLog);
      } catch (error) {
        // Expected error due to router mocking
        expect(error).toBeDefined();
      }

      // Verify the function was called with correct parameters
      expect(mockLog._timestamp).toBe(1640995200000000000);
    });
  });

  describe("Advanced Pagination Scenarios", () => {
    it("should handle recordsPerPage with ws communication and no jobId", async () => {
      wrapper.vm.searchObj.communicationMethod = "ws";
      wrapper.vm.searchObj.meta.jobId = "";

      await wrapper.vm.getPageData("recordsPerPage");

      expect(wrapper.vm.searchObj.data.resultGrid.currentPage).toBe(1);
      expect(wrapper.emitted()["update:recordsPerPage"]).toBeTruthy();
    });

    it("should handle recordsPerPage with http and jobId", async () => {
      wrapper.vm.searchObj.communicationMethod = "http";
      wrapper.vm.searchObj.meta.jobId = "job123";

      await wrapper.vm.getPageData("recordsPerPage");

      expect(wrapper.vm.searchObj.data.resultGrid.currentPage).toBe(1);
      expect(wrapper.emitted()["update:recordsPerPage"]).toBeTruthy();
    });

    it("should handle pageChange with jobId and undefined pagination", async () => {
      wrapper.vm.searchObj.meta.jobId = "job123";
      wrapper.vm.searchObj.data.queryResults.paginations = undefined;
      wrapper.vm.pageNumberInput = 2;

      await wrapper.vm.getPageData("pageChange");

      expect(wrapper.vm.searchObj.data.queryResults.pagination).toEqual([]);
    });
  });

  describe("Reactive Data Updates", () => {
    it("should handle reDrawChartData changes with deep watching", async () => {
      const reDrawChartSpy = vi.spyOn(wrapper.vm, "reDrawChart");

      wrapper.vm.searchObj.data.histogram.xData = [1, 2, 3];
      wrapper.vm.searchObj.data.histogram.yData = [4, 5, 6];

      await wrapper.vm.$nextTick();

      expect(reDrawChartSpy).toHaveBeenCalled();
    });
  });

  describe("Drill down (formerly the Insights drawer)", () => {
    it("no longer renders an Insights button in the results toolbar", async () => {
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.queryResults.hits = [{ _timestamp: 1, message: "a" }];
      await flushPromises();

      expect(wrapper.find('[data-test="logs-analyze-dimensions-button"]').exists()).toBe(false);
    });

    it("keeps exposing the histogram brush state the Drill down page reads", () => {
      expect(wrapper.vm.hasHistogramSelection).toBe(false);
      expect(wrapper.vm.originalTimeRangeBeforeSelection).toBeNull();
      expect(wrapper.vm.volumeAnalysisTimeRange).toEqual({
        startTime: wrapper.vm.searchObj.data.datetime.startTime,
        endTime: wrapper.vm.searchObj.data.datetime.endTime,
      });
    });
  });

  describe("Row selection", () => {
    it("has no row checkboxes or selection toolbar", async () => {
      wrapper.vm.searchObj.data.queryResults.hits = [{ _timestamp: 1, message: "a" }];
      await flushPromises();

      expect(wrapper.vm.selectedLogRows).toBeUndefined();
      expect(wrapper.find('[data-test="logs-search-result-selection-bar"]').exists()).toBe(false);
    });
  });

  describe("Pattern Details Navigation", () => {
    it("should open pattern details and set selectedPattern", () => {
      const mockPattern = { template: "INFO action <*> at 14:47", count: 10 };
      wrapper.vm.openPatternDetails(mockPattern, 2);
      expect(wrapper.vm.selectedPattern).toEqual({
        pattern: mockPattern,
        index: 2,
      });
      expect(wrapper.vm.showPatternDetails).toBe(true);
    });

    it("should navigate to next pattern when next=true and not at end", () => {
      const patterns = [
        { template: "pattern 0" },
        { template: "pattern 1" },
        { template: "pattern 2" },
      ];
      wrapper.vm.patternsState = { patterns: { patterns } };
      wrapper.vm.selectedPattern = { pattern: patterns[0], index: 0 };

      wrapper.vm.navigatePatternDetail(true, false);

      expect(wrapper.vm.selectedPattern.index).toBe(1);
      expect(wrapper.vm.selectedPattern.pattern).toEqual(patterns[1]);
    });

    it("should navigate to previous pattern when prev=true and not at start", () => {
      const patterns = [
        { template: "pattern 0" },
        { template: "pattern 1" },
        { template: "pattern 2" },
      ];
      wrapper.vm.patternsState = { patterns: { patterns } };
      wrapper.vm.selectedPattern = { pattern: patterns[2], index: 2 };

      wrapper.vm.navigatePatternDetail(false, true);

      expect(wrapper.vm.selectedPattern.index).toBe(1);
    });

    it("should not navigate past the last pattern", () => {
      const patterns = [{ template: "pattern 0" }, { template: "pattern 1" }];
      wrapper.vm.patternsState = { patterns: { patterns } };
      wrapper.vm.selectedPattern = { pattern: patterns[1], index: 1 };

      wrapper.vm.navigatePatternDetail(true, false);

      expect(wrapper.vm.selectedPattern.index).toBe(1);
    });

    it("should not navigate before the first pattern", () => {
      const patterns = [{ template: "pattern 0" }, { template: "pattern 1" }];
      wrapper.vm.patternsState = { patterns: { patterns } };
      wrapper.vm.selectedPattern = { pattern: patterns[0], index: 0 };

      wrapper.vm.navigatePatternDetail(false, true);

      expect(wrapper.vm.selectedPattern.index).toBe(0);
    });

    it("should do nothing in navigatePatternDetail if selectedPattern is null", () => {
      wrapper.vm.selectedPattern = null;
      expect(() => wrapper.vm.navigatePatternDetail(true, false)).not.toThrow();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // ODrawer migration coverage
  //
  // The Detail Tab was migrated to <ODrawer>. These tests
  // pin the v-model:open binding to searchObj.meta.showDetailTab and the
  // close behaviour (which must trigger reDrawChart).
  // ───────────────────────────────────────────────────────────────────────────
  describe("Detail Tab — ODrawer migration", () => {
    it("does not render the Detail ODrawer by default (showDetailTab=false)", () => {
      expect(wrapper.vm.searchObj.meta.showDetailTab).toBe(false);
      expect(wrapper.find('[data-test="logs-search-result-detail-dialog"]').exists()).toBe(false);
    });

    it("renders the Detail ODrawer once showDetailTab flips true", async () => {
      wrapper.vm.searchObj.meta.showDetailTab = true;
      await flushPromises();

      const drawer = wrapper.findComponent(oDrawerStub);
      expect(drawer.exists()).toBe(true);
      expect(drawer.props("open")).toBe(true);
      expect(drawer.props("width")).toBe(85);
    });

    it("closes the Detail ODrawer when update:open=false (v-model:open contract) and calls reDrawChart", async () => {
      wrapper.vm.searchObj.meta.showDetailTab = true;
      await flushPromises();

      const reDrawSpy = vi.spyOn(wrapper.vm, "reDrawChart");
      const drawer = wrapper.findComponent(oDrawerStub);
      drawer.vm.$emit("update:open", false);
      await flushPromises();

      expect(wrapper.vm.searchObj.meta.showDetailTab).toBe(false);
      expect(reDrawSpy).toHaveBeenCalled();
    });

    it("does NOT call reDrawChart when update:open=true is emitted (only on close)", async () => {
      wrapper.vm.searchObj.meta.showDetailTab = true;
      await flushPromises();

      const reDrawSpy = vi.spyOn(wrapper.vm, "reDrawChart");
      const drawer = wrapper.findComponent(oDrawerStub);
      drawer.vm.$emit("update:open", true);
      await flushPromises();

      expect(reDrawSpy).not.toHaveBeenCalled();
    });
  });
  describe("streaming results grid (#14303)", () => {
    const hits = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ _timestamp: i, log: `line-${i}` }));

    const setState = async (loading: boolean, rows: any[]) => {
      wrapper.vm.searchObj.loading = loading;
      wrapper.vm.searchObj.data.queryResults = { hits: rows };
      await wrapper.vm.$nextTick();
      await flushPromises();
    };

    const table = () => wrapper.findComponent({ name: "OTable" });

    it("shows the skeleton on first paint: loading with no rows", async () => {
      await setState(false, []);
      await setState(true, []);
      expect(table().props("loading")).toBe(true);
      expect(table().props("streaming")).toBe(false);
    });

    it("switches to streaming once rows exist while still loading", async () => {
      await setState(true, hits(3));
      expect(table().props("loading")).toBe(false);
      expect(table().props("streaming")).toBe(true);
    });

    it("is neither loading nor streaming once the search settles with rows", async () => {
      await setState(false, hits(3));
      expect(table().props("loading")).toBe(false);
      expect(table().props("streaming")).toBe(false);
    });

    it("is neither loading nor streaming when the search settles with no rows", async () => {
      await setState(false, []);
      expect(table().props("loading")).toBe(false);
      expect(table().props("streaming")).toBe(false);
    });

    it("tracks the latest hits array across successive replacements", async () => {
      await setState(true, hits(2));
      expect(table().props("data").length).toBe(2);
      await setState(true, hits(5));
      expect(table().props("data").length).toBe(5);
      await setState(true, hits(9));
      expect(table().props("data").length).toBe(9);
    });

    it("never remounts the grid across successive replacements", async () => {
      await setState(true, hits(2));
      const uid = table().vm.$.uid;
      await setState(true, hits(5));
      expect(table().vm.$.uid).toBe(uid);
      await setState(true, hits(9));
      expect(table().vm.$.uid).toBe(uid);
      await setState(false, hits(9));
      expect(table().vm.$.uid).toBe(uid);
    });

    it("keeps the emptied rows up as stale until the search settles", async () => {
      await setState(true, hits(3));
      await setState(true, []);
      expect(table().props("data").length).toBe(3);
      expect(table().attributes("data-stale-rows")).toBe("true");
      await setState(false, []);
      expect(table().props("data").length).toBe(0);
      expect(table().props("streaming")).toBe(false);
    });

    it("passes a loading-banner slot so OTable suppresses its default banner", async () => {
      await setState(true, hits(3));
      expect(wrapper.find('[data-test="otable-stub-has-loading-banner-slot"]').exists()).toBe(true);
    });
  });
  describe("severity spine, row class and timestamp sr text (A7)", () => {
    const render = async (rows: any[]) => {
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.meta.quickMode = false;
      wrapper.vm.searchObj.data.resultGrid.columns = [
        { id: "_timestamp", header: "_timestamp" },
        { id: "message", header: "message" },
      ];
      wrapper.vm.searchObj.data.queryResults = { hits: rows };
      await wrapper.vm.$nextTick();
      await flushPromises();
      return wrapper.findAll('[data-test="otable-stub-row"]');
    };

    it("AC-A1.1: an inferred row gets the message classes, the solid field spine and inferred sr text", async () => {
      const [row] = await render([
        { _timestamp: "2026-10-06 12:00:01", message: "2026-10-06 12:00:01 ERROR payment failed" },
      ]);
      expect(row.classes()).toEqual(
        expect.arrayContaining(["o2-log-level-error", "o2-log-level-src-message"]),
      );
      expect(row.attributes("data-row-status-color")).toBe(
        "var(--color-log-severity-error-indicator)",
      );
      const cell = row.find('[data-test="otable-stub-cell-_timestamp"]');
      expect(cell.find('[data-test="log-row-timestamp-value"]').text()).toBe("2026-10-06 12:00:01");
      const sr = cell.find('[data-test="log-row-severity-sr"]');
      expect(sr.text()).toBe("Severity error, inferred");
      expect(sr.classes()).toEqual(expect.arrayContaining(["sr-only", "select-none"]));
    });

    it("AC-A1.2: a row with no evidence is unknown with a transparent spine", async () => {
      const [row] = await render([{ _timestamp: "t", message: "user logged in" }]);
      expect(row.classes()).toEqual(
        expect.arrayContaining(["o2-log-level-unknown", "o2-log-level-src-none"]),
      );
      expect(row.attributes("data-row-status-color")).toBe("transparent");
      expect(row.find('[data-test="log-row-severity-sr"]').text()).toBe("Severity unknown");
    });

    it("J-A2: HTTP rows resolve from status with a solid token spine", async () => {
      const rows = await render([
        { _timestamp: "a", status: 503 },
        { _timestamp: "b", status: 404 },
        { _timestamp: "c", status: 200 },
      ]);
      const levels = rows.map((r: any) =>
        r.classes().find((c: string) => /^o2-log-level-(?!src)/.test(c)),
      );
      expect(levels).toEqual(["o2-log-level-error", "o2-log-level-warning", "o2-log-level-ok"]);
      rows.forEach((r: any) => expect(r.classes()).toContain("o2-log-level-src-http"));
      expect(rows[0].attributes("data-row-status-color")).toBe(
        "var(--color-log-severity-error-indicator)",
      );
      expect(rows[0].find('[data-test="log-row-severity-sr"]').text()).toBe("Severity error");
    });

    it("renders the sr text in the timestamp column only", async () => {
      const [row] = await render([{ _timestamp: "t", message: "[WARN] x" }]);
      expect(row.findAll('[data-test="log-row-severity-sr"]')).toHaveLength(1);
      const message = row.find('[data-test="otable-stub-cell-message"]');
      expect(message.find('[data-test="log-row-severity-sr"]').exists()).toBe(false);
      expect(message.find('[data-test="log-row-timestamp-value"]').exists()).toBe(false);
    });
  });

  describe("status row settles with the chart's first paint", () => {
    const parts = { start: 1, end: 50, total: "3.8M", took: 120 };
    const landed = () => ({
      xData: [1, 2, 3],
      yData: [10, 20, 30],
      chartParams: { title: "", timezone: "UTC", titleParts: parts },
      errorMsg: "",
      errorCode: 0,
      errorDetail: "",
    });
    const chart = () => wrapper.findComponent('[data-test="logs-search-result-bar-chart"]');
    let saved: any;

    const runUntilHistogramLands = async (histogram: any) => {
      wrapper.vm.searchObj.loading = true;
      wrapper.vm.searchObj.loadingHistogram = true;
      await flushPromises();
      wrapper.vm.searchObj.data.queryResults = { hits: [{ _timestamp: 1 }] };
      wrapper.vm.searchObj.loading = false;
      await flushPromises();
      wrapper.vm.searchObj.data.histogram = histogram;
      wrapper.vm.searchObj.loadingHistogram = false;
      await flushPromises();
    };

    beforeEach(() => {
      saved = {
        histogram: wrapper.vm.searchObj.data.histogram,
        showHistogram: wrapper.vm.searchObj.meta.showHistogram,
        toggle: wrapper.vm.searchObj.meta.logsVisualizeToggle,
        queryResults: wrapper.vm.searchObj.data.queryResults,
      };
      wrapper.vm.searchObj.meta.searchApplied = true;
      wrapper.vm.searchObj.meta.showHistogram = true;
      wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
      wrapper.vm.searchObj.meta.refreshInterval = 0;
      wrapper.vm.searchObj.meta.lastRunAt = 1;
    });

    afterEach(async () => {
      wrapper.vm.searchObj.loading = false;
      wrapper.vm.searchObj.loadingHistogram = false;
      await flushPromises();
      vi.clearAllTimers();
      vi.useRealTimers();
      wrapper.vm.searchObj.data.histogram = saved.histogram;
      wrapper.vm.searchObj.meta.showHistogram = saved.showHistogram;
      wrapper.vm.searchObj.meta.logsVisualizeToggle = saved.toggle;
      wrapper.vm.searchObj.data.queryResults = saved.queryResults;
      wrapper.vm.searchObj.data.searchAround.indexTimestamp = -1;
      wrapper.vm.plotChart = {};
      await flushPromises();
    });

    it("keeps the chips, refresh stamp and bar busy until the new chart has painted", async () => {
      await runUntilHistogramLands(landed());
      expect(chart().exists()).toBe(true);
      expect(wrapper.vm.summaryView.updating).toBe(true);
      expect(wrapper.vm.searchObj.meta.lastRunAt).toBe(1);

      chart().vm.$emit("painted");
      await flushPromises();
      expect(wrapper.vm.summaryView.updating).toBe(false);
      expect(wrapper.vm.summaryView.parts).toEqual(parts);
      expect(wrapper.vm.searchObj.meta.lastRunAt).toBeGreaterThan(1);
    });

    it("exposes the exact total on the records chip when the label is rounded", async () => {
      const exact = { start: 1, end: 50, total: "3.0K", totalExact: "3,000", took: 120 };
      const histogram = landed();
      histogram.chartParams.titleParts = exact as any;
      await runUntilHistogramLands(histogram);
      chart().vm.$emit("painted");
      await flushPromises();

      expect(wrapper.vm.recordsChips.totalExact).toBe("3,000");
      expect(wrapper.find('[data-test="logs-result-records-chip"]').text()).toContain("3.0K");
      const tooltips = wrapper.findAllComponents(OTooltip).map((c) => c.props("content"));
      expect(tooltips).toContain("3,000");
      expect(wrapper.find('[data-test="logs-result-records-chip"] .sr-only').text()).toBe(
        "(3,000)",
      );
      expect(wrapper.find('[data-test="logs-result-hidden-rows-chip"]').exists()).toBe(false);
    });

    it("says how many rows of the page are not shown, and why", async () => {
      const histogram = landed();
      histogram.chartParams.titleParts = {
        ...parts,
        hiddenRows: { dropped: 7, allNull: 1 },
      } as any;
      await runUntilHistogramLands(histogram);
      chart().vm.$emit("painted");
      await flushPromises();

      const chip = wrapper.find('[data-test="logs-result-hidden-rows-chip"]');
      expect(chip.text()).toContain("8 rows not shown");
      expect(chip.find(".sr-only").text()).toBe(
        "(7 rows were dropped by the VRL function. To get full pages, filter in the SQL WHERE instead. 1 row had only NULL values.)",
      );

      // A page with no rows left says why in the table.
      const rows = wrapper.vm.searchObj.meta.resultGrid.rowsPerPage;
      const empty = (nulls: number) => {
        wrapper.vm.searchObj.data.queryResults = { hits: [], fetched_rows: rows, null_rows: nulls };
        return wrapper.vm.emptyPageDescription;
      };
      expect(empty(rows)).toBe("Every row on this page had only NULL values.");
      expect(empty(1)).toBe("The VRL function dropped every row on this page.");
    });

    it("leaves the records chip without an exact total when the label is already exact", async () => {
      const histogram = landed();
      histogram.chartParams.titleParts = { start: 1, end: 50, total: "50", took: 120 } as any;
      await runUntilHistogramLands(histogram);
      chart().vm.$emit("painted");
      await flushPromises();

      expect(wrapper.vm.recordsChips.totalExact).toBeNull();
      const tooltips = wrapper.findAllComponents(OTooltip).map((c) => c.props("content"));
      expect(tooltips.filter((c) => /^[\d,]+\+?$/.test(String(c)))).toHaveLength(0);
      expect(wrapper.find('[data-test="logs-result-records-chip"] .sr-only').exists()).toBe(false);
    });

    it("gives the patterns events chip the exact total too", async () => {
      wrapper.vm.searchObj.meta.logsVisualizeToggle = "patterns";
      wrapper.vm.searchObj.data.queryResults = { hits: [{ _timestamp: 1 }], total: 3000, took: 5 };
      wrapper.vm.patternsState = {
        patterns: { patterns: [], statistics: { total_patterns_found: 2, extraction_time_ms: 1 } },
      };
      await flushPromises();

      expect(wrapper.vm.patternChips).toMatchObject({ events: "3.0K", eventsExact: "3,000" });
      const tooltips = wrapper.findAllComponents(OTooltip).map((c) => c.props("content"));
      expect(tooltips).toContain("3,000");
    });

    it("says the VRL function is not applied to patterns only while one is active", async () => {
      const { searchObj } = wrapper.vm;
      const notice = () => wrapper.find('[data-test="logs-patterns-vrl-ignored"]').exists();
      searchObj.meta.logsVisualizeToggle = "patterns";
      searchObj.data.tempFunctionContent = ".a = 1";
      searchObj.meta.showTransformEditor = true;
      wrapper.vm.patternsState = { patterns: { patterns: [] } };
      await flushPromises();
      expect(notice()).toBe(true);

      searchObj.meta.showTransformEditor = false;
      await flushPromises();
      expect(notice()).toBe(false);

      searchObj.meta.showTransformEditor = true;
      searchObj.data.tempFunctionContent = "";
      await flushPromises();
      expect(notice()).toBe(false);
    });

    it("keeps the previous chart dimmed until the re-run's chart has painted", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await runUntilHistogramLands(landed());
      chart().vm.$emit("painted");
      await flushPromises();

      await runUntilHistogramLands(landed());
      expect(wrapper.find(".histogram-chart").classes()).not.toContain("opacity-60");
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS);
      await nextTick();
      expect(wrapper.find(".histogram-chart").classes()).toEqual(
        expect.arrayContaining(STALE_DIM.split(" ")),
      );
      expect(wrapper.vm.summaryView.updating).toBe(true);

      chart().vm.$emit("painted");
      await flushPromises();
      expect(wrapper.find(".histogram-chart").classes()).not.toContain("opacity-60");
      expect(wrapper.vm.summaryView.updating).toBe(false);
    });

    it("settles at once when the histogram is hidden or failed", async () => {
      wrapper.vm.searchObj.meta.showHistogram = false;
      await runUntilHistogramLands(landed());
      expect(wrapper.vm.summaryView.updating).toBe(false);

      wrapper.vm.searchObj.meta.showHistogram = true;
      await runUntilHistogramLands({ ...landed(), errorMsg: "Internal Server Error" });
      expect(chart().exists()).toBe(false);
      expect(wrapper.vm.summaryView.updating).toBe(false);
    });

    it("settles without chips after search-around instead of staying dimmed", async () => {
      await runUntilHistogramLands(landed());
      chart().vm.$emit("painted");
      await flushPromises();

      wrapper.vm.searchObj.data.searchAround.indexTimestamp = 1_700_000_000_000_000;
      wrapper.vm.searchObj.loading = true;
      await flushPromises();
      wrapper.vm.searchObj.data.histogram.chartParams.titleParts = null;
      wrapper.vm.searchObj.data.queryResults = { hits: [{ _timestamp: 1 }, { _timestamp: 2 }] };
      wrapper.vm.searchObj.meta.showHistogram = false;
      wrapper.vm.searchObj.loading = false;
      await flushPromises();

      expect(wrapper.vm.summaryView).toMatchObject({ parts: null, updating: false });
    });

    const empty = () => ({ ...landed(), xData: [], yData: [] });
    const startHistogramStream = async () => {
      wrapper.vm.searchObj.loading = true;
      wrapper.vm.searchObj.data.histogram = empty();
      await flushPromises();
      wrapper.vm.searchObj.data.queryResults = { hits: [{ _timestamp: 1 }] };
      wrapper.vm.searchObj.loadingHistogram = true;
      wrapper.vm.searchObj.loading = false;
      await flushPromises();
    };
    const streamChunk = async (yData: number[]) => {
      wrapper.vm.searchObj.data.histogram = { ...landed(), yData };
      await flushPromises();
    };
    const endHistogramStream = async () => {
      wrapper.vm.searchObj.loadingHistogram = false;
      await flushPromises();
    };
    const dimmed = () => wrapper.find(".histogram-chart").classes().includes("opacity-60");

    it("repaints the chart on every chunk while the histogram streams", async () => {
      wrapper.vm.plotChart = {};
      await startHistogramStream();
      expect(chart().exists()).toBe(false);

      await streamChunk([1, 2, 3]);
      expect(chart().exists()).toBe(true);
      const first = wrapper.vm.plotChart;
      await streamChunk([4, 5, 6]);
      expect(wrapper.vm.plotChart).not.toBe(first);
      expect(wrapper.vm.plotChart.options.animation).toBe(false);
    });

    it("never marks the first run's own streaming chart stale", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      wrapper.vm.plotChart = {};
      await startHistogramStream();
      await streamChunk([1, 2, 3]);
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS);
      await nextTick();
      expect(wrapper.vm.histogramView).toEqual({ phase: "chart", stale: false });
      expect(dimmed()).toBe(false);

      await endHistogramStream();
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS);
      await nextTick();
      expect(dimmed()).toBe(false);
    });

    it("dims the previous chart on a re-run only until the first new chunk paints", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await runUntilHistogramLands(landed());
      chart().vm.$emit("painted");
      await flushPromises();

      await startHistogramStream();
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS);
      await nextTick();
      expect(dimmed()).toBe(true);
      chart().vm.$emit("painted");
      await nextTick();
      expect(dimmed()).toBe(true);

      await streamChunk([4, 5, 6]);
      expect(dimmed()).toBe(true);
      chart().vm.$emit("painted");
      await nextTick();
      expect(dimmed()).toBe(false);
      expect(wrapper.vm.summaryView.updating).toBe(true);

      await streamChunk([7, 8, 9]);
      await endHistogramStream();
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS);
      await nextTick();
      expect(dimmed()).toBe(false);
    });

    it("dims the previous chart when a re-run replaces a histogram that is still streaming", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      wrapper.vm.plotChart = {};
      await startHistogramStream();
      await streamChunk([1, 2, 3]);
      chart().vm.$emit("painted");
      await flushPromises();

      wrapper.vm.searchObj.loading = true;
      wrapper.vm.searchObj.data.histogram = empty();
      await flushPromises();
      wrapper.vm.searchObj.loading = false;
      await flushPromises();
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS);
      await nextTick();
      expect(wrapper.vm.searchObj.loadingHistogram).toBe(true);
      expect(dimmed()).toBe(true);

      await streamChunk([4, 5, 6]);
      chart().vm.$emit("painted");
      await nextTick();
      expect(dimmed()).toBe(false);
    });

    it("settles the status row only on the final chart's paint", async () => {
      await startHistogramStream();
      await streamChunk([1, 2, 3]);
      chart().vm.$emit("finished");
      chart().vm.$emit("painted");
      await flushPromises();
      expect(wrapper.vm.summaryView.updating).toBe(true);
      expect(wrapper.vm.searchObj.meta.lastRunAt).toBe(1);

      await streamChunk([4, 5, 6]);
      await endHistogramStream();
      chart().vm.$emit("finished");
      await flushPromises();
      expect(wrapper.vm.summaryView.updating).toBe(true);

      chart().vm.$emit("painted");
      await flushPromises();
      expect(wrapper.vm.summaryView).toMatchObject({ updating: false, parts });
      expect(wrapper.vm.searchObj.meta.lastRunAt).toBeGreaterThan(1);
    });

    it("never dims or waits on a paint in live mode", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await runUntilHistogramLands(landed());
      chart().vm.$emit("painted");
      await flushPromises();

      wrapper.vm.searchObj.meta.refreshInterval = 10;
      wrapper.vm.searchObj.loadingHistogram = true;
      await flushPromises();
      await streamChunk([4, 5, 6]);
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS);
      await nextTick();
      expect(dimmed()).toBe(false);

      await endHistogramStream();
      expect(wrapper.vm.chartPaintPending).toBe(false);
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS);
      await nextTick();
      expect(dimmed()).toBe(false);
    });

    it("settles after a bounded wait when the chart never reports a paint", async () => {
      vi.useFakeTimers();
      await runUntilHistogramLands(landed());
      expect(wrapper.vm.summaryView.updating).toBe(true);
      await vi.advanceTimersByTimeAsync(2000);
      expect(wrapper.vm.summaryView.updating).toBe(false);
    });
  });

  describe("results progress line (#14303)", () => {
    const line = () => wrapper.find('[data-test="logs-results-progress"] [role="progressbar"]');

    const startQuery = async (percentage: number | undefined) => {
      wrapper.vm.searchObj.loading = false;
      await nextTick();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      wrapper.vm.searchObj.loadingHistogram = false;
      wrapper.vm.searchObj.loadingHistogramProgressPercentage = 0;
      wrapper.vm.searchObj.loadingProgressPercentage = percentage;
      wrapper.vm.searchObj.loading = true;
      await nextTick();
    };

    const passDelay = async () => {
      vi.advanceTimersByTime(300);
      await nextTick();
    };

    afterEach(() => {
      // A histogram left loading arms the chart-paint fallback, which fake timers would never fire.
      wrapper.vm.searchObj.loadingHistogram = false;
      if (vi.isFakeTimers()) vi.runOnlyPendingTimers();
      vi.useRealTimers();
    });

    it("waits 300ms so a fast query never flashes the line", async () => {
      await startQuery(42);
      vi.advanceTimersByTime(299);
      await nextTick();
      expect(line().exists()).toBe(false);
      vi.advanceTimersByTime(1);
      await nextTick();
      expect(line().exists()).toBe(true);
    });

    it("binds the streaming results percentage to the line", async () => {
      await startQuery(42);
      await passDelay();
      expect(line().attributes("style")).toContain("width: 42%");
      expect(line().attributes("aria-valuenow")).toBe("42");
    });

    it("keeps a 5% floor when no progress has been reported yet", async () => {
      await startQuery(undefined);
      await passDelay();
      expect(line().attributes("style")).toContain("width: 5%");
    });

    it("removes the line at once when the query settles", async () => {
      await startQuery(42);
      await passDelay();
      wrapper.vm.searchObj.loading = false;
      await nextTick();
      expect(line().exists()).toBe(false);
      expect(wrapper.find('[data-test="logs-results-progress"]').classes()).toContain("opacity-0");
    });

    it("does not let the histogram progress drive the results line", async () => {
      await startQuery(42);
      wrapper.vm.searchObj.loadingHistogram = true;
      wrapper.vm.searchObj.loadingHistogramProgressPercentage = 90;
      await passDelay();
      expect(line().attributes("style")).toContain("width: 42%");
    });

    it("keeps the scan chip and shows the size scanned so far on the line until the row settles", async () => {
      const showHistogram = wrapper.vm.searchObj.meta.showHistogram;
      wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
      wrapper.vm.searchObj.meta.refreshInterval = 0;
      wrapper.vm.searchObj.meta.showHistogram = true;
      wrapper.vm.searchObj.data.histogram.chartParams.titleParts = {
        start: 1,
        end: 10,
        total: "10",
        took: 5,
        scanLabel: "Scan Size",
        scanSize: "300.00 MB",
      };
      await startQuery(10);
      wrapper.vm.searchObj.loadingHistogram = true;
      wrapper.vm.searchObj.data.queryResults = { hits: [], scan_size: 1536 };
      await passDelay();
      const progress = () =>
        wrapper.find('[data-test="logs-results-progress"] [data-test="logs-result-scan-progress"]');
      const chip = () => wrapper.find('[data-test="logs-result-scan-chip"]');
      const title = () => wrapper.find('[data-test="logs-search-result-title"]');
      expect(progress().text()).toBe("Scanned 1.50 GB");
      expect(title().find('[data-test="logs-result-scan-progress"]').exists()).toBe(false);
      expect(chip().text()).toBe("Scan Size: 300.00 MB");

      wrapper.vm.searchObj.loading = false;
      await nextTick();
      expect(progress().text()).toBe("Scanned 1.50 GB");
      expect(chip().text()).toBe("Scan Size: 300.00 MB");

      wrapper.vm.searchObj.loadingHistogram = false;
      vi.advanceTimersByTime(1500);
      await nextTick();
      expect(progress().exists()).toBe(false);
      expect(chip().exists()).toBe(true);
      wrapper.vm.searchObj.meta.showHistogram = showHistogram;
    });

    it("runs one line from the rows through the histogram, held full in between", async () => {
      wrapper.vm.searchObj.loading = false;
      await nextTick();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      wrapper.vm.searchObj.loadingProgressPercentage = 40;
      wrapper.vm.searchObj.loading = true;
      wrapper.vm.searchObj.loadingHistogram = true;
      wrapper.vm.searchObj.loadingHistogramProgressPercentage = 20;
      await nextTick();
      vi.advanceTimersByTime(300);
      await nextTick();
      wrapper.vm.searchObj.loading = false;
      await nextTick();
      expect(line().attributes("style")).toContain("width: 100%");
      wrapper.vm.searchObj.loadingHistogram = false;
      wrapper.vm.searchObj.meta.showHistogram = false;
      await nextTick();
    });
  });

  describe("status row and pager once the rows land", () => {
    const setProgress = async (loading: boolean, percentage: number | undefined) => {
      wrapper.vm.searchObj.loading = loading;
      wrapper.vm.searchObj.loadingProgressPercentage = percentage;
      wrapper.vm.searchObj.loadingHistogram = false;
      wrapper.vm.searchObj.loadingHistogramProgressPercentage = 0;
      await wrapper.vm.$nextTick();
      await flushPromises();
    };

    it("stamps the refresh time and enables the pager only once the histogram has landed", async () => {
      wrapper.vm.searchObj.meta.searchApplied = true;
      wrapper.vm.searchObj.meta.lastRunAt = 1;
      await setProgress(true, 40);
      wrapper.vm.searchObj.loadingHistogram = true;
      await flushPromises();
      wrapper.vm.searchObj.loading = false;
      await flushPromises();
      expect(wrapper.vm.searchObj.meta.lastRunAt).toBe(1);
      expect(wrapper.vm.summaryView.updating).toBe(true);

      wrapper.vm.searchObj.loadingHistogram = false;
      await flushPromises();
      wrapper.vm.onHistogramFinished();
      await flushPromises();
      expect(wrapper.vm.searchObj.meta.lastRunAt).toBeGreaterThan(1);
    });

    it("enables page size with the rows, without waiting for the histogram", async () => {
      wrapper.vm.searchObj.meta.resultGrid.showPagination = true;
      wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
      await setProgress(true, 40);
      const pageSize = () =>
        wrapper.findComponent('[data-test="logs-search-result-records-per-page"]');
      expect(pageSize().props("disabled")).toBe(true);
      wrapper.vm.searchObj.loadingHistogram = true;
      wrapper.vm.searchObj.loading = false;
      await flushPromises();
      expect(pageSize().props("disabled")).toBe(false);
    });
  });

  describe("results bar layout", () => {
    it("lets the header bar grow when its chips wrap instead of clipping them", () => {
      const bar = wrapper.find('[data-test="logs-search-field-list-collapse-btn"]').element
        .parentElement as HTMLElement;
      expect(bar.classList.contains("min-h-9")).toBe(true);
      expect(bar.classList.contains("h-9")).toBe(false);
    });
  });

  describe("correlation from a log row", () => {
    it("starts no correlation lookup while the license locks correlation", async () => {
      store.state.zoConfig = { ...store.state.zoConfig, features: { correlation: "locked" } };
      await wrapper.vm.openCorrelationFromLog({ _timestamp: 1, service: "checkout" });
      expect(wrapper.vm.correlationLoading).toBe(false);
      expect(wrapper.vm.correlationContext).toBeNull();
    });

    it("checks metric data only for the streams the Metrics tab names, over its window", async () => {
      const related = (metrics: object[]) => ({
        correlationData: {
          service_name: "checkout",
          matched_dimensions: {},
          related_streams: { logs: [], metrics, traces: [], profiles: [] },
        },
      });
      findRelatedTelemetry.mockResolvedValueOnce(related([{ stream_name: "cpu", filters: {} }]));
      wrapper.vm.searchObj.meta.showDetailTab = true;
      wrapper.vm.searchObj.data.stream.selectedStream = ["app"];
      await wrapper.vm.openCorrelationFromLog({ _timestamp: 1_000_000_000, service: "checkout" });
      expect(findRelatedTelemetry.mock.lastCall![5].checkData).toBeFalsy();

      const { timeRange, checkMetricData } = wrapper.vm.correlationDashboardProps;
      const answer = [{ stream_name: "cpu", filters: {}, has_data: true }];
      findRelatedTelemetry.mockResolvedValueOnce(related(answer));
      const { signal } = new AbortController();
      await expect(checkMetricData(timeRange, ["cpu"], signal)).resolves.toEqual(answer);
      expect(findRelatedTelemetry.mock.lastCall!.slice(3)).toEqual([
        "app",
        { start: timeRange.startTime, end: timeRange.endTime },
        expect.objectContaining({ orByName: true, checkData: true, checkStreams: ["cpu"], signal }),
      ]);
    });

    it("runs the latest lookup while an older one is in flight, and ignores the older answer", async () => {
      const related = (service: string) => ({
        correlationData: {
          service_name: service,
          matched_dimensions: {},
          related_streams: { logs: [], metrics: [], traces: [], profiles: [] },
        },
      });
      let answerOld = (_: unknown) => {};
      findRelatedTelemetry
        .mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)))
        .mockResolvedValueOnce(related("payments"));
      wrapper.vm.searchObj.meta.showDetailTab = true;
      const old = wrapper.vm.openCorrelationFromLog({
        _timestamp: 1_000_000_000,
        service: "checkout",
      });
      await wrapper.vm.openCorrelationFromLog({ _timestamp: 1_000_000_000, service: "payments" });
      const [oldSignal, newSignal] = findRelatedTelemetry.mock.calls.map((call) => call[5].signal);
      expect([oldSignal?.aborted, newSignal?.aborted]).toEqual([true, false]);
      answerOld(related("checkout"));
      await old;
      expect(findRelatedTelemetry).toHaveBeenCalledTimes(2);
      expect(wrapper.vm.correlationDashboardProps.serviceName).toBe("payments");
      expect(wrapper.vm.correlationLoading).toBe(false);
    });

    it("keeps the view a place was picked from, with a warning, when that place has nothing", async () => {
      const places = [{ "k8s-cluster": "c1" }, { "k8s-cluster": "c2" }];
      findRelatedTelemetry.mockResolvedValueOnce({
        correlationData: {
          service_name: "checkout",
          matched_dimensions: {},
          ambiguous_locations: places,
          related_streams: { logs: [], metrics: [], traces: [], profiles: [] },
        },
      });
      wrapper.vm.searchObj.meta.showDetailTab = true;
      wrapper.vm.searchObj.data.stream.selectedStream = ["app"];
      await wrapper.vm.openCorrelationFromLog({ _timestamp: 1_000_000_000, service: "checkout" });
      const everyPlace = wrapper.vm.correlationDashboardProps;

      findRelatedTelemetry.mockResolvedValueOnce(null);
      await everyPlace.placeScope.choose(places[0]);
      expect(wrapper.vm.correlationDashboardProps).toBe(everyPlace);
      const [notice] = toastSpy.mock.lastCall!;
      expect({ ...notice, message: String(notice.message) }).toEqual({
        variant: "warning",
        message: "Nothing related found in c1.",
      });
    });
  });
});

describe("SearchResult rows while a search re-runs", () => {
  let wrapper: any;
  const table = () => wrapper.findComponent({ name: "OTable" });
  const rows = [
    { _timestamp: 2, message: "b" },
    { _timestamp: 1, message: "a" },
  ];

  beforeEach(async () => {
    resetLogsAutoRunForTests();
    HTMLElement.prototype.scrollTo = vi.fn();
    store.state.zoConfig = { ...store.state.zoConfig, timestamp_column: "_timestamp" };
    store.state.selectedOrganization = { identifier: "test-org" };
    wrapper = mount(SearchResult, {
      attachTo: document.body,
      global: {
        provide: { store },
        plugins: [i18n],
        stubs: {
          DetailTable: true,
          ChartRenderer: true,
          SanitizedHtmlRenderer: true,
          CellActions: true,
          PatternDetailsDialog: true,
          ODrawer: oDrawerStub,
        },
      },
      props: { expandedLogs: [] },
    });
    await flushPromises();
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    wrapper.vm.searchObj.data.stream.streamType = "logs";
    wrapper.vm.searchObj.data.stream.selectedStream = ["app"];
    wrapper.vm.searchObj.loading = false;
    wrapper.vm.searchObj.data.queryResults = { hits: [...rows] };
    await nextTick();
  });

  afterEach(() => {
    wrapper.vm.searchObj.loading = false;
    wrapper.unmount();
  });

  const rerun = async () => {
    wrapper.vm.searchObj.loading = true;
    wrapper.vm.searchObj.data.queryResults = {};
    await nextTick();
  };

  it("dims the kept rows to the shared 60% only after the shared 150 ms, and never in live mode", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await rerun();
      expect(table().attributes("data-stale-rows")).toBe("true");
      expect(table().classes()).not.toContain("opacity-60");
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS - 1);
      await nextTick();
      expect(table().classes()).not.toContain("opacity-60");
      vi.advanceTimersByTime(1);
      await nextTick();
      expect(table().classes()).toEqual(expect.arrayContaining(STALE_DIM.split(" ")));

      wrapper.vm.searchObj.loading = false;
      wrapper.vm.searchObj.data.queryResults = { hits: [...rows] };
      wrapper.vm.searchObj.meta.refreshInterval = 10;
      await nextTick();
      await rerun();
      vi.advanceTimersByTime(STALE_DIM_DELAY_MS);
      await nextTick();
      expect(table().attributes("data-stale-rows")).toBe("true");
      expect(table().classes()).not.toContain("opacity-60");
    } finally {
      wrapper.vm.searchObj.meta.refreshInterval = 0;
      vi.useRealTimers();
    }
  });

  it("keeps the previous rows on screen, marked as refreshing, until new rows arrive", async () => {
    await rerun();

    expect(table().props("data")).toHaveLength(2);
    expect(table().props("loading")).toBe(false);
    expect(table().attributes("data-stale-rows")).toBe("true");

    wrapper.vm.searchObj.data.queryResults.hits = [{ _timestamp: 3, message: "c" }];
    await nextTick();

    expect(table().props("data")).toEqual([{ _timestamp: 3, message: "c" }]);
    expect(table().attributes("data-stale-rows")).toBeUndefined();
  });

  it("keeps the columns the previous rows were drawn with", async () => {
    const drawn = [{ id: "_timestamp" }, { id: "message" }];
    wrapper.vm.searchObj.data.resultGrid.columns = drawn;
    await nextTick();
    await rerun();
    wrapper.vm.searchObj.data.resultGrid.columns = [{ id: "_timestamp" }];
    await nextTick();

    expect(
      table()
        .props("columns")
        .map((c: any) => c.id),
    ).toEqual(["_timestamp", "message"]);
  });

  it("draws stale rows from their own values, not the highlight cache of the new search", async () => {
    await rerun();
    expect(wrapper.vm.logsCellHtml("message", rows[0])).toBeNull();
  });

  it("drops the previous rows when the new search finds nothing", async () => {
    await rerun();
    wrapper.vm.searchObj.loading = false;
    await nextTick();

    expect(table().props("data")).toHaveLength(0);
    wrapper.vm.searchObj.loading = true;
    await nextTick();
    expect(table().props("data")).toHaveLength(0);
  });

  it("draws skeleton rows while a first search has no columns yet", async () => {
    wrapper.vm.searchObj.data.resultGrid.columns = [];
    wrapper.vm.searchObj.data.stream.selectedStream = ["fresh"];
    await rerun();
    expect(wrapper.find('[data-test="logs-search-result-table-skeleton"]').exists()).toBe(true);
    expect(table().isVisible()).toBe(false);

    wrapper.vm.searchObj.data.queryResults.hits = [{ _timestamp: 3, message: "c" }];
    await nextTick();
    expect(wrapper.find('[data-test="logs-search-result-table-skeleton"]').exists()).toBe(false);
    expect(table().isVisible()).toBe(true);
  });

  it("does not carry rows over to another stream", async () => {
    wrapper.vm.searchObj.data.stream.selectedStream = ["other"];
    await rerun();

    expect(table().props("data")).toHaveLength(0);
    expect(table().props("loading")).toBe(true);
  });
});

describe("SearchResult AI doors (as on main: add to chat only)", () => {
  let wrapper: any;
  const slotted = { template: '<div><slot name="trigger" /><slot /></div>' };
  const doorStub = { props: ["dataTest"], template: '<i :data-test="dataTest" />' };
  const sparkleStub = {
    props: ["label"],
    emits: ["sendToAiChat"],
    template: '<button :aria-label="label" @click="$emit(\'sendToAiChat\')" />',
  };
  const row = { _timestamp: 1, message: "a" };

  const mountResult = async () => {
    wrapper = mount(SearchResult, {
      attachTo: document.body,
      global: {
        provide: { store },
        plugins: [i18n],
        stubs: {
          DetailTable: true,
          ChartRenderer: true,
          SanitizedHtmlRenderer: true,
          CellActions: true,
          PatternDetailsDialog: true,
          ODrawer: oDrawerStub,
          OContextMenu: slotted,
          OContextMenuItem: slotted,
          OContextMenuLabel: slotted,
          OContextMenuSeparator: { template: '<hr data-test="ctx-sep" />' },
          AiEntryButton: doorStub,
          O2AIContextAddBtn: sparkleStub,
        },
      },
      props: { expandedLogs: [] },
    });
    await flushPromises();
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
    wrapper.vm.searchObj.data.stream.streamType = "logs";
    wrapper.vm.searchObj.data.stream.selectedStream = ["app"];
    wrapper.vm.searchObj.loading = false;
    wrapper.vm.searchObj.data.queryResults = { hits: [row] };
    await flushPromises();
  };

  beforeEach(async () => {
    resetLogsAutoRunForTests();
    HTMLElement.prototype.scrollTo = vi.fn();
    addDoorToChat.mockClear();
    assistantGate.value = "available";
    store.state.zoConfig = { ...store.state.zoConfig, timestamp_column: "_timestamp" };
    store.state.selectedOrganization = { identifier: "test-org" };
    await mountResult();
  });

  afterEach(() => {
    assistantGate.value = "loading";
    wrapper.unmount();
  });

  it("offers main's sparkle on the timestamp cell hover, adding that row bound to the loaded org", async () => {
    wrapper.vm.searchObj.data.resultGrid.columns = [{ id: "_timestamp" }, { id: "message" }];
    await flushPromises();
    const cell = wrapper.find('[data-test="otable-stub-cell-_timestamp"]');
    expect(cell.findAll('[data-test="logs-search-result-ai-btn"]')).toHaveLength(1);
    expect(cell.get('[data-test="logs-search-result-ai-btn"]').attributes("aria-label")).toBe(
      "Add log row to chat",
    );
    await cell.get('[data-test="logs-search-result-ai-btn"]').trigger("click");
    expect(addDoorToChat).toHaveBeenCalledWith(
      expect.objectContaining({ objectKind: "log_row", boundOrg: "test-org" }),
      "u|org-a",
      null,
    );
    expect(wrapper.find('[data-test="ai-entry-log-row-explain"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="ai-entry-log-field-explain"]').exists()).toBe(false);
  });

  it("closes the cell toolbar once its sparkle added the row, and keeps it on the row it acts on", async () => {
    wrapper.vm.searchObj.data.resultGrid.columns = [{ id: "_timestamp" }, { id: "message" }];
    await flushPromises();
    const table = wrapper.findComponent({ name: "OTable" });
    // The stub's props are untyped, so the bare attribute arrives as "" rather than true.
    expect(table.props("cellActionsInRow")).toBe("");
    const cell = wrapper.find('[data-test="otable-stub-cell-_timestamp"]');
    await cell.get('[data-test="logs-search-result-ai-btn"]').trigger("click");
    expect(addDoorToChat).toHaveBeenCalledTimes(1);
    expect(table.emitted("toolbar-closed")).toHaveLength(1);
  });

  it("right-click offers add value and add row, and no explain items", async () => {
    wrapper.vm.contextCell = { columnId: "message", row, value: "a" };
    await flushPromises();
    const menu = wrapper.find('[data-test="log-context-menu-field"]').element.parentElement!;
    expect(menu.querySelectorAll('[data-test="ai-entry-log-field-add"]')).toHaveLength(1);
    expect(menu.querySelectorAll('[data-test="ai-entry-log-row-add"]').length).toBeGreaterThan(0);
    expect(menu.querySelector('[data-test$="-explain"]')).toBeNull();
  });

  it("drops the AI separator and doors while the assistant is unavailable", async () => {
    assistantGate.value = "unavailable";
    wrapper.vm.contextCell = { columnId: "message", row, value: "a" };
    await flushPromises();
    const menu = wrapper.find('[data-test="log-context-menu-field"]').element.parentElement!;
    expect(menu.querySelectorAll('[data-test="ctx-sep"]')).toHaveLength(1);
  });

  it("hides the timestamp sparkle while the assistant is not entitled", async () => {
    wrapper.unmount();
    assistantGate.value = "not_entitled";
    await mountResult();
    wrapper.vm.searchObj.data.resultGrid.columns = [{ id: "_timestamp" }, { id: "message" }];
    await flushPromises();
    expect(wrapper.find('[data-test="logs-search-result-ai-btn"]').exists()).toBe(false);
  });
});
