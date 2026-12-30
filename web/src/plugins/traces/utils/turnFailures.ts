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

import { compactSql } from "../config/llmInsightsPanels";
import { LLM_CALL_OPS } from "../threadView.utils";
import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { spanErrorTextSql } from "./traceErrorSummary";

/** A failed span of a turn and what it says went wrong. */
export interface FailedSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  /** The trace's root span; never true on a stream without a parent column. */
  isRoot: boolean;
  toolName: string;
  operationName: string;
  /** `gen_ai_operation_name`; "" when the span has none. */
  operation: string;
  /** The shared error-text rule's message; "" when the span carries none. */
  errorText: string;
  endTime: number;
}

/** How a turn failed, and the calls that failed without failing it. */
export interface TurnFailures {
  /** The span that failed the turn: its root, or its last LLM call when the root has no text; null when answered. */
  failure: FailedSpan | null;
  /** Every other failed span, in the order given. */
  calls: FailedSpan[];
}

/** Failed spans one query reads at least; a chunk's limit is never below its turns' failed-span count. */
export const FAILED_SPANS_LIMIT = 500;

const ROOT_SQL = "(reference_parent_span_id IS NULL OR reference_parent_span_id = '')";

const column = (columns: ReadonlySet<string>, name: string, alias = name) =>
  columns.has(name) ? `${name} AS ${alias}` : `'' AS ${alias}`;

/** The failed spans of the given turns, earliest first; `columns` are the stream's text columns. */
export function failedSpansSql(
  stream: string,
  traceIds: string[],
  columns: ReadonlySet<string>,
  limit = FAILED_SPANS_LIMIT,
): string {
  const errorText = spanErrorTextSql(columns) ?? "''";
  const isRoot = columns.has("reference_parent_span_id")
    ? `CASE WHEN ${ROOT_SQL} THEN 1 ELSE 0 END`
    : "0";
  return compactSql(`
    SELECT trace_id, span_id, end_time, operation_name,
      ${column(columns, "reference_parent_span_id", "parent_span_id")},
      ${isRoot} AS is_root,
      ${column(columns, "gen_ai_tool_name")},
      ${column(columns, "gen_ai_operation_name")},
      ${errorText} AS error_text
    FROM ${quoteStream(stream)}
    WHERE span_status = 'ERROR' AND trace_id IN (${traceIds.map(sqlLiteral).join(",")})
    ORDER BY start_time ASC
    LIMIT ${limit}
  `);
}

const str = (value: unknown) => (value === null || value === undefined ? "" : String(value));

export function toFailedSpan(row: Record<string, unknown>): FailedSpan {
  return {
    traceId: str(row.trace_id),
    spanId: str(row.span_id),
    parentSpanId: str(row.parent_span_id),
    isRoot: Number(row.is_root) === 1,
    toolName: str(row.gen_ai_tool_name),
    operationName: str(row.operation_name),
    operation: str(row.gen_ai_operation_name),
    errorText: str(row.error_text).trim(),
    endTime: Number(row.end_time) || 0,
  };
}

/** One turn's failed spans split by the turn rule; `lastCallFailed` comes from the turn's summary. */
export function turnFailures(spans: FailedSpan[], lastCallFailed: boolean): TurnFailures {
  const root = spans.find((s) => s.isRoot) ?? null;
  let lastCall: FailedSpan | null = null;
  if (lastCallFailed) {
    for (const s of spans) {
      if (s.isRoot || !LLM_CALL_OPS.has(s.operation)) continue;
      // Ties break on span id, as the summary's FIRST_VALUE does.
      if (
        !lastCall ||
        s.endTime > lastCall.endTime ||
        (s.endTime === lastCall.endTime && s.spanId > lastCall.spanId)
      )
        lastCall = s;
    }
  }
  // A root without text says only that the agent failed; the LLM call says why.
  const failure = root?.errorText ? root : (lastCall ?? root);
  return {
    failure,
    calls: spans.filter((s) => !s.isRoot && s !== lastCall),
  };
}

/** The failed spans of each trace, in the order given. */
export function byTrace(spans: FailedSpan[]): Map<string, FailedSpan[]> {
  const out = new Map<string, FailedSpan[]>();
  for (const s of spans) {
    const list = out.get(s.traceId);
    if (list) list.push(s);
    else out.set(s.traceId, [s]);
  }
  return out;
}

/**
 * A failed call's name: its tool, else its parent's tool (a Claude Code tool fails on a
 * child span that names none), else its span name.
 */
export function failedCallName(span: FailedSpan, toolOf?: (spanId: string) => string): string {
  return span.toolName || (span.parentSpanId && toolOf?.(span.parentSpanId)) || span.operationName;
}
