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

// Filters are trace-level: a trace matches when any of its spans matches.

import { TRACE_ERROR_SPANS_SQL, TRACE_ERRORED_SQL } from "./llmTraceOutcome";
import {
  agentFallbackUsage,
  LLM_SPAN_FILTER,
  MODEL_SERIES_SQL,
  type LLMPanelDef,
} from "./config/llmInsightsPanels";
import { ATTRIBUTION_COLUMNS, traceUsageSum } from "./llmAttribution";
import { sqlIn, sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import {
  onInsightsCacheClear,
  searchTraceIdsCache,
  type ResolvedSearchTraceIds,
} from "./llmInsightsCache";
import { isCancelledRequest } from "./composables/useLLMStreamQuery";

export type { ResolvedSearchTraceIds };

/** A clicked chart point: the series value and, on a time axis, the bucket start (µs). */
export interface LLMPanelDrill {
  panel: LLMPanelDef;
  series: string | null;
  atMicros: number | null;
}

/** The span column a page click filters on (a model series, a Cost by row). */
export const FILTER_COLUMNS = { model: MODEL_SERIES_SQL, ...ATTRIBUTION_COLUMNS } as const;
export type FilterDim = keyof typeof FILTER_COLUMNS;

/** `column = 'value'`, as the search bar would hold it. */
export function equalsClause(dim: FilterDim, value: string): string {
  return `${FILTER_COLUMNS[dim]} = ${sqlLiteral(value)}`;
}

/** A search containing OR is wrapped so the added clause narrows all of it. */
export function addSearchClause(search: string, clause: string): string {
  const q = search.trim();
  if (!q) return clause;
  if (q.includes(clause)) return q;
  return /\bor\b/i.test(q) ? `(${q}) and ${clause}` : `${q} and ${clause}`;
}

/** Cap inline trace_id literals so DataFusion planning stays fast; above this fall back to subquery. */
export const MAX_INLINE_TRACE_IDS = 500;

export function searchFilterSql(stream: string, search: string): string {
  const q = search.trim();
  return q ? `trace_id IN (SELECT trace_id FROM ${quoteStream(stream)} WHERE (${q}))` : "";
}

/** Single-pass distinct trace_id lookup (limit + 1 detects truncation for safe subquery fallback). */
export function searchTraceIdsSql(
  stream: string,
  search: string,
  limit = MAX_INLINE_TRACE_IDS,
): string {
  const q = search.trim();
  if (!q) return "";
  return `SELECT DISTINCT trace_id FROM ${quoteStream(stream)} WHERE trace_id IS NOT NULL AND (${q}) LIMIT ${limit + 1}`;
}

/** Inline trace_id IN list when resolved under cap; falls back to searchFilterSql otherwise. */
export function resolvedSearchFilterSql(
  stream: string,
  search: string,
  resolved?: ResolvedSearchTraceIds | null,
): string {
  const q = search.trim();
  if (!q) return "";
  if (!resolved || resolved.traceIds === null || resolved.traceIds.length > MAX_INLINE_TRACE_IDS) {
    return searchFilterSql(stream, q);
  }
  return sqlIn("trace_id", resolved.traceIds);
}

/** Exact-window cache key so moving start/end within a minute never reuses another window's IDs. */
export function searchTraceIdsCacheKey(
  org: string,
  stream: string,
  startTime: number,
  endTime: number,
  search: string,
): string {
  return `${org}::${stream}::${search.trim()}::${startTime}-${endTime}`;
}

export interface ResolveSearchTraceIdsParams {
  org: string;
  stream: string;
  startTime: number;
  endTime: number;
  search: string;
  force?: boolean;
  signal?: AbortSignal;
  run: (sql: string, signal: AbortSignal) => Promise<Array<{ trace_id?: unknown }>>;
}

interface InFlightSearchEntry {
  id: number;
  generation: number;
  promise: Promise<ResolvedSearchTraceIds>;
  controller: AbortController;
  waiters: number;
}

let inFlightSearchEntrySeq = 0;
const inFlightSearchTraceIds = new Map<string, InFlightSearchEntry>();
// Tracks displaced forced-refresh entries too so cache purge aborts every live lookup.
const allInFlightSearchEntries = new Set<InFlightSearchEntry>();

export function clearInFlightSearchTraceIds(): void {
  const entries = [...allInFlightSearchEntries];
  allInFlightSearchEntries.clear();
  inFlightSearchTraceIds.clear();
  for (const entry of entries) {
    entry.controller.abort();
  }
}

onInsightsCacheClear(clearInFlightSearchTraceIds);

function abortError(): Error {
  return Object.assign(new Error("Aborted"), { name: "AbortError" });
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** Resolves matching trace IDs once per stream+window+q; returns { traceIds: null } on cap or error. */
export async function resolveSearchTraceIds(
  params: ResolveSearchTraceIdsParams,
): Promise<ResolvedSearchTraceIds> {
  const q = params.search.trim();
  if (!q || !params.stream) return { traceIds: [] };
  if (params.signal?.aborted) throw abortError();
  const key = searchTraceIdsCacheKey(
    params.org,
    params.stream,
    params.startTime,
    params.endTime,
    q,
  );
  if (!params.force) {
    const cached = searchTraceIdsCache.get(key);
    if (cached !== undefined) return cached;
  }

  const cacheGen = searchTraceIdsCache.getGeneration();
  let entry = !params.force ? inFlightSearchTraceIds.get(key) : undefined;
  if (!entry || entry.generation !== cacheGen) {
    const sql = searchTraceIdsSql(params.stream, q, MAX_INLINE_TRACE_IDS);
    const controller = new AbortController();
    const id = ++inFlightSearchEntrySeq;
    const canCommitCache = () =>
      !controller.signal.aborted &&
      inFlightSearchTraceIds.get(key)?.id === id &&
      searchTraceIdsCache.getGeneration() === cacheGen;

    const created: InFlightSearchEntry = {
      id,
      generation: cacheGen,
      controller,
      waiters: 0,
      promise: raceWithAbort(params.run(sql, controller.signal), controller.signal)
        .then((hits): ResolvedSearchTraceIds => {
          if (!Array.isArray(hits) || hits.length > MAX_INLINE_TRACE_IDS) {
            const truncated: ResolvedSearchTraceIds = { traceIds: null };
            if (canCommitCache()) searchTraceIdsCache.set(key, truncated, cacheGen);
            return truncated;
          }
          const unique = new Set<string>();
          for (const row of hits) {
            if (typeof row?.trace_id === "string" && row.trace_id.length > 0) {
              unique.add(row.trace_id);
              if (unique.size > MAX_INLINE_TRACE_IDS) {
                const truncated: ResolvedSearchTraceIds = { traceIds: null };
                if (canCommitCache()) searchTraceIdsCache.set(key, truncated, cacheGen);
                return truncated;
              }
            }
          }
          const resolved: ResolvedSearchTraceIds = { traceIds: [...unique] };
          if (canCommitCache()) searchTraceIdsCache.set(key, resolved, cacheGen);
          return resolved;
        })
        .catch((err: unknown): ResolvedSearchTraceIds => {
          if (controller.signal.aborted || isCancelledRequest(err)) {
            throw err;
          }
          return { traceIds: null };
        })
        .finally(() => {
          allInFlightSearchEntries.delete(created);
          if (inFlightSearchTraceIds.get(key)?.id === id) {
            inFlightSearchTraceIds.delete(key);
          }
        }),
    };
    allInFlightSearchEntries.add(created);
    inFlightSearchTraceIds.set(key, created);
    entry = created;
  }

  const active = entry;
  active.waiters++;
  const onCallerAbort = () => {
    active.waiters--;
    if (active.waiters <= 0) {
      allInFlightSearchEntries.delete(active);
      if (inFlightSearchTraceIds.get(key)?.id === active.id) {
        inFlightSearchTraceIds.delete(key);
      }
      active.controller.abort();
    }
  };
  params.signal?.addEventListener("abort", onCallerAbort, { once: true });
  try {
    return await raceWithAbort(active.promise, params.signal);
  } finally {
    params.signal?.removeEventListener("abort", onCallerAbort);
    if (!params.signal?.aborted) {
      active.waiters--;
    }
  }
}

/** What a click selected: a series value, errored traces, or both, in a time range (µs). */
export interface TraceListSelection {
  startTime: number;
  endTime: number;
  /** Expression the clicked series was computed from, and its value. */
  seriesSql?: string;
  seriesValue?: string;
  /** true: only traces with an errored span; false: only traces without one. */
  errored?: boolean;
  /** Selects the cost trend's unattributed series, which no model value can. */
  agentOnly?: boolean;
  /** Only traces whose first span in the window falls in [startedFrom, startedTo) (µs). */
  startedFrom?: number;
  startedTo?: number;
  /** The panel read LLM spans only: a trace is matched, dated and failed by its LLM spans. */
  llmSpans?: boolean;
}

export const TRACE_LIST_LIMIT = 50;
/** Candidates fetched at most; past them the list falls back to its single query. */
const TRACE_CANDIDATE_LIMIT = 1000;
/** Candidates read per first request: a few spare for traces the full HAVING drops. */
const TRACE_BATCH = 60;

/** A trace that may be listed, and an upper bound of its `ts`. */
export interface TraceCandidate {
  trace_id: string;
  lts: number;
}

export function traceRowTimeFormat(sel: TraceListSelection | null, timezone: string): string {
  if (!sel) return "HH:mm:ss";
  const day = (us: number) => timestampToTimezoneDate(us, timezone, "yyyy-MM-dd");
  return day(sel.startTime) === day(sel.endTime) ? "HH:mm:ss" : LLM_EVENT_TIME_FORMAT;
}

/** An errored series needs one span that is both: a failed LLM call is not a failed tool. With `traceIds`, only those traces. */
export function traceListSql(
  stream: string,
  sel: TraceListSelection,
  scope: string,
  traceIds?: readonly string[],
): string {
  const { having } = traceListFilter(sel);
  // The row's status follows the panel's rule, so a trace listed as OK is not shown as failed.
  const errorSpans = sel.llmSpans
    ? `sum(CASE WHEN ${LLM_SPAN_FILTER} AND span_status = 'ERROR' THEN 1 ELSE 0 END)`
    : TRACE_ERROR_SPANS_SQL;
  const where = traceIds
    ? whereScope(scope, `trace_id IN (${traceIds.map(sqlLiteral).join(", ")})`)
    : scope
      ? `WHERE ${scope}`
      : "";
  return [
    "SELECT trace_id, MIN(_timestamp) AS ts, MAX(end_time) - MIN(start_time) AS duration_ns,",
    "FIRST_VALUE(gen_ai_input_messages ORDER BY start_time ASC)",
    "FILTER (WHERE gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != '') AS input,",
    `MAX(gen_ai_response_model) AS model, ${traceUsageSum("gen_ai_usage_cost")} AS cost,`,
    `${errorSpans} AS error_spans`,
    `FROM ${quoteStream(stream)}`,
    where,
    "GROUP BY trace_id",
    having.length ? `HAVING ${having.join(" AND ")}` : "",
    `ORDER BY ts DESC, trace_id LIMIT ${TRACE_LIST_LIMIT}`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The traces the list can hold, latest first, each with `lts` >= its `ts`; null when the selection has no span to bound them by. */
export function traceCandidatesSql(
  stream: string,
  sel: TraceListSelection,
  scope: string,
): string | null {
  const { candidates } = traceListFilter(sel);
  if (!candidates) return null;
  return [
    `SELECT trace_id, MIN(_timestamp) AS lts FROM ${quoteStream(stream)}`,
    whereScope(scope, `(${candidates.where})`),
    "GROUP BY trace_id",
    candidates.having.length ? `HAVING ${candidates.having.join(" AND ")}` : "",
    `ORDER BY lts DESC, trace_id LIMIT ${TRACE_CANDIDATE_LIMIT}`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The list's rows: candidates then their reads, or the single query when there are none or they cannot settle the list. */
export async function loadTraceList(
  stream: string,
  sel: TraceListSelection,
  scope: string,
  run: (sql: string, rejectIncomplete: boolean) => Promise<any[]>,
): Promise<any[]> {
  const candidatesSql = traceCandidatesSql(stream, sel, scope);
  if (!candidatesSql) return run(traceListSql(stream, sel, scope), false);
  // Every step runs strict: a partial answer merged with others would pass for the whole list.
  const candidates: TraceCandidate[] = await run(candidatesSql, true);
  const rows = await topTraceRows(candidates, candidates.length < TRACE_CANDIDATE_LIMIT, (ids) =>
    run(traceListSql(stream, sel, scope, ids), true),
  );
  return rows ?? run(traceListSql(stream, sel, scope), true);
}

/** A runner that starts no search once its load is superseded; the rejection stops the load before its next step. */
export function whileCurrent(
  current: () => boolean,
  run: (sql: string, rejectIncomplete: boolean) => Promise<any[]>,
): (sql: string, rejectIncomplete: boolean) => Promise<any[]> {
  return (sql, rejectIncomplete) =>
    current()
      ? run(sql, rejectIncomplete)
      : Promise.reject(new Error("Superseded trace list load"));
}

/** The exact list from reads of the latest-`lts` candidates: an unread trace ranks only if its `lts` ranks above the last row.
 * Null when the candidates ran out before that was settled. */
export async function topTraceRows<R extends { trace_id: string; ts: number }>(
  candidates: readonly TraceCandidate[],
  complete: boolean,
  read: (traceIds: string[]) => Promise<R[]>,
): Promise<R[] | null> {
  if (candidates.some((c) => typeof c.trace_id !== "string")) return null;
  const rank = (r: R) => ({ ts: Number(r.ts), id: r.trace_id });
  const unread = candidates.map((c) => ({ ts: Number(c.lts), id: c.trace_id })).sort(byRank);
  let rows: R[] = [];
  let next = unread.splice(0, TRACE_BATCH);
  while (next.length) {
    const got = await read(next.map((c) => c.id));
    rows = [...rows, ...got].sort((a, b) => byRank(rank(a), rank(b))).slice(0, TRACE_LIST_LIMIT);
    const last = rows.length < TRACE_LIST_LIMIT ? null : rank(rows[rows.length - 1]);
    next = last
      ? unread.splice(0, unread.filter((c) => byRank(c, last) < 0).length)
      : unread.splice(0, TRACE_BATCH);
  }
  if (complete) return rows;
  // Unlisted candidates have `lts` at most the lowest listed one, so they rank only if it reaches the last row.
  const floor = Math.min(...candidates.map((c) => Number(c.lts)));
  return rows.length === TRACE_LIST_LIMIT && floor < Number(rows[rows.length - 1].ts) ? rows : null;
}

/** The HAVING of {@link traceListSql}, and a span predicate every trace it keeps holds (null when it implies none). */
function traceListFilter(sel: TraceListSelection): {
  having: string[];
  candidates: { where: string; having: string[] } | null;
} {
  const having: string[] = [];
  const series =
    sel.seriesSql && sel.seriesValue !== undefined
      ? `${sel.seriesSql} = ${sqlLiteral(sel.seriesValue)}`
      : "";
  // The spans the panel counted: those of the series, kept to LLM spans where it read only those.
  const spans = [series, sel.llmSpans ? LLM_SPAN_FILTER : ""].filter(Boolean).join(" AND ");
  const anySpan = (predicate: string) => `max(CASE WHEN ${predicate} THEN 1 ELSE 0 END)`;
  if (spans && sel.errored) {
    having.push(`${anySpan(`${spans} AND span_status = 'ERROR'`)} = 1`);
  } else if (spans) {
    having.push(`${anySpan(spans)} = 1`);
    if (sel.errored === false) having.push(`${anySpan(`${spans} AND span_status = 'ERROR'`)} = 0`);
  } else if (sel.errored !== undefined) {
    having.push(`${TRACE_ERRORED_SQL} = ${sel.errored ? 1 : 0}`);
  }
  // Read over the `spans` rows alone, these clauses give the same answer as over the whole trace.
  const onSpans = spans ? [...having] : [];
  if (sel.agentOnly) having.push(`${agentFallbackUsage("gen_ai_usage_cost")} > 0`);
  if (sel.startedFrom !== undefined && sel.startedTo !== undefined) {
    // The chart bins a trace by the first span it read.
    const first = sel.llmSpans
      ? `MIN(_timestamp) FILTER (WHERE ${LLM_SPAN_FILTER})`
      : "MIN(_timestamp)";
    const started = `${first} >= ${sel.startedFrom} AND ${first} < ${sel.startedTo}`;
    having.push(started);
    if (spans === LLM_SPAN_FILTER) onSpans.push(started);
  }
  return { having, candidates: spans ? { where: spans, having: onSpans } : null };
}

function whereScope(scope: string, clause: string): string {
  return `WHERE ${[scope && `(${scope})`, clause].filter(Boolean).join(" AND ")}`;
}

/** Code point order, as the engine sorts strings; JS `<` compares UTF-16 units. */
function compareIds(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0) ?? 0);
  const y = Array.from(b, (c) => c.codePointAt(0) ?? 0);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/** The list's order: latest `ts` first, then trace id. */
function byRank(a: { ts: number; id: string }, b: { ts: number; id: string }): number {
  return b.ts - a.ts || compareIds(a.id, b.id);
}
