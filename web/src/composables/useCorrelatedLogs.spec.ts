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

import { describe, it, expect, vi, beforeEach } from "vitest";
import { gt } from "@/types/i18n";
import { nextTick, reactive } from "vue";
import { useCorrelatedLogs } from "./useCorrelatedLogs";
import type { CorrelatedLogsProps } from "./useCorrelatedLogs";
import { correlatedScope } from "@/plugins/correlation/alertSignal";

// Mock dependencies
vi.mock("@/utils/commons", () => ({
  getQueryPartitions: vi.fn().mockResolvedValue([]),
}));

const mockFetchQueryDataWithHttpStream = vi.fn();
const mockCancelStreamQueryBasedOnRequestId = vi.fn();

vi.mock("@/composables/useStreamingSearch", () => ({
  default: vi.fn(() => ({
    fetchQueryDataWithHttpStream: mockFetchQueryDataWithHttpStream,
    cancelStreamQueryBasedOnRequestId: mockCancelStreamQueryBasedOnRequestId,
  })),
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({
    state: {
      selectedOrganization: {
        identifier: "test-org",
      },
      zoConfig: {
        timestamp_column: "_timestamp",
        query_on_stream_selection: false,
      },
    },
  })),
}));

describe("useCorrelatedLogs", () => {
  let props: CorrelatedLogsProps;

  beforeEach(() => {
    vi.clearAllMocks();

    // Default mock implementation that does nothing (tests will override as needed)
    mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
      // Default: just complete without any data
      if (callbacks?.complete) {
        callbacks.complete(null);
      }
      return Promise.resolve();
    });

    props = {
      matchedDimensions: {
        service: "api",
        environment: "prod",
      },
      additionalDimensions: {
        region: "us-west",
      },
      logStreams: [
        {
          stream_name: "app-logs",
          stream_type: "logs",
          filters: { service: "api", environment: "prod" },
        },
        {
          stream_name: "system-logs",
          stream_type: "logs",
          filters: { service: "api", environment: "prod" },
        },
      ],
      sourceStream: "app-logs",
      sourceType: "logs",
      timeRange: {
        startTime: Date.now() - 3600000,
        endTime: Date.now(),
      },
      availableDimensions: {
        region: ["us-west", "us-east", "eu-west"],
      },
      ftsFields: ["message", "error"],
    };
  });

  describe("Initialization", () => {
    it("should initialize with default values", () => {
      const composable = useCorrelatedLogs(props, gt);

      expect(composable.loading.value).toBe(false);
      expect(composable.error.value).toBe(null);
      expect(composable.searchResults.value).toEqual([]);
      expect(composable.totalHits.value).toBe(0);
      expect(composable.took.value).toBe(0);
    });

    it("should initialize currentFilters with matched and additional dimensions", () => {
      const composable = useCorrelatedLogs(props, gt);

      expect(composable.currentFilters.value).toEqual({
        service: "api",
        environment: "prod",
        region: "us-west",
      });
    });

    it("should initialize with correct time range", () => {
      const composable = useCorrelatedLogs(props, gt);

      expect(composable.currentTimeRange.value).toEqual(props.timeRange);
    });

    it("should expose logStreamsCount correctly", () => {
      const composable = useCorrelatedLogs(props, gt);

      expect(composable.logStreamsCount.value).toBe(2);
    });

    it("should expose logStreamsCount as 0 when empty", () => {
      const propsWithEmpty = { ...props, logStreams: [] };
      const composable = useCorrelatedLogs(propsWithEmpty, gt);
      expect(composable.logStreamsCount.value).toBe(0);
    });
  });

  describe("Computed Properties", () => {
    it("should compute hasResults correctly when results exist", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        // Simulate metadata event
        callbacks.data(null, {
          type: "search_response_metadata",
          content: { results: { total: 1, took: 10 } },
        });
        // Simulate hits event
        callbacks.data(null, {
          type: "search_response_hits",
          content: { results: { hits: [{ _timestamp: 123, field: "value" }] } },
        });
        // Simulate complete
        callbacks.complete(null);
        return Promise.resolve();
      });

      const composable = useCorrelatedLogs(props, gt);
      await composable.fetchCorrelatedLogs();

      expect(composable.hasResults.value).toBe(true);
    });

    it("should compute hasResults correctly when no results", () => {
      const composable = useCorrelatedLogs(props, gt);

      expect(composable.hasResults.value).toBe(false);
    });

    it("should compute isLoading correctly", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        // Schedule callbacks asynchronously so loading state can be observed
        return Promise.resolve().then(() => {
          callbacks.data(null, {
            type: "search_response_metadata",
            content: { results: { total: 0, took: 5 } },
          });
          callbacks.complete(null);
        });
      });

      const composable = useCorrelatedLogs(props, gt);

      const searchPromise = composable.fetchCorrelatedLogs();
      expect(composable.isLoading.value).toBe(true);

      await searchPromise;
      expect(composable.isLoading.value).toBe(false);
    });

    it("should compute hasError correctly when error exists", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.error(null, {
          content: { message: "Test error" },
        });
        return Promise.resolve();
      });

      const composable = useCorrelatedLogs(props, gt);
      await composable.fetchCorrelatedLogs();

      expect(composable.hasError.value).toBe(true);
    });

    it("should compute hasError correctly when no error", () => {
      const composable = useCorrelatedLogs(props, gt);

      expect(composable.hasError.value).toBe(false);
    });

    it("should compute isEmpty correctly", () => {
      const composable = useCorrelatedLogs(props, gt);

      // Empty when no results and not loading
      expect(composable.isEmpty.value).toBe(true);
    });

    it("should compute isEmpty correctly when has results", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.data(null, {
          type: "search_response_hits",
          content: { results: { hits: [{ _timestamp: 123 }] } },
        });
        callbacks.complete(null);
        return Promise.resolve();
      });

      const composable = useCorrelatedLogs(props, gt);
      await composable.fetchCorrelatedLogs();

      expect(composable.isEmpty.value).toBe(false);
    });
  });

  describe("Filter Management", () => {
    it("should update single filter", async () => {
      const composable = useCorrelatedLogs(props, gt);

      composable.updateFilter("service", "new-api");
      await nextTick();

      expect(composable.currentFilters.value.service).toBe("new-api");
    });

    it("should update multiple filters at once", async () => {
      const composable = useCorrelatedLogs(props, gt);

      composable.updateFilters({
        service: "updated-api",
        region: "us-east",
      });
      await nextTick();

      expect(composable.currentFilters.value.service).toBe("updated-api");
      expect(composable.currentFilters.value.region).toBe("us-east");
    });
  });

  describe("Dimension Helpers", () => {
    it("should identify matched dimensions correctly", () => {
      const composable = useCorrelatedLogs(props, gt);

      expect(composable.isMatchedDimension("service")).toBe(true);
      expect(composable.isMatchedDimension("environment")).toBe(true);
      expect(composable.isMatchedDimension("region")).toBe(false);
      expect(composable.isMatchedDimension("unknown")).toBe(false);
    });

    it("should identify additional dimensions correctly", () => {
      const composable = useCorrelatedLogs(props, gt);

      expect(composable.isAdditionalDimension("region")).toBe(true);
      expect(composable.isAdditionalDimension("service")).toBe(false);
      expect(composable.isAdditionalDimension("unknown")).toBe(false);
    });

    it("should handle undefined additionalDimensions", () => {
      const propsWithoutAdditional = {
        ...props,
        additionalDimensions: undefined,
      };
      const composable = useCorrelatedLogs(propsWithoutAdditional, gt);

      expect(composable.isAdditionalDimension("region")).toBe(false);
    });
  });

  describe("Time Range Management", () => {
    it("should update time range", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.complete(null);
        return Promise.resolve();
      });

      const composable = useCorrelatedLogs(props, gt);
      const newStartTime = Date.now() - 7200000;
      const newEndTime = Date.now();

      composable.updateTimeRange(newStartTime, newEndTime);
      await nextTick();

      expect(composable.currentTimeRange.value.startTime).toBe(newStartTime);
      expect(composable.currentTimeRange.value.endTime).toBe(newEndTime);
    });
  });

  describe("Query Building", () => {
    it("should build queries for all log streams", () => {
      const composable = useCorrelatedLogs(props, gt);

      // logStreamsCount reflects the number of correlated streams
      expect(composable.logStreamsCount.value).toBe(2);
    });

    it("keeps each alert's condition to its own log stream", async () => {
      const [plain] = props.logStreams;
      const alerted = (level: string, i: number) => ({
        ...plain,
        stream_name: `alerted-${i}`,
        filters: { ...plain.filters, level },
        alerts: [{ id: `a${i}`, name: `A${i}`, query_type: "sql" }],
        alert_condition: `level = '${level}'`,
      });
      const logStreams = [alerted("error", 1), alerted("warn", 2), plain];
      const composable = useCorrelatedLogs(
        {
          ...props,
          logStreams,
          matchedDimensions: correlatedScope(logStreams) ?? {},
          additionalDimensions: {},
        },
        gt,
      );

      await composable.fetchCorrelatedLogs();

      const [error, warn, other] =
        mockFetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.query.sql;
      expect(error).toContain("AND (level = 'error')");
      expect(error).not.toContain("warn");
      expect(warn).toContain("AND (level = 'warn')");
      expect(warn).not.toContain("error");
      expect(other).not.toContain("level");
    });
  });

  describe("Service spellings", () => {
    it("queries a log stream on every spelling of the service key", async () => {
      const composable = useCorrelatedLogs(
        {
          ...props,
          matchedDimensions: { service: "checkout" },
          additionalDimensions: {},
          logStreams: [
            {
              stream_name: "app-logs",
              stream_type: "logs",
              filters: { service: "checkout" },
              filter_spellings: { service: ["checkout", "checkout.service"] },
            },
          ],
        },
        gt,
      );

      await composable.fetchCorrelatedLogs();

      const sql = mockFetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.query.sql;
      expect(sql.join(" ")).toContain(
        "lower(trim(\"service\")) IN ('checkout', 'checkout.service')",
      );
    });
  });

  describe("Search Execution", () => {
    it("should set loading state during search", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation(async (_params: any, callbacks: any) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        callbacks.complete(null);
      });

      const composable = useCorrelatedLogs(props, gt);

      const searchPromise = composable.fetchCorrelatedLogs();
      expect(composable.loading.value).toBe(true);

      await searchPromise;
      expect(composable.loading.value).toBe(false);
    });

    it("should handle search errors", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.error(null, { content: { message: "Search failed" } });
        return Promise.resolve();
      });

      const composable = useCorrelatedLogs(props, gt);

      await composable.fetchCorrelatedLogs();

      expect(composable.loading.value).toBe(false);
      expect(composable.error.value).toBeTruthy();
    });

    it("should clear error on successful search after previous error", async () => {
      // First, cause an error
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.error(null, { content: { message: "Previous error" } });
        return Promise.resolve();
      });
      const composable = useCorrelatedLogs(props, gt);
      await composable.fetchCorrelatedLogs();
      expect(composable.hasError.value).toBe(true);

      // Then succeed
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.data(null, {
          type: "search_response_metadata",
          content: { results: { total: 0, took: 5 } },
        });
        callbacks.complete(null);
        return Promise.resolve();
      });
      await composable.fetchCorrelatedLogs();

      expect(composable.error.value).toBe(null);
      expect(composable.hasError.value).toBe(false);
    });
  });

  describe("Refresh", () => {
    it("should execute search when refresh is called", async () => {
      const composable = useCorrelatedLogs(props, gt);

      // Clear call history but keep the implementation
      mockFetchQueryDataWithHttpStream.mockClear();

      await composable.refresh();

      expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalled();
    });
  });

  describe("Props Reactivity", () => {
    it("should reset filters when matchedDimensions prop changes", async () => {
      const composable = useCorrelatedLogs(props, gt);

      // Modify filters
      composable.updateFilter("service", "modified");

      // Simulate prop change by creating new composable
      const newProps = {
        ...props,
        matchedDimensions: {
          service: "new-api",
          environment: "dev",
        },
      };
      const newComposable = useCorrelatedLogs(newProps, gt);

      expect(newComposable.currentFilters.value.service).toBe("new-api");
      expect(newComposable.currentFilters.value.environment).toBe("dev");
    });
  });

  describe("Edge Cases", () => {
    it("should handle empty logStreams array", () => {
      const propsWithEmptyStreams = {
        ...props,
        logStreams: [],
      };

      const composable = useCorrelatedLogs(propsWithEmptyStreams, gt);
      expect(composable.logStreamsCount.value).toBe(0);
    });

    it("should report no log stream as an empty result, not an error", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const composable = useCorrelatedLogs({ ...props, logStreams: [] }, gt);

      await composable.fetchCorrelatedLogs();

      expect(composable.error.value).toBeNull();
      expect(composable.hasError.value).toBe(false);
      expect(composable.noLogStreams.value).toBe(true);
      expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
      consoleError.mockRestore();
    });

    it("should clear the spinner and stale rows when the streams drop to none mid-fetch", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.data(null, {
          type: "search_response_metadata",
          content: { results: { total: 1, took: 5 } },
        });
        callbacks.data(null, {
          type: "search_response_hits",
          content: { results: { hits: [{ _timestamp: 1 }] } },
        });
        return new Promise(() => {});
      });
      const mutableProps = reactive({ ...props });
      const composable = useCorrelatedLogs(mutableProps, gt);
      composable.fetchCorrelatedLogs();
      composable.currentPage.value = 2;
      expect(composable.loading.value).toBe(true);

      mutableProps.logStreams = [];
      await composable.fetchCorrelatedLogs();

      expect(mockCancelStreamQueryBasedOnRequestId).toHaveBeenCalledTimes(1);
      expect(composable.loading.value).toBe(false);
      expect(composable.searchResults.value).toEqual([]);
      expect(composable.totalHits.value).toBe(0);
      expect(composable.took.value).toBe(0);
      expect(composable.currentPage.value).toBe(1);

      await composable.fetchCorrelatedLogs();
      expect(mockCancelStreamQueryBasedOnRequestId).toHaveBeenCalledTimes(1);
    });

    it("should not flag no log stream when streams exist", () => {
      const composable = useCorrelatedLogs(props, gt);
      expect(composable.noLogStreams.value).toBe(false);
    });

    it("should handle missing ftsFields", () => {
      const propsWithoutFts = {
        ...props,
        ftsFields: undefined,
      };

      const composable = useCorrelatedLogs(propsWithoutFts, gt);
      expect(composable).toBeDefined();
    });

    it("should handle missing availableDimensions", () => {
      const propsWithoutAvailable = {
        ...props,
        availableDimensions: undefined,
      };

      const composable = useCorrelatedLogs(propsWithoutAvailable, gt);
      expect(composable).toBeDefined();
    });

    it("should handle filter with special characters", async () => {
      const composable = useCorrelatedLogs(props, gt);

      composable.updateFilter("special-key", "special@value#123");
      await nextTick();

      expect(composable.currentFilters.value["special-key"]).toBe("special@value#123");
    });

    it("should handle very long filter values", async () => {
      const composable = useCorrelatedLogs(props, gt);
      const longValue = "a".repeat(10000);

      composable.updateFilter("longField", longValue);
      await nextTick();

      expect(composable.currentFilters.value.longField).toBe(longValue);
    });
  });

  describe("Multiple Filter Operations", () => {
    it("should handle rapid filter updates", async () => {
      const composable = useCorrelatedLogs(props, gt);

      composable.updateFilter("key1", "value1");
      composable.updateFilter("key2", "value2");
      composable.updateFilter("key3", "value3");

      await nextTick();

      expect(composable.currentFilters.value.key1).toBe("value1");
      expect(composable.currentFilters.value.key2).toBe("value2");
      expect(composable.currentFilters.value.key3).toBe("value3");
    });

    it("should preserve unmodified filters when updating", () => {
      const composable = useCorrelatedLogs(props, gt);

      composable.updateFilter("service", "new-service");

      expect(composable.currentFilters.value.environment).toBe("prod");
      expect(composable.currentFilters.value.region).toBe("us-west");
    });
  });

  describe("State Consistency", () => {
    it("should maintain consistent state after error", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.error(null, { content: { message: "Network error" } });
        return Promise.resolve();
      });

      const composable = useCorrelatedLogs(props, gt);

      await composable.fetchCorrelatedLogs();
      await nextTick();
      expect(composable.hasError.value).toBe(true);

      // Should be able to recover and try again
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.data(null, {
          type: "search_response_metadata",
          content: { results: { total: 0, took: 5 } },
        });
        callbacks.complete(null);
        return Promise.resolve();
      });

      const refreshPromise = composable.refresh();
      await nextTick();
      await refreshPromise;
      await nextTick();

      expect(composable.loading.value).toBe(false);
      expect(composable.error.value).toBe(null);
    });

    it("should preserve filters after failed search", async () => {
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, callbacks: any) => {
        callbacks.error(null, { content: { message: "Search error" } });
        return Promise.resolve();
      });

      const composable = useCorrelatedLogs(props, gt);
      composable.updateFilter("service", "test-service");

      await composable.fetchCorrelatedLogs();

      expect(composable.currentFilters.value.service).toBe("test-service");
    });
  });

  describe("Result count while streams arrive", () => {
    const hitsOf = (count: number, from: number) =>
      Array.from({ length: count }, (_, i) => ({ _timestamp: from + i }));

    it("streams rows in but holds the count and pager until every stream is done", async () => {
      let callbacks: any;
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, cb: any) => {
        callbacks = cb;
        return Promise.resolve();
      });
      const composable = useCorrelatedLogs(props, gt);
      await composable.fetchCorrelatedLogs();

      callbacks.data(null, {
        type: "search_response_metadata",
        content: { results: { total: 100, took: 5 } },
      });
      callbacks.data(null, {
        type: "search_response_hits",
        content: { results: { hits: hitsOf(100, 0) } },
      });
      expect(composable.searchResults.value).toHaveLength(100);
      expect(composable.totalPages.value).toBe(1);
      expect(composable.totalHits.value).toBe(0);

      callbacks.data(null, {
        type: "search_response_metadata",
        content: { results: { total: 34, took: 5 } },
      });
      callbacks.data(null, {
        type: "search_response_hits",
        content: { results: { hits: hitsOf(34, 500) } },
      });
      expect(composable.totalPages.value).toBe(1);

      callbacks.complete(null);
      expect(composable.totalPages.value).toBe(5);
      expect(composable.totalHits.value).toBe(134);
      expect(composable.searchResults.value[0]._timestamp).toBe(533);
    });

    it("ignores the rows and completion of a fetch that a newer one replaced", async () => {
      const streams: any[] = [];
      mockFetchQueryDataWithHttpStream.mockImplementation((_params: any, cb: any) => {
        streams.push(cb);
        return Promise.resolve();
      });
      const composable = useCorrelatedLogs(props, gt);
      await composable.fetchCorrelatedLogs();
      await composable.fetchCorrelatedLogs();

      streams[0].data(null, {
        type: "search_response_hits",
        content: { results: { hits: hitsOf(5, 0) } },
      });
      streams[0].complete(null);
      expect(composable.searchResults.value).toHaveLength(0);
      expect(composable.isLoading.value).toBe(true);

      streams[1].data(null, {
        type: "search_response_hits",
        content: { results: { hits: hitsOf(2, 0) } },
      });
      streams[1].complete(null);
      expect(composable.searchResults.value).toHaveLength(2);
      expect(composable.isLoading.value).toBe(false);
    });
  });
});
