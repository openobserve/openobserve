// Copyright 2026 OpenObserve Inc.
//
// Tests for the thin SQL query runner used by LLM Insights panels.
// We mock the underlying streaming search (`useStreamingSearch`) so we
// can drive `data`/`error`/`complete` callbacks directly from each test
// and verify the resulting promise resolution + accumulation behaviour.

// @vitest-environment jsdom

// ---------------------------------------------------------------------------
// vi.mock() calls MUST be hoisted above imports.
// ---------------------------------------------------------------------------

const mockCancelStreamQuery = vi.fn();
const mockFetchQueryDataWithHttpStream = vi.fn();
const mockSearch = vi.hoisted(() => vi.fn());
const mockDeleteRunningQueries = vi.hoisted(() => vi.fn());
const mockConfig = vi.hoisted(() => ({ isEnterprise: "false" }));
const mockStoreState = {
  selectedOrganization: { identifier: "test-org" },
  zoConfig: { sql_base64_enabled: false },
};

vi.mock("@/composables/useStreamingSearch", () => ({
  default: vi.fn(() => ({
    fetchQueryDataWithHttpStream: mockFetchQueryDataWithHttpStream,
    cancelStreamQueryBasedOnRequestId: mockCancelStreamQuery,
  })),
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({ state: mockStoreState })),
}));

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { search: mockSearch, delete_running_queries: mockDeleteRunningQueries },
  });
});

vi.mock("@/aws-exports", () => ({ default: mockConfig }));

vi.mock("@/utils/zincutils", () => ({
  generateTraceContext: vi.fn(() => ({
    traceId: "trace-fixed-id",
    traceparent: "00-trace-fixed-id-span-01",
  })),
  b64EncodeUnicode: vi.fn((s: string) => `b64(${s})`),
}));

// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from "vitest";
import { IncompleteSearchError } from "@/utils/searchComplete";
import { isCancelledRequest, useLLMStreamQuery } from "./useLLMStreamQuery";
import { budgetSpend, type BudgetDef } from "@/utils/alerts/aiBudgets";

beforeEach(() => {
  vi.clearAllMocks();
  mockSearch.mockResolvedValue({ data: { hits: [] } });
  mockDeleteRunningQueries.mockResolvedValue({ data: [] });
  mockConfig.isEnterprise = "false";
  // Reset config to default for every test
  mockStoreState.zoConfig.sql_base64_enabled = false;
});

describe("isCancelledRequest", () => {
  it.each([
    { name: "AbortError" },
    { name: "CanceledError" },
    { code: "ERR_CANCELED" },
    { __CANCEL__: true },
  ])("recognizes %o", (error) => {
    expect(isCancelledRequest(error)).toBe(true);
  });

  it("keeps timeout failures visible", () => {
    expect(isCancelledRequest({ code: "ECONNABORTED" })).toBe(false);
  });
});

describe("useLLMStreamQuery — return shape", () => {
  it("exposes streaming, full-range, and cancellation APIs", () => {
    const api = useLLMStreamQuery();
    expect(typeof api.executeQuery).toBe("function");
    expect(typeof api.executeQueryOnce).toBe("function");
    expect(typeof api.cancelAll).toBe("function");
  });
});

describe("useLLMStreamQuery — executeQueryOnce", () => {
  it("runs one non-streamed full-range search and returns its hits", async () => {
    mockSearch.mockResolvedValueOnce({ data: { hits: [{ id: "latest" }] } });
    const { executeQueryOnce } = useLLMStreamQuery();

    await expect(executeQueryOnce("SELECT * FROM x LIMIT 25", 100, 200, "logs")).resolves.toEqual([
      { id: "latest" },
    ]);

    expect(mockSearch).toHaveBeenCalledWith({
      org_identifier: "test-org",
      query: {
        query: {
          sql: "SELECT * FROM x LIMIT 25",
          start_time: 100,
          end_time: 200,
          from: 0,
          size: 25,
        },
      },
      page_type: "logs",
      traceparent: "00-trace-fixed-id-span-01",
      cancel_by_traceparent: true,
      signal: expect.any(AbortSignal),
    });
  });

  it("preserves base64 encoding for full-range searches", async () => {
    mockStoreState.zoConfig.sql_base64_enabled = true;
    const { executeQueryOnce } = useLLMStreamQuery();

    await executeQueryOnce("SELECT 42", 1, 2);

    expect(mockSearch.mock.calls[0][0].query).toMatchObject({
      query: { sql: "b64(SELECT 42)" },
      encoding: "base64",
    });
  });
});

describe("useLLMStreamQuery — executeQuery: request envelope", () => {
  // The endpoint expects a specific shape (queryReq.query.{sql,start_time,end_time,from,size}).
  // Pin the exact field names so a future API rename forces a test update.
  it("sends the SQL with start/end timestamps in queryReq.query", () => {
    const { executeQuery } = useLLMStreamQuery();
    executeQuery("SELECT 1", 100, 200);

    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
    const [payload] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    expect(payload.queryReq.query.sql).toBe("SELECT 1");
    expect(payload.queryReq.query.start_time).toBe(100);
    expect(payload.queryReq.query.end_time).toBe(200);
    // The runner uses page-zero with a default size of 1000 when the SQL
    // doesn't specify a LIMIT — a generous safety net for time-series
    // panels that produce ~30 buckets max.
    expect(payload.queryReq.query.from).toBe(0);
    expect(payload.queryReq.query.size).toBe(1000);
  });

  // Sizing should honour the SQL's own LIMIT clause: a panel that says
  // `LIMIT 10` in its SQL doesn't want the backend to scan 1000 rows.
  it("derives `size` from the SQL's LIMIT clause when present", () => {
    const { executeQuery } = useLLMStreamQuery();
    executeQuery("SELECT * FROM x ORDER BY _timestamp DESC LIMIT 10", 1, 2);

    const [payload] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    expect(payload.queryReq.query.size).toBe(10);
  });

  // Latency raw query uses LIMIT 50000 — size must match so we don't
  // truncate the sample silently.
  it("supports large LIMIT values (e.g. latency raw query)", () => {
    const { executeQuery } = useLLMStreamQuery();
    executeQuery("SELECT duration FROM x LIMIT 50000", 1, 2);

    const [payload] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    expect(payload.queryReq.query.size).toBe(50000);
  });

  // The LIMIT match is case-insensitive — DataFusion accepts both.
  it("is case-insensitive when matching LIMIT", () => {
    const { executeQuery } = useLLMStreamQuery();
    executeQuery("select * from x limit 25", 1, 2);

    const [payload] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    expect(payload.queryReq.query.size).toBe(25);
  });

  // Without sql_base64_enabled, the SQL goes through verbatim.
  it("sends plain SQL when sql_base64_enabled is false (default)", () => {
    const { executeQuery } = useLLMStreamQuery();
    executeQuery("SELECT * FROM x", 1, 2);

    const [payload] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    expect(payload.queryReq.query.sql).toBe("SELECT * FROM x");
    // No `encoding` field on plain SQL path.
    expect(payload.queryReq.encoding).toBeUndefined();
  });

  // sql_base64_enabled=true triggers base64 encoding + an explicit
  // `encoding: "base64"` flag on the request.
  it("base64-encodes SQL when sql_base64_enabled is true", () => {
    mockStoreState.zoConfig.sql_base64_enabled = true;

    const { executeQuery } = useLLMStreamQuery();
    executeQuery("SELECT 42", 1, 2);

    const [payload] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    expect(payload.queryReq.query.sql).toBe("b64(SELECT 42)");
    expect(payload.queryReq.encoding).toBe("base64");
  });

  // The runner is hard-wired to the traces stream — these tags drive
  // server-side analytics and request routing.
  it("tags the request as type=search, pageType=traces, searchType=ui", () => {
    const { executeQuery } = useLLMStreamQuery();
    executeQuery("SELECT 1", 1, 2);

    const [payload] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    expect(payload.type).toBe("search");
    expect(payload.pageType).toBe("traces");
    expect(payload.searchType).toBe("ui");
  });

  // The org id is read from the (mocked) store at call time. Cancel
  // requests later use the same org id.
  it("includes the org identifier from the vuex store", () => {
    const { executeQuery } = useLLMStreamQuery();
    executeQuery("SELECT 1", 1, 2);

    const [payload] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    expect(payload.org_id).toBe("test-org");
  });

  // Each request gets a fresh trace ID — used to correlate cancel calls.
  it("generates a traceId for the request", () => {
    const { executeQuery } = useLLMStreamQuery();
    executeQuery("SELECT 1", 1, 2);

    const [payload] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    expect(payload.traceId).toBe("trace-fixed-id");
  });
});

describe("useLLMStreamQuery — executeQuery: hits accumulation", () => {
  // The streaming endpoint may deliver hits across multiple `data`
  // callbacks. The runner must concatenate all of them and return the
  // full list when `complete` fires.
  it("accumulates hits across multiple data callbacks", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("SELECT *", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.data(null, { content: { results: { hits: [{ a: 1 }] } } });
    callbacks.data(null, { content: { results: { hits: [{ a: 2 }] } } });
    callbacks.complete();

    await expect(promise).resolves.toEqual([{ a: 1 }, { a: 2 }]);
  });

  // An empty `data` payload (e.g. server pinging keepalive) shouldn't
  // contaminate the result.
  it("ignores data callbacks that carry zero hits", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("SELECT *", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.data(null, { content: { results: { hits: [] } } });
    callbacks.data(null, { content: { results: { hits: [{ a: 1 }] } } });
    callbacks.complete();

    await expect(promise).resolves.toEqual([{ a: 1 }]);
  });

  // Defensive: malformed responses (no `content` / `results`) shouldn't
  // throw — the runner just treats them as zero hits.
  it("treats malformed responses (missing content/results) as zero hits", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("SELECT *", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.data(null, {}); // no content
    callbacks.data(null, { content: {} }); // no results
    callbacks.complete();

    await expect(promise).resolves.toEqual([]);
  });

  // No data at all → empty array, not a rejection.
  it("resolves with empty array when no hits ever arrive", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("SELECT *", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.complete();

    await expect(promise).resolves.toEqual([]);
  });
});

describe("useLLMStreamQuery — executeQuery: error handling", () => {
  // useStreamingSearch wraps the server error body as `{ content: { ...body, trace_id }, type: "error" }`.
  const payload = { queryReq: { query: { sql: "BAD" } } };
  const wrapped = (body: Record<string, unknown>) => ({
    content: { ...body, trace_id: "trace-fixed-id" },
    type: "error",
  });

  // Error message follows the precedence: message → error → error_detail
  // → fallback string. This matches the streaming endpoint's variable
  // payload shapes.
  it("rejects with the server's `message` from the second handler argument", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("BAD", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.error(payload, wrapped({ message: "syntax error", status: 400, code: 42 }));

    await expect(promise).rejects.toThrow("syntax error");
  });

  it("falls back to `error` field when message is missing", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("BAD", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.error(payload, wrapped({ error: "internal" }));

    await expect(promise).rejects.toThrow("internal");
  });

  it("falls back to `error_detail` field when message and error are missing", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("BAD", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.error(payload, wrapped({ error_detail: "detail" }));

    await expect(promise).rejects.toThrow("detail");
  });

  it("uses generic fallback when all error fields are missing", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("BAD", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.error(payload, wrapped({}));

    await expect(promise).rejects.toThrow("Failed to fetch query data");
  });

  // The thrown Error preserves `.status`, `.code`, `.raw` so callers
  // can branch on them (e.g. detect schema-error vs network failure).
  it("attaches status / code / raw to the thrown Error", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("BAD", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    const raw = wrapped({ message: "x", status: 500, code: 99, error_detail: "boom" });
    callbacks.error(payload, raw);

    await expect(promise).rejects.toMatchObject({ status: 500, code: 99, raw });
  });
});

// A caller merging several searches must not take a partial one as every row.
describe("useLLMStreamQuery — executeQuery: incomplete answers", () => {
  const partialMeta = {
    type: "search_response_metadata",
    content: { results: { is_partial: true, hits: [] } },
  };
  const hits = { type: "search_response_hits", content: { results: { hits: [{ a: 1 }] } } };
  it.each([
    ["a partial result", [partialMeta, hits], { partial: false }],
    [
      "a result with a function error",
      [
        {
          type: "search_response_metadata",
          content: { results: { function_error: ["vrl"], hits: [] } },
        },
        hits,
      ],
      { partial: false },
    ],
    ["a body cut before its end marker", [hits], { partial: true }],
  ])("rejects %s only when asked to", async (_name, events, end) => {
    const { executeQuery } = useLLMStreamQuery();
    const strict = executeQuery("SELECT *", 1, 2, "traces", { rejectIncomplete: true });
    const lenient = executeQuery("SELECT *", 1, 2);
    for (const [, callbacks] of mockFetchQueryDataWithHttpStream.mock.calls) {
      for (const e of events) callbacks.data(null, e);
      callbacks.complete(null, end);
    }
    await expect(strict).rejects.toBeInstanceOf(IncompleteSearchError);
    await expect(lenient).resolves.toEqual([{ a: 1 }]);
  });
});

describe("useLLMStreamQuery — executeQuery: onAnswer", () => {
  it("hands over every answer's results and leaves the resolved rows and options-free calls alone", async () => {
    const failed = { is_partial: true, function_error: ["cast failed"], hits: [] };
    const page = { hits: [{ a: 1 }] };
    const onAnswer = vi.fn();
    const { executeQuery } = useLLMStreamQuery();
    const watched = executeQuery("SELECT *", 1, 2, "traces", { onAnswer });
    const plain = executeQuery("SELECT *", 1, 2);
    for (const [, callbacks] of mockFetchQueryDataWithHttpStream.mock.calls) {
      callbacks.data(null, { type: "search_response_metadata", content: { results: failed } });
      callbacks.data(null, { type: "search_response_hits", content: { results: page } });
      callbacks.complete(null, { partial: false });
    }
    await expect(watched).resolves.toEqual([{ a: 1 }]);
    await expect(plain).resolves.toEqual([{ a: 1 }]);
    expect(onAnswer.mock.calls).toEqual([[failed], [page]]);
  });
});

describe("useLLMStreamQuery — executeQuery: onIncomplete", () => {
  const run = (events: unknown[], end: unknown) => {
    const onIncomplete = vi.fn();
    const rows = useLLMStreamQuery().executeQuery("SELECT *", 1, 2, "traces", { onIncomplete });
    const callbacks = mockFetchQueryDataWithHttpStream.mock.calls.at(-1)![1];
    for (const e of events) callbacks.data(null, e);
    callbacks.complete(null, end);
    return { rows, onIncomplete };
  };
  const hits = { type: "search_response_hits", content: { results: { hits: [{ a: 1 }] } } };
  const clamped = {
    type: "search_response_metadata",
    content: { results: { is_partial: true, function_error: ["clamped to 24h"], hits: [] } },
  };

  it("resolves a partial answer's rows and reports each server reason once", async () => {
    const { rows, onIncomplete } = run([clamped, hits, clamped], { partial: false });
    await expect(rows).resolves.toEqual([{ a: 1 }]);
    expect(onIncomplete).toHaveBeenCalledTimes(1);
    expect(onIncomplete).toHaveBeenCalledWith(["clamped to 24h"]);
  });

  it("reports a body cut before its end marker, and stays silent on a complete answer", async () => {
    expect(run([hits], { partial: true }).onIncomplete).toHaveBeenCalledWith([]);
    expect(run([hits], { partial: false }).onIncomplete).not.toHaveBeenCalled();
  });
});

describe("useLLMStreamQuery — executeQuery: a caller's signal and org", () => {
  it("lets only the signal end a query that has one, in the org the caller named", async () => {
    const { executeQuery, cancelAll } = useLLMStreamQuery();
    const caller = new AbortController();
    const options = { signal: caller.signal, orgId: "first-org" };
    const running = executeQuery("SELECT 1", 1, 2, "logs", options);
    expect(mockFetchQueryDataWithHttpStream.mock.calls[0][0].org_id).toBe("first-org");
    cancelAll();
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();
    caller.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    expect(mockCancelStreamQuery.mock.calls).toEqual([
      [{ trace_id: "trace-fixed-id", org_id: "first-org" }],
    ]);
    await expect(executeQuery("SELECT 1", 1, 2, "logs", options)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(1);
  });

  it("hands over the rows an incomplete answer did bring", async () => {
    const { executeQuery } = useLLMStreamQuery();
    const running = executeQuery("SELECT 1", 1, 2, "logs", { rejectIncomplete: true });
    const [, handlers] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    const results = { hits: [{ a: 1 }], is_partial: true };
    handlers.data({}, { type: "search_response_hits", content: { results } });
    handlers.complete({});
    await expect(running).rejects.toMatchObject({ rows: [{ a: 1 }] });
  });
});

describe("useLLMStreamQuery — cancelAll", () => {
  // cancelAll fires `cancelStreamQueryBasedOnRequestId` for every
  // currently-active trace ID; an idle composable cancels nothing.
  it("does nothing when no queries are in flight", () => {
    const { cancelAll } = useLLMStreamQuery();
    cancelAll();
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();
  });

  // After kicking off a query (but before complete), cancelAll should
  // signal cancellation with the trace ID generated for that query.
  it("cancels the in-flight query by trace ID", () => {
    const { executeQuery, cancelAll } = useLLMStreamQuery();
    executeQuery("SELECT 1", 1, 2);

    cancelAll();
    expect(mockCancelStreamQuery).toHaveBeenCalledWith({
      trace_id: "trace-fixed-id",
      org_id: "test-org",
    });
  });

  // Once a query completes, its trace ID is removed from the active set —
  // a subsequent cancelAll shouldn't try to cancel it again.
  it("does not cancel queries that already completed", () => {
    const { executeQuery, cancelAll } = useLLMStreamQuery();
    executeQuery("SELECT 1", 1, 2);

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.complete();

    cancelAll();
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();
  });

  // An errored query is also removed from the active set — same reason.
  it("does not cancel queries that already errored", () => {
    const { executeQuery, cancelAll } = useLLMStreamQuery();
    executeQuery("BAD", 1, 2).catch(() => {});

    const [, callbacks] = mockFetchQueryDataWithHttpStream.mock.calls[0];
    callbacks.error({}, { content: { message: "x" }, type: "error" });

    cancelAll();
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();
  });

  it("aborts an in-flight full-range search, and a caller's own abort reaches it too", async () => {
    mockSearch.mockImplementation(() => new Promise(() => {}));
    const { executeQueryOnce, cancelAll } = useLLMStreamQuery();
    void executeQueryOnce("SELECT 1", 1, 2);
    const first: AbortSignal = mockSearch.mock.calls[0][0].signal;
    expect(first.aborted).toBe(false);
    cancelAll();
    expect(first.aborted).toBe(true);

    const caller = new AbortController();
    void executeQueryOnce("SELECT 2", 1, 2, "traces", caller.signal);
    const second: AbortSignal = mockSearch.mock.calls[1][0].signal;
    caller.abort();
    expect(second.aborted).toBe(true);
  });

  it("stops the queries on the server by trace id in enterprise builds", () => {
    mockConfig.isEnterprise = "true";
    mockSearch.mockImplementation(() => new Promise(() => {}));
    const { executeQuery, executeQueryOnce, cancelAll } = useLLMStreamQuery({
      cancelOnServer: true,
    });
    executeQuery("SELECT 1", 1, 2);
    void executeQueryOnce("SELECT 2", 1, 2);

    cancelAll();
    expect(mockDeleteRunningQueries).toHaveBeenCalledWith("test-org", [
      "trace-fixed-id",
      "trace-fixed-id",
    ]);
  });

  it("keeps the cancel client-side outside enterprise builds or without cancelOnServer", () => {
    const oss = useLLMStreamQuery({ cancelOnServer: true });
    oss.executeQuery("SELECT 1", 1, 2);
    oss.cancelAll();

    mockConfig.isEnterprise = "true";
    const local = useLLMStreamQuery();
    local.executeQuery("SELECT 1", 1, 2);
    local.cancelAll();

    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(2);
    expect(mockDeleteRunningQueries).not.toHaveBeenCalled();
  });

  it("server-cancels requests run under runCancellable only when they are marked onServer", () => {
    mockConfig.isEnterprise = "true";
    const { runCancellable, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });
    const seen: AbortSignal[] = [];
    void runCancellable(({ signal }) => {
      seen.push(signal);
      return new Promise(() => {});
    });
    cancelAll();
    expect(seen[0].aborted).toBe(true);
    expect(mockDeleteRunningQueries).not.toHaveBeenCalled();

    void runCancellable(() => new Promise(() => {}), { onServer: true });
    cancelAll();
    expect(mockDeleteRunningQueries).toHaveBeenCalledWith("test-org", ["trace-fixed-id"]);
  });
});

describe("useLLMStreamQuery — executeQuery: streaming aggregates", () => {
  const meta = (streamingAggs = false) => ({
    type: "search_response_metadata",
    content: { ...(streamingAggs ? { streaming_aggs: true } : {}), results: { hits: [] } },
  });
  const hits = (rows: unknown[]) => ({
    type: "search_response_hits",
    content: { results: { hits: rows } },
  });
  const run = (replies: unknown[]) => {
    const { executeQuery } = useLLMStreamQuery();
    const promise = executeQuery("SELECT 1", 1, 2);
    const [, handlers] = mockFetchQueryDataWithHttpStream.mock.calls.at(-1);
    for (const reply of replies) handlers.data({}, reply);
    handlers.complete({});
    return promise;
  };

  // o2-enterprise#4140: 7 days streamed in parts listed each user once per part.
  it("returns one row per group, the last partition's totals", async () => {
    await expect(
      run([
        meta(true),
        hits([{ user_id: "user-42", cost: 1 }]),
        meta(true),
        hits([
          { user_id: "user-42", cost: 3 },
          { user_id: "user-101", cost: 2 },
        ]),
        meta(true),
        hits([]),
      ]),
    ).resolves.toEqual([
      { user_id: "user-42", cost: 3 },
      { user_id: "user-101", cost: 2 },
    ]);
  });

  it("reads a budget's spend from the final total, not the first partition", async () => {
    const budget: BudgetDef = {
      name: "gpt",
      scope: "model",
      value: "gpt-4o",
      limitUsd: 10,
      period: "month",
      stream: "default",
    };
    const rows = await run([
      meta(true),
      hits([{ gen_ai_response_model: "gpt-4o", spent: 3.03 }]),
      meta(true),
      hits([{ gen_ai_response_model: "gpt-4o", spent: 13.86 }]),
    ]);
    expect(budgetSpend(budget, rows)).toMatchObject({ spent: 13.86, over: 1 });
  });

  it("joins the hits chunks of one partition's answer", async () => {
    await expect(
      run([
        meta(true),
        hits([{ v: "a", n: 1 }]),
        meta(true),
        hits([{ v: "a", n: 2 }]),
        hits([{ v: "b", n: 1 }]),
      ]),
    ).resolves.toEqual([
      { v: "a", n: 2 },
      { v: "b", n: 1 },
    ]);
  });

  it("joins every partition of a query that is not a streaming aggregate", async () => {
    await expect(
      run([meta(), hits([{ v: "a" }]), meta(), hits([{ v: "b" }]), hits([{ v: "c" }])]),
    ).resolves.toEqual([{ v: "a" }, { v: "b" }, { v: "c" }]);
  });

  it("aborts only the signalled query's traceId without cancelling a concurrent lookup", async () => {
    const { generateTraceContext } = await import("@/utils/zincutils");
    vi.mocked(generateTraceContext)
      .mockReturnValueOnce({
        traceId: "trace-old",
        traceparent: "00-trace-old-01",
        spanId: "span-old",
      })
      .mockReturnValueOnce({
        traceId: "trace-new",
        traceparent: "00-trace-new-01",
        spanId: "span-new",
      });
    mockConfig.isEnterprise = "true";
    mockDeleteRunningQueries.mockResolvedValue({});

    const callbacks: Array<{ data: any; complete: any }> = [];
    mockFetchQueryDataWithHttpStream.mockImplementation((_req: any, cbs: any) => {
      callbacks.push(cbs);
    });

    const { executeQuery } = useLLMStreamQuery({ cancelOnServer: true });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = executeQuery("SELECT 1", 100, 200, "traces", { signal: c1.signal });
    const p2 = executeQuery("SELECT 2", 100, 200, "traces", { signal: c2.signal });

    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(1);
    expect(mockCancelStreamQuery).toHaveBeenCalledWith({
      trace_id: "trace-old",
      org_id: "test-org",
    });
    expect(mockDeleteRunningQueries).toHaveBeenCalledWith("test-org", ["trace-old"]);

    // Second query on the same instance stays alive and resolves normally.
    callbacks[1].data({}, hits([{ trace_id: "t2" }]));
    callbacks[1].complete();
    await expect(p2).resolves.toEqual([{ trace_id: "t2" }]);
  });
});
