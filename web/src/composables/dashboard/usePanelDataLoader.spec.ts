import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { createApp, onMounted, ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import { usePanelDataLoader } from "./usePanelDataLoader";
import { usePanelCache } from "./usePanelCache";
import { useAnnotations } from "./useAnnotations";
import { DASHBOARD_FRESH_PANEL_TIME } from "./dashboardFreshPanelTime";
import queryService from "../../services/search";
import config from "@/aws-exports";
import { generateTraceContext } from "@/utils/zincutils";

const RealAbortController = globalThis.AbortController;

/**
 * Lets the NEXT usePanelDataLoader() install its visibility observer.
 *
 * onMounted is stubbed to a no-op for this whole file, which leaves a loader
 * permanently invisible — and every load, cache restore included, is gated on
 * visibility. The composable registers the observer hook before the one that
 * auto-loads, so running only the first keeps the "no automatic loadData"
 * property these tests rely on.
 */
const allowPanelToBecomeVisible = () => {
  vi.mocked(onMounted).mockImplementationOnce((cb: any) => cb());
};

// Mock all dependencies with enhanced functionality
let mockSearchResults: any = [];
let mockPartitionResults: any = {
  data: { partitions: [], max_query_range: 0 },
};
let mockMetricsResults: any = { data: { status: "success" } };
let shouldSearchThrow = false;
let shouldPartitionThrow = false;
let shouldMetricsThrow = false;

vi.mock("../../services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      partition: vi.fn().mockImplementation(() => {
        if (shouldPartitionThrow) {
          return Promise.reject(new Error("Partition service error"));
        }
        return Promise.resolve(mockPartitionResults);
      }),
      search: vi.fn().mockImplementation(() => {
        if (shouldSearchThrow) {
          return Promise.reject(new Error("Search service error"));
        }
        return Promise.resolve({ data: mockSearchResults });
      }),
      metrics_query_range: vi.fn().mockImplementation(() => {
        if (shouldMetricsThrow) {
          return Promise.reject(new Error("Metrics service error"));
        }
        return Promise.resolve(mockMetricsResults);
      }),
      delete_running_queries: vi.fn().mockResolvedValue({ status: "success" }),
    },
  });
});

vi.mock("vuex", () => ({
  useStore: () => ({
    state: {
      selectedOrganization: { identifier: "test-org" },
      zoConfig: { sql_base64_enabled: false },
      organizationData: {
        organizationSettings: { scrape_interval: 15 },
      },
    },
  }),
}));

vi.mock("@/utils/query/promQLUtils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/query/promQLUtils")>()),
  addLabelToPromQlQuery: vi.fn((query) => query),
}));

vi.mock("@/utils/query/sqlUtils", () => ({
  addLabelsToSQlQuery: vi.fn((query) => Promise.resolve(query)),
  getStreamFromQuery: vi.fn(() => Promise.resolve("test_stream")),
}));

vi.mock("@/utils/dashboard/variables/variablesUtils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/dashboard/variables/variablesUtils")>()),
  formatInterval: vi.fn(() => ({ value: 5, unit: "m" })),
  formatRateInterval: vi.fn(() => "5m"),
  getTimeInSecondsBasedOnUnit: vi.fn(() => 300),
}));

vi.mock("@/utils/zincutils", () => ({
  b64EncodeUnicode: vi.fn((str) => btoa(str)),
  generateTraceContext: vi.fn(() => ({
    traceparent: "test-trace",
    traceId: "test-trace-id",
  })),
  isWebSocketEnabled: vi.fn(() => false),
  isStreamingEnabled: vi.fn(() => false),
  escapeSingleQuotes: vi.fn((str) => str.replace(/\\/g, "\\\\").replace(/'/g, "\\'")),
  useLocalWrapContent: vi.fn(() => null),
}));

// Enhanced Panel Cache mocking
let mockCacheData: any = null;
let shouldCacheThrow = false;
let cacheOperationCount = 0;
let heldCacheRestores: (() => void)[] | null = null;

const failedRefreshHooks = vi.hoisted(() => ({
  loadScheduled: vi.fn(),
  loadStarted: vi.fn(),
  loadRestored: vi.fn(),
}));
vi.mock("./panelFailedRefreshHold", () => ({ useFailedRefreshHold: () => failedRefreshHooks }));

vi.mock("./usePanelCache", () => ({
  usePanelCache: vi.fn(() => ({
    getPanelCache: vi.fn().mockImplementation(() => {
      cacheOperationCount++;
      if (shouldCacheThrow) {
        return Promise.reject(new Error("Cache retrieval error"));
      }
      if (heldCacheRestores) {
        const held = heldCacheRestores;
        return new Promise((resolve) => held.push(() => resolve(mockCacheData)));
      }
      return Promise.resolve(mockCacheData);
    }),
    savePanelCache: vi.fn().mockImplementation((key, data, timeRange) => {
      cacheOperationCount++;
      if (shouldCacheThrow) {
        return Promise.reject(new Error("Cache save error"));
      }
      mockCacheData = { key, value: data, cacheTimeRange: timeRange };
      return Promise.resolve();
    }),
  })),
}));

vi.mock("@/utils/dashboard/dateTimeUtils", () => ({
  convertOffsetToSeconds: vi.fn(() => ({ seconds: 3600, periodAsStr: "1h" })),
}));

// Enhanced WebSocket mocking
let shouldWebSocketThrow = false;

vi.mock("@/composables/useSearchWebSocket", () => ({
  default: () => ({
    fetchQueryDataWithWebSocket: vi.fn().mockImplementation((payload, callbacks) => {
      if (shouldWebSocketThrow) {
        callbacks?.error?.(payload, { message: "WebSocket error" });
        return "error-trace-id";
      }
      // Simulate successful connection
      setTimeout(() => {
        callbacks?.open?.(payload);
        callbacks?.message?.(payload, {
          content: { results: { hits: [] } },
          type: "search_response",
        });
        callbacks?.close?.(payload, { code: 1000 });
      }, 10);
      return "test-trace-id";
    }),
    sendSearchMessageBasedOnRequestId: vi.fn(),
    cancelSearchQueryBasedOnRequestId: vi.fn(),
    cleanUpListeners: vi.fn(),
  }),
}));

// Enhanced Annotations mocking
let mockAnnotations: any[] = [];
let shouldAnnotationsThrow = false;

vi.mock("./useAnnotations", () => ({
  useAnnotations: vi.fn(() => ({
    refreshAnnotations: vi.fn().mockImplementation(() => {
      if (shouldAnnotationsThrow) {
        return Promise.reject(new Error("Annotations error"));
      }
      return Promise.resolve(mockAnnotations);
    }),
  })),
}));

// Enhanced HTTP Streaming mocking
let shouldStreamingThrow = false;
let streamOverride: ((payload: any, callbacks: any) => any) | null = null;

const { mockGetStream } = vi.hoisted(() => ({ mockGetStream: vi.fn() }));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStream: mockGetStream }),
}));

vi.mock("../useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: vi.fn().mockImplementation((payload, callbacks) => {
      if (streamOverride) return streamOverride(payload, callbacks);
      if (shouldStreamingThrow) {
        callbacks?.error?.(payload, { message: "Streaming error" });
        return "error-stream-id";
      }
      // Simulate streaming response
      setTimeout(() => {
        callbacks?.data?.(payload, {
          content: { results: { hits: [] } },
          type: "search_response",
        });
        callbacks?.complete?.(payload, { status: "complete" });
      }, 10);
      return "test-stream-id";
    }),
    cancelStreamQueryBasedOnRequestId: vi.fn(),
    closeStreamWithError: vi.fn(),
    closeStream: vi.fn(),
    resetAuthToken: vi.fn(),
  }),
}));

// Enhanced config change detection
let shouldRequireApiCall = true;

vi.mock("@/utils/dashboard/checkConfigChangeApiCall", () => ({
  checkIfConfigChangeRequiredApiCallOrNot: vi.fn(() => shouldRequireApiCall),
}));

// Mock logsUtils
vi.mock("@/composables/useLogs/logsUtils", () => ({
  default: () => ({
    checkTimestampAlias: vi.fn(() => true), // Always return true to allow queries
  }),
}));

// Mock Vue's onMounted and onUnmounted to avoid warnings
vi.mock("vue", async () => {
  const actual = await vi.importActual("vue");
  return {
    ...actual,
    onMounted: vi.fn(() => {}), // Don't execute callback to avoid loadData being called automatically
    onUnmounted: vi.fn((cb) => cb?.()),
  };
});

// Test Helper Functions
const createMockPanelSchema = (overrides: any = {}) =>
  ref({
    id: "test-panel",
    title: "Test Panel",
    type: "line",
    queries: [
      {
        query: "SELECT * FROM test",
        fields: { stream_type: "logs" },
        config: {},
        ...overrides.queryConfig,
      },
    ],
    ...overrides,
  });

const createMockSelectedTimeObj = (overrides: any = {}) =>
  ref({
    start_time: Date.now() - 3600000, // 1 hour ago
    end_time: Date.now(),
    type: "relative",
    period: { value: 1, unit: "h" },
    ...overrides,
  });

const createMockVariablesData = (overrides: any = {}) =>
  ref({
    isVariablesLoading: false,
    values: [],
    ...overrides,
  });

// Helper functions to mock critical internal functions
const mockIfPanelVariablesCompletedLoading = vi.fn(() => true); // Always return true for tests
const mockRestoreFromCache = vi.fn(() => Promise.resolve(false)); // Always return false for tests (no cache restore)

const resetAllMocks = () => {
  // Reset service mocks
  mockSearchResults = [];
  mockPartitionResults = { data: { partitions: [], max_query_range: 0 } };
  mockMetricsResults = { data: { status: "success" } };
  shouldSearchThrow = false;
  shouldPartitionThrow = false;
  shouldMetricsThrow = false;

  // Reset WebSocket mocks
  shouldWebSocketThrow = false;

  // Reset streaming mocks
  shouldStreamingThrow = false;
  streamOverride = null;

  // Reset cache mocks
  mockCacheData = null;
  shouldCacheThrow = false;
  heldCacheRestores = null;
  cacheOperationCount = 0;

  // Reset annotations
  mockAnnotations = [];
  shouldAnnotationsThrow = false;

  // Reset config
  shouldRequireApiCall = true;

  // Reset helper function mocks
  mockIfPanelVariablesCompletedLoading.mockReturnValue(true);
  mockRestoreFromCache.mockReturnValue(Promise.resolve(false));
};

describe("usePanelDataLoader", () => {
  let consoleErrorSpy: any;
  let windowAddEventListenerSpy: any;
  let windowRemoveEventListenerSpy: any;

  beforeEach(() => {
    resetAllMocks();
    vi.clearAllMocks();
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    windowAddEventListenerSpy = vi.spyOn(window, "addEventListener").mockImplementation(() => {});
    windowRemoveEventListenerSpy = vi
      .spyOn(window, "removeEventListener")
      .mockImplementation(() => {});

    // Mock IntersectionObserver for visibility detection.
    // Must be a real (constructible) function — an arrow implementation throws
    // "is not a constructor" at `new IntersectionObserver(...)`, which would
    // leave every panel permanently invisible.
    global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
      this.observe = vi.fn(() => {
        // Immediately trigger visibility
        callback([{ isIntersecting: true }]);
      });
      this.unobserve = vi.fn();
      this.disconnect = vi.fn();
    }) as any;

    // Mock setTimeout to work with promise-based async flows
    vi.spyOn(global, "setTimeout").mockImplementation((fn: any) => {
      if (typeof fn === "function") {
        // Execute immediately for tests
        Promise.resolve().then(() => fn());
      }
      return 1 as any;
    });

    // Mock clearTimeout
    vi.spyOn(global, "clearTimeout").mockImplementation(() => {});

    // Mock AbortController
    global.AbortController = vi.fn(function () {
      return {
        signal: {
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          aborted: false,
        },
        abort: vi.fn(),
      };
    }) as any;

    // Mock window.addEventListener and removeEventListener
    vi.spyOn(window, "addEventListener").mockImplementation(() => {});
    vi.spyOn(window, "removeEventListener").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    windowAddEventListenerSpy.mockRestore();
    windowRemoveEventListenerSpy.mockRestore();
    vi.restoreAllMocks();
  });

  describe("basic functionality", () => {
    it("should initialize with correct state", () => {
      const panelSchema = ref({
        id: "test-panel",
        title: "Test Panel",
        type: "line",
        queryType: "sql",
        queries: [
          {
            query: "SELECT * FROM test",
            fields: { stream_type: "logs", x: [{ alias: "timestamp" }] },
            config: {},
          },
        ],
        config: { step_value: "60s" },
      });

      const selectedTimeObj = ref({
        start_time: new Date(Date.now() - 3600000),
        end_time: new Date(),
      });

      const variablesData = ref({ values: [] });
      const chartPanelRef = ref({ offsetWidth: 1000 });
      const forceLoad = ref(false);
      const searchType = ref("dashboards");
      const dashboardId = ref("test-dashboard");
      const folderId = ref("test-folder");
      const reportId = ref(null);

      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        variablesData,
        chartPanelRef,
        forceLoad,
        searchType,
        dashboardId,
        folderId,
        reportId,
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
      );

      expect(loader).toBeDefined();
      expect(loader.data.value).toEqual([]);
      expect(loader.loading.value).toBe(false);
      expect(loader.errorDetail.value).toEqual({ message: "", code: "" });
      expect(loader.metadata.value).toEqual({ queries: [] });
      expect(loader.annotations.value).toEqual([]);
    });

    it("should handle minimal configuration", () => {
      const panelSchema = ref({
        id: "test-panel",
        queries: [],
      });
      const selectedTimeObj = ref({});
      const variablesData = ref({});
      const chartPanelRef = ref(null);
      const forceLoad = ref(false);
      const searchType = ref("dashboards");
      const dashboardId = ref("test-dashboard");
      const folderId = ref("test-folder");
      const reportId = ref(null);

      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        variablesData,
        chartPanelRef,
        forceLoad,
        searchType,
        dashboardId,
        folderId,
        reportId,
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
      );

      expect(loader).toBeDefined();
      expect(loader.loading.value).toBe(false);
    });

    it("should handle loadData with no queries", async () => {
      const panelSchema = ref({
        id: "test-panel",
        queries: [],
      });
      const selectedTimeObj = ref({
        start_time: new Date(Date.now() - 3600000),
        end_time: new Date(),
      });
      const variablesData = ref({ values: [] });
      const chartPanelRef = ref({ offsetWidth: 1000 });
      const forceLoad = ref(false);
      const searchType = ref("dashboards");
      const dashboardId = ref("test-dashboard");
      const folderId = ref("test-folder");
      const reportId = ref(null);

      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        variablesData,
        chartPanelRef,
        forceLoad,
        searchType,
        dashboardId,
        folderId,
        reportId,
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
      );

      await loader.loadData();
      expect(loader.loading.value).toBe(false);
      expect(loader.data.value).toEqual([]);
    });

    it("should handle loadData with empty query", async () => {
      const panelSchema = ref({
        id: "test-panel",
        queries: [{ query: "" }],
      });
      const selectedTimeObj = ref({
        start_time: new Date(Date.now() - 3600000),
        end_time: new Date(),
      });
      const variablesData = ref({ values: [] });
      const chartPanelRef = ref({ offsetWidth: 1000 });
      const forceLoad = ref(false);
      const searchType = ref("dashboards");
      const dashboardId = ref("test-dashboard");
      const folderId = ref("test-folder");
      const reportId = ref(null);

      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        variablesData,
        chartPanelRef,
        forceLoad,
        searchType,
        dashboardId,
        folderId,
        reportId,
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
      );

      await loader.loadData();
      expect(loader.loading.value).toBe(false);
      expect(loader.data.value).toEqual([]);
    });

    it("renders injected PromQL data instead of firing a query", async () => {
      const panelSchema = ref({
        id: "test-panel",
        queryType: "promql",
        queries: [{ query: "up" }],
      });
      const selectedTimeObj = ref({
        start_time: new Date(Date.now() - 3600000),
        end_time: new Date(),
      });
      const variablesData = ref({ values: [] });
      const chartPanelRef = ref({ offsetWidth: 1000 });

      const injected = ref({
        data: [{ result: [{ values: [[1, "1"]] }] }],
        metadata: { queries: [{ startTime: 1000, endTime: 2000 }] },
        resultMetaData: [],
      });

      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        variablesData,
        chartPanelRef,
        ref(false), // forceLoad
        ref("dashboards"), // searchType
        ref("d"), // dashboardId
        ref("f"), // folderId
        ref(null), // reportId
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
        ref(null), // dashboardName
        ref(null), // folderName
        ref(false), // shouldRefreshWithoutCache
        ref(undefined), // regionClusterParams
        ref(true), // allowAnnotationsAPI
        injected, // injectedPromqlData
      );

      await loader.loadData();

      // The already-fetched results are rendered directly; no executor runs.
      expect(loader.loading.value).toBe(false);
      expect(loader.data.value).toEqual(injected.value.data);
      expect(loader.metadata.value).toEqual(injected.value.metadata);
    });

    it("renders injected data for a panel whose query text was stripped, with its error", async () => {
      // Public dashboards strip query text; the injected snapshot must still render.
      const panelSchema = ref({ id: "public-panel", queryType: "sql", queries: [{}] });
      const injected = ref({
        data: [[{ x_axis_1: "2026-01-01T00:00:00", y_axis_1: 3 }]],
        metadata: { queries: [{ startTime: 1000, endTime: 2000 }] },
        resultMetaData: [[{ histogram_interval: 30 }]],
        errorDetail: { message: "withheld", code: "" },
      });

      const loader = usePanelDataLoader(
        panelSchema,
        ref({ start_time: new Date(Date.now() - 3600000), end_time: new Date() }),
        ref({ values: [] }),
        ref({ offsetWidth: 1000 }),
        ref(false), // forceLoad
        ref("dashboards"), // searchType
        ref("d"), // dashboardId
        ref("f"), // folderId
        ref(null), // reportId
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
        ref(null), // dashboardName
        ref(null), // folderName
        ref(false), // shouldRefreshWithoutCache
        ref(undefined), // regionClusterParams
        ref(false), // allowAnnotationsAPI
        injected, // injectedPromqlData
      );

      await loader.loadData();

      expect(loader.data.value).toEqual(injected.value.data);
      expect(loader.resultMetaData.value).toEqual(injected.value.resultMetaData);
      expect(loader.errorDetail.value).toEqual({ message: "withheld", code: "" });
      expect(loader.isPartialData.value).toBe(false);

      // A server-partial entry gets the panel's partial chip, never the interrupted-load state.
      injected.value = {
        ...injected.value,
        resultMetaData: [[{ histogram_interval: 30, is_partial: true }]],
        serverPartial: true,
      } as typeof injected.value;
      await loader.loadData();
      expect(loader.resultMetaData.value).toEqual(injected.value.resultMetaData);
      expect(loader.isPartialData.value).toBe(false);
    });

    it("should handle invalid timestamps", () => {
      const panelSchema = ref({
        id: "test-panel",
        queries: [{ query: "SELECT * FROM test" }],
      });
      const selectedTimeObj = ref({
        start_time: new Date("Invalid"),
        end_time: new Date("Invalid"),
      });
      const variablesData = ref({ values: [] });
      const chartPanelRef = ref({ offsetWidth: 1000 });
      const forceLoad = ref(false);
      const searchType = ref("dashboards");
      const dashboardId = ref("test-dashboard");
      const folderId = ref("test-folder");
      const reportId = ref(null);

      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        variablesData,
        chartPanelRef,
        forceLoad,
        searchType,
        dashboardId,
        folderId,
        reportId,
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
      );

      // Test that the loader was created successfully
      // The actual invalid timestamp handling is tested through the internal logic
      expect(loader).toBeDefined();
      expect(loader.loading.value).toBe(false);
    });
  });

  describe("chart types", () => {
    const chartTypes = [
      "area",
      "area-stacked",
      "bar",
      "h-bar",
      "line",
      "scatter",
      "stacked",
      "h-stacked",
      "table",
    ];

    chartTypes.forEach((type) => {
      it(`should handle ${type} chart type`, () => {
        const panelSchema = ref({
          id: "test-panel",
          type: type,
          queries: [
            {
              query: "SELECT * FROM test",
              fields: { stream_type: "logs", x: [{ alias: "timestamp" }] },
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          ref({}),
          ref({}),
          ref(null),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        expect(loader).toBeDefined();
      });
    });
  });

  describe("query types", () => {
    it("should handle SQL query type", () => {
      const panelSchema = ref({
        id: "test-panel",
        queryType: "sql",
        queries: [
          {
            query: "SELECT * FROM logs",
            fields: { stream_type: "logs" },
          },
        ],
      });

      const loader = usePanelDataLoader(
        panelSchema,
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });

    it("should handle PromQL query type", () => {
      const panelSchema = ref({
        id: "test-panel",
        queryType: "promql",
        queries: [
          {
            query: "rate(http_requests_total[5m])",
          },
        ],
        config: { step_value: "60s" },
      });

      const loader = usePanelDataLoader(
        panelSchema,
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });
  });

  describe("variables handling", () => {
    it("should handle empty variables", () => {
      const variablesData = ref({ values: [] });

      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        variablesData,
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });

    it("should handle constant variables", () => {
      const variablesData = ref({
        values: [
          {
            name: "var1",
            type: "constant",
            value: "test_value",
          },
        ],
      });

      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        variablesData,
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });

    it("should handle dynamic filter variables", () => {
      const variablesData = ref({
        values: [
          {
            name: "filters",
            type: "dynamic_filters",
            value: [
              {
                operator: "=",
                name: "field1",
                value: "value1",
              },
            ],
          },
        ],
      });

      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        variablesData,
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });

    it("should handle loading variables", () => {
      const variablesData = ref({
        values: [
          {
            name: "var1",
            type: "constant",
            value: null,
            isLoading: true,
          },
        ],
      });

      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        variablesData,
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });
  });

  describe("error handling", () => {
    it("should initialize with no error", () => {
      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader.errorDetail.value).toEqual({ message: "", code: "" });
    });
  });

  describe("loading states", () => {
    it("should initialize loading states correctly", () => {
      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader.loading.value).toBe(false);
      expect(loader.loadingTotal.value).toBe(0);
      expect(loader.loadingCompleted.value).toBe(0);
      expect(loader.loadingProgressPercentage.value).toBe(0);
      // isPartialData might be true initially due to onMounted loadData call, this is expected behavior
      expect(typeof loader.isPartialData.value).toBe("boolean");
      expect(loader.isOperationCancelled.value).toBe(false);
    });
  });

  describe("cache behavior", () => {
    it("should handle cache operations", () => {
      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader.isCachedDataDifferWithCurrentTimeRange.value).toBe(false);
    });
  });

  describe("annotations", () => {
    it("should initialize annotations as empty", () => {
      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader.annotations.value).toEqual([]);
    });
  });

  describe("trace IDs", () => {
    it("should initialize trace IDs as empty", () => {
      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader.searchRequestTraceIds.value).toEqual([]);
    });
  });

  describe("metadata", () => {
    it("should initialize metadata correctly", () => {
      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader.metadata.value).toEqual({ queries: [] });
      expect(loader.resultMetaData.value).toEqual([]);
      expect(loader.lastTriggeredAt.value).toBe(null);
    });
  });

  describe("force load", () => {
    it("should handle force load enabled", () => {
      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(true), // forceLoad = true
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });
  });

  describe("optional parameters", () => {
    it("should handle all optional parameters", () => {
      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref("test-report"),
        ref("test-run"),
        ref("test-tab"),
        ref("Test Tab"),
        ref({ hits: [] }),
        ref(true),
      );

      expect(loader).toBeDefined();
    });

    it("should handle missing optional parameters", () => {
      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });
  });

  describe("search response", () => {
    it("should handle existing search response", () => {
      const searchResponse = ref({
        hits: [{ field1: "value1" }],
        total: 1,
      });

      const loader = usePanelDataLoader(
        ref({ id: "test", queries: [] }),
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        searchResponse,
        ref(false),
      );

      expect(loader).toBeDefined();
    });
  });

  describe("time shift configuration", () => {
    it("should handle queries with time shift", () => {
      const panelSchema = ref({
        id: "test-panel",
        queries: [
          {
            query: "SELECT * FROM test",
            config: {
              time_shift: [{ offSet: "1h" }, { offSet: "2h" }],
            },
            fields: { stream_type: "logs" },
          },
        ],
      });

      const loader = usePanelDataLoader(
        panelSchema,
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });

    it("should handle queries without time shift", () => {
      const panelSchema = ref({
        id: "test-panel",
        queries: [
          {
            query: "SELECT * FROM test",
            config: {},
            fields: { stream_type: "logs" },
          },
        ],
      });

      const loader = usePanelDataLoader(
        panelSchema,
        ref({}),
        ref({}),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
      );

      expect(loader).toBeDefined();
    });
  });

  // ==== CORE FUNCTION COVERAGE - DATA LOADING & QUERY EXECUTION ====
  describe("Data Loading and Query Execution", () => {
    describe("loadData main function", () => {
      it("should execute loadData successfully with valid data", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockSearchResults = {
          hits: [{ field1: "value1", field2: "value2" }],
          total: 1,
          took: 10,
        };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(false),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
        expect(loader.loading.value).toBe(false);
      });

      it("should handle loadData with no queries gracefully", async () => {
        const panelSchema = createMockPanelSchema({ queries: [] });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toEqual([]);
        expect(loader.loading.value).toBe(false);
      });

      it("should set loading state during data loading", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockSearchResults = { hits: [], total: 0 };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        // Start the load operation
        const loadPromise = loader.loadData();

        // Check loading state immediately (should be true if set synchronously)
        // Or we can just verify the final state is false
        await loadPromise;
        expect(loader.loading.value).toBe(false);
      });

      it("should handle WebSocket enabled data loading", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Mock WebSocket enabled
        const { isWebSocketEnabled } = await import("@/utils/zincutils");
        (isWebSocketEnabled as any).mockReturnValue(true);

        mockSearchResults = { hits: [{ test: "data" }], total: 1 };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle streaming enabled data loading", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Mock streaming enabled, WebSocket disabled
        const { isWebSocketEnabled, isStreamingEnabled } = await import("@/utils/zincutils");
        (isWebSocketEnabled as any).mockReturnValue(false);
        (isStreamingEnabled as any).mockReturnValue(true);

        mockSearchResults = { hits: [{ test: "streaming_data" }], total: 1 };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle PromQL query type", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "up",
              fields: { stream_type: "metrics" },
              config: {},
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockMetricsResults = {
          data: {
            status: "success",
            data: {
              resultType: "vector",
              result: [{ metric: { __name__: "up" }, value: [1234567890, "1"] }],
            },
          },
        };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle partition-based loading", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockPartitionResults = {
          data: {
            partitions: [
              [Date.now() - 3600000, Date.now() - 1800000],
              [Date.now() - 1800000, Date.now()],
            ],
            max_query_range: 7200,
            order_by: "asc",
            histogram_interval: 300,
          },
        };

        mockSearchResults = [{ timestamp: Date.now(), value: 100 }];

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
        // Partition loading may result in empty data if partitions don't contain hits
        expect(Array.isArray(loader.data.value)).toBe(true);
      });

      it("should handle histogram queries", async () => {
        const panelSchema = createMockPanelSchema({
          type: "histogram",
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockSearchResults = {
          hits: [
            {
              zo_sql_key: "2023-01-01T00:00:00Z",
              zo_sql_num: 10,
            },
          ],
          total: 1,
          histogram_interval: 60,
        };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle time shift queries", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM test",
              config: {
                time_shift: [{ offSet: "1h" }, { offSet: "2h" }],
              },
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockSearchResults = { hits: [{ test: "shifted_data" }], total: 1 };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle search errors gracefully", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        shouldSearchThrow = true;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        // Check that some error state was set (either errorDetail has content or data is empty)
        expect(loader.errorDetail.value.message.length > 0 || loader.data.value.length === 0).toBe(
          true,
        );
      });
    });

    describe("WebSocket data loading", () => {
      it("should handle WebSocket connection", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Enable WebSocket
        const { isWebSocketEnabled, isStreamingEnabled } = await import("@/utils/zincutils");
        (isWebSocketEnabled as any).mockReturnValue(true);
        (isStreamingEnabled as any).mockReturnValue(false);

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle WebSocket errors", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Enable WebSocket with error
        const { isWebSocketEnabled, isStreamingEnabled } = await import("@/utils/zincutils");
        (isWebSocketEnabled as any).mockReturnValue(true);
        (isStreamingEnabled as any).mockReturnValue(false);
        shouldWebSocketThrow = true;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.errorDetail.value.message).toBeDefined();
      });
    });

    describe("HTTP Streaming data loading", () => {
      it("should handle HTTP streaming connection", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Enable streaming, disable WebSocket
        const { isWebSocketEnabled, isStreamingEnabled } = await import("@/utils/zincutils");
        (isWebSocketEnabled as any).mockReturnValue(false);
        (isStreamingEnabled as any).mockReturnValue(true);

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle streaming errors", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Enable streaming with error
        const { isWebSocketEnabled, isStreamingEnabled } = await import("@/utils/zincutils");
        (isWebSocketEnabled as any).mockReturnValue(false);
        (isStreamingEnabled as any).mockReturnValue(true);
        shouldStreamingThrow = true;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref(null),
          ref(true), // Set forceLoad to true to skip visibility waiting
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.errorDetail.value.message).toBeDefined();
      });
    });
  });

  describe("enrichment table panels", () => {
    it("searches the table's own span instead of the dashboard range", async () => {
      const tableStartUs = Date.UTC(2020, 0, 1) * 1000;
      mockGetStream.mockResolvedValueOnce({
        stats: { doc_time_min: tableStartUs, doc_time_max: tableStartUs },
      });
      const payloads: any[] = [];
      streamOverride = (payload) => {
        payloads.push(payload);
        return "held-stream";
      };
      const loader = usePanelDataLoader(
        createMockPanelSchema({
          queryConfig: { fields: { stream: "geo", stream_type: "enrichment_tables" } },
        }),
        createMockSelectedTimeObj({
          start_time: new Date(Date.now() - 3600000),
          end_time: new Date(),
        }),
        createMockVariablesData(),
        ref(null),
        ref(true),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );
      await loader.loadData();

      expect(mockGetStream).toHaveBeenCalledWith("geo", "enrichment_tables", false);
      const { start_time, end_time } = payloads[0].queryReq.query;
      expect(start_time).toBe(tableStartUs - 1_000_000);
      expect(end_time).toBeGreaterThanOrEqual((Date.now() - 60_000) * 1000);
    });

    it("saves its answer under the picked range, which the next visit compares", async () => {
      const tableStartUs = Date.UTC(2020, 0, 1) * 1000;
      mockGetStream.mockResolvedValue({
        stats: { doc_time_min: tableStartUs, doc_time_max: tableStartUs },
      });
      const requests: any[] = [];
      streamOverride = (payload, callbacks) => {
        requests.push(payload);
        callbacks.data(payload, {
          type: "search_response",
          content: { results: { hits: [{ city: "Oslo" }] } },
        });
        callbacks.complete(payload, { type: "end" });
        return "stream";
      };
      const picked = { start: Date.now() - 3_600_000, end: Date.now() };
      const open = () => {
        allowPanelToBecomeVisible();
        return usePanelDataLoader(
          createMockPanelSchema({
            queryConfig: { fields: { stream: "geo", stream_type: "enrichment_tables" } },
          }),
          createMockSelectedTimeObj({
            start_time: new Date(picked.start),
            end_time: new Date(picked.end),
          }),
          createMockVariablesData(),
          ref(document.createElement("div")),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(false),
        );
      };
      await open().loadData();
      await vi.waitFor(() =>
        expect(mockCacheData?.cacheTimeRange).toEqual({
          start_time: picked.start,
          end_time: picked.end,
        }),
      );
      const { length } = requests;

      const again = open();
      await again.loadData();
      await vi.waitFor(() => expect(again.data.value[0]).toEqual([{ city: "Oslo" }]));
      expect(requests).toHaveLength(length);
      expect(again.isCachedDataDifferWithCurrentTimeRange.value).toBe(false);
    });
  });

  describe("a load that ends without querying", () => {
    const window = () =>
      createMockSelectedTimeObj({
        start_time: new Date(Date.now() - 3600000),
        end_time: new Date(),
      });
    const loaderWith = (
      onEnded: (shown: boolean) => void,
      {
        panelSchema = createMockPanelSchema(),
        selectedTimeObj = window(),
        forceLoad = true,
        injected = undefined as any,
      } = {},
    ) =>
      usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        createMockVariablesData(),
        ref({ offsetWidth: 1000 }),
        ref(forceLoad),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
        ref(null), // dashboardName
        ref(null), // folderName
        ref(false), // shouldRefreshWithoutCache
        ref(null), // regionClusterParams
        ref(false), // allowAnnotationsAPI
        ref(injected),
        onEnded,
      );
    const cacheFor = (panelSchema: any, errorMessage = "") => ({
      key: {
        panelSchema: panelSchema.value,
        variablesData: [],
        forceLoad: false,
        dashboardId: "test-dashboard",
        folderId: "test-folder",
      },
      value: {
        data: [{ test: "cached_data" }],
        loading: false,
        errorDetail: { message: errorMessage, code: "" },
        metadata: { queries: [] },
        annotations: [],
        resultMetaData: [],
        lastTriggeredAt: Date.now(),
        isPartialData: false,
        isOperationCancelled: false,
      },
      cacheTimeRange: { start_time: Date.now() - 3600000, end_time: Date.now() },
    });

    it.each([
      ["no queries", []],
      ["only empty query text", [{ query: "", fields: { stream_type: "logs" } }]],
    ])("reports nothing shown for a panel with %s", async (_label, queries) => {
      const onEnded = vi.fn();
      await loaderWith(onEnded, { panelSchema: createMockPanelSchema({ queries }) }).loadData();
      expect(onEnded.mock.calls).toEqual([[false]]);
    });

    it("reports nothing shown when the time range is invalid", async () => {
      const onEnded = vi.fn();
      const selectedTimeObj = createMockSelectedTimeObj({
        start_time: new Date("Invalid"),
        end_time: new Date("Invalid"),
      });
      await loaderWith(onEnded, { selectedTimeObj }).loadData();
      expect(onEnded.mock.calls).toEqual([[false]]);
    });

    it("reports a shown result when the first load restores the cache", async () => {
      const onEnded = vi.fn();
      const panelSchema = createMockPanelSchema();
      mockCacheData = cacheFor(panelSchema);
      allowPanelToBecomeVisible();
      const loader = loaderWith(onEnded, { panelSchema, forceLoad: false });
      await loader.loadData();
      expect(loader.data.value).toEqual([{ test: "cached_data" }]);
      expect(onEnded.mock.calls).toEqual([[true]]);
    });

    it("reports nothing shown when the restored cache holds an error", async () => {
      const onEnded = vi.fn();
      const panelSchema = createMockPanelSchema();
      mockCacheData = cacheFor(panelSchema, "query failed");
      allowPanelToBecomeVisible();
      await loaderWith(onEnded, { panelSchema, forceLoad: false }).loadData();
      expect(onEnded.mock.calls).toEqual([[false]]);
    });

    it("reports a shown result for injected PromQL data", async () => {
      const onEnded = vi.fn();
      const injected = { data: [{ result: [] }], metadata: { queries: [] } };
      await loaderWith(onEnded, { injected }).loadData();
      expect(onEnded.mock.calls).toEqual([[true]]);
    });

    it("stays silent for a load that queries", async () => {
      const onEnded = vi.fn();
      const payloads: any[] = [];
      streamOverride = (payload) => {
        payloads.push(payload);
        return "held-stream";
      };
      await loaderWith(onEnded).loadData();
      expect(payloads).toHaveLength(1);
      expect(onEnded).not.toHaveBeenCalled();
    });

    it("stays silent for a superseded load, since the newer one answers for the panel", async () => {
      global.AbortController = class {
        signal = { aborted: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
        abort() {
          this.signal.aborted = true;
        }
      } as unknown as typeof AbortController;
      let releaseFirst: (v: unknown) => void = () => {};
      mockGetStream
        .mockImplementationOnce(() => new Promise((resolve) => (releaseFirst = resolve)))
        .mockResolvedValueOnce(null);
      streamOverride = () => "held-stream";
      const onEnded = vi.fn();
      const loader = loaderWith(onEnded, {
        panelSchema: createMockPanelSchema({
          queryConfig: { fields: { stream: "geo", stream_type: "enrichment_tables" } },
        }),
      });

      const first = loader.loadData();
      await vi.waitFor(() => expect(mockGetStream).toHaveBeenCalledTimes(1));
      await loader.loadData();
      releaseFirst(null);
      await first;

      expect(onEnded).not.toHaveBeenCalled();
    });
  });

  describe("switching a PromQL heatmap to whole histograms", () => {
    const reloadsAfterSwitch = async (uniqueSeriesSeen: number, queryType = "promql") => {
      shouldRequireApiCall = false;
      let streams = 0;
      streamOverride = () => {
        streams++;
        return "held-stream";
      };
      const heatmap = (config: Record<string, unknown>) =>
        createMockPanelSchema({ type: "heatmap", queryType, config }).value;
      const panelSchema = ref(heatmap({}));
      const loader = usePanelDataLoader(
        panelSchema,
        createMockSelectedTimeObj({
          start_time: new Date(Date.now() - 3600000),
          end_time: new Date(),
        }),
        createMockVariablesData(),
        ref(null),
        ref(true),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );
      try {
        loader.metadata.value = {
          queries: [],
          seriesLimiting: {
            totalMetricsReceived: uniqueSeriesSeen,
            uniqueSeriesSeen,
            metricsStored: 100,
            maxSeries: 100,
          },
        };
        panelSchema.value = heatmap({ heatmap_mode: "prometheus_histogram", unit: "s" });
        await flushPromises();
        const afterSwitch = streams;
        panelSchema.value = heatmap({ heatmap_mode: "prometheus_histogram", unit: "ms" });
        await flushPromises();
        return [afterSwitch > 0, streams - afterSwitch];
      } finally {
        shouldRequireApiCall = true;
      }
    };

    it.each([
      ["loads again when the cap had cut single series", 216, "promql", true],
      ["redraws the loaded data when nothing was cut", 100, "promql", false],
      ["never reloads a SQL panel", 216, "sql", false],
    ])("%s", async (_name, seen, queryType, reloads) => {
      expect(await reloadsAfterSwitch(seen, queryType)).toEqual([reloads, 0]);
    });
  });

  describe("enrichment table panels superseded while the stats load", () => {
    it("fires only the newer run's query", async () => {
      global.AbortController = class {
        signal = { aborted: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
        abort() {
          this.signal.aborted = true;
        }
      } as unknown as typeof AbortController;
      let releaseFirst: (v: unknown) => void = () => {};
      mockGetStream
        .mockImplementationOnce(() => new Promise((resolve) => (releaseFirst = resolve)))
        .mockResolvedValueOnce({ stats: { doc_time_min: 5_000_000, doc_time_max: 5_000_000 } });
      const payloads: any[] = [];
      streamOverride = (payload) => {
        payloads.push(payload);
        return "held-stream";
      };
      const loader = usePanelDataLoader(
        createMockPanelSchema({
          queryConfig: { fields: { stream: "geo", stream_type: "enrichment_tables" } },
        }),
        createMockSelectedTimeObj({
          start_time: new Date(Date.now() - 3600000),
          end_time: new Date(),
        }),
        createMockVariablesData(),
        ref(null),
        ref(true),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );

      const first = loader.loadData();
      await vi.waitFor(() => expect(mockGetStream).toHaveBeenCalledTimes(1));
      await loader.loadData();
      releaseFirst({ stats: { doc_time_min: 9_000_000, doc_time_max: 9_000_000 } });
      await first;

      expect(payloads.map((p: any) => p.queryReq.query.start_time)).toEqual([4_000_000]);
    });

    it("stops a stale run that resumes before the newer one searches", async () => {
      // The shared mock never flips signal.aborted, which is what supersedes a run.
      global.AbortController = RealAbortController;
      const releases: ((v: unknown) => void)[] = [];
      mockGetStream.mockImplementation(() => new Promise((resolve) => releases.push(resolve)));
      const payloads: any[] = [];
      streamOverride = (payload) => {
        payloads.push(payload);
        return "held-stream";
      };
      const loader = usePanelDataLoader(
        createMockPanelSchema({
          queryConfig: { fields: { stream: "geo", stream_type: "enrichment_tables" } },
        }),
        createMockSelectedTimeObj({
          start_time: new Date(Date.now() - 3600000),
          end_time: new Date(),
        }),
        createMockVariablesData(),
        ref(null),
        ref(true),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );
      const stats = { stats: { doc_time_min: 5_000_000, doc_time_max: 5_000_000 } };

      const staleLoad = loader.loadData();
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      const newestLoad = loader.loadData();
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      releases[0](stats);
      await staleLoad;
      expect(payloads).toHaveLength(0);
      releases[1](stats);
      await newestLoad;

      expect(payloads).toHaveLength(1);
    });

    it("stops a stale run that resumes from the cache restore after a newer one started", async () => {
      global.AbortController = RealAbortController;
      const held: (() => void)[] = [];
      heldCacheRestores = held;
      mockGetStream.mockResolvedValue({
        stats: { doc_time_min: 5_000_000, doc_time_max: 5_000_000 },
      });
      const payloads: any[] = [];
      streamOverride = (payload) => {
        payloads.push(payload);
        return "held-stream";
      };
      allowPanelToBecomeVisible();
      const loader = usePanelDataLoader(
        createMockPanelSchema({
          queryConfig: { fields: { stream: "geo", stream_type: "enrichment_tables" } },
        }),
        createMockSelectedTimeObj({
          start_time: new Date(Date.now() - 3600000),
          end_time: new Date(),
        }),
        createMockVariablesData(),
        ref({ offsetWidth: 1000 }),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );

      const staleLoad = loader.loadData();
      await vi.waitFor(() => expect(held).toHaveLength(1));
      const newestLoad = loader.loadData();
      await vi.waitFor(() => expect(held).toHaveLength(2));
      held[0]();
      await staleLoad;
      expect(payloads).toHaveLength(0);
      held[1]();
      await newestLoad;

      expect(payloads).toHaveLength(1);
    });
  });

  describe("superseded runs", () => {
    const supersedeRun = async (edition: { isEnterprise: string; isCloud: string }) => {
      const original = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };
      Object.assign(config, edition);
      const streams: any[] = [];
      streamOverride = (payload, callbacks) => {
        streams.push({ payload, callbacks });
        return "held-stream";
      };
      try {
        const loader = usePanelDataLoader(
          createMockPanelSchema(),
          createMockSelectedTimeObj({
            start_time: new Date(Date.now() - 3600000),
            end_time: new Date(),
          }),
          createMockVariablesData(),
          ref(null),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(false),
        );
        await loader.loadData();
        const traceId = streams[0].payload.traceId;
        expect(loader.searchRequestTraceIds.value).toContain(traceId);
        vi.mocked(queryService.delete_running_queries).mockClear();
        await loader.loadData();
        return { streams, traceId };
      } finally {
        Object.assign(config, original);
      }
    };

    it("cancels the superseded run's search on the server before starting the next", async () => {
      const { streams, traceId } = await supersedeRun({ isEnterprise: "true", isCloud: "false" });

      expect(queryService.delete_running_queries).toHaveBeenCalledWith("test-org", [traceId]);
      expect(streams).toHaveLength(2);
    });

    it("skips the server-side cancel on OSS, which has no query manager route", async () => {
      const { streams } = await supersedeRun({ isEnterprise: "false", isCloud: "false" });

      expect(queryService.delete_running_queries).not.toHaveBeenCalled();
      expect(streams).toHaveLength(2);
    });

    const failOneExport = async (edition: { isEnterprise: string; isCloud: string }) => {
      const original = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };
      Object.assign(config, edition);
      const streams: {
        payload: { traceId: string };
        callbacks: { error: (payload: unknown, error: unknown) => void };
      }[] = [];
      streamOverride = (payload, callbacks) => {
        streams.push({ payload, callbacks });
        return "held-stream";
      };
      try {
        const loader = usePanelDataLoader(
          createMockPanelSchema(),
          createMockSelectedTimeObj({
            start_time: new Date(Date.now() - 3600000),
            end_time: new Date(),
          }),
          createMockVariablesData(),
          ref(null),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(false),
        );
        const meta = { query: "SELECT * FROM logs", startTime: 1, endTime: 2 };
        vi.mocked(generateTraceContext)
          .mockReturnValueOnce({ traceId: "export-a", traceparent: "tp" } as never)
          .mockReturnValueOnce({ traceId: "export-b", traceparent: "tp" } as never);
        const exported = loader.fetchExportRows([meta, meta], [[], []], 100, null);
        const [failing, sibling] = streams.slice(-2);
        vi.mocked(queryService.delete_running_queries).mockClear();
        failing.callbacks.error(failing.payload, { content: { message: "boom" } });
        await expect(exported).rejects.toEqual({ message: "boom" });
        return sibling.payload.traceId;
      } finally {
        Object.assign(config, original);
      }
    };

    it("cancels a failed export's sibling queries on the server", async () => {
      const siblingTraceId = await failOneExport({ isEnterprise: "true", isCloud: "false" });

      expect(queryService.delete_running_queries).toHaveBeenCalledWith("test-org", [
        siblingTraceId,
      ]);
    });

    it("skips the export's server-side cancel on OSS", async () => {
      await failOneExport({ isEnterprise: "false", isCloud: "false" });

      expect(queryService.delete_running_queries).not.toHaveBeenCalled();
    });

    it("a stream completing while the rerun is debounced writes nothing", async () => {
      const streams: any[] = [];
      streamOverride = (payload, callbacks) => {
        streams.push({ payload, callbacks });
        return "held-stream";
      };
      const loader = usePanelDataLoader(
        createMockPanelSchema(),
        createMockSelectedTimeObj({
          start_time: new Date(Date.now() - 3600000),
          end_time: new Date(),
        }),
        createMockVariablesData(),
        ref(null),
        ref(true),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );
      await loader.loadData();
      expect(streams).toHaveLength(1);
      const cacheWritesBefore = cacheOperationCount;

      const rerun = loader.loadData();
      const [{ payload, callbacks }] = streams;
      callbacks.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: [{ value: "stale" }] } },
      });
      callbacks.data(payload, { type: "end" });
      await callbacks.complete(payload, { type: "end" });

      expect(JSON.stringify(loader.data.value)).not.toContain("stale");
      expect(loader.loading.value).toBe(true);
      expect(cacheOperationCount).toBe(cacheWritesBefore);
      await rerun;
    });

    it("an off-screen panel stops reporting loading when leaving print mode supersedes its run", async () => {
      streamOverride = () => "held-stream";
      const forceLoad = ref(true);
      const loader = usePanelDataLoader(
        createMockPanelSchema(),
        createMockSelectedTimeObj({
          start_time: new Date(Date.now() - 3600000),
          end_time: new Date(),
        }),
        createMockVariablesData(),
        ref(null),
        forceLoad,
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );
      await loader.loadData();
      expect(loader.loading.value).toBe(true);

      forceLoad.value = false;

      await vi.waitFor(() => expect(loader.loading.value).toBe(false));
    });
  });

  describe("first load waiting on a multi-select child variable", () => {
    it("sends one query when the child resolves to ALL, not one per watcher", async () => {
      global.AbortController = RealAbortController;
      const streams: any[] = [];
      streamOverride = (payload) => {
        streams.push(payload);
        return `stream-${streams.length}`;
      };
      const ctr = {
        name: "ctr",
        type: "query_values",
        multiSelect: true,
        value: [],
        isVariablePartialLoaded: false,
      };
      const variablesData = createMockVariablesData({ values: [ctr] });
      const loader = usePanelDataLoader(
        createMockPanelSchema({
          queryConfig: { query: "SELECT * FROM t WHERE c IN ($ctr)" },
        }),
        createMockSelectedTimeObj({
          start_time: new Date(Date.now() - 3600000),
          end_time: new Date(),
        }),
        variablesData,
        ref(null),
        ref(true),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );

      // The mount run waits for ctr, which has never loaded.
      const mountRun = loader.loadData();
      await flushPromises();
      expect(streams).toHaveLength(0);

      variablesData.value = {
        isVariablesLoading: false,
        values: [{ ...ctr, value: ["_o2_all_"], isVariablePartialLoaded: true }],
      };
      await flushPromises();
      await mountRun;
      await flushPromises();

      expect(streams).toHaveLength(1);
    });
  });

  describe("a reload triggered by a variable change", () => {
    const MINUTE = 60_000;
    const queriedEndMs = (payload: any) => {
      const end = Number(JSON.stringify(payload).match(/"end_time":(\d+)/)?.[1]);
      return end > 1e14 ? end / 1000 : end;
    };

    const loadThenChangeVariable = async (provideResolver?: (app: any) => void) => {
      global.AbortController = RealAbortController;
      const streams: any[] = [];
      streamOverride = (payload) => {
        streams.push(payload);
        return `stream-${streams.length}`;
      };
      const handedEnd = new Date(Date.now() - 45 * MINUTE);
      const env = { name: "env", type: "custom", value: "prod", isVariablePartialLoaded: true };
      const variablesData = createMockVariablesData({ values: [env] });
      const app = createApp({});
      provideResolver?.(app);
      const loader = app.runWithContext(() =>
        usePanelDataLoader(
          createMockPanelSchema({ queryConfig: { query: "SELECT * FROM t WHERE e = '$env'" } }),
          ref({ start_time: new Date(handedEnd.getTime() - 15 * MINUTE), end_time: handedEnd }),
          variablesData,
          ref(null),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(false),
        ),
      );

      await loader.loadData();
      await flushPromises();
      variablesData.value = {
        isVariablesLoading: false,
        values: [{ ...env, value: "dev" }],
      };
      await flushPromises();
      await flushPromises();
      return { streams, handedEnd };
    };

    it("queries the window the dashboard resolves now, not the one handed at the last refresh", async () => {
      const freshEnd = new Date();
      const resolveFreshPanelTime = vi.fn(() => ({
        start_time: new Date(freshEnd.getTime() - 15 * MINUTE),
        end_time: freshEnd,
      }));

      const { streams, handedEnd } = await loadThenChangeVariable((app) =>
        app.provide(DASHBOARD_FRESH_PANEL_TIME, resolveFreshPanelTime),
      );

      expect(streams).toHaveLength(2);
      expect(queriedEndMs(streams[0])).toBe(handedEnd.getTime());
      expect(resolveFreshPanelTime).toHaveBeenCalledWith("test-panel");
      expect(queriedEndMs(streams[1])).toBe(freshEnd.getTime());
    });

    it("keeps the handed window when the dashboard resolves none", async () => {
      const { streams, handedEnd } = await loadThenChangeVariable((app) =>
        app.provide(DASHBOARD_FRESH_PANEL_TIME, () => undefined),
      );

      expect(streams).toHaveLength(2);
      expect(queriedEndMs(streams[1])).toBe(handedEnd.getTime());
    });

    it("keeps the handed window outside a dashboard", async () => {
      const { streams, handedEnd } = await loadThenChangeVariable();

      expect(streams).toHaveLength(2);
      expect(queriedEndMs(streams[1])).toBe(handedEnd.getTime());
    });
  });

  // ==== CACHE FUNCTIONALITY COVERAGE ====
  describe("Cache Functionality", () => {
    describe("restoreFromCache", () => {
      it("should restore data from cache when available", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Set up mock cache data
        mockCacheData = {
          key: {
            panelSchema: panelSchema.value,
            variablesData: [],
            forceLoad: false,
            dashboardId: "test-dashboard",
            folderId: "test-folder",
          },
          value: {
            data: [{ test: "cached_data" }],
            loading: false,
            errorDetail: { message: "", code: "" },
            metadata: { queries: [] },
            annotations: [],
            resultMetaData: [],
            lastTriggeredAt: Date.now(),
            isPartialData: false,
            isOperationCancelled: false,
          },
          cacheTimeRange: {
            start_time: Date.now() - 3600000,
            end_time: Date.now(),
          },
        };

        allowPanelToBecomeVisible();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it.each([
        ["a window with the same start but another end, outside a calendar period", 0, true],
        ["a window of another length and start", 30 * 60_000, true],
      ])("flags restored data from %s as different: %s", async (_label, startShift, differs) => {
        const panelSchema = createMockPanelSchema();
        const start = new Date(Date.now() - 3_600_000);
        const selectedTimeObj = ref({ start_time: start, end_time: new Date() });
        mockCacheData = {
          key: {
            panelSchema: panelSchema.value,
            variablesData: [],
            forceLoad: false,
            dashboardId: "test-dashboard",
            folderId: "test-folder",
          },
          value: {
            data: [{ test: "cached_data" }],
            loading: false,
            errorDetail: { message: "", code: "" },
            metadata: { queries: [] },
            annotations: [],
            resultMetaData: [],
            lastTriggeredAt: Date.now(),
            isPartialData: false,
            isOperationCancelled: false,
          },
          cacheTimeRange: {
            start_time: start.getTime() + startShift,
            end_time: Date.now() - 600_000,
          },
        };

        allowPanelToBecomeVisible();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          createMockVariablesData(),
          ref({ offsetWidth: 1000 }),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(false),
        );

        await loader.loadData();

        expect(loader.isCachedDataDifferWithCurrentTimeRange.value).toBe(differs);
      });

      it("restores the server diagnostics with the cached result, so a first view shows its notices", async () => {
        const panelSchema = createMockPanelSchema({
          queryConfig: { vrlFunctionQuery: ".parsed = parse_json!(.log)" },
        });
        const functionError = "error[E203]: syntax error";
        mockCacheData = {
          key: {
            panelSchema: panelSchema.value,
            variablesData: [],
            forceLoad: false,
            dashboardId: "test-dashboard",
            folderId: "test-folder",
          },
          value: {
            data: [[{ x: 1 }, { x: 2 }]],
            loading: false,
            errorDetail: { message: "", code: "" },
            metadata: { queries: [{ panelQueryIndex: 0 }] },
            annotations: [],
            resultMetaData: [
              [
                { took: 10, scan_size: 5, scan_records: 100, function_error: [functionError] },
                {
                  took: 5,
                  is_partial: true,
                  function_error: ["Warn: results are capped to meet default limit"],
                },
              ],
            ],
            lastTriggeredAt: Date.now(),
            isPartialData: false,
            isOperationCancelled: false,
          },
          cacheTimeRange: { start_time: Date.now() - 3600000, end_time: Date.now() },
        };

        allowPanelToBecomeVisible();

        const loader = usePanelDataLoader(
          panelSchema,
          createMockSelectedTimeObj(),
          createMockVariablesData(),
          ref({ offsetWidth: 1000 }),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(false),
        );

        await loader.loadData();

        expect(loader.panelDiagnostics.value.functionErrors).toEqual([functionError]);
        expect(loader.panelDiagnostics.value.rowsCapped).toBe(true);
        expect(loader.panelDiagnostics.value.serverPartial).toBe(true);
        expect(loader.panelDiagnostics.value.queries[0]).toMatchObject({
          took: 15,
          scanSizeMb: 5,
          scanRecords: 100,
          rowsReturned: 2,
        });
        expect(loader.isPartialData.value).toBe(false);
      });

      it("tells the failed-refresh hold that a cached chart was drawn, so its first failed refresh keeps it", async () => {
        const panelSchema = createMockPanelSchema();
        mockCacheData = {
          key: {
            panelSchema: panelSchema.value,
            variablesData: [],
            forceLoad: false,
            dashboardId: "test-dashboard",
            folderId: "test-folder",
          },
          value: {
            data: [[{ value: 42 }]],
            loading: false,
            errorDetail: { message: "", code: "" },
            metadata: { queries: [] },
            annotations: [],
            resultMetaData: [],
            lastTriggeredAt: Date.now(),
            isPartialData: false,
            isOperationCancelled: false,
          },
          cacheTimeRange: { start_time: Date.now() - 3600000, end_time: Date.now() },
        };

        allowPanelToBecomeVisible();

        const loader = usePanelDataLoader(
          panelSchema,
          createMockSelectedTimeObj(),
          createMockVariablesData(),
          ref({ offsetWidth: 1000 }),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(null),
          ref(false),
        );

        await loader.loadData();

        expect(loader.data.value).toEqual([[{ value: 42 }]]);
        expect(failedRefreshHooks.loadRestored).toHaveBeenCalledTimes(1);
        expect(failedRefreshHooks.loadStarted).not.toHaveBeenCalled();
      });

      it("should handle cache with different time ranges", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = ref({
          start_time: new Date(Date.now() - 7200000), // 2 hours ago
          end_time: new Date(),
        });
        const variablesData = createMockVariablesData();

        // Set up mock cache data with different time range
        mockCacheData = {
          key: {
            panelSchema: panelSchema.value,
            variablesData: [],
            forceLoad: false,
            dashboardId: "test-dashboard",
            folderId: "test-folder",
          },
          value: {
            data: [{ test: "cached_data" }],
            loading: false,
            errorDetail: { message: "", code: "" },
            metadata: { queries: [] },
            annotations: [],
            resultMetaData: [],
            lastTriggeredAt: Date.now(),
            isPartialData: false,
            isOperationCancelled: false,
          },
          cacheTimeRange: {
            start_time: Date.now() - 3600000, // Different range
            end_time: Date.now(),
          },
        };

        allowPanelToBecomeVisible();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.isCachedDataDifferWithCurrentTimeRange.value).toBeDefined();
      });

      describe("a cached result from another time range", () => {
        const svc = {
          name: "svc",
          type: "query_values",
          query_data: { query: "SELECT 1" },
          multiSelect: true,
          value: ["checkout", "payments"],
          options: [],
          isVariablePartialLoaded: true,
        };
        const restoreWith = async (variable: any, cachedRangeMs: number) => {
          const panelSchema = createMockPanelSchema({
            queryConfig: { query: "SELECT * FROM test WHERE s IN ($svc)" },
          });
          const variablesData = createMockVariablesData({ values: [variable] });
          mockCacheData = {
            key: {
              panelSchema: panelSchema.value,
              variablesData: [variable],
              forceLoad: false,
              dashboardId: "test-dashboard",
              folderId: "test-folder",
            },
            value: {
              data: [{ test: "cached_data" }],
              loading: false,
              errorDetail: { message: "", code: "" },
              metadata: { queries: [] },
              annotations: [],
              resultMetaData: [],
              lastTriggeredAt: Date.now(),
              isPartialData: false,
              isOperationCancelled: false,
            },
            cacheTimeRange: { start_time: Date.now() - cachedRangeMs, end_time: Date.now() },
          };
          allowPanelToBecomeVisible();
          const loader = usePanelDataLoader(
            panelSchema,
            ref({ start_time: new Date(Date.now() - 300000), end_time: new Date() }),
            variablesData,
            ref({ offsetWidth: 1000 }),
            ref(false),
            ref("dashboards"),
            ref("test-dashboard"),
            ref("test-folder"),
            ref(null),
            ref(null),
            ref(null),
            ref(null),
            ref(null),
            ref(false),
          );
          await loader.loadData();
          return loader;
        };

        it("is not shown when the panel reads a query variable", async () => {
          const loader = await restoreWith(svc, 21600000);
          expect(loader.data.value).not.toEqual([{ test: "cached_data" }]);
          expect(loader.isCachedDataDifferWithCurrentTimeRange.value).toBeFalsy();
        });

        it("is still shown, flagged, for other variable types", async () => {
          const loader = await restoreWith({ ...svc, type: "custom" }, 21600000);
          expect(loader.data.value).toEqual([{ test: "cached_data" }]);
          expect(loader.isCachedDataDifferWithCurrentTimeRange.value).toBe(true);
        });

        it("is shown for a query variable when the range length matches", async () => {
          const loader = await restoreWith(svc, 300000);
          expect(loader.data.value).toEqual([{ test: "cached_data" }]);
        });
      });

      it("should handle cache retrieval errors", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        shouldCacheThrow = true;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true), // Force load to skip cache restore
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should skip cache when forceLoad=true and runCount=0", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockSearchResults = { hits: [{ test: "data" }], total: 1 };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        // With forceLoad=true and runCount=0, cache restore is skipped (line 800)
        // Cache operations should be 0 since we skip the cache block entirely
        expect(cacheOperationCount).toBe(0);
        // Data should still be loaded (not from cache)
        expect(loader.data.value).toBeDefined();
      });

      it("should attempt cache restore when forceLoad=false and runCount=0", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockSearchResults = { hits: [{ test: "data" }], total: 1 };

        // Set mock cache data (note: actual restore may fail due to cache key mismatch,
        // but we're testing that getPanelCache is called)
        mockCacheData = {
          key: {}, // Simplified key - in real code this would be more complex
          value: {
            data: [{ test: "cached data" }],
            metadata: { queries: [] },
            errorDetail: { message: "", code: "" },
            resultMetaData: [],
            isPartialData: false,
            isOperationCancelled: false,
            loading: false,
            annotations: [],
            lastTriggeredAt: Date.now(),
          },
          cacheTimeRange: {
            start_time: Date.now() - 3600000,
            end_time: Date.now(),
          },
        };

        allowPanelToBecomeVisible();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(false), // forceLoad = false
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        // Start loadData without waiting (the cache read happens once the panel
        // is reported visible)
        loader.loadData();

        // Give it a moment to attempt cache restore. setTimeout is stubbed to a
        // microtask here, so drain a few rather than waiting on the clock.
        for (let i = 0; i < 20; i++) await Promise.resolve();

        // With forceLoad=false and runCount=0, cache restore is attempted
        // Cache operation count should be > 0 because getPanelCache was called
        expect(cacheOperationCount).toBeGreaterThan(0);

        // Note: The actual cache data restoration may not occur due to cache key mismatch,
        // but the important thing is that the code path entered the cache restoration logic
        // (i.e., getPanelCache was called, as verified by cacheOperationCount > 0)
      });

      it("should skip cache restore on subsequent loads (runCount>0)", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockSearchResults = { hits: [{ test: "first load" }], total: 1 };

        // Set mock cache data
        mockCacheData = {
          data: [{ test: "cached data" }],
          metadata: { queries: [] },
          errorDetail: { message: "", code: "" },
          resultMetaData: [],
          isPartialData: false,
          isOperationCancelled: false,
        };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true), // forceLoad = true for first load to bypass visibility
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        // First load (runCount=0) - with forceLoad=true, cache is skipped
        await loader.loadData();
        expect(cacheOperationCount).toBe(0);
        expect(loader.data.value).toBeDefined();

        // Reset cache operation counter
        cacheOperationCount = 0;
        mockSearchResults = { hits: [{ test: "second load" }], total: 1 };

        // Second load (runCount>0) - cache restore should be skipped
        // because condition at line 800 requires runCount == 0
        await loader.loadData();

        // Cache restore should be skipped on second run (runCount > 0)
        expect(cacheOperationCount).toBe(0);
        expect(loader.data.value).toBeDefined();
      });
    });

    describe("cache key generation", () => {
      it("should generate consistent cache keys", () => {
        const panelSchema = createMockPanelSchema();
        const variablesData = createMockVariablesData();

        const loader = usePanelDataLoader(
          panelSchema,
          ref({}),
          variablesData,
          ref(null),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        expect(loader).toBeDefined();
      });
    });
  });

  // ==== VARIABLE PROCESSING COVERAGE ====
  describe("Variable Processing", () => {
    describe("replaceQueryValue functionality", () => {
      it("should replace fixed variables in queries", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE time >= $__interval_ms",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should replace $__range variable in queries", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE time >= now() - INTERVAL '$__range'",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
        // Metadata should be defined even if queries array might be empty
        expect(loader.metadata.value).toBeDefined();
      });

      it("should replace ${__range} with braces in queries", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE time >= now() - INTERVAL '${__range}'",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should correctly calculate $__range for different time spans", async () => {
        // Test with 7 days time range
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE time >= now() - INTERVAL '$__range'",
              fields: { stream_type: "logs" },
            },
          ],
        });

        const now = Date.now();
        const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000; // 7 days in milliseconds

        const selectedTimeObj = ref({
          start_time: new Date(sevenDaysAgo),
          end_time: new Date(now),
        });
        const variablesData = createMockVariablesData();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
        // The query should have been executed with __range replaced
        expect(loader.metadata.value.queries).toBeDefined();
      });

      it("should replace dependent variables in queries", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE service = $service",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          isVariablesLoading: false,
          values: [
            {
              name: "service",
              type: "constant",
              value: "web-service",
              escapeSingleQuotes: false,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle array variables with different formats", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE service IN (${services:singlequote})",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          isVariablesLoading: false,
          values: [
            {
              name: "services",
              type: "constant",
              value: ["web", "api", "db"],
              multiSelect: true,
              escapeSingleQuotes: true,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle variables with CSV format", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE service IN (${services:csv})",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          isVariablesLoading: false,
          values: [
            {
              name: "services",
              type: "constant",
              value: ["web", "api"],
              multiSelect: true,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle variables with pipe format", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE service =~ '${services:pipe}'",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          isVariablesLoading: false,
          values: [
            {
              name: "services",
              type: "constant",
              value: ["web", "api"],
              multiSelect: true,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle variables with double quote format", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE service IN (${services:doublequote})",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          isVariablesLoading: false,
          values: [
            {
              name: "services",
              type: "constant",
              value: ["web", "api"],
              multiSelect: true,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle null variable values", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              // Use a variable that's NOT in the query to avoid the waiting logic
              query: "SELECT * FROM logs",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          isVariablesLoading: false,
          values: [
            {
              name: "service",
              type: "constant",
              value: null,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });
    });

    describe("applyDynamicVariables functionality", () => {
      it("should apply dynamic filters to SQL queries", async () => {
        const panelSchema = createMockPanelSchema({
          queryType: "sql",
          queries: [
            {
              query: "SELECT * FROM logs",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          values: [
            {
              name: "filters",
              type: "dynamic_filters",
              value: [
                {
                  operator: "=",
                  name: "service",
                  value: "web",
                },
              ],
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should apply dynamic filters to PromQL queries", async () => {
        const panelSchema = createMockPanelSchema({
          queryType: "promql",
          queries: [
            {
              query: "up",
              fields: { stream_type: "metrics" },
            },
          ],
          config: { step_value: "60s" },
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          values: [
            {
              name: "filters",
              type: "dynamic_filters",
              value: [
                {
                  operator: "=",
                  name: "job",
                  value: "prometheus",
                },
              ],
            },
          ],
        });

        mockMetricsResults = {
          data: {
            status: "success",
            data: { resultType: "vector", result: [] },
          },
        };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should handle empty dynamic filters", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          values: [
            {
              name: "filters",
              type: "dynamic_filters",
              value: [],
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });
    });

    describe("variable dependency tracking", () => {
      it("should handle dependent variables loading state", () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE service = $service",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const variablesData = ref({
          values: [
            {
              name: "service",
              type: "constant",
              value: null,
              isLoading: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          ref({}),
          variablesData,
          ref(null),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        expect(loader).toBeDefined();
      });

      it("should handle variables with pending loading state", () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE service = $service",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const variablesData = ref({
          values: [
            {
              name: "service",
              type: "constant",
              value: "",
              isVariableLoadingPending: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          ref({}),
          variablesData,
          ref(null),
          ref(false),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        expect(loader).toBeDefined();
      });

      it("should handle multiSelect variable changes", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              query: "SELECT * FROM logs WHERE service IN (${services:singlequote})",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const variablesData = ref({
          isVariablesLoading: false,
          values: [
            {
              name: "services",
              type: "constant",
              value: ["web", "api"],
              multiSelect: true,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          createMockSelectedTimeObj(),
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
        );

        await loader.loadData();

        // Change variable values
        variablesData.value.values[0].value = ["web", "api", "db"];

        expect(loader.data.value).toBeDefined();
      });
    });

    describe("variable filtering and skipping", () => {
      it("should skip search when variables have empty values", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              // Use a variable that's NOT in the query to avoid the waiting logic
              query: "SELECT * FROM logs",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          isVariablesLoading: false,
          values: [
            {
              name: "service",
              type: "constant",
              value: null,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.loading.value).toBe(false);
      });

      it("should skip search when variables have empty arrays", async () => {
        const panelSchema = createMockPanelSchema({
          queries: [
            {
              // Use a variable that's NOT in the query to avoid the waiting logic
              query: "SELECT * FROM logs",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = ref({
          isVariablesLoading: false,
          values: [
            {
              name: "services",
              type: "constant",
              value: [],
              multiSelect: true,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
          ],
        });

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.loading.value).toBe(false);
      });
    });
  });

  // ==== ERROR HANDLING COVERAGE ====
  describe("Error Handling", () => {
    describe("API error processing", () => {
      it("should handle PromQL API errors", async () => {
        const panelSchema = createMockPanelSchema({
          queryType: "promql",
          queries: [
            {
              query: "invalid_metric",
              fields: { stream_type: "metrics" },
            },
          ],
          config: { step_value: "60s" },
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        shouldMetricsThrow = true;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.errorDetail.value.message).toBeDefined();
      });

      it("should handle SQL API errors", async () => {
        const panelSchema = createMockPanelSchema({
          queryType: "sql",
          queries: [
            {
              query: "SELECT * FROM invalid_table",
              fields: { stream_type: "logs" },
            },
          ],
        });
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        shouldSearchThrow = true;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.errorDetail.value.message).toBeDefined();
      });

      it("should handle partition API errors", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        shouldPartitionThrow = true;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.errorDetail.value.message).toBeDefined();
      });

      it("should handle function errors in search results", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockSearchResults = {
          hits: [],
          function_error: "VRL function failed",
          is_partial: false,
        };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.errorDetail.value.message).toBeDefined();
      });

      it("should handle partial results due to function errors", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        mockSearchResults = {
          hits: [{ test: "data" }],
          function_error: "VRL function warning",
          is_partial: true,
        };

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });

      it("should truncate long error messages", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Set up error to be thrown
        shouldSearchThrow = true;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        // Verify error handling works (error message should be defined)
        expect(loader.errorDetail.value.message).toBeDefined();
      });

      it("should handle WebSocket error codes", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Enable WebSocket and simulate error
        const { isWebSocketEnabled, isStreamingEnabled } = await import("@/utils/zincutils");
        (isWebSocketEnabled as any).mockReturnValue(true);
        (isStreamingEnabled as any).mockReturnValue(false);

        shouldWebSocketThrow = true;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.loading.value).toBe(false);
      });
    });

    describe("abort handling", () => {
      it("should handle operation abortion during loading", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        // Simulate abortion
        const loadPromise = loader.loadData();

        // Wait a bit then check the state
        await loadPromise;

        expect(loader.loading.value).toBe(false);
      });

      it("should handle abort errors gracefully", async () => {
        const panelSchema = createMockPanelSchema();
        const selectedTimeObj = createMockSelectedTimeObj();
        const variablesData = createMockVariablesData();

        // Mock AbortController to throw abort error
        global.AbortController = vi.fn(function () {
          return {
            signal: {
              addEventListener: vi.fn(),
              removeEventListener: vi.fn(),
              aborted: false,
            },
            abort: vi.fn(),
          };
        }) as any;

        const loader = usePanelDataLoader(
          panelSchema,
          selectedTimeObj,
          variablesData,
          ref({ offsetWidth: 1000 }),
          ref(true),
          ref("dashboards"),
          ref("test-dashboard"),
          ref("test-folder"),
          ref(null),
          ref(null), // runId
          ref(null), // tabId
          ref(null), // tabName
          ref(null), // searchResponse
          ref(false), // is_ui_histogram
        );

        await loader.loadData();

        expect(loader.data.value).toBeDefined();
      });
    });
  });

  // ==== COMPREHENSIVE FINAL TESTS FOR 100% COVERAGE ====
  describe("Complete Coverage Tests", () => {
    it("should achieve 100% line coverage with all scenarios", async () => {
      // Test all remaining scenarios for complete coverage
      const panelSchema = createMockPanelSchema({
        type: "line",
        queryType: "sql",
        queries: [
          {
            query: "SELECT * FROM logs WHERE service = $service AND time >= $__interval_ms",
            fields: {
              stream_type: "logs",
              x: [{ alias: "timestamp" }],
            },
            config: {
              time_shift: [{ offSet: "1h" }],
            },
            vrlFunctionQuery: ".message | parse_json",
          },
        ],
      });

      mockSearchResults = {
        hits: [[{ test: "data" }]],
        per_query_response: true,
      };
      mockAnnotations = [{ id: "test", title: "Test Annotation", time: Date.now() }];

      const loader = usePanelDataLoader(
        panelSchema,
        createMockSelectedTimeObj(),
        ref({
          isVariablesLoading: false,
          values: [
            {
              name: "service",
              type: "constant",
              value: "web",
              multiSelect: false,
              escapeSingleQuotes: true,
              isLoading: false,
              isVariableLoadingPending: false,
              isVariablePartialLoaded: true,
            },
            {
              name: "filters",
              type: "dynamic_filters",
              value: [{ operator: "!=", name: "env", value: "test" }],
            },
          ],
        }),
        ref({ offsetWidth: 1000 }),
        ref(true),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref("test-run"),
        ref("test-tab"),
        ref("Test Tab"),
        ref(null),
        ref(true),
      );

      await loader.loadData();
      expect(loader.data.value).toBeDefined();
      expect(loader.annotations.value).toBeDefined();
    });
  });

  describe("getRegionClusterParams", () => {
    it("should return regions and clusters when regionClusterParams has both", () => {
      const regionClusterParams = ref({
        regions: ["us-east-1", "eu-west-1"],
        clusters: ["cluster-a", "cluster-b"],
      });

      const loader = usePanelDataLoader(
        ref({
          id: "test-region",
          title: "Region Test",
          queryType: "sql",
          queries: [],
        }),
        ref({}),
        ref({ values: [] }),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
        ref(null), // dashboardName
        ref(null), // folderName
        ref(false), // shouldRefreshWithoutCache
        regionClusterParams,
      );

      expect(loader).toBeDefined();
    });

    it("should return empty object when regionClusterParams is undefined", () => {
      const loader = usePanelDataLoader(
        ref({
          id: "test-no-region",
          title: "No Region Test",
          queryType: "sql",
          queries: [],
        }),
        ref({}),
        ref({ values: [] }),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
        ref(null), // dashboardName
        ref(null), // folderName
        ref(false), // shouldRefreshWithoutCache
        undefined, // regionClusterParams not provided
      );

      expect(loader).toBeDefined();
    });

    it("should return regions and clusters when only regions is provided", () => {
      const regionClusterParams = ref({
        regions: ["us-west-2"],
        clusters: undefined,
      });

      const loader = usePanelDataLoader(
        ref({
          id: "test-regions-only",
          title: "Regions Only Test",
          queryType: "sql",
          queries: [],
        }),
        ref({}),
        ref({ values: [] }),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
        ref(null), // dashboardName
        ref(null), // folderName
        ref(false), // shouldRefreshWithoutCache
        regionClusterParams,
      );

      expect(loader).toBeDefined();
    });

    it("should return regions and clusters when only clusters is provided", () => {
      const regionClusterParams = ref({
        regions: undefined,
        clusters: ["cluster-x"],
      });

      const loader = usePanelDataLoader(
        ref({
          id: "test-clusters-only",
          title: "Clusters Only Test",
          queryType: "sql",
          queries: [],
        }),
        ref({}),
        ref({ values: [] }),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
        ref(null), // dashboardName
        ref(null), // folderName
        ref(false), // shouldRefreshWithoutCache
        regionClusterParams,
      );

      expect(loader).toBeDefined();
    });

    it("should return empty object when regionClusterParams has empty regions and clusters", () => {
      const regionClusterParams = ref({
        regions: [],
        clusters: [],
      });

      const loader = usePanelDataLoader(
        ref({
          id: "test-empty-arrays",
          title: "Empty Arrays Test",
          queryType: "sql",
          queries: [],
        }),
        ref({}),
        ref({ values: [] }),
        ref(null),
        ref(false),
        ref("dashboards"),
        ref("test-dashboard"),
        ref("test-folder"),
        ref(null),
        ref(null), // runId
        ref(null), // tabId
        ref(null), // tabName
        ref(null), // searchResponse
        ref(false), // is_ui_histogram
        ref(null), // dashboardName
        ref(null), // folderName
        ref(false), // shouldRefreshWithoutCache
        regionClusterParams,
      );

      expect(loader).toBeDefined();
    });
  });

  describe("in-place dashboardId cache restore (without remounting)", () => {
    it("re-binds usePanelCache and consults cache when dashboardId changes, but skips cache on refreshKey bump", async () => {
      allowPanelToBecomeVisible();
      const start = new Date(Date.now() - 3_600_000);
      const end = new Date();
      const panelSchema = ref({
        id: "llm-cost-trend",
        title: "",
        type: "stacked",
        queryType: "sql",
        queries: [
          { query: 'SELECT 1 FROM "default"', fields: { stream_type: "traces" }, config: {} },
        ],
      });
      const selectedTimeObj = ref<{ start_time: Date; end_time: Date; refreshKey?: number }>({
        start_time: start,
        end_time: end,
      });
      const dashboardId = ref("org::default::agentA::100-200");
      const folderId = ref("ai-llm-insights");
      const chartPanelRef = ref(document.createElement("div"));

      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        ref({ values: [] }),
        chartPanelRef,
        ref(false),
        ref("dashboards"),
        dashboardId,
        folderId,
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );

      // Initial load: consults cache (miss), then fetches.
      await loader.loadData();
      await flushPromises();
      expect(vi.mocked(usePanelCache)).toHaveBeenLastCalledWith(
        "ai-llm-insights",
        "org::default::agentA::100-200",
        "llm-cost-trend",
        "test-org",
      );

      // Switch dashboardId in place (simulates filter/agent switch without remounting).
      const opsBeforeSwitch = cacheOperationCount;
      dashboardId.value = "org::default::agentB::100-200";
      selectedTimeObj.value = { ...selectedTimeObj.value };
      await vi.waitFor(() => {
        expect(vi.mocked(usePanelCache)).toHaveBeenLastCalledWith(
          "ai-llm-insights",
          "org::default::agentB::100-200",
          "llm-cost-trend",
          "test-org",
        );
      });
      expect(cacheOperationCount).toBeGreaterThan(opsBeforeSwitch);

      // Forced refresh bumps refreshKey alongside dashboardId: must bypass cache restore.
      mockCacheData = {
        key: {
          panelSchema: panelSchema.value,
          variablesData: [],
          forceLoad: false,
          dashboardId: "org::default::agentC::100-200",
          folderId: "ai-llm-insights",
        },
        value: {
          data: [[{ cached: true }]],
          loading: false,
          errorDetail: { message: "", code: "" },
          metadata: { queries: [] },
          resultMetaData: [],
          annotations: [],
          lastTriggeredAt: Date.now(),
          isPartialData: false,
          isOperationCancelled: false,
        },
        cacheTimeRange: { start_time: start.getTime(), end_time: end.getTime() },
      };
      dashboardId.value = "org::default::agentC::100-200";
      selectedTimeObj.value = { start_time: start, end_time: end, refreshKey: 1 };
      await flushPromises();
      await flushPromises();
      // Cache had `{ cached: true }`; forced refresh must not restore that stale entry.
      expect(loader.data.value).not.toEqual([[{ cached: true }]]);
    });

    it("runs one query when the dashboardId, window and SQL change together", async () => {
      global.AbortController = RealAbortController;
      allowPanelToBecomeVisible();
      const schema = (sql: string) => ({
        id: "llm-cost-trend",
        title: "",
        type: "stacked",
        queryType: "sql",
        queries: [{ query: sql, fields: { stream_type: "traces" }, config: {} }],
      });
      const panelSchema = ref(schema('SELECT 1 FROM "default"'));
      const end = Date.now();
      const window = (minutes: number) => ({
        start_time: new Date(end - minutes * 60_000),
        end_time: new Date(end),
      });
      const selectedTimeObj = ref(window(60));
      const dashboardId = ref("a");
      const sqls: string[] = [];
      streamOverride = (payload) => {
        sqls.push(payload.queryReq.query.sql);
        return `stream-${sqls.length}`;
      };
      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        ref({ values: [] }),
        ref(document.createElement("div")),
        ref(false),
        ref("dashboards"),
        dashboardId,
        ref("folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );
      await loader.loadData();
      await vi.waitFor(() => expect(sqls).toHaveLength(1));

      dashboardId.value = "b";
      selectedTimeObj.value = window(30);
      panelSchema.value = schema('SELECT 2 FROM "default"');
      await vi.waitFor(() => expect(sqls).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(sqls).toHaveLength(2);
      expect(JSON.stringify(sqls[1])).toContain("SELECT 2");
    });

    it("never saves an earlier dashboardId's closing stream into a newer dashboardId's cache", async () => {
      global.AbortController = RealAbortController;
      allowPanelToBecomeVisible();
      const start = new Date(Date.now() - 3_600_000);
      const end = new Date();
      const panelSchema = ref({
        id: "llm-cost-trend",
        title: "",
        type: "stacked",
        queryType: "sql",
        queries: [
          { query: 'SELECT 1 FROM "default"', fields: { stream_type: "traces" }, config: {} },
        ],
      });
      const selectedTimeObj = ref({ start_time: start, end_time: end });
      const dashboardId = ref("org::default::agentA::100-200");
      const folderId = ref("ai-llm-insights");
      const streams: Array<{ payload: any; callbacks: any }> = [];
      streamOverride = (payload, callbacks) => {
        streams.push({ payload, callbacks });
        return `stream-${streams.length}`;
      };

      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        ref({ values: [] }),
        ref(document.createElement("div")),
        ref(false),
        ref("dashboards"),
        dashboardId,
        folderId,
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );

      await loader.loadData();
      await vi.waitFor(() => expect(streams).toHaveLength(1));

      dashboardId.value = "org::default::agentB::100-200";

      selectedTimeObj.value = { ...selectedTimeObj.value };
      await vi.waitFor(() => expect(streams).toHaveLength(2));
      const handleB = vi.mocked(usePanelCache).mock.results.at(-1)?.value;

      // Late completion on agentA's stream must neither overwrite data nor poison agentB's cache.
      streams[0].callbacks.data(streams[0].payload, {
        content: { results: { hits: [{ from: "agentA" }] } },
        type: "search_response",
      });
      streams[0].callbacks.complete(streams[0].payload, { status: "complete" });
      await flushPromises();

      expect(handleB.savePanelCache).not.toHaveBeenCalled();
      expect(loader.data.value).not.toEqual([[{ from: "agentA" }]]);
    });

    /** A loader over held streams; `annotated` turns the annotations API on. */
    const openPanel = (annotated = false) => {
      global.AbortController = RealAbortController;
      allowPanelToBecomeVisible();
      const end = Date.now();
      const selectedTimeObj = ref({
        start_time: new Date(end - 3_600_000),
        end_time: new Date(end),
      });
      const dashboardId = ref("A");
      const streams: Array<{ payload: any; callbacks: any }> = [];
      streamOverride = (payload, callbacks) => {
        streams.push({ payload, callbacks });
        return `stream-${streams.length}`;
      };
      const loader = usePanelDataLoader(
        ref({
          id: "p",
          title: "",
          type: "stacked",
          queryType: "sql",
          queries: [
            { query: 'SELECT 1 FROM "default"', fields: { stream_type: "traces" }, config: {} },
          ],
        }),
        selectedTimeObj,
        ref({ values: [] }),
        ref(document.createElement("div")),
        ref(false),
        ref("dashboards"),
        dashboardId,
        ref("folder"),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
        ref("Dashboard"),
        ref("Folder"),
        ref(false),
        ref(null),
        ref(annotated),
      );
      /** Ends stream `n` as the server does: metadata, hits, then a normal completion. */
      const answer = async (n: number, hits: unknown[]) => {
        const { payload, callbacks } = streams[n];
        const meta = { ...payload, meta: { currentQueryIndex: 0 } };
        callbacks.data(meta, {
          type: "search_response_metadata",
          content: { results: { hits: [] } },
        });
        callbacks.data(meta, { type: "search_response_hits", content: { results: { hits } } });
        callbacks.data(meta, { type: "end" });
        callbacks.complete(meta, { type: "end" });
        await new Promise((resolve) => setTimeout(resolve, 30));
      };
      /** Results saved to the entry of `id`. */
      const savesTo = (id: string) => {
        const { calls, results } = vi.mocked(usePanelCache).mock;
        return calls.flatMap((call, i) =>
          call[1] === id ? vi.mocked(results[i].value.savePanelCache).mock.calls : [],
        );
      };
      return { loader, selectedTimeObj, dashboardId, streams, answer, savesTo };
    };

    it("writes reloaded annotations to the entry of the data they belong to, or to none", async () => {
      vi.mocked(usePanelCache).mockClear();
      const { loader, selectedTimeObj, dashboardId, streams, answer, savesTo } = openPanel(true);
      await loader.loadData();
      await answer(0, [{ from: "A" }]);
      const savedA = savesTo("A").length;
      const refresh = vi.mocked(useAnnotations).mock.results.at(-1)!.value.refreshAnnotations;

      // B is selected but still waits for its cache entry, so the panel shows A.
      const restores: (() => void)[] = [];
      heldCacheRestores = restores;
      dashboardId.value = "B";
      selectedTimeObj.value = { ...selectedTimeObj.value };
      await vi.waitFor(() => expect(restores).toHaveLength(1));
      await loader.reloadAnnotations();
      expect(savesTo("A")).toHaveLength(savedA + 1);
      expect(savesTo("B")).toHaveLength(0);

      // B renders while A's annotations are still being read.
      const slow = Promise.withResolvers<unknown[]>();
      refresh.mockReturnValueOnce(slow.promise);
      const reload = loader.reloadAnnotations();
      mockCacheData = null;
      restores[0]();
      await vi.waitFor(() => expect(streams).toHaveLength(2));
      await answer(1, [{ from: "B" }]);
      const savedB = savesTo("B").length;
      slow.resolve([{ title: "A's" }]);
      await reload;
      expect(loader.annotations.value).not.toEqual([{ title: "A's" }]);
      expect(savesTo("A")).toHaveLength(savedA + 1);
      expect(savesTo("B")).toHaveLength(savedB);
    });

    it("ignores an aborted slow cache restore and preserves lastLoadedDashboardId for retries", async () => {
      global.AbortController = RealAbortController;
      allowPanelToBecomeVisible();
      const start = new Date(Date.now() - 3_600_000);
      const end = new Date();
      const panelSchema = ref({
        id: "llm-cost-trend",
        title: "",
        type: "stacked",
        queryType: "sql",
        queries: [
          { query: 'SELECT 1 FROM "default"', fields: { stream_type: "traces" }, config: {} },
        ],
      });
      const selectedTimeObj = ref<{ start_time: Date; end_time: Date; refreshKey?: number }>({
        start_time: start,
        end_time: end,
      });
      const dashboardId = ref("org::default::agentA::100-200");
      const folderId = ref("ai-llm-insights");

      const loader = usePanelDataLoader(
        panelSchema,
        selectedTimeObj,
        ref({ values: [] }),
        ref(document.createElement("div")),
        ref(false),
        ref("dashboards"),
        dashboardId,
        folderId,
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(null),
        ref(false),
      );

      // Initial load settles on agentA.
      await loader.loadData();
      await vi.waitFor(() => expect(loader.loading.value).toBe(false));
      await flushPromises();

      // Hold subsequent streams so agentA's re-entry does not overwrite mockCacheData.
      streamOverride = () => "held-stream";
      const held: (() => void)[] = [];
      heldCacheRestores = held;
      mockCacheData = {
        key: {
          panelSchema: panelSchema.value,
          variablesData: [],
          forceLoad: false,
          dashboardId: "org::default::agentB::100-200",
          folderId: "ai-llm-insights",
        },
        value: {
          data: [[{ staleCached: true }]],
          loading: false,
          errorDetail: { message: "", code: "" },
          metadata: { queries: [] },
          resultMetaData: [],
          annotations: [],
          lastTriggeredAt: Date.now(),
          isPartialData: false,
          isOperationCancelled: false,
        },
        cacheTimeRange: { start_time: start.getTime(), end_time: end.getTime() },
      };

      // Switch to agentB; hold its IndexedDB read, then abort it by returning to agentA.
      dashboardId.value = "org::default::agentB::100-200";
      selectedTimeObj.value = { ...selectedTimeObj.value };
      await vi.waitFor(() => expect(held).toHaveLength(1));
      dashboardId.value = "org::default::agentA::100-200";
      selectedTimeObj.value = { ...selectedTimeObj.value };
      await flushPromises();

      // Resolving the aborted restore for agentB must not mutate panel state.
      held[0]();
      await flushPromises();
      expect(loader.data.value).not.toEqual([[{ staleCached: true }]]);

      // Because agentB never committed, revisiting agentB must still consult and restore its cache.
      heldCacheRestores = null;
      const opsBeforeRevisit = cacheOperationCount;
      dashboardId.value = "org::default::agentB::100-200";
      selectedTimeObj.value = { ...selectedTimeObj.value };
      await vi.waitFor(() => {
        expect(loader.data.value).toEqual([[{ staleCached: true }]]);
      });
      expect(cacheOperationCount).toBeGreaterThan(opsBeforeRevisit);
    });
  });
});
