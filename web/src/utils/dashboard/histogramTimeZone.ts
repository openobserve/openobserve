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

import { getTimezoneOffset, toZonedTime } from "date-fns-tz";
import type { BucketWidth } from "./dateTimeUtils";

type Span = { start: number; end: number };

// Blanks comments and string-literal contents at the same length, so offsets still index the original SQL.
const maskNonCode = (sql: string): string => {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === ch && sql[j + 1] !== ch)) j += sql[j] === ch ? 2 : 1;
      const end = Math.min(j + 1, sql.length);
      out +=
        ch === '"' ? sql.slice(i, end) : ch + " ".repeat(end - i - 2) + sql.slice(end - 1, end);
      i = end;
    } else if (ch === "-" && sql[i + 1] === "-") {
      const newline = sql.indexOf("\n", i);
      const end = newline === -1 ? sql.length : newline;
      out += " ".repeat(end - i);
      i = end;
    } else if (ch === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      const end = close === -1 ? sql.length : close + 2;
      out += " ".repeat(end - i);
      i = end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
};

// Spans of the comma-separated items between `from` and `to` that sit at the depth `from` starts at.
const topLevelItems = (code: string, from: number, to: number): Span[] => {
  const items: Span[] = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < to; i++) {
    const ch = code[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      items.push({ start, end: i });
      start = i + 1;
    }
  }
  items.push({ start, end: to });
  return items;
};

const matchingParen = (code: string, open: number): number => {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")" && --depth === 0) return i;
  }
  return -1;
};

// The projection of the single outermost SELECT; null for a set operation or anything unexpected.
const outerProjection = (code: string): Span | null => {
  const keyword = /\b(select|from)\b/gi;
  let selectEnd = -1;
  let fromStart = code.length;
  let selects = 0;
  let match: RegExpExecArray | null;
  while ((match = keyword.exec(code)) !== null) {
    let depth = 0;
    for (let i = 0; i < match.index; i++) {
      if (code[i] === "(") depth++;
      else if (code[i] === ")") depth--;
    }
    if (depth !== 0) continue;
    if (match[1].toLowerCase() === "select") {
      selects++;
      selectEnd = match.index + match[0].length;
    } else if (selectEnd >= 0 && fromStart === code.length) {
      fromStart = match.index;
    }
  }
  return selects === 1 ? { start: selectEnd, end: fromStart } : null;
};

const ALIAS = /\s(?:as\s+)?(?:"((?:[^"]|"")+)"|([A-Za-z_][\w$]*))\s*$/i;

// A literal histogram interval runs through arrow's interval cast; these are its fixed-length units from a second up.
const INTERVAL_UNIT_SECONDS = new Map<string, number>([
  ...["second", "seconds", "s", "secs", "sec"].map((unit) => [unit, 1] as const),
  ...["minute", "minutes", "m", "mins", "min"].map((unit) => [unit, 60] as const),
  ...["hour", "hours", "h", "hrs", "hr"].map((unit) => [unit, 3600] as const),
  ...["day", "days", "d"].map((unit) => [unit, 86400] as const),
  ...["week", "weeks", "w"].map((unit) => [unit, 604800] as const),
]);

// Months and years vary in length, but each of their buckets starts at a midnight.
const CALENDAR_INTERVAL_UNITS = new Set([
  "mon",
  "mons",
  "month",
  "months",
  "y",
  "yr",
  "yrs",
  "year",
  "years",
]);

const sameAlias = (quoted: string | undefined, bare: string | undefined, alias: string) =>
  quoted !== undefined
    ? quoted.replace(/""/g, '"') === alias
    : bare?.toLowerCase() === alias.toLowerCase();

// Mirrors parse_timezone_to_offset_opt in src/config/src/utils/time.rs, including its CST and per-part minute arithmetic.
const fixedOffsetSeconds = (zone: string): number | null => {
  let sign: number;
  let time: string;
  if (zone.startsWith("+")) [sign, time] = [1, zone.slice(1)];
  else if (zone.startsWith("-")) [sign, time] = [-1, zone.slice(1)];
  else if (zone.toLowerCase() === "cst") [sign, time] = [1, "08:00"];
  else if (zone.toLowerCase() === "utc" || zone === "") [sign, time] = [0, "00:00"];
  else return null;
  let seconds = 0;
  for (const part of time.split(":")) {
    if (!/^[+-]?\d+$/.test(part)) return null;
    seconds = seconds * 60 + Number(part) * 60;
  }
  return sign * seconds;
};

const isNamedTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

const literalTimeZone = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const zone = value.trim().replace(/^(['"])(.*)\1$/, "$2");
  return fixedOffsetSeconds(zone) !== null || isNamedTimeZone(zone) ? zone : null;
};

// An interval given as a variable or an expression is not known until the backend reads it.
const literalWidth = (value: string): BucketWidth => {
  const literal = /^\s*(?:interval\s+)?'\s*(\d+)\s*([a-z]+)\s*'\s*$/i.exec(value);
  const count = literal ? Number(literal[1]) : 0;
  const unit = literal?.[2].toLowerCase() ?? "";
  if (count === 0) return null;
  if (CALENDAR_INTERVAL_UNITS.has(unit)) return "months";
  const unitSeconds = INTERVAL_UNIT_SECONDS.get(unit);
  return unitSeconds === undefined ? null : count * unitSeconds * 1000;
};

// The argument texts of the outermost SELECT's `histogram(...) AS <xAlias>`; null when the match is not certain.
const xHistogramArgs = (sql: unknown, xAlias: unknown): string[] | null => {
  if (typeof sql !== "string" || typeof xAlias !== "string" || xAlias === "") return null;
  const code = maskNonCode(sql);
  const projection = outerProjection(code);
  if (!projection) return null;
  for (const item of topLevelItems(code, projection.start, projection.end)) {
    const text = code.slice(item.start, item.end);
    const alias = ALIAS.exec(text);
    if (!alias || !sameAlias(alias[1], alias[2], xAlias)) continue;
    const expression = text.slice(0, alias.index);
    const call = /^\s*(?:distinct\s+)?histogram\s*\(/i.exec(expression);
    if (!call) return null;
    const openParen = item.start + call[0].length - 1;
    const closeParen = item.start + expression.trimEnd().length - 1;
    if (matchingParen(code, openParen) !== closeParen) return null;
    return topLevelItems(code, openParen + 1, closeParen).map((arg) =>
      sql.slice(arg.start, arg.end),
    );
  }
  return null;
};

const executedOrSaved = (executedSql: unknown, savedSql: unknown): unknown =>
  typeof executedSql === "string" && executedSql !== "" ? executedSql : savedSql;

/** Milliseconds east of UTC, resolved like the backend's parse_timezone_to_offset_at. */
export const zoneOffsetMs = (zone: string, referenceMs: number): number => {
  const fixed = fixedOffsetSeconds(zone);
  return fixed !== null ? fixed * 1000 : getTimezoneOffset(zone, new Date(referenceMs));
};

/** The zone of the outermost SELECT's `histogram(field, interval, time_zone) AS <xAlias>`; null when it has none or the match is not certain. */
export const sqlHistogramTimeZone = (sql: unknown, xAlias: unknown): string | null => {
  const args = xHistogramArgs(sql, xAlias);
  return args && args.length >= 3 ? literalTimeZone(args[2]) : null;
};

/** The literal interval of that same histogram; null when it is automatic or not a literal. */
export const sqlHistogramWidth = (sql: unknown, xAlias: unknown): BucketWidth => {
  const args = xHistogramArgs(sql, xAlias);
  return args && args.length >= 2 ? literalWidth(args[1]) : null;
};

/** The x-axis histogram's zone, read from the executed SQL (variables filled in), else from the saved SQL. */
export const histogramTimeZone = (
  xAlias: unknown,
  executedSql: unknown,
  savedSql: unknown,
): string | null => sqlHistogramTimeZone(executedOrSaved(executedSql, savedSql), xAlias);

/** The x-axis histogram's literal interval, read from the same SQL as its zone. */
export const histogramWidth = (
  xAlias: unknown,
  executedSql: unknown,
  savedSql: unknown,
): BucketWidth => sqlHistogramWidth(executedOrSaved(executedSql, savedSql), xAlias);

/** Whether the SQL agrees that the x-axis histogram's buckets are `intervalMs` wide; the backend reports the interval of the query's first histogram, and an automatic one for widths it cannot parse. */
export const hasHistogramInterval = (
  xAlias: unknown,
  executedSql: unknown,
  savedSql: unknown,
  intervalMs: number,
): boolean => {
  const args = xHistogramArgs(executedOrSaved(executedSql, savedSql), xAlias);
  if (!args) return false;
  if (args.length < 2) return true;
  // The backend widens an interval too fine for the range, and never narrows one.
  const width = literalWidth(args[1]);
  return typeof width === "number" && width <= intervalMs;
};

/** The backend shifts every bucket by the zone's single offset at the query end, so the key is shifted back by that same offset. */
export const histogramKeyToChartDate = (
  key: string,
  bucketZone: string | null,
  viewerZone: string,
  gapMs: number,
  referenceMs: number,
): Date => {
  const keyMs = new Date(key + "Z").getTime();
  const instantMs =
    bucketZone === null ? keyMs : keyMs - zoneOffsetMs(bucketZone, referenceMs || keyMs);
  return toZonedTime(instantMs + gapMs, viewerZone);
};

/** The instant the backend resolves a named zone's offset at: the query end, else its start (both in microseconds). */
export const histogramReferenceMs = (
  query: { startTime?: unknown; endTime?: unknown } | undefined,
) => {
  const end = Number(query?.endTime ?? 0);
  const start = Number(query?.startTime ?? 0);
  const micros = end > 0 ? end : start;
  return Number.isFinite(micros) && micros > 0 ? micros / 1000 : 0;
};
