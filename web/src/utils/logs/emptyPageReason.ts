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

/** Why a page the pager can reach has no rows; null while rows load or when the search found none. */
export function emptyPageReason(searchObj: any): "counting" | "dropped" | "end" | null {
  const { queryResults, customDownloadQueryObj, resultGrid } = searchObj.data;
  if (searchObj.loading || queryResults?.hits?.length !== 0) return null;

  const rowsBefore = (resultGrid.currentPage - 1) * searchObj.meta.resultGrid.rowsPerPage;
  if (customDownloadQueryObj?.query?.query_fn) {
    if (queryResults.total > rowsBefore) return "dropped";
    if (searchObj.loadingHistogram) return "counting";
  }

  // A last page that is exactly full still offers a next one.
  return rowsBefore > 0 ? "end" : null;
}
