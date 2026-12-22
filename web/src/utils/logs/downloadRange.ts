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

/** The server answers with `from` 0 when the SQL's own LIMIT or OFFSET made it ignore the request's. */
export function applyDownloadRange<T>(
  hits: T[],
  from: number,
  range: number,
  servedFrom: number,
): T[] {
  const start = servedFrom === from ? 0 : from;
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
