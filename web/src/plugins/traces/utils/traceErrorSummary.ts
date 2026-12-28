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

type RawSpan = Record<string, unknown>;

export interface ErrorSpanSummary {
  spanId: string;
  serviceName: string;
  operationName: string;
  message: string;
}

/** The useful line of a failed tool's output is its last; a result keeps its final 2000 characters for it. */
const TOOL_RESULT_TAIL = 2000;
const EXIT_CODE = String.raw`\[exit code (-?\d+)\]\s*$`;
// One-argument btrim strips only spaces; JS trim() also strips tabs and line breaks.
const WHITESPACE_SQL = "concat(' ', chr(9), chr(10), chr(13))";
const TOOL_RESULT_TEXT_SQL = `right(json_get_str(gen_ai_tool_call_result, 'content', 0, 'text'), ${TOOL_RESULT_TAIL})`;
const TOOL_RESULT_LINE_SQL = String.raw`NULLIF(btrim(regexp_replace(regexp_replace(regexp_replace(${TOOL_RESULT_TEXT_SQL}, '\s*\[exit code -?\d+\]\s*$', ''), '\s+$', ''), '(?s)^.*\n', ''), ${WHITESPACE_SQL}), '')`;
const TOOL_RESULT_EXIT_SQL = String.raw`CASE WHEN ${TOOL_RESULT_TEXT_SQL} ~ '${EXIT_CODE}' THEN 'exit ' || regexp_replace(${TOOL_RESULT_TEXT_SQL}, '(?s)^.*${EXIT_CODE}', '\1') END`;

/**
 * Where a span carries its error text, most specific first: `[column, SQL]`, the order {@link spanErrorText} reads.
 * SQL reads an exception only from the last event; Top errors and its drill both use this SQL, so they agree.
 */
const ERROR_TEXT_SQL_SOURCES: ReadonlyArray<readonly [string, string]> = [
  ["status_message", "status_message"],
  ["exception_message", "exception_message"],
  ["events", "json_get_str(events, -1, 'exception.message')"],
  ["error_message", "error_message"],
  ["error_type", "error_type"],
  ["exception_type", "exception_type"],
  ["events", "json_get_str(events, -1, 'exception.type')"],
  [
    "gen_ai_tool_call_result",
    `CASE WHEN json_get_bool(gen_ai_tool_call_result, 'isError') THEN concat_ws(' · ', ${TOOL_RESULT_LINE_SQL}, ${TOOL_RESULT_EXIT_SQL}) END`,
  ],
];

const text = (value: unknown): string =>
  value === null || value === undefined ? "" : String(value).trim();

const parsed = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/** The span's latest exception event, or {} when it has none; a later log event must not hide it. */
const lastExceptionEvent = (rawEvents: unknown): RawSpan => {
  const events = parsed(rawEvents);
  if (!Array.isArray(events)) return {};
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as RawSpan | null;
    if (text(event?.["exception.message"]) || text(event?.["exception.type"])) return event!;
  }
  return {};
};

const httpErrorCode = (span: RawSpan): string => {
  for (const field of ["http_status_code", "http_response_status_code"]) {
    const code = parseInt(String(span[field] ?? ""), 10);
    if (code >= 400) return String(code);
  }
  return "";
};

export interface SpanErrorText {
  /** First non-empty source of {@link ERROR_TEXT_SQL_SOURCES}, in its order; "" when none. */
  message: string;
  /** HTTP error code (4xx/5xx), or "" when the span has none. */
  code: string;
}

/** A failed MCP-style tool result (`isError: true`): its last non-empty line, a trailing `[exit code N]` as "exit N". */
export const toolResultErrorLine = (rawResult: unknown): string => {
  const result = parsed(rawResult) as { isError?: unknown; content?: unknown } | null;
  if (result?.isError !== true || !Array.isArray(result.content)) return "";
  const tail = text((result.content[0] as RawSpan | undefined)?.text).slice(-TOOL_RESULT_TAIL);
  const exit = new RegExp(EXIT_CODE).exec(tail);
  const body = exit ? tail.slice(0, exit.index) : tail;
  const line = text(body.trimEnd().split("\n").pop());
  return [line, exit ? `exit ${exit[1]}` : ""].filter(Boolean).join(" · ");
};

/** The error text sources of one span, shared by the Spans list, the trace detail and {@link spanErrorTextSql}. */
export const spanErrorText = (span: RawSpan): SpanErrorText => {
  let exception: RawSpan | undefined;
  const fromException = (field: string) =>
    text((exception ??= lastExceptionEvent(span.events))[field]);
  return {
    message:
      text(span.status_message) ||
      text(span.exception_message) ||
      fromException("exception.message") ||
      text(span.error_message) ||
      text(span.error_type) ||
      text(span.exception_type) ||
      fromException("exception.type") ||
      toolResultErrorLine(span.gen_ai_tool_call_result),
    code: httpErrorCode(span),
  };
};

/** {@link spanErrorText}'s message in SQL, NULL when empty; null when the stream has none of the source columns. */
export const spanErrorTextSql = (textColumns: ReadonlySet<string>): string | null => {
  const texts = ERROR_TEXT_SQL_SOURCES.filter(([column]) => textColumns.has(column)).map(
    ([, sql]) => `NULLIF(btrim(${sql}, ${WHITESPACE_SQL}), '')`,
  );
  if (!texts.length) return null;
  return texts.length === 1 ? texts[0] : `COALESCE(${texts.join(", ")})`;
};

/** The text columns of a stream schema: naming any other column in {@link spanErrorTextSql} would fail the query. */
export const textColumns = (fields: ReadonlyArray<{ name: string; type?: string }>): Set<string> =>
  new Set(fields.filter((f) => /utf8/i.test(f.type ?? "")).map((f) => f.name));

/** The span's error message, else its HTTP error code. */
export const spanErrorMessage = (span: RawSpan): string => {
  const { message, code } = spanErrorText(span);
  return message || code;
};

const depthOf = (spanId: string, parentOf: Map<string, string>, cache: Map<string, number>) => {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = spanId;
  let base = -1;
  while (current !== undefined && parentOf.has(current)) {
    const cached = cache.get(current);
    if (cached !== undefined) {
      base = cached;
      break;
    }
    // A parent cycle has no root; count it as one from where it closes.
    if (seen.has(current)) break;
    seen.add(current);
    chain.push(current);
    current = parentOf.get(current);
  }
  for (let i = chain.length - 1; i >= 0; i--) {
    base += 1;
    cache.set(chain[i], base);
  }
  return cache.get(spanId) ?? 0;
};

/** Error spans ordered by span-tree depth, deepest first; ties go to the earliest start. */
export const errorSpansDeepestFirst = (spans: RawSpan[]): ErrorSpanSummary[] => {
  const parentOf = new Map<string, string>();
  for (const span of spans) {
    const id = text(span.span_id);
    if (id) parentOf.set(id, text(span.reference_parent_span_id));
  }
  const cache = new Map<string, number>();

  return spans
    .filter((span) => span.span_status === "ERROR")
    .map((span) => ({
      span,
      depth: depthOf(text(span.span_id), parentOf, cache),
      start: Number(span.start_time) || 0,
    }))
    .sort((a, b) => b.depth - a.depth || a.start - b.start)
    .map(({ span }) => ({
      spanId: text(span.span_id),
      serviceName: text(span.service_name),
      operationName: text(span.operation_name),
      message: spanErrorMessage(span),
    }));
};
