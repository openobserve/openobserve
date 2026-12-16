// Copyright 2026 OpenObserve Inc.
//
// Tests for the LLM Insights fetch orchestrator composable.
// We mock the streaming search backend and the vuex store so the
// callbacks (`data`, `error`, `complete`) can be driven directly from
// each test, isolating the composable's transformation/state logic.

// @vitest-environment jsdom

// ---------------------------------------------------------------------------
// vi.mock() must be hoisted above all imports.
// ---------------------------------------------------------------------------

const mockCancelStreamQuery = vi.fn();
const mockFetchQueryDataWithHttpStream = vi.fn();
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

// Predictable trace IDs make the cancel-by-id tests deterministic. We
// increment a counter so each generated id is unique within a test.
let traceIdCounter = 0;
vi.mock("@/utils/zincutils", () => ({
  generateTraceContext: vi.fn(() => ({
    traceId: `trace-${++traceIdCounter}`,
  })),
  b64EncodeUnicode: vi.fn((s: string) => `b64(${s})`),
}));

// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { isRef } from "vue";
import { useLLMInsights } from "./useLLMInsights";
import { traceUsageSum } from "../llmAttribution";

beforeEach(() => {
  vi.clearAllMocks();
  traceIdCounter = 0;
  mockStoreState.zoConfig.sql_base64_enabled = false;
});

/**
 * Helper — drive a single-row response into a query's callbacks.
 * Matches the shape returned by the real streaming endpoint.
 */
function driveKpiHits(callbacks: any, row: Record<string, number>) {
  callbacks.data(null, { content: { results: { hits: [row] } } });
}

/** Fails a query like useStreamingSearch: `handlers.error(payload, serverBody)`. */
function failQuery(callbacks: any, body: Record<string, unknown>) {
  callbacks.error(
    { queryReq: { query: {} } },
    { content: { ...body, trace_id: "t" }, type: "error" },
  );
}

// ---------------------------------------------------------------------------
// Return shape
// ---------------------------------------------------------------------------

describe("useLLMInsights — return shape", () => {
  it("exposes the documented refs and methods", () => {
    const api = useLLMInsights();
    // Refs
    expect(isRef(api.kpi)).toBe(true);
    expect(isRef(api.sparklines)).toBe(true);
    expect(isRef(api.loading)).toBe(true);
    expect(isRef(api.p95Loading)).toBe(true);
    expect(isRef(api.error)).toBe(true);
    expect(isRef(api.hasLoadedOnce)).toBe(true);
    expect(isRef(api.availableStreams)).toBe(true);
    expect(isRef(api.streamsLoaded)).toBe(true);
    // Methods
    expect(typeof api.fetchAll).toBe("function");
    expect(typeof api.cancelAll).toBe("function");
  });

  it("starts with empty KPI / sparkline / streams state", () => {
    const { kpi, sparklines, availableStreams, streamsLoaded, hasLoadedOnce, loading, error } =
      useLLMInsights();
    expect(kpi.value).toEqual({
      requestCount: 0,
      traceCount: 0,
      errorCount: 0,
      totalTokens: 0,
      totalCost: 0,
      p95DurationMicros: 0,
    });
    expect(sparklines.value).toEqual({
      cost: [],
      tokens: [],
      traces: [],
      p95Micros: [],
      errorRate: [],
    });
    expect(availableStreams.value).toEqual([]);
    expect(streamsLoaded.value).toBe(false);
    expect(hasLoadedOnce.value).toBe(false);
    expect(loading.value).toBe(false);
    expect(error.value).toBeNull();
  });

  // Refs are per-mount (no module-level singleton state) — two consumers
  // get independent buckets. Enforced by code review + this test.
  it("returns independent state for separate composable instances", () => {
    const a = useLLMInsights();
    const b = useLLMInsights();
    a.kpi.value.totalCost = 42;
    expect(b.kpi.value.totalCost).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// fetchAll — early returns
// ---------------------------------------------------------------------------

describe("useLLMInsights — fetchAll early returns", () => {
  // The dashboard's onMounted fires before stream selection / time
  // resolution finishes. Bail without firing any network call so we
  // don't hit the server with empty params.
  it("returns immediately when streamName is empty", async () => {
    const { fetchAll } = useLLMInsights();
    await fetchAll("", 1, 2);
    expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
  });

  it("returns immediately when startTime is 0", async () => {
    const { fetchAll } = useLLMInsights();
    await fetchAll("default", 0, 100);
    expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
  });

  it("returns immediately when endTime is 0", async () => {
    const { fetchAll } = useLLMInsights();
    await fetchAll("default", 100, 0);
    expect(mockFetchQueryDataWithHttpStream).not.toHaveBeenCalled();
  });

  it("does not flip loading=true on a no-op call", async () => {
    const { fetchAll, loading } = useLLMInsights();
    await fetchAll("", 1, 2);
    expect(loading.value).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// fetchAll — happy path
// ---------------------------------------------------------------------------

describe("useLLMInsights — fetchAll fires 4 parallel queries", () => {
  it("kicks off histogram, whole-window counts, usage totals + P95 in parallel", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();
    // histogram (sparklines), trace/error counts, usage totals, P95 = 4 calls
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(4);
  });

  const countsSelect =
    "SELECT approx_distinct(trace_id) as trace_count, " +
    "approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count ";
  const usageSpans = "(gen_ai_usage_total_tokens IS NOT NULL OR gen_ai_usage_cost IS NOT NULL)";

  // Distinct counts aren't additive across buckets, so the tiles count over the whole window.
  // Every span is counted: an errored span often has no gen_ai_operation_name and no usage.
  it("counts traces and errored traces over every span, with no join or per-trace grouping", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[1][0].queryReq.query.sql;
    expect(sql).toBe(`${countsSelect}FROM "default"`);
  });

  // A span without usage adds nothing to a trace's sums, so only usage spans reach the grouping.
  it("groups usage per trace over usage-carrying spans only", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[2][0].queryReq.query.sql;
    expect(sql).toContain("SELECT SUM(tokens) as total_tokens, SUM(cost) as total_cost FROM (");
    expect(sql).toContain(`FROM "default" WHERE ${usageSpans} GROUP BY trace_id`);
    expect(sql).not.toContain("span_status");
    expect(sql).not.toContain("histogram(");
  });

  it("scopes counts and usage totals to the agent and page filter", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll(
      "default",
      100,
      200,
      { name: "support-agent", source_stream: "default", source_stream_type: "traces" },
      "service_name = 'checkout'",
    );
    await flushPromises();

    const scope =
      "(gen_ai_agent_name = 'support-agent' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = 'support-agent')) " +
      "AND (gen_ai_agent_env IS NULL OR gen_ai_agent_env = '') AND service_name = 'checkout'";
    const { calls } = mockFetchQueryDataWithHttpStream.mock;
    expect(calls[1][0].queryReq.query.sql).toBe(`${countsSelect}FROM "default" WHERE ${scope}`);
    expect(calls[2][0].queryReq.query.sql).toContain(
      `FROM "default" WHERE ${usageSpans} AND ${scope} GROUP BY trace_id`,
    );
  });

  it("escapes a double quote in the stream name in every query", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll('my"stream', 100, 200);
    await flushPromises();

    for (const [req] of mockFetchQueryDataWithHttpStream.mock.calls) {
      expect(req.queryReq.query.sql).toContain('FROM "my""stream"');
      expect(req.queryReq.query.sql).not.toContain('"my"stream"');
    }
  });

  // The histogram interval is intentionally NOT passed — the backend
  // picks an appropriate bucket width for the query window. We assert
  // `histogram(_timestamp)` with no second argument.
  it("does not pass an explicit interval to histogram()", async () => {
    const { fetchAll } = useLLMInsights();
    const start = 1_000_000;
    const end = start + 12 * 60 * 60 * 1_000_000;
    fetchAll("default", start, end);
    await flushPromises();

    const calls = mockFetchQueryDataWithHttpStream.mock.calls;
    const sparklineCall = calls.find(([p]: any) => p.queryReq.query.sql.includes("GROUP BY ts"));
    expect(sparklineCall).toBeTruthy();
    const sql: string = sparklineCall![0].queryReq.query.sql;
    expect(sql).toContain("histogram(_timestamp)");
    // No interval literal like histogram(_timestamp, '15 minutes').
    expect(sql).not.toMatch(/histogram\(_timestamp,/);
  });

  // One shared per-trace rule (LLM-call usage, else agent spans') in stream and agent mode.
  it("totals each trace's usage with the shared rule in stream and agent mode", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    // The first load's queries are sent before the second supersedes it.
    await flushPromises();
    fetchAll("default", 100, 200, {
      name: "support-agent",
      source_stream: "default",
      source_stream_type: "traces",
    });
    await flushPromises();

    const totalsSqls = mockFetchQueryDataWithHttpStream.mock.calls
      .map(([p]: any) => p.queryReq.query.sql as string)
      .filter((sql) => sql.includes("GROUP BY trace_id"));
    expect(totalsSqls).toHaveLength(2);
    expect(totalsSqls[1]).toContain("support-agent");
    for (const sql of totalsSqls) {
      expect(sql).toContain(`${traceUsageSum("gen_ai_usage_total_tokens")} as tokens`);
      expect(sql).toContain(`${traceUsageSum("gen_ai_usage_cost")} as cost`);
      expect(sql).toContain("SUM(tokens) as total_tokens");
      expect(sql).toContain("SUM(cost) as total_cost");
      expect(sql).not.toMatch(/SUM\(\s*gen_ai_usage_/i);
    }
  });

  // Each bucket's agent sums come from the same pass over its spans as the LLM-call sums.
  it("applies the usage rule to each sparkline bucket in one aggregate over the scoped spans", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll(
      "default",
      100,
      200,
      { name: "support-agent", source_stream: "default", source_stream_type: "traces" },
      "service_name = 'checkout'",
    );
    await flushPromises();

    const scope =
      "(gen_ai_agent_name = 'support-agent' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = 'support-agent')) " +
      "AND (gen_ai_agent_env IS NULL OR gen_ai_agent_env = '') AND service_name = 'checkout'";
    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.query.sql;
    expect(sql).toContain(`${traceUsageSum("gen_ai_usage_total_tokens")} as total_tokens`);
    expect(sql).toContain(`${traceUsageSum("gen_ai_usage_cost")} as total_cost`);
    expect(sql).toContain(`FROM "default" WHERE ${scope} GROUP BY ts ORDER BY ts`);
    expect(sql).not.toContain("JOIN");
  });
});

describe("useLLMInsights — a superseded fetchAll never lands", () => {
  it("drops a slower earlier call's results and returns only the latest call's snapshot", async () => {
    const { fetchAll, kpi } = useLLMInsights();
    const first = fetchAll("stream_a", 100, 200);
    await flushPromises(); // the first load's queries are in flight
    const second = fetchAll("stream_b", 100, 200);
    await flushPromises();
    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);

    // The newer call (calls 4..7) finishes.
    cbs[4].complete();
    driveKpiHits(cbs[5], { trace_count: 2, error_count: 0 });
    cbs[5].complete();
    driveKpiHits(cbs[6], { total_tokens: 20, total_cost: 2 });
    cbs[6].complete();
    driveKpiHits(cbs[7], { p95_duration: 222 });
    cbs[7].complete();
    const latest = await second;

    // Responses of the older call (calls 0..3) that still arrive are ignored.
    cbs[0].complete();
    driveKpiHits(cbs[1], { trace_count: 9, error_count: 9 });
    cbs[1].complete();
    driveKpiHits(cbs[2], { total_tokens: 90, total_cost: 9 });
    cbs[2].complete();
    driveKpiHits(cbs[3], { p95_duration: 999 });
    cbs[3].complete();
    expect(await first).toBeNull();

    expect(kpi.value.traceCount).toBe(2);
    expect(kpi.value.totalCost).toBe(2);
    expect(kpi.value.p95DurationMicros).toBe(222);
    expect(latest?.kpi.totalCost).toBe(2);
    expect(latest?.kpi.p95DurationMicros).toBe(222);
  });

  // A superseded load's queries would otherwise keep scanning on the server.
  it("a newer fetchAll cancels this instance's in-flight queries; the older load resolves null and writes nothing", async () => {
    const { fetchAll, kpi, hasLoadedOnce, loading, p95Loading, error } = useLLMInsights();
    const first = fetchAll("stream_a", 100, 200);
    // Another instance (a version-compare arm) keeps its own queries.
    useLLMInsights().fetchAll("stream_c", 100, 200);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(8);
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();

    fetchAll("stream_b", 100, 200);
    expect(mockCancelStreamQuery.mock.calls.map((c) => c[0])).toEqual(
      ["trace-1", "trace-2", "trace-3", "trace-4"].map((trace_id) => ({
        trace_id,
        org_id: "test-org",
      })),
    );
    // Settled by the cancel alone: no response was driven.
    expect(await first).toBeNull();
    expect(kpi.value.traceCount).toBe(0);
    expect(hasLoadedOnce.value).toBe(false);
    expect(error.value).toBeNull();
    // The loaders belong to the newer load, whose own queries are not cancelled.
    expect(loading.value).toBe(true);
    expect(p95Loading.value).toBe(true);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(12);
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(4);
  });

  // The transport drops its callbacks on cancel, so cancelAll settles the queries itself.
  it("cancelAll settles an in-flight load: it resolves null, ends its loaders and writes nothing", async () => {
    const { fetchAll, cancelAll, hasLoadedOnce, loading, p95Loading } = useLLMInsights();
    const inFlight = fetchAll("stream_a", 100, 200);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(4);

    cancelAll();
    expect(await inFlight).toBeNull();
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(4);
    expect(loading.value).toBe(false);
    expect(p95Loading.value).toBe(false);
    // The settled summary was not written.
    expect(hasLoadedOnce.value).toBe(false);
  });

  // A cache restore must not be overwritten by the previous stream's in-flight load, nor leave it scanning.
  it("a cache restore supersedes and cancels an in-flight load and ends its loading flags", async () => {
    const { fetchAll, restore, kpi, sparklines, loading, p95Loading } = useLLMInsights();
    const inFlight = fetchAll("stream_a", 100, 200);
    expect(loading.value).toBe(true);
    await flushPromises(); // the load's queries are in flight
    const cached = {
      kpi: { ...kpi.value, traceCount: 5, totalCost: 5, p95DurationMicros: 555 },
      sparklines: { ...sparklines.value, cost: [1] },
    };
    restore(cached);
    expect(loading.value).toBe(false);
    expect(p95Loading.value).toBe(false);
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(4);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].complete();
    driveKpiHits(cbs[1], { trace_count: 9, error_count: 9 });
    cbs[1].complete();
    driveKpiHits(cbs[2], { total_tokens: 90, total_cost: 9 });
    cbs[2].complete();
    driveKpiHits(cbs[3], { p95_duration: 999 });
    cbs[3].complete();
    expect(await inFlight).toBeNull();

    expect(kpi.value.totalCost).toBe(5);
    expect(kpi.value.p95DurationMicros).toBe(555);
    expect(sparklines.value.cost).toEqual([1]);
    expect(loading.value).toBe(false);
  });
});

describe("useLLMInsights — fetchAll resolves and populates KPI on success", () => {
  // call 0 = histogram (requests summed), call 1 = counts, call 2 = usage totals, call 3 = P95.
  it("sums histogram buckets for requests and takes the other totals and P95 from their own queries", async () => {
    const { fetchAll, kpi, hasLoadedOnce, error } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    // The mock keeps every fetch's callbacks; complete each in turn.
    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);

    // Histogram — two buckets; a trace crossing the boundary is in both.
    allCallbacks[0].data(null, {
      content: {
        results: {
          hits: [
            {
              ts: "1970-01-01T00:00:00",
              request_count: 60,
              trace_count: 15,
              error_count: 2,
              total_tokens: 30_000,
              total_cost: 0.73,
              p95_duration: 8_000,
            },
            {
              ts: "1970-01-01T00:00:10",
              request_count: 40,
              trace_count: 10,
              error_count: 1,
              total_tokens: 20_000,
              total_cost: 0.5,
              p95_duration: 9_000,
            },
          ],
        },
      },
    });
    allCallbacks[0].complete();

    // Whole-window counts — fewer than the per-bucket sum (25 / 3).
    driveKpiHits(allCallbacks[1], { trace_count: 22, error_count: 2 });
    allCallbacks[1].complete();

    // Whole-window usage totals.
    driveKpiHits(allCallbacks[2], { total_tokens: 48_000, total_cost: 1.2 });
    allCallbacks[2].complete();

    // P95 — its own whole-window aggregate.
    driveKpiHits(allCallbacks[3], { p95_duration: 9_000 });
    allCallbacks[3].complete();

    await promise;

    expect(kpi.value).toEqual({
      requestCount: 100,
      traceCount: 22,
      errorCount: 2,
      totalTokens: 48_000,
      totalCost: 1.2,
      approximateSpans: 0,
      costStatusTracked: false,
      p95DurationMicros: 9_000,
    });
    expect(hasLoadedOnce.value).toBe(true);
    expect(error.value).toBeNull();
  });

  it("replaces the histogram series under streaming_aggs instead of adding partitions up", async () => {
    const { fetchAll, kpi, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    const bucket = (ts: string, requests: number) => ({
      ts,
      request_count: requests,
      trace_count: 1,
      error_count: 0,
      total_tokens: 10,
      total_cost: 0.1,
      p95_duration: 0,
    });
    const meta = {
      type: "search_response_metadata",
      content: { streaming_aggs: true, results: {} },
    };
    const hits = (rows: unknown[]) => ({
      type: "search_response_hits",
      content: { results: { hits: rows } },
    });
    // Each partition sends every bucket merged so far; the second one arrives in two chunks.
    allCallbacks[0].data(null, meta);
    allCallbacks[0].data(null, hits([bucket("t0", 5)]));
    allCallbacks[0].data(null, meta);
    allCallbacks[0].data(null, hits([bucket("t0", 5)]));
    allCallbacks[0].data(null, hits([bucket("t1", 7)]));
    allCallbacks[0].complete();
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    allCallbacks[3].complete();
    await promise;

    expect(kpi.value.requestCount).toBe(12);
    expect(sparklines.value.traces).toEqual([1, 1]);
  });

  // The strip must NOT wait on the (slower) P95 query. `loading` clears the
  // moment the histogram lands, while `p95Loading` stays true until P95 does.
  it("clears `loading` when the histogram lands but keeps `p95Loading` until P95 resolves", async () => {
    const { fetchAll, loading, p95Loading, kpi, hasLoadedOnce } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);

    expect(loading.value).toBe(true);
    expect(p95Loading.value).toBe(true);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);

    // Histogram lands first — strip is ready, P95 still in flight.
    allCallbacks[0].data(null, {
      content: {
        results: {
          hits: [
            {
              ts: "1970-01-01T00:00:00",
              request_count: 5,
              trace_count: 3,
              error_count: 0,
              total_tokens: 100,
              total_cost: 0.5,
              p95_duration: 0,
            },
          ],
        },
      },
    });
    allCallbacks[0].complete();
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    // Flush the summary promise chain (executeQuery → .then → .finally).
    await new Promise((r) => setTimeout(r));

    expect(loading.value).toBe(false);
    expect(hasLoadedOnce.value).toBe(true);
    expect(kpi.value.requestCount).toBe(5);
    // P95 hasn't resolved yet → its loader is still up.
    expect(p95Loading.value).toBe(true);

    // Now P95 resolves.
    driveKpiHits(allCallbacks[3], { p95_duration: 7_000 });
    allCallbacks[3].complete();
    await promise;

    expect(p95Loading.value).toBe(false);
    expect(kpi.value.p95DurationMicros).toBe(7_000);
  });

  // A P95 failure degrades that card to 0 without failing the whole strip.
  it("marks P95 unavailable and leaves the strip intact when the P95 query fails", async () => {
    const { fetchAll, kpi, error, p95Loading, p95Unavailable, hasLoadedOnce } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);

    // Histogram succeeds.
    allCallbacks[0].data(null, {
      content: {
        results: {
          hits: [
            {
              ts: "1970-01-01T00:00:00",
              request_count: 5,
              trace_count: 3,
              error_count: 0,
              total_tokens: 100,
              total_cost: 0.5,
              p95_duration: 0,
            },
          ],
        },
      },
    });
    allCallbacks[0].complete();
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    // P95 fails.
    failQuery(allCallbacks[3], { message: "boom" });
    await promise;

    expect(kpi.value.requestCount).toBe(5);
    expect(kpi.value.p95DurationMicros).toBe(0);
    expect(p95Unavailable.value).toBe(true);
    expect(p95Loading.value).toBe(false);
    expect(hasLoadedOnce.value).toBe(true);
    // Strip survives — the P95 failure is not surfaced as a page error.
    expect(error.value).toBeNull();
  });

  // Defensive: a row with missing/garbage numeric fields shouldn't crash
  // the page — every field coerces with `Number(x) || 0`.
  it("coerces missing / NaN numeric fields to 0", async () => {
    const { fetchAll, kpi } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    // Histogram bucket with garbage.
    driveKpiHits(allCallbacks[0], { request_count: "not-a-number" } as any);
    allCallbacks[0].complete();
    // Counts, usage totals and P95 with garbage.
    driveKpiHits(allCallbacks[1], { trace_count: "nope" } as any);
    allCallbacks[1].complete();
    driveKpiHits(allCallbacks[2], { total_cost: "nope" } as any);
    allCallbacks[2].complete();
    driveKpiHits(allCallbacks[3], { p95_duration: "nope" } as any);
    allCallbacks[3].complete();

    await promise;
    expect(kpi.value.requestCount).toBe(0);
    expect(kpi.value.traceCount).toBe(0);
    expect(kpi.value.totalCost).toBe(0);
    expect(kpi.value.p95DurationMicros).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// fetchAll — error path
// ---------------------------------------------------------------------------

describe("useLLMInsights — fetchAll error path", () => {
  it("captures the server error message and clears loading on rejection", async () => {
    const { fetchAll, error, loading } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    failQuery(allCallbacks[0], { code: 400, message: "Search field not found: no_such_col" });
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    allCallbacks[3].complete();

    await promise;
    expect(error.value).toBe("Search field not found: no_such_col");
    expect(loading.value).toBe(false);
  });

  // Falls back to a generic message when the error response has no
  // recognizable text — ensures the UI never shows undefined.
  it("falls back to generic message when error response has no text", async () => {
    const { fetchAll, error } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    failQuery(allCallbacks[0], {});
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    allCallbacks[3].complete();

    await promise;
    // message picked up by executeQuery's "Failed to fetch query data"
    // fallback, which is what fetchAll surfaces as `error.value`.
    expect(error.value).toBe("Failed to fetch query data");
  });

  // hasLoadedOnce must NOT flip true on a failed fetch — the dashboard
  // uses it to gate the empty-state ("we tried and got nothing"). A
  // failed first fetch should still show the error block instead.
  it("does not set hasLoadedOnce on failure", async () => {
    const { fetchAll, hasLoadedOnce } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    failQuery(allCallbacks[0], { message: "x" });
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    allCallbacks[3].complete();

    await promise;
    expect(hasLoadedOnce.value).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// fetchAll — sparkline accumulation
// ---------------------------------------------------------------------------

describe("useLLMInsights — sparklines accumulation", () => {
  // Single-row response → 1-element series across all 5 metrics.
  // Window 100→200µs falls into the "10 seconds" bucket; the pre-built
  // grid produces a single key "1970-01-01T00:00:00", so the row's ts
  // must match it for the data to land in the series.
  it("populates 5 series from a single bucket row", async () => {
    const { fetchAll, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    // Sparkline row (histogram = call 0)
    allCallbacks[0].data(null, {
      content: {
        results: {
          hits: [
            {
              ts: "1970-01-01T00:00:00",
              request_count: 10,
              trace_count: 5,
              error_count: 1,
              total_tokens: 1234,
              total_cost: 0.12,
              p95_duration: 800,
            },
          ],
        },
      },
    });
    allCallbacks[0].complete();
    // Counts = call 1, usage totals = call 2, P95 = call 3
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    allCallbacks[3].complete();

    await promise;
    expect(sparklines.value.cost).toEqual([0.12]);
    expect(sparklines.value.tokens).toEqual([1234]);
    expect(sparklines.value.traces).toEqual([5]);
    expect(sparklines.value.p95Micros).toEqual([800]);
    // error rate = error_count / trace_count = 1/5 = 20%
    expect(sparklines.value.errorRate).toEqual([20]);
  });

  // Multiple rows → series in grid order, same length across all metrics.
  // Window 1µs→20s (in µs) at "10 seconds" interval = grid of 2 keys:
  //   "1970-01-01T00:00:00" and "1970-01-01T00:00:10".
  // Start must be non-zero — `fetchAll` bails on `!startTime`.
  it("preserves bucket ordering across multiple rows", async () => {
    const { fetchAll, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 1, 20_000_000);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].data(null, {
      content: {
        results: {
          hits: [
            {
              ts: "1970-01-01T00:00:00",
              request_count: 10,
              error_count: 2,
              total_tokens: 100,
              total_cost: 1,
              p95_duration: 1,
              trace_count: 10,
            },
            {
              ts: "1970-01-01T00:00:10",
              request_count: 20,
              error_count: 0,
              total_tokens: 200,
              total_cost: 2,
              p95_duration: 2,
              trace_count: 20,
            },
          ],
        },
      },
    });
    cbs[0].complete();
    cbs[1].complete();
    cbs[2].complete();
    cbs[3].complete();

    await promise;
    expect(sparklines.value.tokens).toEqual([100, 200]);
    expect(sparklines.value.cost).toEqual([1, 2]);
    // error rate = error_count / trace_count: 2/10*100=20, 0/20*100=0
    expect(sparklines.value.errorRate).toEqual([20, 0]);
  });

  // Defensive: a bucket with zero requests must not divide-by-zero
  // (would yield NaN / Infinity in the chart).
  it("emits errorRate=0 for buckets with zero requests", async () => {
    const { fetchAll, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].data(null, {
      content: {
        results: {
          hits: [
            // trace_count=0 → no traces in window → errorRate must be 0 (not NaN/Infinity)
            {
              ts: "1970-01-01T00:00:00",
              request_count: 0,
              error_count: 0,
              total_tokens: 0,
              total_cost: 0,
              p95_duration: 0,
              trace_count: 0,
            },
          ],
        },
      },
    });
    cbs[0].complete();
    cbs[1].complete();
    cbs[2].complete();
    cbs[3].complete();

    await promise;
    expect(sparklines.value.errorRate).toEqual([0]);
  });
});

// ---------------------------------------------------------------------------
// Error rate — regression tests for the > 100% bug
// ---------------------------------------------------------------------------

describe("useLLMInsights — error rate is always [0%, 100%]", () => {
  // Regression: previously error_count = COUNT(*) FILTER (WHERE span_status='ERROR')
  // counted ALL spans (including non-LLM tool/infra spans), while request_count
  // only counted LLM spans. On real workloads this produced values like 104350%.
  // Fix: error_count = approx_distinct(trace_id) FILTER (WHERE span_status='ERROR'),
  // denominator = approx_distinct(trace_id).
  // Since error_count ≤ trace_count by definition, rate is always ≤ 100%.

  it("sparkline errorRate never exceeds 100 even when error_count equals trace_count", async () => {
    const { fetchAll, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].data(null, {
      content: {
        results: {
          hits: [
            // All traces errored → 100%
            {
              ts: "1970-01-01T00:00:00",
              request_count: 5,
              trace_count: 10,
              error_count: 10,
              total_tokens: 0,
              total_cost: 0,
              p95_duration: 0,
            },
          ],
        },
      },
    });
    cbs[0].complete();
    cbs[1].complete();
    cbs[2].complete();
    cbs[3].complete();

    await promise;
    expect(sparklines.value.errorRate[0]).toBe(100);
  });

  it("sparkline errorRate is 0 when there are no error traces", async () => {
    const { fetchAll, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].data(null, {
      content: {
        results: {
          hits: [
            {
              ts: "1970-01-01T00:00:00",
              request_count: 50,
              trace_count: 50,
              error_count: 0,
              total_tokens: 0,
              total_cost: 0,
              p95_duration: 0,
            },
          ],
        },
      },
    });
    cbs[0].complete();
    cbs[1].complete();
    cbs[2].complete();
    cbs[3].complete();

    await promise;
    expect(sparklines.value.errorRate[0]).toBe(0);
  });

  it("whole-window counts SQL uses approx_distinct(trace_id) FILTER for error_count (not COUNT(*))", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    // The Error Rate tile's query: call 1.
    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[1][0].queryReq.query.sql;
    expect(sql).toContain("as error_count");

    // Must NOT use COUNT(*) FILTER for errors — that counted all spans and
    // produced error rates of thousands of percent on real environments.
    expect(sql).not.toMatch(/COUNT\(\*\)\s+FILTER\s*\(WHERE\s+span_status\s*=\s*'ERROR'\)/);
    // Must use trace-level distinct count instead.
    expect(sql).toMatch(
      /approx_distinct\(trace_id\)\s+FILTER\s*\(WHERE\s+span_status\s*=\s*'ERROR'\)/,
    );
  });

  it("sparkline SQL uses approx_distinct(trace_id) FILTER for error_count", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const sparkCall = mockFetchQueryDataWithHttpStream.mock.calls.find(([p]: any) =>
      p.queryReq.query.sql.includes("GROUP BY ts"),
    );
    const sql: string = (sparkCall as any)[0].queryReq.query.sql;

    expect(sql).not.toMatch(/COUNT\(\*\)\s+FILTER\s*\(WHERE\s+span_status\s*=\s*'ERROR'\)/);
    expect(sql).toMatch(
      /approx_distinct\(trace_id\)\s+FILTER\s*\(WHERE\s+span_status\s*=\s*'ERROR'\)/,
    );
  });

  it("whole-window P95 SQL is a lean, LLM-scoped query (no histogram)", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    // The P95 card comes from its own whole-window query — the one that
    // has approx_percentile but is NOT the bucketed histogram.
    const p95Call = mockFetchQueryDataWithHttpStream.mock.calls.find(
      ([p]: any) =>
        p.queryReq.query.sql.includes("approx_percentile_cont(duration, 0.95)") &&
        !p.queryReq.query.sql.includes("GROUP BY ts"),
    );
    expect(p95Call).toBeTruthy();
    const sql: string = (p95Call as any)[0].queryReq.query.sql;

    // LLM-only via WHERE, so non-LLM spans never reach the aggregate.
    expect(sql).toBe(
      'SELECT COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration FROM "default" WHERE gen_ai_operation_name IS NOT NULL',
    );
    // It's a dedicated query — no bucketing, no token/cost rollups.
    expect(sql).not.toContain("histogram(");
    expect(sql).not.toContain("gen_ai_usage_cost");
  });

  it("P95 query puts the LLM-span predicate before the agent and page filters in WHERE", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll(
      "default",
      100,
      200,
      { name: "support-agent", source_stream: "default", source_stream_type: "traces" },
      'trace_id IN (SELECT trace_id FROM "default" WHERE (x = 1))',
    );
    await flushPromises();

    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls
      .map(([p]: any) => p.queryReq.query.sql as string)
      .find((s) => s.includes("p95_duration") && !s.includes("GROUP BY"))!;
    expect(sql).toBe(
      'SELECT COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration FROM "default" ' +
        "WHERE gen_ai_operation_name IS NOT NULL AND (gen_ai_agent_name = 'support-agent' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = 'support-agent')) " +
        "AND (gen_ai_agent_env IS NULL OR gen_ai_agent_env = '') " +
        'AND trace_id IN (SELECT trace_id FROM "default" WHERE (x = 1))',
    );
  });

  it("P95 query with only a page filter ANDs it after the LLM-span predicate", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200, null, "service_name = 'checkout'");
    await flushPromises();

    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls
      .map(([p]: any) => p.queryReq.query.sql as string)
      .find((s) => s.includes("p95_duration") && !s.includes("GROUP BY"))!;
    expect(sql).toBe(
      'SELECT COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration FROM "default" ' +
        "WHERE gen_ai_operation_name IS NOT NULL AND service_name = 'checkout'",
    );
  });

  // Trace and error counts include non-LLM spans, so their queries must keep scanning every span.
  it("histogram and counts queries keep non-LLM spans; only the usage totals narrow to usage spans", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const { calls } = mockFetchQueryDataWithHttpStream.mock;
    const histogramSql: string = calls[0][0].queryReq.query.sql;
    const countsSql: string = calls[1][0].queryReq.query.sql;
    const usageSql: string = calls[2][0].queryReq.query.sql;
    expect(histogramSql).toContain('FROM "default" GROUP BY ts ORDER BY ts');
    expect(countsSql).toMatch(/as error_count FROM "default"$/);
    for (const sql of [histogramSql, countsSql]) {
      // The LLM predicate may appear only in aggregate FILTERs; a top-level WHERE drops error spans.
      expect(sql).not.toMatch(/[^(]WHERE gen_ai_operation_name IS NOT NULL/);
      expect(sql).not.toMatch(/WHERE \(?gen_ai_usage_/);
    }
    // The usage totals count no traces or errors, so spans without usage add nothing to them.
    expect(usageSql).toMatch(/FROM "default" WHERE \(gen_ai_usage_[^)]*\) GROUP BY trace_id\b/);
    expect(usageSql).not.toContain("trace_count");
    expect(usageSql).not.toContain("error_count");
  });

  it("sparkline SQL scopes p95 latency to LLM calls via per-aggregate FILTER", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const sparkCall = mockFetchQueryDataWithHttpStream.mock.calls.find(([p]: any) =>
      p.queryReq.query.sql.includes("GROUP BY ts"),
    );
    const sql: string = (sparkCall as any)[0].queryReq.query.sql;

    expect(sql).toMatch(
      /approx_percentile_cont\(duration, 0\.95\)\s+FILTER\s*\(WHERE\s+gen_ai_operation_name\s+IS\s+NOT\s+NULL\)/,
    );
  });
});

// ---------------------------------------------------------------------------
// cancelAll
// ---------------------------------------------------------------------------

describe("useLLMInsights — cancelAll", () => {
  // Idle composable: nothing to cancel.
  it("does nothing when no queries are in flight", () => {
    const { cancelAll } = useLLMInsights();
    cancelAll();
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();
  });

  it("cancels every in-flight trace ID with the current org ID", async () => {
    const { fetchAll, cancelAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    cancelAll();
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(4);
    // Verify every trace ID was passed (order doesn't matter).
    const traceIds = mockCancelStreamQuery.mock.calls.map((c) => (c[0] as any).trace_id);
    expect(traceIds).toEqual(expect.arrayContaining(["trace-1", "trace-2", "trace-3", "trace-4"]));
    // Every cancel includes the org id from the (mocked) store.
    for (const [arg] of mockCancelStreamQuery.mock.calls) {
      expect((arg as any).org_id).toBe("test-org");
    }
  });

  // Once a query completes, its trace ID is removed from the active list.
  it("does not cancel queries that already completed", async () => {
    const { fetchAll, cancelAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].complete();
    cbs[1].complete();
    cbs[2].complete();
    cbs[3].complete();

    cancelAll();
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();
  });

  // Errored queries are also removed from the active list (the `error`
  // callback filters the trace ID out before rejecting).
  it("does not cancel queries that already errored", async () => {
    const { fetchAll, cancelAll } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    failQuery(cbs[0], { message: "x" });
    cbs[1].complete();
    cbs[2].complete();
    cbs[3].complete();
    await promise;

    cancelAll();
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SQL surface — light pinning
// ---------------------------------------------------------------------------

describe("useLLMInsights — SQL surface", () => {
  // Pin the column names the queries reference. A future schema rename
  // (e.g. dropping `gen_ai_*`) needs to update these together with the
  // backend, and the test failure here will point that out immediately.
  it("KPI query references the OTEL gen_ai_* fields", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const kpiCall = mockFetchQueryDataWithHttpStream.mock.calls.find(([p]: any) =>
      p.queryReq.query.sql.includes("approx_percentile_cont(duration, 0.95)"),
    );
    expect(kpiCall).toBeTruthy();
    const sql: string = (kpiCall as any)[0].queryReq.query.sql;
    expect(sql).toContain("gen_ai_operation_name");
    expect(sql).toContain("gen_ai_usage_total_tokens");
    expect(sql).toContain("gen_ai_usage_cost");
    expect(sql).toContain("approx_distinct(trace_id)");
    // Error count is trace-level: approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR').
    // Using COUNT(*) FILTER on all spans while dividing by LLM-only request_count
    // produced values >> 100% (e.g. 104350%) on real workloads.
    expect(sql).toMatch(
      /approx_distinct\(trace_id\)\s+FILTER\s*\(WHERE\s+span_status\s*=\s*'ERROR'\)/,
    );
  });

  // Sparkline query bins by `histogram(_timestamp)` (no explicit interval —
  // the backend picks the bucket width) and groups+orders by ts. Without
  // ORDER BY, the chart x-axis is arbitrary.
  it("sparkline query buckets by histogram(_timestamp) with no interval and orders by ts", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const sparkCall = mockFetchQueryDataWithHttpStream.mock.calls.find(([p]: any) =>
      p.queryReq.query.sql.includes("GROUP BY ts"),
    );
    expect(sparkCall).toBeTruthy();
    const sql: string = (sparkCall as any)[0].queryReq.query.sql;
    expect(sql).toContain("histogram(_timestamp)");
    // No interval literal — backend handles bucket width.
    expect(sql).not.toMatch(/histogram\(_timestamp,/);
    expect(sql).toContain("ORDER BY ts");
  });

  // Both queries quote the stream name — important for streams whose
  // names contain hyphens, dots, or other identifier-unsafe chars.
  it("quotes the stream name in both KPI and sparkline queries", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("my-stream.test", 100, 200);
    await flushPromises();

    const sqls = mockFetchQueryDataWithHttpStream.mock.calls.map(
      ([p]: any) => p.queryReq.query.sql,
    );
    for (const sql of sqls) {
      expect(sql).toContain(`FROM "my-stream.test"`);
    }
  });

  it("agent-scoped KPI and sparkline queries use direct canonical agent predicates", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("agent-stream", 100, 200, {
      name: "support-agent",
      id: "agent-123",
      source_stream: "agent-stream",
      source_stream_type: "traces",
    });
    await flushPromises();

    const sqls = mockFetchQueryDataWithHttpStream.mock.calls.map(
      ([p]: any) => p.queryReq.query.sql,
    );
    expect(sqls).toHaveLength(4);
    for (const sql of sqls) {
      expect(sql).toContain(`gen_ai_agent_name = 'support-agent'`);
      expect(sql).not.toContain("trace_id IN (SELECT trace_id");
    }
  });
});
