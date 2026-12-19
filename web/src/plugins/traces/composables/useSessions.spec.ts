// Copyright 2026 OpenObserve Inc.
//
// @vitest-environment jsdom

// ---------------------------------------------------------------------------
// vi.mock() calls MUST be hoisted above imports.
// ---------------------------------------------------------------------------

const mockSessionsList = vi.fn();
const mockSessionsDetails = vi.fn();
const mockExecuteQuery = vi.fn();
const mockCancelAll = vi.fn();
const mockRunCancellable = vi.fn(
  (
    request: (ctx: { signal: AbortSignal; traceparent: string }) => Promise<unknown>,
    { signal }: { signal: AbortSignal },
  ) => request({ signal, traceparent: "00-tp" }),
);
const mockStoreState = {
  selectedOrganization: { identifier: "test-org" },
  zoConfig: { sql_base64_enabled: false },
};

vi.mock("@/services/sessions", () => ({
  default: {
    list: (...args: any[]) => mockSessionsList(...args),
    details: (...args: any[]) => mockSessionsDetails(...args),
  },
}));

vi.mock("./useLLMStreamQuery", () => ({
  useLLMStreamQuery: vi.fn(() => ({
    executeQuery: mockExecuteQuery,
    runCancellable: mockRunCancellable,
    cancelAll: mockCancelAll,
  })),
  isCancelledRequest: (e: { name?: string } | null) => e?.name === "CanceledError",
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({ state: mockStoreState })),
}));

vi.mock("@/utils/zincutils", () => ({
  b64EncodeUnicode: vi.fn((s: string) => `b64(${s})`),
}));

// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  useSessions,
  chunkTurnsBySpans,
  clearTurnDetailCache,
  PartialSpansError,
  PartialToolHotspotsError,
  SESSION_TURNS_PAGE_SIZE,
} from "./useSessions";
import { purgeAllQueries } from "@/composables/query/queryClient";

beforeEach(() => {
  vi.clearAllMocks();
  clearTurnDetailCache();
  // List state is a module-scoped singleton (it survives the component
  // unmount/remount cycle in the app). Reset it between tests so each starts
  // from a clean slate.
  const s = useSessions();
  s.sessions.value = [];
  s.total.value = 0;
  s.hasMore.value = false;
  s.loading.value = false;
  s.error.value = null;
  s.hasLoadedOnce.value = false;
  s.lastRunAt.value = null;
  s.loadedOrg.value = null;
  s.loadedStartTime.value = null;
  s.loadedEndTime.value = null;
  s.loadedStream.value = null;
  s.loadedAgentFilter.value = null;
  s.currentPage.value = 1;
  s.rowsPerPage.value = 20;
  s.searchFilter.value = "";
  s.sortBy.value = "end_time";
  s.sortOrder.value = "desc";
  s.agents.value = [];
  s.agentsLoaded.value = false;
});

// ---------------------------------------------------------------------------
// fetchPage
// ---------------------------------------------------------------------------

describe("useSessions — fetchPage: loading state", () => {
  it("sets loading=true during fetch and false after", async () => {
    mockSessionsList.mockImplementation(() => {
      return Promise.resolve({ data: { hits: [], total: 0 } });
    });

    const { loading, fetchPage } = useSessions();
    const p = fetchPage("stream", 1000, 2000, 0, 25);
    // loading becomes true synchronously after the call starts
    expect(loading.value).toBe(true);
    await p;
    expect(loading.value).toBe(false);
  });
});

describe("useSessions — fetchPage: field mapping", () => {
  it("maps all API response fields to SessionRow correctly", async () => {
    const hit = {
      session_id: "sess-abc",
      start_time: "1700000000000000000",
      end_time: "1700001000000000000",
      duration: "1000000000",
      trace_count: "5",
      gen_ai_usage_input_tokens: "100",
      gen_ai_usage_output_tokens: "200",
      gen_ai_usage_total_tokens: "300",
      gen_ai_usage_cost: "0.0042",
      gen_ai_usage_cache_read_input_tokens: "70",
      gen_ai_usage_cache_creation_input_tokens: "10",
      gen_ai_usage_cost_cache_read_input: "0.00007",
      gen_ai_usage_cost_cache_creation_input: "0.00002",
      gen_ai_usage_cost_estimated_without_cache: "0.0012",
      gen_ai_usage_cost_cache_read_savings: "0.00063",
      gen_ai_usage_cost_net_cache_impact: "0.00061",
      error_count: "0",
    };
    mockSessionsList.mockResolvedValue({ data: { hits: [hit], total: 1 } });

    const { sessions, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25);

    expect(sessions.value).toHaveLength(1);
    const row = sessions.value[0];
    expect(row.sessionId).toBe("sess-abc");
    expect(row.firstSeenNanos).toBe(1700000000000000000);
    expect(row.durationNanos).toBe(1000000000);
    expect(row.turns).toBe(5);
    expect(row.inputTokens).toBe(100);
    expect(row.outputTokens).toBe(200);
    expect(row.tokens).toBe(300);
    expect(row.cost).toBeCloseTo(0.0042);
    expect(row.cacheReadInputTokens).toBe(70);
    expect(row.cacheCreationInputTokens).toBe(10);
    expect(row.cacheReadInputCost).toBeCloseTo(0.00007);
    expect(row.cacheCreationInputCost).toBeCloseTo(0.00002);
    expect(row.estimatedCostWithoutCache).toBeCloseTo(0.0012);
    expect(row.cacheReadSavings).toBeCloseTo(0.00063);
    expect(row.netCacheImpact).toBeCloseTo(0.00061);
    expect(row.errorCount).toBe(0);
  });

  it("status='error' when error_count > 0", async () => {
    const hit = {
      session_id: "s1",
      start_time: 1000,
      end_time: 2000,
      duration: 1000,
      trace_count: 1,
      gen_ai_usage_input_tokens: 0,
      gen_ai_usage_output_tokens: 0,
      gen_ai_usage_total_tokens: 0,
      gen_ai_usage_cost: 0,
      error_count: 3,
    };
    mockSessionsList.mockResolvedValue({ data: { hits: [hit], total: 1 } });

    const { sessions, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25);

    expect(sessions.value[0].status).toBe("error");
    expect(sessions.value[0].errorCount).toBe(3);
  });

  it("status='ok' when error_count is 0", async () => {
    const hit = {
      session_id: "s2",
      start_time: 1000,
      end_time: 2000,
      duration: 1000,
      trace_count: 1,
      gen_ai_usage_input_tokens: 0,
      gen_ai_usage_output_tokens: 0,
      gen_ai_usage_total_tokens: 0,
      gen_ai_usage_cost: 0,
      error_count: 0,
    };
    mockSessionsList.mockResolvedValue({ data: { hits: [hit], total: 1 } });

    const { sessions, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25);

    expect(sessions.value[0].status).toBe("ok");
  });

  it("sets total from body.total", async () => {
    mockSessionsList.mockResolvedValue({ data: { hits: [], total: 42 } });

    const { total, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25);

    expect(total.value).toBe(42);
  });

  it("tracks whether another page exists", async () => {
    mockSessionsList.mockResolvedValue({
      data: { hits: [], total: 21, has_more: true },
    });

    const { total, hasMore, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 20);

    expect(total.value).toBe(21);
    expect(hasMore.value).toBe(true);
  });

  it("drops the last page's rows and count when a read fails, so the pager matches the error", async () => {
    mockSessionsList.mockResolvedValueOnce({
      data: { hits: [{ session_id: "s1" }], total: 21, has_more: true },
    });
    const { sessions, total, hasMore, error, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 20);
    expect(total.value).toBe(21);

    mockSessionsList.mockRejectedValueOnce({ response: { status: 400, data: { message: "bad" } } });
    await fetchPage("stream", 1000, 2000, 0, 20);

    expect(error.value).toBe("bad");
    expect(sessions.value).toEqual([]);
    expect(total.value).toBe(0);
    expect(hasMore.value).toBe(false);
  });

  it("sets hasLoadedOnce=true after successful fetch", async () => {
    mockSessionsList.mockResolvedValue({ data: { hits: [], total: 0 } });

    const { hasLoadedOnce, fetchPage } = useSessions();
    expect(hasLoadedOnce.value).toBe(false);
    await fetchPage("stream", 1000, 2000, 0, 25);
    expect(hasLoadedOnce.value).toBe(true);
  });

  it("passes an empty filter to the list API by default", async () => {
    mockSessionsList.mockResolvedValue({ data: { hits: [], total: 0 } });

    const { fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25);

    expect(mockSessionsList).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: "test-org",
        streamName: "stream",
        startTime: 1000,
        endTime: 2000,
        page: 0,
        pageSize: 25,
        filter: "",
      }),
    );
  });

  it("passes the supplied filter to the list API", async () => {
    mockSessionsList.mockResolvedValue({ data: { hits: [], total: 0 } });
    const filter = `gen_ai_agent_id = 'agent-1'`;

    const { fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25, filter);

    expect(mockSessionsList).toHaveBeenCalledWith(expect.objectContaining({ filter }));
  });
});

describe("useSessions — fetchPage: sorting", () => {
  it("sends the selected server sort with every page request", async () => {
    mockSessionsList.mockResolvedValue({ data: { hits: [], total: 0, has_more: false } });
    const { sortBy, sortOrder, fetchPage } = useSessions();
    sortBy.value = "trace_count";
    sortOrder.value = "asc";

    await fetchPage("stream", 1000, 2000, 2, 25);

    expect(mockSessionsList).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 2,
        sortBy: "trace_count",
        sortOrder: "asc",
      }),
    );
  });
});

describe("useSessions — fetchPage: filters", () => {
  it("sends the applied filter with the page request", async () => {
    mockSessionsList.mockResolvedValue({ data: { hits: [], total: 0 } });
    const { fetchPage } = useSessions();
    const filter = "user_id = 'qa-u1'";
    await fetchPage("stream", 1000, 2000, 0, 25, filter);
    expect(mockSessionsList).toHaveBeenCalledWith(expect.objectContaining({ filter }));
  });

  it("drops a late response from a superseded run (last request wins)", async () => {
    let resolveFirst!: (v: any) => void;
    const first = new Promise((r) => (resolveFirst = r));
    mockSessionsList
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce({
        data: { hits: [{ session_id: "second" }], total: 1, has_more: false },
      });

    const { sessions, loading, fetchPage } = useSessions();
    const p1 = fetchPage("stream", 1000, 2000, 0, 25, "user_id = 'a'");
    const p2 = fetchPage("stream", 1000, 2000, 0, 25, "user_id = 'ab'");
    await p2;
    expect(sessions.value.map((r) => r.sessionId)).toEqual(["second"]);
    expect(loading.value).toBe(false);

    resolveFirst({ data: { hits: [{ session_id: "first" }], total: 1, has_more: false } });
    await p1;
    expect(sessions.value.map((r) => r.sessionId)).toEqual(["second"]);
  });

  it("ignores an error from a superseded run", async () => {
    let rejectFirst!: (e: any) => void;
    const first = new Promise((_, r) => (rejectFirst = r));
    mockSessionsList
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce({ data: { hits: [], total: 0, has_more: false } });

    const { error, fetchPage } = useSessions();
    const p1 = fetchPage("stream", 1000, 2000, 0, 25);
    const p2 = fetchPage("stream", 1000, 2000, 0, 25);
    await p2;
    rejectFirst(new Error("boom"));
    await p1;
    expect(error.value).toBeNull();
  });

  it("sends the list request with its own trace id, so Cancel can stop it on the server", async () => {
    mockSessionsList.mockResolvedValue({ data: { hits: [], total: 0 } });
    await useSessions().fetchPage("stream", 1000, 2000, 0, 25);
    expect(mockRunCancellable).toHaveBeenCalledWith(expect.any(Function), {
      onServer: true,
      signal: expect.any(AbortSignal),
    });
    expect(mockSessionsList).toHaveBeenCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal), traceparent: "00-tp" }),
    );
  });

  it("Cancel drops the in-flight list and keeps the rows already shown", async () => {
    mockSessionsList.mockResolvedValueOnce({
      data: { hits: [{ session_id: "kept" }], total: 1, has_more: false },
    });
    const s = useSessions();
    await s.fetchPage("stream", 1000, 2000, 0, 25);
    let resolveLate!: (v: unknown) => void;
    mockSessionsList.mockImplementationOnce(() => new Promise((r) => (resolveLate = r)));
    const late = s.fetchPage("stream", 1000, 2000, 0, 25);
    expect(s.loading.value).toBe(true);

    s.cancelAll();
    expect(s.loading.value).toBe(false);
    expect(mockCancelAll).toHaveBeenCalledTimes(1);
    resolveLate({ data: { hits: [{ session_id: "late" }], total: 1, has_more: false } });
    await late;
    expect(s.sessions.value.map((r) => r.sessionId)).toEqual(["kept"]);
  });

  it("does not report an aborted list request as an error", async () => {
    mockSessionsList.mockRejectedValueOnce(
      Object.assign(new Error("canceled"), { name: "CanceledError" }),
    );
    const s = useSessions();
    await s.fetchPage("stream", 1000, 2000, 0, 25);
    expect(s.error.value).toBeNull();
    expect(s.loading.value).toBe(false);
  });
});

describe("useSessions — fetchPage: error handling", () => {
  it("sets error ref on API failure with server message", async () => {
    mockSessionsList.mockRejectedValue({
      response: { data: { message: "server error msg" } },
    });

    const { error, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25);

    expect(error.value).toBe("server error msg");
  });

  it("falls back to error field when message is missing", async () => {
    mockSessionsList.mockRejectedValue({
      response: { data: { error: "some error" } },
    });

    const { error, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25);

    expect(error.value).toBe("some error");
  });

  it("falls back to e.message when response data is empty", async () => {
    mockSessionsList.mockRejectedValue(new Error("network failure"));

    const { error, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25);

    expect(error.value).toBe("network failure");
  });

  it("loading is false after error", async () => {
    mockSessionsList.mockRejectedValue(new Error("fail"));

    const { loading, fetchPage } = useSessions();
    await fetchPage("stream", 1000, 2000, 0, 25);

    expect(loading.value).toBe(false);
  });
});

describe("useSessions — fetchPage: early return guards", () => {
  it("does nothing when streamName is empty", async () => {
    const { fetchPage } = useSessions();
    await fetchPage("", 1000, 2000, 0, 25);
    expect(mockSessionsList).not.toHaveBeenCalled();
  });

  it("does nothing when startTime is 0/falsy", async () => {
    const { fetchPage } = useSessions();
    await fetchPage("stream", 0, 2000, 0, 25);
    expect(mockSessionsList).not.toHaveBeenCalled();
  });

  it("does nothing when endTime is 0/falsy", async () => {
    const { fetchPage } = useSessions();
    await fetchPage("stream", 1000, 0, 0, 25);
    expect(mockSessionsList).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// fetchSession
// ---------------------------------------------------------------------------

describe("useSessions — fetchSession: early return guards", () => {
  it("returns { detail: null, traces: [] } when streamName is missing", async () => {
    const { fetchSession } = useSessions();
    const result = await fetchSession("", "session-id", 1000, 2000);
    expect(result).toEqual({ detail: null, traces: [], hasOlder: false });
    expect(mockSessionsDetails).not.toHaveBeenCalled();
  });

  it("returns { detail: null, traces: [] } when sessionId is missing", async () => {
    const { fetchSession } = useSessions();
    const result = await fetchSession("stream", "", 1000, 2000);
    expect(result).toEqual({ detail: null, traces: [], hasOlder: false });
  });

  it("returns { detail: null, traces: [] } when startTime is 0", async () => {
    const { fetchSession } = useSessions();
    const result = await fetchSession("stream", "session-id", 0, 2000);
    expect(result).toEqual({ detail: null, traces: [], hasOlder: false });
  });

  it("returns { detail: null, traces: [] } when endTime is 0", async () => {
    const { fetchSession } = useSessions();
    const result = await fetchSession("stream", "session-id", 1000, 0);
    expect(result).toEqual({ detail: null, traces: [], hasOlder: false });
  });
});

describe("useSessions — fetchSession: empty API response", () => {
  it("returns { detail: null, traces: [] } when API returns no hits", async () => {
    mockSessionsDetails.mockResolvedValue({ data: { hits: [], total: 0 } });

    const { fetchSession } = useSessions();
    const result = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(result).toEqual({ detail: null, traces: [], hasOlder: false });
  });

  it("calls the session details API with the session id and time range", async () => {
    mockSessionsDetails.mockResolvedValue({ data: { hits: [], total: 0 } });

    const { fetchSession } = useSessions();
    await fetchSession("stream", "sess-1", 1000, 2000);

    expect(mockSessionsDetails).toHaveBeenCalledWith({
      orgId: "test-org",
      streamName: "stream",
      sessionId: "sess-1",
      startTime: 1000,
      endTime: 2000,
      from: 0,
      size: 1000,
      preview: true,
      signal: expect.any(AbortSignal),
      traceparent: "00-tp",
    });
  });
});

describe("useSessions — fetchSession: trace row mapping", () => {
  const makeStreamHit = (overrides: Record<string, any> = {}) => ({
    trace_id: "trace-abc",
    start_time: "1000000000",
    end_time: "2000000000",
    duration: "1000000",
    spans: [10, 0],
    service_name: [{ service_name: "my-service", count: 1, duration: 500 }],
    gen_ai_usage_input_tokens: "50",
    gen_ai_usage_output_tokens: "100",
    gen_ai_usage_total_tokens: "150",
    gen_ai_usage_cost: "0.001",
    gen_ai_response_model: "gpt-4",
    gen_ai_request_model: null,
    ...overrides,
  });

  function setupDetailsMock(hits: any[]) {
    mockSessionsDetails.mockResolvedValue({ data: { hits, total: hits.length } });
  }

  it("maps trace_id → traceId", async () => {
    setupDetailsMock([makeStreamHit()]);
    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(traces[0].traceId).toBe("trace-abc");
  });

  it("maps start_time → startTimeMicros (stored as nanos)", async () => {
    setupDetailsMock([makeStreamHit({ start_time: "5000000000" })]);
    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(traces[0].startTimeMicros).toBe(5000000000);
  });

  it("maps gen_ai_usage_input_tokens → inputTokens", async () => {
    setupDetailsMock([makeStreamHit({ gen_ai_usage_input_tokens: "75" })]);
    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(traces[0].inputTokens).toBe(75);
  });

  it("maps gen_ai_usage_output_tokens → outputTokens", async () => {
    setupDetailsMock([makeStreamHit({ gen_ai_usage_output_tokens: "125" })]);
    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(traces[0].outputTokens).toBe(125);
  });

  it("maps gen_ai_usage_total_tokens → tokens", async () => {
    setupDetailsMock([makeStreamHit({ gen_ai_usage_total_tokens: "200" })]);
    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(traces[0].tokens).toBe(200);
  });

  it("maps gen_ai_usage_cost → cost", async () => {
    setupDetailsMock([makeStreamHit({ gen_ai_usage_cost: "0.0099" })]);
    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(traces[0].cost).toBeCloseTo(0.0099);
  });

  it("maps a plain-text input AnyValue to the turn preview", async () => {
    setupDetailsMock([makeStreamHit({ gen_ai_input_messages: "hello" })]);
    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(traces[0].turnUserMessage).toBe("hello");
  });

  it("status='error' when spans[1] (error_count) > 0", async () => {
    setupDetailsMock([makeStreamHit({ spans: [5, 2] })]);
    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(traces[0].status).toBe("error");
    expect(traces[0].errorCount).toBe(2);
  });

  it("status='ok' when spans[1] is 0", async () => {
    setupDetailsMock([makeStreamHit({ spans: [5, 0] })]);
    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);
    expect(traces[0].status).toBe("ok");
    expect(traces[0].errorCount).toBe(0);
  });
});

describe("useSessions — fetchSession: sorting", () => {
  it("sorts traces chronologically by start_time (oldest first)", async () => {
    const hits = [
      {
        trace_id: "newer",
        start_time: "3000000000",
        end_time: "4000000000",
        spans: [1, 0],
        service_name: [],
        gen_ai_usage_input_tokens: 0,
        gen_ai_usage_output_tokens: 0,
        gen_ai_usage_total_tokens: 0,
        gen_ai_usage_cost: 0,
      },
      {
        trace_id: "older",
        start_time: "1000000000",
        end_time: "2000000000",
        spans: [1, 0],
        service_name: [],
        gen_ai_usage_input_tokens: 0,
        gen_ai_usage_output_tokens: 0,
        gen_ai_usage_total_tokens: 0,
        gen_ai_usage_cost: 0,
      },
    ];

    mockSessionsDetails.mockResolvedValue({ data: { hits, total: hits.length } });

    const { fetchSession } = useSessions();
    const { traces } = await fetchSession("stream", "sess-1", 1000, 2000);

    expect(traces[0].traceId).toBe("older");
    expect(traces[1].traceId).toBe("newer");
  });
});

describe("useSessions — fetchSession: SessionDetail derivation", () => {
  function setupDetailsMock(hits: any[]) {
    mockSessionsDetails.mockResolvedValue({ data: { hits, total: hits.length } });
  }

  it("sums inputTokens, outputTokens, tokens, cost across traces", async () => {
    const hits = [
      {
        trace_id: "t1",
        start_time: "1000",
        end_time: "2000",
        spans: [1, 0],
        service_name: [],
        gen_ai_usage_input_tokens: 10,
        gen_ai_usage_output_tokens: 20,
        gen_ai_usage_total_tokens: 30,
        gen_ai_usage_cost: 0.001,
      },
      {
        trace_id: "t2",
        start_time: "2000",
        end_time: "3000",
        spans: [1, 0],
        service_name: [],
        gen_ai_usage_input_tokens: 5,
        gen_ai_usage_output_tokens: 15,
        gen_ai_usage_total_tokens: 20,
        gen_ai_usage_cost: 0.002,
      },
    ];
    setupDetailsMock(hits);

    const { fetchSession } = useSessions();
    const { detail } = await fetchSession("stream", "sess-1", 1000, 5000);

    expect(detail).not.toBeNull();
    expect(detail!.inputTokens).toBe(15);
    expect(detail!.outputTokens).toBe(35);
    expect(detail!.tokens).toBe(50);
    expect(detail!.cost).toBeCloseTo(0.003);
  });

  it("detail status='error' when any trace has errorCount > 0", async () => {
    const hits = [
      {
        trace_id: "t1",
        start_time: "1000",
        end_time: "2000",
        spans: [1, 2], // error
        service_name: [],
        gen_ai_usage_input_tokens: 0,
        gen_ai_usage_output_tokens: 0,
        gen_ai_usage_total_tokens: 0,
        gen_ai_usage_cost: 0,
      },
      {
        trace_id: "t2",
        start_time: "2000",
        end_time: "3000",
        spans: [1, 0],
        service_name: [],
        gen_ai_usage_input_tokens: 0,
        gen_ai_usage_output_tokens: 0,
        gen_ai_usage_total_tokens: 0,
        gen_ai_usage_cost: 0,
      },
    ];
    setupDetailsMock(hits);

    const { fetchSession } = useSessions();
    const { detail } = await fetchSession("stream", "sess-1", 1000, 5000);

    expect(detail!.status).toBe("error");
    expect(detail!.errorCount).toBe(2);
  });

  it("detail status='ok' when no traces have errors", async () => {
    const hits = [
      {
        trace_id: "t1",
        start_time: "1000",
        end_time: "2000",
        spans: [1, 0],
        service_name: [],
        gen_ai_usage_input_tokens: 0,
        gen_ai_usage_output_tokens: 0,
        gen_ai_usage_total_tokens: 0,
        gen_ai_usage_cost: 0,
      },
    ];
    setupDetailsMock(hits);

    const { fetchSession } = useSessions();
    const { detail } = await fetchSession("stream", "sess-1", 1000, 5000);

    expect(detail!.status).toBe("ok");
  });

  it("turns count equals number of trace rows", async () => {
    const hits = [
      {
        trace_id: "t1",
        start_time: "1000",
        end_time: "2000",
        spans: [1, 0],
        service_name: [],
        gen_ai_usage_input_tokens: 0,
        gen_ai_usage_output_tokens: 0,
        gen_ai_usage_total_tokens: 0,
        gen_ai_usage_cost: 0,
      },
      {
        trace_id: "t2",
        start_time: "2000",
        end_time: "3000",
        spans: [1, 0],
        service_name: [],
        gen_ai_usage_input_tokens: 0,
        gen_ai_usage_output_tokens: 0,
        gen_ai_usage_total_tokens: 0,
        gen_ai_usage_cost: 0,
      },
    ];
    setupDetailsMock(hits);

    const { fetchSession } = useSessions();
    const { detail } = await fetchSession("stream", "sess-1", 1000, 5000);

    expect(detail!.turns).toBe(2);
  });

  it("uses the first non-empty user ID returned by the detail API", async () => {
    const hits = [
      {
        trace_id: "t1",
        start_time: "1000",
        end_time: "2000",
        spans: [1, 0],
        service_name: [],
        user_ids: ["", "user-a", "user-b"],
        gen_ai_usage_input_tokens: 0,
        gen_ai_usage_output_tokens: 0,
        gen_ai_usage_total_tokens: 0,
        gen_ai_usage_cost: 0,
      },
      {
        trace_id: "t2",
        start_time: "2000",
        end_time: "3000",
        spans: [1, 0],
        service_name: [],
        user_ids: ["user-c"],
        gen_ai_usage_input_tokens: 0,
        gen_ai_usage_output_tokens: 0,
        gen_ai_usage_total_tokens: 0,
        gen_ai_usage_cost: 0,
      },
    ];
    setupDetailsMock(hits);

    const { fetchSession } = useSessions();
    const { detail } = await fetchSession("stream", "sess-1", 1000, 5000);

    expect(detail!.userId).toBe("user-a");
  });
});

// ---------------------------------------------------------------------------
// fetchSessionSpans
// ---------------------------------------------------------------------------

describe("useSessions — fetchSessionSpans", () => {
  it("uses the canonical tool name field without legacy tool fields", async () => {
    mockExecuteQuery.mockResolvedValue([{ span_id: "span-1" }]);

    const { fetchSessionSpans } = useSessions();
    const result = await fetchSessionSpans(
      "default",
      [{ traceId: "trace-1", spanCount: 3 }],
      1000,
      2000,
    );

    const sql = mockExecuteQuery.mock.calls[0][0] as string;
    expect(sql).toContain("gen_ai_tool_name");
    expect(sql).not.toMatch(/\btool_name\b/);
    expect(sql).not.toContain("tool_args");
    expect(mockExecuteQuery).toHaveBeenCalledWith(sql, 1000, 2000, "traces", {
      rejectIncomplete: true,
    });
    expect(result).toEqual([{ span_id: "span-1" }]);
  });

  it("fetches the spans of every turn, the newest included, however long the session", async () => {
    // 300 turns of 10 spans: 3,000 spans, more than one query's LIMIT.
    const turns = Array.from({ length: 300 }, (_, i) => ({
      traceId: `t${String(i).padStart(4, "0")}`,
      spanCount: 10,
    }));
    const spanCounts = new Map(turns.map((t) => [t.traceId, t.spanCount]));
    mockExecuteQuery.mockImplementation(async (sql: string) => {
      const ids = [...sql.matchAll(/'(t\d{4})'/g)].map((m) => m[1]);
      const limit = Number(/LIMIT (\d+)/.exec(sql)![1]);
      // Each query must have room for all of its turns' spans.
      const spans = ids.reduce((sum, id) => sum + spanCounts.get(id)!, 0);
      expect(spans).toBeLessThanOrEqual(limit);
      return ids.map((id) => ({ trace_id: id }));
    });

    const { fetchSessionSpans } = useSessions();
    const rows = await fetchSessionSpans("default", turns, 1000, 2000);

    expect(mockExecuteQuery.mock.calls.length).toBeGreaterThan(1);
    expect(rows.map((r) => r.trace_id)).toEqual(turns.map((t) => t.traceId));
  });
});

describe("useSessions — fetchSessionSpans when some queries fail", () => {
  const turns = [
    { traceId: "t-a", spanCount: 1500 },
    { traceId: "t-b", spanCount: 1500 },
  ];

  it("returns the spans that loaded and names only the turns whose query failed", async () => {
    mockExecuteQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("'t-a'")) throw new Error("500");
      return [{ trace_id: "t-b" }];
    });
    const { fetchSessionSpans } = useSessions();
    const error = await fetchSessionSpans("default", turns, 1000, 2000).catch((e) => e);
    expect(error).toBeInstanceOf(PartialSpansError);
    expect(error.rows).toEqual([{ trace_id: "t-b" }]);
    expect(error.failedTraceIds).toEqual(["t-a"]);
  });

  it("rejects with the query's own error when every query fails", async () => {
    const cause = new Error("500");
    mockExecuteQuery.mockRejectedValue(cause);
    const { fetchSessionSpans } = useSessions();
    await expect(fetchSessionSpans("default", turns, 1000, 2000)).rejects.toBe(cause);
  });
});

describe("chunkTurnsBySpans", () => {
  it("gives a turn larger than the budget a query of its own, with room for all its spans", () => {
    const chunks = chunkTurnsBySpans(
      [
        { traceId: "a", spanCount: 5 },
        { traceId: "big", spanCount: 50 },
        { traceId: "b", spanCount: 5 },
      ],
      20,
    );
    expect(chunks).toEqual([
      { traceIds: ["a"], limit: 20 },
      { traceIds: ["big"], limit: 50 },
      { traceIds: ["b"], limit: 20 },
    ]);
  });
});

describe("useSessions — fetchSession: paging long sessions", () => {
  const hit = (n: number) => ({
    trace_id: `trace-${n}`,
    start_time: String(n * 1000),
    end_time: String(n * 1000 + 10),
    spans: [2, n % 2],
    service_name: [],
    user_ids: [],
  });
  // The API pages newest first: page `from`/`size` of turns N..1.
  function sessionOf(turnCount: number) {
    const newestFirst = Array.from({ length: turnCount }, (_, i) => hit(turnCount - i));
    mockSessionsDetails.mockImplementation(async ({ from, size }) => ({
      data: { hits: newestFirst.slice(from, from + size), total: turnCount },
    }));
  }

  it("reports the session's turn count and that older turns remain", async () => {
    sessionOf(SESSION_TURNS_PAGE_SIZE + 100);
    const { fetchSession } = useSessions();
    const { detail, traces, hasOlder } = await fetchSession("stream", "s", 1000, 2000);

    expect(mockSessionsDetails).toHaveBeenCalledWith(
      expect.objectContaining({ from: 0, size: SESSION_TURNS_PAGE_SIZE }),
    );
    expect(traces).toHaveLength(SESSION_TURNS_PAGE_SIZE);
    // The newest turns are the ones loaded.
    expect(traces[0].traceId).toBe("trace-101");
    expect(traces.at(-1)!.traceId).toBe(`trace-${SESSION_TURNS_PAGE_SIZE + 100}`);
    expect(detail!.turns).toBe(SESSION_TURNS_PAGE_SIZE + 100);
    expect(hasOlder).toBe(true);
  });

  it("loads the older page before the loaded turns and rolls up all of them", async () => {
    sessionOf(SESSION_TURNS_PAGE_SIZE + 100);
    const { fetchSession } = useSessions();
    const first = await fetchSession("stream", "s", 1000, 2000);
    const older = await fetchSession("stream", "s", 1000, 2000, first.traces);

    expect(mockSessionsDetails).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: SESSION_TURNS_PAGE_SIZE }),
    );
    expect(older.traces).toHaveLength(SESSION_TURNS_PAGE_SIZE + 100);
    expect(older.traces[0].traceId).toBe("trace-1");
    expect(older.hasOlder).toBe(false);
    // Odd-numbered turns carry one error span.
    expect(older.detail!.errorCount).toBe((SESSION_TURNS_PAGE_SIZE + 100) / 2);
    expect(older.detail!.firstSeenMicros).toBe(1000);
  });

  it("keeps one copy of a turn an older page repeats", async () => {
    sessionOf(SESSION_TURNS_PAGE_SIZE + 100);
    const { fetchSession } = useSessions();
    const first = await fetchSession("stream", "s", 1000, 2000);
    // A new turn arrived: the next offset repeats the oldest loaded turn.
    sessionOf(SESSION_TURNS_PAGE_SIZE + 101);
    const older = await fetchSession("stream", "s", 1000, 2000, first.traces);

    const ids = older.traces.map((t) => t.traceId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(SESSION_TURNS_PAGE_SIZE + 100);
    expect(older.hasOlder).toBe(false);
  });

  // The session time index keeps ids of turns whose spans were deleted.
  it("counts only turns with data and finishes once the index's last page is read", async () => {
    const count = SESSION_TURNS_PAGE_SIZE + 100;
    const newestFirst = Array.from({ length: count }, (_, i) => count - i);
    mockSessionsDetails.mockImplementation(async ({ from, size }) => ({
      data: {
        hits: newestFirst
          .slice(from, from + size)
          .filter((n) => n <= 500 || n > 555) // turns 501–555 lost their spans
          .map(hit),
        total: count,
      },
    }));
    const { fetchSession } = useSessions();
    const first = await fetchSession("stream", "s", 1000, 2000);
    expect(first.hasOlder).toBe(true);
    expect(first.detail!.turns).toBe(count);

    const older = await fetchSession("stream", "s", 1000, 2000, first.traces);
    expect(older.traces).toHaveLength(count - 55);
    expect(older.detail!.turns).toBe(count - 55);
    expect(older.hasOlder).toBe(false);
  });

  it("stops offering older turns when a page comes back empty or adds no turn", async () => {
    const newest = Array.from({ length: SESSION_TURNS_PAGE_SIZE }, (_, i) => hit(5000 - i));
    for (const second of [[], newest.slice(-10)]) {
      mockSessionsDetails.mockReset();
      mockSessionsDetails.mockResolvedValueOnce({ data: { hits: newest, total: 5000 } });
      mockSessionsDetails.mockResolvedValueOnce({ data: { hits: second, total: 5000 } });
      const { fetchSession } = useSessions();
      const first = await fetchSession("stream", "s", 1000, 2000);
      expect(first.hasOlder).toBe(true);
      const older = await fetchSession("stream", "s", 1000, 2000, first.traces);
      expect(older.traces).toHaveLength(SESSION_TURNS_PAGE_SIZE);
      expect(older.detail!.turns).toBe(SESSION_TURNS_PAGE_SIZE);
      expect(older.hasOlder).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// cancelAll
// ---------------------------------------------------------------------------

describe("useSessions — cancelAll", () => {
  it("aborts superseded reads independently and stops both on Cancel", async () => {
    mockSessionsList.mockResolvedValue({ data: { hits: [] } });
    mockSessionsDetails.mockResolvedValue({ data: { hits: [] } });
    const s = useSessions();
    const first = s.fetchPage("stream", 1, 2, 0, 20);
    const detail = s.fetchSession("stream", "session", 1, 2);
    const second = s.fetchPage("stream", 3, 4, 0, 20);
    expect(mockSessionsList.mock.calls[0][0].signal.aborted).toBe(true);
    expect(mockSessionsDetails.mock.calls[0][0].signal.aborted).toBe(false);
    const newerDetail = s.fetchSession("stream", "session", 3, 4);
    expect(mockSessionsDetails.mock.calls[0][0].signal.aborted).toBe(true);
    expect(mockSessionsList.mock.calls[1][0].signal.aborted).toBe(false);
    s.cancelAll();
    expect(mockSessionsList.mock.calls[1][0].signal.aborted).toBe(true);
    expect(mockSessionsDetails.mock.calls[1][0].signal.aborted).toBe(true);
    await Promise.all([
      first,
      second,
      expect(detail).rejects.toMatchObject({ name: "AbortError" }),
      expect(newerDetail).rejects.toMatchObject({ name: "AbortError" }),
    ]);
    expect(s.error.value).toBeNull();
  });

  it("only stamps the successful list scope", async () => {
    mockSessionsList.mockResolvedValueOnce({ data: { hits: [] } });
    const s = useSessions();
    await s.fetchPage("stream", 1, 2, 0, 20, "agent = 'a'");
    mockSessionsList.mockRejectedValueOnce({ name: "CanceledError" });
    await s.fetchPage("other", 3, 4, 0, 20);
    expect([
      s.loadedStream.value,
      s.loadedStartTime.value,
      s.loadedEndTime.value,
      s.loadedAgentFilter.value,
    ]).toEqual(["stream", 1, 2, "agent = 'a'"]);
  });

  it("calls the underlying useLLMStreamQuery cancelAll", () => {
    const { cancelAll } = useSessions();
    cancelAll();
    expect(mockCancelAll).toHaveBeenCalledTimes(1);
  });
});

describe("useSessions — fetchTurnDetail lazy caching, dedupe & abort", () => {
  it("caches per traceId and deduplicates concurrent in-flight requests", async () => {
    let resolveQuery!: (rows: unknown[]) => void;
    mockExecuteQuery.mockReturnValueOnce(new Promise((r) => (resolveQuery = r)));

    const { fetchTurnDetail, clearTurnDetailCache } = useSessions();
    const p1 = fetchTurnDetail("default", "t-1", 1000, 2000);
    const p2 = fetchTurnDetail("default", "t-1", 1000, 2000);
    expect(mockExecuteQuery).toHaveBeenCalledTimes(1);

    resolveQuery([
      {
        span_id: "s1",
        trace_id: "t-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "hi" }]),
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "hello" }]),
      },
    ]);
    const [d1, d2] = await Promise.all([p1, p2]);
    expect(d1.userMessage?.content).toBe("hi");
    expect(d2.assistantMessage?.content).toBe("hello");
    expect(d1.spans).toHaveLength(1);

    // Re-expanding hits cache without another query.
    const d3 = await fetchTurnDetail("default", "t-1", 1000, 2000);
    expect(d3.assistantMessage?.content).toBe("hello");
    expect(mockExecuteQuery).toHaveBeenCalledTimes(1);

    // Cache invalidation or bypassCache re-fetches.
    clearTurnDetailCache();
    mockExecuteQuery.mockResolvedValueOnce([]);
    await fetchTurnDetail("default", "t-1", 1000, 2000);
    expect(mockExecuteQuery).toHaveBeenCalledTimes(2);
  });

  it("aborts in-flight turn detail fetches on cancelAll and caller AbortSignal", async () => {
    let capturedSignal: AbortSignal | undefined;
    mockExecuteQuery.mockImplementationOnce(
      (_sql: string, _s: number, _e: number, _t: string, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return new Promise((_res, rej) => {
          opts?.signal?.addEventListener("abort", () =>
            rej(new DOMException("Aborted", "AbortError")),
          );
        });
      },
    );

    const { fetchTurnDetail, cancelAll } = useSessions();
    const p = fetchTurnDetail("default", "t-abort", 1000, 2000);
    expect(capturedSignal?.aborted).toBe(false);
    cancelAll();
    expect(capturedSignal?.aborted).toBe(true);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keys cache by limit, rejects pre-aborted signals before lookup, and fences older fetches against bypassCache", async () => {
    mockExecuteQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const { fetchTurnDetail } = useSessions();
    await fetchTurnDetail("default", "t-lim", 1000, 2000, { limit: 50 });
    await fetchTurnDetail("default", "t-lim", 1000, 2000, { limit: 300 });
    expect(mockExecuteQuery).toHaveBeenCalledTimes(2);
    expect(mockExecuteQuery.mock.calls[0][4]).toMatchObject({ rejectIncomplete: true });

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      fetchTurnDetail("default", "t-lim", 1000, 2000, { limit: 50, signal: aborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    let resolveOlder!: (rows: unknown[]) => void;
    let resolveBypass!: (rows: unknown[]) => void;
    mockExecuteQuery
      .mockReturnValueOnce(new Promise((r) => (resolveOlder = r)))
      .mockReturnValueOnce(new Promise((r) => (resolveBypass = r)));

    const pOlder = fetchTurnDetail("default", "t-race", 1000, 2000);
    const pBypass = fetchTurnDetail("default", "t-race", 1000, 2000, { bypassCache: true });

    resolveBypass([
      {
        span_id: "s-new",
        trace_id: "t-race",
        gen_ai_operation_name: "chat",
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "fresh" }]),
      },
    ]);
    await pBypass;

    resolveOlder([
      {
        span_id: "s-old",
        trace_id: "t-race",
        gen_ai_operation_name: "chat",
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "stale" }]),
      },
    ]);
    await pOlder;

    const cached = await fetchTurnDetail("default", "t-race", 1000, 2000);
    expect(cached.assistantMessage?.content).toBe("fresh");

    purgeAllQueries();
    mockExecuteQuery.mockResolvedValueOnce([]);
    await fetchTurnDetail("default", "t-race", 1000, 2000);
    expect(mockExecuteQuery).toHaveBeenCalledTimes(5);
  });

  it("retries fetchTurnDetail without gen_ai_tool_name on structured missing-field error", async () => {
    mockExecuteQuery
      .mockRejectedValueOnce(new Error("Search field not found: gen_ai_tool_name"))
      .mockResolvedValueOnce([]);

    const { fetchTurnDetail } = useSessions();
    await fetchTurnDetail("my-stream", "t-no-tool-col", 1000, 2000);
    expect(mockExecuteQuery).toHaveBeenCalledTimes(2);
    expect(mockExecuteQuery.mock.calls[0][0]).toContain("gen_ai_tool_name");
    expect(mockExecuteQuery.mock.calls[1][0]).not.toContain("gen_ai_tool_name");
  });
});

describe("useSessions — fetchToolHotspots lightweight aggregate", () => {
  it("queries GROUP BY gen_ai_tool_name, trace_id over _search_stream without message blobs", async () => {
    mockExecuteQuery.mockResolvedValueOnce([
      {
        gen_ai_tool_name: "read_file",
        trace_id: "t-1",
        calls: 3,
        total_duration_us: 900,
        max_duration_us: 500,
      },
    ]);

    const { fetchToolHotspots } = useSessions();
    const rows = await fetchToolHotspots("default", ["t-1", "t-2"], 1000, 2000);
    const sql = mockExecuteQuery.mock.calls[0][0] as string;
    expect(sql).toContain("GROUP BY gen_ai_tool_name, trace_id");
    expect(sql).toContain("ORDER BY calls DESC, total_duration_us DESC");
    expect(sql).toContain("gen_ai_operation_name = 'execute_tool'");
    expect(sql).not.toContain("gen_ai_input_messages");
    expect(sql).not.toContain("gen_ai_output_messages");
    expect(mockExecuteQuery.mock.calls[0][4]).toMatchObject({ rejectIncomplete: true });
    expect(rows).toEqual([
      {
        toolName: "read_file",
        traceId: "t-1",
        calls: 3,
        totalDurationUs: 900,
        maxDurationUs: 500,
      },
    ]);
  });

  it("falls back cleanly on structured missing gen_ai_tool_name but rethrows unrelated schema errors", async () => {
    mockExecuteQuery.mockRejectedValueOnce(new Error("Search field not found: gen_ai_tool_name"));
    const { fetchToolHotspots } = useSessions();
    await expect(fetchToolHotspots("default", ["t-1"], 1000, 2000)).resolves.toEqual([]);

    clearTurnDetailCache();
    mockExecuteQuery.mockRejectedValueOnce(new Error("Schema error: type mismatch in duration"));
    await expect(fetchToolHotspots("default", ["t-1"], 1000, 2000)).rejects.toThrow(
      "type mismatch",
    );
  });

  it("preserves failed batch traceIds in PartialToolHotspotsError when a span-bounded batch fails", async () => {
    const turns = [
      { traceId: "t-a", spanCount: 1500 },
      { traceId: "t-b", spanCount: 1500 },
    ];
    mockExecuteQuery
      .mockResolvedValueOnce([
        {
          gen_ai_tool_name: "grep",
          trace_id: "t-a",
          calls: 2,
          total_duration_us: 200,
          max_duration_us: 100,
        },
      ])
      .mockRejectedValueOnce(new Error("500 batch fail"));

    const { fetchToolHotspots } = useSessions();
    await expect(fetchToolHotspots("default", turns, 1000, 2000)).rejects.toBeInstanceOf(
      PartialToolHotspotsError,
    );
  });

  it("does not misclassify an unrelated missing-field or column-type error referencing gen_ai_tool_name", async () => {
    mockExecuteQuery.mockRejectedValueOnce(
      new Error("No field named other_col. Valid fields are duration, gen_ai_tool_name"),
    );
    const { fetchToolHotspots } = useSessions();
    await expect(fetchToolHotspots("default", ["t-1"], 1000, 2000)).rejects.toThrow("other_col");

    mockExecuteQuery.mockRejectedValueOnce(
      new Error("Column 'gen_ai_tool_name' has incompatible types"),
    );
    await expect(fetchToolHotspots("default", ["t-1"], 1000, 2000)).rejects.toThrow(
      "incompatible types",
    );
  });

  it("keeps gen_ai_input_messages out of fetchSessionCacheMetadata WHERE and rejects partial batch failures", async () => {
    mockExecuteQuery.mockResolvedValueOnce([]);
    const { fetchSessionCacheMetadata } = useSessions();
    await fetchSessionCacheMetadata("default", [{ traceId: "t-1", spanCount: 5 }], 1000, 2000, [
      "gen_ai_usage_cache_read_input_tokens",
    ]);
    const sql = mockExecuteQuery.mock.calls[0][0] as string;
    expect(sql).not.toContain("gen_ai_input_messages");
    expect(sql).toContain("COALESCE(gen_ai_usage_total_tokens, 0) > 0");

    mockExecuteQuery
      .mockResolvedValueOnce([{ span_id: "s-1", trace_id: "t-a" }])
      .mockRejectedValueOnce(new Error("cache meta batch failed"));
    await expect(
      fetchSessionCacheMetadata(
        "default",
        [
          { traceId: "t-a", spanCount: 1500 },
          { traceId: "t-b", spanCount: 1500 },
        ],
        1000,
        2000,
        ["gen_ai_usage_cache_read_input_tokens"],
      ),
    ).rejects.toThrow("cache meta batch failed");
  });

  it("verifies fetchMatchingTurnIds against each candidate turn's full LLM spans to reject raw JSON keys and intermediate replies", async () => {
    // Stage 1 finds candidate t-1; Stage 2 fetches full LLM spans and rejects JSON key "role".
    mockExecuteQuery.mockResolvedValueOnce([{ trace_id: "t-1" }]).mockResolvedValueOnce([
      {
        span_id: "s-1",
        trace_id: "t-1",
        start_time: 100,
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "hello" }]),
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "world" }]),
      },
    ]);
    const { fetchMatchingTurnIds } = useSessions();
    await expect(fetchMatchingTurnIds("default", ["t-1"], "role", 1000, 2000)).resolves.toEqual([]);

    // Intermediate reply matches substring, but final assistant reply does not -> excluded.
    mockExecuteQuery.mockResolvedValueOnce([{ trace_id: "t-1" }]).mockResolvedValueOnce([
      {
        span_id: "s-1",
        trace_id: "t-1",
        start_time: 100,
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "hello" }]),
        gen_ai_output_messages: JSON.stringify([
          { role: "assistant", content: "intermediate-only" },
        ]),
      },
      {
        span_id: "s-2",
        trace_id: "t-1",
        start_time: 200,
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "hello" }]),
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "final-answer" }]),
      },
    ]);
    await expect(
      fetchMatchingTurnIds("default", ["t-1"], "intermediate-only", 1000, 2000),
    ).resolves.toEqual([]);

    // Final assistant reply matches -> included.
    mockExecuteQuery.mockResolvedValueOnce([{ trace_id: "t-1" }]).mockResolvedValueOnce([
      {
        span_id: "s-1",
        trace_id: "t-1",
        start_time: 100,
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "hello" }]),
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "secret-answer" }]),
      },
    ]);
    await expect(
      fetchMatchingTurnIds("default", ["t-1"], "secret-answer", 1000, 2000),
    ).resolves.toEqual(["t-1"]);
  });

  it("preserves limits above 2000 in fetchTurnDetail for very large turns", async () => {
    mockExecuteQuery.mockResolvedValueOnce([]);
    const { fetchTurnDetail } = useSessions();
    await fetchTurnDetail("default", "t-huge", 1000, 2000, { limit: 3500 });
    expect(mockExecuteQuery.mock.calls[0][0]).toContain("LIMIT 3500");
  });
});
