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

import { b64DecodeUnicode, b64EncodeUnicode } from "@/utils/zincutils";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { useSearchHistogramManager } from "./useSearchHistogramManager";
import { gt } from "@/types/i18n";
import { logsUtils } from "./logsUtils";

// Create a shared mock state
const createMockState = () => ({
  searchObj: {
    data: {
      stream: { selectedStream: ["stream1"] },
      queryResults: { hits: [], aggs: [], histogram_interval: 0 },
      histogramQuery: { query: { sql: "SELECT * FROM stream1" } },
    },
    meta: {
      sqlMode: false,
      refreshHistogram: false,
      resultGrid: { chartInterval: "1m" },
      histogramDirtyFlag: false,
    },
    loading: false,
    loadingHistogram: false,
  },
  searchObjDebug: {},
  resetHistogramError: vi.fn(),
});

let mockState: ReturnType<typeof createMockState>;

// Create shared mock functions for useHistogram
const mockHistogramFunctions = {
  resetHistogramWithError: vi.fn(),
  generateHistogramSkeleton: vi.fn(),
  isHistogramEnabled: vi.fn(() => true),
};

// Mock dependencies
vi.mock("vue-router", () => ({
  useRouter: vi.fn(() => ({
    push: vi.fn(),
    currentRoute: { value: { query: {} } },
  })),
}));

vi.mock("./searchState", () => ({
  searchState: vi.fn(() => mockState),
}));

vi.mock("./logsUtils", () => ({
  logsUtils: vi.fn(() => ({
    fnParsedSQL: vi.fn(() => ({})),
    isDistinctQuery: vi.fn(() => false),
    isWithQuery: vi.fn(() => false),
    isLimitQuery: vi.fn(() => false),
    addTraceId: vi.fn(),
    isNonAggregatedSQLMode: vi.fn(() => true),
  })),
}));

vi.mock("./useHistogram", () => ({
  useHistogram: vi.fn(() => mockHistogramFunctions),
}));

describe("useSearchHistogramManager", () => {
  let histogramManager: ReturnType<typeof useSearchHistogramManager>;

  beforeEach(() => {
    mockState = createMockState();
    vi.clearAllMocks();
    // Reset mock functions
    mockHistogramFunctions.resetHistogramWithError.mockClear();
    mockHistogramFunctions.generateHistogramSkeleton.mockClear();
    mockHistogramFunctions.isHistogramEnabled.mockReturnValue(true);
    histogramManager = useSearchHistogramManager(gt);
  });

  describe("isHistogramDataMissing", () => {
    it("should return true when aggs array is empty", () => {
      const searchObj = {
        data: {
          queryResults: {
            aggs: [],
          },
        },
      };
      expect(histogramManager.isHistogramDataMissing(searchObj)).toBe(true);
    });

    it("should return false when aggs array has data", () => {
      const searchObj = {
        data: {
          queryResults: {
            aggs: [{ zo_sql_key: "2024-01-01", zo_sql_num: 100 }],
          },
        },
      };
      expect(histogramManager.isHistogramDataMissing(searchObj)).toBe(false);
    });

    it("should return true when queryResults is undefined", () => {
      const searchObj = { data: {} };
      expect(histogramManager.isHistogramDataMissing(searchObj)).toBe(true);
    });
  });

  describe("shouldShowHistogram", () => {
    it("should return true for single stream non-SQL mode", () => {
      // Use mockState directly
      mockState.searchObj.data.stream.selectedStream = ["stream1"];
      mockState.searchObj.meta.sqlMode = false;

      const parsedSQL = {};
      const result = histogramManager.shouldShowHistogram(parsedSQL);
      expect(result).toBe(true);
    });

    it("should return false for multi-stream, which has no histogram", () => {
      // Use mockState directly
      mockState.searchObj.data.stream.selectedStream = ["stream1", "stream2"];
      mockState.searchObj.meta.sqlMode = false;

      const parsedSQL = {};
      const result = histogramManager.shouldShowHistogram(parsedSQL);
      expect(result).toBe(false);
    });
  });

  describe("EXPLAIN statements", () => {
    beforeEach(() => {
      mockState.searchObj.data.stream.selectedStream = ["stream1"];
      mockState.searchObj.meta.sqlMode = true;
      mockState.searchObj.data.query = 'explain analyze select * from "stream1"';
    });

    it("shows no histogram and requests no page count", () => {
      expect(histogramManager.shouldShowHistogram({})).toBe(false);
      expect(histogramManager.shouldGetPageCount({ query: { from: 0, size: 100 } }, {})).toBe(
        false,
      );
    });
  });

  describe("shouldGetPageCount", () => {
    it("should return false when histogram should be shown", () => {
      const queryReq = { query: { from: 0, size: 100 } };
      const parsedSQL = {};

      const utils = logsUtils();
      vi.mocked(utils.isLimitQuery).mockReturnValue(false);

      const result = histogramManager.shouldGetPageCount(queryReq, parsedSQL);
      expect(result).toBe(false);
    });

    it("should return false for SQL mode with LIMIT query", () => {
      // Use mockState directly
      mockState.searchObj.meta.sqlMode = true;

      const queryReq = { query: { from: 0, size: 100 } };
      const parsedSQL = { limit: 100 };

      const utils = logsUtils();
      vi.mocked(utils.isLimitQuery).mockReturnValue(true);

      const result = histogramManager.shouldGetPageCount(queryReq, parsedSQL);
      expect(result).toBe(false);
    });
  });

  describe("processHistogramRequest", () => {
    it("should return early if no query results hits", async () => {
      // Use mockState directly
      mockState.searchObj.data.queryResults = { hits: [] };

      const queryReq = { query: { from: 0, size: 100 } };
      const buildWebSocketPayload = vi.fn();
      const initializeSearchConnection = vi.fn();

      await histogramManager.processHistogramRequest(
        queryReq,
        buildWebSocketPayload,
        initializeSearchConnection,
      );

      expect(buildWebSocketPayload).not.toHaveBeenCalled();
      expect(initializeSearchConnection).not.toHaveBeenCalled();
    });

    it("should show the unavailable notice for any multi-stream search", async () => {
      // Use mockState directly
      mockState.searchObj.data.stream.selectedStream = ["stream1", "stream2"];
      mockState.searchObj.meta.sqlMode = true;
      mockState.searchObj.data.queryResults = {
        hits: [{ id: 1 }],
        aggs: [],
        histogram_interval: 0,
      };

      const queryReq = { query: { from: 0, size: 100 } };
      const buildWebSocketPayload = vi.fn();
      const initializeSearchConnection = vi.fn();

      await histogramManager.processHistogramRequest(
        queryReq,
        buildWebSocketPayload,
        initializeSearchConnection,
      );

      expect(mockHistogramFunctions.resetHistogramWithError).toHaveBeenCalledWith(
        "Histogram unavailable for CTEs, DISTINCT, UNION, JOIN and LIMIT queries.",
        -1,
      );
    });

    it("should process histogram request with callbacks", async () => {
      // Use mockState directly
      mockState.searchObj.data.stream.selectedStream = ["stream1"];
      mockState.searchObj.meta.sqlMode = false;
      mockState.searchObj.data.queryResults = {
        hits: [{ id: 1 }],
        aggs: [],
        histogram_interval: 0,
      };

      const queryReq = { query: { from: 0, size: 100 } };
      const mockPayload = {
        queryReq: { query: { sql: "SELECT * [INTERVAL]" } },
        traceId: "trace-123",
      };
      const buildWebSocketPayload = vi.fn(() => mockPayload);
      const initializeSearchConnection = vi.fn(() => "req-123");

      const callbacks = {
        onData: vi.fn(),
        onError: vi.fn(),
        onComplete: vi.fn(),
        onReset: vi.fn(),
      };

      // Ensure isHistogramEnabled returns true for this test
      mockHistogramFunctions.isHistogramEnabled.mockReturnValue(true);

      await histogramManager.processHistogramRequest(
        queryReq,
        buildWebSocketPayload,
        initializeSearchConnection,
        callbacks,
      );

      expect(mockHistogramFunctions.generateHistogramSkeleton).toHaveBeenCalled();
      expect(buildWebSocketPayload).toHaveBeenCalled();
      expect(initializeSearchConnection).toHaveBeenCalled();
    });
  });

  describe("page-count follow-up without a histogram", () => {
    const runWithoutHistogram = (total: number) => {
      mockHistogramFunctions.isHistogramEnabled.mockReturnValue(false);
      mockState.searchObj.data.queryResults = { hits: [{ id: 1 }], total } as any;
      const build = vi.fn(() => ({ traceId: "t-count", queryReq: { query: {} } }));
      const init = vi.fn();
      histogramManager.processHistogramRequest({ query: { from: 0, size: 51 } }, build, init);
      return { build, init };
    };

    it("marks the count as loading before the deferred request goes out", () => {
      const { init } = runWithoutHistogram(51);
      expect(init).not.toHaveBeenCalled();
      expect(mockState.searchObj.loadingHistogram).toBe(true);
    });

    it("sends the deferred count request and keeps the count loading", async () => {
      const { init } = runWithoutHistogram(51);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(init).toHaveBeenCalledTimes(1);
      expect(mockState.searchObj.loadingHistogram).toBe(true);
    });

    it("settles the count when building the deferred request throws", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockHistogramFunctions.isHistogramEnabled.mockReturnValue(false);
      mockState.searchObj.data.queryResults = { hits: [{ id: 1 }], total: 51 } as any;
      const build = vi.fn(() => {
        throw new Error("bad payload");
      });
      histogramManager.processHistogramRequest({ query: { from: 0, size: 51 } }, build, vi.fn());
      expect(mockState.searchObj.loadingHistogram).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockState.searchObj.loadingHistogram).toBe(false);
    });

    it("settles the count when the hits already prove the total", async () => {
      const { init } = runWithoutHistogram(500);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(init).not.toHaveBeenCalled();
      expect(mockState.searchObj.loadingHistogram).toBe(false);
    });
  });

  describe("getPageCountThroughSocket", () => {
    it("should return early if total exceeds current page", async () => {
      // Use mockState directly
      mockState.searchObj.data.queryResults = { total: 500 };

      const queryReq = { query: { from: 0, size: 100 } };
      const buildWebSocketPayload = vi.fn();
      const initializeSearchConnection = vi.fn();

      await histogramManager.getPageCountThroughSocket(
        queryReq,
        buildWebSocketPayload,
        initializeSearchConnection,
      );

      expect(buildWebSocketPayload).not.toHaveBeenCalled();
    });

    it("should make page count request with correct modifications", async () => {
      // Use mockState directly
      mockState.searchObj.data.queryResults = { total: 50 };

      const queryReq = {
        query: {
          from: 0,
          size: 100,
          quick_mode: true,
          query_fn: "LmEgPSAx",
          action_id: "action-123",
        },
      };
      const mockPayload = { traceId: "trace-456" };
      const buildWebSocketPayload = vi.fn(() => mockPayload);
      const initializeSearchConnection = vi.fn(() => "req-456");

      await histogramManager.getPageCountThroughSocket(
        queryReq,
        buildWebSocketPayload,
        initializeSearchConnection,
      );

      expect(queryReq.query.size).toBe(0);
      expect(queryReq.query.track_total_hits).toBe(true);
      expect(queryReq.query.from).toBeUndefined();
      expect(queryReq.query.quick_mode).toBeUndefined();
      expect(queryReq.query.query_fn).toBeUndefined();
      expect(queryReq.query.action_id).toBeUndefined();
      expect(buildWebSocketPayload).toHaveBeenCalled();
      expect(initializeSearchConnection).toHaveBeenCalled();
      expect(mockState.searchObj.loadingHistogram).toBe(true);
    });

    it("counts the rows without the SQL OFFSET and tells the handler to subtract it", async () => {
      mockState.searchObj.data.queryResults = { total: 50 };
      const queryReq: any = {
        query: { from: 0, size: 50, sql: 'SELECT * FROM "s" ORDER BY _timestamp DESC OFFSET 5' },
      };
      const mockPayload: any = { traceId: "t" };
      const buildWebSocketPayload = vi.fn(() => mockPayload);

      await histogramManager.getPageCountThroughSocket(queryReq, buildWebSocketPayload, vi.fn());

      expect(queryReq.query.sql).toBe('SELECT * FROM "s" ORDER BY _timestamp DESC');
      expect(mockPayload.meta).toEqual({ rowOffset: 5 });
    });

    it("decodes and re-encodes a base64 SQL when it drops the OFFSET", async () => {
      mockState.searchObj.data.queryResults = { total: 50 };
      const queryReq: any = {
        encoding: "base64",
        query: { from: 0, size: 50, sql: b64EncodeUnicode('SELECT * FROM "s" OFFSET 5') },
      };
      const mockPayload: any = { traceId: "t" };

      await histogramManager.getPageCountThroughSocket(
        queryReq,
        vi.fn(() => mockPayload),
        vi.fn(),
      );

      expect(b64DecodeUnicode(queryReq.query.sql)).toBe('SELECT * FROM "s"');
      expect(mockPayload.meta).toEqual({ rowOffset: 5 });
    });

    it("leaves the request alone when the SQL has no OFFSET", async () => {
      mockState.searchObj.data.queryResults = { total: 50 };
      const queryReq: any = { query: { from: 0, size: 50, sql: 'SELECT * FROM "s"' } };
      const mockPayload: any = { traceId: "t" };

      await histogramManager.getPageCountThroughSocket(
        queryReq,
        vi.fn(() => mockPayload),
        vi.fn(),
      );

      expect(queryReq.query.sql).toBe('SELECT * FROM "s"');
      expect(mockPayload.meta).toBeUndefined();
    });

    it("should use time_offset when available", async () => {
      // Use mockState directly
      mockState.searchObj.data.queryResults = {
        total: 50,
        time_offset: {
          start_time: 1000,
          end_time: 2000,
        },
      };

      const queryReq = {
        query: {
          from: 0,
          size: 100,
          start_time: 0,
          end_time: 5000,
        },
      };
      const mockPayload = { traceId: "trace-789" };
      const buildWebSocketPayload = vi.fn(() => mockPayload);
      const initializeSearchConnection = vi.fn(() => "req-789");

      await histogramManager.getPageCountThroughSocket(
        queryReq,
        buildWebSocketPayload,
        initializeSearchConnection,
      );

      expect(queryReq.query.start_time).toBe(1000);
      expect(queryReq.query.end_time).toBe(2000);
    });
  });
});
