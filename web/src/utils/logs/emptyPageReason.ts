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

/** Why a page the pager can reach shows no rows; null while they load or when the search found none. */
export function emptyPageReason(searchObj: any): "dropped" | "empty" | null {
  const { queryResults, customDownloadQueryObj, resultGrid } = searchObj.data;
  if (searchObj.loading || queryResults?.hits?.length !== 0) return null;

  // Rows can also go because every column is NULL, so only a VRL search blames the VRL.
  if (queryResults.page_rows > 0 && customDownloadQueryObj?.query?.query_fn) return "dropped";
  return queryResults.page_rows > 0 || resultGrid.currentPage > 1 ? "empty" : null;
}

/** Whether the search found rows, even when the shown page has none left. */
export function searchFoundRows(searchObj: any): boolean {
  return searchObj.data.queryResults?.hits?.length > 0 || emptyPageReason(searchObj) !== null;
}
