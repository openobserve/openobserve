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

import { describe, it, expect, beforeEach, vi } from "vitest";
import { isReactive, reactive, watchEffect } from "vue";
import { useSearchResponseHandler } from "./useSearchResponseHandler";
import { logsUtils } from "./logsUtils";
import useNotifications from "@/composables/useNotifications";
import { b64EncodeUnicode } from "@/utils/formatters";

// Create a shared mock state
const createMockState = () => ({
  searchObj: {
    data: {
      queryResults: {
        hits: [],
        aggs: [],
        total: 0,
        scan_size: 0,
        took: 0,
        result_cache_ratio: 0,
      },
      histogram: {
        chartParams: { title: "" },
        errorMsg: "",
        errorCode: 0,
        errorDetail: "",
      },
      errorMsg: "",
      errorCode: 0,
      errorDetail: "",
      countErrorMsg: "",
      functionError: "",
      histogramInterval: 60000,
      customDownloadQueryObj: {
        query: { start_time: 0, end_time: 1000000 },
      },
      datetime: {
        startTime: 0,
        endTime: 1000000,
        type: "relative",
      },
      histogramQuery: {
        query: { start_time: 0, end_time: 1000000 },
      },
      resultGrid: { currentPage: 1 },
      isOperationCancelled: false,
    },
    meta: {
      sqlMode: false,
      refreshInterval: 0,
      resultGrid: { rowsPerPage: 100, showPagination: true },
    },
    loading: false,
    loadingHistogram: false,
  },
  searchObjDebug: {},
  searchAggData: {
    hasAggregation: false,
    total: 0,
  },
  resetQueryData: vi.fn(),
  notificationMsg: { value: "" },
  resetHistogramError: vi.fn(),
  histogramResults: { value: [] },
});

let mockState: ReturnType<typeof createMockState>;

// Create a separate shared searchPartitionMap that persists across the composable and tests
const mockSearchPartitionMap: Record<
  string,
  { partition: number; chunks: Record<number, number>; streamingAggs?: boolean }
> = {};

// Create shared mock functions
const mockNotifications = {
  showErrorNotification: vi.fn(),
};

// showCancelSearchNotification is provided by logsUtils, not useNotifications.
const mockLogsUtils = {
  fnParsedSQL: vi.fn(() => ({})),
  hasAggregation: vi.fn(() => false),
  removeTraceId: vi.fn(),
  updateUrlQueryParams: vi.fn(),
  showCancelSearchNotification: vi.fn(),
};

const mockHistogram = {
  getHistogramTitle: vi.fn(() => "Histogram"),
  getHistogramTitleParts: vi.fn(() => null),
  generateHistogramData: vi.fn(),
  resetHistogramWithError: vi.fn(),
};

const mockSearchPagination = {
  refreshPagination: vi.fn(),
};

const mockStreamFields = {
  updateFieldValues: vi.fn(),
  extractFields: vi.fn(),
  updateGridColumns: vi.fn(),
  filterHitsColumns: vi.fn(),
  resetFieldValues: vi.fn(),
};

const mockLogsHighlighter = {
  clearCache: vi.fn(),
};

// Mock dependencies
vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({
    state: { timezone: "UTC", zoConfig: { timestamp_column: "_timestamp" } },
  })),
}));

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({
    t: vi.fn((key: string) => key),
  })),
}));

vi.mock("@/composables/useNotifications", () => ({
  default: vi.fn(() => mockNotifications),
}));

vi.mock("./searchState", () => ({
  searchState: vi.fn(() => ({
    ...mockState,
    searchPartitionMap: mockSearchPartitionMap,
  })),
}));

vi.mock("./logsUtils", () => ({
  logsUtils: vi.fn(() => mockLogsUtils),
}));

vi.mock("./useHistogram", () => ({
  useHistogram: vi.fn(() => mockHistogram),
}));

vi.mock("./useSearchPagination", () => ({
  default: vi.fn(() => mockSearchPagination),
}));

vi.mock("./useStreamFields", () => ({
  default: vi.fn(() => mockStreamFields),
}));

vi.mock("@/composables/useLogsHighlighter", () => ({
  useLogsHighlighter: vi.fn(() => mockLogsHighlighter),
}));

vi.mock("@/utils/common", () => ({
  logsErrorMessage: vi.fn((code: number) => {
    if (code === 20009) return "search.searchCancelled";
    if (code === 20002) return "message.SearchStreamNotFound";
    return null;
  }),
}));

vi.mock("@/utils/zincutils", () => ({
  getFunctionErrorMessage: vi.fn(() => "Function error message"),
}));

describe("useSearchResponseHandler", () => {
  let responseHandler: ReturnType<typeof useSearchResponseHandler>;

  beforeEach(() => {
    mockState = createMockState();

    // Clear the shared searchPartitionMap
    Object.keys(mockSearchPartitionMap).forEach((key) => delete mockSearchPartitionMap[key]);

    vi.clearAllMocks();

    // Reset all shared mock functions
    mockNotifications.showErrorNotification.mockClear();
    mockLogsUtils.showCancelSearchNotification.mockClear();
    mockLogsUtils.fnParsedSQL.mockReturnValue({});
    mockLogsUtils.hasAggregation.mockReturnValue(false);
    mockLogsUtils.removeTraceId.mockClear();
    mockLogsUtils.updateUrlQueryParams.mockClear();
    mockHistogram.getHistogramTitle.mockReturnValue("Histogram");
    mockHistogram.generateHistogramData.mockClear();
    mockHistogram.resetHistogramWithError.mockClear();
    mockSearchPagination.refreshPagination.mockClear();
    mockStreamFields.updateFieldValues.mockClear();
    mockStreamFields.extractFields.mockClear();
    mockStreamFields.updateGridColumns.mockClear();
    mockStreamFields.filterHitsColumns.mockClear();
    mockStreamFields.resetFieldValues.mockClear();
    mockLogsHighlighter.clearCache.mockClear();

    responseHandler = useSearchResponseHandler();
  });

  describe("handleHistogramStreamingHits", () => {
    it("skips the fill instead of throwing when the run built no request", () => {
      (mockState.searchObj.data as any).customDownloadQueryObj = {};
      const response: any = {
        content: { results: { hits: [{ zo_sql_key: "2024-01-01T00:00:00", zo_sql_num: 1 }] } },
      };
      expect(() =>
        responseHandler.handleHistogramStreamingHits({ meta: {} } as any, response),
      ).not.toThrow();
      expect(mockState.searchObj.data.queryResults.aggs).toHaveLength(1);
    });

    const zeroFill = (startIso: string, endIso: string, intervalSec: number, keys: string[]) => {
      const data = mockState.searchObj.data as any;
      data.customDownloadQueryObj = {
        query: {
          start_time: Date.parse(startIso) * 1000,
          end_time: Date.parse(endIso) * 1000,
        },
      };
      data.histogramInterval = intervalSec * 1000000;
      const response: any = {
        content: { results: { hits: keys.map((k) => ({ zo_sql_key: k, zo_sql_num: 1 })) } },
      };
      responseHandler.handleHistogramStreamingHits({ meta: {}, traceId: "z" } as any, response);

      return (mockState.histogramResults.value as any[]).map((b) => b.zo_sql_key);
    };

    const seconds = (prefix: string, from: number, to: number) =>
      Array.from(
        { length: to - from + 1 },
        (_, i) => `${prefix}${String(from + i).padStart(2, "0")}`,
      );

    it("fills exactly the range buckets for a sub-10-second range", () => {
      const keys = zeroFill("2026-12-06T14:30:00Z", "2026-12-06T14:30:09Z", 1, [
        "2026-12-06T14:30:06",
        "2026-12-06T14:30:02",
      ]);

      expect(keys).toEqual(seconds("2026-12-06T14:30:", 0, 8));
    });

    it("fills the range when the newest bucket is in minute 59", () => {
      const keys = zeroFill("2026-12-06T14:59:50Z", "2026-12-06T14:59:59Z", 1, [
        "2026-12-06T14:59:57",
        "2026-12-06T14:59:52",
      ]);

      expect(keys).toEqual(seconds("2026-12-06T14:59:", 50, 58));
    });

    it("includes the bucket holding an unaligned start and keeps bucket alignment", () => {
      const keys = zeroFill("2026-12-06T14:00:25Z", "2026-12-06T14:01:05Z", 10, [
        "2026-12-06T14:00:40",
      ]);

      expect(keys).toEqual([
        "2026-12-06T14:00:20",
        "2026-12-06T14:00:30",
        "2026-12-06T14:00:40",
        "2026-12-06T14:00:50",
        "2026-12-06T14:01:00",
      ]);
    });
  });

  describe("histogram partitions", () => {
    const bucket = (minute: number, count: number) => ({
      zo_sql_key: `2024-01-01T00:0${minute}:00`,
      zo_sql_num: count,
    });

    const sendPartition = (streamingAggs: boolean, chunks: unknown[][]) => {
      const payload = { type: "histogram", traceId: "h", queryReq: { query: {} }, meta: {} };
      responseHandler.handleSearchResponse(
        payload as any,
        {
          type: "search_response_metadata",
          content: {
            results: { scan_size: 1, took: 1, result_cache_ratio: 0, order_by: "desc" },
            streaming_aggs: streamingAggs,
          },
        } as any,
      );
      for (const hits of chunks) {
        responseHandler.handleSearchResponse(
          payload as any,
          { type: "search_response_hits", content: { results: { hits } } } as any,
        );
      }
    };

    it("keeps only the last partition's buckets under streaming_aggs", () => {
      sendPartition(true, [[bucket(1, 5)]]);
      sendPartition(true, [[bucket(1, 8)], [bucket(2, 3)]]);

      expect(mockState.searchObj.data.queryResults.aggs).toEqual([bucket(1, 8), bucket(2, 3)]);
    });

    it("lays the zero-fill once per run although streaming_aggs empties the buckets", () => {
      sendPartition(true, [[bucket(1, 5)]]);
      const filled = mockState.histogramResults.value.length;
      sendPartition(true, [[bucket(1, 8)]]);

      expect(filled).toBeGreaterThan(0);
      expect(mockState.histogramResults.value).toHaveLength(filled);
    });

    it("appends each partition's buckets without streaming_aggs", () => {
      sendPartition(false, [[bucket(2, 3)]]);
      sendPartition(false, [[bucket(1, 5)]]);

      expect(mockState.searchObj.data.queryResults.aggs).toEqual([bucket(2, 3), bucket(1, 5)]);
    });
  });

  describe("constructErrorMessage", () => {
    it("should construct error message with default message", () => {
      const result = responseHandler.constructErrorMessage({
        defaultMessage: "Default error",
      });
      expect(result).toBe("Default error");
    });

    it("should use provided message over default", () => {
      const result = responseHandler.constructErrorMessage({
        message: "Custom error",
        defaultMessage: "Default error",
      });
      expect(result).toBe("Custom error");
    });

    it("should append trace_id to error message", () => {
      const result = responseHandler.constructErrorMessage({
        message: "Error occurred",
        trace_id: "trace-123",
        defaultMessage: "Default error",
      });
      expect(result).toContain("Error occurred");
      expect(result).toContain("TraceID: trace-123");
    });

    it("should use custom message for known error codes", () => {
      const result = responseHandler.constructErrorMessage({
        code: 20009,
        trace_id: "trace-456",
        defaultMessage: "Default error",
      });
      expect(result).toContain("search.searchCancelled");
      expect(result).toContain("TraceID: trace-456");
    });
  });

  describe("setCancelSearchError", () => {
    it("should initialize hits array if missing", () => {
      // Use mockState directly
      delete (mockState.searchObj.data.queryResults as any).hits;

      responseHandler.setCancelSearchError();

      expect(Array.isArray(mockState.searchObj.data.queryResults.hits)).toBe(true);
    });

    it("should clear error when no hits", () => {
      // Use mockState directly
      mockState.searchObj.data.queryResults.hits = [];
      mockState.searchObj.data.errorMsg = "Previous error";
      mockState.searchObj.data.errorCode = 500;

      responseHandler.setCancelSearchError();

      expect(mockState.searchObj.data.errorMsg).toBe("");
      expect(mockState.searchObj.data.errorCode).toBe(0);
    });

    it("should set histogram error when hits exist but no aggs", () => {
      // Use mockState directly
      mockState.searchObj.data.queryResults.hits = [{ id: 1 }];
      mockState.searchObj.data.queryResults.aggs = [];

      responseHandler.setCancelSearchError();

      expect(mockState.searchObj.data.histogram.errorMsg).toBe(
        "search.histogramSearchQueryCancelled",
      );

      // A page the VRL emptied has a histogram too.
      mockState.searchObj.data.histogram.errorMsg = "";
      Object.assign(mockState.searchObj.data.queryResults, { hits: [], fetched_rows: 50 });
      responseHandler.setCancelSearchError();
      expect(mockState.searchObj.data.histogram.errorMsg).not.toBe("");
    });
  });

  describe("handleSearchError", () => {
    it("should handle generic search error", () => {
      // Use mockState directly
      useNotifications();

      const request = { type: "search" };
      const error = {
        content: {
          message: "Search failed",
          trace_id: "trace-789",
          code: 500,
          error_detail: "Internal server error",
          error: "server_error",
        },
      };

      responseHandler.handleSearchError(request, error as any);

      expect(mockState.searchObj.loading).toBe(false);
      expect(mockState.searchObj.loadingHistogram).toBe(false);
      expect(mockState.searchObj.data.errorMsg).toContain("Search failed");
    });

    it("should reset streaming progress to 0 on error", () => {
      mockState.searchObj.loadingProgressPercentage = 80;
      mockState.searchObj.loadingHistogramProgressPercentage = 60;

      mockState.searchObj.data.queryResults = { hits: [], fetched_rows: 50 };

      const request = { type: "search" };
      const error = {
        content: { message: "boom", trace_id: "t", code: 500 },
      };

      responseHandler.handleSearchError(request, error as any);

      expect(mockState.searchObj.loadingProgressPercentage).toBe(0);
      expect(mockState.searchObj.loadingHistogramProgressPercentage).toBe(0);
      expect(mockState.searchObj.data.queryResults.fetched_rows).toBeUndefined();
    });

    it("should handle cancelled search error", () => {
      // Use mockState directly
      useNotifications();

      const request = { type: "search" };
      const error = {
        content: {
          message: "Search cancelled",
          code: 20009,
          error: "cancelled",
        },
      };

      responseHandler.handleSearchError(request, error as any);

      expect(mockLogsUtils.showCancelSearchNotification).toHaveBeenCalled();
    });

    it("should handle rate limit error", () => {
      // Use mockState directly

      const request = { type: "search" };
      const error = {
        content: {
          message: "Rate limit exceeded",
          error: "rate_limit_exceeded",
        },
      };

      responseHandler.handleSearchError(request, error as any);

      expect(mockState.searchObj.data.errorMsg).toBe("Rate limit exceeded");
    });

    it("should handle pageCount error", () => {
      // Use mockState directly

      const request = { type: "pageCount" };
      const error = {
        content: {
          message: "Page count failed",
          trace_id: "trace-pc",
        },
      };

      responseHandler.handleSearchError(request, error as any);

      expect(mockState.searchObj.data.countErrorMsg).toContain(
        // `t` is mocked to echo its key, so assert the key the code now resolves
        "search.errorWhileRetrievingTotalEvents",
      );
      expect(mockState.searchObj.data.countErrorMsg).toContain("TraceID: trace-pc");
    });

    it("should handle histogram error", () => {
      // Use mockState directly

      const request = { type: "histogram" };
      const error = {
        content: {
          message: "Histogram failed",
          code: 404,
          error_detail: "Data not found",
        },
      };

      responseHandler.handleSearchError(request, error as any);

      expect(mockState.searchObj.data.histogram.errorMsg).toContain("Histogram failed");
      expect(mockState.searchObj.data.histogram.errorCode).toBe(404);
      expect(mockState.searchObj.data.histogram.errorDetail).toBe("Data not found");
    });
    it("recomputes the title parts when the histogram fails, so the rows probe total is not final", () => {
      mockHistogram.getHistogramTitleParts.mockReturnValueOnce({
        start: 1,
        end: 50,
        total: "50+",
        took: 1,
      } as any);

      responseHandler.handleSearchError({ type: "histogram" }, {
        content: { message: "Histogram failed", code: 500 },
      } as any);

      expect(mockState.searchObj.data.histogram.chartParams.titleParts).toMatchObject({
        total: "50+",
      });
    });
    it("keeps the backend text as detail when a known code swaps the message for generic text", () => {
      responseHandler.handleSearchError({ type: "search" }, {
        content: { message: "Search stream not found: nosuch", code: 20002, error_detail: "" },
      } as any);

      expect(mockState.searchObj.data.errorDetail).toBe("Search stream not found: nosuch");
    });

    it("keeps the backend error_detail over the message when both exist", () => {
      responseHandler.handleSearchError({ type: "search" }, {
        content: { message: "Search SQL execute error", code: 20008, error_detail: "Cast error" },
      } as any);

      expect(mockState.searchObj.data.errorDetail).toBe("Cast error");
    });

    it("keeps the refusal code so the error state can show its own title and card", () => {
      responseHandler.handleSearchError({ type: "search" }, {
        content: {
          message: "Search stream is protected: _o2_alert_calibration_digests",
          code: 20014,
          error_detail: "",
        },
      } as any);

      expect(mockState.searchObj.data.errorCode).toBe(20014);
    });

    it("adds no detail when the message is shown as sent", () => {
      responseHandler.handleSearchError({ type: "search" }, {
        content: { message: 'Error# SQL error: ParserError("x")', code: 400 },
      } as any);

      expect(mockState.searchObj.data.errorDetail).toBe("");
    });
  });

  describe("handleSearchError — page crossing outcome (4a §3.2.2)", () => {
    const fail = (request: object, code: number) =>
      responseHandler.handleSearchError(request, {
        content: { message: "x", trace_id: "server-trace", code },
      } as any);

    it("records `error` for the pagination search, keyed by its own traceId", () => {
      fail({ type: "search", isPagination: true, traceId: "page-2" }, 500);
      expect(mockState.searchObj.data.resultGrid.pageLoad).toEqual({
        requestId: "page-2",
        ok: false,
        reason: "error",
      });
    });

    it("records `cancelled` for code 20009", () => {
      fail({ type: "search", isPagination: true, traceId: "page-2" }, 20009);
      expect(mockState.searchObj.data.resultGrid.pageLoad?.reason).toBe("cancelled");
    });

    it("histogram, pageCount and first-page errors record nothing", () => {
      fail({ type: "histogram", isPagination: true, traceId: "h" }, 500);
      fail({ type: "pageCount", isPagination: true, traceId: "c" }, 500);
      fail({ type: "search", isPagination: false, traceId: "s" }, 500);
      expect(mockState.searchObj.data.resultGrid.pageLoad ?? null).toBeNull();
    });
  });

  describe("handleSearchResponse", () => {
    beforeEach(() => {
      // The shared mockSearchPartitionMap is already cleared in the main beforeEach
    });

    it("should handle search_response_hits", () => {
      // First call metadata to initialize the partition map
      const metadataPayload = {
        type: "search",
        traceId: "trace-1",
        isPagination: false,
        queryReq: { query: { from: 0, size: 100 } },
      };

      const metadataResponse = {
        type: "search_response_metadata",
        content: {
          results: {
            total: 100,
            took: 10,
            scan_size: 1000,
          },
        },
      };

      responseHandler.handleSearchResponse(metadataPayload as any, metadataResponse as any);

      // Now test the hits response
      const payload = {
        type: "search",
        traceId: "trace-1",
        isPagination: false,
        queryReq: { query: { from: 0, size: 100 } },
      };

      const response = {
        type: "search_response_hits",
        content: {
          results: {
            hits: [{ id: 1 }, { id: 2 }],
          },
        },
      };

      responseHandler.handleSearchResponse(payload as any, response as any);

      expect(mockSearchPartitionMap["trace-1"].chunks[1]).toBe(1);
    });

    it("should set results progress on event_progress for a search payload", () => {
      const payload = { type: "search", traceId: "trace-progress" };
      const response = { type: "event_progress", content: { percent: 42 } };

      responseHandler.handleSearchResponse(payload as any, response as any);

      expect(mockState.searchObj.loadingProgressPercentage).toBe(42);
    });

    it("should route event_progress to the histogram field for a histogram payload", () => {
      mockState.searchObj.loadingProgressPercentage = 0;
      const payload = { type: "histogram", traceId: "trace-hist" };
      const response = { type: "event_progress", content: { percent: 73 } };

      responseHandler.handleSearchResponse(payload as any, response as any);

      // Histogram progress is tracked separately; results progress is untouched.
      expect(mockState.searchObj.loadingHistogramProgressPercentage).toBe(73);
      expect(mockState.searchObj.loadingProgressPercentage).toBe(0);
    });

    it("should default event_progress percent to 0 when missing", () => {
      const payload = { type: "search", traceId: "trace-progress-2" };
      const response = { type: "event_progress", content: {} };

      responseHandler.handleSearchResponse(payload as any, response as any);

      expect(mockState.searchObj.loadingProgressPercentage).toBe(0);
    });

    it("should reset streaming progress to 0 on cancel_response", () => {
      mockState.searchObj.loadingProgressPercentage = 80;
      mockState.searchObj.loadingHistogramProgressPercentage = 45;

      const payload = { type: "search", traceId: "trace-cancel" };
      const response = { type: "cancel_response", content: {} };

      responseHandler.handleSearchResponse(payload as any, response as any);

      expect(mockState.searchObj.loadingProgressPercentage).toBe(0);
      expect(mockState.searchObj.loadingHistogramProgressPercentage).toBe(0);
    });

    it("should handle search_response_metadata", () => {
      // Use mockState directly

      const payload = {
        type: "search",
        traceId: "trace-2",
        isPagination: false,
        queryReq: { query: { from: 0, size: 100, query_fn: b64EncodeUnicode(".a = 1") } },
      };

      const response = {
        type: "search_response_metadata",
        content: {
          results: {
            total: 1,
            fetched_rows: 30,
            null_rows: 2,
            from: 0,
            size: 100,
            took: 50,
            scan_size: 5000,
          },
        },
      };

      responseHandler.handleSearchResponse(payload as any, response as any);

      expect(mockSearchPartitionMap["trace-2"]).toBeDefined();
      expect(mockSearchPartitionMap["trace-2"].partition).toBe(1);

      // Each partition counts its own rows.
      response.content.results = { ...response.content.results, fetched_rows: 70 };
      responseHandler.handleSearchResponse(payload as any, response as any);
      expect(mockState.searchObj.data.queryResults).toMatchObject({
        fetched_rows: 100,
        null_rows: 4,
        dropped_rows: 94,
      });
      expect(mockState.searchObj.meta.resultGrid.showPagination).toBe(true);

      // A LIMIT the parser missed: the server ignores the page asked for.
      mockState.searchObj.data.resultGrid.currentPage = 2;
      payload.queryReq.query.from = 100;
      responseHandler.handleSearchResponse(payload as any, response as any);
      expect(mockState.searchObj.meta.resultGrid.showPagination).toBe(false);
      expect(mockState.searchObj.data.resultGrid.currentPage).toBe(1);

      // An array VRL builds its own rows, so the missing ones were not all dropped.
      payload.traceId = "trace-array-vrl";
      payload.queryReq.query.query_fn = b64EncodeUnicode("# Result Array #\n.");
      responseHandler.handleSearchResponse(payload as any, response as any);
      expect(mockState.searchObj.data.queryResults).toMatchObject({
        null_rows: 2,
        dropped_rows: 0,
      });
    });

    it("replaces the rows for each streaming aggs partition and joins its chunks", () => {
      const payload = {
        type: "search",
        traceId: "trace-aggs",
        isPagination: false,
        queryReq: { query: { from: 0, size: -1 } },
      };
      const send = (type: string, results: any) =>
        responseHandler.handleSearchResponse(
          payload as any,
          { type, content: { streaming_aggs: true, results } } as any,
        );
      const metadata = { total: 0, fetched_rows: 1, from: 0, size: -1, took: 1, scan_size: 1 };

      for (const chunks of [[["a"]], [["a", "b"], ["c"]]]) {
        send("search_response_metadata", metadata);
        chunks.forEach((hits) => send("search_response_hits", { hits: [...hits] }));
        expect(mockState.searchObj.data.queryResults.hits).toEqual(chunks.flat());
      }

      // The VRL drops every row of the final result, or a HAVING leaves none in it.
      for (const fetched_rows of [1, 0]) {
        mockState.searchObj.data.queryResults.hits = ["a"];
        send("search_response_metadata", { ...metadata, fetched_rows });
        expect(mockState.searchObj.data.queryResults).toMatchObject({ fetched_rows, hits: [] });
      }
    });

    it("joins the partitions of a page after a count query that streamed aggs", () => {
      const send = (type: string, traceId: string, streamingAggs: boolean, partitions: any[][]) => {
        const isPagination = type === "search";
        const payload = { type, traceId, isPagination, queryReq: { query: { from: 2, size: 2 } } };
        for (const hits of partitions) {
          for (const event of ["search_response_metadata", "search_response_hits"]) {
            const isHits = event === "search_response_hits";
            const results = isHits ? { hits: [...hits] } : { from: 2, size: 2, total: 1 };
            const content = isHits ? { results } : { results, streaming_aggs: streamingAggs };
            responseHandler.handleSearchResponse(payload as any, { type: event, content } as any);
          }
        }
      };
      const counted = [{ zo_sql_num: 4 }];

      send("pageCount", "count", true, [[{ zo_sql_num: 3 }], counted]);
      expect(mockState.searchObj.data.queryResults.aggs).toEqual(counted);

      send("search", "page", false, [["c"], ["d"]]);
      expect(mockState.searchObj.data.queryResults.hits).toEqual(["c", "d"]);
    });

    it("should handle histogram_response_hits", () => {
      const payload = {
        type: "histogram",
        traceId: "trace-3",
        isPagination: false,
        queryReq: { query: {} },
      };

      const response = {
        type: "search_response_hits",
        content: {
          results: {
            hits: [{ zo_sql_key: "2024-01-01T00:00:00", zo_sql_num: 100 }],
          },
        },
      };

      responseHandler.handleSearchResponse(payload as any, response as any);

      // Use mockState directly
      expect(mockState.searchObj.loading).toBe(false);
    });

    it("should handle cancel_response", () => {
      // Use mockState directly
      useNotifications();
      mockState.searchObj.loading = true;
      mockState.searchObj.loadingHistogram = true;

      const payload = {
        type: "search",
        traceId: "trace-cancel",
      };

      const response = {
        type: "cancel_response",
      };

      responseHandler.handleSearchResponse(payload as any, response as any);

      expect(mockState.searchObj.loading).toBe(false);
      expect(mockState.searchObj.loadingHistogram).toBe(false);
      expect(mockLogsUtils.showCancelSearchNotification).toHaveBeenCalled();
    });

    describe("paging request whose page arrives in several hit chunks", () => {
      const pagePayload = {
        type: "search",
        traceId: "trace-page",
        isPagination: true,
        queryReq: { query: { from: 100, size: 100 } },
      };
      const hitsResponse = (hits: { id: number }[]) => ({
        type: "search_response_hits",
        content: { results: { hits } },
      });

      beforeEach(() => {
        mockState.searchObj.data.queryResults.hits = [{ id: -1 }, { id: -2 }] as any;
        responseHandler.handleSearchResponse(
          pagePayload as any,
          { type: "search_response_metadata", content: { results: { total: 300 } } } as any,
        );
      });

      it("first chunk replaces the previous page's hits", () => {
        responseHandler.handleSearchResponse(
          pagePayload as any,
          hitsResponse([{ id: 1 }, { id: 2 }]) as any,
        );

        expect(mockState.searchObj.data.queryResults.hits).toEqual([{ id: 1 }, { id: 2 }]);
      });

      it("later chunks of partition 1 append to the first chunk", () => {
        responseHandler.handleSearchResponse(
          pagePayload as any,
          hitsResponse([{ id: 1 }, { id: 2 }]) as any,
        );
        responseHandler.handleSearchResponse(
          pagePayload as any,
          hitsResponse([{ id: 3 }, { id: 4 }]) as any,
        );

        expect(mockState.searchObj.data.queryResults.hits).toEqual([
          { id: 1 },
          { id: 2 },
          { id: 3 },
          { id: 4 },
        ]);
      });

      it("appends into the same array, so a results watcher runs once per page and rows stay plain", () => {
        const { searchObj } = mockState;
        searchObj.data.queryResults = reactive(searchObj.data.queryResults) as any;
        responseHandler.handleSearchResponse(pagePayload as any, hitsResponse([{ id: 1 }]) as any);
        const firstChunk = searchObj.data.queryResults.hits;
        let shown = 0;
        watchEffect(() => (shown = searchObj.data.queryResults.hits.length), { flush: "sync" });

        responseHandler.handleSearchResponse(pagePayload as any, hitsResponse([{ id: 2 }]) as any);

        expect(searchObj.data.queryResults.hits).toBe(firstChunk);
        expect(shown).toBe(2);
        expect(isReactive(searchObj.data.queryResults.hits[1])).toBe(false);
      });
    });
  });

  describe("handleFunctionError", () => {
    it("should set function error when present", () => {
      // Use mockState directly

      const queryReq = { query: {} };
      const response = {
        content: {
          results: {
            function_error: "Invalid function syntax",
          },
        },
      };

      responseHandler.handleFunctionError(queryReq as any, response);

      expect(mockState.searchObj.data.functionError).toBe("Invalid function syntax");
    });

    it("should update datetime when function error has new time range", () => {
      // Use mockState directly
      const utils = logsUtils();

      const queryReq = {
        query: {
          start_time: 0,
          end_time: 1000000,
        },
      };
      const response = {
        content: {
          results: {
            function_error: "Time range error",
            new_start_time: 1000,
            new_end_time: 2000,
          },
        },
      };

      responseHandler.handleFunctionError(queryReq as any, response);

      expect(mockState.searchObj.data.datetime.startTime).toBe(1000);
      expect(mockState.searchObj.data.datetime.endTime).toBe(2000);
      expect(mockState.searchObj.data.datetime.type).toBe("absolute");
      expect(utils.updateUrlQueryParams).toHaveBeenCalledWith(null, null, "replace");
    });
  });

  describe("handleAggregation", () => {
    it("should set hasAggregation flag for SQL mode with aggregation", () => {
      // Use mockState directly
      mockState.searchObj.meta.sqlMode = true;

      const utils = logsUtils();
      vi.mocked(utils.fnParsedSQL).mockReturnValue({
        columns: [{ name: "COUNT(*)" }],
        groupby: ["field1"],
      });
      vi.mocked(utils.hasAggregation).mockReturnValue(true);

      responseHandler.handleAggregation();

      expect(mockState.searchAggData.hasAggregation).toBe(true);
      expect(mockState.searchObj.meta.resultGrid.showPagination).toBe(false);
    });
  });
});
