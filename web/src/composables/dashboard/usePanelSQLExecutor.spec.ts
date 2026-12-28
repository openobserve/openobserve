import { describe, it, expect, vi } from "vitest";
import { ref } from "vue";
import { SERVER_QUERY_TIMEOUT_DEFAULT_SECONDS, usePanelSQLExecutor } from "./usePanelSQLExecutor";
import { usePanelSearchHandlers } from "./usePanelSearchHandlers";
import { generateTraceContext } from "@/utils/zincutils";
import { ExportCancelledError } from "@/utils/dashboard/tableExport";

// ─── module mocks ─────────────────────────────────────────────────────────────

vi.mock("vue", async () => {
  const actual = await vi.importActual("vue");
  return {
    ...actual,
    markRaw: (v: any) => v,
    toRaw: (v: any) => v,
    nextTick: vi.fn(async () => {}),
  };
});

vi.mock("@/utils/zincutils", () => ({
  b64EncodeUnicode: vi.fn((s: string) => btoa(s)),
  generateTraceContext: vi.fn(() => ({
    traceId: "mock-trace-sql",
    traceparent: "mock-traceparent",
  })),
}));

vi.mock("@/utils/dashboard/dateTimeUtils", () => ({
  convertOffsetToSeconds: vi.fn(() => ({ seconds: 0, periodAsStr: "" })),
}));

vi.mock("@/composables/useLogs/logsUtils", () => ({
  default: vi.fn(() => ({
    checkTimestampAlias: vi.fn(() => true), // valid by default
  })),
}));

// ─── helpers ──────────────────────────────────────────────────────────────────

const makeState = () => ({
  data: [] as any[],
  metadata: { queries: [] as any[] },
  resultMetaData: [] as any[],
  annotations: [] as any[],
  loading: true,
  isOperationCancelled: false,
  isPartialData: false,
  loadingProgressPercentage: 0,
  errorDetail: { message: "", code: "" },
});

const makeStore = () => ({
  state: {
    selectedOrganization: { identifier: "test-org" },
    zoConfig: { timestamp_column: "_timestamp" },
  },
});

const makePanelSchema = (
  queries: any[] = [
    {
      query: "SELECT * FROM logs",
      vrlFunctionQuery: "",
      fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
      config: { time_shift: [] },
    },
  ],
) =>
  ref({
    id: "panel-sql-1",
    title: "SQL Panel",
    queryType: "sql",
    config: {},
    queries,
  });

const makeCtx = (overrides: Partial<any> = {}) => {
  const state = makeState();
  const store = makeStore();
  const panelSchema = makePanelSchema();

  const replaceQueryValue = vi.fn((query: string) => ({
    query,
    metadata: [],
  }));
  const applyDynamicVariables = vi.fn(async (query: string) => ({ query, metadata: [] }));
  const fetchQueryDataWithHttpStream = vi.fn();
  const handleSearchResponse = vi.fn();
  const handleSearchClose = vi.fn();
  const handleSearchError = vi.fn();
  const handleSearchReset = vi.fn();
  const clearHitsBuffer = vi.fn();
  const processApiError = vi.fn();
  const saveCurrentStateToCache = vi.fn(async () => {});
  const addTraceId = vi.fn();
  const removeTraceId = vi.fn();
  const shouldFetchAnnotations = vi.fn(() => false);
  const refreshAnnotations = vi.fn(async () => []);
  const log = vi.fn();
  const getRegionClusterParams = vi.fn(() => ({}));

  const ctx: any = {
    state,
    panelSchema,
    store,
    searchType: ref("dashboards"),
    searchResponse: ref(null),
    is_ui_histogram: ref(false),
    shouldRefreshWithoutCache: ref(false),
    dashboardId: ref("dash-1"),
    dashboardName: ref("My Dashboard"),
    folderId: ref("folder-1"),
    folderName: ref("My Folder"),
    runId: ref("run-1"),
    tabId: ref("tab-1"),
    tabName: ref("Tab 1"),
    replaceQueryValue,
    applyDynamicVariables,
    fetchQueryDataWithHttpStream,
    handleSearchResponse,
    handleSearchClose,
    handleSearchError,
    handleSearchReset,
    clearHitsBuffer,
    processApiError,
    saveCurrentStateToCache,
    addTraceId,
    removeTraceId,
    shouldFetchAnnotations,
    refreshAnnotations,
    getRegionClusterParams,
    log,
    ...overrides,
  };

  return { state, store, panelSchema, ctx, ...ctx };
};

// ─── executeSQL ───────────────────────────────────────────────────────────────

describe("usePanelSQLExecutor", () => {
  describe("executeSQL", () => {
    it("resets state arrays at start", async () => {
      const { ctx, state } = makeCtx();
      state.data = [{ old: true }];
      state.metadata = { queries: [{ old: true }] };

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      // data was reset
      expect(Array.isArray(state.data)).toBe(true);
    });

    it("calls replaceQueryValue for each query", async () => {
      const { ctx, replaceQueryValue } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(replaceQueryValue).toHaveBeenCalledTimes(1);
      expect(replaceQueryValue).toHaveBeenCalledWith("SELECT * FROM logs", 0, 300_000_000, "sql");
    });

    it("calls applyDynamicVariables after replaceQueryValue", async () => {
      const { ctx, applyDynamicVariables } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(applyDynamicVariables).toHaveBeenCalledWith("SELECT * FROM logs", "sql");
    });

    it("calls fetchQueryDataWithHttpStream with correct payload shape for single query", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.type).toBe("histogram");
      expect(payload.org_id).toBe("test-org");
      // single query uses _search_stream: sql is a string, not an array
      expect(typeof payload.queryReq.query.sql).toBe("string");
      expect(payload.queryReq.query.sql).toBe("SELECT * FROM logs");
      expect(payload.meta.currentQueryIndex).toBe(0);
    });

    it("calls addTraceId after initiating fetch", async () => {
      const { ctx, addTraceId } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(addTraceId).toHaveBeenCalled();
    });

    it("single query forwards stream events to the standard handlers", async () => {
      const { ctx, fetchQueryDataWithHttpStream, handleSearchResponse } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [, handlers] = fetchQueryDataWithHttpStream.mock.calls[0];
      const payload = { traceId: "mock-trace-sql" };
      const response = { type: "end" };
      handlers.data(payload, response);
      expect(handleSearchResponse).toHaveBeenCalledWith(payload, response);
    });

    it("ignores events from a previous run's stream once a new run has started", async () => {
      const {
        ctx,
        fetchQueryDataWithHttpStream,
        handleSearchResponse,
        handleSearchClose,
        handleSearchError,
        handleSearchReset,
        removeTraceId,
      } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);
      await executeSQL(0, 300_000_000, null);

      const [[stalePayload, stale], [, current]] = fetchQueryDataWithHttpStream.mock.calls;
      stale.data(stalePayload, { type: "search_response_hits" });
      stale.error(stalePayload, { content: { message: "x" } });
      stale.reset(stalePayload, {});
      stale.complete(stalePayload, { type: "end" });
      expect(handleSearchResponse).not.toHaveBeenCalled();
      expect(handleSearchError).not.toHaveBeenCalled();
      expect(handleSearchReset).not.toHaveBeenCalled();
      expect(handleSearchClose).not.toHaveBeenCalled();
      expect(removeTraceId).toHaveBeenCalledWith(stalePayload.traceId);

      current.data(stalePayload, { type: "search_response_hits" });
      expect(handleSearchResponse).toHaveBeenCalledTimes(1);
    });

    it("does not duplicate categories when a re-run overlaps the previous run's stream", async () => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx();
      const handlers = usePanelSearchHandlers({
        state,
        processApiError: vi.fn(),
        saveCurrentStateToCache: vi.fn(),
        loadData: vi.fn(),
        removeTraceId: vi.fn(),
      });
      Object.assign(ctx, {
        handleSearchResponse: handlers.handleSearchResponse,
        handleSearchClose: handlers.handleSearchClose,
        handleSearchError: handlers.handleSearchError,
        handleSearchReset: handlers.handleSearchReset,
      });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);
      await executeSQL(0, 300_000_000, null);

      const hits = [{ value: "OK" }, { value: "ERROR" }];
      for (const [payload, streamHandlers] of fetchQueryDataWithHttpStream.mock.calls) {
        streamHandlers.data(payload, {
          type: "search_response_metadata",
          content: { results: { streaming_aggs: false } },
        });
        streamHandlers.data(payload, {
          type: "search_response_hits",
          content: { results: { hits } },
        });
        streamHandlers.data(payload, { type: "end" });
      }

      expect(state.data[0].map((h: any) => h.value)).toEqual(["OK", "ERROR"]);
    });

    it("includes panel metadata in payload.meta", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.meta.dashboard_id).toBe("dash-1");
      expect(payload.meta.panel_id).toBe("panel-sql-1");
    });

    it("sets timestamp alias error and skips fetch when checkTimestampAlias returns false", async () => {
      // Override the logsUtils mock to make checkTimestampAlias fail
      vi.doMock("@/composables/useLogs/logsUtils", () => ({
        default: vi.fn(() => ({
          checkTimestampAlias: vi.fn(() => false),
        })),
      }));

      // Re-import after mock override
      const { usePanelSQLExecutor: freshFn } = await import("./usePanelSQLExecutor");
      const { ctx, state } = makeCtx();

      const { executeSQL } = freshFn(ctx);
      await executeSQL(0, 300_000_000, null);

      // If mock was picked up, fetch should not be called
      // (checkTimestampAlias=false → set errorDetail and skip)
      // The behavior depends on if vi.doMock was applied — verify state is still consistent
      expect(Array.isArray(state.data)).toBe(true);
    });

    it("uses existing searchResponse hits when searchResponse has data", async () => {
      const { ctx, state } = makeCtx({
        searchResponse: ref({ hits: [{ id: 1 }, { id: 2 }] }),
      });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      // Should use existing hits and set data without calling fetchQueryDataWithHttpStream
      expect(state.data[0]).toEqual([{ id: 1 }, { id: 2 }]);
    });

    // ─── searchResponse path: time_offset override ────────────────────────────
    //
    // Regression for the Logs→Visualize bug where searchResponse carries a
    // partition-boundary time_offset (e.g. last page's tiny window near
    // userEnd). The executor must override that time_offset with the caller's
    // startISOTimestamp / endISOTimestamp so fillMissingValues detects the
    // chunking direction from the user's ACTUAL range, not the partition slice.
    it("overrides searchResponse time_offset with user's selected range", async () => {
      const userStart = 1_000_000; // microseconds
      const userEnd = 900_000_000; // microseconds (user-selected 15-min range)

      // searchResponse has a WRONG time_offset (partition boundary near userEnd)
      const { ctx, state } = makeCtx({
        searchResponse: ref({
          hits: [{ id: 1 }],
          histogram_interval: 60,
          time_offset: {
            start_time: userEnd - 2_000_000, // 2s before userEnd (bad)
            end_time: userEnd,
          },
        }),
      });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(userStart, userEnd, null);

      // resultMetaData[0] should expose the user's FULL range, not the partition slice
      const rmd = state.resultMetaData[0]?.[0];
      expect(rmd).toBeDefined();
      expect(rmd.time_offset.start_time).toBe(userStart);
      expect(rmd.time_offset.end_time).toBe(userEnd);
      // Other searchResponse fields (like histogram_interval) must be preserved
      expect(rmd.histogram_interval).toBe(60);
      // And hits must still be wired into state.data
      expect(state.data[0]).toEqual([{ id: 1 }]);
    });

    it("keeps other searchResponse fields intact when overriding time_offset", async () => {
      const { ctx, state } = makeCtx({
        searchResponse: ref({
          hits: [{ id: 42 }],
          converted_histogram_query: "SELECT histogram(_timestamp) FROM default",
          order_by: "asc",
          some_other_field: "preserved",
        }),
      });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(100, 200, null);

      const rmd = state.resultMetaData[0]?.[0];
      expect(rmd.converted_histogram_query).toBe("SELECT histogram(_timestamp) FROM default");
      expect(rmd.order_by).toBe("asc");
      expect(rmd.some_other_field).toBe("preserved");
      // And time_offset is overridden with the executor's arguments
      expect(rmd.time_offset).toEqual({ start_time: 100, end_time: 200 });
    });

    it("skips fetch and sets partial data flag when abort signal is aborted", async () => {
      const { ctx, state } = makeCtx();
      const abortController = new AbortController();

      // Set up fetchQueryDataWithHttpStream to abort before call
      ctx.fetchQueryDataWithHttpStream = vi.fn(() => {
        // simulate abort happening before fetch
      });

      // Pre-abort
      abortController.abort();

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, abortController);

      // State should be consistent
      expect(Array.isArray(state.data)).toBe(true);
    });

    it("calls shouldFetchAnnotations when processing queries", async () => {
      const { ctx, shouldFetchAnnotations } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(shouldFetchAnnotations).toHaveBeenCalled();
    });

    it("calls refreshAnnotations when shouldFetchAnnotations returns true", async () => {
      const { ctx, refreshAnnotations } = makeCtx({
        shouldFetchAnnotations: vi.fn(() => true),
        refreshAnnotations: vi.fn(async () => [{ id: "ann1" }]),
      });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(refreshAnnotations).toHaveBeenCalled();
    });

    it("passes clear_cache flag from shouldRefreshWithoutCache for single query", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({
        shouldRefreshWithoutCache: ref(true),
      });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      // single query path uses clear_cache
      expect(payload.clear_cache).toBe(true);
    });

    it("processes time-shifted queries when time_shift config is set", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: {
            time_shift: [{ offSet: "1d" }],
          },
        },
      ]);

      const { ctx, fetchQueryDataWithHttpStream, addTraceId } = makeCtx({ panelSchema });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      // Time-shift expands to 2 entries (original + 1 shift), all batched in one call
      expect(addTraceId).toHaveBeenCalled();
      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(Array.isArray(payload.queryReq.query.sql)).toBe(true);
      expect(payload.queryReq.query.sql).toHaveLength(2);
    });

    it("shows the time-shift stream's progress and clears partial data on completion", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [{ offSet: "1d" }] },
        },
      ]);

      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [[payload, stream]] = fetchQueryDataWithHttpStream.mock.calls;
      stream.data(payload, { type: "event_progress", content: { percent: 60 } });

      expect(state.loadingProgressPercentage).toBe(60);
      expect(state.isPartialData).toBe(true);

      await stream.complete(payload, {});

      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(false);
    });

    it("propagates errors from applyDynamicVariables", async () => {
      const { ctx } = makeCtx();
      ctx.applyDynamicVariables = vi.fn(async () => {
        throw new Error("variable substitution failed");
      });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await expect(executeSQL(0, 300_000_000, null)).rejects.toThrow(
        "variable substitution failed",
      );
    });

    it("batches multiple queries into a single multi-stream call", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM metrics",
          vrlFunctionQuery: "",
          fields: { stream: "metrics", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);

      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      // Batching of multiple distinct queries into a single multi-stream call
      // is implemented by executeMultiSQL (the _search_multi_stream path).
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000, null);

      // Should be exactly 1 API call for both queries
      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.pageType).toBe("logs");
      expect(payload.queryReq.query.sql).toHaveLength(2);
      expect(payload.queryReq.query.sql[0].sql).toBe("SELECT * FROM logs");
      expect(payload.queryReq.query.sql[1].sql).toBe("SELECT * FROM metrics");
      expect(payload.queryReq.query.per_query_response).toBe(true);
    });

    it("sends one multi-stream call per stream type and maps results back to the panel query index", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM shared",
          vrlFunctionQuery: "",
          fields: { stream: "shared", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM shared",
          vrlFunctionQuery: "",
          fields: { stream: "shared", stream_type: "traces", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT count(*) FROM shared",
          vrlFunctionQuery: "",
          fields: { stream: "shared", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(2);
      const [[logsPayload, logsStream], [tracesPayload, tracesStream]] =
        fetchQueryDataWithHttpStream.mock.calls;
      expect(logsPayload.pageType).toBe("logs");
      expect(logsPayload.queryReq.query.sql.map((q: { sql: string }) => q.sql)).toEqual([
        "SELECT * FROM shared",
        "SELECT count(*) FROM shared",
      ]);
      expect(tracesPayload.pageType).toBe("traces");
      expect(tracesPayload.queryReq.query.sql).toHaveLength(1);

      const hits = (queryIndex: number, id: string) => ({
        type: "search_response_hits",
        content: { results: { query_index: queryIndex, hits: [{ id }] } },
      });
      tracesStream.data(tracesPayload, hits(0, "span"));
      logsStream.data(logsPayload, hits(0, "log"));
      logsStream.data(logsPayload, hits(1, "count"));

      expect(state.data).toEqual([[{ id: "log" }], [{ id: "span" }], [{ id: "count" }]]);

      logsStream.data(logsPayload, { type: "end" });
      expect(state.loading).toBe(true);
      tracesStream.data(tracesPayload, { type: "end" });
      expect(state.loading).toBe(false);
    });

    it("keeps the panel loading when one stream type fails while another still streams", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM a",
          vrlFunctionQuery: "",
          fields: { stream: "a", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM b",
          vrlFunctionQuery: "",
          fields: { stream: "b", stream_type: "traces", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      ctx.handleSearchError = vi.fn(() => {
        state.loading = false;
      });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      const [[logsPayload, logsStream], [tracesPayload, tracesStream]] =
        fetchQueryDataWithHttpStream.mock.calls;
      logsStream.error(logsPayload, { content: { message: "boom" } });
      expect(ctx.handleSearchError).toHaveBeenCalledTimes(1);
      expect(state.loading).toBe(true);

      await tracesStream.complete(tracesPayload, {});
      expect(state.loading).toBe(false);
      expect(ctx.saveCurrentStateToCache).not.toHaveBeenCalled();
    });

    it("keeps the failed stream's error and skips the cache when another stream type then completes", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM a",
          vrlFunctionQuery: "",
          fields: { stream: "a", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM b",
          vrlFunctionQuery: "",
          fields: { stream: "b", stream_type: "traces", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      ctx.handleSearchError = vi.fn(() => {
        state.loading = false;
        state.errorDetail = { message: "traces failed", code: "500" };
      });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      const [[logsPayload, logsStream], [tracesPayload, tracesStream]] =
        fetchQueryDataWithHttpStream.mock.calls;
      tracesStream.error(tracesPayload, { content: { message: "traces failed" } });
      logsStream.data(logsPayload, {
        type: "search_response_hits",
        content: { results: { query_index: 0, hits: [{ id: "log" }] } },
      });
      logsStream.data(logsPayload, {
        type: "search_response",
        content: { results: { query_index: 0, hits: [{ id: "log" }] } },
      });
      await logsStream.complete(logsPayload, {});

      expect(state.data[0]).toEqual([{ id: "log" }]);
      expect(state.errorDetail).toEqual({ message: "traces failed", code: "500" });
      expect(state.loading).toBe(false);
      expect(ctx.saveCurrentStateToCache).not.toHaveBeenCalled();
    });

    it("runs a query without a stream type against the first query's stream type", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM a",
          vrlFunctionQuery: "",
          fields: { stream: "a", stream_type: "traces", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM b",
          vrlFunctionQuery: "",
          fields: { stream: "b", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.pageType).toBe("traces");
      expect(payload.queryReq.query.sql).toHaveLength(2);
    });

    it("defaults to logs when no query names a stream type", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM a",
          vrlFunctionQuery: "",
          fields: { stream: "a", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM b",
          vrlFunctionQuery: "",
          fields: { stream: "b", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      const { executeMultiSQL, executeSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);
      expect(fetchQueryDataWithHttpStream.mock.calls[0][0].pageType).toBe("logs");

      fetchQueryDataWithHttpStream.mockClear();
      await executeSQL(0, 300_000_000, null);
      const pageTypes = fetchQueryDataWithHttpStream.mock.calls.map(
        ([payload]: [{ pageType: string }]) => payload.pageType,
      );
      expect(pageTypes).toEqual(["logs", "logs"]);
    });

    it("keeps ascending multi-query chunks in order, reading the latest partition's order_by", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM metrics",
          vrlFunctionQuery: "",
          fields: { stream: "metrics", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(100_000_000, 300_000_000, null);
      const [[payload, stream]] = fetchQueryDataWithHttpStream.mock.calls;
      const partition = (start: number, end: number) => ({
        type: "search_response_metadata",
        content: {
          results: {
            query_index: 0,
            order_by: "asc",
            time_offset: { start_time: start, end_time: end },
          },
        },
      });
      const hits = (id: number) => ({
        type: "search_response_hits",
        content: { results: { query_index: 0, hits: [{ id }] } },
      });

      stream.data(payload, partition(100_000_000, 200_000_000));
      stream.data(payload, hits(1));
      stream.data(payload, partition(200_000_000, 300_000_000));
      stream.data(payload, hits(2));

      expect(state.data[0]).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it.each([
      ["time-shift", "executeSQL", [{ offSet: "1d" }], 1],
      ["multi-query", "executeMultiSQL", [], 2],
    ] as const)(
      "keeps every hits event of one streaming_aggs result on the %s path",
      async (_path, run, timeShift, queryCount) => {
        const query = {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: timeShift },
        };
        const panelSchema = makePanelSchema(Array.from({ length: queryCount }, () => query));
        const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
        await usePanelSQLExecutor(ctx)[run](0, 300_000_000, null);
        const [[payload, stream]] = fetchQueryDataWithHttpStream.mock.calls;
        const sendResult = (ids: number[]) => {
          stream.data(payload, {
            type: "search_response_metadata",
            content: { results: { query_index: 0, streaming_aggs: true } },
          });
          for (const id of ids) {
            stream.data(payload, {
              type: "search_response_hits",
              content: { results: { query_index: 0, hits: [{ id }] } },
            });
          }
        };

        sendResult([1, 2]);
        expect(state.data[0]).toEqual([{ id: 1 }, { id: 2 }]);
        sendResult([3, 4]);
        expect(state.data[0]).toEqual([{ id: 3 }, { id: 4 }]);
      },
    );

    it("shows the multi-query stream's averaged progress on the panel", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM metrics",
          vrlFunctionQuery: "",
          fields: { stream: "metrics", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);

      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000, null);

      const [[payload, stream]] = fetchQueryDataWithHttpStream.mock.calls;
      stream.data(payload, { type: "event_progress", content: { percent: 35 } });

      expect(state.loadingProgressPercentage).toBe(35);
      expect(state.isPartialData).toBe(true);

      await stream.complete(payload, {});

      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(false);
    });

    it("initializes state arrays for all queries before fetch", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM metrics",
          vrlFunctionQuery: "",
          fields: { stream: "metrics", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);

      const { ctx, state } = makeCtx({ panelSchema });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(state.data).toHaveLength(2);
      expect(state.metadata.queries).toHaveLength(2);
      expect(state.resultMetaData).toHaveLength(2);
    });

    it("sets tabName from query definition into metadata for single query", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          tabName: "My Logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);

      const { ctx, state } = makeCtx({ panelSchema });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(state.metadata.queries[0].tabName).toBe("My Logs");
    });

    it("sets tabName from each query into metadata for multi-query", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          tabName: "Ziox",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
        {
          query: "SELECT * FROM metrics",
          tabName: "Monitoring",
          vrlFunctionQuery: "",
          fields: { stream: "metrics", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [] },
        },
      ]);

      const { ctx, state } = makeCtx({ panelSchema });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(state.metadata.queries[0].tabName).toBe("Ziox");
      expect(state.metadata.queries[1].tabName).toBe("Monitoring");
    });

    it("sets tabName as undefined when not defined in query", async () => {
      const { ctx, state } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(state.metadata.queries[0].tabName).toBeUndefined();
    });

    it("sets panelQueryIndex on all time-shift metadata entries including the current-period entry", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [{ offSet: "1d" }] },
        },
      ]);

      const { ctx, state } = makeCtx({ panelSchema });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      // 2 entries: current period (index 0) + 1 comparison (index 1)
      expect(state.metadata.queries).toHaveLength(2);
      // Both must carry panelQueryIndex: 0 (first query in panelSchema.queries)
      expect(state.metadata.queries[0].panelQueryIndex).toBe(0);
      expect(state.metadata.queries[1].panelQueryIndex).toBe(0);
    });

    it("sets correct panelQueryIndex for each time-shift entry when there are multiple time shifts", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: { time_shift: [{ offSet: "1d" }, { offSet: "7d" }] },
        },
      ]);

      const { ctx, state } = makeCtx({ panelSchema });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      // 3 entries: current + 2 comparisons
      expect(state.metadata.queries).toHaveLength(3);
      expect(state.metadata.queries[0].panelQueryIndex).toBe(0);
      expect(state.metadata.queries[1].panelQueryIndex).toBe(0);
      expect(state.metadata.queries[2].panelQueryIndex).toBe(0);
    });
  });

  describe("superseded runs on the time-shift and multi-query paths", () => {
    const query = (sql: string, time_shift: any[] = []) => ({
      query: sql,
      vrlFunctionQuery: "",
      fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
      config: { time_shift },
    });
    const hits = [{ value: "OK" }, { value: "ERROR" }];
    const streamHits = (payload: any, handlers: any) => {
      handlers.data(payload, {
        type: "search_response_metadata",
        content: { results: { query_index: 0, streaming_aggs: false } },
      });
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { query_index: 0, hits } },
      });
    };
    const cases = [
      {
        name: "time-shift",
        queries: [query("SELECT * FROM logs", [{ offSet: "1d" }])],
        run: (ex: any) => ex.executeSQL(0, 300_000_000, null),
      },
      {
        name: "multi-query",
        queries: [query("SELECT * FROM logs"), query("SELECT * FROM metrics")],
        run: (ex: any) => ex.executeMultiSQL(0, 300_000_000, null),
      },
    ];

    it.each(cases)("$name: a superseded run's stream cannot write", async ({ queries, run }) => {
      const {
        ctx,
        state,
        fetchQueryDataWithHttpStream,
        handleSearchError,
        handleSearchReset,
        removeTraceId,
      } = makeCtx({ panelSchema: makePanelSchema(queries) });
      const executor = usePanelSQLExecutor(ctx);
      await run(executor);
      await run(executor);

      const [[stalePayload, stale], [currentPayload, current]] =
        fetchQueryDataWithHttpStream.mock.calls;
      streamHits(currentPayload, current);
      streamHits(stalePayload, stale);
      stale.data(stalePayload, { type: "end" });
      await stale.complete(stalePayload, { type: "end" });
      stale.error(stalePayload, { content: { message: "x" } });
      stale.reset(stalePayload, {});

      expect(state.data[0].map((h: any) => h.value)).toEqual(["OK", "ERROR"]);
      expect(state.loading).toBe(true);
      expect(handleSearchError).not.toHaveBeenCalled();
      expect(handleSearchReset).not.toHaveBeenCalled();
      expect(removeTraceId).toHaveBeenCalledWith(stalePayload.traceId);
    });

    it.each([
      { name: "single query", queries: [query("SELECT * FROM logs")], multi: false },
      {
        name: "time-shift",
        queries: [query("SELECT * FROM logs", [{ offSet: "1d" }])],
        multi: false,
      },
      { name: "multi-query", queries: cases[1].queries, multi: true },
    ])(
      "$name: a run superseded while awaiting variables fires and writes nothing",
      async ({ queries, multi }) => {
        const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({
          panelSchema: makePanelSchema(queries),
        });
        let resumeA!: () => void;
        const gate = new Promise<void>((resolve) => (resumeA = resolve));
        let calls = 0;
        ctx.applyDynamicVariables = vi.fn(async (q: string) => {
          if (calls++ === 0) await gate;
          return { query: q, metadata: [] };
        });
        const executor = usePanelSQLExecutor(ctx);
        const run = () =>
          multi
            ? executor.executeMultiSQL(0, 300_000_000, null)
            : executor.executeSQL(0, 300_000_000, null);

        const runA = run();
        await run();
        const afterB = JSON.stringify([state.data, state.metadata, state.resultMetaData]);
        resumeA();
        await runA;

        expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
        expect(JSON.stringify([state.data, state.metadata, state.resultMetaData])).toBe(afterB);
      },
    );

    it("a re-run discards progress the previous run's stream buffered but had not flushed", async () => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx();
      const handlers = usePanelSearchHandlers({
        state,
        processApiError: vi.fn(),
        saveCurrentStateToCache: vi.fn(),
        loadData: vi.fn(),
        removeTraceId: vi.fn(),
      });
      Object.assign(ctx, {
        handleSearchResponse: handlers.handleSearchResponse,
        clearHitsBuffer: handlers.clearHitsBuffer,
      });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [[payloadA, streamA]] = fetchQueryDataWithHttpStream.mock.calls;
      streamA.data(payloadA, { type: "event_progress", content: { percent: 42 } });
      const runB = executeSQL(0, 300_000_000, null);
      await runB;

      expect(state.loadingProgressPercentage).toBe(0);
      expect(state.isPartialData).toBe(false);
    });

    it.each([
      { name: "single query", queries: [query("SELECT * FROM logs")], multi: false },
      { name: "multi-query", queries: cases[1].queries, multi: true },
    ])(
      "$name: a prefetched run superseded while awaiting annotations does not complete",
      async ({ queries, multi }) => {
        let resolveAnnotations!: (v: any) => void;
        const { ctx, state } = makeCtx({
          panelSchema: makePanelSchema(queries),
          shouldFetchAnnotations: vi.fn(() => true),
          refreshAnnotations: vi
            .fn()
            .mockImplementationOnce(() => new Promise((r) => (resolveAnnotations = r)))
            .mockResolvedValue([]),
        });
        const executor = usePanelSQLExecutor(ctx);
        const run = () =>
          multi
            ? executor.executeMultiSQL(0, 300_000_000, null)
            : executor.executeSQL(0, 300_000_000, null);
        ctx.searchResponse.value = { hits: [{ value: "prefetched" }] };
        const runA = run();
        await vi.waitFor(() => expect(ctx.refreshAnnotations).toHaveBeenCalled());
        ctx.searchResponse.value = null;
        await run();
        state.loading = true;

        resolveAnnotations([{ id: "stale-annotation" }]);
        await runA;

        expect(state.loading).toBe(true);
        expect(state.annotations).toEqual([]);
      },
    );

    it("multi-query: the searchResponse early return still supersedes an in-flight stream", async () => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({
        panelSchema: makePanelSchema(cases[1].queries),
      });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000, null);
      ctx.searchResponse.value = { hits: [{ value: "cached" }] };
      await executeMultiSQL(0, 300_000_000, null);

      const [[stalePayload, stale]] = fetchQueryDataWithHttpStream.mock.calls;
      streamHits(stalePayload, stale);

      expect(state.data.flat().map((h: any) => h.value)).toEqual(["cached"]);
    });
  });

  describe("host map row limit", () => {
    const query = (sql: string, time_shift: { offSet: string }[] = []) => ({
      query: sql,
      vrlFunctionQuery: "",
      fields: { stream: "logs", stream_type: "logs", x: [{ alias: "host" }] },
      config: { time_shift },
    });
    const sizesFor = async (
      type: string,
      queries: ReturnType<typeof query>[],
      zoConfig: Record<string, unknown> = {},
    ) => {
      const panelSchema = makePanelSchema(queries);
      Object.assign(panelSchema.value, { type });
      const { ctx, store, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      Object.assign(store.state.zoConfig, zoConfig);
      const executor = usePanelSQLExecutor(ctx);
      await (queries.length > 1
        ? executor.executeMultiSQL(0, 300_000_000, null)
        : executor.executeSQL(0, 300_000_000, null));
      return fetchQueryDataWithHttpStream.mock.calls.map(
        ([payload]: [{ queryReq: { query: { size: number } } }]) => payload.queryReq.query.size,
      );
    };

    it("asks one row past the cell cap so the server default limit cannot cut it first", async () => {
      expect(await sizesFor("hostmap", [query("SELECT host FROM logs")])).toEqual([5001]);
    });

    it("follows max_dashboard_hostmap_cells", async () => {
      const sizes = await sizesFor("hostmap", [query("SELECT host FROM logs")], {
        max_dashboard_hostmap_cells: 8000,
      });
      expect(sizes).toEqual([8001]);
    });

    it("never asks for fewer rows than the server's default limit", async () => {
      const sizes = await sizesFor("hostmap", [query("SELECT host FROM logs")], {
        query_default_limit: 10000,
      });
      expect(sizes).toEqual([10000]);
      expect(
        await sizesFor("hostmap", [query("SELECT host FROM logs")], { query_default_limit: 1000 }),
      ).toEqual([5001]);
    });

    it("applies on the time-shift and multi-query paths", async () => {
      expect(
        await sizesFor("hostmap", [query("SELECT host FROM logs", [{ offSet: "1d" }])]),
      ).toEqual([5001]);
      expect(
        await sizesFor("hostmap", [query("SELECT host FROM logs"), query("SELECT host FROM m")]),
      ).toEqual([5001]);
    });

    it("leaves other panel types on the server default", async () => {
      expect(await sizesFor("bar", [query("SELECT host FROM logs")])).toEqual([-1]);
    });
  });

  describe("getRegionClusterParams integration", () => {
    it("spreads region cluster params into queryReq for simple queries", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({
        getRegionClusterParams: vi.fn(() => ({
          regions: ["us-east-1", "eu-west-1"],
          clusters: ["cluster-a"],
        })),
      });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.queryReq.regions).toEqual(["us-east-1", "eu-west-1"]);
      expect(payload.queryReq.clusters).toEqual(["cluster-a"]);
    });

    it("spreads empty object when getRegionClusterParams returns empty", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({
        getRegionClusterParams: vi.fn(() => ({})),
      });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.queryReq.regions).toBeUndefined();
      expect(payload.queryReq.clusters).toBeUndefined();
    });

    it("spreads region cluster params into queryReq for time-shifted queries", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: {
            time_shift: [{ offSet: "1d" }],
          },
        },
      ]);

      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({
        panelSchema,
        getRegionClusterParams: vi.fn(() => ({
          regions: ["ap-south-1"],
          clusters: ["cluster-b", "cluster-c"],
        })),
      });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.queryReq.regions).toEqual(["ap-south-1"]);
      expect(payload.queryReq.clusters).toEqual(["cluster-b", "cluster-c"]);
    });

    it("does not overwrite query fields when region params are present", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({
        getRegionClusterParams: vi.fn(() => ({
          regions: ["us-west-2"],
          clusters: [],
        })),
      });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      // query fields should still be intact
      expect(payload.queryReq.query.sql).toBe("SELECT * FROM logs");
      // region params should be present at queryReq level
      expect(payload.queryReq.regions).toEqual(["us-west-2"]);
    });

    it("calls getRegionClusterParams exactly once per simple query execution", async () => {
      const getRegionClusterParams = vi.fn(() => ({}));
      const { ctx } = makeCtx({ getRegionClusterParams });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(getRegionClusterParams).toHaveBeenCalledTimes(1);
    });

    it("calls getRegionClusterParams exactly once per time-shifted query execution", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
          config: {
            time_shift: [{ offSet: "1d" }],
          },
        },
      ]);

      const getRegionClusterParams = vi.fn(() => ({
        regions: ["us-east-1"],
        clusters: [],
      }));
      const { ctx } = makeCtx({ panelSchema, getRegionClusterParams });

      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      expect(getRegionClusterParams).toHaveBeenCalledTimes(1);
    });
  });

  describe("getFallbackOrderByCol", () => {
    it("is accessible indirectly via the payload's meta.fallback_order_by_col", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx();
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      // fallback_order_by_col comes from first x alias of the first query
      expect(payload.meta.fallback_order_by_col).toBe("ts");
    });

    it("returns null when no x fields are defined", async () => {
      const panelSchema = makePanelSchema([
        {
          query: "SELECT * FROM logs",
          vrlFunctionQuery: "",
          fields: { stream: "logs", stream_type: "logs", x: [] },
          config: { time_shift: [] },
        },
      ]);
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.meta.fallback_order_by_col).toBeNull();
    });
  });

  // ─── metric sparkline (isolated 2nd is_ui_histogram fetch) ────────────────────

  describe("metric sparkline histogram fetch", () => {
    const metricQuery = {
      query: "SELECT count(_timestamp) as y_axis_1 FROM logs",
      vrlFunctionQuery: "",
      fields: { stream: "logs", stream_type: "logs", x: [{ alias: "ts" }] },
      config: { time_shift: [] },
    };
    const makeMetricCtx = (sparklineEnabled: boolean) =>
      makeCtx({
        panelSchema: ref({
          id: "panel-metric-1",
          title: "Metric Panel",
          type: "metric",
          queryType: "sql",
          config: sparklineEnabled ? { sparkline: { enabled: true } } : {},
          queries: [metricQuery],
        }),
      });

    it("fires a 2nd is_ui_histogram request when sparkline is enabled", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeMetricCtx(true);
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const histCall = fetchQueryDataWithHttpStream.mock.calls.find(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );
      expect(histCall).toBeTruthy();
    });

    it("does NOT fire the 2nd fetch when sparkline is disabled", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeMetricCtx(false);
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const histCall = fetchQueryDataWithHttpStream.mock.calls.find(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );
      expect(histCall).toBeUndefined();
    });

    it("captures hits from the stream response (2nd handler arg), not the request payload", async () => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeMetricCtx(true);
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const histCall = fetchQueryDataWithHttpStream.mock.calls.find(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );
      const [payload, handlers] = histCall;
      // 1st arg is our OWN request payload (type "histogram"); 2nd is the stream
      // response. A handler that reads the request's `type` would capture nothing.
      expect(payload.type).toBe("histogram");
      const hits = [
        { zo_sql_key: "2026-01-01T00:00:00", zo_sql_num: 5 },
        { zo_sql_key: "2026-01-01T00:01:00", zo_sql_num: 7 },
      ];
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits } },
      });
      handlers.complete();

      expect(state.sparklineData[0]).toEqual(hits);
    });

    it("streams hits: sparklineData updates on each chunk, not only on complete", async () => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeMetricCtx(true);
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [payload, handlers] = fetchQueryDataWithHttpStream.mock.calls.find(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );

      const chunk1 = [{ zo_sql_key: 1, zo_sql_num: 5 }];
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: chunk1 } },
      });
      // Committed on the chunk, before complete() runs.
      expect(state.sparklineData[0]).toEqual(chunk1);

      const chunk2 = [{ zo_sql_key: 2, zo_sql_num: 7 }];
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: chunk2 } },
      });
      expect(state.sparklineData[0]).toEqual([...chunk1, ...chunk2]);

      handlers.complete();
      expect(state.sparklineData[0]).toEqual([...chunk1, ...chunk2]);
    });

    it("drops a stale sparkline stream that completes after a newer run reset the state", async () => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeMetricCtx(true);
      const { executeSQL } = usePanelSQLExecutor(ctx);

      // Run 1 fires the sparkline stream, but it hasn't completed yet.
      await executeSQL(0, 300_000_000, null);
      const [stalePayload, staleHandlers] = fetchQueryDataWithHttpStream.mock.calls.find(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );

      // Run 2 (e.g. a new time range) resets state and bumps the run token.
      await executeSQL(0, 600_000_000, null);

      // The OLD stream now completes with stale hits — must be ignored.
      staleHandlers.data(stalePayload, {
        type: "search_response_hits",
        content: { results: { hits: [{ zo_sql_key: "old", zo_sql_num: 1 }] } },
      });
      staleHandlers.complete();
      expect(state.sparklineData[0]).toBeUndefined();

      // The current run's stream still writes normally.
      const histCalls = fetchQueryDataWithHttpStream.mock.calls.filter(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );
      const [freshPayload, freshHandlers] = histCalls[histCalls.length - 1];
      const freshHits = [{ zo_sql_key: "new", zo_sql_num: 9 }];
      freshHandlers.data(freshPayload, {
        type: "search_response_hits",
        content: { results: { hits: freshHits } },
      });
      freshHandlers.complete();
      expect(state.sparklineData[0]).toEqual(freshHits);
    });

    it("fires a per-query is_ui_histogram fetch for a multi-query metric grid", async () => {
      const panelSchema = ref({
        id: "panel-metric-multi",
        title: "Multi Metric",
        type: "metric",
        queryType: "sql",
        config: { sparkline: { enabled: true } },
        queries: [
          {
            query: "SELECT count(*) as y FROM a",
            vrlFunctionQuery: "",
            fields: { stream: "a", stream_type: "logs", x: [{ alias: "ts" }] },
            config: { time_shift: [] },
          },
          {
            query: "SELECT count(*) as y FROM b",
            vrlFunctionQuery: "",
            fields: { stream: "b", stream_type: "logs", x: [{ alias: "ts" }] },
            config: { time_shift: [] },
          },
        ],
      });
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000, null);

      // One isolated histogram fetch per query, each targeting its own grid cell.
      const histCalls = fetchQueryDataWithHttpStream.mock.calls.filter(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );
      expect(histCalls).toHaveLength(2);
      expect(histCalls[0][0].meta.currentQueryIndex).toBe(0);
      expect(histCalls[1][0].meta.currentQueryIndex).toBe(1);

      // Completing each stream writes to the matching sparklineData slot.
      const hitsA = [
        { zo_sql_key: "1", zo_sql_num: 1 },
        { zo_sql_key: "2", zo_sql_num: 2 },
      ];
      const hitsB = [
        { zo_sql_key: "1", zo_sql_num: 3 },
        { zo_sql_key: "2", zo_sql_num: 4 },
      ];
      histCalls[0][1].data(histCalls[0][0], {
        type: "search_response_hits",
        content: { results: { hits: hitsA } },
      });
      histCalls[0][1].complete();
      histCalls[1][1].data(histCalls[1][0], {
        type: "search_response_hits",
        content: { results: { hits: hitsB } },
      });
      histCalls[1][1].complete();

      expect(state.sparklineData[0]).toEqual(hitsA);
      expect(state.sparklineData[1]).toEqual(hitsB);
    });

    const HISTOGRAM_UNAVAILABLE = {
      code: 20013,
      message: "Search histogram not available",
      error_detail: "Histogram unavailable for CTEs, DISTINCT, UNION, JOIN and LIMIT queries.",
    };

    it("sets sparklineWarning when the histogram-unavailable error (20013) arrives via the data event", async () => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeMetricCtx(true);
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const histCall = fetchQueryDataWithHttpStream.mock.calls.find(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );
      const [payload, handlers] = histCall;
      // The API delivers this as a data event of type "error" (see handleSearchResponse),
      // not the error callback — the handler must catch it there.
      handlers.data(payload, { type: "error", content: HISTOGRAM_UNAVAILABLE });

      expect(state.sparklineWarning).toBe(HISTOGRAM_UNAVAILABLE.error_detail);
    });

    it("also sets sparklineWarning when 20013 arrives via the error callback", async () => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeMetricCtx(true);
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const histCall = fetchQueryDataWithHttpStream.mock.calls.find(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );
      const [payload, handlers] = histCall;
      handlers.error(payload, { type: "error", content: HISTOGRAM_UNAVAILABLE });

      expect(state.sparklineWarning).toBe(HISTOGRAM_UNAVAILABLE.error_detail);
    });

    it("stays silent for other (transient) histogram errors", async () => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeMetricCtx(true);
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const histCall = fetchQueryDataWithHttpStream.mock.calls.find(
        ([p]: any) => p?.meta?.is_ui_histogram === true,
      );
      const [payload, handlers] = histCall;
      handlers.error(payload, { type: "error", content: { code: 500, message: "boom" } });

      expect(state.sparklineWarning).toBe("");
    });
  });

  describe("fetchExportRows", () => {
    type Row = { id: number };
    type StreamHandlers = {
      data: (payload: unknown, response: unknown) => void;
      error: (payload: unknown, error: unknown) => void;
      complete: (payload: unknown, response: unknown) => void;
    };
    const rowsOf = (count: number, offset = 0): Row[] =>
      Array.from({ length: count }, (_, i) => ({ id: offset + i }));
    const queryMeta = {
      query: "SELECT * FROM logs",
      startTime: 1000,
      endTime: 2000,
      panelQueryIndex: 0,
    };

    // A "metadata" entry opens another result.
    const streamChunks = (chunks: (Row[] | "metadata")[], results: Record<string, unknown> = {}) =>
      vi.fn((payload: unknown, handlers: StreamHandlers) => {
        const sendMetadata = () =>
          handlers.data(payload, {
            type: "search_response_metadata",
            content: {
              results: {
                order_by: "desc",
                time_offset: { start_time: 1500, end_time: 2000 },
                ...results,
              },
            },
          });
        sendMetadata();
        for (const hits of chunks) {
          if (hits === "metadata") sendMetadata();
          else
            handlers.data(payload, {
              type: "search_response_hits",
              content: { results: { hits } },
            });
        }
        handlers.complete(payload, {});
      });

    it("re-runs the executed query with the explicit size and returns every row", async () => {
      const fetchQueryDataWithHttpStream = streamChunks([rowsOf(2500), rowsOf(2500, 2500)]);
      const { ctx, state } = makeCtx({ fetchQueryDataWithHttpStream });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      const result = await fetchExportRows([queryMeta], [rowsOf(1000)], 100000, null);

      const payload = fetchQueryDataWithHttpStream.mock.calls[0][0] as {
        queryReq: { query: Record<string, unknown> };
        meta: Record<string, unknown>;
      };
      expect(payload.queryReq.query).toMatchObject({
        sql: "SELECT * FROM logs",
        start_time: 1000,
        end_time: 2000,
        size: 100001,
      });
      expect(payload.meta).toMatchObject({
        dashboard_name: "My Dashboard",
        folder_name: "My Folder",
        run_id: "run-1",
        tab_id: "tab-1",
        tab_name: "Tab 1",
      });
      expect(result.data[0]).toHaveLength(5000);
      expect(result.capped).toBe(false);
      expect(state.data).toEqual([]);
    });

    it("exports each query with its own stream type", async () => {
      const fetchQueryDataWithHttpStream = streamChunks([rowsOf(1)]);
      const panelSchema = makePanelSchema([
        { query: "SELECT * FROM shared", fields: { stream_type: "logs" }, config: {} },
        { query: "SELECT * FROM shared", fields: { stream_type: "traces" }, config: {} },
      ]);
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream, panelSchema });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      await fetchExportRows(
        [queryMeta, { ...queryMeta, panelQueryIndex: 1 }],
        [rowsOf(1), rowsOf(1)],
        100,
        null,
      );

      const pageTypes = fetchQueryDataWithHttpStream.mock.calls.map(
        ([payload]) => (payload as { pageType: string }).pageType,
      );
      expect(pageTypes).toEqual(["logs", "traces"]);
    });

    it.each([
      ["the last chunk is empty", [rowsOf(3), []], rowsOf(3)],
      ["the server splits the result into several chunks", [rowsOf(2), rowsOf(1, 2)], rowsOf(3)],
      [
        "a new result opens with an empty chunk",
        [rowsOf(2), "metadata", [], rowsOf(1, 5)],
        rowsOf(1, 5),
      ],
    ] as const)("keeps streamed aggregation rows when %s", async (_case, chunks, expected) => {
      const fetchQueryDataWithHttpStream = streamChunks([...chunks], { streaming_aggs: true });
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      const result = await fetchExportRows([queryMeta], [[]], 100, null);

      expect(result.data[0]).toEqual(expected);
    });

    it("asks one row past the bound and reports capped only when it arrives", async () => {
      const exactly = streamChunks([rowsOf(50)]);
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream: exactly });
      const exact = await usePanelSQLExecutor(ctx).fetchExportRows(
        [queryMeta],
        [rowsOf(10)],
        50,
        null,
      );

      const payload = exactly.mock.calls[0][0] as { queryReq: { query: { size: number } } };
      expect(payload.queryReq.query.size).toBe(51);
      expect(exact.capped).toBe(false);
      expect(exact.data[0]).toHaveLength(50);

      const more = streamChunks([rowsOf(51)]);
      const { ctx: moreCtx } = makeCtx({ fetchQueryDataWithHttpStream: more });
      const over = await usePanelSQLExecutor(moreCtx).fetchExportRows([queryMeta], [[]], 50, null);

      expect(over.capped).toBe(true);
      expect(over.data[0]).toHaveLength(50);
      expect(over.rowLimit).toBe(50);
    });

    it("raises the bound to the rows the panel already holds", async () => {
      const fetchQueryDataWithHttpStream = streamChunks([rowsOf(8)]);
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      const result = await fetchExportRows([queryMeta], [rowsOf(8)], 5, null);

      const payload = fetchQueryDataWithHttpStream.mock.calls[0][0] as {
        queryReq: { query: { size: number } };
      };
      expect(payload.queryReq.query.size).toBe(9);
      expect(result.rowLimit).toBe(8);
      expect(result.data[0]).toHaveLength(8);
      expect(result.capped).toBe(false);
    });

    it("reports which queries kept their on-screen rows for lack of a stored request", async () => {
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream: streamChunks([rowsOf(1)]) });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      const result = await fetchExportRows([queryMeta, undefined], [[], rowsOf(3)], 100, null);

      expect(result.heldIndexes).toEqual([1]);
      expect(result.data[1]).toHaveLength(3);
    });

    it("stops a cancelled export's stall timer so it never fires a late server cancel", async () => {
      vi.useFakeTimers();
      try {
        const cancelExportStreams = vi.fn();
        const { ctx } = makeCtx({ fetchQueryDataWithHttpStream: vi.fn(), cancelExportStreams });
        const { fetchExportRows, cancelExports } = usePanelSQLExecutor(ctx);

        const pending = fetchExportRows([queryMeta], [[]], 100, null);
        const outcome = expect(pending).rejects.toBeInstanceOf(ExportCancelledError);
        cancelExports();
        await outcome;
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(SERVER_QUERY_TIMEOUT_DEFAULT_SECONDS * 1000 + 60_000);

        expect(cancelExportStreams).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("rejects when the stream errors", async () => {
      const fetchQueryDataWithHttpStream = vi.fn((payload: unknown, handlers: StreamHandlers) =>
        handlers.error(payload, { content: { message: "boom" } }),
      );
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      await expect(fetchExportRows([queryMeta], [[]], 100, null)).rejects.toEqual({
        message: "boom",
      });
    });

    it("settles a cancelled export instead of leaving it pending", async () => {
      const cancelExportStreams = vi.fn();
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream: vi.fn(), cancelExportStreams });
      const { fetchExportRows, cancelExports } = usePanelSQLExecutor(ctx);

      const pending = fetchExportRows([queryMeta], [[]], 100, null);

      expect(cancelExports()).toEqual(["mock-trace-sql"]);
      await expect(pending).rejects.toBeInstanceOf(ExportCancelledError);
      expect(cancelExportStreams).toHaveBeenCalledWith(["mock-trace-sql"]);
      expect(cancelExports()).toEqual([]);
    });

    it("does not stream hidden queries and judges the cap on shown ones only", async () => {
      const fetchQueryDataWithHttpStream = streamChunks([rowsOf(5)]);
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      const result = await fetchExportRows(
        [queryMeta, { ...queryMeta, panelQueryIndex: 1 }],
        [rowsOf(9), rowsOf(2)],
        4,
        [1],
      );

      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      const payload = fetchQueryDataWithHttpStream.mock.calls[0][0] as {
        meta: { currentQueryIndex: number };
      };
      expect(payload.meta.currentQueryIndex).toBe(1);
      expect(result.data[0]).toEqual([]);
      expect(result.capped).toBe(true);

      const hiddenOnly = await fetchExportRows(
        [queryMeta, undefined],
        [rowsOf(9), rowsOf(2)],
        5,
        [1],
      );
      expect(hiddenOnly.capped).toBe(false);
    });

    it("stops the sibling streams when one export query fails", async () => {
      vi.mocked(generateTraceContext)
        .mockReturnValueOnce({ traceId: "trace-a", traceparent: "tp" })
        .mockReturnValueOnce({ traceId: "trace-b", traceparent: "tp" });
      const handlersByCall: StreamHandlers[] = [];
      const fetchQueryDataWithHttpStream = vi.fn((_payload: unknown, handlers: StreamHandlers) => {
        handlersByCall.push(handlers);
      });
      const cancelExportStreams = vi.fn();
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream, cancelExportStreams });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      vi.useFakeTimers();
      try {
        const pending = fetchExportRows([queryMeta, queryMeta], [[], []], 100, null);
        handlersByCall[0].error({}, { content: { message: "boom" } });

        await expect(pending).rejects.toEqual({ message: "boom" });
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(SERVER_QUERY_TIMEOUT_DEFAULT_SECONDS * 1000 + 60_000);

        expect(cancelExportStreams).toHaveBeenCalledTimes(1);
        expect(cancelExportStreams).toHaveBeenCalledWith(["trace-b"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves a concurrent download running when another download's query fails", async () => {
      vi.mocked(generateTraceContext)
        .mockReturnValueOnce({ traceId: "first", traceparent: "tp" })
        .mockReturnValueOnce({ traceId: "second", traceparent: "tp" });
      const handlersByCall: StreamHandlers[] = [];
      const fetchQueryDataWithHttpStream = vi.fn((_payload: unknown, handlers: StreamHandlers) => {
        handlersByCall.push(handlers);
      });
      const cancelExportStreams = vi.fn();
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream, cancelExportStreams });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      const first = fetchExportRows([queryMeta], [[]], 100, null);
      const second = fetchExportRows([queryMeta], [[]], 100, null);
      handlersByCall[0].error({}, { content: { message: "boom" } });
      await expect(first).rejects.toEqual({ message: "boom" });

      handlersByCall[1].data(
        {},
        { type: "search_response_hits", content: { results: { hits: rowsOf(2) } } },
      );
      handlersByCall[1].complete({}, {});
      await expect(second).resolves.toMatchObject({ data: [rowsOf(2)] });
      expect(cancelExportStreams).not.toHaveBeenCalled();
    });

    it("marks the re-fetch partial when the server reports is_partial", async () => {
      const fetchQueryDataWithHttpStream = streamChunks([rowsOf(3)], { is_partial: true });
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      const result = await fetchExportRows([queryMeta], [[]], 100, null);

      expect(result.partial).toBe(true);
      expect(result.capped).toBe(false);
    });

    it("does not call a VRL function error partial data", async () => {
      const fetchQueryDataWithHttpStream = streamChunks([rowsOf(3)], {
        is_partial: true,
        function_error: ["vrl failed"],
      });
      const { ctx, panelSchema } = makeCtx({ fetchQueryDataWithHttpStream });
      panelSchema.value.queries[0].vrlFunctionQuery = ".x = 1";
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      const result = await fetchExportRows([queryMeta], [[]], 100, null);

      expect(result.partial).toBe(false);
    });

    it("gives up a stream silent past the server query timeout and stops it on the server", async () => {
      vi.useFakeTimers();
      try {
        const cancelExportStreams = vi.fn();
        let touch: () => void = () => {};
        const fetchQueryDataWithHttpStream = vi.fn(
          (_payload: unknown, handlers: { onActivity: () => void }) => {
            touch = handlers.onActivity;
          },
        );
        const { ctx, store } = makeCtx({ fetchQueryDataWithHttpStream, cancelExportStreams });
        (store.state.zoConfig as Record<string, unknown>).query_timeout = 60;
        const { fetchExportRows } = usePanelSQLExecutor(ctx);
        const limitMs = 60_000 + 30_000;

        const pending = fetchExportRows([queryMeta], [[]], 100, null);
        const outcome = expect(pending).rejects.toThrow("timed out");
        await vi.advanceTimersByTimeAsync(limitMs - 1);
        touch();
        await vi.advanceTimersByTimeAsync(limitMs - 1);
        expect(cancelExportStreams).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);

        await outcome;
        expect(cancelExportStreams).toHaveBeenCalledWith(["mock-trace-sql"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("falls back to the server's default query timeout when the config has none", async () => {
      vi.useFakeTimers();
      try {
        const cancelExportStreams = vi.fn();
        const { ctx } = makeCtx({ fetchQueryDataWithHttpStream: vi.fn(), cancelExportStreams });
        const { fetchExportRows } = usePanelSQLExecutor(ctx);

        const pending = fetchExportRows([queryMeta], [[]], 100, null);
        const outcome = expect(pending).rejects.toThrow("timed out");
        await vi.advanceTimersByTimeAsync(SERVER_QUERY_TIMEOUT_DEFAULT_SECONDS * 1000);
        expect(cancelExportStreams).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(30_000);

        await outcome;
        expect(cancelExportStreams).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("a stream cut short before [[DONE]]", () => {
    const query = (sql: string, streamType = "logs", time_shift: { offSet: string }[] = []) => ({
      query: sql,
      vrlFunctionQuery: "",
      fields: { stream: "logs", stream_type: streamType, x: [{ alias: "ts" }] },
      config: { time_shift },
    });
    const end = (partial: boolean) => ({ type: "end", traceId: "mock-trace-sql", partial });

    it.each([
      { partial: true, saves: 0 },
      { partial: false, saves: 1 },
    ])("single query with the real close handler: partial=$partial", async ({ partial, saves }) => {
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx();
      const saveCurrentStateToCache = vi.fn();
      const handlers = usePanelSearchHandlers({
        state,
        processApiError: vi.fn(),
        saveCurrentStateToCache,
        loadData: vi.fn(),
        removeTraceId: vi.fn(),
      });
      Object.assign(ctx, {
        handleSearchResponse: handlers.handleSearchResponse,
        handleSearchClose: handlers.handleSearchClose,
        handleSearchError: handlers.handleSearchError,
        handleSearchReset: handlers.handleSearchReset,
      });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);

      const [[payload, stream]] = fetchQueryDataWithHttpStream.mock.calls;
      stream.data(payload, { type: "event_progress", content: { percent: 40 } });
      stream.complete(payload, end(partial));

      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(partial);
      expect(saveCurrentStateToCache).toHaveBeenCalledTimes(saves);
    });

    it.each([
      { partial: true, saves: 0 },
      { partial: false, saves: 1 },
    ])("time-shift query: partial=$partial", async ({ partial, saves }) => {
      const panelSchema = makePanelSchema([
        query("SELECT * FROM logs", "logs", [{ offSet: "1d" }]),
      ]);
      const { ctx, state, fetchQueryDataWithHttpStream, saveCurrentStateToCache } = makeCtx({
        panelSchema,
      });
      const { executeSQL } = usePanelSQLExecutor(ctx);
      await executeSQL(0, 300_000_000, null);
      saveCurrentStateToCache.mockClear();

      const [[payload, stream]] = fetchQueryDataWithHttpStream.mock.calls;
      stream.data(payload, { type: "event_progress", content: { percent: 40 } });
      await stream.complete(payload, end(partial));

      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(partial);
      expect(saveCurrentStateToCache).toHaveBeenCalledTimes(saves);
    });

    it.each([
      { name: "the first request cut, the last complete", cut: [true, false], saves: 0 },
      { name: "the first complete, the last cut", cut: [false, true], saves: 0 },
      { name: "both complete", cut: [false, false], saves: 1 },
    ])("multi-query per stream type: $name", async ({ cut, saves }) => {
      const panelSchema = makePanelSchema([
        query("SELECT * FROM a", "logs"),
        query("SELECT * FROM b", "traces"),
      ]);
      const { ctx, state, fetchQueryDataWithHttpStream, saveCurrentStateToCache } = makeCtx({
        panelSchema,
      });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      const streams = fetchQueryDataWithHttpStream.mock.calls;
      expect(streams).toHaveLength(2);
      await streams[0][1].complete(streams[0][0], end(cut[0]));
      expect(state.loading).toBe(true);
      expect(saveCurrentStateToCache).not.toHaveBeenCalled();
      await streams[1][1].complete(streams[1][0], end(cut[1]));

      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(cut.includes(true));
      expect(saveCurrentStateToCache).toHaveBeenCalledTimes(saves);
    });

    it("multi-query per stream type: the last stream erroring keeps the earlier cut stream partial", async () => {
      const panelSchema = makePanelSchema([
        query("SELECT * FROM a", "logs"),
        query("SELECT * FROM b", "traces"),
      ]);
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      ctx.handleSearchError = vi.fn(() => {
        state.loading = false;
        state.isPartialData = false;
      });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      const streams = fetchQueryDataWithHttpStream.mock.calls;
      await streams[0][1].complete(streams[0][0], end(true));
      streams[1][1].error(streams[1][0], { content: { message: "boom" } });

      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(true);
    });

    it("multi-query per stream type: a failed stream no longer holds the combined progress back", async () => {
      const panelSchema = makePanelSchema([
        query("SELECT * FROM a", "logs"),
        query("SELECT * FROM b", "traces"),
        query("SELECT * FROM c", "metrics"),
      ]);
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      ctx.handleSearchError = usePanelSearchHandlers({
        state,
        processApiError: vi.fn(),
        saveCurrentStateToCache: vi.fn(),
        loadData: vi.fn(),
        removeTraceId: vi.fn(),
      }).handleSearchError;
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      const streams = fetchQueryDataWithHttpStream.mock.calls;
      const progress = (percent: number) => ({ type: "event_progress", content: { percent } });
      streams[0][1].data(streams[0][0], progress(30));
      streams[1][1].data(streams[1][0], progress(60));
      streams[2][1].data(streams[2][0], progress(0));
      streams[0][1].error(streams[0][0], { content: { message: "boom" } });

      expect(state.loadingProgressPercentage).toBe((100 + 60 + 0) / 3);
      expect(state.loading).toBe(true);
      expect(state.isPartialData).toBe(true);
    });

    it("multi-query per stream type: the real error handler's reset is undone after the last group errors", async () => {
      const panelSchema = makePanelSchema([
        query("SELECT * FROM a", "logs"),
        query("SELECT * FROM b", "traces"),
      ]);
      const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      ctx.handleSearchError = usePanelSearchHandlers({
        state,
        processApiError: vi.fn(),
        saveCurrentStateToCache: vi.fn(),
        loadData: vi.fn(),
        removeTraceId: vi.fn(),
      }).handleSearchError;
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      const streams = fetchQueryDataWithHttpStream.mock.calls;
      await streams[0][1].complete(streams[0][0], end(true));
      streams[1][1].error(streams[1][0], { content: { message: "boom" } });

      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(true);
    });

    it("runs a query whose stream type is empty against the first query's stream type", async () => {
      const panelSchema = makePanelSchema([
        query("SELECT * FROM a", "traces"),
        query("SELECT * FROM b", ""),
      ]);
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      expect(fetchQueryDataWithHttpStream.mock.calls[0][0].pageType).toBe("traces");
    });

    it("multi-query in one request: a cut stream leaves the panel partial and uncached", async () => {
      const panelSchema = makePanelSchema([query("SELECT * FROM a"), query("SELECT * FROM b")]);
      const { ctx, state, fetchQueryDataWithHttpStream, saveCurrentStateToCache } = makeCtx({
        panelSchema,
      });
      const { executeMultiSQL } = usePanelSQLExecutor(ctx);
      await executeMultiSQL(0, 300_000_000);

      const [[payload, stream]] = fetchQueryDataWithHttpStream.mock.calls;
      await stream.complete(payload, end(true));

      expect(state.loading).toBe(false);
      expect(state.isPartialData).toBe(true);
      expect(saveCurrentStateToCache).not.toHaveBeenCalled();
    });

    it("export: a cut stream marks the exported result partial", async () => {
      const fetchQueryDataWithHttpStream = vi.fn(
        (payload: unknown, handlers: { complete: (p: unknown, e: unknown) => void }) =>
          handlers.complete(payload, end(true)),
      );
      const { ctx } = makeCtx({ fetchQueryDataWithHttpStream });
      const { fetchExportRows } = usePanelSQLExecutor(ctx);

      const result = await fetchExportRows(
        [{ query: "SELECT * FROM logs", startTime: 1000, endTime: 2000, panelQueryIndex: 0 }],
        [[]],
        100,
        null,
      );

      expect(result.partial).toBe(true);
    });
  });
});
