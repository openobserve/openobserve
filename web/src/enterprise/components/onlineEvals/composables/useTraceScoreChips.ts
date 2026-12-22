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

import { onScopeDispose, ref } from "vue";
import { useStore } from "vuex";
import { QueryObserver, type QueryKey } from "@tanstack/vue-query";
import { isCancelledRequest } from "@/plugins/traces/composables/useLLMStreamQuery";
import searchService from "@/services/search";
import { type ScoreConfig } from "@/services/online-evals.service";
import {
  scoreConfigsQuery,
  targetScoresQuery,
  type TargetScores,
} from "@/services/online-evals.service.queries";
import { onlineEvalKeys } from "@/services/online-evals.service.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { readQuery } from "@/composables/query/readQuery";
import { IncompleteSearchError, isCompleteSearch } from "@/utils/searchComplete";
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

type ScoreLookup = ReturnType<typeof targetScoresQuery>;

/** The two callers round one trace's start differently, by a few microseconds. */
const START_ROUNDING_US = 1000;

/** Reopening a trace must ask again, so a lookup nobody shows any more cannot answer the next reader. */
function expireUnused({ queryKey }: ScoreLookup) {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (query?.getObserversCount() === 0) query.invalidate();
}

/** Marks the lookup as shown until the returned release runs; it never fetches by itself. */
function holdLookup(lookup: ScoreLookup): () => void {
  const observer = new QueryObserver(queryClient, {
    queryKey: lookup.queryKey as QueryKey,
    enabled: false,
  });
  const stop = observer.subscribe(() => {});
  return () => {
    stop();
    expireUnused(lookup);
  };
}

async function readScores(lookup: ScoreLookup, startTimeUs: number, force: boolean) {
  // A lookup already on its way may predate the score that asked for this refresh, and a new read would join it.
  if (force && queryClient.isFetching({ queryKey: lookup.queryKey, exact: true })) {
    await readQuery(lookup).catch(() => {});
  }
  const scores = await readQuery(lookup, force);
  if (scores.startTimeUs <= startTimeUs + START_ROUNDING_US) return scores.rows;
  return (await readQuery(lookup, true)).rows;
}

/** A failed lookup resolves to no chips plus `failed`, so the caller can say so instead of "not scored". */
export function useTraceScoreChips() {
  const store = useStore();
  const chips = ref<TraceScoreChip[]>([]);
  const loading = ref(false);
  const failed = ref(false);
  let loadSeq = 0;
  let releaseLookup = () => {};

  onScopeDispose(() => {
    loadSeq++;
    releaseLookup();
  }, true);

  // The streaming endpoint evaluates window functions per slice, which can rank a stale row first.
  async function readOnce(
    orgId: string,
    query: { sql: string; start_time: number; end_time: number; size: number },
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
    });
    // A row missing from either step can leave an older score looking like the latest.
    if (!isCompleteSearch(data)) throw new IncompleteSearchError("Incomplete score search");
    return data.hits;
  }

  /** Two steps: ranking needs every version of an evaluation, but only the evaluations this target has. */
  async function fetchScores(
    scope: TraceScoreScope,
    targetId: string,
    startTimeUs: number,
    orgId: string,
  ): Promise<TargetScores> {
    // A zoomed waterfall asks from a later start; the header still needs the whole window.
    const since = Math.min(
      startTimeUs,
      queryClient.getQueryData<TargetScores>(onlineEvalKeys.targetScores(orgId, scope, targetId))
        ?.startTimeUs ?? startTimeUs,
    );
    const range = {
      start_time: Math.max(0, Math.floor(since) - 1),
      end_time: Date.now() * 1000,
    };
    const keyRows = await readOnce(orgId, {
      ...range,
      sql: buildTargetScoreKeysSql(scope, targetId),
      size: TRACE_SCORES_LIMIT,
    });
    if (!keyRows.length) return { startTimeUs: since, rows: [] };

    const candidates = scoreCandidatesSql(keyRows);
    const rows = await readOnce(
      orgId,
      {
        ...range,
        sql: buildTargetScoresSql(scope, targetId, candidates),
        size: targetScoresLimit(scope),
      },
      // Without a key list the index would drop other traces' newer versions before the ranking.
      candidates !== null,
    );
    return { startTimeUs: since, rows };
  }

  /** Every reader of one target shares its lookup; `force` starts a new one, as after an annotation. */
  async function load(
    scope: TraceScoreScope,
    targetId: string,
    startTimeUs: number,
    force = false,
  ) {
    // A newer target owns the chips: an older answer landing late must not show on it.
    const mine = ++loadSeq;
    chips.value = [];
    failed.value = false;
    const orgId = store.state.selectedOrganization?.identifier ?? "";
    if (!targetId || !orgId) {
      releaseLookup();
      releaseLookup = () => {};
      loading.value = false;
      return;
    }

    loading.value = true;
    const lookup = targetScoresQuery(orgId, scope, targetId, () =>
      fetchScores(scope, targetId, startTimeUs, orgId),
    );
    // Held before the old one goes, so reloading the same target keeps its answer.
    const releasePrevious = releaseLookup;
    releaseLookup = holdLookup(lookup);
    releasePrevious();
    try {
      const [rows, configs] = await Promise.all([
        readScores(lookup, startTimeUs, force),
        queryClient.fetchQuery(scoreConfigsQuery(orgId)).catch(() => [] as ScoreConfig[]),
      ]);
      if (mine !== loadSeq) {
        expireUnused(lookup);
        return;
      }

      const configById = new Map<string, ScoreConfig>();
      for (const config of configs) {
        const id = String(config.entityId ?? config.entity_id ?? config.id ?? "");
        if (id) configById.set(id, config);
      }

      // An eval job score and a manual annotation are separate ledger entries, so keep the newest per scorer and target.
      const latestByScorer = new Map<
        string,
        { row: Record<string, unknown>; scoredAtUs: number }
      >();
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

      chips.value = Array.from(latestByScorer.values()).map(({ row, scoredAtUs }) => {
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
    } catch (e) {
      if (mine !== loadSeq) return;
      chips.value = [];
      failed.value = !isCancelledRequest(e) && !scoresStreamMissing(e);
    } finally {
      if (mine === loadSeq) loading.value = false;
    }
  }

  return { chips, loading, failed, load };
}
