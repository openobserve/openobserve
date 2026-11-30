import { Parser } from "@openobserve/node-sql-parser/build/datafusionsql";
import { fromZonedTime } from "date-fns-tz";
import type { ExecutedRecord } from "@/composables/useLogs/useAutoRun";
import type { ContextSource } from "@/services/incidents";
import type { QueryPayload } from "@/ts/interfaces/query";
import { getAlertSource } from "@/utils/alerts/alertSourceRegistry";
import { selectorMetricNames } from "@/utils/dashboard/exemplars/exemplarPlacement";
import { b64DecodeUnicodeSafe } from "@/utils/formatters";
import { validWindow, type IncidentWindow } from "@/utils/incidents/incidentWindow";
import { lexicalParenDepth, SQL_PARSE_MAX_DEPTH } from "@/utils/query/sqlComplexity";

export interface IncidentCapture {
  source: ContextSource;
  service?: string;
  allowServiceDiscovery?: boolean;
  env?: string;
  region?: string;
  rows?: number;
  defaultTitle?: string;
}

export interface ExecutedTraceQuery extends IncidentWindow {
  stream: string;
  filter: string;
  sql?: string;
}

export interface PanelExecution {
  query?: string;
  startTime?: number;
  endTime?: number;
  panelQueryIndex?: number;
  timeRangeGap?: { seconds?: number };
  notSent?: boolean;
  variables?: { name: string; type: string; value: unknown }[];
}

export interface PanelCaptureInput {
  title: string;
  route: string;
  queryType?: string;
  queries?: {
    fields?: { stream?: string; stream_type?: string };
    config?: { hide?: boolean; formula?: string };
    vrlFunctionQuery?: string;
  }[];
  executed?: PanelExecution[];
  variables?: { name: string; value: unknown }[];
  brush?: { start: number; end: number; timezone: string };
  origin: Omit<ContextSource["origin"], "route">;
}

const dimensions = {
  service: ["service", "service_name"],
  env: ["env", "environment"],
  region: ["region"],
} as const;

type Dimension = keyof typeof dimensions;
type Scope = Partial<Record<Dimension, string>>;
type Predicate = {
  type?: string;
  operator?: string;
  column?: string | { expr?: { value?: unknown } };
  value?: unknown;
  left?: Predicate;
  right?: Predicate;
};

const parser = new Parser();

function requiredValue(node: Predicate | undefined, fields: readonly string[]): string | undefined {
  if (node?.type !== "binary_expr") return;
  const { left, right } = node;
  const operator = node.operator?.toUpperCase();
  if (operator === "AND" || operator === "OR") {
    const a = requiredValue(left, fields);
    const b = requiredValue(right, fields);
    if (operator === "OR" || (a !== undefined && b !== undefined)) return a === b ? a : undefined;
    return a ?? b;
  }
  if (operator !== "=") return;
  const column = left?.type === "column_ref" ? left : right;
  const literal = column === left ? right : left;
  const name = typeof column?.column === "string" ? column.column : column?.column?.expr?.value;
  if (
    column?.type === "column_ref" &&
    typeof name === "string" &&
    fields.includes(name.toLowerCase()) &&
    (literal?.type === "single_quote_string" || literal?.type === "string") &&
    typeof literal.value === "string" &&
    literal.value
  ) {
    return literal.value;
  }
  return undefined;
}

function sqlScope(query: string, filter: boolean): Scope {
  if (lexicalParenDepth(query) > SQL_PARSE_MAX_DEPTH) return {};
  try {
    const parsed: unknown = parser.astify(filter ? `SELECT * FROM t WHERE ${query}` : query);
    const statement = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
    const select = statement as {
      type?: string;
      where?: Predicate;
      _next?: unknown;
      set_op?: unknown;
      with?: unknown;
      from?: { table?: string; expr?: unknown }[];
    } | null;
    if (
      select?.type !== "select" ||
      select._next ||
      select.set_op ||
      select.with ||
      select.from?.length !== 1 ||
      typeof select.from[0]?.table !== "string" ||
      select.from[0]?.expr
    ) {
      return {};
    }
    return {
      service: requiredValue(select.where, dimensions.service),
      env: requiredValue(select.where, dimensions.env),
      region: requiredValue(select.where, dimensions.region),
    };
  } catch {
    return {};
  }
}

function promqlScope(query: string): Scope {
  // Only a standalone selector proves that every series came through the same label constraints.
  const selector = /^(?:[\w:]+\s*)?\{((?:"(?:[^"\\]|\\.)*"|[^"{}])*)\}(?:\s*\[\w+\])?$/.exec(
    query.trim(),
  );
  if (!selector) return {};
  const matcher = /\s*([\w]+)\s*(=~|!~|!=|=)\s*("(?:[^"\\]|\\.)*")\s*(?:,|$)/y;
  const labels = new Map<string, string>();
  const conflicts = new Set<string>();
  const text = selector[1].trim();
  while (matcher.lastIndex < text.length) {
    const match = matcher.exec(text);
    if (!match) return {};
    const [, label, operator, value] = match;
    if (operator !== "=") continue;
    try {
      const decoded: unknown = JSON.parse(value);
      if (typeof decoded !== "string" || !decoded) continue;
      if (labels.has(label) && labels.get(label) !== decoded) conflicts.add(label);
      labels.set(label, decoded);
    } catch {
      return {};
    }
  }
  const scope: Scope = {};
  for (const key of Object.keys(dimensions) as Dimension[]) {
    const names = dimensions[key];
    if (names.some((name) => conflicts.has(name))) continue;
    const values = new Set(names.map((name) => labels.get(name)).filter(Boolean));
    if (values.size === 1) scope[key] = values.values().next().value;
  }
  return scope;
}

function scopeFor(query: string, language: "sql" | "filter" | "promql") {
  const scope = language === "promql" ? promqlScope(query) : sqlScope(query, language === "filter");
  return {
    ...scope,
    allowServiceDiscovery: !/\b(?:service|service_name)\b/i.test(query),
  };
}

function signal(streamType: string): "metrics" | "traces" | "logs" {
  return streamType === "metrics" || streamType === "traces" ? streamType : "logs";
}

export function captureLogs(
  executed: ExecutedRecord | null | undefined,
  route: string,
  rows?: number,
): IncidentCapture | undefined {
  const request = executed?.req as
    | {
        encoding?: string;
        query?: Pick<QueryPayload, "sql" | "start_time" | "end_time" | "query_fn">;
      }
    | undefined;
  if (!executed || !request?.query) return;
  const { sql, start_time, end_time, query_fn } = request.query;
  const query = request.encoding === "base64" ? b64DecodeUnicodeSafe(sql) : sql;
  const window = { start_us: start_time, end_us: end_time };
  if (!query || !validWindow(window)) return;
  const { streams, streamType } = executed.signature;
  return {
    source: {
      kind: "logs",
      title: streams.join(", "),
      target: {
        signal: signal(streamType),
        streams: [...streams],
        stream_type: streamType,
        sql: query,
        function: query_fn ? b64DecodeUnicodeSafe(query_fn) || undefined : undefined,
        ...window,
      },
      origin: { route },
    },
    rows,
    ...scopeFor(query, "sql"),
  };
}

export function capturePanel(input: PanelCaptureInput): IncidentCapture[] {
  const captures: IncidentCapture[] = [];
  for (const [index, entry] of (input.executed ?? []).entries()) {
    const query = entry?.query;
    if (!query?.trim() || entry.notSent || entry.timeRangeGap?.seconds) continue;
    const definition = input.queries?.[entry.panelQueryIndex ?? index];
    const window = { start_us: Number(entry.startTime), end_us: Number(entry.endTime) };
    if (!validWindow(window) || definition?.config?.hide || definition?.config?.formula) {
      continue;
    }
    const promql = input.queryType === "promql";
    const streamType = promql ? "metrics" : definition?.fields?.stream_type || "logs";
    const streams = promql
      ? selectorMetricNames(query)
      : definition?.fields?.stream
        ? [definition.fields.stream]
        : [];
    const variables = {
      ...Object.fromEntries((input.variables ?? []).map(({ name, value }) => [name, value])),
      ...input.origin.variables,
      ...Object.fromEntries(
        (entry.variables ?? [])
          .filter((variable) => variable.type === "variable")
          .map(({ name, value }) => [name, value]),
      ),
    };
    const { selection_start_us, selection_end_us, ...origin } = input.origin;
    const selectedStart = input.brush
      ? fromZonedTime(input.brush.start, input.brush.timezone).getTime() * 1000
      : selection_start_us;
    const selectedEnd = input.brush
      ? fromZonedTime(input.brush.end, input.brush.timezone).getTime() * 1000
      : selection_end_us;
    const selection =
      selectedStart !== undefined &&
      selectedEnd !== undefined &&
      selectedStart >= window.start_us &&
      selectedStart < window.end_us &&
      selectedEnd > selectedStart
        ? { selection_start_us: selectedStart, selection_end_us: selectedEnd }
        : {};
    captures.push({
      source: {
        kind: "panel",
        title: input.title,
        target: {
          signal: signal(streamType),
          stream_type: streamType,
          streams,
          ...(promql ? { promql: query } : { sql: query }),
          function: definition?.vrlFunctionQuery || undefined,
          ...window,
        },
        origin: { ...origin, ...selection, variables, route: input.route },
      },
      defaultTitle: input.title,
      ...scopeFor(query, promql ? "promql" : "sql"),
    });
  }
  return captures;
}

export function captureTraces(
  executed: ExecutedTraceQuery | null | undefined,
  route: string,
  selection: { trace_id?: string; span_id?: string },
  rows?: number,
): IncidentCapture | undefined {
  if (!executed || !validWindow(executed)) return;
  const { stream, filter, sql, start_us, end_us } = executed;
  return {
    source: {
      kind: "traces",
      title: stream,
      target: {
        signal: "traces",
        stream_type: "traces",
        streams: [stream],
        ...(sql ? { sql } : { filter }),
        start_us,
        end_us,
      },
      origin: { route, ...selection },
    },
    rows,
    ...scopeFor(sql || filter, sql ? "sql" : "filter"),
  };
}

export type CaptureInput =
  | [source: "logs", ...input: Parameters<typeof captureLogs>]
  | [source: "traces", ...input: Parameters<typeof captureTraces>]
  | [source: "panel", input: PanelCaptureInput];

export function captureSource(input: CaptureInput): IncidentCapture[] {
  const source = getAlertSource(input[0]).id;
  if (input[0] === "panel" && source === "panel") return capturePanel(input[1]);
  if (input[0] === "logs" && source === "logs") {
    const result = captureLogs(input[1], input[2], input[3]);
    return result ? [result] : [];
  }
  if (input[0] === "traces" && source === "traces") {
    const result = captureTraces(input[1], input[2], input[3], input[4]);
    return result ? [result] : [];
  }
  return [];
}
