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
import useHttpStreaming, { type StreamEnd } from "@/composables/useStreamingSearch";
import {
  isCancelledRequest,
  streamQueryError,
} from "@/plugins/traces/composables/useLLMStreamQuery";
import { type ScoreConfig } from "@/services/online-evals.service";
import {
  scoreConfigsQuery,
  targetScoresQuery,
  type TargetScores,
} from "@/services/online-evals.service.queries";
import { queryClient } from "@/composables/query/queryClient";
import { generateTraceContext } from "@/utils/auth";
import { IncompleteSearchError, searchFailed } from "@/utils/searchComplete";
import { isRangeClamp, toMessages } from "@/utils/dashboard/panelDiagnostics";
import { createStreamingHits, mergeHits } from "@/utils/traces/streamingHits";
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

const RECENT_TARGET_US = 4 * 86_400 * 1_000_000;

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
  /** Whether the value misses the config's healthy rule; null without a rule, which is neither pass nor fail. */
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
function scoresStreamMissing(e: Error & { code?: unknown }): boolean {
  // Once the stream has started, its error event carries the HTTP status as `code`, so only the message tells.
  return e.code === 20002 || /search stream not found/i.test(e.message);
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

/** Only a window cut to that range is reported with its new bounds; the message covers an answer without them. */
const rangeCut = (answer: any): boolean =>
  typeof (answer?.new_start_time ?? answer?.new_end_time) === "number" ||
  toMessages(answer?.function_error).some(isRangeClamp);

/** What to report when both ways failed: a known range cut first, and a missing stream only when nothing else went wrong. */
const decisiveError = (errors: Error[]): Error =>
  errors.find((e) => e instanceof QueryRangeError) ??
  errors.find((e) => !scoresStreamMissing(e)) ??
  errors[0];

type ScoreLookup = QueryObserverOptions<TargetScores>;

/** One reader's subscription to the lookup and the score configs that every reader of the same target shares. */
interface HeldLookup {
  observer: QueryObserver<TargetScores>;
  configs: QueryObserver<ScoreConfig[]>;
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

/** Waits out the request on its way and any that replaced it. */
async function settled(observer: { getCurrentQuery: () => { promise?: Promise<unknown> } }) {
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
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
  const result = shallowRef<QueryObserverResult<TargetScores> | null>(null);
  const configResult = shallowRef<QueryObserverResult<ScoreConfig[]> | null>(null);
  const windowStartUs = shallowRef(0);
  let loadSeq = 0;
  let held: HeldLookup | null = null;

  const error = computed(() => (result.value?.isError ? result.value.error : null));
  // Another reader's shared answer may start too late for this one until its wider search lands.
  const answer = computed(() => {
    const data = error.value ? undefined : result.value?.data;
    return data && data.startTimeUs <= windowStartUs.value ? data : null;
  });
  // Null until the first answer; a failed config lookup leaves the scores under their scorer ids.
  const configs = computed(() => {
    const read = configResult.value;
    if (!read || read.isPending) return null;
    // A failed refetch keeps the old configs, which may be deleted by now.
    return read.isError ? [] : read.data;
  });
  // An answer stays on screen while it is read again, so only a reader without one is loading.
  const loading = computed(
    () =>
      !!result.value &&
      (configs.value === null || (!answer.value && (result.value.isFetching || !error.value))),
  );
  const failed = computed(
    () =>
      !!error.value &&
      !result.value?.isFetching &&
      !isCancelledRequest(error.value) &&
      !scoresStreamMissing(error.value),
  );
  const rangeLimited = computed(() => error.value instanceof QueryRangeError);
  // Without access to the configs a Retry cannot help; the scores then only stay without a verdict.
  const configsFailed = computed(() => {
    const read = configResult.value;
    const status = (read?.error as { response?: { status?: number } } | null)?.response?.status;
    return !!read?.isError && !read.isFetching && status !== 403;
  });
  const chips = computed<TraceScoreChip[]>(() =>
    answer.value && configs.value ? chipsFrom(answer.value.rows, configs.value) : [],
  );

  function hold(lookup: ScoreLookup | null, orgId = ""): HeldLookup | null {
    const hash = lookup ? hashKey(lookup.queryKey!) : "";
    if (lookup && held?.hash === hash) {
      held.observer.setOptions(lookup);
      return held;
    }
    const previous = held;
    held = null;
    if (lookup) {
      const observer = new QueryObserver<TargetScores>(queryClient, lookup);
      const configs = new QueryObserver<ScoreConfig[]>(queryClient, {
        ...(scoreConfigsQuery(orgId) as unknown as QueryObserverOptions<ScoreConfig[]>),
        retry: false,
      });
      const stops = [
        observer.subscribe((next) => {
          if (held?.observer === observer) result.value = next;
        }),
        configs.subscribe((next) => {
          if (held?.configs === configs) configResult.value = next;
        }),
      ];
      held = { observer, configs, hash, stop: () => stops.forEach((stop) => stop()) };
    }
    result.value = held?.observer.getCurrentResult() ?? null;
    configResult.value = held?.configs.getCurrentResult() ?? null;
    if (previous) leaveLookup(previous);
    return held;
  }

  onScopeDispose(() => {
    loadSeq++;
    hold(null);
  }, true);

  // A row missing from either step can leave an older score looking like the latest, so only a whole answer resolves.
  function readAll(
    orgId: string,
    query: { sql: string; start_time: number; end_time: number; size: number },
    signal: AbortSignal,
    useIndex = true,
  ): Promise<Record<string, unknown>[]> {
    const useBase64 = store.state.zoConfig?.sql_base64_enabled;
    const { traceId } = generateTraceContext();
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      // A cancelled stream calls no handler, so the abort has to settle the promise itself.
      const cancel = () => {
        cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: orgId });
        reject(signal.reason);
      };
      signal.addEventListener("abort", cancel, { once: true });

      const nextStep = createStreamingHits();
      let rows: Record<string, unknown>[] = [];
      let answered = false;
      let awaitingRows = false;
      let owedRows = 0;
      let incomplete = false;
      let cut = false;
      fetchQueryDataWithHttpStream(
        {
          queryReq: {
            query: { ...query, sql: useBase64 ? b64EncodeUnicode(query.sql) : query.sql, from: 0 },
            ...(useBase64 ? { encoding: "base64" } : {}),
            ...(useIndex ? {} : { use_index: false }),
          },
          type: "search",
          traceId,
          org_id: orgId,
          pageType: "logs",
          searchType: "ui",
          use_cache: false,
        },
        {
          data: (_request: unknown, response: any) => {
            const answer = response?.content?.results;
            // Every part announces its row count, then sends exactly those rows, an empty list when there are none.
            if (response?.type === "search_response_metadata") {
              incomplete ||= awaitingRows || owedRows !== 0;
              answered = awaitingRows = true;
              owedRows = Number(answer?.total);
            } else if (response?.type === "search_response_hits") {
              awaitingRows = false;
              if (Array.isArray(answer?.hits)) owedRows -= answer.hits.length;
              else incomplete = true;
            }
            incomplete ||= searchFailed(answer);
            cut ||= rangeCut(answer);
            rows = mergeHits(rows, answer?.hits ?? [], nextStep(response));
          },
          error: (_request: unknown, response: any) => reject(streamQueryError(response)),
          complete: (_request: unknown, end: StreamEnd) => {
            if (cut) reject(new QueryRangeError("Score search exceeds the maximum query range"));
            else if (incomplete || awaitingRows || owedRows !== 0 || !answered || end.partial) {
              reject(new IncompleteSearchError("Incomplete score search"));
            } else resolve(rows);
          },
        },
      );
    });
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
    const startedAt = Date.now() * 1000;
    const stop = new AbortController();
    const abort = () => stop.abort(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });

    const rank = (candidates: string | null) =>
      readAll(
        orgId,
        {
          sql: buildTargetScoresSql(scope, targetId, candidates),
          start_time,
          // Read again, so a version written since is ranked; never earlier, or a clock set back would drop a listed one.
          end_time: Math.max(startedAt, Date.now() * 1000),
          size: targetScoresLimit(scope),
        },
        stop.signal,
        // Without a key list the index would drop other traces' newer versions before the ranking.
        candidates !== null,
      );
    // Few scores are newer than a recent target, so ranking them all is often faster than a second request.
    const rankedAll = startedAt - since <= RECENT_TARGET_US ? rank(null) : null;
    const rankedListed = async () => {
      const keyRows = await readAll(
        orgId,
        {
          sql: buildTargetScoreKeysSql(scope, targetId),
          start_time,
          end_time: startedAt,
          size: TRACE_SCORES_LIMIT,
        },
        stop.signal,
      );
      if (!keyRows.length) return [];
      const candidates = scoreCandidatesSql(keyRows);
      return candidates === null && rankedAll ? rankedAll : rank(candidates);
    };

    try {
      // Either answer is whole on its own, so the first one shows and the lookup fails only when both did.
      const rows = await (rankedAll
        ? Promise.any([rankedListed(), rankedAll]).catch((e: AggregateError) => {
            throw decisiveError(e.errors);
          })
        : rankedListed());
      return { startTimeUs: since, rows };
    } finally {
      signal.removeEventListener("abort", abort);
      stop.abort();
    }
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
    const before = held;
    const mineHeld = hold(lookup, orgId)!;
    // Scores land while a trace is open, so a reader that joins a finished answer shows it and asks again.
    const joined = mineHeld !== before;
    if (force) {
      // A search already on its way may predate the score that asked for this refresh.
      void queryClient.cancelQueries({ queryKey: lookup.queryKey, exact: true });
    }
    const { isStale, fetchStatus } = mineHeld.observer.getCurrentResult();
    if (force || ((joined || isStale) && fetchStatus === "idle")) void mineHeld.observer.refetch();
    const configState = mineHeld.configs.getCurrentResult();
    if (configState.isStale && configState.fetchStatus === "idle") void mineHeld.configs.refetch();
    result.value = mineHeld.observer.getCurrentResult();

    await Promise.all([settled(mineHeld.configs), settled(mineHeld.observer)]);
    if (mine !== loadSeq) return;
    result.value = mineHeld.observer.getCurrentResult();
    configResult.value = mineHeld.configs.getCurrentResult();
    if (error.value || answer.value) return;
    void mineHeld.observer.refetch();
    await settled(mineHeld.observer);
    if (mine === loadSeq) result.value = mineHeld.observer.getCurrentResult();
  }

  return { chips, loading, failed, rangeLimited, configsFailed, load };
}
