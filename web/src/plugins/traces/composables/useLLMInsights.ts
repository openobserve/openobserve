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
import { compactSql, LLM_SPAN_FILTER, usageSpanFilter } from "../config/llmInsightsPanels";
import { traceUsageSum } from "../llmAttribution";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { cancelQueriesOnServer, streamQueryError } from "./useLLMStreamQuery";
import { createStreamingHits } from "@/utils/traces/streamingHits";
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
  // Separate flag for the P95 card — it rides its own whole-window query, so
  // the rest of the strip (histogram-backed) never blocks on it.
  const p95Loading = ref(false);
  // The P95 query failed: the card shows "—" instead of a fake 0.
  const p95Unavailable = ref(false);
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
            const step = hitsStep(response);
            const hits: any[] = response.content?.results?.hits || [];
            if (hits.length > 0) onData(hits, step === "replace");
          },
          error: (_payload: any, response: any) => {
            settleCancelled.delete(traceId);
            activeTraceIds = activeTraceIds.filter((t) => t !== traceId);
            reject(streamQueryError(response));
          },
          complete: () => {
            settleCancelled.delete(traceId);
            activeTraceIds = activeTraceIds.filter((t) => t !== traceId);
            resolve();
          },
          reset: () => {},
        },
      );
    });
  }

  // Own query because percentiles don't add across buckets. LLM calls only;
  // child/tool spans would drag the tail down.
  async function fetchLatency(
    streamName: string,
    startTime: number,
    endTime: number,
    agent?: GenAiAgentListItem | null,
    extraFilter = "",
  ): Promise<number> {
    const sql = compactSql(`
      SELECT
        COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration
      FROM ${quoteStream(streamName)}
      ${scopeWhere(agent, streamName, extraFilter, LLM_SPAN_FILTER)}
    `);

    let p95 = 0;
    await executeQuery(sql, streamName, startTime, endTime, (hits) => {
      p95 = Number(hits[0].p95_duration) || 0;
    });
    return p95;
  }

  /**
   * Totals use whole-window queries since distinct counts aren't additive across buckets:
   * trace/error counts over every span, usage per trace over the spans that carry it.
   */
  async function fetchSummary(
    streamName: string,
    startTime: number,
    endTime: number,
    agent?: GenAiAgentListItem | null,
    extraFilter = "",
    costStatusTracked = false,
  ): Promise<{ totals: Omit<LLMKPI, "p95DurationMicros">; series: LLMSparklineSeries }> {
    // One size must cover every bucket — there's no pagination here. 10_000
    // is a wide margin (even a 1-year window at a coarse interval stays under).
    const size = 10_000;

    const scope = scopeClause(agent, streamName, extraFilter);
    const where = scope ? `WHERE ${scope}` : "";
    const usageColumns = ["gen_ai_usage_total_tokens", "gen_ai_usage_cost"];
    // The usage rule (LLM calls, else agent spans) applied to each bucket's spans.
    const mainSql = compactSql(`
      SELECT
        histogram(_timestamp) as ts,
        COUNT(*) FILTER (WHERE gen_ai_operation_name IS NOT NULL) as request_count,
        approx_distinct(trace_id) as trace_count,
        approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count,
        ${traceUsageSum("gen_ai_usage_total_tokens")} as total_tokens,
        ${traceUsageSum("gen_ai_usage_cost")} as total_cost,
        COALESCE(approx_percentile_cont(duration, 0.95) FILTER (WHERE gen_ai_operation_name IS NOT NULL), 0) as p95_duration
      FROM ${quoteStream(streamName)}
      ${where}
      GROUP BY ts
      ORDER BY ts
    `);
    // No LLM or usage filter: an errored span often has neither.
    const countsSql = compactSql(`
      SELECT
        approx_distinct(trace_id) as trace_count,
        approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count
      FROM ${quoteStream(streamName)}
      ${where}
    `);
    // A span without usage adds nothing to its trace's sums, so the grouping never reads it.
    const usageSql = compactSql(`
      SELECT
        SUM(tokens) as total_tokens,
        SUM(cost) as total_cost${costStatusTracked ? ", SUM(approximate) as approximate_spans" : ""}
      FROM (
        SELECT trace_id,
          ${traceUsageSum("gen_ai_usage_total_tokens")} as tokens,
          ${traceUsageSum("gen_ai_usage_cost")} as cost${costStatusTracked ? ", COUNT(*) FILTER (WHERE gen_ai_usage_cost_status = 'approximate') as approximate" : ""}
        FROM ${quoteStream(streamName)}
        ${scopeWhere(agent, streamName, extraFilter, usageSpanFilter(usageColumns))}
        GROUP BY trace_id
      )
    `);

    const series: LLMSparklineSeries = {
      cost: [],
      tokens: [],
      traces: [],
      p95Micros: [],
      errorRate: [],
    };
    const totals = {
      requestCount: 0,
      traceCount: 0,
      errorCount: 0,
      totalTokens: 0,
      totalCost: 0,
      approximateSpans: 0,
      costStatusTracked,
    };

    const histogram = executeQuery(
      mainSql,
      streamName,
      startTime,
      endTime,
      (hits, replace) => {
        // Under streaming_aggs each partition is the whole series so far, so its first chunk replaces.
        if (replace) {
          for (const points of Object.values(series)) points.length = 0;
          totals.requestCount = 0;
        }
        for (const row of hits) {
          const traceCount = Number(row.trace_count) || 0;
          const errorCount = Number(row.error_count) || 0;
          const tokens = Number(row.total_tokens) || 0;
          const cost = Number(row.total_cost) || 0;

          series.tokens.push(tokens);
          series.traces.push(traceCount);
          series.p95Micros.push(Number(row.p95_duration) || 0);
          series.cost.push(cost);
          series.errorRate.push(traceCount > 0 ? (errorCount / traceCount) * 100 : 0);

          totals.requestCount += Number(row.request_count) || 0;
        }
      },
      size,
    );
    const counts = executeQuery(countsSql, streamName, startTime, endTime, (hits) => {
      totals.traceCount = Number(hits[0].trace_count) || 0;
      totals.errorCount = Number(hits[0].error_count) || 0;
    });
    const usage = executeQuery(usageSql, streamName, startTime, endTime, (hits) => {
      totals.totalTokens = Number(hits[0].total_tokens) || 0;
      totals.totalCost = Number(hits[0].total_cost) || 0;
      totals.approximateSpans = Number(hits[0].approximate_spans) || 0;
    });
    await Promise.all([histogram, counts, usage]);

    return { totals, series };
  }

  async function fetchAll(
    streamName: string,
    startTime: number,
    endTime: number,
    agent?: GenAiAgentListItem | null,
    extraFilter = "",
    costStatusTracked = false,
  ): Promise<{ kpi: LLMKPI; sparklines: LLMSparklineSeries } | null> {
    if (!streamName || !startTime || !endTime) return null;
    const seq = ++fetchSeq;
    const isLatest = () => seq === fetchSeq;
    // The load this one supersedes resolves null; its queries stop scanning on the server.
    abortActive();
    loading.value = true;
    p95Loading.value = true;
    p95Unavailable.value = false;
    error.value = null;

    // The returned snapshot (KPI cache) is built from these, never from the shared refs.
    const own: {
      summary?: { totals: Omit<LLMKPI, "p95DurationMicros">; series: LLMSparklineSeries };
      p95: number;
      p95Failed?: boolean;
    } = { p95: 0 };

    // Resolves independently of P95 so the strip never waits on the slower query.
    const summaryPromise = fetchSummary(
      streamName,
      startTime,
      endTime,
      agent,
      extraFilter,
      costStatusTracked,
    )
      .then((summary) => {
        own.summary = summary;
        if (!isLatest()) return;
        const { totals, series } = summary;
        sparklines.value = series;
        // Preserve whatever the (independent) P95 query has set so far — it's
        // patched into `p95DurationMicros` separately when it resolves.
        kpi.value = {
          ...EMPTY_KPI,
          ...totals,
          p95DurationMicros: kpi.value.p95DurationMicros,
        };
        hasLoadedOnce.value = true;
      })
      .catch((e: any) => {
        if (!isLatest()) return;
        error.value = e?.message || gt("traces.failedToFetchLlmInsights");
        console.error("LLM Insights summary fetch error:", e);
      })
      .finally(() => {
        if (isLatest()) loading.value = false;
      });

    // Separate whole-window P95 with its own loader — never blocks the strip.
    // On failure the card shows "—" instead of failing the whole page.
    const p95Promise = fetchLatency(streamName, startTime, endTime, agent, extraFilter)
      .then((p95DurationMicros) => {
        own.p95 = p95DurationMicros;
      })
      .catch((e: any) => {
        console.error("LLM Insights P95 fetch error:", e);
        own.p95 = 0;
        own.p95Failed = true;
      })
      .finally(() => {
        if (!isLatest()) return;
        kpi.value = { ...kpi.value, p95DurationMicros: own.p95 };
        p95Unavailable.value = !!own.p95Failed;
        p95Loading.value = false;
      });

    await Promise.all([summaryPromise, p95Promise]);
    // Superseded or failed: nothing for the caller to cache.
    if (!isLatest() || !own.summary) return null;
    return {
      kpi: { ...EMPTY_KPI, ...own.summary.totals, p95DurationMicros: own.p95 },
      sparklines: own.summary.series,
    };
  }

  /** Shows a cached selection's numbers, superseding and cancelling any in-flight `fetchAll`. */
  function restore(snapshot: { kpi: LLMKPI; sparklines: LLMSparklineSeries }) {
    fetchSeq++;
    abortActive();
    kpi.value = snapshot.kpi;
    sparklines.value = snapshot.sparklines;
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
    error,
    hasLoadedOnce,
    availableStreams,
    streamsLoaded,
    fetchAll,
    restore,
    cancelAll,
  };
}
