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

import { toZonedTime } from "date-fns-tz";

const countTopLevelArgs = (sql: string, openParenIdx: number): number => {
  let depth = 0;
  let args = 1;
  let quote: string | null = null;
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
      if (depth === 0) return args;
    } else if (ch === "," && depth === 1) args++;
  }
  return args;
};

/** True when a `histogram(field, interval, time_zone)` call buckets in an explicit zone. */
export const sqlHistogramHasTimeZone = (sql: unknown): boolean => {
  if (typeof sql !== "string") return false;
  const pattern = /\bhistogram\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sql)) !== null) {
    if (countTopLevelArgs(sql, match.index + match[0].length - 1) >= 3) return true;
  }
  return false;
};

/** The server already returns zoned buckets as wall-clock keys, so they are drawn as-is instead of shifted from UTC. */
export const wallClockToChartDate = (key: string, offsetMs: number): Date =>
  toZonedTime(new Date(key + "Z").getTime() + offsetMs, "UTC");
