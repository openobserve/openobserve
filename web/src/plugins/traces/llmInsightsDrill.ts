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
}

export const TRACE_LIST_LIMIT = 50;

export function traceRowTimeFormat(sel: TraceListSelection | null, timezone: string): string {
  if (!sel) return "HH:mm:ss";
  const day = (us: number) => timestampToTimezoneDate(us, timezone, "yyyy-MM-dd");
  return day(sel.startTime) === day(sel.endTime) ? "HH:mm:ss" : LLM_EVENT_TIME_FORMAT;
}

/** An errored series needs one span that is both: a failed LLM call is not a failed tool. */
export function traceListSql(stream: string, sel: TraceListSelection, scope: string): string {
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
  if (sel.agentOnly) having.push(`${agentFallbackUsage("gen_ai_usage_cost")} > 0`);
  if (sel.startedFrom !== undefined && sel.startedTo !== undefined) {
    // The chart bins a trace by the first span it read.
    const first = sel.llmSpans
      ? `MIN(_timestamp) FILTER (WHERE ${LLM_SPAN_FILTER})`
      : "MIN(_timestamp)";
    having.push(`${first} >= ${sel.startedFrom} AND ${first} < ${sel.startedTo}`);
  }
  // The row's status follows the panel's rule, so a trace listed as OK is not shown as failed.
  const errorSpans = sel.llmSpans
    ? `sum(CASE WHEN ${LLM_SPAN_FILTER} AND span_status = 'ERROR' THEN 1 ELSE 0 END)`
    : TRACE_ERROR_SPANS_SQL;
  return [
    "SELECT trace_id, MIN(_timestamp) AS ts, MAX(end_time) - MIN(start_time) AS duration_ns,",
    "FIRST_VALUE(gen_ai_input_messages ORDER BY start_time ASC)",
    "FILTER (WHERE gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != '') AS input,",
    `MAX(gen_ai_response_model) AS model, ${traceUsageSum("gen_ai_usage_cost")} AS cost,`,
    `${errorSpans} AS error_spans`,
    `FROM ${quoteStream(stream)}`,
    scope ? `WHERE ${scope}` : "",
    "GROUP BY trace_id",
    having.length ? `HAVING ${having.join(" AND ")}` : "",
    `ORDER BY ts DESC LIMIT ${TRACE_LIST_LIMIT}`,
  ]
    .filter(Boolean)
    .join(" ");
}
