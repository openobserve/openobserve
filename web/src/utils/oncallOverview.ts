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

import { escapeRegExp } from "lodash-es";

import type { CauseGroup, OnCallResponse, OnCallResponseEvent } from "@/ts/interfaces/oncall";
import { isUnresolved } from "@/utils/oncall";

/** The alert fields the on-call Overview reads; everything else stays opaque. */
export interface OverviewAlert {
  name?: string;
  description?: string | null;
  runbook_url?: string | null;
  folder_id?: string | null;
  stream_name?: string;
  stream_type?: string;
  query_condition?: {
    type?: string;
    sql?: string | null;
    promql?: string | null;
    promql_condition?: { operator?: string; value?: number | string | null } | null;
    aggregation?: Record<string, unknown> | null;
    vrl_function?: string | null;
    promql_rule_mode?: boolean | null;
  } | null;
  condition?: unknown;
  trigger_condition?: {
    period?: number;
    frequency?: number;
    frequency_type?: string;
    cron?: string;
    operator?: string;
    threshold?: number;
  } | null;
}

export interface VerdictSummary {
  headline: string;
  confidence: string | null;
  evidence: string | null;
  falsePage: boolean;
  nextStep: string | null;
}

export type AiState = "off" | "running" | "done";

// A triage that has said nothing for this long has stalled, and a spinner would only mislead.
export const TRIAGE_WINDOW_MICROS = 10 * 60 * 1_000_000;
// The enterprise escalation engine's own words when triage gives up and pages as normal.
const TRIAGE_EXPIRED = "triage budget expired with no verdict";

/** The newest event of a kind, or null when the page has none. */
export function latestEvent(
  events: OnCallResponseEvent[],
  kind: OnCallResponseEvent["kind"],
): OnCallResponseEvent | null {
  const matching = events.filter((event) => event.kind === kind);
  return matching.length ? matching.reduce((a, b) => (b.at >= a.at ? b : a)) : null;
}

/** Whether the AI triage has answered, is still working, or is not coming. */
export function aiStateOf(input: {
  events: OnCallResponseEvent[];
  response: Pick<OnCallResponse, "opened_at" | "state">;
  heldUntilMicros: number | null;
  /** The team's ladder runs an available agent at this priority; only then can a fresh page be waiting on one. */
  triageRuns: boolean;
  nowMicros: number;
}): AiState {
  const { events, response, heldUntilMicros, nowMicros } = input;
  if (latestEvent(events, "ai_verdict")) return "done";
  if (heldUntilMicros && heldUntilMicros > nowMicros) return "running";
  if (!input.triageRuns) return "off";
  const gaveUp = events.some((e) => e.kind === "sys" && e.body.includes(TRIAGE_EXPIRED));
  const fresh = nowMicros - response.opened_at < TRIAGE_WINDOW_MICROS;
  return !gaveUp && fresh && isUnresolved(response.state) ? "running" : "off";
}

/** A page whose ladder has no step for its priority and that never paged anyone was only recorded. */
export function isRecordOnly(input: {
  response: Pick<OnCallResponse, "reached_rung_micros">;
  totalRungs: number | null;
  firedRungs: number;
}): boolean {
  const reached = input.response.reached_rung_micros;
  return input.totalRungs === 0 && (reached === undefined || reached === null) && !input.firedRungs;
}

/** The alert that opened an incident: its earliest firing of one of this deployment's own alerts, else its first listed rule. */
export function firstIncidentAlertId(
  incident: {
    triggers?: { alert_id: string; alert_kind?: string; alert_fired_at: number }[];
    alerts?: { id?: string | null }[];
  } | null,
): string | null {
  const own = (incident?.triggers ?? []).filter(
    (trigger) => !trigger.alert_kind || trigger.alert_kind === "internal",
  );
  const first = own.length
    ? own.reduce((a, b) => (b.alert_fired_at < a.alert_fired_at ? b : a))
    : null;
  return first?.alert_id || incident?.alerts?.find((alert) => alert.id)?.id || null;
}

const ALERT_ID = /\b[0-9A-Za-z]{27}\b/g;

const tidy = (s: string) =>
  s
    .replace(ALERT_ID, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();

const capitalise = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

const sentence = (s: string) => {
  const trimmed = capitalise(s.trim().replace(/[;,:\s]+$/, ""));
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

/** Reads the agent's one-paragraph verdict back into a headline, chips and the one action it recommends. */
export function summariseVerdict(body: string): VerdictSummary {
  const [head, ...tail] = body.split(/ · /);
  const facts = tail.map((part) => part.trim());
  const cause = head.split(/\s\((?:low|medium|high)\)\s/i)[0].split(/\s—\s/)[0];
  // The clause before a colon is the claim; what follows is the working behind it.
  const clause = cause.split(/:\s|;\s/)[0];
  const headline = sentence(
    tidy((clause.length >= 20 ? clause : cause).replace(/\s\([^)]*\)/g, "")),
  );

  const confidence =
    head.match(/\((low|medium|high)\)/i)?.[1] ??
    facts.find((f) => /^(low|medium|high)$/i.test(f)) ??
    null;
  const evidence =
    facts
      .find((f) => f.startsWith("decisive:"))
      ?.slice("decisive:".length)
      .trim() ?? null;
  // The agent's own decision, not any mention: "not a false positive" or a ruled-out one must not read as one.
  const falsePage = /recommended downgrade\b/i.test(head);

  const recommendation = head.match(/recommended [a-z]+:\s(.+)$/i)?.[1] ?? "";
  const steps = recommendation
    .split(/;\s|(?<=\.)\s/)
    .map((s) => s.trim())
    .filter(Boolean);
  const last = steps.at(-1) ?? "";
  const nextStep = last ? sentence(tidy(last.replace(/^a human should\s/i, ""))) : null;

  return {
    headline,
    confidence: confidence ? capitalise(confidence.toLowerCase()) : null,
    evidence,
    falsePage,
    nextStep,
  };
}

const OPERATOR_GLYPH: Record<string, string> = {
  ">=": "≥",
  "<=": "≤",
  "!=": "≠",
  "=": "=",
  "==": "=",
  ">": ">",
  "<": "<",
};

export const operatorGlyph = (op: string | undefined | null) =>
  OPERATOR_GLYPH[(op ?? "").trim()] ?? (op ?? "").trim();

/** Minutes as the shortest readable span: 10m, 1h, 1h 30m. */
export function minutesText(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export type QueryLanguage = "sql" | "promql" | null;

export function queryLanguageOf(alert: OverviewAlert | null): QueryLanguage {
  const qc = alert?.query_condition;
  if (qc?.type === "promql" && qc.promql) return "promql";
  if (qc?.sql) return "sql";
  return null;
}

export function queryTextOf(alert: OverviewAlert | null): string {
  const qc = alert?.query_condition;
  if (!qc) return "";
  return (queryLanguageOf(alert) === "promql" ? qc.promql : qc.sql) ?? "";
}

/** Calls `visit` at each character outside parentheses and quoted text; it returns how many characters it consumed. */
function forEachTopLevel(text: string, visit: (at: number) => number): void {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) i += Math.max(1, visit(i)) - 1;
  }
}

/** A comma list split at its own commas, never at one inside a call or a string. */
function splitTopLevel(list: string): string[] {
  const items: string[] = [];
  let start = 0;
  forEachTopLevel(list, (at) => {
    if (list[at] !== ",") return 1;
    items.push(list.slice(start, at).trim());
    start = at + 1;
    return 1;
  });
  items.push(list.slice(start).trim());
  return items.filter(Boolean);
}

/** True when the text joins conditions with a top-level AND or OR. */
function isCompound(text: string): boolean {
  let found = false;
  forEachTopLevel(text, (at) => {
    if (/\s/.test(text[at - 1] ?? "") && /^(and|or)\b/i.test(text.slice(at))) found = true;
    return 1;
  });
  return found;
}

interface SqlParts {
  select: string;
  source: string;
  groupBy: string | null;
  having: string | null;
  /** ORDER BY, LIMIT or UNION follows, so the query is not one plain aggregation. */
  tail: boolean;
}

const CLAUSES = ["from", "group by", "having", "order by", "limit", "union"];
const CLAUSE = /^(from|group\s+by|having|order\s+by|limit|union)\b/i;

/** A single-SELECT query split at its top-level clauses, or null when its shape is not that simple. */
function sqlParts(sql: string): SqlParts | null {
  const text = sql.trim();
  // One SELECT only: a subquery's grouping is not the one the alert fires on.
  if (!/^select\s/i.test(text) || (text.match(/\bselect\b/gi) ?? []).length !== 1) return null;
  const marks: { name: string; at: number; end: number }[] = [];
  forEachTopLevel(text, (at) => {
    const match = /\s/.test(text[at - 1] ?? "") ? text.slice(at).match(CLAUSE) : null;
    if (!match) return 1;
    marks.push({
      name: match[1].toLowerCase().replace(/\s+/g, " "),
      at,
      end: at + match[0].length,
    });
    return match[0].length;
  });
  const order = marks.map((mark) => CLAUSES.indexOf(mark.name));
  if (order[0] !== 0 || order.some((rank, i) => i > 0 && rank <= order[i - 1])) return null;
  const part = (name: string) => {
    const k = marks.findIndex((mark) => mark.name === name);
    return k < 0 ? null : text.slice(marks[k].end, marks[k + 1]?.at ?? text.length).trim();
  };
  return {
    select: text.slice("select".length, marks[0].at).trim(),
    source: part("from") ?? "",
    groupBy: part("group by"),
    having: part("having"),
    tail: order.some((rank) => rank > 2),
  };
}

const ITEM_ALIAS = /^([\s\S]+?)\s+as\s+(\w+|"[^"]+")$/i;
// An item ending in a bare name after whitespace, `count(*) cnt`, names an alias without AS.
const IMPLICIT_ALIAS = /\S\s+(\w+|"[^"]+")$/;

/** How SQL compares a name: unquoted names fold to lower case, quoted ones are exact; null for anything else. */
const identifierKey = (text: string): string | null => {
  const name = text.trim();
  const quoted = name.match(/^"([^"]+)"$/);
  if (quoted) return quoted[1];
  return /^[A-Za-z_]\w*$/.test(name) ? name.toLowerCase() : null;
};

// Names that also mean something to SQL; an alias spelled like one cannot be told apart from it, so the rewrite is skipped.
const SQL_WORDS = new Set(
  (
    "select from where group by having order limit offset union all distinct as and or not in is null " +
    "true false case when then else end like ilike between exists cast extract interval over partition " +
    "asc desc join on using with year quarter month week day hour minute second millisecond microsecond " +
    "date time timestamp epoch dow doy count sum avg min max value values"
  ).split(" "),
);

/** Each SELECT alias and the expression it names; null when any alias cannot be resolved with certainty. */
function selectAliases(select: string): Map<string, string> | null {
  const aliases = new Map<string, string>();
  for (const item of splitTopLevel(select)) {
    const match = item.match(ITEM_ALIAS);
    const key = match ? identifierKey(match[2]) : null;
    if (match && key && !SQL_WORDS.has(key.toLowerCase())) aliases.set(key, match[1].trim());
    else if (match || IMPLICIT_ALIAS.test(item)) return null;
  }
  return aliases;
}

/** True when the text names any of the aliases as a bare or quoted name. */
const namesAlias = (text: string, aliases: Map<string, string>): boolean =>
  [...text.matchAll(NAME_TOKEN)].some(([, quoted, bare]) =>
    aliases.has(quoted ?? bare?.toLowerCase() ?? ""),
  );

const resolveAlias = (aliases: Map<string, string>, name: string): string => {
  const key = identifierKey(name);
  return (key !== null && aliases.get(key)) || name.trim();
};

// Single-quoted strings are skipped; a quoted or bare name not followed by "(" or after "." is a candidate alias.
const NAME_TOKEN = /'(?:[^']|'')*'|"([^"]+)"|(?<![.\w])([A-Za-z_]\w*)(?![\w(])/g;

/** The text with every SELECT alias it names spelled as that alias's expression, for a query that no longer selects it. */
function withoutAliases(text: string, aliases: Map<string, string>): string {
  if (identifierKey(text) !== null) return resolveAlias(aliases, text);
  return text.replace(NAME_TOKEN, (token, quoted?: string, bare?: string) => {
    const key = quoted ?? bare?.toLowerCase();
    const expr = key === undefined ? undefined : aliases.get(key);
    return expr ? `(${expr})` : token;
  });
}

/** The HAVING clause's own comparison, which is the real threshold of a "fire on any row" SQL alert. */
function comparisonOf(having: string): { expr: string; op: string; value: number } | null {
  const match = having.match(/^(.+?)\s*(>=|<=|!=|=|>|<)\s*(-?\d+(?:\.\d+)?)\s*$/s);
  if (!match) return null;
  return { expr: match[1].replace(/\s+/g, " ").trim(), op: match[2], value: Number(match[3]) };
}

/** A trigger that fires as soon as the query returns any row, so the real threshold is in the query. */
export function isAnyRowTrigger(tc: OverviewAlert["trigger_condition"]): boolean {
  return (tc?.operator === ">=" && tc.threshold === 1) || (tc?.operator === ">" && !tc.threshold);
}

const numberText = (v: number | string | null | undefined) =>
  typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v))
    ? Number(v).toLocaleString()
    : String(v ?? "");

export type RuleSummary =
  | { kind: "promql"; op: string; value: string; stream: string }
  | { kind: "groups"; condition: string; per: string | null; stream: string }
  | { kind: "rows"; op: string; value: string; stream: string }
  | { kind: "generic"; condition: string; stream: string };

/** The rule as its parts, for a one-line "what does this alert watch". */
export function ruleSummary(alert: OverviewAlert, fallbackCondition: string): RuleSummary {
  const qc = alert.query_condition;
  const tc = alert.trigger_condition;
  const stream = alert.stream_name ?? "";
  if (qc?.type === "promql" && qc.promql_condition) {
    return {
      kind: "promql",
      op: operatorGlyph(qc.promql_condition.operator),
      value: numberText(qc.promql_condition.value),
      stream,
    };
  }
  const parts = qc?.sql && !qc.aggregation && isAnyRowTrigger(tc) ? sqlParts(qc.sql) : null;
  const having = parts?.having ? comparisonOf(parts.having) : null;
  if (parts && having) {
    const aliases = selectAliases(parts.select) ?? new Map<string, string>();
    const per = splitTopLevel(parts.groupBy ?? "")
      .filter((column) => !/histogram\(/i.test(resolveAlias(aliases, column)))
      .map((column) => column.replace(/\s+/g, " "))
      .join(", ");
    return {
      kind: "groups",
      condition: `${resolveAlias(aliases, having.expr)} ${operatorGlyph(having.op)} ${numberText(having.value)}`,
      per: per && per.length <= 40 ? per : null,
      stream,
    };
  }
  if (qc?.sql && !qc.aggregation && tc) {
    return {
      kind: "rows",
      op: operatorGlyph(tc.operator),
      value: numberText(tc.threshold ?? 1),
      stream,
    };
  }
  return { kind: "generic", condition: fallbackCondition, stream };
}

/** The alert's schedule: how often it runs and the window each run reads. */
export function cadence(alert: OverviewAlert): { every: string; over: string | null } | null {
  const tc = alert.trigger_condition;
  if (!tc) return null;
  const period = Number(tc.period) || 0;
  if (tc.frequency_type === "cron" && tc.cron) {
    return { every: tc.cron, over: period ? minutesText(period) : null };
  }
  const frequency = Number(tc.frequency) || 0;
  if (!frequency) return null;
  return {
    every: minutesText(frequency),
    over: period && period !== frequency ? minutesText(period) : null,
  };
}

export interface DescriptionToken {
  kind: "text" | "url" | "code";
  text: string;
}

/** Text split into plain runs, links and inline code, so the template can render each without v-html. */
export function descriptionTokens(text: string): DescriptionToken[] {
  return text
    .split(/(https?:\/\/[^\s)>\]]+|`[^`\n]+`)/)
    .filter(Boolean)
    .map((part) => {
      if (/^https?:\/\//.test(part)) return { kind: "url" as const, text: part };
      if (/^`[^`]+`$/.test(part)) return { kind: "code" as const, text: part.slice(1, -1) };
      return { kind: "text" as const, text: part };
    });
}

const STEPS_HEADING = /^\s*\*?(next steps|first steps|steps|runbook|what to do)\*?\s*:?\s*$/i;

/** The description's own "Next steps" list, lifted out so it reads as a runbook rather than prose. */
export function splitDescription(text: string): { lead: string; steps: string[] } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => STEPS_HEADING.test(line));
  // Emphasis markers only outside code spans, so `count(*)` keeps its star.
  const strip = (s: string) =>
    s
      .split(/(`[^`\n]+`)/)
      .map((part, i) => (i % 2 ? part : part.replace(/\*([^*\n]+)\*/g, "$1")))
      .join("");
  if (start < 0) return { lead: strip(text).trim(), steps: [] };
  let end = start + 1;
  while (end < lines.length && lines[end].trim()) end++;
  const steps = lines
    .slice(start + 1, end)
    .map((line) => line.trim().replace(/^(\d+[.)]|[-*•])\s*/, ""))
    .filter(Boolean)
    .map(strip);
  const lead = [...lines.slice(0, start), ...lines.slice(end)].join("\n");
  return {
    lead: strip(lead)
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    steps,
  };
}

/** The alert's recent firings, before or after this one, when nobody acknowledged any and none closed with a human cause. */
export function noiseOf(
  history: OnCallResponse[],
  priorCauses: CauseGroup[],
  nowMicros: number,
): { count: number; days: number } | null {
  // History is only the last few firings; a cause a person recorded earlier still says it needed one.
  if (history.length < 5 || priorCauses.length) return null;
  const quiet = history.every((h) => h.state === "resolved" && !h.acked_by && !h.cause);
  if (!quiet) return null;
  const oldest = Math.min(...history.map((h) => h.opened_at));
  const days = Math.max(1, Math.ceil((nowMicros - oldest) / 86_400_000_000));
  return { count: history.length, days };
}

export interface SqlChart {
  sql: string;
  /** The line the charted values are measured against, when it is the query's HAVING rather than the trigger. */
  line: { op: string; value: number } | null;
  /** The chart counts rows or groups per window, which reads as bars. */
  bars: boolean;
  /** What the charted `value` column measures, so its series is named after it; null keeps the query's own names. */
  series: { kind: "rows" | "groups" | "groupsMet" } | { kind: "expr"; expr: string } | null;
}

/** The alert's measured value per evaluation window, or null when the query is not a shape this can rewrite. */
export function timeSeriesSql(
  sql: string,
  periodMinutes: number,
  timestampColumn: string,
): SqlChart | null {
  const parts = sqlParts(sql);
  if (!parts || parts.tail) return null;
  const { select, source, groupBy, having } = parts;
  const comparison = having ? comparisonOf(having) : null;
  const single = comparison && !isCompound(comparison.expr) ? comparison : null;
  const line = single ? { op: single.op, value: single.value } : null;
  const aliases = selectAliases(select);
  // Already bucketed by time: the chart only needs to see the windows that stayed under the line too.
  if (/histogram\(/i.test(select)) {
    return {
      sql: `SELECT ${select} FROM ${source}${groupBy ? ` GROUP BY ${groupBy}` : ""}`,
      line,
      bars: false,
      series: null,
    };
  }
  // An alias the inner query cannot resolve would leave it naming a column it does not select.
  if (!aliases) return null;
  const bucket = `histogram(${timestampColumn}, '${Math.max(1, periodMinutes)} minute')`;
  // An alias also used as a function name, or inside a grouping expression, is not rewritten: the raw query is safer.
  if (
    [...aliases.keys()].some((key) =>
      new RegExp(`(?<![\\w.])"?${escapeRegExp(key)}"?\\s*\\(`, "i").test(sql),
    )
  ) {
    return null;
  }
  const columns = splitTopLevel(groupBy ?? "");
  if (columns.some((column) => identifierKey(column) === null && namesAlias(column, aliases))) {
    return null;
  }
  // The inner query has none of the outer aliases, so each group is named by its expression.
  const groups = columns.map((column) => resolveAlias(aliases, column)).join(", ");
  if (having && !groups) return null;
  const perWindow = (inner: string, value: string, series: SqlChart["series"]): SqlChart => {
    const bars = series?.kind !== "expr";
    return {
      sql: `SELECT zo_bucket AS zo_sql_key, ${value} AS value FROM (${inner}) GROUP BY zo_sql_key ORDER BY zo_sql_key`,
      line: bars ? null : line,
      bars,
      series,
    };
  };
  if (single) {
    return perWindow(
      `SELECT ${bucket} AS zo_bucket, ${withoutAliases(single.expr, aliases)} AS zo_value FROM ${source} GROUP BY zo_bucket, ${groups}`,
      "max(zo_value)",
      { kind: "expr", expr: single.expr },
    );
  }
  // A compound HAVING has no single value to plot, so the chart counts the groups that met it, which is what the trigger counts.
  if (having) {
    return perWindow(
      `SELECT ${bucket} AS zo_bucket FROM ${source} GROUP BY zo_bucket, ${groups} HAVING ${withoutAliases(having, aliases)}`,
      "count(*)",
      { kind: "groupsMet" },
    );
  }
  // The rows the alert's query returns per window is what its row-count threshold is compared to.
  if (groups) {
    return perWindow(
      `SELECT ${bucket} AS zo_bucket FROM ${source} GROUP BY zo_bucket, ${groups}`,
      "count(*)",
      { kind: "groups" },
    );
  }
  return {
    sql: `SELECT ${bucket} AS zo_sql_key, count(*) AS value FROM ${source} GROUP BY zo_sql_key ORDER BY zo_sql_key`,
    line: null,
    bars: true,
    series: { kind: "rows" },
  };
}

/** When the alert's filter last matched anything, for a window that has no match to chart. */
export function lastMatchSql(sql: string, timestampColumn: string): string | null {
  const parts = sqlParts(sql);
  return parts ? `SELECT max(${timestampColumn}) AS zo_last FROM ${parts.source}` : null;
}

const LOWER_IS_WORSE = new Set(["<", "<=", "≤"]);

export interface PromqlWorst {
  /** The alert's expression kept to its worst few series across the whole window. */
  chart: string;
  /** How many series the expression returns. */
  total: string;
  /** How many of them crossed the threshold at some point in the window. */
  crossed: string;
}

/** PromQL for the worst series only, pinned with `@` so every step keeps the same set. */
export function promqlWorst(
  expr: string,
  op: string,
  threshold: number,
  windowMinutes: number,
  atSeconds: number,
  limit = 5,
): PromqlWorst {
  const lower = LOWER_IS_WORSE.has(op.trim());
  const over = lower ? "min_over_time" : "max_over_time";
  const pick = lower ? "bottomk" : "topk";
  const step = Math.max(1, Math.round(windowMinutes / 300));
  const extreme = `${over}((${expr})[${Math.max(1, Math.ceil(windowMinutes))}m:${step}m] @ ${atSeconds})`;
  const promOp = op.trim() === "=" ? "==" : op.trim();
  return {
    chart: `(${expr}) and ${pick}(${limit}, ${extreme})`,
    total: `count(${extreme})`,
    crossed: `count(${extreme} ${promOp} ${threshold})`,
  };
}
