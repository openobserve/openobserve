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

import { defaultFieldChartKind, type FieldChartKind } from "@/utils/fieldChartKind";
import type {
  DrillDownAnalysisInput,
  DrillDownRange,
  DrillDownFieldKind,
  DrillDownSides,
  DrillDownStreamField,
} from "./types";

export const TOPK_K = 20;
export const BATCH_SIZE = 8;
export const MAX_CANDIDATES = 48;
export const BIN_COUNT = 24;
const SAMPLE_FILTER_MIN = 50;

export interface DrillDownCandidate {
  name: string;
  kind: DrillDownFieldKind;
  /** Schema type is numeric, so text comparisons need a cast. */
  numericType: boolean;
  /** Schema type is an integer, so bin edges round to whole numbers. */
  integerType?: boolean;
  pinned: boolean;
}

/** Shared bin edges for both sides of a numeric field. */
export interface DrillDownBinSpec {
  /** Edges in the bucketed domain (log10(f + 1) when `log`). */
  lo: number;
  hi: number;
  count: number;
  log: boolean;
}

export type DrillDownSideKey = "selection" | "baseline";

const ERROR_LEVEL_FIELDS = [
  "level",
  "severity",
  "severity_text",
  "loglevel",
  "log_level",
  "lvl",
  "status",
];
const ERROR_CODE_FIELDS = [
  "response_code",
  "status_code",
  "http_status_code",
  "http_status",
  "statuscode",
];
const SLOW_FIELDS = [
  "duration",
  "duration_ms",
  "latency",
  "latency_ms",
  "response_time",
  "elapsed",
  "took",
  "request_time",
  "upstream_service_time",
  "x_envoy_upstream_service_time",
];
const ERROR_SEVERITY_NUMBER_FIELDS = ["severity_number", "severitynumber", "severity"];
// OTel SeverityNumber 17..24 is ERROR through FATAL.
const OTEL_ERROR_SEVERITY = 17;
const ERROR_LEVEL_VALUES = ["error", "err", "fatal", "critical", "crit", "alert", "emerg", "panic"];

/** Always double-quotes so names that collide with keywords or carry dots stay valid. */
export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

export const quoteLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;

export const sqlNumber = (value: number): string => (Number.isFinite(value) ? String(value) : "0");

export const isNumericType = (type: string | undefined): boolean =>
  typeof type === "string" && /^(u?int|float|double|decimal)/i.test(type.trim());

const isStringType = (type: string | undefined): boolean =>
  typeof type === "string" && /^(utf8|largeutf8|utf8view|string|varchar|text)$/i.test(type.trim());

export const isIntegerType = (type: string | undefined): boolean =>
  typeof type === "string" && /^u?int/i.test(type.trim());

// match_all-family functions mis-evaluate under IS NOT TRUE on the backend, while NOT handles them.
const FULL_TEXT_FN = /\b(match_all\w*|fuzzy_match_all)\s*\(/i;

export const hasFullTextFunction = (filter: string): boolean => FULL_TEXT_FN.test(filter);

/** ANDs the non-empty predicates, each parenthesized. */
export const andAll = (...parts: string[]): string =>
  parts
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map((p) => `(${p})`)
    .join(" AND ");

const whereClause = (...parts: string[]): string => {
  const where = andAll(...parts);
  return where === "" ? "" : ` WHERE ${where}`;
};

/** The error split as SQL and as the words the compare menu shows. */
export interface ErrorRule {
  sql: string;
  text: string;
}

export const detectErrorRule = (fields: DrillDownStreamField[]): ErrorRule | null => {
  const byLowerName = new Map<string, DrillDownStreamField>();
  for (const f of fields) {
    if (f.label === true || typeof f.name !== "string") continue;
    const key = f.name.toLowerCase();
    if (!byLowerName.has(key)) byLowerName.set(key, f);
  }
  for (const name of ERROR_LEVEL_FIELDS) {
    const f = byLowerName.get(name);
    if (f && isStringType(f.type)) {
      const values = ERROR_LEVEL_VALUES.map(quoteLiteral).join(", ");
      return {
        sql: `lower(CAST(${quoteIdent(f.name)} AS VARCHAR)) IN (${values})`,
        text: `${f.name} ≥ error`,
      };
    }
  }
  for (const name of ERROR_CODE_FIELDS) {
    const f = byLowerName.get(name);
    if (f && isNumericType(f.type)) {
      return { sql: `${quoteIdent(f.name)} >= 500`, text: `${f.name} ≥ 500` };
    }
  }
  for (const name of ERROR_SEVERITY_NUMBER_FIELDS) {
    const f = byLowerName.get(name);
    if (f && isNumericType(f.type)) {
      return {
        sql: `${quoteIdent(f.name)} >= ${OTEL_ERROR_SEVERITY}`,
        text: `${f.name} ≥ ${OTEL_ERROR_SEVERITY}`,
      };
    }
  }
  return null;
};

export const detectErrorPredicate = (fields: DrillDownStreamField[]): string | null =>
  detectErrorRule(fields)?.sql ?? null;

/** Second half of the range is the selection, the first half its baseline. */
export const recentSplit = (range: DrillDownRange): DrillDownRange & { mid: number } => ({
  start: range.start,
  end: range.end,
  mid: range.end - Math.floor((range.end - range.start) / 2),
});

export const detectSlowField = (fields: DrillDownStreamField[]): string | null => {
  const byLowerName = new Map<string, DrillDownStreamField>();
  for (const f of fields) {
    if (f.label === true || typeof f.name !== "string") continue;
    const key = f.name.toLowerCase();
    if (!byLowerName.has(key)) byLowerName.set(key, f);
  }
  for (const name of SLOW_FIELDS) {
    const f = byLowerName.get(name);
    if (f && isNumericType(f.type)) return f.name;
  }
  return null;
};

/** The "slow" preset needs its p90 before the sides exist. */
export const needsSlowThreshold = (input: DrillDownAnalysisInput): boolean =>
  !input.selection && input.preset === "slow" && detectSlowField(input.fields) !== null;

export const buildSlowThresholdSql = (stream: string, field: string, baseFilter: string): string =>
  `SELECT approx_percentile_cont(${quoteIdent(field)}, 0.9) AS p FROM ${quoteIdent(
    stream,
  )}${whereClause(baseFilter)}`;

export const buildSides = (
  input: DrillDownAnalysisInput,
  slowThreshold: number | null = null,
): DrillDownSides => {
  const baseFilter = input.baseFilter.trim();
  if (input.selection) {
    const ts = quoteIdent(input.timestampColumn || "_timestamp");
    const a = sqlNumber(input.selection.start);
    const b = sqlNumber(input.selection.end);
    return {
      mode: "brush",
      common: baseFilter,
      selection: `${ts} >= ${a} AND ${ts} <= ${b}`,
      baseline: `${ts} < ${a} OR ${ts} > ${b}`,
    };
  }
  if (input.preset === "errors") {
    const pred = detectErrorPredicate(input.fields);
    if (pred !== null) {
      return {
        mode: "errors",
        common: baseFilter,
        selection: `(${pred})`,
        baseline: `(${pred}) IS NOT TRUE`,
      };
    }
  }
  if (input.preset === "slow" && slowThreshold !== null && Number.isFinite(slowThreshold)) {
    const field = detectSlowField(input.fields);
    if (field !== null) {
      const pred = `${quoteIdent(field)} > ${sqlNumber(slowThreshold)}`;
      return {
        mode: "slow",
        common: baseFilter,
        selection: pred,
        baseline: `(${pred}) IS NOT TRUE`,
      };
    }
  }
  if (input.preset === "recent" && input.range.end > input.range.start) {
    const ts = quoteIdent(input.timestampColumn || "_timestamp");
    const mid = sqlNumber(recentSplit(input.range).mid);
    return {
      mode: "recent",
      common: baseFilter,
      selection: `${ts} >= ${mid}`,
      baseline: `${ts} < ${mid}`,
    };
  }
  if (input.preset === "filter" && baseFilter !== "") {
    return {
      mode: "filter",
      common: "",
      selection: `(${baseFilter})`,
      baseline: hasFullTextFunction(baseFilter)
        ? `NOT (${baseFilter})`
        : `(${baseFilter}) IS NOT TRUE`,
    };
  }
  return { mode: "none", common: baseFilter, selection: "", baseline: "" };
};

interface SampleProfile {
  present: boolean;
  nonNull: number;
  distinct: number;
  avgLength: number;
}

const sampleString = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return String(value);
};

const profileSamples = (samples: Record<string, unknown>[]): Map<string, SampleProfile> => {
  const acc = new Map<string, { nonNull: number; values: Set<string>; length: number }>();
  for (const row of samples) {
    if (!row || typeof row !== "object") continue;
    for (const [key, value] of Object.entries(row)) {
      if (value === null || value === undefined || value === "") continue;
      const s = sampleString(value);
      let entry = acc.get(key);
      if (!entry) {
        entry = { nonNull: 0, values: new Set(), length: 0 };
        acc.set(key, entry);
      }
      entry.nonNull++;
      entry.values.add(s);
      entry.length += s.length;
    }
  }
  const out = new Map<string, SampleProfile>();
  for (const [key, e] of acc) {
    out.set(key, {
      present: e.nonNull > 0,
      nonNull: e.nonNull,
      distinct: e.values.size,
      avgLength: e.nonNull > 0 ? e.length / e.nonNull : 0,
    });
  }
  return out;
};

/** A histogram needs numeric SQL aggregates, so only numeric schema types honour a numeric choice. */
export const candidateKind = (
  name: string,
  type: string | undefined,
  overrides?: Record<string, FieldChartKind>,
): DrillDownFieldKind => {
  if (!isNumericType(type)) return "categorical";
  return overrides?.[name] ?? defaultFieldChartKind({ name, type });
};

export interface CandidateOptions {
  timestampColumn: string;
  allFieldsName?: string;
  kindOverrides?: Record<string, FieldChartKind>;
}

export const selectCandidateFields = (
  fields: DrillDownStreamField[],
  samples: Record<string, unknown>[],
  pinned: string[],
  options: CandidateOptions,
): DrillDownCandidate[] => {
  const profiles = profileSamples(samples);
  const filterBySamples = samples.length >= SAMPLE_FILTER_MIN;
  const pinnedSet = new Set(pinned);
  const byName = new Map<string, DrillDownStreamField>();
  for (const f of fields) {
    if (f.label === true || typeof f.name !== "string" || f.name === "") continue;
    if (!byName.has(f.name)) byName.set(f.name, f);
  }

  const isDropped = (f: DrillDownStreamField): boolean => {
    const name = f.name;
    if (name === options.timestampColumn || name === "_all") return true;
    if (options.allFieldsName && name === options.allFieldsName) return true;
    if (name.startsWith("_")) return true;
    if (f.ftsKey === true) return true;
    if (filterBySamples) {
      const p = profiles.get(name);
      if (p && p.nonNull > 0) {
        if (p.avgLength > 100) return true;
        if (p.distinct > 50 && p.distinct / p.nonNull > 0.9) return true;
      }
    }
    return false;
  };

  const toCandidate = (name: string): DrillDownCandidate => ({
    name,
    kind: candidateKind(name, byName.get(name)?.type, options.kindOverrides),
    numericType: isNumericType(byName.get(name)?.type),
    integerType: isIntegerType(byName.get(name)?.type),
    pinned: pinnedSet.has(name),
  });

  const pinnedOut = [...new Set(pinned)].filter((n) => n !== "").map(toCandidate);

  const rank = (f: DrillDownStreamField): number => {
    if (f.isInterestingField === true) return 0;
    if (f.isIndexed === true) return 1;
    if (profiles.get(f.name)?.present) return 2;
    return 3;
  };
  const rest = [...byName.values()]
    .filter((f) => !pinnedSet.has(f.name) && !isDropped(f))
    .map((f, i) => ({ f, i, r: rank(f) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map(({ f }) => toCandidate(f.name));

  const room = Math.max(0, MAX_CANDIDATES - pinnedOut.length);
  return [...pinnedOut, ...rest.slice(0, room)];
};

export const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** Predicate for one side; "none" mode puts every row in the selection side. */
export const sidePredicate = (sides: DrillDownSides, side: DrillDownSideKey): string =>
  side === "selection" ? sides.selection : sides.baseline;

/** Aliases are positional within the batch: c{i}, t{i}, m{i}, q{i}, r{i}, lo{i}, hi{i}. */
export const buildBatchSql = (
  stream: string,
  fields: DrillDownCandidate[],
  sides: DrillDownSides,
  side: DrillDownSideKey,
): string => {
  const cols = ["count(*) AS n"];
  fields.forEach((f, i) => {
    const q = quoteIdent(f.name);
    cols.push(`count(${q}) AS c${i}`);
    if (f.kind === "numeric") {
      cols.push(
        `approx_percentile_cont(${q}, 0.5) AS m${i}`,
        `approx_percentile_cont(${q}, 0.9) AS q${i}`,
        `approx_percentile_cont(${q}, 0.99) AS r${i}`,
        `min(${q}) AS lo${i}`,
        `max(${q}) AS hi${i}`,
      );
    } else {
      cols.push(`approx_topk(${q}, ${TOPK_K}) AS t${i}`);
    }
  });
  return `SELECT ${cols.join(", ")} FROM ${quoteIdent(stream)}${whereClause(
    sides.common,
    sidePredicate(sides, side),
  )}`;
};

export interface NumericBounds {
  min: number | null;
  max: number | null;
  p99: number | null;
}

/** Shared edges: min of side mins up to max of side p99 (max when p99 is missing). */
export const computeBinSpec = (sidesBounds: NumericBounds[]): DrillDownBinSpec | null => {
  const mins = sidesBounds.map((b) => b.min).filter((v): v is number => v !== null);
  const highs = sidesBounds
    .map((b) => (b.p99 !== null ? b.p99 : b.max))
    .filter((v): v is number => v !== null);
  if (mins.length === 0 || highs.length === 0) return null;
  const lo = Math.min(...mins);
  const hi = Math.max(...highs);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  if (hi <= lo) return { lo, hi: lo, count: 1, log: false };
  const log = lo >= 0 && hi / Math.max(lo, 1) > 100;
  if (log) return { lo: Math.log10(lo + 1), hi: Math.log10(hi + 1), count: BIN_COUNT, log };
  return { lo, hi, count: BIN_COUNT, log };
};

/** Converts a bucketed-domain edge back to the field's own scale. */
export const binEdgeValue = (spec: DrillDownBinSpec, edge: number): number =>
  spec.log ? Math.pow(10, edge) - 1 : edge;

export const buildBinsSql = (
  stream: string,
  field: string,
  spec: DrillDownBinSpec,
  sides: DrillDownSides,
  side: DrillDownSideKey,
): string => {
  const q = quoteIdent(field);
  const expr = spec.log ? `log10(${q} + 1)` : q;
  const width = spec.count > 1 ? (spec.hi - spec.lo) / spec.count : 1;
  const last = spec.count - 1;
  const bucket =
    spec.count > 1
      ? `LEAST(GREATEST(CAST(floor((${expr} - ${sqlNumber(spec.lo)}) / ${sqlNumber(
          width,
        )}) AS BIGINT), 0), ${last})`
      : "0";
  return `SELECT ${bucket} AS b, count(*) AS c FROM ${quoteIdent(stream)}${whereClause(
    sides.common,
    sidePredicate(sides, side),
    `${q} IS NOT NULL`,
  )} GROUP BY b ORDER BY b`;
};

export interface TogetherPair {
  field: string;
  raw: string;
  numericType: boolean;
}

export const buildTogetherSql = (
  stream: string,
  pairs: TogetherPair[],
  sides: DrillDownSides,
  side: DrillDownSideKey,
): string => {
  const preds = pairs.map((p) => {
    const q = quoteIdent(p.field);
    const lhs = p.numericType ? `CAST(${q} AS VARCHAR)` : q;
    return `${lhs} = ${quoteLiteral(p.raw)}`;
  });
  return `SELECT count(*) AS n FROM ${quoteIdent(stream)}${whereClause(
    sides.common,
    sidePredicate(sides, side),
    ...preds,
  )}`;
};

export const buildHistogramSql = (
  stream: string,
  timestampColumn: string,
  sides: DrillDownSides,
): string =>
  `SELECT histogram(${quoteIdent(timestampColumn || "_timestamp")}) AS t, count(*) AS c FROM ${quoteIdent(
    stream,
  )}${whereClause(sides.common)} GROUP BY t ORDER BY t`;

export const buildPatternsSql = (
  stream: string,
  sides: DrillDownSides,
  side: DrillDownSideKey,
): string =>
  `SELECT * FROM ${quoteIdent(stream)}${whereClause(sides.common, sidePredicate(sides, side))}`;
