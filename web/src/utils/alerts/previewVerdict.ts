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

import { raw, type I18nText, type TranslateFn } from "@/types/i18n";

const K = "alerts.previewVerdict.";

/** The numbers the alert preview judged, frozen when it judged them. */
export interface PreviewFacts {
  /** count: rows/events summed; value: one aggregate; groups: per-group aggregates; promql: series. */
  kind: "count" | "value" | "groups" | "promql" | "realtime";
  wouldTrigger: boolean;
  /** Events/rows counted, groups passing, or series passing. */
  count: number;
  /** The test that decided the verdict: the count gate, the measure's limit or the series value. */
  op: string;
  limit: number;
  /** The stream type and form tab pick the noun: events, spans, samples or rows. */
  streamType?: string;
  tab?: string;
  /** Minutes the preview searched, and minutes the alert itself checks each run. */
  rangeMinutes: number;
  periodMinutes: number;
  /** Nothing matched at all. */
  noData: boolean;
  /** The builder has no filter, so every event counts. */
  noFilters?: boolean;
  /** "avg of duration"; absent when the measure is a count. */
  measure?: string;
  value?: number;
  /** Groups or series seen. */
  total?: number;
  groupBy?: string[];
  top?: { name: string; value: number };
  /** PromQL: how many series it takes to alert. */
  gate?: { op: string; limit: number };
  level?: "critical" | "warning" | null;
}

export const formatPreviewNumber = (value: number): string =>
  new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);

/** events / spans / samples / rows, singular or plural by `n`. */
export const dataNoun = (
  streamType: string | undefined,
  tab: string | undefined,
  n: number,
  t: TranslateFn,
): I18nText => {
  const key =
    tab === "sql"
      ? "rows"
      : streamType === "traces"
        ? "spans"
        : streamType === "metrics"
          ? "samples"
          : "events";
  return t(`${K}${key}`, n);
};

const OP_KEYS: Record<string, string> = {
  ">": "opMore",
  ">=": "opAtLeast",
  "<": "opLess",
  "<=": "opAtMost",
  "=": "opExactly",
  "==": "opExactly",
  "!=": "opNot",
};

/** "more than 5", "3 or more", "less than 2"... */
export const limitWords = (op: string | undefined, limit: number, t: TranslateFn): I18nText =>
  t(`${K}${OP_KEYS[op ?? ">="] ?? "opAtLeast"}`, { n: formatPreviewNumber(limit) });

/** "10 minutes", "hour", "24 hours": the span after "the last". */
export const spanWords = (minutes: number, t: TranslateFn): I18nText =>
  minutes >= 60 && minutes % 60 === 0
    ? t(`${K}spanHours`, { n: minutes / 60 }, minutes / 60)
    : t(`${K}spanMinutes`, { n: minutes }, minutes);

export const rangeWords = (minutes: number, t: TranslateFn): I18nText =>
  t(`${K}range`, { span: spanWords(minutes, t) });

const lowSide = (op: string) => op === "<" || op === "<=";

/** "<key> <keyRest> · <rest>…", with the key in medium weight. Numbers only: the header says the status, the caption the range. */
export interface PreviewVerdict {
  key?: I18nText;
  keyRest?: I18nText;
  rest: I18nText[];
}

/** What the empty chart says when nothing matched; the PromQL reason, when known, replaces it. */
export function previewEmptyText(f: PreviewFacts, t: TranslateFn): I18nText {
  const range = rangeWords(f.rangeMinutes, t);
  if (f.kind === "promql") return t(`${K}noSeriesKey`, { range });
  const noun = dataNoun(f.streamType, f.tab, 2, t);
  return t(f.noFilters ? `${K}noneKey` : `${K}noneMatchingKey`, { noun, range });
}

function parts(f: PreviewFacts, t: TranslateFn): PreviewVerdict {
  const limit = limitWords(f.op, f.limit, t);
  const noun = (n: number) => dataNoun(f.streamType, f.tab, n, t);
  const counted = (n: number) =>
    t(`${K}countKey`, { count: formatPreviewNumber(n), noun: noun(n) });

  if (f.kind === "promql") {
    const gate = f.gate ?? { op: ">=", limit: 1 };
    const gateWords = t(`${K}alertsAtSeries`, { gate: limitWords(gate.op, gate.limit, t) });
    if (f.noData) return { rest: [gateWords] };
    return {
      key: t(`${K}ofTotal`, {
        count: formatPreviewNumber(f.count),
        total: formatPreviewNumber(f.total ?? 0),
        what: t(`${K}series`),
      }),
      keyRest: t(`${K}atLimit`, { limit }),
      rest: [gateWords],
    };
  }
  if (f.noData) return { rest: [] };
  if (f.kind === "realtime") return { key: counted(f.count), rest: [t(`${K}realtime`)] };
  if (f.kind === "groups") {
    const total = f.total ?? 0;
    const what = t(`${K}groupValues`, { group: raw((f.groupBy ?? []).join(", ")) }, total);
    const head = {
      key: t(`${K}ofTotal`, {
        count: formatPreviewNumber(f.count),
        total: formatPreviewNumber(total),
        what,
      }),
      keyRest: t(`${K}atLimit`, { limit }),
    };
    if (!f.top) return { ...head, rest: [] };
    const value = f.measure
      ? t(`${K}measureValue`, { measure: raw(f.measure), value: formatPreviewNumber(f.top.value) })
      : counted(f.top.value);
    const side = lowSide(f.op) ? "lowest" : "highest";
    return { ...head, rest: [t(`${K}${side}`, { name: raw(f.top.name), value })] };
  }
  const key =
    f.kind === "value" && f.measure && f.value !== undefined
      ? t(`${K}measureValue`, { measure: raw(f.measure), value: formatPreviewNumber(f.value) })
      : counted(f.kind === "value" ? (f.value ?? f.count) : f.count);
  return { key, rest: [] };
}

/** The verdict in short parts built from the preview's own numbers. */
export function previewVerdict(f: PreviewFacts, t: TranslateFn): PreviewVerdict {
  const verdict: PreviewVerdict = {
    ...parts(f, t),
  };
  if (f.level) verdict.rest.push(t(f.level === "critical" ? `${K}atCritical` : `${K}atWarning`));
  return verdict;
}

export interface PreviewCaptionInput {
  tab: string;
  streamType?: string;
  /** "avg of duration"; absent for a count. */
  measure?: string;
  /** Seconds between plotted points, when the search reported it. */
  intervalSeconds?: number;
  rangeMinutes: number;
  /** Minutes the alert itself checks; named in the caption only when it differs from the chart range. */
  periodMinutes?: number;
}

function intervalWords(seconds: number, t: TranslateFn): I18nText {
  if (seconds % 3600 === 0) return t(`${K}pointHours`, { n: seconds / 3600 });
  if (seconds % 60 === 0) return t(`${K}pointMinutes`, { n: seconds / 60 });
  return t(`${K}pointSeconds`, { n: seconds });
}

/** "count of events · 1-minute points · last 10 minutes"; the view capitalises the first letter. */
export function previewCaption(c: PreviewCaptionInput, t: TranslateFn): I18nText {
  const what =
    c.tab === "promql"
      ? t(`${K}whatPromql`)
      : c.tab === "sql"
        ? t(`${K}whatSql`)
        : c.measure
          ? raw(c.measure)
          : t(`${K}whatCount`, { noun: dataNoun(c.streamType, c.tab, 2, t) });
  const items: string[] = [what];
  if (c.intervalSeconds && c.intervalSeconds > 0)
    items.push(t(`${K}points`, { interval: intervalWords(c.intervalSeconds, t) }));
  const span = spanWords(c.rangeMinutes, t);
  const period = c.periodMinutes ?? 0;
  items.push(
    period > 0 && period !== c.rangeMinutes
      ? t(`${K}captionRangeAlert`, { span, period: spanWords(period, t) })
      : t(`${K}captionRange`, { span }),
  );
  return raw(items.join(" · "));
}

/** Builder measure in words: "avg of duration"; undefined for a plain count. */
export function measureWords(
  fn: string | undefined,
  column: string | undefined,
  t: TranslateFn,
): I18nText | undefined {
  if (!fn || fn === "count") return undefined;
  return column ? t(`${K}measure`, { fn: raw(fn), field: raw(column) }) : raw(fn);
}

/** True when a builder filter tree holds at least one condition on a field. */
export function hasBuilderFilter(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasBuilderFilter);
  if (!node || typeof node !== "object") return false;
  const n = node as { filterType?: string; column?: string; conditions?: unknown };
  if (n.filterType === "condition") return !!n.column;
  return hasBuilderFilter(n.conditions);
}

export interface PromqlMatcher {
  label: string;
  op: string;
  value: string;
}
export interface PromqlSelector {
  name: string;
  matchers: PromqlMatcher[];
}
export type SeriesLabels = Record<string, string>;

/** Every vector selector in a parse_tree AST, in query order, each distinct one once. */
export function selectorsOf(tree: unknown): PromqlSelector[] {
  const found = new Map<string, PromqlSelector>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    const record = node as Record<string, unknown>;
    if (typeof record.name === "string" && Array.isArray(record.matchers)) {
      const selector = {
        name: record.name,
        matchers: (record.matchers as PromqlMatcher[]).filter((m) => m.label !== "__name__"),
      };
      found.set(JSON.stringify(selector), selector);
      return;
    }
    Object.values(record).forEach(walk);
  };
  walk(tree);
  return [...found.values()].filter((s) => !!s.name);
}

// A series without the label reads as "", as PromQL matches it; regexes are fully anchored.
const matches = (m: PromqlMatcher, series: SeriesLabels): boolean => {
  const value = series[m.label] ?? "";
  if (m.op === "=") return value === m.value;
  if (m.op === "!=") return value !== m.value;
  if (m.op !== "=~" && m.op !== "!~") return true;
  try {
    const hit = new RegExp(`^(?:${m.value})$`).test(value);
    return m.op === "=~" ? hit : !hit;
  } catch {
    return true;
  }
};

const matchesAll = (sel: PromqlSelector, s: SeriesLabels) =>
  sel.matchers.every((m) => matches(m, s));

export type NoSeriesReason =
  | { kind: "noSeries"; metric: string }
  | { kind: "labelMissing"; metric: string; label: string }
  | { kind: "valueNotSeen"; metric: string; matcher: string; seen: string[] }
  | { kind: "combination"; metric: string }
  | { kind: "noRecentSamples"; metric: string; series: number }
  | { kind: "filteredOut"; metric: string; series: number };

/**
 * Why a PromQL query drew nothing. `day` holds each metric's series over 24 hours,
 * `recent` over the preview range: a series seen today but not in range has no recent samples,
 * which must not be reported as a matcher that matched nothing.
 */
export function noSeriesReason(
  selectors: PromqlSelector[],
  day: Record<string, SeriesLabels[]>,
  recent: Record<string, SeriesLabels[]>,
): NoSeriesReason | null {
  for (const sel of selectors) {
    const series = day[sel.name] ?? [];
    if (!series.length) return { kind: "noSeries", metric: sel.name };
    for (const m of sel.matchers) {
      if (!series.some((s) => m.label in s) && !matches(m, {}))
        return { kind: "labelMissing", metric: sel.name, label: m.label };
    }
    if (series.some((s) => matchesAll(sel, s))) continue;
    const culprit = sel.matchers.find((m) => !series.some((s) => matches(m, s)));
    if (!culprit) return { kind: "combination", metric: sel.name };
    const seen = [...new Set(series.map((s) => s[culprit.label]).filter((v) => v !== undefined))];
    return {
      kind: "valueNotSeen",
      metric: sel.name,
      matcher: `${culprit.label}${culprit.op}"${culprit.value}"`,
      seen: seen.sort(),
    };
  }
  for (const sel of selectors) {
    const today = (day[sel.name] ?? []).filter((s) => matchesAll(sel, s)).length;
    if (!(recent[sel.name] ?? []).some((s) => matchesAll(sel, s)))
      return { kind: "noRecentSamples", metric: sel.name, series: today };
  }
  const first = selectors[0];
  if (!first) return null;
  const inRange = (recent[first.name] ?? []).filter((s) => matchesAll(first, s)).length;
  return { kind: "filteredOut", metric: first.name, series: inRange };
}

const SEEN_SHOWN = 3;

/** The reason as the sentence under the empty chart. */
export function noSeriesSentence(
  reason: NoSeriesReason,
  rangeMinutes: number,
  t: TranslateFn,
): I18nText {
  const metric = raw(reason.metric);
  const range = rangeWords(rangeMinutes, t);
  switch (reason.kind) {
    case "noSeries":
      return t(`${K}noSeries`, { metric });
    case "labelMissing":
      return t(`${K}labelMissing`, { metric, label: raw(reason.label) });
    case "combination":
      return t(`${K}combination`, { metric });
    case "valueNotSeen": {
      const shown = reason.seen.slice(0, SEEN_SHOWN).join(", ");
      const more = reason.seen.length - SEEN_SHOWN;
      const seen =
        more > 0 ? t(`${K}seenMore`, { values: raw(shown), count: more }) : raw(shown || "—");
      return t(`${K}valueNotSeen`, { metric, matcher: raw(reason.matcher), seen });
    }
    case "noRecentSamples":
      return t(`${K}noRecentSamples`, { metric, count: reason.series, range });
    case "filteredOut":
      return t(`${K}filteredOut`, { metric, count: reason.series, range }, reason.series);
  }
}
