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

import type { AlertRef, StreamInfo } from "@/services/service_streams";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { escapeRegExp, promqlEscape } from "@/utils/query/promQLUtils";

// The fallback chart plots avg of this column, so only a threshold on that average is on its scale.
const METRIC_VALUE_COLUMN = "value";
const COMPARISONS = new Set([">", ">=", "<", "<="]);

/** One firing of an incident alert: when, and the labels of the series that fired. */
export interface AlertFiring {
  alert_id: string;
  /** Microseconds. */
  fired_at: number;
  labels: Record<string, string>;
}

/** One chart of an alert stream: the alerts that run the same query; a deleted one has none. */
export interface AlertChart {
  key: string;
  alerts: AlertRef[];
  query?: string;
  queryType: string;
}

/** One filter of the stream's scope and whether the chart's query carries it. */
export interface ScopeChip {
  field: string;
  value: string;
  applied: boolean;
}

export const isAlertStream = (stream: StreamInfo): boolean => (stream.alerts?.length ?? 0) > 0;

/** The incident's correlated scope; an alert stream's filters also hold its own condition. */
export const correlatedScope = (streams: StreamInfo[]): Record<string, string> | undefined =>
  streams.find((stream) => !isAlertStream(stream))?.filters;

/** Alert streams first, every other stream in its given order. */
export function alertStreamsFirst(streams: StreamInfo[]): StreamInfo[] {
  return [...streams.filter(isAlertStream), ...streams.filter((s) => !isAlertStream(s))];
}

/** One chart per query the stream's alerts run, in their order. */
export function alertCharts(stream: StreamInfo): AlertChart[] {
  const charts: AlertChart[] = [];
  for (const alert of stream.alerts ?? []) {
    const same = charts.find((c) => c.query === alert.query && c.queryType === alert.query_type);
    if (same) same.alerts.push(alert);
    else
      charts.push({
        key: `${stream.stream_name}:${alert.id}`,
        alerts: [alert],
        query: alert.query,
        queryType: alert.query_type,
      });
  }
  return charts;
}

/** The query with each quoted string's content blanked, at the same offsets, so none of it reads as syntax. */
const unquoted = (query: string): string =>
  query.replace(
    /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`[^`]*`/g,
    (s) => s[0] + " ".repeat(s.length - 2) + s[s.length - 1],
  );

/** The values a query's `field="value"` matchers pin the field to. */
const pinnedValues = (query: string, field: string): string[] => {
  const bare = unquoted(query);
  return [
    ...query.matchAll(
      new RegExp(`[{,]\\s*${escapeRegExp(field)}\\s*=\\s*(["'])((?:\\\\.|(?!\\1).)*)\\1`, "g"),
    ),
  ]
    .filter((m) => bare[m.index ?? 0] === m[0][0])
    .map((m) => m[2]);
};

/** The scope filters to add, and those a matcher pinning another value makes impossible to add. */
const scopeOf = (wanted: [string, string][], query: string) => {
  const add: [string, string][] = [];
  const conflict: [string, string][] = [];
  for (const [field, value] of wanted) {
    const pinned = pinnedValues(query, field);
    // An inequality or regex matcher doesn't pin the field, so the scope's equality still narrows it.
    if (pinned.length === 0) add.push([field, value]);
    else if (pinned.some((v) => v !== promqlEscape(value))) conflict.push([field, value]);
  }
  return { add, conflict };
};

/** The query with the matchers added inside its one `{...}`, found outside quoted label values. */
const withMatchers = (query: string, scope: [string, string][]): string => {
  const bare = unquoted(query);
  const close = bare.indexOf("}", bare.search(/\{[^{}]*\}/));
  const inner = bare.slice(bare.lastIndexOf("{", close) + 1, close).trim();
  const matchers = scope.map(([field, value]) => `${field}="${promqlEscape(value)}"`).join(",");
  const sep = inner === "" || inner.endsWith(",") ? "" : ",";
  return query.slice(0, close) + sep + matchers + query.slice(close);
};

/** The label lists of a query, whose names are labels rather than metric selectors. */
const LABEL_LIST = /\b(?:by|without|on|ignoring)\s*\([^)]*\)/gi;

/** The query with quoted values and label lists blanked at the same offsets, so only selectors remain. */
const inSelectors = (query: string): string =>
  unquoted(query).replace(LABEL_LIST, (list) => " ".repeat(list.length));

/**
 * The alert's PromQL narrowed to the stream's scope inside its one selector's braces; with any
 * other selector shape the query runs unscoped.
 */
export function scopedPromql(
  query: string,
  stream: StreamInfo,
): { query: string; chips: ScopeChip[] } {
  const name = escapeRegExp(stream.stream_name);
  // A brace, the stream's name inside a quoted label value, or a grouping label is not a selector.
  const bare = inSelectors(query);
  const uses = bare.match(new RegExp(`(?<![\\w:])${name}(?![\\w:])`, "g"))?.length ?? 0;
  const braces = bare.match(/\{[^{}]*\}/g)?.length ?? 0;
  const braced = new RegExp(`(?<![\\w:])${name}\\s*\\{`).test(bare);
  const end = bare.search(new RegExp(`(?<![\\w:])${name}(?![\\w:(])`)) + stream.stream_name.length;
  // A bare selector gets empty braces first, so its braces are the query's only ones.
  const base =
    uses === 1 && braces === 0 && end >= stream.stream_name.length
      ? `${query.slice(0, end)}{}${query.slice(end)}`
      : query;
  // A `#` may start a comment, whose quotes the scan can't pair, so such a query is never scoped.
  const safe =
    !query.includes("#") && uses === 1 && (braces === 0 ? base !== query : braces === 1 && braced);
  const wanted = Object.entries(stream.filters ?? {}).filter(
    ([, value]) => !!value && value !== SELECT_ALL_VALUE,
  );
  // A matcher elsewhere in an unsafe query says nothing about this selector, so none is applied.
  if (!safe)
    return { query, chips: wanted.map(([field, value]) => ({ field, value, applied: false })) };
  const { add: scope, conflict } = scopeOf(wanted, base);
  const unapplied = conflict.map(([field, value]) => ({ field, value, applied: false }));
  if (scope.length === 0) return { query, chips: unapplied };
  return {
    query: withMatchers(base, scope),
    chips: [...scope.map(([field, value]) => ({ field, value, applied: true })), ...unapplied],
  };
}

/** The labels a PromQL query aggregates by, which name its series. */
export function groupByLabels(query: string): string[] {
  const by = query.match(/\bby\s*\(([^)]*)\)/i);
  return by
    ? by[1]
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
}

/** Whether a series fired: some firing of the alerts holds every label the series carries. */
export function firedMatcher(fired: Record<string, string>[]) {
  return (metric: Record<string, string>): boolean =>
    fired.some((labels) =>
      Object.entries(metric ?? {}).every(([k, v]) => k === "__name__" || labels[k] === v),
    );
}

/** Whether any of the alerts changed after the incident's first firing. */
export function editedAfter(alerts: AlertRef[], startedAt?: number): AlertRef | undefined {
  if (!startedAt) return undefined;
  return alerts.find((a) => (a.updated_at ?? 0) > startedAt);
}

/** The row filter a log or trace stream's alerts carry into a search; `blocked` when one can't be. */
export interface AlertRowFilter {
  where?: string;
  /** The same condition as field equalities, when it is only an AND of `field = literal`. */
  fields?: Record<string, string>;
  /** The field values every row it keeps has, whatever else the condition asks for. */
  pinned?: Record<string, string>;
  blocked: boolean;
}

const columnName = (expr: any): string | undefined => {
  if (expr?.type !== "column_ref") return undefined;
  return typeof expr.column === "string" ? expr.column : expr.column?.expr?.value;
};

// A table-qualified column keeps its qualifier in the WHERE, which the log search can't resolve.
const hasQualifiedColumn = (node: any): boolean =>
  Array.isArray(node)
    ? node.some(hasQualifiedColumn)
    : !!node &&
      typeof node === "object" &&
      ((node.type === "column_ref" && !!node.table) ||
        Object.values(node).some(hasQualifiedColumn));

/** The expression with backtick identifiers double-quoted for the log search; string literals keep their text. */
function doubleQuoted(node: any): any {
  if (Array.isArray(node)) return node.map(doubleQuoted);
  if (!node || typeof node !== "object") return node;
  if (node.type === "backticks_quote_string") return { ...node, type: "double_quote_string" };
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, doubleQuoted(v)]));
}

/** A WHERE that is only an AND of `column = literal`, as field values; null for anything else. */
function equalityFields(expr: any): Record<string, string> | null {
  if (expr?.type !== "binary_expr") return null;
  if (expr.operator === "AND") {
    const left = equalityFields(expr.left);
    const right = equalityFields(expr.right);
    if (!left || !right) return null;
    const clash = Object.keys(right).some((k) => k in left && left[k] !== right[k]);
    return clash ? null : { ...left, ...right };
  }
  const name = columnName(expr.left);
  const literal = ["single_quote_string", "string", "number"].includes(expr.right?.type);
  return expr.operator === "=" && name && literal ? { [name]: String(expr.right.value) } : null;
}

/** The `column = literal` parts a row can't pass the WHERE without. */
function pinnedFields(expr: any): Record<string, string> {
  return expr?.type === "binary_expr" && expr.operator === "AND"
    ? { ...pinnedFields(expr.left), ...pinnedFields(expr.right) }
    : (equalityFields(expr) ?? {});
}

const isValueAverage = (expr: any): boolean =>
  expr?.type === "aggr_func" &&
  String(expr.name).toUpperCase() === "AVG" &&
  columnName(expr.args?.expr) === METRIC_VALUE_COLUMN;

/** The HAVING as one `avg(value) <op> number`, the average also by its alias; any other shape is none. */
function averageComparison(
  expr: any,
  averages: Set<string>,
): { threshold: number; operator: string } | undefined {
  if (expr?.type !== "binary_expr") return undefined;
  const threshold = expr.right?.type === "number" ? Number(expr.right.value) : NaN;
  const name = columnName(expr.left);
  const onAverage = isValueAverage(expr.left) || (name !== undefined && averages.has(name));
  const fits = COMPARISONS.has(expr.operator) && Number.isFinite(threshold) && onAverage;
  return fits ? { threshold, operator: expr.operator } : undefined;
}

/**
 * The alerts' WHERE, OR-ed across alerts, when each runs one plain unaliased SELECT on this stream. A
 * join, a subquery, a set operation, HAVING, LIMIT, DISTINCT, PromQL or an unreadable alert can't be carried.
 */
export async function alertRowFilter(stream: StreamInfo): Promise<AlertRowFilter> {
  const useSqlParser: any = await import("@/composables/useParser");
  const parser: any = await useSqlParser.default().sqlParser();
  const wheres: string[] = [];
  const asts: any[] = [];
  for (const alert of stream.alerts ?? []) {
    // No query means the server couldn't read the condition, so its rows can't be told apart.
    if (!alert.query) return { blocked: true };
    if (alert.query_type === "promql") return { blocked: true };
    let ast: any;
    try {
      ast = parser.astify(alert.query);
    } catch {
      return { blocked: true };
    }
    const from = Array.isArray(ast?.from) ? ast.from : [];
    const plain =
      ast?.type === "select" &&
      !ast._next &&
      !ast.with &&
      from.length === 1 &&
      from[0]?.table === stream.stream_name &&
      !from[0]?.as &&
      !hasQualifiedColumn(ast.where) &&
      !ast.having &&
      !ast.distinct?.type &&
      !(ast.limit?.value?.length > 0) &&
      !JSON.stringify(ast.where ?? null).includes('"type":"select"');
    if (!plain) return { blocked: true };
    // An alert that reads every row narrows nothing, so neither does the OR of the alerts.
    if (!ast.where) return { blocked: false };
    wheres.push(String(parser.exprToSQL(doubleQuoted(ast.where))));
    asts.push(ast.where);
  }
  if (wheres.length === 0) return { blocked: false };
  const fields = wheres.length === 1 ? equalityFields(asts[0]) : null;
  const [first, ...rest] = asts.map(pinnedFields);
  const shared = Object.entries(first).filter(([k, v]) => rest.every((pins) => pins[k] === v));
  return {
    blocked: false,
    where: wheres.length === 1 ? wheres[0] : wheres.map((w) => `(${w})`).join(" OR "),
    ...(fields ? { fields } : {}),
    pinned: Object.fromEntries(shared),
  };
}

/**
 * The alerts with a threshold only where it is on the average line the SQL ones fall back to: a
 * server threshold over avg(value), else a HAVING that is one comparison on avg(value) or its alias.
 */
export async function withSqlThresholds(alerts: AlertRef[]): Promise<AlertRef[]> {
  if (alerts.every((a) => a.query_type === "promql")) return alerts;
  const useSqlParser: any = await import("@/composables/useParser");
  const parser: any = await useSqlParser.default().sqlParser();
  return alerts.map((alert) => {
    if (alert.query_type === "promql") return alert;
    const unmarked = { ...alert, threshold: undefined, operator: undefined };
    let ast: any;
    try {
      ast = alert.query ? parser.astify(alert.query) : null;
    } catch {
      return unmarked;
    }
    if (ast?.type !== "select") return unmarked;
    const columns: any[] = ast.columns ?? [];
    if (alert.threshold !== undefined)
      return columns.some((c) => isValueAverage(c?.expr)) ? alert : unmarked;
    const averages = new Set(
      columns.filter((c) => c?.as && isValueAverage(c.expr)).map((c) => String(c.as)),
    );
    const found = averageComparison(ast.having, averages);
    return found ? { ...unmarked, ...found } : unmarked;
  });
}
