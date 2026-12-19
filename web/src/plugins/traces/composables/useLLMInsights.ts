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

import { ref } from "vue";
import { gt } from "@/types/i18n";
import { b64EncodeUnicode, generateTraceContext } from "@/utils/zincutils";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";
import { buildAgentTraceFilter } from "../llmAgentFilter";
import {
  agentOnlyTracesSql,
  compactSql,
  LLM_SPAN_FILTER,
  llmCallUsageSum,
  usageSpanFilter,
} from "../config/llmInsightsPanels";
import useHttpStreaming, { type StreamEnd } from "@/composables/useStreamingSearch";
import { cancelQueriesOnServer, streamQueryError } from "./useLLMStreamQuery";
import { createStreamingHits } from "@/utils/traces/streamingHits";
import { IncompleteSearchError, searchFailed } from "@/utils/searchComplete";
import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { useStore } from "vuex";

export interface LLMKPI {
  requestCount: number;
  traceCount: number;
  errorCount: number;
  totalTokens: number;
  totalCost: number;
  /** Usage spans ingest priced from a partial model-name match. */
  approximateSpans?: number;
  /** The stream has `gen_ai_usage_cost_status`, so a $0 total is a real price. */
  costStatusTracked?: boolean;
  p95DurationMicros: number;
}

export interface LLMSparklineSeries {
  cost: number[];
  tokens: number[];
  traces: number[];
  p95Micros: number[];
  errorRate: number[];
}

/** `<spans> AND <agent> AND <page filters>`, or "" for the whole stream. */
function scopeClause(
  agent: GenAiAgentListItem | null | undefined,
  streamName: string,
  extraFilter: string,
  spanFilter = "",
): string {
  return [spanFilter, buildAgentTraceFilter(agent, streamName), extraFilter]
    .filter(Boolean)
    .join(" AND ");
}

/** `WHERE` over `scopeClause`, or "" for the whole stream. */
function scopeWhere(
  agent: GenAiAgentListItem | null | undefined,
  streamName: string,
  extraFilter: string,
  spanFilter = "",
): string {
  const clause = scopeClause(agent, streamName, extraFilter, spanFilter);
  return clause ? `WHERE ${clause}` : "";
}

const EMPTY_KPI: LLMKPI = {
  requestCount: 0,
  traceCount: 0,
  errorCount: 0,
  totalTokens: 0,
  totalCost: 0,
  p95DurationMicros: 0,
};

export function useLLMInsights() {
  const store = useStore();
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();

  const kpi = ref<LLMKPI>({ ...EMPTY_KPI });
  const sparklines = ref<LLMSparklineSeries>({
    cost: [],
    tokens: [],
    traces: [],
    p95Micros: [],
    errorRate: [],
  });
  const loading = ref(false);
  const p95Loading = ref(false);
  // Set when combined counts+P95 fails and the non-P95 fallback succeeds.
  const p95Unavailable = ref(false);
  // True when the current window contains agent-span-only usage (gates panel UNION ALL fallback).
  const hasAgentOnlyUsage = ref(false);
  const error = ref<string | null>(null);
  const hasLoadedOnce = ref(false);
  const availableStreams = ref<string[]>([]);
  const streamsLoaded = ref(false);

  let activeTraceIds: string[] = [];
  // Settles a query's promise when it is cancelled; the transport drops its callbacks then.
  const settleCancelled = new Map<string, () => void>();
  // Bumped per fetchAll so a slower earlier load can't overwrite a newer selection's tiles.
  let fetchSeq = 0;

  /** Stops this instance's in-flight queries on the server and settles their promises. */
  function abortActive() {
    const orgId = store.state.selectedOrganization.identifier;
    activeTraceIds.forEach((id) => {
      cancelStreamQueryBasedOnRequestId({ trace_id: id, org_id: orgId });
    });
    cancelQueriesOnServer(orgId, activeTraceIds);
    activeTraceIds = [];
    settleCancelled.forEach((settle) => settle());
    settleCancelled.clear();
  }

  /** Cancels this instance's in-flight queries (org switch, unmount), so no stale result lands. */
  function cancelAll() {
    // Results of the cancelled queries must not land or be cached.
    fetchSeq++;
    abortActive();
    loading.value = false;
    p95Loading.value = false;
  }

  /**
   * Internal — fire one SQL query against the streaming search endpoint.
   *
   * Differs from `useLLMStreamQuery.executeQuery` in that this one drives
   * an `onData` callback as hits arrive (so we can update KPI / sparkline
   * series in-place) instead of accumulating + returning at completion.
   *
   * Resolves on `complete`. Rejects with an `Error` enriched with
   * `.status`, `.code`, `.raw` on the streaming endpoint's error event.
   */
  function executeQuery(
    sql: string,
    streamName: string,
    startTime: number,
    endTime: number,
    onData: (hits: any[], replace: boolean) => void,
    size: number = 100,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const traceId = generateTraceContext().traceId;
      const hitsStep = createStreamingHits();
      let streamingAggs = false;
      let awaitingPartitionHits = false;
      let incomplete = false;
      activeTraceIds.push(traceId);
      settleCancelled.set(traceId, resolve);

      const useBase64 = store.state.zoConfig?.sql_base64_enabled;
      fetchQueryDataWithHttpStream(
        {
          queryReq: {
            query: {
              sql: useBase64 ? b64EncodeUnicode(sql) : sql,
              start_time: startTime,
              end_time: endTime,
              from: 0,
              size,
            },
            ...(useBase64 ? { encoding: "base64" } : {}),
          },
          type: "search",
          pageType: "traces",
          searchType: "ui",
          traceId,
          org_id: store.state.selectedOrganization.identifier,
        },
        {
          data: (_payload: any, response: any) => {
            if (searchFailed(response?.content?.results)) incomplete = true;
            const step = hitsStep(response);
            const frameStreamingAggs = !!(
              response?.content?.streaming_aggs ?? response?.content?.results?.streaming_aggs
            );
            streamingAggs ||= frameStreamingAggs;
            if (response?.type === "search_response_metadata") {
              awaitingPartitionHits = true;
              return;
            }
            // Ignore non-hits frames (e.g. metadata repeating cached hits) to avoid double counting.
            if (response?.type && response.type !== "search_response_hits") return;
            const hits: any[] = response.content?.results?.hits || [];
            // An authoritative empty replacement under streaming_aggs clears earlier partition rows.
            const emptyReplace =
              hits.length === 0 && streamingAggs && (awaitingPartitionHits || frameStreamingAggs);
            if (streamingAggs && awaitingPartitionHits) awaitingPartitionHits = false;
            const replace = step === "replace" || emptyReplace;
            if (hits.length > 0 || replace) onData(hits, replace);
          },
          error: (_payload: any, response: any) => {
            settleCancelled.delete(traceId);
            activeTraceIds = activeTraceIds.filter((t) => t !== traceId);
            reject(streamQueryError(response));
          },
          complete: (_payload?: any, end?: StreamEnd) => {
            settleCancelled.delete(traceId);
            activeTraceIds = activeTraceIds.filter((t) => t !== traceId);
            if (incomplete || end?.partial === true) {
              reject(new IncompleteSearchError("Incomplete stream search"));
              return;
            }
            resolve();
          },
          reset: () => {},
        },
      );
    });
  }

  /** Totals use whole-window counts/p95 since distinct counts and percentiles don't add across buckets. */
  async function fetchSummary(
    streamName: string,
    startTime: number,
    endTime: number,
    agent?: GenAiAgentListItem | null,
    extraFilter = "",
    costStatusTracked = false,
    includeLatency = true,
    isLatest: () => boolean = () => true,
  ): Promise<{
    totals: LLMKPI;
    series: LLMSparklineSeries;
    p95Failed: boolean;
    hasAgentOnlyUsage: boolean;
  }> {
    // One size must cover every bucket — there's no pagination here.
    const size = 10_000;

    const stream = quoteStream(streamName);
    const scope = scopeClause(agent, streamName, extraFilter);
    const andScope = scope ? ` AND (${scope})` : "";
    const where = (spans: string) => scopeWhere(agent, streamName, extraFilter, spans);
    const [tokens, cost] = ["gen_ai_usage_total_tokens", "gen_ai_usage_cost"];
    const usageSpans = usageSpanFilter([tokens, cost]);
    const errored = `span_status = 'ERROR' AND ${LLM_SPAN_FILTER}`;
    // One scan and no subquery, so it stays on the streaming-aggregation path; agentSql adds the rest.
    const approxClause = costStatusTracked
      ? `, COUNT(*) FILTER (WHERE gen_ai_usage_cost_status = 'approximate' AND ${usageSpans}) as approximate_spans`
      : "";
    const mainSql = compactSql(`
      SELECT
        histogram(_timestamp) as ts,
        COUNT(*) FILTER (WHERE ${LLM_SPAN_FILTER}) as request_count,
        approx_distinct(trace_id) FILTER (WHERE ${LLM_SPAN_FILTER}) as trace_count,
        approx_distinct(trace_id) FILTER (WHERE ${errored}) as error_count,
        ${llmCallUsageSum(tokens)} as llm_tokens,
        ${llmCallUsageSum(cost)} as llm_cost,
        COALESCE(approx_percentile_cont(duration, 0.95) FILTER (WHERE ${LLM_SPAN_FILTER}), 0) as p95_duration${approxClause}
      FROM ${stream}
      ${where(`(${LLM_SPAN_FILTER} OR ${usageSpans})`)}
      GROUP BY ts
      ORDER BY ts
    `);
    // What a bucket cannot tell from its own spans: usage that only a trace's agent spans carry.
    const agentSql = compactSql(`
      SELECT histogram(first_ts) as ts, SUM(tokens) as agent_tokens, SUM(cost) as agent_cost
      FROM (${agentOnlyTracesSql(
        [
          [tokens, "tokens"],
          [cost, "cost"],
        ],
        [tokens, cost],
        stream,
        andScope,
      )})
      GROUP BY ts
      ORDER BY ts
    `);
    const countsBaseSql = compactSql(`
      SELECT
        approx_distinct(trace_id) as trace_count,
        approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count
      FROM ${stream}
      ${where(LLM_SPAN_FILTER)}
    `);
    const countsSql = includeLatency
      ? compactSql(`
          SELECT
            approx_distinct(trace_id) as trace_count,
            approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count,
            COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration
          FROM ${stream}
          ${where(LLM_SPAN_FILTER)}
        `)
      : countsBaseSql;

    const buckets: Record<string, unknown>[] = [];
    const agentByTs = new Map<unknown, { tokens: number; cost: number }>();
    const totals: LLMKPI = {
      requestCount: 0,
      traceCount: 0,
      errorCount: 0,
      totalTokens: 0,
      totalCost: 0,
      approximateSpans: 0,
      costStatusTracked,
      p95DurationMicros: 0,
    };
    let p95Failed = false;
    let siblingFailed = false;

    const histogram = executeQuery(
      mainSql,
      streamName,
      startTime,
      endTime,
      (hits, replace) => {
        // Under streaming_aggs each partition is the whole series so far, so its first chunk replaces.
        if (replace) buckets.length = 0;
        buckets.push(...hits);
      },
      size,
    ).catch((err) => {
      siblingFailed = true;
      throw err;
    });
    let countTotals = { traceCount: 0, errorCount: 0, p95DurationMicros: 0 };
    const counts = executeQuery(countsSql, streamName, startTime, endTime, (hits, replace) => {
      if (replace) countTotals = { traceCount: 0, errorCount: 0, p95DurationMicros: 0 };
      if (!hits.length) return;
      countTotals.traceCount = Number(hits[0].trace_count) || 0;
      countTotals.errorCount = Number(hits[0].error_count) || 0;
      if (includeLatency) {
        countTotals.p95DurationMicros = Number(hits[0].p95_duration) || 0;
      }
    }).catch(async (err) => {
      // Degrade only P95 when the combined counts+P95 scan fails while the rest of the strip succeeds.
      if (!includeLatency || !isLatest() || siblingFailed) throw err;
      const retryTotals = { traceCount: 0, errorCount: 0, p95DurationMicros: 0 };
      await executeQuery(countsBaseSql, streamName, startTime, endTime, (hits, replace) => {
        if (replace) {
          retryTotals.traceCount = 0;
          retryTotals.errorCount = 0;
        }
        if (!hits.length) return;
        retryTotals.traceCount = Number(hits[0].trace_count) || 0;
        retryTotals.errorCount = Number(hits[0].error_count) || 0;
      });
      p95Failed = true;
      countTotals = retryTotals;
    });
    const agentParts = executeQuery(
      agentSql,
      streamName,
      startTime,
      endTime,
      (hits, replace) => {
        if (replace) agentByTs.clear();
        // Summed, not set: without streaming_aggs a bucket can arrive once per partition.
        for (const row of hits) {
          const sum = agentByTs.get(row.ts) ?? { tokens: 0, cost: 0 };
          sum.tokens += Number(row.agent_tokens) || 0;
          sum.cost += Number(row.agent_cost) || 0;
          agentByTs.set(row.ts, sum);
        }
      },
      size,
    ).catch((err) => {
      siblingFailed = true;
      throw err;
    });
    await Promise.all([histogram, counts, agentParts]);
    totals.traceCount = countTotals.traceCount;
    totals.errorCount = countTotals.errorCount;
    totals.p95DurationMicros = countTotals.p95DurationMicros;

    const series: LLMSparklineSeries = {
      cost: [],
      tokens: [],
      traces: [],
      p95Micros: [],
      errorRate: [],
    };
    for (const row of buckets) {
      const parts = agentByTs.get(row.ts);
      const traceCount = Number(row.trace_count) || 0;
      const errorCount = Number(row.error_count) || 0;
      const llmTokens = Number(row.llm_tokens) || 0;
      const llmCost = Number(row.llm_cost) || 0;

      series.tokens.push(llmTokens + (parts?.tokens ?? 0));
      series.cost.push(llmCost + (parts?.cost ?? 0));
      series.traces.push(traceCount);
      series.p95Micros.push(Number(row.p95_duration) || 0);
      series.errorRate.push(traceCount > 0 ? (errorCount / traceCount) * 100 : 0);

      totals.requestCount += Number(row.request_count) || 0;
      totals.totalTokens += llmTokens;
      totals.totalCost += llmCost;
      totals.approximateSpans =
        (totals.approximateSpans ?? 0) + (Number(row.approximate_spans) || 0);
    }
    let foundAgentOnly = false;
    for (const parts of agentByTs.values()) {
      totals.totalTokens += parts.tokens;
      totals.totalCost += parts.cost;
      if (parts.tokens > 0 || parts.cost > 0) foundAgentOnly = true;
    }

    return { totals, series, p95Failed, hasAgentOnlyUsage: foundAgentOnly };
  }

  async function fetchAll(
    streamName: string,
    startTime: number,
    endTime: number,
    agent?: GenAiAgentListItem | null,
    extraFilter = "",
    costStatusTracked = false,
    options?: { includeLatency?: boolean },
  ): Promise<{
    kpi: LLMKPI;
    sparklines: LLMSparklineSeries;
    hasAgentOnlyUsage: boolean;
  } | null> {
    if (!streamName || !startTime || !endTime) return null;
    const includeLatency = options?.includeLatency ?? true;
    const seq = ++fetchSeq;
    const isLatest = () => seq === fetchSeq;
    // The load this one supersedes resolves null; its queries stop scanning on the server.
    abortActive();
    loading.value = true;
    p95Loading.value = includeLatency;
    p95Unavailable.value = false;
    error.value = null;

    // The returned snapshot (KPI cache) is built from this, never from the shared refs.
    let summary:
      | {
          totals: LLMKPI;
          series: LLMSparklineSeries;
          p95Failed: boolean;
          hasAgentOnlyUsage: boolean;
        }
      | undefined;

    try {
      summary = await fetchSummary(
        streamName,
        startTime,
        endTime,
        agent,
        extraFilter,
        costStatusTracked,
        includeLatency,
        isLatest,
      );
      if (!isLatest()) return null;
      sparklines.value = summary.series;
      kpi.value = { ...EMPTY_KPI, ...summary.totals };
      p95Unavailable.value = summary.p95Failed;
      hasAgentOnlyUsage.value = summary.hasAgentOnlyUsage;
      hasLoadedOnce.value = true;
    } catch (e: unknown) {
      if (!isLatest()) return null;
      const message = (e as { message?: string } | null)?.message;
      error.value = message || gt("traces.failedToFetchLlmInsights");
      console.error("LLM Insights summary fetch error:", e);
    } finally {
      if (isLatest()) {
        loading.value = false;
        p95Loading.value = false;
      }
    }

    if (!isLatest() || !summary) return null;
    return {
      kpi: { ...EMPTY_KPI, ...summary.totals },
      sparklines: summary.series,
      hasAgentOnlyUsage: summary.hasAgentOnlyUsage,
    };
  }

  /** Shows a cached selection's numbers, superseding and cancelling any in-flight `fetchAll`. */
  function restore(snapshot: {
    kpi: LLMKPI;
    sparklines: LLMSparklineSeries;
    hasAgentOnlyUsage?: boolean;
  }) {
    fetchSeq++;
    abortActive();
    kpi.value = snapshot.kpi;
    sparklines.value = snapshot.sparklines;
    hasAgentOnlyUsage.value = !!snapshot.hasAgentOnlyUsage;
    error.value = null;
    loading.value = false;
    p95Loading.value = false;
    p95Unavailable.value = false;
    hasLoadedOnce.value = true;
  }

  return {
    kpi,
    sparklines,
    loading,
    p95Loading,
    p95Unavailable,
    hasAgentOnlyUsage,
    error,
    hasLoadedOnce,
    availableStreams,
    streamsLoaded,
    fetchAll,
    restore,
    cancelAll,
  };
}
