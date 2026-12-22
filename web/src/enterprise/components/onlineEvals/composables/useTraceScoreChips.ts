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

import { computed, onScopeDispose, shallowRef } from "vue";
import { useStore } from "vuex";
import {
  QueryObserver,
  hashKey,
  type QueryObserverOptions,
  type QueryObserverResult,
} from "@tanstack/vue-query";
import { isCancelledRequest } from "@/plugins/traces/composables/useLLMStreamQuery";
import searchService from "@/services/search";
import { type ScoreConfig } from "@/services/online-evals.service";
import {
  scoreConfigsQuery,
  targetScoresQuery,
  type TargetScores,
} from "@/services/online-evals.service.queries";
import { queryClient } from "@/composables/query/queryClient";
import { IncompleteSearchError, isCompleteSearch } from "@/utils/searchComplete";
import { isRangeClamp, toMessages } from "@/utils/dashboard/panelDiagnostics";
import { b64EncodeUnicode } from "@/utils/zincutils";
import {
  TRACE_SCORES_LIMIT,
  buildTargetScoreKeysSql,
  buildTargetScoresSql,
  scoreCandidatesSql,
  targetScoresLimit,
  type TraceScoreScope,
} from "../utils/traceScoreSql";
import { scoreHealthy, thresholdForConfig } from "../utils/scoreThreshold";

export interface TraceScoreChip {
  key: string;
  label: string;
  value: string;
  /** From the Score Config: the context a bare number cannot carry on its own. */
  description: string | null;
  /** The judge's reasoning for this exact value, when the scorer recorded one. */
  reasoning: string | null;
  /** Epoch ms; an async Eval Job can score a trace long after it landed. */
  scoredAtMs: number | null;
  /** Whether the value misses the config's healthy rule; null without a rule. */
  failing: boolean | null;
  /** The healthy rule as text, e.g. "≥ 0.7"; empty without one. */
  threshold: string;
  /** "trace" for a whole-run score, "span" for one step's. */
  scope: string;
  spanId: string | null;
  /** The step whose output the judge graded. */
  outputSpanId: string | null;
  evaluatorTraceId: string | null;
  /** Epoch µs of the score write, for the evaluator trace's search window. */
  scoredAtUs: number | null;
}

const textOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const negate = (v: boolean | null): boolean | null => (v === null ? null : !v);

function formatValue(row: Record<string, unknown>): string {
  if (row.value_numeric !== null && row.value_numeric !== undefined && row.value_numeric !== "") {
    const numeric = Number(row.value_numeric);
    return Number.isFinite(numeric) ? numeric.toFixed(2) : String(row.value_numeric);
  }
  if (
    row.value_boolean !== null &&
    row.value_boolean !== undefined &&
    String(row.value_boolean) !== ""
  ) {
    return String(row.value_boolean) === "true" ? "true" : "false";
  }
  if (row.value_categorical) return String(row.value_categorical);
  return "—";
}

/** No `_llm_scores` stream yet (search code 20002) means nothing was scored, not a failed lookup. */
function scoresStreamMissing(e: unknown): boolean {
  return (e as { response?: { data?: { code?: number } } } | null)?.response?.data?.code === 20002;
}

/** An eval job score and a manual annotation are separate ledger entries, so keep the newest per scorer and target. */
function chipsFrom(rows: Record<string, unknown>[], configs: ScoreConfig[]): TraceScoreChip[] {
  const configById = new Map<string, ScoreConfig>();
  for (const config of configs) {
    const id = String(config.entityId ?? config.entity_id ?? config.id ?? "");
    if (id) configById.set(id, config);
  }

  const latestByScorer = new Map<string, { row: Record<string, unknown>; scoredAtUs: number }>();
  for (const row of rows) {
    const configId = String(row.score_config_id ?? "");
    const scorerKey = configId || String(row.scorer_id ?? "score");
    const targetKey = `${textOrNull(row._target_scope) ?? ""}:${textOrNull(row.span_id) ?? ""}:${scorerKey}`;
    const scoredAtUs = Number(row._timestamp ?? row.timestamp ?? NaN);
    const existing = latestByScorer.get(targetKey);
    if (!existing || (Number.isFinite(scoredAtUs) && scoredAtUs > existing.scoredAtUs)) {
      latestByScorer.set(targetKey, { row, scoredAtUs });
    }
  }

  return Array.from(latestByScorer.values()).map(({ row, scoredAtUs }) => {
    const scorerKey = String(row.score_config_id ?? "") || String(row.scorer_id ?? "score");
    const config = configById.get(scorerKey);
    return {
      key: scorerKey,
      label: config?.name || String(row.scorer_id ?? "Score"),
      value: formatValue(row),
      description: config?.description || null,
      reasoning: (row.reasoning as string | null) || null,
      scoredAtMs: Number.isFinite(scoredAtUs) ? Math.floor(scoredAtUs / 1000) : null,
      failing: config ? negate(scoreHealthy(config, row)) : null,
      threshold: config ? String(thresholdForConfig(config).label) : "",
      scope: textOrNull(row._target_scope) ?? textOrNull(row.target_scope) ?? "",
      spanId: textOrNull(row.span_id),
      outputSpanId: textOrNull(row.output_span_id),
      evaluatorTraceId: textOrNull(row.evaluator_trace_id),
      scoredAtUs: Number.isFinite(scoredAtUs) ? scoredAtUs : null,
    };
  });
}

/** The server cut the window to the maximum query range, so asking again gives the same answer. */
class QueryRangeError extends IncompleteSearchError {}

/** The two callers round one trace's start differently, by a few microseconds. */
const START_ROUNDING_US = 1000;

type ScoreLookup = QueryObserverOptions<TargetScores>;

/** One reader's subscription to a lookup that every reader of the same target shares. */
interface HeldLookup {
  observer: QueryObserver<TargetScores>;
  hash: string;
  stop: () => void;
}

/** Removing the lookup with its last reader aborts its searches, so reopening the trace asks again. */
function leaveLookup({ observer, stop }: HeldLookup) {
  const { queryKey } = observer.getCurrentQuery();
  stop();
  queryClient.removeQueries({ queryKey, exact: true, type: "inactive" });
}

/** A zoomed waterfall asks from a later start; one answer has to cover every reader's window. */
function earliestStart(lookup: ScoreLookup, own: number): number {
  const query = queryClient
    .getQueryCache()
    .find<TargetScores>({ queryKey: lookup.queryKey, exact: true });
  const readers = query?.observers.map((o) => Number(o.options.meta?.startTimeUs ?? own)) ?? [];
  return Math.min(own, query?.state.data?.startTimeUs ?? own, ...readers);
}

/** Waits out the search on its way and any that replaced it. */
async function settled({ observer }: HeldLookup) {
  const query = observer.getCurrentQuery();
  let waited: Promise<unknown> | undefined;
  while (query.promise && query.promise !== waited) {
    waited = query.promise;
    await waited.catch(() => {});
  }
}

/** Every reader of one target shows the same shared answer. A failed one gives no chips plus `failed`, not "not scored". */
export function useTraceScoreChips() {
  const store = useStore();
  const result = shallowRef<QueryObserverResult<TargetScores> | null>(null);
  const configs = shallowRef<ScoreConfig[] | null>(null);
  const windowStartUs = shallowRef(0);
  let loadSeq = 0;
  let held: HeldLookup | null = null;

  const error = computed(() => (result.value?.isError ? result.value.error : null));
  // Another reader's shared answer may start too late for this one until its wider search lands.
  const answer = computed(() => {
    const data = error.value ? undefined : result.value?.data;
    return data && data.startTimeUs <= windowStartUs.value + START_ROUNDING_US ? data : null;
  });
  const loading = computed(
    () =>
      !!result.value &&
      (result.value.isFetching || configs.value === null || (!error.value && !answer.value)),
  );
  const failed = computed(
    () =>
      !!error.value &&
      !result.value?.isFetching &&
      !isCancelledRequest(error.value) &&
      !scoresStreamMissing(error.value),
  );
  const rangeLimited = computed(() => error.value instanceof QueryRangeError);
  const chips = computed<TraceScoreChip[]>(() =>
    answer.value && configs.value ? chipsFrom(answer.value.rows, configs.value) : [],
  );

  function hold(lookup: ScoreLookup | null): HeldLookup | null {
    const hash = lookup ? hashKey(lookup.queryKey!) : "";
    if (lookup && held?.hash === hash) {
      held.observer.setOptions(lookup);
      return held;
    }
    const previous = held;
    held = null;
    configs.value = null;
    if (lookup) {
      const observer = new QueryObserver<TargetScores>(queryClient, lookup);
      const stop = observer.subscribe((next) => {
        if (held?.observer === observer) result.value = next;
      });
      held = { observer, hash, stop };
    }
    result.value = held?.observer.getCurrentResult() ?? null;
    if (previous) leaveLookup(previous);
    return held;
  }

  onScopeDispose(() => {
    loadSeq++;
    hold(null);
  }, true);

  // One answer for the whole window, so one completeness check covers every row the ranking needs.
  async function readOnce(
    orgId: string,
    query: { sql: string; start_time: number; end_time: number; size: number },
    signal: AbortSignal,
    useIndex = true,
  ): Promise<Record<string, unknown>[]> {
    const useBase64 = store.state.zoConfig?.sql_base64_enabled;
    const { data } = await searchService.search({
      org_identifier: orgId,
      query: {
        query: { ...query, sql: useBase64 ? b64EncodeUnicode(query.sql) : query.sql, from: 0 },
        ...(useBase64 ? { encoding: "base64" } : {}),
        ...(useIndex ? {} : { use_index: false }),
      },
      page_type: "logs",
      signal,
    });
    // A row missing from either step can leave an older score looking like the latest.
    if (!isCompleteSearch(data)) {
      const cut = toMessages(data?.function_error).some(isRangeClamp);
      throw cut
        ? new QueryRangeError("Score search exceeds the maximum query range")
        : new IncompleteSearchError("Incomplete score search");
    }
    return data.hits;
  }

  /** Two steps: ranking needs every version of an evaluation, but only the evaluations this target has. */
  async function fetchScores(
    scope: TraceScoreScope,
    targetId: string,
    since: number,
    orgId: string,
    signal: AbortSignal,
  ): Promise<TargetScores> {
    const start_time = Math.max(0, Math.floor(since) - 1);
    const keyRows = await readOnce(
      orgId,
      {
        sql: buildTargetScoreKeysSql(scope, targetId),
        start_time,
        end_time: Date.now() * 1000,
        size: TRACE_SCORES_LIMIT,
      },
      signal,
    );
    if (!keyRows.length) return { startTimeUs: since, rows: [] };

    const candidates = scoreCandidatesSql(keyRows);
    const rows = await readOnce(
      orgId,
      {
        sql: buildTargetScoresSql(scope, targetId, candidates),
        start_time,
        // Read again: with the first step's end, a version written since would leave its older one on top.
        end_time: Date.now() * 1000,
        size: targetScoresLimit(scope),
      },
      signal,
      // Without a key list the index would drop other traces' newer versions before the ranking.
      candidates !== null,
    );
    return { startTimeUs: since, rows };
  }

  /** Resolves once the target's lookup settled; `force` starts a new one for every reader, as after an annotation. */
  async function load(
    scope: TraceScoreScope,
    targetId: string,
    startTimeUs: number,
    force = false,
  ) {
    const mine = ++loadSeq;
    const orgId = store.state.selectedOrganization?.identifier ?? "";
    if (!targetId || !orgId) {
      hold(null);
      return;
    }

    // vue-query's `queryOptions()` result is a ref-friendly superset that `QueryObserver` does not accept as is.
    const lookup = targetScoresQuery(orgId, scope, targetId, startTimeUs, (signal) =>
      fetchScores(scope, targetId, earliestStart(lookup, startTimeUs), orgId, signal),
    ) as unknown as ScoreLookup;
    windowStartUs.value = startTimeUs;
    const mineHeld = hold(lookup)!;
    if (force) {
      // A search already on its way may predate the score that asked for this refresh.
      void queryClient.cancelQueries({ queryKey: lookup.queryKey, exact: true });
    }
    const { isStale, fetchStatus } = mineHeld.observer.getCurrentResult();
    if (force || (isStale && fetchStatus === "idle")) void mineHeld.observer.refetch();
    result.value = mineHeld.observer.getCurrentResult();

    const [loadedConfigs] = await Promise.all([
      queryClient.fetchQuery(scoreConfigsQuery(orgId)).catch(() => [] as ScoreConfig[]),
      settled(mineHeld),
    ]);
    if (mine !== loadSeq) return;
    configs.value = loadedConfigs;
    result.value = mineHeld.observer.getCurrentResult();
    if (error.value || answer.value) return;
    void mineHeld.observer.refetch();
    await settled(mineHeld);
    if (mine === loadSeq) result.value = mineHeld.observer.getCurrentResult();
  }

  return { chips, loading, failed, rangeLimited, load };
}
