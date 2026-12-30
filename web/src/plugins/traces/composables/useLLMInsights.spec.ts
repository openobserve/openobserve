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
import type { InsightsView } from "./useInsightsLoad";
import { agentFallbackUsage, llmCallUsageSum } from "../config/llmInsightsPanels";

beforeEach(() => {
  vi.clearAllMocks();
  traceIdCounter = 0;
  mockStoreState.zoConfig.sql_base64_enabled = false;
});

/**
 * Helper — drive a single-row response into a query's callbacks.
 * Matches the shape returned by the real streaming endpoint.
 */
function driveKpiHits(callbacks: any, row: Record<string, number | string>) {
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
    expect(isRef(api.p95Unavailable)).toBe(true);
    expect(isRef(api.error)).toBe(true);
    expect(isRef(api.lastRunAt)).toBe(true);
    expect(isRef(api.availableStreams)).toBe(true);
    expect(isRef(api.streamsLoaded)).toBe(true);
    // Methods
    expect(typeof api.fetchAll).toBe("function");
    expect(typeof api.cancelAll).toBe("function");
  });

  it("starts with empty KPI / sparkline / streams state", () => {
    const { kpi, sparklines, availableStreams, streamsLoaded, lastRunAt, loading, error } =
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
    expect(lastRunAt.value).toBeNull();
    expect(loading.value).toBe(false);
    expect(error.value).toBeNull();
  });

  // Refs are per-mount (no module-level singleton state) — two consumers
  // get independent buckets. Enforced by code review + this test.
  it("returns independent state for separate composable instances", () => {
    const a = useLLMInsights();
    const b = useLLMInsights();
    a.restore({
      kpi: { ...a.kpi.value, totalCost: 42 },
      sparklines: a.sparklines.value,
      ...{
        view: null,
        at: 1,
        error: null,
        partialReasons: null,
        p95Unavailable: false,
        hasAgentOnlyUsage: false,
      },
    });
    expect(b.kpi.value.totalCost).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// fetchAll — early returns
// ---------------------------------------------------------------------------

describe("useLLMInsights — partial answers", () => {
  // The histogram, the counts with P95, and the agent-only usage.
  it.each([0, 1, 2])("reports query %i cut short, keeping its numbers", async (cut) => {
    const { fetchAll, kpi, error, partialReasons } = useLLMInsights();
    const load = fetchAll("default", 100, 200);
    await flushPromises();
    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    expect(cbs).toHaveLength(3);
    driveKpiHits(cbs[0], { ts: "t0", llm_cost: 1.5 });
    cbs[cut].data(null, {
      content: { results: { hits: [], is_partial: true, function_error: ["range was cut"] } },
    });
    cbs.forEach((c) => c.complete());

    expect((await load)?.partialReasons).toEqual(["range was cut"]);
    expect(partialReasons.value).toEqual(["range was cut"]);
    expect(error.value).toBeNull();
    expect(kpi.value.totalCost).toBe(1.5);
  });

  it("counts a stream that ends early as partial, and clears the mark on a whole answer", async () => {
    const { fetchAll, partialReasons } = useLLMInsights();
    const answer = async (from: number, end?: { partial: boolean }) => {
      const load = fetchAll("default", 100, 200);
      await flushPromises();
      mockFetchQueryDataWithHttpStream.mock.calls
        .slice(from)
        .forEach(([, c]: any, i) => c.complete(null, i === 1 ? end : undefined));
      return load;
    };
    expect((await answer(0, { partial: true }))?.partialReasons).toEqual([]);
    expect(partialReasons.value).toEqual([]);
    expect((await answer(3))?.partialReasons).toBeNull();
    expect(partialReasons.value).toBeNull();
  });
});

describe("useLLMInsights — a cancelled load leaves what was shown", () => {
  // Query order: the histogram, the counts with P95, the agent-only usage.
  const start = async (api: ReturnType<typeof useLLMInsights>) => {
    const from = mockFetchQueryDataWithHttpStream.mock.calls.length;
    const load = api.fetchAll("default", 100, 200);
    await flushPromises();
    const queries = mockFetchQueryDataWithHttpStream.mock.calls
      .slice(from)
      .map(([, callbacks]: any) => callbacks);
    return { load, queries };
  };
  const answer = (queries: any[], cost: number, p95: number) => {
    driveKpiHits(queries[0], { ts: "t0", llm_cost: cost });
    driveKpiHits(queries[1], { p95_duration: p95 });
  };
  const shown = (api: ReturnType<typeof useLLMInsights>) => ({
    cost: api.kpi.value.totalCost,
    p95: api.kpi.value.p95DurationMicros,
    p95Unavailable: api.p95Unavailable.value,
    partialReasons: api.partialReasons.value,
    error: api.error.value,
  });

  it.each([
    {
      name: "a partial answer's warning",
      end: (queries: any[]) =>
        queries.forEach((q, i) => q.complete(null, i === 0 ? { partial: true } : undefined)),
      expected: { cost: 1, p95: 5, p95Unavailable: false, partialReasons: [], error: null },
    },
    {
      name: "a failed P95",
      end: async (queries: any[]) => {
        queries[0].complete();
        queries[2].complete();
        await flushPromises();
        failQuery(queries[1], { message: "p95 failed" });
        await flushPromises();
        // The counts are asked again without P95.
        mockFetchQueryDataWithHttpStream.mock.calls.at(-1)![1].complete();
      },
      expected: { cost: 1, p95: 0, p95Unavailable: true, partialReasons: null, error: null },
    },
    {
      name: "a failed load's error",
      end: (queries: any[]) => {
        failQuery(queries[0], { message: "boom" });
        queries.slice(1).forEach((q) => q.complete());
      },
      expected: { cost: 0, p95: 0, p95Unavailable: false, partialReasons: null, error: "boom" },
    },
  ])("keeps $name", async ({ end, expected }) => {
    const api = useLLMInsights();
    const first = await start(api);
    answer(first.queries, 1, 5);
    await end(first.queries);
    await first.load;
    expect(shown(api)).toEqual(expected);

    // A second refresh over a running one must not take the running one's cleared state for the shown one.
    await start(api);
    const { queries } = await start(api);
    // The counts alone are not a load's result, so they do not land next to the older numbers.
    driveKpiHits(queries[1], { p95_duration: 9 });
    queries[1].complete();
    await flushPromises();
    api.cancelAll();
    expect(shown(api)).toEqual(expected);
  });
});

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

describe("useLLMInsights — fetchAll fires 3 parallel queries", () => {
  it("kicks off histogram, whole-window counts+P95, and agent-only usage in parallel (no fetchLatency or usageSql)", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(3);
  });

  const llmSpans = "gen_ai_operation_name IS NOT NULL";
  const usageSpans = "(gen_ai_usage_total_tokens IS NOT NULL OR gen_ai_usage_cost IS NOT NULL)";
  const agentAndFilterScope =
    "(gen_ai_agent_name = 'support-agent' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = 'support-agent')) " +
    "AND (gen_ai_agent_env IS NULL OR gen_ai_agent_env = '') AND service_name = 'checkout'";

  // Distinct counts and percentiles aren't additive across buckets, so they share one whole-window read.
  it("counts LLM traces, errored traces, and whole-window P95 in one flat read", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[1][0].queryReq.query.sql;
    expect(sql).toBe(
      "SELECT approx_distinct(trace_id) as trace_count, " +
        "approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count, " +
        "COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration " +
        `FROM "default" WHERE ${llmSpans}`,
    );
  });

  it("tracks approximate cost spans inside mainSql only when costStatusTracked is true", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200, null, "", false);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.query.sql).not.toContain(
      "approximate_spans",
    );

    fetchAll("default", 100, 200, null, "", true);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream.mock.calls[3][0].queryReq.query.sql).toContain(
      `COUNT(*) FILTER (WHERE gen_ai_usage_cost_status = 'approximate' AND ${usageSpans}) as approximate_spans`,
    );
  });

  it("scopes counts+P95 and agent fallback to the agent and page filter", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll(
      "default",
      100,
      200,
      { name: "support-agent", source_stream: "default", source_stream_type: "traces" },
      "service_name = 'checkout'",
    );
    await flushPromises();

    const scope = agentAndFilterScope;
    const { calls } = mockFetchQueryDataWithHttpStream.mock;
    const countsSql: string = calls[1][0].queryReq.query.sql;
    expect(countsSql.endsWith(`FROM "default" WHERE ${llmSpans} AND ${scope}`)).toBe(true);
    expect(calls[2][0].queryReq.query.sql).toContain(
      `FROM "default" WHERE ${usageSpans} AND (${scope}) GROUP BY trace_id`,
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

  // Usage totals coalesce mainSql (LLM calls) + agentSql (agent-only fallback) with no separate usageSql scan.
  it("never emits a redundant usageSql or plain SUM(gen_ai_usage_*) in stream or agent mode", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();
    fetchAll("default", 100, 200, {
      name: "support-agent",
      source_stream: "default",
      source_stream_type: "traces",
    });
    await flushPromises();

    const sqls = mockFetchQueryDataWithHttpStream.mock.calls.map(
      ([p]: any) => p.queryReq.query.sql as string,
    );
    expect(sqls).toHaveLength(6);
    for (const sql of sqls) {
      expect(sql).not.toContain("as total_cost");
      expect(sql).not.toMatch(/SUM\(\s*gen_ai_usage_/i);
    }
    expect(sqls[3]).toContain("support-agent");
  });

  // Agent-only usage is judged per trace in its own query, so the histogram stays one scan with no subquery.
  it("sums only LLM-call usage per sparkline bucket, over the LLM and usage spans in scope", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll(
      "default",
      100,
      200,
      { name: "support-agent", source_stream: "default", source_stream_type: "traces" },
      "service_name = 'checkout'",
    );
    await flushPromises();

    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[0][0].queryReq.query.sql;
    expect(sql).toContain(`${llmCallUsageSum("gen_ai_usage_total_tokens")} as llm_tokens`);
    expect(sql).toContain(`${llmCallUsageSum("gen_ai_usage_cost")} as llm_cost`);
    expect(sql).toContain(`approx_distinct(trace_id) FILTER (WHERE ${llmSpans}) as trace_count`);
    expect(sql).toContain(
      `FROM "default" WHERE (${llmSpans} OR ${usageSpans}) AND ${agentAndFilterScope} ` +
        "GROUP BY ts ORDER BY ts",
    );
    expect(sql).not.toContain("invoke_agent");
    expect(sql).not.toContain("SELECT trace_id");
  });

  // Grouped per trace over usage spans only, never over every span of a bucket.
  it("buckets agent-only usage per trace in its own query", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll(
      "default",
      100,
      200,
      { name: "support-agent", source_stream: "default", source_stream_type: "traces" },
      "service_name = 'checkout'",
    );
    await flushPromises();

    const scope = ` AND (${agentAndFilterScope})`;
    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[2][0].queryReq.query.sql;
    expect(sql).toContain(
      "SELECT histogram(first_ts) as ts, CASE WHEN trace_id IS NULL THEN 1 ELSE 0 END as untraced, " +
        "SUM(tokens) as agent_tokens, SUM(cost) as agent_cost FROM (",
    );
    expect(sql).not.toMatch(/span_status|UNION ALL/);
    expect(sql).toContain(`${agentFallbackUsage("gen_ai_usage_total_tokens")} as tokens`);
    expect(sql).toContain(`${agentFallbackUsage("gen_ai_usage_cost")} as cost`);
    expect(sql).toContain(`FROM "default" WHERE ${usageSpans}${scope} GROUP BY trace_id HAVING`);
    expect(sql).toContain("GROUP BY ts, untraced ORDER BY ts");
    expect(sql).not.toMatch(/histogram\((_timestamp|first_ts),/);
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

    // The newer call (calls 3..5) finishes.
    driveKpiHits(cbs[3], {
      ts: "t0",
      request_count: 2,
      trace_count: 2,
      llm_tokens: 20,
      llm_cost: 2,
    });
    cbs[3].complete();
    driveKpiHits(cbs[4], { trace_count: 2, error_count: 0, p95_duration: 222 });
    cbs[4].complete();
    cbs[5].complete();
    const latest = await second;

    // Responses of the older call (calls 0..2) that still arrive are ignored.
    driveKpiHits(cbs[0], {
      ts: "t0",
      request_count: 9,
      trace_count: 9,
      llm_tokens: 90,
      llm_cost: 9,
    });
    cbs[0].complete();
    driveKpiHits(cbs[1], { trace_count: 9, error_count: 9, p95_duration: 999 });
    cbs[1].complete();
    cbs[2].complete();
    expect(await first).toBeNull();

    expect(kpi.value.traceCount).toBe(2);
    expect(kpi.value.totalCost).toBe(2);
    expect(kpi.value.p95DurationMicros).toBe(222);
    expect(latest?.kpi.totalCost).toBe(2);
    expect(latest?.kpi.p95DurationMicros).toBe(222);
  });

  // A superseded load's queries would otherwise keep scanning on the server.
  it("a newer fetchAll cancels this instance's in-flight queries; the older load resolves null and writes nothing", async () => {
    const { fetchAll, kpi, lastRunAt, loading, p95Loading, error } = useLLMInsights();
    const first = fetchAll("stream_a", 100, 200);
    // Another instance (a version-compare arm) keeps its own queries.
    useLLMInsights().fetchAll("stream_c", 100, 200);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(6);
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();

    fetchAll("stream_b", 100, 200);
    expect(mockCancelStreamQuery.mock.calls.map((c) => c[0])).toEqual(
      ["trace-1", "trace-2", "trace-3"].map((trace_id) => ({
        trace_id,
        org_id: "test-org",
      })),
    );
    // Settled by the cancel alone: no response was driven.
    expect(await first).toBeNull();
    expect(kpi.value.traceCount).toBe(0);
    expect(lastRunAt.value).toBeNull();
    expect(error.value).toBeNull();
    // The loaders belong to the newer load, whose own queries are not cancelled.
    expect(loading.value).toBe(true);
    expect(p95Loading.value).toBe(true);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(9);
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(3);
  });

  // The transport drops its callbacks on cancel, so cancelAll settles the queries itself.
  it("cancelAll settles an in-flight load: it resolves null, ends its loaders and writes nothing", async () => {
    const { fetchAll, cancelAll, lastRunAt, loading, p95Loading } = useLLMInsights();
    const inFlight = fetchAll("stream_a", 100, 200);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(3);

    cancelAll();
    expect(await inFlight).toBeNull();
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(3);
    expect(loading.value).toBe(false);
    expect(p95Loading.value).toBe(false);
    // The settled summary was not written.
    expect(lastRunAt.value).toBeNull();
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
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(3);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    driveKpiHits(cbs[0], { ts: "t0", request_count: 9, llm_tokens: 90, llm_cost: 9 });
    cbs[0].complete();
    driveKpiHits(cbs[1], { trace_count: 9, error_count: 9, p95_duration: 999 });
    cbs[1].complete();
    cbs[2].complete();
    expect(await inFlight).toBeNull();

    expect(kpi.value.totalCost).toBe(5);
    expect(kpi.value.p95DurationMicros).toBe(555);
    expect(sparklines.value.cost).toEqual([1]);
    expect(loading.value).toBe(false);
  });
});

describe("useLLMInsights — fetchAll resolves and populates KPI on success", () => {
  // call 0 = histogram (requests, llm tokens/cost, approximate), 1 = counts + P95, 2 = agent-only usage.
  it("sums histogram + agent buckets for totals and takes distinct counts + P95 from countsSql", async () => {
    const { fetchAll, kpi, lastRunAt, error } = useLLMInsights();
    const promise = fetchAll("default", 100, 200, null, "", true);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);

    allCallbacks[0].data(null, {
      content: {
        results: {
          hits: [
            {
              ts: "1970-01-01T00:00:00",
              request_count: 60,
              trace_count: 15,
              llm_tokens: 30_000,
              llm_cost: 0.7,
              p95_duration: 8_000,
              approximate_spans: 2,
            },
            {
              ts: "1970-01-01T00:00:10",
              request_count: 40,
              trace_count: 10,
              llm_tokens: 18_000,
              llm_cost: 0.5,
              p95_duration: 9_000,
              approximate_spans: 1,
            },
          ],
        },
      },
    });
    allCallbacks[0].complete();

    // Whole-window counts + P95 in one row.
    driveKpiHits(allCallbacks[1], { trace_count: 22, error_count: 2, p95_duration: 9_000 });
    allCallbacks[1].complete();
    allCallbacks[2].complete();

    await promise;

    expect(kpi.value).toEqual({
      requestCount: 100,
      traceCount: 22,
      errorCount: 2,
      totalTokens: 48_000,
      totalCost: 1.2,
      approximateSpans: 3,
      costStatusTracked: true,
      p95DurationMicros: 9_000,
    });
    expect(lastRunAt.value).not.toBeNull();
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
      llm_tokens: 10,
      llm_cost: 0.1,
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
    await promise;

    expect(kpi.value.requestCount).toBe(12);
    expect(sparklines.value.traces).toEqual([1, 1]);
  });

  it("clears both loading and p95Loading once the coalesced summary settles", async () => {
    const { fetchAll, loading, p95Loading, kpi, lastRunAt } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);

    expect(loading.value).toBe(true);
    expect(p95Loading.value).toBe(true);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    allCallbacks[0].data(null, {
      content: {
        results: {
          hits: [
            {
              ts: "1970-01-01T00:00:00",
              request_count: 5,
              trace_count: 3,
              llm_tokens: 100,
              llm_cost: 0.5,
              p95_duration: 0,
            },
          ],
        },
      },
    });
    allCallbacks[0].complete();
    driveKpiHits(allCallbacks[1], { trace_count: 3, error_count: 0, p95_duration: 7_000 });
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    await promise;

    expect(loading.value).toBe(false);
    expect(p95Loading.value).toBe(false);
    expect(lastRunAt.value).not.toBeNull();
    expect(kpi.value.requestCount).toBe(5);
    expect(kpi.value.p95DurationMicros).toBe(7_000);
  });

  // Defensive: a row with missing/garbage numeric fields shouldn't crash
  // the page — every field coerces with `Number(x) || 0`.
  it("coerces missing / NaN numeric fields to 0", async () => {
    const { fetchAll, kpi } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    driveKpiHits(allCallbacks[0], { request_count: "not-a-number", llm_cost: "nope" } as any);
    allCallbacks[0].complete();
    driveKpiHits(allCallbacks[1], { trace_count: "nope", p95_duration: "nope" } as any);
    allCallbacks[1].complete();
    allCallbacks[2].complete();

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
    const { fetchAll, error, loading, p95Loading } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    failQuery(allCallbacks[0], { code: 400, message: "Search field not found: no_such_col" });
    allCallbacks[1].complete();
    allCallbacks[2].complete();

    await promise;
    expect(error.value).toBe("Search field not found: no_such_col");
    expect(loading.value).toBe(false);
    expect(p95Loading.value).toBe(false);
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

    await promise;
    expect(error.value).toBe("Failed to fetch query data");
  });

  it("replaces everything it showed when a load fails, and forgets it all on clear", async () => {
    const { fetchAll, restore, clear, kpi, sparklines, view, error, lastRunAt } = useLLMInsights();
    const empty = { kpi: kpi.value, sparklines: sparklines.value };
    const asked = { key: "b" } as InsightsView;
    restore({
      kpi: { ...kpi.value, traceCount: 5 },
      sparklines: { ...sparklines.value, traces: [5] },
      view: { key: "a" } as InsightsView,
      at: 1,
      error: null,
      partialReasons: ["clamped"],
      p95Unavailable: true,
      hasAgentOnlyUsage: true,
    });
    const promise = fetchAll("default", 100, 200, null, "", false, { view: asked });
    await flushPromises();
    failQuery(mockFetchQueryDataWithHttpStream.mock.calls[0][1], { message: "x" });
    await promise;
    expect({ kpi: kpi.value, sparklines: sparklines.value }).toEqual(empty);
    expect([view.value, error.value]).toEqual([asked, "x"]);

    clear();
    expect([view.value, error.value, lastRunAt.value]).toEqual([null, null, null]);
  });

  it("shows a partial answer's numbers with the server's reasons, then drops them once whole", async () => {
    const { fetchAll, kpi, error, lastRunAt, partialReasons } = useLLMInsights();
    const answer = async (from: number, end: (cbs: any[]) => void) => {
      const load = fetchAll("default", 100, 200);
      await flushPromises();
      const cbs = mockFetchQueryDataWithHttpStream.mock.calls.slice(from).map(([, c]: any) => c);
      driveKpiHits(cbs[0], { ts: "t0", request_count: 5, llm_tokens: 100, llm_cost: 1.5 });
      end(cbs);
      return load;
    };

    const marked = await answer(0, (cbs) => {
      cbs[0].data(null, {
        content: { results: { hits: [], is_partial: true, function_error: ["range was cut"] } },
      });
      cbs.forEach((c) => c.complete());
    });
    expect(marked?.partialReasons).toEqual(["range was cut"]);
    expect(partialReasons.value).toEqual(["range was cut"]);
    expect(error.value).toBeNull();
    expect(lastRunAt.value).not.toBeNull();
    expect(kpi.value.totalCost).toBe(1.5);

    // A stream that ends early gives no reason.
    const endedEarly = await answer(3, (cbs) => {
      cbs[0].complete();
      cbs[1].complete(null, { partial: true });
      cbs[2].complete();
    });
    expect(endedEarly?.partialReasons).toEqual([]);
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(6);

    const whole = await answer(6, (cbs) => cbs.forEach((c) => c.complete()));
    expect(whole?.partialReasons).toBeNull();
    expect(partialReasons.value).toBeNull();
  });

  it.each([
    { name: "found", hits: [{ ts: "t0", agent_tokens: 1, agent_cost: 0 }], end: {}, found: true },
    { name: "not found", hits: [], end: {}, found: false },
    { name: "cut short", hits: [], end: { partial: true }, found: true },
  ])(
    "knows about agent-only usage as soon as its own query ends, per load: $name",
    async ({ hits, end, found }) => {
      const { fetchAll, loading } = useLLMInsights();
      const onAgentOnlyUsage = vi.fn();
      const first = fetchAll("default", 100, 200, null, "", false, { onAgentOnlyUsage });
      await flushPromises();
      expect(onAgentOnlyUsage).not.toHaveBeenCalled();
      const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
      cbs[2].data(null, { content: { results: { hits } } });
      cbs[2].complete(null, end);
      await flushPromises();
      expect(loading.value).toBe(true);
      expect(onAgentOnlyUsage.mock.calls).toEqual([[found]]);
      cbs[0].complete();
      cbs[1].complete();
      expect((await first)?.hasAgentOnlyUsage).toBe(found);

      // A superseded load says nothing any more.
      void fetchAll("default", 100, 200, null, "", false, { onAgentOnlyUsage });
      await flushPromises();
      void fetchAll("default", 100, 200);
      mockFetchQueryDataWithHttpStream.mock.calls[5][1].complete();
      await flushPromises();
      expect(onAgentOnlyUsage).toHaveBeenCalledTimes(1);
    },
  );

  it("retries counts without P95 when combined counts+P95 fails while sibling queries succeed", async () => {
    const { fetchAll, kpi, p95Unavailable, error, lastRunAt } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    driveKpiHits(cbs[0], {
      ts: "t0",
      request_count: 4,
      trace_count: 2,
      llm_tokens: 40,
      llm_cost: 0.4,
    });
    cbs[0].complete();
    failQuery(cbs[1], { code: 500, message: "p95 OOM" });
    cbs[2].complete();
    await flushPromises();

    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(4);
    const fallbackSql: string =
      mockFetchQueryDataWithHttpStream.mock.calls[3][0].queryReq.query.sql;
    expect(fallbackSql).not.toContain("approx_percentile_cont");
    const fallbackCb = mockFetchQueryDataWithHttpStream.mock.calls[3][1];
    driveKpiHits(fallbackCb, { trace_count: 2, error_count: 1 });
    fallbackCb.complete();

    const snap = await promise;
    expect(snap).not.toBeNull();
    expect(error.value).toBeNull();
    expect(lastRunAt.value).not.toBeNull();
    expect(p95Unavailable.value).toBe(true);
    expect(kpi.value.traceCount).toBe(2);
    expect(kpi.value.errorCount).toBe(1);
    expect(kpi.value.p95DurationMicros).toBe(0);
  });

  it("stages P95-free retry counts independently from any hits received before countsSql failed", async () => {
    const { fetchAll, kpi, p95Unavailable } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    driveKpiHits(cbs[0], {
      ts: "t0",
      request_count: 1,
      trace_count: 1,
      llm_tokens: 10,
      llm_cost: 0.1,
    });
    cbs[0].complete();
    // Combined counts+P95 emits partial counts before failing; retry returns zero rows.
    driveKpiHits(cbs[1], { trace_count: 99, error_count: 9, p95_duration: 500 });
    failQuery(cbs[1], { code: 500, message: "p95 failed" });
    cbs[2].complete();
    await flushPromises();

    const fallbackCb = mockFetchQueryDataWithHttpStream.mock.calls[3][1];
    fallbackCb.complete();

    await promise;
    expect(p95Unavailable.value).toBe(true);
    expect(kpi.value.traceCount).toBe(0);
    expect(kpi.value.errorCount).toBe(0);
    expect(kpi.value.p95DurationMicros).toBe(0);
  });

  it("fences the P95 fallback retry when cancelled or when a sibling query already failed", async () => {
    const { fetchAll, cancelAll } = useLLMInsights();
    const first = fetchAll("default", 100, 200);
    await flushPromises();
    const cbs1 = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cancelAll();
    failQuery(cbs1[1], { code: 500, message: "late p95 error" });
    await first;
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(3);

    const second = fetchAll("default", 100, 200);
    await flushPromises();
    const cbs2 = mockFetchQueryDataWithHttpStream.mock.calls.slice(3).map(([, c]: any) => c);
    failQuery(cbs2[0], { code: 500, message: "histogram failed" });
    await flushPromises();
    failQuery(cbs2[1], { code: 500, message: "counts failed" });
    cbs2[2].complete();
    await second;
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(6);
  });
});

// ---------------------------------------------------------------------------
// fetchAll — sparkline accumulation
// ---------------------------------------------------------------------------

describe("useLLMInsights — sparklines accumulation", () => {
  it("populates 5 series from a single bucket row", async () => {
    const { fetchAll, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const allCallbacks = mockFetchQueryDataWithHttpStream.mock.calls.map(([, cbs]: any) => cbs);
    allCallbacks[0].data(null, {
      content: {
        results: {
          hits: [
            {
              ts: "1970-01-01T00:00:00",
              request_count: 10,
              trace_count: 5,
              error_count: 1,
              llm_tokens: 1234,
              llm_cost: 0.12,
              p95_duration: 800,
            },
          ],
        },
      },
    });
    allCallbacks[0].complete();
    allCallbacks[1].complete();
    allCallbacks[2].complete();

    await promise;
    expect(sparklines.value.cost).toEqual([0.12]);
    expect(sparklines.value.tokens).toEqual([1234]);
    expect(sparklines.value.traces).toEqual([5]);
    expect(sparklines.value.p95Micros).toEqual([800]);
    // error rate = error_count / trace_count = 1/5 = 20%
    expect(sparklines.value.errorRate).toEqual([20]);
  });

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
              llm_tokens: 100,
              llm_cost: 1,
              p95_duration: 1,
              trace_count: 10,
              error_count: 2,
            },
            {
              ts: "1970-01-01T00:00:10",
              request_count: 20,
              llm_tokens: 200,
              llm_cost: 2,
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

    await promise;
    expect(sparklines.value.tokens).toEqual([100, 200]);
    expect(sparklines.value.cost).toEqual([1, 2]);
    // error rate = error_count / trace_count: 2/10*100=20, 0/20*100=0
    expect(sparklines.value.errorRate).toEqual([20, 0]);
  });

  it("emits errorRate=0 for buckets with zero requests", async () => {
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
              request_count: 0,
              llm_tokens: 0,
              llm_cost: 0,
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

    await promise;
    expect(sparklines.value.errorRate).toEqual([0]);
  });

  // T1 (chat, $1) and T2 (usage only on its agent span, $2) share a bucket: tile and sparkline both add up to $3.
  it("adds an agent-only trace's usage to its bucket and KPI totals so sparkline sums to tile", async () => {
    const { fetchAll, kpi, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].data(null, {
      content: {
        results: {
          hits: [
            { ts: "t0", request_count: 3, trace_count: 2, llm_tokens: 100, llm_cost: 1 },
            { ts: "t1", request_count: 1, trace_count: 1, llm_tokens: 50, llm_cost: 0.5 },
          ],
        },
      },
    });
    cbs[0].complete();
    cbs[1].complete();
    driveKpiHits(cbs[2], { ts: "t0", agent_tokens: 200, agent_cost: 2 });
    cbs[2].complete();

    await promise;
    expect(sparklines.value.cost).toEqual([3, 0.5]);
    expect(sparklines.value.tokens).toEqual([300, 50]);
    expect(kpi.value.totalCost).toBe(3.5);
    expect(kpi.value.totalTokens).toBe(350);
  });

  it("counts agent usage that carries no trace id in the totals, not in a bucket", async () => {
    const { fetchAll, kpi, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();
    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    driveKpiHits(cbs[0], {
      ts: "t0",
      request_count: 1,
      trace_count: 1,
      llm_tokens: 5,
      llm_cost: 1,
    });
    driveKpiHits(cbs[2], { ts: "t0", untraced: 1, agent_tokens: 200, agent_cost: 2 });
    cbs.forEach((c: any) => c.complete());

    expect((await promise)?.hasAgentOnlyUsage).toBe(true);
    expect(kpi.value).toMatchObject({ totalTokens: 205, totalCost: 3 });
    expect(sparklines.value).toMatchObject({ tokens: [5], cost: [1] });
  });

  // A bucket's agent-only usage can arrive in parts, or again as a later running answer.
  it.each([
    { streamingAggs: false, expected: 300 },
    { streamingAggs: true, expected: 250 },
  ])(
    "adds up a bucket's agent-only usage across partitions, and replaces it under streaming_aggs ($streamingAggs)",
    async ({ streamingAggs, expected }) => {
      const { fetchAll, sparklines } = useLLMInsights();
      const promise = fetchAll("default", 100, 200);
      await flushPromises();

      const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
      driveKpiHits(cbs[0], { ts: "t0", trace_count: 1, llm_tokens: 0, llm_cost: 0 });
      const reply = (agentTokens: number) => {
        cbs[2].data(null, {
          type: "search_response_metadata",
          content: { streaming_aggs: streamingAggs, results: {} },
        });
        cbs[2].data(null, {
          type: "search_response_hits",
          content: { results: { hits: [{ ts: "t0", agent_tokens: agentTokens, agent_cost: 0 }] } },
        });
      };
      reply(50);
      reply(250);
      cbs.forEach((c) => c.complete());

      await promise;
      expect(sparklines.value.tokens).toEqual([expected]);
    },
  );

  it("clears earlier agent-only rows on an authoritative empty streaming_aggs replacement", async () => {
    const { fetchAll, kpi, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    driveKpiHits(cbs[0], {
      ts: "t0",
      request_count: 1,
      trace_count: 1,
      llm_tokens: 100,
      llm_cost: 1,
    });
    cbs[0].complete();
    cbs[1].complete();

    const meta = {
      type: "search_response_metadata",
      content: { streaming_aggs: true, results: {} },
    };
    cbs[2].data(null, meta);
    cbs[2].data(null, {
      type: "search_response_hits",
      content: { results: { hits: [{ ts: "t0", agent_tokens: 100, agent_cost: 1 }] } },
    });
    // Later partition resolves the trace as an LLM trace: authoritative empty replacement clears it.
    cbs[2].data(null, meta);
    cbs[2].data(null, {
      type: "search_response_hits",
      content: { results: { hits: [] } },
    });
    cbs[2].complete();

    expect((await promise)?.hasAgentOnlyUsage).toBe(false);
    expect(kpi.value.totalCost).toBe(1);
    expect(kpi.value.totalTokens).toBe(100);
    expect(sparklines.value.cost).toEqual([1]);
  });

  // 5 LLM traces among 10: the non-LLM traces and their errors stay out of tile and sparkline.
  it("rates a mixed stream's errors over its LLM traces, bucket by bucket", async () => {
    const { fetchAll, kpi, sparklines } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].data(null, {
      content: {
        results: {
          hits: [
            { ts: "t0", request_count: 5, trace_count: 2, error_count: 0 },
            { ts: "t1", request_count: 2, trace_count: 2, error_count: 1 },
            { ts: "t2", request_count: 1, trace_count: 1, error_count: 1 },
          ],
        },
      },
    });
    cbs[0].complete();
    driveKpiHits(cbs[1], { trace_count: 5, error_count: 2 });
    cbs[1].complete();
    cbs[2].complete();

    await promise;
    expect(kpi.value.traceCount).toBe(5);
    expect(kpi.value.errorCount).toBe(2);
    expect(sparklines.value.traces).toEqual([2, 2, 1]);
    expect(sparklines.value.errorRate).toEqual([0, 50, 100]);
  });
});

// ---------------------------------------------------------------------------
// Error rate — regression tests for the > 100% bug
// ---------------------------------------------------------------------------

describe("useLLMInsights — error rate is always [0%, 100%]", () => {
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
              llm_tokens: 0,
              llm_cost: 0,
              p95_duration: 0,
            },
          ],
        },
      },
    });
    cbs[0].complete();
    cbs[1].complete();
    cbs[2].complete();

    await promise;
    expect(sparklines.value.errorRate[0]).toBe(0);
  });

  it("counts and sparkline SQL count distinct errored traces, never errored spans", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    for (const call of [0, 1]) {
      const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[call][0].queryReq.query.sql;
      expect(sql).not.toMatch(/COUNT\(\*\)\s+FILTER\s*\(WHERE\s+span_status\s*=\s*'ERROR'\)/);
      expect(sql).toMatch(/approx_distinct\(trace_id\) FILTER \(WHERE span_status = 'ERROR'/);
    }
  });

  it("folds whole-window P95 into countsSql with no separate fetchLatency scan", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const p95Calls = mockFetchQueryDataWithHttpStream.mock.calls.filter(
      ([p]: any) =>
        p.queryReq.query.sql.includes("approx_percentile_cont(duration, 0.95)") &&
        !p.queryReq.query.sql.includes("GROUP BY ts"),
    );
    expect(p95Calls).toHaveLength(1);
    const sql: string = (p95Calls[0] as any)[0].queryReq.query.sql;

    expect(sql).toBe(
      "SELECT approx_distinct(trace_id) as trace_count, " +
        "approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count, " +
        'COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration FROM "default" ' +
        "WHERE gen_ai_operation_name IS NOT NULL",
    );
    expect(sql).not.toContain("histogram(");
    expect(sql).not.toContain("gen_ai_usage_cost");
  });

  it("counts+P95 query puts the LLM-span predicate before the agent and page filters in WHERE", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll(
      "default",
      100,
      200,
      { name: "support-agent", source_stream: "default", source_stream_type: "traces" },
      "trace_id IN ('t1','t2')",
    );
    await flushPromises();

    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls
      .map(([p]: any) => p.queryReq.query.sql as string)
      .find((s) => s.includes("p95_duration") && !s.includes("GROUP BY"))!;
    expect(sql).toBe(
      "SELECT approx_distinct(trace_id) as trace_count, " +
        "approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count, " +
        'COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration FROM "default" ' +
        "WHERE gen_ai_operation_name IS NOT NULL AND (gen_ai_agent_name = 'support-agent' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = 'support-agent')) " +
        "AND (gen_ai_agent_env IS NULL OR gen_ai_agent_env = '') " +
        "AND trace_id IN ('t1','t2')",
    );
  });

  it("counts+P95 query with only a page filter ANDs it after the LLM-span predicate", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200, null, "service_name = 'checkout'");
    await flushPromises();

    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls
      .map(([p]: any) => p.queryReq.query.sql as string)
      .find((s) => s.includes("p95_duration") && !s.includes("GROUP BY"))!;
    expect(sql).toBe(
      "SELECT approx_distinct(trace_id) as trace_count, " +
        "approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count, " +
        'COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration FROM "default" ' +
        "WHERE gen_ai_operation_name IS NOT NULL AND service_name = 'checkout'",
    );
  });

  // Agent attributes sit on every span of an agent trace, so errors count flat beside the traces.
  it("counts errors flat over LLM spans with only 3 queries total (no usageSql or fetchLatency)", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const [histogramSql, countsSql, agentSql]: string[] =
      mockFetchQueryDataWithHttpStream.mock.calls.map(([p]: any) => p.queryReq.query.sql);
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(3);
    expect(histogramSql).toContain(
      "approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR' AND gen_ai_operation_name IS NOT NULL) as error_count",
    );
    expect(countsSql).toContain("WHERE gen_ai_operation_name IS NOT NULL");
    for (const sql of [histogramSql, countsSql, agentSql]) expect(sql).not.toContain("trace_id IN");
    expect(agentSql).not.toContain("span_status");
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
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(3);
    const traceIds = mockCancelStreamQuery.mock.calls.map((c) => (c[0] as any).trace_id);
    expect(traceIds).toEqual(expect.arrayContaining(["trace-1", "trace-2", "trace-3"]));
    for (const [arg] of mockCancelStreamQuery.mock.calls) {
      expect((arg as any).org_id).toBe("test-org");
    }
  });

  it("does not cancel queries that already completed", async () => {
    const { fetchAll, cancelAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].complete();
    cbs[1].complete();
    cbs[2].complete();

    cancelAll();
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();
  });

  it("does not cancel queries that already errored", async () => {
    const { fetchAll, cancelAll } = useLLMInsights();
    const promise = fetchAll("default", 100, 200);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    failQuery(cbs[0], { message: "x" });
    cbs[1].complete();
    cbs[2].complete();
    await promise;

    cancelAll();
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SQL surface — light pinning
// ---------------------------------------------------------------------------

describe("useLLMInsights — SQL surface", () => {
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
  });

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
    expect(sql).not.toMatch(/histogram\(_timestamp,/);
    expect(sql).toContain("ORDER BY ts");
  });

  it("quotes the stream name in every query", async () => {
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
    expect(sqls).toHaveLength(3);
    for (const sql of sqls) {
      expect(sql).toContain(`gen_ai_agent_name = 'support-agent'`);
      expect(sql).not.toContain("trace_id IN (SELECT trace_id");
    }
  });
});
