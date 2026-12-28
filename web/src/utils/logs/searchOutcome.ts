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

import { b64DecodeUnicodeSafe } from "@/utils/formatters";

const ARRAY_VRL = /^\s*#\s*Result\s*Array\s*#/;

/** `none` has no response yet, and `emptyPage` found rows but shows none of them on this page. */
export type SearchOutcome = "none" | "rows" | "noMatch" | "emptyPage";

/** What the last search found. Loading and cancelled are separate, so callers check them on their own. */
export function searchOutcome(searchObj: any): SearchOutcome {
  const { hits, fetched_rows: fetched, null_rows: nulls = 0 } = searchObj.data.queryResults ?? {};
  if (hits?.length > 0) return "rows";
  if (fetched === undefined) return "none";

  // An aggregate over no rows returns one all-NULL row, and only a full page can have more after it.
  const { showPagination, rowsPerPage } = searchObj.meta.resultGrid;
  const found = fetched > nulls || (showPagination && fetched >= rowsPerPage);
  return found || searchObj.data.resultGrid.currentPage > 1 ? "emptyPage" : "noMatch";
}

/**
 * How many rows the VRL of a request dropped from a response. Always 0 for an array VRL, which can
 * add and join rows, so the difference says nothing.
 */
export function droppedRowCount(
  queryFn: string | undefined,
  { fetched_rows: fetched = 0, null_rows: nulls = 0, total = 0 }: Record<string, any>,
): number {
  if (!queryFn || ARRAY_VRL.test(b64DecodeUnicodeSafe(queryFn))) return 0;
  return Math.max(0, fetched - nulls - total);
}

/** Whether the search found rows, even when the shown page has none left. */
export function searchFoundRows(searchObj: any): boolean {
  return ["rows", "emptyPage"].includes(searchOutcome(searchObj));
}
