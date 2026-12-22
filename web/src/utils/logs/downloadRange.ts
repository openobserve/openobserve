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

import { isOffsetOnlyLimit } from "@/utils/logs/sqlOffset";

/** The rows a query with its own LIMIT or OFFSET returns; -1 is the server's default limit. */
export function sqlLimitOf(parsedSql: any): number | null {
  // A trailing ";" makes the parser return an array; only the outermost LIMIT, on the last node of a set operation, bounds the result.
  let node = Array.isArray(parsedSql) ? parsedSql[parsedSql.length - 1] : parsedSql;
  while (node?._next) node = node._next;
  const values = node?.limit?.value ?? [];
  if (isOffsetOnlyLimit(node?.limit)) return -1;
  const limit = Number(values[0]?.value);
  return Number.isFinite(limit) ? limit : null;
}

export function downloadRangeWindow(
  initialNumber: number,
  range: number,
  sqlLimit: number | null,
): { from: number; size: number } {
  // The server applies the SQL LIMIT or OFFSET and ignores from/size, so the range is trimmed client-side.
  if (sqlLimit !== null) return { from: 0, size: sqlLimit };
  return { from: initialNumber === 0 ? 0 : initialNumber - 1, size: range };
}

export function applyDownloadRange<T>(
  hits: T[],
  initialNumber: number,
  range: number,
  sqlLimit: number | null,
): T[] {
  if (sqlLimit === null) return hits;
  const start = Math.max(initialNumber - 1, 0);
  return hits.slice(start, start + range);
}

/** Returns the server's reason when a download response is partial or carries a function error, else null. */
export function partialDownloadReason(data: {
  is_partial?: boolean;
  function_error?: string | string[];
}): string | null {
  const raw = data?.function_error;
  const reason = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).join(" ");
  return data?.is_partial === true || reason ? reason : null;
}
