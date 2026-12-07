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

import { BREAKDOWN_EMPTY_VALUE } from "@/utils/logs/constants";
import { compareBreakdownCategories } from "@/utils/logs/breakdownOrder";
import {
  NO_VALUE_TEXT,
  TOPK_K,
  VALUES_LIMIT,
  binEdgeValue,
  isIdName,
  type DrillDownBinSpec,
  type DrillDownCandidate,
  type DurationUnit,
  type TogetherPair,
} from "./drilldownSql";
import type {
  DrillDownBin,
  DrillDownEpochUnit,
  DrillDownHistogramBucket,
  DrillDownPreset,
  DrillDownRange,
  DrillDownRow,
  DrillDownSides,
  DrillDownTogether,
  DrillDownValue,
} from "./types";

export const NO_VALUE_LABEL = NO_VALUE_TEXT;
/** Synthetic row that ranks log patterns like a field; never pinned or filterable by SQL. */
export const PATTERNS_FIELD = "__patterns";
const MAX_VALUES_PER_ROW = 8;
const TOGETHER_MIN_LIFT = 0.1;
const TOGETHER_MAX_PAIRS = 3;
const TOGETHER_MIN_JOINT_RATIO = 0.8;

interface TopkEntry {
  value: string;
  count: number;
}

/** One field's aggregates on one side; for a sampled side, over its sample rows. */
export interface SideFieldStats {
  n: number;
  count: number;
  coverage: number;
  topk: TopkEntry[];
  /** The top-k list hit its limit before any reconciliation, so absent values are unknown. */
  topkFull?: boolean;
  median: number | null;
  p90: number | null;
  p99: number | null;
  min: number | null;
  max: number | null;
}

interface SideBatchResult {
  n: number;
  stats: Record<string, SideFieldStats>;
}

export const toNumber = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Numeric summaries of a stats row; aliases are positional: c{i}, m{i}, q{i}, r{i}, lo{i}, hi{i}. */
export const parseSideBatch = (
  row: Record<string, unknown> | undefined,
  fields: DrillDownCandidate[],
): SideBatchResult => {
  const src = row ?? {};
  const n = toNumber(src.n) ?? 0;
  const stats: Record<string, SideFieldStats> = {};
  fields.forEach((f, i) => {
    const count = toNumber(src[`c${i}`]) ?? 0;
    stats[f.name] = {
      n,
      count,
      coverage: n > 0 ? count / n : 0,
      topk: [],
      topkFull: false,
      median: toNumber(src[`m${i}`]),
      p90: toNumber(src[`q${i}`]),
      p99: toNumber(src[`r${i}`]),
      min: toNumber(src[`lo${i}`]),
      max: toNumber(src[`hi${i}`]),
    };
  });
  return { n, stats };
};

type SampleRow = Record<string, unknown>;

/** The text a sampled value is counted under; filters and Seen together match on it. */
const sampleValueKey = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
};

const isPresent = (value: unknown): boolean => value !== null && value !== undefined;

// Linear between closest ranks, as approx_percentile_cont is.
const quantile = (sorted: number[], q: number): number | null => {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
};

/** One field's stats over a side's sample rows, in the shape the exact aggregates had. */
export const sampleFieldStats = (
  rows: SampleRow[],
  field: string,
  kind: DrillDownCandidate["kind"],
): SideFieldStats => {
  const n = rows.length;
  let count = 0;
  const tally = new Map<string, number>();
  const numbers: number[] = [];
  for (const row of rows) {
    const value = row[field];
    if (!isPresent(value)) continue;
    count++;
    if (kind === "numeric") {
      const num = toNumber(value);
      if (num !== null) numbers.push(num);
    } else {
      const key = sampleValueKey(value);
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
  }
  const ranked = [...tally]
    .map(([value, c]) => ({ value, count: c }))
    .sort((x, y) => y.count - x.count || x.value.localeCompare(y.value));
  numbers.sort((x, y) => x - y);
  return {
    n,
    count,
    coverage: n > 0 ? count / n : 0,
    topk: ranked.slice(0, TOPK_K),
    topkFull: ranked.length > TOPK_K,
    median: quantile(numbers, 0.5),
    p90: quantile(numbers, 0.9),
    p99: quantile(numbers, 0.99),
    min: numbers.length > 0 ? numbers[0] : null,
    max: numbers.length > 0 ? numbers[numbers.length - 1] : null,
  };
};

/** Bucket counts of a side's sample under shared edges, as `{ b, c }` rows for parseBins. */
export const sampleBinCounts = (
  rows: SampleRow[],
  field: string,
  spec: DrillDownBinSpec,
): { b: number; c: number }[] => {
  const counts = new Array<number>(Math.max(1, spec.count)).fill(0);
  const width = spec.count > 1 ? (spec.hi - spec.lo) / spec.count : 1;
  for (const row of rows) {
    const v = toNumber(row[field]);
    if (v === null) continue;
    const x = spec.log ? Math.log10(v + 1) : v;
    const b =
      spec.count > 1 ? Math.min(spec.count - 1, Math.max(0, Math.floor((x - spec.lo) / width))) : 0;
    counts[Number.isFinite(b) ? b : 0]++;
  }
  return counts.map((c, b) => ({ b, c })).filter((r) => r.c > 0);
};

const isTrue = (value: unknown): boolean => value === true || value === 1 || value === "true";

/** A side's top values from buildValuesSql; the NULL group is the field's missing rows. */
export const parseValueRows = (rows: Record<string, unknown>[], n: number): SideFieldStats => {
  let missing = 0;
  const topk: TopkEntry[] = [];
  for (const row of rows) {
    const count = toNumber(row.c);
    if (count === null) continue;
    const absent = row.value === null || row.value === undefined;
    // Only the nv marker tells the NULL group from a stored "(no value)"; rows without it fall back to the text.
    const isNull = row.nv === undefined ? absent || row.value === NO_VALUE_TEXT : isTrue(row.nv);
    if (isNull) missing += count;
    else topk.push({ value: absent ? "" : String(row.value), count });
  }
  // Without the NULL group among the top values its count is unknown, so the field reads as present.
  const count = Math.max(0, n - missing);
  return {
    n,
    count,
    coverage: n > 0 ? count / n : 0,
    topk,
    topkFull: rows.length >= VALUES_LIMIT,
    median: null,
    p90: null,
    p99: null,
    min: null,
    max: null,
  };
};

/** Rows of a two-sided query split by their `series` tag. */
export const splitSeries = (
  rows: Record<string, unknown>[],
): { selection: Record<string, unknown>[]; baseline: Record<string, unknown>[] } => ({
  selection: rows.filter((r) => r.series === "selection"),
  baseline: rows.filter((r) => r.series === "baseline"),
});

/** Both sides' top values from buildValuesCompareSql; every row carries both side totals. */
export const parseValueCompareRows = (
  rows: Record<string, unknown>[],
): { selection: SideFieldStats; baseline: SideFieldStats } => {
  const ns = toNumber(rows[0]?.ns) ?? 0;
  const nb = toNumber(rows[0]?.nb) ?? 0;
  const split = splitSeries(rows);
  // Both sides were counted for every ranked value, so a ranked value missing on a side has none there.
  return {
    selection: { ...parseValueRows(split.selection, ns), topkFull: false },
    baseline: { ...parseValueRows(split.baseline, nb), topkFull: false },
  };
};

interface ShareLookup {
  count: number | null;
  share: number | null;
  below?: number;
}

const lookupShare = (stats: SideFieldStats, raw: string | null): ShareLookup => {
  const n = stats.n;
  if (raw === null) {
    const count = Math.max(0, n - stats.count);
    return { count, share: n > 0 ? count / n : 0 };
  }
  const hit = stats.topk.find((e) => e.value === raw);
  if (hit) return { count: hit.count, share: n > 0 ? hit.count / n : 0 };
  if (!(stats.topkFull ?? stats.topk.length >= TOPK_K)) return { count: 0, share: 0 };
  const minCount = Math.min(...stats.topk.map((e) => e.count));
  return { count: null, share: null, below: n > 0 ? minCount / n : 0 };
};

const relDiff = (x: number | null, y: number | null): number => {
  if (x === null || y === null) return 0;
  const denom = Math.abs(x) + Math.abs(y);
  return denom === 0 ? 0 : Math.abs(x - y) / denom;
};

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

const sortKey = (v: DrillDownValue): number =>
  Math.max(v.selectionShare ?? v.selectionBelow ?? 0, v.baselineShare ?? v.baselineBelow ?? 0);

/** Every value of the union with its shares, unsorted. */
const buildValues = (
  selection: SideFieldStats,
  baseline: SideFieldStats | null,
): DrillDownValue[] => {
  const raws: (string | null)[] = [];
  const seen = new Set<string>();
  for (const e of [...selection.topk, ...(baseline?.topk ?? [])]) {
    if (!seen.has(e.value)) {
      seen.add(e.value);
      raws.push(e.value);
    }
  }
  const hasMissing =
    selection.n - selection.count > 0 || (baseline !== null && baseline.n - baseline.count > 0);
  if (hasMissing) raws.push(null);

  return raws.map((raw) => {
    const s = lookupShare(selection, raw);
    const v: DrillDownValue = {
      value: raw === null ? NO_VALUE_LABEL : raw,
      raw,
      selectionCount: s.count,
      baselineCount: null,
      selectionShare: s.share,
      baselineShare: null,
    };
    if (s.below !== undefined) v.selectionBelow = s.below;
    if (baseline) {
      const b = lookupShare(baseline, raw);
      v.baselineCount = b.count;
      v.baselineShare = b.share;
      if (b.below !== undefined) v.baselineBelow = b.below;
    }
    return v;
  });
};

const categoricalScore = (
  values: DrillDownValue[],
  selection: SideFieldStats,
  baseline: SideFieldStats,
): number => {
  let sum = 0;
  for (const v of values) sum += Math.abs((v.selectionShare ?? 0) - (v.baselineShare ?? 0));
  return clamp01(Math.max(0.5 * sum, Math.abs(selection.coverage - baseline.coverage)));
};

const numericScore = (selection: SideFieldStats, baseline: SideFieldStats): number =>
  clamp01(
    Math.max(
      Math.abs(selection.coverage - baseline.coverage),
      relDiff(selection.median, baseline.median),
      relDiff(selection.p90, baseline.p90),
    ),
  );

// Seconds from 2000-01-01 to 2100-01-01; a value in this span at some tick size is a timestamp.
const EPOCH_FROM_S = 946_684_800;
const EPOCH_TO_S = 4_102_444_800;
const EPOCH_TICKS: [DrillDownEpochUnit, number][] = [
  ["epoch_s", 1],
  ["epoch_ms", 1e3],
  ["epoch_us", 1e6],
  ["epoch_ns", 1e9],
];

/** The epoch unit a numeric field's values sit in, from its median and p90; null for plain numbers. */
export const epochUnitOf = (stats: SideFieldStats): DrillDownEpochUnit | null => {
  const values = [stats.median, stats.p90].filter((v): v is number => v !== null);
  if (values.length === 0) return null;
  for (const [unit, tick] of EPOCH_TICKS) {
    if (values.every((v) => v / tick >= EPOCH_FROM_S && v / tick <= EPOCH_TO_S)) return unit;
  }
  return null;
};

const ID_VALUE = /^([0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** IDs by name, or values that are mostly hex or UUIDs. */
export const isIdLike = (field: string, values: DrillDownValue[]): boolean => {
  if (isIdName(field)) return true;
  const raws = values.map((v) => v.raw).filter((v): v is string => v !== null && v !== "");
  return raws.length >= 3 && raws.filter((v) => ID_VALUE.test(v)).length / raws.length >= 0.8;
};

/** Merges a field's two sides; pass baseline null when nothing is compared. */
export const buildRow = (
  candidate: DrillDownCandidate,
  selection: SideFieldStats,
  baseline: SideFieldStats | null,
): DrillDownRow => {
  const row: DrillDownRow = {
    field: candidate.name,
    kind: candidate.kind,
    score: null,
    selectionCoverage: selection.coverage,
    baselineCoverage: baseline ? baseline.coverage : null,
    values: [],
    bins: [],
    binsLoading: false,
    pinned: candidate.pinned,
    numericCapable: candidate.numericType,
  };
  const labels = candidate.valueLabels;
  if (candidate.unit) row.unit = candidate.unit;
  if (candidate.kind === "numeric") {
    row.selectionMedian = selection.median;
    row.baselineMedian = baseline ? baseline.median : null;
    if (baseline) row.score = numericScore(selection, baseline);
    if (!row.unit) {
      const epoch = epochUnitOf(selection.n > 0 ? selection : (baseline ?? selection));
      if (epoch) row.unit = epoch;
    }
    if (row.unit?.startsWith("epoch_") || isIdLike(row.field, [])) row.lowSignal = true;
    return row;
  }
  const values = buildValues(selection, baseline);
  if (baseline) row.score = categoricalScore(values, selection, baseline);
  row.values = values.sort((a, b) => sortKey(b) - sortKey(a)).slice(0, MAX_VALUES_PER_ROW);
  if (labels) {
    row.values = row.values.map((v) =>
      v.raw !== null && labels[v.raw] !== undefined ? { ...v, label: labels[v.raw] } : v,
    );
  }
  if (isIdLike(row.field, row.values)) row.lowSignal = true;
  return row;
};

const shownDistinct = (row: DrillDownRow): number =>
  row.values.filter((v) => v.raw !== null && (v.selectionShare ?? 0) > 0).length;

const browseGroup = (row: DrillDownRow, distinct: Map<string, number> | undefined): number => {
  if (row.kind === "numeric") return 1;
  const d = distinct?.get(row.field) ?? shownDistinct(row);
  return d >= 2 && d < TOPK_K ? 0 : 2;
};

const hasNoCoverage = (row: DrillDownRow): boolean =>
  (row.selectionCoverage ?? 0) === 0 && (row.baselineCoverage ?? 0) === 0;

/** `distinct` carries full top-k lengths because rows keep only the leading values; `laidOut` fields already have a panel. */
export const rankRows = (
  rows: DrillDownRow[],
  pinned: string[],
  comparing: boolean,
  distinct?: Map<string, number>,
  laidOut?: ReadonlySet<string>,
): DrillDownRow[] => {
  const pinOrder = new Map(pinned.map((name, i) => [name, i]));
  // A panel already on screen must end in data or "No data", never stay a loading placeholder.
  const kept = rows.filter(
    (r) => r.pinned || pinOrder.has(r.field) || laidOut?.has(r.field) || !hasNoCoverage(r),
  );
  const pinnedRows = kept
    .filter((r) => pinOrder.has(r.field))
    .sort((a, b) => (pinOrder.get(a.field) ?? 0) - (pinOrder.get(b.field) ?? 0));
  const rest = kept.filter((r) => !pinOrder.has(r.field));
  if (comparing) {
    rest.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.field.localeCompare(b.field));
  } else {
    rest.sort(
      (a, b) =>
        browseGroup(a, distinct) - browseGroup(b, distinct) ||
        (b.selectionCoverage ?? 0) - (a.selectionCoverage ?? 0) ||
        a.field.localeCompare(b.field),
    );
  }
  // Stable, so low-signal rows keep their own order behind the rest.
  return [...pinnedRows, ...rest.filter((r) => !r.lowSignal), ...rest.filter((r) => r.lowSignal)];
};

// Trims float artefacts such as 6.000000000000001 from computed edges.
const cleanEdge = (v: number): number => Number(v.toPrecision(12));

export const parseBins = (
  spec: DrillDownBinSpec,
  selectionRows: Record<string, unknown>[],
  baselineRows: Record<string, unknown>[],
  selectionTotal: number,
  baselineTotal: number,
  integer = false,
): DrillDownBin[] => {
  // An integer v lands in bin i when lo + i*w <= v < lo + (i+1)*w, so ceil keeps ">= from AND < to" exact.
  const edge = (v: number) => (integer ? Math.ceil(cleanEdge(v)) : cleanEdge(v));
  const last = spec.count - 1;
  const width = spec.count > 1 ? (spec.hi - spec.lo) / spec.count : 0;
  const counts = (rows: Record<string, unknown>[]): number[] => {
    const out = new Array<number>(spec.count).fill(0);
    for (const r of rows) {
      const b = toNumber(r.b);
      const c = toNumber(r.c);
      if (b === null || c === null) continue;
      const idx = Math.min(spec.count - 1, Math.max(0, Math.floor(b)));
      out[idx] += c;
    }
    return out;
  };
  const sel = counts(selectionRows);
  const base = counts(baselineRows);
  // lo is the exact minimum, so nothing lies below the first bin and it gets a real lower edge.
  const bins = sel.map((c, i) => {
    const bin: DrillDownBin = {
      from: edge(binEdgeValue(spec, spec.lo + i * width)),
      to: edge(binEdgeValue(spec, i === last ? spec.hi : spec.lo + (i + 1) * width)),
      selectionShare: selectionTotal > 0 ? c / selectionTotal : 0,
      baselineShare: baselineTotal > 0 ? base[i] / baselineTotal : 0,
    };
    if (i === last) bin.openEnd = true;
    return bin;
  });
  if (!integer) return bins;
  // Rounded log edges can collapse a bin to nothing; its rows belong to the next bin.
  const merged: DrillDownBin[] = [];
  let carry: DrillDownBin | null = null;
  for (const bin of bins) {
    const next: DrillDownBin = carry
      ? {
          ...bin,
          from: carry.from,
          selectionShare: bin.selectionShare + carry.selectionShare,
          baselineShare: bin.baselineShare + carry.baselineShare,
        }
      : bin;
    if (next.to <= next.from && next.openEnd !== true) carry = next;
    else {
      merged.push(next);
      carry = null;
    }
  }
  // Whole values make each closed bin a run of integers, so label it by its last one.
  return merged.map((b) => (b.openEnd === true ? b : { ...b, last: b.to - 1 }));
};

/** Adds each bin's share of the rows that have the field; shares of all rows sum to coverage. */
export const withFieldShares = (
  bins: DrillDownBin[],
  selectionCoverage: number,
  baselineCoverage: number,
): DrillDownBin[] =>
  bins.map((b) => ({
    ...b,
    selectionFieldShare: selectionCoverage > 0 ? b.selectionShare / selectionCoverage : 0,
    baselineFieldShare: baselineCoverage > 0 ? b.baselineShare / baselineCoverage : 0,
  }));

interface TogetherCandidatePair extends TogetherPair {
  value: string;
  selectionShare: number;
}

/** Top distinct-field values that lean into the selection; candidates need a known raw value. */
export const pickTogetherPairs = (
  rows: DrillDownRow[],
  numericTypeOf: (field: string) => boolean,
): TogetherCandidatePair[] => {
  const best: { lift: number; pair: TogetherCandidatePair }[] = [];
  for (const row of rows) {
    if (row.kind !== "categorical" || row.field === PATTERNS_FIELD) continue;
    let top: { lift: number; pair: TogetherCandidatePair } | null = null;
    for (const v of row.values) {
      if (v.raw === null || v.selectionShare === null) continue;
      const lift = v.selectionShare - (v.baselineShare ?? v.baselineBelow ?? 0);
      if (lift < TOGETHER_MIN_LIFT) continue;
      if (!top || lift > top.lift) {
        top = {
          lift,
          pair: {
            field: row.field,
            raw: v.raw,
            value: v.value,
            numericType: numericTypeOf(row.field),
            selectionShare: v.selectionShare,
          },
        };
      }
    }
    if (top) best.push(top);
  }
  return best
    .sort((a, b) => b.lift - a.lift)
    .slice(0, TOGETHER_MAX_PAIRS)
    .map((b) => b.pair);
};

/** Sample rows that carry every pair, the client-side count the together query used to return. */
export const countTogether = (rows: SampleRow[], pairs: TogetherCandidatePair[]): number =>
  rows.filter((row) =>
    pairs.every((p) => isPresent(row[p.field]) && sampleValueKey(row[p.field]) === p.raw),
  ).length;

export const evaluateTogether = (
  pairs: TogetherCandidatePair[],
  selectionJoint: number,
  selectionTotal: number,
  baselineJoint: number,
  baselineTotal: number,
): DrillDownTogether | null => {
  if (pairs.length < 2 || selectionTotal <= 0) return null;
  const selectionShare = selectionJoint / selectionTotal;
  const minIndividual = Math.min(...pairs.map((p) => p.selectionShare));
  if (selectionShare < TOGETHER_MIN_JOINT_RATIO * minIndividual) return null;
  return {
    pairs: pairs.map((p) => ({ field: p.field, value: p.value, raw: p.raw })),
    selectionShare,
    baselineShare: baselineTotal > 0 ? baselineJoint / baselineTotal : 0,
  };
};

/** histogram() returns UTC strings without a zone suffix. */
const parseHistogramTs = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value === "") return null;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isFinite(ms) ? ms * 1000 : null;
};

export const parseHistogram = (rows: Record<string, unknown>[]): DrillDownHistogramBucket[] => {
  const out: DrillDownHistogramBucket[] = [];
  for (const r of rows) {
    const ts = parseHistogramTs(r.t);
    const count = toNumber(r.c);
    if (ts === null || count === null) continue;
    out.push({ ts, count });
  }
  return out.sort((a, b) => a.ts - b.ts);
};

/** Rows of `t, k, c` into one bucket per time with per-value counts, plus the values in stack order. */
export const parseBreakdownHistogram = (
  rows: Record<string, unknown>[],
): { buckets: DrillDownHistogramBucket[]; series: string[] } => {
  const byTs = new Map<number, DrillDownHistogramBucket>();
  const totals = new Map<string, number>();
  for (const r of rows) {
    const ts = parseHistogramTs(r.t);
    const count = toNumber(r.c);
    if (ts === null || count === null) continue;
    // Missing, null and "" are one empty group, as in the Logs histogram.
    const key = r.k === null || r.k === undefined ? BREAKDOWN_EMPTY_VALUE : String(r.k);
    const bucket = byTs.get(ts) ?? { ts, count: 0, series: {} };
    bucket.count += count;
    bucket.series = { ...bucket.series, [key]: (bucket.series?.[key] ?? 0) + count };
    byTs.set(ts, bucket);
    totals.set(key, (totals.get(key) ?? 0) + count);
  }
  // Uncapped, so every value keeps the colour the Logs histogram gives it.
  const series = [...totals.keys()].sort(compareBreakdownCategories);
  return { buckets: [...byTs.values()].sort((a, b) => a.ts - b.ts), series };
};

const MAX_FILLED_BUCKETS = 10000;

/** The bucket width the server used, µs; null when the response names none. */
export const parseHistogramInterval = (data: unknown): number | null => {
  const seconds = isRecord(data) ? toNumber(data.histogram_interval) : null;
  return seconds !== null && seconds > 0 ? seconds * 1_000_000 : null;
};

/** Zero-fills every bucket across the range, as the Search histogram does, so bars keep one bucket's width. */
export const fillHistogram = (
  buckets: DrillDownHistogramBucket[],
  range: DrillDownRange,
  step: number | null,
): DrillDownHistogramBucket[] => {
  if (step === null || step <= 0 || range.end < range.start) return buckets;
  if ((range.end - range.start) / step > MAX_FILLED_BUCKETS) return buckets;
  // Server buckets sit on a fixed grid, so any returned bucket anchors it.
  const anchor = buckets.length > 0 ? buckets[0].ts : 0;
  const byTs = new Map(buckets.map((b) => [b.ts, b]));
  const broken = buckets.some((b) => b.series !== undefined);
  const out: DrillDownHistogramBucket[] = [];
  const first = anchor + Math.floor((range.start - anchor) / step) * step;
  for (let ts = first; ts <= range.end; ts += step) {
    out.push(byTs.get(ts) ?? (broken ? { ts, count: 0, series: {} } : { ts, count: 0 }));
    byTs.delete(ts);
  }
  for (const bucket of byTs.values()) out.push(bucket);
  return out.sort((a, b) => a.ts - b.ts);
};

/** One side's pattern list; shares are of the logs the extractor analyzed. */
interface PatternsSide {
  total: number;
  patterns: TopkEntry[];
}

export const parsePatternsResponse = (data: unknown): PatternsSide | null => {
  if (!isRecord(data) || !Array.isArray(data.patterns)) return null;
  const stats = isRecord(data.statistics) ? data.statistics : {};
  const total = toNumber(stats.total_logs_analyzed) ?? 0;
  const counts = new Map<string, number>();
  for (const p of data.patterns) {
    if (!isRecord(p)) continue;
    const text = [p.template, p.description].find(
      (t): t is string => typeof t === "string" && t !== "",
    );
    const freq = toNumber(p.frequency);
    if (text === undefined || freq === null) continue;
    counts.set(text, (counts.get(text) ?? 0) + freq);
  }
  if (total <= 0 || counts.size === 0) return null;
  return { total, patterns: [...counts].map(([value, count]) => ({ value, count })) };
};

const lookupPatternShare = (side: PatternsSide, template: string): ShareLookup => {
  const hit = side.patterns.find((e) => e.value === template);
  if (hit) return { count: hit.count, share: hit.count / side.total };
  const listed = side.patterns.reduce((sum, e) => sum + e.count, 0);
  // A list that accounts for every analyzed log proves the template is absent.
  if (listed >= side.total) return { count: 0, share: 0 };
  const minCount = Math.min(...side.patterns.map((e) => e.count));
  return { count: null, share: null, below: minCount / side.total };
};

export const buildPatternsRow = (
  selection: PatternsSide,
  baseline: PatternsSide,
): DrillDownRow | null => {
  if (selection.total <= 0 || baseline.total <= 0) return null;
  const templates = [...new Set([...selection.patterns, ...baseline.patterns].map((e) => e.value))];
  if (templates.length === 0) return null;
  const values = templates.map((template) => {
    const s = lookupPatternShare(selection, template);
    const b = lookupPatternShare(baseline, template);
    const v: DrillDownValue = {
      value: template,
      raw: template,
      selectionCount: s.count,
      baselineCount: b.count,
      selectionShare: s.share,
      baselineShare: b.share,
    };
    if (s.below !== undefined) v.selectionBelow = s.below;
    if (b.below !== undefined) v.baselineBelow = b.below;
    return v;
  });
  let sum = 0;
  for (const v of values) sum += Math.abs((v.selectionShare ?? 0) - (v.baselineShare ?? 0));
  const coverage = (side: PatternsSide) =>
    clamp01(side.patterns.reduce((acc, e) => acc + e.count, 0) / side.total);
  return {
    field: PATTERNS_FIELD,
    kind: "categorical",
    score: clamp01(0.5 * sum),
    selectionCoverage: coverage(selection),
    baselineCoverage: coverage(baseline),
    values: values.sort((a, b) => sortKey(b) - sortKey(a)).slice(0, MAX_VALUES_PER_ROW),
    bins: [],
    binsLoading: false,
    pinned: false,
  };
};

interface RuleWords {
  everythingElse: string;
  notMatching: string;
  faster90: string;
  restOfRange: string;
  /** The before window, e.g. "before selection: 11:02 → 11:12". */
  beforeSelection: (span: string) => string;
  /** The before window would start ahead of the page range. */
  beforeRange: string;
}

export interface RuleInput {
  mode: DrillDownSides["mode"];
  range: DrillDownRange;
  selection: DrillDownRange | null;
  recentMid: number;
  baseFilter: string;
  errorText: string | null;
  slowField: string | null;
  slowThreshold: number | null;
  /** Unit the slow field is stored in, so its threshold reads as a duration. */
  slowUnit?: DurationUnit | null;
  customLabel?: string | null;
  /** The before baseline's window; null when the baseline is the rest of the range. */
  before?: DrillDownRange | null;
  baselineMode?: "rest" | "before";
  /** µs → clock text in the app time zone. */
  time: (us: number) => string;
  words: RuleWords;
}

export const formatCompact = (value: number): string => {
  const abs = Math.abs(value);
  if (abs >= 100_000) {
    return new Intl.NumberFormat(undefined, {
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(value);
  }
  return new Intl.NumberFormat(undefined, {
    maximumFractionDigits: abs >= 100 ? 0 : 2,
  }).format(value);
};

const TO_MICROS: Record<DurationUnit, number> = { ns: 0.001, us: 1, ms: 1_000, s: 1_000_000 };

/** A duration in the largest unit that keeps it at or above 1, e.g. 742300 µs → "742 ms". */
export const formatDuration = (value: number, unit: DurationUnit): string => {
  const us = value * TO_MICROS[unit];
  const abs = Math.abs(us);
  if (abs >= 1_000_000) return `${formatCompact(us / 1_000_000)} s`;
  if (abs >= 1_000) return `${formatCompact(us / 1_000)} ms`;
  if (abs >= 1) return `${formatCompact(us)} µs`;
  return `${formatCompact(us * 1_000)} ns`;
};

/** Human text for both sides of the active split and for every preset the menu can offer. */
export const describeRules = (
  input: RuleInput,
): {
  rule: { selection: string; baseline: string } | undefined;
  presetRules: Partial<Record<DrillDownPreset, string>>;
} => {
  const span = (a: number, b: number) => `${input.time(a)} → ${input.time(b)}`;
  const filter = input.baseFilter.trim();
  const slowPreset = input.slowField === null ? null : `${input.slowField} > p90`;
  const presetRules: Partial<Record<DrillDownPreset, string>> = {};
  if (input.errorText !== null) presetRules.errors = input.errorText;
  if (slowPreset !== null) presetRules.slow = slowPreset;
  if (filter !== "") presetRules.filter = filter;
  if (input.range.end > input.range.start) {
    presetRules.recent = span(input.recentMid, input.range.end);
  }

  const { words } = input;
  let rule: { selection: string; baseline: string } | undefined;
  if (input.mode === "brush" || input.mode === "custom") {
    const window = input.selection ? span(input.selection.start, input.selection.end) : "";
    const custom = input.mode === "custom" ? (input.customLabel ?? "") : "";
    const selection = [custom, window].filter((t) => t !== "").join(" · ");
    let baseline: string;
    if (input.baselineMode === "before") {
      baseline = input.before
        ? words.beforeSelection(span(input.before.start, input.before.end))
        : words.beforeRange;
    } else {
      baseline = custom === "" ? words.restOfRange : words.everythingElse;
    }
    if (selection !== "") rule = { selection, baseline };
  } else if (input.mode === "errors" && input.errorText !== null) {
    rule = { selection: input.errorText, baseline: words.everythingElse };
  } else if (input.mode === "slow" && input.slowField !== null) {
    rule = {
      selection:
        input.slowThreshold !== null && Number.isFinite(input.slowThreshold)
          ? `${input.slowField} > ${
              input.slowUnit
                ? formatDuration(input.slowThreshold, input.slowUnit)
                : formatCompact(input.slowThreshold)
            } (p90)`
          : `${input.slowField} > p90`,
      baseline: words.faster90,
    };
  } else if (input.mode === "filter" && filter !== "") {
    rule = { selection: filter, baseline: words.notMatching };
  } else if (input.mode === "recent") {
    rule = {
      selection: span(input.recentMid, input.range.end),
      baseline: span(input.range.start, input.recentMid),
    };
  }
  return { rule, presetRules };
};
