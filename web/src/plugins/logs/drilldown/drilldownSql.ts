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
import { SPAN_KIND_MAP } from "@/utils/traces/constants";
import { selectionOverlaps } from "@/utils/logs/drillDownUrl";
import type {
  DrillDownAnalysisInput,
  DrillDownRange,
  DrillDownFieldKind,
  DrillDownSides,
  DrillDownDurationUnit,
  DrillDownStreamField,
  DrillDownUnit,
} from "./types";

export const TOPK_K = 20;
/** Values a logs panel query returns per side; a panel shows only the top few, so more would only slow it. */
export const VALUES_LIMIT = 5;
export const MAX_CANDIDATES = 48;
export const BIN_COUNT = 24;
const SAMPLE_FILTER_MIN = 50;
/** Label of the NULL group; the `nv` marker column, not this text, tells it from a real value. */
export const NO_VALUE_TEXT = "(no value)";

export interface DrillDownCandidate {
  name: string;
  kind: DrillDownFieldKind;
  /** Schema type is numeric, so text comparisons need a cast. */
  numericType: boolean;
  /** Schema type is an integer, so bin edges round to whole numbers. */
  integerType?: boolean;
  pinned: boolean;
  unit?: DrillDownUnit;
  /** Display names for coded values, keyed by raw value. */
  valueLabels?: Record<string, string>;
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
  "http_response_status_code",
  "http_status",
  "statuscode",
];
// Traces copy the span status (0..2) into status_code, so only HTTP-named codes mean HTTP there.
const TRACE_HTTP_CODE_FIELDS = ["http_status_code", "http_response_status_code", "http_status"];
const SPAN_STATUS_FIELD = "span_status";
// Columns the traces schema carries for every span that say nothing about a population.
const TRACE_EXCLUDED_FIELDS = ["start_time", "end_time", "events", "links"];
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

const sqlNumber = (value: number): string => (Number.isFinite(value) ? String(value) : "0");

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
const andAll = (...parts: string[]): string =>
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

export const detectErrorRule = (
  fields: DrillDownStreamField[],
  streamType = "logs",
): ErrorRule | null => {
  const byLowerName = new Map<string, DrillDownStreamField>();
  for (const f of fields) {
    if (f.label === true || typeof f.name !== "string") continue;
    const key = f.name.toLowerCase();
    if (!byLowerName.has(key)) byLowerName.set(key, f);
  }
  const traces = streamType === "traces";
  const spanStatus = byLowerName.get(SPAN_STATUS_FIELD);
  if (spanStatus && isStringType(spanStatus.type)) {
    return {
      sql: `${quoteIdent(spanStatus.name)} = 'ERROR'`,
      text: `${spanStatus.name} = ERROR`,
    };
  }
  if (traces) {
    for (const name of TRACE_HTTP_CODE_FIELDS) {
      const f = byLowerName.get(name);
      if (f && isNumericType(f.type)) {
        return { sql: `${quoteIdent(f.name)} >= 500`, text: `${f.name} ≥ 500` };
      }
    }
    return null;
  }
  for (const name of ERROR_LEVEL_FIELDS) {
    const f = byLowerName.get(name);
    if (f && isStringType(f.type)) {
      const values = ERROR_LEVEL_VALUES.map(quoteLiteral).join(", ");
      return {
        sql: `lower(CAST(${quoteIdent(f.name)} AS VARCHAR)) IN (${values})`,
        text: `${f.name} in ${ERROR_LEVEL_VALUES.join(", ")}`,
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

export const detectErrorPredicate = (
  fields: DrillDownStreamField[],
  streamType = "logs",
): string | null => detectErrorRule(fields, streamType)?.sql ?? null;

/** Unit a duration-like field is stored in, from the stream type and the field's name. */
export const durationUnit = (field: string, streamType: string): DurationUnit | null => {
  const name = field.toLowerCase();
  if (streamType === "traces" && name === "duration") return "us";
  if (/(_|^)(ms|millis|milliseconds)$/.test(name)) return "ms";
  if (/(_|^)(us|micros|microseconds)$/.test(name)) return "us";
  if (/(_|^)(ns|nanos|nanoseconds)$/.test(name)) return "ns";
  if (/(_|^)(s|sec|secs|seconds)$/.test(name)) return "s";
  return null;
};

export type DurationUnit = DrillDownDurationUnit;

// Only names that clearly hold bytes; batch_size or queue_length count items, not bytes.
const BYTES_NAME = [
  /bytes/i,
  /(content|request|response|body)_?length$/i,
  /(body|transfer|file|object|payload|content|message|request|response|segment|blob|disk|memory)_?size$/i,
];
// A name already scaled (size_mb, heap_gib) would read a thousand times too small as bytes.
const SCALED_BYTES = /(^|_)[kmgt]i?b$/i;

/** Unit of a numeric field for display: its duration unit, else bytes for byte-count names. */
export const fieldUnit = (field: string, streamType: string): DrillDownUnit | null =>
  durationUnit(field, streamType) ??
  (!SCALED_BYTES.test(field) && BYTES_NAME.some((re) => re.test(field)) ? "bytes" : null);

/** The part of a window inside the page range; null when none of it is. */
export const selectionInRange = (
  selection: DrillDownRange | null | undefined,
  range: DrillDownRange,
): DrillDownRange | null =>
  selection && selectionOverlaps(selection, range)
    ? {
        start: Math.max(selection.start, range.start),
        // A window end is inclusive while the range end is not.
        end: Math.min(selection.end, range.end - 1),
      }
    : null;

/** Window just before the selection, as long as it, clipped to the page range. */
export const beforeWindow = (
  selection: DrillDownRange,
  range: DrillDownRange,
): DrillDownRange | null => {
  // A selection end is inclusive, so it spans end − start + 1 µs.
  const start = Math.max(range.start, selection.start - (selection.end - selection.start + 1));
  return start < selection.start ? { start, end: selection.start } : null;
};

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
  !selectionInRange(input.selection, input.range) &&
  !input.customSelection?.sql.trim() &&
  input.preset === "slow" &&
  detectSlowField(input.fields) !== null;

/** Brush and heatmap-box selections, with their rest-of-range or before-window baseline. */
const windowSides = (input: DrillDownAnalysisInput, baseFilter: string): DrillDownSides | null => {
  const custom = input.customSelection?.sql.trim() ?? "";
  const brush = selectionInRange(input.selection, input.range);
  if (custom === "" && !brush) return null;
  const ts = quoteIdent(input.timestampColumn || "_timestamp");
  const span = (w: DrillDownRange) =>
    `${ts} >= ${sqlNumber(w.start)} AND ${ts} <= ${sqlNumber(w.end)}`;
  const window = brush ? span(brush) : "";
  const selection = custom !== "" && window !== "" ? andAll(custom, window) : custom || window;
  const mode = custom === "" ? "brush" : "custom";
  if (input.baselineMode === "before") {
    const prior = beforeWindow(brush ?? input.range, input.range);
    if (prior === null) {
      return { mode, common: baseFilter, selection, baseline: "false", baselineOutOfRange: true };
    }
    const before = `${ts} >= ${sqlNumber(prior.start)} AND ${ts} < ${sqlNumber(prior.end)}`;
    return { mode, common: baseFilter, selection, baseline: andAll(custom, before) };
  }
  if (custom === "" && brush) {
    const a = sqlNumber(brush.start);
    const b = sqlNumber(brush.end);
    return { mode, common: baseFilter, selection, baseline: `${ts} < ${a} OR ${ts} > ${b}` };
  }
  return { mode, common: baseFilter, selection, baseline: `(${selection}) IS NOT TRUE` };
};

export const buildSlowThresholdSql = (stream: string, field: string, baseFilter: string): string =>
  `SELECT approx_percentile_cont(${quoteIdent(field)}, 0.9) AS p FROM ${quoteIdent(
    stream,
  )}${whereClause(baseFilter)}`;

export const buildSides = (
  input: DrillDownAnalysisInput,
  slowThreshold: number | null = null,
): DrillDownSides => {
  const baseFilter = input.baseFilter.trim();
  const windowed = windowSides(input, baseFilter);
  if (windowed !== null) return windowed;
  if (input.preset === "errors") {
    const pred = detectErrorPredicate(input.fields, input.streamType);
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

/** Fields holding a value (not null or "") in the loaded rows; null when none loaded or quick mode loaded only interesting fields. */
export const sampledFields = (
  samples: Record<string, unknown>[],
  fields: DrillDownStreamField[],
): Set<string> | null => {
  if (samples.length === 0) return null;
  const present = new Set(profileSamples(samples).keys());
  const interesting = new Set(
    fields.filter((field) => field.isInterestingField === true).map((field) => field.name),
  );
  const fullRows = [...present].some((name) => !name.startsWith("_") && !interesting.has(name));
  return fullRows ? present : null;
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

interface CandidateOptions {
  timestampColumn: string;
  allFieldsName?: string;
  kindOverrides?: Record<string, FieldChartKind>;
  streamType?: string;
  /** Candidates to return; defaults to MAX_CANDIDATES, Infinity for every field. */
  limit?: number;
}

const ID_NAME = [
  /(^|_)(trace|span|request|correlation|session|transaction|parent_span)_?id$/i,
  /(^|_)u?uid$/i,
  /(^|_)guid$/i,
];

/** Names that hold IDs: unique per row, so they differ between any two windows. */
export const isIdName = (field: string): boolean => ID_NAME.some((re) => re.test(field));

export const selectCandidateFields = (
  fields: DrillDownStreamField[],
  samples: Record<string, unknown>[],
  pinned: string[],
  options: CandidateOptions,
): DrillDownCandidate[] => {
  const profiles = profileSamples(samples);
  const withValues = sampledFields(samples, fields);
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
    if (options.streamType === "traces" && TRACE_EXCLUDED_FIELDS.includes(name)) return true;
    if (filterBySamples) {
      const p = profiles.get(name);
      if (p && p.nonNull > 0) {
        if (p.avgLength > 100) return true;
        // A histogram summarises any number of distinct values, so only values charts drop IDs.
        const numeric = candidateKind(name, f.type, options.kindOverrides) === "numeric";
        if (!numeric && p.distinct > 50 && p.distinct / p.nonNull > 0.9) return true;
      }
    }
    return false;
  };

  const unitOf = (name: string): { unit?: DrillDownUnit } => {
    if (!isNumericType(byName.get(name)?.type)) return {};
    const unit = fieldUnit(name, options.streamType ?? "logs");
    return unit === null ? {} : { unit };
  };

  const toCandidate = (name: string): DrillDownCandidate => ({
    name,
    kind: candidateKind(name, byName.get(name)?.type, options.kindOverrides),
    numericType: isNumericType(byName.get(name)?.type),
    integerType: isIntegerType(byName.get(name)?.type),
    ...unitOf(name),
    ...(options.streamType === "traces" && name === "span_kind"
      ? { valueLabels: SPAN_KIND_MAP }
      : {}),
    pinned: pinnedSet.has(name),
  });

  const pinnedOut = [...new Set(pinned)].filter((n) => n !== "").map(toCandidate);

  const rank = (f: DrillDownStreamField): number => {
    if (isIdName(f.name)) return 4;
    // A field with no value in the loaded rows would only add a "No data" panel up front.
    if (withValues && !withValues.has(f.name)) return 3;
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

  const room = Math.max(0, (options.limit ?? MAX_CANDIDATES) - pinnedOut.length);
  return [...pinnedOut, ...rest.slice(0, room)];
};

/** Predicate for one side; "none" mode puts every row in the selection side. */
const sidePredicate = (sides: DrillDownSides, side: DrillDownSideKey): string =>
  side === "selection" ? sides.selection : sides.baseline;

/** Exact row total of one side; only asked when the histogram that normally gives it failed. */
export const buildSideCountSql = (
  stream: string,
  sides: DrillDownSides,
  side: DrillDownSideKey,
): string =>
  `SELECT count(*) AS n FROM ${quoteIdent(stream)}${whereClause(
    sides.common,
    sidePredicate(sides, side),
  )}`;

const valuesGroupSql = (
  stream: string,
  field: string,
  timestampColumn: string,
  sides: DrillDownSides,
  side: DrillDownSideKey,
  series = "",
): string => {
  const q = quoteIdent(field);
  return `SELECT COALESCE(CAST(${q} AS VARCHAR), ${quoteLiteral(NO_VALUE_TEXT)}) AS value, ${q} IS NULL AS nv, ${series}count(${quoteIdent(
    timestampColumn || "_timestamp",
  )}) AS c FROM ${quoteIdent(stream)}${whereClause(
    sides.common,
    sidePredicate(sides, side),
  )} GROUP BY ${q}`;
};

// One GROUP BY per field: on a day of a busy stream it returns in seconds where approx_topk took minutes.
export const buildValuesSql = (
  stream: string,
  field: string,
  timestampColumn: string,
  sides: DrillDownSides,
  side: DrillDownSideKey,
): string =>
  `${valuesGroupSql(stream, field, timestampColumn, sides, side)} ORDER BY c DESC LIMIT ${VALUES_LIMIT}`;

const seriesColumn = (side: DrillDownSideKey): string => `${quoteLiteral(side)} AS series, `;

/** One query for both sides: the top values by their larger side share, with each side's total on every row. */
export const buildValuesCompareSql = (
  stream: string,
  field: string,
  timestampColumn: string,
  sides: DrillDownSides,
): string => {
  const branch = (side: DrillDownSideKey) =>
    valuesGroupSql(stream, field, timestampColumn, sides, side, seriesColumn(side));
  const union = `${branch("selection")} UNION ALL ${branch("baseline")}`;
  const totals = `SUM(CASE WHEN series = 'selection' THEN c ELSE 0 END) OVER () AS ns, SUM(CASE WHEN series = 'baseline' THEN c ELSE 0 END) OVER () AS nb`;
  // Ranked by share, not count, so a small selection's distinctive values are not crowded out by the baseline's.
  const share = `MAX(CAST(c AS DOUBLE) / NULLIF(CASE WHEN series = 'selection' THEN ns ELSE nb END, 0)) OVER (PARTITION BY value, nv) AS mx`;
  return `SELECT value, nv, series, c, ns, nb FROM (SELECT value, nv, series, c, ns, nb, DENSE_RANK() OVER (ORDER BY mx DESC, value, nv) AS rk FROM (SELECT value, nv, series, c, ns, nb, ${share} FROM (SELECT value, nv, series, c, ${totals} FROM (${union}) AS u0) AS u1) AS u2) AS u3 WHERE rk <= ${VALUES_LIMIT} ORDER BY c DESC`;
};

const numericStatsSelect = (field: string): string => {
  const q = quoteIdent(field);
  return [
    "count(*) AS n",
    `count(${q}) AS c0`,
    `approx_percentile_cont(${q}, 0.5) AS m0`,
    `approx_percentile_cont(${q}, 0.9) AS q0`,
    `approx_percentile_cont(${q}, 0.99) AS r0`,
    `min(${q}) AS lo0`,
    `max(${q}) AS hi0`,
  ].join(", ");
};

/** One numeric field's summary on one side; aliases match parseSideBatch's index 0. */
export const buildNumericStatsSql = (
  stream: string,
  field: string,
  sides: DrillDownSides,
  side: DrillDownSideKey,
): string =>
  `SELECT ${numericStatsSelect(field)} FROM ${quoteIdent(stream)}${whereClause(
    sides.common,
    sidePredicate(sides, side),
  )}`;

/** Both sides' summaries in one query, one row per side tagged by `series`. */
export const buildNumericStatsCompareSql = (
  stream: string,
  field: string,
  sides: DrillDownSides,
): string =>
  (["selection", "baseline"] as const)
    .map(
      (side) =>
        `SELECT ${seriesColumn(side)}${numericStatsSelect(field)} FROM ${quoteIdent(stream)}${whereClause(
          sides.common,
          sidePredicate(sides, side),
        )}`,
    )
    .join(" UNION ALL ");

const SAMPLE_TARGET = 2000;
export const SAMPLE_LIMIT = 4000;
const OUTSIDE_CAP_US = 3 * 3600 * 1_000_000;

/** One side's rows: its WHERE body and the time range its queries scan. */
export interface DrillDownPopulation {
  where: string;
  start: number;
  end: number;
}

interface DrillDownPopulations {
  selection: DrillDownPopulation;
  /** Null when nothing is compared or the baseline window lies outside the range. */
  baseline: DrillDownPopulation | null;
  /** The rest-of-range baseline was narrowed to within 3 h of the window. */
  capped: boolean;
}

// The brush end is inclusive while a query range end is not, so the window scans one µs further.
export const sidePopulations = (
  input: DrillDownAnalysisInput,
  sides: DrillDownSides,
): DrillDownPopulations => {
  const r0 = input.range.start;
  const r1 = input.range.end;
  const where = (side: DrillDownSideKey) => andAll(sides.common, sidePredicate(sides, side));
  const full = (side: DrillDownSideKey): DrillDownPopulation => ({
    where: where(side),
    start: r0,
    end: r1,
  });
  if (sides.mode === "none") return { selection: full("selection"), baseline: null, capped: false };
  const brush =
    sides.mode === "brush" || sides.mode === "custom"
      ? selectionInRange(input.selection, input.range)
      : null;
  if (brush) {
    const a = brush.start;
    const b = brush.end + 1;
    const selection = { where: where("selection"), start: a, end: b };
    if (sides.baselineOutOfRange) return { selection, baseline: null, capped: false };
    if (input.baselineMode === "before") {
      const prior = beforeWindow(brush, input.range);
      const baseline = prior
        ? { where: where("baseline"), start: prior.start, end: prior.end }
        : null;
      return { selection, baseline, capped: false };
    }
    // Mirrors the Traces comparison: R' = R ∩ [Ws − 3 h, We + 3 h], so a long range never scans whole days for the baseline.
    const start = Math.max(r0, a - OUTSIDE_CAP_US);
    const end = Math.min(r1, b + OUTSIDE_CAP_US);
    return {
      selection,
      baseline: { where: where("baseline"), start, end },
      capped: start !== r0 || end !== r1,
    };
  }
  if (sides.baselineOutOfRange)
    return { selection: full("selection"), baseline: null, capped: false };
  if (sides.mode === "recent") {
    const mid = recentSplit(input.range).mid;
    return {
      selection: { where: where("selection"), start: mid, end: r1 },
      baseline: { where: where("baseline"), start: r0, end: mid },
      capped: false,
    };
  }
  return { selection: full("selection"), baseline: full("baseline"), capped: false };
};

// A population's WHERE body is already parenthesized per part, so it joins as is.
const joinWhere = (...parts: string[]): string => {
  const body = parts.filter((p) => p !== "").join(" AND ");
  return body === "" ? "" : ` WHERE ${body}`;
};

/** Traces read panel data from a per-side sample, as the Traces comparison does; logs keep exact aggregates. */
export const usesSampling = (streamType: string): boolean => streamType === "traces";

/** Exact row total of a side, with the distinct traces the Traces comparison counts too. */
export const buildCountSql = (stream: string, where: string): string =>
  `SELECT count(*) AS n, approx_distinct(trace_id) AS traces FROM ${quoteIdent(stream)}${joinWhere(where)}`;

// The last 8 hex digits of span_id are uniform, so a 32-bit threshold keeps about SAMPLE_TARGET rows at any size.
export const sampleThreshold = (n: number): string | null => {
  if (n <= SAMPLE_TARGET) return null;
  const value = Math.max(1, Math.ceil((SAMPLE_TARGET / n) * 2 ** 32));
  return value.toString(16).padStart(8, "0");
};

export const buildSampleSql = (
  stream: string,
  where: string,
  columns: string[],
  n: number,
): string => {
  const threshold = sampleThreshold(n);
  const keep = threshold === null ? "" : `lower(right(span_id, 8)) < '${threshold}'`;
  const select = columns.length > 0 ? columns.map(quoteIdent).join(", ") : "*";
  return `SELECT ${select} FROM ${quoteIdent(stream)}${joinWhere(where, keep)} LIMIT ${SAMPLE_LIMIT}`;
};

interface SampleColumnOptions {
  timestampColumn: string;
  allFieldsName?: string;
  streamType?: string;
}

/** Every field a panel can show, so any field the user checks is already in the sample. */
export const sampleColumns = (
  fields: DrillDownStreamField[],
  options: SampleColumnOptions,
): string[] => {
  const out = new Set<string>();
  for (const f of fields) {
    const name = f.name;
    if (f.label === true || typeof name !== "string" || name === "") continue;
    if (name.startsWith("_") || name === options.timestampColumn) continue;
    if (options.allFieldsName && name === options.allFieldsName) continue;
    if (options.streamType === "traces" && TRACE_EXCLUDED_FIELDS.includes(name)) continue;
    out.add(name);
  }
  return [...out];
};

interface NumericBounds {
  min: number | null;
  max: number | null;
  p99: number | null;
}

/** Shared edges: min of side mins up to max of side p99 (max when p99 is missing). */
export const computeBinSpec = (
  sidesBounds: NumericBounds[],
  integer = false,
): DrillDownBinSpec | null => {
  const mins = sidesBounds.map((b) => b.min).filter((v): v is number => v !== null);
  const highs = sidesBounds
    .map((b) => (b.p99 !== null ? b.p99 : b.max))
    .filter((v): v is number => v !== null);
  if (mins.length === 0 || highs.length === 0) return null;
  const lo = Math.min(...mins);
  const hi = Math.max(...highs);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  if (hi <= lo) return { lo, hi: lo, count: 1, log: false };
  if (integer) {
    // Whole-number bins of equal width, so no two bins share an edge label.
    const start = Math.floor(lo);
    const values = Math.ceil(hi) - start + 1;
    if (values <= BIN_COUNT * 4) {
      const width = Math.ceil(values / BIN_COUNT);
      const count = Math.ceil(values / width);
      return { lo: start, hi: start + count * width, count, log: false };
    }
  }
  const log = lo >= 0 && hi / Math.max(lo, 1) > 100;
  if (log) return { lo: Math.log10(lo + 1), hi: Math.log10(hi + 1), count: BIN_COUNT, log };
  return { lo, hi, count: BIN_COUNT, log };
};

/** Converts a bucketed-domain edge back to the field's own scale. */
export const binEdgeValue = (spec: DrillDownBinSpec, edge: number): number =>
  spec.log ? Math.pow(10, edge) - 1 : edge;

const binsSideSql = (
  stream: string,
  field: string,
  spec: DrillDownBinSpec,
  sides: DrillDownSides,
  side: DrillDownSideKey,
  series = "",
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
  const where = whereClause(sides.common, sidePredicate(sides, side), `${q} IS NOT NULL`);
  // A constant bucket under GROUP BY reads as a column position, which the planner rejects.
  if (spec.count <= 1)
    return `SELECT ${series}0 AS b, count(*) AS c FROM ${quoteIdent(stream)}${where}`;
  return `SELECT ${series}${bucket} AS b, count(*) AS c FROM ${quoteIdent(stream)}${where} GROUP BY b`;
};

export const buildBinsSql = (
  stream: string,
  field: string,
  spec: DrillDownBinSpec,
  sides: DrillDownSides,
  side: DrillDownSideKey,
): string => {
  const sql = binsSideSql(stream, field, spec, sides, side);
  return spec.count <= 1 ? sql : `${sql} ORDER BY b`;
};

/** Both sides' bin counts in one query, rows tagged by `series`. */
export const buildBinsCompareSql = (
  stream: string,
  field: string,
  spec: DrillDownBinSpec,
  sides: DrillDownSides,
): string =>
  (["selection", "baseline"] as const)
    .map((side) => binsSideSql(stream, field, spec, sides, side, seriesColumn(side)))
    .join(" UNION ALL ");

export interface TogetherPair {
  field: string;
  raw: string;
  numericType: boolean;
}

const togetherSideSql = (
  stream: string,
  pairs: TogetherPair[],
  sides: DrillDownSides,
  side: DrillDownSideKey,
  series: string,
): string => {
  const preds = pairs.map((p) => {
    const q = quoteIdent(p.field);
    const lhs = p.numericType ? `CAST(${q} AS VARCHAR)` : q;
    return `${lhs} = ${quoteLiteral(p.raw)}`;
  });
  return `SELECT ${series}count(*) AS n FROM ${quoteIdent(stream)}${whereClause(
    sides.common,
    sidePredicate(sides, side),
    ...preds,
  )}`;
};

/** Both sides' joint counts in one query, one row per side tagged by `series`. */
export const buildTogetherCompareSql = (
  stream: string,
  pairs: TogetherPair[],
  sides: DrillDownSides,
): string =>
  (["selection", "baseline"] as const)
    .map((side) => togetherSideSql(stream, pairs, sides, side, seriesColumn(side)))
    .join(" UNION ALL ");

const DAY_US = 86_400_000_000;
// The server's auto interval keeps a range within 360 buckets, save one-day buckets past 60 days.
const HISTOGRAM_MAX_BUCKETS = 361;
/** Breakdown values the strip can stack per bucket before its histogram rows are cut. */
const BREAKDOWN_SERIES_LIMIT = 100;

/** Rows a histogram over `range` can return; an explicit LIMIT lifts the server's default row cap. */
export const histogramRowLimit = (range: DrillDownRange, breakdown: boolean): number => {
  const days = Math.ceil(Math.max(0, range.end - range.start) / DAY_US);
  const buckets = Math.max(HISTOGRAM_MAX_BUCKETS, days + 2);
  return breakdown ? buckets * BREAKDOWN_SERIES_LIMIT : buckets;
};

export const buildHistogramSql = (
  stream: string,
  timestampColumn: string,
  sides: DrillDownSides,
  range: DrillDownRange,
  breakdownField: string | null = null,
): string => {
  const ts = `histogram(${quoteIdent(timestampColumn || "_timestamp")}) AS t`;
  const from = `FROM ${quoteIdent(stream)}${whereClause(sides.common)}`;
  if (breakdownField === null || breakdownField === "") {
    return `SELECT ${ts}, count(*) AS c ${from} GROUP BY t ORDER BY t LIMIT ${histogramRowLimit(range, false)}`;
  }
  return `SELECT ${ts}, ${quoteIdent(breakdownField)} AS k, count(*) AS c ${from} GROUP BY t, k ORDER BY t LIMIT ${histogramRowLimit(range, true)}`;
};

export const buildPatternsSql = (
  stream: string,
  sides: DrillDownSides,
  side: DrillDownSideKey,
): string =>
  `SELECT * FROM ${quoteIdent(stream)}${whereClause(sides.common, sidePredicate(sides, side))}`;
