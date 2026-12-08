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

const topLevelArgs = (sql: string, openParenIdx: number): string[] => {
  let depth = 0;
  let quote: string | null = null;
  let argStart = openParenIdx + 1;
  const args: string[] = [];
  for (let i = openParenIdx; i < sql.length; i++) {
    const ch = sql[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        args.push(sql.slice(argStart, i));
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(sql.slice(argStart, i));
      argStart = i + 1;
    }
  }
  args.push(sql.slice(argStart));
  return args;
};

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

/** Milliseconds east of UTC, resolved like the backend's parse_timezone_to_offset_at. */
export const zoneOffsetMs = (zone: string, referenceMs: number): number => {
  const fixed = fixedOffsetSeconds(zone);
  return fixed !== null ? fixed * 1000 : getTimezoneOffset(zone, new Date(referenceMs));
};

/** The explicit zone of the first `histogram(field, interval, time_zone)` call, or null when it buckets in UTC. */
export const sqlHistogramTimeZone = (sql: unknown): string | null => {
  if (typeof sql !== "string") return null;
  const pattern = /\bhistogram\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sql)) !== null) {
    const args = topLevelArgs(sql, match.index + match[0].length - 1);
    if (args.length >= 3) return literalTimeZone(args[2]);
  }
  return null;
};

/** True when a `histogram(field, interval, time_zone)` call buckets in an explicit zone. */
export const sqlHistogramHasTimeZone = (sql: unknown): boolean =>
  sqlHistogramTimeZone(sql) !== null;

/** A builder histogram's zone argument, else the zone in the executed SQL (variables filled in), else in the saved SQL. */
export const histogramTimeZone = (
  zoneArg: unknown,
  executedSql: unknown,
  savedSql: unknown,
): string | null =>
  literalTimeZone(zoneArg) ??
  sqlHistogramTimeZone(
    typeof executedSql === "string" && executedSql !== "" ? executedSql : savedSql,
  );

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
