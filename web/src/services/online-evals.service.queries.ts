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

import { mutationOptions, queryOptions } from "@tanstack/vue-query";
import onlineEvalsService, {
  type EvalJobPayload,
  type QualityConfigSummary,
  type QualityListParams,
  type QualityScorePage,
  type QualityScoresParams,
  type QualityTimelineBucket,
} from "./online-evals.service";
import { onlineEvalKeys } from "./online-evals.service.querykeys";
import search from "./search";
import { LIVE_STALE_TIME, MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";
import { quantizeRange, stableFilters } from "@/composables/query/queryClient";

/** One entry serves both Settings › LLM Providers and Online Evals, so it takes the shorter of the two tiers. */
export const providersQuery = (org: string) =>
  queryOptions({
    queryKey: onlineEvalKeys.providers(org),
    queryFn: (): Promise<any[]> => onlineEvalsService.providers.list(org),
    staleTime: MEDIUM_STALE_TIME,
  });

export const scoreConfigsQuery = (org: string) =>
  queryOptions({
    queryKey: onlineEvalKeys.scoreConfigs(org),
    queryFn: (): Promise<any[]> => onlineEvalsService.scoreConfigs.list(org),
    staleTime: MEDIUM_STALE_TIME,
  });

export const scorersQuery = (org: string) =>
  queryOptions({
    queryKey: onlineEvalKeys.scorers(org),
    queryFn: (): Promise<any[]> => onlineEvalsService.scorers.list(org),
    staleTime: MEDIUM_STALE_TIME,
  });

export const evalJobsQuery = (org: string) =>
  queryOptions({
    queryKey: onlineEvalKeys.jobs(org),
    queryFn: ({ signal }): Promise<any[]> => onlineEvalsService.jobs.list(org, undefined, signal),
    staleTime: MEDIUM_STALE_TIME,
  });

// The page derives its window from `Date.now()`, so each key rounds it to the minute; the request keeps the exact range.
const quantizedKey = (params: QualityScoresParams) => {
  const { start, end } = quantizeRange(params.start_time, params.end_time);
  const key: Record<string, unknown> = { ...params, start_time: start, end_time: end };
  return stableFilters(key);
};

export const qualityListQuery = (org: string, params: QualityListParams) =>
  queryOptions({
    queryKey: onlineEvalKeys.qualityList(org, quantizedKey(params)),
    queryFn: ({ signal }): Promise<QualityConfigSummary[]> =>
      onlineEvalsService.quality.list(org, params, signal),
    staleTime: MEDIUM_STALE_TIME,
  });

export const qualityScoresQuery = (org: string, entityId: string, params: QualityScoresParams) =>
  queryOptions({
    queryKey: onlineEvalKeys.qualityScores(org, entityId, quantizedKey(params)),
    queryFn: ({ signal }): Promise<QualityScorePage> =>
      onlineEvalsService.quality.scores(org, entityId, params, signal),
    staleTime: MEDIUM_STALE_TIME,
  });

// Takes no page, filter or "only" params, so paging and drilling into the list never refetch the trend.
export const qualityTimelineQuery = (org: string, entityId: string, params: QualityListParams) =>
  queryOptions({
    queryKey: onlineEvalKeys.qualityTimeline(org, entityId, quantizedKey(params)),
    queryFn: async ({ signal }): Promise<QualityTimelineBucket[]> =>
      (await onlineEvalsService.quality.timeline(org, entityId, params, signal)).timeline ?? [],
    staleTime: MEDIUM_STALE_TIME,
  });

/** The spans a score's judge read, by id, from a window in microseconds that holds them. */
export const qualitySpansQuery = (
  org: string,
  streamType: string,
  stream: string,
  spanIds: string[],
  startTime: number,
  endTime: number,
) =>
  queryOptions({
    queryKey: onlineEvalKeys.qualitySpans(org, streamType, stream, spanIds),
    queryFn: async ({ signal }): Promise<Record<string, unknown>[]> => {
      const ids = spanIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(", ");
      const sql = `SELECT * FROM "${stream.replace(/"/g, '""')}" WHERE span_id IN (${ids})`;
      const response = await search.search({
        org_identifier: org,
        query: { query: { sql, start_time: startTime, end_time: endTime, from: 0 } },
        page_type: streamType,
        signal,
      });
      return response.data?.hits ?? [];
    },
    staleTime: MEDIUM_STALE_TIME,
  });

export interface TargetScores {
  /** Where the window that was read starts, so a reader that needs an earlier one can tell. */
  startTimeUs: number;
  rows: Record<string, unknown>[];
}

/** The judge scores of one span or trace. Scores land while a trace is open, and a failed lookup shows Retry at once. */
export const targetScoresQuery = (
  org: string,
  scope: string,
  targetId: string,
  /** Where this reader's window starts; a shared lookup reads it from every reader. */
  startTimeUs: number,
  read: (signal: AbortSignal) => Promise<TargetScores>,
) =>
  queryOptions({
    queryKey: onlineEvalKeys.targetScores(org, scope, targetId),
    queryFn: ({ signal }) => read(signal),
    meta: { startTimeUs },
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

/** A streaming SQL runner: the caller's useLLMStreamQuery, which encodes SQL as the org requires and owns cancel. */
export interface StreamSqlRunner {
  executeQuery: (sql: string, startTime: number, endTime: number) => Promise<unknown[]>;
  cancelAll: () => void;
}

/** The judge call that wrote `scoreId`, inside its evaluation run's trace on `_evaluator`. */
export const judgeSpanQuery = (
  org: string,
  evaluatorTraceId: string,
  scoreId: string,
  startTime: number,
  endTime: number,
  runner: StreamSqlRunner,
) =>
  queryOptions({
    queryKey: onlineEvalKeys.judgeSpan(org, evaluatorTraceId, scoreId),
    queryFn: async ({ signal }): Promise<string | null> => {
      const quote = (v: string) => `'${v.replace(/'/g, "''")}'`;
      const sql = `SELECT span_id FROM "_evaluator" WHERE trace_id = ${quote(evaluatorTraceId)} AND attributes_score_id = ${quote(scoreId)} LIMIT 1`;
      // A dropped lookup (drawer closed, score changed) stops its search on the server.
      signal.addEventListener("abort", runner.cancelAll, { once: true });
      const hits = (await runner.executeQuery(sql, startTime, endTime)) as Record<
        string,
        unknown
      >[];
      const spanId: unknown = hits[0]?.span_id;
      return typeof spanId === "string" && spanId ? spanId : null;
    },
    staleTime: MEDIUM_STALE_TIME,
  });

// ── Writes ──────────────────────────────────────────────────────────────────
//
// Every write drops the whole onlineEvals scope: the four lists share entity
// state, so a job change can move a scorer's usage counts too.

export const setJobActiveMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { id: string; active: boolean }) =>
      vars.active
        ? onlineEvalsService.jobs.activate(org, vars.id)
        : onlineEvalsService.jobs.pause(org, vars.id),
    meta: { invalidates: [onlineEvalKeys.all(org)], silentError: true },
  });

export const deleteEvalEntityMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { tab: string; id: string }) => {
      if (vars.tab === "scoreConfigs") return onlineEvalsService.scoreConfigs.delete(org, vars.id);
      if (vars.tab === "scorers") return onlineEvalsService.scorers.delete(org, vars.id);
      return onlineEvalsService.jobs.delete(org, vars.id);
    },
    meta: { invalidates: [onlineEvalKeys.all(org)], silentError: true },
  });

/** Create when `id` is absent, else update; each form and import goes through one of these so no write skips the invalidation. */
export const saveScorerMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { id?: string; payload: Record<string, any> }) =>
      vars.id
        ? onlineEvalsService.scorers.update(org, vars.id, vars.payload)
        : onlineEvalsService.scorers.create(org, vars.payload),
    meta: { invalidates: [onlineEvalKeys.all(org)], silentError: true },
  });

export const saveScoreConfigMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { id?: string; payload: Record<string, any> }) =>
      vars.id
        ? onlineEvalsService.scoreConfigs.update(org, vars.id, vars.payload)
        : onlineEvalsService.scoreConfigs.create(org, vars.payload),
    meta: { invalidates: [onlineEvalKeys.all(org)], silentError: true },
  });

export const saveEvalJobMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { id?: string; payload: EvalJobPayload }) =>
      vars.id
        ? onlineEvalsService.jobs.update(org, vars.id, vars.payload)
        : onlineEvalsService.jobs.create(org, vars.payload),
    meta: { invalidates: [onlineEvalKeys.all(org)], silentError: true },
  });

/** Drops the whole online-evals scope: scorers and jobs name their provider, so a rename or delete reaches them too. */
export const saveProviderMutation = (org: string, isUpdate: () => boolean, id: () => string) =>
  mutationOptions({
    mutationFn: (payload: any) =>
      isUpdate()
        ? onlineEvalsService.providers.update(org, id(), payload)
        : onlineEvalsService.providers.create(org, payload),
    // The form renders the server's validation message against its own fields.
    meta: { invalidates: [onlineEvalKeys.all(org)], silentError: true },
  });

export const deleteProviderMutation = (org: string) =>
  mutationOptions({
    mutationFn: (id: string) => onlineEvalsService.providers.delete(org, id),
    meta: { invalidates: [onlineEvalKeys.all(org)], silentError: true },
  });
