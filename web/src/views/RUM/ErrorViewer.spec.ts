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

/**
 * Unit tests for ErrorViewer.vue component
 *
 * This test suite covers:
 * 1. Component mounting and basic rendering
 * 2. Loading states and UI feedback
 * 3. Data processing and transformation
 * 4. Error handling scenarios
 * 5. Component methods and computed properties
 * 6. Integration with child components
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import { defineComponent, h, KeepAlive, nextTick, ref } from "vue";
import { createStore } from "vuex";
import { createRouter, createWebHistory } from "vue-router";
import i18n from "@/locales";

// Mock search service
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      search: vi.fn(),
    },
  });
});

// Mock the child components
vi.mock("@/components/rum/errorTracking/view/ErrorHeader.vue", () => ({
  default: {
    name: "ErrorHeader",
    template: "<div data-test='error-header'>ErrorHeader</div>",
    props: ["error"],
  },
}));

vi.mock("@/components/rum/errorTracking/view/ErrorContextCard.vue", () => ({
  default: {
    name: "ErrorContextCard",
    template: "<div data-test='error-context-card'>ErrorContextCard</div>",
    props: ["error"],
  },
}));

vi.mock("@/components/rum/errorTracking/view/ErrorImpactStrip.vue", () => ({
  default: {
    name: "ErrorImpactStrip",
    template: "<div data-test='error-impact-strip'>ErrorImpactStrip</div>",
    props: ["impact", "loading", "hasSignature"],
  },
}));

vi.mock("@/components/rum/errorTracking/view/ErrorOccurrencesChart.vue", () => ({
  default: {
    name: "ErrorOccurrencesChart",
    template: "<div data-test='error-occurrences-chart'>ErrorOccurrencesChart</div>",
    props: ["buckets", "loading", "currentTimestamp"],
  },
}));

vi.mock("@/components/rum/errorTracking/view/ErrorFacetBreakdown.vue", () => ({
  default: {
    name: "ErrorFacetBreakdown",
    template: "<div data-test='error-facet-breakdown'>ErrorFacetBreakdown</div>",
    props: ["facets", "loading"],
  },
}));

vi.mock("@/components/rum/errorTracking/view/ErrorEvents.vue", () => ({
  default: {
    name: "ErrorEvents",
    template: "<div data-test='error-events'>ErrorEvents</div>",
    props: ["error"],
  },
}));

vi.mock("@/components/rum/errorTracking/view/ErrorSessionReplay.vue", () => ({
  default: {
    name: "ErrorSessionReplay",
    template: "<div data-test='error-session-replay'>ErrorSessionReplay</div>",
    props: ["error"],
  },
}));

vi.mock("@/components/rum/errorTracking/view/ErrorStackTrace.vue", () => ({
  default: {
    name: "ErrorStackTrace",
    template: "<div data-test='error-stack-trace'>ErrorStackTrace</div>",
    props: ["error_stack", "error"],
  },
}));

// Mock composables
vi.mock("@/composables/useQuery", () => ({
  default: () => ({
    getTimeInterval: vi.fn(),
    parseQuery: vi.fn(),
    buildQueryPayload: vi.fn(),
  }),
}));

vi.mock("@/composables/useErrorTracking", () => ({
  default: () => ({
    errorTrackingState: {
      data: {
        stream: {
          errorStream: "test_error_stream",
        },
      },
    },
  }),
}));

// Import the component after mocks
import ErrorViewer from "./ErrorViewer.vue";
import searchService from "@/services/search";

describe("ErrorViewer.vue", () => {
  let wrapper: VueWrapper<any>;
  let store: any;
  let router: any;
  let mockSearchService: any;

  const createMockStore = () => {
    return createStore({
      state: {
        selectedOrganization: {
          identifier: "test-org",
        },
        zoConfig: {
          timestamp_column: "_timestamp",
        },
      },
    });
  };

  const createMockRouter = () => {
    return createRouter({
      history: createWebHistory(),
      routes: [
        {
          path: "/error-viewer",
          component: ErrorViewer,
        },
        {
          path: "/",
          component: { template: "<div>Home</div>" },
        },
      ],
    });
  };

  const mockErrorData = {
    error_id: "test-error-id-123",
    type: "error",
    error_handling: "unhandled",
    error_stack: "Error: Test error\n    at test.js:1:1\n    at main.js:2:2",
    error_handling_stack: "Error: Test error\n    at test.js:1:1\n    at main.js:2:2",
    timestamp: 1640995200000000,
    message: "Test error message",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    store = createMockStore();
    router = createMockRouter();
    mockSearchService = vi.mocked(searchService);

    // Mock router.currentRoute.value.query
    vi.spyOn(router, "currentRoute", "get").mockReturnValue({
      value: {
        query: {
          timestamp: "1640995200000000",
        },
      },
    });
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  const mountComponent = (routeQuery: Record<string, any> = { timestamp: "1640995200000000" }) => {
    // Update router mock
    vi.spyOn(router, "currentRoute", "get").mockReturnValue({
      value: {
        query: routeQuery,
      },
    });

    return mount(ErrorViewer, {
      global: {
        plugins: [store, router, i18n],
        stubs: {
          OSeparator: {
            template: "<hr data-test='separator' />",
          },
        },
      },
    });
  };

  describe("Component Structure and Mounting", () => {
    it("should mount successfully", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();
      expect(wrapper.exists()).toBe(true);
    });

    it("should have the correct container class", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();
      expect(wrapper.find('[data-test="error-viewer-container"]').exists()).toBe(true);
    });

    it("should have correct styles applied", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();
      const container = wrapper.find('[data-test="error-viewer-container"]');
      expect(container.exists()).toBe(true);
      // Check that the container has the expected layout class
      expect(container.classes()).toContain("bg-card-glass-bg");
    });
  });

  describe("Data Properties and Initialization", () => {
    it("should initialize with empty errorDetails", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();
      expect(wrapper.vm.errorDetails).toEqual({});
    });

    it("should initialize with empty isLoading array", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();
      expect(wrapper.vm.isLoading).toEqual([]);
    });
  });

  describe("Computed Properties", () => {
    it("should compute timestamp correctly from route query", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent({ timestamp: "1234567890" });
      expect(wrapper.vm.getTimestamp).toBe(1234567890);
    });

    it("should use default timestamp (30000) when route query is missing", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent({});
      expect(wrapper.vm.getTimestamp).toBe(30000);
    });

    it("should use default timestamp when route query timestamp is invalid", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent({ timestamp: "invalid" });
      expect(wrapper.vm.getTimestamp).toBe(30000);
    });

    it("should handle null/undefined timestamp", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent({ timestamp: null });
      expect(wrapper.vm.getTimestamp).toBe(30000);
    });
  });

  describe("Linked backend trace", () => {
    beforeEach(() => {
      mockSearchService.search.mockResolvedValue({ data: { hits: [] } });
    });

    // errorDetails is only populated inside onActivated (keep-alive), which
    // never fires in a plain mount — seed the exposed ref directly.
    const seedErrorDetails = async (details: Record<string, any>) => {
      wrapper = mountComponent();
      wrapper.vm.errorDetails = details;
      await nextTick();
    };

    it("shows the trace correlation card when the error carries _oo_trace_id", async () => {
      await seedErrorDetails({
        error_id: "err-1",
        // Legacy zero-stripped id as SDK 0.4.x stored it (31 hex chars) — the
        // card must receive the padded 32-char form the traces stream stores.
        _oo_trace_id: "1a034c1aabc72f78880daf6c9755cff",
        session_id: "session-1",
        _timestamp: 1640995200000000,
      });

      const card = wrapper.findComponent({ name: "TraceCorrelationCard" });
      expect(card.exists()).toBe(true);
      expect(card.props("traceId")).toBe("01a034c1aabc72f78880daf6c9755cff");
      expect(card.props("timestamp")).toBe(1640995200000000);
    });

    it("shows the card when a captured xhr event carries _oo_trace_id", async () => {
      await seedErrorDetails({
        error_id: "err-1",
        _timestamp: 1640995200000000,
        context_url: "https://example.com/api/items",
        context_method: "POST",
        context_responsestatus: "500",
        events: [
          { type: "action", action_type: "click" },
          {
            type: "resource",
            resource_type: "xhr",
            resource_url: "https://example.com/api/items",
            resource_method: "POST",
            resource_status_code: 500,
            _timestamp: 1640995200000100,
            _oo_trace_id: "0badc0ffee0ddf00dd15ea5eba5eba11",
          },
        ],
      });

      const card = wrapper.findComponent({ name: "TraceCorrelationCard" });
      expect(card.exists()).toBe(true);
      expect(card.props("traceId")).toBe("0badc0ffee0ddf00dd15ea5eba5eba11");
    });

    it("links the failed request instead of an earlier successful request in the session", async () => {
      await seedErrorDetails({
        error_id: "request-error",
        _timestamp: 1640995200000000,
        context_url: "https://example.com/api/items/query",
        context_method: "POST",
        context_responsestatus: "500",
        events: [
          {
            type: "resource",
            resource_type: "xhr",
            resource_method: "GET",
            resource_url: "https://example.com/api/items",
            resource_status_code: 200,
            _timestamp: 1640995190000000,
            _o2_trace_id: "00000000000000000000000000000001",
          },
          {
            type: "resource",
            resource_type: "xhr",
            resource_method: "POST",
            resource_url: "https://example.com/api/items/query",
            resource_status_code: 500,
            _timestamp: 1640995200000100,
            _o2_trace_id: "00000000000000000000000000000002",
          },
        ],
      });
      const card = wrapper.findComponent({ name: "TraceCorrelationCard" });
      expect(card.props("traceId")).toBe("00000000000000000000000000000002");
    });

    it("does not attach an unrelated request trace to a JavaScript error", async () => {
      await seedErrorDetails({
        error_id: "javascript-error",
        _timestamp: 1640995200000000,
        events: [
          {
            type: "resource",
            resource_type: "xhr",
            _o2_trace_id: "00000000000000000000000000000001",
          },
        ],
      });
      expect(wrapper.findComponent({ name: "TraceCorrelationCard" }).exists()).toBe(false);
    });

    it("hides the card when the stored trace id is not plausible hex", async () => {
      await seedErrorDetails({
        error_id: "err-1",
        _oo_trace_id: "not-a-trace-id",
        _timestamp: 1640995200000000,
      });

      expect(wrapper.findComponent({ name: "TraceCorrelationCard" }).exists()).toBe(false);
    });

    it("hides the card when neither the error nor its events carry a trace id", async () => {
      await seedErrorDetails({
        error_id: "err-1",
        _timestamp: 1640995200000000,
        events: [{ type: "action", action_type: "click" }],
      });

      expect(wrapper.findComponent({ name: "TraceCorrelationCard" }).exists()).toBe(false);
    });
  });

  describe("Event Category Processing Method", () => {
    beforeEach(() => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();
    });

    it("should categorize error events correctly", () => {
      const component = wrapper.vm;

      expect(component.getErrorCategory({ type: "error", error_type: "TypeError" })).toBe(
        "TypeError",
      );
      expect(component.getErrorCategory({ type: "resource", resource_type: "xhr" })).toBe("xhr");
      expect(component.getErrorCategory({ type: "view", view_loading_type: "route_change" })).toBe(
        "Navigation",
      );
      expect(component.getErrorCategory({ type: "view", view_loading_type: "initial_load" })).toBe(
        "Reload",
      );
      expect(component.getErrorCategory({ type: "action", action_type: "click" })).toBe("click");
      expect(component.getErrorCategory({ type: "unknown" })).toBe("unknown");
    });

    it("should default to 'Error' for error type without error_type", () => {
      const component = wrapper.vm;
      expect(component.getErrorCategory({ type: "error" })).toBe("Error");
    });

    it("should handle edge cases", () => {
      const component = wrapper.vm;
      expect(component.getErrorCategory({})).toBe(undefined);
      expect(component.getErrorCategory({ type: "" })).toBe("");
    });
  });

  describe("Component Rendering", () => {
    it("should render loading spinner when isLoading has elements", async () => {
      // Mock search to add to loading array
      wrapper = mountComponent();

      // Manually add to isLoading array to simulate loading state
      wrapper.vm.isLoading.push(true);
      await nextTick();

      expect(wrapper.find('[data-test="error-viewer-loading-indicator"]').exists()).toBe(true);
      expect(wrapper.text()).toContain("Hold on tight, we're fetching error details.");
    });

    it("should not render main content when loading", async () => {
      wrapper = mountComponent();

      // Manually add to isLoading array to simulate loading state
      wrapper.vm.isLoading.push(true);
      await nextTick();

      expect(wrapper.find('[data-test="error-header"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="error-tags"]').exists()).toBe(false);
    });

    it("should render main content when not loading", async () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();

      // Ensure isLoading is empty
      wrapper.vm.isLoading = [];
      await nextTick();

      expect(wrapper.find('[data-test="error-header"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="error-impact-strip"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="error-occurrences-chart"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="error-facet-breakdown"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="error-context-card"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="error-stack-trace"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="error-session-replay"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="error-events"]').exists()).toBe(true);
    });

    it("should render separator", async () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();

      // Ensure isLoading is empty
      wrapper.vm.isLoading = [];
      await nextTick();

      expect(wrapper.find('[data-test="separator"]').exists()).toBe(true);
    });
  });

  describe("Child Component Props", () => {
    beforeEach(async () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();

      // Set up error details manually for testing
      wrapper.vm.errorDetails = mockErrorData;
      wrapper.vm.errorDetails.error_stack = ["Error: Test", "  at test.js:1:1"];
      wrapper.vm.isLoading = [];
      await nextTick();
    });

    it("should pass correct props to ErrorHeader", () => {
      const errorHeader = wrapper.findComponent({ name: "ErrorHeader" });
      expect(errorHeader.props("error")).toEqual(wrapper.vm.errorDetails);
    });

    it("should pass correct props to ErrorContextCard", () => {
      const contextCard = wrapper.findComponent({ name: "ErrorContextCard" });
      expect(contextCard.props("error")).toEqual(wrapper.vm.errorDetails);
    });

    it("should anchor the occurrences chart on the viewed event", () => {
      const chart = wrapper.findComponent({ name: "ErrorOccurrencesChart" });
      expect(chart.props("currentTimestamp")).toBe(wrapper.vm.errorDetails._timestamp);
    });

    it("should pass correct props to ErrorStackTrace", () => {
      const errorStackTrace = wrapper.findComponent({ name: "ErrorStackTrace" });
      expect(errorStackTrace.props("error")).toEqual(wrapper.vm.errorDetails);
      expect(errorStackTrace.props("error_stack")).toEqual(
        wrapper.vm.errorDetails.error_stack || [],
      );
    });

    it("should pass correct props to ErrorSessionReplay", () => {
      const errorSessionReplay = wrapper.findComponent({ name: "ErrorSessionReplay" });
      expect(errorSessionReplay.props("error")).toEqual(wrapper.vm.errorDetails);
    });

    it("should pass correct props to ErrorEvents", () => {
      const errorEvents = wrapper.findComponent({ name: "ErrorEvents" });
      expect(errorEvents.props("error")).toEqual(wrapper.vm.errorDetails);
    });
  });

  describe("Error Handling and Edge Cases", () => {
    it("should handle search service errors gracefully", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockSearchService.search.mockRejectedValue(new Error("Network error"));

      wrapper = mountComponent();
      await nextTick();

      // Component should still mount and not crash
      expect(wrapper.exists()).toBe(true);

      consoleErrorSpy.mockRestore();
    });

    it("should handle component unmounting gracefully", () => {
      mockSearchService.search.mockResolvedValue({
        data: { hits: [mockErrorData] },
      });
      wrapper = mountComponent();

      expect(() => wrapper.unmount()).not.toThrow();
    });
  });

  describe("Manual Error Details Processing", () => {
    it("should process error_handling_stack when available", async () => {
      wrapper = mountComponent();

      // Manually set error details with handling stack
      const testErrorData = {
        ...mockErrorData,
        error_handling_stack: "Error: Handling stack\n    at handler.js:1:1",
        error_stack: "Error: Regular stack\n    at main.js:1:1",
      };

      // Simulate the error stack processing logic
      const errorStack = testErrorData.error_handling_stack || testErrorData.error_stack;
      const processedStack = errorStack.split("\n");

      expect(processedStack).toEqual(["Error: Handling stack", "    at handler.js:1:1"]);
    });

    it("should fallback to error_stack when error_handling_stack is not available", async () => {
      wrapper = mountComponent();

      // Manually set error details without handling stack
      const testErrorData = {
        ...mockErrorData,
        error_stack: "Error: Regular stack\n    at main.js:1:1",
      };
      delete testErrorData.error_handling_stack;

      // Simulate the error stack processing logic
      const errorStack = testErrorData.error_handling_stack || testErrorData.error_stack;
      const processedStack = errorStack.split("\n");

      expect(processedStack).toEqual(["Error: Regular stack", "    at main.js:1:1"]);
    });
  });

  describe("Component State Management", () => {
    it("should manage loading state correctly", async () => {
      wrapper = mountComponent();

      // Test adding to loading state
      wrapper.vm.isLoading.push(true);
      expect(wrapper.vm.isLoading.length).toBe(1);

      // Test removing from loading state
      wrapper.vm.isLoading.pop();
      expect(wrapper.vm.isLoading.length).toBe(0);
    });

    it("should maintain errorDetails state", async () => {
      wrapper = mountComponent();

      // Test setting error details
      wrapper.vm.errorDetails = mockErrorData;
      expect(wrapper.vm.errorDetails.error_id).toBe("test-error-id-123");
      expect(wrapper.vm.errorDetails.type).toBe("error");
    });
  });

  describe("Error lookup by route id", () => {
    const lookupSql = async (params: Record<string, string> | undefined) => {
      mockSearchService.search.mockResolvedValue({ data: { hits: [mockErrorData] } });
      wrapper = mountComponent();
      vi.spyOn(router, "currentRoute", "get").mockReturnValue({
        value: { query: { timestamp: "1640995200000000" }, params },
      });
      mockSearchService.search.mockClear();
      await (wrapper.vm as unknown as { getError: () => Promise<unknown> }).getError();
      return mockSearchService.search.mock.calls[0][0].query.query.sql as string;
    };

    it("adds the escaped route error id so a shared timestamp opens the linked error", async () => {
      const sql = await lookupSql({ id: "e'2" });
      expect(sql).toContain("_timestamp=1640995200000000");
      expect(sql).toContain("and error_id='e''2'");
    });

    it("keeps the timestamp-only lookup when the route has no id", async () => {
      expect(await lookupSql(undefined)).not.toContain("error_id");
    });
  });

  describe("A link to another error while the page is open", () => {
    it("reloads the error when the route id changes on the open page", async () => {
      mockSearchService.search.mockResolvedValue({ data: { hits: [mockErrorData] } });
      const current = ref({
        name: "ErrorViewer",
        params: { id: "e1" } as Record<string, string>,
        query: { timestamp: "1640995200000000" } as Record<string, string>,
      });
      vi.spyOn(router, "currentRoute", "get").mockReturnValue(current as any);
      const Host = defineComponent({ setup: () => () => h(KeepAlive, null, [h(ErrorViewer)]) });
      wrapper = mount(Host, { global: { plugins: [store, router, i18n] } });
      await flushPromises();
      mockSearchService.search.mockClear();
      current.value = { ...current.value, params: { id: "e2" } };
      await flushPromises();
      const sqls = mockSearchService.search.mock.calls.map(
        (call: any[]) => call[0].query.query.sql,
      );
      expect(sqls.some((sql: string) => sql.includes("error_id='e2'"))).toBe(true);
    });
  });

  describe("Responses that arrive out of order", () => {
    it("keeps the newer error when the older lookup answers last", async () => {
      let answerOld: (value: unknown) => void = () => {};
      mockSearchService.search.mockImplementation((args: any) => {
        const sql = String(args?.query?.query?.sql ?? "");
        if (sql.includes("error_id='e1'")) {
          return new Promise((resolve) => {
            answerOld = resolve;
          });
        }
        if (sql.includes("error_id='e2'")) {
          return Promise.resolve({ data: { hits: [{ ...mockErrorData, error_id: "e2" }] } });
        }
        return Promise.resolve({ data: { hits: [] } });
      });
      const current = ref({
        name: "ErrorViewer",
        params: { id: "e1" } as Record<string, string>,
        query: { timestamp: "1640995200000000" } as Record<string, string>,
      });
      vi.spyOn(router, "currentRoute", "get").mockReturnValue(current as any);
      const Host = defineComponent({ setup: () => () => h(KeepAlive, null, [h(ErrorViewer)]) });
      wrapper = mount(Host, { global: { plugins: [store, router, i18n] } });
      await flushPromises();
      current.value = { ...current.value, params: { id: "e2" } };
      await flushPromises();
      answerOld({ data: { hits: [{ ...mockErrorData, error_id: "e1" }] } });
      await flushPromises();
      const viewer = wrapper.findComponent(ErrorViewer).vm as unknown as {
        errorDetails: { error_id?: string };
      };
      expect(viewer.errorDetails.error_id).toBe("e2");
    });
  });

  describe("Search Service Integration", () => {
    it("should have access to search service methods", () => {
      // Test that the search service is properly mocked and accessible
      expect(mockSearchService.search).toBeDefined();
      expect(typeof mockSearchService.search).toBe("function");
    });

    it("should be able to call search service", async () => {
      mockSearchService.search.mockResolvedValueOnce({
        data: { hits: [mockErrorData] },
      });

      // Manually call the search service to test integration
      const result = await mockSearchService.search(
        {
          org_identifier: "test-org",
          query: { sql: "SELECT * FROM test" },
          page_type: "logs",
        },
        "RUM",
      );

      expect(result.data.hits).toEqual([mockErrorData]);
      expect(mockSearchService.search).toHaveBeenCalledWith(
        {
          org_identifier: "test-org",
          query: { sql: "SELECT * FROM test" },
          page_type: "logs",
        },
        "RUM",
      );
    });
  });
});
