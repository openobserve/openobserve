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

import { fromZonedTime, toZonedTime } from "date-fns-tz";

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

const isKnownTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

const literalTimeZone = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const zone = value
    .trim()
    .replace(/^(['"])(.*)\1$/, "$2")
    .trim();
  return zone !== "" && isKnownTimeZone(zone) ? zone : null;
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

/** A builder histogram's zone argument, falling back to the zone named in its generated SQL. */
export const histogramTimeZone = (zoneArg: unknown, sql: unknown): string | null =>
  literalTimeZone(zoneArg) ?? sqlHistogramTimeZone(sql);

/** A zoned bucket key is wall-clock time in its own zone, so it is placed at its real instant and shown in the viewer's zone like the axis. */
export const histogramKeyToChartDate = (
  key: string,
  bucketZone: string | null,
  viewerZone: string,
  offsetMs: number,
): Date => {
  const instantMs =
    bucketZone === null ? new Date(key + "Z").getTime() : fromZonedTime(key, bucketZone).getTime();
  return toZonedTime(instantMs + offsetMs, viewerZone);
};
