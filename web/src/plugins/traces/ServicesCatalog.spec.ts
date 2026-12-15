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
import { mount, VueWrapper, DOMWrapper, flushPromises } from "@vue/test-utils";
import { reactive } from "vue";
import { createStore } from "vuex";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";

// web/.env sets VITE_OPENOBSERVE_ENTERPRISE=true locally but CI does not, so pin it.
vi.mock("@/aws-exports", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { default: { ...actual.default, isEnterprise: "false", isCloud: "false" } };
});

// ---------------------------------------------------------------------------
// Mock search service
// ---------------------------------------------------------------------------
const mockSearchFn = vi.fn().mockResolvedValue({ data: {} });
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      search: (...args: any[]) => mockSearchFn(...args),
    },
  });
});

// ---------------------------------------------------------------------------
// Mock stream service
// ---------------------------------------------------------------------------
const mockStreamSchema = vi.fn().mockResolvedValue({ data: { schema: [] } });
vi.mock("@/services/stream", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      schema: (...args: any[]) => mockStreamSchema(...args),
    },
  });
});

const mockAnomalyList = vi.fn().mockResolvedValue({ data: [] });
vi.mock("@/services/anomaly_detection", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: (...args: any[]) => mockAnomalyList(...args),
    },
  });
});

// ---------------------------------------------------------------------------
// Shared reactive searchObj
// ---------------------------------------------------------------------------
const now = Date.now();
const mockSearchObj = reactive({
  organizationIdentifier: "test-org",
  runQuery: false,
  loading: false,
  loadingStream: false,
  meta: {
    showFields: true,
    showQuery: true,
    showHistogram: true,
    showDetailTab: false,
    showTraceDetails: false,
    sqlMode: false,
    searchMode: "services-catalog" as string,
    serviceColors: {} as Record<string, string>,
    redirectedFromLogs: false,
    searchApplied: false,
    metricsRangeFilters: new Map<string, { panelTitle: string; start: number; end: number }>(),
    queryEditorPlaceholderFlag: true,
    liveMode: false,
    serviceGraphVisualizationType: "tree" as "tree" | "graph",
    serviceGraphLayoutType: "horizontal",
    resultGrid: {
      wrapCells: false,
      manualRemoveFields: false,
      rowsPerPage: 25,
      showPagination: false,
      sortBy: "start_time" as string,
      sortOrder: "desc" as "asc" | "desc",
      chartInterval: "1 second",
      chartKeyFormat: "HH:mm:ss",
      navigation: { currentRowIndex: 0 },
    },
    scrollInfo: {},
  },
  data: {
    query: "",
    advanceFiltersQuery: "",
    parsedQuery: {},
    errorMsg: "",
    errorCode: 0,
    errorDetail: "",
    additionalErrorMsg: "",
    stream: {
      streamLists: [],
      selectedStream: { label: "default", value: "default" },
      selectedStreamFields: [],
      selectedFields: [],
      filterField: "",
      addToFilter: "",
      removeFilterField: "",
      functions: [],
      filters: [],
      fieldValues: {},
    },
    resultGrid: {
      currentDateTime: new Date(),
      currentPage: 0,
      columns: [],
    },
    queryPayload: {},
    transforms: [],
    queryResults: [],
    sortedQueryResults: [],
    streamResults: [],
    histogram: {},
    editorValue: "",
    datetime: {
      startTime: now - 3600000,
      endTime: now,
      relativeTimePeriod: "15m",
      type: "relative" as "relative" | "absolute",
    },
    searchAround: {
      indexTimestamp: 0,
      size: 10,
      histogramHide: false,
    },
    traceDetails: {
      selectedTrace: null,
      traceId: "",
      spanList: [],
      isLoadingTraceMeta: false,
      isLoadingTraceDetails: false,
      selectedSpanId: "",
      expandedSpans: [],
      showSpanDetails: false,
      selectedLogStreams: [],
    },
  },
});

// ---------------------------------------------------------------------------
// Mock useTraces composable
// ---------------------------------------------------------------------------
const mockGetOrSetServiceColor = vi.fn(
  (serviceName: string) => mockSearchObj.meta.serviceColors[serviceName] ?? "#9e9e9e",
);

vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    searchObj: mockSearchObj,
    getOrSetServiceColor: mockGetOrSetServiceColor,
  }),
}));

// ---------------------------------------------------------------------------
// Mock useHttpStreaming composable
// ---------------------------------------------------------------------------
const mockFetchQueryDataWithHttpStream = vi.fn();
const mockCancelStreamQueryBasedOnRequestId = vi.fn();

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: mockFetchQueryDataWithHttpStream,
    cancelStreamQueryBasedOnRequestId: mockCancelStreamQueryBasedOnRequestId,
  }),
}));

// ---------------------------------------------------------------------------
// Mock useStreams composable
// ---------------------------------------------------------------------------
const mockGetStreams = vi.fn().mockResolvedValue({ list: [] });
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: mockGetStreams,
  }),
}));

// ---------------------------------------------------------------------------
// Mock vue-router
// ---------------------------------------------------------------------------
const mockRouterPush = vi.fn();
const routeQuery = vi.hoisted(() => ({}) as Record<string, string>);
const mockRouterReplace = vi.fn();
// The component reads the same object, so tests replace its keys rather than the object.
const setRouteQuery = (query: Record<string, string>) => {
  for (const key of Object.keys(routeQuery)) delete routeQuery[key];
  Object.assign(routeQuery, query);
};
// A ref like the router's, so a test can navigate (Back/Forward) by assigning a new route.
const routerState = vi.hoisted(() => ({ currentRoute: undefined as any }));
vi.mock("vue-router", async () => {
  const actual: any = await vi.importActual("vue-router");
  const { shallowRef } = await vi.importActual<typeof import("vue")>("vue");
  routerState.currentRoute = shallowRef({ query: routeQuery });
  return {
    ...actual,
    useRoute: () => ({ query: routeQuery }),
    useRouter: () => ({
      push: mockRouterPush,
      replace: mockRouterReplace,
      currentRoute: routerState.currentRoute,
    }),
  };
});

// ---------------------------------------------------------------------------
// Import the component (must come after all vi.mock calls so hoisting applies)
// ---------------------------------------------------------------------------
import ServicesCatalog from "./ServicesCatalog.vue";
import config from "@/aws-exports";
import serviceVersionsService from "@/services/service_versions";
import { NO_ENV } from "@/services/service_versions.envs";
import {
  catalogEnvKeySql,
  catalogFilterEmptyText,
  healthWithheld,
} from "./servicesCatalogVersions";
import { serviceKeySql } from "@/utils/serviceCount";
import { gt } from "@/types/i18n";

// ---------------------------------------------------------------------------
// Mock store
// ---------------------------------------------------------------------------
function createMockStore(overrides: Record<string, any> = {}) {
  return createStore({
    state: {
      theme: "dark",
      timezone: "UTC",
      selectedOrganization: {
        identifier: "test-org",
        label: "Test Org",
        id: 1,
        user_email: "test@example.com",
        subscription_type: "",
      },
      organizationData: {
        organizationSettings: {
          trace_id_field_name: "trace_id",
          span_id_field_name: "span_id",
          red_insights_enabled: true,
        },
        streams: {},
      },
      ...overrides,
    },
    mutations: {
      setStreams: vi.fn(),
    },
  });
}

// ---------------------------------------------------------------------------
// Mock service data
// ---------------------------------------------------------------------------
interface ServiceRow {
  service_name: string;
  status: "healthy" | "degraded" | "warning" | "critical";
  total_requests: number;
  error_count: number;
  error_rate: number;
  avg_duration_ns: number;
  max_duration_ns: number;
  p50_latency_ns: number;
  p95_latency_ns: number;
  p99_latency_ns: number;
}

const mockServices: ServiceRow[] = [
  {
    service_name: "api-gateway",
    status: "healthy",
    total_requests: 10000,
    error_count: 50,
    error_rate: 0.5,
    avg_duration_ns: 50000000,
    max_duration_ns: 200000000,
    p50_latency_ns: 45000000,
    p95_latency_ns: 150000000,
    p99_latency_ns: 180000000,
  },
  {
    service_name: "auth-service",
    status: "degraded",
    total_requests: 5000,
    error_count: 100,
    error_rate: 2.0,
    avg_duration_ns: 80000000,
    max_duration_ns: 300000000,
    p50_latency_ns: 75000000,
    p95_latency_ns: 250000000,
    p99_latency_ns: 290000000,
  },
  {
    service_name: "payment-service",
    status: "warning",
    total_requests: 2000,
    error_count: 140,
    error_rate: 7.0,
    avg_duration_ns: 120000000,
    max_duration_ns: 500000000,
    p50_latency_ns: 110000000,
    p95_latency_ns: 450000000,
    p99_latency_ns: 1200000000,
  },
  {
    service_name: "notification-service",
    status: "critical",
    total_requests: 800,
    error_count: 120,
    error_rate: 15.0,
    avg_duration_ns: 200000000,
    max_duration_ns: 1000000000,
    p50_latency_ns: 180000000,
    p95_latency_ns: 900000000,
    p99_latency_ns: 2500000000,
  },
  {
    service_name: "database-proxy",
    status: "healthy",
    total_requests: 20000,
    error_count: 10,
    error_rate: 0.05,
    avg_duration_ns: 30000000,
    max_duration_ns: 100000000,
    p50_latency_ns: 25000000,
    p95_latency_ns: 80000000,
    p99_latency_ns: 95000000,
  },
];

// ---------------------------------------------------------------------------
// Mount factory
// ---------------------------------------------------------------------------
function mountServicesCatalog(
  options: {
    storeOverrides?: Record<string, any>;
    stubs?: Record<string, any>;
    props?: Record<string, any>;
    attachTo?: HTMLElement;
  } = {},
) {
  const mockStore = options.storeOverrides
    ? createMockStore(options.storeOverrides)
    : createMockStore();

  return mount(ServicesCatalog, {
    props: options.props ?? {},
    attachTo: options.attachTo,
    global: {
      plugins: [i18n, mockStore],
      provide: {
        store: mockStore,
      },
      stubs: {
        OTable: {
          // Mirrors the OTable contract the catalog now uses: `:data` (not
          // `:rows`), `row-click` (not `click:dataRow`), and `{ row }` cell
          // slots. The catalog feeds OTable the FULL sorted list; OTable owns
          // pagination + footer internally, so the stub just renders all rows.
          template: `
              <div data-test="services-catalog-table" :data-loading="loading" :data-reset-key="loadingResetKey">
                <template v-if="data.length > 0">
                  <div v-for="(row, idx) in data" :key="idx"
                    :data-test="'services-catalog-status-' + row.service_name"
                    :data-status="row.status"
                    @click="$emit('row-click', row, {})">
                    <span :data-test="'services-catalog-row-name-' + row.service_name">
                      {{ row.service_name }}
                    </span>
                    <span :data-test="'services-catalog-error-rate-' + row.service_name">
                      {{ row.error_rate }}
                    </span>
                    <span :data-test="'services-catalog-requests-' + row.service_name">
                      {{ row.total_requests }}
                    </span>
                    <span :data-test="'services-catalog-errors-' + row.service_name">
                      {{ row.error_count }}
                    </span>
                  </div>
                </template>
                <template v-else>
                  <div data-test="services-catalog-table-empty">No data</div>
                </template>
              </div>
            `,
          props: [
            "data",
            "columns",
            "loading",
            "loadingResetKey",
            "sortBy",
            "sortOrder",
            "sorting",
            "pagination",
            "pageSize",
            "pageSizeOptions",
            "frame",
            "defaultColumns",
            "rowKey",
            "tableId",
          ],
          emits: ["row-click", "sort-change"],
        },
        CellActions: {
          template: '<div data-test="services-catalog-cell-actions" />',
          props: ["column", "row", "selectedStreamFields", "hideSearchTermActions", "hideAi"],
          emits: ["copy", "add-search-term"],
        },
        TraceServiceCell: {
          template: `
              <div :data-test="'services-catalog-service-link-' + item.service_name"
                @click="$emit('click', $event)">
                {{ item.service_name }}
              </div>
            `,
          props: ["item"],
          emits: ["click"],
        },
        ServiceGraphNodeSidePanel: {
          template: '<div data-test="services-catalog-node-side-panel" />',
          props: [
            "selectedNode",
            "graphData",
            "timeRange",
            "visible",
            "streamFilter",
            "catalogEnv",
          ],
          emits: ["close", "view-traces"],
        },
        OIcon: false,
        ...options.stubs,
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("ServicesCatalog", () => {
  let wrapper: VueWrapper<any>;

  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
    resetListViewState();
    localStorage.removeItem("servicesCatalog_streamFilter");

    // Reset searchObj to baseline before each test
    mockSearchObj.data.datetime.startTime = now - 3600000;
    mockSearchObj.data.datetime.endTime = now;
    mockSearchObj.data.datetime.relativeTimePeriod = "15m";
    mockSearchObj.data.datetime.type = "relative";
    mockSearchObj.data.stream.selectedStream = {
      label: "default",
      value: "default",
    };
    mockSearchObj.meta.searchMode = "services-catalog";
    mockSearchObj.meta.serviceColors = {};
    mockGetStreams.mockResolvedValue({
      list: [{ name: "default" }, { name: "production" }],
    });

    // Default: fetch does nothing (no data, no complete call)
    mockFetchQueryDataWithHttpStream.mockReset();
    mockFetchQueryDataWithHttpStream.mockImplementation(() => {
      // No-op by default — tests override as needed
    });
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  // -----------------------------------------------------------------------
  // Empty state
  // -----------------------------------------------------------------------
  describe("empty state", () => {
    it("should show empty state when services array is empty and not loading", async () => {
      // Mock fetch to immediately call complete without any data, so
      // isLoading transitions back to false and the empty state renders.
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      const emptyDiv = wrapper.find('[data-test="services-catalog-empty"]');
      expect(emptyDiv.exists()).toBe(true);
    });

    it("does not show the empty state while the stream list is still loading", async () => {
      mockGetStreams.mockReturnValueOnce(new Promise(() => {}));

      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.find('[data-test="services-catalog-empty"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="services-catalog-table"]').attributes("data-loading")).toBe(
        "true",
      );
    });

    it("shows the empty state for an org with no trace stream", async () => {
      mockSearchObj.data.stream.selectedStream = { label: "", value: "" };
      mockGetStreams.mockResolvedValueOnce({ list: [] });

      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.find('[data-test="services-catalog-empty"]').exists()).toBe(true);
      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
      expect(
        wrapper.findComponent({ name: "ServicesCatalogNoDataState" }).props("noTraceStream"),
      ).toBe(true);
    });

    it("should not show empty state when loading", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation(() => {
        // Keep isLoading true — never calls complete
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // Manually set isLoading true since the mock above keeps it from
      // being set to false (complete never fires). We need to reach this
      // state through the component's own lifecycle: loadServicesCatalog
      // sets isLoading = true before awaiting fetchQueryDataWithHttpStream.
      const emptyDiv = wrapper.find('[data-test="services-catalog-empty"]');
      expect(emptyDiv.exists()).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Loading state
  // -----------------------------------------------------------------------
  describe("loading state", () => {
    it("should pass loading=true to TenstackTable when isLoading is true", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation(() => {
        // Never calls complete, so isLoading stays true
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // isLoading is set to true inside loadServicesCatalog before the
      // async call, and complete is never invoked, so it stays true.
      expect(wrapper.vm.isLoading).toBe(true);

      const table = wrapper.find('[data-test="services-catalog-table"]');
      expect(table.exists()).toBe(true);
      expect(table.attributes("data-loading")).toBe("true");
    });

    it("should pass loading=false to TenstackTable when data is loaded", async () => {
      // Mock fetch to call the data callback first (so the table has rows and
      // is shown via v-else), then call complete to set isLoading to false.
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.slice(0, 1).map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.vm.isLoading).toBe(false);

      const table = wrapper.find('[data-test="services-catalog-table"]');
      expect(table.exists()).toBe(true);
      expect(table.attributes("data-loading")).toBe("false");
    });
  });

  // -----------------------------------------------------------------------
  // Table renders services
  // -----------------------------------------------------------------------
  describe("table renders services", () => {
    it("should render service rows when services array has items", async () => {
      // Mock fetch to call the data callback with mock hits and then complete
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // Verify all services are rendered via their data-test attributes
      for (const service of mockServices) {
        const nameCell = wrapper.find(
          `[data-test="services-catalog-row-name-${service.service_name}"]`,
        );
        expect(nameCell.exists()).toBe(true);
        expect(nameCell.text()).toBe(service.service_name);
      }
    });
  });

  // -----------------------------------------------------------------------
  // Filter input
  // -----------------------------------------------------------------------
  describe("filter input", () => {
    it("should filter the services list when text is entered", async () => {
      // Populate services via the streaming callback
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // All 5 services should be in filteredServices before filtering
      expect(wrapper.vm.filteredServices).toHaveLength(5);

      // Set filter text to match only "payment"
      wrapper.vm.filterText = "payment";
      await flushPromises();

      expect(wrapper.vm.filteredServices).toHaveLength(1);
      expect(wrapper.vm.filteredServices[0].service_name).toBe("payment-service");
    });

    it("should be case-insensitive when filtering", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // Filter with uppercase
      wrapper.vm.filterText = "API";
      await flushPromises();

      expect(wrapper.vm.filteredServices).toHaveLength(1);
      expect(wrapper.vm.filteredServices[0].service_name).toBe("api-gateway");
    });

    it("should show all services when filter text is cleared", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // First filter
      wrapper.vm.filterText = "auth";
      await flushPromises();
      expect(wrapper.vm.filteredServices).toHaveLength(1);

      // Then clear
      wrapper.vm.filterText = "";
      await flushPromises();
      expect(wrapper.vm.filteredServices).toHaveLength(5);
    });

    it("should show an empty filtered list when no services match the filter", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      wrapper.vm.filterText = "nonexistent-service";
      await flushPromises();

      expect(wrapper.vm.filteredServices).toHaveLength(0);
    });

    it("should handle null/undefined filterText gracefully when filterText is not initialized", async () => {
      // Populate services via the streaming callback
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // All 5 services should be present before setting filterText to null
      expect(wrapper.vm.filteredServices).toHaveLength(5);

      // Set filterText to null — the optional chaining filterText?.value?.trim()
      // prevents a crash that would occur with filterText.value.trim()
      wrapper.vm.filterText = null;
      await flushPromises();

      // Should return all services (no crash, empty-filter fallback)
      expect(wrapper.vm.filteredServices).toHaveLength(5);

      // Set filterText to undefined — same null-safety applies
      wrapper.vm.filterText = undefined;
      await flushPromises();

      expect(wrapper.vm.filteredServices).toHaveLength(5);
    });
  });

  // -----------------------------------------------------------------------
  // Status bar
  // -----------------------------------------------------------------------
  describe("status bar", () => {
    beforeEach(() => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });
    });

    it("should show correct critical count", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      // "notification-service" has status "critical" (error_rate 15.0 > 10)
      expect(wrapper.vm.statusCounts.critical).toBe(1);
    });

    it("should show individual status pills when non-healthy statuses exist", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      // Individual status pills for non-zero counts
      expect(wrapper.find('[data-test="services-catalog-pill-critical"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="services-catalog-pill-warning"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="services-catalog-pill-degraded"]').exists()).toBe(true);

      expect(wrapper.vm.statusCounts.critical).toBe(1);
      expect(wrapper.vm.statusCounts.warning).toBe(1);
      expect(wrapper.vm.statusCounts.degraded).toBe(1);
    });

    it("should only show relevant status counts", async () => {
      // Override: only healthy services (no critical)
      mockFetchQueryDataWithHttpStream.mockReset();
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = [
          {
            service_name: "svc-a",
            total_requests: 100,
            error_count: 0,
            error_rate: 0,
            avg_duration_ns: 1000,
            max_duration_ns: 2000,
            p50_latency_ns: 800,
            p95_latency_ns: 1500,
            p99_latency_ns: 1800,
          },
        ];

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // No non-healthy statuses among the (Services) tab entities.
      expect(wrapper.vm.statusCounts.critical).toBe(0);
    });
  });

  // -----------------------------------------------------------------------
  // Sorting
  // -----------------------------------------------------------------------
  describe("sorting", () => {
    beforeEach(() => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });
    });

    it("should default sortBy to 'status' and sortOrder to 'desc'", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.vm.sortBy).toBe("status");
      expect(wrapper.vm.sortOrder).toBe("desc");
    });

    it("should sort by status in correct rank order when sortOrder is asc", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      wrapper.vm.sortBy = "status";
      wrapper.vm.sortOrder = "asc";
      await flushPromises();

      const names = wrapper.vm.sortedServices.map((s: any) => s.service_name);
      // healthy first (api-gateway, database-proxy), then degraded, warning, critical
      expect(names.slice(0, 2)).toEqual(expect.arrayContaining(["api-gateway", "database-proxy"]));
      expect(names[2]).toBe("auth-service");
      expect(names[3]).toBe("payment-service");
      expect(names[4]).toBe("notification-service");
    });

    it("should sort by status in reverse when sortOrder is desc", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      // desc is the default
      const names = wrapper.vm.sortedServices.map((s: any) => s.service_name);
      // critical first, then warning, degraded, healthy last
      expect(names[0]).toBe("notification-service");
      expect(names[1]).toBe("payment-service");
      expect(names[2]).toBe("auth-service");
      expect(names.slice(3, 5)).toEqual(expect.arrayContaining(["api-gateway", "database-proxy"]));
    });

    it("should sort by numeric column correctly when sortOrder is asc", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      wrapper.vm.sortBy = "total_requests";
      wrapper.vm.sortOrder = "asc";
      await flushPromises();

      const counts = wrapper.vm.sortedServices.map((s: any) => s.total_requests);
      expect(counts).toEqual([800, 2000, 5000, 10000, 20000]);
    });

    it("should sort by string column alphabetically", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      wrapper.vm.sortBy = "service_name";
      wrapper.vm.sortOrder = "asc";
      await flushPromises();

      const names = wrapper.vm.sortedServices.map((s: any) => s.service_name);
      expect(names).toEqual([
        "api-gateway",
        "auth-service",
        "database-proxy",
        "notification-service",
        "payment-service",
      ]);
    });

    it("clicking a NEW column sorts it descending and resets currentPage", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      wrapper.vm.currentPage = 3;
      // A new column starts descending (worst/highest first). OTable's emitted
      // order is ignored — the catalog computes direction itself for a clean
      // 2-state toggle.
      wrapper.vm.handleSortChange("total_requests", "asc");

      expect(wrapper.vm.sortBy).toBe("total_requests");
      expect(wrapper.vm.sortOrder).toBe("desc");
      expect(wrapper.vm.currentPage).toBe(1);
    });

    it("clicking the SAME column flips the direction (2-state toggle)", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      // Default: status / desc.
      expect(wrapper.vm.sortBy).toBe("status");
      expect(wrapper.vm.sortOrder).toBe("desc");

      // Re-click status → flips to asc.
      wrapper.vm.handleSortChange("status", "asc");
      expect(wrapper.vm.sortBy).toBe("status");
      expect(wrapper.vm.sortOrder).toBe("asc");

      // Re-click again → flips back to desc (never a "cleared" 3rd state).
      wrapper.vm.handleSortChange("status", "desc");
      expect(wrapper.vm.sortBy).toBe("status");
      expect(wrapper.vm.sortOrder).toBe("desc");
    });

    it("treats OTable's cleared-sort emit (empty column) as a flip of the current column", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      // OTable's 3-state cycle emits column:"" on its clear step; the catalog
      // reinterprets that as re-clicking the current column → flip, so the table
      // is never left unsorted.
      expect(wrapper.vm.sortOrder).toBe("desc");
      wrapper.vm.handleSortChange("", "asc");
      expect(wrapper.vm.sortBy).toBe("status");
      expect(wrapper.vm.sortOrder).toBe("asc");
    });
  });

  // -----------------------------------------------------------------------
  // Status pills
  // -----------------------------------------------------------------------
  describe("status pills", () => {
    beforeEach(() => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });
    });

    it("should render critical pill when statusCounts.critical > 0", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      const pill = wrapper.find('[data-test="services-catalog-pill-critical"]');
      expect(pill.exists()).toBe(true);
      expect(pill.text()).toContain("1");
      expect(pill.text()).toContain("Critical");
    });

    it("should render warning pill when statusCounts.warning > 0", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      const pill = wrapper.find('[data-test="services-catalog-pill-warning"]');
      expect(pill.exists()).toBe(true);
      expect(pill.text()).toContain("1");
      expect(pill.text()).toContain("Warning");
    });

    it("should render degraded pill when statusCounts.degraded > 0", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      const pill = wrapper.find('[data-test="services-catalog-pill-degraded"]');
      expect(pill.exists()).toBe(true);
      expect(pill.text()).toContain("1");
      expect(pill.text()).toContain("Degraded");
    });

    it("should not render any status pills when all services are healthy", async () => {
      mockFetchQueryDataWithHttpStream.mockReset();
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = [
          {
            service_name: "svc-a",
            total_requests: 100,
            error_count: 0,
            error_rate: 0,
            avg_duration_ns: 1000,
            max_duration_ns: 2000,
            p50_latency_ns: 800,
            p95_latency_ns: 1500,
            p99_latency_ns: 1800,
          },
        ];

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.find('[data-test="services-catalog-pill-critical"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="services-catalog-pill-warning"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="services-catalog-pill-degraded"]').exists()).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Entity counts live in the type-filter tabs (no separate count pill)
  // -----------------------------------------------------------------------
  describe("type-filter tab counts", () => {
    function mockAllServices() {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));
        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });
    }

    it("shows the total on the All tab and the count on the Services tab", async () => {
      mockAllServices();
      wrapper = mountServicesCatalog();
      await flushPromises();

      // mockServices has no infer_service_type → all classified as Services.
      expect(wrapper.vm.categoryCounts.all).toBe(mockServices.length);
      expect(wrapper.vm.categoryCounts.service).toBe(mockServices.length);

      const allTab = wrapper.find('[data-test="services-catalog-type-all"]');
      expect(allTab.exists()).toBe(true);
      expect(allTab.text()).toContain(String(mockServices.length));
    });

    it("does not render the type filter when loading", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation(() => {
        // Keep loading — never calls complete
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // Type filter is inside v-if="!isLoading && services.length > 0".
      expect(wrapper.find('[data-test="services-catalog-type-filter"]').exists()).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Row click
  // -----------------------------------------------------------------------
  describe("row click", () => {
    it("should toggle side panel open when a row is clicked", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.slice(0, 1).map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // Initially side panel is closed
      expect(wrapper.vm.showSidePanel).toBe(false);

      // Click the first row via the TenstackTable stub
      const firstRow = wrapper.find('[data-test="services-catalog-row-name-api-gateway"]');
      await firstRow.trigger("click");

      expect(wrapper.vm.showSidePanel).toBe(true);
      expect(wrapper.vm.selectedServiceRow?.service_name).toBe("api-gateway");
    });

    it("should close side panel when same row is clicked again", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.slice(0, 1).map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      const firstRow = wrapper.find('[data-test="services-catalog-row-name-api-gateway"]');

      // First click opens
      await firstRow.trigger("click");
      expect(wrapper.vm.showSidePanel).toBe(true);

      // Second click on same row closes
      await firstRow.trigger("click");
      expect(wrapper.vm.showSidePanel).toBe(false);
      expect(wrapper.vm.selectedServiceRow).toBeNull();
    });

    it("should switch the open side panel to another row in place", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.slice(0, 2).map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
          avg_duration_ns: s.avg_duration_ns,
          max_duration_ns: s.max_duration_ns,
          p50_latency_ns: s.p50_latency_ns,
          p95_latency_ns: s.p95_latency_ns,
          p99_latency_ns: s.p99_latency_ns,
        }));

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      await wrapper.find('[data-test="services-catalog-row-name-api-gateway"]').trigger("click");
      expect(wrapper.vm.showSidePanel).toBe(true);
      expect(wrapper.vm.selectedServiceRow?.service_name).toBe("api-gateway");
      const panelBefore = wrapper.findComponent('[data-test="services-catalog-node-side-panel"]');
      expect(panelBefore.exists()).toBe(true);

      await wrapper.find('[data-test="services-catalog-row-name-auth-service"]').trigger("click");
      expect(wrapper.vm.showSidePanel).toBe(true);
      expect(wrapper.vm.selectedServiceRow?.service_name).toBe("auth-service");
      const panelAfter = wrapper.findComponent('[data-test="services-catalog-node-side-panel"]');
      expect(panelAfter.vm).toBe(panelBefore.vm);
      expect(panelAfter.props("selectedNode")?.name).toBe("auth-service");
    });

    // o2-enterprise#3126: without the row's error rate the panel badge always read Healthy.
    it("should hand the clicked row's error rate to the side panel", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.error_rate,
        }));
        callbacks?.data?.(null, { type: "search_response_hits", content: { results: { hits } } });
        callbacks?.complete?.(null, {});
      });
      wrapper = mountServicesCatalog();
      await flushPromises();

      const payment = wrapper.vm.services.find(
        (s: { service_name: string }) => s.service_name === "payment-service",
      );
      wrapper.vm.handleRowClick(payment);
      await flushPromises();

      const panel = wrapper.findComponent('[data-test="services-catalog-node-side-panel"]');
      expect(panel.props("selectedNode")).toMatchObject({
        name: "payment-service",
        error_rate: 7.0,
      });
    });

    it("should give the open side panel the refreshed error rate after a reload", async () => {
      let paymentErrorRate = 0.5;
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = mockServices.map((s) => ({
          service_name: s.service_name,
          total_requests: s.total_requests,
          error_count: s.error_count,
          error_rate: s.service_name === "payment-service" ? paymentErrorRate : s.error_rate,
        }));
        callbacks?.data?.(null, { type: "search_response_hits", content: { results: { hits } } });
        callbacks?.complete?.(null, {});
      });
      wrapper = mountServicesCatalog();
      await flushPromises();
      await wrapper
        .find('[data-test="services-catalog-row-name-payment-service"]')
        .trigger("click");
      const panel = () => wrapper.findComponent('[data-test="services-catalog-node-side-panel"]');
      expect(panel().props("selectedNode")).toMatchObject({ error_rate: 0.5 });

      paymentErrorRate = 12;
      await wrapper.vm.loadServicesCatalog();
      await flushPromises();

      expect(wrapper.vm.showSidePanel).toBe(true);
      expect(panel().props("selectedNode")).toMatchObject({
        name: "payment-service",
        error_rate: 12,
      });
    });
  });

  // -----------------------------------------------------------------------
  // Status badge classes per row
  // -----------------------------------------------------------------------
  describe("status badges", () => {
    it("should derive correct status from error rate", async () => {
      // Load services with known error rates and verify the derived status
      // per row matches the expected status.
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        const hits = [
          // 0.5% -> healthy
          {
            service_name: "svc-healthy",
            total_requests: 100,
            error_count: 0,
            error_rate: 0.5,
            avg_duration_ns: 1000,
            max_duration_ns: 2000,
            p50_latency_ns: 800,
            p95_latency_ns: 1500,
            p99_latency_ns: 1800,
          },
          // 2% -> degraded
          {
            service_name: "svc-degraded",
            total_requests: 100,
            error_count: 2,
            error_rate: 2,
            avg_duration_ns: 1000,
            max_duration_ns: 2000,
            p50_latency_ns: 800,
            p95_latency_ns: 1500,
            p99_latency_ns: 1800,
          },
          // 7% -> warning
          {
            service_name: "svc-warning",
            total_requests: 100,
            error_count: 7,
            error_rate: 7,
            avg_duration_ns: 1000,
            max_duration_ns: 2000,
            p50_latency_ns: 800,
            p95_latency_ns: 1500,
            p99_latency_ns: 1800,
          },
          // 12% -> critical
          {
            service_name: "svc-critical",
            total_requests: 100,
            error_count: 12,
            error_rate: 12,
            avg_duration_ns: 1000,
            max_duration_ns: 2000,
            p50_latency_ns: 800,
            p95_latency_ns: 1500,
            p99_latency_ns: 1800,
          },
        ];

        if (callbacks?.data) {
          callbacks.data(null, {
            type: "search_response_hits",
            content: { results: { hits } },
          });
        }
        if (callbacks?.complete) {
          callbacks.complete(null, {});
        }
      });

      wrapper = mountServicesCatalog();
      await flushPromises();

      // deriveStatus is exercised via statusCounts
      expect(wrapper.vm.statusCounts.critical).toBe(1);
      expect(wrapper.vm.statusCounts.warning).toBe(1);
      expect(wrapper.vm.statusCounts.degraded).toBe(1);
    });
  });

  // -----------------------------------------------------------------------
  // loadServicesCatalog
  // -----------------------------------------------------------------------
  describe("refresh (driven by the traces toolbar)", () => {
    it("has no refresh button of its own", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.find('[data-test="services-catalog-refresh-btn"]').exists()).toBe(false);
    });

    it("reloads the rows and the version registry", async () => {
      config.isEnterprise = "true";
      const registry = vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
        data: { services: [], envs: [], verdict_status: "ok", registry_status: "ok" },
      } as any);
      try {
        wrapper = mountServicesCatalog();
        await flushPromises();
        mockFetchQueryDataWithHttpStream.mockClear();
        registry.mockClear();

        await wrapper.vm.refresh();
        await flushPromises();

        expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
        expect(registry).toHaveBeenCalledTimes(1);
      } finally {
        registry.mockRestore();
        config.isEnterprise = "false";
      }
    });

    it("keeps the last successful run time when a reload fails", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks.complete(null, {});
      });
      wrapper = mountServicesCatalog();
      await flushPromises();
      const lastGood = wrapper.vm.lastRunAt;
      expect(lastGood).toEqual(expect.any(Number));

      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks.error(null, { type: "error", content: { message: "boom" } });
      });
      const now = vi.spyOn(Date, "now").mockReturnValue(lastGood + 60_000);
      try {
        await wrapper.vm.refresh();
        await flushPromises();
        expect(wrapper.vm.loadError).toBeTruthy();
        expect(wrapper.vm.lastRunAt).toBe(lastGood);
      } finally {
        now.mockRestore();
      }
    });

    it("reports loading while a reload runs behind rows already on screen", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();
      wrapper.vm.isLoading = false;
      wrapper.vm.isSearching = true;
      await flushPromises();
      expect(wrapper.vm.loading).toBe(true);

      wrapper.vm.isSearching = false;
      await flushPromises();
      expect(wrapper.vm.loading).toBe(false);
    });
  });

  describe("loadServicesCatalog", () => {
    it("should call fetch with default stream when both selectedStream and localStorage are empty", async () => {
      localStorage.removeItem("servicesCatalog_streamFilter");
      mockSearchObj.data.stream.selectedStream = {
        label: "",
        value: "",
      };

      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.vm.streamFilter).toBe("default");
      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
    });

    it("should call fetchQueryDataWithHttpStream when stream is provided", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
    });

    it("should call fetchQueryDataWithHttpStream with correct organization identifier", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledWith(
        expect.objectContaining({
          org_id: "test-org",
        }),
        expect.any(Object),
      );
    });
  });

  // -----------------------------------------------------------------------
  // Stream selection
  // -----------------------------------------------------------------------
  describe("stream selection", () => {
    describe("stream selector renders", () => {
      it("should render stream selector and populate availableStreams when streams are returned", async () => {
        mockGetStreams.mockResolvedValueOnce({
          list: [{ name: "default" }, { name: "production" }, { name: "staging" }],
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        const selector = wrapper.find('[data-test="services-catalog-stream-selector"]');
        expect(selector.exists()).toBe(true);
        expect(wrapper.vm.availableStreams).toEqual(["default", "production", "staging"]);
      });

      it("should render stream selector when no streams are available", async () => {
        mockGetStreams.mockResolvedValueOnce({ list: [] });

        wrapper = mountServicesCatalog();
        await flushPromises();

        const selector = wrapper.find('[data-test="services-catalog-stream-selector"]');
        expect(selector.exists()).toBe(true);
        expect(wrapper.vm.availableStreams).toEqual([]);
        expect(wrapper.vm.streamFilter).toBe("");
        expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
      });

      it("should select the stream with the latest data when default is unavailable", async () => {
        mockSearchObj.data.stream.selectedStream = { label: "", value: "" };
        mockGetStreams.mockResolvedValueOnce({
          list: [
            { name: "older", stats: { doc_time_max: 10 } },
            { name: "newer", stats: { doc_time_max: 20 } },
          ],
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        expect(wrapper.vm.streamFilter).toBe("newer");
        expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      });
    });

    describe("onStreamFilterChange — emits request:stream-change", () => {
      it("should emit request:stream-change with the new stream value when stream selection changes", async () => {
        mockGetStreams.mockResolvedValueOnce({
          list: [{ name: "default" }, { name: "production" }],
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        mockFetchQueryDataWithHttpStream.mockClear();

        wrapper.vm.onStreamFilterChange("production");
        await flushPromises();

        const emitted = wrapper.emitted("request:stream-change");
        expect(emitted).toBeTruthy();
        expect(emitted![0]).toEqual(["production"]);
      });

      it("should NOT update streamFilter immediately when onStreamFilterChange is called", async () => {
        mockGetStreams.mockResolvedValueOnce({
          list: [{ name: "default" }, { name: "production" }],
        });

        // Ensure selectedStream starts as "default" so streamFilter initialises to "default"
        mockSearchObj.data.stream.selectedStream = {
          label: "default",
          value: "default",
        };

        wrapper = mountServicesCatalog();
        await flushPromises();

        expect(wrapper.vm.streamFilter).toBe("default");

        wrapper.vm.onStreamFilterChange("production");
        await flushPromises();

        // streamFilter must remain unchanged — only the watcher syncs it
        expect(wrapper.vm.streamFilter).toBe("default");
      });

      it("should NOT call loadServicesCatalog when onStreamFilterChange is called", async () => {
        mockGetStreams.mockResolvedValueOnce({
          list: [{ name: "default" }, { name: "production" }],
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        // Clear the onMounted call so only subsequent calls are counted
        mockFetchQueryDataWithHttpStream.mockClear();

        wrapper.vm.onStreamFilterChange("production");
        await flushPromises();

        expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
      });
    });

    describe("global stream watch — syncs streamFilter from searchObj", () => {
      it("should update streamFilter when searchObj.data.stream.selectedStream.value changes externally", async () => {
        mockSearchObj.data.stream.selectedStream = {
          label: "default",
          value: "default",
        };

        wrapper = mountServicesCatalog();
        await flushPromises();

        expect(wrapper.vm.streamFilter).toBe("default");

        // Simulate external global stream change
        mockSearchObj.data.stream.selectedStream = {
          label: "production",
          value: "production",
        };
        await flushPromises();

        expect(wrapper.vm.streamFilter).toBe("production");
      });

      it("should call loadServicesCatalog when the global stream changes", async () => {
        mockSearchObj.data.stream.selectedStream = {
          label: "default",
          value: "default",
        };

        wrapper = mountServicesCatalog();
        await flushPromises();

        mockFetchQueryDataWithHttpStream.mockClear();

        mockSearchObj.data.stream.selectedStream = {
          label: "production",
          value: "production",
        };
        await flushPromises();

        expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalled();
        // The stream keys the table's kept rows, so the old stream's rows never show under the new one.
        expect(
          wrapper.find('[data-test="services-catalog-table"]').attributes("data-reset-key"),
        ).toBe("production");
      });

      it("should persist the new stream to localStorage when the global stream changes", async () => {
        mockSearchObj.data.stream.selectedStream = {
          label: "default",
          value: "default",
        };

        wrapper = mountServicesCatalog();
        await flushPromises();

        localStorage.removeItem("servicesCatalog_streamFilter");

        mockSearchObj.data.stream.selectedStream = {
          label: "production",
          value: "production",
        };
        await flushPromises();

        expect(localStorage.getItem("servicesCatalog_streamFilter")).toBe("production");
      });

      it("should NOT call loadServicesCatalog when the global stream value is unchanged", async () => {
        mockSearchObj.data.stream.selectedStream = {
          label: "default",
          value: "default",
        };

        wrapper = mountServicesCatalog();
        await flushPromises();

        mockFetchQueryDataWithHttpStream.mockClear();

        // Set to same value — watcher guard `newStream !== streamFilter.value` prevents reload
        mockSearchObj.data.stream.selectedStream = {
          label: "default",
          value: "default",
        };
        await flushPromises();

        expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
      });
    });

    describe("Back and Forward", () => {
      const navigate = async (query: Record<string, string>) => {
        routerState.currentRoute.value = { name: "traces", query };
        await flushPromises();
      };
      afterEach(() => {
        routerState.currentRoute.value = { query: routeQuery };
      });

      it("reloads the entry's stream with its filters, keeping its category while rows load", async () => {
        wrapper = mountServicesCatalog();
        await flushPromises();
        mockFetchQueryDataWithHttpStream.mockClear();

        await navigate({ tab: "services-catalog", stream: "production", catalogType: "datastore" });

        expect(wrapper.vm.streamFilter).toBe("production");
        expect(wrapper.vm.typeFilter).toBe("datastore");
        expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      });

      it("keeps the shown stream when only the entry's filters change", async () => {
        wrapper = mountServicesCatalog();
        await flushPromises();
        await navigate({ tab: "services-catalog", stream: "default" });
        mockSearchObj.data.stream.selectedStream = { label: "production", value: "production" };
        await flushPromises();

        await navigate({ tab: "services-catalog", stream: "default", catalogType: "all" });

        expect(wrapper.vm.streamFilter).toBe("production");
        expect(wrapper.vm.typeFilter).toBe("all");
      });
    });

    describe("stream selection persists from localStorage on init", () => {
      it("should use localStorage value when selectedStream is empty", async () => {
        localStorage.setItem("servicesCatalog_streamFilter", "staging");

        // Set selectedStream value to empty so it falls through to localStorage
        mockSearchObj.data.stream.selectedStream = {
          label: "",
          value: "",
        };

        mockGetStreams.mockResolvedValueOnce({
          list: [{ name: "staging" }],
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        expect(wrapper.vm.streamFilter).toBe("staging");
      });

      it("should prefer selectedStream value over localStorage when both are set", async () => {
        localStorage.setItem("servicesCatalog_streamFilter", "staging");

        // selectedStream takes precedence
        mockSearchObj.data.stream.selectedStream = {
          label: "selected-stream",
          value: "selected-stream",
        };

        mockGetStreams.mockResolvedValueOnce({
          list: [{ name: "selected-stream" }, { name: "staging" }],
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        expect(wrapper.vm.streamFilter).toBe("selected-stream");
      });

      it("should ignore a stale localStorage value", async () => {
        localStorage.setItem("servicesCatalog_streamFilter", "missing");
        mockSearchObj.data.stream.selectedStream = { label: "", value: "" };
        mockGetStreams.mockResolvedValueOnce({
          list: [{ name: "default" }, { name: "staging" }],
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        expect(wrapper.vm.streamFilter).toBe("default");
      });
    });

    describe("loadServicesCatalog uses local streamFilter", () => {
      it("should construct SQL with streamFilter value instead of selectedStream", async () => {
        // Set selectedStream different from what we will use via streamFilter
        mockSearchObj.data.stream.selectedStream = {
          label: "different-stream",
          value: "different-stream",
        };

        mockGetStreams.mockResolvedValueOnce({
          list: [{ name: "production-stream" }],
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        // streamFilter is initialized from selectedStream, so it starts as
        // "different-stream". Change it — the watcher fires and calls
        // loadServicesCatalog.  Flush, then clear so we only measure the
        // explicit call below.
        wrapper.vm.streamFilter = "production-stream";
        await flushPromises();

        mockFetchQueryDataWithHttpStream.mockClear();

        await wrapper.vm.loadServicesCatalog();

        // Verify the query uses production-stream, not different-stream
        expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
        const callArgs = mockFetchQueryDataWithHttpStream.mock.calls[0][0];
        // b64EncodeUnicode uses URL-safe base64 (-, _, .), so reverse those
        // before calling atob.
        const urlSafeSql = callArgs.queryReq.query.sql;
        const decodedSql = atob(
          urlSafeSql.replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "="),
        );
        expect(decodedSql).toContain('FROM "production-stream"');
      });

      it("hands the panel every spelling the service's rows folded, across places, and finds a row by any of them", async () => {
        mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
          callbacks.data(null, {
            type: "search_response_hits",
            content: {
              results: {
                hits: [
                  {
                    where_key: "east",
                    service_name: "Checkout",
                    service_names: ["Checkout", "checkout.service"],
                    total_requests: 2,
                  },
                  {
                    where_key: "west",
                    service_name: "CHECKOUT",
                    service_names: ["CHECKOUT"],
                    total_requests: 1,
                  },
                ],
              },
            },
          });
          callbacks.complete(null, {});
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        wrapper.vm.handleRowClick(wrapper.vm.services[0]);
        expect(wrapper.vm.selectedServiceNode.service_names).toEqual([
          "Checkout",
          "checkout.service",
          "CHECKOUT",
        ]);
        wrapper.vm.filterText = "Checkout.Service";
        await flushPromises();
        expect(wrapper.vm.filteredServices.map((s: any) => s.where_key)).toEqual(["east"]);
      });

      it("keeps inferred dependencies with the same name but different identities separate", async () => {
        mockStreamSchema.mockResolvedValueOnce({
          data: {
            schema: [
              { name: "infer_service_name" },
              { name: "infer_service_system" },
              { name: "infer_service_type" },
            ],
          },
        });
        mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
          callbacks.data(null, {
            type: "search_response_hits",
            content: {
              results: {
                hits: [
                  {
                    service_name: "web",
                    _infer_service_name: "sso",
                    _infer_service_type: "database",
                    _infer_service_system: "mysql",
                    total_requests: 1,
                  },
                  {
                    service_name: "sso",
                    _infer_service_name: "sso",
                    _infer_service_type: "external",
                    _infer_service_system: "http",
                    total_requests: 1,
                  },
                ],
              },
            },
          });
          callbacks.complete(null, {});
        });

        wrapper = mountServicesCatalog();
        await flushPromises();

        expect(wrapper.vm.services).toHaveLength(2);
        expect(wrapper.vm.services.map((row: any) => row.id)).toEqual([
          JSON.stringify(["", '["sso","sso","database","mysql"]']),
          JSON.stringify(["", '["sso","sso","external","http"]']),
        ]);
        expect(wrapper.vm.services.map((row: any) => row.infer_service_type)).toEqual([
          "database",
          "external",
        ]);

        wrapper.vm.handleRowClick(wrapper.vm.services[0]);
        expect(wrapper.vm.selectedServiceNode).toMatchObject({
          name: "sso",
          service_type: "database",
          service_system: "mysql",
          error_rate: wrapper.vm.services[0].error_rate,
        });
        wrapper.vm.handleRowClick(wrapper.vm.services[1]);
        expect(wrapper.vm.selectedServiceNode).toMatchObject({
          name: "sso",
          service_type: "external",
          service_system: "http",
        });

        const request = mockFetchQueryDataWithHttpStream.mock.calls[0][0];
        const decodedSql = atob(
          request.queryReq.query.sql.replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "="),
        );
        const groupBy = decodedSql.split("GROUP BY")[1].split("ORDER BY")[0];
        expect(groupBy).toContain("NULLIF(infer_service_name, '')");
        expect(groupBy).toContain("NULLIF(infer_service_system, '')");
        expect(groupBy).toContain("NULLIF(infer_service_type, '')");
      });
    });
  });

  // -----------------------------------------------------------------------
  // Entity-type classification & filter
  // -----------------------------------------------------------------------
  describe("entity-type classification & filter", () => {
    // A mixed inventory: instrumented services + inferred datastore/queue/external/rpc.
    const mixedRows = [
      { service_name: "backend-pos-web", infer_service_type: undefined },
      { service_name: "backend-tss-login", infer_service_type: undefined },
      { service_name: "redis-prod", infer_service_type: "database" },
      { service_name: "orders-db", infer_service_type: "database" },
      { service_name: "refund-order", infer_service_type: "queue" },
      { service_name: "google.com", infer_service_type: "external" },
      { service_name: "auth-rpc", infer_service_type: "rpc" },
    ].map((r) => ({
      status: "healthy",
      total_requests: 100,
      error_count: 0,
      error_rate: 0,
      avg_duration_ns: 0,
      max_duration_ns: 0,
      p50_latency_ns: 0,
      p95_latency_ns: 0,
      p99_latency_ns: 0,
      ...r,
    }));

    async function mountWithRows(rows: any[]) {
      const w = mountServicesCatalog();
      await flushPromises();
      w.vm.services = rows;
      // The default fetch mock never fires `complete`, so isLoading stays true
      // and the toolbar (type filter) stays hidden. Clear it so DOM assertions
      // on the tabs work; vm-level computed assertions don't need this.
      w.vm.isLoading = false;
      await flushPromises();
      return w;
    }

    it("defaults the type filter to Services", async () => {
      wrapper = await mountWithRows(mixedRows);
      expect(wrapper.vm.typeFilter).toBe("service");
    });

    it("shows only instrumented services under the default Services tab", async () => {
      wrapper = await mountWithRows(mixedRows);
      const names = wrapper.vm.filteredServices.map((s: any) => s.service_name);
      expect(names.sort()).toEqual(["backend-pos-web", "backend-tss-login"]);
    });

    it("counts entities per category from infer_service_type", async () => {
      wrapper = await mountWithRows(mixedRows);
      expect(wrapper.vm.categoryCounts).toEqual({
        all: 7,
        service: 2,
        datastore: 2,
        queue: 1,
        external: 1,
        rpc: 1,
      });
    });

    it("classifies a real service inferred as external back to Service (collision)", async () => {
      // email/quote emit their own spans (is_real_service=1) but were also
      // inferred as external because a caller reached them over HTTP.
      wrapper = await mountWithRows([
        {
          service_name: "email",
          infer_service_type: "external",
          is_real_service: 1,
          status: "healthy",
          total_requests: 1,
          error_count: 0,
          error_rate: 0,
          avg_duration_ns: 0,
          max_duration_ns: 0,
          p50_latency_ns: 0,
          p95_latency_ns: 0,
          p99_latency_ns: 0,
        },
        {
          // genuine external — no matching real service
          service_name: "metadata.google.internal.",
          infer_service_type: "external",
          is_real_service: 0,
          status: "healthy",
          total_requests: 1,
          error_count: 0,
          error_rate: 0,
          avg_duration_ns: 0,
          max_duration_ns: 0,
          p50_latency_ns: 0,
          p95_latency_ns: 0,
          p99_latency_ns: 0,
        },
      ]);
      // email → Service (collision), metadata → External (genuine).
      expect(wrapper.vm.categoryCounts.service).toBe(1);
      expect(wrapper.vm.categoryCounts.external).toBe(1);
    });

    it("switches the visible rows when the type filter changes", async () => {
      wrapper = await mountWithRows(mixedRows);

      wrapper.vm.onTypeFilterChange("datastore");
      await flushPromises();
      expect(wrapper.vm.filteredServices.map((s: any) => s.service_name).sort()).toEqual([
        "orders-db",
        "redis-prod",
      ]);

      wrapper.vm.onTypeFilterChange("external");
      await flushPromises();
      expect(wrapper.vm.filteredServices.map((s: any) => s.service_name)).toEqual(["google.com"]);
    });

    it("applies the text filter within the active type tab", async () => {
      wrapper = await mountWithRows(mixedRows);
      wrapper.vm.onTypeFilterChange("datastore");
      wrapper.vm.filterText = "redis";
      await flushPromises();
      expect(wrapper.vm.filteredServices.map((s: any) => s.service_name)).toEqual(["redis-prod"]);
    });

    it("hides type tabs with no entities but always keeps Services", async () => {
      wrapper = await mountWithRows([
        {
          service_name: "svc-only",
          infer_service_type: undefined,
          status: "healthy",
          total_requests: 1,
          error_count: 0,
          error_rate: 0,
          avg_duration_ns: 0,
          max_duration_ns: 0,
          p50_latency_ns: 0,
          p95_latency_ns: 0,
          p99_latency_ns: 0,
        },
      ]);
      // "all" and Services are always present even on a services-only stream.
      expect(wrapper.vm.visibleTypeFilters).toEqual(["all", "service"]);
    });

    it("falls back to Services when the active tab disappears", async () => {
      wrapper = await mountWithRows(mixedRows);
      wrapper.vm.onTypeFilterChange("queue");
      await flushPromises();
      expect(wrapper.vm.typeFilter).toBe("queue");

      // Replace inventory with services only — the Queue tab vanishes.
      const rows = mixedRows.filter((r) => !r.infer_service_type);
      wrapper.vm.services = rows;
      await flushPromises();
      expect(wrapper.vm.typeFilter).toBe("queue");

      // Only a settled load of the stream may drop the tab, so a link's category survives loading.
      wrapper.vm.loadedFor = { stream: "default", period: wrapper.vm.periodKey, rows };
      await flushPromises();
      expect(wrapper.vm.typeFilter).toBe("service");
    });

    it("treats database infer type as the Datastores category", async () => {
      wrapper = await mountWithRows(mixedRows);
      wrapper.vm.onTypeFilterChange("datastore");
      await flushPromises();
      // 'database' (infer_service_type) → 'datastore' (catalog category)
      expect(wrapper.vm.filteredServices).toHaveLength(2);
    });

    it("offers an 'all' tab first, then Services, then present categories", async () => {
      wrapper = await mountWithRows(mixedRows);
      expect(wrapper.vm.visibleTypeFilters).toEqual([
        "all",
        "service",
        "datastore",
        "queue",
        "external",
        "rpc",
      ]);
    });

    it("shows every entity type mixed under the 'all' tab", async () => {
      wrapper = await mountWithRows(mixedRows);
      wrapper.vm.onTypeFilterChange("all");
      await flushPromises();
      expect(wrapper.vm.filteredServices).toHaveLength(mixedRows.length);
    });

    it("applies the text filter across all types under 'all'", async () => {
      wrapper = await mountWithRows(mixedRows);
      wrapper.vm.onTypeFilterChange("all");
      wrapper.vm.filterText = "order"; // matches queue 'refund-order' + db 'orders-db'
      await flushPromises();
      expect(wrapper.vm.filteredServices.map((s: any) => s.service_name).sort()).toEqual([
        "orders-db",
        "refund-order",
      ]);
    });

    describe("status counts scoped to the active type tab", () => {
      // Two datastores: one degraded, one healthy. One critical service.
      const statusRows = [
        {
          service_name: "svc-crit",
          infer_service_type: undefined,
          status: "critical",
          error_rate: 20,
        },
        {
          service_name: "db-degraded",
          infer_service_type: "database",
          status: "degraded",
          error_rate: 3,
        },
        { service_name: "db-ok", infer_service_type: "database", status: "healthy", error_rate: 0 },
      ].map((r) => ({
        total_requests: 100,
        error_count: 0,
        avg_duration_ns: 0,
        max_duration_ns: 0,
        p50_latency_ns: 0,
        p95_latency_ns: 0,
        p99_latency_ns: 0,
        ...r,
      }));

      it("counts only the active tab's entities (Datastores → 1 Degraded, 0 Critical)", async () => {
        wrapper = await mountWithRows(statusRows);
        wrapper.vm.onTypeFilterChange("datastore");
        await flushPromises();
        expect(wrapper.vm.statusCounts.degraded).toBe(1);
        expect(wrapper.vm.statusCounts.critical).toBe(0);
      });

      it("counts across all entities under the 'all' tab", async () => {
        wrapper = await mountWithRows(statusRows);
        wrapper.vm.onTypeFilterChange("all");
        await flushPromises();
        expect(wrapper.vm.statusCounts.critical).toBe(1);
        expect(wrapper.vm.statusCounts.degraded).toBe(1);
      });

      it("excludes other tabs' entities (Services → 1 Critical, 0 Degraded)", async () => {
        wrapper = await mountWithRows(statusRows);
        // default tab is Services
        expect(wrapper.vm.statusCounts.critical).toBe(1);
        expect(wrapper.vm.statusCounts.degraded).toBe(0);
      });
    });

    describe("unhealthy highlight & bracket count on tabs", () => {
      // db-degraded + db-ok (datastore), svc-crit (service), queue-ok (queue).
      const healthRows = [
        { service_name: "svc-crit", infer_service_type: undefined, status: "critical" },
        { service_name: "db-degraded", infer_service_type: "database", status: "degraded" },
        { service_name: "db-ok", infer_service_type: "database", status: "healthy" },
        { service_name: "queue-ok", infer_service_type: "queue", status: "healthy" },
      ].map((r) => ({
        total_requests: 100,
        error_count: 0,
        error_rate: 0,
        avg_duration_ns: 0,
        max_duration_ns: 0,
        p50_latency_ns: 0,
        p95_latency_ns: 0,
        p99_latency_ns: 0,
        ...r,
      }));

      it("reports the worst status per category", async () => {
        wrapper = await mountWithRows(healthRows);
        const worst = wrapper.vm.categoryWorstStatus;
        expect(worst.service).toBe("critical");
        expect(worst.datastore).toBe("degraded");
        expect(worst.queue).toBe("healthy");
        expect(worst.all).toBe("critical"); // worst across everything
      });

      it("counts unhealthy entities per category for the bracket", async () => {
        wrapper = await mountWithRows(healthRows);
        const unhealthy = wrapper.vm.categoryUnhealthyCounts;
        expect(unhealthy.service).toBe(1); // svc-crit
        expect(unhealthy.datastore).toBe(1); // db-degraded (db-ok excluded)
        expect(unhealthy.queue).toBe(0);
        expect(unhealthy.all).toBe(2); // svc-crit + db-degraded
      });

      it("conveys a tab's worst status via the badge fill, not a row-text tint", async () => {
        // The vertical rail (OTabs) owns the active-row tint, so worst-status is
        // signalled only by the colored unhealthy badge — there is no separate
        // whole-row text-color class (the old tabStatusClass helper was removed).
        wrapper = await mountWithRows(healthRows);
        expect(wrapper.vm.tabStatusClass).toBeUndefined();
        expect(wrapper.vm.tabStatusColorVar("service")).toContain("critical");
        expect(wrapper.vm.tabStatusColorVar("datastore")).toContain("degraded");
      });

      it("exposes a worst-status color var for the count badge fill", async () => {
        wrapper = await mountWithRows(healthRows);
        expect(wrapper.vm.tabStatusColorVar("service")).toContain("critical");
        expect(wrapper.vm.tabStatusColorVar("datastore")).toContain("degraded");
        expect(wrapper.vm.tabStatusColorVar("queue")).toBe(""); // healthy → no fill
      });

      it("renders the bracket count only for tabs with unhealthy entities", async () => {
        wrapper = await mountWithRows(healthRows);
        expect(
          wrapper.find('[data-test="services-catalog-type-unhealthy-datastore"]').exists(),
        ).toBe(true);
        expect(wrapper.find('[data-test="services-catalog-type-unhealthy-queue"]').exists()).toBe(
          false,
        );
      });
    });
  });

  describe("request-scoped RED", () => {
    const KIND_PRED = "CAST(span_kind AS VARCHAR) IN ('2','5')";
    const ROOT_ARM = "OR (reference_parent_span_id IS NULL OR reference_parent_span_id = '')";
    const INFER_ARM =
      "(NULLIF(infer_service_name, '') IS NOT NULL AND CAST(span_kind AS VARCHAR) IN ('3','4'))";

    function schemaWith(...names: string[]) {
      return { data: { schema: names.map((name) => ({ name })) } };
    }

    function decodedSqls(): string[] {
      return mockFetchQueryDataWithHttpStream.mock.calls.map((call: any[]) =>
        atob(call[0].queryReq.query.sql.replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "=")),
      );
    }

    function selectItem(sql: string, alias: string): string {
      const line = sql.split("\n").find((l) => new RegExp(`\\bAS ${alias},?$`).test(l.trim()));
      if (!line) throw new Error(`no select item aliased ${alias}`);
      return line;
    }

    async function loadWithSchema(schema: any): Promise<string> {
      mockStreamSchema.mockResolvedValueOnce(schema);
      wrapper = mountServicesCatalog();
      await flushPromises();
      const sqls = decodedSqls();
      expect(sqls).toHaveLength(1);
      return sqls[0];
    }

    afterEach(() => {
      mockSearchObj.organizationIdentifier = "test-org";
    });

    it("scopes plain-branch requests to server, consumer and root spans without a WHERE", async () => {
      const sql = await loadWithSchema(schemaWith("reference_parent_span_id"));
      const requests = selectItem(sql, "total_requests");
      expect(requests).toContain("COUNT(*) FILTER (WHERE");
      expect(requests).toContain(KIND_PRED);
      expect(requests).toContain(`${KIND_PRED} ${ROOT_ARM}`);
      expect(sql).not.toContain("= '1'");
      expect(sql.replace(/FILTER \(WHERE/g, "")).not.toContain("WHERE");
    });

    it("omits the root arm when the schema lacks reference_parent_span_id", async () => {
      const sql = await loadWithSchema(schemaWith("service_name"));
      expect(selectItem(sql, "total_requests")).toContain(`(WHERE (${KIND_PRED}))`);
      expect(sql).not.toContain("reference_parent_span_id");
    });

    it("omits the root arm when the schema fetch fails", async () => {
      mockStreamSchema.mockRejectedValueOnce(new Error("schema unavailable"));
      wrapper = mountServicesCatalog();
      await flushPromises();
      const sqls = decodedSqls();
      expect(sqls).toHaveLength(1);
      expect(selectItem(sqls[0], "total_requests")).toContain(KIND_PRED);
      expect(sqls[0]).not.toContain("reference_parent_span_id");
    });

    it("keeps the CLIENT/PRODUCER infer arm in the infer branch", async () => {
      const sql = await loadWithSchema(
        schemaWith("infer_service_name", "reference_parent_span_id"),
      );
      const requests = selectItem(sql, "total_requests");
      expect(requests).toContain(INFER_ARM);
      expect(requests).toContain(KIND_PRED);
      expect(requests).toContain(ROOT_ARM);
      expect(selectItem(sql, "error_count")).toContain(INFER_ARM);
      expect(sql.split("GROUP BY")[1]).toContain(
        `COALESCE(NULLIF(infer_service_name, ''), ${serviceKeySql("service_name")})`,
      );
      expect(sql.replace(/FILTER \(WHERE/g, "")).not.toContain("WHERE");
    });

    it("computes errors, avg, max and percentiles over request spans only", async () => {
      const sql = await loadWithSchema(schemaWith("reference_parent_span_id"));
      const errors = selectItem(sql, "error_count");
      expect(errors).toContain("COUNT(*) FILTER (WHERE");
      expect(errors).toContain(KIND_PRED);
      expect(errors).toContain("span_status = 'ERROR'");
      for (const alias of [
        "avg_duration_ns",
        "max_duration_ns",
        "p50_latency_ns",
        "p95_latency_ns",
        "p99_latency_ns",
      ]) {
        const item = selectItem(sql, alias);
        expect(item).toContain("CASE WHEN");
        expect(item).toContain(KIND_PRED);
        expect(item).toContain(ROOT_ARM);
        expect(item).toContain("THEN duration END");
      }
      expect(selectItem(sql, "avg_duration_ns")).toMatch(/^\s*AVG\(CASE WHEN/);
      expect(selectItem(sql, "max_duration_ns")).toMatch(/^\s*MAX\(CASE WHEN/);
    });

    it("keeps unweighted SQL when the stream has no sampling adjusted count", async () => {
      const sql = await loadWithSchema(schemaWith("reference_parent_span_id"));
      expect(sql).not.toContain("o2_sampling_adjusted_count");
      expect(sql).not.toContain("approx_percentile_cont_with_weight");
    });

    it("weights requests, errors, mean and percentiles by the sampling adjusted count", async () => {
      const sql = await loadWithSchema(
        schemaWith("reference_parent_span_id", "o2_sampling_adjusted_count"),
      );
      const weight = "COALESCE(o2_sampling_adjusted_count, 1)";
      const requests = selectItem(sql, "total_requests");
      expect(requests).toContain(`COALESCE(SUM(${weight}) FILTER (WHERE`);
      expect(requests).toContain(KIND_PRED);
      expect(requests).toMatch(/^\s*CAST\(ROUND\(/);
      expect(requests).not.toContain("COUNT(*)");
      const errors = selectItem(sql, "error_count");
      expect(errors).toContain(`SUM(${weight}) FILTER (WHERE`);
      expect(errors).toContain("span_status = 'ERROR'");
      expect(selectItem(sql, "avg_duration_ns")).toContain(
        `SUM(CAST(duration AS DOUBLE) * ${weight})`,
      );
      for (const alias of ["p50_latency_ns", "p95_latency_ns", "p99_latency_ns"]) {
        expect(selectItem(sql, alias)).toContain(`approx_percentile_cont_with_weight(CASE WHEN`);
        expect(selectItem(sql, alias)).toContain(`THEN duration END, ${weight},`);
      }
      expect(selectItem(sql, "max_duration_ns")).toMatch(/^\s*MAX\(CASE WHEN/);
      expect(sql.replace(/FILTER \(WHERE/g, "")).not.toContain("WHERE");
    });

    it("still renders a service with zero request spans, at 0 requests and 0% errors", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks.data(null, {
          type: "search_response_hits",
          content: {
            results: {
              hits: [
                {
                  service_name: "nightly-cron",
                  total_requests: 0,
                  error_count: 0,
                  error_rate: 0,
                  avg_duration_ns: null,
                  max_duration_ns: null,
                  p50_latency_ns: null,
                  p95_latency_ns: null,
                  p99_latency_ns: null,
                },
              ],
            },
          },
        });
        callbacks.complete(null, {});
      });
      const sql = await loadWithSchema(schemaWith("reference_parent_span_id"));
      expect(selectItem(sql, "error_rate")).toMatch(
        /^\s*CASE WHEN COUNT\(\*\) FILTER .* = 0 THEN 0/,
      );

      const row = wrapper.vm.services.find((s: any) => s.service_name === "nightly-cron");
      expect(row).toMatchObject({
        total_requests: 0,
        error_count: 0,
        error_rate: 0,
        p99_latency_ns: 0,
        status: "healthy",
      });
      expect(wrapper.find('[data-test="services-catalog-requests-nightly-cron"]').text()).toBe("0");
    });

    it("selects NULL for inferred system and type columns the stream does not have", async () => {
      const sql = await loadWithSchema(
        schemaWith("infer_service_name", "reference_parent_span_id"),
      );
      expect(selectItem(sql, "_infer_service_system").trim()).toBe(
        "NULL AS _infer_service_system,",
      );
      expect(selectItem(sql, "_infer_service_type").trim()).toBe("NULL AS _infer_service_type,");
      expect(sql).not.toContain("NULLIF(infer_service_system");
      expect(sql).not.toContain("NULLIF(infer_service_type");
      const groupBy = sql.split("GROUP BY")[1].split("ORDER BY")[0];
      expect(groupBy.trim().split(",\n")).toEqual([
        `COALESCE(NULLIF(infer_service_name, ''), ${serviceKeySql("service_name")})`,
        "  NULLIF(infer_service_name, '')",
      ]);
    });

    it("groups by only the inferred column the stream has", async () => {
      const sql = await loadWithSchema(schemaWith("infer_service_name", "infer_service_type"));
      expect(selectItem(sql, "_infer_service_system").trim()).toBe(
        "NULL AS _infer_service_system,",
      );
      expect(selectItem(sql, "_infer_service_type")).toContain("NULLIF(infer_service_type, '')");
      const groupBy = sql.split("GROUP BY")[1].split("ORDER BY")[0];
      expect(groupBy).toContain("NULLIF(infer_service_type, '')");
      expect(groupBy).not.toContain("infer_service_system");
    });

    it("discards a schema fetched for a stream that is no longer selected", async () => {
      let release!: (value: any) => void;
      mockStreamSchema.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      wrapper = mountServicesCatalog();
      await flushPromises();
      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();

      wrapper.vm.streamFilter = "production";
      await flushPromises();
      release(schemaWith("infer_service_name", "reference_parent_span_id"));
      await flushPromises();

      const sqls = decodedSqls();
      expect(sqls).toHaveLength(1);
      expect(sqls[0]).toContain('FROM "production"');
      expect(sqls[0]).not.toContain("infer_service_name");
      expect(sqls[0]).not.toContain("reference_parent_span_id");
    });

    it("discards a schema fetched for an organization that is no longer selected", async () => {
      let release!: (value: any) => void;
      mockStreamSchema.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      wrapper = mountServicesCatalog();
      await flushPromises();

      mockSearchObj.organizationIdentifier = "other-org";
      const reload = wrapper.vm.loadServicesCatalog();
      await flushPromises();
      release(schemaWith("infer_service_name", "reference_parent_span_id"));
      await reload;
      await flushPromises();

      const sqls = decodedSqls();
      expect(sqls).toHaveLength(1);
      expect(sqls[0]).not.toContain("infer_service_name");
      expect(mockStreamSchema).toHaveBeenLastCalledWith("other-org", "default", "traces");
    });

    it("stops loading when a superseded schema fetch is discarded and no newer load runs", async () => {
      let release!: (value: any) => void;
      mockStreamSchema.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      wrapper = mountServicesCatalog();
      await flushPromises();
      expect(wrapper.vm.isSearching).toBe(true);

      mockSearchObj.organizationIdentifier = "other-org";
      release(schemaWith("reference_parent_span_id"));
      await flushPromises();

      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
      expect(wrapper.vm.isLoading).toBe(false);
      expect(wrapper.vm.isSearching).toBe(false);
    });

    it("keeps loading when a newer load is still fetching its schema", async () => {
      const releases: ((value: any) => void)[] = [];
      const pending = () =>
        new Promise((resolve) => {
          releases.push(resolve);
        });
      mockStreamSchema.mockImplementationOnce(pending).mockImplementationOnce(pending);
      wrapper = mountServicesCatalog();
      await flushPromises();

      wrapper.vm.streamFilter = "production";
      await flushPromises();
      releases[0](schemaWith("reference_parent_span_id"));
      await flushPromises();

      expect(wrapper.vm.isSearching).toBe(true);
      releases[1](schemaWith("reference_parent_span_id"));
      await flushPromises();
      expect(decodedSqls()).toHaveLength(1);
    });

    function hitsResponse(service: string) {
      return {
        type: "search_response_hits",
        content: { results: { hits: [{ service_name: service, total_requests: 5 }] } },
      };
    }

    it("lets only the newer of two same-stream loads search after their schema fetch", async () => {
      let release!: (value: any) => void;
      mockStreamSchema.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const callbacks: any[] = [];
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, cb: any) => {
        callbacks.push(cb);
      });
      wrapper = mountServicesCatalog();
      await flushPromises();
      const reload = wrapper.vm.loadServicesCatalog();
      await flushPromises();

      release(schemaWith("reference_parent_span_id"));
      await reload;
      await flushPromises();
      callbacks
        .reverse()
        .forEach((cb, i) => cb.data(null, hitsResponse(i === 0 ? "newer" : "older")));
      callbacks.forEach((cb) => cb.complete(null, {}));
      await flushPromises();

      expect(callbacks).toHaveLength(1);
      expect(wrapper.vm.services.map((s: any) => s.service_name)).toEqual(["newer"]);
    });

    it("ignores stream callbacks from a superseded load", async () => {
      const callbacks: any[] = [];
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, cb: any) => {
        callbacks.push(cb);
      });
      wrapper = mountServicesCatalog();
      await flushPromises();
      const reload = wrapper.vm.loadServicesCatalog();
      await flushPromises();
      expect(callbacks).toHaveLength(2);

      callbacks[0].data(null, hitsResponse("older"));
      callbacks[0].complete(null, {});
      callbacks[0].error();
      await flushPromises();
      expect(wrapper.vm.isSearching).toBe(true);

      callbacks[1].data(null, hitsResponse("newer"));
      callbacks[1].complete(null, {});
      await reload;
      await flushPromises();
      expect(wrapper.vm.services.map((s: any) => s.service_name)).toEqual(["newer"]);
      expect(wrapper.vm.isSearching).toBe(false);
    });

    it("labels latency tooltips in µs and warns on a P99 above 1 s", async () => {
      const latencyRow = (name: string, p99: number) => ({
        id: name,
        service_name: name,
        status: "healthy",
        total_requests: 10,
        error_count: 0,
        error_rate: 0,
        avg_duration_ns: 1000,
        max_duration_ns: p99,
        p50_latency_ns: 1000,
        p95_latency_ns: p99,
        p99_latency_ns: p99,
      });
      wrapper = mountServicesCatalog({
        stubs: {
          OTable: {
            template: `<div><div v-for="row in data" :key="row.id" :data-test="'latency-row-' + row.service_name"><slot name="cell-p99_latency_ns" :row="row" /></div></div>`,
            props: ["data", "columns", "loading"],
          },
          ServiceCatalogBarCell: {
            template: `<span data-test="latency-cell" :data-tooltip="tooltip" :data-variant="variant" />`,
            props: ["value", "max", "label", "tooltip", "variant"],
          },
        },
      });
      await flushPromises();
      wrapper.vm.services = [latencyRow("slow", 1_500_000), latencyRow("fast", 900_000)];
      wrapper.vm.isLoading = false;
      await flushPromises();

      const cell = (name: string) =>
        wrapper.find(`[data-test="latency-row-${name}"] [data-test="latency-cell"]`);
      expect(cell("slow").attributes("data-variant")).toBe("warning");
      expect(cell("fast").attributes("data-variant")).toBe("default");
      expect(cell("slow").attributes("data-tooltip")).toBe(`${(1_500_000).toLocaleString()} µs`);
    });

    it("shows a dash instead of latencies, error rate and a Healthy status for zero-traffic rows", async () => {
      const row = (name: string, requests: number) => ({
        id: name,
        service_name: name,
        status: "healthy",
        total_requests: requests,
        error_count: 0,
        error_rate: 0,
        avg_duration_ns: requests ? 1000 : 0,
        max_duration_ns: requests ? 1000 : 0,
        p50_latency_ns: requests ? 1000 : 0,
        p95_latency_ns: requests ? 1000 : 0,
        p99_latency_ns: requests ? 1000 : 0,
      });
      const cols = [
        "status",
        "error_rate",
        "p50_latency_ns",
        "p95_latency_ns",
        "p99_latency_ns",
        "avg_duration_ns",
        "max_duration_ns",
      ];
      wrapper = mountServicesCatalog({
        stubs: {
          OTable: {
            template: `<div><div v-for="row in data" :key="row.id"><span v-for="c in cols" :key="c" :data-test="'cell-' + c + '-' + row.service_name"><slot :name="'cell-' + c" :row="row" /></span></div></div>`,
            props: ["data", "columns", "loading"],
            setup: () => ({ cols }),
          },
          ServiceCatalogBarCell: {
            template: `<span data-test="latency-cell">{{ label }}</span>`,
            props: ["value", "max", "label", "tooltip", "variant"],
          },
        },
      });
      await flushPromises();
      wrapper.vm.services = [row("idle", 0), row("busy", 10)];
      wrapper.vm.isLoading = false;
      await flushPromises();

      for (const c of cols) {
        expect(wrapper.find(`[data-test="cell-${c}-idle"]`).text()).toBe("—");
        expect(wrapper.find(`[data-test="cell-${c}-busy"]`).text()).not.toBe("—");
      }
      expect(wrapper.find('[data-test="cell-status-busy"]').text()).toBe("Healthy");
    });

    it("explains the request definition in the Requests header tooltip", async () => {
      wrapper = mountServicesCatalog();
      await flushPromises();
      const requestsColumn = wrapper.vm.tableColumns.find((c: any) => c.id === "total_requests");
      expect(requestsColumn.meta.headerTooltip).toBe("Server and consumer spans, plus root spans");
    });
  });

  describe("RED insights chip", () => {
    const T = 1_700_000_000_000_000;
    const FIVE_MIN_US = 300_000_000;
    const MANAGED_TAGS = ["auto:red-insights", "red:p95"];

    function anomalyRow(overrides: Record<string, any> = {}) {
      return {
        _timestamp: T,
        anomaly_id: "A1",
        anomaly_name: "RED p95 · default · checkout",
        stream_name: "default",
        deviation_percent: 42.5,
        ...overrides,
      };
    }

    function anomaliesSchema(...names: string[]) {
      return {
        data: {
          schema: ["anomaly_name", "is_anomaly", "stream_type", ...names].map((name) => ({ name })),
        },
      };
    }

    function stubSchemas(anomalies: () => Promise<any>) {
      mockStreamSchema.mockImplementation((_org: string, stream: string) =>
        stream === "_anomalies" ? anomalies() : Promise.resolve({ data: { schema: [] } }),
      );
    }

    // The anomaly read streams; mockSearchFn stays the source of its hits so each test names them once.
    function anomalyCalls(): any[] {
      return mockFetchQueryDataWithHttpStream.mock.calls.filter((call: any[]) =>
        String(call[0]?.queryReq?.query?.sql).includes('"_anomalies"'),
      );
    }

    async function mountEnabled(): Promise<void> {
      wrapper = mountServicesCatalog({
        storeOverrides: {
          organizationData: {
            organizationSettings: { red_insights_enabled: true },
            streams: {},
          },
        },
        attachTo: document.body,
      });
      await flushPromises();
    }

    // The entries render in a portalled popover, outside the wrapper's own tree.
    async function openInsights(): Promise<DOMWrapper<Element>> {
      await wrapper.get('[data-test="services-catalog-insights"]').trigger("click");
      await flushPromises();
      return new DOMWrapper(document.body);
    }

    beforeEach(() => {
      config.isEnterprise = "true";
      mockFetchQueryDataWithHttpStream.mockImplementation(async (req: any, callbacks: any) => {
        if (!String(req?.queryReq?.query?.sql).includes('"_anomalies"')) return;
        try {
          const res = await mockSearchFn(req);
          callbacks.data(req, {
            type: "search_response_hits",
            content: { results: { hits: res?.data?.hits ?? [] } },
          });
          callbacks.complete(req, {});
        } catch (error) {
          callbacks.error(req, error);
        }
      });
      stubSchemas(() => Promise.resolve(anomaliesSchema("is_absence", "direction")));
      mockSearchFn.mockResolvedValue({ data: { hits: [anomalyRow()] } });
      mockAnomalyList.mockResolvedValue({
        data: [{ anomaly_id: "A1", folder_id: "red-folder", tags: MANAGED_TAGS }],
      });
    });

    afterEach(() => {
      config.isEnterprise = "false";
      mockStreamSchema.mockReset();
      mockStreamSchema.mockResolvedValue({ data: { schema: [] } });
      mockSearchFn.mockReset();
      mockSearchFn.mockResolvedValue({ data: {} });
      mockAnomalyList.mockReset();
      mockAnomalyList.mockResolvedValue({ data: [] });
      mockSearchObj.data.datetime.type = "relative";
    });

    const anomaliesSchemaCalls = () =>
      mockStreamSchema.mock.calls.filter((call: any[]) => call[1] === "_anomalies");

    it("never fetches the _anomalies schema on an OSS build, although the setting is on", async () => {
      config.isEnterprise = "false";
      wrapper = mountServicesCatalog();
      await flushPromises();
      expect(anomaliesSchemaCalls()).toHaveLength(0);
      expect(anomalyCalls()).toHaveLength(0);
      expect(wrapper.find('[data-test="services-catalog-insights"]').exists()).toBe(false);
    });

    it("does not query _anomalies when the setting is explicitly off", async () => {
      wrapper = mountServicesCatalog({
        storeOverrides: {
          organizationData: {
            organizationSettings: { red_insights_enabled: false },
            streams: {},
          },
        },
      });
      await flushPromises();
      expect(anomaliesSchemaCalls()).toHaveLength(0);
      expect(anomalyCalls()).toHaveLength(0);
      expect(wrapper.find('[data-test="services-catalog-insights"]').exists()).toBe(false);
    });

    it("makes no anomaly calls and shows no strip when anomaly_detection is license-locked", async () => {
      wrapper = mountServicesCatalog({
        storeOverrides: { zoConfig: { features: { anomaly_detection: "locked" } } },
      });
      await flushPromises();
      expect(anomaliesSchemaCalls()).toHaveLength(0);
      expect(anomalyCalls()).toHaveLength(0);
      expect(mockAnomalyList).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="services-catalog-insights"]').exists()).toBe(false);
    });

    it("queries managed anomalies over the catalog time range, keeping below-direction rate ones", async () => {
      mockSearchObj.data.datetime.type = "absolute";
      await mountEnabled();
      const calls = anomalyCalls();
      expect(calls).toHaveLength(1);
      const { sql, start_time, end_time } = calls[0][0].queryReq.query;
      expect(calls[0][0].pageType).toBe("logs");
      expect(sql).toContain("stream_type = 'traces'");
      expect(sql).toContain("stream_name = 'default'");
      expect(sql).toContain("anomaly_name LIKE 'RED %'");
      expect(sql).toContain("is_anomaly = true");
      expect(sql).toContain("(is_absence IS NULL OR is_absence = false)");
      expect(sql).toContain("(anomaly_name LIKE 'RED rate %' OR direction = 'above')");
      const catalogQuery = mockFetchQueryDataWithHttpStream.mock.calls.find(
        (call: any[]) => call[0].queryReq.encoding === "base64",
      )[0].queryReq.query;
      expect([start_time, end_time]).toEqual([catalogQuery.start_time, catalogQuery.end_time]);
    });

    it("leaves out filters on columns the _anomalies stream has never written", async () => {
      stubSchemas(() => Promise.resolve(anomaliesSchema()));
      await mountEnabled();
      const { sql } = anomalyCalls()[0][0].queryReq.query;
      expect(sql).not.toContain("is_absence");
      expect(sql).not.toContain("direction");
      expect(sql).toContain("anomaly_name LIKE 'RED rate %'");
    });

    it.each([
      [0, null],
      [1, "1 insight"],
      [3, "3 insights"],
    ])("keeps the toolbar slot and labels %i insights as %s", async (count, label) => {
      const hits = Array.from({ length: count }, (_, i) =>
        anomalyRow({ anomaly_id: `A${i}`, _timestamp: T + i }),
      );
      mockSearchFn.mockResolvedValue({ data: { hits } });
      await mountEnabled();
      expect(wrapper.find('[data-test="services-catalog-insights-slot"]').exists()).toBe(true);
      const chip = wrapper.find('[data-test="services-catalog-insights-label"]');
      expect(chip.exists() ? chip.text() : null).toBe(label);
      expect(wrapper.find('[data-test^="services-catalog-insight-entry-"]').exists()).toBe(false);
    });

    it("lists each anomaly once in the popover with its traces and Charts links", async () => {
      mockSearchFn.mockResolvedValue({ data: { hits: [anomalyRow(), anomalyRow()] } });
      await mountEnabled();
      expect(document.querySelector('[data-test^="services-catalog-insight-entry-"]')).toBeNull();
      const body = await openInsights();
      const entries = body.findAll('[data-test^="services-catalog-insight-entry-"]');
      expect(entries).toHaveLength(1);
      expect(entries[0].text()).toContain("checkout");
      expect(entries[0].text()).toContain("p95");
      expect(entries[0].text()).toContain("42.5%");

      await body.get('[data-test="services-catalog-insight-traces-0"]').trigger("click");
      expect(wrapper.emitted("view-traces")?.[0]?.[0]).toEqual({
        serviceName: "checkout",
        stream: "default",
        mode: "traces",
        timeRange: { startTime: T, endTime: T + FIVE_MIN_US },
      });

      await (
        await openInsights()
      )
        .get('[data-test="services-catalog-insight-charts-0"]')
        .trigger("click");
      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "alertDetail",
        params: { alert_id: "A1" },
        query: { org_identifier: "test-org", folder: "red-folder" },
      });
    });

    it("decodes the slashes in the detector's stream and service names", async () => {
      mockSearchFn.mockResolvedValue({
        data: {
          hits: [
            anomalyRow({
              anomaly_name: "RED rate · team∕edge · api∕v1",
              stream_name: "team/edge",
            }),
          ],
        },
      });
      await mountEnabled();
      await (
        await openInsights()
      )
        .get('[data-test="services-catalog-insight-traces-0"]')
        .trigger("click");
      expect(wrapper.emitted("view-traces")?.[0]?.[0]).toMatchObject({
        serviceName: "api/v1",
        stream: "team/edge",
      });
    });

    it("omits the Charts link but keeps the strip when the config list is forbidden", async () => {
      mockAnomalyList.mockRejectedValue({ response: { status: 403 } });
      await mountEnabled();
      const body = await openInsights();
      expect(body.find('[data-test="services-catalog-insight-traces-0"]').exists()).toBe(true);
      expect(body.find('[data-test="services-catalog-insight-charts-0"]').exists()).toBe(false);
    });

    it("is hidden when the _anomalies search is forbidden", async () => {
      mockSearchFn.mockRejectedValue({ response: { status: 403 } });
      await mountEnabled();
      expect(wrapper.find('[data-test="services-catalog-insights"]').exists()).toBe(false);
    });

    it("is hidden, without a search, when the _anomalies stream does not exist", async () => {
      stubSchemas(() => Promise.reject({ response: { status: 404 } }));
      await mountEnabled();
      expect(anomalyCalls()).toHaveLength(0);
      expect(wrapper.find('[data-test="services-catalog-insights"]').exists()).toBe(false);
    });
  });

  describe("same-named entities", () => {
    const metrics = {
      error_count: 0,
      error_rate: 0,
      avg_duration_ns: 0,
      max_duration_ns: 0,
      p50_latency_ns: 0,
      p95_latency_ns: 0,
      p99_latency_ns: 0,
    };

    function mockHits(hits: any[]) {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks?.data?.(null, {
          type: "search_response_hits",
          content: { results: { hits: hits.map((h) => ({ ...metrics, ...h })) } },
        });
        callbacks?.complete?.(null, {});
      });
    }

    const cellRenderingTable = {
      template: `
          <div data-test="services-catalog-table">
            <div v-for="row in data" :key="row.id">
              <slot name="cell-service_name" :row="row" />
            </div>
          </div>
        `,
      props: ["data"],
    };

    it.each([
      { real: { service_name: "email-service" } },
      // The folded row shows MIN(service_name), which need not be the spelling its callers use.
      {
        real: { service_name: "Email-Service", service_names: ["Email-Service", "email-service"] },
      },
    ])(
      "drops inferred rows named like the instrumented $real.service_name instead of listing it again",
      async ({ real }) => {
        mockHits([
          { ...real, _is_real_service: 1, total_requests: 14152 },
          {
            service_name: "email-service",
            _infer_service_name: "email-service",
            _infer_service_system: "http",
            _infer_service_type: "external",
            _is_real_service: 0,
            total_requests: 14129,
          },
          {
            service_name: "email-service",
            _infer_service_name: "email-service",
            _infer_service_type: "rpc",
            _is_real_service: 0,
            total_requests: 13937,
          },
          {
            service_name: "google.com",
            _infer_service_name: "google.com",
            _infer_service_system: "http",
            _infer_service_type: "external",
            _is_real_service: 0,
            total_requests: 10,
          },
        ]);
        wrapper = mountServicesCatalog();
        await flushPromises();

        const emailRows = wrapper.vm.services.filter((s: any) => s.service_name !== "google.com");
        expect(emailRows).toHaveLength(1);
        expect(emailRows[0].total_requests).toBe(14152);
        expect(wrapper.vm.categoryCounts).toEqual({
          all: 2,
          service: 1,
          datastore: 0,
          queue: 0,
          external: 1,
          rpc: 0,
        });
      },
    );

    it("labels same-named dependencies with their system", async () => {
      mockHits([
        {
          service_name: "orders",
          _infer_service_name: "orders",
          _infer_service_system: "postgresql",
          _infer_service_type: "database",
          total_requests: 14212,
        },
        {
          service_name: "orders",
          _infer_service_name: "orders",
          _infer_service_system: "kafka",
          _infer_service_type: "queue",
          total_requests: 14165,
        },
        {
          service_name: "orders",
          _infer_service_name: "orders",
          _infer_service_system: "mysql",
          _infer_service_type: "database",
          total_requests: 14078,
        },
      ]);
      wrapper = mountServicesCatalog({ stubs: { OTable: cellRenderingTable } });
      await flushPromises();

      wrapper.vm.onTypeFilterChange("datastore");
      await flushPromises();
      const labels = wrapper
        .findAll('[data-test="services-catalog-service-system"]')
        .map((l) => l.text());
      expect(labels.sort()).toEqual(["mysql", "postgresql"]);

      wrapper.vm.onTypeFilterChange("all");
      await flushPromises();
      expect(
        wrapper.findAll('[data-test="services-catalog-service-system"]').map((l) => l.text()),
      ).toHaveLength(3);
    });

    it("reopens the clicked one of two same-named dependencies from its panel link", async () => {
      config.isEnterprise = "true";
      const registry = vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
        data: { services: [], envs: [], verdict_status: "ok", registry_status: "ok" },
      } as any);
      const orders = { service_name: "orders", _infer_service_name: "orders" };
      mockHits([
        {
          ...orders,
          _infer_service_system: "postgresql",
          _infer_service_type: "database",
          total_requests: 14212,
        },
        {
          ...orders,
          _infer_service_system: "mysql",
          _infer_service_type: "database",
          total_requests: 14078,
        },
      ]);
      try {
        wrapper = mountServicesCatalog();
        await flushPromises();
        wrapper.vm.handleRowClick(
          wrapper.vm.services.find((row: any) => row.infer_service_system === "mysql"),
        );
        const [{ query }] = mockRouterPush.mock.calls.at(-1)!;
        wrapper.unmount();
        setRouteQuery(query);
        wrapper = mountServicesCatalog();
        await flushPromises();
        expect(wrapper.vm.selectedServiceRow?.infer_service_system).toBe("mysql");
      } finally {
        setRouteQuery({});
        registry.mockRestore();
        config.isEnterprise = "false";
      }
    });

    function mockBatches(batches: any[][]) {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        for (const hits of batches) {
          callbacks?.data?.(null, {
            type: "search_response_hits",
            content: { results: { hits: hits.map((h) => ({ ...metrics, ...h })) } },
          });
        }
        callbacks?.complete?.(null, {});
      });
    }

    const inferredEmailExternal = {
      service_name: "email-service",
      _infer_service_name: "email-service",
      _infer_service_system: "http",
      _infer_service_type: "external",
      _is_real_service: 0,
      total_requests: 14129,
    };

    it("drops inferred rows that arrive in an earlier batch than the real row", async () => {
      mockBatches([
        [
          inferredEmailExternal,
          {
            service_name: "email-service",
            _infer_service_name: "email-service",
            _infer_service_type: "rpc",
            _is_real_service: 0,
            total_requests: 13937,
          },
        ],
        [{ service_name: "email-service", _is_real_service: 1, total_requests: 14152 }],
      ]);
      wrapper = mountServicesCatalog();
      await flushPromises();

      const emailRows = wrapper.vm.services.filter((s: any) => s.service_name === "email-service");
      expect(emailRows).toHaveLength(1);
      expect(emailRows[0].is_real_service).toBe(1);
    });

    it("does not let a real row from a previous search hide this search's inferred row", async () => {
      mockHits([{ service_name: "email-service", _is_real_service: 1, total_requests: 14152 }]);
      wrapper = mountServicesCatalog();
      await flushPromises();

      mockHits([inferredEmailExternal]);
      await wrapper.vm.loadServicesCatalog();
      await flushPromises();

      const inferred = wrapper.vm.services.filter(
        (s: any) => s.service_name === "email-service" && s.infer_service_name,
      );
      expect(inferred).toHaveLength(1);
      expect(inferred[0].infer_service_type).toBe("external");
      expect(wrapper.vm.services.some((s: any) => s.is_real_service === 1)).toBe(false);
    });

    it("keeps a datastore or queue that shares a real service's name", async () => {
      mockHits([
        { service_name: "orders", _is_real_service: 1, total_requests: 500 },
        {
          service_name: "orders",
          _infer_service_name: "orders",
          _infer_service_system: "postgresql",
          _infer_service_type: "database",
          _is_real_service: 0,
          total_requests: 400,
        },
        {
          service_name: "orders",
          _infer_service_name: "orders",
          _infer_service_system: "kafka",
          _infer_service_type: "queue",
          _is_real_service: 0,
          total_requests: 300,
        },
      ]);
      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.vm.services).toHaveLength(3);
      expect(wrapper.vm.categoryCounts).toMatchObject({ service: 1, datastore: 1, queue: 1 });
    });

    it("shows no system label on an instrumented row", async () => {
      mockHits([
        { service_name: "checkout", _is_real_service: 1, total_requests: 500 },
        {
          service_name: "orders-db",
          _infer_service_name: "orders-db",
          _infer_service_system: "postgresql",
          _infer_service_type: "database",
          _is_real_service: 0,
          total_requests: 400,
        },
      ]);
      const rowTable = {
        template: `
            <div data-test="services-catalog-table">
              <div v-for="row in data" :key="row.id" :data-row="row.service_name">
                <slot name="cell-service_name" :row="row" />
              </div>
            </div>
          `,
        props: ["data"],
      };
      wrapper = mountServicesCatalog({ stubs: { OTable: rowTable } });
      await flushPromises();
      wrapper.vm.onTypeFilterChange("all");
      await flushPromises();

      const label = '[data-test="services-catalog-service-system"]';
      const checkout = wrapper.find('[data-row="checkout"]');
      expect(checkout.exists()).toBe(true);
      expect(checkout.find(label).exists()).toBe(false);
      expect(wrapper.find('[data-row="orders-db"]').find(label).text()).toBe("postgresql");
    });

    const realEmail = { service_name: "email-service", _is_real_service: 1, total_requests: 14152 };

    function hitsResponse(hits: any[]) {
      return {
        type: "search_response_hits",
        content: { results: { hits: hits.map((h) => ({ ...metrics, ...h })) } },
      };
    }

    it("hides the previous stream's counts, space kept, until the new stream's rows land", async () => {
      mockHits([realEmail]);
      wrapper = mountServicesCatalog();
      await flushPromises();
      const hidden = () =>
        ["services-catalog-type-rail", "services-catalog-status-pills"].map((id) =>
          wrapper.find(`[data-test="${id}"]`).classes("invisible"),
        );
      expect(hidden()).toEqual([false, false]);

      let callbacks: any;
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, cb: any) => {
        callbacks = cb;
      });
      wrapper.vm.streamFilter = "production";
      await flushPromises();
      expect(hidden()).toEqual([true, true]);

      callbacks.data(null, hitsResponse([realEmail]));
      callbacks.complete(null, {});
      await flushPromises();
      expect(hidden()).toEqual([false, false]);
    });

    it("clears the previous search's rows when the new search finds nothing", async () => {
      mockHits([realEmail]);
      wrapper = mountServicesCatalog();
      await flushPromises();

      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks?.complete?.(null, {});
      });
      await wrapper.vm.loadServicesCatalog();
      await flushPromises();

      expect(wrapper.vm.services).toEqual([]);
    });

    it("ignores batches from a superseded search", async () => {
      const calls: any[] = [];
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        calls.push(callbacks);
      });
      wrapper = mountServicesCatalog();
      await flushPromises();
      await wrapper.vm.loadServicesCatalog();
      await flushPromises();

      const [superseded, current] = calls.slice(-2);
      current.data(null, hitsResponse([inferredEmailExternal]));
      superseded.data(null, hitsResponse([realEmail]));
      superseded.complete(null, {});
      current.complete(null, {});
      await flushPromises();

      const emailRows = wrapper.vm.services.filter((s: any) => s.service_name === "email-service");
      expect(emailRows).toHaveLength(1);
      expect(emailRows[0].infer_service_type).toBe("external");
    });

    it("closes the side panel when its row is dropped as a duplicate", async () => {
      mockHits([inferredEmailExternal]);
      wrapper = mountServicesCatalog();
      await flushPromises();
      wrapper.vm.handleRowClick(wrapper.vm.services[0]);
      expect(wrapper.vm.showSidePanel).toBe(true);

      mockHits([realEmail, inferredEmailExternal]);
      await wrapper.vm.loadServicesCatalog();
      await flushPromises();

      expect(wrapper.vm.showSidePanel).toBe(false);
      expect(wrapper.vm.selectedServiceRow).toBeNull();
    });

    it.each([
      { before: realEmail, after: realEmail },
      // The last span of the shown spelling left the window, so MIN(service_name) moved on.
      {
        before: {
          ...realEmail,
          service_name: "Email-Service",
          service_names: ["Email-Service", "email-service"],
        },
        after: { ...realEmail, service_names: ["email-service"] },
      },
    ])(
      "keeps the side panel open when a new search still has its $before.service_name row",
      async ({ before, after }) => {
        mockHits([before]);
        wrapper = mountServicesCatalog();
        await flushPromises();
        wrapper.vm.handleRowClick(wrapper.vm.services[0]);

        mockHits([after]);
        await wrapper.vm.loadServicesCatalog();
        await flushPromises();

        expect(wrapper.vm.showSidePanel).toBe(true);
        expect(wrapper.vm.selectedServiceRow?.service_name).toBe("email-service");
      },
    );

    it("keeps the previous rows, with the table loading, until the refetch completes", async () => {
      mockHits([realEmail]);
      wrapper = mountServicesCatalog();
      await flushPromises();

      let callbacks: any;
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, cb: any) => {
        callbacks = cb;
      });
      await wrapper.vm.loadServicesCatalog();
      await flushPromises();
      const table = () => wrapper.find('[data-test="services-catalog-table"]');
      expect(table().attributes("data-loading")).toBe("true");

      callbacks.data(null, {
        type: "search_response_metadata",
        content: { results: { hits: [], total: 1, took: 3 } },
      });
      callbacks.data(null, hitsResponse([inferredEmailExternal]));
      await flushPromises();
      expect(wrapper.vm.services.map((s: any) => s.infer_service_type)).toEqual([undefined]);

      callbacks.complete(null, {});
      await flushPromises();
      expect(wrapper.vm.services.map((s: any) => s.infer_service_type)).toEqual(["external"]);
      expect(table().attributes("data-loading")).toBe("false");
    });

    it("closes the side panel when a batch drops its row and the search then errors", async () => {
      mockHits([inferredEmailExternal]);
      wrapper = mountServicesCatalog();
      await flushPromises();
      wrapper.vm.handleRowClick(wrapper.vm.services[0]);
      expect(wrapper.vm.showSidePanel).toBe(true);

      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks.data(null, hitsResponse([realEmail]));
        callbacks.error(null, { type: "error", content: { message: "boom" } });
      });
      await wrapper.vm.loadServicesCatalog();
      await flushPromises();

      expect(wrapper.vm.showSidePanel).toBe(false);
      expect(wrapper.vm.selectedServiceRow).toBeNull();
    });
  });

  describe("search error state", () => {
    const failSearch = () =>
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks.error(null, {
          type: "error",
          content: { message: "Search field not found: infer_service_system" },
        });
      });
    const errorState = () => wrapper.find('[data-test="services-catalog-error"]');
    const retry = () => errorState().find('[data-test="o2-empty-state"] button');

    it("shows the load-error state with the server message instead of the empty state", async () => {
      failSearch();
      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.find('[data-test="services-catalog-empty"]').exists()).toBe(false);
      expect(errorState().find('[data-test="o2-empty-state"]').exists()).toBe(true);
      expect(errorState().text()).toContain("Search field not found: infer_service_system");
      expect(retry().text()).toContain("Retry");
    });

    it("retry runs the search again and clears the error once it succeeds", async () => {
      failSearch();
      wrapper = mountServicesCatalog();
      await flushPromises();
      const calls = mockFetchQueryDataWithHttpStream.mock.calls.length;

      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks.complete(null, {});
      });
      await retry().trigger("click");
      await flushPromises();

      expect(mockFetchQueryDataWithHttpStream.mock.calls.length).toBe(calls + 1);
      expect(errorState().exists()).toBe(false);
      expect(wrapper.find('[data-test="services-catalog-empty"]').exists()).toBe(true);
    });

    it("falls back to a generic message when the error has none", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks.error(null, { type: "error", content: {} });
      });
      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(errorState().text()).toContain("Unknown error");
    });

    it("drops the previous rows and shows the error when a later search fails", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks.data(null, {
          type: "search_response_hits",
          content: { results: { hits: [{ service_name: "frontend", total_requests: 3 }] } },
        });
        callbacks.complete(null, {});
      });
      wrapper = mountServicesCatalog();
      await flushPromises();
      expect(wrapper.find('[data-test="services-catalog-row-name-frontend"]').exists()).toBe(true);

      failSearch();
      await wrapper.vm.loadServicesCatalog();
      await flushPromises();

      expect(wrapper.find('[data-test="services-catalog-row-name-frontend"]').exists()).toBe(false);
      expect(errorState().text()).toContain("Search field not found: infer_service_system");
    });
  });

  describe("side panel time range", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const mockOneService = () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks?.data?.(null, {
          type: "search_response_hits",
          content: {
            results: {
              hits: [{ service_name: "email-service", _is_real_service: 1, total_requests: 1 }],
            },
          },
        });
        callbacks?.complete?.(null, {});
      });
    };

    const fifteenMinutesEndingAt = (ms: number) => ({
      startTime: (ms - 15 * 60 * 1000) * 1000,
      endTime: ms * 1000,
    });
    const panelRange = () =>
      wrapper.findComponent('[data-test="services-catalog-node-side-panel"]').props("timeRange");

    it("gives the panel the window the rows were loaded with, even after time has passed", async () => {
      mockOneService();
      const loadedAt = Date.UTC(2026, 0, 1, 12);
      vi.setSystemTime(loadedAt);
      wrapper = mountServicesCatalog();
      await flushPromises();

      vi.setSystemTime(loadedAt + 10 * 60 * 1000);
      wrapper.vm.handleRowClick(wrapper.vm.services[0]);
      await flushPromises();

      expect(panelRange()).toEqual(fifteenMinutesEndingAt(loadedAt));
    });

    it("moves the open panel with the rows on a refresh", async () => {
      mockOneService();
      const loadedAt = Date.UTC(2026, 0, 1, 12);
      vi.setSystemTime(loadedAt);
      wrapper = mountServicesCatalog();
      await flushPromises();
      wrapper.vm.handleRowClick(wrapper.vm.services[0]);
      await flushPromises();

      const refreshedAt = loadedAt + 10 * 60 * 1000;
      vi.setSystemTime(refreshedAt);
      await wrapper.vm.refresh();
      await flushPromises();

      expect(panelRange()).toEqual(fifteenMinutesEndingAt(refreshedAt));
    });

    it("moves the open panel with the rows on a range change", async () => {
      mockOneService();
      const loadedAt = Date.UTC(2026, 0, 1, 12);
      vi.setSystemTime(loadedAt);
      wrapper = mountServicesCatalog();
      await flushPromises();
      wrapper.vm.handleRowClick(wrapper.vm.services[0]);
      await flushPromises();

      const changedAt = loadedAt + 10 * 60 * 1000;
      vi.setSystemTime(changedAt);
      mockSearchObj.data.datetime.relativeTimePeriod = "1h";
      await flushPromises();

      expect(panelRange()).toEqual({
        startTime: (changedAt - 60 * 60 * 1000) * 1000,
        endTime: changedAt * 1000,
      });
    });

    it("keeps the last loaded window when a reload fails", async () => {
      mockOneService();
      const loadedAt = Date.UTC(2026, 0, 1, 12);
      vi.setSystemTime(loadedAt);
      wrapper = mountServicesCatalog();
      await flushPromises();

      mockFetchQueryDataWithHttpStream.mockImplementationOnce((_req: any, callbacks: any) => {
        callbacks?.error?.(null, { message: "boom" });
      });
      vi.setSystemTime(loadedAt + 10 * 60 * 1000);
      await wrapper.vm.refresh();
      await flushPromises();

      expect(wrapper.vm.loadError).toBeTruthy();
      expect(wrapper.vm.timeRange).toEqual(fifteenMinutesEndingAt(loadedAt));
    });

    it("reports when the rows last loaded to the toolbar refresh control", async () => {
      mockOneService();
      const loadedAt = Date.UTC(2026, 0, 1, 12);
      vi.setSystemTime(loadedAt);
      wrapper = mountServicesCatalog();
      await flushPromises();

      expect(wrapper.vm.lastRunAt).toBe(loadedAt);
    });
  });

  describe("time range in the URL", () => {
    afterEach(() => {
      setRouteQuery({});
      mockRouterReplace.mockReset();
      mockSearchObj.data.datetime.type = "relative";
      mockSearchObj.data.datetime.relativeTimePeriod = "15m";
    });

    it("writes a picked relative range into the URL and keeps the other query keys", async () => {
      setRouteQuery({ tab: "services-catalog", period: "15m", panel: "versions" });
      wrapper = mountServicesCatalog();
      await flushPromises();
      expect(mockRouterReplace).not.toHaveBeenCalled();

      mockSearchObj.data.datetime.relativeTimePeriod = "6h";
      await flushPromises();
      expect(mockRouterReplace).toHaveBeenLastCalledWith({
        query: { tab: "services-catalog", period: "6h", panel: "versions" },
      });
    });
  });

  describe("View state restore", () => {
    it("restores filter, sort, page and size", () => {
      useListViewState("servicesCatalog", {
        filterText: "pay",
        currentPage: 2,
        rowsPerPage: 50,
        sortBy: "service_name",
        sortOrder: "asc",
      });
      wrapper = mountServicesCatalog();
      expect(wrapper.vm.filterText).toBe("pay");
      expect(wrapper.vm.currentPage).toBe(2);
      expect(wrapper.vm.rowsPerPage).toBe(50);
      expect(wrapper.vm.sortBy).toBe("service_name");
      expect(wrapper.vm.sortOrder).toBe("asc");
    });

    it("opens filtered to the service a link names (T2-7)", () => {
      useListViewState("servicesCatalog", { filterText: "pay" });
      routeQuery.service = "svc-a";
      try {
        wrapper = mountServicesCatalog();
        expect(wrapper.vm.filterText).toBe("svc-a");
      } finally {
        delete routeQuery.service;
      }
    });

    it("saves changes to the view state", async () => {
      wrapper = mountServicesCatalog();
      wrapper.vm.filterText = "auth";
      wrapper.vm.sortBy = "service_name";
      await wrapper.vm.$nextTick();
      const saved: any = useListViewState("servicesCatalog", {});
      expect(saved.filterText).toBe("auth");
      expect(saved.sortBy).toBe("service_name");
    });
  });
  describe("initial service", () => {
    const feed = (rows: Record<string, unknown>[]) =>
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        callbacks.data(null, {
          type: "search_response_hits",
          content: { results: { hits: rows } },
        });
        callbacks.complete(null, {});
      });
    const hit = (service_name: string, extra: Record<string, unknown> = {}) => ({
      service_name,
      total_requests: 10,
      error_count: 0,
      error_rate: 0,
      ...extra,
    });

    it("filters to the service and opens its panel on the first load", async () => {
      feed([hit("checkout-api", { _is_real_service: 1 }), hit("api", { _is_real_service: 1 })]);
      wrapper = mountServicesCatalog({ props: { initialService: "api" } });
      await flushPromises();
      expect(wrapper.vm.filterText).toBe("api");
      expect(wrapper.vm.selectedServiceRow?.service_name).toBe("api");
      expect(wrapper.vm.showSidePanel).toBe(true);
    });

    it("prefers the instrumented service over an inferred row of the same name", async () => {
      feed([
        hit("payments", { _infer_service_name: "payments", _infer_service_type: "external" }),
        hit("payments", { _is_real_service: 1 }),
      ]);
      wrapper = mountServicesCatalog({ props: { initialService: "payments" } });
      await flushPromises();
      expect(wrapper.vm.selectedServiceRow?.is_real_service).toBe(1);
    });

    it("keeps the filtered list and opens nothing when no name matches exactly", async () => {
      feed([hit("checkout-api", { _is_real_service: 1 })]);
      wrapper = mountServicesCatalog({ props: { initialService: "api" } });
      await flushPromises();
      expect(wrapper.vm.filterText).toBe("api");
      expect(wrapper.vm.selectedServiceRow).toBeNull();
      expect(wrapper.vm.showSidePanel).toBe(false);
    });

    it("applies a second link's service on a reused catalog and keeps the user's saved filter", async () => {
      useListViewState("servicesCatalog", { filterText: "" }).filterText = "auth";
      feed([hit("api", { _is_real_service: 1 }), hit("payments", { _is_real_service: 1 })]);
      wrapper = mountServicesCatalog({ props: { initialService: "api", serviceHandoff: 1 } });
      await flushPromises();
      expect(wrapper.vm.selectedServiceRow?.service_name).toBe("api");
      await wrapper.setProps({ initialService: "payments", serviceHandoff: 2 });
      await flushPromises();
      expect(wrapper.vm.filterText).toBe("payments");
      expect(wrapper.vm.selectedServiceRow?.service_name).toBe("payments");
      expect(wrapper.vm.showSidePanel).toBe(true);
      const saved: any = useListViewState("servicesCatalog", {});
      expect(saved.filterText).toBe("auth");
    });

    it("reopens the same service on a new link after the user closed it and edited the filter", async () => {
      feed([hit("api", { _is_real_service: 1 })]);
      wrapper = mountServicesCatalog({ props: { initialService: "api", serviceHandoff: 1 } });
      await flushPromises();
      wrapper.vm.showSidePanel = false;
      const input = wrapper.findComponent('[data-test="services-catalog-filter-input"]' as any);
      input.vm.$emit("update:modelValue", "billing");
      await flushPromises();
      await wrapper.setProps({ serviceHandoff: 2 });
      await flushPromises();
      expect(wrapper.vm.filterText).toBe("api");
      expect(wrapper.vm.showSidePanel).toBe(true);
      const saved: any = useListViewState("servicesCatalog", {});
      expect(saved.filterText).toBe("billing");
    });

    it("waits for the second link's own load when it also changes the stream", async () => {
      mockGetStreams.mockResolvedValue({ list: [{ name: "default" }, { name: "production" }] });
      feed([hit("api", { _is_real_service: 1 })]);
      wrapper = mountServicesCatalog({ props: { initialService: "api", serviceHandoff: 1 } });
      await flushPromises();
      expect(wrapper.vm.selectedServiceRow?.service_name).toBe("api");
      let pending: any = null;
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        pending = callbacks;
      });
      await wrapper.setProps({ initialService: "payments", serviceHandoff: 2 });
      wrapper.vm.streamFilter = "production";
      await flushPromises();
      expect(pending).not.toBeNull();
      expect(wrapper.vm.showSidePanel).toBe(false);
      pending.data(null, {
        type: "search_response_hits",
        content: { results: { hits: [hit("payments", { _is_real_service: 1 })] } },
      });
      pending.complete(null, {});
      await flushPromises();
      expect(wrapper.vm.selectedServiceRow?.service_name).toBe("payments");
      expect(wrapper.vm.showSidePanel).toBe(true);
    });

    it("keeps waiting when a load started before the link answers without the service", async () => {
      mockGetStreams.mockResolvedValue({ list: [{ name: "default" }, { name: "production" }] });
      feed([hit("api", { _is_real_service: 1 })]);
      wrapper = mountServicesCatalog({ props: { initialService: "api", serviceHandoff: 1 } });
      await flushPromises();
      const calls: any[] = [];
      mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
        calls.push(callbacks);
      });
      const answer = (callbacks: any, rows: Record<string, unknown>[]) => {
        callbacks.data(null, {
          type: "search_response_hits",
          content: { results: { hits: rows } },
        });
        callbacks.complete(null, {});
      };
      wrapper.vm.streamFilter = "production";
      await flushPromises();
      await wrapper.setProps({ initialService: "payments", serviceHandoff: 2 });
      answer(calls[0], [hit("api", { _is_real_service: 1 })]);
      await flushPromises();
      expect(wrapper.vm.showSidePanel).toBe(false);
      wrapper.vm.streamFilter = "default";
      await flushPromises();
      answer(calls[1], [hit("payments", { _is_real_service: 1 })]);
      await flushPromises();
      expect(wrapper.vm.selectedServiceRow?.service_name).toBe("payments");
      expect(wrapper.vm.showSidePanel).toBe(true);
    });

    it("persists the user's earlier filter while the link's service shows, and the user's edit after", async () => {
      useListViewState("servicesCatalog", { filterText: "" }).filterText = "auth";
      feed([hit("api", { _is_real_service: 1 })]);
      wrapper = mountServicesCatalog({ props: { initialService: "api" } });
      await flushPromises();
      wrapper.vm.sortBy = "service_name";
      await flushPromises();
      const saved: any = useListViewState("servicesCatalog", {});
      expect(saved.filterText).toBe("auth");
      expect(saved.sortBy).toBe("service_name");
      const input = wrapper.findComponent('[data-test="services-catalog-filter-input"]' as any);
      input.vm.$emit("update:modelValue", "api");
      await flushPromises();
      expect(saved.filterText).toBe("api");
    });
  });
});

describe("ServicesCatalog env column", () => {
  const scope = {
    service: "ingester",
    scope_key: "s1",
    where_key: "k8s:eu-a/shop-cloud-prod",
    where: { kind: "k8s", k8s_cluster: "eu-a", k8s_namespace: "shop-cloud-prod" },
    env: "prod",
    env_source: "namespace",
    env_source_value: "shop-cloud-prod",
    signals: ["traces"],
    active_versions: [],
  };
  const stubs = {
    OTable: {
      props: ["data", "columns", "columnVisibility"],
      setup: () => ({ scope }),
      template: `<div data-test="services-catalog-table"><span data-test="catalog-columns">{{ columns.map((c) => c.id).join(",") }}</span><span data-test="catalog-hidden">{{ columns.filter((c) => columnVisibility?.[c.id] === false).map((c) => c.id).join(",") }}</span><span data-test="catalog-status-header">{{ columns.find((c) => c.id === "status")?.header }}</span><slot name="cell-version_env" :row="{ versionScope: scope }" /></div>`,
    },
    CatalogVersionControls: {
      emits: ["env"],
      template: `<button data-test="pick-env" @click="$emit('env', 'prod')" />`,
    },
    ServiceEnvChip: {
      props: ["identity", "service", "hideKey"],
      template: `<b data-test="env-cell" :data-hide-key="hideKey">{{ identity.env }}/{{ service }}</b>`,
    },
  };
  let view: VueWrapper | undefined;
  beforeEach(() => {
    config.isEnterprise = "true";
    // A pending catalog read keeps the table mounted, which is all the column rule needs.
    mockFetchQueryDataWithHttpStream.mockImplementation(() => {});
  });
  afterEach(() => {
    view?.unmount();
    config.isEnterprise = "false";
  });

  it("shows all columns by default, the original ten first, Env only while Env is All envs", async () => {
    localStorage.clear();
    view = mountServicesCatalog({ stubs });
    await flushPromises();
    const ids = () => view!.get('[data-test="catalog-columns"]').text().split(",");
    expect(ids()).toEqual([
      "service_name",
      "status",
      "total_requests",
      "error_count",
      "error_rate",
      "p50_latency_ns",
      "p95_latency_ns",
      "p99_latency_ns",
      "avg_duration_ns",
      "max_duration_ns",
      "version_env",
      "version_where",
      "service_versions",
      "version_verdict",
      "version_deployed",
    ]);
    expect(view.get('[data-test="catalog-hidden"]').text()).toBe("");
    expect(view.get('[data-test="catalog-status-header"]').text()).toBe(
      i18n.global.t("traces.servicesCatalog.columns.status"),
    );
    expect(view.get('[data-test="env-cell"]').text()).toBe("prod/ingester");
    await view.get('[data-test="pick-env"]').trigger("click");
    await flushPromises();
    expect(ids()).not.toContain("version_env");
    expect(ids()).toContain("version_where");
  });

  it("has no env column on an OSS build", async () => {
    config.isEnterprise = "false";
    view = mountServicesCatalog({ stubs });
    await flushPromises();
    expect(view.get('[data-test="catalog-columns"]').text()).not.toContain("version_env");
  });

  it("lets every version column be hidden but keeps the Service column, even when stored hidden", async () => {
    localStorage.clear();
    view = mountServicesCatalog({ stubs });
    await flushPromises();
    const vm = view.vm as any;
    const hideable = vm.tableColumns.filter((col: any) => col.hideable).map((col: any) => col.id);
    expect(hideable).not.toContain("service_name");
    expect(hideable).toEqual(expect.arrayContaining(["version_env", "version_deployed"]));
    vm.setColumnVisibility({ service_name: false, version_where: false });
    await flushPromises();
    expect(view.get('[data-test="catalog-hidden"]').text()).toBe("version_where");
  });
});

describe("ServicesCatalog Env and Deploy verdict filters", () => {
  const scope = {
    service: "checkout",
    scope_key: "s1",
    where_key: "k8s:c1/prod",
    env: "prod",
    env_source: "attribute",
    signals: ["traces"],
    active_versions: [],
  };
  const sqlOf = (req: any) =>
    atob(req.queryReq.query.sql.replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "="));
  // A null where key serves a period with no spans at all; claude_code's spans never carry one.
  const serve = (whereKey: string | null, pgWhereKey = whereKey) =>
    mockFetchQueryDataWithHttpStream.mockImplementation((req: any, callbacks: any) => {
      const stamped = !sqlOf(req).includes("claude_code");
      const key = stamped ? whereKey : "";
      const hits =
        key === null
          ? []
          : [
              { where_key: key, service_name: "checkout", _is_real_service: 1 },
              {
                where_key: stamped ? pgWhereKey : "",
                service_name: "pg",
                _infer_service_name: "pg",
                _infer_service_type: "database",
              },
            ];
      callbacks.data(null, { type: "search_response_hits", content: { results: { hits } } });
      callbacks.complete(null, {});
    });
  const stubs = {
    CatalogVersionControls: {
      props: ["noEnvStamps", "envCounts", "env"],
      emits: ["env", "verdict"],
      template: `<div data-test="controls" :data-env="env" :data-no-env-stamps="String(noEnvStamps)" :data-env-counts="envCounts && JSON.stringify([...envCounts])"><button data-test="pick-env" @click="$emit('env', 'prod')" /><button data-test="pick-verdict" @click="$emit('verdict', 'regressed')" /></div>`,
    },
  };
  let view: VueWrapper | undefined;
  beforeEach(() => {
    config.isEnterprise = "true";
    queryClient.clear();
    resetListViewState();
    mockSearchObj.data.stream.selectedStream = { label: "default", value: "default" };
    mockGetStreams.mockResolvedValue({ list: [{ name: "default" }] });
    vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
      data: {
        services: [scope],
        envs: [{ env: "prod", where_keys: [scope.where_key] }],
        verdict_status: "ok",
        registry_status: "ok",
      },
    } as any);
    mockStreamSchema.mockResolvedValue({ data: { schema: [{ name: "o2_service_where" }] } });
  });
  afterEach(() => {
    view?.unmount();
    config.isEnterprise = "false";
    vi.restoreAllMocks();
    mockStreamSchema.mockResolvedValue({ data: { schema: [] } });
    queryClient.clear();
  });

  it.each([
    { spans: "carry no env stamp", whereKey: "", schema: true, disabled: "true" },
    { spans: "carry env stamps", whereKey: "k8s:c1/prod", schema: true, disabled: "false" },
    {
      spans: "mix stamped and unstamped services",
      whereKey: "k8s:c1/prod",
      pgWhereKey: "",
      schema: true,
      disabled: "false",
    },
    {
      spans: "come from a stream without the env field",
      whereKey: null,
      schema: false,
      disabled: "true",
    },
  ])("disables the filters when spans $spans", async (c) => {
    if (!c.schema) mockStreamSchema.mockResolvedValue({ data: { schema: [] } });
    serve(c.whereKey, "pgWhereKey" in c ? c.pgWhereKey : c.whereKey);
    view = mountServicesCatalog({ stubs });
    await flushPromises();
    expect(view.get('[data-test="controls"]').attributes("data-no-env-stamps")).toBe(c.disabled);
  });

  it("offers this stream's envs with counts, filters client-side and clears a pick the next stream lacks", async () => {
    mockGetStreams.mockResolvedValue({ list: [{ name: "default" }, { name: "claude_code" }] });
    serve("k8s:c1/prod");
    view = mountServicesCatalog({ stubs });
    await flushPromises();
    const controls = () => view!.get('[data-test="controls"]');
    // The scopeless pg row is reachable under No env, so the options add up to All.
    expect(controls().attributes("data-env-counts")).toBe('[["prod",1],[":no_env",1]]');
    expect(view.get('[data-test="services-catalog-type-all"]').text()).toContain("2");
    const loads = mockFetchQueryDataWithHttpStream.mock.calls.length;
    await view.get('[data-test="pick-env"]').trigger("click");
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream.mock.calls.length).toBe(loads);
    expect(view.get('[data-test="services-catalog-type-all"]').text()).toContain("1");
    mockSearchObj.data.stream.selectedStream = { label: "claude_code", value: "claude_code" };
    await flushPromises();
    expect(controls().attributes("data-no-env-stamps")).toBe("true");
    expect(controls().attributes("data-env")).toBe("");
    mockSearchObj.data.stream.selectedStream = { label: "default", value: "default" };
    await flushPromises();
    expect(controls().attributes("data-env")).toBe("");
  });

  describe("row numbers per env", () => {
    const where = "k8s:c1/apps";
    const orders = {
      ...scope,
      service: "orders",
      where_key: where,
      envs: ["prod", "staging", "default"],
    };
    const group = (env: string | undefined, requests: number, errors: number, p95: number) => ({
      where_key: where,
      service_name: "orders",
      _is_real_service: 1,
      ...(env === undefined ? {} : { _env: env }),
      total_requests: requests,
      error_count: errors,
      error_rate: (errors / requests) * 100,
      avg_duration_ns: p95 / 2,
      max_duration_ns: p95 * 2,
      p50_latency_ns: p95 / 3,
      p95_latency_ns: p95,
      p99_latency_ns: p95 * 1.5,
    });
    // The whole place's p95 is not any env's, so only the unsplit query can give it.
    const serveEnvs = (envGroups: any[], whole = group(undefined, 99, 9, 250)) =>
      mockFetchQueryDataWithHttpStream.mockImplementation((req: any, callbacks: any) => {
        const hits = sqlOf(req).includes("AS _env") ? envGroups : [whole];
        callbacks.data(null, { type: "search_response_hits", content: { results: { hits } } });
        callbacks.complete(null, {});
      });
    const statsSqls = () => mockFetchQueryDataWithHttpStream.mock.calls.map(([req]) => sqlOf(req));
    const shown = () =>
      (view!.vm as any).filteredServices.find((r: any) => r.service_name === "orders");
    const mountWith = async (scopes: any[], fields = ["o2_service_where", "o2_service_env"]) => {
      vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
        data: { services: scopes, envs: [], verdict_status: "ok", registry_status: "ok" },
      } as any);
      mockStreamSchema.mockResolvedValue({ data: { schema: fields.map((name) => ({ name })) } });
      mockFetchQueryDataWithHttpStream.mockClear();
      view = mountServicesCatalog({ stubs });
      await flushPromises();
    };
    const pick = async (env: string) => {
      (view!.vm as any).versionEnv = env;
      await flushPromises();
    };
    const PROD = group("prod", 70, 7, 100);
    const STAGING = group("staging", 24, 2, 300);
    const NONE = group(undefined, 5, 0, 40);

    it("groups the stats query by the No env key, and reads one group per pick without searching again", async () => {
      serveEnvs([PROD, STAGING, NONE]);
      await mountWith([orders]);
      const [split, whole] = statsSqls();
      expect(statsSqls()).toHaveLength(2);
      expect(split).toContain(`${catalogEnvKeySql()} AS _env`);
      expect(split).toMatch(/GROUP BY\n {2}o2_service_where,\n {2}CASE WHEN/);
      expect(whole).not.toContain("o2_service_env");
      // No pick: the whole place, as the unsplit query counts it.
      expect(shown()).toMatchObject({ total_requests: 99, error_count: 9, p95_latency_ns: 250 });
      const loads = statsSqls().length;
      await pick("staging");
      expect(shown()).toMatchObject({
        total_requests: 24,
        error_count: 2,
        error_rate: (2 / 24) * 100,
        p95_latency_ns: 300,
        max_duration_ns: 600,
      });
      expect(view!.get('[data-test="services-catalog-requests-orders"]').text()).toBe("24");
      await pick("prod");
      expect(shown()).toMatchObject({ total_requests: 70, p95_latency_ns: 100 });
      await pick(NO_ENV);
      expect(shown()).toMatchObject({ total_requests: 5, p95_latency_ns: 40 });
      await pick("");
      expect(shown()).toMatchObject({ total_requests: 99, p95_latency_ns: 250 });
      expect(statsSqls().length).toBe(loads);
    });

    it("keeps a single env group's numbers as they are and sends no whole-place query", async () => {
      serveEnvs([PROD]);
      await mountWith([orders]);
      expect(statsSqls()).toHaveLength(1);
      expect(shown()).toMatchObject({ total_requests: 70, p95_latency_ns: 100 });
      await pick("staging");
      // The registry places orders in staging, but no staging span is in the range.
      expect(shown()).toMatchObject({ total_requests: 0, error_count: 0, p95_latency_ns: 0 });
    });

    it.each([
      ["an env override", { ...orders, override_key: "rule-1" }],
      ["no registry scope", undefined],
    ])("keeps the whole place's numbers for a row with %s", async (_case, rowScope) => {
      serveEnvs([PROD, STAGING, NONE]);
      await mountWith(rowScope ? [rowScope] : []);
      await pick(rowScope ? "staging" : NO_ENV);
      expect(shown()).toMatchObject({ total_requests: 99, p95_latency_ns: 250 });
    });

    it("reads every row from the whole-place query once the split hits its cap", async () => {
      // Past the cap, orders' staging group never came back, so its one group is not the whole place.
      const others = Array.from({ length: 9_999 }, (_, i) => ({
        ...group(`env-${i}`, 1, 0, 1),
        service_name: "other",
      }));
      serveEnvs([PROD, ...others]);
      await mountWith([orders]);
      expect(statsSqls()).toHaveLength(2);
      expect(shown()).toMatchObject({ total_requests: 99, p95_latency_ns: 250 });
      for (const env of ["staging", "prod"]) {
        await pick(env);
        expect(shown()).toMatchObject({ total_requests: 99, p95_latency_ns: 250 });
      }
    });

    it("sends today's single query when the stream has no env field", async () => {
      serveEnvs([PROD, STAGING], group(undefined, 94, 9, 250));
      await mountWith([orders], ["o2_service_where"]);
      expect(statsSqls()).toHaveLength(1);
      expect(statsSqls()[0]).not.toContain("o2_service_env");
      expect(shown()).toMatchObject({ total_requests: 94 });
    });
  });

  it("holds a filter write while a stream switch navigates, then writes it on the new stream", async () => {
    mockGetStreams.mockResolvedValue({ list: [{ name: "default" }, { name: "production" }] });
    serve("k8s:c1/prod");
    const route = (stream: string) => ({
      name: "traces",
      query: { tab: "services-catalog", stream },
    });
    routerState.currentRoute.value = route("default");
    view = mountServicesCatalog({ stubs });
    await flushPromises();
    mockRouterReplace.mockClear();
    // The switch moved the stream; its URL push has not landed when the env pick writes.
    mockSearchObj.data.stream.selectedStream = { label: "production", value: "production" };
    await view.get('[data-test="pick-env"]').trigger("click");
    await flushPromises();
    expect(mockRouterReplace).not.toHaveBeenCalledWith({
      query: expect.objectContaining({ stream: "default" }),
    });
    routerState.currentRoute.value = route("production");
    await flushPromises();
    expect(mockRouterReplace).toHaveBeenLastCalledWith({
      query: expect.objectContaining({ stream: "production", catalogEnv: "prod" }),
    });
    expect(view.get('[data-test="controls"]').attributes("data-env")).toBe("prod");
    routerState.currentRoute.value = { query: routeQuery };
  });

  it("writes an env pick and a range change made in one tick into the same URL", async () => {
    serve("k8s:c1/prod");
    routerState.currentRoute.value = {
      name: "traces",
      query: { tab: "services-catalog", stream: "default", period: "15m" },
    };
    try {
      view = mountServicesCatalog({ stubs });
      await flushPromises();
      mockRouterReplace.mockClear();
      void view.get('[data-test="pick-env"]').trigger("click");
      mockSearchObj.data.datetime.relativeTimePeriod = "1h";
      await flushPromises();
      expect(mockRouterReplace).toHaveBeenLastCalledWith({
        query: expect.objectContaining({ catalogEnv: "prod", period: "1h" }),
      });
    } finally {
      mockSearchObj.data.datetime.relativeTimePeriod = "15m";
      routerState.currentRoute.value = { query: routeQuery };
    }
  });

  it("explains filters that hide every row, keeps the rail rows and clears the filters", async () => {
    serve("k8s:c1/prod");
    view = mountServicesCatalog({ stubs });
    await flushPromises();
    await view.get('[data-test="pick-env"]').trigger("click");
    await view.get('[data-test="pick-verdict"]').trigger("click");
    await flushPromises();
    const empty = view.get('[data-test="services-catalog-filter-empty"]');
    expect(empty.text()).toContain(
      catalogFilterEmptyText({ env: "prod", verdict: "regressed", locale: "en" }, gt),
    );
    expect(view.get('[data-test="services-catalog-type-all"]').text()).toContain("0");
    expect(view.find('[data-test="services-catalog-empty"]').exists()).toBe(false);
    expect(view.find('[data-test="services-catalog-type-datastore"]').exists()).toBe(true);
    await view.get('[data-test="o2-empty-state-action-clear-filters"]').trigger("click");
    await flushPromises();
    expect(view.find('[data-test="services-catalog-filter-empty"]').exists()).toBe(false);
  });

  it("gives a search with no match the same filter-aware empty state and clears it", async () => {
    serve("k8s:c1/prod");
    view = mountServicesCatalog({ stubs });
    await flushPromises();
    (view.vm as any).filterText = "zzzz";
    await flushPromises();
    const empty = view.get('[data-test="services-catalog-filter-empty"]');
    expect(empty.text()).toContain(
      catalogFilterEmptyText({ env: "", verdict: "", search: "zzzz", locale: "en" }, gt),
    );
    await view.get('[data-test="o2-empty-state-action-clear-filters"]').trigger("click");
    await flushPromises();
    expect((view.vm as any).filterText).toBe("");
  });

  it("asks for an explicit row count and says so when the catalog fills it", async () => {
    const hits = Array.from({ length: 10_000 }, (_, i) => ({ service_name: `svc-${i}` }));
    mockFetchQueryDataWithHttpStream.mockImplementation((req: any, callbacks: any) => {
      callbacks.data(null, { type: "search_response_hits", content: { results: { hits } } });
      callbacks.complete(null, {});
    });
    view = mountServicesCatalog({
      stubs: { ...stubs, OTable: { template: '<div><slot name="footer-note" /></div>' } },
    });
    await flushPromises();
    const catalogCall = mockFetchQueryDataWithHttpStream.mock.calls.find(
      (call: any[]) => call[0].queryReq.encoding === "base64",
    );
    expect(catalogCall[0].queryReq.query.size).toBe(10_000);
    expect(view.get('[data-test="services-catalog-footer-note"]').text()).toContain("10,000");
  });

  it("keeps the no-data state when the period has no spans even without the filter", async () => {
    serve(null);
    view = mountServicesCatalog({ stubs });
    await flushPromises();
    await view.get('[data-test="pick-env"]').trigger("click");
    await flushPromises();
    expect(view.find('[data-test="services-catalog-empty"]').exists()).toBe(true);
    expect(view.find('[data-test="services-catalog-filter-empty"]').exists()).toBe(false);
    expect(view.find('[data-test="services-catalog-type-filter"]').exists()).toBe(false);
  });
});

describe("ServicesCatalog Health of the version serving now", () => {
  const where = "k8s:stage6/web";
  // A rollback: 1.0 served, 2.0 failed for a while, 1.0 serves again.
  const rollback = {
    service: "rollback-api",
    scope_key: "rollback",
    where_key: where,
    where: { kind: "k8s", k8s_cluster: "stage6", k8s_namespace: "web" },
    env: "prod",
    env_source: "attribute",
    signals: ["traces"],
    newest_version: "2.0",
    previous_version: "2.0",
    current_version: "1.0",
    active_versions: ["1.0"],
  };
  let view: VueWrapper | undefined;
  const trafficRead = vi.fn();
  const isTraffic = (sql: string) => sql.includes("o2_service_version AS version");
  beforeEach(() => {
    config.isEnterprise = "true";
    queryClient.clear();
    resetListViewState();
    mockSearchObj.data.stream.selectedStream = { label: "default", value: "default" };
    mockGetStreams.mockResolvedValue({ list: [{ name: "default" }] });
    vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
      data: { services: [rollback], envs: [], verdict_status: "ok", registry_status: "ok" },
    } as any);
    mockStreamSchema.mockResolvedValue({
      data: { schema: [{ name: "o2_service_where" }, { name: "o2_service_version" }] },
    });
    trafficRead.mockReset();
    trafficRead.mockImplementation(async (sql: string) =>
      isTraffic(sql)
        ? {
            data: {
              hits: [
                {
                  where_key: where,
                  service_name: "rollback-api",
                  version: "1.0",
                  total_requests: 2400,
                  error_count: 0,
                },
                {
                  where_key: where,
                  service_name: "rollback-api",
                  version: "2.0",
                  total_requests: 1800,
                  error_count: 525,
                },
              ],
            },
          }
        : { data: {} },
    );
    mockFetchQueryDataWithHttpStream.mockImplementation(async (req: any, callbacks: any) => {
      const sql = String(req?.queryReq?.query?.sql);
      // The per-version Health read streams too; its answer comes from trafficRead.
      if (isTraffic(sql)) {
        try {
          const { data } = await trafficRead(sql);
          const { hits, ...flags } = data;
          callbacks.data(req, { type: "search_response_metadata", content: { results: flags } });
          callbacks.data(req, { type: "search_response_hits", content: { results: { hits } } });
          callbacks.complete(req, null);
        } catch (error) {
          callbacks.error(req, error);
        }
        return;
      }
      callbacks.data(null, {
        type: "search_response_hits",
        content: {
          results: {
            hits: [
              {
                where_key: where,
                service_name: "rollback-api",
                _is_real_service: 1,
                total_requests: 4200,
                error_count: 525,
                error_rate: 12.5,
              },
            ],
          },
        },
      });
      callbacks.complete(null, {});
    });
  });
  afterEach(() => {
    view?.unmount();
    config.isEnterprise = "false";
    vi.restoreAllMocks();
    mockStreamSchema.mockResolvedValue({ data: { schema: [] } });
    mockSearchFn.mockReset();
    mockSearchFn.mockResolvedValue({ data: {} });
    queryClient.clear();
  });

  it("reads a recovered rollback Healthy although its whole range is Critical", async () => {
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    const row = view.get('[data-test="services-catalog-status-rollback-api"]');
    expect(row.attributes("data-status")).toBe("healthy");
    expect(view.get('[data-test="services-catalog-error-rate-rollback-api"]').text()).toBe("12.5");
    // The panel route keeps the row it opened with, read before the per-version Health landed.
    (view.vm as any).selectedServiceRow = (view.vm as any).services[0];
    await flushPromises();
    const panel = view.findComponent('[data-test="services-catalog-node-side-panel"]');
    expect(panel.props("selectedNode").health_status).toBe("healthy");
  });

  describe("under an Env pick", () => {
    const hit = (env: string, requests: number, errors: number) => ({
      where_key: where,
      service_name: "rollback-api",
      _is_real_service: 1,
      _env: env,
      total_requests: requests,
      error_count: errors,
      error_rate: (errors / requests) * 100,
    });
    const splitInto = async (groups: any[]) => {
      mockStreamSchema.mockResolvedValue({
        data: {
          schema: ["o2_service_where", "o2_service_version", "o2_service_env"].map((name) => ({
            name,
          })),
        },
      });
      vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
        data: {
          services: [{ ...rollback, envs: ["prod", "staging"] }],
          envs: [],
          verdict_status: "ok",
          registry_status: "ok",
        },
      } as any);
      const base = mockFetchQueryDataWithHttpStream.getMockImplementation()!;
      mockFetchQueryDataWithHttpStream.mockImplementation(async (req: any, callbacks: any) => {
        const sql = String(req?.queryReq?.query?.sql);
        const stats =
          req?.queryReq?.encoding === "base64"
            ? atob(sql.replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "="))
            : sql;
        if (isTraffic(sql) || !stats.includes("AS _env")) return base(req, callbacks);
        callbacks.data(null, {
          type: "search_response_hits",
          content: { results: { hits: groups } },
        });
        callbacks.complete(null, {});
      });
      view = mountServicesCatalog();
      await flushPromises();
      await flushPromises();
    };
    const statusAt = async (env: string) => {
      (view!.vm as any).versionEnv = env;
      await flushPromises();
      return view!
        .get('[data-test="services-catalog-status-rollback-api"]')
        .attributes("data-status");
    };

    it("keeps the serving version's Health when the picked env is all of the place's spans", async () => {
      await splitInto([hit("prod", 4200, 525)]);
      expect(await statusAt("prod")).toBe("healthy");
    });

    it("rates a picked env by its own errors when the place mixes envs", async () => {
      await splitInto([hit("prod", 2400, 0), hit("staging", 1800, 525)]);
      expect(await statusAt("")).toBe("healthy");
      expect(await statusAt("staging")).toBe("critical");
      expect(view!.get('[data-test="services-catalog-error-rate-rollback-api"]').text()).toBe(
        String((525 / 1800) * 100),
      );
    });
  });

  it.each([
    { versions: "true", env: "prod", passed: "prod", scope: {} },
    { versions: "true", env: NO_ENV, passed: NO_ENV, scope: { env: "", no_env: true } },
    { versions: "true", env: "", passed: "", scope: {} },
    { versions: "false", env: "prod", passed: "", scope: {} },
  ])(
    "gives the panel the env pick $env as $passed when versions are $versions",
    async ({ versions, env, passed, scope }) => {
      config.isEnterprise = versions;
      vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
        data: {
          services: [{ ...rollback, ...scope }],
          envs: [],
          verdict_status: "ok",
          registry_status: "ok",
        },
      } as any);
      view = mountServicesCatalog();
      await flushPromises();
      await flushPromises();
      (view.vm as any).selectedServiceRow = (view.vm as any).services[0];
      (view.vm as any).versionEnv = env;
      await flushPromises();
      const panel = view.findComponent('[data-test="services-catalog-node-side-panel"]');
      expect(panel.props("catalogEnv")).toBe(passed);
    },
  );

  it("gives the panel no env for a row without a registry scope, even under No env", async () => {
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    (view.vm as any).selectedServiceRow = {
      ...(view.vm as any).services[0],
      id: "unscoped",
      versionScope: undefined,
    };
    (view.vm as any).versionEnv = NO_ENV;
    await flushPromises();
    const panel = view.findComponent('[data-test="services-catalog-node-side-panel"]');
    expect(panel.props("catalogEnv")).toBe("");
  });

  it("drops the env from the panel when a registry reread fails, though the rows keep their scopes", async () => {
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    (view.vm as any).selectedServiceRow = (view.vm as any).services[0];
    (view.vm as any).versionEnv = "prod";
    await flushPromises();
    const panel = () => view!.findComponent('[data-test="services-catalog-node-side-panel"]');
    expect(panel().props("catalogEnv")).toBe("prod");
    vi.spyOn(serviceVersionsService, "services").mockRejectedValue(new Error("registry down"));
    await (view.vm as any).registry.refetch();
    await flushPromises();
    expect((view.vm as any).registryState).toBe("error");
    expect(panel().props("catalogEnv")).toBe("");
  });

  it.each([
    ["loading", () => new Promise(() => {})],
    ["failed", () => Promise.reject(new Error("registry down"))],
  ])("gives the panel no env while the registry is %s", async (_state, read) => {
    vi.spyOn(serviceVersionsService, "services").mockImplementation(read as never);
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    (view.vm as any).selectedServiceRow = (view.vm as any).services[0];
    (view.vm as any).versionEnv = "prod";
    await flushPromises();
    const panel = view.findComponent('[data-test="services-catalog-node-side-panel"]');
    expect(panel.props("catalogEnv")).toBe("");
  });

  it.each([
    { selected: "the service's own row", dependency: false, name: "rollback-api", withheld: true },
    { selected: "an inferred dependency", dependency: true, name: "mysql", withheld: false },
  ])(
    "withholds Health of $selected only while the route picks a place with no row for it",
    async ({ dependency, name, withheld }) => {
      setRouteQuery({ panel: "operations", panelSvc: "rollback-api", panelWhere: "k8s:b/prod" });
      try {
        view = mountServicesCatalog();
        await flushPromises();
        await flushPromises();
        if (dependency) {
          (view.vm as any).selectedServiceRow = {
            ...(view.vm as any).services[0],
            id: "dep-mysql",
            service_name: "mysql",
            infer_service_name: "mysql",
            infer_service_type: "database",
            where_key: "",
          };
          await flushPromises();
        }
        const panel = view.findComponent('[data-test="services-catalog-node-side-panel"]');
        expect(panel.props("selectedNode")).toMatchObject({ name, health_withheld: withheld });
      } finally {
        setRouteQuery({});
      }
    },
  );

  it("keeps the routed service's row highlighted on the page that holds it as rows reload, until the panel closes", async () => {
    useListViewState("servicesCatalog", {
      filterText: "",
      currentPage: 1,
      rowsPerPage: 10,
      sortBy: "service_name",
      sortOrder: "asc",
    });
    const fillers = (prefix: string) =>
      Array.from({ length: 12 }, (_, i) => ({
        service_name: `${prefix}-svc-${String(i).padStart(2, "0")}`,
        _is_real_service: 1,
        total_requests: 1,
      }));
    let rows = [
      ...fillers("a"),
      { where_key: where, service_name: "rollback-api", _is_real_service: 1 },
    ];
    mockFetchQueryDataWithHttpStream.mockImplementation(async (req: any, callbacks: any) => {
      if (isTraffic(String(req?.queryReq?.query?.sql))) return callbacks.complete(req, null);
      callbacks.data(null, { type: "search_response_hits", content: { results: { hits: rows } } });
      callbacks.complete(null, {});
    });
    const table = {
      props: ["data", "activeRowIndex", "currentPage"],
      template: `<div data-test="services-catalog-table" :data-page="currentPage" :data-active="activeRowIndex == null ? '' : data[activeRowIndex]?.service_name" />`,
    };
    setRouteQuery({ panel: "versions", panelSvc: "rollback-api", panelWhere: where });
    try {
      view = mountServicesCatalog({ stubs: { OTable: table } });
      await flushPromises();
      await flushPromises();
      const tableEl = () => view!.get('[data-test="services-catalog-table"]');
      expect(tableEl().attributes()).toMatchObject({
        "data-active": "rollback-api",
        "data-page": "2",
      });
      // Another stream's load lists the same row first.
      rows = [rows[12], ...fillers("z")];
      await (view.vm as any).loadServicesCatalog();
      await flushPromises();
      expect(tableEl().attributes()).toMatchObject({
        "data-active": "rollback-api",
        "data-page": "1",
      });
      (view.vm as any).handleCloseSidePanel();
      await flushPromises();
      expect(tableEl().attributes("data-active")).toBe("");
    } finally {
      setRouteQuery({});
    }
  });

  it("shows no Health, and counts none, when the shown version sent no requests in the window", async () => {
    vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
      data: {
        services: [{ ...rollback, current_version: "3.0", active_versions: [] }],
        envs: [],
        verdict_status: "ok",
        registry_status: "ok",
      },
    } as any);
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    // The table is stubbed here, so the row the Health cell reads is checked directly.
    const [row] = (view.vm as any).sortedServices;
    expect(row.servingIdle).toBe(true);
    expect(healthWithheld(row)).toBe(true);
    expect(view.find('[data-test="services-catalog-pill-critical"]').exists()).toBe(false);
  });

  const notServingVerdict = (version: string) => ({
    verdict_key: `v-${version}`,
    version_key: version,
    service: "rollback-api",
    where_key: where,
    version,
    verdict: "not_serving",
  });
  const mountWithVerdict = async (version: string) => {
    vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
      data: {
        services: [{ ...rollback, newest_verdict: notServingVerdict(version) }],
        envs: [],
        verdict_status: "ok",
        registry_status: "ok",
      },
    } as any);
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    (view.vm as any).selectedServiceRow = (view.vm as any).services[0];
    await flushPromises();
    return view.findComponent('[data-test="services-catalog-node-side-panel"]');
  };

  it("keeps the serving version's Health in the row and the panel when another version is not serving", async () => {
    const panel = await mountWithVerdict("2.0");
    const row = view!.get('[data-test="services-catalog-status-rollback-api"]');
    expect(row.attributes("data-status")).toBe("healthy");
    expect(panel.props("selectedNode")).toMatchObject({
      health_status: "healthy",
      health_withheld: false,
    });
  });

  it("reads Health from the serving build when a stopped build shares its version text", async () => {
    mockStreamSchema.mockResolvedValue({
      data: {
        schema: [
          { name: "o2_service_where" },
          { name: "o2_service_version" },
          { name: "o2_service_image" },
        ],
      },
    });
    trafficRead.mockImplementation(async (sql: string) =>
      sql.includes("NULLIF(o2_service_image, '') AS image")
        ? {
            data: {
              hits: [
                {
                  where_key: where,
                  service_name: "rollback-api",
                  version: "2.4.0",
                  image: "8ebf1f7",
                  total_requests: 2400,
                  error_count: 0,
                },
                {
                  where_key: where,
                  service_name: "rollback-api",
                  version: "2.4.0",
                  image: "1f08369",
                  total_requests: 1800,
                  error_count: 525,
                },
              ],
            },
          }
        : { data: {} },
    );
    vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
      data: {
        services: [
          {
            ...rollback,
            newest_version: "2.4.0",
            current_version: "2.4.0",
            current_image: "8ebf1f7",
            active_versions: ["2.4.0"],
            newest_verdict: { ...notServingVerdict("2.4.0"), image: "1f08369" },
          },
        ],
        envs: [],
        verdict_status: "ok",
        registry_status: "ok",
      },
    } as any);
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    const row = view.get('[data-test="services-catalog-status-rollback-api"]');
    expect(row.attributes("data-status")).toBe("healthy");
    expect(healthWithheld((view.vm as any).sortedServices[0])).toBe(false);
  });

  it("withholds an idle version's Health when 12 cumulative snapshots each carry 1,000 rows", async () => {
    vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
      data: {
        services: [{ ...rollback, current_version: "3.0", active_versions: [] }],
        envs: [],
        verdict_status: "ok",
        registry_status: "ok",
      },
    } as any);
    const snapshot = Array.from({ length: 1000 }, (_, i) => ({
      where_key: where,
      service_name: `other-${i}`,
      version: "1.0",
      total_requests: 1,
      error_count: 0,
    }));
    const streamed = mockFetchQueryDataWithHttpStream.getMockImplementation()!;
    mockFetchQueryDataWithHttpStream.mockImplementation(async (req: any, callbacks: any) => {
      if (!isTraffic(String(req?.queryReq?.query?.sql))) return streamed(req, callbacks);
      for (let i = 0; i < 12; i++) {
        callbacks.data(req, {
          type: "search_response_metadata",
          content: { results: { total: snapshot.length }, streaming_aggs: true },
        });
        callbacks.data(req, {
          type: "search_response_hits",
          content: { results: { hits: snapshot.slice(0, 400) } },
        });
        callbacks.data(req, {
          type: "search_response_hits",
          content: { results: { hits: snapshot.slice(400) } },
        });
      }
      callbacks.complete(req, null);
    });
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    const [row] = (view.vm as any).sortedServices;
    expect(row.servingIdle).toBe(true);
    expect(healthWithheld(row)).toBe(true);
  });

  it("reads per-version Health over the streaming search, never the one-shot search", async () => {
    mockFetchQueryDataWithHttpStream.mockClear();
    mockSearchFn.mockClear();
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    const streamed = mockFetchQueryDataWithHttpStream.mock.calls.filter(([req]: any[]) =>
      isTraffic(String(req?.queryReq?.query?.sql)),
    );
    expect(streamed).toHaveLength(1);
    expect(streamed[0][0]).toEqual(expect.objectContaining({ type: "search", pageType: "traces" }));
    expect(
      mockSearchFn.mock.calls.some(([req]: any[]) => isTraffic(String(req?.query?.query?.sql))),
    ).toBe(false);
  });

  it("keeps the range Health when the per-version read fails", async () => {
    trafficRead.mockRejectedValue(new Error("search failed"));
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    expect(
      view.get('[data-test="services-catalog-status-rollback-api"]').attributes("data-status"),
    ).toBe("critical");
  });

  it.each([
    ["is partial", { is_partial: true }],
    ["carries a function error", { function_error: ["Query duration is modified"] }],
    ["carries a query error", { error: "Search stopped" }],
  ])("keeps the range Health when an HTTP 200 per-version read %s", async (_label, flag) => {
    trafficRead.mockImplementation(async (sql: string) =>
      isTraffic(sql)
        ? {
            data: {
              ...flag,
              hits: [
                {
                  where_key: where,
                  service_name: "rollback-api",
                  version: "1.0",
                  total_requests: 2400,
                  error_count: 0,
                },
              ],
            },
          }
        : { data: {} },
    );
    view = mountServicesCatalog();
    await flushPromises();
    await flushPromises();
    expect(
      view.get('[data-test="services-catalog-status-rollback-api"]').attributes("data-status"),
    ).toBe("critical");
    (view.vm as any).selectedServiceRow = (view.vm as any).services[0];
    await flushPromises();
    const panel = view.findComponent('[data-test="services-catalog-node-side-panel"]');
    expect(panel.props("selectedNode").health_status).toBe("critical");
  });
});

describe("ServicesCatalog version cells with no registry scope", () => {
  let view: VueWrapper | undefined;
  beforeEach(() => {
    config.isEnterprise = "true";
    queryClient.clear();
    resetListViewState();
    mockSearchObj.data.stream.selectedStream = { label: "default", value: "default" };
    mockGetStreams.mockResolvedValue({ list: [{ name: "default" }] });
  });
  afterEach(() => {
    view?.unmount();
    config.isEnterprise = "false";
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it.each([
    {
      state: "version tracking is down",
      row: "{ service_name: 'checkout' }",
      registry: () =>
        vi.spyOn(serviceVersionsService, "services").mockRejectedValue({
          isAxiosError: true,
          response: { status: 404 },
        }),
      cells: { "cell-version_env": "svcver-env-unavailable" },
      tip: "unavailable",
    },
    {
      state: "the row's spans carry no place",
      row: "{ service_name: 'querier', where_key: '' }",
      registry: () =>
        vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
          data: { services: [], envs: [] },
        } as never),
      cells: {
        "cell-version_env": "svcver-env-none",
        "cell-version_where": "svcver-where-unreported",
      },
      tip: "",
      header: "serviceVersions.catalog.notReported",
    },
    {
      state: "the registry read is denied",
      row: "{ service_name: 'cart', where_key: 'k8s:c1/prod' }",
      registry: () =>
        vi.spyOn(serviceVersionsService, "services").mockRejectedValue({
          isAxiosError: true,
          response: { status: 403 },
        }),
      cells: { "cell-version_env": "svcver-cell-denied" },
      tip: null,
    },
  ])("shows each version cell's state and reason when $state", async (c) => {
    const service = c.row.match(/service_name: '([^']+)'/)![1];
    mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
      callbacks.data(null, {
        type: "search_response_hits",
        content: { results: { hits: [{ service_name: service, total_requests: 10 }] } },
      });
      callbacks.complete(null, {});
    });
    c.registry();
    const slots = Object.keys(c.cells).map((slot) => `<slot name="${slot}" :row="${c.row}" />`);
    view = mountServicesCatalog({
      stubs: {
        OTable: { template: `<div data-test="services-catalog-table">${slots.join("")}</div>` },
        OTooltip: { props: ["content"], template: '<i class="tip">{{ content }}</i>' },
      },
    });
    await flushPromises();
    for (const id of Object.values(c.cells)) {
      const cell = view.get(`[data-test="${id}"]`);
      if (c.tip === null) continue;
      expect(cell.text()).toContain("—");
      // A reason every row shares is said once, in the column header, so the cell is a plain dash.
      if (c.header) {
        expect(cell.find(".tip").exists()).toBe(false);
        continue;
      }
      expect(cell.get(".tip").text()).toBe(c.tip);
    }
    if (c.header)
      for (const column of (view.vm as any).tableColumns.filter((col: any) =>
        col.id.startsWith("version_"),
      ))
        expect(column.meta?.headerTooltip).toContain(gt(c.header as never));
  });
});

describe("ServicesCatalog chip group fold", () => {
  const verdictOf = (verdict: string) => ({
    version: "2.0",
    version_key: "k2",
    verdict,
    baseline: { version: "1.0", rule: "previous", where_key: "k8s:shop/web" },
    deploy: { kind: "deploy", at: Date.now() * 1000 - 3600e6, from_version: "1.0" },
  });
  const scope = (service: string, verdict?: string) => ({
    service,
    scope_key: service,
    where_key: "k8s:shop/web",
    where: { kind: "k8s", k8s_cluster: "shop", k8s_namespace: "web" },
    env: "prod",
    env_source: "attribute",
    signals: ["traces"],
    newest_version: "2.0",
    previous_version: "1.0",
    active_versions: ["2.0"],
    ...(verdict ? { newest_verdict: verdictOf(verdict) } : {}),
  });
  const hit = (service: string, errorRate: number) => ({
    where_key: "k8s:shop/web",
    service_name: service,
    _is_real_service: 1,
    total_requests: 1000,
    error_count: errorRate * 10,
    error_rate: errorRate,
  });
  const VERDICTS = ["regressed", "not_serving", "watch"];
  const HEALTH_RATES = [50, 7, 2];
  // Widths a browser would lay the chips out at; jsdom has no layout of its own.
  let widths: Record<string, number> = {};
  const layout = (group: number) => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.test === "services-catalog-chip-group" ? group : 0;
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const key =
        this.dataset.foldKey ?? (this.dataset.test === "services-catalog-chips-more" ? "more" : "");
      return { width: widths[key] ?? 0 } as DOMRect;
    });
  };
  const seed = (verdicts: number, health: number) => {
    const services = VERDICTS.slice(0, verdicts).map((verdict) => scope(`v-${verdict}`, verdict));
    const hits = [
      ...services.map((s) => hit(s.service, 0)),
      ...HEALTH_RATES.slice(0, health).map((rate) => hit(`h-${rate}`, rate)),
    ];
    vi.spyOn(serviceVersionsService, "services").mockResolvedValue({
      data: { services, envs: ["prod"], verdict_status: "ok", registry_status: "ok" },
    } as any);
    mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, callbacks: any) => {
      callbacks.data(null, { type: "search_response_hits", content: { results: { hits } } });
      callbacks.complete(null, {});
    });
  };
  const mountFolded = async () => {
    view = mountServicesCatalog({
      stubs: { OTooltip: { template: '<i class="tip"><slot name="content" /></i>' } },
    });
    await flushPromises();
    await flushPromises();
    await flushPromises();
    return view;
  };
  const more = () => view!.get('[data-test="services-catalog-chips-more"]');
  const moreList = () =>
    view!.findAll('[data-test="services-catalog-chips-more-list"] > div').map((row) => row.text());
  const folded = (selector: string) =>
    view!.get(selector).classes().includes("absolute") &&
    view!.get(selector).classes().includes("invisible");
  let view: VueWrapper | undefined;
  beforeEach(() => {
    config.isEnterprise = "true";
    queryClient.clear();
    resetListViewState();
    mockSearchObj.data.stream.selectedStream = { label: "default", value: "default" };
    mockGetStreams.mockResolvedValue({ list: [{ name: "default" }] });
    widths = {};
  });
  afterEach(() => {
    view?.unmount();
    config.isEnterprise = "false";
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("folds health chips first, from the end, into one +N more chip that lists them", async () => {
    seed(3, 3);
    widths = { more: 60 };
    for (const key of ["verdict-regressed", "verdict-not_serving", "verdict-watch"])
      widths[key] = 100;
    for (const key of ["health-critical", "health-warning", "health-degraded"]) widths[key] = 90;
    layout(512);
    await mountFolded();
    expect(folded('[data-test="services-catalog-pill-critical"]')).toBe(false);
    expect(folded('[data-test="services-catalog-pill-warning"]')).toBe(true);
    expect(folded('[data-test="services-catalog-pill-degraded"]')).toBe(true);
    expect(folded('[data-test="svcver-count-slot-watch"]')).toBe(false);
    expect(more().text()).toContain("+2 more");
    expect(moreList()).toEqual(["1 Warning", "1 Degraded"]);
  });

  it("folds verdict chips only once every health chip is folded, as wide counts need", async () => {
    seed(3, 3);
    widths = { more: 60 };
    for (const key of ["verdict-regressed", "verdict-not_serving", "verdict-watch"])
      widths[key] = 200;
    for (const key of ["health-critical", "health-warning", "health-degraded"]) widths[key] = 90;
    layout(512);
    await mountFolded();
    expect(folded('[data-test="svcver-count-slot-regressed"]')).toBe(false);
    expect(folded('[data-test="svcver-count-slot-not_serving"]')).toBe(false);
    expect(folded('[data-test="svcver-count-slot-watch"]')).toBe(true);
    expect(more().text()).toContain("+4 more");
    expect(moreList()).toEqual(["1 Possible regression", "1 Critical", "1 Warning", "1 Degraded"]);
  });
});
