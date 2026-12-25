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

/** Whether the search found rows for the shown page, before the VRL ran. */
export function fetchedRowsForPage(searchObj: any): boolean {
  const { fetched_rows: fetched = 0, null_rows: nulls = 0 } = searchObj.data.queryResults ?? {};
  // An aggregate over no rows returns one all-NULL row, so without a pager those are no result.
  return fetched > (searchObj.meta.resultGrid?.showPagination ? 0 : nulls);
}

/** Why a page the pager can reach shows no rows; null while they load or when the search found none. */
export function emptyPageReason(searchObj: any): "cancelled" | "dropped" | "empty" | null {
  const { queryResults, resultGrid } = searchObj.data;
  if (searchObj.loading || queryResults?.hits?.length !== 0) return null;

  if (!fetchedRowsForPage(searchObj) && !(resultGrid.currentPage > 1)) return null;
  if (searchObj.meta.runCancelled?.logs) return "cancelled";

  return queryResults.fetched_rows > (queryResults.null_rows ?? 0) ? "dropped" : "empty";
}

/** Whether the search found rows, even when the shown page has none left. */
export function searchFoundRows(searchObj: any): boolean {
  return searchObj.data.queryResults?.hits?.length > 0 || emptyPageReason(searchObj) !== null;
}
