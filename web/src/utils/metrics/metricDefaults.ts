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

/**
 * Metrics Explorer rule sets.
 *
 * Rule set A (default function per metric) and rule set B (unit inference) live
 * together in this one dependency-free JavaScript module so they can be unit
 * tested in isolation and reused by the explorer grid, the function dialog and
 * the drill-in prefill.
 *
 * Nothing here may import from the app: no store, no Vue, no services. Every
 * export is a pure function of its arguments. The one exception is the
 * `PromqlStepId` enum below — the panel editor's PromQL builder owns that
 * vocabulary, and naming its operations by hand here would let the two drift
 * silently. It is a bare enum in a types module with no imports of its own.
 */

import { gt, raw, type I18nKey, type I18nText } from "@/types/i18n";

import { PromqlStepId } from "@/components/promql/types";
import type { PromqlBuilderQuery, PromqlLabelMatcher, PromqlStep } from "@/components/promql/types";
import { compileLabelFilters } from "@/components/promql/labelBoolean";

/** A filter as callers pass it in: label/value plus an optional operator and OR group. */
interface FilterInput {
  label: I18nText;
  value: string;
  operator?: string;
  group?: number;
  negate?: boolean;
}

/** Filters accepted by the selector builders: a list, or a label->value map. */
type FiltersArg = FilterInput[] | Record<string, string> | undefined;

/** A matcher after normalization: validated label, operator and value. */
interface NormalizedMatcher {
  label: I18nText;
  operator: PromqlOperator;
  value: string;
  group?: number;
  negate?: boolean;
}

/** Extra context resolving a stream to a card kind. */
interface CardKindContext {
  streamNames?: Set<string>;
  familyType?: string;
}

/** One query of a variant: the preview `expr` plus optional builder state. */
interface VariantQuery {
  expr: string;
  legendTemplate?: string;
  builder?: PromqlBuilderQuery;
}

/**
 * One variant of a card: an ordered set of queries and its chart shape.
 *
 * Variant names are stored as `labelKey` and translated at render time by
 * `FunctionConfigDialog.vue` — this module is Vue-free and loads at import, so
 * resolving text here would freeze it at the boot locale. `label` remains for
 * names built from live data ("Top 5 by {label}"), which have no static key to
 * defer: those resolve through `gt` inside `buildVariants` — call time, not
 * import time — so they follow the locale too. `labelKey` wins if both are set.
 */
interface Variant {
  id: string;
  footerLabel: string;
  label?: I18nText;
  labelKey?: I18nKey;
  queries: VariantQuery[];
  chartType: string;
  unit?: string;
  previewable?: boolean;
  options?: { percentiles?: number[] };
  availablePercentiles?: number[];
}

/** The context `buildVariants` consumes, assembled by `getMetricDefaults`. */
interface BuildVariantsContext {
  metricName: string;
  base: string;
  sel: string;
  /**
   * `sel` with the NaN guard NEVER applied. A range vector `[w]` may only be
   * taken over a SELECTOR, so any variant that builds one has to start here —
   * `(x and x > -Inf)[5m]` does not parse, and the subquery form `(...)[5m:]`
   * is rejected by the engine unless the inner expression is already a matrix.
   */
  rawSel: string;
  baseSel?: string;
  countSel: string;
  w: string;
  /** The `[w]` for `quantile_over_time`. Wider than `w` — see MIN_PERCENTILE_SAMPLES. */
  pw: string;
  labels?: string[];
  unit: string;
  builderLabels: PromqlLabelMatcher[];
  builderSafe: boolean;
}

/** One name-inference rule: segments that match, and the unit each yields. */
interface UnitRule {
  match: string[];
  unit: string;
  rated: string;
}

/** A panel's unit config: a formatter id plus an optional custom-unit label. */
export interface O2Unit {
  unit: string;
  unitCustom: string | null;
}

/** The parts of a `getMetricDefaults` result that `resolveVariant` re-resolves. */
interface ResolvedVariantSource {
  variants: Variant[];
  chartType: string;
  unit: string;
  footerLabel: string;
}

/** Full context accepted by `getMetricDefaults`. */
interface MetricDefaultsContext {
  streamNames?: Set<string>;
  familyType?: string;
  filters?: FilterInput[];
  rateWindow?: string;
  percentileWindow?: string;
  labels?: string[];
  applyNanGuard?: boolean;
}

/**
 * Fallback scrape interval, in seconds, for when the org has not set one.
 *
 * The rate window is `max(step + scrape, 4 * scrape)`, so this number decides how
 * much smoothing a card gets. It is NOT ours to invent: the org already declares
 * it (`organizationSettings.scrape_interval`), the dashboards resolve
 * `$__rate_interval` against exactly that value, and a card that assumed
 * something else charted a metric with different smoothing than the panel you
 * land on when you click it — 4m on the card, 1m in the editor. Callers pass the
 * org's value in; this is only the floor for when it is missing, and it matches
 * the `?? 15` the panel substitution already falls back to (see
 * usePanelVariableSubstitution), so the two cannot disagree even then.
 */
export const DEFAULT_SCRAPE_INTERVAL_SECONDS = 15;

/** Upper bound on points requested per preview chart. */
export const MAX_DATA_POINTS = 300;

/**
 * Floor on the step, in seconds.
 *
 * A step finer than the scrape interval cannot reveal anything — it just asks
 * Prometheus to re-emit the same sample under several timestamps — so the floor
 * tracks the default scrape interval above.
 */
export const MIN_STEP_SECONDS = 15;

/**
 * Card kinds. A card kind — not the declared metric type — drives a card's
 * query, badge, type-filter bucket, variant list and telemetry.
 *
 * `expHistogramFallback`: an ExponentialHistogram `_bucket` card needs a
 * preview query (the count line) but must expose only that one variant, so it
 * can be neither `other` (no query at all) nor `counterRate` (full counter
 * variant list).
 */
export const CARD_KIND = {
  COUNTER_RATE: "counterRate",
  GAUGE: "gauge",
  CLASSIC_HISTOGRAM_BUCKETS: "classicHistogramBuckets",
  MEAN_PAIR: "meanPair",
  SUMMARY_QUANTILES: "summaryQuantiles",
  EXP_HISTOGRAM_FALLBACK: "expHistogramFallback",
  INFO: "info",
  TIMESTAMP: "timestamp",
  OTHER: "other",
};

/** Buckets the rail's type-filter checkboxes operate on. */
export const TYPE_FILTER_BUCKET = {
  [CARD_KIND.COUNTER_RATE]: "counter",
  [CARD_KIND.GAUGE]: "gauge",
  [CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS]: "histogram",
  [CARD_KIND.EXP_HISTOGRAM_FALLBACK]: "histogram",
  [CARD_KIND.MEAN_PAIR]: "summary",
  [CARD_KIND.SUMMARY_QUANTILES]: "summary",
  [CARD_KIND.INFO]: "other",
  [CARD_KIND.TIMESTAMP]: "other",
  [CARD_KIND.OTHER]: "other",
};

/** OpenMetrics member suffixes that make a stream part of a family. */
export const FAMILY_SUFFIXES = [
  "total",
  "created",
  "bucket",
  "sum",
  "count",
  "gsum",
  "gcount",
  "info",
];

/**
 * Suffixes whose unit segment sits one position *before* the suffix.
 * `_count`/`_gcount` are deliberately absent: they count events, so
 * `foo_seconds_count` rates to count/sec, never s/s.
 */
const LOOKBACK_SUFFIXES = ["total", "sum", "bucket", "gsum"];

/* -------------------------------------------------------------------------- */
/* Rule set B — units                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Ordered lookup: the first rule whose `match` contains the segment wins.
 * Because segments are probed nearest-to-end first, "last matching segment
 * wins" falls out of the probe order rather than the table order.
 *
 * `rated` is the unit when the *query output* is a rate — i.e. the resolved
 * card kind is a counter — not when the query text merely contains `rate()`.
 */
export const UNIT_RULES = [
  { match: ["bytes"], unit: "bytes", rated: "bytes-per-sec" },
  // Rating a seconds-counter gives seconds per second: the units cancel, and
  // what is left is a dimensionless ratio (how much time is spent per unit of
  // wall-clock). There is no unit to print, so print none.
  { match: ["seconds"], unit: "seconds", rated: "none" },
  // Rating an ms-counter yields ms-per-second, numerically 1000x off from s/s.
  // Label it honestly rather than silently rescaling.
  { match: ["milliseconds", "ms"], unit: "milliseconds", rated: "ms-per-sec" },
  { match: ["microseconds", "us"], unit: "microseconds", rated: "us-per-sec" },
  { match: ["nanoseconds", "ns"], unit: "nanoseconds", rated: "ns-per-sec" },
  { match: ["bits"], unit: "bits", rated: "bits-per-sec" },
  { match: ["ratio"], unit: "percent-1", rated: "percent-1" },
  { match: ["percent"], unit: "percent", rated: "percent" },
  { match: ["celsius"], unit: "celsius", rated: "celsius" },
  { match: ["volts"], unit: "volts", rated: "volts" },
  { match: ["amperes"], unit: "amperes", rated: "amperes" },
  { match: ["joules"], unit: "joules", rated: "joules" },
  { match: ["watts"], unit: "watts", rated: "watts" },
  {
    match: ["requests", "errors", "packets", "spans", "ops", "reads", "writes"],
    unit: "short",
    rated: "count-per-sec",
  },
];

/** Fallback when no name segment matches. */
const DEFAULT_UNIT = { unit: "short", rated: "count-per-sec" };

/**
 * Normalizes a declared `metrics_meta.unit` (Prometheus `# UNIT` / OTLP UCUM)
 * onto a canonical unit id. Unrecognized values fall through to name inference.
 */
const DECLARED_UNIT_ALIASES: Record<string, string> = {
  s: "seconds",
  sec: "seconds",
  secs: "seconds",
  second: "seconds",
  seconds: "seconds",
  ms: "milliseconds",
  millisecond: "milliseconds",
  milliseconds: "milliseconds",
  us: "microseconds",
  µs: "microseconds",
  microsecond: "microseconds",
  microseconds: "microseconds",
  ns: "nanoseconds",
  nanosecond: "nanoseconds",
  nanoseconds: "nanoseconds",
  b: "bytes",
  by: "bytes", // OTLP / UCUM
  byte: "bytes",
  bytes: "bytes",
  bit: "bits",
  bits: "bits",
  1: "short",
  short: "short",
  count: "short",
  "%": "percent",
  percent: "percent",
  ratio: "percent-1",
  cel: "celsius",
  degc: "celsius",
  celsius: "celsius",
  v: "volts",
  volts: "volts",
  a: "amperes",
  amperes: "amperes",
  j: "joules",
  joules: "joules",
  w: "watts",
  watts: "watts",
};

/**
 * Rated mapping applied to an *observation* unit when the card kind is a
 * counter. Anything not listed rates to count/sec.
 */
const RATED_BY_OBSERVATION: Record<string, string> = {
  bytes: "bytes-per-sec",
  seconds: "none",
  milliseconds: "ms-per-sec",
  microseconds: "us-per-sec",
  nanoseconds: "ns-per-sec",
  bits: "bits-per-sec",
  short: "count-per-sec",
  none: "none",
  "percent-1": "percent-1",
  percent: "percent",
  celsius: "celsius",
  volts: "volts",
  amperes: "amperes",
  joules: "joules",
  watts: "watts",
};

/**
 * Canonical unit id -> OpenObserve panel unit. `unitCustom` is only meaningful
 * when `unit === "custom"`; see `getUnitOptions` in useColumnFormatting.ts for
 * the authoritative list of ids the formatter understands.
 */
const O2_UNIT_MAP: Record<string, O2Unit> = {
  seconds: { unit: "seconds", unitCustom: null },
  milliseconds: { unit: "milliseconds", unitCustom: null },
  microseconds: { unit: "microseconds", unitCustom: null },
  nanoseconds: { unit: "nanoseconds", unitCustom: null },
  bytes: { unit: "bytes", unitCustom: null },
  "bytes-per-sec": { unit: "bps", unitCustom: null },
  "count-per-sec": { unit: "custom", unitCustom: "c/s" },
  "ms-per-sec": { unit: "custom", unitCustom: "ms/s" },
  "us-per-sec": { unit: "custom", unitCustom: "µs/s" },
  "ns-per-sec": { unit: "custom", unitCustom: "ns/s" },
  bits: { unit: "custom", unitCustom: "bits" },
  "bits-per-sec": { unit: "custom", unitCustom: "bits/s" },
  "percent-1": { unit: "percent-1", unitCustom: null },
  percent: { unit: "percent", unitCustom: null },
  celsius: { unit: "custom", unitCustom: "°C" },
  volts: { unit: "custom", unitCustom: "V" },
  amperes: { unit: "custom", unitCustom: "A" },
  joules: { unit: "custom", unitCustom: "J" },
  watts: { unit: "custom", unitCustom: "W" },
  short: { unit: "numbers", unitCustom: null },
  none: { unit: "numbers", unitCustom: null },
};

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

const lower = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "");

const segmentsOf = (metricName: string): string[] => lower(metricName).split("_").filter(Boolean);

/** The trailing OpenMetrics member suffix, or "" for a bare name. */
export function familySuffixOf(metricName: string): string {
  const parts = segmentsOf(metricName);
  if (parts.length < 2) return "";
  const last = parts[parts.length - 1];
  if (!FAMILY_SUFFIXES.includes(last)) return "";
  return lower(metricName).endsWith(`_${last}`) ? last : "";
}

/**
 * The family base name: the metric name minus its OpenMetrics member suffix.
 * `foo_seconds_bucket` -> `foo_seconds`; a bare name is its own base.
 */
export function baseNameOf(metricName: string): string {
  const suffix = familySuffixOf(metricName);
  if (!suffix) return metricName;
  return metricName.slice(0, metricName.length - (suffix.length + 1));
}

/**
 * `gaugehistogram` / `exponentialhistogram` are the only types whose presence
 * on *either* the member or the family changes the dispatch, so they win over a
 * generic type from the other source.
 */
function pickTypeEvidence(ownType: string, familyType: string): string {
  const SPECIFIC = ["gaugehistogram", "exponentialhistogram"];
  if (SPECIFIC.includes(ownType)) return ownType;
  if (SPECIFIC.includes(familyType)) return familyType;
  return ownType || familyType;
}

/* -------------------------------------------------------------------------- */
/* Rule set A — type resolution                                                */
/* -------------------------------------------------------------------------- */

/**
 * Resolves a stream to a card kind.
 *
 * Family suffixes dispatch on the *name*, not the declared type: OpenObserve
 * writes real metadata only to the base family stream, and its fallback coerces
 * `_bucket`/`_sum`/`_count` streams to `counter` (src/service/stream.rs:198).
 * Routing `X_sum` by that coerced type would yield `sum(rate(X_sum))` instead of
 * the mean pair. Declared type is decisive only for bare names.
 *
 * @param {string} metricName
 * @param {string|undefined} metricType from metrics_meta.metric_type
 * @param {{streamNames?: Set<string>, familyType?: string}} [ctx]
 * @returns {string} one of CARD_KIND
 */
export function resolveCardKind(
  metricName: string,
  metricType: string | undefined,
  ctx?: CardKindContext,
): string {
  const own = lower(metricType);
  const fam = lower(ctx?.familyType);
  const suffix = familySuffixOf(metricName);
  const base = baseNameOf(metricName);

  switch (suffix) {
    case "bucket": {
      const evidence = pickTypeEvidence(own, fam);
      if (evidence === "gaugehistogram") return CARD_KIND.OTHER;
      if (evidence === "exponentialhistogram") return CARD_KIND.EXP_HISTOGRAM_FALLBACK;
      return CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS;
    }

    case "sum": {
      // A `_sum` with a `_count` sibling is half of a summary/histogram mean.
      // An orphan `_sum` is usually monotonic; counter treatment is the best
      // available fallback and matches the backend's own coercion.
      const hasCount = ctx?.streamNames?.has(`${base}_count`);
      return hasCount ? CARD_KIND.MEAN_PAIR : CARD_KIND.COUNTER_RATE;
    }

    case "gsum":
    case "gcount":
      // GaugeHistogram members: gauge treatment, never rated. Unsupported in v1.
      return CARD_KIND.OTHER;

    case "created":
      return CARD_KIND.TIMESTAMP;

    case "count":
    case "total":
      // The fallback coercion only ever produces `counter`, so a declared
      // `gauge` here is real metadata and wins the contradiction.
      return own === "gauge" ? CARD_KIND.GAUGE : CARD_KIND.COUNTER_RATE;

    case "info":
      return CARD_KIND.INFO;

    default:
      if (own === "counter") return CARD_KIND.COUNTER_RATE;
      if (own === "summary") return CARD_KIND.SUMMARY_QUANTILES;
      // A bare name declared as a histogram is the *base* stream of a classic
      // histogram family: its records all live in X_bucket/X_sum/X_count, so it
      // holds no series of its own. Charting `avg()` over it yields a confident,
      // permanently-empty gauge card — worse than admitting we cannot chart it.
      // (Phantom suppression normally removes these before they ever reach a
      // card; this is the backstop for when it cannot.)
      if (own === "histogram" || own === "exponentialhistogram" || own === "gaugehistogram") {
        return CARD_KIND.OTHER;
      }
      return CARD_KIND.GAUGE;
  }
}

/* -------------------------------------------------------------------------- */
/* PromQL construction                                                         */
/* -------------------------------------------------------------------------- */

/** The four matchers PromQL defines. */
type PromqlOperator = "=" | "!=" | "=~" | "!~";

const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Narrows an arbitrary string to a PromQL operator. */
function isPromqlOperator(op: string): op is PromqlOperator {
  return op === "=" || op === "!=" || op === "=~" || op === "!~";
}

/** Escapes a PromQL double-quoted string literal. */
function escapePromqlString(value: unknown): string {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

/**
 * Builds a PromQL selector. This is the ONLY place a metric name or a filter
 * value is embedded into a query.
 *
 * Always emits the `{__name__="…"}` form rather than interpolating the metric
 * name as a bare identifier: OpenObserve stream-name normalization strips only
 * `[^a-zA-Z0-9_:]`, so a name may begin with a digit, which is not a valid
 * PromQL identifier. The engine resolves the name from the `__name__` matcher
 * (src/promql/src/engine.rs:357).
 *
 * Matchers are emitted in deterministic (sorted) order so an equal filter set
 * always produces a byte-identical query — that is what makes the preview
 * cache key stable.
 *
 * @param {string} metricName
 * @param {Array<{label: I18nText, value: string, operator?: string, group?: number, negate?: boolean}>|Record<string,string>} [filters]
 * @param {Record<string,string>} [extraMatchers] appended verbatim as `=` matchers
 * @returns {string} e.g. `{__name__="http_requests_total",job="api"}`; OR groups give `(sel1 or sel2)`
 */
export function buildSelector(
  metricName: string,
  filters?: FiltersArg,
  extraMatchers?: Record<string, string>,
): string {
  if (!metricName) throw new Error("buildSelector: metricName is required");

  const selectors = selectorBranches(normalizeMatchers(filters, extraMatchers)).map(
    (branch) =>
      `{__name__="${escapePromqlString(metricName)}"${branch
        .map((f) => `,${f.label}${f.operator}"${escapePromqlString(f.value)}"`)
        .join("")}}`,
  );
  return selectors.length === 1 ? selectors[0] : `(${selectors.join(" or ")})`;
}

/** The OR branches of a normalized filter list, in the order the builder renders them; throws past the branch cap. */
function selectorBranches(matchers: NormalizedMatcher[]): NormalizedMatcher[][] {
  const compiled = compileLabelFilters(
    matchers.map((m) => ({ ...m, label: String(m.label), op: m.operator })),
  );
  if (!compiled.ok) {
    throw new Error(`buildSelector: filters expand to ${compiled.branchCount} selectors`);
  }
  return compiled.branches.map((branch) =>
    branch.map((m) => ({ label: raw(m.label), operator: m.op, value: m.value })),
  );
}

const compareMatchers = (a: NormalizedMatcher, b: NormalizedMatcher) =>
  a.label === b.label ? a.value.localeCompare(b.value) : a.label.localeCompare(b.label);

const UNION_SELECTOR = String.raw`\{(?:[^{}"]|"(?:[^"\\]|\\.)*")*\}`;
const UNION = String.raw`\(${UNION_SELECTOR}(?: or ${UNION_SELECTOR})+\)`;
const UNION_RANGE_CALL = new RegExp(
  String.raw`(\w+)\(([^(),"]*,\s*)?(${UNION})(\[[^\]]+\](?:\s*@\s*end\(\))?)\)`,
  "g",
);
const BARE_UNION = new RegExp(UNION, "g");

/** Parenthesised unless it already fills a whole argument, where `or` cannot bind wrongly. */
const unionIn = (expr: string, at: number, length: number, parts: string[]): string => {
  const before = expr.slice(0, at).trimEnd().at(-1);
  const after = expr.slice(at + length).trimStart()[0];
  const whole = [undefined, "(", ","].includes(before) && [undefined, ")", ","].includes(after);
  return whole ? parts.join(" or ") : `(${parts.join(" or ")})`;
};

/** Moves range calls inside `buildSelector` unions (`rate((a or b)[w])` does not parse) and drops redundant union parens. */
export function distributeUnionRanges(expr: string): string {
  // Skips the backtracking regexes on the union-free queries most cards run.
  if (!expr.includes("} or {")) return expr;
  const distributed = expr.replace(
    UNION_RANGE_CALL,
    (match, fn: string, lead: string | undefined, union: string, range: string, at: number) => {
      const branches = union.match(new RegExp(UNION_SELECTOR, "g")) ?? [];
      const calls = branches.map((sel) => `${fn}(${lead ?? ""}${sel}${range})`);
      return unionIn(expr, at, match.length, calls);
    },
  );
  return distributed.replace(BARE_UNION, (match, at: number) =>
    unionIn(distributed, at, match.length, match.match(new RegExp(UNION_SELECTOR, "g")) ?? []),
  );
}

/**
 * Validates a filter list and puts it in canonical order.
 *
 * The single place matchers are vetted and ordered, because two renderers
 * consume them: `buildSelector` writes the `{__name__="x",…}` form the preview
 * queries use, and `builderLabelsOf` writes the `{label, op, value}` records the
 * panel editor's PromQL builder stores. Sharing this step is what keeps the two
 * from drifting apart.
 *
 * @param {Array<{label: I18nText, value: string, operator?: string, group?: number, negate?: boolean}>|Record<string,string>} [filters]
 * @param {Record<string,string>} [extraMatchers] appended as `=` matchers
 * @returns {Array<{label: I18nText, operator: string, value: string, group?: number, negate?: boolean}>}
 */
function normalizeMatchers(
  filters?: FiltersArg,
  extraMatchers?: Record<string, string>,
): NormalizedMatcher[] {
  const list: FilterInput[] = [];
  if (Array.isArray(filters)) {
    list.push(...filters);
  } else if (filters && typeof filters === "object") {
    for (const [label, value] of Object.entries(filters)) {
      list.push({ label: raw(label), value });
    }
  }
  if (extraMatchers && typeof extraMatchers === "object") {
    for (const [label, value] of Object.entries(extraMatchers)) {
      list.push({ label: raw(label), value });
    }
  }

  return list
    .filter((f) => f && f.label)
    .map((f) => {
      const label = String(f.label);
      if (!LABEL_NAME_RE.test(label)) {
        // Rejected here rather than silently dropped: a dropped matcher would
        // render unfiltered data with no indication.
        throw new Error(`buildSelector: invalid label name "${label}"`);
      }
      const operator = f.operator ?? "=";
      if (!isPromqlOperator(operator)) {
        throw new Error(`buildSelector: invalid operator "${operator}"`);
      }
      const matcher: NormalizedMatcher = {
        label: raw(label),
        operator,
        value: String(f.value ?? ""),
      };
      if ((f.group ?? 0) > 0) matcher.group = f.group;
      if (f.negate) matcher.negate = true;
      return matcher;
    })
    .sort(compareMatchers);
}

/**
 * The same matchers as `buildSelector`, in the shape the panel editor's PromQL
 * builder persists (`fields.promql_labels`).
 *
 * Values are handed over RAW: the query modeller escapes them itself when it
 * renders, so escaping here would double it.
 *
 * @returns {Array<{label: I18nText, op: string, value: string, group?: number, negate?: boolean}>}
 */
export function builderLabelsOf(filters?: FiltersArg): PromqlLabelMatcher[] {
  return normalizeMatchers(filters).map(({ label, operator, value, group, negate }) => {
    const matcher: PromqlLabelMatcher = { label, op: operator, value };
    if (group) matcher.group = group;
    if (negate) matcher.negate = true;
    return matcher;
  });
}

/**
 * Card kinds whose default query does NOT wrap the selector in `rate()`.
 *
 * Only these can carry the extreme-value guard: `rate()` needs a range-vector
 * SELECTOR, so `rate((a and a > -Inf)[5m])` is not valid PromQL.
 */
const RATE_FREE_KINDS = [CARD_KIND.GAUGE, CARD_KIND.SUMMARY_QUANTILES, CARD_KIND.TIMESTAMP];

/**
 * Does this card kind's default query wrap its selector in `rate()`?
 *
 * The counter, classic-histogram, mean-pair and exponential-histogram kinds all
 * do. It matters because an empty result means something DIFFERENT for them: see
 * `buildPresenceQuery`.
 *
 * @param {string} cardKind one of CARD_KIND
 * @returns {boolean}
 */
export function isRateBasedKind(cardKind: string): boolean {
  return !RATE_FREE_KINDS.includes(cardKind);
}

/**
 * "Does this stream carry ANY sample in the window?" — the question a rate-based
 * card cannot answer about itself.
 *
 * `rate()` needs TWO samples inside its window to compute a delta. One sample
 * yields nothing, and so does a scrape interval longer than the window. So a
 * rate-based card can come back completely empty while its metric is sitting
 * right there in the selected range, fully ingested — and treating that empty
 * result as "this metric has no data" hides the card behind the "With data"
 * filter, whose contract is *"only metrics with data in the selected time
 * range"*. The metric then vanishes from the product: a Prometheus histogram is
 * hit hardest, because its base stream is a metadata-only phantom that carries
 * no series of its own (see `isPhantomBase`), so once `X_bucket`, `X_sum` and
 * `X_count` are each hidden as "empty", the whole histogram renders NO card at
 * all and its data is unreachable from the UI.
 *
 * `count()` rather than the bare selector: presence is a yes/no question, and a
 * raw selector on a high-cardinality metric would drag every series over the
 * wire to answer it. `count()` collapses that to one number per step and is
 * empty only when the window truly holds nothing.
 *
 * @param {string} streamName
 * @param {Array<{label: I18nText, value: string, operator?: string, group?: number, negate?: boolean}>} [filters]
 * @returns {string} PromQL
 */
export function buildPresenceQuery(streamName: string, filters?: FiltersArg): string {
  return `count(${buildSelector(streamName, filters)})`;
}

/**
 * Guards a selector against NaN samples.
 *
 * A float64 sample can be NaN, and NaN propagates: one NaN anywhere in an
 * aggregation's input makes the whole output NaN, so `avg(metric)` charts as a
 * blank card even when almost every series behind it is fine.
 *
 * `x and x > -Inf` drops those samples before they reach the aggregation. It
 * works because every comparison against NaN is false — including `> -Inf`,
 * which every real float, however large or small, satisfies. So the filter
 * passes all genuine samples and only NaN fails it.
 *
 * Applied only as a RETRY, after a plain first query has actually come back
 * all-NaN. Doing it up front would make every query needlessly complex.
 */
function withNanGuard(selector: string): string {
  return `(${selector} and ${selector} > -Inf)`;
}

/* -------------------------------------------------------------------------- */
/* Rate window                                                                 */
/* -------------------------------------------------------------------------- */

/** Serializes whole seconds as a PromQL duration, e.g. 3660 -> "1h1m". */
export function formatPromDuration(totalSeconds: number): string {
  let s = Math.max(1, Math.ceil(Number(totalSeconds) || 0));
  const parts: string[] = [];
  const units: Array<[string, number]> = [
    ["d", 86400],
    ["h", 3600],
    ["m", 60],
    ["s", 1],
  ];
  for (const [suffix, size] of units) {
    const n = Math.floor(s / size);
    if (n > 0) {
      parts.push(`${n}${suffix}`);
      s -= n * size;
    }
  }
  return parts.join("") || "1s";
}

/**
 * Step size for a query_range, in seconds.
 * @param {number} rangeSeconds end - start
 * @param {number} [maxDataPoints] roughly the chart's pixel width, capped
 */
export function computeStepSeconds(
  rangeSeconds: number,
  maxDataPoints: number = MAX_DATA_POINTS,
): number {
  const points = Math.min(
    MAX_DATA_POINTS,
    Math.max(1, Math.round(Number(maxDataPoints) || MAX_DATA_POINTS)),
  );
  const range = Math.max(0, Number(rangeSeconds) || 0);
  return Math.max(MIN_STEP_SECONDS, Math.ceil(range / points));
}

/** The query_range handler's `promql::MAX_DATA_POINTS`, not this module's card cap `MAX_DATA_POINTS`. */
const PROMQL_SERVER_MAX_POINTS = 256;

/** `promql::round_step` (src/promql/src/lib.rs), on a step in microseconds. */
function roundPromqlStepMicros(step: number): number {
  const second = 1_000_000;
  const whole = step >= second ? step - (step % second) : step;
  if (whole === 0) return 15 * second;
  if (whole > 60 * second) return whole - (whole % (60 * second));
  if (whole > 10 * second) return whole - (whole % (5 * second));
  return whole;
}

/** The step, in seconds, the query_range handler picks when a request sends none. */
export function defaultPromqlStepSeconds(rangeMicros: number): number {
  // Integer division as in the handler, then its 1s MINIMAL_INTERVAL floor.
  const range = Math.max(0, Number(rangeMicros) || 0);
  const step = roundPromqlStepMicros(Math.trunc(range / PROMQL_SERVER_MAX_POINTS));
  return Math.max(step, 1_000_000) / 1_000_000;
}

/** Cadences metrics are commonly exported at, in seconds; a measured interval snaps to the nearest. */
const COMMON_EXPORT_INTERVALS = [1, 5, 10, 15, 30, 60, 120, 300, 600];

/** Windows the export-interval probe counts samples over, in seconds; the wider one only for sparse metrics. */
export const EXPORT_INTERVAL_PROBE_WINDOWS = [600, 3600];

/** One instant query: the most samples any series of the stream holds in the window. */
export function buildExportIntervalQuery(streamName: string, windowSeconds: number): string {
  return `max(count_over_time(${buildSelector(streamName)}[${formatPromDuration(windowSeconds)}]))`;
}

/** The interval `count` samples in the window imply, snapped to a common cadence; null when unmeasurable. */
export function snapExportInterval(windowSeconds: number, count: number): number | null {
  // One sample gives no spacing, and a cadence far past the scale is not one alignment can serve.
  if (!Number.isFinite(count) || count < 2 || !(windowSeconds > 0)) return null;
  const measured = windowSeconds / count;
  const widest = COMMON_EXPORT_INTERVALS[COMMON_EXPORT_INTERVALS.length - 1];
  if (measured > widest * 1.5) return null;
  const distance = (interval: number) => Math.abs(Math.log(measured / interval));
  return COMMON_EXPORT_INTERVALS.reduce((best, interval) =>
    distance(interval) < distance(best) ? interval : best,
  );
}

/** The range-based step raised to a multiple of the export interval, so every step holds the same number of samples; unaligned when that multiple would pass the range. */
export function computeAlignedStepSeconds(
  rangeSeconds: number,
  maxDataPoints: number = MAX_DATA_POINTS,
  exportIntervalSeconds = 0,
): number {
  const step = computeStepSeconds(rangeSeconds, maxDataPoints);
  if (!(exportIntervalSeconds > 0)) return step;
  // Raising the step only lowers the point count, so MAX_DATA_POINTS still holds; past the range nothing would draw.
  const aligned = Math.ceil(step / exportIntervalSeconds) * exportIntervalSeconds;
  return aligned > Math.max(0, Number(rangeSeconds) || 0) ? step : aligned;
}

/**
 * The rate window `[W]`.
 *
 * `W = max(4 * cadence, step + cadence)`, with `cadence = max(scrape, export)`
 * and the export-aligned step.
 *
 * Both terms are floors, and each covers a different failure:
 *
 *   - `step + scrape` keeps consecutive windows touching. A window shorter than
 *     the step would leave gaps between the points we ask for, so samples
 *     falling in a gap would be silently dropped from the chart.
 *   - `4 * scrape` guarantees the window can actually hold the two samples
 *     `rate()` needs to compute a delta. Against a slowly-scraped target a
 *     window sized only by the step often contains one sample, or none, and
 *     `rate()` yields nothing — the panel renders empty.
 *
 * This is deliberately the same window OpenObserve's panels resolve
 * `$__rate_interval` to (see usePanelVariableSubstitution), so a card and the
 * panel you land on when you click it smooth the metric identically instead of
 * disagreeing — 4m on the card, 1m in the editor.
 *
 * @returns {string} a PromQL duration, e.g. "4m"
 */
function rateWindowSeconds(
  rangeSeconds: number,
  maxDataPoints: number,
  scrapeIntervalSeconds: number,
  exportIntervalSeconds = 0,
): number {
  // A measured cadence slower than the configured one is the one two samples must fit.
  const cadence = Math.max(scrapeIntervalSeconds, exportIntervalSeconds);
  const step = computeAlignedStepSeconds(rangeSeconds, maxDataPoints, exportIntervalSeconds);
  return Math.max(4 * cadence, step + cadence);
}

export function computeRateWindow(
  rangeSeconds: number,
  maxDataPoints: number = MAX_DATA_POINTS,
  scrapeIntervalSeconds: number = DEFAULT_SCRAPE_INTERVAL_SECONDS,
  exportIntervalSeconds = 0,
): string {
  return formatPromDuration(
    rateWindowSeconds(rangeSeconds, maxDataPoints, scrapeIntervalSeconds, exportIntervalSeconds),
  );
}

/**
 * Widened `[W]`s to RETRY a rate query with, after the standard window came
 * back empty on a metric that demonstrably has samples in the range.
 *
 * The standard window is sized from the org's CONFIGURED scrape interval, and
 * that setting is a claim, not a measurement. An app exporting OTLP metrics
 * every 60s under an org that says `scrape_interval: 15` gets a `[1m]` window
 * that almost never holds the two samples `rate()` needs — so every rate-based
 * card reports "too few samples" while the data sits fully ingested in the
 * selected range.
 *
 * The true cadence is unknown at this point (all that is known is that it is
 * wider than roughly half the window that just failed), so the retries
 * escalate geometrically: 4x, then 16x. Two rounds cover two orders of
 * magnitude of mismatch for at most two extra queries, and only on cards
 * already known to be in this state.
 *
 * Capped at half the range: rate over a window wider than that is one global
 * average masquerading as a trend, and a cadence so slow that two samples do
 * not fit in half the range could never chart as a rate anyway — at that point
 * the "too few samples" card is the honest answer.
 *
 * @returns {string[]} PromQL durations, each strictly wider than the last and
 *   than the standard window; empty when the cap leaves no room to widen.
 */
export function computeWidenedRateWindows(
  rangeSeconds: number,
  maxDataPoints: number = MAX_DATA_POINTS,
  scrapeIntervalSeconds: number = DEFAULT_SCRAPE_INTERVAL_SECONDS,
  exportIntervalSeconds = 0,
): string[] {
  const base = rateWindowSeconds(
    rangeSeconds,
    maxDataPoints,
    scrapeIntervalSeconds,
    exportIntervalSeconds,
  );
  const cap = Math.floor(Math.max(0, Number(rangeSeconds) || 0) / 2);
  const widths: number[] = [];
  for (const factor of [4, 16]) {
    const w = Math.min(base * factor, cap);
    if (w > base && w > (widths[widths.length - 1] ?? 0)) widths.push(w);
    // The cap absorbed this rung; the next factor would only repeat it.
    if (base * factor >= cap) break;
  }
  return widths.map(formatPromDuration);
}

/**
 * The rate window to hand to a PANEL, as opposed to one we execute ourselves.
 *
 * A card preview needs a concrete window: the explorer calls the search API
 * directly and nothing substitutes variables for it, so `computeRateWindow`
 * resolves one from the range and the card's point count.
 *
 * A panel is different. The dashboards already define `$__rate_interval`
 * (usePanelVariableSubstitution: `max(interval + scrape, 4 * scrape)`, where
 * `interval` is the PANEL's step when it sets no Step Value), every PromQL query goes
 * through the substitution on its way to the backend, and the PromQL builder's
 * own `rate()` operation defaults to exactly this token. Hand over the variable
 * and let the panel resolve it against its own range and step.
 */
export const PANEL_RATE_WINDOW = "$__rate_interval";

/** The window used when a caller supplies no time context. */
const DEFAULT_RATE_WINDOW = formatPromDuration(4 * DEFAULT_SCRAPE_INTERVAL_SECONDS);

/**
 * Samples a `quantile_over_time` window should contain before its percentiles
 * mean anything.
 *
 * The rate window is sized for `rate()`, which needs two samples — 4 x scrape is
 * plenty. A quantile is a different question: over 4 samples, p90 lands at index
 * 0.9 x 3 = 2.7 and p99 at 2.97, so both interpolate between the same top pair
 * and draw as one line. That is the whole reason percentiles looked broken.
 */
export const MIN_PERCENTILE_SAMPLES = 20;

/**
 * The `[w]` for a `quantile_over_time`, in a card the explorer executes itself.
 *
 * Three bounds, in order of who wins when:
 *  - FLOOR, the rate window itself: it already guarantees consecutive evaluation
 *    points leave no gaps, and a quantile can never want LESS data than a rate.
 *    This dominates at long ranges, where the step is already large — there the
 *    two windows coincide.
 *  - TARGET `MIN_PERCENTILE_SAMPLES x max(scrape, export)`: enough samples to separate the
 *    percentiles. This dominates at short ranges, where the step is at its floor.
 *  - CAP `range / 4`: a window near the width of the view returns one global
 *    quantile per series and flattens the chart. Keeping four windows across the
 *    view leaves visible variation. Never allowed to undercut the FLOOR.
 *
 * @returns {string} a PromQL duration, e.g. "5m"
 */
export function computePercentileWindow(
  rangeSeconds: number,
  maxDataPoints: number = MAX_DATA_POINTS,
  scrapeIntervalSeconds: number = DEFAULT_SCRAPE_INTERVAL_SECONDS,
  exportIntervalSeconds = 0,
): string {
  const floor = rateWindowSeconds(
    rangeSeconds,
    maxDataPoints,
    scrapeIntervalSeconds,
    exportIntervalSeconds,
  );
  const target = MIN_PERCENTILE_SAMPLES * Math.max(scrapeIntervalSeconds, exportIntervalSeconds);
  const cap = Math.max(floor, Math.max(0, Number(rangeSeconds) || 0) / 4);
  return formatPromDuration(Math.min(Math.max(floor, target), cap));
}

/**
 * The percentile window to hand to a PANEL — the `$__rate_interval` counterpart
 * for `quantile_over_time`, resolved by usePanelVariableSubstitution against the
 * panel's own range and step. Same reasoning as `PANEL_RATE_WINDOW`.
 */
export const PANEL_PERCENTILE_WINDOW = "$__percentile_interval";

/** The percentile window used when a caller supplies no time context. */
const DEFAULT_PERCENTILE_WINDOW = formatPromDuration(
  MIN_PERCENTILE_SAMPLES * DEFAULT_SCRAPE_INTERVAL_SECONDS,
);

/* -------------------------------------------------------------------------- */
/* Rule set B — unit inference                                                 */
/* -------------------------------------------------------------------------- */

function lookupSegment(segment: string | undefined): UnitRule | null {
  if (!segment) return null;
  for (const rule of UNIT_RULES) {
    if (rule.match.includes(segment)) return rule;
  }
  return null;
}

/**
 * Name-based unit inference.
 *
 * Probes the last two underscore segments, nearest-to-end first. `_total`,
 * `_sum`, `_bucket` and `_gsum` take their unit segment from the one *before*
 * the suffix; `_count`/`_gcount` deliberately do not look back at all.
 *
 * @param {string} metricName
 * @param {{rated?: boolean}} [opts]
 * @returns {string} canonical unit id
 */
export function inferUnit(metricName: string, opts?: { rated?: boolean }): string {
  const rated = !!opts?.rated;
  const parts = segmentsOf(metricName);
  const last = parts[parts.length - 1];

  let candidates: Array<string | undefined>;
  if (last === "count" || last === "gcount") {
    candidates = []; // counts events, never the observed quantity
  } else if (LOOKBACK_SUFFIXES.includes(last)) {
    candidates = [parts[parts.length - 2]];
  } else {
    candidates = [parts[parts.length - 1], parts[parts.length - 2]];
  }

  for (const segment of candidates) {
    const rule = lookupSegment(segment);
    if (rule) return rated ? rule.rated : rule.unit;
  }
  return rated ? DEFAULT_UNIT.rated : DEFAULT_UNIT.unit;
}

/** Normalizes a declared unit onto a canonical id, or null if unrecognized. */
export function normalizeDeclaredUnit(declaredUnit: string | undefined): string | null {
  const raw = typeof declaredUnit === "string" ? declaredUnit.trim() : "";
  if (!raw) return null;
  return DECLARED_UNIT_ALIASES[raw.toLowerCase()] ?? null;
}

/** Applies the rated mapping to an observation unit. */
function rateUnit(observationUnit: string): string {
  return RATED_BY_OBSERVATION[observationUnit] ?? "count-per-sec";
}

/** Canonical unit id -> `{ unit, unitCustom }` for a panel's config. */
export function toO2Unit(canonicalUnit: string): O2Unit {
  return O2_UNIT_MAP[canonicalUnit] ?? { unit: "numbers", unitCustom: null };
}

/**
 * Resolves the unit for a card: declared unit (normalized) beats name
 * inference; a counter's observation unit is then converted through the rated
 * mapping.
 */
function resolveUnit(
  metricName: string,
  cardKind: string,
  declaredUnit: string | undefined,
): string {
  // `_created` is seconds-since-epoch by definition, whatever anyone declared.
  if (cardKind === CARD_KIND.TIMESTAMP) return "seconds";
  if (cardKind === CARD_KIND.INFO) return "short";

  const suffix = familySuffixOf(metricName);
  const rated =
    cardKind === CARD_KIND.COUNTER_RATE || cardKind === CARD_KIND.EXP_HISTOGRAM_FALLBACK;

  // Count members never inherit a declared/family observation unit: they count
  // events, so a family-declared `seconds` on X_count must still yield count/s.
  const countMember = suffix === "count" || suffix === "gcount";
  if (countMember) {
    return rated ? "count-per-sec" : "short";
  }

  const declared = normalizeDeclaredUnit(declaredUnit);
  if (declared) return rated ? rateUnit(declared) : declared;

  return inferUnit(metricName, { rated });
}

/* -------------------------------------------------------------------------- */
/* Rule set A — query templates and variants                                   */
/* -------------------------------------------------------------------------- */

/**
 * One query of a variant.
 *
 * `expr` is what the card previews with. `builder` is the same query expressed
 * as panel-editor builder state — `{metric, labels, operations}` — so that
 * Select can land the user in Builder mode rather than Custom. It is omitted
 * when the query cannot be expressed in the builder's vocabulary (see
 * `buildVariants`), and the handoff falls back to Custom for the whole variant.
 *
 * The two are NOT the same string: `expr` uses the `{__name__="x"}` selector
 * form (digit-leading stream names are legal in OpenObserve but not as PromQL
 * identifiers), while the builder renders `x{}`. They must stay semantically
 * identical — `metricDefaults.builder.spec.ts` renders every builder descriptor
 * through the real query modeller and diffs it against `expr`.
 */
const q = (expr: string, legendTemplate?: string, builder?: PromqlBuilderQuery): VariantQuery => {
  const out: VariantQuery = { expr: distributeUnionRanges(expr) };
  if (legendTemplate !== undefined) out.legendTemplate = legendTemplate;
  if (builder !== undefined) out.builder = builder;
  return out;
};

/* The builder's operation vocabulary. `operations[0]` is the innermost call. */
const RATE = (window: string): PromqlStep => ({
  id: PromqlStepId.Rate,
  params: [window],
});
const INCREASE = (window: string): PromqlStep => ({
  id: PromqlStepId.Increase,
  params: [window],
});
/** Aggregations take their `by (...)` labels as the LAST param. */
const AGG = (id: PromqlStepId, byLabels: string[] = []): PromqlStep => ({
  id,
  params: [[...byLabels]],
});
const TOPK = (k: number, byLabels: string[] = []): PromqlStep => ({
  id: PromqlStepId.TopK,
  params: [k, [...byLabels]],
});
/** `quantile_over_time(ratio, sel[window])` — params are [ratio, window]. */
const QUANTILE_OVER_TIME = (ratio: number, window: string): PromqlStep => ({
  id: PromqlStepId.QuantileOverTime,
  params: [ratio, window],
});
const HISTOGRAM_QUANTILE = (ratio: number): PromqlStep => ({
  id: PromqlStepId.HistogramQuantile,
  params: [ratio],
});

const DEFAULT_PERCENTILES = [50, 90, 99];
const GAUGE_PERCENTILES = [50, 75, 90, 95, 99];

/**
 * Internal labels a top-k breakdown must never group by.
 */
function resolveTopkLabel(labels: string[] | undefined): string | null {
  if (!Array.isArray(labels) || labels.length === 0) return null;
  const excluded = new Set(["le", "quantile"]);
  const eligible = labels
    .filter(
      (l) => typeof l === "string" && !l.startsWith("__") && !l.startsWith("_") && !excluded.has(l),
    )
    .sort();
  if (eligible.includes("instance")) return "instance";
  return eligible[0] ?? null;
}

/**
 * Builds the ordered variant list for a card kind. Index 0 is the default.
 * Variants are card-kind aware: info/`_created`/GaugeHistogram cards get none,
 * and an ExponentialHistogram fallback gets only its count line.
 */
function buildVariants(cardKind: string, ctx: BuildVariantsContext): Variant[] {
  const {
    metricName,
    base,
    sel,
    rawSel,
    countSel,
    w,
    pw,
    labels,
    unit,
    builderLabels,
    builderSafe,
  } = ctx;

  /**
   * Builder state for one query, or `undefined` when this variant cannot be
   * expressed in the builder's vocabulary — which is the case whenever the
   * NaN guard has rewritten the selector into `(x and x > -Inf)`.
   */
  const b = (metric: string, operations: PromqlStep[]): PromqlBuilderQuery | undefined =>
    builderSafe ? { metric, labels: builderLabels, operations } : undefined;

  switch (cardKind) {
    case CARD_KIND.GAUGE:
      return [
        {
          id: "avg",
          footerLabel: "avg",
          labelKey: "metrics.explorer.variants.average",
          queries: [q(`avg(${sel})`, metricName, b(metricName, [AGG(PromqlStepId.Avg)]))],
          chartType: "line",
        },
        {
          id: "sum",
          footerLabel: "sum",
          labelKey: "metrics.explorer.variants.sum",
          queries: [q(`sum(${sel})`, metricName, b(metricName, [AGG(PromqlStepId.Sum)]))],
          chartType: "line",
        },
        {
          id: "minmax",
          footerLabel: "min / max",
          labelKey: "metrics.explorer.variants.minMax",
          queries: [
            q(`min(${sel})`, "min", b(metricName, [AGG(PromqlStepId.Min)])),
            q(`max(${sel})`, "max", b(metricName, [AGG(PromqlStepId.Max)])),
          ],
          chartType: "line",
        },
        {
          id: "stddev",
          footerLabel: "stddev",
          labelKey: "metrics.explorer.variants.stddev",
          queries: [q(`stddev(${sel})`, metricName, b(metricName, [AGG(PromqlStepId.Stddev)]))],
          chartType: "line",
        },
        {
          id: "percentiles",
          footerLabel: "percentiles",
          labelKey: "metrics.explorer.variants.percentiles",
          // A query per OFFERED percentile, not per default-checked one. The
          // dialog builds its checkboxes from `availablePercentiles`, and
          // `resolveVariant` narrows these queries down to the checked set — so
          // any percentile without a query here is a checkbox that silently does
          // nothing (or worse, empties the subset and falls back to all of them).
          //
          // Percentiles OVER TIME, not across series. `quantile(φ, v)` aggregates
          // the series present at each timestamp, so on a single-series gauge —
          // the common case — p50, p90 and p99 all collapse onto the raw value
          // and the tile draws one line under three legends. `quantile_over_time`
          // asks the question a gauge actually poses ("what was the p99 of this
          // signal over the last [w]?") and stays meaningful at any series count.
          //
          // Built from `rawSel`: a range vector needs a SELECTOR, so the guarded
          // `(x and x > -Inf)` form cannot carry a range. See `rawSel`'s doc.
          //
          // `pw`, NOT `w`: the rate window is sized for rate()'s two-sample need
          // and leaves a quantile with too few samples to separate. See
          // MIN_PERCENTILE_SAMPLES.
          queries: GAUGE_PERCENTILES.map((p) =>
            q(
              `quantile_over_time(${p / 100}, ${rawSel}[${pw}])`,
              `p${p}`,
              b(metricName, [QUANTILE_OVER_TIME(p / 100, pw)]),
            ),
          ),
          chartType: "line",
          // Checked by default; the other offered percentiles start unchecked.
          options: { percentiles: [...DEFAULT_PERCENTILES] },
          availablePercentiles: [...GAUGE_PERCENTILES],
        },
      ];

    case CARD_KIND.COUNTER_RATE: {
      // Annotated: the literal entries all carry `labelKey`, so without this TS
      // narrows the element type and rejects the data-derived `label` pushed below.
      const variants: Variant[] = [
        {
          id: "rate-sum",
          footerLabel: "sum(rate)",
          labelKey: "metrics.explorer.variants.rateSum",
          queries: [
            q(
              `sum(rate(${sel}[${w}]))`,
              metricName,
              b(metricName, [RATE(w), AGG(PromqlStepId.Sum)]),
            ),
          ],
          chartType: "line",
        },
        {
          id: "rate-avg",
          footerLabel: "avg(rate)",
          labelKey: "metrics.explorer.variants.rateAvg",
          queries: [
            q(
              `avg(rate(${sel}[${w}]))`,
              metricName,
              b(metricName, [RATE(w), AGG(PromqlStepId.Avg)]),
            ),
          ],
          chartType: "line",
        },
        {
          id: "increase",
          footerLabel: "sum(increase)",
          labelKey: "metrics.explorer.variants.increase",
          queries: [
            q(
              `sum(increase(${sel}[${w}]))`,
              metricName,
              b(metricName, [INCREASE(w), AGG(PromqlStepId.Sum)]),
            ),
          ],
          chartType: "line",
          // increase() over a window is a count, not a rate.
          unit: unit === "count-per-sec" ? "short" : undefined,
        },
      ];
      const topkLabel = resolveTopkLabel(labels);
      if (topkLabel) {
        variants.push({
          id: "topk",
          // Displayed on the card, but stays English: it names the PromQL the
          // card runs (`topk(5) by <label>`) plus a raw metric label name — the
          // same reason `raw("avg by quantile")` below is not translated.
          footerLabel: raw(`topk(5) by ${topkLabel}`),
          label: gt("metrics.explorer.variants.topkBy", { label: topkLabel }),
          queries: [
            q(
              `topk(5, sum by (${topkLabel}) (rate(${sel}[${w}])))`,
              `{${topkLabel}}`,
              b(metricName, [RATE(w), AGG(PromqlStepId.Sum, [topkLabel]), TOPK(5)]),
            ),
          ],
          chartType: "line",
        });
      }
      return variants;
    }

    case CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS:
      return [
        {
          id: "heatmap",
          footerLabel: "heatmap",
          labelKey: "metrics.explorer.variants.heatmap",
          queries: [
            q(
              `sum by (le) (rate(${sel}[${w}]))`,
              "{le}",
              b(metricName, [RATE(w), AGG(PromqlStepId.Sum, ["le"])]),
            ),
          ],
          chartType: "heatmap",
          // A histogram heatmap carries TWO units, and this is the one for the
          // CELLS: `rate(X_bucket)` is observations per second, whatever the
          // observation happens to be. The `le` axis keeps the observation unit
          // and rides separately on `bucketUnit`.
          unit: "count-per-sec",
        },
        {
          id: "percentiles",
          footerLabel: "percentiles",
          labelKey: "metrics.explorer.variants.percentiles",
          queries: DEFAULT_PERCENTILES.map((p) =>
            q(
              `histogram_quantile(${p / 100}, sum by (le) (rate(${sel}[${w}])))`,
              `p${p}`,
              b(metricName, [RATE(w), AGG(PromqlStepId.Sum, ["le"]), HISTOGRAM_QUANTILE(p / 100)]),
            ),
          ),
          chartType: "line",
          options: { percentiles: [...DEFAULT_PERCENTILES] },
          availablePercentiles: [...DEFAULT_PERCENTILES],
        },
        {
          id: "count-rate",
          footerLabel: raw("sum(rate) of count"),
          labelKey: "metrics.explorer.variants.rateOfCount",
          queries: [
            q(
              `sum(rate(${countSel}[${w}]))`,
              `${base}_count`,
              // Reads the sibling count stream, not the card's own bucket
              // stream — so the editor must land on that stream too.
              b(`${base}_count`, [RATE(w), AGG(PromqlStepId.Sum)]),
            ),
          ],
          chartType: "line",
          unit: "count-per-sec",
        },
      ];

    case CARD_KIND.EXP_HISTOGRAM_FALLBACK:
      // The flattened exponential-histogram buckets are currently corrupt
      // (XOR bucket bounds, non-cumulative counts, no +Inf bucket), so the
      // heatmap and percentile paths must stay closed here — including in the
      // function dialog.
      return [
        {
          id: "count-rate",
          footerLabel: raw("sum(rate) of count"),
          labelKey: "metrics.explorer.variants.rateOfCount",
          queries: [
            q(
              `sum(rate(${countSel}[${w}]))`,
              `${base}_count`,
              // Reads the sibling count stream, not the card's own stream — so
              // the editor must land on that stream too.
              b(`${base}_count`, [RATE(w), AGG(PromqlStepId.Sum)]),
            ),
          ],
          chartType: "line",
          unit: "count-per-sec",
        },
      ];

    case CARD_KIND.MEAN_PAIR:
      return [
        {
          id: "mean",
          footerLabel: "avg",
          labelKey: "metrics.explorer.variants.average",
          queries: [
            q(
              `sum(rate(${sel}[${w}])) / sum(rate(${countSel}[${w}]))`,
              metricName,
              // No builder state: this divides one vector by another, and the
              // builder's binary ops only take a scalar operand. Selecting this
              // card hands off in Custom mode.
              undefined,
            ),
          ],
          chartType: "line",
        },
        {
          id: "count-rate",
          footerLabel: raw("sum(rate) of count"),
          labelKey: "metrics.explorer.variants.rateOfCount",
          queries: [
            q(
              `sum(rate(${countSel}[${w}]))`,
              `${base}_count`,
              // Reads the sibling count stream, not the card's own stream — so
              // the editor must land on that stream too.
              b(`${base}_count`, [RATE(w), AGG(PromqlStepId.Sum)]),
            ),
          ],
          chartType: "line",
          unit: "count-per-sec",
        },
      ];

    case CARD_KIND.SUMMARY_QUANTILES:
      return [
        {
          id: "avg-quantiles",
          footerLabel: raw("avg by quantile"),
          // Averaging pre-computed quantiles across targets is NOT statistically
          // mergeable. The copy says "avg of reported quantiles" and the pXX
          // vocabulary is deliberately withheld — that is reserved for
          // histogram_quantile.
          labelKey: "metrics.explorer.variants.avgReportedQuantiles",
          queries: [
            q(
              `avg by (quantile) (${sel})`,
              "{quantile}",
              b(metricName, [AGG(PromqlStepId.Avg, ["quantile"])]),
            ),
          ],
          chartType: "line",
        },
        {
          id: "raw-quantiles",
          footerLabel: raw("raw quantiles"),
          labelKey: "metrics.explorer.variants.reportedQuantilesRaw",
          // {quantile} alone would duplicate legend names across targets.
          queries: [q(sel, "{instance} {quantile}", b(metricName, []))],
          chartType: "line",
        },
      ];

    case CARD_KIND.OTHER: {
      const suffix = familySuffixOf(metricName);

      // GaugeHistogram `_bucket`: a handoff-only bucket line. Buckets are
      // snapshots, so no rate().
      if (suffix === "bucket") {
        return [
          {
            id: "buckets",
            footerLabel: "buckets",
            labelKey: "metrics.explorer.variants.buckets",
            queries: [
              q(`sum by (le) (${sel})`, "{le}", b(metricName, [AGG(PromqlStepId.Sum, ["le"])])),
            ],
            chartType: "line",
            previewable: false,
          },
        ];
      }

      // GaugeHistogram `_gsum`/`_gcount`: plain gauge treatment, never rated.
      if (suffix === "gsum" || suffix === "gcount") {
        return [
          {
            id: "avg",
            footerLabel: "avg",
            labelKey: "metrics.explorer.variants.average",
            queries: [q(`avg(${sel})`, metricName, b(metricName, [AGG(PromqlStepId.Avg)]))],
            chartType: "line",
          },
        ];
      }

      // A histogram-family base stream. Its series live in the derived streams,
      // so there is nothing here to chart or hand off.
      return [];
    }

    case CARD_KIND.TIMESTAMP:
      return [
        {
          id: "avg",
          footerLabel: "avg",
          labelKey: "metrics.explorer.variants.average",
          queries: [q(`avg(${sel})`, metricName, b(metricName, [AGG(PromqlStepId.Avg)]))],
          chartType: "line",
        },
      ];

    case CARD_KIND.INFO:
      return [
        {
          id: "count",
          footerLabel: "count",
          labelKey: "metrics.explorer.variants.countOfSeries",
          // An info metric carries its payload in its LABELS; the value is
          // always 1. Charting the value would therefore draw a flat line at 1
          // for every such metric — true, and useless. What carries information
          // is how MANY of them there are: `count(kube_pod_container_info)` is
          // the number of containers, and its shape over time is what you want.
          queries: [q(`count(${sel})`, "count", b(metricName, [AGG(PromqlStepId.Count)]))],
          chartType: "line",
        },
        {
          id: "series",
          footerLabel: "series",
          labelKey: "metrics.explorer.variants.seriesLabels",
          // The label sets themselves. Not previewable: a card renders through
          // ECharts, which does not draw a table at all — and there is no room
          // for one at 120px anyway. Reachable from the ⚙ dialog, and the
          // drill-in then opens it in the editor, where there IS room.
          queries: [q(sel, "", b(metricName, []))],
          chartType: "table",
          previewable: false,
        },
      ];

    default:
      return [];
  }
}

/** At most this many labels get value counts: each one costs the server a scan. */
export const BREAKDOWN_LABEL_LIMIT = 15;

/** How many values a capped breakdown keeps, ranked over `window`: a duration, or `$__range` for a panel. */
interface BreakdownCap {
  topk: number;
  /** Absent: a per-step `topk`, cheap enough for a tile per label. */
  window?: string;
}

/** Labels a breakdown never groups by — the same set `resolveTopkLabel` skips. */
const NON_BREAKDOWN_LABELS = new Set(["le", "quantile"]);

/** Card kinds with no measure worth splitting: `_created` timestamps and `other`. */
export function supportsBreakdown(cardKind: string): boolean {
  return cardKind !== CARD_KIND.TIMESTAMP && cardKind !== CARD_KIND.OTHER;
}

/** Breakdown labels, alphabetical; `alsoOn` keeps only labels both operands carry. */
export function breakdownLabelsOf(labels: string[] | undefined, alsoOn?: string[]): string[] {
  if (!Array.isArray(labels)) return [];
  const other = alsoOn ? new Set(alsoOn) : null;
  return labels
    .filter(
      (l) =>
        typeof l === "string" &&
        LABEL_NAME_RE.test(l) &&
        !l.startsWith("_") &&
        !NON_BREAKDOWN_LABELS.has(l) &&
        (!other || other.has(l)),
    )
    .sort();
}

const BREAKDOWN_TITLE_KEYS: Record<string, I18nKey> = {
  [CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS]: "metrics.explorer.detail.breakdown.titleP90",
  [CARD_KIND.COUNTER_RATE]: "metrics.explorer.detail.breakdown.titleRate",
  [CARD_KIND.EXP_HISTOGRAM_FALLBACK]: "metrics.explorer.detail.breakdown.titleRate",
  [CARD_KIND.GAUGE]: "metrics.explorer.detail.breakdown.titleAvg",
  [CARD_KIND.MEAN_PAIR]: "metrics.explorer.detail.breakdown.titleAvg",
  [CARD_KIND.SUMMARY_QUANTILES]: "metrics.explorer.detail.breakdown.titleMedian",
  [CARD_KIND.INFO]: "metrics.explorer.detail.breakdown.titleCount",
};

/** The breakdown chart's title, naming the measure `buildBreakdownQuery` charts for the kind. */
export function breakdownTitleKey(cardKind: string): I18nKey {
  return BREAKDOWN_TITLE_KEYS[cardKind] ?? "metrics.explorer.detail.breakdown.titleAvg";
}

/** A classic histogram charts p90, as a heatmap per label value is unreadable; null if unbuildable. */
export function buildBreakdownQuery(
  cardKind: string,
  ctx: {
    metricName: string;
    filters?: FiltersArg;
    rateWindow?: string;
    applyNanGuard?: boolean;
  },
  label: string,
  cap?: BreakdownCap,
): string | null {
  if (!supportsBreakdown(cardKind) || !LABEL_NAME_RE.test(label)) return null;

  const { metricName, filters } = ctx;
  const w = ctx.rateWindow || DEFAULT_RATE_WINDOW;
  const guarded = !!ctx.applyNanGuard && RATE_FREE_KINDS.includes(cardKind);
  const guard = guarded ? withNanGuard : (selector: string) => selector;
  const sel = buildSelector(metricName, filters);
  const countSel = () => buildSelector(`${baseNameOf(metricName)}_count`, filters);

  let expr: string;
  switch (cardKind) {
    case CARD_KIND.GAUGE:
      expr = `avg by (${label}) (${guard(sel)})`;
      break;
    case CARD_KIND.COUNTER_RATE:
      expr = `sum by (${label}) (rate(${sel}[${w}]))`;
      break;
    case CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS:
      expr = `histogram_quantile(0.9, sum by (le, ${label}) (rate(${sel}[${w}])))`;
      break;
    case CARD_KIND.MEAN_PAIR:
      expr = `sum by (${label}) (rate(${sel}[${w}])) / sum by (${label}) (rate(${countSel()}[${w}]))`;
      break;
    case CARD_KIND.SUMMARY_QUANTILES:
      expr = `avg by (${label}) (${guard(buildSelector(metricName, filters, { quantile: "0.5" }))})`;
      break;
    case CARD_KIND.INFO:
      expr = `count by (${label}) (${sel})`;
      break;
    case CARD_KIND.EXP_HISTOGRAM_FALLBACK:
      expr = `sum by (${label}) (rate(${countSel()}[${w}]))`;
      break;
    default:
      return null;
  }
  const distributed = distributeUnionRanges(expr);
  if (!cap) return distributed;
  const { topk, window } = cap;
  return window
    ? keepRanked(distributed, label, buildBreakdownRank(cardKind, ctx, label, { topk, window }))
    : `topk(${topk}, ${distributed})`;
}

/** The `cap.topk` values of `label` busiest over the whole window, ranked once at its end by the kind's measure. */
export function buildBreakdownRank(
  cardKind: string,
  ctx: { metricName: string; filters?: FiltersArg; rateWindow?: string },
  label: string,
  cap: BreakdownCap & { window: string },
): string | null {
  if (!supportsBreakdown(cardKind) || !LABEL_NAME_RE.test(label)) return null;
  const filters: FilterInput[] = Array.isArray(ctx.filters)
    ? ctx.filters
    : Object.entries(ctx.filters ?? {}).map(([name, value]) => ({ label: raw(name), value }));
  // Series without the label would otherwise take one of the slots as a group of their own.
  const labelled: FilterInput[] = [...filters, { label: raw(label), operator: "!=", value: "" }];
  const window = rankWindowOf(cap.window, ctx.rateWindow || DEFAULT_RATE_WINDOW);
  const ranged = (selector: string) => `${selector}[${window}] @ end()`;
  const own = ranged(buildSelector(ctx.metricName, labelled));
  const count = ranged(buildSelector(`${baseNameOf(ctx.metricName)}_count`, labelled));

  let measure: string;
  switch (cardKind) {
    case CARD_KIND.GAUGE:
      measure = `avg by (${label}) (avg_over_time(${own}))`;
      break;
    case CARD_KIND.SUMMARY_QUANTILES:
      measure = `avg by (${label}) (avg_over_time(${ranged(buildSelector(ctx.metricName, labelled, { quantile: "0.5" }))}))`;
      break;
    case CARD_KIND.COUNTER_RATE:
      measure = `sum by (${label}) (increase(${own}))`;
      break;
    case CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS: {
      const inf = { label: raw("le"), operator: "=~", value: "[+]?[Ii]nf" };
      measure = `sum by (${label}) (increase(${ranged(buildSelector(ctx.metricName, [...labelled, inf]))}))`;
      break;
    }
    case CARD_KIND.MEAN_PAIR:
    case CARD_KIND.EXP_HISTOGRAM_FALLBACK:
      measure = `sum by (${label}) (increase(${count}))`;
      break;
    case CARD_KIND.INFO:
      measure = `count by (${label}) (last_over_time(${own}))`;
      break;
    default:
      return null;
  }
  return distributeUnionRanges(`topk(${cap.topk}, ${measure})`);
}

interface HeatmapQueryContext {
  metricName: string;
  filters?: FilterInput[];
  rateWindow?: string;
}

/** Seconds in a duration as `formatPromDuration` writes it ("1h4m"); 0 for anything else. */
function promDurationSeconds(duration: string): number {
  if (!/^(\d+[dhms])+$/.test(duration)) return 0;
  const size: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };
  return [...duration.matchAll(/(\d+)([dhms])/g)].reduce(
    (sum, [, n, unit]) => sum + Number(n) * size[unit],
    0,
  );
}

/** Never shorter than the rate window: a range holding one sample has no increase, and `and` would drop every value. */
function rankWindowOf(window: string, rateWindow: string): string {
  const seconds = promDurationSeconds(window);
  return seconds ? formatPromDuration(Math.max(seconds, promDurationSeconds(rateWindow))) : window;
}

/** `expr` narrowed to the values `rank` keeps; uncapped when no rank could be built. */
function keepRanked(expr: string, label: string, rank: string | null): string {
  return rank ? `(${expr}) and on (${label}) ${rank}` : expr;
}

/** A classic histogram's buckets split by `label`, one heatmap per value; `cap` keeps the values busiest over the window. */
export function buildHeatmapBreakdownQuery(
  ctx: HeatmapQueryContext,
  label: string,
  cap?: { topk: number; windowSeconds: number },
): string | null {
  if (!LABEL_NAME_RE.test(label)) return null;
  const w = ctx.rateWindow || DEFAULT_RATE_WINDOW;
  const expr = distributeUnionRanges(
    `sum by (le, ${label}) (rate(${buildSelector(ctx.metricName, ctx.filters)}[${w}]))`,
  );
  if (!cap) return expr;
  // A character class, not `\+`: PromQL strings reject the escape. OTLP writes the bound as "inf".
  const total = buildSelector(ctx.metricName, [
    ...(ctx.filters ?? []),
    { label: raw("le"), operator: "=~", value: "[+]?[Ii]nf" },
    // Series without the label would otherwise take one of the slots as a group of their own.
    { label: raw(label), operator: "!=", value: "" },
  ]);
  // `@ end()` ranks once over the whole window: a per-step topk lets rotating bursts in and steady values out.
  // Never shorter than the rate window: a range holding one sample has no increase, and `and` would drop every value.
  const window = formatPromDuration(Math.max(cap.windowSeconds, promDurationSeconds(w)));
  const ranked = `topk(${cap.topk}, sum by (${label}) (increase(${total}[${window}] @ end())))`;
  return distributeUnionRanges(`${expr} and on (${label}) ${ranked}`);
}

/** The heatmap of one value of `label`: the card's own heatmap, narrowed to that value. */
export function buildHeatmapValueQuery(
  ctx: HeatmapQueryContext,
  label: string,
  value: string,
): string | null {
  if (!LABEL_NAME_RE.test(label)) return null;
  const w = ctx.rateWindow || DEFAULT_RATE_WINDOW;
  const sel = buildSelector(ctx.metricName, ctx.filters, { [label]: value });
  return distributeUnionRanges(`sum by (le) (rate(${sel}[${w}]))`);
}

const AGGREGATION_RE = /\b(sum|avg|min|max|count|stddev)\s*(?:by\s*\(([^)]*)\)\s*)?\(/g;

/**
 * One query of the configured function, split into one series per value of `label`.
 *
 * Its input is only the explorer's own variant queries (`getMetricDefaults`), which is why a
 * regex suffices: aggregations there are always prefix `fn(…)` or `fn by (…) (…)`, never
 * `without` or a trailing `by`; label values are double-quoted; and a `topk` only ever wraps the
 * whole expression. Each such aggregation is regrouped by the label: `le` stays, since
 * `histogram_quantile` needs it, and any other grouping goes, as does the `topk` — the breakdown
 * IS the split. A query with no aggregation (`quantile_over_time`) is averaged per value. Null
 * when `label` is not a label name.
 */
export function breakdownQueryOf(
  expr: string,
  label: string,
  opts?: { topk?: number; rank?: string | null },
): string | null {
  if (!LABEL_NAME_RE.test(label)) return null;
  const inner = /^topk\(\s*\d+\s*,\s*([\s\S]*)\)$/.exec(expr.trim())?.[1] ?? expr.trim();

  let split = false;
  // Odd parts are quoted strings, left as they are.
  const parts = inner.split(/("(?:[^"\\]|\\.)*")/);
  const regrouped = parts
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(AGGREGATION_RE, (_, op: string, groups?: string) => {
            split = true;
            const keep = (groups ?? "")
              .split(",")
              .map((g) => g.trim())
              .filter((g) => g === "le");
            return `${op} by (${[...keep, label].join(", ")}) (`;
          }),
    )
    .join("");

  const result = split ? regrouped : `avg by (${label}) (${inner})`;
  if (opts?.rank) return keepRanked(result, label, opts.rank);
  return opts?.topk ? `topk(${opts.topk}, ${result})` : result;
}

/** Footer label shown on the card — explorer UI only, never written to a panel. */
const FOOTER_LABEL = {
  [CARD_KIND.COUNTER_RATE]: "sum(rate)",
  [CARD_KIND.EXP_HISTOGRAM_FALLBACK]: "sum(rate)",
  [CARD_KIND.GAUGE]: "avg",
  [CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS]: "heatmap",
  [CARD_KIND.MEAN_PAIR]: "avg",
  [CARD_KIND.SUMMARY_QUANTILES]: "avg",
  [CARD_KIND.TIMESTAMP]: "avg",
  [CARD_KIND.INFO]: "",
  [CARD_KIND.OTHER]: "",
};

/**
 * The whole rule set, resolved for one metric stream.
 *
 * Queries come back fully resolved: `{F}` and `[W]` are substituted here from
 * `ctx.filters` / `ctx.rateWindow`, so the returned strings are exactly what
 * gets executed and cached. Callers never concatenate PromQL themselves.
 *
 * @param {string} metricName          e.g. "apiserver_request_duration_seconds_bucket"
 * @param {string|undefined} metricType   metrics_meta.metric_type (case-insensitive)
 * @param {string|undefined} declaredUnit metrics_meta.unit (may be "")
 * @param {{
 *   streamNames?: Set<string>,   // feeds the `_sum` sibling check
 *   familyType?: string,         // the family's declared type
 *   filters?: Array<{label: I18nText, value: string, operator?: string}>,
 *   rateWindow?: string,         // PromQL duration; defaults to the 4m floor
 *   percentileWindow?: string,   // quantile_over_time's window; defaults to 20 x scrape
 *   labels?: string[],           // the stream's label names, when known
 *   applyNanGuard?: boolean, // retry mode: guard the selector against NaN samples
 * }} [ctx]
 */
export function getMetricDefaults(
  metricName: string,
  metricType: string | undefined,
  declaredUnit: string | undefined,
  ctx?: MetricDefaultsContext,
) {
  const cardKind = resolveCardKind(metricName, metricType, ctx);
  const base = baseNameOf(metricName);
  const filters = ctx?.filters ?? [];
  const w = ctx?.rateWindow || DEFAULT_RATE_WINDOW;
  const pw = ctx?.percentileWindow || DEFAULT_PERCENTILE_WINDOW;

  const supportsNanGuard = RATE_FREE_KINDS.includes(cardKind);
  const guarded = !!ctx?.applyNanGuard && supportsNanGuard;
  const guard = guarded ? withNanGuard : (selector: string) => selector;

  const rawSel = buildSelector(metricName, filters);
  const sel = guard(rawSel);
  const baseSel = guard(buildSelector(base, filters));
  const countSel = buildSelector(`${base}_count`, filters);

  const unit = resolveUnit(metricName, cardKind, declaredUnit);
  const o2 = toO2Unit(unit);

  const variants = buildVariants(cardKind, {
    metricName,
    base,
    sel,
    rawSel,
    baseSel,
    countSel,
    w,
    pw,
    labels: ctx?.labels,
    unit,
    builderLabels: builderLabelsOf(filters),
    // The NaN guard rewrites the selector into `(x and x > -Inf)`, which the
    // builder cannot express — so a guarded re-query carries no builder state
    // and would hand off in Custom mode. In practice the handoff always asks
    // for the unguarded variant; this is the belt to that braces.
    builderSafe: !guarded,
  });

  const defaultVariant = variants[0] ?? null;
  // `_gsum`/`_gcount` are the one OTHER shape we can still chart honestly (as a
  // gauge). Everything else that lands in OTHER — a GaugeHistogram `_bucket`, a
  // histogram-family base stream — gets the placeholder instead of a chart.
  const otherSuffix = familySuffixOf(metricName);
  const unsupported =
    cardKind === CARD_KIND.OTHER && otherSuffix !== "gsum" && otherSuffix !== "gcount";
  const previewable = !!defaultVariant && defaultVariant.previewable !== false && !unsupported;

  const chartType = previewable ? (defaultVariant?.chartType ?? "line") : "none";

  return {
    type: cardKind,
    cardKind,
    supportsNanGuard,
    typeFilterBucket: TYPE_FILTER_BUCKET[cardKind] ?? "other",
    baseName: base,

    unit,
    o2Unit: o2.unit,
    o2UnitCustom: o2.unitCustom,
    // A histogram carries two units: the `le` axis is the observation unit,
    // while cell intensity is count/s. config.unit alone cannot carry both.
    bucketUnit: cardKind === CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS ? unit : null,

    defaultQuery: previewable ? (defaultVariant?.queries[0]?.expr ?? "") : "",
    chartType,
    previewable,
    unsupported,

    footerLabel: FOOTER_LABEL[cardKind] ?? "",
    legendTemplate: defaultVariant?.queries?.[0]?.legendTemplate ?? "",

    // Variant-level ⚙ availability. `_created` and GaugeHistogram cards have
    // nothing meaningful to reconfigure. Info cards now do: count of series (the
    // default) or the label table itself.
    configurable:
      cardKind !== CARD_KIND.TIMESTAMP && cardKind !== CARD_KIND.OTHER && variants.length > 1,

    variants,
  };
}

/**
 * Re-resolves a variant (default or a persisted ⚙ override) against a fresh
 * filter set / rate window, applying any `options.percentiles` selection.
 *
 * @returns {{variant: object, queries: Array<{expr,legendTemplate,builder}>, chartType: string, unit: string} | null}
 */
export function resolveVariant(
  defaults: ResolvedVariantSource,
  variantId: string,
  options?: { percentiles?: number[] },
) {
  const variant = defaults.variants.find((v) => v.id === variantId) ?? defaults.variants[0] ?? null;
  if (!variant) return null;

  let queries = variant.queries;
  const picked = options?.percentiles ?? variant.options?.percentiles;
  if (Array.isArray(picked) && picked.length && variant.options?.percentiles) {
    // Percentile sets are a checkbox group; rebuild from the variant's full set
    // so an override that selects a subset keeps the same query shape.
    const wanted = new Set(picked.map(Number));
    const subset = variant.queries.filter((query) => {
      const m = /^p(\d+)$/.exec(query.legendTemplate ?? "");
      return m ? wanted.has(Number(m[1])) : true;
    });
    // Never let the set go empty — the dialog prevents unchecking the last one,
    // but a stale persisted override could still arrive empty.
    if (subset.length) queries = subset;
  }

  return {
    variant,
    queries,
    chartType: variant.chartType ?? defaults.chartType,
    unit: variant.unit ?? defaults.unit,
    // The card footer must name the function actually IN EFFECT, not the
    // card-kind default.
    footerLabel: variant.footerLabel ?? defaults.footerLabel,
  };
}
