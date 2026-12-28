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

import { reactive } from "vue";
import type {
  ConditionGroup,
  ConditionTerm,
  CountQuery,
  FindingView,
  RuleKind,
  RulePath,
  RuleTarget,
  StoredFigures,
} from "@/services/telemetry_advisor";

/** Operators a rule can use: each has an opposite a pipeline condition can keep. */
export const RULE_OPERATORS = [
  "=",
  "!=",
  ">",
  ">=",
  "<",
  "<=",
  "in",
  "not_in",
  "contains",
  "not_contains",
  "re_match",
  "re_not_match",
  "is_null",
  "is_not_null",
  "is_empty",
  "is_not_empty",
] as const;
export type RuleOperator = (typeof RULE_OPERATORS)[number];
type SymbolOperator = "=" | "!=" | ">" | ">=" | "<" | "<=";
/** An operator shown by its translated name rather than its symbol. */
export type WordOperator = Exclude<RuleOperator, SymbolOperator>;
const SYMBOLS: readonly string[] = ["=", "!=", ">", ">=", "<", "<="];
export const isWordOperator = (op: string): op is WordOperator =>
  (RULE_OPERATORS as readonly string[]).includes(op) && !SYMBOLS.includes(op);

/** The Advisor made the change itself, so it can also turn the rule off. */
export const writtenByAdvisor = (path: RulePath): path is "pipeline" | "fleet" =>
  path === "pipeline" || path === "fleet";

const NO_VALUE: RuleOperator[] = ["is_null", "is_not_null", "is_empty", "is_not_empty"];
const LIST: RuleOperator[] = ["in", "not_in"];
const REGEX: RuleOperator[] = ["re_match", "re_not_match"];
/** A quantity at or under this share of its week-before level counts as gone. */
export const NEAR_ZERO = 0.01;
/** Rows outside the rule falling by more than this share are flagged as possible collateral. */
export const COLLATERAL_DROP = 0.5;
const HOUR_MICROS = 3_600_000_000;
const DAY_MICROS = 86_400_000_000;

/** One row of the condition editor; `value` is text, a list is comma-separated. */
export interface EditableTerm {
  column: string;
  operator: RuleOperator;
  value: string;
  /** The user left the value box, so an empty one may now say so. */
  visited?: boolean;
}

/** The drawer every Drop button opens; one rule at a time. */
export const dropRequest = reactive<{
  open: boolean;
  target: RuleTarget | null;
  pattern: string | null;
  reason: string | null;
}>({
  open: false,
  target: null,
  pattern: null,
  reason: null,
});

/** `pattern` is the template the condition was built from; `reason` is the evidence of the finding. */
export function openDrop(
  target: RuleTarget,
  pattern: string | null = null,
  reason: string | null = null,
) {
  dropRequest.pattern = pattern;
  dropRequest.reason = reason;
  dropRequest.target = target;
  dropRequest.open = true;
}

export const takesValue = (operator: RuleOperator) => !NO_VALUE.includes(operator);

/** A list of only commas holds no value, and the server refuses it. */
export const needsValue = (term: EditableTerm) =>
  takesValue(term.operator) &&
  !(LIST.includes(term.operator) ? term.value.replaceAll(",", "") : term.value).trim();

export const isComplete = (term: EditableTerm) => !!term.column.trim() && !needsValue(term);

/** The term a preview's "invalid regex" refusal is about; null for any other message or when unclear. */
export function regexErrorOf(
  message: string | undefined,
  terms: EditableTerm[],
): { index: number; detail: string } | null {
  const [, column, engine] =
    /Condition on '([\s\S]*?)': invalid regex: ([\s\S]+)$/.exec(message ?? "") ?? [];
  if (!engine) return null;
  const candidates = terms.flatMap((term, i) =>
    REGEX.includes(term.operator) && term.column.trim() === column ? [i] : [],
  );
  // The engine quotes the pattern on its own line, which tells two regexes on one field apart.
  const index =
    candidates.find((i) => engine.includes(`\n    ${terms[i].value}\n`)) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (index === undefined) return null;
  const detail = (engine.trim().split("\n").at(-1) ?? "").trim().replace(/^error:\s*/, "");
  return { index, detail };
}

export function toCondition(terms: EditableTerm[]): ConditionGroup {
  return {
    filterType: "group",
    logicalOperator: "AND",
    conditions: terms.map((term) => ({
      filterType: "condition",
      column: term.column.trim(),
      operator: term.operator,
      value: !takesValue(term.operator)
        ? ""
        : LIST.includes(term.operator)
          ? term.value
              .split(",")
              .map((v) => v.trim())
              .filter(Boolean)
          : term.value,
      logicalOperator: "AND",
    })),
  };
}

export function fromCondition(group: ConditionGroup | null | undefined): EditableTerm[] {
  return (group?.conditions ?? []).map((c: ConditionTerm) => ({
    column: c.column,
    operator: (RULE_OPERATORS as readonly string[]).includes(c.operator)
      ? (c.operator as RuleOperator)
      : "=",
    value: Array.isArray(c.value) ? c.value.join(", ") : String(c.value ?? ""),
  }));
}

/** Drop on a value of Value distribution: that value, or the rows without the field. */
export function valueTarget(stream: string, field: string, value: string | null): RuleTarget {
  const term: EditableTerm =
    value === null
      ? { column: field, operator: "is_null", value: "" }
      : { column: field, operator: "=", value };
  return {
    kind: "rows",
    stream_type: "logs",
    stream_name: stream,
    condition: toCondition([term]),
  };
}

/** The rule a judgment leads to: an unused metric or an unused log field; others have none. */
export function dropTargetOf(
  finding: Pick<FindingView, "kind" | "stream_type" | "stream_name" | "field" | "ignore">,
): RuleTarget | null {
  if (finding.ignore) return null;
  if (finding.kind === "unused_stream" && finding.stream_type === "metrics") {
    return { kind: "stream", stream_type: "metrics", stream_name: finding.stream_name };
  }
  if (finding.kind === "unused_field" && finding.stream_type === "logs") {
    return {
      kind: "field",
      stream_type: "logs",
      stream_name: finding.stream_name,
      field: finding.field,
    };
  }
  return null;
}

export interface DayCount {
  day: number;
  total: number;
  matched: number;
}

/** Sums the count query's rows per day, since partitions can split one day. */
export function countSummary(hits: Record<string, unknown>[], days: number) {
  const byDay = new Map<number, DayCount>();
  for (const hit of hits) {
    const day = dayOf(hit.day);
    const row = byDay.get(day) ?? { day, total: 0, matched: 0 };
    row.total += Number(hit.total ?? 0);
    row.matched += Number(hit.matched ?? 0);
    byDay.set(day, row);
  }
  const perDay = [...byDay.values()].sort((a, b) => a.day - b.day);
  const total = perDay.reduce((sum, d) => sum + d.total, 0);
  const matched = perDay.reduce((sum, d) => sum + d.matched, 0);
  return {
    perDay,
    total,
    matched,
    share: total ? matched / total : 0,
    matchedPerDay: days ? matched / days : 0,
  };
}

/** One day's quantity in the effect chart. */
export interface DayQuantity {
  day: number;
  quantity: number;
}

/** Every day from `start` to `end`, each summed over the partitions that split it, zero when absent. */
export function dailyQuantities(
  hits: Record<string, unknown>[],
  start: number,
  end: number,
): DayQuantity[] {
  return dailyCounts(hits, "quantity", start, end).map((d) => ({ day: d.day, quantity: d.value }));
}

/** One column of a daily search per day from `start` to `end`, zero on a day with no row. */
export function dailyCounts(
  hits: Record<string, unknown>[],
  column: string,
  start: number,
  end: number,
): { day: number; value: number }[] {
  const byDay = new Map<number, number>();
  for (const hit of hits) {
    const day = dayOf(hit.day);
    byDay.set(day, (byDay.get(day) ?? 0) + Number(hit[column] ?? 0));
  }
  const days: { day: number; value: number }[] = [];
  for (let day = start - (start % DAY_MICROS); day < end; day += DAY_MICROS) {
    days.push({ day, value: byDay.get(day) ?? 0 });
  }
  return days;
}

/** Bytes one counted unit stands for: a row, or a value of the dropped field. */
export function bytesPerUnit(kind: RuleKind, stored: StoredFigures): number | null {
  if (kind === "field") return stored.field_avg_value_bytes;
  return stored.rows_per_day > 0 ? stored.bytes_per_day / stored.rows_per_day : null;
}

export type EffectState =
  "in_effect" | "not_in_effect" | "unknown" | "no_baseline" | "too_early" | "incomplete";

export interface Measured {
  total: number;
  quantity: number;
  startTime: number;
  endTime: number;
}

export interface Effect {
  state: EffectState;
  beforePerDay: number;
  afterPerDay: number;
  /** Bytes a day the rule saves, only when it is in effect. */
  savedBytesPerDay: number | null;
  /** `rows` in effect: the other rows a day before and after, and whether they fell sharply. */
  others: { before: number; after: number; dropped: boolean } | null;
}

const perDay = (n: number, start: number, end: number) =>
  end > start ? (n * DAY_MICROS) / (end - start) : 0;

/** The last hour of a count's span, or all of a shorter one. */
export const lastHour = (query: CountQuery): CountQuery => ({
  ...query,
  start_time: Math.max(query.start_time, query.end_time - HOUR_MICROS),
});

/** What the two counts cannot tell; `recent` is the last hour of `after`, which judges a merge. */
export interface Evidence {
  partial?: boolean;
  rolledOut?: boolean;
  recent?: Measured;
}

/** The state of a 1a rule from its two counts; a whole stream gone silent is not a rule at work. */
export function effectOf(
  kind: RuleKind,
  before: Measured,
  after: Measured,
  unitBytes: number | null,
  evidence: Evidence = {},
): Effect {
  const wantedGone = perDay(before.quantity, before.startTime, before.endTime);
  const stillThere = perDay(after.quantity, after.startTime, after.endTime);
  const totalBefore = perDay(before.total, before.startTime, before.endTime);
  const totalAfter = perDay(after.total, after.startTime, after.endTime);
  const merge = kind === "aggregation";
  // Merged rows stay under fewer labels, so what a merge saves is the fall of all rows.
  const [beforePerDay, afterPerDay] = merge ? [totalBefore, totalAfter] : [wantedGone, stillThere];
  const base: Effect = {
    state: "not_in_effect",
    beforePerDay,
    afterPerDay,
    savedBytesPerDay: null,
    others: null,
  };
  if (evidence.partial) return { ...base, state: "incomplete" };
  if (after.endTime - after.startTime < HOUR_MICROS) return { ...base, state: "too_early" };
  if (wantedGone <= 0) return { ...base, state: "no_baseline" };
  // Rows that arrive without the labels prove a merge works, whatever arrived before its restart.
  // The other kinds only see rows missing, which one hour can show by chance.
  const recent = evidence.recent ?? after;
  const gone = merge
    ? recent.quantity <= recent.total * NEAR_ZERO
    : stillThere <= wantedGone * NEAR_ZERO;
  if (!gone) return base;
  // A metric stream that stops looks the same as a sender that broke, unless Fleet shows the change.
  // A merge can leave under one row in a hundred, so only no row at all means it stopped.
  const quiet = merge ? recent.total === 0 : totalAfter <= totalBefore * NEAR_ZERO;
  const silent = kind === "stream" ? !evidence.rolledOut : quiet;
  if (silent) return { ...base, state: "unknown" };
  const effect: Effect = {
    ...base,
    state: "in_effect",
    savedBytesPerDay:
      unitBytes == null || afterPerDay >= beforePerDay
        ? null
        : (beforePerDay - afterPerDay) * unitBytes,
  };
  if (kind === "rows") {
    const othersBefore = totalBefore - beforePerDay;
    const othersAfter = totalAfter - afterPerDay;
    effect.others = {
      before: othersBefore,
      after: othersAfter,
      dropped: othersBefore > 0 && othersAfter < othersBefore * (1 - COLLATERAL_DROP),
    };
  }
  return effect;
}

/** The first row of a one-row count, as numbers. */
export function measured(hits: Record<string, unknown>[], startTime: number, endTime: number) {
  const row = hits[0] ?? {};
  return {
    total: Number(row.total ?? 0),
    quantity: Number(row.quantity ?? 0),
    startTime,
    endTime,
  };
}

/** A histogram day in microseconds; the search returns it as a UTC time without a zone. */
function dayOf(value: unknown): number {
  return typeof value === "number" ? value : Date.parse(`${String(value)}Z`) * 1000;
}
