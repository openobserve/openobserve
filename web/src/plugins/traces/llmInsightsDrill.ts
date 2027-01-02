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
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";

/** A clicked chart point: the series value and, on a time axis, the bucket start (µs). */
export interface LLMPanelDrill {
  panel: LLMPanelDef;
  series: string | null;
  atMicros: number | null;
  /** The series expression when it depends on the stream; else the panel's `drill.seriesSql`. */
  seriesSql?: string;
  /** How the panel showed the series, when that differs from its value. */
  seriesLabel?: string;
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

export function searchFilterSql(stream: string, search: string): string {
  const q = search.trim();
  return q ? `trace_id IN (SELECT trace_id FROM ${quoteStream(stream)} WHERE (${q}))` : "";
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
  /** A span predicate that selects the traces (a Skills & MCP row); replaces the series. */
  spanSql?: string;
  /** For a usage row, the failure rule of the matched span, rather than the status of the whole trace. */
  spanErrorSql?: string;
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
  const errorSpans =
    sel.spanSql && sel.spanErrorSql
      ? `sum(CASE WHEN (${sel.spanSql}) AND (${sel.spanErrorSql}) THEN 1 ELSE 0 END)`
      : sel.llmSpans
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
    sel.spanSql ??
    (sel.seriesSql && sel.seriesValue !== undefined
      ? `${sel.seriesSql} = ${sqlLiteral(sel.seriesValue)}`
      : "");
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
