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

import { maskedSpanEnd, stripCommentLines, stripSqlComments } from "@/utils/query/sqlComments";
import { lexicalParenDepth, maxParenDepth, SQL_PARSE_MAX_DEPTH } from "@/utils/query/sqlComplexity";
import type { ParsedSQLResult } from "@/ts/interfaces";
import { unwrapStatement } from "@/utils/query/sqlBrackets";
import {
  cellKeyValue,
  collapseBlankRow,
  isNullValue,
  isNumericType,
} from "@/utils/query/fieldValueKeys";
import { mayHoldEmptyString } from "@/utils/logs/breakdownFilter";

export type TracesSqlShape = "spans" | "traces" | "rows";

export interface TracesSqlInfo {
  isStatement: boolean;
  /** Top-level WHERE condition sliced from the original text, comments removed. */
  where: string;
  stream: string | null;
  /** FROM target and its alias as typed, so a count over the WHERE resolves the same names. */
  fromClause: string;
  selectAll: boolean;
  groupBy: boolean;
  aggregate: boolean;
  join: boolean;
  with: boolean;
  union: boolean;
  distinct: boolean;
  hasLimit: boolean;
  limit: number | null;
  hasOffset: boolean;
  qualify: boolean;
  /** The WITH clause in front of the main SELECT, as typed; empty without one. */
  withClause: string;
  fromSubquery: boolean;
  /** The outer FROM names a CTE of this statement, not the stream. */
  fromCte: boolean;
  explain: boolean;
  selectNames: string[];
  /** Computed select names that read no duration or span time column, so a time name on them is not shown as time. */
  notDurationNames: string[];
  /** Select names whose item is a time bucket function, whose zoneless text is UTC. */
  timeBucketNames: string[];
  /** Every select item has a name and none is a star, so the result has exactly `selectNames`. */
  selectExplicit: boolean;
}

/** A clause of typed SQL the RED charts leave out, which the caption names. */
export type RedDroppedClause =
  | "groupBy"
  | "having"
  | "distinct"
  | "orderBy"
  | "limit"
  | "offset"
  | "window"
  | "qualify"
  | "outerWhere"
  | "bothSidesWhere"
  | "rightWhere"
  | "join";

/** Which spans the RED charts describe, as the caption says it. */
export type SpanSetSubject =
  "matched" | "cte" | "branches" | "joinMatched" | "joinLeft" | "inner" | "stream";

/** The spans the RED charts describe: FROM and WHERE sliced from the typed text, never rebuilt. */
export interface SpanSet {
  kind: "set";
  subject: SpanSetSubject;
  /** The WITH clause the RED query keeps in front, as typed. */
  with: string;
  from: string;
  where: string;
  dropped: RedDroppedClause[];
  /** The RED query keeps a subquery or CTE, so it must stay one partition. */
  keepsSubquery: boolean;
  cte?: string;
  branches?: number;
}

/** No span set: the text does not parse, reads a stream that is not traces, or has a shape the ladder cannot read. */
export interface NoSpanSet {
  kind: "none";
  reason: "unreadable" | "notTraces" | "shape";
  stream?: string;
}

export type SpanSetResult = SpanSet | NoSpanSet;

interface SpanSetContext {
  isTracesStream: (name: string) => boolean;
  /** CTEs in scope by lower-cased name. */
  ctes: Map<string, CteEntry>;
}

interface CteEntry {
  body: string;
  /** CTEs the body may read: only those defined before it, so a body never resolves to itself. */
  scope: Map<string, CteEntry>;
}

interface Token {
  kind: "word" | "quoted" | "string" | "number" | "punct";
  text: string;
  start: number;
  end: number;
  depth: number;
}

const DEFAULT_PARSED_RESULT: ParsedSQLResult = {
  columns: [],
  from: [],
  orderby: null,
  limit: null,
  groupby: null,
  where: null,
};

// Clause keywords that end a top-level WHERE.
const WHERE_END_WORDS = new Set([
  "group",
  "having",
  "order",
  "limit",
  "offset",
  "fetch",
  "union",
  "intersect",
  "except",
  "window",
  "qualify",
]);

// DataFusion aggregates the parser types as plain functions rather than aggr_func.
const AGGREGATE_FUNCTIONS = new Set([
  "count",
  "sum",
  "min",
  "max",
  "avg",
  "mean",
  "median",
  "approx_distinct",
  "approx_median",
  "approx_percentile_cont",
  "approx_percentile_cont_with_weight",
  "approx_topk",
  "approx_topk_distinct",
  "array_agg",
  "string_agg",
  "stddev",
  "stddev_pop",
  "stddev_samp",
  "var",
  "var_pop",
  "var_samp",
  "variance",
  "corr",
  "covar",
  "covar_pop",
  "covar_samp",
  "first_value",
  "last_value",
  "bit_and",
  "bit_or",
  "bit_xor",
  "bool_and",
  "bool_or",
]);

const STRAY_BEFORE_WHERE = new Set(["and", "or", "not"]);

const DROPPED_ORDER: RedDroppedClause[] = [
  "groupBy",
  "having",
  "distinct",
  "orderBy",
  "limit",
  "offset",
  "window",
  "qualify",
  "outerWhere",
  "bothSidesWhere",
  "rightWhere",
  "join",
];

const JOIN_WORDS = new Set(["inner", "left", "right", "full", "outer", "cross", "natural", "join"]);

// Words that can follow a FROM target without being its alias.
const NOT_ALIAS_WORDS = new Set([
  ...JOIN_WORDS,
  ...WHERE_END_WORDS,
  "where",
  "on",
  "using",
  "as",
  "lateral",
  "tablesample",
]);

const SET_OPERATORS = new Set(["union", "intersect", "except"]);

const NUMBER_LITERAL = /^-?\d+(\.\d+)?$/;

// Results, the count and the RED strip read the same run's text, so they share its parse.
let lastParse: { text: string; parser: any; ast: ParsedSQLResult & Record<string, any> } | null =
  null;

/** The column match_all is rewritten to search when the stream has no full-text fields. */
export const MATCH_ALL_FALLBACK_FIELD = "operation_name";

const FIELD_UNITS: Record<string, string> = { duration: "µs", start_time: "ns", end_time: "ns" };

// A plain column may carry a duration up from a subquery or CTE, so only computed items read none of these.
const TIME_SOURCE_COLUMNS = new Set(["duration", "start_time", "end_time"]);
const TIME_BUCKET_FUNCTIONS = new Set(["histogram", "date_trunc", "date_bin"]);

// Exact-ns copies the client adds and the server's _timestamp; shown only when the query names them.
const SHADOW_RESULT_KEYS = new Set(["_start_time_ns", "_end_time_ns", "_timestamp"]);

const WORD_START = /[A-Za-z_]/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const DIGIT = /[0-9]/;

/** Parses with the shared parser; anything it cannot read comes back as the empty default. Callers must not mutate the result. */
export function parseTracesSql(sql: string, parser: any): ParsedSQLResult & Record<string, any> {
  const text = stripCommentLines(sql ?? "");
  if (lastParse && lastParse.text === text && lastParse.parser === parser) return lastParse.ast;
  const ast = astOf(text, parser);
  lastParse = { text, parser, ast };
  return ast;
}

/** Reads the parts of typed SQL the Traces page needs; the WHERE is sliced from the text, never rebuilt. */
export function analyzeTracesSql(sql: string, parser: any): TracesSqlInfo {
  const text = unwrapStatement(sql ?? "");
  const tokens = tokenize(text);
  const top = tokens.filter((tok) => tok.depth === 0);
  const first = top[0];
  const firstWord = first?.kind === "word" ? first.text.toLowerCase() : "";
  const explain = firstWord === "explain";
  const isStatement = firstWord === "select" || firstWord === "with" || explain;

  const selectIdx = top.findIndex((tok) => isKeyword(tok, "select"));
  const fromIdx =
    selectIdx < 0 ? -1 : top.findIndex((tok, i) => i > selectIdx && isKeyword(tok, "from"));
  const afterFrom = (i: number) => fromIdx >= 0 && i > fromIdx;
  const hasTop = (word: string) => top.some((tok, i) => afterFrom(i) && isKeyword(tok, word));

  const distinct = selectIdx >= 0 && isKeyword(top[selectIdx + 1], "distinct");
  const selectList = selectIdx >= 0 && fromIdx >= 0 ? top.slice(selectIdx + 1, fromIdx) : [];
  const selectAll =
    selectList.length === 1 && selectList[0].kind === "punct" && selectList[0].text === "*";

  // The FROM target is the token right after FROM, at any depth, so "(" means a subquery.
  const fromTok = fromIdx >= 0 ? top[fromIdx] : undefined;
  const target = fromTok ? tokens.find((tok) => tok.start >= fromTok.end) : undefined;
  const fromSubquery = target?.kind === "punct" && target.text === "(";
  const stream =
    target?.kind === "word"
      ? target.text
      : target?.kind === "quoted"
        ? target.text.slice(1, -1).replaceAll('""', '"')
        : null;
  const fromCte =
    stream !== null &&
    cteHeads(top, selectIdx).some((head) => head.name.toLowerCase() === stream.toLowerCase());

  const groupBy = top.some(
    (tok, i) => afterFrom(i) && isKeyword(tok, "group") && isKeyword(top[i + 1], "by"),
  );
  const having = hasTop("having");
  const union = top.some(
    (tok) => isKeyword(tok, "union") || isKeyword(tok, "intersect") || isKeyword(tok, "except"),
  );
  const limitIdx = top.findIndex((tok, i) => afterFrom(i) && isKeyword(tok, "limit"));
  const limitTok = limitIdx >= 0 ? top[limitIdx + 1] : undefined;
  const limit = limitTok?.kind === "number" ? Number(limitTok.text) : null;

  const where = sliceWhere(text, top, fromIdx);
  const parsed = parseTracesSql(text, parser);
  const columns: any[] = Array.isArray(parsed.columns) ? parsed.columns : [];
  const aggregate =
    columns.length > 0
      ? columns.some((col) => hasAggregate(col?.expr))
      : selectListHasAggregate(tokens, selectIdx >= 0 ? top[selectIdx] : undefined, fromTok);

  const selectNames = selectNamesOf(columns);

  const join = fromIdx >= 0 && fromRegion(top, fromIdx).some(isJoinToken);
  const withClause =
    firstWord === "with" && selectIdx > 0 ? text.slice(0, top[selectIdx].start).trim() : "";
  return {
    isStatement,
    where,
    stream: fromSubquery ? null : stream,
    fromClause: sliceFrom(text, top, fromIdx),
    selectAll,
    groupBy: groupBy || having,
    aggregate,
    join,
    with: firstWord === "with",
    union,
    distinct,
    hasLimit: limitIdx >= 0 || hasTop("fetch"),
    limit,
    hasOffset: hasTop("offset"),
    qualify: hasTop("qualify"),
    withClause,
    fromSubquery,
    fromCte,
    explain,
    selectNames,
    // Over a subquery or CTE the outer columns are derived, so whether they hold a time is unknown.
    notDurationNames:
      fromSubquery || fromCte
        ? []
        : selectNamesOf(
            columns.filter(
              (col) =>
                col?.expr?.type !== "column_ref" && !readsAnyColumn(col?.expr, TIME_SOURCE_COLUMNS),
            ),
          ),
    timeBucketNames:
      fromSubquery || fromCte
        ? []
        : selectNamesOf(
            columns.filter(
              (col) =>
                col?.expr?.type === "function" && TIME_BUCKET_FUNCTIONS.has(functionName(col.expr)),
            ),
          ),
    selectExplicit: !selectAll && columns.length > 0 && selectNames.length === columns.length,
  };
}

/** True when every result row is one span, so the WHERE count and paging describe the rows. */
export function isRowQuery(info: TracesSqlInfo): boolean {
  return (
    info.isStatement &&
    !info.explain &&
    !info.with &&
    !info.union &&
    !info.join &&
    !info.groupBy &&
    !info.aggregate &&
    !info.distinct &&
    !info.hasLimit &&
    !info.hasOffset &&
    !info.qualify &&
    !info.fromSubquery &&
    info.stream !== null
  );
}

/** True when result rows are groups, which the server can still change until the stream ends. */
export function mergesAcrossPartitions(info: TracesSqlInfo): boolean {
  return info.groupBy || info.aggregate || info.distinct;
}

/** The span set the RED charts describe for typed SQL: the first rule of the ladder that fits. */
export function deriveSpanSet(
  sql: string,
  parser: any,
  options: { isTracesStream?: (name: string) => boolean } = {},
): SpanSetResult {
  const text = statementText(unwrapStatement(sql ?? ""));
  const first = tokenize(text)[0];
  if (!isKeyword(first, "select") && !isKeyword(first, "with")) return noSpanSet("unreadable");
  if (parseTracesSql(withoutQualify(text), parser).type !== "select") {
    return noSpanSet("unreadable");
  }
  return spanSetOf(text, {
    isTracesStream: options.isTracesStream ?? (() => true),
    ctes: new Map(),
  });
}

/** The stream typed SQL reads its spans from, through a CTE or FROM subquery; null when the text does not say. */
export function sqlSpanStream(sql: string, parser: any): string | null {
  const set = deriveSpanSet(sql, parser);
  if (set.kind !== "set") return null;
  const [first, dot, qualified] = tokenize(set.from);
  // In "traces"."name" the first part is the stream type.
  if (dot?.kind === "punct" && dot.text === ".") return nameOf(qualified);
  const name = nameOf(first);
  if (!set.with || !name) return name;
  const tokens = tokenize(set.with);
  const top = tokens.filter((tok) => tok.depth === 0);
  const head = cteHeads(top, top.length).find((h) => h.name.toLowerCase() === name.toLowerCase());
  if (!head) return name;
  const close = matchingClose(tokens, head.open);
  return close ? sqlSpanStream(set.with.slice(head.open.end, close.start), parser) : null;
}

/** histogram() with a subquery or CTE is split by time partition on the stream path and can lose spans. */
export function histogramLosesSpans(sql: string): boolean {
  const tokens = tokenize(sql ?? "");
  const histogram = tokens.some(
    (tok, i) => isKeyword(tok, "histogram") && tokens[i + 1]?.text === "(",
  );
  const cte = isKeyword(tokens[0], "with");
  const subquery = tokens.some((tok) => tok.depth > 0 && isKeyword(tok, "select"));
  return histogram && (cte || subquery);
}

/** The request window for typed SQL: grouped or limited rows come in one request, row queries page. */
export function sqlPaging(
  info: TracesSqlInfo,
  rowsPerPage: number,
  currentPage: number,
): { from: number; size: number; paged: boolean } {
  if (info.limit !== null) return { from: 0, size: info.limit, paged: false };
  if (!isRowQuery(info)) return { from: 0, size: -1, paged: false };
  return { from: currentPage * rowsPerPage, size: rowsPerPage, paged: true };
}

/** Pages to offer with no total: one more while the 1-based page came back full. */
export function openEndedPageCount(page: number, hitsOnPage: number, rowsPerPage: number): number {
  const current = Math.max(1, page);
  return rowsPerPage > 0 && hitsOnPage >= rowsPerPage ? current + 1 : current;
}

/** The statement SQL mode starts from: the filter as the WHERE, newest spans first. */
export function buildTracesSql(stream: string, filter: string): string {
  const where = filter.trim() ? ` WHERE ${filter.trim()}` : "";
  return `SELECT * FROM "${stream.replaceAll('"', '""')}"${where} ORDER BY start_time DESC`;
}

/** "Add trace_id" only makes sense where trace_id can sit next to the other columns. */
export function canAddTraceId(info: TracesSqlInfo): boolean {
  return (
    info.isStatement &&
    !info.explain &&
    !info.groupBy &&
    !info.aggregate &&
    !info.union &&
    !info.distinct &&
    !info.join &&
    !info.fromCte &&
    info.stream !== null
  );
}

/** Puts trace_id first in the top-level select list, or returns null for text that is not a SELECT. */
export function insertTraceIdColumn(sql: string): string | null {
  const tokens = tokenize(sql);
  // Brackets around the whole statement put its SELECT one level deeper per pair.
  const depth =
    unwrapStatement(sql) === sql ? 0 : (tokens.find((tok) => tok.kind === "word")?.depth ?? 0);
  const top = tokens.filter((tok) => tok.depth === depth);
  const selectIdx = top.findIndex(
    (tok) => tok.kind === "word" && tok.text.toLowerCase() === "select",
  );
  if (selectIdx < 0) return null;
  const next = top[selectIdx + 1];
  const anchor =
    next?.kind === "word" && ["distinct", "all"].includes(next.text.toLowerCase())
      ? next
      : top[selectIdx];
  return `${sql.slice(0, anchor.end)} trace_id,${sql.slice(anchor.end)}`;
}

/** Result shape: only whole-span rows (`SELECT *`) use the span table; other rows with trace_id open a trace. */
export function resultShape(keys: string[], selectAll: boolean): TracesSqlShape {
  if (selectAll && keys.includes("trace_id") && keys.includes("span_id")) return "spans";
  if (keys.includes("trace_id")) return "traces";
  return "rows";
}

/** Every returned column once, in select-list order and then in order of first appearance. */
export function resultKeys(
  hits: Record<string, unknown>[],
  selectNames: string[],
  explicit = false,
): string[] {
  const seen = new Set<string>();
  for (const hit of hits) for (const key of Object.keys(hit ?? {})) seen.add(key);
  // The server omits a null value's key and adds keys like _timestamp, so hits alone misreport the columns.
  if (explicit) {
    const keyOf = (name: string) =>
      seen.has(name)
        ? name
        : ([...seen].find((key) => key.toLowerCase() === name.toLowerCase()) ?? name);
    return [...new Set(selectNames.map(keyOf))];
  }
  const ordered = selectNames.filter((name) => seen.has(name));
  const named = new Set(ordered);
  return [
    ...ordered,
    ...[...seen].filter((key) => !named.has(key) && !SHADOW_RESULT_KEYS.has(key)),
  ];
}

/** Fields with their stored time unit in `type`, which autocomplete shows as the detail. */
export function withFieldUnits<T extends { name: string; dataType?: string }>(
  fields: T[],
): (T & { type?: string })[] {
  return fields.map((field) => {
    const unit = FIELD_UNITS[field.name];
    if (!unit) return field;
    return { ...field, type: field.dataType ? `${field.dataType} · ${unit}` : unit };
  });
}

/** Renames a column wherever it is an identifier; strings and comments keep their text. */
export function replaceSqlIdentifier(sql: string, from: string, to: string): string {
  const bare = from.toLowerCase();
  const hits = tokenize(sql).filter(
    (tok) =>
      (tok.kind === "word" && tok.text.toLowerCase() === bare) ||
      (tok.kind === "quoted" && tok.text === `"${from}"`),
  );
  return hits.reduceRight(
    (out, tok) =>
      out.slice(0, tok.start) + (tok.kind === "quoted" ? `"${to}"` : to) + out.slice(tok.end),
    sql,
  );
}

/** Adds a condition to the top-level WHERE by slicing the text; null when there is no single statement WHERE to add to. */
export function insertWhereCondition(sql: string, condition: string): string | null {
  const text = sql ?? "";
  const clause = topLevelWhere(text);
  if (!clause) return null;
  const { whereTok, body } = clause;
  const first = body[0];
  const last = body[body.length - 1];
  if (!whereTok) return `${text.slice(0, last.end)} WHERE ${condition}${text.slice(last.end)}`;
  // A top-level OR binds looser than AND, so the typed condition is wrapped to stay whole.
  const hasOr = body.some((tok) => tok.depth === 0 && isKeyword(tok, "or"));
  const typed = text.slice(first.start, last.end);
  const kept = hasOr ? `(${typed})` : typed;
  return `${text.slice(0, first.start)}${kept} AND ${condition}${text.slice(last.end)}`;
}

/** FROM and WHERE for a field-values request: the server rebuilds FROM as the bare stream, so the alias qualifier goes. */
export function fieldValuesSource(info: TracesSqlInfo): { from: string; where: string } {
  if (info.stream === null) return { from: info.fromClause, where: info.where };
  const from = `"${info.stream.replaceAll('"', '""')}"`;
  const alias = fromAlias(info.fromClause);
  if (!alias) return { from, where: info.where };
  const tokens = tokenize(info.where);
  const qualifiers = tokens.filter(
    (tok, i) =>
      nameOf(tok)?.toLowerCase() === alias &&
      isPunct(tokens[i + 1], ".") &&
      tokens[i + 1].start === tok.end &&
      !isPunct(tokens[i - 1], "."),
  );
  const where = qualifiers.reduceRight(
    (out, tok) => out.slice(0, tok.start) + out.slice(tok.end + 1),
    info.where,
  );
  return { from, where };
}

/** The condition a sidebar tick writes for one field: = or IN for values, IS NULL (and '' unless the type rules out empty text) for the blank row, IS NULL alone for a null cell. An excluded value keeps rows without the field. */
export function fieldValuesCondition(
  ref: string,
  values: string[],
  exclude: boolean,
  fieldType?: string,
): string {
  const numeric = isNumericType(fieldType);
  const literal = (v: string) =>
    numeric && NUMBER_LITERAL.test(v) ? v : `'${v.replaceAll("'", "''")}'`;
  // A cell's key is its exact value; '' on a field that holds no empty text is a null cell.
  const exact = collapseBlankRow(values)
    .filter((v) => !isNullValue(v))
    .map(cellKeyValue)
    .map((v) => (v === "" && !mayHoldEmptyString(fieldType) ? null : v));
  const listed = exact.filter((v): v is string => v !== null).map(literal);
  const list =
    listed.length === 1
      ? `${ref} ${exclude ? "!=" : "="} ${listed[0]}`
      : listed.length > 1
        ? `${ref} ${exclude ? "NOT IN" : "IN"} (${listed.join(",")})`
        : "";
  const blank = values.some(isNullValue)
    ? [
        `${ref} IS ${exclude ? "NOT " : ""}NULL`,
        ...(mayHoldEmptyString(fieldType) ? [`${ref} ${exclude ? "!=" : "="} ''`] : []),
      ]
    : exact.includes(null)
      ? [`${ref} IS ${exclude ? "NOT " : ""}NULL`]
      : [];
  // `!=` and NOT IN drop a row without the field, which only an excluded blank means.
  if (exclude && list && !blank.length) return `(${list} OR ${ref} IS NULL)`;
  const parts = [list, ...blank].filter(Boolean);
  return parts.length > 1 ? `(${parts.join(exclude ? " AND " : " OR ")})` : (parts[0] ?? "");
}

/** True when `own` is a whole top-level AND part of the WHERE, with exactly that text. */
export function hasOwnCondition(sql: string, own: string): boolean {
  return ownConditionAt(sql ?? "", own) !== null;
}

/** Swaps the page's own condition for `next`, or removes it with its AND when `next` is empty; null when it is not there. */
export function replaceOwnCondition(sql: string, own: string, next: string): string | null {
  const text = sql ?? "";
  const found = ownConditionAt(text, own);
  if (!found) return null;
  const { whereTok, parts, at } = found;
  const part = parts[at].tokens;
  const start = part[0].start;
  const end = part[part.length - 1].end;
  if (next) return `${text.slice(0, start)}${next}${text.slice(end)}`;
  if (parts.length === 1) return `${text.slice(0, whereTok.start).trimEnd()}${text.slice(end)}`;
  // Only the condition and one AND go, so the typed text around them stays as it was.
  if (at === 0) return `${text.slice(0, start)}${text.slice(parts[1].tokens[0].start)}`;
  const before = parts[at - 1].tokens;
  return `${text.slice(0, before[before.length - 1].end)}${text.slice(end)}`;
}

/** True when the WHERE names the field anywhere outside the page's own condition. */
export function fieldHasOtherCondition(
  sql: string,
  field: string,
  own: string,
  ref?: string,
): boolean {
  const clause = topLevelWhere(sql ?? "");
  if (!clause?.whereTok) return false;
  const text = sql ?? "";
  const others = splitTopAnd(clause.body).filter(
    (part) => text.slice(part.tokens[0].start, part.tokens[part.tokens.length - 1].end) !== own,
  );
  const name = field.toLowerCase();
  const refSpelling = ref ? spelling(ref) : "";
  return others.some(
    (part) =>
      part.tokens.some(
        (tok) =>
          (tok.kind === "word" && tok.text.toLowerCase() === name) ||
          (tok.kind === "quoted" && tok.text === `"${field}"`),
      ) ||
      (!!refSpelling && spellingOf(part.tokens).includes(refSpelling)),
  );
}

export function exactTraceId(filter: string, parser: unknown): string | null {
  if (!filter || lexicalParenDepth(filter) > SQL_PARSE_MAX_DEPTH || hasMultipleStatements(filter))
    return null;
  const { where } = parseTracesSql(`SELECT * FROM "t" WHERE (${stripSqlComments(filter)})`, parser);
  if (where?.type !== "binary_expr" || where.operator !== "=") return null;
  const { left, right } = where;
  if (
    left?.type !== "column_ref" ||
    left.table ||
    left.array_index?.length ||
    left.column?.expr?.value !== "trace_id"
  )
    return null;
  if (right?.type !== "single_quote_string" || typeof right.value !== "string") return null;
  const id = right.value.replaceAll("''", "'");
  // The lookup API splits commas and trims IDs, so those literals would search for different keys.
  return id && id === id.trim() && !id.includes(",") ? id : null;
}

/** A filter holding a subquery, found with the parser so a SELECT inside a string never counts. */
export function filterHasSubquery(filter: string, parser: any): boolean {
  if (!filter.trim()) return false;
  return containsSubquery(parseTracesSql(`SELECT * FROM "t" WHERE ${filter}`, parser).where);
}

/** True when the top-level GROUP BY is trace_id alone, so each result row is one trace. */
export function groupsByTraceIdOnly(sql: string): boolean {
  const top = tokenize(sql ?? "").filter((tok) => tok.depth === 0);
  const at = top.findIndex((tok, i) => isKeyword(tok, "group") && isKeyword(top[i + 1], "by"));
  if (at < 0) return false;
  const keys: Token[] = [];
  for (const tok of top.slice(at + 2)) {
    if (isPunct(tok, ";") || (tok.kind === "word" && WHERE_END_WORDS.has(tok.text.toLowerCase())))
      break;
    keys.push(tok);
  }
  return keys.length === 1 && nameOf(keys[0]) === "trace_id";
}

/** Names fields stored in the _all column by their json_get expression; strings and other names keep their text. */
export function withAllFieldRefs(condition: string, refs: Map<string, string>): string {
  if (refs.size === 0) return condition;
  const hits = tokenize(condition).filter(
    (tok) => (tok.kind === "word" || tok.kind === "quoted") && refs.has(nameOf(tok) ?? ""),
  );
  return hits.reduceRight(
    (out, tok) => out.slice(0, tok.start) + refs.get(nameOf(tok) ?? "") + out.slice(tok.end),
    condition,
  );
}

/** Every match_all('x') rewritten as str_match(field, 'x'); null when there is none. */
export function matchAllToStrMatch(
  sql: string,
  field: string,
): { sql: string; call: string } | null {
  const tokens = tokenize(sql);
  const calls: { start: number; end: number; call: string }[] = [];
  tokens.forEach((tok, i) => {
    const [open, literal, close] = tokens.slice(i + 1, i + 4);
    if (
      tok.kind === "word" &&
      tok.text.toLowerCase() === "match_all" &&
      open?.text === "(" &&
      literal?.kind === "string" &&
      close?.text === ")"
    ) {
      calls.push({
        start: tok.start,
        end: close.end,
        call: `str_match(${field}, ${literal.text})`,
      });
    }
  });
  if (calls.length === 0) return null;
  const rewritten = calls.reduceRight(
    (out, c) => out.slice(0, c.start) + c.call + out.slice(c.end),
    sql,
  );
  return { sql: rewritten, call: calls[0].call };
}

/** AND/OR/NOT between the FROM target and WHERE, which the server drops instead of rejecting. */
export function strayKeywordBeforeWhere(
  sql: string,
): { start: number; end: number; word: string } | null {
  const top = tokenize(sql).filter((tok) => tok.depth === 0);
  const fromIdx = top.findIndex((tok) => isKeyword(tok, "from"));
  const whereIdx = top.findIndex((tok, i) => i > fromIdx && isKeyword(tok, "where"));
  if (fromIdx < 0 || whereIdx < 0) return null;
  const between = top.slice(fromIdx + 2, whereIdx);
  if (between.some((tok) => isKeyword(tok, "join") || isKeyword(tok, "on"))) return null;
  const stray = between.find(
    (tok) => tok.kind === "word" && STRAY_BEFORE_WHERE.has(tok.text.toLowerCase()),
  );
  return stray ? { start: stray.start, end: stray.end, word: stray.text } : null;
}

/** FROM followed directly by WHERE, so the stream name is missing. */
export function missingStreamAfterFrom(sql: string): boolean {
  const tokens = tokenize(sql);
  return tokens.some((tok, i) => isKeyword(tok, "from") && isKeyword(tokens[i + 1], "where"));
}

/** More than one statement; a trailing semicolon alone still leaves one. */
export function hasMultipleStatements(sql: string): boolean {
  const tokens = tokenize(sql ?? "");
  const end = tokens.findIndex((tok) => tok.depth === 0 && isPunct(tok, ";"));
  return end >= 0 && tokens.slice(end + 1).some((tok) => !isPunct(tok, ";"));
}

// The alias of a single FROM target, lower-cased: `t a`, `t AS a` or `t "a"`.
function fromAlias(fromClause: string): string | null {
  const tokens = tokenize(fromClause);
  const rest = isKeyword(tokens[1], "as") ? tokens.slice(2) : tokens.slice(1);
  if (rest.length !== 1 || nameOf(tokens[0]) === null) return null;
  const [alias] = rest;
  if (alias.kind === "word" && NOT_ALIAS_WORDS.has(alias.text.toLowerCase())) return null;
  return nameOf(alias)?.toLowerCase() ?? null;
}

// Top-level tokens of the FROM clause, up to WHERE or the next clause.
function fromRegion(top: Token[], fromIdx: number): Token[] {
  const end = top.findIndex(
    (tok, i) =>
      i > fromIdx &&
      (isKeyword(tok, "where") ||
        isPunct(tok, ";") ||
        (tok.kind === "word" && WHERE_END_WORDS.has(tok.text.toLowerCase()))),
  );
  return top.slice(fromIdx + 1, end < 0 ? top.length : end);
}

function isJoinToken(tok: Token): boolean {
  return isKeyword(tok, "join") || isPunct(tok, ",");
}

// An outer condition on a join, a CTE read or a subquery that narrows its columns may name a column that FROM lacks.
function fromHidesColumns(
  tokens: Token[],
  top: Token[],
  selectIdx: number,
  fromIdx: number,
): boolean {
  if (fromRegion(top, fromIdx).some(isJoinToken)) return true;
  const target = tokens.find((tok) => tok.start >= top[fromIdx].end);
  if (isPunct(target, "(")) {
    const close = matchingClose(tokens, target!);
    const inner = tokens.filter(
      (tok) =>
        tok.depth === target!.depth + 1 &&
        tok.start > target!.start &&
        (!close || tok.end <= close.start),
    );
    return !(
      isKeyword(inner[0], "select") &&
      isPunct(inner[1], "*") &&
      isKeyword(inner[2], "from")
    );
  }
  const name = nameOf(target)?.toLowerCase();
  return !!name && cteHeads(top, selectIdx).some((head) => head.name.toLowerCase() === name);
}

// Each CTE's name and the paren that opens its body, in order.
function cteHeads(top: Token[], mainIdx: number): { name: string; open: Token }[] {
  if (!isKeyword(top[0], "with")) return [];
  const heads: { name: string; open: Token }[] = [];
  top.slice(0, mainIdx).forEach((tok, i) => {
    const open = top[i + 1];
    if (!isKeyword(tok, "as") || !isPunct(open, "(")) return;
    // A column list sits between the name and AS: name (a, b) AS (...).
    const name = nameOf(isPunct(top[i - 1], ")") ? top[i - 3] : top[i - 1]);
    if (name) heads.push({ name, open });
  });
  return heads;
}

function sliceFrom(text: string, top: Token[], fromIdx: number): string {
  if (fromIdx < 0) return "";
  const end = top.find(
    (tok, i) =>
      i > fromIdx &&
      ((tok.kind === "word" &&
        (tok.text.toLowerCase() === "where" || WHERE_END_WORDS.has(tok.text.toLowerCase()))) ||
        (tok.kind === "punct" && tok.text === ";")),
  );
  return stripSqlComments(text.slice(top[fromIdx].end, end ? end.start : text.length)).trim();
}

function sliceWhere(text: string, top: Token[], fromIdx: number): string {
  if (fromIdx < 0) return "";
  const whereIdx = top.findIndex(
    (tok, i) => i > fromIdx && tok.kind === "word" && tok.text.toLowerCase() === "where",
  );
  if (whereIdx < 0) return "";
  const end = top.find(
    (tok, i) =>
      i > whereIdx &&
      ((tok.kind === "word" && WHERE_END_WORDS.has(tok.text.toLowerCase())) ||
        (tok.kind === "punct" && tok.text === ";")),
  );
  return stripSqlComments(text.slice(top[whereIdx].end, end ? end.start : text.length)).trim();
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const masked = maskedSpanEnd(text, i);
    if (masked !== null) {
      if (ch === "'" || ch === '"') {
        const kind = ch === "'" ? "string" : "quoted";
        tokens.push({ kind, text: text.slice(i, masked), start: i, end: masked, depth });
      }
      i = masked;
      continue;
    }
    if (WORD_START.test(ch)) {
      let j = i + 1;
      while (j < text.length && WORD_CHAR.test(text[j])) j++;
      tokens.push({ kind: "word", text: text.slice(i, j), start: i, end: j, depth });
      i = j;
      continue;
    }
    if (DIGIT.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9.]/.test(text[j])) j++;
      tokens.push({ kind: "number", text: text.slice(i, j), start: i, end: j, depth });
      i = j;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === ")") depth = Math.max(0, depth - 1);
    tokens.push({ kind: "punct", text: ch, start: i, end: i + 1, depth });
    if (ch === "(") depth++;
    i++;
  }
  return tokens;
}

// The top-level WHERE keyword (null when there is none) and the tokens of its condition, or of the FROM target without one.
function topLevelWhere(text: string): { whereTok: Token | null; body: Token[] } | null {
  const tokens = tokenize(text);
  const top = tokens.filter((tok) => tok.depth === 0);
  if (top.some((tok) => tok.kind === "word" && SET_OPERATORS.has(tok.text.toLowerCase()))) {
    return null;
  }
  const selectIdx = top.findIndex((tok) => isKeyword(tok, "select"));
  const fromIdx =
    selectIdx < 0 ? -1 : top.findIndex((tok, i) => i > selectIdx && isKeyword(tok, "from"));
  if (fromIdx < 0 || fromHidesColumns(tokens, top, selectIdx, fromIdx)) return null;
  const whereIdx = top.findIndex((tok, i) => i > fromIdx && isKeyword(tok, "where"));
  const start = whereIdx >= 0 ? whereIdx : fromIdx;
  const endTok = top.find(
    (tok, i) =>
      i > start &&
      ((tok.kind === "word" && WHERE_END_WORDS.has(tok.text.toLowerCase())) || isPunct(tok, ";")),
  );
  const clauseEnd = endTok ? endTok.start : text.length;
  const body = tokens.filter((tok) => tok.start >= top[start].end && tok.end <= clauseEnd);
  if (body.length === 0) return null;
  return { whereTok: whereIdx >= 0 ? top[whereIdx] : null, body };
}

// The AND of BETWEEN x AND y joins its bounds, not two conditions.
function splitTopAnd(body: Token[]): { and: Token | null; tokens: Token[] }[] {
  const parts: { and: Token | null; tokens: Token[] }[] = [{ and: null, tokens: [] }];
  let between = false;
  for (const tok of body) {
    if (tok.depth === 0 && isKeyword(tok, "between")) between = true;
    if (tok.depth === 0 && isKeyword(tok, "and")) {
      if (!between) {
        parts.push({ and: tok, tokens: [] });
        continue;
      }
      between = false;
    }
    parts[parts.length - 1].tokens.push(tok);
  }
  return parts.filter((part) => part.tokens.length > 0);
}

// SQL words are case-insensitive, so a typed JSON_GET_STR matches json_get_str.
function spellingOf(tokens: Token[]): string {
  return tokens.map((tok) => (tok.kind === "word" ? tok.text.toLowerCase() : tok.text)).join(" ");
}

function spelling(text: string): string {
  return spellingOf(tokenize(text));
}

// The WHERE split into top-level AND parts, with the part whose text is exactly `own`; a top-level OR makes no part separable.
function ownConditionAt(
  text: string,
  own: string,
): { whereTok: Token; parts: { and: Token | null; tokens: Token[] }[]; at: number } | null {
  const clause = topLevelWhere(text);
  if (!own || !clause?.whereTok) return null;
  if (clause.body.some((tok) => tok.depth === 0 && isKeyword(tok, "or"))) return null;
  const parts = splitTopAnd(clause.body);
  const at = parts.findIndex(
    (part) => text.slice(part.tokens[0].start, part.tokens[part.tokens.length - 1].end) === own,
  );
  return at < 0 ? null : { whereTok: clause.whereTok, parts, at };
}

/** True when the AST node holds a subquery anywhere below it. */
export function containsSubquery(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(containsSubquery);
  if (node.ast || node.type === "select") return true;
  return Object.values(node).some(containsSubquery);
}

// Subqueries ("ast") are their own statements, so their aggregates are not this query's.
function hasAggregate(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(hasAggregate);
  if (node.type === "aggr_func") return true;
  if (node.type === "function" && AGGREGATE_FUNCTIONS.has(functionName(node))) return true;
  return Object.entries(node).some(([key, value]) => key !== "ast" && hasAggregate(value));
}

function functionName(node: any): string {
  const name = node?.name;
  if (typeof name === "string") return name.toLowerCase();
  const part = Array.isArray(name?.name) ? name.name[0]?.value : undefined;
  return typeof part === "string" ? part.toLowerCase() : "";
}

function selectListHasAggregate(
  tokens: Token[],
  selectTok: Token | undefined,
  fromTok: Token | undefined,
): boolean {
  if (!selectTok || !fromTok) return false;
  const list = tokens.filter((tok) => tok.start >= selectTok.end && tok.end <= fromTok.start);
  return list.some(
    (tok, i) =>
      tok.kind === "word" &&
      AGGREGATE_FUNCTIONS.has(tok.text.toLowerCase()) &&
      list[i + 1]?.kind === "punct" &&
      list[i + 1]?.text === "(",
  );
}

function selectNamesOf(columns: any[]): string[] {
  const names: string[] = [];
  for (const col of columns) {
    const alias = typeof col?.as === "string" ? col.as : null;
    const ref = col?.expr?.type === "column_ref" ? col.expr.column : null;
    const refName = typeof ref === "string" ? ref : ref?.expr?.value;
    const name = alias ?? (typeof refName === "string" ? refName : null);
    if (name && name !== "*") names.push(name);
  }
  return names;
}

function readsAnyColumn(node: any, columns: Set<string>): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((item) => readsAnyColumn(item, columns));
  if (node.type === "column_ref") {
    const ref = typeof node.column === "string" ? node.column : node.column?.expr?.value;
    if (typeof ref === "string" && columns.has(ref.toLowerCase())) return true;
  }
  return Object.values(node).some((value) => readsAnyColumn(value, columns));
}

function astOf(text: string, parser: any): ParsedSQLResult & Record<string, any> {
  try {
    if (!parser || maxParenDepth(text) > SQL_PARSE_MAX_DEPTH) return { ...DEFAULT_PARSED_RESULT };
    const parsed = parser.astify(text);
    const ast = Array.isArray(parsed) ? parsed[0] : parsed;
    return ast || { ...DEFAULT_PARSED_RESULT };
  } catch {
    return { ...DEFAULT_PARSED_RESULT };
  }
}

function isKeyword(tok: Token | undefined, word: string): boolean {
  return tok?.kind === "word" && tok.text.toLowerCase() === word;
}

function isPunct(tok: Token | undefined, text: string): boolean {
  return tok?.kind === "punct" && tok.text === text;
}

function nameOf(tok: Token | undefined): string | null {
  if (tok?.kind === "word") return tok.text;
  if (tok?.kind === "quoted") return tok.text.slice(1, -1).replaceAll('""', '"');
  return null;
}

function sliceText(text: string, start: number, end: number): string {
  return stripSqlComments(text.slice(start, end)).trim();
}

function noSpanSet(reason: NoSpanSet["reason"], stream?: string): NoSpanSet {
  return stream === undefined ? { kind: "none", reason } : { kind: "none", reason, stream };
}

function mergeDropped(...lists: RedDroppedClause[][]): RedDroppedClause[] {
  const all = new Set(lists.flat());
  return DROPPED_ORDER.filter((clause) => all.has(clause));
}

function joinWhere(a: string, b: string): string {
  return a && b ? `(${a}) AND (${b})` : a || b;
}

function hasSubquery(where: string): boolean {
  return tokenize(where).some((tok) => isKeyword(tok, "select"));
}

function matchingClose(tokens: Token[], open: Token): Token | undefined {
  return tokens.find(
    (tok) => tok.start > open.start && isPunct(tok, ")") && tok.depth === open.depth,
  );
}

// EXPLAIN shows a plan, but its charts describe the statement it explains.
function statementText(text: string): string {
  const top = tokenize(text).filter((tok) => tok.depth === 0);
  if (!isKeyword(top[0], "explain")) return text;
  const start = top.find((tok) => isKeyword(tok, "select") || isKeyword(tok, "with"));
  return start ? text.slice(start.start) : "";
}

// The parser cannot read QUALIFY, which the charts drop anyway.
function withoutQualify(text: string): string {
  const top = tokenize(text).filter((tok) => tok.depth === 0);
  const at = top.findIndex((tok) => isKeyword(tok, "qualify"));
  if (at < 0) return text;
  const end = top.find(
    (tok, i) =>
      i > at &&
      (isPunct(tok, ";") ||
        ["order", "limit", "offset", "fetch", "window"].some((word) => isKeyword(tok, word))),
  );
  return `${text.slice(0, top[at].start)} ${end ? text.slice(end.start) : ""}`;
}

function spanSetOf(text: string, ctx: SpanSetContext): SpanSetResult {
  const tokens = tokenize(text);
  const top = tokens.filter((tok) => tok.depth === 0);
  if (isKeyword(top[0], "with")) return cteSpanSet(text, tokens, top, ctx);
  const setOps = top.filter(
    (tok) => tok.kind === "word" && SET_OPERATORS.has(tok.text.toLowerCase()),
  );
  if (setOps.length) return unionSpanSet(text, top, setOps, ctx);
  return selectSpanSet(text, tokens, top, ctx);
}

function selectSpanSet(
  text: string,
  tokens: Token[],
  top: Token[],
  ctx: SpanSetContext,
): SpanSetResult {
  const selectIdx = top.findIndex((tok) => isKeyword(tok, "select"));
  const fromIdx = top.findIndex((tok, i) => i > selectIdx && isKeyword(tok, "from"));
  if (selectIdx < 0 || fromIdx < 0) return noSpanSet("shape");
  const dropped = droppedClauses(top, selectIdx, fromIdx);
  const where = sliceWhere(text, top, fromIdx);
  const target = tokens.find((tok) => tok.start >= top[fromIdx].end);
  const region = fromRegion(top, fromIdx);
  const joined = region.some(isJoinToken);
  if (isPunct(target, "(")) {
    const outer = joined ? mergeDropped(dropped, ["join"]) : dropped;
    return fromSubquerySpanSet(text, tokens, target!, where, outer, ctx);
  }
  if (joined) return joinSpanSet(text, region, where, dropped, ctx);
  const stream = nameOf(target);
  if (stream === null) return noSpanSet("shape");
  const from = sliceFrom(text, top, fromIdx);
  const cte = ctx.ctes.get(stream.toLowerCase());
  if (cte !== undefined) return cteReadSpanSet(stream, cte, from, where, dropped, ctx);
  if (!ctx.isTracesStream(stream)) return noSpanSet("notTraces", stream);
  return {
    kind: "set",
    subject: "matched",
    with: "",
    from,
    where,
    dropped,
    keepsSubquery: hasSubquery(where),
  };
}

function droppedClauses(top: Token[], selectIdx: number, fromIdx: number): RedDroppedClause[] {
  const after = (word: string) => top.some((tok, i) => i > fromIdx && isKeyword(tok, word));
  const pair = (word: string) =>
    top.some((tok, i) => i > fromIdx && isKeyword(tok, word) && isKeyword(top[i + 1], "by"));
  const over = top.some((tok, i) => i > selectIdx && i < fromIdx && isKeyword(tok, "over"));
  const found: Record<RedDroppedClause, boolean> = {
    groupBy: pair("group"),
    having: after("having"),
    distinct: isKeyword(top[selectIdx + 1], "distinct"),
    orderBy: pair("order"),
    limit: after("limit") || after("fetch"),
    offset: after("offset"),
    window: over || after("window"),
    qualify: after("qualify"),
    outerWhere: false,
    bothSidesWhere: false,
    rightWhere: false,
    join: false,
  };
  return DROPPED_ORDER.filter((clause) => found[clause]);
}

function cteSpanSet(
  text: string,
  tokens: Token[],
  top: Token[],
  ctx: SpanSetContext,
): SpanSetResult {
  const mainIdx = top.findIndex((tok) => isKeyword(tok, "select"));
  if (mainIdx < 0 || isKeyword(top[1], "recursive")) return noSpanSet("shape");
  const ctes = new Map(ctx.ctes);
  for (const { name, open } of cteHeads(top, mainIdx)) {
    const close = matchingClose(tokens, open);
    if (!close) continue;
    ctes.set(name.toLowerCase(), { body: text.slice(open.end, close.start), scope: new Map(ctes) });
  }
  const result = spanSetOf(text.slice(top[mainIdx].start), { ...ctx, ctes });
  if (result.kind === "none") return result;
  const readsCte = tokenize(`${result.from} ${result.where}`).some((tok) =>
    ctes.has((nameOf(tok) ?? "").toLowerCase()),
  );
  if (!readsCte) return result;
  return { ...result, with: sliceText(text, 0, top[mainIdx].start), keepsSubquery: true };
}

// A body that selects every column of plain rows can be read by name; any other body gives its own span set.
function cteReadSpanSet(
  name: string,
  cte: CteEntry,
  from: string,
  where: string,
  dropped: RedDroppedClause[],
  ctx: SpanSetContext,
): SpanSetResult {
  const { body } = cte;
  const inner = spanSetOf(body, { ...ctx, ctes: cte.scope });
  if (inner.kind === "none") return inner;
  const bodyTop = tokenize(body).filter((tok) => tok.depth === 0);
  const select = bodyTop.findIndex((tok) => isKeyword(tok, "select"));
  const selectsAll = isPunct(bodyTop[select + 1], "*") && isKeyword(bodyTop[select + 2], "from");
  if (selectsAll && inner.subject === "matched" && inner.dropped.length === 0) {
    return {
      kind: "set",
      subject: "cte",
      cte: name,
      with: "",
      from,
      where,
      dropped,
      keepsSubquery: true,
    };
  }
  return {
    ...inner,
    subject: "cte",
    cte: name,
    dropped: mergeDropped(inner.dropped, dropped, where ? ["outerWhere"] : []),
  };
}

function unionSpanSet(
  text: string,
  top: Token[],
  setOps: Token[],
  ctx: SpanSetContext,
): SpanSetResult {
  if (setOps.some((tok) => !isKeyword(tok, "union"))) return noSpanSet("shape");
  const starts = [
    0,
    ...setOps.map((op) => {
      const next = top[top.indexOf(op) + 1];
      return isKeyword(next, "all") || isKeyword(next, "distinct") ? next.end : op.end;
    }),
  ];
  const ends = [...setOps.map((op) => op.start), text.length];
  const sets: SpanSet[] = [];
  for (let i = 0; i < starts.length; i++) {
    const branch = spanSetOf(text.slice(starts[i], ends[i]), ctx);
    if (branch.kind === "none") return branch;
    if (branch.subject !== "matched" || branch.with) return noSpanSet("shape");
    sets.push(branch);
  }
  const from = canonicalFrom(sets[0].from);
  if (sets.some((set) => canonicalFrom(set.from) !== from)) return noSpanSet("shape");
  return {
    kind: "set",
    subject: "branches",
    branches: sets.length,
    with: "",
    from,
    where: sets.some((set) => !set.where) ? "" : sets.map((set) => `(${set.where})`).join(" OR "),
    dropped: mergeDropped(...sets.map((set) => set.dropped)),
    keepsSubquery: sets.some((set) => set.keepsSubquery),
  };
}

// A bare or quoted stream name reads the same stream either way.
function canonicalFrom(from: string): string {
  const tokens = tokenize(from);
  const name = tokens.length === 1 ? nameOf(tokens[0]) : null;
  return name === null ? from.replace(/\s+/g, " ") : `"${name.replaceAll('"', '""')}"`;
}

function fromSubquerySpanSet(
  text: string,
  tokens: Token[],
  open: Token,
  where: string,
  dropped: RedDroppedClause[],
  ctx: SpanSetContext,
): SpanSetResult {
  const close = matchingClose(tokens, open);
  if (!close) return noSpanSet("unreadable");
  const innerText = text.slice(open.end, close.start);
  const inner = spanSetOf(innerText, ctx);
  if (inner.kind === "none") return inner;
  const outerKept = !!where && !namesComputedColumn(where, innerText);
  return {
    ...inner,
    subject: "inner",
    where: outerKept ? joinWhere(inner.where, where) : inner.where,
    dropped: mergeDropped(inner.dropped, dropped, where && !outerKept ? ["outerWhere"] : []),
    keepsSubquery: inner.keepsSubquery || (outerKept && hasSubquery(where)),
  };
}

// An outer WHERE on a column the inner query computes, or on its alias, has no meaning for spans.
function namesComputedColumn(where: string, innerText: string): boolean {
  const computed = computedColumnNames(innerText);
  return tokenize(where).some(
    (tok) => isPunct(tok, ".") || computed.has((nameOf(tok) ?? "").toLowerCase()),
  );
}

function computedColumnNames(selectText: string): Set<string> {
  const top = tokenize(selectText).filter((tok) => tok.depth === 0);
  const selectIdx = top.findIndex((tok) => isKeyword(tok, "select"));
  const fromIdx = top.findIndex((tok, i) => i > selectIdx && isKeyword(tok, "from"));
  const names = new Set<string>();
  if (selectIdx < 0 || fromIdx < 0) return names;
  let item: Token[] = [];
  const close = () => {
    const asAt = item.findIndex((tok) => isKeyword(tok, "as"));
    const expr = asAt >= 0 ? item.slice(0, asAt) : item.slice(0, -1);
    const alias = asAt >= 0 ? item[asAt + 1] : item.length > 1 ? item[item.length - 1] : undefined;
    const name = nameOf(alias);
    const plainColumn = expr.length === 1 && nameOf(expr[0])?.toLowerCase() === name?.toLowerCase();
    if (name && !plainColumn) names.add(name.toLowerCase());
    item = [];
  };
  for (const tok of top.slice(selectIdx + 1, fromIdx)) {
    if (isPunct(tok, ",")) close();
    else if (!isKeyword(tok, "distinct")) item.push(tok);
  }
  close();
  return names;
}

interface JoinItem {
  text: string;
  name: string | null;
  /** The name the WHERE qualifies its columns with. */
  qualifier: string;
  /** The prefix that qualifies trace_id for this side. */
  prefix: string;
}

function joinItem(text: string, tokens: Token[]): JoinItem | null {
  if (!tokens.length) return null;
  const name = nameOf(tokens[0]);
  const last = tokens[tokens.length - 1];
  const alias = tokens.length > 1 && last !== tokens[0] ? nameOf(last) : null;
  return {
    text: sliceText(text, tokens[0].start, last.end),
    name: isPunct(tokens[0], "(") ? null : name,
    qualifier: (alias ?? name ?? "").toLowerCase(),
    prefix: alias ? `${alias}.` : "",
  };
}

// An inner join on trace_id keeps the left WHERE and the right side as a trace_id subquery; any other join keeps the left WHERE alone.
function joinSpanSet(
  text: string,
  region: Token[],
  where: string,
  dropped: RedDroppedClause[],
  ctx: SpanSetContext,
): SpanSetResult {
  const leftEnd = region.findIndex(
    (tok) => isPunct(tok, ",") || (tok.kind === "word" && JOIN_WORDS.has(tok.text.toLowerCase())),
  );
  const left = joinItem(text, region.slice(0, leftEnd));
  if (!left?.name) return noSpanSet("shape");
  const cte = ctx.ctes.get(left.name.toLowerCase());
  if (!cte && !ctx.isTracesStream(left.name)) return noSpanSet("notTraces", left.name);
  const joinAt = region.findIndex((tok) => isKeyword(tok, "join"));
  const onAt = region.findIndex((tok) => isKeyword(tok, "on") || isKeyword(tok, "using"));
  const right = joinItem(text, region.slice(joinAt + 1, onAt < 0 ? region.length : onAt));
  const typeWords = region.slice(leftEnd, joinAt).map((tok) => tok.text.toLowerCase());
  const single =
    region.filter((tok) => isKeyword(tok, "join")).length === 1 &&
    !region.some((tok) => isPunct(tok, ","));
  const inner = typeWords.every((word) => word === "inner");
  const onText = onAt < 0 ? "" : text.slice(region[onAt].end, region[region.length - 1].end);
  const keyed =
    !!right &&
    onAt >= 0 &&
    (isKeyword(region[onAt], "using")
      ? tokenize(onText).some((tok) => isKeyword(tok, "trace_id"))
      : joinsOnTraceId(onText));
  const sides = splitAnd(where).map((cond) => ({ cond, side: conditionSide(cond, left, right) }));
  const leftConds = sides.filter((s) => s.side === "left").map((s) => s.cond);
  // Only the left WHERE survives here, so each right-side or two-sided condition is named as not applied.
  const leftOnlyDropped = mergeDropped(
    dropped,
    sides.some((s) => s.side === "both") ? ["bothSidesWhere"] : [],
    sides.some((s) => s.side === "right") ? ["rightWhere"] : [],
    ["join"],
  );
  // A CTE read keeps only the left CTE's span set, so the right side counts as a dropped join.
  if (cte) {
    return cteReadSpanSet(left.name, cte, left.text, leftConds.join(" AND "), leftOnlyDropped, ctx);
  }
  if (!(single && inner && keyed && right)) {
    return {
      kind: "set",
      subject: "joinLeft",
      with: "",
      from: left.text,
      where: leftConds.join(" AND "),
      dropped: leftOnlyDropped,
      keepsSubquery: hasSubquery(leftConds.join(" ")),
    };
  }
  const rightConds = sides.filter((s) => s.side === "right").map((s) => s.cond);
  const rightWhere = rightConds.length ? ` WHERE ${rightConds.join(" AND ")}` : "";
  const matched = `${left.prefix}trace_id IN (SELECT DISTINCT ${right.prefix}trace_id FROM ${right.text}${rightWhere})`;
  return {
    kind: "set",
    subject: "joinMatched",
    with: "",
    from: left.text,
    where: [...leftConds, matched].join(" AND "),
    dropped: mergeDropped(
      dropped,
      sides.some((s) => s.side === "both") ? ["bothSidesWhere"] : [],
      splitAnd(onText).length > 1 ? ["join"] : [],
    ),
    keepsSubquery: true,
  };
}

function joinsOnTraceId(onText: string): boolean {
  const top = tokenize(onText).filter((tok) => tok.depth === 0);
  const qualifiedTraceId = (i: number) =>
    isPunct(top[i + 1], ".") && isKeyword(top[i + 2], "trace_id")
      ? nameOf(top[i])?.toLowerCase()
      : null;
  return top.some((tok, i) => {
    const a = qualifiedTraceId(i);
    const b = isPunct(top[i + 3], "=") ? qualifiedTraceId(i + 4) : null;
    return !!a && !!b && a !== b;
  });
}

// Bracketed when it holds a top-level OR, so joining conditions with AND keeps each one whole.
function splitAnd(where: string): string[] {
  const top = tokenize(where).filter((tok) => tok.depth === 0);
  const parts: string[] = [];
  let start = 0;
  let between = false;
  for (const tok of top) {
    if (isKeyword(tok, "between")) between = true;
    if (!isKeyword(tok, "and")) continue;
    if (between) {
      between = false;
      continue;
    }
    parts.push(where.slice(start, tok.start));
    start = tok.end;
  }
  parts.push(where.slice(start));
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) =>
      tokenize(part).some((tok) => tok.depth === 0 && isKeyword(tok, "or")) ? `(${part})` : part,
    );
}

// Unqualified columns read the left side, as the left FROM is what the charts keep.
function conditionSide(
  cond: string,
  left: JoinItem,
  right: JoinItem | null,
): "left" | "right" | "both" {
  const tokens = tokenize(cond);
  const qualifiers = new Set(
    tokens
      .filter((tok, i) => isPunct(tokens[i + 1], ".") && tokens[i + 1].start === tok.end)
      .map((tok) => (nameOf(tok) ?? "").toLowerCase()),
  );
  const readsRight = !!right && qualifiers.has(right.qualifier);
  const readsLeft = qualifiers.has(left.qualifier);
  if (readsRight && readsLeft) return "both";
  return readsRight ? "right" : "left";
}
