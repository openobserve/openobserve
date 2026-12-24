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
 * Shared utilities for table data converters (SQL, Pivot, PromQL).
 *
 * Centralizes value-mapping lookup, override-config parsing, and
 * formatted-value helpers so every table converter stays in sync
 * when new config options are added.
 */

import { clampDecimals, formatUnitValue, getUnitValue } from "./convertDataIntoUnitValue";
import { toZonedTime } from "date-fns-tz";
import { formatDate, isTimeSeries, isTimeStamp } from "./dateTimeUtils";
import { getDataValue } from "./aliasUtils";
import { RE2JS } from "re2js";
import { metricThresholdColor, type Thresholds } from "./thresholds";
import { isSeriesOverrideEntry } from "./seriesOverrides";
import { breakdownValueLabel, NULL_BREAKDOWN_VALUE } from "./sqlProcessData";

/** Persisted `override_config` item type discriminants (mirrored in the Rust schema). */
export const OVERRIDE_CONFIG_TYPES = {
  UNIT: "unit",
  UNIQUE_VALUE_COLOR: "unique_value_color",
  ALIGNMENT: "alignment",
  TEXT_COLOR: "text_color",
  BACKGROUND_COLOR: "background_color",
  CONDITIONAL_STYLES: "conditional_styles",
  FIELD_TYPE: "field_type",
} as const;

// Value-mapping regexes run synchronously on every table cell, so both sides are bounded.
const MAX_VALUE_MAPPING_PATTERN_LENGTH = 256;
const MAX_VALUE_MAPPING_TEST_LENGTH = 1024;

const REGEX_KEY_PREFIX = "__regex_";
const SPECIAL_KEY_PREFIX = "__special_";

/** What a "special" value mapping can match. */
export const SPECIAL_VALUE_MATCHES: readonly string[] = ["null", "nan", "empty", "true", "false"];

// Compiled at cache build so a table never recompiles a pattern per cell.
const compiledRegexByCache = new WeakMap<Map<any, any>, Map<string, RE2JS | null>>();

// g and y have no counterpart: RE2JS.test is stateless and searches the whole value.
const RE2_FLAG_BY_JS_FLAG: Record<string, number> = {
  i: RE2JS.CASE_INSENSITIVE,
  m: RE2JS.MULTILINE,
  s: RE2JS.DOTALL,
};

const warnedValueMappingPatterns = new Set<string>();

/** Why a value-mapping regex cannot be saved. */
export type ValueMappingPatternError = "tooLong" | "unsupported";

/** Apply a per-column field-type override ("num"/"bar_gauge" and "text"/"json" force; "sparkline", "auto" and absent keep detected). */
export const resolveIsNumber = (detected: boolean, fieldType: string | undefined): boolean =>
  fieldType === "num" || fieldType === "bar_gauge"
    ? true
    : fieldType === "text" || fieldType === "json"
      ? false
      : detected;

// ---------------------------------------------------------------------------
// Value-mapping helpers
// ---------------------------------------------------------------------------

/**
 * Strip regex literal delimiters if the user entered `/pattern/flags` syntax.
 * Returns the raw pattern and any flags so `new RegExp(pattern, flags)` works.
 */
export const parseRegexPattern = (input: string): { pattern: string; flags: string } => {
  const match = input.match(/^\/(.+)\/([gimsuy]*)$/);
  if (match) {
    return { pattern: match[1], flags: match[2] };
  }
  return { pattern: input, flags: "" };
};

/** Why a value-mapping regex cannot run: over the length cap, or syntax the linear-time engine rejects such as lookaround or backreferences. */
export const valueMappingPatternError = (input: string): ValueMappingPatternError | null => {
  if (input.length > MAX_VALUE_MAPPING_PATTERN_LENGTH) return "tooLong";
  return tryCompileLinearRegex(input) ? null : "unsupported";
};

/** Build a fast-lookup cache from `config.mappings`, storing the full mapping object. */
export const buildValueMappingCache = (mappings: any): Map<any, any> | null => {
  if (!mappings || !Array.isArray(mappings)) {
    return null;
  }

  const cache = new Map<any, any>();
  const compiled = new Map<string, RE2JS | null>();

  mappings.forEach((mapping: any) => {
    if (!mapping) return;
    // A mapping is cached when it carries any effect: text, background, or text color.
    const nonEmpty = (v: any) => v != null && v !== "";
    if (!nonEmpty(mapping.text) && !nonEmpty(mapping.color) && !nonEmpty(mapping.textColor)) {
      return;
    }

    const hasRange =
      mapping.from !== undefined &&
      mapping.from !== "" &&
      mapping.to !== undefined &&
      mapping.to !== "";

    const type = mapping.type ?? (mapping.pattern ? "regex" : hasRange ? "range" : "value");

    if (type === "special") {
      if (SPECIAL_VALUE_MATCHES.includes(mapping.match)) {
        cache.set(`${SPECIAL_KEY_PREFIX}${mapping.match}`, mapping);
      }
    } else if (type === "regex") {
      const key = `${REGEX_KEY_PREFIX}${mapping.pattern ?? ""}`;
      cache.set(key, mapping);
      compiled.set(key, compileValueMappingRegex(String(mapping.pattern ?? "")));
    } else if (type === "range") {
      // Range mapping – encoded key so direct + range share the same Map
      cache.set(`__range_${mapping.from}_${mapping.to}`, mapping);
    } else if (type === "gt" || type === "lt" || type === "gte" || type === "lte") {
      cache.set(`__op_${type}_${mapping.value}`, mapping);
    } else if (mapping.value !== undefined && mapping.value !== null) {
      cache.set(mapping.value, mapping);
    }
  });

  if (cache.size === 0) return null;
  compiledRegexByCache.set(cache, compiled);
  return cache;
};

/**
 * Look up the first mapping matching `value` (direct, then range, then regex).
 * `requireField` restricts matches to mappings whose field is non-empty.
 */
export const lookupValueMappingFull = (
  value: any,
  cache: Map<any, any> | null,
  requireField?: "text" | "color" | "textColor",
): any | null => {
  if (!cache) return null;

  const ok = (m: any) => !requireField || (m && m[requireField] != null && m[requireField] !== "");

  const special = specialMatchOf(value);
  let m = special ? cache.get(`${SPECIAL_KEY_PREFIX}${special}`) : undefined;
  if (m !== undefined && ok(m)) return m;

  // Direct match (then string-coerced, e.g. key "3" vs numeric value 3)
  m = cache.get(value);
  if (m !== undefined && ok(m)) return m;

  const strValue = String(value);
  m = cache.get(strValue);
  if (m !== undefined && ok(m)) return m;

  // Range match — coerce the cell value to a number so numeric strings match too.
  const numValue = value === "" || value === null || value === undefined ? NaN : Number(value);
  if (!Number.isNaN(numValue)) {
    for (const [key, mapping] of cache.entries()) {
      if (typeof key === "string" && key.startsWith("__range_")) {
        const parts = key.split("_");
        const from = parseFloat(parts[3]);
        const to = parseFloat(parts[4]);
        if (!isNaN(from) && !isNaN(to) && numValue >= from && numValue <= to && ok(mapping)) {
          return mapping;
        }
      }
    }
  }

  // Threshold match (gt/lt/gte/lte) — numeric comparison against the operand.
  // Last matching threshold wins, matching the column-formatting conditional
  // rules convention (e.g. `>1000` overrides `>400` for 2301).
  if (!Number.isNaN(numValue)) {
    let thresholdHit: any = null;
    for (const [key, mapping] of cache.entries()) {
      if (typeof key === "string" && key.startsWith("__op_")) {
        const rest = key.slice(5); // "__op_".length === 5
        const sep = rest.indexOf("_");
        const op = rest.slice(0, sep);
        const operand = parseFloat(rest.slice(sep + 1));
        if (Number.isNaN(operand) || !ok(mapping)) continue;
        const hit =
          (op === "gt" && numValue > operand) ||
          (op === "lt" && numValue < operand) ||
          (op === "gte" && numValue >= operand) ||
          (op === "lte" && numValue <= operand);
        if (hit) thresholdHit = mapping;
      }
    }
    if (thresholdHit) return thresholdHit;
  }

  if (strValue.length > MAX_VALUE_MAPPING_TEST_LENGTH) return null;
  const compiled = compiledRegexByCache.get(cache);
  for (const [key, mapping] of cache.entries()) {
    if (typeof key === "string" && key.startsWith(REGEX_KEY_PREFIX)) {
      const regex = compiled?.get(key);
      if (regex && regex.test(strValue) && ok(mapping)) {
        return mapping;
      }
    }
  }

  return null;
};

/** Which special mapping a value meets: null, NaN, the empty string, or a true/false boolean or text. */
export const specialMatchOf = (value: unknown): string | null => {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return Number.isNaN(value) ? "nan" : null;
  if (typeof value === "boolean") return String(value);
  if (typeof value !== "string") return null;
  if (value === "") return "empty";
  const text = value.trim().toLowerCase();
  if (text === "nan") return "nan";
  return text === "true" || text === "false" ? text : null;
};

/** True when the panel names what a missing value shows: a no-value replacement or a special null mapping. */
export const showsMissingValue = (config: any): boolean =>
  String(config?.no_value_replacement ?? "") !== "" ||
  (Array.isArray(config?.mappings) &&
    config.mappings.some((m: any) => m?.type === "special" && m?.match === "null"));

/** A missing cell's text: a matching special mapping's text, else the no-value replacement. */
export const missingCellText = (
  value: unknown,
  cache: Map<any, any> | null,
  missingValue: string,
): string => {
  const special = specialMatchOf(value);
  // Only special mappings, so a value mapping on the text "null" keeps missing cells on the replacement.
  const text = special ? cache?.get(`${SPECIAL_KEY_PREFIX}${special}`)?.text : null;
  return text != null && text !== "" ? text : String(missingValue);
};

/** True for the cell values a table treats as missing: null, undefined and "". */
export const isMissingCell = (value: unknown): boolean =>
  value === null || value === undefined || value === "";

/** A missing table cell's text, falling back to (null) / (empty) so NULL and "" rows stay distinguishable. */
export const tableMissingCellText = (
  value: unknown,
  cache: ReturnType<typeof buildValueMappingCache>,
  missingValue: string,
): string => {
  const text = missingCellText(value, cache, missingValue);
  if (text !== "") return text;
  return breakdownValueLabel(value === "" ? "" : NULL_BREAKDOWN_VALUE);
};

/** Look up the mapped display text for a value (null when none has text). */
export const lookupValueMapping = (
  value: any,
  cache: Map<any, any> | null,
): string | undefined | null => {
  const mapping = lookupValueMappingFull(value, cache, "text");
  return mapping ? mapping.text : null;
};

// ---------------------------------------------------------------------------
// Timestamp formatting
// ---------------------------------------------------------------------------

/**
 * Parse a potential timestamp value and return a timezone-aware formatted string.
 * Handles 16-digit microseconds, ISO strings, and standard milliseconds.
 */
export const parseTimestampValue = (value: any, timezone: string): string | null => {
  if (value === undefined || value === null || value === "") return null;

  let timestamp: number;

  // Handle 16-digit microseconds (string or number)
  if (
    (typeof value === "number" || typeof value === "string") &&
    /^\d{16}$/.test(value.toString())
  ) {
    timestamp = parseInt(value.toString()) / 1000;
  } else if (typeof value === "string") {
    // Already formatted "YYYY-MM-DD HH:mm:ss" — return as-is
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)) {
      return value;
    }

    // ISO string with 'T' — treat as UTC if no offset
    const iso8601WithT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value);
    const hasOffsetOrZ = /[+-]\d{2}(:?\d{2})?$/.test(value) || value.endsWith("Z");

    const isoString = iso8601WithT && !hasOffsetOrZ ? `${value}Z` : value;
    timestamp = new Date(isoString).getTime();

    if (isNaN(timestamp)) {
      timestamp = new Date(value).getTime();
    }
  } else if (typeof value === "number") {
    timestamp = value;
  } else if (value instanceof Date) {
    timestamp = value.getTime();
  } else {
    timestamp = new Date(value)?.getTime();
  }

  if (isNaN(timestamp)) return null;

  return formatDate(toZonedTime(timestamp, timezone));
};

/**
 * Detect which fields in `fields` are timestamp/time-series columns by
 * checking `functionName` and sampling actual row values.
 *
 * Returns a Set of field aliases that should be formatted as timestamps.
 * Used by both convertTableData and convertPivotTableData.
 */
export const detectTimestampFields = (fields: any[], tableRows: any[]): Set<string> => {
  const result = new Set<string>();

  for (const field of fields) {
    if (field?.functionName === "histogram") {
      // Histogram fields always produce datetime values; format them as
      // timestamps regardless of the treatAsNonTimestamp flag so that values
      // like "2026-02-09T18:00:00" are always shown in timezone-aware
      // "YYYY-MM-DD HH:mm:ss" format.
      result.add(field.alias);
    } else {
      const sample = tableRows
        ?.slice(0, Math.min(20, tableRows.length))
        ?.map((it: any) => getDataValue(it, field.alias));
      const isTimeSeriesData = isTimeSeries(sample);
      const isTimeStampData = isTimeStamp(sample, field.treatAsNonTimestamp);

      if (isTimeSeriesData || isTimeStampData) {
        result.add(field.alias);
      }
    }
  }

  return result;
};

// ---------------------------------------------------------------------------
// Override-config parsing
// ---------------------------------------------------------------------------

export interface ColorConfig {
  autoColor: boolean;
}

export interface UnitConfig {
  unit: string;
  customUnit: string;
}

export interface ColumnStyleConfig {
  alignment?: "left" | "center" | "right";
  textColor?: string;
  bgColor?: string;
}

export interface ConditionalRule {
  operator: "<" | ">" | "<=" | ">=" | "=" | "!=";
  threshold: number;
  textColor?: string;
  bgColor?: string;
}

export interface OverrideMaps {
  colorConfigMap: Record<string, ColorConfig>;
  unitConfigMap: Record<string, UnitConfig>;
  styleConfigMap: Record<string, ColumnStyleConfig>;
  conditionalRulesMap: Record<string, ConditionalRule[]>;
  fieldTypeMap: Record<string, string>;
}

/** Parse `config.override_config` into lookup maps keyed by lower-cased field alias. */
export const parseOverrideConfigs = (overrideConfigs: any[] | undefined): OverrideMaps => {
  const colorConfigMap: Record<string, ColorConfig> = {};
  const unitConfigMap: Record<string, UnitConfig> = {};
  const styleConfigMap: Record<string, ColumnStyleConfig> = {};
  const conditionalRulesMap: Record<string, ConditionalRule[]> = {};
  const fieldTypeMap: Record<string, string> = {};

  if (!overrideConfigs)
    return { colorConfigMap, unitConfigMap, styleConfigMap, conditionalRulesMap, fieldTypeMap };

  for (const o of overrideConfigs) {
    // Chart series overrides share the array; they never style a table column.
    if (isSeriesOverrideEntry(o)) continue;
    const alias = o?.field?.value;
    if (!alias) continue;
    const aliasLower = alias.toLowerCase();

    for (const cfg of o?.config ?? []) {
      if (!cfg?.type) continue;
      switch (cfg.type) {
        case OVERRIDE_CONFIG_TYPES.UNIT:
          unitConfigMap[aliasLower] = {
            unit: cfg.value?.unit ?? "",
            customUnit: cfg.value?.customUnit ?? "",
          };
          break;
        case OVERRIDE_CONFIG_TYPES.UNIQUE_VALUE_COLOR:
          colorConfigMap[aliasLower] = { autoColor: !!cfg.autoColor };
          break;
        case OVERRIDE_CONFIG_TYPES.ALIGNMENT:
          styleConfigMap[aliasLower] = {
            ...styleConfigMap[aliasLower],
            alignment: cfg.value,
          };
          break;
        case OVERRIDE_CONFIG_TYPES.TEXT_COLOR:
          styleConfigMap[aliasLower] = {
            ...styleConfigMap[aliasLower],
            textColor: cfg.value,
          };
          break;
        case OVERRIDE_CONFIG_TYPES.BACKGROUND_COLOR:
          styleConfigMap[aliasLower] = {
            ...styleConfigMap[aliasLower],
            bgColor: cfg.value,
          };
          break;
        case OVERRIDE_CONFIG_TYPES.CONDITIONAL_STYLES:
          conditionalRulesMap[aliasLower] = (cfg.rules ?? []).map((r: any) => ({
            operator: r.operator ?? "<",
            threshold: typeof r.threshold === "number" ? r.threshold : parseFloat(r.threshold) || 0,
            textColor: r.textColor ?? "",
            bgColor: r.bgColor ?? "",
          }));
          break;
        case OVERRIDE_CONFIG_TYPES.FIELD_TYPE:
          if (cfg.value) fieldTypeMap[aliasLower] = cfg.value;
          break;
      }
    }
  }

  return { colorConfigMap, unitConfigMap, styleConfigMap, conditionalRulesMap, fieldTypeMap };
};

/** Apply parsed override maps onto a renderer column object, keyed by lower-cased alias. */
export const applyColumnOverrides = (
  obj: any,
  aliasLower: string,
  maps: OverrideMaps,
  defaultAlign: string,
): void => {
  const colStyle = maps.styleConfigMap?.[aliasLower];
  obj.align = colStyle?.alignment || defaultAlign;

  if (maps.colorConfigMap?.[aliasLower]?.autoColor) obj.colorMode = "auto";
  if (colStyle?.textColor) obj.textColor = colStyle.textColor;
  if (colStyle?.bgColor) obj.bgColor = colStyle.bgColor;

  const condRules = maps.conditionalRulesMap?.[aliasLower];
  if (condRules?.length) obj.conditionalRules = condRules;
};

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/**
 * Format a numeric cell value:
 *  1. Check value mapping first (returns display text if matched)
 *  2. Otherwise apply unit / decimal formatting
 */
export const formatNumericValue = (
  val: any,
  valueMappingCache: Map<any, any> | null,
  unit: string | null | undefined,
  customUnit: string | null | undefined,
  decimals: number,
  missingValue = "",
): string => {
  if (val === null || val === undefined || val === "") {
    return missingCellText(val, valueMappingCache, missingValue);
  }

  const mapped = lookupValueMapping(val, valueMappingCache);
  if (mapped != null) return mapped;

  // !Number.isNaN (not typeof number) so numeric strings format too.
  return !Number.isNaN(val)
    ? `${formatUnitValue(getUnitValue(val, unit ?? "", customUnit ?? "", decimals)) ?? 0}`
    : val;
};

// ---------------------------------------------------------------------------
// Metric single-value styling (driven by config.mappings)
// ---------------------------------------------------------------------------

export interface DisplayedValueMapping {
  text?: string | null;
  color?: string | null;
  textColor?: string | null;
}

export interface ResolvedMetricStyle {
  /** Display text: mapped string when a mapping matched, else the unit-formatted value. */
  text: string;
  /** Explicit text color; undefined means the caller applies its contrast fallback. */
  textColor?: string;
  /** Final background color ("" when none). */
  bgColor: string;
}

export interface MetricStyleOptions {
  mappings: any;
  unit: string | null | undefined;
  customUnit: string | null | undefined;
  decimals: number | null | undefined;
  panelBackground: string;
  /** Panel threshold steps; a step colour sits between a mapping colour and the panel background. */
  thresholds?: Thresholds | null;
  /** Text for a missing value (null, empty or NaN); empty keeps today's text. */
  missingValue?: string | null;
}

/**
 * Resolve display text, text color, and background for a single metric value from
 * `config.mappings` (value / range / regex / thresholds → text + colors). Precedence:
 *   text: mapping text → unit-formatted value
 *   fill: mapping textColor → (caller contrast fallback)
 *   bg:   mapping color → threshold step color → panel background
 */
export const resolveMetricValueStyle = (
  rawValue: unknown,
  opts: MetricStyleOptions,
): ResolvedMetricStyle => {
  const { mappings, unit, customUnit, decimals, panelBackground, thresholds } = opts;
  const mapping = lookupDisplayedValueMapping(rawValue, buildValueMappingCache(mappings), decimals);

  const missingValue = String(opts.missingValue ?? "");
  const isMissing =
    rawValue === null || rawValue === undefined || rawValue === "" || String(rawValue) === "NaN";
  const formatted =
    missingValue !== "" && isMissing
      ? missingValue
      : formatNumericValue(rawValue, null, unit, customUnit, decimals ?? 2);
  const mappedText = mapping?.text;
  const text = mappedText != null && mappedText !== "" ? mappedText : formatted;
  const textColor = mapping?.textColor || undefined;
  const bgColor =
    mapping?.color || metricThresholdColor(rawValue, thresholds ?? null) || panelBackground || "";

  return { text, textColor, bgColor };
};

/** First mapping for a single displayed value, also trying the value as rounded to `decimals`. */
export const lookupDisplayedValueMapping = (
  rawValue: unknown,
  cache: ReturnType<typeof buildValueMappingCache>,
  decimals: number | null | undefined,
): DisplayedValueMapping | null => {
  let mapping = lookupValueMappingFull(rawValue, cache);
  const numValue =
    rawValue === null || rawValue === undefined || rawValue === "" ? NaN : Number(rawValue);
  if (!mapping && cache && !Number.isNaN(numValue)) {
    const fixed = numValue.toFixed(clampDecimals(decimals));
    if (fixed !== String(rawValue)) {
      mapping = lookupValueMappingFull(fixed, cache);
    }
    if (!mapping) {
      const normalized = String(Number(fixed));
      if (normalized !== fixed && normalized !== String(rawValue)) {
        mapping = lookupValueMappingFull(normalized, cache);
      }
    }
  }
  return mapping;
};

/** Compile a `/pattern/flags` or plain pattern with the linear-time engine; null when it does not compile. */
export const tryCompileLinearRegex = (input: string): RE2JS | null => {
  const { pattern, flags } = parseRegexPattern(input);
  let re2Flags = 0;
  for (const flag of flags) re2Flags |= RE2_FLAG_BY_JS_FLAG[flag] ?? 0;
  try {
    return RE2JS.compile(RE2JS.translateRegExp(pattern), re2Flags);
  } catch {
    return null;
  }
};

const compileValueMappingRegex = (input: string): RE2JS | null => {
  const regex =
    input.length <= MAX_VALUE_MAPPING_PATTERN_LENGTH ? tryCompileLinearRegex(input) : null;
  if (!regex && !warnedValueMappingPatterns.has(input)) {
    warnedValueMappingPatterns.add(input);
    console.warn(`Value mapping regex skipped, it is too long or unsupported: ${input}`);
  }
  return regex;
};
