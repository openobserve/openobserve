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
import { traceUsageSum } from "../llmAttribution";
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
      ...{ view: null, at: 1, error: null, partialReasons: null, p95Unavailable: false },
    });
    expect(b.kpi.value.totalCost).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// fetchAll — early returns
// ---------------------------------------------------------------------------

describe("useLLMInsights — partial answers", () => {
  // The histogram, the counts, the usage totals, the agent-only usage and P95.
  it.each([0, 1, 2, 3, 4])("reports query %i cut short, keeping its numbers", async (cut) => {
    const { fetchAll, kpi, error, partialReasons } = useLLMInsights();
    const load = fetchAll("default", 100, 200);
    await flushPromises();
    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    expect(cbs).toHaveLength(5);
    driveKpiHits(cbs[2], { total_cost: 1.5 });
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
    expect((await answer(5))?.partialReasons).toBeNull();
    expect(partialReasons.value).toBeNull();
  });
});

describe("useLLMInsights — a cancelled load leaves what was shown", () => {
  // Query order: the histogram, the counts, the usage totals, the agent-only usage, P95.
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
    driveKpiHits(queries[2], { total_cost: cost });
    driveKpiHits(queries[4], { p95_duration: p95 });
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
      end: (queries: any[]) => {
        failQuery(queries[4], { message: "p95 failed" });
        queries.slice(0, 4).forEach((q) => q.complete());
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
    end(first.queries);
    await first.load;
    expect(shown(api)).toEqual(expected);

    // A second refresh over a running one must not take the running one's cleared state for the shown one.
    await start(api);
    const { queries } = await start(api);
    // P95 alone is not a load's result, so it does not land next to the older numbers.
    driveKpiHits(queries[4], { p95_duration: 9 });
    queries[4].complete();
    await flushPromises();
    api.cancelAll();
    expect(shown(api)).toEqual(expected);
  });

  it("shows no P95, rather than the older load's, when only P95 was still running", async () => {
    const api = useLLMInsights();
    const first = await start(api);
    answer(first.queries, 1, 5);
    first.queries.forEach((q) => q.complete());
    await first.load;

    const { queries } = await start(api);
    driveKpiHits(queries[2], { total_cost: 2 });
    queries.slice(0, 4).forEach((q) => q.complete());
    await flushPromises();
    expect(api.loading.value).toBe(false);
    api.cancelAll();
    expect(shown(api)).toMatchObject({ cost: 2, p95: 0, p95Unavailable: true });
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

describe("useLLMInsights — fetchAll fires 5 parallel queries", () => {
  it("kicks off histogram, whole-window counts, usage totals, agent-only usage + P95 in parallel", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(5);
  });

  const llmSpans = "gen_ai_operation_name IS NOT NULL";
  const usageSpans = "(gen_ai_usage_total_tokens IS NOT NULL OR gen_ai_usage_cost IS NOT NULL)";
  const agentAndFilterScope =
    "(gen_ai_agent_name = 'support-agent' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = 'support-agent')) " +
    "AND (gen_ai_agent_env IS NULL OR gen_ai_agent_env = '') AND service_name = 'checkout'";

  // Distinct counts aren't additive across buckets, so the tiles count over the whole window.
  // Agent attributes sit on every span of an agent trace, so its errored child span is an LLM span.
  it("counts the traces that hold an LLM span, and the errored ones, in one flat read", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[1][0].queryReq.query.sql;
    expect(sql).toBe(
      "SELECT approx_distinct(trace_id) as trace_count, " +
        "approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count " +
        `FROM "default" WHERE ${llmSpans}`,
    );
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

    const scope = agentAndFilterScope;
    const { calls } = mockFetchQueryDataWithHttpStream.mock;
    const countsSql: string = calls[1][0].queryReq.query.sql;
    expect(countsSql.endsWith(`FROM "default" WHERE ${llmSpans} AND ${scope}`)).toBe(true);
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
      .filter((sql) => sql.includes("as total_cost"));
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
    const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[3][0].queryReq.query.sql;
    expect(sql).toContain(
      "SELECT histogram(first_ts) as ts, SUM(tokens) as agent_tokens, SUM(cost) as agent_cost FROM (",
    );
    expect(sql).not.toMatch(/span_status|UNION ALL/);
    expect(sql).toContain(`${agentFallbackUsage("gen_ai_usage_total_tokens")} as tokens`);
    expect(sql).toContain(`${agentFallbackUsage("gen_ai_usage_cost")} as cost`);
    expect(sql).toContain(
      `FROM "default" WHERE trace_id IS NOT NULL AND ${usageSpans}${scope} GROUP BY trace_id HAVING`,
    );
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

    // The newer call (calls 5..9) finishes.
    cbs[5].complete();
    driveKpiHits(cbs[6], { trace_count: 2, error_count: 0 });
    cbs[6].complete();
    driveKpiHits(cbs[7], { total_tokens: 20, total_cost: 2 });
    cbs[7].complete();
    cbs[8].complete();
    driveKpiHits(cbs[9], { p95_duration: 222 });
    cbs[9].complete();
    const latest = await second;

    // Responses of the older call (calls 0..4) that still arrive are ignored.
    cbs[0].complete();
    driveKpiHits(cbs[1], { trace_count: 9, error_count: 9 });
    cbs[1].complete();
    driveKpiHits(cbs[2], { total_tokens: 90, total_cost: 9 });
    cbs[2].complete();
    cbs[3].complete();
    driveKpiHits(cbs[4], { p95_duration: 999 });
    cbs[4].complete();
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
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(10);
    expect(mockCancelStreamQuery).not.toHaveBeenCalled();

    fetchAll("stream_b", 100, 200);
    expect(mockCancelStreamQuery.mock.calls.map((c) => c[0])).toEqual(
      ["trace-1", "trace-2", "trace-3", "trace-4", "trace-5"].map((trace_id) => ({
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
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(15);
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(5);
  });

  // The transport drops its callbacks on cancel, so cancelAll settles the queries itself.
  it("cancelAll settles an in-flight load: it resolves null, ends its loaders and writes nothing", async () => {
    const { fetchAll, cancelAll, lastRunAt, loading, p95Loading } = useLLMInsights();
    const inFlight = fetchAll("stream_a", 100, 200);
    await flushPromises();
    expect(mockFetchQueryDataWithHttpStream).toHaveBeenCalledTimes(5);

    cancelAll();
    expect(await inFlight).toBeNull();
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(5);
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
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(5);
    await flushPromises();

    const cbs = mockFetchQueryDataWithHttpStream.mock.calls.map(([, c]: any) => c);
    cbs[0].complete();
    driveKpiHits(cbs[1], { trace_count: 9, error_count: 9 });
    cbs[1].complete();
    driveKpiHits(cbs[2], { total_tokens: 90, total_cost: 9 });
    cbs[2].complete();
    cbs[3].complete();
    driveKpiHits(cbs[4], { p95_duration: 999 });
    cbs[4].complete();
    expect(await inFlight).toBeNull();

    expect(kpi.value.totalCost).toBe(5);
    expect(kpi.value.p95DurationMicros).toBe(555);
    expect(sparklines.value.cost).toEqual([1]);
    expect(loading.value).toBe(false);
  });
});

describe("useLLMInsights — fetchAll resolves and populates KPI on success", () => {
  // call 0 = histogram (requests summed), 1 = counts, 2 = usage totals, 3 = per-trace parts, 4 = P95.
  it("sums histogram buckets for requests and takes the other totals and P95 from their own queries", async () => {
    const { fetchAll, kpi, lastRunAt, error } = useLLMInsights();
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
              llm_tokens: 30_000,
              llm_cost: 0.73,
              p95_duration: 8_000,
            },
            {
              ts: "1970-01-01T00:00:10",
              request_count: 40,
              trace_count: 10,
              llm_tokens: 20_000,
              llm_cost: 0.5,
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
    allCallbacks[3].complete();

    // P95 — its own whole-window aggregate.
    driveKpiHits(allCallbacks[4], { p95_duration: 9_000 });
    allCallbacks[4].complete();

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
    allCallbacks[3].complete();
    allCallbacks[4].complete();
    await promise;

    expect(kpi.value.requestCount).toBe(12);
    expect(sparklines.value.traces).toEqual([1, 1]);
  });

  // The strip must NOT wait on the (slower) P95 query. `loading` clears the
  // moment the histogram lands, while `p95Loading` stays true until P95 does.
  it("clears `loading` when the histogram lands but keeps `p95Loading` until P95 resolves", async () => {
    const { fetchAll, loading, p95Loading, kpi, lastRunAt } = useLLMInsights();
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
              llm_tokens: 100,
              llm_cost: 0.5,
              p95_duration: 0,
            },
          ],
        },
      },
    });
    allCallbacks[0].complete();
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    allCallbacks[3].complete();
    // Flush the summary promise chain (executeQuery → .then → .finally).
    await new Promise((r) => setTimeout(r));

    expect(loading.value).toBe(false);
    const landedAt = lastRunAt.value;
    expect(landedAt).not.toBeNull();
    vi.spyOn(Date, "now").mockReturnValue(landedAt! + 5_000);
    expect(kpi.value.requestCount).toBe(5);
    // P95 hasn't resolved yet → its loader is still up.
    expect(p95Loading.value).toBe(true);

    // Now P95 resolves.
    driveKpiHits(allCallbacks[4], { p95_duration: 7_000 });
    allCallbacks[4].complete();
    await promise;

    expect(p95Loading.value).toBe(false);
    expect(kpi.value.p95DurationMicros).toBe(7_000);
    // Still the answer that landed with the summary.
    expect(lastRunAt.value).toBe(landedAt);
    vi.mocked(Date.now).mockRestore();
  });

  // A P95 failure degrades that card to 0 without failing the whole strip.
  it("marks P95 unavailable and leaves the strip intact when the P95 query fails", async () => {
    const { fetchAll, kpi, error, p95Loading, p95Unavailable, lastRunAt } = useLLMInsights();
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
              llm_tokens: 100,
              llm_cost: 0.5,
              p95_duration: 0,
            },
          ],
        },
      },
    });
    allCallbacks[0].complete();
    allCallbacks[1].complete();
    allCallbacks[2].complete();
    allCallbacks[3].complete();
    // P95 fails.
    failQuery(allCallbacks[4], { message: "boom" });
    await promise;

    expect(kpi.value.requestCount).toBe(5);
    expect(kpi.value.p95DurationMicros).toBe(0);
    expect(p95Unavailable.value).toBe(true);
    expect(p95Loading.value).toBe(false);
    expect(lastRunAt.value).not.toBeNull();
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
    allCallbacks[3].complete();
    driveKpiHits(allCallbacks[4], { p95_duration: "nope" } as any);
    allCallbacks[4].complete();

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
    allCallbacks[4].complete();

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
    allCallbacks[4].complete();

    await promise;
    // message picked up by executeQuery's "Failed to fetch query data"
    // fallback, which is what fetchAll surfaces as `error.value`.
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
              llm_tokens: 1234,
              llm_cost: 0.12,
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
    allCallbacks[4].complete();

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
    cbs[3].complete();
    cbs[4].complete();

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
    cbs[3].complete();
    cbs[4].complete();

    await promise;
    expect(sparklines.value.errorRate).toEqual([0]);
  });

  // T1 (chat, $1) and T2 (usage only on its agent span, $2) share a bucket: tile and sparkline both add up to $3.
  it("adds an agent-only trace's usage to its bucket, so the sparkline sums to the tile", async () => {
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
    driveKpiHits(cbs[2], { total_tokens: 350, total_cost: 3.5 });
    cbs[2].complete();
    driveKpiHits(cbs[3], { ts: "t0", agent_tokens: 200, agent_cost: 2 });
    cbs[3].complete();
    cbs[4].complete();

    await promise;
    expect(sparklines.value.cost).toEqual([3, 0.5]);
    expect(sparklines.value.tokens).toEqual([300, 50]);
    expect(kpi.value.totalCost).toBe(3.5);
    expect(kpi.value.totalTokens).toBe(350);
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
        cbs[3].data(null, {
          type: "search_response_metadata",
          content: { streaming_aggs: streamingAggs, results: {} },
        });
        cbs[3].data(null, {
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
    cbs[3].complete();
    cbs[4].complete();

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
  // Regression: COUNT(*) FILTER (WHERE span_status='ERROR') counted every errored span against
  // LLM-only requests (104350% on real workloads). Errors and traces are both distinct LLM traces now.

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
    cbs[3].complete();
    cbs[4].complete();

    await promise;
    expect(sparklines.value.errorRate[0]).toBe(0);
  });

  it("counts and sparkline SQL count distinct errored traces, never errored spans", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    // The Error Rate tile's query is call 1; its sparkline's is call 0.
    for (const call of [0, 1]) {
      const sql: string = mockFetchQueryDataWithHttpStream.mock.calls[call][0].queryReq.query.sql;
      // COUNT(*) counted all errored spans: error rates of thousands of percent on real environments.
      expect(sql).not.toMatch(/COUNT\(\*\)\s+FILTER\s*\(WHERE\s+span_status\s*=\s*'ERROR'\)/);
      expect(sql).toMatch(/approx_distinct\(trace_id\) FILTER \(WHERE span_status = 'ERROR'/);
    }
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

  // Agent attributes sit on every span of an agent trace, so errors count flat beside the traces.
  it("counts errors flat over LLM spans; only the usage totals narrow to usage spans", async () => {
    const { fetchAll } = useLLMInsights();
    fetchAll("default", 100, 200);
    await flushPromises();

    const [histogramSql, countsSql, usageSql, agentSql]: string[] =
      mockFetchQueryDataWithHttpStream.mock.calls.map(([p]: any) => p.queryReq.query.sql);
    expect(histogramSql).toContain(
      "approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR' AND gen_ai_operation_name IS NOT NULL) as error_count",
    );
    expect(countsSql).toContain("WHERE gen_ai_operation_name IS NOT NULL");
    for (const sql of [histogramSql, countsSql, agentSql]) expect(sql).not.toContain("trace_id IN");
    expect(agentSql).not.toContain("span_status");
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
    expect(mockCancelStreamQuery).toHaveBeenCalledTimes(5);
    // Verify every trace ID was passed (order doesn't matter).
    const traceIds = mockCancelStreamQuery.mock.calls.map((c) => (c[0] as any).trace_id);
    expect(traceIds).toEqual(
      expect.arrayContaining(["trace-1", "trace-2", "trace-3", "trace-4", "trace-5"]),
    );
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
    cbs[4].complete();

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
    cbs[4].complete();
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
    expect(sqls).toHaveLength(5);
    for (const sql of sqls) {
      expect(sql).toContain(`gen_ai_agent_name = 'support-agent'`);
      expect(sql).not.toContain("trace_id IN (SELECT trace_id");
    }
  });
});
