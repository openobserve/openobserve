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

import { computed, ref, shallowRef } from "vue";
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
import { traceUsageSum } from "../llmAttribution";
import useHttpStreaming, { type StreamEnd } from "@/composables/useStreamingSearch";
import { cancelQueriesOnServer, streamQueryError } from "./useLLMStreamQuery";
import { createStreamingHits } from "@/utils/traces/streamingHits";
import { failureReasons, searchFailed } from "@/utils/searchComplete";
import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { useStore } from "vuex";
import type { InsightsView } from "./useInsightsLoad";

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

interface LLMSummary {
  totals: Omit<LLMKPI, "p95DurationMicros">;
  series: LLMSparklineSeries;
  partialReasons: string[] | null;
}

/** The reasons of every answer that was cut short, or null when all were whole. */
function mergeReasons(...answers: (string[] | null)[]): string[] | null {
  const cut = answers.filter((reasons) => reasons != null);
  return cut.length > 0 ? [...new Set(cut.flat())] : null;
}

/** One load's outcome: the numbers and all that is said about them are replaced together. */
export interface ShownInsights {
  /** What it was asked for. */
  view: InsightsView | null;
  /** When it landed. */
  at: number;
  /** Why it failed; null when it answered. */
  error: string | null;
  kpi: LLMKPI;
  sparklines: LLMSparklineSeries;
  /** The server's reasons (maybe none) when an answer was cut short; null when all were whole. */
  partialReasons: string[] | null;
  /** The P95 is missing: the card shows "—" instead of a fake 0. */
  p95Unavailable: boolean;
}

const EMPTY_KPI: LLMKPI = {
  requestCount: 0,
  traceCount: 0,
  errorCount: 0,
  totalTokens: 0,
  totalCost: 0,
  p95DurationMicros: 0,
};
const NO_NUMBERS = {
  kpi: EMPTY_KPI,
  sparklines: { cost: [], tokens: [], traces: [], p95Micros: [], errorRate: [] },
  partialReasons: null,
  p95Unavailable: false,
};

export function useLLMInsights() {
  const store = useStore();
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();

  const last = shallowRef<ShownInsights | null>(null);
  const kpi = computed(() => (last.value ?? NO_NUMBERS).kpi);
  const sparklines = computed(() => (last.value ?? NO_NUMBERS).sparklines);
  const partialReasons = computed(() => last.value?.partialReasons ?? null);
  const p95Unavailable = computed(() => !!last.value?.p95Unavailable);
  const view = computed(() => last.value?.view ?? null);
  const lastRunAt = computed(() => last.value?.at ?? null);
  const loading = ref(false);
  // Hidden while a load runs, so a Cancel leaves the page as it was before it.
  const error = computed({
    get: () => (loading.value ? null : (last.value?.error ?? null)),
    // Version compare reports failures of its own on its arms.
    set: (message: string | null) => {
      if (!message && !last.value) return;
      const shown = last.value ?? { ...NO_NUMBERS, view: null, at: Date.now() };
      last.value = { ...shown, error: message };
    },
  });
  // Separate flag for the P95 card — it rides its own whole-window query, so
  // the rest of the strip (histogram-backed) never blocks on it.
  const p95Loading = ref(false);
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

  /** Cancels as `cancelAll` does and forgets the last result: nothing was asked for what is named now. */
  function clear() {
    cancelAll();
    last.value = null;
  }

  /**
   * Internal — fire one SQL query against the streaming search endpoint.
   *
   * Differs from `useLLMStreamQuery.executeQuery` in that this one drives
   * an `onData` callback as hits arrive (so we can update KPI / sparkline
   * series in-place) instead of accumulating + returning at completion.
   *
   * Resolves on `complete`: null for a whole answer, else the server's reasons it was cut short.
   * Rejects with an `Error` enriched with `.status`, `.code`, `.raw` on the
   * streaming endpoint's error event.
   */
  function executeQuery(
    sql: string,
    streamName: string,
    startTime: number,
    endTime: number,
    onData: (hits: any[], replace: boolean) => void,
    size: number = 100,
  ): Promise<string[] | null> {
    return new Promise((resolve, reject) => {
      const traceId = generateTraceContext().traceId;
      const hitsStep = createStreamingHits();
      let incomplete = false;
      const reasons = new Set<string>();
      activeTraceIds.push(traceId);
      settleCancelled.set(traceId, () => resolve(null));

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
            if (searchFailed(response?.content?.results)) {
              incomplete = true;
              failureReasons(response.content.results).forEach((reason) => reasons.add(reason));
            }
            const step = hitsStep(response);
            // Ignore non-hits frames (e.g. metadata repeating cached hits) to avoid double counting.
            if (response?.type && response.type !== "search_response_hits") return;
            const hits: any[] = response.content?.results?.hits || [];
            if (hits.length > 0) onData(hits, step === "replace");
          },
          error: (_payload: any, response: any) => {
            settleCancelled.delete(traceId);
            activeTraceIds = activeTraceIds.filter((t) => t !== traceId);
            reject(streamQueryError(response));
          },
          complete: (_payload?: any, end?: StreamEnd) => {
            settleCancelled.delete(traceId);
            activeTraceIds = activeTraceIds.filter((t) => t !== traceId);
            resolve(incomplete || end?.partial === true ? [...reasons] : null);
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
  ): Promise<{ p95: number; partialReasons: string[] | null }> {
    const sql = compactSql(`
      SELECT
        COALESCE(approx_percentile_cont(duration, 0.95), 0) as p95_duration
      FROM ${quoteStream(streamName)}
      ${scopeWhere(agent, streamName, extraFilter, LLM_SPAN_FILTER)}
    `);

    let p95 = 0;
    const reasons = await executeQuery(sql, streamName, startTime, endTime, (hits) => {
      p95 = Number(hits[0].p95_duration) || 0;
    });
    return { p95, partialReasons: reasons };
  }

  /**
   * Totals use whole-window queries since distinct counts aren't additive across buckets.
   * A trace counts when it has an LLM span; usage is summed per trace over the spans carrying it.
   */
  async function fetchSummary(
    streamName: string,
    startTime: number,
    endTime: number,
    agent?: GenAiAgentListItem | null,
    extraFilter = "",
    costStatusTracked = false,
  ): Promise<LLMSummary> {
    // One size must cover every bucket — there's no pagination here. 10_000
    // is a wide margin (even a 1-year window at a coarse interval stays under).
    const size = 10_000;

    const stream = quoteStream(streamName);
    const scope = scopeClause(agent, streamName, extraFilter);
    const andScope = scope ? ` AND (${scope})` : "";
    const where = (spans: string) => scopeWhere(agent, streamName, extraFilter, spans);
    const [tokens, cost] = ["gen_ai_usage_total_tokens", "gen_ai_usage_cost"];
    const usageSpans = usageSpanFilter([tokens, cost]);
    // Agent attributes sit on every span of an agent trace (the integration contract, as Sessions assumes),
    // so an errored child span is an LLM span and errors count from the same rows as traces.
    const errored = `span_status = 'ERROR' AND ${LLM_SPAN_FILTER}`;
    // One scan and no subquery, so it stays on the streaming-aggregation path; agentSql adds the rest.
    const mainSql = compactSql(`
      SELECT
        histogram(_timestamp) as ts,
        COUNT(*) FILTER (WHERE ${LLM_SPAN_FILTER}) as request_count,
        approx_distinct(trace_id) FILTER (WHERE ${LLM_SPAN_FILTER}) as trace_count,
        approx_distinct(trace_id) FILTER (WHERE ${errored}) as error_count,
        ${llmCallUsageSum(tokens)} as llm_tokens,
        ${llmCallUsageSum(cost)} as llm_cost,
        COALESCE(approx_percentile_cont(duration, 0.95) FILTER (WHERE ${LLM_SPAN_FILTER}), 0) as p95_duration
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
    const countsSql = compactSql(`
      SELECT
        approx_distinct(trace_id) as trace_count,
        approx_distinct(trace_id) FILTER (WHERE span_status = 'ERROR') as error_count
      FROM ${stream}
      ${where(LLM_SPAN_FILTER)}
    `);
    // A span without usage adds nothing to its trace's sums, so the grouping never reads it.
    const usageSql = compactSql(`
      SELECT
        SUM(tokens) as total_tokens,
        SUM(cost) as total_cost${costStatusTracked ? ", SUM(approximate) as approximate_spans" : ""}
      FROM (
        SELECT trace_id,
          ${traceUsageSum(tokens)} as tokens,
          ${traceUsageSum(cost)} as cost${costStatusTracked ? ", COUNT(*) FILTER (WHERE gen_ai_usage_cost_status = 'approximate') as approximate" : ""}
        FROM ${stream}
        ${where(usageSpans)}
        GROUP BY trace_id
      )
    `);

    const buckets: Record<string, unknown>[] = [];
    const agentByTs = new Map<unknown, { tokens: number; cost: number }>();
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
        if (replace) buckets.length = 0;
        buckets.push(...hits);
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
    );
    const answers = await Promise.all([histogram, counts, usage, agentParts]);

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

      series.tokens.push((Number(row.llm_tokens) || 0) + (parts?.tokens ?? 0));
      series.cost.push((Number(row.llm_cost) || 0) + (parts?.cost ?? 0));
      series.traces.push(traceCount);
      series.p95Micros.push(Number(row.p95_duration) || 0);
      series.errorRate.push(traceCount > 0 ? (errorCount / traceCount) * 100 : 0);

      totals.requestCount += Number(row.request_count) || 0;
    }

    return { totals, series, partialReasons: mergeReasons(...answers) };
  }

  async function fetchAll(
    streamName: string,
    startTime: number,
    endTime: number,
    agent?: GenAiAgentListItem | null,
    extraFilter = "",
    costStatusTracked = false,
    options?: { view?: InsightsView },
  ): Promise<ShownInsights | null> {
    if (!streamName || !startTime || !endTime) return null;
    const seq = ++fetchSeq;
    const isLatest = () => seq === fetchSeq;
    // The load this one supersedes resolves null; its queries stop scanning on the server.
    abortActive();
    loading.value = true;
    p95Loading.value = true;

    // Built from these, never from what is shown, so the caller's snapshot is of this load alone.
    const own: {
      summary?: LLMSummary;
      p95: number;
      p95Missing: boolean;
      p95Partial: string[] | null;
    } = { p95: 0, p95Missing: true, p95Partial: null };
    const view = options?.view ?? null;
    let at = 0;
    const outcome = ({ totals, series, partialReasons }: LLMSummary): ShownInsights => ({
      view,
      // A P95 that lands later belongs to the same answer.
      at: (at ||= Date.now()),
      error: null,
      kpi: { ...EMPTY_KPI, ...totals, p95DurationMicros: own.p95 },
      sparklines: series,
      partialReasons: mergeReasons(partialReasons, own.p95Partial),
      p95Unavailable: own.p95Missing,
    });
    const show = () => {
      if (isLatest() && own.summary) last.value = outcome(own.summary);
    };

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
        show();
      })
      .catch((e: any) => {
        if (!isLatest()) return;
        const message = e?.message || gt("traces.failedToFetchLlmInsights");
        last.value = { ...NO_NUMBERS, view, at: Date.now(), error: message };
        console.error("LLM Insights summary fetch error:", e);
        // A P95 has no tile to go in now, so the load ends here.
        abortActive();
      })
      .finally(() => {
        if (isLatest()) loading.value = false;
      });

    // Separate whole-window P95 with its own loader — never blocks the strip.
    const p95Promise = fetchLatency(streamName, startTime, endTime, agent, extraFilter)
      .then((latency) => {
        own.p95 = latency.p95;
        own.p95Missing = false;
        own.p95Partial = latency.partialReasons;
      })
      .catch((e: any) => {
        console.error("LLM Insights P95 fetch error:", e);
      })
      .finally(() => {
        show();
        if (isLatest()) p95Loading.value = false;
      });

    await Promise.all([summaryPromise, p95Promise]);
    // Superseded or failed: nothing for the caller to cache.
    return isLatest() && own.summary ? outcome(own.summary) : null;
  }

  /** Shows a cached selection's numbers, superseding and cancelling any in-flight `fetchAll`. */
  function restore(snapshot: ShownInsights) {
    cancelAll();
    last.value = snapshot;
  }

  return {
    kpi,
    sparklines,
    loading,
    p95Loading,
    p95Unavailable,
    partialReasons,
    error,
    view,
    lastRunAt,
    availableStreams,
    streamsLoaded,
    fetchAll,
    restore,
    cancelAll,
    clear,
  };
}
