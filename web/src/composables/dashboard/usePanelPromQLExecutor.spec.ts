import { describe, it, expect, vi } from "vitest";
import { ref } from "vue";
import { usePanelPromQLExecutor } from "./usePanelPromQLExecutor";
import { usePanelVariableSubstitution } from "./usePanelVariableSubstitution";
import { HEATMAP_MAX_COLUMNS } from "@/utils/dashboard/heatmapDefaults";
import { createPromQLChunkProcessor } from "./promqlChunkProcessor";

// ─── module mocks ─────────────────────────────────────────────────────────────

vi.mock("vue", async () => {
  const actual = await vi.importActual("vue");
  return { ...actual, markRaw: (v: any) => v };
});

vi.mock("@/utils/zincutils", () => ({
  generateTraceContext: vi.fn(() => ({
    traceId: "mock-trace-id",
    traceparent: "mock-traceparent",
  })),
  escapeSingleQuotes: vi.fn((s: string) => s.replace(/'/g, "''")),
}));

vi.mock("@/utils/query/sqlUtils", () => ({
  addLabelsToSQlQuery: vi.fn(async (query: string) => query),
  getStreamFromQuery: vi.fn(async () => "test_stream"),
}));

vi.mock("./promqlChunkProcessor", () => ({
  createPromQLChunkProcessor: vi.fn(() => ({
    processChunk: vi.fn((existing: any, newData: any) => ({
      ...existing,
      ...newData,
    })),
    getStats: vi.fn(() => ({
      totalMetricsReceived: 5,
      metricsStored: 5,
    })),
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

const makeStore = (maxSeries = 100) => ({
  state: {
    selectedOrganization: { identifier: "test-org" },
    zoConfig: { max_dashboard_series: maxSeries },
  },
});

const makePanelSchema = (queries: any[] = [{ query: "up", config: {} }]) =>
  ref({
    id: "panel-1",
    title: "Test Panel",
    queryType: "promql",
    config: { step_value: "" },
    queries,
  });

const makeCtx = (overrides: Partial<Parameters<typeof usePanelPromQLExecutor>[0]> = {}) => {
  const state = makeState();
  const store = makeStore();
  const panelSchema = makePanelSchema();

  const replaceQueryValue = vi.fn((query: string) => ({
    query,
    metadata: [{ type: "fixed", name: "__interval", value: "5m" }],
  }));

  const applyDynamicVariables = vi.fn(async (query: string) => ({
    query,
    metadata: [],
  }));

  const fetchQueryDataWithHttpStream = vi.fn();
  const shouldFetchAnnotations = vi.fn(() => false);
  const refreshAnnotations = vi.fn(async () => []);
  const saveCurrentStateToCache = vi.fn(async () => {});
  const addTraceId = vi.fn();
  const removeTraceId = vi.fn();

  const ctx = {
    state,
    panelSchema,
    store,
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
    shouldFetchAnnotations,
    refreshAnnotations,
    saveCurrentStateToCache,
    addTraceId,
    removeTraceId,
    ...overrides,
  };

  return { state, store, panelSchema, ctx, ...ctx };
};

// ─── executePromQL ────────────────────────────────────────────────────────────

describe("usePanelPromQLExecutor", () => {
  describe("executePromQL", () => {
    it("resets state arrays before executing", async () => {
      const { ctx, state } = makeCtx();
      state.data = [{ old: true }];
      state.metadata = { queries: [{ old: true }] };
      state.resultMetaData = [{ old: true }];

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      // data gets reset to [] at start
      expect(Array.isArray(state.data)).toBe(true);
    });

    it("calls replaceQueryValue for each query", async () => {
      const { ctx, replaceQueryValue } = makeCtx();
      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      expect(replaceQueryValue).toHaveBeenCalledTimes(1);
      // The last argument is the step `$__rate_interval` covers: 300s over 256 points rounds to 1s.
      expect(replaceQueryValue).toHaveBeenCalledWith("up", 0, 300_000_000, "promql", 1);
    });

    it("calls applyDynamicVariables after replaceQueryValue", async () => {
      const { ctx, applyDynamicVariables } = makeCtx();
      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      expect(applyDynamicVariables).toHaveBeenCalledWith("up", "promql");
    });

    it("calls fetchQueryDataWithHttpStream with correct payload shape", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx();
      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.type).toBe("promql");
      expect(payload.org_id).toBe("test-org");
      expect(payload.queryReq.query).toBe("up");
      expect(payload.queryReq.start_time).toBe(0);
      expect(payload.queryReq.end_time).toBe(300_000_000);
    });

    it("calls addTraceId after fetching", async () => {
      const { ctx, addTraceId } = makeCtx();
      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      expect(addTraceId).toHaveBeenCalledWith("mock-trace-id");
    });

    it("skips fetch when abort signal is already aborted", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx();
      const abortController = new AbortController();
      abortController.abort();

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, abortController);

      expect(fetchQueryDataWithHttpStream).not.toHaveBeenCalled();
    });

    it("calls saveCurrentStateToCache on abort", async () => {
      const { ctx, saveCurrentStateToCache } = makeCtx();
      const abortController = new AbortController();
      abortController.abort();

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, abortController);

      expect(saveCurrentStateToCache).toHaveBeenCalled();
    });

    it("processes multiple queries in parallel", async () => {
      const panelSchema = ref({
        id: "panel-1",
        title: "Multi-query",
        queryType: "promql",
        config: { step_value: "" },
        queries: [
          { query: "up", config: {} },
          { query: "rate(requests[5m])", config: {} },
        ],
      });
      const { ctx, fetchQueryDataWithHttpStream, replaceQueryValue } = makeCtx({ panelSchema });

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      expect(replaceQueryValue).toHaveBeenCalledTimes(2);
      expect(fetchQueryDataWithHttpStream).toHaveBeenCalledTimes(2);
    });

    it("uses query-level step_value when set", async () => {
      const panelSchema = ref({
        id: "panel-1",
        title: "Step Panel",
        queryType: "promql",
        config: { step_value: "" },
        queries: [{ query: "up", config: { step_value: "30s" } }],
      });
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.queryReq.step).toBe("30s");
    });

    it("uses panel-level step_value when query-level is not set", async () => {
      const panelSchema = ref({
        id: "panel-1",
        title: "Step Panel",
        queryType: "promql",
        config: { step_value: "1m" },
        queries: [{ query: "up", config: { step_value: "" } }],
      });
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.queryReq.step).toBe("1m");
    });

    it("sends the server's default step when neither query nor panel has step_value", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx();

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.queryReq.step).toBe("1s");
    });

    it("includes correct metadata in payload meta", async () => {
      const { ctx, fetchQueryDataWithHttpStream } = makeCtx();

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      const [payload] = fetchQueryDataWithHttpStream.mock.calls[0];
      expect(payload.meta.dashboard_id).toBe("dash-1");
      expect(payload.meta.panel_id).toBe("panel-1");
      expect(payload.meta.tab_id).toBe("tab-1");
    });

    it("calls shouldFetchAnnotations and refreshAnnotations when enabled", async () => {
      const { ctx, shouldFetchAnnotations, refreshAnnotations } = makeCtx();
      shouldFetchAnnotations.mockReturnValue(true);
      refreshAnnotations.mockResolvedValue([{ id: "ann1" }]);

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      expect(refreshAnnotations).toHaveBeenCalled();
    });

    it("does not call refreshAnnotations when shouldFetchAnnotations returns false", async () => {
      const { ctx, refreshAnnotations } = makeCtx();

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      expect(refreshAnnotations).not.toHaveBeenCalled();
    });

    it("handles errors gracefully: resets loading state", async () => {
      const { ctx } = makeCtx();
      // Force an error by making replaceQueryValue throw
      ctx.replaceQueryValue = vi.fn(() => {
        throw new Error("substitution error");
      });
      ctx.state.loading = true;

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      expect(ctx.state.loading).toBe(false);
      expect(ctx.state.isOperationCancelled).toBe(false);
    });

    it("promql response handler updates state.data and metadata", async () => {
      const { ctx, fetchQueryDataWithHttpStream, state } = makeCtx();
      let capturedHandlers: any;

      fetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        capturedHandlers = handlers;
      });

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      // Simulate a promql_response event
      capturedHandlers.data(
        {},
        { type: "promql_response", content: { results: { metric: "test" } } },
      );

      expect(state.data).toBeDefined();
      expect(state.errorDetail.message).toBe("");
    });

    it("error handler sets errorDetail and calls removeTraceId", async () => {
      const { ctx, fetchQueryDataWithHttpStream, state, removeTraceId } = makeCtx();
      let capturedHandlers: any;

      fetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        capturedHandlers = handlers;
      });

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      capturedHandlers.error({}, { content: { message: "query failed", code: 400 } });

      expect(state.errorDetail.message).toBe("query failed");
      expect(removeTraceId).toHaveBeenCalledWith("mock-trace-id");
    });

    it("complete handler resets loading and calls saveCurrentStateToCache", async () => {
      const { ctx, fetchQueryDataWithHttpStream, state, saveCurrentStateToCache, removeTraceId } =
        makeCtx();
      let capturedHandlers: any;

      fetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        capturedHandlers = handlers;
      });

      state.loading = true;

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      capturedHandlers.complete({}, {});

      expect(state.loading).toBe(false);
      expect(saveCurrentStateToCache).toHaveBeenCalled();
      expect(removeTraceId).toHaveBeenCalled();
    });

    it("event_progress handler updates loadingProgressPercentage", async () => {
      const { ctx, fetchQueryDataWithHttpStream, state } = makeCtx();
      let capturedHandlers: any;

      fetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        capturedHandlers = handlers;
      });

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      capturedHandlers.data({}, { type: "event_progress", content: { percent: 42 } });

      expect(state.loadingProgressPercentage).toBe(42);
      expect(state.isPartialData).toBe(true);
    });

    it("shows the mean progress of all queries instead of the last stream's percent", async () => {
      const { ctx, fetchQueryDataWithHttpStream, state, panelSchema } = makeCtx();
      panelSchema.value.queries = [
        { query: "up", config: {} },
        { query: "down", config: {} },
      ];
      const streams: any[] = [];
      fetchQueryDataWithHttpStream.mockImplementation((_payload: any, handlers: any) => {
        streams.push(handlers);
      });

      const { executePromQL } = usePanelPromQLExecutor(ctx);
      await executePromQL(0, 300_000_000, null);

      streams[0].data({}, { type: "event_progress", content: { percent: 90 } });
      expect(state.loadingProgressPercentage).toBe(45);

      streams[1].data({}, { type: "event_progress", content: { percent: 40 } });
      expect(state.loadingProgressPercentage).toBe(65);

      streams[0].complete({}, {});
      expect(state.loadingProgressPercentage).toBe(70);

      streams[1].error({}, { content: { message: "boom" } });
      expect(state.loadingProgressPercentage).toBe(100);
    });
  });
});

describe("the heatmap column cap", () => {
  /**
   * The start/end `usePanelDataLoader` passes here are MICROSECONDS, not ms. They
   * come from `meta.dateTime`, whose Dates are built straight off
   * `getConsumableDateTime()` — which is in µs — with no conversion
   * (`plugins/metrics/explorer/MetricsVisualize.vue`, `views/Dashboards/ViewDashboard.vue`).
   * `usePanelVariableSubstitution` reads the same pair and divides by 1e6.
   *
   * A previous revision of the cap divided by 1000, so every range looked 1000x
   * LONGER: a 15m heatmap asked for a 7500s step over a 900s window, Prometheus
   * returned a single sample per series, and the chart collapsed to one full-width
   * column per bucket. This spec asserted the same wrong unit, so it stayed green
   * while the product was broken — hence the explicit magnitude checks below.
   */
  const US = {
    "15m": 900_000_000,
    "1h": 3_600_000_000,
    "6h": 21_600_000_000,
    "24h": 86_400_000_000,
    "7d": 604_800_000_000,
  };

  const stepFor = async (rangeUs: number) => {
    const panelSchema = makePanelSchema();
    panelSchema.value.type = "heatmap";
    const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
    const { executePromQL } = usePanelPromQLExecutor(ctx as any);
    // Exactly what the loader passes: getTime() on a Date built from µs.
    await executePromQL(1_700_000_000_000_000, 1_700_000_000_000_000 + rangeUs, null);
    const step = fetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.step;
    return Number(String(step).replace(/s$/, ""));
  };

  for (const [label, rangeUs] of Object.entries(US)) {
    it(`keeps a ${label} heatmap within ${HEATMAP_MAX_COLUMNS} columns`, async () => {
      const stepSeconds = await stepFor(rangeUs);
      const columns = rangeUs / 1_000_000 / stepSeconds;

      expect(stepSeconds).toBeGreaterThan(0);
      expect(columns).toBeLessThanOrEqual(HEATMAP_MAX_COLUMNS);
    });
  }

  it("still returns enough columns to be a heatmap (the reported bug)", async () => {
    // The 1000x-too-large step yielded ONE column. Every range must stay plural,
    // and a 15m window must match what the metrics-explorer card already renders.
    for (const [label, rangeUs] of Object.entries(US)) {
      const columns = rangeUs / 1_000_000 / (await stepFor(rangeUs));
      expect(columns, `${label} collapsed to ${columns} column(s)`).toBeGreaterThan(10);
    }
    expect(await stepFor(US["15m"])).toBeLessThanOrEqual(30);
  });

  it("does not collapse to the 15s floor at long ranges", async () => {
    expect(await stepFor(US["24h"])).toBeGreaterThan(15);
    expect(await stepFor(US["7d"])).toBeGreaterThan(await stepFor(US["6h"]));
  });

  it("leaves a non-heatmap panel on the server's default step", async () => {
    const panelSchema = makePanelSchema(); // type: line
    const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
    const { executePromQL } = usePanelPromQLExecutor(ctx as any);
    await executePromQL(1_700_000_000_000_000, 1_700_000_000_000_000 + US["24h"], null);
    expect(fetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.step).toBe("300s");
  });

  it("an explicit step_value still wins", async () => {
    const panelSchema = makePanelSchema();
    panelSchema.value.type = "heatmap";
    panelSchema.value.queries[0].config = { step_value: "300" };
    const { ctx, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
    const { executePromQL } = usePanelPromQLExecutor(ctx as any);
    await executePromQL(1_700_000_000_000_000, 1_700_000_000_000_000 + US["24h"], null);
    expect(fetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.step).toBe("300");
  });
});

describe("streaming PromQL errors reach the user as sentences", () => {
  /**
   * The backend returns its internal envelope rather than a sentence. The axios
   * path unwraps it (`usePanelDataLoader.processApiError`) — but a dashboard PromQL
   * panel goes through the STREAMING path, which has its own error handler and was
   * reading `content.message` raw. So the fix landed on a path users rarely take
   * while the envelope stayed on the one they always take.
   */
  const ENVELOPE =
    'Error during planning: ErrorCode# {"code":20010,"message":"Search query timed out","inner":"[PromQL] grpc search load data task timeout"}';

  const errorFrom = async (payload: any) => {
    const panelSchema = makePanelSchema();
    const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
    (fetchQueryDataWithHttpStream as any).mockImplementation((_req: any, handlers: any) =>
      handlers.error({}, payload),
    );
    const { executePromQL } = usePanelPromQLExecutor(ctx as any);
    await executePromQL(1_700_000_000_000, 1_700_000_000_100, null);
    return state.errorDetail;
  };

  it("unwraps the ErrorCode envelope into the sentence inside it", async () => {
    const detail = await errorFrom({ content: { message: ENVELOPE } });

    expect(detail.message).toBe("Search query timed out");
    expect(detail.message).not.toContain("ErrorCode#");
    expect(detail.code).toBe(20010);
  });

  it("passes a plain message through untouched", async () => {
    const detail = await errorFrom({
      content: { message: "stream not found", code: 404 },
    });
    expect(detail.message).toBe("stream not found");
    expect(detail.code).toBe(404);
  });
});

describe("a superseded run cannot write over the newer one (#14350)", () => {
  // A superseded run's stream is never cancelled, so its handlers must go quiet once its controller is aborted.
  const supersededRun = async () => {
    const { ctx, state, fetchQueryDataWithHttpStream, removeTraceId } = makeCtx();
    const abortController = new AbortController();
    let handlers: any;
    (fetchQueryDataWithHttpStream as any).mockImplementation((_payload: any, h: any) => {
      handlers = h;
    });

    const { executePromQL } = usePanelPromQLExecutor(ctx as any);
    await executePromQL(0, 300_000_000, abortController);

    // The newer run has rendered by now; this one is history.
    state.data = [{ result: [{ metric: { environment: "development" }, values: [[1, "1"]] }] }];
    state.loading = false;
    abortController.abort();

    return { state, handlers, removeTraceId };
  };

  it("drops a late promql_response instead of overwriting the rendered results", async () => {
    const { state, handlers } = await supersededRun();
    const rendered = state.data;

    handlers.data({}, { type: "promql_response", content: { results: { result: [] } } });

    expect(state.data).toBe(rendered);
  });

  it("drops a late progress frame instead of re-flagging partial data", async () => {
    const { state, handlers } = await supersededRun();

    handlers.data({}, { type: "event_progress", content: { percent: 40 } });

    expect(state.loadingProgressPercentage).toBe(0);
    expect(state.isPartialData).toBe(false);
  });

  it("drops a late completion but still releases the trace id", async () => {
    const { state, handlers, removeTraceId } = await supersededRun();
    const rendered = state.data;

    handlers.complete({}, {});

    expect(state.data).toBe(rendered);
    expect(removeTraceId).toHaveBeenCalledWith("mock-trace-id");
  });

  it("drops a late error instead of showing it over the newer results", async () => {
    const { state, handlers, removeTraceId } = await supersededRun();

    handlers.error({}, { content: { message: "query failed", code: 400 } });

    expect(state.errorDetail.message).toBe("");
    expect(removeTraceId).toHaveBeenCalledWith("mock-trace-id");
  });

  it("still lets the run that owns the controller write its results", async () => {
    const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx();
    const abortController = new AbortController();
    let handlers: any;
    (fetchQueryDataWithHttpStream as any).mockImplementation((_payload: any, h: any) => {
      handlers = h;
    });

    const { executePromQL } = usePanelPromQLExecutor(ctx as any);
    await executePromQL(0, 300_000_000, abortController);

    handlers.data({}, { type: "event_progress", content: { percent: 40 } });
    expect(state.loadingProgressPercentage).toBe(40);
    handlers.data(
      {},
      { type: "promql_response", content: { results: { result: [{ metric: {}, values: [] }] } } },
    );
    handlers.complete({}, {});

    expect(state.data[0].result).toHaveLength(1);
    expect(state.loading).toBe(false);
  });
});

describe("time shift (compare to a previous period)", () => {
  const DAY_MS = 86_400_000;
  const START_US = 1_700_000_000_000_000;
  const END_US = START_US + 3_600_000_000;

  const run = async (queries: any[]) => {
    const panelSchema = makePanelSchema(queries);
    panelSchema.value.type = "line";
    const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
    const handlers: any[] = [];
    (fetchQueryDataWithHttpStream as any).mockImplementation((_payload: any, h: any) => {
      handlers.push(h);
    });
    const { executePromQL } = usePanelPromQLExecutor(ctx as any);
    await executePromQL(START_US, END_US, null);
    const payloads = (fetchQueryDataWithHttpStream as any).mock.calls.map((c: any[]) => c[0]);
    return { state, handlers, payloads, panelSchema };
  };

  it("sends one extra range query per offset over the shifted window, with the same query string", async () => {
    const { payloads } = await run([
      { query: "rate(x[5m])", config: { time_shift: [{ offSet: "1d" }, { offSet: "1w" }] } },
    ]);

    expect(payloads).toHaveLength(3);
    expect(payloads.map((p: any) => p.queryReq.query)).toEqual([
      "rate(x[5m])",
      "rate(x[5m])",
      "rate(x[5m])",
    ]);
    // Panel window is µs, the offset is a fixed ms delta: shift by Δ × 1000.
    expect(payloads[1].queryReq.start_time).toBe(START_US - DAY_MS * 1000);
    expect(payloads[1].queryReq.end_time).toBe(END_US - DAY_MS * 1000);
    expect(payloads[2].queryReq.start_time).toBe(START_US - 7 * DAY_MS * 1000);
    expect(payloads[2].queryReq.end_time).toBe(END_US - 7 * DAY_MS * 1000);
    expect(payloads.every((p: any) => p.queryReq.query_type === "range")).toBe(true);
    expect(new Set(payloads.map((p: any) => p.queryReq.step)).size).toBe(1);
  });

  it("appends shifted entries after every primary and tags them with timeRangeGap and panelQueryIndex", async () => {
    const { state, handlers } = await run([
      { query: "a", config: { time_shift: [{ offSet: "1d" }] } },
      { query: "b", config: { time_shift: [{ offSet: "1d" }] } },
    ]);
    handlers.forEach((h: any) =>
      h.data({}, { type: "promql_response", content: { results: { result: [] } } }),
    );

    const meta = state.metadata.queries;
    expect(meta.map((m: any) => m.originalQuery)).toEqual(["a", "b", "a", "b"]);
    expect(meta.map((m: any) => m.panelQueryIndex)).toEqual([0, 1, 0, 1]);
    expect(meta.map((m: any) => m.timeRangeGap.seconds)).toEqual([0, 0, DAY_MS, DAY_MS]);
    expect(meta[2].timeRangeGap.periodAsStr).toBeTruthy();
    expect(meta[0].timeRangeGap.periodAsStr).toBe("");
    // Exemplars read the primary indexes: those carry the current window.
    expect(meta[0].startTime).toBe(START_US);
    expect(meta[1].endTime).toBe(END_US);
    expect(meta[3].startTime).toBe(START_US - DAY_MS * 1000);
  });

  it("writes each stream's results and step metadata at its expanded index", async () => {
    const { state, handlers } = await run([
      { query: "a", config: { time_shift: [{ offSet: "1d" }] } },
    ]);
    handlers[1].data({}, { type: "promql_metadata", content: { step: 15_000_000 } });
    handlers[1].data(
      {},
      { type: "promql_response", content: { results: { result: [{ metric: {} }] } } },
    );

    expect(state.data[0]).toBeUndefined();
    expect(state.data[1].result).toHaveLength(1);
    expect(state.resultMetaData[1][0].step).toBe(15_000_000);
  });

  it("ignores time_shift on an instant query and keeps the saved offsets", async () => {
    const queries = [
      { query: "up", config: { query_type: "instant", time_shift: [{ offSet: "1d" }] } },
    ];
    const { payloads, panelSchema } = await run(queries);

    expect(payloads).toHaveLength(1);
    expect(payloads[0].queryReq.query_type).toBe("instant");
    expect(panelSchema.value.queries[0].config.time_shift).toEqual([{ offSet: "1d" }]);
  });

  it("keeps a truncated primary's series-limit warning when a shifted stream finishes later", async () => {
    const processor = (stats: any) => ({ processChunk: vi.fn(), getStats: vi.fn(() => stats) });
    (createPromQLChunkProcessor as any)
      .mockReturnValueOnce(
        processor({ totalMetricsReceived: 150, uniqueSeriesSeen: 150, metricsStored: 100 }),
      )
      .mockReturnValueOnce(
        processor({ totalMetricsReceived: 40, uniqueSeriesSeen: 40, metricsStored: 40 }),
      );
    const { state, handlers } = await run([
      { query: "a", config: { time_shift: [{ offSet: "1d" }] } },
    ]);

    handlers[0].complete({}, {});
    handlers[1].complete({}, {});

    const { uniqueSeriesSeen, metricsStored } = state.metadata.seriesLimiting;
    expect(uniqueSeriesSeen).toBeGreaterThan(metricsStored);
  });

  it("finishes loading only after every expanded stream completes", async () => {
    const { state, handlers } = await run([
      { query: "a", config: { time_shift: [{ offSet: "1d" }] } },
    ]);
    state.loading = true;

    handlers[0].complete({}, {});
    expect(state.loading).toBe(true);
    handlers[1].error({}, { content: { message: "boom" } });
    expect(state.loading).toBe(false);
  });
});

describe("time shift keeps the shifted series of every shown primary under the series cap", () => {
  const series = (labels: Record<string, string>, points: number) => ({
    metric: labels,
    values: Array.from({ length: points }, (_, t) => [t, "1"]),
  });
  const shown = Array.from({ length: 5 }, (_, i) => ({ host: `shown-${i}` }));
  const pastOnly = Array.from({ length: 150 }, (_, i) => ({ host: `past-${i}` }));

  it.each([
    ["the shifted stream finishes first", true],
    ["the primary finishes first", false],
  ])("%s", async (_name, shiftedFirst) => {
    const actual: any = await vi.importActual("./promqlChunkProcessor");
    (createPromQLChunkProcessor as any)
      .mockImplementationOnce(actual.createPromQLChunkProcessor)
      .mockImplementationOnce(actual.createPromQLChunkProcessor);
    const panelSchema = makePanelSchema([
      { query: "a", config: { time_shift: [{ offSet: "1d" }] } },
    ]);
    const { ctx, state, fetchQueryDataWithHttpStream } = makeCtx({ panelSchema });
    const handlers: any[] = [];
    (fetchQueryDataWithHttpStream as any).mockImplementation((_p: any, h: any) => handlers.push(h));
    await usePanelPromQLExecutor(ctx as any).executePromQL(1_000_000, 2_000_000, null);

    const deliver = (i: number, result: any[]) => {
      handlers[i].data({}, { type: "promql_response", content: { results: { result } } });
      handlers[i].complete({}, {});
    };
    const primary = () =>
      deliver(
        0,
        shown.map((m) => series(m, 10)),
      );
    const shifted = () =>
      deliver(1, [...pastOnly.map((m) => series(m, 20)), ...shown.map((m) => series(m, 10))]);
    if (shiftedFirst) {
      shifted();
      primary();
    } else {
      primary();
      shifted();
    }

    const shiftedHosts = state.data[1].result.map((m: any) => m.metric.host);
    expect(shiftedHosts).toHaveLength(100);
    expect(shiftedHosts).toEqual(expect.arrayContaining(shown.map((m) => m.host)));
  });
});

describe("formulas and hidden queries", () => {
  const ERR = 'sum by (job)(rate(http_requests_total{code=~"5.."}[5m]))';
  const ALL = "sum by (job)(rate(http_requests_total[5m]))";

  const run = async (queries: any[]) => {
    const panelSchema = makePanelSchema(queries);
    const made = makeCtx({ panelSchema });
    const handlers: any[] = [];
    (made.fetchQueryDataWithHttpStream as any).mockImplementation((_p: any, h: any) =>
      handlers.push(h),
    );
    await usePanelPromQLExecutor(made.ctx as any).executePromQL(0, 300_000_000, null);
    const payloads = (made.fetchQueryDataWithHttpStream as any).mock.calls.map((c: any) => c[0]);
    return { ...made, handlers, payloads };
  };

  it("sends only the formula when its inputs are hidden", async () => {
    const { payloads, state } = await run([
      { query: ERR, config: { ref: "A", hide: true } },
      { query: ALL, config: { ref: "B", hide: true } },
      { query: "", config: { formula: "A / B * 100" } },
    ]);

    expect(payloads).toHaveLength(1);
    expect(payloads[0].queryReq.query).toBe(`(${ERR}) / (${ALL}) * 100`);
    expect(state.metadata.queries[2].panelQueryIndex).toBe(2);
    expect(state.metadata.queries[2].query).toBe(`(${ERR}) / (${ALL}) * 100`);
  });

  it("keeps data and metadata slots aligned with panel queries for hidden ones", async () => {
    const { state, handlers } = await run([
      { query: "a", config: { ref: "A", hide: true } },
      { query: "b", config: { ref: "B" } },
    ]);

    expect(handlers).toHaveLength(1);
    expect(state.data[0]).toEqual({ resultType: "matrix", result: [] });
    expect(state.metadata.queries[0].panelQueryIndex).toBe(0);
    handlers[0].data({}, { type: "promql_response", content: { results: { result: [1] } } });
    expect(state.data[0]).toEqual({ resultType: "matrix", result: [] });
    expect(state.metadata.queries[1].panelQueryIndex).toBe(1);
  });

  it("finishes loading when every query is hidden", async () => {
    const { state, payloads } = await run([{ query: "a", config: { ref: "A", hide: true } }]);

    expect(payloads).toHaveLength(0);
    expect(state.loading).toBe(false);
  });

  it("substitutes each input's text after variable substitution", async () => {
    const panelSchema = makePanelSchema([
      { query: 'up{job="$job"}', config: { ref: "A" } },
      { query: "", config: { formula: "A * 2" } },
    ]);
    const made = makeCtx({ panelSchema });
    made.ctx.applyDynamicVariables = vi.fn(async (q: string) => ({
      query: q.replace("$job", "api"),
      metadata: [],
    }));
    await usePanelPromQLExecutor(made.ctx as any).executePromQL(0, 300_000_000, null);

    const sent = (made.fetchQueryDataWithHttpStream as any).mock.calls.map(
      (c: any) => c[0].queryReq.query,
    );
    expect(sent).toEqual(['up{job="api"}', '(up{job="api"}) * 2']);
  });

  it("uses the formula's own query type, not its input's", async () => {
    const { payloads } = await run([
      { query: "up", config: { ref: "A", hide: true, query_type: "instant" } },
      { query: "", config: { formula: "A * 2", query_type: "range" } },
    ]);

    expect(payloads).toHaveLength(1);
    expect(payloads[0].queryReq.query_type).toBe("range");
  });

  it("gives letters to legacy inputs by position", async () => {
    const { payloads } = await run([
      { query: "x", config: { hide: true } },
      { query: "y", config: { hide: true } },
      { query: "", config: { formula: "B - A" } },
    ]);

    expect(payloads.map((p: any) => p.queryReq.query)).toEqual(["(y) - (x)"]);
  });

  it("shows an unknown-letter error and sends nothing for that formula", async () => {
    const { payloads, state, handlers } = await run([
      { query: "x", config: { ref: "A" } },
      { query: "", config: { formula: "A / B" } },
    ]);

    expect(payloads.map((p: any) => p.queryReq.query)).toEqual(["x"]);
    expect(state.errorDetail.message).toBe("B is not a query in this panel");
    expect(state.data[1]).toEqual({ resultType: "matrix", result: [] });
    handlers[0].data({}, { type: "promql_response", content: { results: { result: [] } } });
    expect(state.errorDetail.message).toBe("B is not a query in this panel");
  });

  it("time-shifts a formula like any other query", async () => {
    const { payloads, state } = await run([
      { query: "x", config: { ref: "A", hide: true } },
      { query: "", config: { formula: "A * 2", time_shift: [{ offSet: "1d" }] } },
    ]);

    expect(payloads.map((p: any) => p.queryReq.query)).toEqual(["(x) * 2", "(x) * 2"]);
    expect(payloads[1].queryReq.end_time).toBe(300_000_000 - 86_400_000_000);
    expect(state.metadata.queries[2].panelQueryIndex).toBe(1);
  });

  it("applies ad-hoc filters to the inputs but not to the formula text", async () => {
    const panelSchema = makePanelSchema([
      { query: "up", config: { ref: "A", hide: true } },
      { query: "", config: { formula: "A * $factor" } },
    ]);
    const made = makeCtx({ panelSchema });
    made.ctx.replaceQueryValue = vi.fn((q: string) => ({
      query: q.replace("$factor", "3"),
      metadata: [],
    }));
    made.ctx.applyDynamicVariables = vi.fn(async (q: string) => ({
      query: `${q}{env="prod"}`,
      metadata: [],
    }));
    await usePanelPromQLExecutor(made.ctx as any).executePromQL(0, 300_000_000, null);

    const sent = (made.fetchQueryDataWithHttpStream as any).mock.calls.map(
      (c: any) => c[0].queryReq.query,
    );
    expect(sent).toEqual(['(up{env="prod"}) * 3']);
  });

  it("marks queries that were not sent, so exemplars skip them", async () => {
    const { state } = await run([
      { query: "x", config: { ref: "A", hide: true } },
      { query: "y", config: { ref: "B" } },
      { query: "", config: { formula: "A / C" } },
    ]);

    expect(state.metadata.queries.map((m: any) => !!m.notSent)).toEqual([true, false, true]);
  });

  it("keeps a formula on its input after a preceding query is deleted", async () => {
    const { payloads } = await run([
      { query: "b", config: { ref: "B", hide: true } },
      { query: "", config: { formula: "B * 2" } },
    ]);

    expect(payloads.map((p: any) => p.queryReq.query)).toEqual(["(b) * 2"]);
  });

  it("inlines a hidden formula into the formula that references it", async () => {
    const { payloads } = await run([
      { query: "x", config: { ref: "A", hide: true, query_type: "instant", step_value: "1m" } },
      { query: "", config: { formula: "A * 2", hide: true, time_shift: [{ offSet: "1d" }] } },
      { query: "", config: { formula: "F1 + A" } },
    ]);

    expect(payloads).toHaveLength(1);
    expect(payloads[0].queryReq.query).toBe("((x) * 2) + (x)");
    expect(payloads[0].queryReq.query_type).toBe("range");
    expect(payloads[0].queryReq.step).toBe("1s");
  });

  it("sends neither formula of a cycle and reports it", async () => {
    const { payloads, state } = await run([
      { query: "x", config: { ref: "A" } },
      { query: "", config: { formula: "F2 + A" } },
      { query: "", config: { formula: "F1" } },
    ]);

    expect(payloads.map((p: any) => p.queryReq.query)).toEqual(["x"]);
    expect(state.errorDetail.message).toBe("Formulas refer to each other in a loop: F1 → F2 → F1");
  });

  it("does not time-shift a hidden query", async () => {
    const { payloads } = await run([
      { query: "x", config: { ref: "A", hide: true, time_shift: [{ offSet: "1d" }] } },
      { query: "y", config: { ref: "B" } },
    ]);

    expect(payloads.map((p: any) => p.queryReq.query)).toEqual(["y"]);
  });
});

describe("a PromQL stream cut short before [[DONE]]", () => {
  const end = (partial: boolean) => ({ type: "end", traceId: "mock-trace-id", partial });
  const run = async (queries: { query: string; config: object }[]) => {
    const { ctx, state, panelSchema, fetchQueryDataWithHttpStream, saveCurrentStateToCache } =
      makeCtx();
    panelSchema.value.queries = queries;
    type StreamHandlers = {
      complete: (payload: unknown, end: unknown) => void;
      error: (payload: unknown, error: unknown) => void;
    };
    const streams: StreamHandlers[] = [];
    fetchQueryDataWithHttpStream.mockImplementation(
      (_payload: unknown, handlers: StreamHandlers) => {
        streams.push(handlers);
      },
    );
    await usePanelPromQLExecutor(ctx).executePromQL(0, 300_000_000, null);
    return { state, streams, saveCurrentStateToCache };
  };

  it.each([
    { partial: true, saves: 0 },
    { partial: false, saves: 1 },
  ])("single query: partial=$partial", async ({ partial, saves }) => {
    const { state, streams, saveCurrentStateToCache } = await run([{ query: "up", config: {} }]);

    streams[0].complete({}, end(partial));

    expect(state.loading).toBe(false);
    expect(state.isPartialData).toBe(partial);
    expect(saveCurrentStateToCache).toHaveBeenCalledTimes(saves);
  });

  it.each([
    { name: "the first cut, the last complete", cut: [true, false], saves: 0 },
    { name: "the first complete, the last cut", cut: [false, true], saves: 0 },
    { name: "both complete", cut: [false, false], saves: 1 },
  ])("two queries: $name", async ({ cut, saves }) => {
    const { state, streams, saveCurrentStateToCache } = await run([
      { query: "up", config: {} },
      { query: "down", config: {} },
    ]);

    streams[0].complete({}, end(cut[0]));
    expect(state.loading).toBe(true);
    streams[1].complete({}, end(cut[1]));

    expect(state.loading).toBe(false);
    expect(state.isPartialData).toBe(cut.includes(true));
    expect(saveCurrentStateToCache).toHaveBeenCalledTimes(saves);
  });

  it("skips the cache when one stream failed and the last one completes", async () => {
    const { state, streams, saveCurrentStateToCache } = await run([
      { query: "up", config: {} },
      { query: "down", config: {} },
    ]);

    streams[0].error({}, { content: { message: "boom" } });
    streams[1].complete({}, end(false));

    expect(state.loading).toBe(false);
    expect(saveCurrentStateToCache).not.toHaveBeenCalled();
  });

  it("keeps the panel partial when the last stream errors after another was cut", async () => {
    const { state, streams, saveCurrentStateToCache } = await run([
      { query: "up", config: {} },
      { query: "down", config: {} },
    ]);

    streams[0].complete({}, end(true));
    streams[1].error({}, { content: { message: "boom" } });

    expect(state.loading).toBe(false);
    expect(state.isPartialData).toBe(true);
    expect(saveCurrentStateToCache).not.toHaveBeenCalled();
  });
});

describe("the step a panel without a Step Value sends", () => {
  const START_US = 1_700_000_000_000_000;
  const WEEK_US = 7 * 86_400_000_000;

  const run = async (panelType: string, queryConfig: object = {}) => {
    const panelSchema = makePanelSchema([{ query: "up", config: queryConfig }]);
    (panelSchema.value as any).type = panelType;
    const { ctx, fetchQueryDataWithHttpStream, replaceQueryValue } = makeCtx({ panelSchema });
    await usePanelPromQLExecutor(ctx as any).executePromQL(START_US, START_US + WEEK_US, null);
    return {
      step: fetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.step,
      // The query's own substitution; a Step Value is substituted in a call of its own.
      rateStep: replaceQueryValue.mock.calls.find((call: any[]) => call[0] === "up")?.[4],
    };
  };

  it("sends the server's own default step and sizes the rate window to it", async () => {
    // 7d / 256 points, rounded like promql::round_step: 2362s down to whole minutes.
    expect(await run("line")).toEqual({ step: "2340s", rateStep: 2340 });
  });

  it("keeps a heatmap's column step and sizes the rate window to it", async () => {
    const { step, rateStep } = await run("heatmap");
    expect(step).toBe(`${Math.ceil(WEEK_US / 1_000_000 / HEATMAP_MAX_COLUMNS)}s`);
    expect(rateStep).toBe(Math.ceil(WEEK_US / 1_000_000 / HEATMAP_MAX_COLUMNS));
  });

  it("leaves an instant query on the server default, with width-based intervals", async () => {
    expect(await run("line", { query_type: "instant" })).toEqual({
      step: "0",
      rateStep: undefined,
    });
  });

  it("keeps an instant heatmap's column step but its width-based intervals", async () => {
    expect(await run("heatmap", { query_type: "instant" })).toEqual({
      step: `${Math.ceil(WEEK_US / 1_000_000 / HEATMAP_MAX_COLUMNS)}s`,
      rateStep: undefined,
    });
  });

  it("sends an explicit Step Value as the step and keeps width-based intervals", async () => {
    expect(await run("line", { step_value: "5m" })).toEqual({
      step: "5m",
      rateStep: undefined,
    });
    expect(await run("heatmap", { step_value: "300" })).toEqual({
      step: "300",
      rateStep: undefined,
    });
  });
});

describe("Step Value and dashboard variables, end to end through the substitution", () => {
  const START_US = 1_700_000_000_000_000;
  const HOUR_US = 3_600_000_000;
  const WEEK_US = 7 * 86_400_000_000;

  const setup = (opts: {
    panelStep?: string | null;
    queryStep?: string | null;
    query?: string;
    variables?: any[];
    width?: number;
    type?: string;
  }) => {
    const panelSchema = ref({
      id: "panel-1",
      title: "Step",
      type: opts.type ?? "line",
      queryType: "promql",
      config: { step_value: opts.panelStep ?? "0" },
      queries: [
        {
          query: opts.query ?? "rate(x[$__rate_interval])",
          config: { step_value: opts.queryStep },
        },
      ],
    });
    const variablesData = ref({ values: opts.variables ?? [] });
    const store = {
      state: {
        selectedOrganization: { identifier: "test-org" },
        zoConfig: { max_dashboard_series: 100 },
        organizationData: { organizationSettings: { scrape_interval: 15 } },
      },
    };
    const substitution = usePanelVariableSubstitution({
      panelSchema,
      variablesData,
      chartPanelRef: ref({ offsetWidth: opts.width ?? 1000 }),
      store,
      log: () => {},
    });
    const made = makeCtx({
      panelSchema,
      store,
      replaceQueryValue: substitution.replaceQueryValue,
    } as any);
    const execute = async (rangeUs = HOUR_US) => {
      made.fetchQueryDataWithHttpStream.mockClear();
      await usePanelPromQLExecutor(made.ctx as any).executePromQL(
        START_US,
        START_US + rangeUs,
        null,
      );
      return made.fetchQueryDataWithHttpStream.mock.calls.map((c: any[]) => c[0].queryReq);
    };
    return { ...made, substitution, variablesData, execute };
  };

  const seconds = (duration: string) =>
    [...duration.matchAll(/(\d+)([dhms])/g)].reduce(
      (total, m) => total + Number(m[1]) * { d: 86_400, h: 3_600, m: 60, s: 1 }[m[2] as "s"],
      0,
    );

  it("rates over at least the sent step plus one scrape for a 7d range, at any width", async () => {
    for (const width of [400, 1000, 2400]) {
      const [req] = await setup({ width }).execute(WEEK_US);
      const window = req.query.match(/\[(.+)\]/)[1];
      expect(req.step).toBe("2340s");
      expect(seconds(window), `width=${width}`).toBeGreaterThanOrEqual(2340 + 15);
    }
  });

  it("gives a panel without a Step Value the width-based $__interval and $__interval_ms", async () => {
    const query = "$__interval|$__interval_ms|$__rate_interval";
    expect((await setup({ query }).execute(5 * 60_000_000))[0].query).toBe("200ms|200ms|1m");
    expect((await setup({ query }).execute(WEEK_US))[0]).toMatchObject({
      step: "2340s",
      query: "10m|600000ms|39m15s",
    });
    // The heatmap steps 7d over 120 columns: 5040s, so its rate window spans 1h24m plus a scrape.
    expect((await setup({ query, type: "heatmap" }).execute(WEEK_US))[0]).toMatchObject({
      step: "5040s",
      query: "10m|600000ms|1h24m15s",
    });
  });

  const bucket = (value: unknown, multiSelect = false) => ({
    name: "bucket",
    type: "custom",
    value,
    multiSelect,
    isVariablePartialLoaded: true,
  });

  it.each([
    ["panel", { panelStep: "$bucket" }],
    ["query", { queryStep: "${bucket}" }],
  ])("sends the variable's value as the %s step", async (_level, steps) => {
    const { execute } = setup({ ...steps, variables: [bucket("5m")] });
    const [req] = await execute();
    expect(req.step).toBe("5m");
  });

  it("re-runs with the new step when the variable changes", async () => {
    const { execute, substitution, variablesData } = setup({
      panelStep: "$bucket",
      query: "rate(x[$bucket])",
      variables: [bucket("5m")],
    });
    expect((await execute())[0]).toMatchObject({ step: "5m", query: "rate(x[5m])" });

    variablesData.value.values = [bucket("1h")];
    expect(substitution.variablesDataUpdated()).toBe(true);
    expect((await execute())[0]).toMatchObject({ step: "1h", query: "rate(x[1h])" });
  });

  it("shows a readable error instead of sending several values as the step", async () => {
    const { execute, state } = setup({
      panelStep: "$bucket",
      variables: [bucket(["5m", "1h"], true)],
    });
    expect(await execute()).toEqual([]);
    expect(state.errorDetail.message).toBe(
      "Step Value $bucket must resolve to one duration, got 5m|1h",
    );
  });

  it("names 'All' in the error instead of its internal value", async () => {
    const { execute, state } = setup({
      queryStep: "$bucket",
      variables: [bucket(null, true)],
    });
    expect(await execute()).toEqual([]);
    expect(state.errorDetail.message).toBe(
      "Step Value $bucket must resolve to one duration, got All",
    );
  });

  it("shows the readable error for a variable the dashboard does not have", async () => {
    const { execute, state } = setup({ panelStep: "$bukcet", variables: [bucket("5m")] });
    expect(await execute()).toEqual([]);
    expect(state.errorDetail.message).toBe(
      "Step Value $bukcet must resolve to one duration, got $bukcet",
    );
  });

  it("refuses units out of the descending order the server parses", async () => {
    const { execute, state } = setup({ panelStep: "$bucket", variables: [bucket("30m1h")] });
    expect(await execute()).toEqual([]);
    expect(state.errorDetail.message).toBe(
      "Step Value $bucket must resolve to one duration, got 30m1h",
    );
    const ordered = setup({ panelStep: "$bucket", variables: [bucket("1h30m")] });
    expect((await ordered.execute())[0].step).toBe("1h30m");
  });

  it.each(["0s", "0m", "0ms", "0h0m"])(
    "treats the zero Step Value %j as no Step Value",
    async (value) => {
      const [req] = await setup({
        panelStep: value,
        query: "rate(x[$__rate_interval])",
      }).execute(WEEK_US);
      expect(req).toMatchObject({ step: "2340s", query: "rate(x[39m15s])" });
    },
  );

  it.each(["", "0", "0s", "0m"])(
    "falls back to the default step when the variable resolves to %j",
    async (value) => {
      const { execute, state } = setup({ panelStep: "$bucket", variables: [bucket(value)] });
      const [req] = await execute();
      // 1h over 256 points rounds to 10s, as with no Step Value at all.
      expect(req.step).toBe("10s");
      expect(state.errorDetail.message).toBe("");
    },
  );

  it("lists a variable used only in Step Value with the query's variables", async () => {
    const { execute, state } = setup({ panelStep: "$bucket", variables: [bucket("5m")] });
    await execute();
    expect(state.metadata.queries[0].variables).toContainEqual({
      type: "variable",
      name: "bucket",
      value: "5m",
    });
  });

  it("sends a literal Step Value trimmed, with no check of its own", async () => {
    const { execute } = setup({ panelStep: " 2m " });
    expect((await execute())[0].step).toBe("2m");
  });
});
