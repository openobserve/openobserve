import { flushPromises, mount } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import i18n from "@/locales";
import SearchHistory from "./SearchHistory.vue";
import searchService from "@/services/search";
import { useRouter, useRoute } from "vue-router";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import analytics from "@/services/product_analytics";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

// Mock Toast
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(),
}));

// Mock the search service
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_history: vi.fn().mockResolvedValue({
        data: {
          hits: [],
        },
      }),
    },
  });
});

// Mock useLogs composable
vi.mock("@/composables/useLogs", () => ({
  default: () => {
    const { ref } = require("vue");
    return {
      searchObj: ref({
        data: {
          datetime: {
            type: "relative",
          },
        },
      }),
      extractTimestamps: vi.fn().mockReturnValue({ from: 1000, to: 2000 }),
    };
  },
}));

// Mock vue-router
vi.mock("vue-router", () => ({
  useRouter: vi.fn(() => ({
    push: vi.fn(),
    currentRoute: {
      value: {
        query: {
          org_identifier: "test-org",
        },
      },
    },
  })),
  useRoute: vi.fn(() => ({
    query: {
      org_identifier: "test-org",
    },
    params: {},
    path: "/search-history",
  })),
}));

// Mock vue-i18n
vi.mock("vue-i18n", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // Delegate to the real message catalogue instead of echoing the key, so
    // assertions on rendered copy (e.g. formatTime -> "1.50 sec") stay real.
    useI18n: () => ({
      t: (...args) => i18n.global.t(...args),
    }),
  };
});

describe("SearchHistory Component", () => {
  let wrapper;
  let mockStore;
  let routerPushMock;

  beforeEach(() => {
    resetListViewState();
    // Setup mock store
    mockStore = {
      state: {
        selectedOrganization: {
          identifier: "test-org",
        },
        userInfo: {
          email: "test@example.com",
        },
        zoConfig: {
          usage_publish_interval: 60,
          timestamp_column: "_timestamp",
        },
        timezone: "UTC",
      },
    };

    // Setup router mock
    routerPushMock = vi.fn();
    vi.mocked(useRouter).mockImplementation(() => ({
      push: routerPushMock,
      currentRoute: {
        value: {
          query: {
            org_identifier: "test-org",
          },
        },
      },
    }));

    // Mount component with default props
    wrapper = mount(SearchHistory, {
      global: {
        plugins: [i18n],
        provide: {
          store: mockStore,
        },
        stubs: {
          OButton: true,
          OIcon: true,
          OTag: true,
          OSwitch: true,
          OTable: true,
          OSpinner: true,
          DateTime: {
            template: '<div class="mock-datetime"></div>',
            methods: {
              setAbsoluteTime: vi.fn(),
            },
          },
          AppTabs: true,
          QueryEditor: true,
          TenstackTable: true,
          NoData: true,
        },
        mocks: {
          $router: { push: routerPushMock },
        },
      },
      props: {
        isClicked: false,
      },
    });

    // Initialize required data
    wrapper.vm.columnsToBeRendered = [];
    wrapper.vm.dataToBeLoaded = [];
    wrapper.vm.dateTimeToBeSent = {
      valueType: "relative",
      relativeTimePeriod: "15m",
      startTime: 0,
      endTime: 0,
    };
  });

  afterEach(() => {
    vi.clearAllMocks();
    wrapper.unmount();
  });

  describe("Component Initialization", () => {
    it("initializes with correct default state", () => {
      expect(wrapper.vm.wrapText).toBe(true);
      expect(wrapper.vm.dataToBeLoaded).toEqual([]);
      expect(wrapper.vm.isLoading).toBe(false);
      expect(wrapper.vm.expandedIds).toEqual([]);
    });

    it("has correct page size options", () => {
      expect(wrapper.vm.pageSize).toBeDefined();
      expect(wrapper.vm.pageSizeOptions).toBeDefined();
    });

    it("has correct table columns", () => {
      const data = [{ some: "data" }]; // Pass non-empty array to trigger column generation
      const columns = wrapper.vm.generateColumns(data);

      expect(columns).toHaveLength(2);
      expect(columns[0].id).toBe("executed_time");
      expect(columns[0].accessorKey).toBe("executed_time");
      expect(columns[0].sortable).toBe(true);
      expect(columns[1].id).toBe("sql");
      expect(columns[1].accessorKey).toBe("sql");
    });

    it("sets up correct initial data structure", () => {
      expect(wrapper.vm.dateTimeToBeSent).toEqual({
        valueType: "relative",
        relativeTimePeriod: "15m",
        startTime: 0,
        endTime: 0,
      });
    });
  });

  describe("Data Fetching", () => {
    it("sets loading state correctly during fetch", async () => {
      searchService.get_history.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  data: {
                    hits: [],
                  },
                }),
              100,
            ),
          ),
      );

      await wrapper.setProps({ isClicked: true });

      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 150)); // Wait for async operations
      expect(wrapper.vm.isLoading).toBe(false);
    });

    it("keeps a persistent loadError state on fetch failure and clears it on retry", async () => {
      searchService.get_history.mockRejectedValueOnce(new Error("Network error"));
      await wrapper.vm.fetchSearchHistory();
      expect(wrapper.vm.isLoading).toBe(false);
      expect(wrapper.vm.loadError).toBe(true);

      searchService.get_history.mockResolvedValueOnce({ data: { hits: [] } });
      await wrapper.vm.fetchSearchHistory();
      expect(wrapper.vm.loadError).toBe(false);
    });
  });

  describe("Organization", () => {
    it("loads the selected org's history while the URL still names the previous org", async () => {
      mockStore.state.selectedOrganization = { identifier: "new-org" };
      searchService.get_history.mockClear();
      await wrapper.vm.fetchSearchHistory();
      expect(searchService.get_history.mock.calls.map(([org]) => org)).toEqual(["new-org"]);
    });
  });

  describe("Table Functionality", () => {
    it("copies content to clipboard", async () => {
      const mockWriteText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, {
        clipboard: {
          writeText: mockWriteText,
        },
      });

      const testSQL = "SELECT * FROM logs";
      await wrapper.vm.copyToClipboard(testSQL, wrapper.vm.t);
      await flushPromises();

      expect(mockWriteText).toHaveBeenCalledWith(testSQL);
    });

    it("formats a took in milliseconds as seconds", () => {
      expect(wrapper.vm.formatTime(1500)).toBe("1.50 sec");
      expect(wrapper.vm.formatTime(60000)).toBe("60.00 sec");
      expect(wrapper.vm.formatTime(3600000)).toBe("3600.00 sec");
    });
  });

  describe("Navigation and Routing", () => {
    it("navigates to logs page with correct query params", async () => {
      const mockRow = {
        sql: "SELECT * FROM logs",
        stream_name: "test-stream",
        org_id: "test-org",
        toBeStoredStartTime: 1000,
        toBeStoredEndTime: 2000,
        duration: "1 second",
      };

      await wrapper.vm.goToLogs(mockRow);

      expect(routerPushMock).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/logs",
          query: expect.objectContaining({
            stream_type: "logs",
            stream: "test-stream",
            sql_mode: "true",
            type: "search_history_re_apply",
          }),
        }),
      );
    });
  });

  describe("Navigation - goToLogs keeps the run's own time range", () => {
    const row = {
      sql: "SELECT * FROM logs",
      stream_name: "test-stream",
      org_id: "test-org",
      toBeStoredStartTime: 1700000000000000,
      toBeStoredEndTime: 1700012600000000,
      duration: "1 second",
    };

    it("passes the run's start and end instead of a relative period", async () => {
      await wrapper.vm.goToLogs(row);
      const { query } = routerPushMock.mock.calls.at(-1)[0];
      expect(query.from).toBe(row.toBeStoredStartTime);
      expect(query.to).toBe(row.toBeStoredEndTime);
      expect(query.period).toBeUndefined();
    });

    it("falls back to the last 15 minutes when the row has no stored range", async () => {
      await wrapper.vm.goToLogs({
        ...row,
        toBeStoredStartTime: undefined,
        toBeStoredEndTime: undefined,
      });
      const { query } = routerPushMock.mock.calls.at(-1)[0];
      expect(query.period).toBe("15m");
      expect(query.from).toBeUndefined();
    });
  });

  describe("Stream-type aware history (Traces/Metrics support)", () => {
    // Search History must scope both the fetched data and the page's
    // subtitle indicator to whichever telemetry type/stream the user was on
    // when they opened it (route query set by Index.vue's showSearchHistoryfn),
    // not always "logs".
    const mountWithRouteQuery = (query) => {
      vi.mocked(useRoute).mockReturnValue({
        query,
        params: {},
        path: "/search-history",
      });

      return mount(SearchHistory, {
        global: {
          plugins: [i18n],
          provide: { store: mockStore },
          stubs: {
            OButton: true,
            OIcon: true,
            OTag: true,
            OSwitch: true,
            OTable: true,
            OSpinner: true,
            DateTime: {
              template: '<div class="mock-datetime"></div>',
              methods: { setAbsoluteTime: vi.fn() },
            },
            AppTabs: true,
            QueryEditor: true,
            TenstackTable: true,
            NoData: true,
          },
          mocks: { $router: { push: routerPushMock } },
        },
        props: { isClicked: false },
      });
    };

    it("requests history for the active traces stream from the route query", async () => {
      const tracesWrapper = mountWithRouteQuery({
        org_identifier: "test-org",
        stream_type: "traces",
        stream: "my-trace-stream",
      });
      tracesWrapper.vm.dateTimeToBeSent = {
        valueType: "relative",
        relativeTimePeriod: "15m",
        startTime: 0,
        endTime: 0,
      };

      await tracesWrapper.vm.fetchSearchHistory();
      await flushPromises();

      expect(searchService.get_history).toHaveBeenCalledWith(
        "test-org",
        expect.any(Number),
        expect.any(Number),
        "traces",
        "my-trace-stream",
      );

      tracesWrapper.unmount();
    });

    it("requests history for the active metrics stream from the route query", async () => {
      const metricsWrapper = mountWithRouteQuery({
        org_identifier: "test-org",
        stream_type: "metrics",
        stream: "my-metric-stream",
      });
      metricsWrapper.vm.dateTimeToBeSent = {
        valueType: "relative",
        relativeTimePeriod: "15m",
        startTime: 0,
        endTime: 0,
      };

      await metricsWrapper.vm.fetchSearchHistory();
      await flushPromises();

      expect(searchService.get_history).toHaveBeenCalledWith(
        "test-org",
        expect.any(Number),
        expect.any(Number),
        "metrics",
        "my-metric-stream",
      );

      metricsWrapper.unmount();
    });

    it("falls back to logs when the route query carries no stream_type", async () => {
      const logsWrapper = mountWithRouteQuery({ org_identifier: "test-org" });
      logsWrapper.vm.dateTimeToBeSent = {
        valueType: "relative",
        relativeTimePeriod: "15m",
        startTime: 0,
        endTime: 0,
      };

      await logsWrapper.vm.fetchSearchHistory();
      await flushPromises();

      expect(searchService.get_history).toHaveBeenCalledWith(
        "test-org",
        expect.any(Number),
        expect.any(Number),
        "logs",
        "",
      );

      logsWrapper.unmount();
    });

    it("exposes the active stream type/name for the page's subtitle indicator", () => {
      const tracesWrapper = mountWithRouteQuery({
        org_identifier: "test-org",
        stream_type: "traces",
        stream: "my-trace-stream",
      });

      expect(tracesWrapper.vm.activeStreamType).toBe("traces");
      expect(tracesWrapper.vm.activeStreamName).toBe("my-trace-stream");

      tracesWrapper.unmount();
    });
  });

  describe("Navigation - goToLogs preserves the row's own stream type", () => {
    it("routes back to the traces stream when the history row is a traces search", async () => {
      const mockTracesRow = {
        sql: "SELECT * FROM my-trace-stream",
        stream_name: "my-trace-stream",
        stream_type: "traces",
        org_id: "test-org",
        toBeStoredStartTime: 1000,
        toBeStoredEndTime: 2000,
        duration: "1 second",
      };

      await wrapper.vm.goToLogs(mockTracesRow);

      expect(analytics.track).toHaveBeenCalledWith("search_history_query_reapplied", {
        stream_type: "traces",
        has_function: false,
      });
      expect(routerPushMock).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/logs",
          query: expect.objectContaining({
            stream_type: "traces",
            stream: "my-trace-stream",
          }),
        }),
      );
    });

    it("routes back to metrics when the history row is a metrics search", async () => {
      const mockMetricsRow = {
        sql: "SELECT * FROM my-metric-stream",
        stream_name: "my-metric-stream",
        stream_type: "metrics",
        org_id: "test-org",
        toBeStoredStartTime: 1000,
        toBeStoredEndTime: 2000,
        duration: "1 second",
      };

      await wrapper.vm.goToLogs(mockMetricsRow);

      expect(routerPushMock).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({
            stream_type: "metrics",
          }),
        }),
      );
    });
  });

  describe("Date Time Handling", () => {
    it("updates datetime when changed", async () => {
      const newDateTime = {
        valueType: "absolute",
        startTime: 1000,
        endTime: 2000,
      };

      wrapper.vm.dateTimeToBeSent = newDateTime;
      wrapper.vm.searchDateTimeRef = {
        setAbsoluteTime: vi.fn(),
      };

      await wrapper.vm.updateDateTime(newDateTime);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.dateTimeToBeSent).toEqual(newDateTime);
      expect(wrapper.vm.searchDateTimeRef.setAbsoluteTime).toHaveBeenCalledWith(
        newDateTime.startTime,
        newDateTime.endTime,
      );
    });

    it("handles relative time periods correctly", async () => {
      const relativeDateTime = {
        valueType: "relative",
        relativeTimePeriod: "15m",
      };
      wrapper.vm.searchDateTimeRef = {
        setAbsoluteTime: vi.fn(),
      };

      await wrapper.vm.updateDateTime(relativeDateTime);
      expect(wrapper.vm.dateTimeToBeSent.relativeTimePeriod).toBe("15m");
    });
  });

  describe("UI Elements", () => {
    it("shows expanded row details correctly", async () => {
      wrapper.vm.onExpandedIdsChange(["test-uuid"]);
      expect(wrapper.vm.expandedIds).toEqual(["test-uuid"]);
    });
  });

  describe("Error Handling", () => {
    it("handles empty search history response", async () => {
      searchService.get_history.mockResolvedValue({ data: { hits: [] } });

      await wrapper.setProps({ isClicked: true });
      await flushPromises();

      expect(wrapper.vm.dataToBeLoaded).toHaveLength(0);
    });
  });

  describe("Navigation - goToLogs with function row", () => {
    it("adds functionContent and fn_editor=true when row has function property", async () => {
      const mockRowWithFunction = {
        sql: "SELECT * FROM logs",
        stream_name: "test-stream",
        org_id: "test-org",
        toBeStoredStartTime: 1000,
        toBeStoredEndTime: 2000,
        duration: "1 second",
        function: "function transformLog(row) { return row; }",
      };

      await wrapper.vm.goToLogs(mockRowWithFunction);

      expect(routerPushMock).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/logs",
          query: expect.objectContaining({
            fn_editor: "true",
            functionContent: expect.any(String),
          }),
        }),
      );
    });

    it("sets fn_editor=false when row has no function property", async () => {
      const mockRowWithoutFunction = {
        sql: "SELECT * FROM logs",
        stream_name: "test-stream",
        org_id: "test-org",
        toBeStoredStartTime: 1000,
        toBeStoredEndTime: 2000,
        duration: "1 second",
      };

      await wrapper.vm.goToLogs(mockRowWithoutFunction);

      expect(routerPushMock).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({
            fn_editor: "false",
          }),
        }),
      );
    });

    it("does not add functionContent when row function is falsy", async () => {
      const mockRowWithEmptyFunction = {
        sql: "SELECT * FROM logs",
        stream_name: "test-stream",
        org_id: "test-org",
        toBeStoredStartTime: 1000,
        toBeStoredEndTime: 2000,
        duration: "1 second",
        function: "",
      };

      await wrapper.vm.goToLogs(mockRowWithEmptyFunction);

      expect(routerPushMock).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.not.objectContaining({
            functionContent: expect.any(String),
          }),
        }),
      );
    });
  });

  describe("Tab State", () => {
    it("has activeTab initialized", () => {
      expect(wrapper.vm.activeTab).toBeDefined();
    });

    it("has tabs array defined", () => {
      expect(Array.isArray(wrapper.vm.tabs)).toBe(true);
    });
  });

  describe("Text Wrapping", () => {
    it("has wrapText initialized to true", () => {
      expect(wrapper.vm.wrapText).toBe(true);
    });

    it("can toggle wrapText", async () => {
      wrapper.vm.wrapText = false;
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.wrapText).toBe(false);
    });
  });

  describe("Sorting", () => {
    it("has columns with sortable property", () => {
      const columns = wrapper.vm.generateColumns([{ some: "data" }]);
      expect(columns.length).toBeGreaterThan(0);
      expect(columns[0].sortable).toBeDefined();
    });
  });

  describe("View state restore", () => {
    const mountRestored = () =>
      mount(SearchHistory, {
        global: {
          plugins: [i18n],
          provide: {
            store: {
              state: { ...mockStore.state, zoConfig: { usage_enabled: true } },
            },
          },
          stubs: {
            OTable: true,
            DateTime: { template: "<div />", methods: { setAbsoluteTime: vi.fn() } },
            AppTabs: true,
          },
        },
      });

    it("restores date range, page, size and sort", () => {
      resetListViewState();
      useListViewState("searchHistory", {
        valueType: "absolute",
        relativeTimePeriod: "",
        startTime: 1700000000000000,
        endTime: 1700000900000000,
        pageSize: 20,
        currentPage: 2,
        sortBy: "sql",
        sortOrder: "desc",
      });
      const restored = mountRestored();
      expect(restored.vm.restoredDate.absolute).toEqual({
        startTime: 1700000000000000,
        endTime: 1700000900000000,
      });
      expect(restored.vm.pageSize).toBe(20);
      expect(restored.vm.currentPage).toBe(2);
      expect(restored.vm.sortBy).toBe("sql");
      expect(restored.vm.sortOrder).toBe("desc");
      restored.unmount();
    });

    it("saves table and date changes", async () => {
      const live = mountRestored();
      live.vm.pageSize = 50;
      live.vm.sortBy = "sql";
      await live.vm.updateDateTime({
        valueType: "relative",
        relativeTimePeriod: "1h",
        startTime: 1,
        endTime: 2,
      });
      await live.vm.$nextTick();
      live.unmount();
      const saved = useListViewState("searchHistory", {});
      expect(saved.pageSize).toBe(50);
      expect(saved.sortBy).toBe("sql");
      expect(saved.relativeTimePeriod).toBe("1h");
    });
  });
});
